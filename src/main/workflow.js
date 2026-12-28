// 流程画布（Workflow Canvas）核心数据模型、模板、环路检测与规划/执行提示词编译
const crypto = require('crypto');

const WORKFLOW_MODES = ['规划', '生图', '生视频', '可写', '只读', '评审'];

const WORKFLOW_TEMPLATES = [
  {
    key: 'video-pipeline',
    name: '短视频协同流水线',
    desc: '规划 → 并行（首帧参考图 + 运镜提示词）→ 图生视频 → 验帧汇总',
    goal: '基于主题产出一条高质量 9:16 竖屏短视频（含参考图、运镜提示词、成片与验帧结论）。',
    nodes: [
      { key: 'n1', stage: 1, title: '1. 创意与分镜规划', mode: '规划', prompt: '拆解核心主题，输出风格定位、角色/服装一致性约束、分镜脚本与交付标准。', dependsOn: [] },
      { key: 'n2a', stage: 2, title: '2A. 首帧参考图生成', mode: '生图', prompt: '根据上游分镜规划直接生成清晰的首帧参考图原图，确保人物、服装与光影一致。', dependsOn: ['n1'] },
      { key: 'n2b', stage: 2, title: '2B. 运镜与视频提示词', mode: '可写', prompt: '结合上游分镜规划编写可直接用于图生视频的英文/中文动作、镜头与声音提示词（无字幕无说话）。', dependsOn: ['n1'] },
      { key: 'n3', stage: 3, title: '3. 图生视频制作', mode: '生视频', prompt: '以随附上传的首帧参考图为起始关键帧，严格按上游提示词生成 9:16 竖屏视频并输出成片。', dependsOn: ['n2a', 'n2b'] },
      { key: 'n4', stage: 4, title: '4. 验帧与质检汇总', mode: '评审', prompt: '检查上游产出的图片与视频成片在人物一致性、动作流畅度、画质与构图上的表现，给出验收结论与改进建议。', dependsOn: ['n3'] }
    ]
  },
  {
    key: 'dev-pipeline',
    name: '软件研发流水线',
    desc: '架构设计 → 并行（核心模块 + 交互/接口层）→ 集成代码审查',
    goal: '完成需求的技术方案设计、前后端并行实现与集成代码审查验收。',
    nodes: [
      { key: 'n1', stage: 1, title: '1. 架构与接口设计', mode: '只读', prompt: '分析项目需求，输出清晰的技术方案、目录结构与接口契约。', dependsOn: [] },
      { key: 'n2a', stage: 2, title: '2A. 核心模块实现', mode: '可写', prompt: '根据上游技术方案，实现核心业务逻辑与单元测试。', dependsOn: ['n1'] },
      { key: 'n2b', stage: 2, title: '2B. 交互/接口层实现', mode: '可写', prompt: '根据上游技术方案，实现前端页面或 API 路由层。', dependsOn: ['n1'] },
      { key: 'n3', stage: 3, title: '3. 集成代码审查', mode: '只读', prompt: '审查上下游所有变更，检查潜在 Bug、安全问题与接口一致性并给出验收结论。', dependsOn: ['n2a', 'n2b'] }
    ]
  },
  {
    key: 'research-pipeline',
    name: '多账号并行调研',
    desc: '选题拆解 → 并行（资料搜集 A + B）→ 汇总与决策建议',
    goal: '多维度并行搜集并交叉验证信息，输出结构化调研报告与行动建议。',
    nodes: [
      { key: 'n1', stage: 1, title: '1. 选题拆解', mode: '规划', prompt: '将调研目标拆解为两个互补的调研方向，明确关键问题、数据口径与输出格式。', dependsOn: [] },
      { key: 'n2a', stage: 2, title: '2A. 资料搜集 A', mode: '只读', prompt: '聚焦方向 A（市场/用户视角）搜集事实、案例与核心结论。', dependsOn: ['n1'] },
      { key: 'n2b', stage: 2, title: '2B. 资料搜集 B', mode: '只读', prompt: '聚焦方向 B（竞品/方案视角）搜集优缺点对比与风险点。', dependsOn: ['n1'] },
      { key: 'n3', stage: 3, title: '3. 汇总与决策建议', mode: '评审', prompt: '综合两路调研产出，剔除矛盾信息，给出可落地的结论与下一步优先级。', dependsOn: ['n2a', 'n2b'] }
    ]
  },
  {
    key: 'blank',
    name: '空白画布',
    desc: '从 1 个初始节点开始自由编排阶段与连线',
    goal: '',
    nodes: [
      { key: 'n1', stage: 1, title: '步骤 1', mode: '规划', prompt: '描述此步骤需要 Muse 完成的任务和期望产出。', dependsOn: [] }
    ]
  }
];

