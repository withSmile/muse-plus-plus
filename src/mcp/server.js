#!/usr/bin/env node
// Muse++ MCP Server（stdio JSON-RPC 2.0，零外部依赖）
// 供本地 Gemini 终端或其他 MCP 客户端作为总指挥调度 Muse++ 群聊与各 Muse 账号
const readline = require('readline');

const API_BASE = process.env.MUSEPP_API_URL || `http://127.0.0.1:${process.env.MUSEPP_API_PORT || 17654}`;

const TOOLS = [
  {
    name: 'muse_get_workspace',
    description: '获取 Muse++ 当前所有的群聊列表、6 个或其他已添加的 Muse 账号成员与总指挥状态',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'muse_get_group_context',
    description: '读取指定群聊的成员职责、最近聊天记录、知识库资料与群文件列表（group 支持传群 ID 或群名称，如“家族群”）',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群聊 ID 或群名称' },
        groupId: { type: 'string', description: '兼容字段：群聊 ID 或群名称' },
        limit: { type: 'number', description: '返回最近消息条数，默认 20' }
      }
    }
  },
  {
    name: 'muse_commander_dispatch',
    description: '以总指挥身份向指定群聊发言、附带本地图片，并按 @成员列表或广播模式派发任务给 Muse 成员',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '目标群聊 ID 或群名称' },
        groupId: { type: 'string', description: '兼容字段：目标群聊 ID 或群名称' },
        reply: { type: 'string', description: '总指挥在群里的发言说明' },
        broadcast: { type: 'boolean', description: '设为 true 时向群内全部 Muse 成员广播 task/reply' },
        task: { type: 'string', description: 'broadcast 广播时的任务内容（留空则使用 reply）' },
        assignments: {
          type: 'array',
          description: '指派给各 Muse 成员的任务列表（member 可填成员名或“所有人”）',
          items: {
            type: 'object',
            properties: {
              member: { type: 'string', description: 'Muse 成员名称' },
              task: { type: 'string', description: '具体任务要求' }
            },
            required: ['member', 'task']
          }
        },
        images: {
          type: 'array',
          description: '可选：要附带并上传给目标成员的本地图片绝对路径列表',
          items: { type: 'string' }
        },
        attachments: {
          type: 'array',
          description: '可选：要附带并上传给目标成员的本地文件/视频绝对路径列表',
          items: { type: 'string' }
        },
        waitForReplies: {
          type: 'boolean',
          description: '是否等待所有成员回复后返回结果，默认 true；设为 false 则异步派发立即返回'
        }
      }
    }
  },
  {
    name: 'muse_ask_member',
    description: '直接向单个 Muse 账号网页发送一条消息并等待其回复（member 支持传 ID 或名称，如“Astro”）',
    inputSchema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Muse 成员 ID 或名称' },
        museId: { type: 'string', description: '兼容字段：Muse 成员 ID 或名称' },
        prompt: { type: 'string', description: '发送给该 Muse 的完整提示词' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'muse_pull_member_reply',
    description: '手动拉取某个 Muse 账号网页里最新的一条 AI 回复（用于核查或同步网页最新内容）',
    inputSchema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Muse 成员 ID 或名称' },
        anchorText: { type: 'string', description: '可选：发送时的提问锚点文本' }
      },
      required: ['member']
    }
  },
  {
    name: 'muse_add_knowledge',
    description: '向指定群聊的知识库新增一条共享资料（所有 Muse 成员后续收任务时会自动按相关度引用）',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群聊 ID 或群名称' },
        title: { type: 'string', description: '资料标题' },
        content: { type: 'string', description: '资料正文内容' }
      },
      required: ['group', 'title', 'content']
    }
  },
  {
    name: 'muse_add_group_file',
    description: '把一个本机文件（如生成的图片、脚本、文档）添加到指定群聊的群文件中',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群聊 ID 或群名称' },
        filePath: { type: 'string', description: '本地文件的绝对路径' }
      },
      required: ['group', 'filePath']
    }
  }
];

async function apiRequest(method, pathname, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  let res;
  try {
    res = await fetch(API_BASE + pathname, opts);
  } catch (e) {
    throw new Error(`无法连接 Muse++ 本地接口 (${API_BASE})，请确认 Muse++ 桌面应用正在运行。原始错误: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function handleToolCall(name, args = {}) {
  const groupRef = args.group || args.groupId;
  const memberRef = args.member || args.museId;
  switch (name) {
    case 'muse_get_workspace':
      return apiRequest('GET', '/api/state');
    case 'muse_get_group_context':
      if (!groupRef) throw new Error('缺少 group 参数');
      return apiRequest('GET', `/api/groups/${encodeURIComponent(groupRef)}/context?limit=${encodeURIComponent(args.limit || 20)}`);
    case 'muse_commander_dispatch':
      if (!groupRef) throw new Error('缺少 group 参数');
      return apiRequest('POST', `/api/groups/${encodeURIComponent(groupRef)}/dispatch`, {
        reply: args.reply || '',
        broadcast: !!args.broadcast,
        task: args.task || '',
        assignments: Array.isArray(args.assignments) ? args.assignments : [],
        images: Array.isArray(args.images) ? args.images : [],
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        waitForReplies: args.waitForReplies !== false
      });
    case 'muse_ask_member':
      if (!memberRef) throw new Error('缺少 member 参数');
      return apiRequest('POST', `/api/muses/${encodeURIComponent(memberRef)}/ask`, {
        prompt: args.prompt || ''
      });
    case 'muse_pull_member_reply':
      if (!memberRef) throw new Error('缺少 member 参数');
      return apiRequest('POST', `/api/muses/${encodeURIComponent(memberRef)}/pull-reply`, {
        anchorText: args.anchorText || ''
      });
    case 'muse_add_knowledge':
      if (!groupRef) throw new Error('缺少 group 参数');
      return apiRequest('POST', `/api/groups/${encodeURIComponent(groupRef)}/knowledge`, {
        title: args.title || '未命名资料',
        content: args.content || ''
      });
    case 'muse_add_group_file':
      if (!groupRef) throw new Error('缺少 group 参数');
      return apiRequest('POST', `/api/groups/${encodeURIComponent(groupRef)}/files`, {
        filePath: args.filePath || ''
      });
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }

  const { id, method, params } = req;
  if (method === 'notifications/initialized' || id === undefined) return;

  try {
    if (method === 'initialize') {
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'muse-plus-plus', version: '0.2.0' }
        }
      });
    }
    if (method === 'ping') {
      return writeMessage({ jsonrpc: '2.0', id, result: {} });
    }
    if (method === 'resources/list') {
      return writeMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
    }
    if (method === 'prompts/list') {
      return writeMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
    }
    if (method === 'tools/list') {
      return writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'tools/call') {
      const data = await handleToolCall(params && params.name, (params && params.arguments) || {});
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
      });
    }
    writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
  } catch (e) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: `错误: ${e.message || e}` }], isError: true }
    });
  }
});
