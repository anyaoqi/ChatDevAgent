#!/usr/bin/env node
// 零依赖标准 MCP Server（JSON-RPC 2.0 over stdio），桥接本机运行的 weaver 服务。
// 无需配置任何 OA 密钥，所有 OA 凭证仅保存在本地 weaver/.env 中。
//
// 环境变量：
//   WEAVER_LOCAL_URL  本机 weaver 服务地址，默认 http://127.0.0.1:17173

const BASE_URL = (process.env.WEAVER_LOCAL_URL || 'http://127.0.0.1:17173').replace(/\/+$/, '');
const SERVER_INFO = { name: 'weaver-oa', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'oa_list_groups',
    description: '列出当前本地 weaver 服务已接入/记录的泛微 OA 群列表，包括群 ID（scid）、群名称、关联项目及仓库路径、最近消息数。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'oa_get_group_history',
    description: '获取指定泛微 OA 群的最近聊天记录与已下载的本地图片路径，用于了解群内讨论上下文或查看客户发的截图。',
    inputSchema: {
      type: 'object',
      properties: {
        scid: {
          type: 'string',
          description: '泛微 OA 群 ID（可先通过 oa_list_groups 查询）',
        },
        limit: {
          type: 'number',
          description: '返回最近多少条消息，默认 30，最大 200',
        },
      },
      required: ['scid'],
      additionalProperties: false,
    },
  },
  {
    name: 'oa_download_image',
    description: '按泛微 OA 文件 ID（fileId）下载群图片到本地临时目录，返回本地绝对路径供读图工具查看。',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: {
          type: 'string',
          description: '泛微 OA 回调中的图片资源 ID（img.src / fileId）',
        },
        name: {
          type: 'string',
          description: '可选，原始文件名（用于推断扩展名）',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'oa_send_group_message',
    description: '向指定泛微 OA 群发送回复消息。支持原生气泡引用（传 replyMsgId）与 @ 提问人（传 atUsers）。请遵守 oa-group-reply 规范（通俗中文、不暴露技术细节、简短≤150字）。',
    inputSchema: {
      type: 'object',
      properties: {
        scid: {
          type: 'string',
          description: '目标 OA 群 ID（建议传入以确保发到正确群聊）',
        },
        text: {
          type: 'string',
          description: '要发送到 OA 群的回复内容',
        },
        replyMsgId: {
          type: 'string',
          description: '可选，要气泡引用的原 OA 消息 ID',
        },
        atUsers: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，要 @ 的 OA 用户 ID 列表',
        },
        markdown: {
          type: 'boolean',
          description: '可选，是否启用 Markdown 渲染（默认 true）',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'tracker_list_items',
    description: '通过本机 weaver 任务系统插件（如 adev 敏捷系统）查询缺陷、需求、开发任务或线上故障列表（只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: '条目类型：bug | req | task | incident，默认 bug',
        },
        mine: {
          type: 'boolean',
          description: '是否只看指派给当前登录人的条目',
        },
        project: {
          type: 'string',
          description: '可选，项目 ID 或名称',
        },
        status: {
          type: 'string',
          description: '可选，状态过滤（如 Pending / 待开始 / 开发中）',
        },
        keyword: {
          type: 'string',
          description: '可选，关键词搜索',
        },
        size: {
          type: 'number',
          description: '返回条数上限，默认 20',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tracker_show_item',
    description: '按编号（如 BUG-20260922-009、REQ-xxx、INC-xxx 或数字 ID）查询敏捷系统条目详情，并自动下载关联截图到本地供查看（只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '编号或数字 ID',
        },
        kind: {
          type: 'string',
          description: '可选：bug | req | task | incident（带前缀的编号会自动推断）',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'wt_open',
    description: '托管开启或复用任务专属 Git Worktree（支持新建分支或直接检出已有分支）：自动拿仓库锁、fetch origin 并释放锁。只有需要修改业务代码时才调用；纯查询不调用。重要：当用户明确说“直接在 <某分支> 修复/开发”时，必须传 existingBranch="<某分支>" 直接检出该分支，禁止改成 baseBranch 另建新分支！',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '目标仓库名（须在 groups.json 中登记，如 retail-admin-ui / retail-cloud）' },
        type: { type: 'string', description: '新建分支时的类型：feature 或 fix，默认 feature（传 existingBranch 时忽略）' },
        desc: { type: 'string', description: '新建分支时的 1-2 个英文词简述（如 export-btn，传 existingBranch 时忽略）' },
        taskId: { type: 'string', description: '可选，返工/续开发时传已有任务 ID（如 T20261210-001）以复用原 Worktree；新需求留空' },
        externalId: { type: 'string', description: '可选，敏捷单号（如 #1024 / REQ-1024），跨群同单号自动关联同一任务' },
        agentId: { type: 'string', description: '可选，当前开发 Agent ID' },
        chatId: { type: 'string', description: '可选，来源群 ID' },
        summary: { type: 'string', description: '可选，一句话需求摘要' },
        branch: { type: 'string', description: '可选，新建分支时的自定义分支名（禁止固定分支；若要直接在已有分支修改请用 existingBranch）' },
        existingBranch: { type: 'string', description: '【直接在指定已有分支修改时必传】直接检出已有功能/修复分支（本地或 origin）到专属 Worktree 修改并提交，绝不另建新分支（禁止 master/test/dev 等固定分支；若该分支正被干净的原始仓库占用，系统会自动切出原仓库）' },
        baseBranch: { type: 'string', description: '可选，仅用于「新建分支」时的起点基线，默认 master。注意：如果用户要求“直接在某分支修复”，请使用 existingBranch 而不是 baseBranch！' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'wt_register',
    description: '将外部已建好的 Worktree（例如由 Orca worktree create 或 Orca 编排 Worker 创建的 Worktree）登记到 weaver 任务表中，纳入统一跨 Agent 冲突管理。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '所属原始仓库名（如 retail-admin-ui）' },
        worktreePath: { type: 'string', description: 'Worktree 绝对路径' },
        branch: { type: 'string', description: '可选，分支名（不传则自动读取）' },
        taskId: { type: 'string', description: '可选，已有任务 ID' },
        externalId: { type: 'string', description: '可选，敏捷单号' },
        agentId: { type: 'string', description: '可选，Agent ID' },
        chatId: { type: 'string', description: '可选，来源群 ID' },
        summary: { type: 'string', description: '可选，任务摘要' },
      },
      required: ['repo', 'worktreePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'wt_check',
    description: '实时扫描同仓库所有活跃 Worktree（同时覆盖 OpenMausBot 与 Orca 创建的 Worktree）的真实 git diff 与未提交改动，检测跨 Agent 文件冲突与原仓库污染。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选，按任务 ID 检查其关联仓库' },
        repo: { type: 'string', description: '可选，指定仓库名扫描' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wt_merge_test',
    description: '在独立集成 Worktree 中串行将任务分支合入 test（或 dev）并推送，绝不修改原仓库。遇到合并冲突自动 git merge --abort 并返回冲突文件列表交人工确认。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID（与 branch 二选一）' },
        repo: { type: 'string', description: '仓库名（单仓库任务可省略）' },
        branch: { type: 'string', description: '可选，直接指定待合并分支名（适用于 Orca 自建分支）' },
        targetBranch: { type: 'string', description: '目标分支：test（默认）或 dev' },
        push: { type: 'boolean', description: '是否推送远端，默认 true' },
        dryRun: { type: 'boolean', description: '是否仅试合并检测冲突而不推送，默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wt_close',
    description: '标记开发任务完成（或放弃），自动释放该任务持有的所有锁，可选删除 Worktree 目录。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        status: { type: 'string', description: 'done（默认）或 abandoned' },
        removeWorktree: { type: 'boolean', description: '是否同时删除 Worktree 目录，默认 false（提测后默认保留便于返工）' },
        force: { type: 'boolean', description: '强制移除未清理的 Worktree，默认 false' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
];

async function callWeaverRaw(method, endpoint, body) {
  const url = `${BASE_URL}${endpoint}`;
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new Error(`无法连接本机 weaver 服务（${BASE_URL}）：${e.message}。请先启动本地 weaver/start.bat 或 start-bg.bat。`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

async function callWeaver(method, endpoint, body) {
  const url = `${BASE_URL}${endpoint}`;
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new Error(`无法连接本机 weaver 服务（${BASE_URL}）：${e.message}。请先启动本地 weaver/start.bat 或 start-bg.bat。`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, raw: text }; }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `weaver 返回 HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}

async function executeTool(name, args = {}) {
  switch (name) {
    case 'oa_list_groups': {
      const data = await callWeaver('GET', '/local/groups');
      return JSON.stringify(data.groups || [], null, 2);
    }
    case 'oa_get_group_history': {
      const scid = String(args.scid || '').trim();
      if (!scid) throw new Error('缺少参数 scid');
      const limit = Number(args.limit || 30);
      const data = await callWeaver('GET', `/local/history?scid=${encodeURIComponent(scid)}&limit=${encodeURIComponent(limit)}`);
      return JSON.stringify({
        scid: data.scid,
        groupName: data.groupName,
        projects: data.projects,
        total: data.total,
        messages: data.messages,
      }, null, 2);
    }
    case 'oa_download_image': {
      const fileId = String(args.fileId || '').trim();
      if (!fileId) throw new Error('缺少参数 fileId');
      const data = await callWeaver('POST', '/local/download-image', {
        fileId,
        name: args.name ? String(args.name) : '',
      });
      return JSON.stringify(data, null, 2);
    }
    case 'oa_send_group_message': {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('缺少参数 text');
      const payload = {
        scid: args.scid ? String(args.scid).trim() : '',
        text,
        markdown: args.markdown !== undefined ? Boolean(args.markdown) : true,
      };
      if (args.replyMsgId) payload.replyMsgId = String(args.replyMsgId).trim();
      if (Array.isArray(args.atUsers) && args.atUsers.length) payload.atUsers = args.atUsers;
      const data = await callWeaver('POST', '/local/send', payload);
      return JSON.stringify(data, null, 2);
    }
    case 'tracker_list_items': {
      const qs = new URLSearchParams();
      if (args.kind) qs.set('kind', String(args.kind));
      if (args.mine) qs.set('mine', '1');
      if (args.project) qs.set('project', String(args.project));
      if (args.status) qs.set('status', String(args.status));
      if (args.keyword) qs.set('keyword', String(args.keyword));
      if (args.size) qs.set('size', String(args.size));
      const data = await callWeaver('GET', `/local/tracker/items?${qs.toString()}`);
      return JSON.stringify(data, null, 2);
    }
    case 'tracker_show_item': {
      const id = String(args.id || '').trim();
      if (!id) throw new Error('缺少参数 id');
      const qs = new URLSearchParams({ id });
      if (args.kind) qs.set('kind', String(args.kind));
      const data = await callWeaver('GET', `/local/tracker/item?${qs.toString()}`);
      return JSON.stringify(data, null, 2);
    }
    case 'wt_open': {
      const { data } = await callWeaverRaw('POST', '/local/wt/open', args);
      return JSON.stringify(data, null, 2);
    }
    case 'wt_register': {
      const { data } = await callWeaverRaw('POST', '/local/wt/register', args);
      return JSON.stringify(data, null, 2);
    }
    case 'wt_check': {
      const qs = new URLSearchParams();
      if (args.taskId) qs.set('taskId', String(args.taskId));
      if (args.repo) qs.set('repo', String(args.repo));
      const { data } = await callWeaverRaw('GET', `/local/wt/check?${qs.toString()}`);
      return JSON.stringify(data, null, 2);
    }
    case 'wt_merge_test': {
      const { data } = await callWeaverRaw('POST', '/local/wt/merge-test', args);
      return JSON.stringify(data, null, 2);
    }
    case 'wt_close': {
      const { data } = await callWeaverRaw('POST', '/local/wt/close', args);
      return JSON.stringify(data, null, 2);
    }
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || PROTOCOL_VERSION;
      return sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    if (method === 'ping') {
      if (hasId) sendResult(id, {});
      return;
    }
    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const text = await executeTool(toolName, toolArgs);
        return sendResult(id, { content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        return sendResult(id, { content: [{ type: 'text', text: `调用失败: ${e.message}` }], isError: true });
      }
    }
    if (hasId) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (hasId) sendError(id, -32603, e.message || 'Internal error');
  }
}

// 兼容换行分隔 JSON-RPC 与 Content-Length 帧头两种 stdio 传输格式
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    if (/^Content-Length:\s*\d+/i.test(buffer)) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const header = buffer.slice(0, headerEnd);
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      const len = m ? Number(m[1]) : 0;
      const bodyStart = headerEnd + 4;
      if (Buffer.byteLength(buffer.slice(bodyStart), 'utf8') < len) break;
      const bodyStr = Buffer.from(buffer.slice(bodyStart), 'utf8').subarray(0, len).toString('utf8');
      buffer = buffer.slice(bodyStart + bodyStr.length);
      try { handleRequest(JSON.parse(bodyStr)); } catch { /* 忽略非法包 */ }
      continue;
    }
    const nl = buffer.indexOf('\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try { handleRequest(JSON.parse(line)); } catch { /* 忽略非 JSON 行 */ }
  }
});

process.stdin.on('end', () => process.exit(0));