function uidNode() {
  return 'wf_' + crypto.randomBytes(5).toString('hex');
}

/** 按依赖关系计算拓扑层级与自动排版坐标（同步刷新 stage = level） */
function computeAutoLayout(nodes = []) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return list;
  const byId = new Map(list.map(n => [n.id, n]));
  const memo = new Map();
  const visiting = new Set();

  function getLevel(id) {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const n = byId.get(id);
    let level = 1;
    if (n) {
      const deps = (Array.isArray(n.dependsOn) ? n.dependsOn : []).filter(d => d !== id && byId.has(d));
      if (deps.length) {
        level = Math.max(...deps.map(getLevel)) + 1;
      } else if (Number.isFinite(Number(n.stage)) && Number(n.stage) >= 1) {
        level = Math.min(20, Math.max(1, Math.round(Number(n.stage))));
      }
    }
    visiting.delete(id);
    memo.set(id, level);
    return level;
  }

  const colMap = new Map();
  for (const n of list) {
    const lv = getLevel(n.id);
    n.stage = lv;
    if (!colMap.has(lv)) colMap.set(lv, []);
    colMap.get(lv).push(n);
  }

  const levels = Array.from(colMap.keys()).sort((a, b) => a - b);
  levels.forEach((lv, colIdx) => {
    const colNodes = colMap.get(lv);
    colNodes.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    colNodes.forEach((n, rowIdx) => {
      n.x = 40 + colIdx * 340;
      n.y = 36 + rowIdx * 296;
    });
  });
  return list;
}

/** 根据模板构建流程画布对象并轮询分配群内 Muse 成员 */
function buildTemplateWorkflow(templateKey, group, members = []) {
  const tpl = WORKFLOW_TEMPLATES.find(t => t.key === templateKey) || WORKFLOW_TEMPLATES[0];
  const memberIds = (Array.isArray(members) ? members : []).map(m => m.id).filter(Boolean);
  const keyToId = new Map();
  for (const n of tpl.nodes) keyToId.set(n.key, uidNode());

  const nodes = tpl.nodes.map((n, idx) => ({
    id: keyToId.get(n.key),
    stage: n.stage,
    order: idx,
    title: n.title,
    museId: memberIds.length ? memberIds[idx % memberIds.length] : '',
    mode: WORKFLOW_MODES.includes(n.mode) ? n.mode : '规划',
    prompt: n.prompt,
    dependsOn: (n.dependsOn || []).map(k => keyToId.get(k)).filter(Boolean),
    passAttachments: true,
    status: 'idle',
    outputText: '',
    outputImages: [],
    outputAttachments: [],
    error: ''
  }));

  computeAutoLayout(nodes);

  return {
    id: 'wfl_' + crypto.randomBytes(5).toString('hex'),
    groupId: group ? group.id : '',
    name: tpl.name,
    templateKey: tpl.key,
    goal: tpl.goal || '',
    plannerMuseId: memberIds[0] || '',
    status: 'idle',
    lastPlanText: '',
    lastPlanAt: 0,
    updatedAt: Date.now(),
    nodes
  };
}

