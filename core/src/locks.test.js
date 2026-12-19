const test = require('node:test');
const assert = require('node:assert/strict');
const { createLockManager } = require('./locks');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('locks: 租约过期后重新获取仍受 list 追踪并保持互斥', async () => {
  const lm = createLockManager();
  const a = await lm.acquire('git:demo', 'owner-a', { ttlMs: 50 });
  assert.equal(a.ok, true);

  await sleep(80);

  const b = await lm.acquire('git:demo', 'owner-b', { ttlMs: 500 });
  assert.equal(b.ok, true);

  const listed = lm.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].owner, 'owner-b');
  assert.equal(Number.isFinite(listed[0].acquiredAt) && listed[0].acquiredAt > 0, true);
  assert.equal(Number.isFinite(listed[0].expiresAt) && listed[0].expiresAt > listed[0].acquiredAt, true);

  const c = await lm.acquire('git:demo', 'owner-c', { waitMs: 0 });
  assert.equal(c.ok, false);
  assert.equal(c.error, 'locked');
  assert.equal(c.holder, 'owner-b');
});

test('locks: 支持 force 强制释放，普通异主释放被拒绝', async () => {
  const lm = createLockManager();
  await lm.acquire('git:demo', 'owner-a', { ttlMs: 5000 });

  const bad = lm.release('git:demo', 'owner-x');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'not_owner');
  assert.equal(bad.holder, 'owner-a');
  assert.equal(lm.list().length, 1);

  const forced = lm.release('git:demo', '', { force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.released, true);
  assert.equal(lm.list().length, 0);
});

test('locks: ttlMs 为 NaN/非正数时自动回退有限租约，不永久死锁', async () => {
  const lm = createLockManager();
  const res = await lm.acquire('git:nan', 'owner-a', { ttlMs: Number.NaN });
  assert.equal(res.ok, true);

  const listed = lm.list();
  assert.equal(listed.length, 1);
  assert.equal(Number.isFinite(listed[0].expiresAt), true);
  assert.equal(listed[0].expiresAt > Date.now(), true);
});

test('locks: renew 同步延后等待者唤醒定时，续租期内不提前放行', async () => {
  const lm = createLockManager();
  await lm.acquire('git:renew', 'owner-a', { ttlMs: 150 });

  let bAcquiredAt = 0;
  const startedAt = Date.now();
  const bPromise = lm.acquire('git:renew', 'owner-b', { ttlMs: 500, waitMs: 2000 }).then((r) => {
    bAcquiredAt = Date.now();
    return r;
  });

  await sleep(60);
  const renewed = lm.renew('git:renew', 'owner-a', 400);
  assert.equal(renewed.ok, true);

  await sleep(290);
  assert.equal(bAcquiredAt, 0, '续租后 350ms 左右不应提前释放给等待者');

  const bRes = await bPromise;
  assert.equal(bRes.ok, true);
  assert.equal(bAcquiredAt - startedAt >= 380, true);
  assert.equal(lm.list()[0]?.owner, 'owner-b');
});

test('locks: 同一 owner 嵌套 withLock 时内层退出不提前释放外层锁', async () => {
  const lm = createLockManager();
  const res = await lm.withLock('git:reentrant', 'task-1', async () => {
    const inner = await lm.withLock('git:reentrant', 'task-1', async () => 'inner-ok');
    assert.equal(inner.ok, true);
    assert.equal(inner.value, 'inner-ok');

    const held = lm.list();
    assert.equal(held.length, 1);
    assert.equal(held[0].owner, 'task-1');
    return 'outer-ok';
  });

  assert.equal(res.ok, true);
  assert.equal(res.value, 'outer-ok');
  assert.equal(lm.list().length, 0);
});
