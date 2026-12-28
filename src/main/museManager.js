// Muse 多账号网页驱动：每个 Muse 账号对应一个独立 partition 的隐藏浏览器窗口，
// 通过注入脚本向网页输入消息、多策略等待并读取 AI 回复，并自动同步头像与额度。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { BrowserWindow, clipboard, nativeImage, session } = require('electron');
const { normalizeCookieForMobile, sanitizeLocalStorageMap } = require('./migration');
const { parseUsageText, extractFromNetworkText, formatTokenCount, isValidUsageInfo, scoreUsageInfo } = require('./museProfile');
const { getIconPath } = require('./paths');

const ICON_PATH = getIconPath();

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 注入到 Muse 网页中的辅助函数（v9：支持通用锚点后置读取、图片/视频/文件附件捕获、异步生成态检测、上传预览、remoteName 与 Muse 互联辅助）
const PAGE_HELPERS = String.raw`
(() => {
  if (window.__musepp && window.__musepp.v === 9) return;
  const visible = el => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const qsa = (sel, root = document) => { try { return Array.from(root.querySelectorAll(sel)); } catch { return []; } };
  const outermost = list => list.filter(el => !list.some(o => o !== el && o.contains(el)));
  const textOf = el => (el ? (el.innerText || el.textContent || '') : '').replace(/\u00a0/g, ' ').trim();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

  const INPUT_CANDIDATES = [
    'textarea',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[contenteditable=""]',
    '[role="textbox"]',
    'input[type="text"]'
  ];
  const MSG_CANDIDATES = [
    '[data-message-author-role="assistant"]', '[data-role="assistant"]', '[data-author="assistant"]',
    '[class*="assistant-message" i]', '[class*="bot-message" i]', '[class*="ai-message" i]',
    '[class*="message-assistant" i]', '[class*="assistant" i]', '[class*="answer" i]',
    '.markdown', '[class*="markdown" i]'
  ];
  const SEND_CANDIDATES = [
    'button[data-testid*="send" i]', 'button[aria-label*="send" i]', 'button[aria-label*="发送"]',
    'button[title*="发送"]', 'button[class*="send" i]', '[role="button"][class*="send" i]', 'button[type="submit"]'
  ];
  const STOP_CANDIDATES = [
    'button[aria-label*="stop" i]', 'button[aria-label*="停止"]', 'button[data-testid*="stop" i]',
    '[class*="stop-generat" i]', '[class*="typing" i]', '[class*="generating" i]', '[class*="loading-dots" i]'
  ];

  const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'PATH', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'IFRAME']);

  function isThinkingText(t) {
    const s = norm(t).toLowerCase();
    if (!s) return false;
    if (/^[.·•…\s]+$/.test(s)) return true;
    return /^(?:thinking|generating|searching|working|loading|typing|reasoning|思考中|正在思考|生成中|正在生成|输入中|检索中|搜索中|请稍候)[.·•…!\s]*$/i.test(s);
  }

  function isNoiseLine(line) {
    const s = norm(line);
    if (!s) return true;
    if (/^\d{1,2}:\d{2}(?:\s*(?:am|pm))?$/i.test(s)) return true;
    if (/^(?:copy|copied|edit|share|regenerate|retry|like|dislike|good response|bad response|reply|more|sent|delivered|read|复制|已复制|编辑|分享|重新生成|重试|赞|踩|回复|更多|已读|已发送)$/i.test(s)) return true;
    return false;
  }

  function cleanReplyText(el) {
    if (!el || !visible(el)) return '';
    const pieces = [];
    const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'BR', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE']);
    function walk(node) {
      if (node.nodeType === 3) {
        const v = node.nodeValue || '';
        if (v) pieces.push(v);
        return;
      }
      if (node.nodeType !== 1) return;
      if (SKIP_TAGS.has(node.tagName)) return;
      if (node.getAttribute('role') === 'button') return;
      if (node.getAttribute('aria-hidden') === 'true') return;
      if (node.getAttribute('contenteditable') === 'true') return;
      const st = getComputedStyle(node);
      if (st.display === 'none' || st.visibility === 'hidden') return;
      const isBlock = BLOCK_TAGS.has(node.tagName);
      if (node.tagName === 'BR') { pieces.push('\n'); return; }
      if (isBlock && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
      for (const ch of node.childNodes) walk(ch);
      if (isBlock && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
    }
    walk(el);
    const lines = pieces.join('').replace(/\u00a0/g, ' ').split(/\n+/)
      .map(l => l.trim())
      .filter(l => l && !isNoiseLine(l));
    return lines.join('\n').trim();
  }

  function findInput(sel) {
    if (sel) return qsa(sel).filter(visible).pop() || null;
    for (const c of INPUT_CANDIDATES) {
      const list = qsa(c).filter(visible).filter(el => !el.disabled && !el.readOnly);
      if (list.length) return list.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    }
    return null;
  }

  function findComposerRoot(input) {
    if (!input) return null;
    const form = input.closest('form');
    if (form && form.getBoundingClientRect().height < window.innerHeight * 0.4) return form;
    let cur = input;
    let best = input;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      const r = cur.getBoundingClientRect();
      if (r.height > window.innerHeight * 0.35) break;
      best = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function chatColumnBounds(input) {
    if (input && visible(input)) {
      const r = input.getBoundingClientRect();
      if (r.width > 120) {
        return { left: Math.max(0, Math.min(r.left - 240, window.innerWidth * 0.12)), right: window.innerWidth };
      }
    }
    return { left: Math.min(260, window.innerWidth * 0.12), right: window.innerWidth };
  }

  function inChatColumn(el, bounds, composerRoot) {
    if (!el || !visible(el)) return false;
    if (composerRoot && (composerRoot === el || composerRoot.contains(el) || el.contains(composerRoot))) return false;
    if (el.closest('nav, aside')) return false;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    return cx >= bounds.left && cx <= bounds.right;
  }

  function isSameAnchor(text, anchors) {
    const nt = norm(text);
    if (!nt) return false;
    for (const a of anchors) {
      if (a && (nt === a || (a.length >= 12 && nt.includes(a)) || (nt.length >= 12 && a.includes(nt)))) {
        return true;
      }
    }
    return false;
  }

  function buildAnchors(sentText) {
    const raw = String(sentText || '').trim();
    if (!raw) return [];
    const out = [];
    const push = s => {
      const n = norm(s);
      if (n.length >= 2 && !out.includes(n)) out.push(n);
    };
    const afterMarker = raw.split(/——\s*来自\s*.*?\s*的消息\s*——/);
    if (afterMarker.length > 1) {
      const taskPart = afterMarker[afterMarker.length - 1]
        .split(/请直接给出你在群里的回复/)[0].trim();
      push(taskPart);
      const tLines = taskPart.split(/\n+/).map(x => x.trim()).filter(Boolean);
      if (tLines.length) {
        push(tLines[0].slice(0, 60));
        push(tLines[tLines.length - 1].slice(0, 60));
      }
    }
    const lines = raw.split(/\n+/).map(x => x.trim()).filter(Boolean);
    if (raw.length <= 120) push(raw);
    if (lines.length) {
      push(lines[0].slice(0, 60));
      if (lines.length > 1) push(lines[lines.length - 1].slice(0, 60));
    }
    push(raw.slice(0, 48));
    // 优先使用更具体、更长的锚点
    return out.sort((a, b) => b.length - a.length).slice(0, 8);
  }

  function findLastAnchorElement(anchors, bounds, composerRoot) {
    if (!anchors.length) return null;
    const all = qsa('div, p, span, li, article, section');
    // 从后向前找匹配锚点的最深可见元素（最后一次发送）
    for (const anchor of anchors) {
      const needle = anchor.slice(0, 48);
      if (needle.length < 2) continue;
      for (let i = all.length - 1; i >= 0; i--) {
        const el = all[i];
        if (!inChatColumn(el, bounds, composerRoot)) continue;
        const t = norm(textOf(el));
        if (!t || t.length > Math.max(2400, needle.length * 4)) continue;
        const hit = needle.length <= 6 ? (t === needle) : t.includes(needle);
        if (!hit) continue;
        // 跳过那些有子元素也匹配该锚点的外层容器，确保取到最深匹配节点
        const deeper = Array.from(el.children).some(ch => {
          if (!visible(ch)) return false;
          const ct = norm(textOf(ch));
          return needle.length <= 6 ? (ct === needle) : ct.includes(needle);
        });
        if (!deeper) return el;
      }
    }
    return null;
  }

  function collectFollowingText(anchorEl, anchors, bounds, composerRoot) {
    return collectFollowingBundle(anchorEl, anchors, bounds, composerRoot).text;
  }

  function isExcludedMedia(el, composerRoot) {
    if (!el || !visible(el)) return true;
    if (composerRoot && (composerRoot === el || composerRoot.contains(el))) return true;
    if (el.closest('nav, aside, [role="dialog"], [role="img"][aria-label*="虚拟形象"], [role="img"][aria-label*="avatar" i]')) return true;
    if (el.closest('[data-testid*="dock-overflow-artifact"], [data-testid*="nav-"]')) return true;
    // 排除顶部头像按钮（Astro / smile 等）
    const topBtn = el.closest('[role="button"][aria-label]');
    if (topBtn && topBtn.getBoundingClientRect().top < 96 && el.getBoundingClientRect().height <= 80) return true;
    const src = String(el.currentSrc || el.src || '');
    if (/\/images\/activity-icons\//i.test(src)) return true;
    return false;
  }

  function exportImageMediaDataUrl(img, maxEdge = 1600) {
    try {
      const w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) return '';
      const scale = Math.min(1, maxEdge / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const c = document.createElement('canvas');
      c.width = tw; c.height = th;
      c.getContext('2d').drawImage(img, 0, 0, tw, th);
      const dataUrl = c.toDataURL('image/png');
      return dataUrl && dataUrl.length > 200 ? dataUrl : '';
    } catch {
      return '';
    }
  }

  function mediaKeyOf(item) {
    return [item.kind, item.name || '', item.aria || '', item.srcKey || ''].join('|');
  }

  function inferMediaName(el, kind, fallbackIdx) {
    const rawLabel = (el.getAttribute('aria-label') || el.closest('[aria-label]')?.getAttribute('aria-label') || el.alt || el.title || '').trim();
    const cleaned = rawLabel.replace(/^(?:打开生成的图片|打开图片|查看图片|下载文件|下载)\s*/i, '').replace(/原图$/, '').trim();
    if (cleaned && cleaned.length <= 60) {
      if (/\.[a-z0-9]{2,5}$/i.test(cleaned)) return cleaned;
      return cleaned + (kind === 'video' ? '.mp4' : (kind === 'image' ? '.png' : ''));
    }
    return 'muse_' + kind + '_' + fallbackIdx + (kind === 'video' ? '.mp4' : (kind === 'image' ? '.png' : ''));
  }

  function collectMediaInContainer(root, composerRoot, out, seenKeys) {
    if (!root || out.length >= 6) return;
    // 1) 图片（优先匹配 muse.ai 官方附件卡片 [data-testid*="hatch-chat-attachment-presentation-image"]）
    const imgs = qsa('[data-testid*="hatch-chat-attachment-presentation-image"] img, img', root);
    for (const img of imgs) {
      if (out.length >= 6) break;
      if (isExcludedMedia(img, composerRoot)) continue;
      const r = img.getBoundingClientRect();
      if (Math.max(r.width, r.height) < 48 || !img.complete || img.naturalWidth < 80 || img.naturalHeight < 80) continue;
      const src = img.currentSrc || img.src || '';
      if (!src) continue;
      const aria = (img.closest('[aria-label]')?.getAttribute('aria-label') || img.alt || '').trim();
      const srcKey = src.startsWith('data:') ? src.slice(0, 64) + src.length : src;
      const name = inferMediaName(img, 'image', out.length + 1);
      const item = { kind: 'image', name, aria, srcKey, width: img.naturalWidth, height: img.naturalHeight };
      if (/^data:image\//i.test(src)) item.dataUrl = src;
      else if (/^blob:/i.test(src)) item.dataUrl = exportImageMediaDataUrl(img, 1600);
      else if (/^https?:\/\//i.test(src)) item.url = src;
      if (!item.dataUrl && !item.url) continue;
      const k = mediaKeyOf(item);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      out.push(item);
    }

    // 2) 视频
    for (const v of qsa('video', root)) {
      if (out.length >= 6) break;
      if (isExcludedMedia(v, composerRoot)) continue;
      const r = v.getBoundingClientRect();
      if (Math.max(r.width, r.height) < 48) continue;
      const sourceEl = v.querySelector('source');
      const src = v.currentSrc || v.src || (sourceEl && sourceEl.src) || '';
      if (!src || /^blob:/i.test(src)) {
        // blob 视频暂不支持直连下载，但保留 poster 或记录占位
        if (v.poster && /^https?:\/\//i.test(v.poster)) {
          const item = { kind: 'image', name: inferMediaName(v, 'image', out.length + 1), aria: v.getAttribute('aria-label') || '', srcKey: v.poster, url: v.poster };
          const k = mediaKeyOf(item);
          if (!seenKeys.has(k)) { seenKeys.add(k); out.push(item); }
        }
        continue;
      }
      if (!/^https?:\/\//i.test(src)) continue;
      const item = { kind: 'video', name: inferMediaName(v, 'video', out.length + 1), aria: v.getAttribute('aria-label') || '', srcKey: src, url: src };
      const k = mediaKeyOf(item);
      if (!seenKeys.has(k)) { seenKeys.add(k); out.push(item); }
    }

    // 3) 文件卡片 / 下载链接
    for (const card of qsa('[data-testid*="hatch-chat-file-card"], a[download]', root)) {
      if (out.length >= 6) break;
      if (isExcludedMedia(card, composerRoot)) continue;
      const link = card.tagName === 'A' ? card : card.querySelector('a[href]');
      const href = link ? (link.getAttribute('href') || link.href || '') : '';
      const rawName = (card.getAttribute('download') || textOf(card).split(/\n/)[0] || '').trim().slice(0, 80);
      if (!rawName && !href) continue;
      if (!/^https?:\/\//i.test(href) && !/^data:/i.test(href)) continue;
      const item = { kind: 'file', name: rawName || ('file_' + (out.length + 1)), aria: card.getAttribute('aria-label') || '', srcKey: href.slice(0, 120) };
      if (/^data:/i.test(href)) item.dataUrl = href;
      else item.url = href;
      const k = mediaKeyOf(item);
      if (!seenKeys.has(k)) { seenKeys.add(k); out.push(item); }
    }
  }

  function collectFollowingBundle(anchorEl, anchors, bounds, composerRoot) {
    const pieces = [];
    const media = [];
    const seen = new Set();
    const seenMedia = new Set();
    let cur = anchorEl;
    for (let depth = 0; depth < 16 && cur && cur !== document.body; depth++) {
      if (cur.tagName === 'MAIN') break;
      let sib = cur.nextElementSibling;
      while (sib) {
        if (inChatColumn(sib, bounds, composerRoot) && !['HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(sib.tagName)) {
          const cleaned = cleanReplyText(sib);
          if (cleaned && !isSameAnchor(cleaned, anchors) && !seen.has(cleaned)) {
            seen.add(cleaned);
            pieces.push(cleaned);
          }
          collectMediaInContainer(sib, composerRoot, media, seenMedia);
        }
        sib = sib.nextElementSibling;
      }
      if (pieces.some(p => !isThinkingText(p)) || media.length) break;
      cur = cur.parentElement;
    }
    return { text: pieces.join('\n').trim(), media };
  }

  function extractAfterAnchor(sentText, input) {
    return extractBundleAfterAnchor(sentText, input).text;
  }

  function extractBundleAfterAnchor(sentText, input) {
    const composerRoot = findComposerRoot(input);
    const bounds = chatColumnBounds(input);
    const anchors = buildAnchors(sentText);
    const anchorEl = findLastAnchorElement(anchors, bounds, composerRoot);
    if (!anchorEl) return { text: '', media: [] };
    return collectFollowingBundle(anchorEl, anchors, bounds, composerRoot);
  }

  function collectChatMediaKeys(input) {
    const composerRoot = findComposerRoot(input);
    const bounds = chatColumnBounds(input);
    const list = [];
    const seen = new Set();
    for (const el of qsa('[data-testid*="hatch-chat-attachment-presentation-image"] img, [data-testid*="hatch-chat-file-card"], a[download], img, video')) {
      if (isExcludedMedia(el, composerRoot)) continue;
      if (!inChatColumn(el, bounds, composerRoot)) continue;
      const r = el.getBoundingClientRect();
      if (el.tagName === 'IMG' && (Math.max(r.width, r.height) < 48 || el.naturalWidth < 80)) continue;
      const src = el.currentSrc || el.src || el.getAttribute('href') || '';
      const aria = (el.closest('[aria-label]')?.getAttribute('aria-label') || el.alt || '').trim();
      const k = [el.tagName, aria, src.startsWith('data:') ? src.slice(0, 64) + src.length : src].join('|');
      if (!seen.has(k)) { seen.add(k); list.push(k); }
    }
    return new Set(list);
  }

  function collectFreshMedia(input) {
    const base = window.__museppMediaBaseline;
    const composerRoot = findComposerRoot(input);
    const bounds = chatColumnBounds(input);
    const out = [];
    const seen = new Set();
    for (const el of qsa('[data-testid*="hatch-chat-attachment-presentation-image"] img, img, video, [data-testid*="hatch-chat-file-card"], a[download]')) {
      if (out.length >= 6) break;
      if (isExcludedMedia(el, composerRoot) || !inChatColumn(el, bounds, composerRoot)) continue;
      const r = el.getBoundingClientRect();
      if ((el.tagName === 'IMG' || el.tagName === 'VIDEO') && Math.max(r.width, r.height) < 48) continue;
      const src = el.currentSrc || el.src || el.getAttribute('href') || '';
      const aria = (el.closest('[aria-label]')?.getAttribute('aria-label') || el.alt || '').trim();
      const bk = [el.tagName, aria, src.startsWith('data:') ? src.slice(0, 64) + src.length : src].join('|');
      if (base && base.has(bk)) continue;
      collectMediaInContainer(el.parentElement || el, composerRoot, out, seen);
    }
    return out;
  }

  function isInterimProgressText(text, mediaCount) {
    if (mediaCount > 0) return false;
    const s = norm(text);
    if (!s || s.length > 220) return false;
    if (/(?:没收到|未收到|失败|出错|卡在|缺原图|无法|抱歉.*没|找不到|error|failed|missing)/i.test(s)) return false;
    return /(?:生成中|正在生成|正在制作|正在处理|稍等|马上好|好了.*发群|我去生成|开始生成|正在重试|generating|working on it)/i.test(s);
  }

  function extractColumnBlocks(input) {
    const composerRoot = findComposerRoot(input);
    const bounds = chatColumnBounds(input);
    const nodes = outermost(qsa('article, [role="listitem"], [data-testid*="message" i], div, p'));
    const out = [];
    const seen = new Set();
    const candidates = qsa('div, p, article, li');
    for (const el of candidates) {
      if (!inChatColumn(el, bounds, composerRoot)) continue;
      if (['HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > window.innerHeight * 0.85 || r.width < 30) continue;
      // 只收集叶子段落/消息级块，避免把整页文本打包进来
      const hasLargeChild = Array.from(el.children).some(ch => {
        if (!visible(ch)) return false;
        const ct = norm(textOf(ch));
        return ct.length >= 2 && ch.tagName !== 'STRONG' && ch.tagName !== 'EM' && ch.tagName !== 'CODE' && ch.tagName !== 'A' && ch.tagName !== 'SPAN';
      });
      if (hasLargeChild && el.tagName !== 'P') continue;
      const t = cleanReplyText(el);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function extractDiffBlocks(sentText, input) {
    const base = window.__museppBaseline;
    if (!base || !base.size) return '';
    const anchors = buildAnchors(sentText);
    const blocks = extractColumnBlocks(input);
    const fresh = blocks.filter(t => !base.has(t) && !isSameAnchor(t, anchors));
    if (!fresh.length) return '';
    const real = fresh.filter(t => !isThinkingText(t));
    return (real.length ? real : fresh).join('\n').trim();
  }

  function extractLastChatBlock(input) {
    const composerRoot = findComposerRoot(input);
    const bounds = chatColumnBounds(input);
    const candidates = qsa('div, p, article, li');
    let lastEl = null;
    let lastText = '';
    for (let i = candidates.length - 1; i >= 0; i--) {
      const el = candidates[i];
      if (!inChatColumn(el, bounds, composerRoot)) continue;
      if (['HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > window.innerHeight * 0.75 || r.width < 30) continue;
      const hasLargeChild = Array.from(el.children).some(ch => {
        if (!visible(ch)) return false;
        const ct = norm(textOf(ch));
        return ct.length >= 2 && ch.tagName !== 'STRONG' && ch.tagName !== 'EM' && ch.tagName !== 'CODE' && ch.tagName !== 'A' && ch.tagName !== 'SPAN';
      });
      if (hasLargeChild && el.tagName !== 'P') continue;
      const t = cleanReplyText(el);
      if (t && !isThinkingText(t)) { lastEl = el; lastText = t; break; }
    }
    if (!lastEl) return '';
    // 若父容器紧凑且不包含提问头/输入区，向上合并 1~2 层以完整返回多段回复
    let cur = lastEl;
    let best = lastText;
    for (let i = 0; i < 2; i++) {
      const p = cur.parentElement;
      if (!p || p === document.body || ['MAIN', 'NAV', 'ASIDE'].includes(p.tagName)) break;
      if (composerRoot && p.contains(composerRoot)) break;
      const pr = p.getBoundingClientRect();
      if (pr.height > window.innerHeight * 0.75) break;
      const pt = cleanReplyText(p);
      if (!pt || pt.length > 2000 || pt.includes('【Muse++ 群聊')) break;
      if (pt.length >= best.length) best = pt;
      cur = p;
    }
    return best;
  }

  function findMessages(sel) {
    if (sel) return outermost(qsa(sel));
    for (const c of MSG_CANDIDATES) {
      const list = outermost(qsa(c)).filter(el => textOf(el).length > 0 && !el.querySelector('textarea,[contenteditable="true"]'));
      if (list.length) return list;
    }
    return [];
  }

  function isGenerating(sel) {
    if (sel) return qsa(sel).some(visible);
    if (STOP_CANDIDATES.some(c => qsa(c).some(visible))) return true;
    if (qsa('button').some(b => visible(b) && /^(停止|停止生成|Stop|Stop generating)$/i.test(textOf(b)))) return true;
    // 识别 muse.ai 顶部角色状态（如 “正在生成 / 思考中 / 工作中”）
    const statusBtn = qsa('[role="button"][aria-label]').find(b => {
      if (!visible(b)) return false;
      const r = b.getBoundingClientRect();
      return r.top < 110 && r.left > 200;
    });
    if (statusBtn) {
      const st = norm(textOf(statusBtn));
      if (/(?:思考中|生成中|处理中|工作中|运行中|搜索中|thinking|generating|working)/i.test(st)) return true;
    }
    return false;
  }

  function extractRemoteName() {
    // 1) 实测 muse.ai 顶部角色区：role="button" aria-label="Astro" / "smile"
    const skip = /^(?:通话|邀请|Call|Invite|关闭|打开|设置|更多|返回|搜索|下载|空间|聊天|新建|动态|点子|目标|资源库|Muse\s*互联功能|打开并排聊天|关闭面板|附加文件|语音输入一条消息)/i;
    for (const el of qsa('[role="button"][aria-label]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top >= 110 || r.left < 200) continue;
      const aria = norm(el.getAttribute('aria-label') || '');
      if (!aria || aria.length > 32 || skip.test(aria)) continue;
      return aria;
    }
    // 2) 兜底：宽屏右侧状态栏打开时，名字常位于虚拟形象容器正下方
    const statusRe = /^(?:已连接|空闲中|在线|离线|思考中|生成中|处理中|工作中|Connected|Idle|Online|Offline|Muse虚拟形象|虚拟形象|设置|编辑|通话|邀请|关闭)$/i;
    const avatarBoxes = qsa('[role="img"][aria-label*="Muse虚拟形象"], [role="img"][aria-label*="虚拟形象"], [role="img"][aria-label*="Muse avatar" i]');
    for (const box of avatarBoxes) {
      if (!visible(box)) continue;
      let cur = box.parentElement;
      for (let depth = 0; depth < 3 && cur && cur !== document.body; depth++) {
        const r = cur.getBoundingClientRect();
        if (r.width >= 460 || r.height >= 360) break;
        const lines = (cur.innerText || '').split(/\n+/).map(norm).filter(Boolean);
        for (const line of lines) {
          if (line.length > 32 || statusRe.test(line) || skip.test(line)) continue;
          return line;
        }
        cur = cur.parentElement;
      }
    }
    return '';
  }

  function composerAttachmentInfo(sel) {
    const input = findInput(sel.input);
    const root = findComposerRoot(input);
    if (!root) return { count: 0, uploading: false };
    const thumbs = qsa('img, [data-testid*="attachment"], [data-testid*="preview"], [aria-label*="移除"], [aria-label*="删除附件"], [aria-label*="Remove"]', root)
      .filter(el => visible(el) && !(el.tagName === 'IMG' && el.getBoundingClientRect().width < 20));
    const uploading = qsa('[role="progressbar"], [aria-busy="true"], [class*="spinner" i], [class*="loading" i]', root).some(visible);
    return { count: thumbs.length, uploading };
  }

  function clearComposerAttachments(sel) {
    const input = findInput(sel.input);
    const root = findComposerRoot(input);
    if (!root) return 0;
    let cleared = 0;
    for (const b of qsa('button[aria-label*="移除"], button[aria-label*="删除"], button[aria-label*="Remove" i], button[aria-label*="关闭"]', root)) {
      if (!visible(b)) continue;
      b.click();
      cleared++;
    }
    return cleared;
  }

  function installInviteClipboardHook() {
    if (window.__museppClipHooked) return;
    window.__museppClipHooked = true;
    window.__museppInviteUrl = '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async text => {
        const s = String(text || '');
        if (/https:\/\/muse\.ai\/peer\//i.test(s)) window.__museppInviteUrl = s;
        return orig(text).catch(() => {});
      };
    }
  }

  function findSend(sel, input) {
    if (sel) return qsa(sel).filter(visible).pop() || null;
    const scope = input ? (input.closest('form') || input.parentElement?.parentElement?.parentElement || document) : document;
    for (const root of [scope, document]) {
      for (const c of SEND_CANDIDATES) {
        const b = qsa(c, root).filter(visible).pop();
        if (b) return b;
      }
    }
    return null;
  }

  function isNonBlankCanvas(ctx, size) {
    try {
      const data = ctx.getImageData(0, 0, size, size).data;
      let nonEmpty = 0;
      let brightSum = 0;
      for (let i = 0; i < data.length; i += 16) {
        const a = data[i + 3];
        if (a > 16) {
          nonEmpty++;
          brightSum += data[i] + data[i + 1] + data[i + 2];
        }
      }
      return nonEmpty > 8 && brightSum > 0;
    } catch {
      return true;
    }
  }

  function drawSquareCover(media, w, h, outSize = 128) {
    const c = document.createElement('canvas');
    c.width = outSize; c.height = outSize;
    const ctx = c.getContext('2d');
    const side = Math.min(w, h);
    const sx = Math.max(0, (w - side) / 2);
    const sy = Math.max(0, (h - side) / 2);
    ctx.drawImage(media, sx, sy, side, side, 0, 0, outSize, outSize);
    if (!isNonBlankCanvas(ctx, outSize)) return '';
    const dataUrl = c.toDataURL('image/png');
    return dataUrl && dataUrl.length > 300 ? dataUrl : '';
  }

  function readElementAvatar(el) {
    if (!el) return null;
    if (el.tagName === 'IMG') {
      if (!el.complete || !el.naturalWidth || !el.naturalHeight) return null;
      const src = el.currentSrc || el.src || '';
      if (/^data:image\//i.test(src)) return { dataUrl: src };
      if (/^blob:/i.test(src)) {
        try {
          const dataUrl = drawSquareCover(el, el.naturalWidth, el.naturalHeight, 128);
          if (dataUrl) return { dataUrl };
        } catch {}
        return null;
      }
      if (/^https?:\/\//i.test(src)) return { url: src };
      return null;
    }
    if (el.tagName === 'CANVAS') {
      if (!el.width || !el.height) return null;
      try {
        const dataUrl = drawSquareCover(el, el.width, el.height, 128);
        if (dataUrl) return { dataUrl };
      } catch {}
      return null;
    }
    if (el.tagName === 'VIDEO') {
      if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
        try {
          const dataUrl = drawSquareCover(el, el.videoWidth, el.videoHeight, 128);
          if (dataUrl) return { dataUrl };
        } catch {}
      }
      if (el.poster && /^https?:\/\//i.test(el.poster)) return { url: el.poster };
      return null;
    }
    const bg = getComputedStyle(el).backgroundImage || '';
    const m = bg.match(/url\(["']?(.*?)["']?\)/);
    if (m && m[1]) {
      if (/^data:image\//i.test(m[1])) return { dataUrl: m[1] };
      if (/^https?:\/\//i.test(m[1])) return { url: m[1] };
    }
    // 容器内可能叠放多个 video/img（如一个 readyState=4、另一个 readyState=1），优先挑选就绪的那个
    const inners = qsa('video, img, canvas', el);
    inners.sort((a, b) => {
      const score = x => x.tagName === 'VIDEO' ? (x.readyState >= 2 && x.videoWidth > 0 ? 10 + x.readyState : 0)
        : (x.tagName === 'IMG' ? (x.complete && x.naturalWidth > 0 ? 9 : 0) : (x.width > 0 ? 5 : 0));
      return score(b) - score(a);
    });
    for (const inner of inners) {
      const res = readElementAvatar(inner);
      if (res) return res;
    }
    return null;
  }

  const USAGE_STRONG_RE = /(?:额外的使用额度|额外使用额度|周限额重置时间|额外\s*\d|已使用\s*\d|已用\s*\d|剩余\s*[\d.,]+\s*(?:亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|token)|余\s*[\d.,]+\s*(?:亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|token)|weekly\s+limit|extra\s+usage|tokens?\s+remaining|\d+\s*%\s*(?:used|left|remaining)|[\d.,]+\s*[bmk]?\s*(?:muse\s+)?tokens?\s*(?:left|remaining|used)|[\d.,]+\s*[bmk]?\s*\/\s*[\d.,]+\s*[bmk]?\s*tokens?)/i;
  const USAGE_NET_KW_RE = /(?:quota|allowance|entitlement|weekly_limit|extra_usage|overage|used_percent|percent_used|remaining_tokens|token_usage|usage_limit|reset_time|reset_at|周限额|额外的使用额度|词元)/i;
  const USAGE_API_RE = /(?:graphql|trpc|\/api\/|quota|usage|token|billing|account|profile|settings|entitlement|subscription|plan)/i;
  const USAGE_API_SKIP_RE = /(?:\/api\/falco|marketing\/.*pixel|\/og-metadata)/i;

  function installNetUsageHook() {
    if (window.__museppNetHooked) return;
    window.__museppNetHooked = true;
    const emitNet = raw => {
      try {
        if (!raw || raw.length > 2 * 1024 * 1024) return;
        if (!USAGE_NET_KW_RE.test(raw)) return;
        window.__museppNetUsage = raw;
        const sig = raw.length + ':' + raw.slice(0, 80);
        if (window.__museppLastNetSig === sig) return;
        window.__museppLastNetSig = sig;
        console.log('__MUSEPP_USAGE_NET__' + raw.slice(0, 260000));
      } catch {}
    };
    const origFetch = window.fetch;
    if (origFetch) {
      window.fetch = async function(...args) {
        const url = String((args[0] && args[0].url) || args[0] || '');
        const res = await origFetch.apply(this, args);
        try {
          if (USAGE_API_RE.test(url) && !USAGE_API_SKIP_RE.test(url)) {
            res.clone().text().then(emitNet).catch(() => {});
          }
        } catch {}
        return res;
      };
    }
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__museppUrl = String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(...rest) {
      this.addEventListener('load', () => {
        try {
          if (USAGE_API_RE.test(this.__museppUrl || '') && !USAGE_API_SKIP_RE.test(this.__museppUrl || '')) {
            if (typeof this.responseText === 'string') emitNet(this.responseText);
          }
        } catch {}
      });
      return origSend.apply(this, rest);
    };
  }

  function scanSsrUsage() {
    if (window.__museppSsrScanned) return window.__museppSsrUsage || '';
    window.__museppSsrScanned = true;
    try {
      for (const sc of qsa('script[type="application/json"]')) {
        const txt = sc.textContent || '';
        if (txt.length > 20 && txt.length < 3 * 1024 * 1024 && USAGE_NET_KW_RE.test(txt)) {
          window.__museppSsrUsage = txt;
          return txt;
        }
      }
    } catch {}
    return '';
  }

  function extractUsageCardText(root = document) {
    // 1) 精确查找 “使用情况” / “Usage” 标题对应的紧凑卡片
    for (const el of qsa('h1, h2, h3, h4, div, span, p', root)) {
      if (!visible(el)) continue;
      const t = norm(textOf(el));
      if (!/^(?:使用情况|Usage)$/i.test(t)) continue;
      let cur = el.parentElement;
      for (let i = 0; i < 3 && cur && cur !== document.body; i++) {
        const ct = textOf(cur);
        if (ct.length >= 16 && ct.length <= 500 && /(?:已使用|已用|used|剩余|remaining|词元|tokens?|%)/i.test(ct)) {
          return ct.replace(/\s+/g, ' ').trim().slice(0, 400);
        }
        cur = cur.parentElement;
      }
      const sib = el.nextElementSibling;
      if (sib && visible(sib)) {
        const st = textOf(sib);
        if (st.length >= 12 && st.length <= 500 && /(?:%|词元|tokens?)/i.test(st)) {
          return st.replace(/\s+/g, ' ').trim().slice(0, 400);
        }
      }
    }
    // 2) 查找同时包含周限额/额外额度与百分比的最紧凑容器
    const cards = [];
    for (const el of qsa('div, section, article', root)) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 36) continue;
      const t = textOf(el);
      if (t.length < 16 || t.length > 520) continue;
      if (/(?:使用情况|周限额|额外的使用额度|Weekly limit|Extra usage)/i.test(t) && /(?:\d+\s*%|词元|tokens?)/i.test(t)) {
        cards.push(t.replace(/\s+/g, ' ').trim());
      }
    }
    if (cards.length) {
      cards.sort((a, b) => a.length - b.length);
      return cards[0].slice(0, 400);
    }
    return '';
  }

  function extractUsage(sel) {
    if (sel.usage) {
      return qsa(sel.usage).map(textOf).filter(Boolean).join(' · ').slice(0, 240);
    }
    // 优先读取当前可见的“使用情况”卡片（含两层周限额+额外额度）
    const card = extractUsageCardText(document);
    if (card) return card;

    // 兜底放宽 DOM 扫描（支持最多 12 个子节点，最长 280 字）
    const candidates = [];
    const nodes = qsa('span, div, p, a, button, small, label, section');
    for (const el of nodes) {
      if (!visible(el)) continue;
      const t = textOf(el);
      if (!t || t.length < 4 || t.length > 280) continue;
      if (el.children.length > 12) continue;
      if (!USAGE_STRONG_RE.test(t)) continue;
      if (el.closest('article') && !el.closest('[role="dialog"]')) continue;
      let best = t;
      const p = el.parentElement;
      if (p && visible(p) && p.children.length <= 12) {
        const pt = textOf(p);
        if (pt.length > t.length && pt.length <= 280 && USAGE_STRONG_RE.test(pt)) best = pt;
      }
      const r = el.getBoundingClientRect();
      let score = 0;
      if (/(?:词元|tokens?)/i.test(best)) score += 6;
      if (/(?:额外的使用额度|周限额|weekly\s+limit|extra\s+usage)/i.test(best)) score += 6;
      if (/\d+\s*%/.test(best)) score += 4;
      if (/(?:额外|已使用|已用|剩余|余|left|remaining|used)/i.test(best)) score += 4;
      if (/(?:\d{1,2}月\d{1,2}日|reset|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(best)) score += 2;
      if (el.closest('[role="dialog"]')) score += 5;
      if (r.left < window.innerWidth * 0.35 || r.top < 120 || r.bottom > window.innerHeight - 160) score += 2;
      candidates.push({ text: best.replace(/\s+/g, ' ').trim(), score });
    }
    candidates.sort((a, b) => b.score - a.score || a.text.length - b.text.length);
    return candidates[0] ? candidates[0].text.slice(0, 280) : '';
  }

  function dispatchClick(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.click();
    return true;
  }

  function closeSettingsDialog() {
    const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
    if (dialog) {
      const btn = Array.from(dialog.querySelectorAll('button, [role="button"]')).find(b => {
        if (!visible(b)) return false;
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
        return /^(?:关闭|Close|Dismiss)$/i.test(lbl);
      });
      if (btn) { dispatchClick(btn); return true; }
    }
    const target = dialog || document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    return true;
  }

  function installDomUsageObserver() {
    if (window.__museppDomObs || !document.body) return;
    let timer = null;
    const check = () => {
      try {
        const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
        if (!dialog || !visible(dialog)) return;
        const txt = extractUsageCardText(dialog);
        if (txt && txt !== window.__museppLastDomUsage) {
          window.__museppLastDomUsage = txt;
          console.log('__MUSEPP_USAGE_DOM__' + txt);
        }
      } catch {}
    };
    const obs = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, 600);
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.__museppDomObs = obs;
  }

  installNetUsageHook();
  installDomUsageObserver();

  function extractAvatar(sel) {
    if (sel.avatar) {
      const el = qsa(sel.avatar).filter(visible)[0] || qsa(sel.avatar)[0];
      return readElementAvatar(el);
    }
    // 1) 精确优先：muse.ai 官方角色虚拟形象容器（如 [role="img"][aria-label="Muse虚拟形象"]）
    const explicitContainers = qsa('[role="img"][aria-label*="Muse虚拟形象"], [role="img"][aria-label*="虚拟形象"], [role="img"][aria-label*="Muse avatar" i], [role="img"][aria-label*="avatar" i]');
    for (const box of explicitContainers) {
      if (!visible(box)) continue;
      const res = readElementAvatar(box);
      if (res) return res;
    }

    // 2) 通用启发式评分（绝不使用域名 muse.ai 加分，排除文件卡片/导航/弹窗/关联应用列表图标）
    const candidates = [];
    for (const el of qsa('video, img, canvas')) {
      if (!visible(el)) continue;
      if (el.closest('[data-testid*="file-card"], [data-testid*="attachment"], [data-testid*="nav-"], [role="dialog"], [role="list"]')) continue;
      const r = el.getBoundingClientRect();
      // 跳过屏幕外的虚拟列表元素或左侧窄图标栏
      if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left < 88) continue;
      const maxDim = Math.max(r.width, r.height);
      const minDim = Math.min(r.width, r.height);
      if (minDim < 32 || maxDim > 320) continue;
      const ratio = r.width / r.height;
      if (ratio < 0.75 || ratio > 1.35) continue;

      const rawSrc = el.currentSrc || el.src || '';
      let srcPath = '';
      if (rawSrc && /^https?:/i.test(rawSrc)) {
        try { srcPath = new URL(rawSrc).pathname.toLowerCase(); } catch { srcPath = ''; }
      }
      const ancAria = (el.closest('[aria-label]')?.getAttribute('aria-label') || '').toLowerCase();
      const meta = [
        el.alt || '', el.title || '', el.className || '', el.id || '',
        el.getAttribute('data-testid') || '', el.getAttribute('aria-label') || '',
        ancAria, srcPath
      ].join(' ').toLowerCase();
      if (/(?:favicon|wordmark|sprite|banner|emoji|sticker|meta-logo|facebook-logo|markdown\.|gmail|calendar|日历|关联)/i.test(meta)) continue;

      const brRaw = getComputedStyle(el).borderRadius || '';
      const br = parseFloat(brRaw) || 0;
      const isRound = br >= minDim * 0.35 || /%/.test(brRaw) && br >= 35;

      let score = 0;
      if (/(?:虚拟形象|avatar|persona|agent|profile|bot|头像)/i.test(meta)) score += 10;
      if (isRound) score += 5;
      if (el.tagName === 'VIDEO' && el.readyState >= 2 && el.videoWidth > 0) score += 6;
      if (el.tagName === 'IMG' && /^blob:/i.test(rawSrc) && el.complete && el.naturalWidth >= 120) score += 6;
      if (r.top < 160 && r.width >= 40 && r.width <= 200) score += 4;
      if (r.left > window.innerWidth * 0.6 && r.top < 240) score += 4;
      if (el.tagName === 'IMG' && /^data:image\/svg/i.test(rawSrc)) score -= 6;
      if (el.closest('[role="button"]') && isRound && r.top < 100 && r.width >= 36 && r.width <= 96) score += 4;

      if (score >= 7) {
        const res = readElementAvatar(el);
        if (res) candidates.push({ score, res });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].res : null;
  }

  window.__musepp = {
    v: 9,
    captureBaseline(sel) {
      const input = findInput(sel.input);
      window.__museppBaseline = new Set(extractColumnBlocks(input));
      window.__museppMediaBaseline = collectChatMediaKeys(input);
      return window.__museppBaseline.size;
    },
    clearBaseline() {
      window.__museppBaseline = null;
      window.__museppMediaBaseline = null;
    },
    snapshot(sel, sentText) {
      const input = findInput(sel.input);
      let lastText = '';
      let media = [];
      let count = 0;
      let source = 'none';

      // 1) 显式配置了 AI 回复选择器时优先使用
      if (sel.assistantMessage) {
        const list = findMessages(sel.assistantMessage);
        count = list.length;
        if (list.length) {
          const lastEl = list[list.length - 1];
          lastText = cleanReplyText(lastEl) || textOf(lastEl);
          const seenM = new Set();
          collectMediaInContainer(lastEl, findComposerRoot(input), media, seenM);
        }
        source = 'selector';
      } else {
        // 2) 优先按发送锚点读取其后新出现的回复与媒体
        if (sentText) {
          const bundle = extractBundleAfterAnchor(sentText, input);
          if (bundle.text || bundle.media.length) {
            lastText = bundle.text;
            media = bundle.media;
            count = 1;
            source = 'anchor';
          }
        }
        // 3) 兼容标准语义类名
        if (!lastText && !media.length) {
          const list = findMessages('');
          if (list.length) {
            count = list.length;
            const lastEl = list[list.length - 1];
            lastText = cleanReplyText(lastEl) || textOf(lastEl);
            const seenM = new Set();
            collectMediaInContainer(lastEl, findComposerRoot(input), media, seenM);
            source = 'heuristic';
          }
        }
        // 4) 聊天列基线文本差分兜底
        if (!lastText && !media.length && sentText) {
          const diff = extractDiffBlocks(sentText, input);
          const freshM = collectFreshMedia(input);
          if (diff || freshM.length) {
            lastText = diff;
            media = freshM;
            count = 1;
            source = 'diff';
          }
        }
      }

      const thinking = isThinkingText(lastText) && !media.length;
      const generating = isGenerating(sel.generating) || thinking;
      const interim = !generating && isInterimProgressText(lastText, media.length);
      return { count, lastText, media, mediaCount: media.length, generating, thinking, interim, source };
    },
    pullLatest(sel, anchorText) {
      const input = findInput(sel.input);
      if (sel.assistantMessage) {
        const list = findMessages(sel.assistantMessage);
        if (list.length) {
          const lastEl = list[list.length - 1];
          const t = cleanReplyText(lastEl) || textOf(lastEl);
          const media = [];
          collectMediaInContainer(lastEl, findComposerRoot(input), media, new Set());
          if ((t && !isThinkingText(t)) || media.length) return { text: t, media, source: 'selector' };
        }
      }
      if (anchorText) {
        const bundle = extractBundleAfterAnchor(anchorText, input);
        if ((bundle.text && !isThinkingText(bundle.text)) || bundle.media.length) {
          return { text: bundle.text, media: bundle.media, source: 'anchor' };
        }
      }
      const list = findMessages('');
      if (list.length) {
        const lastEl = list[list.length - 1];
        const t = cleanReplyText(lastEl) || textOf(lastEl);
        const media = [];
        collectMediaInContainer(lastEl, findComposerRoot(input), media, new Set());
        if ((t && !isThinkingText(t)) || media.length) return { text: t, media, source: 'heuristic' };
      }
      const fallback = extractLastChatBlock(input);
      const freshM = collectFreshMedia(input);
      if (fallback || freshM.length) return { text: fallback, media: freshM, source: 'column' };
      return { text: '', media: [], source: 'none' };
    },
    focusAndClear(sel) {
      const el = findInput(sel.input);
      if (!el) return { ok: false, error: '未找到输入框，请在 Muse 设置中拾取“输入框”选择器' };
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
    inputText(sel) {
      const el = findInput(sel.input);
      return el ? (el.value !== undefined && el.tagName !== 'DIV' ? el.value : textOf(el)) : '';
    },
    clickSend(sel) {
      const input = findInput(sel.input);
      const b = findSend(sel.sendButton, input);
      if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') { b.click(); return true; }
      return false;
    },
    usage(sel) { return extractUsage(sel); },
    usageNet() { return window.__museppNetUsage || scanSsrUsage() || ''; },
    avatar(sel) { return extractAvatar(sel); },
    hasSettingsDialog() {
      const d = document.querySelector('[role="dialog"], [aria-modal="true"]');
      return !!(d && visible(d));
    },
    async probeUsageViaSettings(sel) {
      const existing = extractUsage(sel);
      if (existing && /(?:\d+\s*%|词元|tokens?)/i.test(existing)) return existing;
      const curDialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
      const alreadyOpen = !!(curDialog && visible(curDialog));
      let opened = alreadyOpen;
      if (!opened) {
        // muse.ai 实测入口：[data-testid="hatch-dock-more"] -> [role="menuitem"](设置/Settings)
        const dock = document.querySelector('[data-testid="hatch-dock-more"]')
          || qsa('button, [role="button"]').find(el => visible(el) && /^(?:设置|Settings)$/i.test((el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()));
        if (dock) {
          dispatchClick(dock);
          await new Promise(r => setTimeout(r, 450));
          if (document.querySelector('[role="dialog"], [aria-modal="true"]')) {
            opened = true;
          } else {
            const item = qsa('[role="menuitem"]').find(el => visible(el) && /^(?:设置|Settings)/i.test(textOf(el)));
            if (item) {
              dispatchClick(item);
              opened = true;
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
            }
          }
        }
      }
      if (!opened) return '';
      let text = '';
      const deadline = Date.now() + 6500;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 220));
        const d = document.querySelector('[role="dialog"], [aria-modal="true"]');
        text = extractUsageCardText(d || document) || extractUsage(sel);
        if (text && /(?:\d+\s*%|词元|tokens?)/i.test(text)) break;
      }
      if (!alreadyOpen) {
        closeSettingsDialog();
        await new Promise(r => setTimeout(r, 200));
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
        }
      }
      return text && /(?:\d+\s*%|词元|tokens?)/i.test(text) ? text : '';
    },
    closeSettings() { return closeSettingsDialog(); },
    remoteName() { return extractRemoteName(); },
    composerAttachmentInfo(sel) { return composerAttachmentInfo(sel); },
    clearComposerAttachments(sel) { return clearComposerAttachments(sel); },
    triggerFileChange() {
      const el = document.querySelector('input[type="file"]');
      if (el) el.dispatchEvent(new Event('change', { bubbles: true }));
      return !!el;
    },
    navigateToConnections() {
      const el = document.querySelector('[data-testid="hatch-nav-system-item-636f6e6e656374696f6e73"]')
        || qsa('a, button, [role="button"]').find(n => {
          if (!visible(n)) return false;
          const r = n.getBoundingClientRect();
          if (r.left > 240) return false;
          const lbl = ((n.getAttribute('aria-label') || '') + ' ' + textOf(n)).trim();
          return /(?:Muse\s*互联功能|Connections)/i.test(lbl) || /\/connections(?:\/|$|\?)/i.test(n.getAttribute('href') || '');
        });
      if (!el) return false;
      dispatchClick(el);
      return true;
    },
    navigateToMainChat() {
      const el = document.querySelector('[data-testid="hatch-nav-system-item-63686174"]')
        || qsa('a[href="/"]').find(n => visible(n) && n.getBoundingClientRect().left <= 240)
        || qsa('a, button, [role="button"]').find(n => {
          if (!visible(n)) return false;
          const r = n.getBoundingClientRect();
          if (r.left > 240) return false;
          const lbl = ((n.getAttribute('aria-label') || '') + ' ' + textOf(n)).trim();
          return /^(?:聊天|主聊天|Chat)$/i.test(lbl);
        });
      if (!el) return false;
      dispatchClick(el);
      return true;
    },
    installInviteHook() { installInviteClipboardHook(); return true; },
    clickPeerShareLink() {
      installInviteClipboardHook();
      window.__museppInviteUrl = '';
      const btn = document.querySelector('[data-testid="connections-share-link"]')
        || qsa('button, [role="button"]').find(el => visible(el) && /(?:分享链接以建立连接|Share link to connect)/i.test(textOf(el)));
      if (!btn) return false;
      dispatchClick(btn);
      return true;
    },
    readInviteUrl() { return window.__museppInviteUrl || ''; }
  };
})();
`;

