const fs = require('node:fs');
const path = require('node:path');
const { spawnCapture } = require('../utils');

const BASE_FIXED_BRANCHES = new Set(['master', 'main', 'test', 'dev', 'develop', 'release', 'head']);

function isFixedBranch(branchName, extraProtected = []) {
  const b = String(branchName || '').trim().toLowerCase();
  if (!b) return true;
  if (BASE_FIXED_BRANCHES.has(b)) return true;
  return extraProtected.some((x) => String(x || '').trim().toLowerCase() === b);
}

async function execGit(args, cwd, timeoutMs = 60000) {
  const res = await spawnCapture('git', args, {
    cwd,
    timeoutMs,
    label: `git ${args.slice(0, 3).join(' ')}`,
  });
  return {
    ok: res.ok,
    code: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    error: res.error,
  };
}

function sanitizeSegment(str, fallback = 'task') {
  const s = String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return s || fallback;
}

function todayYYMMDD() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(-2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function parseWorktreeList(stdout) {
  const entries = [];
  let cur = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cur) { entries.push(cur); cur = null; }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice(9).trim(), head: '', branch: '', detached: false, bare: false, locked: false, lockReason: '', prunable: false, pruneReason: '' };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line === 'detached') {
      cur.detached = true;
    } else if (cur && line === 'bare') {
      cur.bare = true;
    } else if (cur && line.startsWith('locked')) {
      cur.locked = true;
      cur.lockReason = line.slice(6).trim();
    } else if (cur && line.startsWith('prunable')) {
      cur.prunable = true;
      cur.pruneReason = line.slice(8).trim();
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function parsePorcelainStatus(stdout) {
  const files = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let filePart = line.slice(3).trim();
    if (filePart.includes(' -> ')) filePart = filePart.split(' -> ').pop().trim();
    filePart = filePart.replace(/^"|"$/g, '').replace(/\\/g, '/');
    if (filePart) files.push(filePart);
  }
  return [...new Set(files)];
}

function assertSafeGitRef(ref, label = 'branch') {
  const s = String(ref || '').trim();
  if (!s) {
    return { ok: false, error: `${label} 不能为空` };
  }
  if (
    s.startsWith('-')
    || s.startsWith('/')
    || s.endsWith('/')
    || s.endsWith('.')
    || s.endsWith('.lock')
    || s.includes('..')
    || s.includes('@{')
    || s.includes('//')
    || /[\x00-\x20\x7f~^:?*[\]\\]/.test(s)
  ) {
    return { ok: false, error: `非法的 Git ${label} 名称: ${s}` };
  }
  return { ok: true, ref: s };
}

async function hasOriginRemote(repoPath) {
  const r = await execGit(['remote', 'get-url', 'origin'], repoPath, 10000);
  return r.ok && Boolean(r.stdout.trim());
}

async function refExists(repoPath, ref) {
  const r = await execGit(['rev-parse', '--verify', '--quiet', ref], repoPath, 10000);
  return r.ok;
}

async function resolveBaseStartPoint(repoPath, baseBranch, hasOrigin) {
  const candidates = [];
  if (baseBranch) {
    if (hasOrigin) candidates.push(`origin/${baseBranch}`);
    candidates.push(baseBranch);
  }
  for (const def of ['master', 'main']) {
    if (hasOrigin) candidates.push(`origin/${def}`);
    candidates.push(def);
  }
  for (const ref of [...new Set(candidates)]) {
    if (await refExists(repoPath, ref)) return ref;
  }
  return 'HEAD';
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function safeMtimeMs(p) {
  try { return fs.statSync(p).mtimeMs || 0; } catch { return 0; }
}

function resolveWorktreeGitDir(wtPath) {
  try {
    const dotGit = path.join(wtPath, '.git');
    const st = fs.statSync(dotGit);
    if (!st.isFile()) return '';
    const raw = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(raw);
    if (!m) return '';
    return path.resolve(wtPath, m[1].trim());
  } catch {
    return '';
  }
}

async function getWorktreeActivityMs(wtPath, repoPath, headSha) {
  let best = safeMtimeMs(wtPath);
  best = Math.max(best, safeMtimeMs(path.join(wtPath, '.git')));
  const gitDir = resolveWorktreeGitDir(wtPath);
  if (gitDir) {
    // 不读取 index 的 mtime，因为只读 git status 也会刷新 index 时间戳
    best = Math.max(
      best,
      safeMtimeMs(path.join(gitDir, 'HEAD')),
      safeMtimeMs(path.join(gitDir, 'logs', 'HEAD')),
    );
  }
  if (headSha && repoPath) {
    const ct = await execGit(['show', '-s', '--format=%ct', headSha], repoPath, 8000);
    if (ct.ok) {
      const sec = Number(ct.stdout.trim());
      if (Number.isFinite(sec) && sec > 0) best = Math.max(best, sec * 1000);
    }
  }
  return best;
}

async function isCommitSafeOnRemote(repoPath, headSha) {
  if (!headSha) return false;
  const r = await execGit(['branch', '-r', '--contains', headSha], repoPath, 15000);
  return Boolean(r.ok && r.stdout.trim());
}

module.exports = {
  BASE_FIXED_BRANCHES,
  isFixedBranch,
  execGit,
  sanitizeSegment,
  todayYYMMDD,
  parseWorktreeList,
  parsePorcelainStatus,
  hasOriginRemote,
  assertSafeGitRef,
  refExists,
  resolveBaseStartPoint,
  isPidAlive,
  safeMtimeMs,
  resolveWorktreeGitDir,
  getWorktreeActivityMs,
  isCommitSafeOnRemote,
};
