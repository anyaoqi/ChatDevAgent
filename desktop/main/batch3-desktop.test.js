const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { CoreSupervisor } = require('./core-supervisor');

function makeTmpDir(prefix = 'chatdev-b3-sup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function writeValidEnv(dir, port) {
  fs.writeFileSync(path.join(dir, '.env'), [
    `PORT=${port}`,
    'HOST=127.0.0.1',
    'CHANNELS=weaver-oa',
    'OA_AUTH_BASE=http://127.0.0.1:20600',
    'OA_API_BASE=http://127.0.0.1:10600',
    'OA_CORPID=corp_b3',
    'OA_APP_KEY=ak_b3',
    'OA_APP_SECRET=as_b3',
    'PUSH_ENABLED=0',
    'WORKTREE_GC_ENABLED=0',
  ].join('\n') + '\n', 'utf8');
}

function writeMockCore(dir, scriptBody) {
  const file = path.join(dir, 'mock-core.js');
  fs.writeFileSync(file, scriptBody, 'utf8');
  return file;
}

async function waitFor(predicate, timeoutMs = 8000, msg = '等待条件超时') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(msg);
}

test('CoreSupervisor: 稳定窗口未满前崩溃不重置退避次数，防止无限重启循环', async () => {
  const dir = makeTmpDir('chatdev-b3-crashloop-');
  const countFile = path.join(dir, 'starts.txt');
  try {
    const port = await getFreePort();
    writeValidEnv(dir, port);
    const mockCore = writeMockCore(dir, `
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
      process.send({
        kind: 'event',
        type: 'ready',
        instanceId: 'mock-' + process.pid,
        payload: { snapshot: { pid: process.pid, host: '127.0.0.1', port: ${port}, queue: { runningCount: 0, pendingCount: 0 }, recentEvents: [] } },
      });
      setTimeout(() => process.exit(1), 40);
    `);

    const sup = new CoreSupervisor({
      homeDir: dir,
      coreEntry: mockCore,
      stabilityWindowMs: 5000,
      backoffDelaysMs: [40, 40],
    });
    const res = await sup.start();
    assert.equal(res.ok, true);

    await waitFor(
      () => sup.getState().status === 'start_failed' && !sup.backoffTimer && sup.getState().backoffAttempt === 2,
      8000,
      '退避重试未在预期时间内完成耗尽',
    );
    // 额外确认没有第4次启动
    await new Promise((r) => setTimeout(r, 150));

    const starts = fs.readFileSync(countFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(starts, 3, `应只启动 1 次 + 退避重试 2 次 = 3 次，实际 ${starts}`);
    assert.equal(sup.getState().status, 'start_failed');
    await sup.stop({ force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CoreSupervisor: 启动阶段瞬态异常退出可进入退避重启并最终拉起', async () => {
  const dir = makeTmpDir('chatdev-b3-transient-');
  const countFile = path.join(dir, 'attempts.txt');
  try {
    const port = await getFreePort();
    writeValidEnv(dir, port);
    const mockCore = writeMockCore(dir, `
      const fs = require('node:fs');
      const prev = fs.existsSync(${JSON.stringify(countFile)})
        ? fs.readFileSync(${JSON.stringify(countFile)}, 'utf8').trim().split(/\\r?\\n/).filter(Boolean).length
        : 0;
      fs.appendFileSync(${JSON.stringify(countFile)}, 'x\\n');
      if (prev === 0) {
        process.exit(1);
      }
      process.send({
        kind: 'event',
        type: 'ready',
        instanceId: 'mock-' + process.pid,
        payload: { snapshot: { pid: process.pid, host: '127.0.0.1', port: ${port}, queue: { runningCount: 0, pendingCount: 0 }, recentEvents: [] } },
      });
      process.on('message', (m) => {
        if (m && m.kind === 'command' && m.action === 'shutdown') {
          process.send({ kind: 'response', reqId: m.reqId, ok: true, data: { accepted: true } });
          process.exit(0);
        }
      });
    `);

    const sup = new CoreSupervisor({
      homeDir: dir,
      coreEntry: mockCore,
      stabilityWindowMs: 100,
      backoffDelaysMs: [60, 120],
    });
    const first = await sup.start();
    assert.equal(first.ok, false);

    await waitFor(
      () => sup.getState().status === 'running' && sup.getState().backoffAttempt === 0,
      8000,
      '第1次退避拉起并稳定清零退避计数超时',
    );
    assert.equal(sup.getState().status, 'running');
    assert.equal(sup.getState().backoffAttempt, 0);
    await sup.stop({ force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CoreSupervisor: 启动异步探测期间调用 stop() 能阻断后续 fork 并维持 stopped', async () => {
  const dir = makeTmpDir('chatdev-b3-stoprace-');
  const spawnMarker = path.join(dir, 'forked.txt');
  try {
    const port = await getFreePort();
    writeValidEnv(dir, port);
    const mockCore = writeMockCore(dir, `
      require('node:fs').writeFileSync(${JSON.stringify(spawnMarker)}, 'forked');
      process.send({ kind: 'event', type: 'ready', instanceId: 'mock', payload: { snapshot: {} } });
    `);
    const sup = new CoreSupervisor({ homeDir: dir, coreEntry: mockCore });
    const startP = sup.start();
    const stopRes = await sup.stop({ reason: 'user_cancel', force: true });
    const startRes = await startP;

    assert.equal(stopRes.ok, true);
    assert.equal(startRes.ok, false);
    assert.equal(startRes.stopped, true);
    assert.equal(sup.getState().status, 'stopped');
    assert.equal(fs.existsSync(spawnMarker), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
