// 简单的 JSON 持久化存储：所有数据保存在 userData/muse-data.json
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
    files: {}    // groupId -> [{id,name,path,size,addedAt}]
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
      for (const k of ['messages', 'knowledge', 'files']) raw[k] = raw[k] || {};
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
      mode: 'commander', createdAt: Date.now() };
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
    const f = { id, name, path: dest, size: fs.statSync(dest).size, addedAt: Date.now() };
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
}

module.exports = { Store, DEFAULT_SELECTORS, uid };