/** DFS 环路检测：若存在依赖环返回 true */
function hasCycle(nodes = []) {
  const map = new Map();
  for (const n of nodes) map.set(n.id, Array.isArray(n.dependsOn) ? n.dependsOn : []);
  const state = new Map(); // 0=未访, 1=访问中, 2=已完成

  function dfs(id) {
    const st = state.get(id) || 0;
    if (st === 1) return true;
    if (st === 2) return false;
    state.set(id, 1);
    const deps = map.get(id) || [];
    for (const d of deps) {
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

/** 规范化画布数据：清洗非法字段、不存在的依赖与成环边 */
function normalizeWorkflow(wf, group, members = []) {
  const memberSet = new Set((Array.isArray(members) ? members : []).map(m => m.id));
  const rawNodes = Array.isArray(wf && wf.nodes) ? wf.nodes : [];
  const validStatus = new Set(['idle', 'running', 'done', 'error', 'skipped']);
  const validWfStatus = new Set(['idle', 'planning', 'running', 'paused', 'done', 'error']);

  const nodes = rawNodes.map((n, idx) => {
    const id = (n && n.id) ? String(n.id) : uidNode();
    const stage = Math.max(1, Math.min(20, Number(n && n.stage) || 1));
    const mode = WORKFLOW_MODES.includes(n && n.mode) ? n.mode : '规划';
    const museId = (n && n.museId && (!memberSet.size || memberSet.has(n.museId))) ? n.museId : ((members[0] && members[0].id) || '');
    const rawX = Number(n && n.x);
    const rawY = Number(n && n.y);
    const hasCoords = (n && n.x !== undefined && n.x !== null && n.x !== '' && Number.isFinite(rawX))
      && (n && n.y !== undefined && n.y !== null && n.y !== '' && Number.isFinite(rawY));
    return {
      id,
      stage,
      order: Number.isFinite(Number(n && n.order)) ? Number(n.order) : idx,
      x: hasCoords ? Math.max(16, Math.round(rawX)) : null,
      y: hasCoords ? Math.max(16, Math.round(rawY)) : null,
      title: String((n && n.title) || `步骤 ${idx + 1}`).trim().slice(0, 80),
      museId,
      mode,
      prompt: String((n && n.prompt) || '').slice(0, 4000),
      dependsOn: Array.isArray(n && n.dependsOn) ? Array.from(new Set(n.dependsOn.filter(Boolean).map(String))) : [],
      passAttachments: !(n && n.passAttachments === false),
      status: validStatus.has(n && n.status) ? n.status : 'idle',
      outputText: String((n && n.outputText) || ''),
      outputImages: Array.isArray(n && n.outputImages) ? n.outputImages : [],
      outputAttachments: Array.isArray(n && n.outputAttachments) ? n.outputAttachments : [],
      error: String((n && n.error) || '')
    };
  });

  // 移除自环和指向不存在节点的依赖
  const idSet = new Set(nodes.map(n => n.id));
  for (const n of nodes) {
    n.dependsOn = n.dependsOn.filter(d => d !== n.id && idSet.has(d));
  }

  // 若仍存在环路，按节点顺序逐步移除造成成环的边
  if (hasCycle(nodes)) {
    const kept = [];
    for (const n of nodes) {
      const candidateDeps = [...n.dependsOn];
      n.dependsOn = [];
      kept.push(n);
      for (const d of candidateDeps) {
        n.dependsOn.push(d);
        if (hasCycle(kept)) n.dependsOn.pop();
      }
    }
  }

  // 仅对缺少坐标的节点按拓扑自动布局补齐，保留用户自由拖拽后的 x/y 坐标
  if (nodes.some(n => n.x === null || n.y === null)) {
    const clonedForLayout = nodes.map(n => ({ ...n }));
    computeAutoLayout(clonedForLayout);
    const posById = new Map(clonedForLayout.map(n => [n.id, n]));
    for (const n of nodes) {
      if (n.x === null || n.y === null) {
        const auto = posById.get(n.id);
        n.x = auto ? auto.x : 40;
        n.y = auto ? auto.y : 36;
      }
    }
  }

  const plannerMuseId = (wf && wf.plannerMuseId && (!memberSet.size || memberSet.has(wf.plannerMuseId)))
    ? wf.plannerMuseId
    : ((members[0] && members[0].id) || '');

  return {
    id: (wf && wf.id) ? String(wf.id) : ('wfl_' + crypto.randomBytes(5).toString('hex')),
    groupId: (group && group.id) || (wf && wf.groupId) || '',
    name: String((wf && wf.name) || '自定义流程').trim().slice(0, 80) || '自定义流程',
    templateKey: String((wf && wf.templateKey) || 'custom'),
    goal: String((wf && wf.goal) || '').slice(0, 2000),
    plannerMuseId,
    status: validWfStatus.has(wf && wf.status) ? wf.status : 'idle',
    lastPlanText: String((wf && wf.lastPlanText) || ''),
    lastPlanAt: Number((wf && wf.lastPlanAt) || 0),
    updatedAt: Date.now(),
    nodes
  };
}

/** 将当前画布编译为发给规划 Muse 的蓝图优化提示词 */
function buildPlannerPrompt(wf, group, members = []) {
  const memberById = new Map((Array.isArray(members) ? members : []).map(m => [m.id, m]));
  const nodeById = new Map((wf.nodes || []).map(n => [n.id, n]));
  const stages = Array.from(new Set((wf.nodes || []).map(n => n.stage))).sort((a, b) => a - b);

  const memberLine = (members || []).map(m => m.name + (m.role ? `（${m.role}）` : '')).join('、') || '无';
  const stageBlocks = stages.map(st => {
    const list = wf.nodes.filter(n => n.stage === st);
    const items = list.map(n => {
      const m = memberById.get(n.museId);
      const deps = (n.dependsOn || []).map(id => nodeById.get(id)?.title).filter(Boolean);
      const depStr = deps.length ? `上游依赖：${deps.join('、')}` : '无上游依赖（起点）';
      return `- [id=${n.id}] ${n.title}（负责：${m ? m.name : '未分配'}｜模式：${n.mode}｜${depStr}）\n  当前任务：${n.prompt || '（未填写）'}`;
    }).join('\n');
    return `### STAGE ${st}\n${items}`;
  }).join('\n\n');

  return [
    `【Muse++ 流程画布规划请求】`,
    `群聊：「${group ? group.name : ''}」`,
    `画布名称：「${wf.name}」`,
    `可用成员：${memberLine}`,
    `整体目标：${wf.goal || '（请根据节点内容补全清晰的目标与交付标准）'}`,
    `当前流程蓝图：\n${stageBlocks}`,
    `请你作为本流程的总策划，完成以下规划：\n1. 用简洁中文评估当前 STAGE 编排、分工与依赖关系是否合理，指出可能漏掉的输入/输出衔接或附件传递点。\n2. 为每个节点给出更具体、可直接执行的任务提示词和验收标准。\n3. 在回复末尾附上一段标准 JSON 代码块（仅包含需要优化的节点；不要编造不存在的 id 或成员名），以便 Muse++ 自动回填到画布节点：\n\`\`\`json\n{"goal":"优化后的整体目标","nodes":[{"id":"节点id","title":"节点标题","member":"负责成员名","mode":"规划|生图|生视频|可写|只读|评审","prompt":"优化后的可执行任务提示词"}]}\n\`\`\``
  ].join('\n\n');
}

/** 从规划 Muse 的回复中解析 JSON 细化并回填到画布 */
function parsePlannerRefinement(replyText, wf, members = []) {
  const raw = String(replyText || '').trim();
  if (!raw) return { updatedWorkflow: wf, appliedCount: 0 };

  let parsed = null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));

  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && (typeof obj.goal === 'string' || Array.isArray(obj.nodes))) {
        parsed = obj;
        break;
      }
    } catch {}
  }
  if (!parsed) return { updatedWorkflow: wf, appliedCount: 0 };

  const memberByName = new Map((members || []).map(m => [m.name.trim(), m.id]));
  const cloned = JSON.parse(JSON.stringify(wf));
  let appliedCount = 0;

  if (typeof parsed.goal === 'string' && parsed.goal.trim()) {
    cloned.goal = parsed.goal.trim().slice(0, 2000);
  }

  if (Array.isArray(parsed.nodes)) {
    for (const patch of parsed.nodes) {
      if (!patch || typeof patch !== 'object') continue;
      const pid = patch.id ? String(patch.id).trim() : '';
      const ptitle = patch.title ? String(patch.title).trim() : '';
      const target = cloned.nodes.find(n => (pid && n.id === pid) || (ptitle && n.title === ptitle));
      if (!target) continue;
      let touched = false;
      if (typeof patch.title === 'string' && patch.title.trim() && patch.title.trim() !== target.title) {
        target.title = patch.title.trim().slice(0, 80);
        touched = true;
      }
      if (typeof patch.prompt === 'string' && patch.prompt.trim()) {
        target.prompt = patch.prompt.trim().slice(0, 4000);
        touched = true;
      }
      if (typeof patch.mode === 'string' && WORKFLOW_MODES.includes(patch.mode.trim())) {
        target.mode = patch.mode.trim();
        touched = true;
      }
      if (typeof patch.member === 'string') {
        const cleanName = patch.member.replace(/^@/, '').trim();
        if (memberByName.has(cleanName)) {
          target.museId = memberByName.get(cleanName);
          touched = true;
        }
      }
      if (touched) appliedCount++;
    }
  }

  cloned.updatedAt = Date.now();
  return { updatedWorkflow: cloned, appliedCount };
}

