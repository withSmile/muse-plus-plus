// 桌面端 -> 手机端个人迁移包构建与规范化工具（纯 Node，无 Electron 依赖）
const MIGRATION_FORMAT = 'musepp-migration-v1';
const MAX_LS_VALUE_LEN = 256 * 1024;
const MAX_LS_KEYS_PER_ORIGIN = 500;

/**
 * 规范化单条 Cookie，确保字段精简且适配 Android WebView CookieManager 注入
 * @param {object} c
 * @returns {object|null}
 */
function normalizeCookieForMobile(c) {
  if (!c || typeof c !== 'object') return null;
  const name = String(c.name || '').trim();
  const domain = String(c.domain || '').trim();
  if (!name || !domain) return null;
  const expRaw = Number(c.expirationDate);
  return {
    name,
    value: String(c.value ?? ''),
    domain,
    path: String(c.path || '/').trim() || '/',
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    hostOnly: !!c.hostOnly,
    sameSite: String(c.sameSite || 'unspecified').trim().toLowerCase() || 'unspecified',
    expirationDate: Number.isFinite(expRaw) && expRaw > 0 ? expRaw : 0
  };
}

/**
 * 过滤并清洗按 origin 分组的 localStorage 数据
 * @param {object} rawMap
 * @returns {object}
 */
function sanitizeLocalStorageMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [origin, kv] of Object.entries(rawMap)) {
    const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+$/i.test(cleanOrigin)) continue;
    if (!kv || typeof kv !== 'object' || Array.isArray(kv)) continue;
    const cleanKv = {};
    let count = 0;
    for (const [k, v] of Object.entries(kv)) {
      if (count >= MAX_LS_KEYS_PER_ORIGIN) break;
      const key = String(k ?? '');
      if (!key) continue;
      const val = typeof v === 'string' ? v : String(v ?? '');
      if (val.length > MAX_LS_VALUE_LEN) continue;
      cleanKv[key] = val;
      count++;
    }
    if (count > 0) out[cleanOrigin] = cleanKv;
  }
  return out;
}

/**
 * 构建可导入手机端的迁移包对象（不含任何本机绝对路径或窗口句柄）
 * @param {object} params
 * @param {object} params.storeData - Store.data
 * @param {object} [params.sessions] - { [museId]: { url, cookies, localStorage } }
 * @param {boolean} [params.includeSessions=true]
 * @param {boolean} [params.includeMessages=false]
 * @returns {object}
 */
function buildMigrationPack({ storeData = {}, sessions = {}, includeSessions = true, includeMessages = false } = {}) {
  const rawSettings = storeData.settings || {};
  const rawCmd = rawSettings.commander || {};
  const settings = {
    userName: rawSettings.userName || '老大',
    defaultMuseUrl: rawSettings.defaultMuseUrl || 'https://muse.ai/',
    defaultSelectors: { ...(rawSettings.defaultSelectors || {}) },
    replyTimeoutSec: Number(rawSettings.replyTimeoutSec) || 300,
    stableMs: Number(rawSettings.stableMs) || 3500,
    maxRelayHops: Number(rawSettings.maxRelayHops) || 6,
    contextMessages: Number(rawSettings.contextMessages) || 20,
    commander: {
      name: rawCmd.name || '总指挥 Bot',
      tag: rawCmd.tag || 'Dot',
      baseURL: rawCmd.baseURL || 'https://api.openai.com/v1',
      apiKey: rawCmd.apiKey || '',
      model: rawCmd.model || 'gpt-4o-mini',
      autoSummary: rawCmd.autoSummary !== false,
      extraPrompt: rawCmd.extraPrompt || ''
    }
  };

  const muses = (Array.isArray(storeData.muses) ? storeData.muses : []).map(m => ({
    id: String(m.id || ''),
    name: m.name || 'Muse',
    role: m.role || '',
    avatar: m.avatar || '',
    avatarSource: m.avatarSource || '',
    remoteName: m.remoteName || '',
    url: m.url || settings.defaultMuseUrl,
    profileName: `muse_${m.id}`,
    selectors: { ...(m.selectors || {}) },
    usageText: m.usageText || '',
    usageInfo: m.usageInfo || null,
    stats: m.stats ? {
      sentChars: Number(m.stats.sentChars) || 0,
      recvChars: Number(m.stats.recvChars) || 0,
      tasks: Number(m.stats.tasks) || 0
    } : { sentChars: 0, recvChars: 0, tasks: 0 },
    createdAt: Number(m.createdAt) || Date.now()
  })).filter(m => m.id);

  const groups = (Array.isArray(storeData.groups) ? storeData.groups : []).map(g => ({
    id: String(g.id || ''),
    name: g.name || '群聊',
    memberIds: Array.isArray(g.memberIds) ? g.memberIds.map(String) : [],
    pinned: !!g.pinned,
    mode: g.mode || 'commander',
    peerLinks: Array.isArray(g.peerLinks) ? g.peerLinks : [],
    createdAt: Number(g.createdAt) || Date.now()
  })).filter(g => g.id);

  const knowledge = {};
  if (storeData.knowledge && typeof storeData.knowledge === 'object') {
    for (const [gid, list] of Object.entries(storeData.knowledge)) {
      if (Array.isArray(list)) {
        knowledge[gid] = list.map(k => ({
          id: k.id,
          title: k.title || '未命名资料',
          content: String(k.content || ''),
          createdAt: Number(k.createdAt) || Date.now()
        }));
      }
    }
  }

  const cleanSessions = {};
  if (includeSessions && sessions && typeof sessions === 'object') {
    const validIds = new Set(muses.map(m => m.id));
    for (const [museId, sData] of Object.entries(sessions)) {
      if (!validIds.has(museId) || !sData || typeof sData !== 'object') continue;
      const cookies = (Array.isArray(sData.cookies) ? sData.cookies : [])
        .map(normalizeCookieForMobile)
        .filter(Boolean);
      const localStorage = sanitizeLocalStorageMap(sData.localStorage);
      cleanSessions[museId] = {
        url: String(sData.url || ''),
        cookies,
        localStorage
      };
    }
  }

  const pack = {
    format: MIGRATION_FORMAT,
    exportedAt: Date.now(),
    includeSessions: !!includeSessions,
    settings,
    muses,
    groups,
    knowledge,
    sessions: cleanSessions
  };

  if (includeMessages && storeData.messages && typeof storeData.messages === 'object') {
    pack.messages = storeData.messages;
  }

  return pack;
}

module.exports = {
  MIGRATION_FORMAT,
  normalizeCookieForMobile,
  sanitizeLocalStorageMap,
  buildMigrationPack
};
