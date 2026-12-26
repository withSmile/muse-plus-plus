// 群聊编排：老大 → 总指挥拆解 → @ 指派给各 Muse → Muse 之间 @ 接力 / @总指挥 回报
const path = require('path');
const { pathToFileURL } = require('url');
const commander = require('./commander');
const { retrieve } = require('./knowledge');
const { guessMime } = require('./store');

const ALL_WORDS = ['所有人', '全体', 'all'];
const COMMANDER_ALIASES = ['总指挥'];

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function normalizeAttachmentList(list = []) {
  const out = [];
  const seen = new Set();
  for (const a of (Array.isArray(list) ? list : [])) {
    if (!a) continue;
    const p = typeof a === 'string' ? a : a.path;
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const name = (typeof a === 'object' && a.name) || path.basename(p);
    const mime = (typeof a === 'object' && a.mime) || guessMime(name);
    out.push({
      id: (typeof a === 'object' && a.id) || '',
      name,
      path: p,
      url: (typeof a === 'object' && a.url) || pathToFileURL(p).href,
      size: (typeof a === 'object' && a.size) || 0,
      mime,
      isImage: (typeof a === 'object' && typeof a.isImage === 'boolean') ? a.isImage : mime.startsWith('image/'),
      isVideo: (typeof a === 'object' && typeof a.isVideo === 'boolean') ? a.isVideo : mime.startsWith('video/')
    });
  }
  return out;
}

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

  /** 成员自动接力专用 @ 解析：优先匹配行首/独立指令，避免纯寒暄句误触发死循环 */
  parseRelayMentions(group, text) {
    const raw = String(text || '');
    const members = this._members(group).sort((a, b) => b.name.length - a.name.length);
    const cmdNames = [this._cmd().name, ...COMMANDER_ALIASES].filter(Boolean).sort((a, b) => b.length - a.length);
    const res = { all: false, commander: false, museIds: [] };
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const isAckOnly = s => /^(?:好的?|收到(?:原图|图片|文件|视频|附件|消息)?|明白|了解|谢谢|辛苦了|晚安|没问题|ok)[，,。！!.\s]*(?:@[a-zA-Z0-9_\u4e00-\u9fff]+[\s，,。！!.]*)+$/i.test(s);

    for (const line of lines) {
      if (isAckOnly(line)) continue;
      // 仅匹配行首或标点分句后的 @提及，降低正文顺带提到别人名字造成的空转
      let rest = line;
      for (const n of cmdNames) {
        const re = new RegExp('(?:^|[\\s，,。；;：:！!])@' + escapeRe(n), 'g');
        if (re.test(rest)) { res.commander = true; rest = rest.replace(re, ' '); }
      }
      for (const m of members) {
        const re = new RegExp('(?:^|[\\s，,。；;：:！!])@' + escapeRe(m.name), 'g');
        if (re.test(rest) && !res.museIds.includes(m.id)) {
          res.museIds.push(m.id);
          rest = rest.replace(re, ' ');
        }
      }
    }
    return res;
  }

  _isPeerLinked(group, idA, idB) {
    const links = Array.isArray(group && group.peerLinks) ? group.peerLinks : [];
    return links.some(l => l && ((l.fromId === idA && l.toId === idB) || (l.fromId === idB && l.toId === idA)));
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
  async handleUserMessage(groupId, text, { attachments = [] } = {}) {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error('群不存在');
    const userName = this._settings().userName;
    const normAtts = normalizeAttachmentList(attachments);
    const images = normAtts.filter(a => a.isImage);
    const nonImgAtts = normAtts.filter(a => !a.isImage);
    const mention = this.parseMentions(group, text);
    const userMsg = this._post(groupId, {
      senderType: 'user',
      senderName: userName,
      text: text || '',
      images,
      attachments: nonImgAtts,
      mentions: mention.museIds
    });
    const round = this._round(groupId);
    const members = this._members(group);

    try {
      const useCommander = commander.isConfigured(this._cmd()) && group.mode !== 'broadcast';
      if (!members.length && (!useCommander || mention.all)) {
        return this._system(groupId, '群里还没有 Muse 成员，点击右上角“···”添加成员。');
      }

      if (mention.all) {
        await Promise.all(members.map(m => this.dispatch(groupId, m.id, text, userName, 0, round, userMsg.id, { attachments: normAtts })));
      } else if (mention.museIds.length && !mention.commander) {
        await Promise.all(mention.museIds.map(id => this.dispatch(groupId, id, text, userName, 0, round, userMsg.id, { attachments: normAtts })));
      } else if (useCommander) {
        if (this._cmd().provider === 'mcp') {
          this._system(groupId, '已记录到群聊，可在本地 Gemini 终端通过 MCP 读取并调度；或直接 @成员 / @所有人 派活。');
        } else {
          await this.commanderTurn(groupId, text, userName, 0, round);
        }
      } else {
        if (group.mode !== 'broadcast') this._system(groupId, '总指挥未配置 API，已改为广播给所有成员。可在“设置”中配置总指挥。');
        await Promise.all(members.map(m => this.dispatch(groupId, m.id, text, userName, 0, round, userMsg.id, { attachments: normAtts })));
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
  async dispatchFromExternal(groupId, { reply = '', assignments = [], broadcast = false, task = '', images = [], attachments = [], waitForReplies = true } = {}) {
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

    const normImages = normalizeAttachmentList(images).filter(a => a.isImage);
    const normAtts = normalizeAttachmentList([...(Array.isArray(images) ? images : []), ...(Array.isArray(attachments) ? attachments : [])]);
    const nonImgAtts = normAtts.filter(a => !a.isImage);

    const lines = [];
    if (reply && String(reply).trim()) lines.push(String(reply).trim());
    if (broadcast && valid.length) lines.push(`@所有人 ${String(task || reply || '').trim()}`);
    else for (const a of valid) lines.push(`@${a.member} ${a.task}`);
    const msg = this._post(groupId, {
      senderType: 'commander',
      senderName: cfg.name || '总指挥Gemini',
      text: lines.join('\n\n') || (normAtts.length ? '' : '收到。'),
      images: normImages,
      attachments: nonImgAtts,
      status: 'done',
      mentions: valid.map(a => nameToId.get(a.member))
    });

    if (!valid.length) return { messageId: msg.id, dispatched: [], results: [] };
    const round = this._round(groupId);
    const jobPromise = Promise.all(valid.map(a =>
      this.dispatch(groupId, nameToId.get(a.member), a.task, cfg.name || '总指挥Gemini', 1, round, msg.id, { attachments: normAtts })));

    if (!waitForReplies) {
      jobPromise.catch(() => {});
      return { messageId: msg.id, dispatched: valid.map(v => v.member), async: true, results: [] };
    }
    const results = await jobPromise;
    return { messageId: msg.id, dispatched: valid.map(v => v.member), results: results.filter(Boolean) };
  }

  // ---------- 把任务发给某个 Muse，并处理附件同步与 @接力 ----------
  async dispatch(groupId, museId, task, fromName, hop, round, replyToId, { attachments = [] } = {}) {
    const s = this._settings();
    const group = this.store.getGroup(groupId);
    const muse = this.store.getMuse(museId);
    if (!group || !muse || this._round(groupId) !== round) return null;
    if (hop > s.maxRelayHops) {
      this._system(groupId, `接力次数超过上限（${s.maxRelayHops}），已停止向「${muse.name}」继续转发。`);
      return null;
    }

    const inboundAtts = normalizeAttachmentList(attachments);
    const msg = this._post(groupId, { senderType: 'muse', senderId: muse.id, senderName: muse.name, text: '', status: 'pending', replyTo: replyToId });
    const prompt = this.buildMusePrompt(group, muse, task, fromName, msg.id, { attachments: inboundAtts });
    let reply = '';
    let outImages = [];
    let outAtts = [];
    try {
      const r = await this.muses.ask(museId, prompt, {
        groupId,
        attachments: inboundAtts,
        onProgress: t => this._update(groupId, msg.id, { status: 'streaming', text: t })
      });
      reply = (r && r.text) || '';
      outImages = Array.isArray(r && r.images) ? r.images : [];
      outAtts = Array.isArray(r && r.attachments) ? r.attachments : [];
      const nonImgOut = outAtts.filter(a => !a.isImage);
      this._update(groupId, msg.id, {
        status: (r && r.timeout) ? 'timeout' : 'done',
        text: reply,
        images: outImages,
        attachments: nonImgOut
      });
    } catch (e) {
      this._update(groupId, msg.id, { status: 'error', text: `「${muse.name}」出错：${e.message}` });
      return null;
    }
    if (this._round(groupId) !== round) return { name: muse.name, text: reply, attachments: outAtts };

    // 处理接力：优先携带本条回复新产出的附件；否则若文本在转交原图/原文件则透传入站附件
    const mention = this.parseRelayMentions(group, reply);
    const targets = mention.museIds.filter(id => id !== museId);
    if (targets.length) this._update(groupId, msg.id, { mentions: targets });
    const relayAtts = outAtts.length
      ? outAtts
      : (inboundAtts.length && /(?:原图|附件|这张图|视频|文件|参考图|image|file|video)/i.test(reply) ? inboundAtts : []);
    const relays = targets.map(id => this.dispatch(groupId, id, reply, muse.name, hop + 1, round, msg.id, { attachments: relayAtts }));
    if (mention.commander && commander.isConfigured(this._cmd())) {
      relays.push(this.commanderTurn(groupId, reply, muse.name, hop + 1, round));
    }
    await Promise.all(relays);
    return { name: muse.name, text: reply, attachments: outAtts };
  }

  buildMusePrompt(group, muse, task, fromName, excludeId, { attachments = [] } = {}) {
    const s = this._settings();
    const others = this._members(group).filter(m => m.id !== muse.id).map(m => {
      const tags = [];
      if (m.role) tags.push(m.role);
      if (m.remoteName && m.remoteName !== m.name) tags.push(`Muse名：${m.remoteName}`);
      if (this._isPeerLinked(group, muse.id, m.id)) tags.push('已建立Muse互联');
      return `${m.name}${tags.length ? '（' + tags.join('，') + '）' : ''}`;
    }).join('、');
    const selfAlias = muse.remoteName && muse.remoteName !== muse.name ? `（你在 Muse 里的显示名是「${muse.remoteName}」）` : '';
    const parts = [
      `【Muse++ 群聊「${group.name}」】`,
      `你是群成员「${muse.name}」${selfAlias}。${muse.role ? '你的职责：' + muse.role : ''}`,
      `群里还有：${others || '无'}；${this._cmd().name} 负责统筹调度；${s.userName} 是用户（老大）。`
    ];
    const hist = this._history(group.id, { excludeId, limit: Math.min(12, s.contextMessages) });
    if (hist) parts.push('—— 最近群消息 ——\n' + hist);
    const kb = retrieve(this.store, group.id, task, 2000);
    if (kb) parts.push('—— 群知识库参考 ——\n' + kb);
    const files = this.store.data.files[group.id] || [];
    if (files.length) parts.push('—— 群文件目录（仅文件名清单，除非下方标明已上传） ——\n' + files.slice(-15).map(f => '- ' + f.name).join('\n'));
    const normAtts = normalizeAttachmentList(attachments);
    if (normAtts.length) {
      parts.push('—— 本条消息随附上传的文件 ——\n' + normAtts.map(a => '- ' + a.name).join('\n') + '\n以上文件已随本条消息上传到你的对话输入框，请直接基于它们处理。');
    } else {
      parts.push('—— 本条消息随附上传的文件 ——\n无（本条消息未上传任何图片、视频或文件；如果对方文字中声称“发原图/发文件了”，说明附件并未送达，请直接说明缺文件，不要先回答“已收到”）。');
    }
    parts.push(`—— 来自 ${fromName} 的消息 ——\n${task}`);
    parts.push(`回复与接力约定：\n1. 直接给出你在群里的回复（不要复述以上说明）。\n2. 阶段性确认或“正在生成中”时不要 @ 其他成员；等成品（图片/视频/最终结论）产出后再另起一行写“@成员名 具体要求”；需要总指挥决策写“@总指挥”。\n3. 需要把图片或文件交给其他成员时，直接在回复中发出文件本体，Muse++ 会自动同步到群聊并上传给被 @ 的成员。`);
    return parts.join('\n\n');
  }
}

module.exports = { Orchestrator };