// 元素拾取器：鼠标悬停高亮，点击后生成 CSS 选择器并通过 console 回传
const PICKER_SCRIPT = mode => String.raw`
(() => {
  if (window.__museppPicker) window.__museppPicker.stop();
  const MODE = ${JSON.stringify(mode)};
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #1e40af;background:rgba(30,64,175,.14);border-radius:4px;transition:all .05s';
  const tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;z-index:2147483647;top:10px;left:50%;transform:translateX(-50%);background:#0f172a;color:#fff;padding:8px 14px;border-radius:8px;font:14px sans-serif;box-shadow:0 4px 20px rgba(0,0,0,.35)';
  tip.textContent = 'Muse++ 拾取模式：点击目标元素（' + MODE + '），按 Esc 取消';
  document.body.append(box, tip);
  const okClass = c => c && c.length < 40 && !/^(css|sc|jsx|emotion)-|[0-9a-f]{6,}|:|\[|\//i.test(c);
  const esc = s => CSS.escape(s);
  function part(el, withClass) {
    let p = el.tagName.toLowerCase();
    if (withClass) {
      const cls = Array.from(el.classList).filter(okClass).slice(0, 3);
      if (cls.length) p += cls.map(c => '.' + esc(c)).join('');
    }
    for (const a of ['data-testid', 'data-role', 'data-message-author-role', 'role', 'aria-label', 'name', 'placeholder']) {
      const v = el.getAttribute(a);
      if (v && v.length < 40 && !(a === 'aria-label' && MODE === 'assistantMessage')) { p += '[' + a + '="' + v.replace(/"/g, '\\"') + '"]'; break; }
    }
    return p;
  }
  function build(el) {
    if (MODE !== 'assistantMessage' && MODE !== 'usage' && MODE !== 'avatar' && el.id && !/\d{3,}/.test(el.id)) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    for (let i = 0; cur && cur !== document.body && i < 4; i++) {
      parts.unshift(part(cur, true));
      const sel = parts.join(' > ');
      let n; try { n = document.querySelectorAll(sel); } catch { n = []; }
      const hit = Array.from(n).includes(el);
      const generic = MODE === 'assistantMessage';
      const hasHook = /[.\[]/.test(parts[0]);
      if (hit && (generic ? hasHook || i >= 1 : n.length === 1)) return sel;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  let current = null;
  const move = e => {
    current = e.target;
    const r = current.getBoundingClientRect();
    Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  };
  const click = e => {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const sel = build(current || e.target);
    let count = 0; try { count = document.querySelectorAll(sel).length; } catch {}
    console.log('__MUSEPP_PICK__' + JSON.stringify({ mode: MODE, selector: sel, count }));
    stop();
  };
  const key = e => { if (e.key === 'Escape') { console.log('__MUSEPP_PICK__' + JSON.stringify({ mode: MODE, cancel: true })); stop(); } };
  function stop() {
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('click', click, true);
    document.removeEventListener('keydown', key, true);
    box.remove(); tip.remove();
    window.__museppPicker = null;
  }
  document.addEventListener('mousemove', move, true);
  document.addEventListener('click', click, true);
  document.addEventListener('keydown', key, true);
  window.__museppPicker = { stop };
})();
`;

