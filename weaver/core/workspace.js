const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const FIXED_BRANCHES = new Set(['master', 'main', 'test', 'dev', 'develop', 'release', 'head']);

function execGit(args, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    const child = spawn('git', args, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, code: -1, stdout, stderr, error: `git 超时: git ${args.slice(0, 3).join(' ')}` });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr, error: `无法启动 git: ${e.message}` });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        stdout,
        stderr,
        error: code === 0 ? null : ((stderr || stdout).trim().slice(-400) || `git 退出码 ${code}`),
      });
    });
  });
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
      cur = { path: line.slice(9).trim(), head: '', branch: '', detached: false, bare: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line === 'detached') {
      cur.detached = true;
    } else if (cur && line === 'bare') {
      cur.bare = true;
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

// 托管 Worktree 与多 Agent 防冲突引擎（同时通吃 OpenMausBot 与 Orca）：
// 1. open:       拿 git:<repo> 锁 → fetch → 按规范生成不撞名分支 → 从最新 master 建专属 Worktree → 自动放锁
// 2. register:   登记外部已建好的 Worktree（如 Orca worktree create / orchestration 产出的 Worktree）
// 3. check:      直接跑 git worktree list --porcelain 扫描同仓库全部活跃 Worktree 的真实 git diff + status，
//                零漏报检测跨 Agent / 跨 Orca Worker / 跨群文件冲突，并检查原仓库是否干净
// 4. mergeTest:  拿 merge:<repo> 锁 → 在独立集成 Worktree（detached HEAD）串行合并到 test → 冲突自动 abort 交人工
// 5. close:      标记任务完成/放弃、释放全部锁，可选清理 Worktree
function createWorkspaceManager({ config, groupManager, agentManager, taskRegistry, lockManager }) {
  // 列出 groups.json 中登记的全部合法业务仓库（防止越界改到无关目录）
  function listRegisteredRepos() {
    const cfg = groupManager.loadGroupsConfig();
    const out = [];
    const seen = new Set();
    for (const [projKey, proj] of Object.entries(cfg.projects || {})) {
      for (const r of (proj.repos || [])) {
        if (!r || !r.path) continue;
        const abs = path.resolve(r.path);
        const name = path.basename(abs);
        const key = abs.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          projectKey: projKey,
          projectName: proj.name || projKey,
          role: r.role || '',
          name,
          path: abs,
        });
      }
    }
    return out;
  }

  function resolveRepo(selector, agentId = '') {
    const sel = String(selector || '').trim();
    if (!sel) return { ok: false, error: '缺少必填参数 repo（仓库名或路径）' };
    const all = listRegisteredRepos();
    const selLower = sel.toLowerCase();
    const selAbs = path.resolve(sel).toLowerCase();

    const matches = all.filter((r) => r.name.toLowerCase() === selLower
      || r.path.toLowerCase() === selAbs
      || `${r.projectKey}:${r.role}`.toLowerCase() === selLower);

    if (!matches.length) {
      return {
        ok: false,
        error: `仓库「${sel}」不在 groups.json 白名单中（可选: ${all.map((r) => r.name).join(', ') || '无'}）`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: `仓库名「${sel}」匹配到多个路径，请传完整路径: ${matches.map((m) => m.path).join(', ')}`,
      };
    }
    const repo = matches[0];

    // 若 Agent 在 agents.json 中配置了 repos 白名单，严格校验
    if (agentId && agentManager) {
      const a = agentManager.getById(agentId);
      if (a && Array.isArray(a.repos) && a.repos.length) {
        const allowed = a.repos.some((ar) => ar.toLowerCase() === repo.name.toLowerCase()
          || path.resolve(ar).toLowerCase() === repo.path.toLowerCase());
        if (!allowed) {
          return {
            ok: false,
            error: `Agent「${agentId}」无权修改仓库「${repo.name}」（允许范围: ${a.repos.join(', ')}）`,
          };
        }
      }
    }

    if (!fs.existsSync(repo.path)) {
      return { ok: false, error: `本地仓库目录不存在: ${repo.path}` };
    }
    return { ok: true, repo };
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

  async function pickUniqueBranch(repoPath, desired, taskId) {
    const clean = String(desired || '').trim().replace(/^refs\/heads\//, '');
    if (!clean || FIXED_BRANCHES.has(clean.toLowerCase())) {
      throw new Error(`禁止使用固定分支名作为开发分支: ${clean || '(空)'}`);
    }
    const wtList = parseWorktreeList((await execGit(['worktree', 'list', '--porcelain'], repoPath, 15000)).stdout);
    const takenBranches = new Set(wtList.map((w) => w.branch).filter(Boolean));

    const isTaken = async (name) => {
      if (takenBranches.has(name)) return true;
      if (await refExists(repoPath, `refs/heads/${name}`)) return true;
      if (await refExists(repoPath, `refs/remotes/origin/${name}`)) return true;
      return false;
    };

    if (!(await isTaken(clean))) return clean;
    const tag = sanitizeSegment(taskId, 't');
    const withTask = `${clean}-${tag}`;
    if (!(await isTaken(withTask))) return withTask;
    for (let i = 2; i <= 50; i++) {
      const candidate = `${withTask}-${i}`;
      if (!(await isTaken(candidate))) return candidate;
    }
    throw new Error(`无法为分支 ${clean} 分配唯一名称`);
  }

  async function buildDesiredBranch(repoPath, { branch, type = 'feature', module = '', version = '', user = '', desc = '' }) {
    if (branch) return String(branch).trim();
    const bType = type === 'fix' ? 'fix' : 'feature';
    let author = user;
    if (!author) {
      const r = await execGit(['config', 'user.name'], repoPath, 5000);
      author = r.ok ? r.stdout.trim() : 'dev';
    }
    const parts = [
      module ? sanitizeSegment(module, '') : '',
      version ? sanitizeSegment(version, '') : '',
      sanitizeSegment(author, 'dev'),
      desc ? sanitizeSegment(desc, '') : todayYYMMDD(),
    ].filter(Boolean);
    return `${bType}/${parts.join('-')}`;
  }

  function isIgnoredWorktree(wtPath) {
    const integrateBase = path.resolve(config.worktreeRoot, '_integrate').toLowerCase();
    const p = path.resolve(wtPath).toLowerCase();
    if (p === integrateBase || p.startsWith(`${integrateBase}${path.sep}`)) return true;
    const norm = p.replace(/\\/g, '/');
    // 跳过 Orca 内部临时预备/暂存目录，避免误报冲突和撑爆输出
    if (norm.includes('/.orca-preparing/') || norm.endsWith('/.orca-preparing')) return true;
    return false;
  }

  // 扫描单个仓库下所有活跃 Worktree（包括 wt open、Orca worktree create、Orca 编排子 Worker）的真实改动文件
  async function scanRepoWorktrees(repo, baseBranch = 'master') {
    const wtListRes = await execGit(['worktree', 'list', '--porcelain'], repo.path, 20000);
    if (!wtListRes.ok) {
      return { ok: false, repo: repo.name, error: wtListRes.error, worktrees: [], conflicts: [], warnings: [] };
    }
    const allWts = parseWorktreeList(wtListRes.stdout);
    const hasOrigin = await hasOriginRemote(repo.path);
    const baseRef = await resolveBaseStartPoint(repo.path, baseBranch, hasOrigin);
    const mainPathLower = path.resolve(repo.path).toLowerCase();

    const warnings = [];
    const scanned = [];
    const fileIndex = new Map(); // canonicalFile -> [{ taskId, agentId, branch, path, source }]

    for (const w of allWts) {
      if (!w.path || !fs.existsSync(w.path)) continue;
      const absLower = path.resolve(w.path).toLowerCase();
      if (isIgnoredWorktree(w.path)) continue;

      if (absLower === mainPathLower) {
        // 顺带巡检原始仓库是否被误改（忽略 .orca 元数据目录）
        const st = await execGit(['status', '--porcelain'], w.path, 15000);
        const dirty = (st.ok ? parsePorcelainStatus(st.stdout) : [])
          .filter((f) => !/^\s*\.orca(\/|$)/.test(f));
        if (dirty.length) {
          warnings.push({
            type: 'original_repo_dirty',
            repo: repo.name,
            path: w.path,
            branch: w.branch,
            dirtyCount: dirty.length,
            files: dirty.slice(0, 10),
          });
        }
        continue;
      }

      const linked = taskRegistry.findByWorktreePath(w.path);
      const task = linked?.task || null;
      // 已归档任务（done/abandoned）如果工作区仍在磁盘上，仍检查未合并改动，但标注状态
      const st = await execGit(['status', '--porcelain', '-uall'], w.path, 15000);
      const dirtyFiles = st.ok ? parsePorcelainStatus(st.stdout) : [];

      const diff = await execGit(['diff', '--name-only', `${baseRef}...HEAD`], w.path, 15000);
      const committedFiles = diff.ok
        ? diff.stdout.split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean)
        : [];

      const realFiles = [...new Set([...dirtyFiles, ...committedFiles])];
      const plannedForRepo = task
        ? (task.files || [])
            .map((f) => taskRegistry.canonicalizeFile(f, { repoName: repo.name, worktreePath: w.path, repoPath: repo.path }))
            .filter((f) => f.startsWith(`${repo.name.toLowerCase()}:`))
            .map((f) => f.slice(repo.name.length + 1))
        : [];

      const entry = {
        repo: repo.name,
        path: path.resolve(w.path),
        branch: w.branch || '(detached)',
        taskId: task ? task.id : '',
        externalId: task?.externalId || '',
        agentId: task ? task.agentId : 'external/orca',
        taskStatus: task ? task.status : 'external',
        summary: task?.summary || '',
        fileCount: realFiles.length,
        dirtyCount: dirtyFiles.length,
        files: realFiles.slice(0, 30),
        filesTruncated: realFiles.length > 30,
        plannedFiles: plannedForRepo.slice(0, 30),
      };
      scanned.push(entry);

      // 只把「正在并行修改中」的 Worktree 计入实时冲突检测：
      // 1) weaver 管理的任务：仅 status === 'running'（已改完归 idle 的不阻断新任务）
      // 2) 未登记的外部/Orca Worktree：仅存在未提交改动（dirtyFiles.length > 0）才视为正在修改
      const isActivelyEditing = task ? task.status === 'running' : dirtyFiles.length > 0;
      if (!isActivelyEditing) continue;

      const allTouched = new Set([...realFiles, ...plannedForRepo]);
      for (const rel of allTouched) {
        const canonical = `${repo.name.toLowerCase()}:${rel.toLowerCase()}`;
        if (!fileIndex.has(canonical)) fileIndex.set(canonical, []);
        fileIndex.get(canonical).push({
          taskId: entry.taskId || `wt:${path.basename(entry.path)}`,
          externalId: entry.externalId,
          agentId: entry.agentId,
          branch: entry.branch,
          path: entry.path,
          source: realFiles.includes(rel) ? 'git_diff' : 'planned',
        });
      }
    }

    const conflicts = [];
    for (const [canonical, owners] of fileIndex.entries()) {
      if (owners.length >= 2) {
        conflicts.push({
          file: canonical,
          repo: repo.name,
          owners,
        });
      }
    }

    return { ok: true, repo: repo.name, baseRef, worktrees: scanned, conflicts, warnings };
  }

  // 1. 托管创建/复用任务专属 Worktree（支持新建分支，也支持 --existing-branch 检出已有未上线功能分支修测试 Bug）
  async function open({
    taskId = '',
    externalId = '',
    agentId = '_default',
    channel = 'weaver-oa',
    chatId = '',
    summary = '',
    repo: repoSelector = '',
    type = 'feature',
    desc = '',
    branch = '',
    existingBranch = '',
    baseBranch = 'master',
    module = '',
    version = '',
    user = '',
    waitMs = 60000,
    signal = null,
  } = {}) {
    const resolved = resolveRepo(repoSelector, agentId);
    if (!resolved.ok) return resolved;
    const { repo } = resolved;

    const cleanExisting = String(existingBranch || '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
    if (cleanExisting && FIXED_BRANCHES.has(cleanExisting.toLowerCase())) {
      return { ok: false, error: `禁止检出固定分支进行开发: ${cleanExisting}` };
    }

    const { task, created } = taskRegistry.createOrAttach({
      taskId,
      externalId,
      agentId,
      channel,
      chatId,
      summary,
      projects: [repo.projectKey],
    });

    const existingWt = task.worktrees?.[repo.name];
    const existingPath = typeof existingWt === 'string' ? existingWt : existingWt?.path;
    if (existingPath && fs.existsSync(existingPath)) {
      const scan = await scanRepoWorktrees(repo, baseBranch);
      return {
        ok: true,
        reused: true,
        taskCreated: created,
        taskId: task.id,
        externalId: task.externalId || '',
        repo: repo.name,
        repoPath: repo.path,
        branch: (typeof existingWt === 'object' ? existingWt.branch : '') || task.branch,
        worktreePath: existingPath,
        otherActiveWorktrees: (scan.worktrees || []).filter((w) => path.resolve(w.path).toLowerCase() !== path.resolve(existingPath).toLowerCase() && (w.taskStatus === 'running' || (w.taskStatus === 'external' && w.dirtyCount > 0))),
        conflicts: scan.conflicts || [],
        warnings: scan.warnings || [],
      };
    }

    const wtPath = path.resolve(config.worktreeRoot, task.id, repo.name);
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });

    let lockRes;
    try {
      lockRes = await lockManager.withLock(`git:${repo.name}`, task.id, async () => {
      const hasOrigin = await hasOriginRemote(repo.path);
      let fetchWarning = '';
      if (hasOrigin) {
        const fetched = await execGit(['fetch', 'origin', '--prune'], repo.path, 60000);
        if (!fetched.ok) fetchWarning = `git fetch origin 失败（改用本地基线）: ${fetched.error}`;
      }

      let finalBranch = '';
      let startPoint = '';
      let mainRepoReleasedTo = '';
      let syncWarning = '';
      if (cleanExisting) {
        // 检出已有未上线功能分支到任务专属 Worktree
        const wtList = parseWorktreeList((await execGit(['worktree', 'list', '--porcelain'], repo.path, 15000)).stdout);
        const occupied = wtList.find((w) => w.branch === cleanExisting);
        if (occupied) {
          const isMainRepo = path.resolve(occupied.path).toLowerCase() === path.resolve(repo.path).toLowerCase();
          if (!isMainRepo) {
            throw new Error(`已有分支 ${cleanExisting} 当前已在其他工作区 ${occupied.path} 检出，禁止重复检出；如属同一任务请传 taskId 复用原 Worktree`);
          }
          // 原始仓库刚好停在该分支上：仅当工作区完全干净（忽略 .orca）时，安全将原始仓库切回 master/main 或 detached HEAD 以让出该分支
          const st = await execGit(['status', '--porcelain'], repo.path, 15000);
          const dirty = (st.ok ? parsePorcelainStatus(st.stdout) : [])
            .filter((f) => !/^\s*\.orca(\/|$)/.test(f));
          if (dirty.length) {
            throw new Error(`已有分支 ${cleanExisting} 当前在原始仓库 (${repo.path}) 检出且存在 ${dirty.length} 个未提交改动（${dirty.slice(0, 5).join(', ')}），请先处理原仓库改动，不要擅自另开新分支`);
          }
          const takenByOthers = new Set(
            wtList
              .filter((w) => path.resolve(w.path).toLowerCase() !== path.resolve(repo.path).toLowerCase())
              .map((w) => w.branch)
              .filter(Boolean)
          );
          let switched = false;
          for (const fallback of ['master', 'main']) {
            if (takenByOthers.has(fallback)) continue;
            if (await refExists(repo.path, `refs/heads/${fallback}`)) {
              const co = await execGit(['checkout', fallback], repo.path, 20000);
              if (co.ok) {
                mainRepoReleasedTo = fallback;
                switched = true;
                break;
              }
            }
          }
          if (!switched) {
            const co = await execGit(['checkout', '--detach', 'HEAD'], repo.path, 20000);
            if (!co.ok) {
              throw new Error(`原始仓库正占用分支 ${cleanExisting} 且无法安全切出: ${co.error}`);
            }
            mainRepoReleasedTo = 'detached HEAD';
          }
          console.log(`[Worktree] 原始仓库 ${repo.name} 工作区干净，已自动切至 ${mainRepoReleasedTo} 以让出 ${cleanExisting}`);
        }
        const hasLocal = await refExists(repo.path, `refs/heads/${cleanExisting}`);
        const hasRemote = hasOrigin && await refExists(repo.path, `refs/remotes/origin/${cleanExisting}`);
        if (!hasLocal && !hasRemote) {
          throw new Error(`未找到已有分支 ${cleanExisting}（本地和 origin 均不存在）`);
        }
        const addArgs = hasLocal
          ? ['worktree', 'add', wtPath, cleanExisting]
          : ['worktree', 'add', '-b', cleanExisting, '--track', wtPath, `origin/${cleanExisting}`];
        const added = await execGit(addArgs, repo.path, 60000);
        if (!added.ok) throw new Error(`检出已有分支 Worktree 失败: ${added.error}`);
        // 若本地分支与远端同名分支同时存在，安全尝试一次 ff-only 同步最新代码（不破坏本地未推提交）
        if (hasLocal && hasRemote) {
          const ff = await execGit(['merge', '--ff-only', `origin/${cleanExisting}`], wtPath, 30000);
          if (!ff.ok) {
            syncWarning = `本地分支 ${cleanExisting} 与 origin/${cleanExisting} 存在分叉或本地未推提交，已保留本地代码未强行快进`;
          }
        }
        finalBranch = cleanExisting;
        startPoint = hasRemote ? `origin/${cleanExisting}` : cleanExisting;
      } else {
        startPoint = await resolveBaseStartPoint(repo.path, baseBranch, hasOrigin);
        const desired = await buildDesiredBranch(repo.path, { branch, type, module, version, user, desc });
        finalBranch = await pickUniqueBranch(repo.path, desired, task.id);

        const added = await execGit(['worktree', 'add', '-b', finalBranch, wtPath, startPoint], repo.path, 60000);
        if (!added.ok) {
          throw new Error(`git worktree add 失败: ${added.error}`);
        }
      }

      taskRegistry.update(task.id, {
        branch: task.branch || finalBranch,
        projects: [repo.projectKey],
        worktrees: {
          [repo.name]: {
            path: wtPath,
            branch: finalBranch,
            repoPath: repo.path,
            baseBranch: cleanExisting ? cleanExisting : startPoint.replace(/^origin\//, ''),
            driver: 'weaver-git',
          },
        },
      });
      return { finalBranch, startPoint, fetchWarning, mainRepoReleasedTo, syncWarning };
    }, { ttlMs: 5 * 60 * 1000, waitMs, signal });
    } catch (e) {
      return { ok: false, error: e.message, taskId: task.id, repo: repo.name };
    }

    if (!lockRes.ok) {
      return { ok: false, error: 'lock_failed', lockError: lockRes.lockError, taskId: task.id };
    }

    const { finalBranch, startPoint, fetchWarning, mainRepoReleasedTo, syncWarning } = lockRes.value;
    const scan = await scanRepoWorktrees(repo, baseBranch);
    console.log(`[Worktree] 任务 ${task.id} ${cleanExisting ? '检出已有分支' : '创建'} ${repo.name} 分支=${finalBranch} 目录=${wtPath}`);

    return {
      ok: true,
      reused: false,
      mode: cleanExisting ? 'existing_branch' : 'new_branch',
      taskCreated: created,
      taskId: task.id,
      externalId: task.externalId || '',
      repo: repo.name,
      repoPath: repo.path,
      baseRef: startPoint,
      branch: finalBranch,
      worktreePath: wtPath,
      mainRepoReleasedTo: mainRepoReleasedTo || undefined,
      syncWarning: syncWarning || undefined,
      fetchWarning: fetchWarning || undefined,
      otherActiveWorktrees: (scan.worktrees || []).filter((w) => path.resolve(w.path).toLowerCase() !== wtPath.toLowerCase() && (w.taskStatus === 'running' || (w.taskStatus === 'external' && w.dirtyCount > 0))),
      conflicts: scan.conflicts || [],
      warnings: scan.warnings || [],
    };
  }

  // 2. 登记外部已建好的 Worktree（如 Orca worktree create / Orca 编排 Worker）
  async function register({
    taskId = '',
    externalId = '',
    agentId = '_default',
    channel = 'weaver-oa',
    chatId = '',
    summary = '',
    repo: repoSelector = '',
    worktreePath = '',
    branch = '',
  } = {}) {
    const wtAbs = path.resolve(String(worktreePath || ''));
    if (!worktreePath || !fs.existsSync(wtAbs)) {
      return { ok: false, error: `worktreePath 不存在: ${worktreePath}` };
    }
    const resolved = resolveRepo(repoSelector, agentId);
    if (!resolved.ok) return resolved;
    const { repo } = resolved;

    let actualBranch = branch;
    if (!actualBranch) {
      const br = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], wtAbs, 10000);
      if (br.ok) actualBranch = br.stdout.trim();
    }
    const { task, created } = taskRegistry.createOrAttach({
      taskId,
      externalId,
      agentId,
      channel,
      chatId,
      summary,
      projects: [repo.projectKey],
    });
    taskRegistry.update(task.id, {
      branch: task.branch || actualBranch,
      projects: [repo.projectKey],
      worktrees: {
        [repo.name]: {
          path: wtAbs,
          branch: actualBranch,
          repoPath: repo.path,
          baseBranch: 'master',
          driver: 'external',
        },
      },
    });
    const scan = await scanRepoWorktrees(repo);
    return {
      ok: true,
      taskCreated: created,
      taskId: task.id,
      repo: repo.name,
      branch: actualBranch,
      worktreePath: wtAbs,
      conflicts: scan.conflicts || [],
      warnings: scan.warnings || [],
    };
  }

  // 3. 真实 Git Diff 碰撞检测（可按 taskId、repo 或全局扫描）
  async function check({ taskId = '', repo: repoSelector = '' } = {}) {
    const targetRepos = [];
    const seen = new Set();
    const pushRepo = (r) => {
      if (!r) return;
      const k = r.path.toLowerCase();
      if (!seen.has(k)) { seen.add(k); targetRepos.push(r); }
    };

    if (repoSelector) {
      const res = resolveRepo(repoSelector);
      if (!res.ok) return res;
      pushRepo(res.repo);
    } else if (taskId) {
      const task = taskRegistry.get(taskId);
      if (!task) return { ok: false, error: `未找到任务: ${taskId}` };
      for (const rName of Object.keys(task.worktrees || {})) {
        const res = resolveRepo(rName);
        if (res.ok) pushRepo(res.repo);
      }
      if (!targetRepos.length) {
        // 还没建 Worktree 时，按所属项目扫描全部关联仓库
        for (const r of listRegisteredRepos()) {
          if ((task.projects || []).includes(r.projectKey)) pushRepo(r);
        }
      }
    } else {
      for (const r of listRegisteredRepos()) {
        if (fs.existsSync(r.path)) pushRepo(r);
      }
    }

    const worktrees = [];
    const conflicts = [];
    const warnings = [];
    for (const r of targetRepos) {
      const scan = await scanRepoWorktrees(r);
      if (!scan.ok) {
        warnings.push({ type: 'scan_failed', repo: r.name, error: scan.error });
        continue;
      }
      worktrees.push(...scan.worktrees);
      conflicts.push(...scan.conflicts);
      warnings.push(...scan.warnings);
    }

    const relevantConflicts = taskId
      ? conflicts.filter((c) => c.owners.some((o) => o.taskId === taskId))
      : conflicts;

    return {
      ok: true,
      taskId: taskId || undefined,
      reposScanned: targetRepos.map((r) => r.name),
      hasConflicts: relevantConflicts.length > 0,
      conflicts: relevantConflicts,
      allConflicts: conflicts,
      worktrees,
      warnings,
    };
  }

  // 4. 串行提测合入 test/dev（独立集成 Worktree + detached HEAD，绝不动原始仓库；冲突自动 abort）
  async function mergeTest({
    taskId = '',
    repo: repoSelector = '',
    branch = '',
    targetBranch = 'test',
    push = true,
    dryRun = false,
    waitMs = 25000,
    signal = null,
  } = {}) {
    const target = String(targetBranch || 'test').trim();
    if (!['test', 'dev'].includes(target)) {
      return { ok: false, error: `只允许托管合入 test 或 dev，禁止自动合入 ${target}（生产上线必须人工批准）` };
    }

    const task = taskId ? taskRegistry.get(taskId) : null;
    if (taskId && !task) return { ok: false, error: `未找到任务: ${taskId}` };

    // 推断仓库与分支
    let resolvedRepoSelector = repoSelector;
    if (!resolvedRepoSelector && task) {
      const repoNames = Object.keys(task.worktrees || {});
      if (repoNames.length === 1) resolvedRepoSelector = repoNames[0];
    }
    const resolved = resolveRepo(resolvedRepoSelector, task?.agentId || '');
    if (!resolved.ok) return resolved;
    const { repo } = resolved;

    const wtInfo = task?.worktrees?.[repo.name];
    const wtPath = typeof wtInfo === 'string' ? wtInfo : (wtInfo?.path || '');
    const sourceBranch = String(branch || (typeof wtInfo === 'object' ? wtInfo.branch : '') || task?.branch || '').trim();
    if (!sourceBranch) return { ok: false, error: '无法确定待合并的任务分支（请传 --branch 或先 wt open）' };
    if (FIXED_BRANCHES.has(sourceBranch.toLowerCase())) {
      return { ok: false, error: `禁止将固定分支 ${sourceBranch} 合入 ${target}` };
    }

    // 合并前检查任务 Worktree 必须已提交干净
    if (wtPath && fs.existsSync(wtPath)) {
      const st = await execGit(['status', '--porcelain'], wtPath, 15000);
      const dirty = st.ok ? parsePorcelainStatus(st.stdout) : [];
      if (dirty.length) {
        return {
          ok: false,
          error: 'dirty_worktree',
          message: `任务 Worktree 还有 ${dirty.length} 个未提交改动，请先 commit 后再合入 ${target}`,
          dirtyFiles: dirty,
          worktreePath: wtPath,
        };
      }
    }

    const owner = task ? task.id : `merge:${sourceBranch}`;
    let mergeLockRes;
    try {
      mergeLockRes = await lockManager.withLock(`merge:${repo.name}`, owner, async () => {
      const integratePath = path.resolve(config.worktreeRoot, '_integrate', repo.name);
      fs.mkdirSync(path.dirname(integratePath), { recursive: true });

      // 准备独立集成 Worktree（只在建/fetch 阶段短暂持 git 锁）
      const prep = await lockManager.withLock(`git:${repo.name}`, owner, async () => {
        const hasOrigin = await hasOriginRemote(repo.path);
        if (hasOrigin) {
          const f = await execGit(['fetch', 'origin', '--prune'], repo.path, 60000);
          if (!f.ok) throw new Error(`git fetch origin 失败: ${f.error}`);
        }
        const targetRef = (hasOrigin && await refExists(repo.path, `origin/${target}`))
          ? `origin/${target}`
          : (await refExists(repo.path, `refs/heads/${target}`) ? target : '');
        if (!targetRef) throw new Error(`仓库 ${repo.name} 中不存在目标分支 ${target} 或 origin/${target}`);

        if (!fs.existsSync(integratePath)) {
          const add = await execGit(['worktree', 'add', '--detach', integratePath, targetRef], repo.path, 60000);
          if (!add.ok) throw new Error(`创建集成 Worktree 失败: ${add.error}`);
        }
        return { hasOrigin, targetRef };
      }, { ttlMs: 5 * 60 * 1000, waitMs: 30000, signal });

      if (!prep.ok) {
        return { ok: false, error: 'git_lock_failed', lockError: prep.lockError };
      }

      const { hasOrigin, targetRef } = prep.value;
      // 清理上次可能遗留的中间状态，再切到最新目标分支（detached HEAD 永不与原仓库检出冲突）
      await execGit(['merge', '--abort'], integratePath, 10000);
      await execGit(['reset', '--hard'], integratePath, 15000);
      await execGit(['clean', '-fd'], integratePath, 15000);
      const co = await execGit(['checkout', '--detach', targetRef], integratePath, 20000);
      if (!co.ok) return { ok: false, error: `集成区检出 ${targetRef} 失败: ${co.error}` };

      const mergeMsg = `merge: 合并 ${sourceBranch} 到 ${target}${task ? ` (${task.id}${task.externalId ? ' ' + task.externalId : ''})` : ''}`;
      const mg = await execGit(['merge', '--no-ff', sourceBranch, '-m', mergeMsg], integratePath, 60000);
      if (!mg.ok) {
        const cf = await execGit(['diff', '--name-only', '--diff-filter=U'], integratePath, 15000);
        const st = await execGit(['status', '--short'], integratePath, 15000);
        const conflictFiles = cf.ok ? cf.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
        await execGit(['merge', '--abort'], integratePath, 15000);
        return {
          ok: false,
          error: 'merge_conflict',
          repo: repo.name,
          branch: sourceBranch,
          targetBranch: target,
          conflictFiles,
          status: st.stdout.trim(),
          message: `合并 ${sourceBranch} → ${target} 存在冲突（已自动 merge --abort 并释放合并锁），请分析冲突方案后等待人工确认。`,
        };
      }

      const headRes = await execGit(['rev-parse', 'HEAD'], integratePath, 10000);
      const commit = headRes.ok ? headRes.stdout.trim() : '';

      if (dryRun) {
        await execGit(['reset', '--hard', targetRef], integratePath, 15000);
        return {
          ok: true,
          dryRun: true,
          cleanMerge: true,
          merged: false,
          pushed: false,
          repo: repo.name,
          branch: sourceBranch,
          targetBranch: target,
        };
      }

      let pushed = false;
      if (push && hasOrigin) {
        const ps = await execGit(['push', 'origin', `HEAD:refs/heads/${target}`], integratePath, 60000);
        if (!ps.ok) {
          return {
            ok: false,
            error: 'push_failed',
            repo: repo.name,
            branch: sourceBranch,
            targetBranch: target,
            message: `合并成功但推送 origin/${target} 失败（可能有人刚推了新提交，请重试）: ${ps.error}`,
          };
        }
        pushed = true;
      } else if (!hasOrigin) {
        // 无远端时（如本地联调/单测）：确认目标分支未被其他 Worktree 检出后前推本地 ref
        const wts = parseWorktreeList((await execGit(['worktree', 'list', '--porcelain'], repo.path, 10000)).stdout);
        const checkedOut = wts.find((w) => w.branch === target);
        if (checkedOut) {
          return {
            ok: false,
            error: 'local_target_checked_out',
            message: `无远端仓库且本地 ${target} 分支正被 ${checkedOut.path} 检出，无法直接更新本地 ref`,
          };
        }
        const upd = await execGit(['update-ref', `refs/heads/${target}`, commit], repo.path, 10000);
        if (!upd.ok) return { ok: false, error: `更新本地分支 ${target} 失败: ${upd.error}` };
      }

      if (task) {
        taskRegistry.update(task.id, {
          mergedTo: {
            [repo.name]: { targetBranch: target, branch: sourceBranch, commit, pushed, at: Date.now() },
          },
        });
      }
      console.log(`[合并] ${repo.name}: ${sourceBranch} -> ${target} 成功 commit=${commit.slice(0, 8)} pushed=${pushed}`);
      return {
        ok: true,
        merged: true,
        pushed,
        commit,
        repo: repo.name,
        branch: sourceBranch,
        targetBranch: target,
      };
    }, { ttlMs: 15 * 60 * 1000, waitMs, signal });
    } catch (e) {
      return { ok: false, error: e.message, repo: repo.name };
    }

    if (!mergeLockRes.ok) {
      return { ok: false, error: 'lock_busy', lockError: mergeLockRes.lockError, repo: repo.name };
    }
    return mergeLockRes.value;
  }

  // 5. 关闭/收尾任务（自动释放该任务的全部锁；可选移除 Worktree）
  async function close({ taskId = '', status = 'done', removeWorktree = false, force = false } = {}) {
    const task = taskRegistry.get(taskId);
    if (!task) return { ok: false, error: `未找到任务: ${taskId}` };
    const finalStatus = status === 'abandoned' ? 'abandoned' : 'done';
    taskRegistry.update(task.id, { status: finalStatus });
    lockManager.releaseAllByOwner(task.id);

    const removed = [];
    const removeErrors = [];
    if (removeWorktree) {
      for (const [repoName, info] of Object.entries(task.worktrees || {})) {
        const wtPath = typeof info === 'string' ? info : info?.path;
        const repoPath = typeof info === 'object' ? info?.repoPath : '';
        if (!wtPath || !fs.existsSync(wtPath) || !repoPath || !fs.existsSync(repoPath)) continue;
        try {
          const lr = await lockManager.withLock(`git:${repoName}`, task.id, async () => {
            const args = ['worktree', 'remove'];
            if (force) args.push('--force');
            args.push(wtPath);
            const rm = await execGit(args, repoPath, 30000);
            if (!rm.ok) throw new Error(rm.error);
          }, { ttlMs: 2 * 60 * 1000, waitMs: 30000 });
          if (lr.ok) removed.push({ repo: repoName, path: wtPath });
          else removeErrors.push({ repo: repoName, error: lr.lockError?.error || 'remove_failed' });
        } catch (e) {
          removeErrors.push({ repo: repoName, error: e.message });
        }
      }
      // 清理空任务目录
      const taskDir = path.resolve(config.worktreeRoot, task.id);
      try {
        if (fs.existsSync(taskDir) && fs.readdirSync(taskDir).length === 0) fs.rmdirSync(taskDir);
      } catch { /* 忽略 */ }
    }

    return {
      ok: removeErrors.length === 0,
      taskId: task.id,
      status: finalStatus,
      removedWorktrees: removed,
      removeErrors,
    };
  }

  return {
    listRegisteredRepos,
    resolveRepo,
    open,
    register,
    check,
    mergeTest,
    close,
  };
}

module.exports = { createWorkspaceManager };
