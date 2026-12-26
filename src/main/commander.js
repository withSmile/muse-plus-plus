// 总指挥：支持「Gemini 网页版（含生图）」「当前助手本地桥接」与「OpenAI 兼容 API」三种模式
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { geminiCommander } = require('./geminiCommander');
const { getBridgeDir } = require('./paths');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function bridgeRoot() {
  return getBridgeDir();
}

function bridgePaths() {
  const root = bridgeRoot();
  return {
    root,
    pendingDir: path.join(root, 'pending'),
    responsesDir: path.join(root, 'responses'),
    onlineFile: path.join(root, 'agent-online.json')
  };
}

function ensureBridgeDirs() {
  const p = bridgePaths();
  fs.mkdirSync(p.pendingDir, { recursive: true });
  fs.mkdirSync(p.responsesDir, { recursive: true });
  return p;
}

function clearPending() {
  try {
    const { pendingDir } = ensureBridgeDirs();
    for (const f of fs.readdirSync(pendingDir)) {
      if (f.endsWith('.json') || f.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(pendingDir, f)); } catch {}
      }
    }
  } catch {}
}

async function askBridge(payload, { isCancelled, timeoutMs = 10 * 60 * 1000 } = {}) {
  const { pendingDir, responsesDir } = ensureBridgeDirs();
  const id = 'req_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  const reqFile = path.join(pendingDir, id + '.json');
  const tmpFile = reqFile + '.tmp';
  const resFile = path.join(responsesDir, id + '.json');

  fs.writeFileSync(tmpFile, JSON.stringify({ id, ts: Date.now(), ...payload }, null, 2), 'utf8');
  fs.renameSync(tmpFile, reqFile);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled && isCancelled()) {
      try { fs.unlinkSync(reqFile); } catch {}
      return { cancelled: true };
    }
    if (fs.existsSync(resFile)) {
      let data = null;
      try {
        data = JSON.parse(fs.readFileSync(resFile, 'utf8'));
      } catch {
        await sleep(300);
        continue;
      }
      try { fs.unlinkSync(reqFile); } catch {}
      try { fs.unlinkSync(resFile); } catch {}
      return data;
    }
    await sleep(300);
  }
  try { fs.unlinkSync(reqFile); } catch {}
  throw new Error('等待当前助手（总指挥）响应超时，请确认助手正在监听桥接队列');
}

