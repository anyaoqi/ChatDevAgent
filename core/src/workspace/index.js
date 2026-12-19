const fs = require('node:fs');
const path = require('node:path');
const {
  isFixedBranch,
  assertSafeGitRef,
  execGit,
  sanitizeSegment,
  todayYYMMDD,
  parseWorktreeList,
  parsePorcelainStatus,
  hasOriginRemote,
  refExists,
  resolveBaseStartPoint,
} = require('./git');
const { createWorktreeGc } = require('./gc');

// 托管 Worktree 与多 Agent 防冲突引擎（通吃 OpenMausBot / Orca / OpenBot）：
// 1. open:       拿 git:<repo> 锁 → fetch → 按规范生成不撞名分支 → 从基线建专属 Worktree → 自动放锁
// 2. register:   登记外部已建好的 Worktree（如 Orca worktree create / orchestration 产出的 Worktree）
// 3. check:      直接跑 git worktree list --porcelain 扫描同仓库全部活跃 Worktree 的真实 git diff + status
// 4. mergeTest:  拿 merge:<repo> 锁 → 在独立集成 Worktree（detached HEAD）串行合入测试分支 → 冲突自动 abort 交人工
// 5. close:      标记任务完成/放弃、释放全部锁，可选清理 Worktree
// 6. gcWorktrees: 定时/手动回收满足安全门槛的闲置 Worktree（保留分支）
function createWorkspaceManager({ config, groupManager, agentManager, taskRegistry, lockManager }) {
  const defaultChannel = config.defaultChannel || 'weaver-oa';
  const defaultBaseBranch = config.gitBaseBranch || 'master';
  const defaultTestBranches = Array.isArray(config.gitTestBranches) && config.gitTestBranches.length
    ? config.gitTestBranches
    : ['test', 'dev'];
  const ignorePatterns = Array.isArray(config.worktreeIgnorePatterns) && config.worktreeIgnorePatterns.length
    ? config.worktreeIgnorePatterns
    : ['.orca', '.orca-preparing'];

  // 列出 groups.json 中登记的全部合法业务仓库（带项目级分支策略）
  function listRegisteredRepos() {
    const cfg = groupManager.loadGroupsConfig();
    const out = [];
    const seen = new Set();
    for (const [projKey, proj] of Object.entries(cfg.projects || {})) {
      const projBaseBranch = String(proj.baseBranch || defaultBaseBranch).trim() || defaultBaseBranch;
      const projTestBranches = Array.isArray(proj.testBranches) && proj.testBranches.length
        ? proj.testBranches.map((b) => String(b).trim()).filter(Boolean)
        : defaultTestBranches;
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
          baseBranch: String(r.baseBranch || projBaseBranch).trim() || projBaseBranch,
          testBranches: Array.isArray(r.testBranches) && r.testBranches.length
            ? r.testBranches.map((b) => String(b).trim()).filter(Boolean)
            : projTestBranches,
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

  function isIgnoredDirtyFile(relFile) {
    const clean = String(relFile || '').trim().replace(/\\/g, '/');
    return ignorePatterns.some((pat) => {
      const p = String(pat || '').trim().replace(/^\/+|\/+$/g, '');
      return p && (clean === p || clean.startsWith(`${p}/`));
    });
  }

  function isIgnoredWorktree(wtPath) {
    const integrateBase = path.resolve(config.worktreeRoot, '_integrate').toLowerCase();
    const p = path.resolve(wtPath).toLowerCase();
    if (p === integrateBase || p.startsWith(`${integrateBase}${path.sep}`)) return true;
    const norm = p.replace(/\\/g, '/');
    return ignorePatterns.some((pat) => {
      const seg = String(pat || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
      return seg && (norm.includes(`/${seg}/`) || norm.endsWith(`/${seg}`));
    });
  }

  async function pickUniqueBranch(repoPath, desired, taskId, extraProtected = []) {
    const clean = String(desired || '').trim().replace(/^refs\/heads\//, '');
    if (!clean || isFixedBranch(clean, extraProtected)) {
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

  async function buildDesiredBranch(repoPath, { branch, type = 'feature', module = '', version = '', user = '', desc = '', agentId = '' }) {
    if (branch) return String(branch).trim();
    const bType = type === 'fix' ? 'fix' : 'feature';
    const agentAuthor = (agentId && agentManager) ? (agentManager.getById(agentId)?.gitBranchAuthor || '') : '';
    let author = String(user || agentAuthor || config.gitBranchAuthor || '').trim();
    if (!author) {
      const r = await execGit(['config', 'user.name'], repoPath, 5000);
      author = r.ok ? r.stdout.trim() : 'dev';
    }
    const cleanMod = module ? sanitizeSegment(module, '') : '';
    const cleanVer = version ? sanitizeSegment(version, '') : '';
    const cleanAuthor = sanitizeSegment(author, 'dev');
    // 功能描述最多保留 2 个英文单词（对齐 dy-skill-git）
    const cleanDesc = desc
      ? sanitizeSegment(desc, '').split('-').filter(Boolean).slice(0, 2).join('-')
      : '';
    const parts = cleanVer
      ? [cleanMod, cleanVer, cleanAuthor, cleanDesc || todayYYMMDD()].filter(Boolean)
      : [cleanMod, cleanAuthor, todayYYMMDD(), cleanDesc].filter(Boolean);
    return `${bType}/${parts.join('-')}`;
  }

  // 扫描单个仓库下所有活跃 Worktree 的真实改动文件
  async function scanRepoWorktrees(repo, baseBranch = '') {
    const wtListRes = await execGit(['worktree', 'list', '--porcelain'], repo.path, 20000);
    if (!wtListRes.ok) {
      return { ok: false, repo: repo.name, error: wtListRes.error, worktrees: [], conflicts: [], warnings: [] };
    }
    const allWts = parseWorktreeList(wtListRes.stdout);
    const hasOrigin = await hasOriginRemote(repo.path);
    const baseRef = await resolveBaseStartPoint(repo.path, baseBranch || repo.baseBranch || defaultBaseBranch, hasOrigin);
    const mainPathLower = path.resolve(repo.path).toLowerCase();

    const warnings = [];
    const scanned = [];
    const fileIndex = new Map();

    for (const w of allWts) {
      if (!w.path || !fs.existsSync(w.path)) continue;
      const absLower = path.resolve(w.path).toLowerCase();
      if (isIgnoredWorktree(w.path)) continue;

      if (absLower === mainPathLower) {
        const st = await execGit(['status', '--porcelain'], w.path, 15000);
        const dirty = (st.ok ? parsePorcelainStatus(st.stdout) : []).filter((f) => !isIgnoredDirtyFile(f));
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
        conflicts.push({ file: canonical, repo: repo.name, owners });
      }
    }

    return { ok: true, repo: repo.name, baseRef, worktrees: scanned, conflicts, warnings };
  }

  // 1. 托管创建/复用任务专属 Worktree
  async function open({
    taskId = '',
    externalId = '',
    agentId = '_default',
    channel = defaultChannel,
    chatId = '',
    summary = '',
    repo: repoSelector = '',
    type = 'feature',
    desc = '',
    branch = '',
    existingBranch = '',
    baseBranch = '',
    module = '',
    version = '',
    user = '',
    waitMs = 60000,
    signal = null,
  } = {}) {
    const resolved = resolveRepo(repoSelector, agentId);
    if (!resolved.ok) return resolved;
    const { repo } = resolved;
    if (String(baseBranch || '').trim()) {
      const baseChk = assertSafeGitRef(baseBranch, 'baseBranch');
      if (!baseChk.ok) return baseChk;
    }
    if (String(branch || '').trim()) {
      const branchChk = assertSafeGitRef(branch, 'branch');
      if (!branchChk.ok) return branchChk;
    }
    const effectiveBase = String(baseBranch || repo.baseBranch || defaultBaseBranch).trim();
    const extraProtected = [effectiveBase, ...(repo.testBranches || [])];

    const cleanExisting = String(existingBranch || '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
    if (cleanExisting) {
      const existChk = assertSafeGitRef(cleanExisting, 'existingBranch');
      if (!existChk.ok) return existChk;
      if (isFixedBranch(cleanExisting, extraProtected)) {
        return { ok: false, error: `禁止检出固定分支进行开发: ${cleanExisting}` };
      }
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
      const scan = await scanRepoWorktrees(repo, effectiveBase);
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
          const wtList = parseWorktreeList((await execGit(['worktree', 'list', '--porcelain'], repo.path, 15000)).stdout);
          const occupied = wtList.find((w) => w.branch === cleanExisting);
          if (occupied) {
            const isMainRepo = path.resolve(occupied.path).toLowerCase() === path.resolve(repo.path).toLowerCase();
            if (!isMainRepo) {
              throw new Error(`已有分支 ${cleanExisting} 当前已在其他工作区 ${occupied.path} 检出，禁止重复检出；如属同一任务请传 taskId 复用原 Worktree`);
            }
            const st = await execGit(['status', '--porcelain'], repo.path, 15000);
            const dirty = (st.ok ? parsePorcelainStatus(st.stdout) : []).filter((f) => !isIgnoredDirtyFile(f));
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
            for (const fallback of [...new Set([effectiveBase, 'master', 'main'])]) {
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
          if (hasLocal && hasRemote) {
            const ff = await execGit(['merge', '--ff-only', `origin/${cleanExisting}`], wtPath, 30000);
            if (!ff.ok) {
              syncWarning = `本地分支 ${cleanExisting} 与 origin/${cleanExisting} 存在分叉或本地未推提交，已保留本地代码未强行快进`;
            }
          }
          finalBranch = cleanExisting;
          startPoint = hasRemote ? `origin/${cleanExisting}` : cleanExisting;
        } else {
          startPoint = await resolveBaseStartPoint(repo.path, effectiveBase, hasOrigin);
          const desired = await buildDesiredBranch(repo.path, { branch, type, module, version, user, desc, agentId });
          finalBranch = await pickUniqueBranch(repo.path, desired, task.id, extraProtected);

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
      if (created && !fs.existsSync(wtPath)) {
        taskRegistry.update(task.id, { status: 'abandoned' });
      }
      return { ok: false, error: e.message, taskId: task.id, repo: repo.name };
    }

    if (!lockRes.ok) {
      if (created && !fs.existsSync(wtPath)) {
        taskRegistry.update(task.id, { status: 'abandoned' });
      }
      return { ok: false, error: 'lock_failed', lockError: lockRes.lockError, taskId: task.id, repo: repo.name };
    }

    if (!lockRes.ok) {
      return { ok: false, error: 'lock_failed', lockError: lockRes.lockError, taskId: task.id };
    }

    const { finalBranch, startPoint, fetchWarning, mainRepoReleasedTo, syncWarning } = lockRes.value;
    const scan = await scanRepoWorktrees(repo, effectiveBase);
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

  // 2. 登记外部已建好的 Worktree
  async function register({
    taskId = '',
    externalId = '',
    agentId = '_default',
    channel = defaultChannel,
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

    if (String(branch || '').trim()) {
      const brChk = assertSafeGitRef(branch, 'branch');
      if (!brChk.ok) return brChk;
    }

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
          baseBranch: repo.baseBranch || defaultBaseBranch,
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

  // 3. 真实 Git Diff 碰撞检测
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

  // 4. 串行提测合入测试分支（独立集成 Worktree + detached HEAD，绝不动原始仓库；冲突自动 abort）
  async function mergeTest({
    taskId = '',
    repo: repoSelector = '',
    branch = '',
    targetBranch = '',
    push = true,
    dryRun = false,
    waitMs = 25000,
    signal = null,
  } = {}) {
    const task = taskId ? taskRegistry.get(taskId) : null;
    if (taskId && !task) return { ok: false, error: `未找到任务: ${taskId}` };

    let resolvedRepoSelector = repoSelector;
    if (!resolvedRepoSelector && task) {
      const repoNames = Object.keys(task.worktrees || {});
      if (repoNames.length === 1) resolvedRepoSelector = repoNames[0];
    }
    const resolved = resolveRepo(resolvedRepoSelector, task?.agentId || '');
    if (!resolved.ok) return resolved;
    const { repo } = resolved;

    const allowedTargets = Array.isArray(repo.testBranches) && repo.testBranches.length
      ? repo.testBranches
      : defaultTestBranches;
    if (String(targetBranch || '').trim()) {
      const targetChk = assertSafeGitRef(targetBranch, 'targetBranch');
      if (!targetChk.ok) return targetChk;
    }
    const target = String(targetBranch || allowedTargets[0] || 'test').trim();
    const resolvedTargetChk = assertSafeGitRef(target, 'targetBranch');
    if (!resolvedTargetChk.ok) return resolvedTargetChk;
    if (!allowedTargets.includes(target)) {
      return { ok: false, error: `只允许托管合入 ${allowedTargets.join(' 或 ')}，禁止自动合入 ${target}（生产上线必须人工批准）` };
    }

    const wtInfo = task?.worktrees?.[repo.name];
    const wtPath = typeof wtInfo === 'string' ? wtInfo : (wtInfo?.path || '');
    const sourceBranch = String(branch || (typeof wtInfo === 'object' ? wtInfo.branch : '') || task?.branch || '').trim();
    if (!sourceBranch) return { ok: false, error: '无法确定待合并的任务分支（请传 --branch 或先 wt open）' };
    const srcChk = assertSafeGitRef(sourceBranch, 'branch');
    if (!srcChk.ok) return srcChk;
    if (isFixedBranch(sourceBranch, [repo.baseBranch, ...allowedTargets])) {
      return { ok: false, error: `禁止将固定分支 ${sourceBranch} 合入 ${target}` };
    }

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

  // 5. 关闭/收尾任务
  async function close({ taskId = '', status = 'done', removeWorktree = false, force = false } = {}) {
    const task = taskRegistry.get(taskId);
    if (!task) return { ok: false, error: `未找到任务: ${taskId}` };
    const activeMerge = lockManager.list().find((l) => l.name.startsWith('merge:') && l.owner === task.id);
    if (activeMerge && !force) {
      return { ok: false, error: `任务 ${task.id} 正在执行合入（${activeMerge.name}），请等待合入完成后再关闭（或传 --force）` };
    }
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

  const { gcWorktrees } = createWorktreeGc({
    config,
    taskRegistry,
    lockManager,
    listRegisteredRepos,
    resolveRepo,
  });

  return {
    listRegisteredRepos,
    resolveRepo,
    open,
    register,
    check,
    mergeTest,
    close,
    gcWorktrees,
  };
}

module.exports = { createWorkspaceManager };
