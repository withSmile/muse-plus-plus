// 群聊编排：老大 → 总指挥拆解 → @ 指派给各 Muse → Muse 之间 @ 接力 / @总指挥 回报
const commander = require('./commander');
const { retrieve } = require('./knowledge');

const ALL_WORDS = ['所有人', '全体', 'all'];
const COMMANDER_ALIASES = ['总指挥'];

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

class Orchestrator {
  constructor(store, museManager, emit) {
    this.store = store;
    this.muses = museManager;
    this.emit = emit;
    this.rounds = new Map(); // groupId -> 当前轮次号（停止时递增，让后续任务作废）
  }

  // ---------- 工具 ----------
  _settings() { return this.store.data.settings; }
  _cmd() { return this._settings().commander; }
  _members(group) { return group.memberIds.map(id => this.store.getMuse(id)).filter(Boolean); }

  _post(groupId, msg) {
    const m = this.store.addMessage(groupId, msg);
    this.emit('message:new', m);
    return m;
  }

  _update(groupId, id, patch) {
    const m = this.store.updateMessage(groupId, id, patch);
    if (m) this.emit('message:update', m);
    return m;
  }

  _system(groupId, text) { return this._post(groupId, { senderType: 'system', senderName: '系统', text }); }

  /** 解析文本中的 @提及 */
  parseMentions(group, text) {
    const members = this._members(group).sort((a, b) => b.name.length - a.name.length);
    const cmdNames = [this._cmd().name, ...COMMANDER_ALIASES];
    const res = { all: false, commander: false, museIds: [] };
    let rest = text;
    for (const w of ALL_WORDS) if (new RegExp('@' + escapeRe(w) + '(?![\\w\\u4e00-\\u9fff])', 'i').test(rest)) res.all = true;
    for (const n of cmdNames.sort((a, b) => b.length - a.length)) {
      const re = new RegExp('@' + escapeRe(n), 'g');
      if (re.test(rest)) { res.commander = true; rest = rest.replace(re, ' '); }
    }
    for (const m of members) {
      const re = new RegExp('@' + escapeRe(m.name), 'g');
      if (re.test(rest)) { res.museIds.push(m.id); rest = rest.replace(re, ' '); }
    }
    return res;
  }

  _history(groupId, { excludeId, limit } = {}) {
    const n = limit || this._settings().contextMessages;
    const list = (this.store.data.messages[groupId] || [])
      .filter(m => m.id !== excludeId && m.status !== 'pending' && m.senderType !== 'system' && m.text);
    return list.slice(-n).map(m => `[${m.senderName}] ${m.text.length > 800 ? m.text.slice(0, 800) + '…' : m.text}`).join('\n');
  }

  _round(groupId) { return this.rounds.get(groupId) || 0; }

  stop(groupId) {
    this.rounds.set(groupId, this._round(groupId) + 1);
    this._system(groupId, '已停止本轮调度（已发出的 Muse 网页请求可能仍在生成）。');
  }

  // ---------- 入口：老大发消息 ----------
  async handleUserMessage(groupId, text) {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error('群不存在');
    const userName = this._settings().userName;
    const mention = this.parseMentions(group, text);
    const userMsg = this._post(groupId, { senderType: 'user', senderName: userName, text, mentions: mention.museIds });
    const round = this._round(groupId);
    const members = this._members(group);

    try {
      const useCommander = commander.isConfigured(this._cmd()) && group.mode !== 'broadcast';
      if (!members.length && (!useCommander || mention.all)) {
        return this._system(groupId, '群里还没有 Muse 成员，点击右上角“···”添加成员。');
      }

      if (mention.all) {
        await Promise.all(members.map(m => this.dispatch(groupId, m.id, text, userName, 0, round, userMsg.id)));
      } else if (mention.museIds.length && !mention.commander) {
        await Promise.all(mention.museIds.map(id => this.dispatch(groupId, id, text, userName, 0, round, userMsg.id)));
      } else if (useCommander) {
        if (this._cmd().provider === 'mcp') {
          this._system(groupId, '已记录到群聊，可在本地 Gemini 终端通过 MCP 读取并调度；或直接 @成员 / @所有人 派活。');
        } else {
          await this.commanderTurn(groupId, text, userName, 0, round);
        }
      } else {
        if (group.mode !== 'broadcast') this._system(groupId, '总指挥未配置 API，已改为广播给所有成员。可在“设置”中配置总指挥。');
        await Promise.all(members.map(m => this.dispatch(groupId, m.id, text, userName, 0, round, userMsg.id)));
      }
    } catch (e) {
      this._system(groupId, '调度出错：' + e.message);
    }
  }

