const fs = require('node:fs');
const path = require('node:path');
const {
  isFixedBranch,
  execGit,
  parseWorktreeList,
  parsePorcelainStatus,
  isPidAlive,
  getWorktreeActivityMs,
  isCommitSafeOnRemote,
} = require('./git');

// 自动回收闲置 Worktree（安全门槛 + 冷静期 + 单仓上限 LRU；只删目录，保留 Git 分支）
function createWorktreeGc({ config, taskRegistry, lockManager, listRegisteredRepos, resolveRepo }) {
  async function gcWorktrees({
    dryRun = false,
    repo: repoSelector = '',
    tempTtlMs = config.worktreeGcTempTtlMs,
    devTtlMs = config.worktreeGcDevTtlMs,
    maxIdlePerRepo = config.worktreeGcMaxIdlePerRepo,
    lockedZombieTtlMs = config.worktreeGcLockedZombieTtlMs,
  } = {}) {
    const allRepos = listRegisteredRepos();
    let targetRepos = allRepos;
    if (repoSelector) {
      const resolved = resolveRepo(repoSelector);
      if (!resolved.ok) return resolved;
      targetRepos = [resolved.repo];
    }

    const now = Date.now();
    const integrateBase = path.resolve(config.worktreeRoot, '_integrate').toLowerCase();
    const runningPaths = new Set();
    const pathToTask = new Map();
    if (taskRegistry) {
      for (const t of taskRegistry.list({ status: 'all' })) {
        for (const info of Object.values(t.worktrees || {})) {
          const p = typeof info === 'string' ? info : info?.path;
          if (!p) continue;
          const norm = path.resolve(p).toLowerCase();
          pathToTask.set(norm, t);
          if (t.status === 'running') runningPaths.add(norm);
        }
      }
    }

    const summary = {
      ok: true,
      dryRun: Boolean(dryRun),
      policy: {
        tempTtlMinutes: Math.round(tempTtlMs / 60000),
        devTtlHours: Number((devTtlMs / 3600000).toFixed(1)),
        maxIdlePerRepo,
        lockedZombieTtlHours: Number((lockedZombieTtlMs / 3600000).toFixed(1)),
        keepBranches: true,
      },
      scannedRepos: 0,
      removed: [],
      pruned: [],
      kept: [],
      skipped: [],
      errors: [],
    };

    for (const repo of targetRepos) {
      if (!fs.existsSync(repo.path)) continue;
      const listRes = await execGit(['worktree', 'list', '--porcelain'], repo.path, 15000);
      if (!listRes.ok) {
        summary.errors.push({ repo: repo.name, error: `worktree list 失败: ${listRes.error}` });
        continue;
      }
      summary.scannedRepos += 1;

      const entries = parseWorktreeList(listRes.stdout);
      const repoNorm = path.resolve(repo.path).toLowerCase();
      const repoIntegrateNorm = path.resolve(integrateBase, repo.name).toLowerCase();
      const extraProtected = [repo.baseBranch, ...(repo.testBranches || [])].filter(Boolean);
      const devSafeCandidates = [];
      const toRemove = [];
      let needPrune = false;

      for (let idx = 0; idx < entries.length; idx++) {
        const wt = entries[idx];
        const wtAbs = path.resolve(wt.path);
        const wtNorm = wtAbs.toLowerCase();
        const baseItem = { repo: repo.name, path: wtAbs, branch: wt.branch || (wt.detached ? '(detached)' : '') };

        // 1. 主仓库与常驻 _integrate 集成目录永不删除
        if (idx === 0 || wtNorm === repoNorm) continue;
        if (wtNorm === repoIntegrateNorm || wtNorm.startsWith(`${integrateBase}${path.sep}`)) {
          summary.kept.push({ ...baseItem, reason: 'protected_integrate_dir' });
          continue;
        }
        if (runningPaths.has(wtNorm)) {
          summary.kept.push({ ...baseItem, reason: 'active_running_task' });
          continue;
        }

        const dirExists = fs.existsSync(wtAbs);

        // 2. prunable 幽灵记录（目录已不存在）
        if (wt.prunable || (!dirExists && !wt.locked)) {
          needPrune = true;
          summary.pruned.push({ ...baseItem, reason: wt.prunable ? `prunable(${wt.pruneReason || 'missing'})` : 'missing_dir' });
          continue;
        }

        // 3. locked 僵尸工作区（仅在无存活进程的僵尸目录或已丢失目录时解锁清理）
        if (wt.locked) {
          const orcaPidMatch = /\.orca-preparing[/\\](\d+)-/i.exec(wt.path);
          const isDeadOrcaPrep = Boolean(orcaPidMatch && !isPidAlive(Number(orcaPidMatch[1])));
          const actMs = dirExists ? await getWorktreeActivityMs(wtAbs, repo.path, wt.head) : 0;
          const ageMs = actMs > 0 ? Math.max(0, now - actMs) : lockedZombieTtlMs + 1;

          if (!dirExists && (isDeadOrcaPrep || ageMs >= lockedZombieTtlMs)) {
            toRemove.push({ ...baseItem, action: 'unlock_and_prune', reason: isDeadOrcaPrep ? 'dead_orca_preparing_locked' : 'missing_locked_zombie' });
            continue;
          }
          if (dirExists && isDeadOrcaPrep) {
            const st = await execGit(['status', '--porcelain'], wtAbs, 10000);
            const dirtyFiles = st.ok ? parsePorcelainStatus(st.stdout) : ['status_error'];
            if (!dirtyFiles.length) {
              toRemove.push({ ...baseItem, action: 'unlock_and_remove', reason: 'dead_orca_preparing_locked' });
              continue;
            }
          }
          summary.skipped.push({ ...baseItem, reason: `locked_protected(${wt.lockReason || 'locked'})` });
          continue;
        }

        const lastActivityMs = await getWorktreeActivityMs(wtAbs, repo.path, wt.head);

        // 4. 安全门槛：检查工作区 100% 干净
        const stRes = await execGit(['status', '--porcelain'], wtAbs, 15000);
        if (!stRes.ok) {
          summary.skipped.push({ ...baseItem, reason: `git_status_failed: ${stRes.error}` });
          continue;
        }
        const dirtyFiles = parsePorcelainStatus(stRes.stdout);
        if (dirtyFiles.length > 0) {
          summary.skipped.push({ ...baseItem, reason: 'dirty_uncommitted', dirtyCount: dirtyFiles.length, sampleFiles: dirtyFiles.slice(0, 5) });
          continue;
        }

        // 5. 安全门槛：HEAD 已安全存在于远端任意分支
        const safeOnRemote = await isCommitSafeOnRemote(repo.path, wt.head);
        if (!safeOnRemote) {
          summary.skipped.push({ ...baseItem, reason: 'unpushed_commits' });
          continue;
        }

        const ageMs = Math.max(0, now - lastActivityMs);
        const ageHours = Number((ageMs / 3600000).toFixed(2));
        const isTemp = Boolean(wt.detached || isFixedBranch(wt.branch, extraProtected));

        if (isTemp) {
          if (ageMs >= tempTtlMs) {
            toRemove.push({ ...baseItem, kind: 'temp', ageHours, action: 'remove', reason: 'temp_expired' });
          } else {
            summary.kept.push({ ...baseItem, kind: 'temp', ageHours, reason: 'temp_cooldown' });
          }
        } else {
          devSafeCandidates.push({ ...baseItem, kind: 'dev', lastActivityMs, ageMs, ageHours });
        }
      }

      devSafeCandidates.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
      let keptDevCount = 0;
      for (const cand of devSafeCandidates) {
        if (cand.ageMs >= devTtlMs) {
          toRemove.push({ ...cand, action: 'remove', reason: 'dev_expired' });
        } else if (keptDevCount >= maxIdlePerRepo) {
          toRemove.push({ ...cand, action: 'remove', reason: `exceed_max_idle(${maxIdlePerRepo})` });
        } else {
          keptDevCount += 1;
          summary.kept.push({ repo: cand.repo, path: cand.path, branch: cand.branch, kind: 'dev', ageHours: cand.ageHours, reason: 'within_cooldown_and_limit' });
        }
      }

      if (dryRun) {
        for (const item of toRemove) {
          summary.removed.push({
            repo: item.repo,
            path: item.path,
            branch: item.branch,
            action: item.action,
            reason: item.reason,
            ...(item.ageHours !== undefined ? { ageHours: item.ageHours } : {}),
            planned: true,
          });
        }
        continue;
      }

      if (toRemove.length || needPrune) {
        const lockRes = await lockManager.withLock(`git:${repo.name}`, 'worktree-gc', async () => {
          // 加锁后再二次核对实时运行中任务，防止 scan 与获锁期间被 open() 复用/新建的工作区遭误删（TOCTOU）
          const liveRunningPaths = new Set();
          if (taskRegistry && typeof taskRegistry.list === 'function') {
            for (const rt of taskRegistry.list({ status: 'running' })) {
              for (const info of Object.values(rt.worktrees || {})) {
                const p = typeof info === 'string' ? info : info?.path;
                if (p) liveRunningPaths.add(path.resolve(p).toLowerCase());
              }
            }
          }

          for (const item of toRemove) {
            if (liveRunningPaths.has(item.path.toLowerCase())) {
              summary.kept.push({ repo: item.repo, path: item.path, branch: item.branch, reason: 'active_running_task_rechecked' });
              continue;
            }
            try {
              if (item.action === 'unlock_and_prune' || item.action === 'unlock_and_remove') {
                await execGit(['worktree', 'unlock', item.path], repo.path, 15000);
              }
              if (item.action === 'unlock_and_prune') {
                needPrune = true;
                summary.removed.push({ repo: item.repo, path: item.path, branch: item.branch, action: item.action, reason: item.reason });
                continue;
              }
              const rm = await execGit(['worktree', 'remove', item.path], repo.path, 30000);
              if (!rm.ok) {
                summary.errors.push({ repo: item.repo, path: item.path, error: rm.error });
                continue;
              }
              summary.removed.push({
                repo: item.repo,
                path: item.path,
                branch: item.branch,
                action: item.action,
                reason: item.reason,
                ...(item.ageHours !== undefined ? { ageHours: item.ageHours } : {}),
              });

              const wtRootAbs = path.resolve(config.worktreeRoot);
              const parentDir = path.dirname(item.path);
              if (parentDir.toLowerCase().startsWith(`${wtRootAbs.toLowerCase()}${path.sep}`)) {
                try {
                  if (fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
                    fs.rmdirSync(parentDir);
                  }
                } catch { /* 忽略 */ }
              }
              const linkedTask = pathToTask.get(item.path.toLowerCase());
              if (linkedTask && linkedTask.status === 'idle' && taskRegistry) {
                const anyLeft = Object.values(linkedTask.worktrees || {}).some((info) => {
                  const p = typeof info === 'string' ? info : info?.path;
                  return p && fs.existsSync(p);
                });
                if (!anyLeft) {
                  taskRegistry.update(linkedTask.id, { status: 'done' });
                }
              }
            } catch (e) {
              summary.errors.push({ repo: item.repo, path: item.path, error: e.message });
            }
          }

          if (needPrune) {
            const pr = await execGit(['worktree', 'prune'], repo.path, 15000);
            if (!pr.ok) {
              summary.errors.push({ repo: repo.name, error: `worktree prune 失败: ${pr.error}` });
            }
          }
        }, { ttlMs: 3 * 60 * 1000, waitMs: 5000 });

        if (!lockRes.ok) {
          summary.errors.push({ repo: repo.name, error: `获取 git:${repo.name} 锁失败，本次跳过清理` });
        }
      }
    }

    if (summary.errors.length) summary.ok = false;
    return summary;
  }

  return { gcWorktrees };
}

module.exports = { createWorktreeGc };
