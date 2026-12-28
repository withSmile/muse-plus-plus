// Muse++ 渲染进程：会话列表、群聊界面、弹窗与抽屉
(() => {
'use strict';
const api = window.api;
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  settings: null,
  muses: [],
  groups: [],
  lastMessages: {},
  activeGroupId: null,
  messages: [],
  pendingAttachments: [],
  filter: 'all',
  sideKeyword: '',
  msgKeyword: '',
  busy: new Set(),
  loaded: new Set(),
  unread: {}
};

// ---------------- 工具 ----------------
function toast(text, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = text;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3000);
}

async function call(channel, ...args) {
  try { return await api.invoke(channel, ...args); }
  catch (e) {
    toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    throw e;
  }
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const p = n => String(n).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

const CMD_SVG = `<svg viewBox="0 0 64 64" width="100%" height="100%" aria-hidden="true"><mask id="cmdEyeMask"><rect width="64" height="64" fill="#fff"/><ellipse cx="27" cy="33" rx="3" ry="4" fill="#000"/><ellipse cx="39" cy="33" rx="3" ry="4" fill="#000"/></mask><path d="M20 50c-8 0-13-5-13-12 0-6 4-10 9-11 0-8 6-14 14-14 6 0 11 3 13 8 1-.3 2-.4 3-.4 7 0 12 5 12 12v.5c3 1.5 5 4.5 5 8 0 5-4 9-9 9H20z" fill="currentColor" mask="url(#cmdEyeMask)"/></svg>`;
const MUSE_SVG = `<svg viewBox="0 0 64 64" width="76%" height="76%" aria-hidden="true"><path d="M20 22c0-7 5.4-12 12-12s12 5 12 12v3c4.2 3.5 7 9.6 7 16.5C51 48.5 46 54 39 54H25c-7 0-12-5.5-12-12.5 0-6.9 2.8-13 7-16.5V22z" fill="currentColor" opacity=".18"/><path d="M21 23c0-6.2 4.9-11 11-11s11 4.8 11 11v2.6c4 3.2 6.5 8.8 6.5 15.2 0 6.5-4.6 11.2-11 11.2H25.5c-6.4 0-11-4.7-11-11.2 0-6.4 2.5-12 6.5-15.2V23z" fill="none" stroke="currentColor" stroke-width="2.6"/><circle cx="27.5" cy="23.5" r="2.2" fill="currentColor"/><circle cx="36.5" cy="23.5" r="2.2" fill="currentColor"/><path d="M28 29c2.4 2 5.6 2 8 0" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`;

function avatarHtml(m, cls = '') {
  if (!m) return `<div class="avatar ${cls}">?</div>`;
  if (m.avatar) return `<div class="avatar ${cls}"><img src="${esc(m.avatar)}" alt="${esc(m.name || '')}" /></div>`;
  return `<div class="avatar ${cls} placeholder" title="${esc(m.name || '')}">${MUSE_SVG}</div>`;
}

function groupAvatar(g) {
  const ms = g.memberIds.map(id => state.muses.find(m => m.id === id)).filter(Boolean).slice(0, 4);
  if (!ms.length) return `<div class="avatar">群</div>`;
  if (ms.length === 1) return avatarHtml(ms[0]);
  const cls = ms.length === 2 ? 'grid g2' : 'grid g4';
  const cells = ms.map(m => m.avatar ? `<div><img src="${esc(m.avatar)}" alt="" /></div>` : `<div class="mini-ph">${MUSE_SVG}</div>`).join('');
  return `<div class="avatar ${cls}">${cells}</div>`;
}

function museById(id) { return state.muses.find(m => m.id === id); }
function activeGroup() { return state.groups.find(g => g.id === state.activeGroupId); }
function isCmdConfigured(c) {
  if (c && (c.provider === 'mcp' || c.provider === 'gemini-web' || c.provider === 'agent')) return true;
  return !!(c && c.baseURL && c.model && (c.apiKey || /localhost|127\.0\.0\.1/.test(c.baseURL)));
}

function highlight(text) {
  let html = esc(text);
  const names = [state.settings.commander.name, '总指挥', '所有人', ...state.muses.map(m => m.name)]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length) {
    const re = new RegExp('@(' + names.map(n => esc(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'g');
    html = html.replace(re, '<span class="mention">@$1</span>');
  }
  if (state.msgKeyword) {
    const k = esc(state.msgKeyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    html = html.replace(new RegExp('(' + k + ')(?![^<]*>)', 'gi'), '<mark>$1</mark>');
  }
  return html;
}

// ---------------- 数据加载 ----------------
async function loadState() {
  const s = await call('state:get');
  state.settings = s.settings;
  state.muses = s.muses;
  state.groups = s.groups;
  state.lastMessages = s.lastMessages;
  state.mcpServerPath = s.mcpServerPath || '';
  state.busy = new Set(s.muses.filter(m => m.busy).map(m => m.id));
  renderSidebar();
  if (state.activeGroupId && !activeGroup()) state.activeGroupId = null;
  renderChatShell();
  window.MuseWorkflowCanvas?.onGroupChange(activeGroup());
}

async function openGroup(id) {
  state.activeGroupId = id;
  state.unread[id] = 0;
  state.pendingAttachments = [];
  renderPendingAttachments();
  state.msgKeyword = '';
  $('#msgSearch').value = '';
  $('#msgSearchBox').classList.add('hidden');
  state.messages = await call('group:messages', id);
  renderSidebar();
  renderChatShell();
  renderMessages(true);
  // 预热：后台加载群成员的 Muse 网页，减少首次发送等待
  const g = activeGroup();
  if (g) call('muse:warmup', g.memberIds);
  window.MuseWorkflowCanvas?.onGroupChange(g);
  $('#input').focus();
}

// ---------------- 侧栏 ----------------
function renderSidebar() {
  const kw = state.sideKeyword.trim().toLowerCase();
  const match = (...xs) => !kw || xs.some(x => String(x || '').toLowerCase().includes(kw));
  const parts = [];

  if (state.filter !== 'muse') {
    const groups = [...state.groups].sort((a, b) => (b.pinned - a.pinned) ||
      ((state.lastMessages[b.id]?.ts || b.createdAt) - (state.lastMessages[a.id]?.ts || a.createdAt)));
    for (const g of groups) {
      if (!match(g.name)) continue;
      const last = state.lastMessages[g.id];
      const unread = state.unread[g.id] || 0;
      parts.push(`
        <div class="conv ${g.id === state.activeGroupId ? 'active' : ''}" data-group="${g.id}">
          <div class="av-wrap">${groupAvatar(g)}</div>
          <div class="conv-body">
            <div class="conv-row"><div class="conv-name">${esc(g.name)}</div>
              <span class="tag green">群(${g.memberIds.length})</span><span class="conv-time">${fmtTime(last?.ts)}</span></div>
            <div class="conv-row"><div class="conv-sub">${last ? esc(last.senderName + ': ' + (last.text || '…').replace(/\s+/g, ' ')) : '暂无消息'}</div>
              ${unread ? `<span class="badge-unread">${unread}</span>` : ''}
              ${g.pinned ? '<span class="tag pin">已置顶</span>' : ''}</div>
          </div>
        </div>`);
    }
  }

  if (state.filter === 'all' && match(state.settings.commander.name, '总指挥')) {
    const c = state.settings.commander;
    const isMcp = !c.provider || c.provider === 'mcp' || c.provider === 'gemini-web';
    const isAgent = c.provider === 'agent';
    const ok = isCmdConfigured(c);
    const subText = isMcp ? '本地 Gemini · MCP 总指挥' : (isAgent ? '由当前助手接管 · 无需 Key' : (ok ? '点击配置总指挥' : '未配置 API，点击设置'));
    const footText = isMcp ? '127.0.0.1:17654 已就绪' : (isAgent ? 'Antigravity 本地桥接' : (c.model || ''));
    parts.push(`
      <div class="conv" data-commander="1" title="点击配置总指挥与查看 MCP 接入信息">
        <div class="av-wrap"><span class="dot ${ok ? '' : 'off'}"></span><div class="avatar cmd">${CMD_SVG}</div></div>
        <div class="conv-body">
          <div class="conv-row"><div class="conv-name">${esc(c.name)}</div><span class="tag green">${esc(c.tag || 'Dot')} ⚡ MCP</span></div>
          <div class="conv-row"><div class="conv-sub">${subText}</div><span class="tag pin">已置顶</span></div>
          <div class="usage"><span>${esc(footText)}</span></div>
        </div>
        <div class="conv-actions">
          <button class="gear" data-cmd-settings="1">设置</button>
        </div>
      </div>`);
  }

  if (state.filter !== 'group') {
    if (state.muses.length && state.filter === 'all') parts.push('<div class="section-title">MUSE 账号</div>');
    for (const m of state.muses) {
      if (!match(m.name, m.role)) continue;
      const busy = state.busy.has(m.id);
      const uInfo = m.usageInfo;
      const uText = (uInfo && uInfo.text) || m.usageText || '';
      const hasUsage = !!uText;
      const pct = uInfo && typeof uInfo.percent === 'number' ? uInfo.percent : null;
      const fillWidth = pct !== null ? Math.max(8, Math.min(100, pct)) : (hasUsage ? 32 : 0);
      const fillCls = uInfo && uInfo.extra ? 'purple' : (pct !== null && pct >= 85 ? 'warn' : '');
      const displayUsage = hasUsage ? uText : `未同步额度 · 已发 ${fmtNum(m.stats?.sentChars)} 字`;
      const usageTitle = uInfo && uInfo.raw
        ? `${uText}\n原始：${uInfo.raw}`
        : (hasUsage ? uText : `点击打开网页自动同步额度 · 已发 ${fmtNum(m.stats?.sentChars)} 字`);
      const dotCls = busy ? 'busy' : (m.loaded || m.avatar || hasUsage ? '' : 'off');
      parts.push(`
        <div class="conv" data-muse="${m.id}" title="点击打开该账号的 Muse 网页">
          <div class="av-wrap"><span class="dot ${dotCls}"></span>${avatarHtml(m)}<span class="badge-m">m</span></div>
          <div class="conv-body">
            <div class="conv-row"><div class="conv-name">${esc(m.name)}</div><span class="tag">Muse · 网页</span></div>
            <div class="conv-sub">${busy ? '正在回复群消息…' : esc(m.role || '点击打开会话')}</div>
            <div class="usage" title="${esc(usageTitle)}">
              <span class="usage-track"><span class="usage-fill ${fillCls}" style="width:${fillWidth}%"></span></span>
              <span>${esc(displayUsage)}</span>
            </div>
          </div>
          <div class="conv-actions">
            <button class="gear" data-sync="${m.id}" title="同步头像与额度">同步</button>
            <button class="gear" data-edit="${m.id}">设置</button>
          </div>
        </div>`);
    }
  }

  if (!parts.length) parts.push('<div class="section-title" style="text-align:center;padding:40px">没有匹配的会话</div>');
  $('#convList').innerHTML = parts.join('');
}

function fmtNum(n = 0) { return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n || 0); }

$('#convList').addEventListener('click', async e => {
  const syncBtn = e.target.closest('[data-sync]');
  if (syncBtn) {
    e.stopPropagation();
    const id = syncBtn.dataset.sync;
    const prev = syncBtn.textContent;
    syncBtn.textContent = '同步中';
    syncBtn.disabled = true;
    try {
      const r = await call('muse:sync', id, { forceAvatar: false });
      if (r && r.ok) {
        const parts = [];
        parts.push(r.hasAvatar ? '头像已就绪' : '未识别到头像');
        parts.push(r.usageText ? `额度：${r.usageText}` : '未识别到额度');
        toast(parts.join(' · '), r.hasAvatar || r.usageText ? 'ok' : '');
      } else {
        toast((r && r.error) || '同步失败', 'error');
      }
      await loadState();
    } finally {
      syncBtn.textContent = prev;
      syncBtn.disabled = false;
    }
    return;
  }
  const cmdSetBtn = e.target.closest('[data-cmd-settings]');
  if (cmdSetBtn) { e.stopPropagation(); return openSettingsModal(); }
  const edit = e.target.closest('[data-edit]');
  if (edit) { e.stopPropagation(); return openMuseModal(museById(edit.dataset.edit)); }
  const conv = e.target.closest('.conv');
  if (!conv) return;
  if (conv.dataset.group) openGroup(conv.dataset.group);
  else if (conv.dataset.muse) call('muse:open', conv.dataset.muse);
  else if (conv.dataset.commander) {
    openSettingsModal();
  }
});
$('#convList').addEventListener('contextmenu', e => {
  const conv = e.target.closest('[data-muse]');
  if (conv) { e.preventDefault(); openMuseModal(museById(conv.dataset.muse)); }
});

$('#sideSearch').addEventListener('input', e => { state.sideKeyword = e.target.value; renderSidebar(); });

function toggleMenu(menu, other) {
  other.classList.add('hidden');
  menu.classList.toggle('hidden');
}
$('#btnPlus').addEventListener('click', e => { e.stopPropagation(); toggleMenu($('#plusMenu'), $('#filterMenu')); });
$('#btnFilter').addEventListener('click', e => { e.stopPropagation(); toggleMenu($('#filterMenu'), $('#plusMenu')); });
document.addEventListener('click', () => { $('#plusMenu').classList.add('hidden'); $('#filterMenu').classList.add('hidden'); });
$('#filterMenu').addEventListener('click', e => {
  const f = e.target.closest('[data-filter]');
  if (f) { state.filter = f.dataset.filter; renderSidebar(); }
});
document.addEventListener('click', e => {
  const a = e.target.closest('[data-act]');
  if (!a) return;
  ({ newGroup: openGroupModal, newMuse: () => openMuseModal(null), settings: openSettingsModal })[a.dataset.act]?.();
});

// ---------------- 聊天区 ----------------
function renderChatShell() {
  const g = activeGroup();
  $('#emptyView').classList.toggle('hidden', !!g);
  $('#chatView').classList.toggle('hidden', !g);
  if (!g) return;
  $('#chatTitle').textContent = g.name;
  $('#chatCount').textContent = `(${g.memberIds.length})`;
  const isMcp = !state.settings.commander.provider || state.settings.commander.provider === 'mcp' || state.settings.commander.provider === 'gemini-web';
  const isAgent = state.settings.commander.provider === 'agent';
  const cmdOk = isCmdConfigured(state.settings.commander);
  $('#composerHint').textContent = g.mode === 'broadcast'
    ? '广播模式：每条消息发给所有成员（@成员 可单独指定）'
    : (isMcp ? 'MCP 总指挥模式：在本地 Gemini 终端通过 MCP 读取与调度；群里 @成员 直接派活，@所有人 广播'
      : (isAgent ? '总指挥模式：由当前助手接管（无需 API Key）；@成员 直接发给该成员，@所有人 广播'
        : (cmdOk ? `总指挥模式：由 ${state.settings.commander.name} 拆解并指派；@成员 直接发给该成员，@所有人 广播`
          : '总指挥未配置 API，消息将广播给所有成员 · 在“设置”中配置总指挥')));
  updateStopBtn();
}

function updateStopBtn() {
  const g = activeGroup();
  const running = g && (state.messages.some(m => m.status === 'pending' || m.status === 'streaming'));
  $('#btnStop').classList.toggle('hidden', !running);
}

function renderAttachmentsBlock(m) {
  const imgs = Array.isArray(m.images) ? m.images.filter(x => x && (x.url || x.path)) : [];
  const atts = Array.isArray(m.attachments) ? m.attachments.filter(x => x && x.path && !x.isImage) : [];
  const imgsHtml = imgs.length ? `<div class="msg-images">${imgs.map(img => `
    <div class="msg-img-card">
      <img src="${esc(img.url || '')}" alt="${esc(img.name || '图片')}" data-open-img="${esc(img.path || '')}" />
      <div class="msg-img-actions">
        <button data-open-img="${esc(img.path || '')}">打开原图</button>
        <button data-save-img="${esc(img.path || '')}">存到群文件</button>
      </div>
    </div>`).join('')}</div>` : '';
  const attsHtml = atts.length ? `<div class="msg-attachments">${atts.map(f => `
    <div class="msg-att-card" data-open-file="${esc(f.path || '')}" title="点击打开文件：${esc(f.name || '')}">
      ${FILE_SVG}<span class="msg-att-name">${esc(f.name || '附件')}</span>
    </div>`).join('')}</div>` : '';
  return { imgsHtml, attsHtml, hasMedia: imgs.length > 0 || atts.length > 0 };
}

function msgHtml(m) {
  if (m.senderType === 'system') return `<div class="msg system" data-id="${m.id}"><div class="sys">${esc(m.text)}</div></div>`;
  if (m.senderType === 'user') {
    const { imgsHtml, attsHtml, hasMedia } = renderAttachmentsBlock(m);
    const bubble = m.text || !hasMedia ? `<div class="bubble">${highlight(m.text)}</div>` : '';
    return `<div class="msg self" data-id="${m.id}">
      <div class="msg-main">${bubble}${imgsHtml}${attsHtml}</div>
      <div class="avatar sm user"><svg viewBox="0 0 24 24" class="ic" style="width:26px;height:26px"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4.5-6 8-6s7 2 8 6"/></svg></div>
    </div>`;
  }
  const isCmd = m.senderType === 'commander';
  const muse = isCmd ? null : museById(m.senderId);
  const av = isCmd ? `<div class="avatar sm cmd">${CMD_SVG}</div>` : avatarHtml(muse || { name: m.senderName }, 'sm');
  const tag = isCmd ? esc(state.settings.commander.tag || 'Dot') : 'Muse';
  const { imgsHtml, attsHtml, hasMedia } = renderAttachmentsBlock(m);
  let body;
  if (m.status === 'pending') body = `<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>`;
  else if (!m.text && hasMedia) body = imgsHtml + attsHtml;
  else body = `<div class="bubble ${m.status === 'streaming' ? 'streaming' : ''} ${m.status === 'error' ? 'error' : ''} ${m.status === 'timeout' ? 'timeout' : ''}">${highlight(m.text)}</div>${imgsHtml}${attsHtml}`;
  const actions = m.status === 'pending' || m.status === 'streaming' ? '' : `
    <div class="msg-actions">
      <button data-copy="${m.id}">复制</button>
      ${muse && (m.status === 'error' || m.status === 'timeout') ? `<button class="pull-btn" data-pull="${m.id}">拉取最新回复</button>` : ''}
      ${muse ? `<button data-open-muse="${muse.id}">打开网页</button><button data-mention="${esc(muse.name)}">@Ta</button>` : ''}
      ${m.status === 'timeout' ? '<span class="warn-note">⚠ 等待超时，内容可能不完整</span>' : ''}
    </div>`;
  return `<div class="msg" data-id="${m.id}">${av}
    <div class="msg-main"><div class="meta">${esc(m.senderName)} <span class="tag">${tag}</span><span class="time">${fmtTime(m.ts)}</span></div>${body}${actions}</div>
  </div>`;
}

function renderMessages(scrollBottom = false) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const kw = state.msgKeyword.trim().toLowerCase();
  const list = kw ? state.messages.filter(m => (m.text || '').toLowerCase().includes(kw) || (m.senderName || '').toLowerCase().includes(kw)) : state.messages;
  box.innerHTML = list.length ? list.map(msgHtml).join('')
    : `<div class="empty" style="height:100%"><p>${kw ? '没有匹配的消息' : '群里还没有消息，说点什么吧～ 试试“@所有人 报个到”'}</p></div>`;
  if (scrollBottom || nearBottom) box.scrollTop = box.scrollHeight;
  updateStopBtn();
}

function upsertMessage(m) {
  state.lastMessages[m.groupId] = m;
  if (m.groupId !== state.activeGroupId) {
    if (m.senderType !== 'user' && m.status === 'done') state.unread[m.groupId] = (state.unread[m.groupId] || 0) + 1;
    return renderSidebar();
  }
  const i = state.messages.findIndex(x => x.id === m.id);
  if (i >= 0) state.messages[i] = m; else state.messages.push(m);
  const box = $('#messages');
  const el = box.querySelector(`[data-id="${m.id}"]`);
  if (el && !state.msgKeyword) {
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    el.outerHTML = msgHtml(m);
    if (nearBottom) box.scrollTop = box.scrollHeight;
    updateStopBtn();
  } else renderMessages();
  renderSidebar();
}

$('#messages').addEventListener('click', async e => {
  const openImg = e.target.closest('[data-open-img]');
  if (openImg && openImg.dataset.openImg) return call('chat:open-image', openImg.dataset.openImg);
  const openFile = e.target.closest('[data-open-file]');
  if (openFile && openFile.dataset.openFile) return call('chat:open-file', openFile.dataset.openFile);
  const saveImg = e.target.closest('[data-save-img]');
  if (saveImg && saveImg.dataset.saveImg) {
    const g = activeGroup();
    if (!g) return;
    await call('chat:save-image-to-files', g.id, saveImg.dataset.saveImg);
    return toast('已保存到群文件', 'ok');
  }
  const c = e.target.closest('[data-copy]');
  if (c) { const m = state.messages.find(x => x.id === c.dataset.copy); navigator.clipboard.writeText(m?.text || ''); return toast('已复制', 'ok'); }
  const pull = e.target.closest('[data-pull]');
  if (pull) {
    const g = activeGroup();
    if (!g) return;
    const prev = pull.textContent;
    pull.textContent = '拉取中…';
    pull.disabled = true;
    try {
      await call('group:pull-reply', g.id, pull.dataset.pull);
      toast('已同步最新回复', 'ok');
    } finally {
      pull.textContent = prev;
      pull.disabled = false;
    }
    return;
  }
  const o = e.target.closest('[data-open-muse]');
  if (o) return call('muse:open', o.dataset.openMuse);
  const t = e.target.closest('[data-mention]');
  if (t) { insertAtCursor('@' + t.dataset.mention + ' '); }
});

// 搜索聊天记录
$('#btnSearch').addEventListener('click', () => {
  const box = $('#msgSearchBox');
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) $('#msgSearch').focus();
  else { state.msgKeyword = ''; $('#msgSearch').value = ''; renderMessages(); }
});
$('#msgSearch').addEventListener('input', e => { state.msgKeyword = e.target.value; renderMessages(); });

