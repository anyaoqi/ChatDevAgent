#!/usr/bin/env node
// 零依赖标准 MCP Server（JSON-RPC 2.0 over stdio），桥接本机运行的 weaver 服务。
// 无需配置任何 OA 密钥，所有 OA 凭证仅保存在本地 weaver/.env 中。
//
// 环境变量：
//   WEAVER_LOCAL_URL  本机 weaver 服务地址，默认 http://127.0.0.1:17173

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER_INFO = { name: 'weaver-oa', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

function getCandidateHomeDirs() {
  const managedHome = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'ChatDevAgent')
    : path.join(os.homedir(), '.chatdevagent');
  return [
    process.env.CHATDEV_HOME ? path.resolve(process.env.CHATDEV_HOME) : '',
    managedHome,
    path.resolve(__dirname, '../../../core'),
  ].filter(Boolean);
}

function readConfiguredPortFromHome(homeDir) {
  if (!homeDir) return null;
  try {
    const localEnvPath = path.join(homeDir, 'config', 'local.env');
    if (fs.existsSync(localEnvPath)) {
      const txt = fs.readFileSync(localEnvPath, 'utf8');
      for (const line of txt.split(/\r?\n/)) {
        const m = /^\s*PORT\s*=\s*["']?(\d+)["']?\s*(?:#.*)?$/.exec(line);
        if (m) {
          const p = Number(m[1]);
          if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
        }
      }
    }
  } catch { /* ignore */ }
  try {
    const appJsonPath = path.join(homeDir, 'config', 'app.json');
    if (fs.existsSync(appJsonPath)) {
      const cfg = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      const raw = cfg?.port ?? cfg?.server?.port;
      const p = Number(raw);
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
  } catch { /* ignore */ }
  return null;
}

function resolveBaseUrl() {
  const explicit = String(process.env.WEAVER_LOCAL_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const homes = getCandidateHomeDirs();
  for (const homeDir of homes) {
    const tokenRec = readLocalTokenFromFile(path.join(homeDir, 'data', '.local-api-token'));
    if (tokenRec?.port && isPidAlive(tokenRec.pid)) {
      return `http://127.0.0.1:${tokenRec.port}`;
    }
  }
  for (const homeDir of homes) {
    const port = readConfiguredPortFromHome(homeDir);
    if (port) return `http://127.0.0.1:${port}`;
  }
  return 'http://127.0.0.1:17173';
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function readLocalTokenFromFile(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (!token) return null;
    return { token, port: Number(parsed?.port) || null, pid: Number(parsed?.pid) || null };
  } catch {
    return null;
  }
}

function resolveLocalApiToken(baseUrl = resolveBaseUrl()) {
  const envToken = String(process.env.CHATDEV_LOCAL_TOKEN || '').trim();
  if (envToken) return envToken;

  const envFile = String(process.env.CHATDEV_LOCAL_TOKEN_FILE || '').trim();
  if (envFile) {
    const rec = readLocalTokenFromFile(envFile);
    if (rec?.token) return rec.token;
  }

  let targetPort = null;
  try {
    const u = new URL(baseUrl);
    targetPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch { /* ignore */ }

  const candidates = getCandidateHomeDirs().map((h) => path.join(h, 'data'));

  let best = null;
  let bestRank = -1;
  for (const dir of candidates) {
    const rec = readLocalTokenFromFile(path.join(dir, '.local-api-token'));
    if (!rec?.token) continue;
    const portMatch = Boolean(targetPort && rec.port === targetPort);
    const alive = isPidAlive(rec.pid);
    const rank = (portMatch && alive) ? 4 : portMatch ? 3 : alive ? 2 : 1;
    if (rank > bestRank) {
      best = rec;
      bestRank = rank;
      if (rank === 4) break;
    }
  }
  return best?.token || '';
}

const TOOLS = [
  {
    name: 'oa_list_groups',
    description: '列出当前本地 weaver 服务已接入/记录的聊天群列表（默认返回全平台，可按 channel 过滤），包括群 ID（scid）、群名称、关联项目及仓库路径、最近消息数。',
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          description: '可选，按平台过滤（如 weaver-oa / dingtalk / feishu / wecom / wechat）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'oa_get_group_history',
    description: '获取指定聊天群的最近聊天记录与已下载的本地图片路径，用于了解群内讨论上下文或查看客户发的截图。',
    inputSchema: {
      type: 'object',
      properties: {
        scid: {
          type: 'string',
          description: '目标群 ID（可先通过 oa_list_groups 查询）',
        },
        channel: {
          type: 'string',
          description: '可选，聊天平台 ID（如 weaver-oa / dingtalk / feishu / wecom / wechat）',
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
    description: '按媒体文件 ID（fileId）下载群图片到本地临时目录，返回本地绝对路径供读图工具查看。',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: {
          type: 'string',
          description: '图片资源 ID（img.src / fileId）',
        },
        channel: {
          type: 'string',
          description: '可选，来源聊天平台 ID（如 weaver-oa / dingtalk / feishu / wecom / wechat）',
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
    description: '向指定群发送回复消息。支持原生气泡引用（传 replyMsgId）与 @ 提问人（传 atUsers）。请遵守 oa-group-reply 规范（通俗中文、不暴露技术细节、简短≤150字）。',
    inputSchema: {
      type: 'object',
      properties: {
        scid: {
          type: 'string',
          description: '目标群 ID（建议传入以确保发到正确群聊）',
        },
        channel: {
          type: 'string',
          description: '可选，目标聊天平台 ID（如 weaver-oa / dingtalk / feishu / wecom / wechat）',
        },
        text: {
          type: 'string',
          description: '要发送到群的回复内容',
        },
        agentId: {
          type: 'string',
          description: '可选：发送消息使用的机器人 Agent ID（如 product-beichen、dev-a）；不传则使用默认机器人',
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
  {
    name: 'req_list',
    description: '查看本机产品需求池列表（可只看未关闭或按项目/状态筛选）。',
    inputSchema: {
      type: 'object',
      properties: {
        open: { type: 'boolean', description: '仅查看未关闭需求（默认 true）' },
        project: { type: 'string', description: '可选，按项目代号筛选' },
        status: { type: 'string', description: '可选，按状态筛选（draft / clarifying / ready / dispatched / closed）' },
        limit: { type: 'number', description: '返回条数上限，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'req_find',
    description: '在产品需求池按标题查重相似需求。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '要查重的需求标题' },
        project: { type: 'string', description: '可选，限定项目代号' },
        limit: { type: 'number', description: '返回条数上限，默认 8' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'req_show',
    description: '查看指定产品需求详情与历史修订记录。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '需求 ID（如 REQ-20261215-001）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'req_create',
    description: '在产品需求池新建需求记录（信息未明时先设为 clarifying）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '需求标题' },
        project: { type: 'string', description: '所属项目代号' },
        type: { type: 'string', description: 'REQUIREMENT（默认）或 BUG' },
        priority: { type: 'string', description: 'LOW / NORMAL（默认）/ HIGH / URGENT' },
        description: { type: 'string', description: '需求背景与详细描述' },
        status: { type: 'string', description: 'draft / clarifying（默认）/ ready' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: '可选，验收标准列表' },
        chatId: { type: 'string', description: '可选，来源群 ID' },
        chatName: { type: 'string', description: '可选，来源群名称' },
        senderName: { type: 'string', description: '可选，提出人姓名' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'req_update',
    description: '更新需求描述、验收标准（addCriteria / setCriteria）或状态（如 ready）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '需求 ID' },
        title: { type: 'string' },
        project: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string', description: 'draft / clarifying / ready / closed' },
        addCriteria: { type: 'array', items: { type: 'string' }, description: '追加验收标准' },
        setCriteria: { type: 'array', items: { type: 'string' }, description: '全量替换验收标准' },
        note: { type: 'string', description: '变更备注' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'req_dispatch',
    description: '将已整理验收标准的需求派发到敏捷系统创建通用任务，并回写外部编号。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '需求 ID' },
        project: { type: 'string', description: '可选，覆盖项目代号' },
        taskType: { type: 'string', description: '通用任务类型，默认「其他」' },
        tracker: { type: 'string', description: '任务系统插件 ID，默认 adev' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'req_close',
    description: '关闭产品需求记录。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '需求 ID' },
        reason: { type: 'string', description: '关闭原因' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

async function callWeaverRaw(method, endpoint, body, timeoutMs = 30000) {
  const baseUrl = resolveBaseUrl();
  const url = `${baseUrl}${endpoint}`;
  const headers = {};
  const token = resolveLocalApiToken(baseUrl);
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const opts = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || 'GET').toUpperCase());
  if (body !== undefined || isMutating) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new Error(`无法连接本机核心服务（${baseUrl}）：${e.message}。请先在 ChatBotLink（鹊桥）桌面端启动服务（或源码下运行 core/start.bat）。`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

async function callWeaver(method, endpoint, body, timeoutMs = 30000) {
  const { status, ok, data } = await callWeaverRaw(method, endpoint, body, timeoutMs);
  if (!ok || data.ok === false) {
    const fallback = typeof data.raw === 'string' ? data.raw.slice(0, 200) : '';
    throw new Error(data.error || `weaver 返回 HTTP ${status}: ${fallback}`);
  }
  return data;
}

function formatRawResult(res) {
  return {
    text: JSON.stringify(res?.data ?? {}, null, 2),
    isError: !res?.ok || res?.data?.ok === false,
  };
}

async function executeTool(name, args = {}) {
  switch (name) {
    case 'oa_list_groups': {
      const qs = new URLSearchParams();
      if (args.channel) qs.set('channel', String(args.channel).trim());
      const q = qs.toString();
      const data = await callWeaver('GET', `/local/groups${q ? `?${q}` : ''}`);
      return { text: JSON.stringify(data.groups || [], null, 2), isError: false };
    }
    case 'oa_get_group_history': {
      const scid = String(args.scid || '').trim();
      if (!scid) throw new Error('缺少参数 scid');
      const limit = Number(args.limit || 30);
      const qs = new URLSearchParams({ scid, limit: String(limit) });
      if (args.channel) qs.set('channel', String(args.channel).trim());
      const data = await callWeaver('GET', `/local/history?${qs.toString()}`);
      return {
        text: JSON.stringify({
          scid: data.scid,
          groupName: data.groupName,
          projects: data.projects,
          total: data.total,
          messages: data.messages,
        }, null, 2),
        isError: false,
      };
    }
    case 'oa_download_image': {
      const fileId = String(args.fileId || '').trim();
      if (!fileId) throw new Error('缺少参数 fileId');
      const payload = {
        fileId,
        name: args.name ? String(args.name) : '',
      };
      if (args.channel) payload.channel = String(args.channel).trim();
      const data = await callWeaver('POST', '/local/download-image', payload, 45000);
      return { text: JSON.stringify(data, null, 2), isError: false };
    }
    case 'oa_send_group_message': {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('缺少参数 text');
      const payload = {
        scid: args.scid ? String(args.scid).trim() : '',
        text,
        markdown: args.markdown !== undefined ? Boolean(args.markdown) : true,
      };
      if (args.channel) payload.channel = String(args.channel).trim();
      if (args.replyMsgId) payload.replyMsgId = String(args.replyMsgId).trim();
      if (args.agentId) payload.agentId = String(args.agentId).trim();
      if (Array.isArray(args.atUsers) && args.atUsers.length) payload.atUsers = args.atUsers;
      const data = await callWeaver('POST', '/local/send', payload);
      return { text: JSON.stringify(data, null, 2), isError: false };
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
      return { text: JSON.stringify(data, null, 2), isError: false };
    }
    case 'tracker_show_item': {
      const id = String(args.id || '').trim();
      if (!id) throw new Error('缺少参数 id');
      const qs = new URLSearchParams({ id });
      if (args.kind) qs.set('kind', String(args.kind));
      const data = await callWeaver('GET', `/local/tracker/item?${qs.toString()}`, undefined, 45000);
      return { text: JSON.stringify(data, null, 2), isError: false };
    }
    case 'wt_open': {
      return formatRawResult(await callWeaverRaw('POST', '/local/wt/open', args, 60000));
    }
    case 'wt_register': {
      return formatRawResult(await callWeaverRaw('POST', '/local/wt/register', args));
    }
    case 'wt_check': {
      const qs = new URLSearchParams();
      if (args.taskId) qs.set('taskId', String(args.taskId));
      if (args.repo) qs.set('repo', String(args.repo));
      return formatRawResult(await callWeaverRaw('GET', `/local/wt/check?${qs.toString()}`));
    }
    case 'wt_merge_test': {
      return formatRawResult(await callWeaverRaw('POST', '/local/wt/merge-test', args, 60000));
    }
    case 'wt_close': {
      return formatRawResult(await callWeaverRaw('POST', '/local/wt/close', args));
    }
    case 'req_list': {
      const qs = new URLSearchParams();
      if (args.open !== false) qs.set('open', '1');
      if (args.project) qs.set('project', String(args.project));
      if (args.status) qs.set('status', String(args.status));
      if (args.limit) qs.set('limit', String(args.limit));
      return formatRawResult(await callWeaverRaw('GET', `/local/req/list?${qs.toString()}`));
    }
    case 'req_find': {
      const qs = new URLSearchParams({ title: String(args.title || '') });
      if (args.project) qs.set('project', String(args.project));
      if (args.limit) qs.set('limit', String(args.limit));
      return formatRawResult(await callWeaverRaw('GET', `/local/req/find?${qs.toString()}`));
    }
    case 'req_show': {
      const qs = new URLSearchParams({ id: String(args.id || '') });
      return formatRawResult(await callWeaverRaw('GET', `/local/req/show?${qs.toString()}`));
    }
    case 'req_create': {
      return formatRawResult(await callWeaverRaw('POST', '/local/req/create', args));
    }
    case 'req_update': {
      return formatRawResult(await callWeaverRaw('POST', '/local/req/update', args));
    }
    case 'req_dispatch': {
      return formatRawResult(await callWeaverRaw('POST', '/local/req/dispatch', args));
    }
    case 'req_close': {
      return formatRawResult(await callWeaverRaw('POST', '/local/req/close', args));
    }
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function createMcpSession({ write = (s) => process.stdout.write(s), onIdleExit = null, exec = executeTool } = {}) {
  let defaultFrameMode = 'ndjson';
  let rxBuf = Buffer.alloc(0);
  let stdinEnded = false;
  let inFlightCount = 0;

  function sendMessage(msg, mode = defaultFrameMode) {
    const json = JSON.stringify(msg);
    if (mode === 'content-length') {
      const len = Buffer.byteLength(json, 'utf8');
      write(`Content-Length: ${len}\r\n\r\n${json}`);
      return;
    }
    write(`${json}\n`);
  }

  function sendResult(id, result, mode) {
    sendMessage({ jsonrpc: '2.0', id, result }, mode);
  }

  function sendError(id, code, message, mode) {
    sendMessage({ jsonrpc: '2.0', id, error: { code, message } }, mode);
  }

  function maybeExit() {
    if (stdinEnded && inFlightCount === 0 && typeof onIdleExit === 'function') {
      onIdleExit();
    }
  }

  async function handleRequest(msg, mode) {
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
        }, mode);
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }
      if (method === 'ping') {
        if (hasId) sendResult(id, {}, mode);
        return;
      }
      if (method === 'tools/list') {
        return sendResult(id, { tools: TOOLS }, mode);
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const out = await exec(toolName, toolArgs);
          const text = typeof out === 'string' ? out : String(out?.text ?? '');
          const isError = typeof out === 'string' ? false : Boolean(out?.isError);
          return sendResult(id, { content: [{ type: 'text', text }], isError }, mode);
        } catch (e) {
          return sendResult(id, { content: [{ type: 'text', text: `调用失败: ${e.message}` }], isError: true }, mode);
        }
      }
      if (hasId) {
        sendError(id, -32601, `Method not found: ${method}`, mode);
      }
    } catch (e) {
      if (hasId) sendError(id, -32603, e.message || 'Internal error', mode);
    }
  }

  function dispatchParsed(rawJsonStr, mode) {
    let parsed;
    try {
      parsed = JSON.parse(rawJsonStr);
    } catch {
      sendError(null, -32700, 'Parse error', mode);
      return;
    }
    inFlightCount += 1;
    Promise.resolve(handleRequest(parsed, mode))
      .catch(() => {})
      .finally(() => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        maybeExit();
      });
  }

  function parseHeaderContentLength(headerStr) {
    let len = null;
    for (const line of headerStr.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      if (key === 'content-length') {
        const val = Number(line.slice(idx + 1).trim());
        if (Number.isInteger(val) && val >= 0) len = val;
      }
    }
    return len;
  }

  function drainBuffer({ flushTail = false } = {}) {
    while (rxBuf.length > 0) {
      // 跳过帧间前导空白换行
      let skip = 0;
      while (skip < rxBuf.length && (rxBuf[skip] === 0x0d || rxBuf[skip] === 0x0a)) skip++;
      if (skip > 0) rxBuf = rxBuf.subarray(skip);
      if (rxBuf.length === 0) break;

      const startsLikeJson = rxBuf[0] === 0x7b /* { */ || rxBuf[0] === 0x5b /* [ */;
      if (!startsLikeJson) {
        const idxCRLF = rxBuf.indexOf('\r\n\r\n');
        const idxLF = rxBuf.indexOf('\n\n');
        let sepIdx = -1;
        let sepLen = 0;
        if (idxCRLF >= 0 && (idxLF < 0 || idxCRLF < idxLF)) {
          sepIdx = idxCRLF;
          sepLen = 4;
        } else if (idxLF >= 0) {
          sepIdx = idxLF;
          sepLen = 2;
        }

        if (sepIdx >= 0) {
          const headerStr = rxBuf.subarray(0, sepIdx).toString('utf8');
          const contentLen = parseHeaderContentLength(headerStr);
          if (contentLen !== null) {
            defaultFrameMode = 'content-length';
            const bodyStart = sepIdx + sepLen;
            if (rxBuf.length < bodyStart + contentLen) {
              break; // 等待剩余字节到达
            }
            const bodyStr = rxBuf.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
            rxBuf = rxBuf.subarray(bodyStart + contentLen);
            dispatchParsed(bodyStr, 'content-length');
            continue;
          }
          // 既无 Content-Length 的非 JSON 多行块：按首行损坏处理并返回 -32700
        } else {
          // 尚未收到完整双换行分隔符：若当前首行含冒号（如 Content-Type / Content-Length 头）且尚未到流结束，继续等待
          const nlIdx = rxBuf.indexOf(0x0a);
          const firstLine = (nlIdx >= 0 ? rxBuf.subarray(0, nlIdx) : rxBuf).toString('utf8');
          if (!flushTail && (nlIdx < 0 || /^[a-zA-Z0-9-]+\s*:/.test(firstLine))) {
            break;
          }
        }
      }

      const nlIdx = rxBuf.indexOf(0x0a);
      if (nlIdx < 0) {
        if (!flushTail) break;
        const tailStr = rxBuf.toString('utf8').trim();
        rxBuf = Buffer.alloc(0);
        if (tailStr) {
          defaultFrameMode = 'ndjson';
          dispatchParsed(tailStr, 'ndjson');
        }
        break;
      }

      const lineStr = rxBuf.subarray(0, nlIdx).toString('utf8').trim();
      rxBuf = rxBuf.subarray(nlIdx + 1);
      if (!lineStr) continue;
      defaultFrameMode = 'ndjson';
      dispatchParsed(lineStr, 'ndjson');
    }
  }

  return {
    pushChunk(chunk) {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, bufChunk]) : bufChunk;
      drainBuffer({ flushTail: false });
    },
    end() {
      stdinEnded = true;
      drainBuffer({ flushTail: true });
      maybeExit();
    },
    getInFlightCount: () => inFlightCount,
  };
}

if (require.main === module) {
  const session = createMcpSession({
    onIdleExit: () => process.exit(0),
  });
  process.stdin.on('data', (chunk) => session.pushChunk(chunk));
  process.stdin.on('end', () => session.end());
}

module.exports = {
  TOOLS,
  resolveBaseUrl,
  resolveLocalApiToken,
  executeTool,
  createMcpSession,
};
