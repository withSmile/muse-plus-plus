// Electron 主进程入口
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Store } = require('./store');
const { MuseManager } = require('./museManager');
const { Orchestrator } = require('./orchestrator');
const { WORKFLOW_TEMPLATES } = require('./workflow');
const { buildMigrationPack } = require('./migration');
const commander = require('./commander');
const { geminiCommander } = require('./geminiCommander');
const { startLocalApi } = require('./localApi');
const { isTextFile } = require('./knowledge');
const { getIconPath, getMcpServerPath } = require('./paths');

const ICON_PATH = getIconPath();

// 去掉 UA 中的 Electron 标识，避免部分网站拒绝内嵌浏览器登录
app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/\S+/, '').replace(/\smuse-plus-plus\/\S+/, '');

let mainWindow;
let store;
let muses;
let orchestrator;
let localApiServer;

const emit = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('event', { channel, payload });
};

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400, height: 900, minWidth: 980, minHeight: 640,
    title: 'Muse++ 群聊',
    backgroundColor: '#f8fafc',
    ...(fs.existsSync(ICON_PATH) ? { icon: ICON_PATH } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#f8fafc',
      symbolColor: '#334155',
      height: 36
    },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; app.quit(); });
}

async function exportMobileMigration({ filePath, includeSessions = true, includeMessages = false } = {}) {
  const dest = String(filePath || '').trim();
  if (!dest) throw new Error('缺少导出文件路径');
  const sessions = includeSessions ? await muses.exportAllSessions() : {};
  const pack = buildMigrationPack({
    storeData: store.data,
    sessions,
    includeSessions: !!includeSessions,
    includeMessages: !!includeMessages
  });
  let cookieCount = 0;
  let lsAccountCount = 0;
  for (const s of Object.values(pack.sessions || {})) {
    cookieCount += Array.isArray(s.cookies) ? s.cookies.length : 0;
    if (s.localStorage && Object.keys(s.localStorage).length > 0) lsAccountCount++;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const content = JSON.stringify(pack, null, 2);
  fs.writeFileSync(dest, content, 'utf8');
  return {
    ok: true,
    filePath: dest,
    museCount: pack.muses.length,
    groupCount: pack.groups.length,
    cookieCount,
    lsAccountCount,
    sizeBytes: Buffer.byteLength(content, 'utf8')
  };
}

function registerIpc() {
  const h = (name, fn) => ipcMain.handle(name, async (_e, ...args) => fn(...args));

  h('state:get', () => ({
    settings: store.data.settings,
    muses: store.data.muses.map(m => ({ ...m, busy: muses.isBusy(m.id), loaded: muses.isLoaded(m.id) })),
    groups: store.data.groups,
    mcpServerPath: getMcpServerPath(),
    commanderLoaded: geminiCommander.isLoaded(),
    lastMessages: Object.fromEntries(store.data.groups.map(g => {
      const list = store.data.messages[g.id] || [];
      return [g.id, list[list.length - 1] || null];
    }))
  }));

  // 一键写入本地 Gemini CLI MCP 配置（保留现有配置与登录态）
  h('mcp:install-gemini', () => {
    const geminiDir = path.join(os.homedir(), '.gemini');
    const settingsPath = path.join(geminiDir, 'settings.json');
    fs.mkdirSync(geminiDir, { recursive: true });
    let cfg = {};
    if (fs.existsSync(settingsPath)) {
      try { cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { cfg = {}; }
    }
    if (!cfg || typeof cfg !== 'object') cfg = {};
    if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') cfg.mcpServers = {};
    const serverPath = getMcpServerPath();
    cfg.mcpServers['muse-plus-plus'] = {
      command: 'node',
      args: [serverPath]
    };
    const tmpPath = settingsPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, settingsPath);
    return { settingsPath, serverPath };
  });

  // 设置
  h('settings:save', patch => {
    const s = store.data.settings;
    Object.assign(s, patch, {
      commander: { ...s.commander, ...(patch.commander || {}) },
      defaultSelectors: { ...s.defaultSelectors, ...(patch.defaultSelectors || {}) }
    });
    store.save();
    return s;
  });
  h('commander:test', async cfg => commander.test({ ...store.data.settings.commander, ...(cfg || {}) }));
  h('commander:open', () => { geminiCommander.openWindow(store.data.settings.commander.geminiUrl); return true; });
  h('commander:reload', url => { geminiCommander.reload(url || store.data.settings.commander.geminiUrl); return true; });
  h('chat:open-image', async filePath => {
    if (filePath && fs.existsSync(filePath)) await shell.openPath(filePath);
    return true;
  });
  h('chat:open-file', async filePath => {
    if (filePath && fs.existsSync(filePath)) await shell.openPath(filePath);
    return true;
  });
  h('chat:pick-attachments', async groupId => {
    const r = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '常用图片/视频/文档', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'pdf', 'txt', 'md', 'csv', 'json', 'srt'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (r.canceled || !r.filePaths.length) return [];
    return r.filePaths.slice(0, 6).map(p => store.addFile(groupId, p));
  });
  h('chat:save-pasted-image', (groupId, { dataUrl, name } = {}) => {
    if (!groupId || !dataUrl) throw new Error('无效的粘贴图片');
    const m = String(dataUrl).match(/^data:([^;,]+);base64,(.+)$/s);
    if (!m) throw new Error('无效的图片数据');
    const mime = m[1].trim().toLowerCase();
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 25 * 1024 * 1024) throw new Error('图片请小于 25MB');
    return store.addFileFromBuffer(groupId, name || `paste_${Date.now()}.png`, buf, { mime });
  });
  h('chat:save-image-to-files', (groupId, filePath) => {
    if (!groupId || !filePath || !fs.existsSync(filePath)) throw new Error('图片文件不存在');
    return store.addFile(groupId, filePath);
  });
  h('muse:peer-create-invite', async id => {
    try {
      return await muses.createPeerInviteLink(id);
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
  h('muse:peer-open-invite', (id, url) => muses.openPeerInviteInMuse(id, url));
  h('muse:peer-open-network', id => muses.openPeerNetworkPage(id));
  h('group:set-peer-links', (groupId, links) => store.updateGroup(groupId, { peerLinks: Array.isArray(links) ? links : [] }));

  // Muse 账号
  h('muse:add', input => store.addMuse(input));
  h('muse:update', (id, patch) => store.updateMuse(id, patch));
  h('muse:remove', id => { muses.destroy(id); store.removeMuse(id); return true; });
  h('muse:open', id => { muses.show(id); return true; });
  h('muse:reload', (id, url) => { muses.reload(id, url); return true; });
  h('muse:logout', id => muses.logout(id));
  h('muse:pick', (id, mode) => muses.startPicker(id, mode));
  h('muse:test', id => muses.testSelectors(id));
  h('muse:sync', (id, opts) => { muses.ensureWindow(id); return muses.syncProfile(id, { allowUiProbe: true, ...(opts || {}) }); });
  h('muse:ask', async (id, text) => (await muses.ask(id, text)).text);
  h('muse:warmup', ids => { for (const id of ids) { try { muses.ensureWindow(id); } catch {} } return true; });
  h('muse:avatar', async () => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return '';
    const buf = fs.readFileSync(r.filePaths[0]);
    if (buf.length > 1024 * 1024) throw new Error('头像图片请小于 1MB');
    const ext = path.extname(r.filePaths[0]).slice(1).replace('jpg', 'jpeg');
    return `data:image/${ext};base64,${buf.toString('base64')}`;
  });

  // 群
  h('group:add', input => store.addGroup(input));
  h('group:update', (id, patch) => store.updateGroup(id, patch));
  h('group:remove', id => { store.removeGroup(id); return true; });
  h('group:messages', id => store.data.messages[id] || []);
  h('group:clear', id => { store.clearMessages(id); return true; });
  h('group:send', (id, text, attachments = []) => {
    // 不等待整个调度完成，消息通过事件实时推送
    orchestrator.handleUserMessage(id, text, { attachments }).catch(e => emit('toast', { type: 'error', text: e.message }));
    return true;
  });
  h('group:stop', id => { orchestrator.stop(id); return true; });
  h('group:pull-reply', async (groupId, msgId) => {
    const list = store.data.messages[groupId] || [];
    const idx = list.findIndex(x => x.id === msgId);
    if (idx < 0) throw new Error('消息不存在');
    const target = list[idx];
    if (target.senderType !== 'muse' || !target.senderId) throw new Error('仅支持拉取 Muse 成员的回复');
    let anchorText = '';
    for (let i = idx - 1; i >= 0; i--) {
      const m = list[i];
      if ((m.senderType === 'user' || m.senderType === 'commander') && m.text) {
        anchorText = m.text;
        break;
      }
    }
    const r = await muses.pullLatestReply(target.senderId, anchorText, { groupId });
    if (!r || (!r.text && !(r.images && r.images.length) && !(r.attachments && r.attachments.length))) {
      throw new Error('网页中暂未检测到可同步的回复，请打开该账号网页确认已生成');
    }
    const nonImg = (r.attachments || []).filter(a => !a.isImage);
    const updated = store.updateMessage(groupId, msgId, { status: 'done', text: r.text || '', images: r.images || [], attachments: nonImg });
    if (updated) emit('message:update', updated);
    return updated;
  });

  // 知识库
  h('kb:list', gid => store.data.knowledge[gid] || []);
  h('kb:add', (gid, item) => store.addKnowledge(gid, item));
  h('kb:update', (gid, id, patch) => store.updateKnowledge(gid, id, patch));
  h('kb:remove', (gid, id) => { store.removeKnowledge(gid, id); return true; });
  h('kb:import', async gid => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'],
      filters: [{ name: '文本资料', extensions: ['txt', 'md', 'markdown', 'json', 'csv', 'srt', 'html'] }] });
    if (r.canceled) return [];
    return r.filePaths.map(p => store.addKnowledge(gid, { title: path.basename(p), content: fs.readFileSync(p, 'utf8') }));
  });

  // 群文件
  h('file:list', gid => (store.data.files[gid] || []).map(f => ({ ...f, text: isTextFile(f.name) })));
  h('file:add', async (gid, paths) => {
    let list = paths;
    if (!list || !list.length) {
      const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
      if (r.canceled) return [];
      list = r.filePaths;
    }
    return list.map(p => store.addFile(gid, p));
  });
  h('file:remove', (gid, id) => { store.removeFile(gid, id); return true; });
  h('file:open', (gid, id) => {
    const f = (store.data.files[gid] || []).find(x => x.id === id);
    if (f) shell.showItemInFolder(f.path);
    return !!f;
  });

  // 流程画布
  h('workflow:get', gid => orchestrator.getOrCreateWorkflow(gid));
  h('workflow:templates', () => WORKFLOW_TEMPLATES);
  h('workflow:save', (gid, wf) => orchestrator.saveWorkflow(gid, wf));
  h('workflow:apply-template', (gid, templateKey) => orchestrator.applyWorkflowTemplate(gid, templateKey));
  h('workflow:send-planner', (gid, opts) => orchestrator.sendWorkflowToPlanner(gid, opts));
  h('workflow:run', gid => {
    orchestrator.runWorkflow(gid).catch(e => emit('toast', { type: 'error', text: e.message }));
    return { ok: true };
  });
  h('workflow:run-node', (gid, nodeId) => {
    orchestrator.runWorkflowNode(gid, nodeId).catch(e => emit('toast', { type: 'error', text: e.message }));
    return { ok: true };
  });
  h('workflow:pause', gid => orchestrator.pauseWorkflow(gid));
  h('workflow:reset', gid => orchestrator.resetWorkflow(gid));

  // 手机端个人迁移包（纯本地文件，不上传）
  h('migration:export-mobile', async (opts = {}) => {
    let targetPath = opts && opts.filePath ? String(opts.filePath).trim() : '';
    if (!targetPath) {
      const d = new Date();
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const r = await dialog.showSaveDialog(mainWindow, {
        title: '导出手机端个人迁移包（含登录态，请勿分享）',
        defaultPath: path.join(app.getPath('desktop'), `musepp-mobile-migration-${ymd}.json`),
        filters: [{ name: 'Muse++ 迁移包', extensions: ['json'] }]
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      targetPath = r.filePath;
    }
    return exportMobileMigration({
      filePath: targetPath,
      includeSessions: opts.includeSessions !== false,
      includeMessages: !!opts.includeMessages
    });
  });
  h('migration:reveal', filePath => {
    if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
    return true;
  });
}

// 单实例锁：避免重复打开抢占 17654 端口与覆盖本地数据
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'light';
    const userDataDir = app.getPath('userData');
    store = new Store(userDataDir);
    geminiCommander.init(userDataDir);
    commander.clearPending();
    muses = new MuseManager(store, emit);
    orchestrator = new Orchestrator(store, muses, emit);
    localApiServer = startLocalApi({ store, muses, orchestrator, exportMobileMigration });
    registerIpc();
    createMainWindow();
  });
}

app.on('before-quit', () => {
  if (geminiCommander) geminiCommander.shutdown();
  if (muses) muses.shutdown();
  if (localApiServer) { try { localApiServer.close(); } catch {} }
  if (store) store.flush();
});

app.on('window-all-closed', () => app.quit());