// ---------------- 输入框 & @ 提及 ----------------
const input = $('#input');
let mentionState = null; // {start, items, index}

function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 200) + 'px'; }

function insertAtCursor(text) {
  const s = input.selectionStart, e = input.selectionEnd;
  input.value = input.value.slice(0, s) + text + input.value.slice(e);
  input.selectionStart = input.selectionEnd = s + text.length;
  input.focus(); autosize();
}

function mentionCandidates() {
  const g = activeGroup();
  const list = [{ name: '所有人', role: '广播给全部成员', all: true },
    { name: state.settings.commander.name, role: '总指挥', cmd: true }];
  for (const id of g?.memberIds || []) { const m = museById(id); if (m) list.push(m); }
  return list;
}

function updateMention() {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const m = before.match(/@([^\s@]*)$/);
  if (!m) { closeMention(); return; }
  const q = m[1].toLowerCase();
  const items = mentionCandidates().filter(x => x.name.toLowerCase().includes(q));
  if (!items.length) { closeMention(); return; }
  mentionState = { start: pos - m[0].length, items, index: 0 };
  renderMention();
}

function renderMention() {
  const pop = $('#mentionPop');
  pop.classList.remove('hidden');
  pop.innerHTML = mentionState.items.map((x, i) => `
    <div class="mention-item ${i === mentionState.index ? 'active' : ''}" data-i="${i}">
      ${x.cmd ? `<div class="avatar cmd">${CMD_SVG}</div>` : x.all ? '<div class="avatar user">@</div>' : avatarHtml(x)}
      <div><div>${esc(x.name)}</div><div class="role">${esc(x.role || '')}</div></div>
    </div>`).join('');
}

