// 无需 Electron 的自检：语法检查 + 用模拟 Muse 跑一遍编排流程
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const files = ['src/main/main.js', 'src/main/paths.js', 'src/main/store.js', 'src/main/museProfile.js', 'src/main/museManager.js',
  'src/main/geminiCommander.js', 'src/main/localApi.js', 'src/mcp/server.js', 'src/main/commander.js',
  'src/main/orchestrator.js', 'src/main/knowledge.js', 'src/preload.js', 'src/renderer/app.js', 'scripts/bridge-wait.js'];
for (const f of files) execFileSync(process.execPath, ['--check', path.join(root, f)]);
console.log('✔ 语法检查通过');

const { Store } = require('../src/main/store');
const { Orchestrator } = require('../src/main/orchestrator');
const { retrieve } = require('../src/main/knowledge');
const { formatTokenCount, formatResetDate, isValidUsageInfo, parseUsageText, extractFromNetworkJson, extractFromNetworkText } = require('../src/main/museProfile');
const { parseGeminiCommanderOutput } = require('../src/main/geminiCommander');
const { startLocalApi } = require('../src/main/localApi');
const assert = require('assert');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musepp-'));
  const store = new Store(dir);
  const a = store.addMuse({ name: '大视频师', role: '拍摄' });
  const b = store.addMuse({ name: '剪辑师', role: '剪辑' });
  const c = store.addMuse({ name: '视频师', role: '名字是“大视频师”的后缀，用于测试最长匹配' });
  const g = store.addGroup({ name: '测试群', memberIds: [a.id, b.id, c.id] });
  store.addKnowledge(g.id, { title: '风格规范', content: '迈巴赫视频统一使用暖色调，节奏舒缓。' });

  const asked = [];
  const fakeMuses = {
    ask: async (id, prompt) => {
      const m = store.getMuse(id);
      asked.push({ name: m.name, prompt });
      if (m.name === '大视频师' && prompt.split('的消息 ——').pop().includes('开拍')) return { text: '素材拍好了。\n@剪辑师 请剪成 30 秒' };
      return { text: `${m.name}：收到` };
    }
  };
  const events = [];
  const orch = new Orchestrator(store, fakeMuses, (ch, p) => events.push(ch));

  // 1) @提及解析：最长名字优先
  const men = orch.parseMentions(g, '@大视频师 你好 @所有人');
  assert.deepStrictEqual(men.museIds, [a.id]);
  assert.ok(men.all);

  // 2) 直接 @ 成员 + 接力
  await orch.handleUserMessage(g.id, '@大视频师 开拍迈巴赫');
  assert.deepStrictEqual(asked.map(x => x.name), ['大视频师', '剪辑师']);
  assert.ok(asked[0].prompt.includes('暖色调'), 'Muse 提示词应包含知识库内容');
  console.log('✔ @ 指派与接力');

  // 3) 未配置总指挥（API 模式且无 Key）→ 广播
  Object.assign(store.data.settings.commander, { provider: 'api', apiKey: '', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
  asked.length = 0;
  await orch.handleUserMessage(g.id, '大家晚安');
  assert.strictEqual(asked.length, 3);
  console.log('✔ 广播兜底');

  // 4) 模拟 OpenAI 兼容接口，测试总指挥模式
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      const isPlan = body.includes('assignments');
      const content = isPlan
        ? JSON.stringify({ reply: '好的老大，分一下工。', assignments: [{ member: '大视频师', task: '拍外观' }, { member: '@剪辑师', task: '准备模板' }, { member: '不存在', task: 'x' }] })
        : '汇总：两位都已完成。';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  Object.assign(store.data.settings.commander, { provider: 'api', baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'fake' });
  asked.length = 0;
  await orch.handleUserMessage(g.id, '今天做迈巴赫宣传片');
  server.close();
  assert.deepStrictEqual(asked.map(x => x.name).sort(), ['剪辑师', '大视频师'].sort());
  const msgs = store.data.messages[g.id];
  assert.ok(msgs.some(m => m.senderType === 'commander' && m.text.includes('@大视频师 拍外观')));
  assert.ok(msgs.some(m => m.senderType === 'commander' && m.text.startsWith('汇总')));
  console.log('✔ 总指挥拆解、指派与汇总');

  // 5) 本地助手桥接模式（无需 API Key）
  const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'musepp-bridge-'));
  process.env.MUSEPP_BRIDGE_DIR = bridgeDir;
  Object.assign(store.data.settings.commander, { provider: 'agent', apiKey: '' });
  asked.length = 0;
  const pendingDir = path.join(bridgeDir, 'pending');
  const responsesDir = path.join(bridgeDir, 'responses');
  const watcher = setInterval(() => {
    if (!fs.existsSync(pendingDir)) return;
    for (const f of fs.readdirSync(pendingDir)) {
      if (!f.endsWith('.json')) continue;
      const resFile = path.join(responsesDir, f);
      if (fs.existsSync(resFile)) continue;
      const req = JSON.parse(fs.readFileSync(path.join(pendingDir, f), 'utf8'));
      const res = req.type === 'plan'
        ? { reply: '桥接收到，安排大视频师先上。', assignments: [{ member: '大视频师', task: '拍摄内饰特写' }] }
        : { reply: '桥接汇总完成。' };
      fs.writeFileSync(resFile, JSON.stringify(res), 'utf8');
    }
  }, 50);
  await orch.handleUserMessage(g.id, '拍一段内饰');
  clearInterval(watcher);
  assert.deepStrictEqual(asked.map(x => x.name), ['大视频师']);
  assert.ok(store.data.messages[g.id].some(m => m.senderType === 'commander' && m.text.includes('桥接收到')));
  assert.strictEqual(fs.readdirSync(pendingDir).length, 0, 'pending 目录应已清理');
  assert.strictEqual(fs.readdirSync(responsesDir).length, 0, 'responses 目录应已清理');
  fs.rmSync(bridgeDir, { recursive: true, force: true });
  delete process.env.MUSEPP_BRIDGE_DIR;
  console.log('✔ 本地助手桥接模式');

  // 6) Muse 头像与额度解析
  assert.strictEqual(formatTokenCount(970000000), '9.7 亿个词元');
  assert.strictEqual(formatTokenCount(50000), '5 万个词元');
  const uExtra = parseUsageText('额外 2% · 余 9.7 亿个词元');
  assert.strictEqual(uExtra.percent, 2);
  assert.strictEqual(uExtra.extra, true);
  assert.ok(uExtra.text.includes('9.7 亿个词元'));
  const uUsed = parseUsageText('已用 0% · +... 12月30日');
  assert.strictEqual(uUsed.percent, 0);
  assert.strictEqual(uUsed.resetText, '12月30日');
  const uEn = parseUsageText('12% used · 440M tokens left · Resets Dec 30');
  assert.strictEqual(uEn.percent, 12);
  assert.strictEqual(uEn.resetText, '12月30日');
  assert.ok(uEn.text.includes('4.4 亿个词元'));
  const net = extractFromNetworkJson({
    data: {
      viewer: {
        museAgent: {
          avatarUrl: 'https://cdn.example.com/muse/avatar.png',
          tokenUsage: { usedPercent: 2, remainingTokens: 970000000, extraTokens: 100000000, resetDate: '2026-12-30T00:00:00Z' }
        }
      }
    }
  });
  assert.strictEqual(net.avatarUrl, 'https://cdn.example.com/muse/avatar.png');
  assert.ok(net.usageInfo);
  assert.strictEqual(net.usageInfo.percent, 2);
  assert.strictEqual(net.usageInfo.extra, true);
  assert.ok(net.usageInfo.text.includes('9.7 亿个词元'));
  assert.ok(net.usageInfo.text.includes('12月30日'));
  // 两层真实 muse.ai 文案（含 \u00a0 不间断空格）
  const uTwoFull = parseUsageText('使用情况 免费版 周限额重置时间：12月28日 已使用 100% 额外的使用额度 从不过期 已使用 0%（剩余 309\u00a0亿个词元） 升级');
  assert.strictEqual(uTwoFull.extra, true);
  assert.strictEqual(uTwoFull.percent, 0);
  assert.strictEqual(uTwoFull.resetText, '12月28日');
  assert.strictEqual(uTwoFull.text, '额外 0% · 余 309 亿个词元');
  const uTwoPartial = parseUsageText('使用情况 免费版 周限额重置时间：12月30日 已使用 12% 额外的使用额度 从不过期 已使用 0%（剩余 309\u00a0亿个词元）');
  assert.strictEqual(uTwoPartial.extra, false);
  assert.strictEqual(uTwoPartial.percent, 12);
  assert.strictEqual(uTwoPartial.resetText, '12月30日');
  assert.strictEqual(uTwoPartial.text, '已用 12% · 余 309 亿个词元 · 12月30日');
  // 多行 NDJSON + for (;;); + 数字型 Unix 时间戳重置时间 + 两层 JSON 合并
  const ts20261228 = Math.floor(Date.UTC(2026, 11, 28, 8, 0, 0) / 1000);
  assert.strictEqual(formatResetDate(ts20261228), '12月28日');
  const ndjson = 'for (;;);\n' + JSON.stringify({ ok: true }) + '\n' + JSON.stringify({
    data: {
      weeklyQuota: { usedPercent: 100, resetTime: ts20261228 },
      extraUsage: { usedPercent: 0, remainingTokens: 30900000000 }
    }
  });
  const ndRes = extractFromNetworkText(ndjson);
  assert.ok(ndRes.usageInfo);
  assert.strictEqual(ndRes.usageInfo.extra, true);
  assert.strictEqual(ndRes.usageInfo.percent, 0);
  assert.strictEqual(ndRes.usageInfo.resetText, '12月28日');
  assert.strictEqual(ndRes.usageInfo.text, '额外 0% · 余 309 亿个词元');
  // 回归：设置弹窗未加载完时的原始菜单文本不得通过有效额度质量校验
  const junkUsage = parseUsageText('通用 Meta 账户 密码、安全、个人详情 使用情况 语言 外观 模式 主题颜色');
  assert.strictEqual(junkUsage.percent, null);
  assert.strictEqual(junkUsage.resetText, '');
  assert.ok(!/(?:\d+\s*%|词元|tokens?)/i.test(junkUsage.text), '菜单垃圾文本不得误判为有效额度');
  assert.strictEqual(isValidUsageInfo(junkUsage), false);
  // 回归：超范围/超长数字百分比（如时间戳、aspect_ratio、used_ratio）不得产出长数字%
  const badNetOnly = extractFromNetworkJson({ data: { quota: { usage_percent: 1798304449221, aspect_ratio: 16, used_ratio: 999999 } } });
  assert.strictEqual(badNetOnly.usageInfo, null, '非法大数百分比与非额度 ratio 不得识别为额度');
  const badNetPartial = extractFromNetworkJson({ data: { quota: { used_percent: 1000000, remaining_tokens: 30900000000 } } });
  assert.ok(badNetPartial.usageInfo);
  assert.strictEqual(badNetPartial.usageInfo.percent, null);
  assert.ok(!badNetPartial.usageInfo.text.includes('%'), '非法 percent 不得出现在显示文本中');
  assert.ok(badNetPartial.usageInfo.text.includes('余 309 亿个词元'));
  const badPctText = parseUsageText('已使用 123456789%');
  assert.strictEqual(badPctText.percent, null);
  assert.strictEqual(isValidUsageInfo(badPctText), false);
  console.log('✔ Muse 头像与额度解析');

  assert.ok(retrieve(store, g.id, '色调').includes('暖色调'));

  // 7) 启动重载时自动清理残留 pending / streaming 消息与脏额度文本
  const stuck = store.addMessage(g.id, { senderType: 'muse', senderId: a.id, senderName: a.name, text: '', status: 'pending' });
  const streaming = store.addMessage(g.id, { senderType: 'muse', senderId: a.id, senderName: a.name, text: '半截回复', status: 'streaming' });
  store.updateMuse(a.id, { usageText: '通用 Meta 账户 密码、安全、个人详情 使用情况 语言 外观 模式 主题颜色', usageInfo: { text: '通用 Meta 账户 密码、安全、个人详情 使用情况 语言 外观 模式 主题颜色', percent: null, resetText: '' } });
  store.flush();
  const reloaded = new Store(dir);
  const rStuck = reloaded.data.messages[g.id].find(m => m.id === stuck.id);
  const rStream = reloaded.data.messages[g.id].find(m => m.id === streaming.id);
  const rMuse = reloaded.getMuse(a.id);
  assert.strictEqual(rStuck.status, 'error');
  assert.ok(rStuck.text.includes('拉取最新回复'));
  assert.strictEqual(rStream.status, 'error');
  assert.strictEqual(rStream.text, '半截回复');
  assert.strictEqual(rMuse.usageText, '', '启动重载应自动清理无数字/单位的脏额度文本');
  assert.strictEqual(rMuse.usageInfo, null);
  console.log('✔ 启动清理残留 pending/streaming 与脏额度');

  // 8) 校验应用图标文件头
  const pngBuf = fs.readFileSync(path.join(root, 'assets', 'icon.png'));
  assert.deepStrictEqual(Array.from(pngBuf.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47], 'icon.png 魔数无效');
  const icoBuf = fs.readFileSync(path.join(root, 'assets', 'icon.ico'));
  assert.deepStrictEqual(Array.from(icoBuf.subarray(0, 4)), [0x00, 0x00, 0x01, 0x00], 'icon.ico 魔数无效');
  console.log('✔ 应用图标文件校验');

  // 9) Gemini 网页版输出解析（JSON 代码块、裸 JSON、自然 @ 指派、纯图片）
  const members = [{ name: '大视频师' }, { name: '剪辑师' }];
  const g1 = parseGeminiCommanderOutput('```json\n{"reply":"安排好了","assignments":[{"member":"大视频师","task":"拍全景"}]}\n```', members);
  assert.strictEqual(g1.reply, '安排好了');
  assert.deepStrictEqual(g1.assignments, [{ member: '大视频师', task: '拍全景' }]);
  const g2 = parseGeminiCommanderOutput('{"reply":"好的","assignments":[{"member":"@剪辑师","task":"加字幕"}]}', members);
  assert.deepStrictEqual(g2.assignments, [{ member: '剪辑师', task: '加字幕' }]);
  const g3 = parseGeminiCommanderOutput('已为你生成参考图：\n@大视频师 参考这张构图拍摄\n@剪辑师 配合暖色滤镜', members);
  assert.strictEqual(g3.assignments.length, 2);
  const g4 = parseGeminiCommanderOutput('', members);
  assert.strictEqual(g4.reply, '');
  assert.deepStrictEqual(g4.assignments, []);
  console.log('✔ Gemini 网页版输出解析');

  // 10) Local API + MCP Server stdio 往返校验（含 7 工具、ping、按群名调用、broadcast 与知识库写入）
  const apiServer = startLocalApi({ store, muses: { isBusy: () => false, ask: async () => ({ text: 'ok' }), pullLatestReply: async () => ({ text: 'pulled', source: 'anchor' }) }, orchestrator: orch, port: 0 });
  await new Promise(r => apiServer.once('listening', r));
  const apiPort = apiServer.address().port;
  asked.length = 0;
  const mcpRes = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'src', 'mcp', 'server.js')], {
      env: { ...process.env, MUSEPP_API_PORT: String(apiPort) }
    });
    let out = '';
    let err = '';
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'muse_get_workspace', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'muse_add_knowledge', arguments: { group: '测试群', title: 'MCP 规范', content: '测试资料' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'muse_commander_dispatch', arguments: { group: '测试群', reply: '全员集合', broadcast: true, task: '报到' } } }
    ];
    child.stdout.on('data', d => {
      out += d.toString();
      const lines = out.trim().split('\n').filter(Boolean);
      if (lines.length >= reqs.length) {
        child.kill();
        resolve(lines.map(l => JSON.parse(l)));
      }
    });
    child.stderr.on('data', d => err += d.toString());
    child.on('error', reject);
    child.on('exit', () => {
      const lines = out.trim().split('\n').filter(Boolean);
      if (lines.length >= reqs.length) resolve(lines.map(l => JSON.parse(l)));
      else reject(new Error('MCP 退出过早: ' + err + out));
    });
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\n');
  });
  apiServer.close();
  const byId = Object.fromEntries(mcpRes.map(x => [x.id, x]));
  assert.strictEqual(byId[1].result.serverInfo.name, 'muse-plus-plus');
  assert.strictEqual(byId[1].result.protocolVersion, '2025-03-26');
  assert.deepStrictEqual(byId[2].result, {});
  assert.strictEqual(byId[3].result.tools.length, 7);
  const ws = JSON.parse(byId[4].result.content[0].text);
  assert.strictEqual(ws.groups[0].name, '测试群');
  assert.ok(!byId[5].result.isError);
  const disp = JSON.parse(byId[6].result.content[0].text);
  assert.strictEqual(disp.dispatched.length, 3);
  assert.strictEqual(asked.length, 3);
  console.log('✔ Local API 与 MCP Server 端到端校验（7 工具）');

  // 11) 附件存储 + 跨成员附件接力 + 诚实附件声明 + remoteName/peerLinks + 防寒暄死循环
  const bufFile = store.addFileFromBuffer(g.id, '夜池粉花', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { mime: 'image/png' });
  assert.ok(bufFile.name.endsWith('.png'), '应按 MIME 自动补全扩展名');
  assert.ok(bufFile.isImage && fs.existsSync(bufFile.path));
  store.updateMuse(b.id, { remoteName: 'smile' });
  store.updateGroup(g.id, { peerLinks: [{ fromId: a.id, toId: b.id, updatedAt: Date.now() }] });
  const outGen = store.addFileFromBuffer(g.id, 'generated_frame.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), { mime: 'image/png' });
  const relayLog = [];
  const attOrch = new Orchestrator(store, {
    ask: async (id, prompt, opts = {}) => {
      const m = store.getMuse(id);
      relayLog.push({ name: m.name, prompt, attNames: (opts.attachments || []).map(x => x.name) });
      if (m.name === '大视频师') return { text: '原图好了。\n@剪辑师 请用这张图做视频', attachments: [outGen], images: [outGen] };
      if (m.name === '剪辑师') return { text: '收到原图，@大视频师' }; // 纯寒暄，不应再反弹回大视频师
      return { text: 'ok' };
    }
  }, () => {});
  await attOrch.handleUserMessage(g.id, '@大视频师 开始生成参考图', { attachments: [bufFile] });
  assert.deepStrictEqual(relayLog.map(x => x.name), ['大视频师', '剪辑师'], '寒暄句不应触发反向接力');
  assert.deepStrictEqual(relayLog[0].attNames, [bufFile.name], '首棒应收到用户上传的附件');
  assert.ok(relayLog[0].prompt.includes(bufFile.name) && relayLog[0].prompt.includes('已随本条消息上传'));
  assert.ok(relayLog[0].prompt.includes('Muse名：smile') && relayLog[0].prompt.includes('已建立Muse互联'));
  assert.deepStrictEqual(relayLog[1].attNames, [outGen.name], '接力棒应自动收到上一棒产出的附件');
  // 无附件时应显式写明防幻觉声明
  const noAttPrompt = attOrch.buildMusePrompt(store.getGroup(g.id), store.getMuse(b.id), '原图发你了', '大视频师', 'x', { attachments: [] });
  assert.ok(noAttPrompt.includes('未上传任何图片、视频或文件'));
  console.log('✔ 跨账号附件接力、防幻觉声明、remoteName 与互联标记');

  store.flush();
  console.log('✔ 全部自检通过');
})().catch(e => { console.error('✘', e); process.exit(1); });
