const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractJson, spawnCapture } = require('../../../src/utils');

const KIND_TO_CMD = {
  bug: 'bugs',
  bugs: 'bugs',
  req: 'reqs',
  reqs: 'reqs',
  requirement: 'reqs',
  task: 'tasks',
  tasks: 'tasks',
  incident: 'incidents',
  incidents: 'incidents',
  inc: 'incidents',
};

function inferKindFromId(idOrCode, explicitKind = '') {
  if (explicitKind && KIND_TO_CMD[String(explicitKind).toLowerCase()]) {
    return KIND_TO_CMD[String(explicitKind).toLowerCase()];
  }
  const s = String(idOrCode || '').trim().toUpperCase();
  if (s.startsWith('BUG-')) return 'bugs';
  if (s.startsWith('REQ-')) return 'reqs';
  if (s.startsWith('INC-')) return 'incidents';
  if (s.startsWith('TASK-')) return 'tasks';
  return 'bugs';
}

function loadAdevApiConfig() {
  let fileCfg = {};
  for (const p of [path.join(os.homedir(), '.agiledev-cli.json'), path.join(process.cwd(), 'adev.config.json')]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { fileCfg = parsed; break; }
    } catch { /* 尝试下一个配置位置 */ }
  }
  let baseURL = String(process.env.ADEV_BASE_URL || fileCfg.baseURL || 'https://scrum.chitem.com').trim().replace(/\/+$/, '');
  baseURL = baseURL.replace(/\/api\/v1$/i, '') || 'https://scrum.chitem.com';
  const token = String(process.env.ADEV_TOKEN || fileCfg.token || '').trim();
  return { baseURL, token };
}