function closeMention() { mentionState = null; $('#mentionPop').classList.add('hidden'); }

function applyMention(i) {
  const item = mentionState.items[i];
  const pos = input.selectionStart;
  input.value = input.value.slice(0, mentionState.start) + '@' + item.name + ' ' + input.value.slice(pos);
  const np = mentionState.start + item.name.length + 2;
  input.selectionStart = input.selectionEnd = np;
  closeMention(); input.focus(); autosize();
}

$('#mentionPop').addEventListener('mousedown', e => {
  const it = e.target.closest('[data-i]');
  if (it) { e.preventDefault(); applyMention(Number(it.dataset.i)); }
});

input.addEventListener('input', () => { autosize(); updateMention(); });
input.addEventListener('click', updateMention);
input.addEventListener('keydown', e => {
  if (mentionState) {
    if (e.key === 'ArrowDown') { e.preventDefault(); mentionState.index = (mentionState.index + 1) % mentionState.items.length; return renderMention(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length; return renderMention(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return applyMention(mentionState.index); }
    if (e.key === 'Escape') return closeMention();
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});

function renderPendingAttachments() {
  const box = $('#composerAttachments');
  if (!box) return;
  const list = state.pendingAttachments || [];
  box.classList.toggle('hidden', !list.length);
  box.innerHTML = list.map((a, i) => `
    <div class="att-chip" title="${esc(a.name)}">
      ${a.isImage && a.url ? `<img src="${esc(a.url)}" alt="" />` : `<span class="att-chip-ic">${FILE_SVG}</span>`}
      <span class="att-chip-name">${esc(a.name)}</span>
      <button class="att-chip-del" type="button" data-rm-att="${i}" aria-label="移除">×</button>
    </div>`).join('');
}

function addPendingAttachments(items = []) {
  const existing = new Set(state.pendingAttachments.map(a => a.path));
  for (const a of items) {
    if (!a || !a.path || existing.has(a.path)) continue;
    if (state.pendingAttachments.length >= 6) {
      toast('单条消息最多附带 6 个文件', 'error');
      break;
    }
    existing.add(a.path);
    state.pendingAttachments.push(a);
  }
  renderPendingAttachments();
}

$('#composerAttachments').addEventListener('click', e => {
  const b = e.target.closest('[data-rm-att]');
  if (!b) return;
  state.pendingAttachments.splice(Number(b.dataset.rmAtt), 1);
  renderPendingAttachments();
});

$('#btnAttach').addEventListener('click', async () => {
  const g = activeGroup();
  if (!g) return;
  const added = await call('chat:pick-attachments', g.id);
  if (added && added.length) addPendingAttachments(added);
});

input.addEventListener('paste', async e => {
  const g = activeGroup();
  if (!g || !e.clipboardData) return;
  const items = [...(e.clipboardData.items || [])].filter(it => it.type && it.type.startsWith('image/'));
  if (!items.length) return;
  for (const it of items) {
    const file = it.getAsFile();
    if (!file) continue;
    const dataUrl = await new Promise(resolve => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve('');
      fr.readAsDataURL(file);
    });
    if (dataUrl) {
      const saved = await call('chat:save-pasted-image', g.id, { dataUrl, name: file.name || `截图_${Date.now()}.png` });
      if (saved) addPendingAttachments([saved]);
    }
  }
  toast('已添加粘贴图片', 'ok');
});

const composerEl = $('#composer');
if (composerEl) {
  composerEl.addEventListener('dragover', e => { e.preventDefault(); composerEl.classList.add('drag-over'); });
  composerEl.addEventListener('dragleave', () => composerEl.classList.remove('drag-over'));
  composerEl.addEventListener('drop', async e => {
    e.preventDefault();
    composerEl.classList.remove('drag-over');
    const g = activeGroup();
    if (!g) return;
    const paths = [...(e.dataTransfer?.files || [])].map(f => api.pathForFile(f)).filter(Boolean);
    if (paths.length) {
      const added = await call('file:add', g.id, paths);
      if (added && added.length) addPendingAttachments(added);
    }
  });
}

async function send() {
  const text = input.value.trim();
  const g = activeGroup();
  const atts = [...(state.pendingAttachments || [])];
  if ((!text && !atts.length) || !g) return;
  input.value = ''; autosize(); closeMention();
  state.pendingAttachments = [];
  renderPendingAttachments();
  await call('group:send', g.id, text, atts);
}
$('#btnSend').addEventListener('click', send);
$('#btnStop').addEventListener('click', () => { const g = activeGroup(); if (g) call('group:stop', g.id); });

// ---------------- 弹窗基础 ----------------
function openModal(html, onMount) {
  $('#modal').innerHTML = html;
  $('#modalMask').classList.remove('hidden');
  onMount && onMount($('#modal'));
}
function closeModal() { $('#modalMask').classList.add('hidden'); $('#modal').innerHTML = ''; }
$('#modalMask').addEventListener('mousedown', e => { if (e.target.id === 'modalMask') closeModal(); });

function openDrawer(html, onMount) {
  $('#drawerInner').innerHTML = html;
  $('#drawer').classList.remove('hidden');
  onMount && onMount($('#drawerInner'));
}
function closeDrawer() { $('#drawer').classList.add('hidden'); }
$('#drawer').addEventListener('mousedown', e => { if (e.target.id === 'drawer') closeDrawer(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeModal(); closeDrawer(); } });

function memberPickerHtml(selected = []) {
  if (!state.muses.length) return '<div class="hint">还没有 Muse 账号，请先通过左上角“+ → 添加 Muse 账号”。</div>';
  return `<div class="member-pick">${state.muses.map(m => `
    <label class="${selected.includes(m.id) ? 'on' : ''}"><input type="checkbox" value="${m.id}" ${selected.includes(m.id) ? 'checked' : ''}/>
      ${avatarHtml(m)}<span>${esc(m.name)}</span></label>`).join('')}</div>`;
}
function bindMemberPicker(root) {
  root.querySelectorAll('.member-pick input').forEach(cb =>
    cb.addEventListener('change', () => cb.parentElement.classList.toggle('on', cb.checked)));
}
function pickedMembers(root) { return [...root.querySelectorAll('.member-pick input:checked')].map(x => x.value); }

// ---------------- 新建群聊 ----------------
function openGroupModal() {
  openModal(`
    <h3>新建群聊</h3>
    <div class="field"><label>群名称</label><input id="gName" placeholder="例如：收集迈巴赫碎片" /></div>
    <div class="field"><label>选择 Muse 成员</label>${memberPickerHtml(state.muses.map(m => m.id))}</div>
    <div class="modal-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">创建</button></div>
  `, root => {
    bindMemberPicker(root);
    root.querySelector('#gName').focus();
    root.querySelector('#cancel').onclick = closeModal;
    root.querySelector('#ok').onclick = async () => {
      const name = root.querySelector('#gName').value.trim() || '新群聊';
      const g = await call('group:add', { name, memberIds: pickedMembers(root) });
      closeModal();
      await loadState();
      openGroup(g.id);
    };
  });
}

// ---------------- 群设置（···） ----------------
$('#btnMore').addEventListener('click', () => {
  const g = activeGroup();
  if (!g) return;
  openModal(`
    <h3>群设置</h3>
    <div class="field"><label>群名称</label><input id="gName" value="${esc(g.name)}" /></div>
    <div class="field"><label>协作模式</label>
      <select id="gMode">
        <option value="commander" ${g.mode !== 'broadcast' ? 'selected' : ''}>总指挥模式：总指挥拆解任务并 @ 指派，成员可互相 @ 接力</option>
        <option value="broadcast" ${g.mode === 'broadcast' ? 'selected' : ''}>广播模式：每条消息所有成员都回复</option>
      </select></div>
    <div class="field"><label>群成员</label>${memberPickerHtml(g.memberIds)}</div>
    <div class="field"><label><input type="checkbox" id="gPin" ${g.pinned ? 'checked' : ''} style="width:auto;margin-right:6px" />置顶该群</label></div>
    <div class="modal-foot">
      <div class="left"><button class="btn danger" id="del">删除群</button><button class="btn" id="clear">清空聊天记录</button></div>
      <button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button>
    </div>
  `, root => {
    bindMemberPicker(root);
    root.querySelector('#cancel').onclick = closeModal;
    root.querySelector('#ok').onclick = async () => {
      await call('group:update', g.id, {
        name: root.querySelector('#gName').value.trim() || g.name,
        mode: root.querySelector('#gMode').value,
        pinned: root.querySelector('#gPin').checked,
        memberIds: pickedMembers(root)
      });
      closeModal(); await loadState(); toast('已保存', 'ok');
    };
    root.querySelector('#clear').onclick = async () => {
      if (!confirm('确定清空本群全部聊天记录？')) return;
      await call('group:clear', g.id);
      state.messages = []; state.lastMessages[g.id] = null;
      closeModal(); renderMessages(); renderSidebar();
    };
    root.querySelector('#del').onclick = async () => {
      if (!confirm(`确定删除群「${g.name}」？聊天记录、群文件和知识库都会被删除。`)) return;
      await call('group:remove', g.id);
      state.activeGroupId = null;
      closeModal(); await loadState();
    };
  });
});

// ---------------- Muse 账号 ----------------
const SELECTOR_FIELDS = [
  ['input', '输入框', '发消息的文本框'],
  ['sendButton', '发送按钮', '留空则模拟回车发送'],
  ['assistantMessage', 'AI 回复', '点任意一条 AI 回复气泡'],
  ['generating', '生成中标志', '如“停止生成”按钮，可留空'],
  ['usage', '额度/用量', '留空自动识别，或拾取额度文字'],
  ['avatar', '头像元素', '留空自动识别，或拾取网页上的 Muse 头像']
];

function openMuseModal(muse) {
  const isNew = !muse;
  const m = muse || { name: '', role: '', url: state.settings.defaultMuseUrl, avatar: '', avatarSource: '', selectors: {} };
  let avatar = m.avatar;
  let avatarSource = m.avatarSource || '';
  openModal(`
    <h3>${isNew ? '添加 Muse 账号' : '编辑 Muse：' + esc(m.name)}</h3>
    <div class="row" style="align-items:flex-start;gap:16px">
      <div style="text-align:center"><div id="avPrev">${avatarHtml({ ...m, avatar })}</div>
        <button class="btn sm" id="avBtn" style="margin-top:8px">换头像</button></div>
      <div class="grow">
        <div class="grid2">
          <div class="field"><label>名称（群里 @ 用）</label><input id="mName" value="${esc(m.name)}" placeholder="例如：剪辑师" /></div>
          <div class="field"><label>Muse 网页地址</label><input id="mUrl" value="${esc(m.url)}" /></div>
        </div>
        <div class="field"><label>角色 / 职责（会告诉总指挥和该 Muse）</label>
          <textarea id="mRole" placeholder="例如：负责视频剪辑节奏、转场与字幕方案">${esc(m.role)}</textarea></div>
      </div>
    </div>
    ${isNew ? `<div class="hint" style="color:var(--color-slate);font-size:13px;line-height:1.6">保存后会打开该账号的独立浏览器窗口（独立 Cookie），请在里面登录对应的 Muse 账号。每个账号互不影响。</div>` : `
    <fieldset><legend>网页自动化选择器（留空使用通用识别，识别不准时用“拾取”）</legend>
      ${SELECTOR_FIELDS.map(([k, label, hint]) => `
        <div class="sel-row"><span title="${esc(hint)}">${label}</span>
          <input data-sel="${k}" value="${esc(m.selectors?.[k] || '')}" placeholder="${esc(hint)}" />
          <button class="btn sm" data-pick="${k}">拾取</button></div>`).join('')}
      <div class="row" style="margin-bottom:10px;flex-wrap:wrap"><button class="btn sm" id="syncNow">立即同步头像与额度</button>
        <button class="btn sm" id="testSel">检测识别结果</button>
        <button class="btn sm" id="testAsk">发送测试消息</button></div>
      <div class="test-out hidden" id="testOut"></div>
    </fieldset>`}
    <div class="modal-foot">
      ${isNew ? '' : `<div class="left"><button class="btn danger" id="del">删除</button><button class="btn" id="logout">退出登录</button><button class="btn" id="open">打开网页</button></div>`}
      <button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">${isNew ? '保存并去登录' : '保存'}</button>
    </div>
  `, root => {
    const out = root.querySelector('#testOut');
    const show = t => { out.classList.remove('hidden'); out.textContent = t; };
    const collect = () => {
      const selectors = {};
      root.querySelectorAll('[data-sel]').forEach(i => selectors[i.dataset.sel] = i.value.trim());
      return { name: root.querySelector('#mName').value.trim(), url: root.querySelector('#mUrl').value.trim(),
        role: root.querySelector('#mRole').value.trim(), avatar, avatarSource, ...(isNew ? {} : { selectors }) };
    };
    root.querySelector('#avBtn').onclick = async () => {
      const a = await call('muse:avatar');
      if (a) {
        avatar = a;
        avatarSource = 'manual';
        root.querySelector('#avPrev').innerHTML = avatarHtml({ name: m.name, avatar });
      }
    };
    root.querySelector('#cancel').onclick = closeModal;
    root.querySelector('#ok').onclick = async () => {
      const data = collect();
      if (!data.name) return toast('请填写名称', 'error');
      if (state.muses.some(x => x.name === data.name && x.id !== m.id)) return toast('名称已存在，群里 @ 需要唯一名称', 'error');
      if (isNew) {
        const created = await call('muse:add', data);
        closeModal(); await loadState();
        call('muse:open', created.id);
        toast('请在弹出的窗口中登录该 Muse 账号', 'ok');
      } else {
        const urlChanged = data.url !== m.url;
        await call('muse:update', m.id, data);
        if (urlChanged) call('muse:reload', m.id, data.url);
        closeModal(); await loadState(); toast('已保存', 'ok');
      }
    };
    if (isNew) return root.querySelector('#mName').focus();

    root.querySelectorAll('[data-pick]').forEach(b => b.onclick = async () => {
      await call('muse:update', m.id, collect());
      pickTarget = { museId: m.id, root };
      await call('muse:pick', m.id, b.dataset.pick);
      show('已在 Muse 窗口进入拾取模式：请到该窗口点击目标元素（Esc 取消）');
    });
    root.querySelector('#syncNow').onclick = async () => {
      await call('muse:update', m.id, collect());
      show('正在同步头像与额度…');
      const r = await call('muse:sync', m.id, { forceAvatar: true });
      if (!r || !r.ok) return show('❌ ' + ((r && r.error) || '同步失败'));
      await loadState();
      const latest = museById(m.id);
      if (latest && latest.avatar) {
        avatar = latest.avatar;
        avatarSource = latest.avatarSource || 'auto';
        root.querySelector('#avPrev').innerHTML = avatarHtml(latest);
      }
      const pct = r.usageInfo && typeof r.usageInfo.percent === 'number' ? `${r.usageInfo.percent}%` : '未知';
      show(`头像：${r.hasAvatar ? '✅ 已同步' : '未识别到（可点“拾取”或手动“换头像”）'}\n额度：${r.usageText || '未识别到（请先打开网页确认已登录，或用“拾取”定位）'}\n进度百分比：${pct}`);
    };
    root.querySelector('#testSel').onclick = async () => {
      await call('muse:update', m.id, collect());
      show('检测中…');
      const r = await call('muse:test', m.id);
      show(`输入框：${r.input ? '✅ 找到' : '❌ 未找到'}\nAI 回复条数：${r.messages}${r.messages ? '' : '（新会话没有回复属正常，可先发一条测试消息）'}\n选择器最新回复：${r.lastText || '（空）'}\n通用识别最新回复：${r.universalText || '（空）'}（来源：${r.universalSource || 'none'}）\n生成中：${r.generating ? '是' : '否'}\n头像：${r.hasAvatar ? '✅ 已识别' : '未识别'}\n额度：${r.usage || '（未设置/未识别）'}`);
    };
    root.querySelector('#testAsk').onclick = async () => {
      await call('muse:update', m.id, collect());
      show('已发送“你好，请回复：收到”，等待回复中…');
      try { const t = await call('muse:ask', m.id, '你好，这是 Muse++ 连通性测试，请只回复：收到'); show('✅ 收到回复：\n' + t); }
      catch (e) { show('❌ ' + e.message); }
    };
    root.querySelector('#open').onclick = () => call('muse:open', m.id);
    root.querySelector('#logout').onclick = async () => {
      if (!confirm('清除该账号的登录状态与缓存？')) return;
      await call('muse:logout', m.id); toast('已清除登录状态', 'ok');
    };
    root.querySelector('#del').onclick = async () => {
      if (!confirm(`确定删除 Muse「${m.name}」？会同时把它移出所有群。`)) return;
      await call('muse:remove', m.id); closeModal(); await loadState();
    };
  });
}

let pickTarget = null;
function onPicked(p) {
  if (!pickTarget || pickTarget.museId !== p.museId) return;
  const out = pickTarget.root.querySelector('#testOut');
  if (p.cancel) { if (out) out.textContent = '已取消拾取'; return; }
  const inputEl = pickTarget.root.querySelector(`[data-sel="${p.mode}"]`);
  if (inputEl) inputEl.value = p.selector;
  if (out) { out.classList.remove('hidden'); out.textContent = `已拾取：${p.selector}\n当前页面匹配 ${p.count} 个元素。记得点“保存”。`; }
  window.focus();
}

// ---------------- 设置 ----------------
function openSettingsModal() {
  const s = state.settings, c = s.commander;
  const prov = (!c.provider || c.provider === 'gemini-web') ? 'mcp' : c.provider;
  const mcpConfig = JSON.stringify({
    mcpServers: {
      'muse-plus-plus': {
        command: 'node',
        args: [state.mcpServerPath || 'src/mcp/server.js']
      }
    }
  }, null, 2);
  openModal(`
    <h3>设置</h3>
    <fieldset><legend>总指挥（推荐本地 Gemini 终端 + MCP，避免 Google 拦截内嵌网页登录）</legend>
      <div class="field"><label>驱动方式</label>
        <select id="cProvider">
          <option value="mcp" ${prov === 'mcp' ? 'selected' : ''}>本地 Gemini 终端 / MCP 接入（推荐，无需 Key）</option>
          <option value="agent" ${prov === 'agent' ? 'selected' : ''}>由当前助手接管（Antigravity 本地桥接）</option>
          <option value="api" ${prov === 'api' ? 'selected' : ''}>OpenAI 兼容 API（GPT / DeepSeek / Ollama 等）</option>
        </select>
      </div>
      <div class="grid2">
        <div class="field"><label>显示名称</label><input id="cName" value="${esc(c.name)}" /></div>
        <div class="field"><label>标签</label><input id="cTag" value="${esc(c.tag)}" /></div>
      </div>
      <div id="cMcpFields" class="${prov === 'mcp' ? '' : 'hidden'}">
        <div class="field"><label>已接入的 MCP 配置（~/.gemini/settings.json）</label>
          <div class="mcp-box" id="mcpJson">${esc(mcpConfig)}</div>
          <div class="row" style="margin-top:6px;flex-wrap:wrap"><button class="btn primary sm" type="button" id="installMcp">一键写入本地 Gemini 配置</button>
            <button class="btn sm" type="button" id="copyMcp">复制 MCP 配置</button>
            <span class="hint" style="margin:0">本地接口：127.0.0.1:17654</span></div>
        </div>
        <div class="hint" style="margin-bottom:10px">
          常用终端指令示例：<br/>
          • “调用 muse_get_workspace 看看我现在有哪些群和成员”<br/>
          • “用 muse_commander_dispatch 给家族群所有人发消息：报个到”<br/>
          • “用 muse_ask_member 单独问 Astro 一个问题”
        </div>
      </div>
      <div id="cApiFields" class="${prov === 'api' ? '' : 'hidden'}">
        <div class="grid2">
          <div class="field"><label>接口地址 baseURL</label><input id="cBase" value="${esc(c.baseURL)}" /></div>
          <div class="field"><label>模型</label><input id="cModel" value="${esc(c.model)}" /></div>
        </div>
        <div class="field"><label>API Key（仅保存在本机）</label><input id="cKey" type="password" value="${esc(c.apiKey)}" placeholder="sk-..." /></div>
      </div>
      <div class="field"><label>额外指令（可选）</label><textarea id="cExtra" placeholder="例如：所有交付物用 Markdown 表格；先让副指挥审核再交给老大">${esc(c.extraPrompt)}</textarea></div>
      <div class="field"><label><input type="checkbox" id="cSum" ${c.autoSummary !== false ? 'checked' : ''} style="width:auto;margin-right:6px" />多人交付后由总指挥自动汇总</label></div>
      <div class="row" style="margin-bottom:12px"><button class="btn sm" id="cTest">测试连接</button><span id="cTestOut" style="color:var(--color-slate);font-size:13px"></span></div>
    </fieldset>
    <fieldset><legend>通用</legend>
      <div class="grid2">
        <div class="field"><label>我在群里的称呼</label><input id="sUser" value="${esc(s.userName)}" /></div>
        <div class="field"><label>新 Muse 默认网址</label><input id="sUrl" value="${esc(s.defaultMuseUrl)}" /></div>
        <div class="field"><label>单次回复超时（秒）</label><input id="sTimeout" type="number" value="${s.replyTimeoutSec}" /></div>
        <div class="field"><label>回复稳定判定（毫秒）</label><input id="sStable" type="number" value="${s.stableMs}" /></div>
        <div class="field"><label>最大接力次数</label><input id="sHops" type="number" value="${s.maxRelayHops}" /></div>
        <div class="field"><label>携带最近群消息条数</label><input id="sCtx" type="number" value="${s.contextMessages}" /></div>
      </div>
    </fieldset>
    <fieldset><legend>手机端迁移（仅限个人本地使用）</legend>
      <div class="field">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" id="migIncludeSessions" checked style="width:auto;margin:0" />
          <span>包含各 Muse 账号登录态（Cookie 与本地存储，请妥善保管文件、切勿分享或上传）</span>
        </label>
      </div>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <button class="btn primary sm" type="button" id="btnExportMobile">导出手机迁移包 (.json)</button>
        <button class="btn sm hidden" type="button" id="btnRevealMig">打开所在文件夹</button>
      </div>
      <div class="hint" id="migOut" style="margin:0;color:var(--color-slate);font-size:12px">在手机端 Muse++「设置」中导入该文件即可恢复全部账号与登录态。</div>
    </fieldset>
    <fieldset><legend>所有 Muse 的默认选择器（同一网站只需配置一次）</legend>
      ${SELECTOR_FIELDS.map(([k, label, hint]) => `
        <div class="sel-row"><span>${label}</span><input data-dsel="${k}" value="${esc(s.defaultSelectors?.[k] || '')}" placeholder="${esc(hint)}" /></div>`).join('')}
      <div class="hint" style="color:var(--color-slate);font-size:12px;margin-bottom:10px">提示：在某个 Muse 的“设置”里拾取成功后，可把选择器复制到这里，所有账号共用。</div>
    </fieldset>
    <div class="modal-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button></div>
  `, root => {
    const v = id => root.querySelector(id).value.trim();
    const collect = () => {
      const defaultSelectors = {};
      root.querySelectorAll('[data-dsel]').forEach(i => defaultSelectors[i.dataset.dsel] = i.value.trim());
      return {
        userName: v('#sUser') || '老大', defaultMuseUrl: v('#sUrl'),
        replyTimeoutSec: Number(v('#sTimeout')) || 300, stableMs: Number(v('#sStable')) || 3500,
        maxRelayHops: Number(v('#sHops')) || 6, contextMessages: Number(v('#sCtx')) || 20,
        defaultSelectors,
        commander: { provider: v('#cProvider'), geminiUrl: c.geminiUrl || 'https://gemini.google.com/app',
          name: v('#cName') || '总指挥Gemini', tag: v('#cTag'), baseURL: v('#cBase'), model: v('#cModel'),
          apiKey: v('#cKey'), extraPrompt: root.querySelector('#cExtra').value, autoSummary: root.querySelector('#cSum').checked }
      };
    };
    const syncProvider = () => {
      const p = v('#cProvider');
      root.querySelector('#cMcpFields').classList.toggle('hidden', p !== 'mcp');
      root.querySelector('#cApiFields').classList.toggle('hidden', p !== 'api');
    };
    root.querySelector('#cProvider').addEventListener('change', syncProvider);
    syncProvider();
    root.querySelector('#installMcp').onclick = async () => {
      const r = await call('mcp:install-gemini');
      if (r && r.settingsPath) toast(`已写入 ${r.settingsPath}，重启 Gemini 终端即可生效`, 'ok');
    };
    root.querySelector('#copyMcp').onclick = () => {
      navigator.clipboard.writeText(mcpConfig);
      toast('已复制 MCP 配置', 'ok');
    };
    root.querySelector('#cTest').onclick = async () => {
      const o = root.querySelector('#cTestOut');
      o.textContent = '测试中…';
      try { o.textContent = '✅ ' + (await call('commander:test', collect().commander)).slice(0, 60); }
      catch (e) { o.textContent = '❌ 失败'; }
    };
    root.querySelector('#cancel').onclick = closeModal;
    let lastMigPath = '';
    root.querySelector('#btnRevealMig').onclick = () => {
      if (lastMigPath) call('migration:reveal', lastMigPath);
    };
    root.querySelector('#btnExportMobile').onclick = async () => {
      const btn = root.querySelector('#btnExportMobile');
      const out = root.querySelector('#migOut');
      const revealBtn = root.querySelector('#btnRevealMig');
      const includeSessions = root.querySelector('#migIncludeSessions').checked;
      btn.disabled = true;
      out.textContent = '正在导出迁移包…';
      try {
        const r = await call('migration:export-mobile', { includeSessions });
        if (!r || r.canceled) {
          out.textContent = '已取消导出。';
          return;
        }
        lastMigPath = r.filePath || '';
        revealBtn.classList.toggle('hidden', !lastMigPath);
        const kb = Math.max(1, Math.round((r.sizeBytes || 0) / 1024));
        out.textContent = `已导出 ${r.museCount} 个账号、${r.groupCount} 个群聊、${r.cookieCount} 条 Cookie（${kb} KB）→ ${lastMigPath}`;
        toast('手机迁移包已导出到本机', 'ok');
      } catch (e) {
        out.textContent = '导出失败：' + (e.message || e);
        toast('导出失败', 'error');
      } finally {
        btn.disabled = false;
      }
    };
    root.querySelector('#ok').onclick = async () => {
      await call('settings:save', collect());
      closeModal(); await loadState(); toast('设置已保存', 'ok');
    };
  });
}

// ---------------- 抽屉图标 ----------------
const CLOSE_SVG = `<svg viewBox="0 0 24 24" class="ic" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const UPLOAD_SVG = `<svg viewBox="0 0 24 24" class="ic" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/></svg>`;
const FILE_SVG = `<svg viewBox="0 0 24 24" class="ic" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;
const BOOK_SVG = `<svg viewBox="0 0 24 24" class="ic" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`;
const INFO_SVG = `<svg viewBox="0 0 24 24" class="ic" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>`;

// ---------------- Muse 原生互联向导 ----------------
$('#btnPeers').addEventListener('click', () => openPeersModal());

function isPairLinked(group, a, b) {
  const links = Array.isArray(group?.peerLinks) ? group.peerLinks : [];
  return links.some(l => l && ((l.fromId === a && l.toId === b) || (l.fromId === b && l.toId === a)));
}

function openPeersModal(hubId) {
  const g = activeGroup();
  if (!g) return;
  const members = g.memberIds.map(id => museById(id)).filter(Boolean);
  if (!members.length) return toast('群里还没有 Muse 成员', 'error');
  const activeHub = members.find(m => m.id === hubId) || members[0];
  const others = members.filter(m => m.id !== activeHub.id);
  openModal(`
    <h3>Muse 互联向导 · ${esc(g.name)}</h3>
    <div class="hint" style="margin-top:-8px;margin-bottom:14px">
      选定中心账号后，点击“发起互联”会自动从中心账号生成官方邀请链接，并打开目标账号窗口供你一键确认。
      建立原生互联后，群聊提示词会自动告知成员彼此的 Muse 名称与互联状态。
    </div>
    <div class="field">
      <label>中心账号（星型拓扑，其他成员连接到此账号）</label>
      <select id="peerHub">
        ${members.map(m => `<option value="${m.id}" ${m.id === activeHub.id ? 'selected' : ''}>${esc(m.name)}${m.remoteName && m.remoteName !== m.name ? `（Muse名：${esc(m.remoteName)}）` : ''}</option>`).join('')}
      </select>
    </div>
    <div class="peer-list">
      ${others.length ? others.map(m => {
        const linked = isPairLinked(g, activeHub.id, m.id);
        return `<div class="peer-row">
          ${avatarHtml(m, 'sm')}
          <div class="grow">
            <div class="peer-title">
              <span>${esc(m.name)}</span>
              <span class="tag ${linked ? 'green' : 'outline'}">${linked ? '已互联' : '未标记'}</span>
            </div>
            <div class="peer-sub">${m.remoteName && m.remoteName !== m.name ? `Muse 名称：${esc(m.remoteName)} · ` : ''}与 ${esc(activeHub.name)} ${linked ? '已标记建立原生连接' : '尚未建立原生连接'}</div>
          </div>
          <div class="peer-ops">
            <button class="btn primary sm" data-peer-go="${m.id}">发起互联</button>
            <button class="btn sm" data-peer-mark="${m.id}">${linked ? '取消标记' : '标为已互联'}</button>
            <button class="btn sm" data-peer-perm="${m.id}">互联权限</button>
          </div>
        </div>`;
      }).join('') : '<div class="hint">群里只有 1 个成员，无需建立互联。</div>'}
    </div>
    <div class="test-out hidden" id="peerOut"></div>
    <div class="modal-foot">
      <div class="left"><button class="btn sm" id="hubPerm">打开 ${esc(activeHub.name)} 互联页</button></div>
      <button class="btn" id="closePeer">关闭</button>
    </div>
  `, root => {
    const out = root.querySelector('#peerOut');
    const show = t => { out.classList.remove('hidden'); out.textContent = t; };
    root.querySelector('#closePeer').onclick = closeModal;
    root.querySelector('#hubPerm').onclick = () => call('muse:peer-open-network', activeHub.id);
    root.querySelector('#peerHub').addEventListener('change', e => openPeersModal(e.target.value));
    root.querySelectorAll('[data-peer-perm]').forEach(b => b.onclick = () => call('muse:peer-open-network', b.dataset.peerPerm));
    root.querySelectorAll('[data-peer-mark]').forEach(b => b.onclick = async () => {
      const targetId = b.dataset.peerMark;
      const prev = Array.isArray(g.peerLinks) ? [...g.peerLinks] : [];
      const exists = isPairLinked(g, activeHub.id, targetId);
      const next = exists
        ? prev.filter(l => !((l.fromId === activeHub.id && l.toId === targetId) || (l.fromId === targetId && l.toId === activeHub.id)))
        : [...prev, { fromId: activeHub.id, toId: targetId, updatedAt: Date.now() }];
      g.peerLinks = next;
      await call('group:set-peer-links', g.id, next);
      openPeersModal(activeHub.id);
    });
    root.querySelectorAll('[data-peer-go]').forEach(b => b.onclick = async () => {
      const targetId = b.dataset.peerGo;
      const target = museById(targetId);
      b.disabled = true;
      const oldTxt = b.textContent;
      b.textContent = '生成中…';
      show(`正在从「${activeHub.name}」生成官方 Muse 互联邀请链接…`);
      try {
        const res = await call('muse:peer-create-invite', activeHub.id);
        if (res && res.url) {
          try { navigator.clipboard.writeText(res.url); } catch {}
          await call('muse:peer-open-invite', targetId, res.url);
          show(`✅ 已为「${activeHub.name} → ${target ? target.name : targetId}」打开邀请页（链接已备份到剪贴板）。\n请在弹出的窗口中点击确认，完成后回来点“标为已互联”。`);
        }
      } catch (e) {
        show('❌ ' + (e.message || e));
      } finally {
        b.disabled = false;
        b.textContent = oldTxt;
      }
    });
  });
}

// ---------------- 群文件 ----------------
$('#btnFiles').addEventListener('click', () => openFilesDrawer());

async function openFilesDrawer() {
  const g = activeGroup();
  if (!g) return;
  const files = await call('file:list', g.id);
  const size = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.ceil(n / 1024)) + ' KB';
  openDrawer(`
    <div class="drawer-head">
      <div class="drawer-title-wrap">
        <h3>群文件</h3>
        <span class="tag drawer-group-tag" title="${esc(g.name)}">${esc(g.name)}</span>
        <span class="drawer-count">${files.length} 个</span>
      </div>
      <button class="drawer-close" id="close" title="关闭（Esc）" aria-label="关闭">${CLOSE_SVG}</button>
    </div>
    <div class="drawer-toolbar">
      <div class="dropzone" id="drop" role="button" tabindex="0">
        <div class="dropzone-ic">${UPLOAD_SVG}</div>
        <div class="dropzone-title">拖拽文件到这里，或点击选择</div>
        <div class="dropzone-desc">支持 txt / md / srt / csv 等文本类文件，上传后会自动供总指挥和 Muse 检索引用</div>
        <button class="btn primary sm" type="button" id="add">选择本地文件</button>
      </div>
    </div>
    <div class="drawer-body">${files.length ? files.map(f => `
      <div class="list-item">
        <div class="list-item-ic">${FILE_SVG}</div>
        <div class="grow">
          <div class="title" title="${esc(f.name)}">${esc(f.name)}</div>
          <div class="meta-row">
            <span>${size(f.size)}</span>
            <span>·</span>
            <span>${fmtTime(f.addedAt)}</span>
            ${f.text ? '<span class="tag green">可检索</span>' : ''}
          </div>
        </div>
        <div class="list-item-ops">
          <button class="btn sm" data-ref="${f.id}" title="附带到当前输入框发送">引用发送</button>
          <button class="btn sm" data-open="${f.id}">打开位置</button>
          <button class="btn sm danger" data-del="${f.id}">删除</button>
        </div>
      </div>`).join('')
      : `<div class="drawer-empty">
          <div class="drawer-empty-ic">${FILE_SVG}</div>
          <div class="drawer-empty-title">还没有群文件</div>
          <div class="drawer-empty-desc">可以把项目素材、脚本、表格或参考文档放到这里，方便群内所有成员共享</div>
          <button class="btn sm" type="button" id="emptyAdd">上传文件</button>
        </div>`}</div>
  `, root => {
    const pickFiles = async () => {
      const added = await call('file:add', g.id, []);
      if (added && added.length) openFilesDrawer();
    };
    root.querySelector('#close').onclick = closeDrawer;
    root.querySelector('#add').onclick = e => { e.stopPropagation(); pickFiles(); };
    const emptyAdd = root.querySelector('#emptyAdd');
    if (emptyAdd) emptyAdd.onclick = pickFiles;
    const drop = root.querySelector('#drop');
    drop.addEventListener('click', pickFiles);
    drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFiles(); } });
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', async e => {
      e.preventDefault(); drop.classList.remove('over');
      const paths = [...e.dataTransfer.files].map(f => api.pathForFile(f)).filter(Boolean);
      if (paths.length) { await call('file:add', g.id, paths); openFilesDrawer(); }
    });
    root.querySelectorAll('[data-ref]').forEach(b => b.onclick = () => {
      const f = files.find(x => x.id === b.dataset.ref);
      if (f) {
        addPendingAttachments([f]);
        closeDrawer();
        input.focus();
        toast(`已添加附件：${f.name}`, 'ok');
      }
    });
    root.querySelectorAll('[data-open]').forEach(b => b.onclick = () => call('file:open', g.id, b.dataset.open));
    root.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!confirm('删除该文件？')) return;
      await call('file:remove', g.id, b.dataset.del); openFilesDrawer();
    });
  });
}

