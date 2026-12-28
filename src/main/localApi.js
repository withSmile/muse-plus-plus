// 本地 HTTP 控制接口：仅供本机 Muse++ MCP Server 调用（127.0.0.1）
const http = require('http');
const fs = require('fs');
const path = require('path');
const { buildMigrationPack } = require('./migration');

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('无效的 JSON 请求体')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function resolveGroup(store, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  return store.getGroup(key) || store.data.groups.find(g => g.name === key) || null;
}

function resolveMuse(store, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  return store.getMuse(key) || store.data.muses.find(m => m.name === key) || null;
}

function startLocalApi({ store, muses, orchestrator, exportMobileMigration, port }) {
  const listenPort = port !== undefined ? Number(port) : Number(process.env.MUSEPP_API_PORT || 17654);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${listenPort}`);
      const p = url.pathname;

      // GET /api/state
      if (req.method === 'GET' && p === '/api/state') {
        return sendJson(res, 200, {
          userName: store.data.settings.userName,
          commander: {
            provider: store.data.settings.commander.provider,
            name: store.data.settings.commander.name
          },
          groups: store.data.groups.map(g => ({
            id: g.id,
            name: g.name,
            mode: g.mode,
            memberIds: g.memberIds,
            memberNames: g.memberIds.map(id => store.getMuse(id)?.name).filter(Boolean)
          })),
          muses: store.data.muses.map(m => ({
            id: m.id,
            name: m.name,
            remoteName: m.remoteName || '',
            role: m.role,
            url: m.url,
            usageText: m.usageText || '',
            busy: muses ? muses.isBusy(m.id) : false
          }))
        });
      }

      // GET /api/groups/:ref/context
      const ctxMatch = req.method === 'GET' && p.match(/^\/api\/groups\/([^/]+)\/context$/);
      if (ctxMatch) {
        const group = resolveGroup(store, decodeURIComponent(ctxMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const limit = Number(url.searchParams.get('limit') || 20);
        const messages = (store.data.messages[group.id] || []).slice(-Math.max(1, Math.min(100, limit)));
        return sendJson(res, 200, {
          group: {
            id: group.id,
            name: group.name,
            mode: group.mode,
            members: group.memberIds.map(id => {
              const m = store.getMuse(id);
              return m ? { id: m.id, name: m.name, role: m.role } : null;
            }).filter(Boolean)
          },
          messages,
          knowledge: store.data.knowledge[group.id] || [],
          files: (store.data.files[group.id] || []).map(f => ({ id: f.id, name: f.name, size: f.size }))
        });
      }

      // POST /api/settings/commander
      if (req.method === 'POST' && p === '/api/settings/commander') {
        const body = await readBody(req);
        const cmd = store.data.settings.commander;
        const allowed = ['provider', 'name', 'tag', 'baseURL', 'model', 'extraPrompt', 'autoSummary', 'geminiUrl'];
        for (const k of allowed) {
          if (body[k] !== undefined) cmd[k] = body[k];
        }
        store.flush();
        return sendJson(res, 200, { commander: cmd });
      }

      // GET /api/groups/:ref/workflow
      const wfGetMatch = req.method === 'GET' && p.match(/^\/api\/groups\/([^/]+)\/workflow$/);
      if (wfGetMatch) {
        const group = resolveGroup(store, decodeURIComponent(wfGetMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const workflow = orchestrator.getOrCreateWorkflow(group.id);
        return sendJson(res, 200, { workflow });
      }

      // POST /api/groups/:ref/workflow/run
      const wfRunMatch = req.method === 'POST' && p.match(/^\/api\/groups\/([^/]+)\/workflow\/run$/);
      if (wfRunMatch) {
        const group = resolveGroup(store, decodeURIComponent(wfRunMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const body = await readBody(req);
        if (body.wait === false) {
          orchestrator.runWorkflow(group.id).catch(() => {});
          return sendJson(res, 200, { ok: true, async: true });
        }
        const workflow = await orchestrator.runWorkflow(group.id);
        return sendJson(res, 200, { ok: true, workflow });
      }

      // POST /api/groups/:ref/dispatch
      const dispMatch = req.method === 'POST' && p.match(/^\/api\/groups\/([^/]+)\/dispatch$/);
      if (dispMatch) {
        const group = resolveGroup(store, decodeURIComponent(dispMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const body = await readBody(req);
        const result = await orchestrator.dispatchFromExternal(group.id, body);
        return sendJson(res, 200, result);
      }

      // POST /api/groups/:ref/knowledge
      const kbMatch = req.method === 'POST' && p.match(/^\/api\/groups\/([^/]+)\/knowledge$/);
      if (kbMatch) {
        const group = resolveGroup(store, decodeURIComponent(kbMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const body = await readBody(req);
        const item = store.addKnowledge(group.id, { title: body.title || '未命名资料', content: String(body.content || '') });
        return sendJson(res, 200, item);
      }

      // POST /api/groups/:ref/files
      const fileMatch = req.method === 'POST' && p.match(/^\/api\/groups\/([^/]+)\/files$/);
      if (fileMatch) {
        const group = resolveGroup(store, decodeURIComponent(fileMatch[1]));
        if (!group) return sendJson(res, 404, { error: '群不存在' });
        const body = await readBody(req);
        const filePath = String(body.filePath || body.path || '').trim();
        if (!filePath || !fs.existsSync(filePath)) return sendJson(res, 400, { error: '本地文件不存在: ' + filePath });
        const added = store.addFile(group.id, filePath);
        return sendJson(res, 200, added);
      }

      // POST /api/muses/:ref/ask
      const askMatch = req.method === 'POST' && p.match(/^\/api\/muses\/([^/]+)\/ask$/);
      if (askMatch) {
        const muse = resolveMuse(store, decodeURIComponent(askMatch[1]));
        if (!muse) return sendJson(res, 404, { error: 'Muse 成员不存在' });
        const body = await readBody(req);
        if (!body.prompt) return sendJson(res, 400, { error: '缺少 prompt 参数' });
        const r = await muses.ask(muse.id, String(body.prompt));
        return sendJson(res, 200, { member: muse.name, text: r.text, timeout: !!r.timeout });
      }

      // POST /api/muses/:ref/pull-reply
      const pullMatch = req.method === 'POST' && p.match(/^\/api\/muses\/([^/]+)\/pull-reply$/);
      if (pullMatch) {
        const muse = resolveMuse(store, decodeURIComponent(pullMatch[1]));
        if (!muse) return sendJson(res, 404, { error: 'Muse 成员不存在' });
        const body = await readBody(req);
        const r = await muses.pullLatestReply(muse.id, String(body.anchorText || ''));
        return sendJson(res, 200, { member: muse.name, text: (r && r.text) || '', source: (r && r.source) || 'none' });
      }

      // POST /api/muses/:ref/sync
      const syncMatch = req.method === 'POST' && p.match(/^\/api\/muses\/([^/]+)\/sync$/);
      if (syncMatch) {
        const muse = resolveMuse(store, decodeURIComponent(syncMatch[1]));
        if (!muse) return sendJson(res, 404, { error: 'Muse 成员不存在' });
        const body = await readBody(req);
        muses.ensureWindow(muse.id);
        const r = await muses.syncProfile(muse.id, { allowUiProbe: true, forceAvatar: !!body.forceAvatar });
        return sendJson(res, 200, { member: muse.name, ...r });
      }

      // POST /api/migration/export（仅返回统计，绝不回传敏感 Cookie 或 Token）
      if (req.method === 'POST' && p === '/api/migration/export') {
        const body = await readBody(req);
        const filePath = String(body.filePath || '').trim();
        if (!filePath) return sendJson(res, 400, { error: '缺少 filePath 参数' });
        const includeSessions = body.includeSessions !== false;
        const includeMessages = !!body.includeMessages;
        if (typeof exportMobileMigration === 'function') {
          const stats = await exportMobileMigration({ filePath, includeSessions, includeMessages });
          return sendJson(res, 200, stats);
        }
        const pack = buildMigrationPack({ storeData: store.data, sessions: {}, includeSessions: false, includeMessages });
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const content = JSON.stringify(pack, null, 2);
        fs.writeFileSync(filePath, content, 'utf8');
        return sendJson(res, 200, {
          ok: true,
          filePath,
          museCount: pack.muses.length,
          groupCount: pack.groups.length,
          cookieCount: 0,
          lsAccountCount: 0,
          sizeBytes: Buffer.byteLength(content, 'utf8')
        });
      }

      sendJson(res, 404, { error: '接口不存在' });
    } catch (e) {
      sendJson(res, 500, { error: e.message || String(e) });
    }
  });

  server.on('error', err => {
    if (err && err.code === 'EADDRINUSE') return;
  });

  server.listen(listenPort, '127.0.0.1');
  return server;
}

module.exports = { startLocalApi };