  // ---------- 总指挥发言并指派 ----------
  async commanderTurn(groupId, input, fromName, hop, round) {
    const group = this.store.getGroup(groupId);
    const cfg = this._cmd();
    const s = this._settings();
    const pending = this._post(groupId, { senderType: 'commander', senderName: cfg.name, text: '', status: 'pending' });
    let planRes;
    try {
      planRes = await commander.plan(cfg, {
        userName: s.userName,
        groupName: group.name,
        members: this._members(group),
        history: this._history(groupId, { excludeId: pending.id }),
        knowledge: retrieve(this.store, groupId, input),
        files: this.store.data.files[groupId] || [],
        input, fromName
      }, { isCancelled: () => this._round(groupId) !== round });
    } catch (e) {
      this._update(groupId, pending.id, { status: 'error', text: '总指挥出错：' + e.message });
      return;
    }
    if ((planRes && planRes.cancelled) || this._round(groupId) !== round) {
      return this._update(groupId, pending.id, { status: 'done', text: '（已停止）' });
    }

    const nameToId = new Map(this._members(group).map(m => [m.name, m.id]));
    const lines = [planRes.reply];
    for (const a of planRes.assignments) lines.push(`@${a.member} ${a.task}`);
    const images = Array.isArray(planRes.images) ? planRes.images : [];
    const displayText = lines.filter(Boolean).join('\n\n') || (images.length ? '' : '收到。');
    this._update(groupId, pending.id, {
      status: 'done',
      text: displayText,
      images,
      mentions: planRes.assignments.map(a => nameToId.get(a.member))
    });

    if (!planRes.assignments.length) return;
    const results = await Promise.all(planRes.assignments.map(a =>
      this.dispatch(groupId, nameToId.get(a.member), a.task, cfg.name, hop + 1, round, pending.id)));

    const done = results.filter(Boolean);
    if (cfg.autoSummary !== false && done.length > 1 && this._round(groupId) === round) {
      const sum = this._post(groupId, { senderType: 'commander', senderName: cfg.name, text: '', status: 'pending' });
      try {
        const text = await commander.summarize(cfg, {
          userName: s.userName, groupName: group.name,
          history: this._history(groupId, { excludeId: sum.id, limit: 6 }), results: done
        }, { isCancelled: () => this._round(groupId) !== round });
        if (this._round(groupId) !== round) {
          this._update(groupId, sum.id, { status: 'done', text: '（已停止）' });
        } else {
          this._update(groupId, sum.id, { status: 'done', text: text || '（已汇总）' });
        }
      } catch (e) {
        this._update(groupId, sum.id, { status: 'error', text: '汇总失败：' + e.message });
      }
    }
  }

  // ---------- 外部总指挥（MCP / 本地控制 API）直接发言并派发任务 ----------
  async dispatchFromExternal(groupId, { reply = '', assignments = [], broadcast = false, task = '', images = [], waitForReplies = true } = {}) {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error('群不存在');
    const cfg = this._cmd();
    const members = this._members(group);
    const nameToId = new Map(members.map(m => [m.name, m.id]));

    let valid = [];
    if (broadcast) {
      const bTask = String(task || reply || '').trim();
      if (bTask) valid = members.map(m => ({ member: m.name, task: bTask }));
    } else {
      const seen = new Set();
      for (const a of (Array.isArray(assignments) ? assignments : [])) {
        const memberRaw = String((a && a.member) || '').replace(/^@/, '').trim();
        const aTask = String((a && a.task) || '').trim();
        if (!aTask) continue;
        if (ALL_WORDS.includes(memberRaw.toLowerCase())) {
          for (const m of members) {
            if (!seen.has(m.name)) { seen.add(m.name); valid.push({ member: m.name, task: aTask }); }
          }
        } else if (nameToId.has(memberRaw) && !seen.has(memberRaw)) {
          seen.add(memberRaw);
          valid.push({ member: memberRaw, task: aTask });
        }
      }
    }

    const { pathToFileURL } = require('url');
    const normImages = (Array.isArray(images) ? images : []).map(img => {
      if (typeof img === 'string') return { path: img, url: pathToFileURL(img).href, name: require('path').basename(img) };
      if (img && img.path) return { path: img.path, url: img.url || pathToFileURL(img.path).href, name: img.name || require('path').basename(img.path) };
      return null;
    }).filter(Boolean);

    const lines = [];
    if (reply && String(reply).trim()) lines.push(String(reply).trim());
    if (broadcast && valid.length) lines.push(`@所有人 ${String(task || reply || '').trim()}`);
    else for (const a of valid) lines.push(`@${a.member} ${a.task}`);
    const msg = this._post(groupId, {
      senderType: 'commander',
      senderName: cfg.name || '总指挥Gemini',
      text: lines.join('\n\n') || (normImages.length ? '' : '收到。'),
      images: normImages,
      status: 'done',
      mentions: valid.map(a => nameToId.get(a.member))
    });

    if (!valid.length) return { messageId: msg.id, dispatched: [], results: [] };
    const round = this._round(groupId);
    const jobPromise = Promise.all(valid.map(a =>
      this.dispatch(groupId, nameToId.get(a.member), a.task, cfg.name || '总指挥Gemini', 1, round, msg.id)));

    if (!waitForReplies) {
      jobPromise.catch(() => {});
      return { messageId: msg.id, dispatched: valid.map(v => v.member), async: true, results: [] };
    }
    const results = await jobPromise;
    return { messageId: msg.id, dispatched: valid.map(v => v.member), results: results.filter(Boolean) };
  }