async function adevApiRequest(endpoint, { method = 'GET', body } = {}) {
  const cfg = loadAdevApiConfig();
  if (!cfg.token) {
    return { ok: false, error: '未配置敏捷系统 API Key，请执行 adev config set-token <token> 或配置 ADEV_TOKEN' };
  }
  const url = `${cfg.baseURL}/api/v1${endpoint}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${cfg.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return { ok: false, error: `敏捷系统请求失败：${e.message}` };
  }
  let payload = null;
  try { payload = await res.json(); } catch { return { ok: false, error: `敏捷系统返回非 JSON（HTTP ${res.status}）` }; }
  if (res.status === 401) return { ok: false, error: '敏捷系统 API Key 无效或已过期，请执行 adev config set-token <token>' };
  if (res.status === 403) return { ok: false, error: '敏捷系统 API Key 无此操作权限' };
  if (!res.ok || (payload && payload.code !== undefined && payload.code !== 200)) {
    return { ok: false, error: `敏捷系统接口错误(HTTP ${res.status}, code=${payload?.code ?? '-'})：${payload?.message || '未知错误'}` };
  }
  return { ok: true, data: payload?.data };
}

function formatDateLocal(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDaysLocal(base, days) {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + days);
  return d;
}

async function runAdev(args, timeoutMs = 30000) {
  const res = await spawnCapture('adev', args, {
    shell: false,
    timeoutMs,
    label: `adev ${args[0] || ''}`.trim(),
  });
  if (res.timedOut) {
    return { ok: false, error: `adev 命令超时: adev ${args[0] || ''}`.trim(), stdout: res.stdout, stderr: res.stderr };
  }
  const trimmed = res.stdout.trim();
  let json = null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { json = JSON.parse(trimmed); } catch { json = extractJson(trimmed); }
  } else {
    json = extractJson(trimmed);
  }
  if (!res.ok) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || res.error || `adev 退出码 ${res.code}`).trim().slice(-300),
      stdout: res.stdout,
      stderr: res.stderr,
      json,
    };
  }
  return { ok: true, stdout: trimmed, stderr: res.stderr.trim(), json };
}

function createAdevTracker(coreConfig) {
  const patrolEnabled = process.env.ADEV_PATROL_ENABLED === '1';
  const patrolIntervalMs = Math.max(60000, Number(process.env.ADEV_PATROL_INTERVAL_MIN || 10) * 60 * 1000);

  async function whoami() {
    const r = await runAdev(['me']);
    if (!r.ok) return r;
    return { ok: true, user: r.json || r.stdout };
  }

  async function listProjects() {
    const r = await runAdev(['projects', '--json']);
    if (!r.ok) return r;
    return { ok: true, projects: r.json || r.stdout };
  }

  async function listItems(filter = {}) {
    const sub = KIND_TO_CMD[String(filter.kind || 'bug').toLowerCase()] || 'bugs';
    const args = [sub, 'list', '--json'];
    if (filter.mine) args.push('--mine');
    if (filter.project) args.push('--project', String(filter.project));
    if (filter.status) args.push('--status', String(filter.status));
    if (filter.assignee) args.push('--assignee', String(filter.assignee));
    if (filter.keyword) args.push('--keyword', String(filter.keyword));
    if (filter.size) args.push('--size', String(Number(filter.size) || 20));
    const r = await runAdev(args);
    if (!r.ok) return r;
    return { ok: true, kind: sub, items: r.json ?? r.stdout };
  }

  async function showItem(idOrCode, opts = {}) {
    const id = String(idOrCode || '').trim();
    if (!id) return { ok: false, error: '缺少任务或缺陷编号' };
    if (id.startsWith('-')) return { ok: false, error: '非法的任务或缺陷编号' };
    const sub = inferKindFromId(id, opts.kind);
    const args = [sub, 'show', id, '--json'];
    if (opts.downloadImages !== false && coreConfig.imageDir) {
      args.push('--images-dir', String(coreConfig.imageDir));
    }
    const r = await runAdev(args, 45000);
    if (!r.ok) return r;
    return { ok: true, kind: sub, id, item: r.json ?? r.stdout };
  }

  async function addComment(idOrCode, content, opts = {}) {
    const id = String(idOrCode || '').trim();
    const text = String(content || '').trim();
    if (!id || !text) return { ok: false, error: '缺少编号或评论内容' };
    if (id.startsWith('-')) return { ok: false, error: '非法的任务或缺陷编号' };
    const sub = inferKindFromId(id, opts.kind);
    if (sub !== 'bugs') {
      return { ok: false, error: `adev CLI 当前仅支持对 bugs 发表评论（目标类型: ${sub}）` };
    }
    return runAdev(['bugs', 'comment', id, '--content', text]);
  }

  // 产品助手把明确需求派发到敏捷系统：直接创建「通用任务」(generic-tasks)，不创建需求/开发任务
  async function createRequirement(input = {}) {
    const title = String(input.title || '').trim();
    if (!title) return { ok: false, error: '缺少任务标题 title' };
    const criteria = Array.isArray(input.acceptanceCriteria)
      ? input.acceptanceCriteria.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const descParts = [];
    if (input.description) descParts.push(String(input.description).trim());
    if (criteria.length) {
      descParts.push('', '验收标准：', ...criteria.map((c, i) => `${i + 1}. ${c}`));
    }
    let assigneeId = input.assigneeId !== undefined && input.assigneeId !== null && input.assigneeId !== ''
      ? Number(input.assigneeId)
      : undefined;
    if (!Number.isFinite(assigneeId)) {
      // 与敏捷系统通用任务页面默认行为一致：未指定负责人时默认当前登录用户
      const me = await whoami();
      const uid = Number(me?.ok ? (me.user?.id ?? me.user?.user?.id) : NaN);
      if (Number.isFinite(uid)) assigneeId = uid;
    }
    const now = new Date();
    const payload = {
      title,
      assignee_id: Number.isFinite(assigneeId) ? assigneeId : null,
      task_type: String(input.taskType || '其他').trim() || '其他',
      subdomain: input.subdomain ? String(input.subdomain).trim() : null,
      planned_start: input.plannedStart || formatDateLocal(now),
      planned_end: input.plannedEnd || formatDateLocal(addDaysLocal(now, 3)),
      story_points: Number.isFinite(Number(input.storyPoints)) ? Number(input.storyPoints) : 1,
      description: descParts.join('\n'),
    };
    const r = await adevApiRequest('/generic-tasks', { method: 'POST', body: payload });
    if (!r.ok) return r;
    const data = r.data || {};
    const created = (data && typeof data === 'object' && !Array.isArray(data))
      ? (data.item || data.task || data)
      : {};
    const id = created && created.id !== undefined ? String(created.id) : '';
    return {
      ok: true,
      id,
      code: '',
      genericTask: Boolean(id),
      stdout: JSON.stringify(data),
      stderr: '',
    };
  }

  async function updateRequirement(idOrCode, patch = {}) {
    const id = String(idOrCode || '').trim();
    if (!id) return { ok: false, error: '缺少通用任务 ID' };
    const data = {};
    if (patch.title) data.title = String(patch.title);
    if (patch.description) data.description = String(patch.description);
    if (patch.taskType) data.task_type = String(patch.taskType);
    if (patch.subdomain !== undefined) data.subdomain = patch.subdomain;
    if (patch.status) data.status = String(patch.status);
    if (patch.assigneeId !== undefined) data.assignee_id = patch.assigneeId;
    if (patch.plannedStart) data.planned_start = String(patch.plannedStart);
    if (patch.plannedEnd) data.planned_end = String(patch.plannedEnd);
    if (patch.storyPoints !== undefined) data.story_points = Number(patch.storyPoints);
    if (!Object.keys(data).length) return { ok: false, error: '缺少需要更新的字段' };
    const r = await adevApiRequest(`/generic-tasks/${encodeURIComponent(id)}`, { method: 'PUT', body: data });
    if (!r.ok) return r;
    return { ok: true, stdout: JSON.stringify(r.data ?? {}), stderr: '' };
  }

  return {
    id: 'adev',
    name: 'AgileDev 敏捷系统 (adev-cli)',
    capabilities: {
      bugs: true,
      reqs: true,
      tasks: true,
      incidents: true,
      patrol: patrolEnabled,
    },

    describe() {
      return [
        `  [任务源: adev] AgileDev 敏捷系统（封装本机 adev-cli）`,
        `    自动巡检: ${patrolEnabled ? `开启（每 ${Math.round(patrolIntervalMs / 60000)} 分钟，只读提醒不自动改代码）` : '关闭（ADEV_PATROL_ENABLED=0，仅响应查询与 MCP 调用）'}`,
      ].join('\n');
    },

    async start(ctx) {
      // 注册零 Token 快捷群控/私聊指令：/bugs、/tasks、我的待办
      ctx.registerCommand(['/bugs', '/tasks', '我的待办'], async ({ text, reply }) => {
        const lower = String(text || '').trim().toLowerCase();
        const isTask = lower === '/tasks';
        const res = await listItems({ kind: isTask ? 'task' : 'bug', mine: true, size: 10 });
        if (!res.ok) {
          await reply(`查询敏捷系统失败：${res.error}`, { markdown: false });
          return true;
        }
        const rawList = Array.isArray(res.items)
          ? res.items
          : (Array.isArray(res.items?.items) ? res.items.items : (Array.isArray(res.items?.data) ? res.items.data : (Array.isArray(res.items?.list) ? res.items.list : [])));
        if (!rawList.length) {
          await reply(isTask ? '当前没有指派给你的待办开发任务。' : '当前没有指派给你的待办缺陷。', { markdown: false });
          return true;
        }
        const lines = [isTask ? `📋 我的开发任务（最近 ${rawList.length} 条）` : `🐛 我的缺陷（最近 ${rawList.length} 条）`];
        for (const it of rawList.slice(0, 8)) {
          const code = it.bug_no || it.code || it.req_no || it.id || '';
          const title = String(it.title || it.name || '未命名').slice(0, 36);
          const status = it.status_label || it.status || '';
          lines.push(`· ${code ? `[${code}] ` : ''}${title}${status ? `（${status}）` : ''}`);
        }
        await reply(lines.join('\n'), { markdown: false });
        return true;
      });

      // 受控定时巡检（默认关闭，遵守 V1.0「启动不代表自动改代码」红线）
      if (patrolEnabled) {
        ctx.setInterval(async () => {
          const res = await listItems({ kind: 'bug', mine: true, status: 'Pending', size: 10 });
          if (res.ok) {
            const list = Array.isArray(res.items) ? res.items : (res.items?.data || res.items?.list || []);
            console.log(`[tracker:adev 巡检] 当前指派给我的 Pending 缺陷数: ${Array.isArray(list) ? list.length : 0}`);
          } else {
            console.log(`[tracker:adev 巡检] 查询失败: ${res.error}`);
          }
        }, patrolIntervalMs);
      }
    },

    whoami,
    listProjects,
    listItems,
    showItem,
    addComment,
    createRequirement,
    updateRequirement,

    async stop() {},
  };
}

module.exports = {
  id: 'adev',
  name: 'AgileDev 敏捷系统 (adev-cli)',
  create: createAdevTracker,
  _internal: { inferKindFromId },
};