/** 编译单个节点的执行提示词（包含上游节点产出摘要与附件说明） */
function buildNodeExecutionPrompt(wf, node, upstreamNodes = [], members = []) {
  const memberById = new Map((members || []).map(m => [m.id, m]));
  const self = memberById.get(node.museId);
  const parts = [
    `【Muse++ 流程画布 · 「${wf.name}」】`,
    `STAGE ${node.stage} · 节点：「${node.title}」（模式：${node.mode}${self ? '｜负责人：' + self.name : ''}）`
  ];
  if (wf.goal) parts.push(`整体目标：${wf.goal}`);
  if (upstreamNodes.length) {
    const upText = upstreamNodes.map(u => {
      const m = memberById.get(u.museId);
      const t = String(u.outputText || '').trim();
      const snippet = t.length > 1600 ? t.slice(0, 1600) + '…' : (t || '（无文字产出）');
      const attCount = Array.isArray(u.outputAttachments) ? u.outputAttachments.length : 0;
      const attNote = attCount ? `\n（产出附件 ${attCount} 个：${u.outputAttachments.map(a => a.name).join('、')}）` : '';
      return `### 上游：${u.title}${m ? '（' + m.name + '）' : ''}\n${snippet}${attNote}`;
    }).join('\n\n');
    parts.push(`—— 上游节点产出 ——\n${upText}`);
  }
  parts.push(`—— 本节点任务 ——\n${node.prompt || '请按流程目标完成本步骤并输出清晰结果。'}`);
  parts.push('要求：请直接给出本节点的最终产出（如有图片/视频/文件请直接发出本体，不要用 @ 触发其他成员接力，下游节点会由流程画布自动调度）。');
  return parts.join('\n\n');
}

module.exports = {
  WORKFLOW_MODES,
  WORKFLOW_TEMPLATES,
  computeAutoLayout,
  buildTemplateWorkflow,
  hasCycle,
  normalizeWorkflow,
  buildPlannerPrompt,
  parsePlannerRefinement,
  buildNodeExecutionPrompt
};
