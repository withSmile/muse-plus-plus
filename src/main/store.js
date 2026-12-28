// 简单的 JSON 持久化存储：所有数据保存在 userData/muse-data.json
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const uid = (p = '') => p + crypto.randomBytes(6).toString('hex');

const DEFAULT_SELECTORS = {
  // 留空时驱动会使用通用启发式规则
  input: '',          // 输入框（textarea / contenteditable）
  sendButton: '',     // 发送按钮；留空则模拟回车
  assistantMessage: '', // 每条 AI 回复的容器（取最后一条作为回复）
  generating: '',     // “正在生成/停止生成”指示元素，存在即认为未完成
  usage: '',          // 额度/用量文本所在元素
  avatar: ''          // 头像元素（留空时自动识别）
};

function defaultData() {
  return {
    version: 1,
    settings: {
      userName: '老大',
      commander: {
        provider: 'mcp',
        geminiUrl: 'https://gemini.google.com/app',
        name: '总指挥Gemini',
        tag: 'Dot',
        baseURL: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        temperature: 0.4,
        autoSummary: true,
        extraPrompt: ''
      },
      defaultMuseUrl: 'https://muse.meta.ai/',
      defaultSelectors: { ...DEFAULT_SELECTORS },
      replyTimeoutSec: 300,
      stableMs: 3500,
      maxRelayHops: 6,
      contextMessages: 20
    },
    muses: [],   // {id,name,role,avatar,url,partition,selectors,usageText,stats}
    groups: [],  // {id,name,memberIds,pinned,mode,createdAt}
    messages: {},// groupId -> [{id,groupId,senderType,senderId,senderName,text,ts,status,mentions}]
    knowledge: {},// groupId -> [{id,title,content,createdAt}]
    files: {},    // groupId -> [{id,name,path,size,addedAt}]
    workflows: {} // groupId -> 流程画布配置与节点状态
  };
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'muse-data.json');
    this.filesDir = path.join(dir, 'group-files');
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.data = this._load();
    this._timer = null;
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const def = defaultData();
      // 合并默认值，兼容旧版本数据
      const rawCmd = (raw.settings || {}).commander || {};
      const cmd = { ...def.settings.commander, ...rawCmd };
      if (!rawCmd.provider || rawCmd.provider === 'gemini-web') {
        cmd.provider = rawCmd.apiKey ? 'api' : 'mcp';
      }
      raw.settings = { ...def.settings, ...raw.settings,
        commander: cmd,
        defaultSelectors: { ...DEFAULT_SELECTORS, ...((raw.settings || {}).defaultSelectors || {}) } };
      for (const k of ['muses', 'groups']) raw[k] = raw[k] || [];
      for (const k of ['messages', 'knowledge', 'files', 'workflows']) raw[k] = raw[k] || {};
      // 清理历史上被未加载完成的设置弹窗或异常长数字百分比覆盖的脏额度文本
      for (const m of raw.muses) {
        if (!m || !m.usageText) continue;
        const info = m.usageInfo || {};
        const pctMatches = Array.from(String(m.usageText).matchAll(/(\d+(?:\.\d+)?)\s*%/g));
        const hasBadPctText = pctMatches.some(x => x[1].split('.')[0].length > 3 || Number(x[1]) > 100);
        const hasBadPctNum = typeof info.percent === 'number' && (!Number.isFinite(info.percent) || info.percent < 0 || info.percent > 100);
        const hasValidQuota = (typeof info.percent === 'number' && Number.isFinite(info.percent) && info.percent >= 0 && info.percent <= 100)
          || !!info.resetText
          || /(?:\d{1,3}(?:\.\d+)?\s*%|词元|tokens?)/i.test(m.usageText);
        if (hasBadPctText || hasBadPctNum || !hasValidQuota) {
          m.usageText = '';
          m.usageInfo = null;
        }
      }
      // 清理上次退出/重启时残留的 pending / streaming 状态
      for (const list of Object.values(raw.messages)) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
          if (m && (m.status === 'pending' || m.status === 'streaming')) {
            m.status = 'error';
            if (!m.text) {
              m.text = '（上次等待回复时已中断，可点击“拉取最新回复”同步网页内容）';
            }
          }
        }
      }
      // 清理上次退出/重启时残留的流程画布 running / planning 状态
      for (const wf of Object.values(raw.workflows)) {
        if (!wf || typeof wf !== 'object') continue;
        if (wf.status === 'running') wf.status = 'paused';
        else if (wf.status === 'planning') wf.status = 'idle';
        if (Array.isArray(wf.nodes)) {
          for (const n of wf.nodes) {
            if (n && n.status === 'running') n.status = 'idle';
          }
        }
      }
      return raw;
    } catch {
      return defaultData();
    }
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 300);
  }

  flush() {
    clearTimeout(this._timer);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  // ---------- Muse ----------
  addMuse(input) {
    const id = uid('m_');
    const muse = {
      id,
      name: input.name || '新 Muse',
      role: input.role || '',
      avatar: input.avatar || '',
      url: input.url || this.data.settings.defaultMuseUrl,
      partition: 'persist:muse-' + id, // 每个账号独立的 Cookie / 登录态
      selectors: { ...this.data.settings.defaultSelectors, ...(input.selectors || {}) },
      remoteName: input.remoteName || '',
      usageText: '',
      usageInfo: null,
      avatarSource: input.avatar ? 'manual' : '',
      stats: { sentChars: 0, recvChars: 0, tasks: 0 },
      createdAt: Date.now()
    };
    this.data.muses.push(muse);
    this.save();
    return muse;
  }

  updateMuse(id, patch) {
    const m = this.getMuse(id);
    if (!m) return null;
    if (patch.selectors) patch.selectors = { ...m.selectors, ...patch.selectors };
    Object.assign(m, patch, { id: m.id, partition: m.partition });
    this.save();
    return m;
  }

  removeMuse(id) {
    this.data.muses = this.data.muses.filter(m => m.id !== id);
    for (const g of this.data.groups) g.memberIds = g.memberIds.filter(x => x !== id);
    this.save();
  }

  getMuse(id) { return this.data.muses.find(m => m.id === id); }

  // ---------- 群 ----------
  addGroup({ name, memberIds = [] }) {
    const g = { id: uid('g_'), name: name || '新群聊', memberIds, pinned: false,
      mode: 'commander', peerLinks: [], createdAt: Date.now() };
    this.data.groups.push(g);
    this.data.messages[g.id] = [];
    this.data.knowledge[g.id] = [];
    this.data.files[g.id] = [];
    fs.mkdirSync(path.join(this.filesDir, g.id), { recursive: true });
    this.save();
    return g;
  }

  updateGroup(id, patch) {
    const g = this.getGroup(id);
    if (!g) return null;
    Object.assign(g, patch, { id: g.id });
    this.save();
    return g;
  }

  removeGroup(id) {
    this.data.groups = this.data.groups.filter(g => g.id !== id);
    delete this.data.messages[id];
    delete this.data.knowledge[id];
    delete this.data.files[id];
    delete this.data.workflows[id];
    try { fs.rmSync(path.join(this.filesDir, id), { recursive: true, force: true }); } catch {}
    this.save();
  }

  getGroup(id) { return this.data.groups.find(g => g.id === id); }

  // ---------- 消息 ----------
  addMessage(groupId, msg) {
    const m = { id: uid('msg_'), groupId, ts: Date.now(), status: 'done', mentions: [], ...msg };
    (this.data.messages[groupId] = this.data.messages[groupId] || []).push(m);
    this.save();
    return m;
  }

  updateMessage(groupId, id, patch) {
    const list = this.data.messages[groupId] || [];
    const m = list.find(x => x.id === id);
    if (m) { Object.assign(m, patch); this.save(); }
    return m;
  }

  clearMessages(groupId) { this.data.messages[groupId] = []; this.save(); }

  // ---------- 知识库 ----------
  addKnowledge(groupId, { title, content }) {
    const k = { id: uid('k_'), title: title || '未命名资料', content: content || '', createdAt: Date.now() };
    (this.data.knowledge[groupId] = this.data.knowledge[groupId] || []).push(k);
    this.save();
    return k;
  }

  updateKnowledge(groupId, id, patch) {
    const k = (this.data.knowledge[groupId] || []).find(x => x.id === id);
    if (k) { Object.assign(k, patch, { id }); this.save(); }
    return k;
  }

  removeKnowledge(groupId, id) {
    this.data.knowledge[groupId] = (this.data.knowledge[groupId] || []).filter(x => x.id !== id);
    this.save();
  }

  // ---------- 群文件 ----------
  addFile(groupId, srcPath) {
    const dir = path.join(this.filesDir, groupId);
    fs.mkdirSync(dir, { recursive: true });
    const id = uid('f_');
    const name = path.basename(srcPath);
    const dest = path.join(dir, id + '_' + name);
    fs.copyFileSync(srcPath, dest);
    const mime = guessMime(name);
    const f = {
      id, name, path: dest, size: fs.statSync(dest).size,
      url: pathToFileURL(dest).href,
      mime,
      isImage: mime.startsWith('image/'),
      isVideo: mime.startsWith('video/'),
      addedAt: Date.now()
    };
    (this.data.files[groupId] = this.data.files[groupId] || []).push(f);
    this.save();
    return f;
  }

  addFileFromBuffer(groupId, filename, buffer, { mime = '' } = {}) {
    const dir = path.join(this.filesDir, groupId);
    fs.mkdirSync(dir, { recursive: true });
    const id = uid('f_');
    const inferredMime = mime || guessMime(filename);
    const extByMime = {
      'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
      'video/mp4': '.mp4', 'video/webm': '.webm', 'text/plain': '.txt', 'text/markdown': '.md',
      'application/pdf': '.pdf', 'application/json': '.json'
    };
    let safeName = String(filename || 'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').trim();
    if (!safeName || safeName === '.' || safeName === '..') safeName = 'attachment';
    safeName = safeName.slice(0, 120);
    if (!path.extname(safeName) && extByMime[inferredMime]) {
      safeName += extByMime[inferredMime];
    }
    const dest = path.join(dir, id + '_' + safeName);
    fs.writeFileSync(dest, buffer);
    const f = {
      id, name: safeName, path: dest, size: buffer.length,
      url: pathToFileURL(dest).href,
      mime: inferredMime,
      isImage: inferredMime.startsWith('image/'),
      isVideo: inferredMime.startsWith('video/'),
      addedAt: Date.now()
    };
    (this.data.files[groupId] = this.data.files[groupId] || []).push(f);
    this.save();
    return f;
  }

  removeFile(groupId, id) {
    const list = this.data.files[groupId] || [];
    const f = list.find(x => x.id === id);
    if (f) { try { fs.unlinkSync(f.path); } catch {} }
    this.data.files[groupId] = list.filter(x => x.id !== id);
    this.save();
  }

  // ---------- 流程画布 ----------
  getWorkflow(groupId) {
    return (this.data.workflows && this.data.workflows[groupId]) || null;
  }

  saveWorkflow(groupId, wf) {
    this.data.workflows = this.data.workflows || {};
    this.data.workflows[groupId] = wf;
    this.save();
    return wf;
  }
}

function guessMime(name = '') {
  const ext = path.extname(String(name)).toLowerCase();
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
    '.srt': 'text/plain', '.pdf': 'application/pdf', '.zip': 'application/zip'
  };
  return map[ext] || 'application/octet-stream';
}

module.exports = { Store, DEFAULT_SELECTORS, uid, guessMime };
