#!/usr/bin/env node
/**
 * autofix-patrol 状态文件读写（零依赖，Node >= 18）
 *
 * 状态文件默认：<workspace>/.orchestration/automation/state.json
 * 若不存在则用 <workspace>/.autofix/state.json（目录存在时）。
 *
 * 去重键（detectKey）格式：
 *   <id>:<status>:<eventAt>
 *   - Pending  : eventAt = created_at
 *   - Reopened : eventAt = closed_at / resolved_at / created_at（上一次修复/关闭时间）
 * 这样同一缺陷被 QA 重开时 key 会变化，能再次处理；同时不会每轮重复处理
 * 已见过的 Pending 缺陷。
 *
 * 命令：
 *   node state.mjs read   [--workspace <dir>] [--json]
 *   node state.mjs init   [--workspace <dir>] [--project <id>] [--project-name <name>]
 *   node state.mjs enqueue --id <id> --code <CODE> [--title <t>] [--status Pending|Reopened]
 *                          [--key <detectKey>] [--project <id>] [--poll] [--force]
 *   node state.mjs dequeue --id <id> [--code <CODE>] [--result resolved|needs_human|failed|blocked]
 *                          [--note <text>] [--commits a,b,c] [--repo <path>]
 *   node state.mjs skip   --id <id> [--key <detectKey>] [--note <原因>]
 *   node state.mjs touch  [--poll]        # 只更新 lastPollAt（本轮无新缺陷也要写）
 *   node state.mjs lock   [--ttl 3600]   # 单实例锁：防止 cron 轮次重叠
 *   node state.mjs unlock
 *   node state.mjs prune  --active-ids 1,2,3
 *   node state.mjs stats
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || 'read';
const workspace = path.resolve(args.workspace || process.cwd());

function resolveStateFile() {
  if (args.state && args.state !== true) return path.resolve(workspace, String(args.state));
  const legacy = path.join(workspace, '.orchestration', 'automation', 'state.json');
  const alt = path.join(workspace, '.autofix', 'state.json');
  if (fs.existsSync(legacy)) return legacy;
  if (fs.existsSync(alt)) return alt;
  if (fs.existsSync(path.dirname(legacy))) return legacy;
  return legacy;
}

const stateFile = resolveStateFile();

function emptyState() {
  return {
    projectId: null,
    projectName: null,
    workspace,
    lastPollAt: null,
    queue: [],
    seen: [],
    seenKeys: [],
    processed: [],
  };
}

function readState() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return emptyState(); }
  const state = { ...emptyState(), ...raw };
  state.queue = Array.isArray(state.queue) ? state.queue : [];
  state.seen = Array.isArray(state.seen) ? state.seen : [];
  state.seenKeys = Array.isArray(state.seenKeys) ? state.seenKeys : [];
  state.processed = Array.isArray(state.processed) ? state.processed : [];
  state.workspace = state.workspace || workspace;
  return state;
}

function saveState(state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, stateFile);
  } catch {
    try { fs.unlinkSync(stateFile); } catch { /* noop */ }
    fs.renameSync(tmp, stateFile);
  }
}

function isoNow() { return new Date().toISOString(); }

