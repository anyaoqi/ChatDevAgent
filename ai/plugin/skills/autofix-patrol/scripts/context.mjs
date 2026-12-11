#!/usr/bin/env node
/**
 * autofix-patrol 上下文解析器（零依赖，Node >= 18）
 *
 * 目标：不写死「谁」「哪个项目」「哪个仓库」「哪条分支」「哪个 Orca run」。
 *  - 身份：adev me --json（由本机 adev API Key 决定）
 *  - 项目：参数 / 缓存 / 旧 state / 我名下缺陷的项目分布 / 名称匹配，逐级推断
 *  - 仓库：扫描工作区内的 git 仓库，按特征识别 frontend / backend / mobile
 *  - 分支：当前分支即开发分支；落在保护分支上则给出候选并提问
 *  - Orca：run-current → run-list → 缓存
 *
 * 用法：
 *   node context.mjs --workspace D:/Project/retail-admin-ui --json
 *   node context.mjs --workspace D:/Project/YNRM --json --save --set-project 36
 *   node context.mjs --json --set-dev-branch ynrm-admin-ui=feature/xxx
 *   node context.mjs --json --set-model <model>
 *   node context.mjs --json --clear-cache
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const PROTECTED = new Set(['test', 'master', 'main', 'dev', 'develop', 'release']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.worktrees', 'dist', 'build', 'target', 'out',
  'coverage', '.next', '.nuxt', 'vendor', '.idea', '.vscode', '.gradle',
]);

/* ------------------------------ CLI 参数 ------------------------------ */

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
const workspace = path.resolve(args.workspace || args.cwd || process.cwd());
const warnings = [];
const questions = [];

/* --------------------------- 跨平台命令执行 --------------------------- */

