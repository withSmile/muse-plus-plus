// Gemini 网页版总指挥驱动：内置独立会话窗口操作 gemini.google.com，支持任务拆解、@指派与生图提取
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { getIconPath } = require('./paths');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const ICON_PATH = getIconPath();

// 注入到 Gemini 网页中的辅助脚本
const GEMINI_HELPERS = String.raw`
(() => {
  if (window.__museppGemini && window.__museppGemini.v === 1) return;
  const visible = el => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const qsa = (sel, root = document) => { try { return Array.from(root.querySelectorAll(sel)); } catch { return []; } };
  const textOf = el => (el ? (el.innerText || el.textContent || '') : '').replace(/\u00a0/g, ' ').trim();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

  const INPUT_CANDIDATES = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'textarea'
  ];
  const SEND_CANDIDATES = [
    'button.send-button',
    'button[aria-label*="Send message" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="发送"]',
    'button[mattooltip*="Send" i]',
    'button[mattooltip*="发送"]'
  ];
  const STOP_CANDIDATES = [
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止"]',
    '.stop-icon',
    'mat-progress-bar',
    '[aria-busy="true"]'
  ];
  const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'PATH', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'MAT-ICON', 'MESSAGE-ACTIONS']);

  function findInput() {
    for (const c of INPUT_CANDIDATES) {
      const list = qsa(c).filter(visible);
      if (list.length) return list.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    }
    return null;
  }

  function findSend() {
    for (const c of SEND_CANDIDATES) {
      const list = qsa(c).filter(visible);
      if (list.length) return list[list.length - 1];
    }
    return null;
  }

  function isGenerating() {
    if (STOP_CANDIDATES.some(c => qsa(c).some(visible))) return true;
    return qsa('button').some(b => visible(b) && /^(停止回答|停止生成|停止|Stop response|Stop)$/i.test(textOf(b)));
  }

  function extractCleanText(el) {
    if (!el) return '';
    const pieces = [];
    const BLOCK = new Set(['P', 'DIV', 'LI', 'BR', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE']);
    function walk(n) {
      if (n.nodeType === 3) { pieces.push(n.nodeValue || ''); return; }
      if (n.nodeType !== 1) return;
      if (SKIP_TAGS.has(n.tagName)) return;
      if (n.getAttribute('role') === 'button') return;
      if (n.getAttribute('aria-hidden') === 'true') return;
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden') return;
      if (n.tagName === 'BR') { pieces.push('\n'); return; }
      const b = BLOCK.has(n.tagName);
      if (b && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
      for (const ch of n.childNodes) walk(ch);
      if (b && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
    }
    walk(el);
    return pieces.join('').replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractImages(root) {
    if (!root) return [];
    const out = [];
    const seen = new Set();
    for (const img of qsa('img', root)) {
      if (!visible(img)) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) continue;
      const src = img.currentSrc || img.src || '';
      if (!src || seen.has(src)) continue;
      if (/(?:avatar|profile|favicon|logo|google_?icon)/i.test(src)) continue;
      seen.add(src);
      if (/^data:image\//i.test(src)) {
        out.push({ dataUrl: src });
      } else if (/^blob:/i.test(src)) {
        try {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth || Math.round(r.width);
          c.height = img.naturalHeight || Math.round(r.height);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          out.push({ dataUrl: c.toDataURL('image/png') });
        } catch {}
      } else if (/^https?:\/\//i.test(src)) {
        out.push({ url: src });
      }
    }
    return out;
  }

  function findResponses() {
    const list = qsa('model-response');
    if (list.length) return list;
    return qsa('[data-test-id*="model-response" i], .model-response-text');
  }

  function snapshot(sentText) {
    const responses = findResponses();
    let text = '';
    let images = [];
    if (responses.length) {
      const last = responses[responses.length - 1];
      const contentEl = last.querySelector('message-content, .markdown, .model-response-text') || last;
      text = extractCleanText(contentEl);
      images = extractImages(last);
    } else if (sentText) {
      // 锚点后置文本兜底
      const needle = norm(sentText).slice(0, 40);
      if (needle.length >= 4) {
        const nodes = qsa('div, p, user-query');
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (norm(textOf(nodes[i])).includes(needle)) {
            let sib = nodes[i].nextElementSibling;
            const buf = [];
            while (sib) {
              const t = extractCleanText(sib);
              if (t) buf.push(t);
              images.push(...extractImages(sib));
              sib = sib.nextElementSibling;
            }
            if (buf.length || images.length) { text = buf.join('\n').trim(); break; }
          }
        }
      }
    }
    return {
      count: responses.length,
      text,
      images,
      generating: isGenerating(),
      loggedIn: !!findInput(),
      url: location.href
    };
  }

  window.__museppGemini = {
    v: 1,
    snapshot,
    hasInput() { return !!findInput(); },
    focusAndClear() {
      const el = findInput();
      if (!el) return { ok: false, error: '未找到 Gemini 输入框，请确认已在 Gemini 网页窗口中登录 Google 账号' };
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
      }
      return { ok: true };
    },
    inputText() {
      const el = findInput();
      return el ? (el.value !== undefined && el.tagName !== 'DIV' ? el.value : textOf(el)) : '';
    },
    clickSend() {
      const b = findSend();
      if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') { b.click(); return true; }
      return false;
    }
  };
})();
`;

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * 解析 Gemini 网页版总指挥的回复（纯函数，可在无 Electron 环境下单测）
 * 优先解析 JSON（支持 markdown 代码块），否则从自然语言回复里提取 @成员 指派。
 */
