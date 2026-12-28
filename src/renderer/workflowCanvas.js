// Muse++ 自由 2D 流程画布（Workflow Canvas）独立前端模块
// 支持：自由拖拽节点位置、端口拖线实时贝塞尔预览、卡片内就地自由编辑、双击空白新建、画布平移与缩放、自动整理排版
// 通过 window.MuseWorkflowCanvas 暴露给 app.js 挂载，纯事件委托以兼容 CSP script-src 'self'
(function () {
  'use strict';

  const WORKFLOW_MODES = ['规划', '生图', '生视频', '可写', '只读', '评审'];
  const MODE_CLASS = {
    '规划': 'm-plan',
    '生图': 'm-image',
    '生视频': 'm-video',
    '可写': 'm-write',
    '只读': 'm-read',
    '评审': 'm-review'
  };
  const STATUS_META = {
    idle: { label: '待命', cls: 'is-idle' },
    planning: { label: '规划中', cls: 'is-planning' },
    running: { label: '运行中', cls: 'is-running' },
    paused: { label: '已暂停', cls: 'is-paused' },
    done: { label: '已完成', cls: 'is-done' },
    error: { label: '失败', cls: 'is-error' },
    skipped: { label: '已跳过', cls: 'is-skipped' }
  };

  const CARD_W = 292;
  const GRID = 10;
  const MIN_ZOOM = 0.5;
  const MAX_ZOOM = 1.5;

  let ctx = null;
  let initialized = false;
  let viewMode = 'chat';
  let templates = [];
  let currentWorkflow = null;
  let selectedNodeId = '';
  let linkingFromId = '';
  let zoom = 1;
  let saveTimer = null;
  let edgeRaf = 0;
  let resizeObserver = null;

  // 交互态：节点拖拽 / 端口拖线 / 画布平移
  let dragNode = null;     // { id, card, startX, startY, origX, origY, moved }
  let dragLink = null;     // { fromId, startClientX, startClientY, curWorldX, curWorldY, dropTargetId, moved }
  let panState = null;     // { startX, startY, scrollLeft, scrollTop }

  const dom = {};

  function defaultEsc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function esc(str) { return ctx && typeof ctx.esc === 'function' ? ctx.esc(str) : defaultEsc(str); }
  function toast(msg, type) { if (ctx && typeof ctx.toast === 'function') ctx.toast(msg, type); }
  function activeGroup() { return ctx && typeof ctx.getActiveGroup === 'function' ? ctx.getActiveGroup() : null; }
  function groupMembers() {
    const list = ctx && typeof ctx.getMembers === 'function' ? ctx.getMembers() : [];
    return Array.isArray(list) ? list : [];
  }
  function museById(id) {
    if (!id) return null;
    if (ctx && typeof ctx.getMuseById === 'function') return ctx.getMuseById(id) || null;
    return groupMembers().find(m => m && m.id === id) || null;
  }
  function renderAvatar(muse) {
    if (ctx && typeof ctx.avatarHtml === 'function') return ctx.avatarHtml(muse);
    return `<div class="avatar placeholder">${esc(muse ? (muse.name || '?').slice(0, 1) : '?')}</div>`;
  }
  function statusInfo(st) { return STATUS_META[st] || STATUS_META.idle; }
  function genNodeId() { return 'wf_' + Math.random().toString(16).slice(2, 12); }
  function snapGrid(v) { return Math.max(16, Math.round(v / GRID) * GRID); }

  /** 本地 DFS 环路检测：若存在依赖环返回 true */
  function hasCycle(nodes) {
    const map = new Map();
    for (const n of (Array.isArray(nodes) ? nodes : [])) {
      map.set(n.id, Array.isArray(n.dependsOn) ? n.dependsOn : []);
    }
    const state = new Map();
    function dfs(id) {
      const st = state.get(id) || 0;
      if (st === 1) return true;
      if (st === 2) return false;
      state.set(id, 1);
      for (const d of (map.get(id) || [])) {
        if (map.has(d) && dfs(d)) return true;
      }
      state.set(id, 2);
      return false;
    }
    for (const id of map.keys()) {
      if (dfs(id)) return true;
    }
    return false;
  }

  /** 前端自动按依赖拓扑排布坐标 */
  function computeLocalAutoLayout(nodes = []) {
    if (!nodes.length) return nodes;
    const byId = new Map(nodes.map(n => [n.id, n]));
    const memo = new Map();
    const visiting = new Set();
    function levelOf(id) {
      if (memo.has(id)) return memo.get(id);
      if (visiting.has(id)) return 1;
      visiting.add(id);
      const n = byId.get(id);
      let lv = 1;
      if (n) {
        const deps = (Array.isArray(n.dependsOn) ? n.dependsOn : []).filter(d => d !== id && byId.has(d));
        if (deps.length) lv = Math.max(...deps.map(levelOf)) + 1;
        else if (Number.isFinite(Number(n.stage)) && Number(n.stage) >= 1) lv = Math.min(20, Math.round(Number(n.stage)));
      }
      visiting.delete(id);
      memo.set(id, lv);
      return lv;
    }
    const cols = new Map();
    for (const n of nodes) {
      const lv = levelOf(n.id);
      n.stage = lv;
      if (!cols.has(lv)) cols.set(lv, []);
      cols.get(lv).push(n);
    }
    Array.from(cols.keys()).sort((a, b) => a - b).forEach((lv, cIdx) => {
      const list = cols.get(lv);
      list.sort((a, b) => (Number(a.y) || 0) - (Number(b.y) || 0) || (Number(a.order) || 0) - (Number(b.order) || 0));
      list.forEach((n, rIdx) => {
        n.x = 40 + cIdx * 340;
        n.y = 36 + rIdx * 296;
      });
    });
    return nodes;
  }

  function cacheDom() {
    dom.tabChat = document.getElementById('tabChat');
    dom.tabCanvas = document.getElementById('tabCanvas');
    dom.tabCanvasCount = document.getElementById('tabCanvasCount');
    dom.viewTabs = document.getElementById('viewTabs');
    dom.messages = document.getElementById('messages');
    dom.composer = document.getElementById('composer');
    dom.canvasView = document.getElementById('canvasView');
    dom.wfName = document.getElementById('wfName');
    dom.wfStatusBadge = document.getElementById('wfStatusBadge');
    dom.wfTemplateSelect = document.getElementById('wfTemplateSelect');
    dom.wfAddNode = document.getElementById('wfAddNode');
    dom.wfAutoLayoutBtn = document.getElementById('wfAutoLayoutBtn');
    dom.wfPlanBtn = document.getElementById('wfPlanBtn');
    dom.wfRunBtn = document.getElementById('wfRunBtn');
    dom.wfPauseBtn = document.getElementById('wfPauseBtn');
    dom.wfResetBtn = document.getElementById('wfResetBtn');
    dom.wfPlannerSelect = document.getElementById('wfPlannerSelect');
    dom.wfGoalInput = document.getElementById('wfGoalInput');
    dom.wfAutoRun = document.getElementById('wfAutoRun');
    dom.wfViewPlanBtn = document.getElementById('wfViewPlanBtn');
    dom.wfLinkBanner = document.getElementById('wfLinkBanner');
    dom.wfLinkBannerText = document.getElementById('wfLinkBannerText');
    dom.wfCancelLinkBtn = document.getElementById('wfCancelLinkBtn');
    dom.wfBoardWrap = document.getElementById('wfBoardWrap');
    dom.wfWorld = document.getElementById('wfWorld');
    dom.wfSvg = document.getElementById('wfSvg');
    dom.wfNodes = document.getElementById('wfNodes');
    dom.wfZoomOut = document.getElementById('wfZoomOut');
    dom.wfZoomVal = document.getElementById('wfZoomVal');
    dom.wfZoomIn = document.getElementById('wfZoomIn');
    dom.wfZoomFit = document.getElementById('wfZoomFit');
    dom.modal = document.getElementById('modal');
  }

  async function invoke(channel, ...args) {
    if (!window.api || typeof window.api.invoke !== 'function') throw new Error('IPC 接口不可用');
    return window.api.invoke(channel, ...args);
  }

  function clientToWorld(clientX, clientY) {
    const board = dom.wfBoardWrap;
    if (!board) return { x: 0, y: 0 };
    const r = board.getBoundingClientRect();
    return {
      x: (clientX - r.left + board.scrollLeft) / zoom,
      y: (clientY - r.top + board.scrollTop) / zoom
    };
  }

  function isEditingInsideCanvas() {
    const ae = document.activeElement;
    if (!ae || !dom.canvasView || !dom.canvasView.contains(ae)) return false;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName);
  }

  function ensureCoords(wf) {
    if (!wf || !Array.isArray(wf.nodes)) return;
    if (wf.nodes.some(n => !Number.isFinite(Number(n.x)) || !Number.isFinite(Number(n.y)))) {
      computeLocalAutoLayout(wf.nodes);
    }
  }

  function updateWorldSize() {
    if (!dom.wfWorld || !dom.wfBoardWrap) return;
    const nodes = (currentWorkflow && Array.isArray(currentWorkflow.nodes)) ? currentWorkflow.nodes : [];
    let maxX = dom.wfBoardWrap.clientWidth / zoom;
    let maxY = dom.wfBoardWrap.clientHeight / zoom;
    for (const n of nodes) {
      const card = dom.wfNodes && dom.wfNodes.querySelector(`.wf-card[data-node-id="${CSS.escape(n.id)}"]`);
      const h = card ? card.offsetHeight : 230;
      maxX = Math.max(maxX, (Number(n.x) || 0) + CARD_W + 120);
      maxY = Math.max(maxY, (Number(n.y) || 0) + h + 140);
    }
    dom.wfWorld.style.width = `${Math.ceil(maxX)}px`;
    dom.wfWorld.style.height = `${Math.ceil(maxY)}px`;
    dom.wfWorld.style.transform = `scale(${zoom})`;
    if (dom.wfZoomVal) dom.wfZoomVal.textContent = `${Math.round(zoom * 100)}%`;
  }

  function setZoom(nextZoom) {
    zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextZoom * 20) / 20));
    updateWorldSize();
    scheduleDrawEdges();
  }

  function fitView() {
    if (!dom.wfBoardWrap || !currentWorkflow || !currentWorkflow.nodes.length) {
      setZoom(1);
      return;
    }
    let maxX = 0;
    let maxY = 0;
    for (const n of currentWorkflow.nodes) {
      const card = dom.wfNodes && dom.wfNodes.querySelector(`.wf-card[data-node-id="${CSS.escape(n.id)}"]`);
      const h = card ? card.offsetHeight : 230;
      maxX = Math.max(maxX, (Number(n.x) || 0) + CARD_W + 48);
      maxY = Math.max(maxY, (Number(n.y) || 0) + h + 48);
    }
    const fitW = dom.wfBoardWrap.clientWidth / Math.max(1, maxX);
    const fitH = dom.wfBoardWrap.clientHeight / Math.max(1, maxY);
    setZoom(Math.min(1, Math.max(MIN_ZOOM, Math.min(fitW, fitH))));
    dom.wfBoardWrap.scrollTo({ left: 0, top: 0, behavior: 'smooth' });
  }

  async function loadTemplates() {
    try {
      const list = await invoke('workflow:templates');
      if (Array.isArray(list)) templates = list;
    } catch { templates = []; }
    renderTemplateOptions();
  }

  async function loadWorkflowForGroup(group) {
    if (!group || !group.id) {
      currentWorkflow = null;
      updateTabCount();
      if (viewMode === 'canvas') render();
      return;
    }
    try {
      const wf = await invoke('workflow:get', group.id);
      const latest = activeGroup();
      if (!latest || latest.id !== group.id) return;
      currentWorkflow = wf;
      ensureCoords(currentWorkflow);
      updateTabCount();
      render();
    } catch (e) {
      toast('加载流程画布失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function updateTabCount() {
    if (!dom.tabCanvasCount) return;
    const count = (currentWorkflow && Array.isArray(currentWorkflow.nodes)) ? currentWorkflow.nodes.length : 0;
    dom.tabCanvasCount.textContent = String(count);
  }

  async function persistWorkflow(wf, { rerender = true } = {}) {
    const group = activeGroup();
    if (!group || !wf) return null;
    try {
      const saved = await invoke('workflow:save', group.id, wf);
      if (saved) currentWorkflow = saved;
      updateTabCount();
      if (rerender) render();
      else {
        renderHeaderControls();
        scheduleDrawEdges();
      }
      return saved;
    } catch (e) {
      toast('保存画布失败：' + (e && e.message ? e.message : e), 'error');
      return null;
    }
  }

  function scheduleSave({ rerender = false } = {}) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (currentWorkflow) persistWorkflow(currentWorkflow, { rerender });
    }, 350);
  }

  function exitLinkingMode() {
    if (!linkingFromId) return;
    linkingFromId = '';
    updateLinkingUi();
  }

  function enterLinkingMode(nodeId) {
    if (!currentWorkflow) return;
    if (linkingFromId === nodeId) { exitLinkingMode(); return; }
    if (!currentWorkflow.nodes.some(n => n.id === nodeId)) return;
    linkingFromId = nodeId;
    updateLinkingUi();
  }

  function updateLinkingUi() {
    if (!dom.canvasView) return;
    const active = !!linkingFromId;
    dom.canvasView.classList.toggle('is-linking', active);
    if (dom.wfLinkBanner) dom.wfLinkBanner.classList.toggle('hidden', !active);
    if (active && dom.wfLinkBannerText && currentWorkflow) {
      const src = currentWorkflow.nodes.find(n => n.id === linkingFromId);
      dom.wfLinkBannerText.textContent = `连线模式：已选择「${src ? src.title : ''}」为上游，请点击目标节点建立依赖`;
    }
    if (dom.wfNodes) {
      for (const el of dom.wfNodes.querySelectorAll('.wf-card')) {
        const isSrc = active && el.dataset.nodeId === linkingFromId;
        el.classList.toggle('is-link-source', isSrc);
        const linkBtn = el.querySelector('.act-link');
        if (linkBtn) linkBtn.classList.toggle('is-active', isSrc);
      }
    }
  }

  async function connectNodes(fromId, toId) {
    if (!currentWorkflow || !fromId || !toId) return;
    if (fromId === toId) { exitLinkingMode(); return; }
    const target = currentWorkflow.nodes.find(n => n.id === toId);
    const source = currentWorkflow.nodes.find(n => n.id === fromId);
    if (!target || !source) { exitLinkingMode(); return; }
    target.dependsOn = Array.isArray(target.dependsOn) ? target.dependsOn : [];
    if (target.dependsOn.includes(fromId)) {
      toast('这两个节点之间已存在连线');
      exitLinkingMode();
      return;
    }
    const testNodes = currentWorkflow.nodes.map(n => ({ id: n.id, dependsOn: n.id === toId ? [...target.dependsOn, fromId] : [...(n.dependsOn || [])] }));
    if (hasCycle(testNodes)) {
      toast('无法连线：该依赖会形成环路', 'error');
      return;
    }
    target.dependsOn.push(fromId);
    exitLinkingMode();
    await persistWorkflow(currentWorkflow, { rerender: false });
    toast(`已建立连线：${source.title} → ${target.title}`);
  }

  function createNodeAt(x, y, { focusTitle = false } = {}) {
    if (!currentWorkflow) return null;
    const members = groupMembers();
    const idx = currentWorkflow.nodes.length + 1;
    const node = {
      id: genNodeId(),
      stage: Math.max(1, Math.min(20, Math.floor((x - 20) / 320) + 1)),
      order: currentWorkflow.nodes.length,
      x: snapGrid(x),
      y: snapGrid(y),
      title: `步骤 ${idx}`,
      museId: (members[0] && members[0].id) || '',
      mode: '规划',
      prompt: '',
      dependsOn: [],
      passAttachments: true,
      status: 'idle',
      outputText: '',
      outputImages: [],
      outputAttachments: [],
      error: ''
    };
    currentWorkflow.nodes.push(node);
    selectedNodeId = node.id;
    updateTabCount();
    renderNodes();
    persistWorkflow(currentWorkflow, { rerender: false });
    if (focusTitle && dom.wfNodes) {
      const input = dom.wfNodes.querySelector(`.wf-card[data-node-id="${CSS.escape(node.id)}"] .wf-inline-title`);
      if (input) { input.focus(); input.select(); }
    }
    return node;
  }

  function duplicateNode(node) {
    if (!currentWorkflow || !node) return;
    const copy = JSON.parse(JSON.stringify(node));
    copy.id = genNodeId();
    copy.title = (node.title || '步骤') + ' (副本)';
    copy.x = snapGrid((Number(node.x) || 40) + 36);
    copy.y = snapGrid((Number(node.y) || 36) + 36);
    copy.status = 'idle';
    copy.outputText = '';
    copy.outputImages = [];
    copy.outputAttachments = [];
    copy.error = '';
    copy.order = currentWorkflow.nodes.length;
    currentWorkflow.nodes.push(copy);
    selectedNodeId = copy.id;
    updateTabCount();
    renderNodes();
    persistWorkflow(currentWorkflow, { rerender: false });
    toast(`已复制节点「${copy.title}」`);
  }

  function openDisconnectModal(fromId, toId) {
    if (!currentWorkflow || !ctx || typeof ctx.openModal !== 'function') return;
    const src = currentWorkflow.nodes.find(n => n.id === fromId);
    const dst = currentWorkflow.nodes.find(n => n.id === toId);
    if (!src || !dst) return;
    const html = [
      '<h3 class="wf-modal-title">断开节点连线</h3>',
      `<p class="wf-meta-note">确认移除上游「${esc(src.title)}」到下游「${esc(dst.title)}」的依赖连线吗？</p>`,
      '<div class="wf-modal-footer">',
      '<button type="button" class="wf-btn" data-wf-modal="cancel">取消</button>',
      '<button type="button" class="wf-btn danger-subtle" data-wf-modal="confirm-disconnect">确认断开</button>',
      '</div>'
    ].join('');
    ctx.openModal(html);
    const modalEl = dom.modal || document.getElementById('modal');
    if (!modalEl) return;
    const onClick = async e => {
      const btn = e.target.closest('[data-wf-modal]');
      if (!btn) return;
      modalEl.removeEventListener('click', onClick);
      if (ctx.closeModal) ctx.closeModal();
      if (btn.dataset.wfModal === 'confirm-disconnect') {
        const target = currentWorkflow.nodes.find(n => n.id === toId);
        if (target && Array.isArray(target.dependsOn)) {
          target.dependsOn = target.dependsOn.filter(id => id !== fromId);
          await persistWorkflow(currentWorkflow, { rerender: false });
          toast('已断开连线');
        }
      }
    };
    modalEl.addEventListener('click', onClick);
  }

  function openNodeModal(node) {
    if (!currentWorkflow || !ctx || typeof ctx.openModal !== 'function' || !node) return;
    const members = groupMembers();
    const museOpts = members.length
      ? members.map(m => `<option value="${esc(m.id)}"${m.id === node.museId ? ' selected' : ''}>${esc(m.name)}${m.role ? '（' + esc(m.role) + '）' : ''}</option>`).join('')
      : '<option value="">（群内暂无 Muse 成员）</option>';
    const modeOpts = WORKFLOW_MODES.map(md => `<option value="${esc(md)}"${md === node.mode ? ' selected' : ''}>${esc(md)}</option>`).join('');
    const otherNodes = currentWorkflow.nodes.filter(n => n.id !== node.id);
    const depSet = new Set(Array.isArray(node.dependsOn) ? node.dependsOn : []);
    const depHtml = otherNodes.length
      ? otherNodes.map(n => `<label class="wf-dep-item"><input type="checkbox" name="wfDep" value="${esc(n.id)}"${depSet.has(n.id) ? ' checked' : ''} /><span>${esc(n.title)}</span></label>`).join('')
      : '<span class="wf-goal-label">暂无其他可选上游节点</span>';

    const html = [
      '<h3 class="wf-modal-title">节点详细设置</h3>',
      '<form class="wf-form" id="wfNodeForm">',
      '  <div class="wf-form-field"><label for="wfNodeTitle">节点标题</label><input type="text" id="wfNodeTitle" maxlength="80" value="' + esc(node.title) + '" required /></div>',
      '  <div class="wf-form-row">',
      '    <div class="wf-form-field"><label for="wfNodeMode">节点模式</label><select id="wfNodeMode">' + modeOpts + '</select></div>',
      '    <div class="wf-form-field"><label for="wfNodeMuse">负责 Muse</label><select id="wfNodeMuse">' + museOpts + '</select></div>',
      '  </div>',
      '  <div class="wf-form-field"><label for="wfNodePrompt">任务提示词</label><textarea id="wfNodePrompt" maxlength="4000">' + esc(node.prompt || '') + '</textarea></div>',
      '  <div class="wf-form-field"><span class="wf-form-label">上游依赖（可多选，也可直接在画布拖圆点连线）</span><div class="wf-dep-list">' + depHtml + '</div></div>',
      '  <label class="wf-check-label" for="wfNodePassAtt"><input type="checkbox" id="wfNodePassAtt"' + (node.passAttachments !== false ? ' checked' : '') + ' /><span>自动透传上游节点产出的图片/文件附件</span></label>',
      '  <div class="wf-modal-footer"><button type="button" class="wf-btn" id="wfNodeCancelBtn">取消</button><button type="submit" class="wf-btn primary">保存修改</button></div>',
      '</form>'
    ].join('');

    ctx.openModal(html);
    const form = document.getElementById('wfNodeForm');
    document.getElementById('wfNodeCancelBtn')?.addEventListener('click', () => ctx.closeModal && ctx.closeModal());
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      const title = (document.getElementById('wfNodeTitle').value || '').trim();
      if (!title) { toast('请填写节点标题', 'error'); return; }
      const newDeps = Array.from(form.querySelectorAll('input[name="wfDep"]:checked')).map(el => el.value);
      const testNodes = currentWorkflow.nodes.map(n => ({ id: n.id, dependsOn: n.id === node.id ? newDeps : [...(n.dependsOn || [])] }));
      if (hasCycle(testNodes)) { toast('无法保存：上游依赖会形成环路', 'error'); return; }
      node.title = title;
      node.mode = document.getElementById('wfNodeMode').value || '规划';
      node.museId = document.getElementById('wfNodeMuse').value || '';
      node.prompt = document.getElementById('wfNodePrompt').value || '';
      node.passAttachments = !!document.getElementById('wfNodePassAtt').checked;
      node.dependsOn = newDeps;
      ctx.closeModal && ctx.closeModal();
      await persistWorkflow(currentWorkflow, { rerender: true });
      toast(`已保存节点「${node.title}」`);
    });
  }

  function openOutputModal(node) {
    if (!node || !ctx || typeof ctx.openModal !== 'function') return;
    const st = statusInfo(node.status);
    const images = Array.isArray(node.outputImages) ? node.outputImages : [];
    const nonImgAtts = (Array.isArray(node.outputAttachments) ? node.outputAttachments : []).filter(a => a && !a.isImage);
    const parts = [
      `<h3 class="wf-modal-title">${esc(node.title)} · 节点产出</h3>`,
      `<p class="wf-meta-note">状态：<span class="wf-status-badge ${st.cls}"><span class="wf-dot"></span>${esc(st.label)}</span></p>`,
      node.error ? `<div class="wf-card-error">错误：${esc(node.error)}</div>` : '',
      `<pre class="wf-output-pre">${esc(node.outputText || '（暂无文字产出）')}</pre>`
    ];
    if (images.length) {
      parts.push('<div class="wf-output-media">' + images.map(img =>
        `<button type="button" class="wf-output-thumb" data-open-file="${esc(img.path || '')}" title="点击打开原图">${img.url ? `<img src="${esc(img.url)}" alt="${esc(img.name || '产出图片')}" />` : ''}<span>${esc(img.name || '图片')}</span></button>`
      ).join('') + '</div>');
    }
    if (nonImgAtts.length) {
      parts.push('<div class="wf-output-files">' + nonImgAtts.map(f =>
        `<button type="button" class="wf-output-file-btn" data-open-file="${esc(f.path || '')}"><span>📎 ${esc(f.name || '附件')}</span><span>打开文件</span></button>`
      ).join('') + '</div>');
    }
    parts.push('<div class="wf-modal-footer"><button type="button" class="wf-btn primary" data-wf-modal="close">关闭</button></div>');
    ctx.openModal(parts.join(''));
    const modalEl = dom.modal || document.getElementById('modal');
    if (!modalEl) return;
    const onClick = e => {
      if (e.target.closest('[data-wf-modal="close"]')) {
        modalEl.removeEventListener('click', onClick);
        ctx.closeModal && ctx.closeModal();
        return;
      }
      const fb = e.target.closest('[data-open-file]');
      if (fb && fb.dataset.openFile && ctx.openFile) ctx.openFile(fb.dataset.openFile);
    };
    modalEl.addEventListener('click', onClick);
  }

  function openPlanModal() {
    if (!currentWorkflow || !ctx || typeof ctx.openModal !== 'function') return;
    const text = currentWorkflow.lastPlanText || '';
    const timeStr = currentWorkflow.lastPlanAt
      ? new Date(currentWorkflow.lastPlanAt).toLocaleString('zh-CN', { hour12: false })
      : '尚未生成规划';
    ctx.openModal([
      '<h3 class="wf-modal-title">最新 Muse 规划建议</h3>',
      `<p class="wf-meta-note">更新时间：${esc(timeStr)}</p>`,
      `<pre class="wf-output-pre">${esc(text || '尚未发送给 Muse 进行规划，点击「发给 Muse 规划」即可生成蓝图优化建议。')}</pre>`,
      '<div class="wf-modal-footer"><button type="button" class="wf-btn primary" data-wf-modal="close">关闭</button></div>'
    ].join(''));
    const modalEl = dom.modal || document.getElementById('modal');
    if (!modalEl) return;
    const onClick = e => {
      if (e.target.closest('[data-wf-modal="close"]')) {
        modalEl.removeEventListener('click', onClick);
        ctx.closeModal && ctx.closeModal();
      }
    };
    modalEl.addEventListener('click', onClick);
  }

  function renderTemplateOptions() {
    if (!dom.wfTemplateSelect) return;
    const opts = ['<option value="">套用工作流模板…</option>'];
    for (const t of templates) opts.push(`<option value="${esc(t.key)}">${esc(t.name)}</option>`);
    dom.wfTemplateSelect.innerHTML = opts.join('');
    dom.wfTemplateSelect.value = '';
  }

  function renderPlannerOptions() {
    if (!dom.wfPlannerSelect) return;
    const members = groupMembers();
    const curId = (currentWorkflow && currentWorkflow.plannerMuseId) || (members[0] && members[0].id) || '';
    if (!members.length) {
      dom.wfPlannerSelect.innerHTML = '<option value="">暂无成员</option>';
      return;
    }
    dom.wfPlannerSelect.innerHTML = members.map(m => `<option value="${esc(m.id)}"${m.id === curId ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
  }

  function renderHeaderControls() {
    const wf = currentWorkflow;
    const st = statusInfo(wf ? wf.status : 'idle');
    if (dom.wfName && document.activeElement !== dom.wfName) dom.wfName.value = wf ? (wf.name || '') : '';
    if (dom.wfGoalInput && document.activeElement !== dom.wfGoalInput) dom.wfGoalInput.value = wf ? (wf.goal || '') : '';
    if (dom.wfStatusBadge) {
      dom.wfStatusBadge.className = 'wf-status-badge ' + st.cls;
      dom.wfStatusBadge.innerHTML = `<span class="wf-dot"></span><span class="wf-status-text">${esc(st.label)}</span>`;
    }
    if (document.activeElement !== dom.wfPlannerSelect) renderPlannerOptions();
    const busy = !!(wf && (wf.status === 'running' || wf.status === 'planning'));
    if (dom.wfRunBtn) dom.wfRunBtn.disabled = !wf || busy;
    if (dom.wfPlanBtn) dom.wfPlanBtn.disabled = !wf || busy;
    if (dom.wfPauseBtn) dom.wfPauseBtn.disabled = !wf || wf.status !== 'running';
    if (dom.wfResetBtn) dom.wfResetBtn.disabled = !wf;
    if (dom.wfViewPlanBtn) {
      const hasPlan = !!(wf && wf.lastPlanText);
      dom.wfViewPlanBtn.classList.toggle('hidden', !hasPlan);
      dom.wfViewPlanBtn.disabled = !hasPlan;
    }
  }

  const GRIP_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="4" r="1.2"/><circle cx="10.5" cy="4" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12" r="1.2"/><circle cx="10.5" cy="12" r="1.2"/></svg>';

  function renderCardHtml(node) {
    const st = statusInfo(node.status);
    const members = groupMembers();
    const muse = museById(node.museId);
    const modeCls = MODE_CLASS[node.mode] || 'm-write';
    const attCount = Array.isArray(node.outputAttachments) ? node.outputAttachments.length
      : (Array.isArray(node.outputImages) ? node.outputImages.length : 0);
    const hasOutput = !!(node.outputText || attCount > 0 || node.error);
    const museOpts = members.length
      ? members.map(m => `<option value="${esc(m.id)}"${m.id === node.museId ? ' selected' : ''}>${esc(m.name)}</option>`).join('')
      : '<option value="">未分配</option>';
    const modeOpts = WORKFLOW_MODES.map(md => `<option value="${esc(md)}"${md === node.mode ? ' selected' : ''}>${esc(md)}</option>`).join('');

    const cls = [
      'wf-card',
      st.cls,
      selectedNodeId === node.id ? 'is-selected' : '',
      linkingFromId === node.id ? 'is-link-source' : ''
    ].filter(Boolean).join(' ');

    const x = Number.isFinite(Number(node.x)) ? Number(node.x) : 40;
    const y = Number.isFinite(Number(node.y)) ? Number(node.y) : 36;

    return [
      `<article class="${cls}" data-node-id="${esc(node.id)}" style="left:${x}px;top:${y}px">`,
      `  <button type="button" class="wf-port in" data-wf-port="in" data-node-id="${esc(node.id)}" title="上游输入端口" aria-label="上游输入端口"></button>`,
      `  <button type="button" class="wf-port out" data-wf-port="out" data-node-id="${esc(node.id)}" title="按住拖动连线到其他节点，或点击连线" aria-label="输出连线端口"></button>`,
      '  <div class="wf-card-head">',
      `    <span class="wf-drag-handle" title="按住拖动调整节点位置">${GRIP_SVG}</span>`,
      `    <input type="text" class="wf-inline-title" data-wf-inline="title" data-node-id="${esc(node.id)}" value="${esc(node.title || '')}" placeholder="节点标题" maxlength="80" />`,
      `    <span class="wf-status-badge ${st.cls}"><span class="wf-dot"></span><span class="wf-status-text">${esc(st.label)}</span></span>`,
      '  </div>',
      '  <div class="wf-card-meta">',
      `    <div class="wf-muse-chip"><span class="wf-avatar-slot">${renderAvatar(muse)}</span><select class="wf-inline-muse" data-wf-inline="museId" data-node-id="${esc(node.id)}" aria-label="负责成员">${museOpts}</select></div>`,
      `    <select class="wf-inline-mode ${modeCls}" data-wf-inline="mode" data-node-id="${esc(node.id)}" aria-label="节点模式">${modeOpts}</select>`,
      '  </div>',
      `  <textarea class="wf-inline-prompt" data-wf-inline="prompt" data-node-id="${esc(node.id)}" placeholder="直接在这里填写任务提示词…" maxlength="4000">${esc(node.prompt || '')}</textarea>`,
      node.error ? `  <div class="wf-card-error">${esc(node.error)}</div>` : '',
      hasOutput
        ? `  <div class="wf-card-output-row"><span class="wf-att-badge">${attCount > 0 ? `📎 ${attCount} 个产出附件` : '已有文字产出'}</span><button type="button" class="wf-btn subtle" data-wf-act="view-output" data-node-id="${esc(node.id)}">查看产出</button></div>`
        : '',
      '  <div class="wf-card-actions">',
      `    <button type="button" class="wf-card-act act-run" data-wf-act="run" data-node-id="${esc(node.id)}">运行</button>`,
      `    <button type="button" class="wf-card-act" data-wf-act="dup" data-node-id="${esc(node.id)}">复制</button>`,
      `    <button type="button" class="wf-card-act" data-wf-act="edit" data-node-id="${esc(node.id)}">设置</button>`,
      `    <button type="button" class="wf-card-act act-del" data-wf-act="delete" data-node-id="${esc(node.id)}">删除</button>`,
      '  </div>',
      '</article>'
    ].join('');
  }

  /** 增量刷新状态徽章，避免在就地编辑打字时丢失焦点 */
  function patchNodeStatuses(wf) {
    if (!dom.wfNodes || !wf || !Array.isArray(wf.nodes)) return;
    for (const node of wf.nodes) {
      const card = dom.wfNodes.querySelector(`.wf-card[data-node-id="${CSS.escape(node.id)}"]`);
      if (!card) continue;
      const st = statusInfo(node.status);
      card.classList.remove('is-idle', 'is-running', 'is-done', 'is-error', 'is-skipped');
      card.classList.add(st.cls);
      const badge = card.querySelector('.wf-status-badge');
      if (badge) {
        badge.className = 'wf-status-badge ' + st.cls;
        badge.innerHTML = `<span class="wf-dot"></span><span class="wf-status-text">${esc(st.label)}</span>`;
      }
    }
    renderHeaderControls();
    scheduleDrawEdges();
  }

  function renderNodes() {
    if (!dom.wfNodes) return;
    const wf = currentWorkflow;
    if (!wf) {
      dom.wfNodes.innerHTML = '<div class="wf-empty-tip">请先在左侧选择一个群聊以编排流程画布</div>';
      clearSvg();
      return;
    }
    ensureCoords(wf);
    const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
    dom.wfNodes.innerHTML = nodes.length
      ? nodes.map(renderCardHtml).join('')
      : '<div class="wf-empty-tip">画布为空，双击此处或点击右上角「+ 添加节点」开始设计流程</div>';
    updateWorldSize();
    updateLinkingUi();
    scheduleDrawEdges();
  }

  function clearSvg() { if (dom.wfSvg) dom.wfSvg.innerHTML = ''; }

  function scheduleDrawEdges() {
    if (edgeRaf) cancelAnimationFrame(edgeRaf);
    edgeRaf = requestAnimationFrame(() => {
      edgeRaf = 0;
      drawEdges();
    });
  }

  function cubicPath(x1, y1, x2, y2) {
    const dx = Math.abs(x2 - x1);
    const cp = Math.max(48, Math.min(200, dx * 0.5));
    return `M ${x1} ${y1} C ${x1 + cp} ${y1}, ${x2 - cp} ${y2}, ${x2} ${y2}`;
  }

  function drawEdges() {
    if (!dom.wfSvg || !dom.wfWorld || !dom.wfNodes || viewMode !== 'canvas') return;
    const wf = currentWorkflow;
    const w = parseFloat(dom.wfWorld.style.width) || dom.wfBoardWrap.clientWidth || 1000;
    const h = parseFloat(dom.wfWorld.style.height) || dom.wfBoardWrap.clientHeight || 600;
    dom.wfSvg.setAttribute('width', String(w));
    dom.wfSvg.setAttribute('height', String(h));
    dom.wfSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const parts = [
      '<defs>',
      '  <marker id="wfArrowDefault" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#94a3b8" /></marker>',
      '  <marker id="wfArrowDone" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#10b981" /></marker>',
      '  <marker id="wfArrowActive" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#3b82f6" /></marker>',
      '</defs>'
    ];

    if (wf && Array.isArray(wf.nodes)) {
      const nodeById = new Map(wf.nodes.map(n => [n.id, n]));
      // 用卡片逻辑坐标计算端口位置，缩放下零误差
      const cardCenterY = new Map();
      for (const el of dom.wfNodes.querySelectorAll('.wf-card[data-node-id]')) {
        cardCenterY.set(el.dataset.nodeId, el.offsetHeight / 2);
      }
      for (const target of wf.nodes) {
        const deps = Array.isArray(target.dependsOn) ? target.dependsOn : [];
        const tx = Number(target.x) || 0;
        const ty = (Number(target.y) || 0) + (cardCenterY.get(target.id) || 110);
        for (const depId of deps) {
          const src = nodeById.get(depId);
          if (!src) continue;
          const sx = (Number(src.x) || 0) + CARD_W;
          const sy = (Number(src.y) || 0) + (cardCenterY.get(src.id) || 110);
          const d = cubicPath(sx, sy, tx, ty);
          const cls = target.status === 'running' ? 'is-active' : (src.status === 'done' ? 'is-done' : '');
          const marker = target.status === 'running' ? 'wfArrowActive' : (src.status === 'done' ? 'wfArrowDone' : 'wfArrowDefault');
          parts.push(
            `<g class="wf-edge-group" data-from="${esc(src.id)}" data-to="${esc(target.id)}">` +
            `<path class="wf-edge-hit" d="${d}"></path>` +
            `<path class="wf-edge ${cls}" d="${d}" marker-end="url(#${marker})"></path>` +
            '</g>'
          );
        }
      }

      // 拖拽连线实时预览曲线
      if (dragLink && dragLink.moved) {
        const src = nodeById.get(dragLink.fromId);
        if (src) {
          const sx = (Number(src.x) || 0) + CARD_W;
          const sy = (Number(src.y) || 0) + (cardCenterY.get(src.id) || 110);
          parts.push(`<path class="wf-edge-preview" d="${cubicPath(sx, sy, dragLink.curWorldX, dragLink.curWorldY)}" marker-end="url(#wfArrowActive)"></path>`);
        }
      }
    }

    dom.wfSvg.innerHTML = parts.join('');
  }

  function bindEvents() {
    dom.viewTabs?.addEventListener('click', e => {
      const btn = e.target.closest('[data-view]');
      if (btn) setView(btn.dataset.view === 'canvas' ? 'canvas' : 'chat');
    });

    dom.wfName?.addEventListener('input', () => {
      if (!currentWorkflow) return;
      currentWorkflow.name = dom.wfName.value;
      scheduleSave({ rerender: false });
    });
    dom.wfGoalInput?.addEventListener('input', () => {
      if (!currentWorkflow) return;
      currentWorkflow.goal = dom.wfGoalInput.value;
      scheduleSave({ rerender: false });
    });
    dom.wfPlannerSelect?.addEventListener('change', () => {
      if (!currentWorkflow) return;
      currentWorkflow.plannerMuseId = dom.wfPlannerSelect.value;
      persistWorkflow(currentWorkflow, { rerender: false });
    });
    dom.wfTemplateSelect?.addEventListener('change', async () => {
      const key = dom.wfTemplateSelect.value;
      const group = activeGroup();
      if (!key || !group) return;
      dom.wfTemplateSelect.value = '';
      try {
        exitLinkingMode();
        const wf = await invoke('workflow:apply-template', group.id, key);
        currentWorkflow = wf;
        ensureCoords(currentWorkflow);
        updateTabCount();
        render();
        toast('已切换流程模板：' + (wf && wf.name ? wf.name : key));
      } catch (e) { toast('应用模板失败：' + (e && e.message ? e.message : e), 'error'); }
    });
    dom.wfAddNode?.addEventListener('click', () => {
      if (!currentWorkflow || !dom.wfBoardWrap) return;
      const cx = (dom.wfBoardWrap.scrollLeft + dom.wfBoardWrap.clientWidth * 0.35) / zoom;
      const cy = (dom.wfBoardWrap.scrollTop + dom.wfBoardWrap.clientHeight * 0.25) / zoom;
      createNodeAt(cx, cy, { focusTitle: true });
    });
    dom.wfAutoLayoutBtn?.addEventListener('click', async () => {
      if (!currentWorkflow || !currentWorkflow.nodes.length) return;
      computeLocalAutoLayout(currentWorkflow.nodes);
      renderNodes();
      await persistWorkflow(currentWorkflow, { rerender: false });
      fitView();
      toast('已按依赖关系自动整理布局');
    });
    dom.wfPlanBtn?.addEventListener('click', async () => {
      const group = activeGroup();
      if (!group || !currentWorkflow) return;
      const plannerMuseId = dom.wfPlannerSelect?.value || currentWorkflow.plannerMuseId || '';
      const autoRun = !!dom.wfAutoRun?.checked;
      try {
        toast('已发送当前画布给规划 Muse，请稍候…');
        const res = await invoke('workflow:send-planner', group.id, { plannerMuseId, autoApply: true, autoRun });
        if (res && res.workflow) { currentWorkflow = res.workflow; ensureCoords(currentWorkflow); render(); }
        toast(`规划完成${res && res.appliedCount ? `，已自动回填 ${res.appliedCount} 个节点` : ''}`);
      } catch (e) { toast('规划失败：' + (e && e.message ? e.message : e), 'error'); }
    });
    dom.wfRunBtn?.addEventListener('click', async () => {
      const g = activeGroup();
      if (!g) return;
      try { await invoke('workflow:run', g.id); toast('已启动工作流'); }
      catch (e) { toast('启动失败：' + (e && e.message ? e.message : e), 'error'); }
    });
    dom.wfPauseBtn?.addEventListener('click', async () => {
      const g = activeGroup();
      if (!g) return;
      try { currentWorkflow = await invoke('workflow:pause', g.id); render(); }
      catch (e) { toast('暂停失败：' + (e && e.message ? e.message : e), 'error'); }
    });
    dom.wfResetBtn?.addEventListener('click', async () => {
      const g = activeGroup();
      if (!g) return;
      try { currentWorkflow = await invoke('workflow:reset', g.id); render(); toast('已重置画布节点状态与产出'); }
      catch (e) { toast('重置失败：' + (e && e.message ? e.message : e), 'error'); }
    });
    dom.wfViewPlanBtn?.addEventListener('click', openPlanModal);
    dom.wfCancelLinkBtn?.addEventListener('click', exitLinkingMode);

    // 缩放按钮
    dom.wfZoomOut?.addEventListener('click', () => setZoom(zoom - 0.1));
    dom.wfZoomIn?.addEventListener('click', () => setZoom(zoom + 0.1));
    dom.wfZoomFit?.addEventListener('click', fitView);

    // 点击 SVG 曲线断开连线
    dom.wfSvg?.addEventListener('click', e => {
      const grp = e.target.closest('.wf-edge-group');
      if (grp) openDisconnectModal(grp.dataset.from, grp.dataset.to);
    });

    // 卡片内就地编辑（输入即更新内存 + 防抖保存，不重建 DOM）
    dom.wfNodes?.addEventListener('input', e => {
      const field = e.target.dataset && e.target.dataset.wfInline;
      const nid = e.target.dataset && e.target.dataset.nodeId;
      if (!field || !nid || !currentWorkflow) return;
      const node = currentWorkflow.nodes.find(n => n.id === nid);
      if (!node) return;
      if (field === 'title') node.title = e.target.value;
      else if (field === 'prompt') node.prompt = e.target.value;
      scheduleSave({ rerender: false });
    });

    dom.wfNodes?.addEventListener('change', e => {
      const field = e.target.dataset && e.target.dataset.wfInline;
      const nid = e.target.dataset && e.target.dataset.nodeId;
      if (!field || !nid || !currentWorkflow) return;
      const node = currentWorkflow.nodes.find(n => n.id === nid);
      if (!node) return;
      if (field === 'museId') {
        node.museId = e.target.value;
        const card = e.target.closest('.wf-card');
        const slot = card && card.querySelector('.wf-avatar-slot');
        if (slot) slot.innerHTML = renderAvatar(museById(node.museId));
        persistWorkflow(currentWorkflow, { rerender: false });
      } else if (field === 'mode') {
        node.mode = e.target.value;
        e.target.className = 'wf-inline-mode ' + (MODE_CLASS[node.mode] || 'm-write');
        persistWorkflow(currentWorkflow, { rerender: false });
      }
    });

    // 节点快捷按钮点击
    dom.wfNodes?.addEventListener('click', async e => {
      const actBtn = e.target.closest('[data-wf-act]');
      if (actBtn) {
        const act = actBtn.dataset.wfAct;
        const nid = actBtn.dataset.nodeId;
        const group = activeGroup();
        const node = currentWorkflow && currentWorkflow.nodes.find(n => n.id === nid);
        if (!node || !group) return;
        if (act === 'run') {
          try { await invoke('workflow:run-node', group.id, nid); toast(`已启动节点「${node.title}」`); }
          catch (err) { toast('运行节点失败：' + (err && err.message ? err.message : err), 'error'); }
        } else if (act === 'dup') {
          duplicateNode(node);
        } else if (act === 'edit') {
          openNodeModal(node);
        } else if (act === 'view-output') {
          openOutputModal(node);
        } else if (act === 'delete') {
          exitLinkingMode();
          currentWorkflow.nodes = currentWorkflow.nodes.filter(n => n.id !== nid);
          for (const n of currentWorkflow.nodes) {
            if (Array.isArray(n.dependsOn)) n.dependsOn = n.dependsOn.filter(d => d !== nid);
          }
          if (selectedNodeId === nid) selectedNodeId = '';
          await persistWorkflow(currentWorkflow, { rerender: true });
          toast(`已删除节点「${node.title}」`);
        }
        return;
      }

      // 点击连线模式下的目标卡片
      if (linkingFromId) {
        const card = e.target.closest('.wf-card[data-node-id]');
        if (card && !e.target.closest('input, textarea, select, button')) {
          await connectNodes(linkingFromId, card.dataset.nodeId);
        }
      }
    });

    // 端口拖线 / 卡片拖拽 / 空白画布平移
    dom.wfBoardWrap?.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !currentWorkflow) return;

      // 1) 输出端口：支持拖线直连 + 纯点击连线
      const outPort = e.target.closest('[data-wf-port="out"]');
      if (outPort) {
        e.preventDefault();
        e.stopPropagation();
        const pt = clientToWorld(e.clientX, e.clientY);
        dragLink = { fromId: outPort.dataset.nodeId, startX: e.clientX, startY: e.clientY, curWorldX: pt.x, curWorldY: pt.y, dropTargetId: '', moved: false };
        return;
      }

      // 2) 输入端口：在点击连线模式下完成连线
      const inPort = e.target.closest('[data-wf-port="in"]');
      if (inPort && linkingFromId) {
        e.preventDefault();
        e.stopPropagation();
        connectNodes(linkingFromId, inPort.dataset.nodeId);
        return;
      }

      // 3) 卡片拖拽（忽略卡片内表单控件和按钮）
      const card = e.target.closest('.wf-card[data-node-id]');
      if (card) {
        const nid = card.dataset.nodeId;
        selectedNodeId = nid;
        for (const el of dom.wfNodes.querySelectorAll('.wf-card')) el.classList.toggle('is-selected', el.dataset.nodeId === nid);
        if (e.target.closest('input, textarea, select, button')) return;
        const node = currentWorkflow.nodes.find(n => n.id === nid);
        if (!node) return;
        e.preventDefault();
        dragNode = {
          id: nid,
          card,
          startX: e.clientX,
          startY: e.clientY,
          origX: Number(node.x) || 40,
          origY: Number(node.y) || 36,
          moved: false
        };
        card.classList.add('is-dragging');
        return;
      }

      // 4) 空白画布拖拽平移
      if (e.target.closest('.wf-edge-group')) return;
      selectedNodeId = '';
      for (const el of dom.wfNodes.querySelectorAll('.wf-card.is-selected')) el.classList.remove('is-selected');
      panState = {
        startX: e.clientX,
        startY: e.clientY,
        scrollLeft: dom.wfBoardWrap.scrollLeft,
        scrollTop: dom.wfBoardWrap.scrollTop
      };
      dom.wfBoardWrap.classList.add('is-panning');
    });

    window.addEventListener('pointermove', e => {
      if (dragNode && currentWorkflow) {
        const dx = (e.clientX - dragNode.startX) / zoom;
        const dy = (e.clientY - dragNode.startY) / zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragNode.moved = true;
        const node = currentWorkflow.nodes.find(n => n.id === dragNode.id);
        if (node) {
          node.x = Math.max(16, Math.round(dragNode.origX + dx));
          node.y = Math.max(16, Math.round(dragNode.origY + dy));
          dragNode.card.style.left = `${node.x}px`;
          dragNode.card.style.top = `${node.y}px`;
          updateWorldSize();
          scheduleDrawEdges();
        }
        return;
      }
      if (dragLink && currentWorkflow) {
        if (Math.hypot(e.clientX - dragLink.startX, e.clientY - dragLink.startY) > 5) dragLink.moved = true;
        const pt = clientToWorld(e.clientX, e.clientY);
        dragLink.curWorldX = pt.x;
        dragLink.curWorldY = pt.y;
        // 命中测试目标卡片
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const targetCard = under && under.closest && under.closest('.wf-card[data-node-id]');
        const newTarget = (targetCard && targetCard.dataset.nodeId !== dragLink.fromId) ? targetCard.dataset.nodeId : '';
        if (newTarget !== dragLink.dropTargetId) {
          dragLink.dropTargetId = newTarget;
          for (const el of dom.wfNodes.querySelectorAll('.wf-card')) {
            el.classList.toggle('is-drop-target', !!newTarget && el.dataset.nodeId === newTarget);
          }
        }
        scheduleDrawEdges();
        return;
      }
      if (panState && dom.wfBoardWrap) {
        dom.wfBoardWrap.scrollLeft = panState.scrollLeft - (e.clientX - panState.startX);
        dom.wfBoardWrap.scrollTop = panState.scrollTop - (e.clientY - panState.startY);
      }
    });

    window.addEventListener('pointerup', async () => {
      if (dragNode) {
        const d = dragNode;
        dragNode = null;
        d.card.classList.remove('is-dragging');
        if (d.moved && currentWorkflow) {
          const node = currentWorkflow.nodes.find(n => n.id === d.id);
          if (node) {
            node.x = snapGrid(node.x);
            node.y = snapGrid(node.y);
            d.card.style.left = `${node.x}px`;
            d.card.style.top = `${node.y}px`;
          }
          await persistWorkflow(currentWorkflow, { rerender: false });
        }
      }
      if (dragLink) {
        const dl = dragLink;
        dragLink = null;
        for (const el of dom.wfNodes.querySelectorAll('.wf-card.is-drop-target')) el.classList.remove('is-drop-target');
        if (dl.moved) {
          if (dl.dropTargetId) await connectNodes(dl.fromId, dl.dropTargetId);
          scheduleDrawEdges();
        } else {
          enterLinkingMode(dl.fromId);
        }
      }
      if (panState) {
        panState = null;
        dom.wfBoardWrap?.classList.remove('is-panning');
      }
    });

    // 双击画布空白处直接在该坐标新建节点
    dom.wfBoardWrap?.addEventListener('dblclick', e => {
      if (e.target.closest('.wf-card, .wf-edge-group, .wf-zoom-bar')) return;
      if (!currentWorkflow) return;
      const pt = clientToWorld(e.clientX, e.clientY);
      createNodeAt(pt.x - CARD_W / 2, pt.y - 40, { focusTitle: true });
    });

    // Ctrl + 滚轮缩放
    dom.wfBoardWrap?.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom(zoom + (e.deltaY < 0 ? 0.1 : -0.1));
    }, { passive: false });

    dom.wfBoardWrap?.addEventListener('scroll', () => scheduleDrawEdges(), { passive: true });
    window.addEventListener('resize', () => { updateWorldSize(); scheduleDrawEdges(); });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && linkingFromId) exitLinkingMode();
      if ((e.key === 'Delete' || e.key === 'Backspace') && viewMode === 'canvas' && selectedNodeId && !isEditingInsideCanvas() && currentWorkflow) {
        const modalOpen = !document.getElementById('modalMask')?.classList.contains('hidden');
        if (modalOpen) return;
        const nid = selectedNodeId;
        selectedNodeId = '';
        currentWorkflow.nodes = currentWorkflow.nodes.filter(n => n.id !== nid);
        for (const n of currentWorkflow.nodes) if (Array.isArray(n.dependsOn)) n.dependsOn = n.dependsOn.filter(d => d !== nid);
        persistWorkflow(currentWorkflow, { rerender: true });
        toast('已删除选中节点');
      }
    });

    if (typeof ResizeObserver === 'function' && dom.wfBoardWrap) {
      resizeObserver = new ResizeObserver(() => { updateWorldSize(); scheduleDrawEdges(); });
      resizeObserver.observe(dom.wfBoardWrap);
    }
  }

  function init(context) {
    ctx = context || {};
    cacheDom();
    if (!initialized) { initialized = true; bindEvents(); }
    loadTemplates();
    const g = activeGroup();
    if (g) loadWorkflowForGroup(g);
    setView(viewMode);
  }

  function setView(mode) {
    viewMode = mode === 'canvas' ? 'canvas' : 'chat';
    const isCanvas = viewMode === 'canvas';
    if (dom.tabChat) { dom.tabChat.classList.toggle('active', !isCanvas); dom.tabChat.setAttribute('aria-selected', String(!isCanvas)); }
    if (dom.tabCanvas) { dom.tabCanvas.classList.toggle('active', isCanvas); dom.tabCanvas.setAttribute('aria-selected', String(isCanvas)); }
    dom.messages?.classList.toggle('hidden', isCanvas);
    dom.composer?.classList.toggle('hidden', isCanvas);
    dom.canvasView?.classList.toggle('hidden', !isCanvas);
    if (isCanvas) {
      if (!currentWorkflow && activeGroup()) loadWorkflowForGroup(activeGroup());
      else render();
      scheduleDrawEdges();
    } else {
      exitLinkingMode();
    }
  }

  function onGroupChange(group) {
    exitLinkingMode();
    selectedNodeId = '';
    loadWorkflowForGroup(group);
  }

  function onWorkflowUpdated(wf) {
    if (!wf) return;
    const g = activeGroup();
    if (!g || (wf.groupId && wf.groupId !== g.id)) return;
    currentWorkflow = wf;
    ensureCoords(currentWorkflow);
    updateTabCount();
    // 正在拖曳或卡片内打字时只增量刷新状态，避免打断用户操作与丢失焦点
    if (dragNode || dragLink || isEditingInsideCanvas()) {
      patchNodeStatuses(wf);
      return;
    }
    render();
  }

  function render() {
    updateTabCount();
    renderHeaderControls();
    if (viewMode === 'canvas') renderNodes();
  }

  window.MuseWorkflowCanvas = { init, setView, onGroupChange, onWorkflowUpdated, render };
})();