async function chat(cfg, messages, { json = false } = {}) {
  if (!cfg.baseURL) throw new Error('未配置总指挥接口地址');
  const url = cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const body = { model: cfg.model, messages, temperature: Number(cfg.temperature) || 0.4 };
  if (json) body.response_format = { type: 'json_object' };
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
  let res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok && json && res.status === 400) {
    delete body.response_format;
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  }
  if (!res.ok) throw new Error(`总指挥接口错误 ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

function isConfigured(cfg) {
  if (cfg && (cfg.provider === 'mcp' || cfg.provider === 'gemini-web' || cfg.provider === 'agent')) return true;
  return !!(cfg && cfg.baseURL && cfg.model && (cfg.apiKey || /localhost|127\.0\.0\.1/.test(cfg.baseURL)));
}

function normalizePlan(data, members) {
  const names = new Set(members.map(m => m.name));
  return {
    reply: String(data.reply || '').trim(),
    assignments: (Array.isArray(data.assignments) ? data.assignments : [])
      .filter(a => a && names.has(String(a.member).replace(/^@/, '').trim()) && a.task)
      .map(a => ({ member: String(a.member).replace(/^@/, '').trim(), task: String(a.task) })),
    images: Array.isArray(data.images) ? data.images : []
  };
}

/**
 * 生成调度计划
 * @returns {{reply:string, assignments:{member:string, task:string}[], images?:Array, cancelled?:boolean}}
 */
async function plan(cfg, ctx, opts = {}) {
  if (cfg && cfg.provider === 'gemini-web') {
    return geminiCommander.plan(cfg, ctx, opts);
  }
  if (cfg && cfg.provider === 'agent') {
    const res = await askBridge({
      type: 'plan',
      userName: ctx.userName,
      groupName: ctx.groupName,
      commanderName: cfg.name,
      extraPrompt: cfg.extraPrompt || '',
      members: ctx.members.map(m => ({ id: m.id, name: m.name, role: m.role || '' })),
      history: ctx.history,
      knowledge: ctx.knowledge,
      files: (ctx.files || []).map(f => f.name),
      input: ctx.input,
      fromName: ctx.fromName
    }, opts);
    if (res && res.cancelled) return { cancelled: true, reply: '', assignments: [], images: [] };
    return normalizePlan(res || {}, ctx.members);
  }

  const { userName, groupName, members, history, knowledge, files, input, fromName } = ctx;
  const roster = members.map(m => `- ${m.name}：${m.role || '（未填写职责）'}`).join('\n');
  const sys = `你是群聊「${groupName}」的${cfg.name}，负责统筹调度群里的 Muse 智能体成员，协助${userName}完成工作。
群成员（只能指派给这些名字）：
${roster || '（暂无成员）'}

工作方式：
1. 理解${fromName}的消息，判断是否需要成员参与；闲聊、问候可以只自己回复，或让相关成员简短回应。
2. 需要执行时，把任务拆解成清晰、可独立完成的子任务，分配给最合适的成员；可以同时分配多人。
3. 若子任务之间有先后依赖，只先指派第一步，并在任务里写明“完成后请 @下一位成员名 接力，交付内容为……”。
4. 每个任务要写清背景、要求、交付格式，成员看不到你和${userName}的私聊，只能看到群消息。
5. 回复简洁、口语化，称呼${userName}为“${userName}”。
${cfg.extraPrompt ? '\n额外要求：\n' + cfg.extraPrompt : ''}

只输出 JSON：{"reply":"你在群里说的话","assignments":[{"member":"成员名","task":"给该成员的任务"}]}`;

  const parts = [];
  if (knowledge) parts.push('【群知识库相关资料】\n' + knowledge);
  if (files?.length) parts.push('【群文件】\n' + files.map(f => '- ' + f.name).join('\n'));
  if (history) parts.push('【最近群消息】\n' + history);
  parts.push(`【${fromName} 的新消息】\n${input}`);

  const content = await chat(cfg, [
    { role: 'system', content: sys },
    { role: 'user', content: parts.join('\n\n') }
  ], { json: true });
  const data = parseJSON(content);
  if (!data) return { reply: content.trim(), assignments: [], images: [] };
  return normalizePlan(data, members);
}

async function summarize(cfg, ctx, opts = {}) {
  if (cfg && cfg.provider === 'gemini-web') {
    return geminiCommander.summarize(cfg, ctx, opts);
  }
  if (cfg && cfg.provider === 'agent') {
    const res = await askBridge({
      type: 'summarize',
      userName: ctx.userName,
      groupName: ctx.groupName,
      commanderName: cfg.name,
      history: ctx.history,
      results: ctx.results
    }, opts);
    if (res && res.cancelled) return '';
    return String((res && (res.reply || res.text)) || '').trim();
  }

  const { userName, groupName, history, results } = ctx;
  const text = results.map(r => `【${r.name}】\n${r.text}`).join('\n\n');
  return (await chat(cfg, [
    { role: 'system', content: `你是群聊「${groupName}」的${cfg.name}。成员已交付本轮结果，请向${userName}做简短汇总：要点、问题、下一步建议。不超过 200 字，口语化。` },
    { role: 'user', content: `【最近群消息】\n${history}\n\n【本轮交付】\n${text}` }
  ])).trim();
}

async function test(cfg) {
  if (cfg && cfg.provider === 'mcp') {
    const port = Number(process.env.MUSEPP_API_PORT || 17654);
    const res = await fetch(`http://127.0.0.1:${port}/api/state`);
    if (!res.ok) throw new Error(`本机 MCP API 返回 ${res.status}`);
    const data = await res.json();
    return `MCP 接口在线（127.0.0.1:${port}，${(data.groups || []).length} 个群，${(data.muses || []).length} 个 Muse 账号）`;
  }
  if (cfg && cfg.provider === 'gemini-web') {
    return geminiCommander.testConnection(cfg);
  }
  if (cfg && cfg.provider === 'agent') {
    const { onlineFile } = ensureBridgeDirs();
    try {
      const stat = fs.statSync(onlineFile);
      if (Date.now() - stat.mtimeMs < 15000) {
        return '已连接当前助手（总指挥在线，无需 API Key）';
      }
    } catch {}
    return '本地桥接已就绪（请通知助手开启监听）';
  }
  return chat(cfg, [{ role: 'user', content: '只回复两个字：在的' }]);
}

module.exports = { plan, summarize, test, isConfigured, clearPending };