function parseGeminiCommanderOutput(rawText, members = []) {
  const raw = String(rawText || '').trim();
  const names = new Set(members.map(m => m.name));
  const sortedNames = members.map(m => m.name).filter(Boolean).sort((a, b) => b.length - a.length);

  const normalizeAssignments = list => (Array.isArray(list) ? list : [])
    .filter(a => a && names.has(String(a.member).replace(/^@/, '').trim()) && String(a.task || '').trim())
    .map(a => ({ member: String(a.member).replace(/^@/, '').trim(), task: String(a.task).trim() }));

  // 1) 尝试解析 ```json ... ``` 或裸 JSON
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  const brace = raw.match(/\{[\s\S]*\}/);
  if (brace && brace[0]) candidates.push(brace[0].trim());
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && ('reply' in obj || 'assignments' in obj)) {
        return {
          reply: String(obj.reply || '').trim(),
          assignments: normalizeAssignments(obj.assignments)
        };
      }
    } catch {}
  }

  // 2) 自然语言回退：按行识别 @成员名 作为任务指派
  const assignments = [];
  if (sortedNames.length) {
    const lineRe = new RegExp(`^\\s*(?:[-*\\d.、]+\\s*)?@(${sortedNames.map(escapeRe).join('|')})[\\s:：,，-]*(.*)$`);
    for (const line of raw.split(/\n+/)) {
      const m = line.match(lineRe);
      if (m) {
        const member = m[1];
        const task = (m[2] || '').trim() || raw;
        if (!assignments.some(x => x.member === member && x.task === task)) {
          assignments.push({ member, task });
        }
      }
    }
  }
  return { reply: raw, assignments };
}

class GeminiCommander {
  constructor() {
    this.win = null;
    this.queue = Promise.resolve();
    this.quitting = false;
    this.imagesDir = '';
  }

  init(userDataDir) {
    this.imagesDir = path.join(userDataDir, 'chat-images');
    fs.mkdirSync(this.imagesDir, { recursive: true });
  }

  _electron() {
    return require('electron');
  }

  isLoaded() {
    return !!(this.win && !this.win.isDestroyed());
  }