const WIN_META = /([()\][%!^"`<>&|;, *?])/g;
const WIN_EXTS = ['.exe', '.com', '.cmd', '.bat', '.ps1'];

function escapeCmdArg(arg) {
  let s = String(arg);
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = s.replace(/(\\*)$/, '$1$1');
  s = `"${s}"`;
  return s.replace(WIN_META, '^$1');
}

function findOnPath(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const ext of WIN_EXTS) {
    for (const dir of dirs) {
      const p = path.join(dir, cmd + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  for (const dir of dirs) {
    const p = path.join(dir, cmd);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function resolveCommand(cmd) {
  if (process.platform !== 'win32') return { file: cmd, kind: 'direct' };
  if (cmd.includes('/') || cmd.includes('\\') || path.isAbsolute(cmd)) {
    const abs = path.resolve(cmd);
    const file = fs.existsSync(abs) ? abs : cmd;
    return wrapWindows(file);
  }
  return wrapWindows(findOnPath(cmd) || cmd);
}

function wrapWindows(file) {
  const lower = String(file).toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { file: process.env.ComSpec || 'cmd.exe', kind: 'cmd', target: file };
  }
  if (lower.endsWith('.ps1')) {
    return {
      file: 'powershell.exe',
      kind: 'ps1',
      prefix: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    };
  }
  return { file, kind: 'direct' };
}

function execCapture(cmd, cmdArgs, opts = {}) {
  return new Promise((resolve) => {
    const resolved = resolveCommand(cmd);
    let spawnFile = resolved.file;
    let spawnArgs = cmdArgs;
    if (resolved.kind === 'cmd') {
      const line = [resolved.target, ...cmdArgs].map(escapeCmdArg).join(' ');
      spawnFile = resolved.file;
      spawnArgs = ['/d', '/s', '/c', `"${line}"`];
    } else if (resolved.kind === 'ps1') {
      spawnArgs = [...resolved.prefix, ...cmdArgs];
    }
    let child;
    try {
      child = spawn(spawnFile, spawnArgs, {
        cwd: opts.cwd,
        env: opts.env || process.env,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: resolved.kind === 'cmd',
      });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: String(err.message || err), error: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* noop */ }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } }, 2000);
      }, opts.timeoutMs)
      : null;
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code == null ? 1 : code), stdout, stderr, timedOut });
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`, error: err });
    });
  });
}

async function adev(adevArgs, timeoutMs = 60000) {
  const res = await execCapture('adev', adevArgs, { cwd: workspace, timeoutMs });
  let data = null;
  if (res.stdout && res.stdout.trim()) {
    try { data = JSON.parse(res.stdout.trim()); } catch { data = null; }
  }
  return { ...res, data };
}

async function git(dir, gitArgs, timeoutMs = 30000) {
  return execCapture('git', ['-C', dir, ...gitArgs], { cwd: workspace, timeoutMs });
}

/* ------------------------------ 工具函数 ------------------------------ */

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(file); } catch { /* noop */ }
    fs.renameSync(tmp, file);
  }
}

function parseTable(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (!trimmed || /^id\s+/i.test(trimmed)) continue;
    const m = trimmed.match(/^(\d+)\s+(.+?)\s{2,}(\S+)\s*$/);
    if (m) { rows.push({ id: Number(m[1]), name: m[2].trim(), status: m[3].trim() }); continue; }
    const m2 = trimmed.match(/^(\d+)\s+(.+?)\s*$/);
    if (m2) rows.push({ id: Number(m2[1]), name: m2[2].trim(), status: '' });
  }
  return rows;
}

function nowIso() { return new Date().toISOString(); }

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32'
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb;
}

/* ------------------------------ 状态目录 ------------------------------ */

function resolveStateDir() {
  const stateOpt = args['state-dir'] || args.stateDir;
  if (stateOpt && stateOpt !== true) return path.resolve(workspace, String(stateOpt));
  const legacy = path.join(workspace, '.orchestration', 'automation');
  const alt = path.join(workspace, '.autofix');
  if (fs.existsSync(legacy)) return legacy;
  if (fs.existsSync(alt)) return alt;
  return legacy;
}

const stateDir = resolveStateDir();
const specsDir = path.join(stateDir, 'specs');
const cachePath = path.join(stateDir, 'context.json');
const legacyStatePath = path.join(stateDir, 'state.json');
const legacyPlaybookPath = path.join(stateDir, 'bug-queue-playbook.md');

/* ------------------------------ 身份 ------------------------------ */

async function resolveIdentity() {
  const res = await adev(['me', '--json']);
  if (res.code !== 0 || !res.data || !res.data.id) {
    const why = (res.stderr || res.stdout || '').trim().slice(0, 300);
    warnings.push(`adev me 失败：${why || '未登录或 API Key 无效'}`);
    questions.push({
      code: 'auth',
      message: '敏捷系统身份不可用，请先登录或配置 API Key',
      options: ['adev login', 'adev config set-token agv1_xxx'],
    });
    return null;
  }
  return {
    id: res.data.id,
    username: res.data.username || '',
    nickname: res.data.nickname || res.data.username || '',
    position: res.data.position || '',
    role: res.data.role || '',
  };
}

/* ------------------------------ 项目 ------------------------------ */

async function listProjects() {
  const res = await adev(['projects'], 30000);
  if (res.code !== 0) {
    warnings.push(`adev projects 失败：${(res.stderr || res.stdout || '').trim().slice(0, 200)}`);
    return [];
  }
  const text = String(res.stdout || '').trim();
  // 当前 adev projects 输出的是表格；未来若支持 --json，这里也能直接解析。
  if (text.startsWith('[') || text.startsWith('{')) {
    const data = safeJson(text);
    const arr = Array.isArray(data) ? data : (data?.items || data?.projects || []);
    if (Array.isArray(arr) && arr.length) {
      return arr.map((p) => ({ id: Number(p.id), name: p.name || p.project_name || `项目 ${p.id}`, status: p.status || '' }));
    }
  }
  return parseTable(res.stdout);
}

function loadCache() {
  if (args['clear-cache']) {
    try { fs.unlinkSync(cachePath); } catch { /* noop */ }
    return {};
  }
  const cache = readJson(cachePath);
  if (!cache || typeof cache !== 'object') return {};
  return cache;
}

function projectIdFromLegacyState() {
  const st = readJson(legacyStatePath);
  if (st && st.projectId) return Number(st.projectId);
  if (st && Array.isArray(st.processed)) {
    for (let i = st.processed.length - 1; i >= 0; i -= 1) {
      if (st.processed[i] && st.processed[i].projectId) return Number(st.processed[i].projectId);
    }
  }
  return null;
}

function projectIdFromLegacyPlaybook() {
  try {
    const text = fs.readFileSync(legacyPlaybookPath, 'utf8');
    const m = text.match(/--project\s+(\d+)/i) || text.match(/projectId["'\s:]+(\d+)/i);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

async function mineProjectHints() {
  const res = await adev(['bugs', 'list', '--assignee', 'me', '--size', '200', '--json'], 60000);
  const items = Array.isArray(res.data) ? res.data : (res.data?.items || []);
  if (!items.length) return [];
  const counts = new Map();
  for (const b of items) {
    const id = Number(b.project_id);
    if (!id) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count);
}

function matchProject(token, projects) {
  if (!token) return null;
  const s = String(token).trim();
  if (/^\d+$/.test(s)) {
    const id = Number(s);
    const hit = projects.find((p) => p.id === id);
    return hit || { id, name: `项目 ${id}`, status: '' };
  }
  const lower = s.toLowerCase();
  return projects.find((p) => p.name.toLowerCase() === lower)
    || projects.find((p) => p.name.toLowerCase().includes(lower))
    || projects.find((p) => lower.includes(p.name.toLowerCase()))
    || null;
}

function fuzzyProject(projects) {
  const names = [path.basename(workspace), ...safeReaddir(workspace).filter((n) => {
    try { return fs.statSync(path.join(workspace, n)).isDirectory(); } catch { return false; }
  })].map((n) => String(n).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, ''));
  for (const p of projects) {
    const pn = p.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
    if (!pn) continue;
    for (const n of names) {
      if (!n) continue;
      if (n.includes(pn) || pn.includes(n)) return p;
    }
  }
  return null;
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

async function resolveProject(projects, cache) {
  const argToken = args.project || args['set-project'];
  if (argToken) {
    const hit = matchProject(argToken, projects);
    if (hit) return { ...hit, source: 'arg' };
    warnings.push(`--project ${argToken} 未在敏捷项目列表中匹配到，按原始值使用`);
    return { id: /^\d+$/.test(String(argToken)) ? Number(argToken) : null, name: String(argToken), source: 'arg' };
  }

  if (cache.projectId) {
    const hit = projects.find((p) => p.id === Number(cache.projectId));
    if (hit) return { ...hit, source: 'cache' };
    warnings.push(`缓存中的项目 ${cache.projectId} 已不在项目列表中`);
  }

  const legacyId = projectIdFromLegacyState() || projectIdFromLegacyPlaybook();
  if (legacyId) {
    const hit = projects.find((p) => p.id === Number(legacyId));
    if (hit) return { ...hit, source: 'legacy-state' };
  }

  const hints = await mineProjectHints();
  if (hints.length === 1) {
    const hit = projects.find((p) => p.id === hints[0].id);
    if (hit) return { ...hit, source: 'mine-bugs' };
  }

  const fuzzy = fuzzyProject(projects);
  if (fuzzy) return { ...fuzzy, source: 'fuzzy-name' };

  const options = (hints.length ? hints.map((h) => projects.find((p) => p.id === h.id)).filter(Boolean) : projects)
    .map((p) => ({ id: p.id, name: p.name }));
  questions.push({
    code: 'project',
    message: '无法确定当前工作区对应的敏捷项目，请指定 project id',
    options,
  });
  return null;
}

/* ------------------------------ 仓库 ------------------------------ */

function findRepos(root) {
  const found = [];
  const visited = new Set();
  function walk(dir, depth) {
    if (depth > 3 || visited.has(dir)) return;
    visited.add(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === '.git')) { found.push(dir); return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  }
  walk(path.resolve(root), 0);
  return found;
}

function detectRole(dir) {
  const has = (rel) => fs.existsSync(path.join(dir, rel));
  if (has('pom.xml') || has('build.gradle') || has('build.gradle.kts') || has('go.mod') || has('Cargo.toml')) {
    return 'backend';
  }
  const pkg = readJson(path.join(dir, 'package.json'));
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  if (has('manifest.json') || has('pages.json') || has('src/manifest.json') || has('src/pages.json')
    || deps['@dcloudio/uni-app']) {
    return 'mobile';
  }
  if (deps.vue || deps.react || deps['@angular/core'] || deps.svelte
    || has('src/views') || has('vite.config.ts') || has('vite.config.js') || has('src/App.vue')) {
    return 'frontend';
  }
  if (pkg) return 'frontend';
  return 'unknown';
}

function remoteInfo(dir) {
  const res = execCaptureSyncGit(dir, ['remote', '-v']);
  const lines = String(res.stdout || '').split(/\r?\n/).filter((l) => l.trim());
  // 优先 origin，避免 upstream/fork 等其他 remote 抢先。
  const line = lines.find((l) => /^origin\s/.test(l)) || lines[0] || '';
  const m = line.match(/^(\S+)\s+(\S+)/);
  return m ? { remote: m[1], url: m[2].replace(/\.git$/, '') } : { remote: 'origin', url: '' };
}

function execCaptureSyncGit(dir, gitArgs) {
  // 仓库发现阶段需要同步拿 remote，规模很小，用 spawnSync 简化。
  return spawnSync('git', ['-C', dir, ...gitArgs], { encoding: 'utf8', windowsHide: true });
}

function repoName(dir, remoteUrl) {
  if (remoteUrl) {
    const base = remoteUrl.split('/').filter(Boolean).pop();
    if (base) return base;
  }
  return path.basename(dir);
}

function parseRepoMap(value) {
  const map = {};
  if (!value || value === true) return map;
  for (const part of String(value).split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const idx = piece.indexOf('=');
    if (idx > 0) map[piece.slice(0, idx).trim()] = piece.slice(idx + 1).trim();
    else map['*'] = piece;
  }
  return map;
}

async function inspectRepo(dir, cache) {
  const branchRes = await git(dir, ['branch', '--show-current']);
  const branch = (branchRes.stdout || '').trim();
  const remote = remoteInfo(dir);
  const name = repoName(dir, remote.url);

  const devMap = parseRepoMap(args['set-dev-branch']) || {};
  const testMap = parseRepoMap(args['set-test-branch']) || {};
  const cachedDev = cache.devBranches || {};
  const cachedTest = cache.testBranches || {};

  const devBranch = devMap[name] || devMap['*'] || cachedDev[name] || branch;
  const testBranch = testMap[name] || testMap['*'] || cachedTest[name] || 'test';

  const localTest = await git(dir, ['branch', '--list', testBranch]);
  const remoteTest = await git(dir, ['branch', '-r', '--list', `${remote.remote}/${testBranch}`]);
  const testExists = Boolean((localTest.stdout || '').trim() || (remoteTest.stdout || '').trim());

  const dirtyRes = await git(dir, ['status', '--porcelain']);
  const dirty = String(dirtyRes.stdout || '').split(/\r?\n/).filter(Boolean).length;

  const repo = {
    path: dir,
    name,
    role: detectRole(dir),
    remote: remote.remote,
    remoteUrl: remote.url,
    branch,
    devBranch,
    devBranchSource: devMap[name] || devMap['*'] ? 'arg' : (cachedDev[name] ? 'cache' : 'current'),
    testBranch,
    testBranchExists: testExists,
    protectedBranch: PROTECTED.has(devBranch),
    dirtyFiles: dirty,
  };

  if (!branch) {
    warnings.push(`${name} 处于 detached HEAD，无法确定开发分支`);
  }
  if (repo.protectedBranch) {
    const candidatesRes = await git(dir, ['branch', '--sort=-committerdate', '--format=%(refname:short)']);
    const candidates = String(candidatesRes.stdout || '').split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !PROTECTED.has(s) && s !== testBranch)
      .slice(0, 8);
    questions.push({
      code: 'devBranch',
      repo: name,
      message: `${name} 当前分支 ${devBranch || '(空)'} 是保护分支，请指定开发分支`,
      options: candidates,
    });
  }
  if (!testExists) {
    warnings.push(`${name} 未找到测试分支 ${remote.remote}/${testBranch}（本地/远端均无）`);
  }
  if (devBranch && branch && devBranch !== branch) {
    warnings.push(`${name} 当前在 ${branch}，开发分支应为 ${devBranch}；提交前必须先切回`);
  }
  return repo;
}

/* ------------------------------ Orca ------------------------------ */

function extractRunId(data) {
  if (!data) return null;
  if (typeof data === 'string') return data.startsWith('run_') ? data : null;
  if (data.id && String(data.id).startsWith('run_')) return data.id;
  if (data.run_id) return data.run_id;
  if (data.runId) return data.runId;
  if (data.run && typeof data.run === 'object') return extractRunId(data.run);
  return null;
}

function listFrom(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['items', 'runs', 'data', 'list']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

async function resolveOrca(cache) {
  const result = { available: false, run: null, source: null, error: null, cachedRun: cache.orcaRun || null };

  if (args['set-orca-run'] && args['set-orca-run'] !== true) {
    return { ...result, run: String(args['set-orca-run']), source: 'arg' };
  }

  const current = await execCapture('orca', ['orchestration', 'run-current', '--json'], {
    cwd: workspace, timeoutMs: 15000,
  });
  if (current.code === 0) {
    const id = extractRunId(safeJson(current.stdout));
    if (id) return { ...result, available: true, run: id, source: 'current' };
  }

  const listed = await execCapture('orca', ['orchestration', 'run-list', '--json'], {
    cwd: workspace, timeoutMs: 20000,
  });
  if (listed.code === 0) {
    const data = safeJson(listed.stdout);
    const runs = listFrom(data);
    const scored = runs.map((r) => {
      const where = r.workspace || r.cwd || r.home || r.project_path || '';
      return { run: r, match: where ? samePath(where, workspace) : false };
    });
    const hit = scored.find((s) => s.match) || scored[0];
    const id = extractRunId(hit?.run) || extractRunId(data);
    if (id) return { ...result, available: true, run: id, source: hit?.match ? 'list-workspace' : 'list-first' };
  }

  const errText = `${current.stderr || ''}\n${listed.stderr || ''}`.trim();
  const error = errText.split(/\r?\n/).find((l) => l.trim()) || 'orca CLI 不可用';
  if (cache.orcaRun) {
    return {
      ...result,
      available: false,
      run: cache.orcaRun,
      source: 'cache',
      error: `Orca 当前不可用，沿用缓存 run：${error}`,
    };
  }
  return { ...result, error };
}

function safeJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  if (!fs.existsSync(workspace)) {
    console.log(JSON.stringify({ ok: false, error: `工作区不存在：${workspace}` }, null, 2));
    process.exit(2);
  }

  const cache = loadCache();
  const identity = await resolveIdentity();
  const projects = await listProjects();
  const project = await resolveProject(projects, cache);
  if (project?.source === 'fuzzy-name') {
    warnings.push(`项目是按名称模糊匹配的（${project.name} / id ${project.id}），请确认；不对就用 --set-project 覆盖`);
  }

  const repoDirs = findRepos(workspace);
  const repos = [];
  for (const dir of repoDirs) {
    repos.push(await inspectRepo(dir, cache));
  }
  if (!repos.length) {
    warnings.push('工作区内没有发现 git 仓库');
    questions.push({
      code: 'workspace',
      message: '当前工作区不是 git 仓库，也没有发现子仓库，请确认 --workspace',
      options: [],
    });
  }

  const primary = repos.find((r) => r.role === 'frontend') || repos.find((r) => r.role === 'mobile') || repos[0] || null;

  const orca = await resolveOrca(cache);
  if (!orca.available && orca.run) {
    warnings.push(`Orca 当前不可用，沿用已配置的 run ${orca.run}；派 worker 前需启动 Orca，或降级为主 Agent 直接修改。`);
  } else if (!orca.available) {
    warnings.push(`Orca 不可用：${orca.error || '未找到 run'}。可直接由主 Agent 修改，或启动 Orca 后重试。`);
  }

  const modelArg = (args.model && args.model !== true)
    ? String(args.model)
    : ((args['set-model'] && args['set-model'] !== true) ? String(args['set-model']) : null);
  const workerModel = modelArg || process.env.AUTOFIX_WORKER_MODEL || cache.workerModel || null;

  const devBranches = {};
  const testBranches = {};
  for (const r of repos) {
    // 不要把「当前恰好在保护分支」当成开发分支写进缓存；
    // 只保存显式指定（arg）或已有缓存（cache）的分支。
    if (r.devBranch && (r.devBranchSource === 'arg' || r.devBranchSource === 'cache')) {
      devBranches[r.name] = r.devBranch;
    }
    if (r.testBranch && r.testBranchExists) testBranches[r.name] = r.testBranch;
  }

  const shouldSave = Boolean(args.save || args['set-project'] || args['set-dev-branch']
    || args['set-test-branch'] || args['set-orca-run'] || args['set-model'] || args['set-assignee']);

  let saved = null;
  if (shouldSave) {
    const next = {
      version: 1,
      workspace,
      projectId: project ? project.id : (cache.projectId || null),
      projectName: project ? project.name : (cache.projectName || null),
      assigneeId: identity ? identity.id : (cache.assigneeId || null),
      assigneeName: identity ? identity.nickname : (cache.assigneeName || null),
      assigneeFilter: (args['set-assignee'] && args['set-assignee'] !== true)
        ? String(args['set-assignee'])
        : (cache.assigneeFilter || null),
      devBranches,
      testBranches,
      orcaRun: orca.run || cache.orcaRun || null,
      workerModel: workerModel || cache.workerModel || null,
      updatedAt: nowIso(),
    };
    writeJsonAtomic(cachePath, next);
    saved = cachePath;
  }

  const assigneeFilter = (args.assignee && args.assignee !== true)
    ? String(args.assignee)
    : ((args['set-assignee'] && args['set-assignee'] !== true)
      ? String(args['set-assignee'])
      : (cache.assigneeFilter || 'me'));

  const out = {
    ok: Boolean(identity && project && repos.length),
    generatedAt: nowIso(),
    workspace,
    identity,
    assignee: {
      filter: assigneeFilter,
      id: identity ? identity.id : null,
      name: identity ? identity.nickname : null,
      isMe: assigneeFilter === 'me'
        || Boolean(identity && (assigneeFilter === identity.nickname || assigneeFilter === identity.username)),
    },
    projects,
    project,
    repos,
    primaryRepo: primary,
    stateDir,
    specsDir,
    cachePath,
    orca,
    workerModel,
    limits: {
      maxWorkers: 4,
      workHours: '09:30-18:30',
      workDays: [1, 2, 3, 4, 5],
    },
    saved,
    warnings: [...new Set(warnings)],
    questions,
  };

  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: String(err && err.stack ? err.stack : err) }, null, 2));
  process.exit(1);
});
