// 命名锁：带持有人、租约过期、FIFO 等待队列与 AbortSignal 断连清理。
// 用途：同一仓库的 Git 公共操作（fetch / worktree add / remove）与 test/dev 合并推送串行化。
// 配合本地 API 短等 + CLI 短轮询，彻底避免 HTTP 长连接 5 分钟超时与幽灵占锁。
function createLockManager() {
  const locks = new Map(); // name -> { owner, expiresAt, acquiredAt, waiters: [] }

  function expire(name) {
    const l = locks.get(name);
    if (l && l.owner && l.expiresAt <= Date.now()) {
      console.log(`[锁] ${name} 持有人 ${l.owner} 租约过期，自动释放`);
      l.owner = null;
      grantNext(name);
    }
  }

  function grantNext(name) {
    const l = locks.get(name);
    if (!l || l.owner) return;
    while (l.waiters.length) {
      const next = l.waiters.shift();
      clearTimeout(next.timer);
      if (next.cleanup) next.cleanup();
      if (next.aborted) continue;
      l.owner = next.owner;
      l.acquiredAt = Date.now();
      l.expiresAt = Date.now() + next.ttlMs;
      next.resolve({ ok: true, name, owner: next.owner, waitedMs: Date.now() - next.since });
      return;
    }
    locks.delete(name);
  }

  // 同一 owner 重复获取视为续租（可重入）；传入 signal 可在 HTTP 断开时立刻取消排队
  function acquire(name, owner, { ttlMs = 30 * 60 * 1000, waitMs = 0, signal = null } = {}) {
    if (!name || !owner) return Promise.resolve({ ok: false, error: 'name 与 owner 必填' });
    if (signal && signal.aborted) return Promise.resolve({ ok: false, name, error: 'aborted' });

    let l = locks.get(name);
    if (!l) { l = { owner: null, expiresAt: 0, acquiredAt: 0, waiters: [] }; locks.set(name, l); }
    expire(name);

    if (!l.owner || l.owner === owner) {
      l.owner = owner;
      l.acquiredAt = l.acquiredAt || Date.now();
      l.expiresAt = Date.now() + ttlMs;
      return Promise.resolve({ ok: true, name, owner, waitedMs: 0 });
    }
    if (waitMs <= 0) {
      return Promise.resolve({
        ok: false,
        name,
        error: 'locked',
        holder: l.owner,
        expiresInMs: Math.max(0, l.expiresAt - Date.now()),
      });
    }

    return new Promise((resolve) => {
      const waiter = { owner, ttlMs, since: Date.now(), resolve, timer: null, aborted: false, cleanup: null };
      const removeWaiter = () => {
        const idx = l.waiters.indexOf(waiter);
        if (idx >= 0) l.waiters.splice(idx, 1);
      };
      const onAbort = () => {
        waiter.aborted = true;
        clearTimeout(waiter.timer);
        removeWaiter();
        resolve({ ok: false, name, error: 'aborted', holder: l.owner });
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      waiter.timer = setTimeout(() => {
        if (waiter.aborted) return;
        waiter.aborted = true;
        if (waiter.cleanup) waiter.cleanup();
        removeWaiter();
        resolve({
          ok: false,
          name,
          error: 'wait_timeout',
          holder: l.owner,
          expiresInMs: Math.max(0, l.expiresAt - Date.now()),
        });
      }, waitMs);
      l.waiters.push(waiter);

      // 持有人若超时不释放，租约到期后自动唤醒下一个等待者
      const wake = setTimeout(() => { expire(name); }, Math.max(0, l.expiresAt - Date.now()) + 50);
      wake.unref();
    });
  }

  function renew(name, owner, ttlMs = 30 * 60 * 1000) {
    const l = locks.get(name);
    if (!l || !l.owner) return { ok: false, error: 'not_locked' };
    if (l.owner !== owner) return { ok: false, error: 'not_owner', holder: l.owner };
    l.expiresAt = Date.now() + ttlMs;
    return { ok: true, name, owner, expiresInMs: ttlMs };
  }

  function release(name, owner) {
    const l = locks.get(name);
    if (!l || !l.owner) return { ok: true, released: false };
    if (l.owner !== owner) return { ok: false, error: 'not_owner', holder: l.owner };
    l.owner = null;
    grantNext(name);
    return { ok: true, released: true };
  }

  // 进程内托管执行辅助：拿锁 + try/finally 保证释放，绝不泄漏锁
  async function withLock(name, owner, fn, opts = {}) {
    const got = await acquire(name, owner, opts);
    if (!got.ok) return { ok: false, lockError: got };
    try {
      const value = await fn(got);
      return { ok: true, value, waitedMs: got.waitedMs };
    } finally {
      release(name, owner);
    }
  }

  function releaseAllByOwner(owner) {
    for (const [name, l] of [...locks]) {
      if (l.owner === owner) { l.owner = null; grantNext(name); }
    }
  }

  function list() {
    const out = [];
    for (const name of [...locks.keys()]) {
      expire(name);
      const l = locks.get(name);
      if (l && l.owner) {
        out.push({
          name,
          owner: l.owner,
          expiresInMs: Math.max(0, l.expiresAt - Date.now()),
          waiting: l.waiters.map((w) => w.owner),
        });
      }
    }
    return out;
  }

  return { acquire, renew, release, withLock, releaseAllByOwner, list };
}

module.exports = { createLockManager };
