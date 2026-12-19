const fs = require('node:fs');
const path = require('node:path');
const { migrateLegacyDataFile, safeAtomicWriteFile } = require('./utils');

// 任务登记表：以「任务」作为多 Agent × 多群隔离与加锁的唯一单位。
// - 只有在真正开启编码工作区（wt open / wt register / task create）时才创建活跃开发任务，
//   纯查代码/问答不污染任务表；
// - 支持 externalId（如敏捷单号 #1024 / REQ-1024 / BUG-2031），A 群和 B 群提同一单号自动归并到同一任务；
// - 文件路径统一归一化为 `<repoName>:<relPath>`，消除不同 Worktree 绝对路径前缀导致的重叠漏报。
function createTaskRegistry(config) {
  const defaultChannel = config.defaultChannel || 'weaver-oa';
  if (config.weaverDir && !config.disableLegacyMigration) {
    migrateLegacyDataFile(config.tasksFile, [path.join(config.weaverDir, 'tasks.json')]);
  }
  let tasks = [];
  let dirtyInit = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(config.tasksFile, 'utf8'));
    if (Array.isArray(parsed)) tasks = parsed;
  } catch { tasks = []; }

  // 启动时没有任何正在执行的回合：将上次遗留的 running / 旧版 active 统一归为 idle，杜绝僵尸「进行中」任务
  for (const t of tasks) {
    if (t && (t.status === 'running' || t.status === 'active')) {
      t.status = 'idle';
      dirtyInit = true;
    }
  }

  function pruneClosedTasks() {
    const active = [];
    const closed = [];
    const now = Date.now();
    const maxClosedAgeMs = 30 * 86400000;
    for (const t of tasks) {
      if (!t) continue;
      if (t.status === 'done' || t.status === 'abandoned') {
        closed.push(t);
      } else {
        active.push(t);
      }
    }
    if (closed.length <= 200) return;
    closed.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
    const keptClosed = closed
      .filter((t, idx) => idx < 200 && (idx < 50 || now - Number(t.updatedAt || t.createdAt || now) <= maxClosedAgeMs));
    tasks = [...active, ...keptClosed];
  }

  function save() {
    try {
      pruneClosedTasks();
      safeAtomicWriteFile(config.tasksFile, JSON.stringify(tasks, null, 2));
    } catch (e) {
      console.error('[ERROR] 写任务登记表失败', config.tasksFile, e.message);
    }
  }
  if (dirtyInit) save();

  // 「进行中」严格指：当前此刻有 Agent 回合正在修改该任务（status === 'running'）
  function isRunning(t) {
    return Boolean(t && t.status === 'running');
  }

  // 「可关联/可返工」指：尚未关闭归档（running 或 idle），可通过单号/任务号续接原 Worktree
  function isOpen(t) {
    return Boolean(t && (t.status === 'running' || t.status === 'idle')
      && Date.now() - Number(t.updatedAt || 0) <= config.taskIdleMs);
  }

  function newId() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const prefix = `T${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`;
    let maxNum = 0;
    for (const t of tasks) {
      if (t && typeof t.id === 'string' && t.id.startsWith(prefix)) {
        const n = Number(t.id.slice(prefix.length));
        if (Number.isFinite(n) && n > maxNum) maxNum = n;
      }
    }
    return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
  }

  // 从消息或引用文本中提取显式任务号（T20261210-001）或敏捷单号（#1024 / REQ-1024 / BUG-2031）
  function extractRefs(text = '') {
    const s = String(text || '');
    const taskIds = [...new Set((s.match(/\bT\d{8}-\d{3,}\b/gi) || []).map((x) => x.toUpperCase()))];
    const extMatches = s.match(/(?:(?:REQ|BUG|TASK|STORY|ISSUE)[-_]?\d+|#\d{2,8})\b/gi) || [];
    const externalIds = [...new Set(extMatches.map((x) => x.toUpperCase()))];
    return { taskIds, externalIds };
  }

  function normalizeExternalId(raw) {
    return String(raw || '').trim().toUpperCase();
  }

  // 把 Worktree 绝对路径 / 仓库绝对路径 / 相对路径 归一化为 `<repoName>:<relPath>`（或无仓库时的标准化路径）
  function canonicalizeFile(rawPath, ctx = {}) {
    let s = String(rawPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!s) return '';
    // 已是 `<repoName>:<relPath>` 格式（注意排除 Windows 盘符 C:/...）
    if (/^[A-Za-z0-9._-]+:[^/\\]/.test(s) && !/^[A-Za-z]:/.test(s)) {
      const idx = s.indexOf(':');
      return `${s.slice(0, idx).toLowerCase()}:${s.slice(idx + 1).replace(/^\.\//, '').toLowerCase()}`;
    }
    const lower = s.toLowerCase();
    const candidates = [];
    if (ctx.worktreePath && ctx.repoName) {
      candidates.push({ prefix: String(ctx.worktreePath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), repo: ctx.repoName });
    }
    if (ctx.repoPath && ctx.repoName) {
      candidates.push({ prefix: String(ctx.repoPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), repo: ctx.repoName });
    }
    if (ctx.worktrees && typeof ctx.worktrees === 'object') {
      for (const [rName, info] of Object.entries(ctx.worktrees)) {
        const wtP = typeof info === 'string' ? info : info?.path;
        const rpP = typeof info === 'object' ? info?.repoPath : '';
        if (wtP) candidates.push({ prefix: String(wtP).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), repo: rName });
        if (rpP) candidates.push({ prefix: String(rpP).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), repo: rName });
      }
    }
    for (const c of candidates) {
      if (lower === c.prefix) return `${c.repo.toLowerCase()}:.`;
      if (lower.startsWith(`${c.prefix}/`)) {
        return `${c.repo.toLowerCase()}:${lower.slice(c.prefix.length + 1)}`;
      }
    }
    if (ctx.repoName && !/^[a-z]:\//i.test(lower) && !lower.startsWith('/')) {
      const cleanRel = lower.replace(/^\.\//, '');
      const repoPrefix = `${ctx.repoName.toLowerCase()}/`;
      return cleanRel.startsWith(repoPrefix)
        ? `${ctx.repoName.toLowerCase()}:${cleanRel.slice(repoPrefix.length)}`
        : `${ctx.repoName.toLowerCase()}:${cleanRel}`;
    }
    return lower.replace(/^\.\//, '');
  }

  function addChatToTask(task, channel, chatId) {
    if (!chatId) return;
    if (!Array.isArray(task.chats)) task.chats = [];
    const ch = channel || defaultChannel;
    const cid = String(chatId);
    if (!task.chats.some((c) => c.channel === ch && c.chatId === cid)) {
      task.chats.push({ channel: ch, chatId: cid });
    }
  }

  function get(id) {
    if (!id) return null;
    const key = String(id).trim().toUpperCase();
    return tasks.find((t) => t.id.toUpperCase() === key) || null;
  }

  function findByExternalId(externalId) {
    const ext = normalizeExternalId(externalId);
    if (!ext) return null;
    return tasks.find((t) => isOpen(t) && normalizeExternalId(t.externalId) === ext) || null;
  }

  function findByWorktreePath(wtPath) {
    const target = path.resolve(String(wtPath || '')).toLowerCase();
    for (const t of tasks) {
      if (!t.worktrees || typeof t.worktrees !== 'object') continue;
      for (const [repoName, info] of Object.entries(t.worktrees)) {
        const p = typeof info === 'string' ? info : info?.path;
        if (p && path.resolve(p).toLowerCase() === target) return { task: t, repoName, info };
      }
    }
    return null;
  }

  // 创建或按 taskId / externalId 关联已有活跃任务
  function createOrAttach({
    taskId = '',
    externalId = '',
    agentId = '_default',
    channel = defaultChannel,
    chatId = '',
    summary = '',
    projects = [],
  } = {}) {
    const now = Date.now();
    let t = taskId ? get(taskId) : null;
    if (!t && externalId) {
      t = findByExternalId(externalId);
    }
    if (t) {
      t.status = 'running';
      addChatToTask(t, channel, chatId);
      if (externalId && !t.externalId) t.externalId = normalizeExternalId(externalId);
      if (Array.isArray(projects) && projects.length) {
        t.projects = [...new Set([...(t.projects || []), ...projects])];
      }
      if (summary && !t.summary) t.summary = String(summary).slice(0, 120);
      t.updatedAt = now;
      save();
      return { task: t, created: false };
    }

    t = {
      id: newId(),
      externalId: normalizeExternalId(externalId),
      agentId: String(agentId || '_default'),
      channel: channel || defaultChannel,
      chatId: String(chatId || ''),
      chats: chatId ? [{ channel: channel || defaultChannel, chatId: String(chatId) }] : [],
      summary: String(summary || '').slice(0, 120),
      projects: [...new Set(Array.isArray(projects) ? projects : [])],
      status: 'running',
      branch: '',
      worktrees: {},
      files: [],
      mergedTo: {},
      createdAt: now,
      updatedAt: now,
    };
    tasks.push(t);
    console.log(`[任务] 新建 ${t.id}${t.externalId ? ` (${t.externalId})` : ''} agent=${t.agentId} 群=${t.chatId || '-'}: ${t.summary}`);
    save();
    return { task: t, created: true };
  }

  function overlapPair(a, b) {
    if (!a || !b) return false;
    // 带仓库前缀时，不同仓库绝不重叠
    const ai = a.indexOf(':');
    const bi = b.indexOf(':');
    if (ai > 0 && bi > 0) {
      if (a.slice(0, ai) !== b.slice(0, bi)) return false;
      const ar = a.slice(ai + 1);
      const br = b.slice(bi + 1);
      return ar === br || ar.startsWith(`${br}/`) || br.startsWith(`${ar}/`);
    }
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  function findOverlaps(task) {
    const mine = (task.files || []).map((f) => canonicalizeFile(f, { worktrees: task.worktrees })).filter(Boolean);
    const out = [];
    for (const o of tasks) {
      if (o.id === task.id || !isRunning(o)) continue;
      const hit = [];
      for (const f of (o.files || [])) {
        const nf = canonicalizeFile(f, { worktrees: o.worktrees });
        if (mine.some((m) => overlapPair(m, nf))) hit.push(nf);
      }
      if (hit.length) {
        out.push({ taskId: o.id, externalId: o.externalId || '', agentId: o.agentId, chatId: o.chatId, summary: o.summary, files: [...new Set(hit)] });
      }
    }
    return out;
  }

  function update(id, patch = {}) {
    const t = get(id);
    if (!t) return null;
    if (typeof patch.branch === 'string' && patch.branch) t.branch = patch.branch;
    if (typeof patch.externalId === 'string' && patch.externalId) t.externalId = normalizeExternalId(patch.externalId);
    if (typeof patch.summary === 'string' && patch.summary) t.summary = patch.summary.slice(0, 120);
    if (patch.worktrees && typeof patch.worktrees === 'object') {
      t.worktrees = { ...(t.worktrees || {}), ...patch.worktrees };
    }
    if (patch.mergedTo && typeof patch.mergedTo === 'object') {
      t.mergedTo = { ...(t.mergedTo || {}), ...patch.mergedTo };
    }
    if (Array.isArray(patch.projects) && patch.projects.length) {
      t.projects = [...new Set([...(t.projects || []), ...patch.projects])];
    }
    if (Array.isArray(patch.files)) {
      const normalized = patch.files
        .map((f) => canonicalizeFile(f, { repoName: patch.repoName, worktrees: t.worktrees }))
        .filter(Boolean);
      t.files = [...new Set([...(t.files || []), ...normalized])];
    }
    if (['running', 'idle', 'done', 'abandoned'].includes(patch.status)) t.status = patch.status;
    else if (patch.status === 'active') t.status = 'running';
    t.updatedAt = Date.now();
    save();
    return t;
  }

  // 当某个 Agent 在某个群里的执行回合结束时，将其名下 running 任务自动置为 idle（已改完，不再算并行进行中）
  function markTurnIdle({ agentId = '_default', channel = defaultChannel, chatId = '' } = {}) {
    let changed = false;
    const now = Date.now();
    for (const t of tasks) {
      if (!isRunning(t)) continue;
      if (t.agentId !== String(agentId || '_default')) continue;
      const chats = Array.isArray(t.chats) ? t.chats : [{ channel: t.channel, chatId: t.chatId }];
      const matchChat = !chatId || chats.some((c) => c.chatId === String(chatId) && (!channel || c.channel === channel));
      if (matchChat) {
        t.status = 'idle';
        t.updatedAt = now;
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  // status: 'running'（当前正在修改，默认）| 'open'（running + idle 未归档）| 'idle' | 'done' | 'abandoned' | 'all'
  function list({ status = 'running', agentId = '', chatId = '', channel = '', project = '' } = {}) {
    const st = status === 'active' ? 'running' : status;
    return tasks.filter((t) => {
      if (st === 'running' && !isRunning(t)) return false;
      else if (st === 'open' && !isOpen(t)) return false;
      else if (st && !['running', 'open', 'all'].includes(st) && t.status !== st) return false;
      if (agentId && t.agentId !== agentId) return false;
      if (chatId) {
        const chats = Array.isArray(t.chats) ? t.chats : [{ channel: t.channel, chatId: t.chatId }];
        const hit = chats.some((c) => c.chatId === String(chatId) && (!channel || c.channel === channel));
        if (!hit) return false;
      }
      if (project && !(t.projects || []).includes(project)) return false;
      return true;
    });
  }

  function listInProjects(projectKeys = [], excludeIds = [], status = 'running') {
    const pSet = new Set(projectKeys || []);
    const ex = new Set(excludeIds || []);
    return list({ status }).filter((t) => !ex.has(t.id)
      && (pSet.size === 0 || (t.projects || []).some((p) => pSet.has(p))));
  }

  // 兼容旧方法名
  function othersInProjects(task) {
    return listInProjects(task.projects || [], [task.id]);
  }

  // 从本条消息及引用中匹配可能指向的已有任务
  function matchReferencedTasks(text = '', refContent = '') {
    const combined = `${text || ''}\n${refContent || ''}`;
    const { taskIds, externalIds } = extractRefs(combined);
    const matched = [];
    const seen = new Set();
    for (const tid of taskIds) {
      const t = get(tid);
      if (t && !seen.has(t.id)) { matched.push(t); seen.add(t.id); }
    }
    for (const eid of externalIds) {
      const t = findByExternalId(eid);
      if (t && !seen.has(t.id)) { matched.push(t); seen.add(t.id); }
    }
    return { matched, taskIds, externalIds };
  }

  return {
    createOrAttach,
    get,
    findByExternalId,
    findByWorktreePath,
    update,
    markTurnIdle,
    list,
    listInProjects,
    othersInProjects,
    findOverlaps,
    extractRefs,
    matchReferencedTasks,
    canonicalizeFile,
  };
}

module.exports = { createTaskRegistry };