function print(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function makeKey(id, status, eventAt) {
  return `${Number(id)}:${status || 'Pending'}:${eventAt || ''}`;
}

function cmdRead() {
  print({ ok: true, stateFile, state: readState() });
}

function cmdInit() {
  const state = readState();
  if (args.project && args.project !== true) state.projectId = Number(args.project);
  if (args['project-name'] && args['project-name'] !== true) state.projectName = String(args['project-name']);
  state.workspace = workspace;
  saveState(state);
  print({ ok: true, stateFile, state });
}

function cmdEnqueue() {
  const state = readState();
  const id = (args.id && args.id !== true) ? Number(args.id) : NaN;
  if (!Number.isFinite(id)) {
    print({ ok: false, error: '--id 必填且必须是数字' });
    process.exit(2);
  }
  const status = (args.status && args.status !== true) ? String(args.status) : 'Pending';
  const eventAt = args['event-at'] && args['event-at'] !== true ? String(args['event-at']) : '';
  const key = (args.key && args.key !== true) ? String(args.key) : makeKey(id, status, eventAt);
  const code = (args.code && args.code !== true) ? String(args.code) : '';
  const title = (args.title && args.title !== true) ? String(args.title) : '';

  if (!args.force) {
    const queued = state.queue.find((q) => Number(q.id) === id);
    if (queued) {
      if (queued.key && queued.key !== key) {
        // 入队后缺陷又被 QA 重开：更新队列项为最新状态，避免用旧的打回点修复。
        if (!state.seenKeys.includes(queued.key)) state.seenKeys.push(queued.key);
        queued.status = status;
        queued.key = key;
        if (code) queued.code = code;
        if (title) queued.title = title;
        queued.updatedAt = isoNow();
        if (!state.seenKeys.includes(key)) state.seenKeys.push(key);
        saveState(state);
        print({ ok: true, updated: true, reason: 'queued-status-changed', key, id, queued });
        return;
      }
      print({ ok: true, skipped: true, reason: 'already-queued', key, id });
      return;
    }
    if (state.seenKeys.includes(key)) {
      print({ ok: true, skipped: true, reason: 'seen-key', key, id });
      return;
    }
    // 兼容旧 playbook：Pending 只看 id 是否见过；Reopened 允许新 key 再次入队。
    if (status === 'Pending' && state.seen.map(Number).includes(id)) {
      print({ ok: true, skipped: true, reason: 'legacy-seen', key, id });
      return;
    }
  }

  state.queue.push({ id, code, title, status, key, detectedAt: isoNow() });
  if (!state.seen.map(Number).includes(id)) state.seen.push(id);
  if (!state.seenKeys.includes(key)) state.seenKeys.push(key);
  if (args.project && args.project !== true) state.projectId = Number(args.project);
  if (args['project-name'] && args['project-name'] !== true) state.projectName = String(args['project-name']);
  if (args.poll) state.lastPollAt = isoNow();
  saveState(state);
  print({ ok: true, enqueued: { id, code, title, status, key }, queueLength: state.queue.length });
}

function cmdDequeue() {
  const state = readState();
  const id = (args.id && args.id !== true) ? Number(args.id) : NaN;
  if (!Number.isFinite(id)) {
    print({ ok: false, error: '--id 必填且必须是数字' });
    process.exit(2);
  }
  const idx = state.queue.findIndex((q) => Number(q.id) === id);
  const item = idx >= 0 ? state.queue[idx] : null;
  if (idx >= 0) state.queue.splice(idx, 1);

  const entry = {
    id,
    code: (args.code && args.code !== true) ? String(args.code) : (item?.code || ''),
    result: (args.result && args.result !== true) ? String(args.result) : 'resolved',
    at: isoNow(),
  };
  if (args.note && args.note !== true) entry.note = String(args.note);
  if (args.commits && args.commits !== true) {
    entry.commits = String(args.commits).split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (args.repo && args.repo !== true) entry.repo = String(args.repo);
  state.processed.push(entry);
  saveState(state);
  print({ ok: true, removed: Boolean(item), processed: entry, queueLength: state.queue.length });
}

function cmdPrune() {
  const state = readState();
  if (!args['active-ids'] || args['active-ids'] === true) {
    print({ ok: false, error: '--active-ids 必填（逗号分隔的缺陷 id）；空值会清空整个队列，已拒绝执行' });
    process.exit(2);
  }
  const active = String(args['active-ids'])
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
  if (!active.length) {
    print({ ok: false, error: '--active-ids 没有解析出任何有效 id，已拒绝执行' });
    process.exit(2);
  }
  const before = state.queue.length;
  state.queue = state.queue.filter((q) => active.includes(Number(q.id)));
  saveState(state);
  print({ ok: true, removed: before - state.queue.length, queue: state.queue });
}

function cmdSkip() {
  const state = readState();
  const id = (args.id && args.id !== true) ? Number(args.id) : NaN;
  if (!Number.isFinite(id)) {
    print({ ok: false, error: '--id 必填且必须是数字' });
    process.exit(2);
  }
  const key = (args.key && args.key !== true) ? String(args.key) : null;
  if (key && !state.seenKeys.includes(key)) state.seenKeys.push(key);
  if (!state.seen.map(Number).includes(id)) state.seen.push(id);
  const before = state.queue.length;
  state.queue = state.queue.filter((q) => Number(q.id) !== id);
  state.processed.push({
    id,
    code: (args.code && args.code !== true) ? String(args.code) : '',
    result: 'skipped',
    note: (args.note && args.note !== true) ? String(args.note) : '用户要求跳过',
    at: isoNow(),
  });
  saveState(state);
  print({ ok: true, skipped: id, key, removedFromQueue: before - state.queue.length });
}

function cmdTouch() {
  const state = readState();
  state.lastPollAt = isoNow();
  if (args.project && args.project !== true) state.projectId = Number(args.project);
  if (args['project-name'] && args['project-name'] !== true) state.projectName = String(args['project-name']);
  saveState(state);
  print({ ok: true, lastPollAt: state.lastPollAt, stateFile });
}

function lockFile() {
  return path.join(path.dirname(stateFile), 'patrol.lock');
}

function cmdLock() {
  const rawTtl = Number(args.ttl && args.ttl !== true ? args.ttl : 3600);
  const ttlSec = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 3600;
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // 这是一个「租约锁」：不依赖持有进程的 pid（state.mjs 本身是短进程），
  // 只依赖开始时间 + TTL。正常结束时必须 unlock；崩溃时靠 TTL 自动过期。
  let existing = null;
  let parseFailed = false;
  try {
    existing = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') parseFailed = true;
  }

  if (existing) {
    const ageMs = Date.now() - new Date(existing.at || 0).getTime();
    const stale = !Number.isFinite(ageMs) || ageMs > ttlSec * 1000;
    if (!stale) {
      print({ ok: true, locked: true, owner: existing, ttlSec, lockFile: file });
      return;
    }
    try { fs.unlinkSync(file); } catch { /* noop */ }
  } else if (parseFailed) {
    // 锁文件存在但内容损坏：用文件 mtime 判断是否过期，避免永久卡死。
    let ageMs = ttlSec * 1000 + 1;
    try { ageMs = Date.now() - fs.statSync(file).mtimeMs; } catch { /* noop */ }
    if (ageMs <= ttlSec * 1000) {
      print({ ok: true, locked: true, owner: null, ttlSec, error: 'lock file malformed', lockFile: file });
      return;
    }
    try { fs.unlinkSync(file); } catch { /* noop */ }
  }

  const payload = { pid: process.pid, at: isoNow(), workspace, ttlSec };
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.closeSync(fd);
    print({ ok: true, locked: false, acquired: true, owner: payload, lockFile: file });
  } catch (err) {
    const owner = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } })();
    print({ ok: true, locked: true, acquired: false, owner, error: String(err.message || err), lockFile: file });
  }
}