  // ---------- 把任务发给某个 Muse，并处理它回复里的 @接力 ----------
  async dispatch(groupId, museId, task, fromName, hop, round, replyToId) {
    const s = this._settings();
    const group = this.store.getGroup(groupId);
    const muse = this.store.getMuse(museId);
    if (!group || !muse || this._round(groupId) !== round) return null;
    if (hop > s.maxRelayHops) {
      this._system(groupId, `接力次数超过上限（${s.maxRelayHops}），已停止向「${muse.name}」继续转发。`);
      return null;
    }

    const msg = this._post(groupId, { senderType: 'muse', senderId: muse.id, senderName: muse.name, text: '', status: 'pending', replyTo: replyToId });
    const prompt = this.buildMusePrompt(group, muse, task, fromName, msg.id);
    let reply;
    try {
      const r = await this.muses.ask(museId, prompt, {
        onProgress: t => this._update(groupId, msg.id, { status: 'streaming', text: t })
      });
      reply = r.text;
      this._update(groupId, msg.id, { status: r.timeout ? 'timeout' : 'done', text: reply });
    } catch (e) {
      this._update(groupId, msg.id, { status: 'error', text: `「${muse.name}」出错：${e.message}` });
      return null;
    }
    if (this._round(groupId) !== round) return { name: muse.name, text: reply };

    // 处理接力
    const mention = this.parseMentions(group, reply);
    const targets = mention.museIds.filter(id => id !== museId);
    if (targets.length) this._update(groupId, msg.id, { mentions: targets });
    const relays = targets.map(id => this.dispatch(groupId, id, reply, muse.name, hop + 1, round, msg.id));
    if (mention.commander && commander.isConfigured(this._cmd())) {
      relays.push(this.commanderTurn(groupId, reply, muse.name, hop + 1, round));
    }
    await Promise.all(relays);
    return { name: muse.name, text: reply };
  }

  buildMusePrompt(group, muse, task, fromName, excludeId) {
    const s = this._settings();
    const others = this._members(group).filter(m => m.id !== muse.id)
      .map(m => `${m.name}${m.role ? '（' + m.role + '）' : ''}`).join('、');
    const parts = [
      `【Muse++ 群聊「${group.name}」】`,
      `你是群成员「${muse.name}」。${muse.role ? '你的职责：' + muse.role : ''}`,
      `群里还有：${others || '无'}；${this._cmd().name} 负责统筹调度；${s.userName} 是用户（老大）。`
    ];
    const hist = this._history(group.id, { excludeId, limit: Math.min(12, s.contextMessages) });
    if (hist) parts.push('—— 最近群消息 ——\n' + hist);
    const kb = retrieve(this.store, group.id, task, 2000);
    if (kb) parts.push('—— 群知识库参考 ——\n' + kb);
    const files = this.store.data.files[group.id] || [];
    if (files.length) parts.push('—— 群文件 ——\n' + files.map(f => '- ' + f.name).join('\n'));
    parts.push(`—— 来自 ${fromName} 的消息 ——\n${task}`);
    parts.push(`请直接给出你在群里的回复（会原样转发到群里，不要复述以上说明）。如需其他成员接力，另起一行写“@成员名 具体要求”；需要总指挥决策写“@总指挥”。`);
    return parts.join('\n\n');
  }
}

module.exports = { Orchestrator };
