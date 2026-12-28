// Muse++ Android 渲染逻辑（通过 AndroidBridge 与 Kotlin 主进程异步通信）
(() => {
  'use strict';

  const pending = new Map();
  let reqSeq = 0;

  function call(channel, ...args) {
    return new Promise((resolve, reject) => {
      const id = 'cb_' + (++reqSeq) + '_' + Date.now();
      pending.set(id, { resolve, reject });
      try {
        window.AndroidBridge.invoke(id, channel, JSON.stringify(args));
      } catch (e) {
        pending.delete(id);
        reject(e);
      }
    }).catch(err => {
      toast(String((err && err.message) || err), 'error');
      throw err;
    });
  }

  window.__bridgeResolve = (id, result, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (error) p.reject(new Error(error));
    else p.resolve(result);
  };

  const listeners = [];
  window.__bridgeEvent = (channel, payload) => {
    for (const fn of listeners) fn(channel, payload);
  };

  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const MUSE_SVG = `<svg viewBox="0 0 64 64" width="76%" height="76%"><path d="M21 23c0-6.2 4.9-11 11-11s11 4.8 11 11v2.6c4 3.2 6.5 8.8 6.5 15.2 0 6.5-4.6 11.2-11 11.2H25.5c-6.4 0-11-4.7-11-11.2 0-6.4 2.5-12 6.5-15.2V23z" fill="currentColor" opacity=".16"/><path d="M21 23c0-6.2 4.9-11 11-11s11 4.8 11 11v2.6c4 3.2 6.5 8.8 6.5 15.2 0 6.5-4.6 11.2-11 11.2H25.5c-6.4 0-11-4.7-11-11.2 0-6.4 2.5-12 6.5-15.2V23z" fill="none" stroke="currentColor" stroke-width="2.8"/><circle cx="27.5" cy="23.5" r="2.2" fill="currentColor"/><circle cx="36.5" cy="23.5" r="2.2" fill="currentColor"/></svg>`;
  const CMD_SVG = `<svg viewBox="0 0 64 64" width="74%" height="74%"><mask id="mCmd"><rect width="64" height="64" fill="#fff"/><ellipse cx="27" cy="33" rx="3" ry="4" fill="#000"/><ellipse cx="39" cy="33" rx="3" ry="4" fill="#000"/></mask><path d="M20 50c-8 0-13-5-13-12 0-6 4-10 9-11 0-8 6-14 14-14 6 0 11 3 13 8 1-.3 2-.4 3-.4 7 0 12 5 12 12v.5c3 1.5 5 4.5 5 8 0 5-4 9-9 9H20z" fill="currentColor" mask="url(#mCmd)"/></svg>`;

  const state = {
    settings: null,
    muses: [],
    groups: [],
    lastMessages: {},
    multiProfile: false,
    tab: 'groups',
    activeGroupId: null,
    messages: [],
    msgKeyword: '',
    busy: new Set(),
    unread: {}
  };

  function toast(text, type = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = text;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), type === 'error' ? 4500 : 2500);
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const p = n => String(n).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function fmtNum(n = 0) { return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n || 0); }
  function museById(id) { return state.muses.find(m => m.id === id); }
  function activeGroup() { return state.groups.find(g => g.id === state.activeGroupId); }
  function isCmdConfigured(c) { return !!(c && c.baseURL && c.model && (c.apiKey || /localhost|127\.0\.0\.1/.test(c.baseURL))); }

  function avatarHtml(m, cls = '') {
    if (m && m.avatar) return `<div class="avatar ${cls}"><img src="${esc(m.avatar)}" alt="" /></div>`;
    return `<div class="avatar ${cls}">${MUSE_SVG}</div>`;
  }

  function groupAvatar(g) {
    const ms = (g.memberIds || []).map(id => museById(id)).filter(Boolean).slice(0, 4);
    if (!ms.length) return `<div class="avatar">群</div>`;
    if (ms.length === 1) return avatarHtml(ms[0]);
    const cls = ms.length === 2 ? 'grid g2' : 'grid g4';
    const cells = ms.map(m => m.avatar ? `<div><img src="${esc(m.avatar)}" alt="" /></div>` : `<div>${MUSE_SVG}</div>`).join('');
    return `<div class="avatar ${cls}">${cells}</div>`;
  }

  function highlight(text) {
    let html = esc(text);
    const names = [state.settings?.commander?.name, '总指挥', '所有人', ...state.muses.map(m => m.name)]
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

  async function loadState() {
    const s = await call('state:get');
    state.settings = s.settings;
    state.muses = s.muses || [];
    state.groups = s.groups || [];
    state.lastMessages = s.lastMessages || {};
    state.multiProfile = !!s.multiProfile;
    state.busy = new Set(state.muses.filter(m => m.busy).map(m => m.id));
    $('#profileBadge').textContent = state.multiProfile ? '多账号隔离已启用' : '单容器兼容模式（建议更新系统 WebView）';
    renderHome();
    if (state.activeGroupId && !activeGroup()) closeChat();
    else if (state.activeGroupId) renderChatHead();
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('[data-tab]').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
    renderHome();
  }

  function renderHome() {
    const box = $('#homeList');
    if (state.tab === 'groups') {
      const groups = [...state.groups].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        ((state.lastMessages[b.id]?.ts || b.createdAt) - (state.lastMessages[a.id]?.ts || a.createdAt)));
      if (!groups.length) {
        box.innerHTML = `<div class="empty-box"><img src="icon.png" alt="" /><div>还没有群聊</div><div class="hint" style="margin:6px 0 14px">先添加 Muse 账号，再创建一个群把它们串联起来</div><button class="btn primary" id="emptyNewMuse">① 添加 Muse 账号</button> <button class="btn" id="emptyNewGroup">② 新建群聊</button></div>`;
        box.querySelector('#emptyNewMuse').onclick = () => openMuseSheet(null);
        box.querySelector('#emptyNewGroup').onclick = () => openGroupSheet();
        return;
      }
      const c = state.settings.commander;
      const cmdOk = isCmdConfigured(c);
      const html = groups.map(g => {
        const last = state.lastMessages[g.id];
        const unread = state.unread[g.id] || 0;
        return `<div class="card" data-group="${g.id}">
          <div class="av-wrap">${groupAvatar(g)}</div>
          <div class="card-body">
            <div class="card-row"><div class="card-title">${esc(g.name)}</div><span class="tag green">群(${g.memberIds.length})</span><span class="card-time">${fmtTime(last?.ts)}</span></div>
            <div class="card-row"><div class="card-sub">${last ? esc(last.senderName + ': ' + (last.text || '…').replace(/\s+/g, ' ')) : '点击进入群聊'}</div>${unread ? `<span class="badge-unread">${unread}</span>` : ''}${g.pinned ? '<span class="tag outline">置顶</span>' : ''}</div>
          </div>
        </div>`;
      }).join('');
      const cmdCard = `<div class="card" data-open-settings="1">
        <div class="av-wrap"><span class="dot ${cmdOk ? '' : 'off'}"></span><div class="avatar">${CMD_SVG}</div></div>
        <div class="card-body">
          <div class="card-row"><div class="card-title">${esc(c.name)}</div><span class="tag">${cmdOk ? '已配置' : '待配置'}</span></div>
          <div class="card-sub">${cmdOk ? esc(c.model) : '点击配置 OpenAI 兼容接口（不配置则默认 @ 广播）'}</div>
        </div>
      </div>`;
      box.innerHTML = html + cmdCard;
    } else {
      if (!state.muses.length) {
        box.innerHTML = `<div class="empty-box"><img src="icon.png" alt="" /><div>还没有 Muse 账号</div><div class="hint" style="margin:6px 0 14px">每个账号都会使用独立的 Cookie 与登录态</div><button class="btn primary" id="emptyAddMuse">添加 Muse 账号</button></div>`;
        box.querySelector('#emptyAddMuse').onclick = () => openMuseSheet(null);
        return;
      }
      box.innerHTML = state.muses.map(m => {
        const busy = state.busy.has(m.id);
        const uInfo = m.usageInfo;
        const uText = (uInfo && uInfo.text) || m.usageText || '';
        const pct = uInfo && typeof uInfo.percent === 'number' ? uInfo.percent : null;
        const fillW = pct !== null ? Math.max(8, Math.min(100, pct)) : (uText ? 30 : 0);
        const fillCls = uInfo && uInfo.extra ? 'purple' : (pct !== null && pct >= 85 ? 'warn' : '');
        const dotCls = busy ? 'busy' : (m.loaded || m.avatar || uText ? '' : 'off');
        return `<div class="card" data-muse-open="${m.id}">
          <div class="av-wrap"><span class="dot ${dotCls}"></span>${avatarHtml(m)}<span class="badge-m">m</span></div>
          <div class="card-body">
            <div class="card-row"><div class="card-title">${esc(m.name)}</div><span class="tag">Muse · 网页</span></div>
            <div class="card-sub">${busy ? '正在回复群消息…' : esc(m.role || '点击打开网页登录或查看')}</div>
            <div class="usage"><span class="usage-track"><span class="usage-fill ${fillCls}" style="width:${fillW}%"></span></span><span>${esc(uText || `未同步额度 · 已发 ${fmtNum(m.stats?.sentChars)} 字`)}</span></div>
            <div class="card-ops">
              <button class="btn sm" data-muse-open="${m.id}">打开网页</button>
              <button class="btn sm" data-muse-sync="${m.id}">同步</button>
              <button class="btn sm" data-muse-edit="${m.id}">设置</button>
            </div>
          </div>
        </div>`;
      }).join('');
    }
  }

  $('#homeList').addEventListener('click', async e => {
    const sync = e.target.closest('[data-muse-sync]');
    if (sync) {
      e.stopPropagation();
      const r = await call('muse:sync', sync.dataset.museSync, { forceAvatar: false });
      toast(r.ok ? `${r.hasAvatar ? '头像就绪' : '未识别头像'} · ${r.usageText || '未识别额度'}` : (r.error || '同步失败'), r.ok ? 'ok' : 'error');
      return loadState();
    }
    const edit = e.target.closest('[data-muse-edit]');
    if (edit) { e.stopPropagation(); return openMuseSheet(museById(edit.dataset.museEdit)); }
    const openM = e.target.closest('[data-muse-open]');
    if (openM) { e.stopPropagation(); return call('muse:open', openM.dataset.museOpen); }
    const g = e.target.closest('[data-group]');
    if (g) return openChat(g.dataset.group);
    if (e.target.closest('[data-open-settings]')) return openSettingsSheet();
  });

  document.querySelectorAll('[data-tab]').forEach(el => el.addEventListener('click', () => switchTab(el.dataset.tab)));
  $('#bnavSettings').onclick = () => openSettingsSheet();
  $('#btnHomeSettings').onclick = () => openSettingsSheet();
  $('#btnHomeAdd').onclick = () => state.tab === 'muses' ? openMuseSheet(null) : openAddMenuSheet();

  // ---------------- 群聊 ----------------
  async function openChat(id) {
    state.activeGroupId = id;
    state.unread[id] = 0;
    state.msgKeyword = '';
    $('#msgSearch').value = '';
    $('#msgSearchStrip').classList.add('hidden');
    state.messages = await call('group:messages', id);
    $('#homePage').classList.add('hidden');
    $('#chatPage').classList.remove('hidden');
    renderChatHead();
    renderMessages(true);
    const g = activeGroup();
    if (g && g.memberIds.length) call('muse:warmup', g.memberIds);
  }

  function closeChat() {
    state.activeGroupId = null;
    $('#chatPage').classList.add('hidden');
    $('#homePage').classList.remove('hidden');
    renderHome();
  }

  function renderChatHead() {
    const g = activeGroup();
    if (!g) return;
    $('#chatTitle').textContent = `${g.name} (${g.memberIds.length})`;
    const cmdOk = isCmdConfigured(state.settings.commander);
    $('#chatSub').textContent = g.mode === 'broadcast'
      ? '广播模式 · 每条消息发给全部成员'
      : (cmdOk ? `总指挥模式 · ${state.settings.commander.name}` : '未配置总指挥 API · 默认广播给所有成员');
    updateStopChip();
  }

  function updateStopChip() {
    const running = state.messages.some(m => m.status === 'pending' || m.status === 'streaming');
    $('#chipStop').classList.toggle('hidden', !running);
  }

  function msgHtml(m) {
    if (m.senderType === 'system') return `<div class="msg system" data-id="${m.id}"><div class="sys">${esc(m.text)}</div></div>`;
    if (m.senderType === 'user') {
      return `<div class="msg self" data-id="${m.id}"><div class="msg-main"><div class="bubble">${highlight(m.text)}</div></div></div>`;
    }
    const isCmd = m.senderType === 'commander';
    const muse = isCmd ? null : museById(m.senderId);
    const av = isCmd ? `<div class="avatar sm">${CMD_SVG}</div>` : avatarHtml(muse || { name: m.senderName }, 'sm');
    const tag = isCmd ? esc(state.settings.commander.tag || 'Dot') : 'Muse';
    const body = m.status === 'pending'
      ? `<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>`
      : `<div class="bubble ${m.status === 'error' ? 'error' : ''} ${m.status === 'timeout' ? 'timeout' : ''}">${highlight(m.text)}</div>`;
    const actions = (m.status === 'pending' || m.status === 'streaming') ? '' : `<div class="msg-actions">
      <button data-copy="${m.id}">复制</button>
      ${muse && (m.status === 'error' || m.status === 'timeout') ? `<button class="pull-btn" data-pull="${m.id}">拉取最新回复</button>` : ''}
      ${muse ? `<button data-open-muse="${muse.id}">打开网页</button><button data-mention="${esc(muse.name)}">@Ta</button>` : ''}
    </div>`;
    return `<div class="msg" data-id="${m.id}">${av}<div class="msg-main"><div class="meta">${esc(m.senderName)} <span class="tag">${tag}</span><span class="time">${fmtTime(m.ts)}</span></div>${body}${actions}</div></div>`;
  }

  function renderMessages(scrollBottom = false) {
    const box = $('#messages');
    const kw = state.msgKeyword.trim().toLowerCase();
    const list = kw ? state.messages.filter(m => (m.text || '').toLowerCase().includes(kw) || (m.senderName || '').toLowerCase().includes(kw)) : state.messages;
    box.innerHTML = list.length ? list.map(msgHtml).join('') : `<div class="empty-box">${kw ? '没有匹配的消息' : '发一条消息试试吧，比如“@所有人 报个到”'}</div>`;
    if (scrollBottom) box.scrollTop = box.scrollHeight;
    updateStopChip();
  }

  function upsertMessage(m) {
    state.lastMessages[m.groupId] = m;
    if (m.groupId !== state.activeGroupId) {
      if (m.senderType !== 'user' && m.status === 'done') state.unread[m.groupId] = (state.unread[m.groupId] || 0) + 1;
      return renderHome();
    }
    const i = state.messages.findIndex(x => x.id === m.id);
    if (i >= 0) state.messages[i] = m; else state.messages.push(m);
    const box = $('#messages');
    const el = box.querySelector(`[data-id="${m.id}"]`);
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    if (el && !state.msgKeyword) {
      el.outerHTML = msgHtml(m);
      if (nearBottom) box.scrollTop = box.scrollHeight;
      updateStopChip();
    } else renderMessages(nearBottom);
  }

  $('#messages').addEventListener('click', async e => {
    const pull = e.target.closest('[data-pull]');
    if (pull) {
      const g = activeGroup(); if (!g) return;
      pull.textContent = '拉取中…'; pull.disabled = true;
      try { await call('group:pull-reply', g.id, pull.dataset.pull); toast('已同步最新回复', 'ok'); }
      finally { pull.textContent = '拉取最新回复'; pull.disabled = false; }
      return;
    }
    const c = e.target.closest('[data-copy]');
    if (c) { const m = state.messages.find(x => x.id === c.dataset.copy); await call('clipboard:copy', m?.text || ''); return toast('已复制', 'ok'); }
    const o = e.target.closest('[data-open-muse]');
    if (o) return call('muse:open', o.dataset.openMuse);
    const t = e.target.closest('[data-mention]');
    if (t) insertText('@' + t.dataset.mention + ' ');
  });

  $('#btnBack').onclick = closeChat;
  $('#btnSearch').onclick = () => { $('#msgSearchStrip').classList.toggle('hidden'); if (!$('#msgSearchStrip').classList.contains('hidden')) $('#msgSearch').focus(); };
  $('#btnSearchClose').onclick = () => { state.msgKeyword = ''; $('#msgSearch').value = ''; $('#msgSearchStrip').classList.add('hidden'); renderMessages(); };
  $('#msgSearch').addEventListener('input', e => { state.msgKeyword = e.target.value; renderMessages(); });
  $('#chipFiles').onclick = () => openFilesSheet();
  $('#chipKb').onclick = () => openKbSheet();
  $('#chipMentionAll').onclick = () => insertText('@所有人 ');
  $('#chipStop').onclick = () => { const g = activeGroup(); if (g) call('group:stop', g.id); };
  $('#btnGroupMore').onclick = () => openGroupSettingsSheet();

  const input = $('#input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; }
  function insertText(txt) {
    const s = input.selectionStart || input.value.length;
    input.value = input.value.slice(0, s) + txt + input.value.slice(input.selectionEnd || s);
    input.focus(); autosize(); updateMentionBar();
  }
  function updateMentionBar() {
    const strip = $('#mentionStrip');
    const before = input.value.slice(0, input.selectionStart || 0);
    const m = before.match(/@([^\s@]*)$/);
    const g = activeGroup();
    if (!m || !g) { strip.classList.add('hidden'); return; }
    const q = m[1].toLowerCase();
    const list = [{ name: '所有人' }, { name: state.settings.commander.name }, ...g.memberIds.map(id => museById(id)).filter(Boolean)]
      .filter(x => x.name.toLowerCase().includes(q));
    if (!list.length) { strip.classList.add('hidden'); return; }
    strip.classList.remove('hidden');
    strip.innerHTML = list.map(x => `<button class="mchip" data-mname="${esc(x.name)}">@${esc(x.name)}</button>`).join('');
  }
  $('#mentionStrip').addEventListener('click', e => {
    const b = e.target.closest('[data-mname]');
    if (!b) return;
    const pos = input.selectionStart || input.value.length;
    const replaced = input.value.slice(0, pos).replace(/@([^\s@]*)$/, '@' + b.dataset.mname + ' ');
    input.value = replaced + input.value.slice(pos);
    input.focus(); autosize(); $('#mentionStrip').classList.add('hidden');
  });
  input.addEventListener('input', () => { autosize(); updateMentionBar(); });
  $('#btnSend').onclick = async () => {
    const g = activeGroup();
    const text = input.value.trim();
    if (!g || !text) return;
    input.value = ''; autosize(); $('#mentionStrip').classList.add('hidden');
    await call('group:send', g.id, text);
  };

  // ---------------- 底部抽屉 ----------------
  function openSheet(html, onMount) {
    $('#sheet').innerHTML = html;
    $('#sheetMask').classList.remove('hidden');
    onMount && onMount($('#sheet'));
  }
  function closeSheet() { $('#sheetMask').classList.add('hidden'); $('#sheet').innerHTML = ''; }
  $('#sheetMask').addEventListener('click', e => { if (e.target.id === 'sheetMask') closeSheet(); });

  window.__onBack = () => {
    if (!$('#sheetMask').classList.contains('hidden')) { closeSheet(); return true; }
    if (state.activeGroupId) { closeChat(); return true; }
    return false;
  };

  function openAddMenuSheet() {
    openSheet(`<h3>新建</h3>
      <button class="btn primary block" id="mNewGroup" style="margin-bottom:10px">新建群聊</button>
      <button class="btn block" id="mNewMuse" style="margin-bottom:10px">添加 Muse 账号</button>
      <button class="btn ghost block" id="mClose">取消</button>`, root => {
      root.querySelector('#mNewGroup').onclick = () => openGroupSheet();
      root.querySelector('#mNewMuse').onclick = () => openMuseSheet(null);
      root.querySelector('#mClose').onclick = closeSheet;
    });
  }

  function memberPicker(selected = []) {
    if (!state.muses.length) return `<div class="hint">请先添加 Muse 账号</div>`;
    return `<div class="member-pick">${state.muses.map(m => `
      <label class="${selected.includes(m.id) ? 'on' : ''}"><input type="checkbox" value="${m.id}" ${selected.includes(m.id) ? 'checked' : ''} />${avatarHtml(m, 'sm')}<span>${esc(m.name)}</span></label>`).join('')}</div>`;
  }
  function bindPicker(root) { root.querySelectorAll('.member-pick input').forEach(cb => cb.onchange = () => cb.parentElement.classList.toggle('on', cb.checked)); }
  function pickedIds(root) { return [...root.querySelectorAll('.member-pick input:checked')].map(x => x.value); }

  function openGroupSheet() {
    openSheet(`<h3>新建群聊</h3>
      <div class="field"><label>群名称</label><input id="gName" placeholder="例如：家族群" /></div>
      <div class="field"><label>选择成员</label>${memberPicker(state.muses.map(m => m.id))}</div>
      <div class="sheet-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">创建</button></div>`, root => {
      bindPicker(root);
      root.querySelector('#cancel').onclick = closeSheet;
      root.querySelector('#ok').onclick = async () => {
        const g = await call('group:add', { name: root.querySelector('#gName').value.trim() || '新群聊', memberIds: pickedIds(root) });
        closeSheet(); await loadState(); openChat(g.id);
      };
    });
  }

  function openGroupSettingsSheet() {
    const g = activeGroup(); if (!g) return;
    openSheet(`<h3>群设置</h3>
      <div class="field"><label>群名称</label><input id="gName" value="${esc(g.name)}" /></div>
      <div class="field"><label>协作模式</label>
        <select id="gMode"><option value="commander" ${g.mode !== 'broadcast' ? 'selected' : ''}>总指挥模式（未配 API 时自动广播）</option><option value="broadcast" ${g.mode === 'broadcast' ? 'selected' : ''}>广播模式</option></select></div>
      <div class="field"><label>群成员</label>${memberPicker(g.memberIds)}</div>
      <div class="field"><label><input type="checkbox" id="gPin" ${g.pinned ? 'checked' : ''} style="width:auto;margin-right:6px" />置顶该群</label></div>
      <div class="sheet-foot">
        <button class="btn danger sm" id="del">删除群</button><button class="btn sm" id="clear">清空记录</button>
        <button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button>
      </div>`, root => {
      bindPicker(root);
      root.querySelector('#cancel').onclick = closeSheet;
      root.querySelector('#ok').onclick = async () => {
        await call('group:update', g.id, { name: root.querySelector('#gName').value.trim() || g.name, mode: root.querySelector('#gMode').value, pinned: root.querySelector('#gPin').checked, memberIds: pickedIds(root) });
        closeSheet(); await loadState(); toast('已保存', 'ok');
      };
      root.querySelector('#clear').onclick = async () => { if (!confirm('清空全部聊天记录？')) return; await call('group:clear', g.id); state.messages = []; closeSheet(); renderMessages(); };
      root.querySelector('#del').onclick = async () => { if (!confirm(`删除群「${g.name}」？`)) return; await call('group:remove', g.id); closeSheet(); closeChat(); await loadState(); };
    });
  }

  const SEL_FIELDS = [
    ['input', '输入框'], ['sendButton', '发送按钮'], ['assistantMessage', 'AI 回复'],
    ['generating', '生成中'], ['usage', '额度'], ['avatar', '头像']
  ];

  function openMuseSheet(muse) {
    const isNew = !muse;
    const m = muse || { name: '', role: '', url: state.settings.defaultMuseUrl, avatar: '', avatarSource: '', selectors: {} };
    let avatar = m.avatar, avatarSource = m.avatarSource || '';
    openSheet(`<h3>${isNew ? '添加 Muse 账号' : '设置：' + esc(m.name)}</h3>
      <div class="row" style="margin-bottom:12px"><div id="avPrev">${avatarHtml({ ...m, avatar })}</div>
        <button class="btn sm" id="avBtn">从相册选头像</button>
        ${isNew ? '' : `<button class="btn sm" id="syncBtn">立即同步头像/额度</button>`}</div>
      <div class="field"><label>名称（群里 @ 用）</label><input id="mName" value="${esc(m.name)}" placeholder="例如：Astro" /></div>
      <div class="field"><label>网页地址</label><input id="mUrl" value="${esc(m.url)}" /></div>
      <div class="field"><label>角色 / 职责</label><textarea id="mRole" placeholder="例如：负责文案与润色">${esc(m.role)}</textarea></div>
      ${isNew ? `<div class="hint">保存后将打开独立隔离的登录网页（Multi-Profile），登录后即可在群里协作。</div>` : `
      <div class="field"><label>高级选择器（留空自动识别）</label>
        ${SEL_FIELDS.map(([k, label]) => `<div class="sel-row"><span>${label}</span><input data-sel="${k}" value="${esc(m.selectors?.[k] || '')}" placeholder="留空自动" /><button class="btn sm" data-pick="${k}">拾取</button></div>`).join('')}
        <button class="btn sm" id="testSel">检测识别结果</button>
        <div class="test-out hidden" id="testOut"></div>
      </div>`}
      <div class="sheet-foot">
        ${isNew ? '' : `<button class="btn danger sm" id="del">删除</button><button class="btn sm" id="logout">退出登录</button><button class="btn sm" id="openWeb">打开网页</button>`}
        <button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">${isNew ? '保存并去登录' : '保存'}</button>
      </div>`, root => {
      const out = root.querySelector('#testOut');
      const show = t => { if (out) { out.classList.remove('hidden'); out.textContent = t; } };
      const collect = () => {
        const selectors = {};
        root.querySelectorAll('[data-sel]').forEach(i => selectors[i.dataset.sel] = i.value.trim());
        return { name: root.querySelector('#mName').value.trim(), url: root.querySelector('#mUrl').value.trim(), role: root.querySelector('#mRole').value.trim(), avatar, avatarSource, ...(isNew ? {} : { selectors }) };
      };
      root.querySelector('#avBtn').onclick = async () => {
        const a = await call('muse:avatar');
        if (a) { avatar = a; avatarSource = 'manual'; root.querySelector('#avPrev').innerHTML = avatarHtml({ avatar }); }
      };
      root.querySelector('#cancel').onclick = closeSheet;
      root.querySelector('#ok').onclick = async () => {
        const d = collect();
        if (!d.name) return toast('请填写名称', 'error');
        if (isNew) {
          const created = await call('muse:add', d);
          closeSheet(); await loadState(); call('muse:open', created.id);
        } else {
          await call('muse:update', m.id, d);
          if (d.url !== m.url) call('muse:reload', m.id, d.url);
          closeSheet(); await loadState(); toast('已保存', 'ok');
        }
      };
      if (isNew) return;
      root.querySelector('#syncBtn').onclick = async () => {
        await call('muse:update', m.id, collect());
        show('同步中…');
        const r = await call('muse:sync', m.id, { forceAvatar: true });
        await loadState();
        const latest = museById(m.id);
        if (latest && latest.avatar) { avatar = latest.avatar; avatarSource = latest.avatarSource; root.querySelector('#avPrev').innerHTML = avatarHtml(latest); }
        show(`头像：${r.hasAvatar ? '已同步' : '未识别'}\n额度：${r.usageText || '未识别'}`);
      };
      root.querySelectorAll('[data-pick]').forEach(b => b.onclick = async () => {
        await call('muse:update', m.id, collect());
        closeSheet();
        await call('muse:pick', m.id, b.dataset.pick);
        toast('请在网页中点击目标元素完成拾取', 'ok');
      });
      root.querySelector('#testSel').onclick = async () => {
        await call('muse:update', m.id, collect());
        show('检测中…');
        const r = await call('muse:test', m.id);
        show(`输入框：${r.input ? '找到' : '未找到'}\n通用回复：${r.universalText || '（空）'} (${r.universalSource})\n头像：${r.hasAvatar ? '已识别' : '未识别'}\n额度：${r.usage || '（空）'}`);
      };
      root.querySelector('#openWeb').onclick = () => { closeSheet(); call('muse:open', m.id); };
      root.querySelector('#logout').onclick = async () => { if (!confirm('清除该账号登录状态？')) return; await call('muse:logout', m.id); toast('已退出登录', 'ok'); };
      root.querySelector('#del').onclick = async () => { if (!confirm(`删除「${m.name}」？`)) return; await call('muse:remove', m.id); closeSheet(); await loadState(); };
    });
  }

  function openSettingsSheet() {
    const s = state.settings, c = s.commander;
    openSheet(`<h3>设置</h3>
      <div class="field" style="padding:12px;border:1px solid #e5e7eb;border-radius:10px;background:#f8fafc;margin-bottom:14px">
        <label style="margin-bottom:6px">从电脑迁移（恢复账号与登录态）</label>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn primary sm" id="impMigration">导入电脑迁移包 (.json)</button>
        </div>
        <div class="hint" style="margin:6px 0 0">${state.multiProfile === false ? '提示：当前系统 WebView 不支持多账号隔离，请先在应用商店升级 Android System WebView。' : '在电脑端「设置 → 手机端迁移」导出的 JSON 文件，导入后可恢复全部 Muse 账号、群聊与 Cookie 登录态。'}</div>
      </div>
      <div class="field"><label>总指挥名称</label><input id="cName" value="${esc(c.name)}" /></div>
      <div class="field"><label>接口地址 baseURL（OpenAI 兼容，留空 Key 则群聊默认广播）</label><input id="cBase" value="${esc(c.baseURL)}" /></div>
      <div class="field"><label>模型名称</label><input id="cModel" value="${esc(c.model)}" placeholder="如 gpt-4o-mini / deepseek-chat / gemini-2.5-flash" /></div>
      <div class="field"><label>API Key（仅保存在手机本地）</label><input id="cKey" type="password" value="${esc(c.apiKey)}" placeholder="sk-..." /></div>
      <div class="field"><label>额外指令</label><textarea id="cExtra">${esc(c.extraPrompt)}</textarea></div>
      <div class="row" style="margin-bottom:12px"><button class="btn sm" id="cTest">测试连接</button><span class="hint" id="cTestOut" style="margin:0"></span></div>
      <div class="field"><label>我在群里的称呼</label><input id="sUser" value="${esc(s.userName)}" /></div>
      <div class="field"><label>新 Muse 默认网址</label><input id="sUrl" value="${esc(s.defaultMuseUrl)}" /></div>
      <div class="row">
        <div class="field grow"><label>回复超时(秒)</label><input id="sTimeout" type="number" value="${s.replyTimeoutSec}" /></div>
        <div class="field grow"><label>最大接力次数</label><input id="sHops" type="number" value="${s.maxRelayHops}" /></div>
      </div>
      <div class="sheet-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button></div>`, root => {
      const v = id => root.querySelector(id).value.trim();
      const collect = () => ({
        userName: v('#sUser') || '老大', defaultMuseUrl: v('#sUrl') || 'https://muse.ai/',
        replyTimeoutSec: Number(v('#sTimeout')) || 300, maxRelayHops: Number(v('#sHops')) || 6,
        commander: { name: v('#cName') || '总指挥 Bot', baseURL: v('#cBase'), model: v('#cModel'), apiKey: v('#cKey'), extraPrompt: root.querySelector('#cExtra').value }
      });
      root.querySelector('#cTest').onclick = async () => {
        const o = root.querySelector('#cTestOut'); o.textContent = '测试中…';
        try { o.textContent = '✅ ' + String(await call('commander:test', collect().commander)).slice(0, 40); }
        catch { o.textContent = '❌ 连接失败'; }
      };
      root.querySelector('#impMigration').onclick = async () => {
        const btn = root.querySelector('#impMigration');
        btn.disabled = true;
        try {
          const r = await call('migration:import');
          if (!r || r.canceled) return;
          closeSheet();
          await loadState();
          toast(`已导入 ${r.museCount} 个账号、${r.groupCount} 个群聊、${r.cookieCount} 条登录 Cookie`, 'ok');
        } catch (e) {
          toast('导入失败：' + (e.message || e), 'error');
        } finally {
          btn.disabled = false;
        }
      };
      root.querySelector('#cancel').onclick = closeSheet;
      root.querySelector('#ok').onclick = async () => { await call('settings:save', collect()); closeSheet(); await loadState(); toast('已保存', 'ok'); };
    });
  }

  async function openFilesSheet() {
    const g = activeGroup(); if (!g) return;
    const files = await call('file:list', g.id);
    const sz = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
    openSheet(`<h3>群文件 · ${esc(g.name)}</h3>
      <button class="btn primary sm" id="addF" style="margin-bottom:12px">+ 添加文件</button>
      ${files.length ? files.map(f => `<div class="list-item"><div class="grow"><div class="title">${esc(f.name)}</div><div class="desc">${sz(f.size)}${f.text ? ' · 可检索' : ''}</div></div><button class="btn danger sm" data-df="${f.id}">删除</button></div>`).join('') : '<div class="hint">暂无群文件</div>'}
      <div class="sheet-foot"><button class="btn" id="close">关闭</button></div>`, root => {
      root.querySelector('#close').onclick = closeSheet;
      root.querySelector('#addF').onclick = async () => { await call('file:add', g.id); openFilesSheet(); };
      root.querySelectorAll('[data-df]').forEach(b => b.onclick = async () => { await call('file:remove', g.id, b.dataset.df); openFilesSheet(); });
    });
  }

  async function openKbSheet() {
    const g = activeGroup(); if (!g) return;
    const list = await call('kb:list', g.id);
    openSheet(`<h3>知识库 · ${esc(g.name)}</h3>
      <div class="row" style="margin-bottom:12px"><button class="btn primary sm" id="addK">+ 新建资料</button><button class="btn sm" id="impK">导入文本文件</button></div>
      ${list.length ? list.map(k => `<div class="list-item"><div class="grow"><div class="title">${esc(k.title)}</div><div class="desc">${k.content.length} 字</div></div><button class="btn sm" data-ek="${k.id}">编辑</button><button class="btn danger sm" data-dk="${k.id}">删除</button></div>`).join('') : '<div class="hint">暂无资料，可放背景说明或风格规范</div>'}
      <div class="sheet-foot"><button class="btn" id="close">关闭</button></div>`, root => {
      root.querySelector('#close').onclick = closeSheet;
      root.querySelector('#addK').onclick = () => openKbEdit(g.id, null);
      root.querySelector('#impK').onclick = async () => { await call('kb:import', g.id); openKbSheet(); };
      root.querySelectorAll('[data-ek]').forEach(b => b.onclick = () => openKbEdit(g.id, list.find(x => x.id === b.dataset.ek)));
      root.querySelectorAll('[data-dk]').forEach(b => b.onclick = async () => { await call('kb:remove', g.id, b.dataset.dk); openKbSheet(); });
    });
  }

  function openKbEdit(gid, item) {
    openSheet(`<h3>${item ? '编辑资料' : '新建资料'}</h3>
      <div class="field"><label>标题</label><input id="kTitle" value="${esc(item?.title || '')}" /></div>
      <div class="field"><label>内容</label><textarea id="kContent" style="min-height:180px">${esc(item?.content || '')}</textarea></div>
      <div class="sheet-foot"><button class="btn" id="cancel">取消</button><button class="btn primary" id="ok">保存</button></div>`, root => {
      root.querySelector('#cancel').onclick = () => openKbSheet();
      root.querySelector('#ok').onclick = async () => {
        const d = { title: root.querySelector('#kTitle').value.trim() || '未命名资料', content: root.querySelector('#kContent').value };
        if (item) await call('kb:update', gid, item.id, d); else await call('kb:add', gid, d);
        openKbSheet();
      };
    });
  }

  listeners.push((ch, p) => {
    switch (ch) {
      case 'message:new':
      case 'message:update': upsertMessage(p); break;
      case 'muse:busy':
        if (p.busy) state.busy.add(p.museId); else state.busy.delete(p.museId);
        if (!state.activeGroupId) renderHome();
        break;
      case 'muse:updated': {
        const i = state.muses.findIndex(m => m.id === p.id);
        if (i >= 0) state.muses[i] = { ...state.muses[i], ...p };
        if (!state.activeGroupId) renderHome();
        else if (state.messages.some(m => m.senderId === p.id)) renderMessages(false);
        break;
      }
      case 'muse:picked':
        if (p.selector && p.museId) {
          const m = museById(p.museId);
          if (m) {
            const sel = { ...(m.selectors || {}), [p.mode]: p.selector };
            call('muse:update', m.id, { selectors: sel }).then(() => {
              toast(`已拾取 ${p.mode}：${p.selector}`, 'ok');
              loadState();
            });
          }
        }
        break;
      case 'toast': toast(p.text, p.type); break;
    }
  });

  loadState();
})();