function cmdUnlock() {
  const file = lockFile();
  try { fs.unlinkSync(file); print({ ok: true, unlocked: true, lockFile: file }); }
  catch (err) {
    if (err.code === 'ENOENT') print({ ok: true, unlocked: true, already: true, lockFile: file });
    else print({ ok: false, error: String(err.message || err), lockFile: file });
  }
}

function cmdStats() {
  const state = readState();
  const byResult = {};
  for (const p of state.processed) {
    const r = p.result || 'unknown';
    byResult[r] = (byResult[r] || 0) + 1;
  }
  print({
    ok: true,
    stateFile,
    projectId: state.projectId,
    projectName: state.projectName,
    lastPollAt: state.lastPollAt,
    queue: state.queue,
    counts: {
      queue: state.queue.length,
      seen: state.seen.length,
      seenKeys: state.seenKeys.length,
      processed: state.processed.length,
      byResult,
    },
  });
}

switch (command) {
  case 'read': cmdRead(); break;
  case 'init': cmdInit(); break;
  case 'enqueue': cmdEnqueue(); break;
  case 'dequeue': cmdDequeue(); break;
  case 'prune': cmdPrune(); break;
  case 'skip': cmdSkip(); break;
  case 'touch': cmdTouch(); break;
  case 'lock': cmdLock(); break;
  case 'unlock': cmdUnlock(); break;
  case 'stats': cmdStats(); break;
  default:
    print({ ok: false, error: `未知命令：${command}`, commands: ['read', 'init', 'enqueue', 'dequeue', 'skip', 'touch', 'lock', 'unlock', 'prune', 'stats'] });
    process.exit(2);
}