  ensureWindow(url = 'https://gemini.google.com/app') {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const { BrowserWindow } = this._electron();
    const opts = {
      width: 1180,
      height: 860,
      show: false,
      title: 'Gemini 总指挥 · 网页版',
      backgroundColor: '#f8fafc',
      autoHideMenuBar: true,
      webPreferences: {
        partition: 'persist:commander-gemini',
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    };
    if (fs.existsSync(ICON_PATH)) opts.icon = ICON_PATH;
    const win = new BrowserWindow(opts);
    win.on('close', e => {
      if (!this.quitting) { e.preventDefault(); win.hide(); }
    });
    win.on('closed', () => { this.win = null; });
    win.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: { partition: 'persist:commander-gemini' }
      }
    }));
    win.loadURL(url || 'https://gemini.google.com/app').catch(() => {});
    this.win = win;
    return win;
  }

  openWindow(url) {
    const win = this.ensureWindow(url);
    win.show();
    win.focus();
  }

  reload(url) {
    const win = this.ensureWindow(url);
    if (url) win.loadURL(url); else win.reload();
  }

  async _exec(url, code) {
    const win = this.ensureWindow(url);
    const wc = win.webContents;
    if (wc.isLoading()) await new Promise(r => wc.once('did-stop-loading', r));
    await wc.executeJavaScript(GEMINI_HELPERS, true);
    return wc.executeJavaScript(code, true);
  }

  async _saveImages(win, rawImages) {
    if (!Array.isArray(rawImages) || !rawImages.length || !this.imagesDir) return [];
    const saved = [];
    for (const item of rawImages) {
      try {
        let buf = null;
        let ext = 'png';
        if (item.dataUrl && /^data:image\//i.test(item.dataUrl)) {
          const m = item.dataUrl.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
          if (!m) continue;
          ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png';
          buf = Buffer.from(m[2], 'base64');
        } else if (item.url && /^https?:\/\//i.test(item.url) && !win.isDestroyed()) {
          const ses = win.webContents.session;
          const res = typeof ses.fetch === 'function' ? await ses.fetch(item.url) : await fetch(item.url);
          if (!res.ok) continue;
          const ct = (res.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
          if (!ct.startsWith('image/')) continue;
          ext = ct.split('/')[1].replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png';
          buf = Buffer.from(await res.arrayBuffer());
        }
        if (!buf || !buf.length || buf.length > 15 * 1024 * 1024) continue;
        const name = 'gem_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex') + '.' + ext;
        const filePath = path.join(this.imagesDir, name);
        fs.writeFileSync(filePath, buf);
        saved.push({ path: filePath, url: pathToFileURL(filePath).href, name });
      } catch {}
    }
    return saved;
  }

  _ask(url, text, { isCancelled, timeoutMs = 180 * 1000, stableMs = 2800 } = {}) {
    const job = this.queue.catch(() => {}).then(() => this._askImpl(url, text, { isCancelled, timeoutMs, stableMs }));
    this.queue = job;
    return job;
  }

  async _askImpl(url, text, { isCancelled, timeoutMs, stableMs }) {
    const win = this.ensureWindow(url);
    const wc = win.webContents;

    // 最多等待 10 秒让输入框水合完成
    let focus = { ok: false, error: '未找到 Gemini 输入框，请打开 Gemini 网页窗口登录 Google 账号' };
    const waitEnd = Date.now() + 10000;
    while (Date.now() < waitEnd) {
      if (isCancelled && isCancelled()) return { cancelled: true, text: '', images: [] };
      if (wc.isDestroyed()) throw new Error('Gemini 窗口已关闭');
      try {
        focus = await this._exec(url, 'window.__museppGemini.focusAndClear()');
        if (focus && focus.ok) break;
      } catch {}
      await sleep(500);
    }
    if (!focus || !focus.ok) {
      throw new Error((focus && focus.error) || '未找到 Gemini 输入框，请先登录 Google 账号');
    }

    const before = await this._exec(url, 'window.__museppGemini.snapshot("")');
    wc.focus();
    await wc.insertText(text);
    await sleep(350);

    const typed = await this._exec(url, 'window.__museppGemini.inputText()');
    if (!typed || typed.length < Math.min(8, text.length) / 2) {
      throw new Error('指令未能写入 Gemini 输入框，请打开窗口检查');
    }

    const clicked = await this._exec(url, 'window.__museppGemini.clickSend()');
    if (!clicked) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      wc.sendInputEvent({ type: 'char', keyCode: '\r' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    }

    const deadline = Date.now() + timeoutMs;
    const sentJson = JSON.stringify(text);
    let lastText = '';
    let lastImgCount = 0;
    let stableSince = 0;
    let started = false;

    while (Date.now() < deadline) {
      await sleep(900);
      if (isCancelled && isCancelled()) return { cancelled: true, text: '', images: [] };
      if (wc.isDestroyed()) throw new Error('Gemini 窗口已关闭');
      let snap;
      try { snap = await this._exec(url, `window.__museppGemini.snapshot(${sentJson})`); } catch { continue; }
      const imgCount = Array.isArray(snap.images) ? snap.images.length : 0;
      const isNew = snap.count > before.count
        || (snap.text && snap.text !== before.text)
        || imgCount > (before.images ? before.images.length : 0);
      if (!isNew || (!snap.text && imgCount === 0)) continue;
      started = true;
      if (snap.text !== lastText || imgCount !== lastImgCount) {
        lastText = snap.text || '';
        lastImgCount = imgCount;
        stableSince = Date.now();
      } else if (!snap.generating && Date.now() - stableSince >= stableMs) {
        const images = await this._saveImages(win, snap.images);
        return { cancelled: false, text: lastText, images };
      }
    }

    if (!started) throw new Error('等待 Gemini 网页版回复超时，请打开窗口确认已登录且网络正常');
    const finalSnap = await this._exec(url, `window.__museppGemini.snapshot(${sentJson})`).catch(() => ({ images: [] }));
    const images = await this._saveImages(win, finalSnap.images || []);
    return { cancelled: false, text: lastText, images };
  }

  async testConnection(cfg) {
    const url = (cfg && cfg.geminiUrl) || 'https://gemini.google.com/app';
    this.openWindow(url);
    const snap = await this._exec(url, 'window.__museppGemini.snapshot("")');
    if (snap && snap.loggedIn) return 'Gemini 网页版已就绪（已检测到输入框，可正常下发任务和生图）';
    return '已打开 Gemini 网页窗口，请先登录 Google 账号后再试';
  }

  async plan(cfg, { userName, groupName, members, history, knowledge, files, input, fromName }, opts = {}) {
    const url = (cfg && cfg.geminiUrl) || 'https://gemini.google.com/app';
    const roster = members.map(m => `- ${m.name}：${m.role || '（未填写职责）'}`).join('\n');
    const parts = [
      `你是 Muse++ 群聊「${groupName}」的${cfg.name || '总指挥Gemini'}，负责统筹调度群里的 Muse 成员协助${userName}工作。`,
      `群成员（只能指派给以下名字）：\n${roster || '（暂无成员）'}`,
      `规则：\n1. 若${fromName}需要你直接生图、写文案或解答，可直接完成；\n2. 若需要派发任务给 Muse 成员，请尽量只输出 JSON：{"reply":"你在群里说的话","assignments":[{"member":"成员名","task":"清晰具体的任务"}]}；\n3. 如果你正在生图，也可以直接生成图片并在文字里用“@成员名 具体任务”来指派。`
    ];
    if (cfg.extraPrompt) parts.push('额外要求：\n' + cfg.extraPrompt);
    if (knowledge) parts.push('【群知识库】\n' + knowledge);
    if (files && files.length) parts.push('【群文件】\n' + files.map(f => '- ' + f.name).join('\n'));
    if (history) parts.push('【最近群消息】\n' + history);
    parts.push(`【${fromName} 的新消息】\n${input}`);

    const res = await this._ask(url, parts.join('\n\n'), opts);
    if (res.cancelled) return { cancelled: true, reply: '', assignments: [], images: [] };
    const parsed = parseGeminiCommanderOutput(res.text, members);
    return { ...parsed, images: res.images || [] };
  }

  async summarize(cfg, { userName, groupName, history, results }, opts = {}) {
    const url = (cfg && cfg.geminiUrl) || 'https://gemini.google.com/app';
    const text = results.map(r => `【${r.name}】\n${r.text}`).join('\n\n');
    const prompt = `你是群聊「${groupName}」的${cfg.name || '总指挥Gemini'}。以下是本轮成员交付结果，请向${userName}做简短口语化汇总（要点、问题、下一步建议，不超过 200 字）：\n\n【最近群消息】\n${history}\n\n【本轮交付】\n${text}`;
    const res = await this._ask(url, prompt, opts);
    if (res.cancelled) return '';
    return res.text || '';
  }

  shutdown() {
    this.quitting = true;
  }
}

const geminiCommander = new GeminiCommander();

module.exports = { geminiCommander, parseGeminiCommanderOutput };