class MuseManager {
  constructor(store, emit) {
    this.store = store;
    this.emit = emit;          // (channel, payload) => 发给渲染进程
    this.windows = new Map();  // museId -> BrowserWindow
    this.queues = new Map();   // museId -> Promise（同一账号串行发送）
    this.busy = new Set();
    this.syncLocks = new Map(); // museId -> Promise（防并发重复同步/弹窗探测）
    this.netRequests = new Map(); // `${museId}:${requestId}` -> url
    this.quitting = false;
    this._usageTimer = setInterval(() => this.refreshAllUsage(), 60 * 1000);
  }

  isLoaded(museId) {
    const win = this.windows.get(museId);
    return !!(win && !win.isDestroyed());
  }

  ensureWindow(museId) {
    const muse = this.store.getMuse(museId);
    if (!muse) throw new Error('Muse 不存在');
    let win = this.windows.get(museId);
    if (win && !win.isDestroyed()) return win;
    win = new BrowserWindow({
      width: 1180, height: 860, show: false,
      title: `${muse.name} · Muse 网页`,
      backgroundColor: '#f8fafc',
      ...(fs.existsSync(ICON_PATH) ? { icon: ICON_PATH } : {}),
      autoHideMenuBar: true,
      webPreferences: {
        partition: muse.partition,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false // 隐藏时也保持页面运行，保证能收到回复
      }
    });
    win.on('close', e => {
      if (!this.quitting) { e.preventDefault(); win.hide(); }
    });
    win.on('closed', () => {
      this.windows.delete(museId);
      for (const k of this.netRequests.keys()) {
        if (k.startsWith(museId + ':')) this.netRequests.delete(k);
      }
    });
    win.webContents.setWindowOpenHandler(() => {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: muse.partition } } };
    });
    win.webContents.on('console-message', (e, level, message) => {
      const msg = (e && e.message) || message || '';
      if (typeof msg !== 'string') return;
      if (msg.startsWith('__MUSEPP_PICK__')) {
        try {
          const data = JSON.parse(msg.slice('__MUSEPP_PICK__'.length));
          this.emit('muse:picked', { museId, ...data });
        } catch {}
      } else if (msg.startsWith('__MUSEPP_USAGE_DOM__')) {
        const raw = msg.slice('__MUSEPP_USAGE_DOM__'.length).trim();
        const usageInfo = raw ? parseUsageText(raw) : null;
        if (usageInfo) this._applyProfilePatch(museId, win, { usageInfo });
      } else if (msg.startsWith('__MUSEPP_USAGE_NET__')) {
        const raw = msg.slice('__MUSEPP_USAGE_NET__'.length);
        const found = extractFromNetworkText(raw);
        if (found.usageInfo || found.avatarUrl) this._applyProfilePatch(museId, win, found, false, { source: 'network' });
      }
    });
    win.webContents.on('did-finish-load', () => {
      this.emit('muse:status', { museId, loaded: true });
      setTimeout(() => this.syncProfile(museId), 2000);
      setTimeout(() => {
        const m = this.store.getMuse(museId);
        const needProbe = !!(m && !m.usageText && !win.isDestroyed() && !win.isVisible());
        this.syncProfile(museId, { allowUiProbe: needProbe });
      }, 6000);
    });
    win.webContents.on('did-navigate-in-page', () => {
      setTimeout(() => this.syncProfile(museId), 2000);
    });
    this._attachNetworkObserver(museId, win);
    win.loadURL(muse.url).catch(err => this.emit('muse:status', { museId, loaded: false, error: err.message }));
    this.windows.set(museId, win);
    return win;
  }

  _attachNetworkObserver(museId, win) {
    try {
      const dbg = win.webContents.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      dbg.sendCommand('Network.enable').catch(() => {});
      dbg.on('message', async (_event, method, params) => {
        if (win.isDestroyed()) return;
        const key = `${museId}:${params.requestId}`;
        if (method === 'Network.responseReceived') {
          const url = (params.response && params.response.url) || '';
          const mime = (params.response && params.response.mimeType) || '';
          const headers = (params.response && params.response.headers) || {};
          const lowerH = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
          const rlLimit = Number(lowerH['x-ratelimit-limit-tokens']);
          const rlRem = Number(lowerH['x-ratelimit-remaining-tokens']);
          if (Number.isFinite(rlLimit) && rlLimit > 0 && Number.isFinite(rlRem) && rlRem >= 0) {
            const pct = Math.max(0, Math.min(100, Math.round(((rlLimit - rlRem) / rlLimit) * 100)));
            this._applyProfilePatch(museId, win, {
              usageInfo: {
                text: `已用 ${pct}% · 余 ${formatTokenCount(rlRem)}`,
                percent: pct,
                extra: false,
                resetText: '',
                raw: `ratelimit ${rlRem}/${rlLimit}`,
                updatedAt: Date.now()
              }
            }, false, { source: 'network' });
          }
          if ((/(?:json|graphql|javascript|text\/plain)/i.test(mime) && !/\.js(\?|$)/.test(url))
            || /graphql|trpc|api\/|quota|usage|token|billing|account|profile|settings|entitlement|subscription|plan/i.test(url)) {
            if (!/\/api\/falco|marketing\/.*pixel/i.test(url)) {
              this.netRequests.set(key, url);
            }
          }
        } else if (method === 'Network.loadingFinished') {
          const url = this.netRequests.get(key);
          if (!url) return;
          this.netRequests.delete(key);
          try {
            const body = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId });
            if (!body || !body.body || body.body.length > 4 * 1024 * 1024) return;
            const raw = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
            const found = extractFromNetworkText(raw);
            if (found.usageInfo || found.avatarUrl) {
              await this._applyProfilePatch(museId, win, found, false, { source: 'network' });
            }
          } catch {}
        } else if (method === 'Network.loadingFailed') {
          this.netRequests.delete(key);
        }
      });
    } catch {}
  }

  async _fetchImageAsDataUrl(win, url) {
    if (!url || !/^https?:\/\//i.test(url) || win.isDestroyed()) return '';
    try {
      const ses = win.webContents.session;
      const res = typeof ses.fetch === 'function' ? await ses.fetch(url) : await fetch(url);
      if (!res.ok) return '';
      const ct = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
      if (!ct.startsWith('image/')) return '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 512 * 1024) return '';
      return `data:${ct};base64,${buf.toString('base64')}`;
    } catch {
      return '';
    }
  }

  async _applyProfilePatch(museId, win, { usageInfo, avatarUrl, avatarDataUrl }, forceAvatar = false, { source = 'dom' } = {}) {
    const muse = this.store.getMuse(museId);
    if (!muse) return false;
    const patch = {};
    let changed = false;

    if (isValidUsageInfo(usageInfo)) {
      const prevInfo = muse.usageInfo;
      const prevValid = isValidUsageInfo(prevInfo);
      const prevFresh = prevValid && (Date.now() - (prevInfo.updatedAt || 0) < 30 * 60 * 1000);
      const blockDowngrade = source === 'network' && prevFresh && scoreUsageInfo(prevInfo) > scoreUsageInfo(usageInfo);
      if (!blockDowngrade) {
        const prevText = muse.usageText || '';
        const prevPct = prevInfo ? prevInfo.percent : null;
        if (usageInfo.text !== prevText || usageInfo.percent !== prevPct) {
          patch.usageText = usageInfo.text;
          patch.usageInfo = usageInfo;
          changed = true;
        }
      }
    }

    const canUpdateAvatar = forceAvatar || muse.avatarSource !== 'manual';
    if (canUpdateAvatar) {
      let dataUrl = avatarDataUrl || '';
      if (!dataUrl && avatarUrl) dataUrl = await this._fetchImageAsDataUrl(win, avatarUrl);
      if (dataUrl && dataUrl.startsWith('data:image/') && dataUrl !== muse.avatar) {
        patch.avatar = dataUrl;
        patch.avatarSource = 'auto';
        changed = true;
      }
    }

    if (changed) {
      this.store.updateMuse(museId, patch);
      this.emit('muse:updated', { ...this.store.getMuse(museId), loaded: this.isLoaded(museId) });
    }
    return changed;
  }

  show(museId) {
    const win = this.ensureWindow(museId);
    win.show();
    win.focus();
  }

  reload(museId, url) {
    const win = this.ensureWindow(museId);
    if (url) win.loadURL(url); else win.reload();
  }

  async logout(museId) {
    const muse = this.store.getMuse(museId);
    const win = this.ensureWindow(museId);
    await win.webContents.session.clearStorageData();
    win.loadURL(muse.url);
  }

  destroy(museId) {
    const win = this.windows.get(museId);
    if (win && !win.isDestroyed()) { win.removeAllListeners('close'); win.destroy(); }
    this.windows.delete(museId);
  }

  async _exec(museId, code) {
    const win = this.ensureWindow(museId);
    const wc = win.webContents;
    if (wc.isLoading()) await new Promise(r => wc.once('did-stop-loading', r));
    await wc.executeJavaScript(PAGE_HELPERS, true);
    return wc.executeJavaScript(code, true);
  }

  _sel(museId) {
    const muse = this.store.getMuse(museId);
    return JSON.stringify({ ...this.store.data.settings.defaultSelectors, ...pickNonEmpty(muse.selectors) });
  }

  async startPicker(museId, mode) {
    this.show(museId);
    await this._exec(museId, PICKER_SCRIPT(mode));
  }

  async testSelectors(museId) {
    const sel = this._sel(museId);
    return this._exec(museId, `(() => {
      const s = ${sel};
      const snap = window.__musepp.snapshot(s, '');
      const pulled = window.__musepp.pullLatest(s, '');
      const input = !!window.__musepp.focusAndClear(s).ok;
      const av = window.__musepp.avatar(s);
      return {
        input,
        messages: snap.count,
        lastText: snap.lastText.slice(0, 200),
        universalText: (pulled && pulled.text ? pulled.text : '').slice(0, 200),
        universalSource: pulled ? pulled.source : 'none',
        generating: snap.generating,
        usage: window.__musepp.usage(s),
        hasAvatar: !!av
      };
    })()`);
  }

  /** 手动拉取网页中最新一条 AI 回复（含新生成的图片/视频/文件） */
  async pullLatestReply(museId, anchorText = '', { groupId = '' } = {}) {
    const win = this.ensureWindow(museId);
    const sel = this._sel(museId);
    const r = await this._exec(
      museId,
      `window.__musepp.pullLatest(${sel}, ${JSON.stringify(anchorText)})`
    );
    const mediaRes = await this._materializeMedia(museId, win, (r && r.media) || [], groupId);
    return {
      text: (r && r.text) || '',
      images: mediaRes.images,
      attachments: mediaRes.attachments,
      source: (r && r.source) || 'none'
    };
  }

  /** 将页面捕获的 data:/http(s) 图片、视频、文件落盘到本群文件目录 */
  async _materializeMedia(museId, win, rawMedia, groupId = '') {
    const images = [];
    const attachments = [];
    if (!Array.isArray(rawMedia) || !rawMedia.length || win.isDestroyed()) return { images, attachments };
    const seenHash = new Set();
    const cacheDir = path.join(this.store.dir, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const MAX_BYTES = 25 * 1024 * 1024;

    for (const item of rawMedia.slice(0, 6)) {
      try {
        let buf = null;
        let mime = item.kind === 'image' ? 'image/png' : (item.kind === 'video' ? 'video/mp4' : 'application/octet-stream');
        if (item.dataUrl && item.dataUrl.startsWith('data:')) {
          const m = item.dataUrl.match(/^data:([^;,]+);base64,(.+)$/s);
          if (!m) continue;
          mime = m[1].trim().toLowerCase();
          buf = Buffer.from(m[2], 'base64');
        } else if (item.url && /^https?:\/\//i.test(item.url)) {
          const ses = win.webContents.session;
          const res = typeof ses.fetch === 'function' ? await ses.fetch(item.url) : await fetch(item.url);
          if (!res.ok) continue;
          const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (ct) mime = ct;
          buf = Buffer.from(await res.arrayBuffer());
        }
        if (!buf || !buf.length || buf.length > MAX_BYTES) continue;
        const hash = crypto.createHash('md5').update(buf).digest('hex');
        if (seenHash.has(hash)) continue;
        seenHash.add(hash);

        let saved;
        if (groupId && this.store.getGroup(groupId)) {
          saved = this.store.addFileFromBuffer(groupId, item.name || `muse_${item.kind}`, buf, { mime });
        } else {
          const ext = mime === 'image/jpeg' ? '.jpg' : (mime === 'image/webp' ? '.webp' : (mime === 'video/mp4' ? '.mp4' : '.png'));
          const safeName = String(item.name || `muse_${hash.slice(0, 8)}${ext}`).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
          const dest = path.join(cacheDir, hash.slice(0, 10) + '_' + safeName);
          if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
          saved = {
            id: 'mc_' + hash.slice(0, 8), name: safeName, path: dest, size: buf.length,
            url: pathToFileURL(dest).href, mime,
            isImage: mime.startsWith('image/'), isVideo: mime.startsWith('video/'),
            addedAt: Date.now()
          };
        }
        if (saved.isImage) images.push(saved);
        attachments.push(saved);
      } catch {}
    }
    return { images, attachments };
  }

  /** 通过 CDP DOM.setFileInputFiles 静默把本地文件真正上传到目标 Muse 输入框 */
  async _attachFilesToComposer(museId, win, attachments) {
    const paths = (Array.isArray(attachments) ? attachments : [])
      .map(a => (typeof a === 'string' ? a : (a && a.path)))
      .filter(p => p && fs.existsSync(p))
      .slice(0, 6);
    if (!paths.length) return { uploaded: [], failed: [] };

    const sel = this._sel(museId);
    const beforeInfo = await this._exec(museId, `window.__musepp.composerAttachmentInfo(${sel})`).catch(() => ({ count: 0, uploading: false }));
    let ok = false;
    const dbg = win.webContents.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('DOM.enable');
      const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
      const { nodeId } = await dbg.sendCommand('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: 'input[type="file"]'
      });
      if (nodeId) {
        await dbg.sendCommand('DOM.setFileInputFiles', { nodeId, files: paths });
        await this._exec(museId, `window.__musepp.triggerFileChange()`).catch(() => {});
        ok = true;
      }
    } catch {}

    // 兜底：若找不到 input[type="file"] 且全为图片，尝试剪贴板粘贴
    if (!ok) {
      const imgs = paths.filter(p => /\.(png|jpe?g|webp|gif)$/i.test(p));
      if (imgs.length) {
        try {
          const prevText = clipboard.readText();
          for (const p of imgs) {
            const ni = nativeImage.createFromPath(p);
            if (!ni.isEmpty()) {
              clipboard.writeImage(ni);
              win.webContents.focus();
              win.webContents.paste();
              await sleep(400);
            }
          }
          if (prevText) clipboard.writeText(prevText);
          ok = true;
        } catch {}
      }
    }

    if (!ok) return { uploaded: [], failed: paths };

    // 等待缩略图/附件预览渲染且上传完成（最多 10 秒）
    const deadline = Date.now() + 10000;
    let sawPreview = false;
    while (Date.now() < deadline) {
      await sleep(400);
      if (win.isDestroyed()) break;
      const info = await this._exec(museId, `window.__musepp.composerAttachmentInfo(${sel})`).catch(() => ({ count: 0, uploading: false }));
      if (info.count > beforeInfo.count) sawPreview = true;
      if (sawPreview && !info.uploading) break;
    }
    if (!sawPreview) {
      // 即使预览计数未增，CDP setFileInputFiles 成功也给 800ms 让内部状态稳定
      await sleep(800);
    }
    return { uploaded: paths, failed: [] };
  }

  /** 原生 Muse 互联：在指定账号中生成官方邀请链接 https://muse.ai/peer/accept#... */
  async createPeerInviteLink(museId) {
    const muse = this.store.getMuse(museId);
    if (!muse) throw new Error('Muse 不存在');
    const win = this.ensureWindow(museId);
    const wc = win.webContents;
    await this._waitPageHydrated(win);
    const prevUrl = wc.getURL() || muse.url || 'https://muse.ai/';
    const prevClip = clipboard.readText();
    try {
      const onMuse = /^https:\/\/muse\.ai\//i.test(wc.getURL() || '');
      let navOk = false;
      if (onMuse) {
        navOk = await this._exec(museId, `window.__musepp.navigateToConnections()`).catch(() => false);
      }
      if (!navOk || !onMuse) {
        await wc.loadURL('https://muse.ai/connections').catch(err => {
          if (err && err.code !== 'ERR_ABORTED' && err.errno !== -3) throw err;
        });
      }
      let clicked = false;
      const waitBtn = Date.now() + 15000;
      while (Date.now() < waitBtn) {
        if (wc.isDestroyed()) throw new Error('窗口已关闭');
        try {
          clicked = await this._exec(museId, `window.__musepp.clickPeerShareLink()`);
          if (clicked) break;
        } catch {}
        await sleep(450);
      }
      if (!clicked) throw new Error('未找到「分享链接以建立连接」按钮，请确认该账号已登录 Muse');

      let inviteUrl = '';
      const waitUrl = Date.now() + 6000;
      while (Date.now() < waitUrl) {
        await sleep(250);
        const fromHook = await this._exec(museId, `window.__musepp.readInviteUrl()`).catch(() => '');
        const fromClip = clipboard.readText() || '';
        const cand = /https:\/\/muse\.ai\/peer\//i.test(fromHook) ? fromHook : (/https:\/\/muse\.ai\/peer\//i.test(fromClip) ? fromClip : '');
        if (cand) { inviteUrl = cand.trim(); break; }
      }
      if (!inviteUrl) throw new Error('未能获取到 Muse 互联邀请链接，请点“互联权限”手动复制');
      return { ok: true, url: inviteUrl, fromName: muse.name, remoteName: muse.remoteName || '' };
    } finally {
      if (!win.isDestroyed()) {
        // 尽量通过 SPA 切回主聊天页，避免触发导航中断
        const backOk = await this._exec(museId, `window.__musepp.navigateToMainChat()`).catch(() => false);
        if (!backOk) {
          const backUrl = /^https:\/\/muse\.ai\/(?:connections|peer)/i.test(prevUrl) ? 'https://muse.ai/' : prevUrl;
          wc.loadURL(backUrl).catch(() => {});
        }
      }
      if (prevClip && !/https:\/\/muse\.ai\/peer\//i.test(prevClip)) {
        try { clipboard.writeText(prevClip); } catch {}
      }
    }
  }

  /** 在目标账号的独立隔离窗口打开邀请链接，供用户确认建立原生互联 */
  openPeerInviteInMuse(targetMuseId, inviteUrl) {
    if (!inviteUrl || !/^https:\/\/muse\.ai\/peer\//i.test(inviteUrl)) {
      throw new Error('无效的 Muse 互联链接');
    }
    const win = this.ensureWindow(targetMuseId);
    win.loadURL(inviteUrl).catch(() => {});
    win.show();
    win.focus();
    return true;
  }

  /** 打开指定账号的「Muse 互联功能」页面查看连接与权限 */
  openPeerNetworkPage(museId) {
    const win = this.ensureWindow(museId);
    win.loadURL('https://muse.ai/connections').catch(() => {});
    win.show();
    win.focus();
    return true;
  }

  async syncProfile(museId, { forceAvatar = false, allowUiProbe = false } = {}) {
    if (this.syncLocks.has(museId)) return this.syncLocks.get(museId);
    const task = this._syncProfileImpl(museId, { forceAvatar, allowUiProbe }).finally(() => {
      this.syncLocks.delete(museId);
    });
    this.syncLocks.set(museId, task);
    return task;
  }

  async _waitPageHydrated(win) {
    const wc = win.webContents;
    if (win.isDestroyed() || wc.isDestroyed()) return;
    if (wc.isLoading() || !wc.getURL() || wc.getURL() === 'about:blank') {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 10000);
        wc.once('did-finish-load', () => { clearTimeout(t); resolve(); });
        wc.once('did-fail-load', () => { clearTimeout(t); resolve(); });
      });
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (win.isDestroyed() || wc.isDestroyed()) return;
      try {
        const ready = await wc.executeJavaScript(`!!(document.querySelector('[data-testid="hatch-dock-more"], textarea, [contenteditable="true"]') || (document.body && (document.body.innerText || '').trim().length > 40))`, true);
        if (ready) break;
      } catch {}
      await sleep(350);
    }
  }

  async _syncProfileImpl(museId, { forceAvatar = false, allowUiProbe = false } = {}) {
    const muse = this.store.getMuse(museId);
    if (!muse) return { ok: false, error: 'Muse 不存在' };
    const win = this.windows.get(museId);
    if (!win || win.isDestroyed()) return { ok: false, error: '网页窗口尚未打开' };
    try {
      await this._waitPageHydrated(win);
      if (win.isDestroyed()) return { ok: false, error: '网页窗口已关闭' };
      const sel = this._sel(museId);
      const result = await this._exec(museId, `(() => {
        const s = ${sel};
        return { usage: window.__musepp.usage(s), usageNet: window.__musepp.usageNet(), avatar: window.__musepp.avatar(s), remoteName: window.__musepp.remoteName() };
      })()`);
      if (result && result.remoteName && result.remoteName !== muse.remoteName) {
        this.store.updateMuse(museId, { remoteName: result.remoteName });
      }
      let usageInfo = result && result.usage ? parseUsageText(result.usage) : null;
      let netAvatarUrl = '';
      if (!usageInfo || usageInfo.percent === null) {
        if (result && result.usageNet) {
          const foundNet = extractFromNetworkText(result.usageNet);
          if (foundNet.usageInfo) usageInfo = foundNet.usageInfo;
          if (foundNet.avatarUrl) netAvatarUrl = foundNet.avatarUrl;
        }
      }
      let avatarDataUrl = result && result.avatar && result.avatar.dataUrl ? result.avatar.dataUrl : '';
      let avatarUrl = (result && result.avatar && result.avatar.url ? result.avatar.url : '') || netAvatarUrl;

      // 若仍未拿到额度（或用户显式点击“同步”），在不干扰发送任务的前提下通过设置弹窗自动读取
      const needProbe = (!usageInfo || usageInfo.percent === null) || allowUiProbe;
      const canProbe = !this.busy.has(museId) && (!win.isVisible() || allowUiProbe);
      if (needProbe && canProbe) {
        let probedText = '';
        try {
          probedText = await this._exec(museId, `window.__musepp.probeUsageViaSettings(${sel})`);
        } catch {}
        if (!probedText && !win.isDestroyed()) {
          try {
            const wc = win.webContents;
            wc.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: ['control'] });
            wc.sendInputEvent({ type: 'char', keyCode: ',', modifiers: ['control'] });
            wc.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: ['control'] });
            await sleep(900);
            probedText = await this._exec(museId, `window.__musepp.usage(${sel})`);
            await this._exec(museId, `window.__musepp.closeSettings()`).catch(() => {});
          } catch {}
        }
        if (probedText) {
          const probedInfo = parseUsageText(probedText);
          if (probedInfo && (probedInfo.percent !== null || !usageInfo)) usageInfo = probedInfo;
        }
      }

      await this._applyProfilePatch(museId, win, { usageInfo, avatarUrl, avatarDataUrl }, forceAvatar);
      const latest = this.store.getMuse(museId);
      return {
        ok: true,
        avatarUpdated: !!latest.avatar && (forceAvatar || !!avatarDataUrl || !!avatarUrl),
        hasAvatar: !!latest.avatar,
        usageText: latest.usageText || '',
        usageInfo: latest.usageInfo || null
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async refreshUsage(museId) { return this.syncProfile(museId); }

  refreshAllUsage() {
    for (const id of this.windows.keys()) this.syncProfile(id);
  }

  isBusy(museId) { return this.busy.has(museId); }

  ask(museId, text, { onProgress, attachments = [], groupId = '' } = {}) {
    const prev = this.queues.get(museId) || Promise.resolve();
    const job = prev.catch(() => {}).then(() => this._ask(museId, text, { onProgress, attachments, groupId }));
    this.queues.set(museId, job);
    return job;
  }

  async _ask(museId, text, { onProgress, attachments = [], groupId = '' } = {}) {
    const settings = this.store.data.settings;
    const sel = this._sel(museId);
    this.busy.add(museId);
    this.emit('muse:busy', { museId, busy: true });
    try {
      const win = this.ensureWindow(museId);
      const wc = win.webContents;

      // 等待输入框渲染完成（最多 10 秒，避免刚启动时 SPA 未水合就报错）
      let focus = { ok: false, error: '未找到输入框，请在 Muse 设置中拾取“输入框”选择器' };
      const inputDeadline = Date.now() + 10000;
      while (Date.now() < inputDeadline) {
        if (wc.isDestroyed()) throw new Error('Muse 窗口已关闭');
        try {
          focus = await this._exec(museId, `window.__musepp.focusAndClear(${sel})`);
          if (focus && focus.ok) break;
        } catch {}
        await sleep(500);
      }
      if (!focus || !focus.ok) throw new Error((focus && focus.error) || '未找到输入框，请在 Muse 设置中拾取“输入框”选择器');

      // 发送前记录快照与聊天列基线文本+媒体
      const before = await this._exec(museId, `window.__musepp.snapshot(${sel}, '')`);
      await this._exec(museId, `window.__musepp.captureBaseline(${sel})`);

      // 若本条消息携带附件，先真正上传到目标 Muse 输入框
      let uploadRes = { uploaded: [], failed: [] };
      if (Array.isArray(attachments) && attachments.length) {
        uploadRes = await this._attachFilesToComposer(museId, win, attachments);
      }

      wc.focus();
      await wc.insertText(text);
      await sleep(400);

      const typed = await this._exec(museId, `window.__musepp.inputText(${sel})`);
      if (!typed || typed.length < Math.min(10, text.length) / 2) throw new Error('文本未能写入输入框，请检查“输入框”选择器');

      const clicked = await this._exec(museId, `window.__musepp.clickSend(${sel})`);
      if (!clicked) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        wc.sendInputEvent({ type: 'char', keyCode: '\r' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
      }

      // 轮询等待：出现新回复（跳过思考态/回显），兼容异步生图/生视频过渡态
      const timeoutMs = settings.replyTimeoutSec * 1000;
      const deadline = Date.now() + timeoutMs;
      const interimGraceMs = Math.min(45000, Math.floor(timeoutMs / 2));
      const sentHead = text.trim().slice(0, 60);
      const sentJson = JSON.stringify(text);
      let lastText = '';
      let lastMediaCount = 0;
      let lastMediaRaw = [];
      let stableSince = 0;
      let started = false;
      let firstContentAt = 0;
      while (Date.now() < deadline) {
        await sleep(800);
        if (wc.isDestroyed()) throw new Error('Muse 窗口已关闭');
        let snap;
        try { snap = await this._exec(museId, `window.__musepp.snapshot(${sel}, ${sentJson})`); } catch { continue; }
        const curMedia = Array.isArray(snap && snap.media) ? snap.media : [];
        if (!snap || (!snap.lastText && !curMedia.length) || snap.thinking) continue;
        const isEcho = sentHead && snap.lastText && snap.lastText.startsWith(sentHead) && !curMedia.length;
        if (isEcho) continue;
        const isNew = snap.source === 'anchor' || snap.source === 'diff'
          || curMedia.length > 0
          || snap.count > before.count
          || snap.lastText !== before.lastText;
        if (!isNew) continue;
        if (!started) firstContentAt = Date.now();
        started = true;
        if (snap.lastText !== lastText || curMedia.length !== lastMediaCount) {
          lastText = snap.lastText || lastText;
          lastMediaCount = curMedia.length;
          lastMediaRaw = curMedia;
          stableSince = Date.now();
          onProgress && onProgress(lastText);
        } else if (!snap.generating && Date.now() - stableSince >= settings.stableMs) {
          // 过渡态文案（如“生成中，好了发群里”）且尚未产出媒体时继续宽限等待
          if (snap.interim && !curMedia.length && Date.now() - firstContentAt < interimGraceMs) {
            continue;
          }
          break;
        }
      }
      if (!started) throw new Error('等待回复超时：未检测到新回复，可点击“拉取最新回复”或在设置中拾取“AI 回复”选择器');

      const mediaRes = await this._materializeMedia(museId, win, lastMediaRaw, groupId);
      const muse = this.store.getMuse(museId);
      this.store.updateMuse(museId, { stats: {
        sentChars: (muse.stats?.sentChars || 0) + text.length,
        recvChars: (muse.stats?.recvChars || 0) + lastText.length,
        tasks: (muse.stats?.tasks || 0) + 1 } });
      this.emit('muse:updated', { ...this.store.getMuse(museId), loaded: this.isLoaded(museId) });
      this.syncProfile(museId);
      return {
        text: lastText,
        images: mediaRes.images,
        attachments: mediaRes.attachments,
        uploadedFiles: uploadRes.uploaded.map(p => path.basename(p)),
        failedFiles: uploadRes.failed.map(p => path.basename(p)),
        timeout: Date.now() >= deadline
      };
    } finally {
      try { await this._exec(museId, `window.__musepp && window.__musepp.clearBaseline && window.__musepp.clearBaseline()`); } catch {}
      this.busy.delete(museId);
      this.emit('muse:busy', { museId, busy: false });
    }
  }

  async exportSessionData(museId) {
    const muse = this.store.getMuse(museId);
    if (!muse) return { url: '', cookies: [], localStorage: {} };
    let cookies = [];
    try {
      const ses = session.fromPartition(muse.partition);
      const rawCookies = await ses.cookies.get({});
      cookies = (Array.isArray(rawCookies) ? rawCookies : []).map(normalizeCookieForMobile).filter(Boolean);
    } catch {}
    let localStorage = {};
    const win = this.windows.get(museId);
    if (win && !win.isDestroyed()) {
      try {
        const curUrl = win.webContents.getURL() || '';
        if (/^https?:\/\//i.test(curUrl)) {
          const origin = new URL(curUrl).origin;
          const kv = await win.webContents.executeJavaScript(`(() => {
            const out = {};
            try {
              for (let i = 0; i < window.localStorage.length; i++) {
                const k = window.localStorage.key(i);
                if (k !== null) out[k] = window.localStorage.getItem(k) || '';
              }
            } catch {}
            return out;
          })()`, true);
          localStorage = sanitizeLocalStorageMap({ [origin]: kv });
        }
      } catch {}
    }
    return { url: muse.url || '', cookies, localStorage };
  }

  async exportAllSessions() {
    const out = {};
    for (const m of (this.store.data.muses || [])) {
      out[m.id] = await this.exportSessionData(m.id);
    }
    return out;
  }

  shutdown() {
    this.quitting = true;
    clearInterval(this._usageTimer);
  }
}

function pickNonEmpty(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v) out[k] = v;
  return out;
}

module.exports = { MuseManager };
