const { spawn } = require('node:child_process');
const { extractJson, quoteShellArg } = require('../../../core/utils');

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

function runAdev(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const cmd = ['adev', ...args].join(' ');
    let stdout = '';
    let stderr = '';
    let finished = false;
    const child = spawn(cmd, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, error: `adev 命令超时: ${cmd}`, stdout, stderr });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, error: `无法启动 adev CLI: ${e.message}`, stdout, stderr });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const trimmed = stdout.trim();
      let json = null;
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try { json = JSON.parse(trimmed); } catch { json = extractJson(trimmed); }
      } else {
        json = extractJson(trimmed);
      }
      if (code !== 0) {
        return resolve({
          ok: false,
          error: (stderr || stdout || `adev 退出码 ${code}`).trim().slice(-300),
          stdout,
          stderr,
          json,
        });
      }
      resolve({ ok: true, stdout: trimmed, stderr: stderr.trim(), json });
    });
  });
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
    if (filter.project) args.push('--project', quoteShellArg(filter.project));
    if (filter.status) args.push('--status', quoteShellArg(filter.status));
    if (filter.assignee) args.push('--assignee', quoteShellArg(filter.assignee));
    if (filter.keyword) args.push('--keyword', quoteShellArg(filter.keyword));
    if (filter.size) args.push('--size', String(Number(filter.size) || 20));
    const r = await runAdev(args);
    if (!r.ok) return r;
    return { ok: true, kind: sub, items: r.json ?? r.stdout };
  }

  async function showItem(idOrCode, opts = {}) {
    const id = String(idOrCode || '').trim();
    if (!id) return { ok: false, error: '缺少任务或缺陷编号' };
    const sub = inferKindFromId(id, opts.kind);
    const args = [sub, 'show', quoteShellArg(id), '--json'];
    if (opts.downloadImages !== false && coreConfig.imageDir) {
      args.push('--images-dir', quoteShellArg(coreConfig.imageDir));
    }
    const r = await runAdev(args, 45000);
    if (!r.ok) return r;
    return { ok: true, kind: sub, id, item: r.json ?? r.stdout };
  }

  async function addComment(idOrCode, content, opts = {}) {
    const id = String(idOrCode || '').trim();
    const text = String(content || '').trim();
    if (!id || !text) return { ok: false, error: '缺少编号或评论内容' };
    const sub = inferKindFromId(id, opts.kind);
    if (sub !== 'bugs') {
      return { ok: false, error: `adev CLI 当前仅支持对 bugs 发表评论（目标类型: ${sub}）` };
    }
    return runAdev(['bugs', 'comment', quoteShellArg(id), '--content', quoteShellArg(text)]);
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

    async stop() {},
  };
}

module.exports = {
  id: 'adev',
  name: 'AgileDev 敏捷系统 (adev-cli)',
  create: createAdevTracker,
  _internal: { inferKindFromId },
};