// ---------------- 知识库 ----------------
$('#btnKb').addEventListener('click', () => openKbDrawer());

async function openKbDrawer() {
  const g = activeGroup();
  if (!g) return;
  const list = await call('kb:list', g.id);
  openDrawer(`
    <div class="drawer-head">
      <div class="drawer-title-wrap">
        <h3>知识库</h3>
        <span class="tag drawer-group-tag" title="${esc(g.name)}">${esc(g.name)}</span>
        <span class="drawer-count">${list.length} 条</span>
      </div>
      <button class="drawer-close" id="close" title="关闭（Esc）" aria-label="关闭">${CLOSE_SVG}</button>
    </div>
    <div class="drawer-toolbar">
      <div class="drawer-actions">
        <button class="btn primary sm" id="new">新建资料</button>
        <button class="btn sm" id="import">导入文本文件</button>
      </div>
      <div class="drawer-note">${INFO_SVG}<span>发消息时会按相关度自动检索，并随上下文附带给总指挥与各 Muse 成员。</span></div>
    </div>
    <div class="drawer-body">${list.length ? list.map(k => `
      <div class="list-item">
        <div class="list-item-ic">${BOOK_SVG}</div>
        <div class="grow">
          <div class="title" title="${esc(k.title)}">${esc(k.title)}</div>
          <div class="desc">${esc(k.content.slice(0, 120).replace(/\s+/g, ' ')) || '（暂无正文内容）'}</div>
          <div class="meta-row"><span>${k.content.length} 字</span></div>
        </div>
        <div class="list-item-ops">
          <button class="btn sm" data-edit="${k.id}">编辑</button>
          <button class="btn sm danger" data-del="${k.id}">删除</button>
        </div>
      </div>`).join('')
      : `<div class="drawer-empty">
          <div class="drawer-empty-ic">${BOOK_SVG}</div>
          <div class="drawer-empty-title">还没有知识库资料</div>
          <div class="drawer-empty-desc">可以存放项目背景、风格规范、角色设定、素材清单等常用说明</div>
          <button class="btn primary sm" type="button" id="emptyNew">新建第一条资料</button>
        </div>`}</div>
  `, root => {
    root.querySelector('#close').onclick = closeDrawer;
    root.querySelector('#new').onclick = () => openKbEditor(g.id, null);
    const emptyNew = root.querySelector('#emptyNew');
    if (emptyNew) emptyNew.onclick = () => openKbEditor(g.id, null);
    root.querySelector('#import').onclick = async () => { await call('kb:import', g.id); openKbDrawer(); };
    root.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openKbEditor(g.id, list.find(k => k.id === b.dataset.edit)));
    root.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!confirm('删除该资料？')) return;
      await call('kb:remove', g.id, b.dataset.del); openKbDrawer();
    });
  });
}

function openKbEditor(gid, item) {
  openModal(`
    <h3>${item ? '编辑资料' : '新建资料'}</h3>
    <div class="field"><label>标题</label><input id="kTitle" value="${esc(item?.title || '')}" placeholder="例如：项目背景 / 视频风格规范" /></div>
    <div class="field"><label>内容</label><textarea id="kContent" style="min-height:320px">${esc(item?.content || '')}</textarea></div>
    <div class="modal-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button></div>
  `, root => {
    root.querySelector('#kTitle').focus();
    root.querySelector('#cancel').onclick = closeModal;
    root.querySelector('#ok').onclick = async () => {
      const data = { title: root.querySelector('#kTitle').value.trim() || '未命名资料', content: root.querySelector('#kContent').value };
      if (item) await call('kb:update', gid, item.id, data); else await call('kb:add', gid, data);
      closeModal(); openKbDrawer();
    };
  });
}

// ---------------- 主进程事件 ----------------
api.on((channel, p) => {
  switch (channel) {
    case 'message:new':
    case 'message:update': upsertMessage(p); break;
    case 'muse:busy':
      if (p.busy) state.busy.add(p.museId); else state.busy.delete(p.museId);
      renderSidebar(); break;
    case 'muse:updated': {
      const i = state.muses.findIndex(m => m.id === p.id);
      if (i >= 0) state.muses[i] = { ...state.muses[i], ...p };
      renderSidebar();
      if (state.activeGroupId && state.messages.some(m => m.senderId === p.id)) {
        renderMessages(false);
      }
      break;
    }
    case 'muse:status': if (p.error) toast(`Muse 网页加载失败：${p.error}`, 'error'); break;
    case 'muse:picked': onPicked(p); break;
    case 'workflow:updated': window.MuseWorkflowCanvas?.onWorkflowUpdated(p); break;
    case 'toast': toast(p.text, p.type); break;
  }
});

if (window.MuseWorkflowCanvas) {
  window.MuseWorkflowCanvas.init({
    getActiveGroup: activeGroup,
    getMembers: () => (activeGroup()?.memberIds || []).map(id => museById(id)).filter(Boolean),
    getMuseById: museById,
    esc,
    toast,
    openModal,
    closeModal,
    avatarHtml,
    openFile: p => call('chat:open-file', p)
  });
}

loadState().then(() => {
  if (state.muses.length) {
    call('muse:warmup', state.muses.map(m => m.id));
  }
  const first = [...state.groups].sort((a, b) => b.pinned - a.pinned)[0];
  if (first) openGroup(first.id);
});
})();
