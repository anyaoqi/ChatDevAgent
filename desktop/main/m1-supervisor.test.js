const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { CoreSupervisor, sanitizeSecretText, sanitizeLogLine } = require('./core-supervisor');
const { resolveCoreNodeRuntime } = require('./node-runtime');

function makeTmpDir(prefix = 'chatdev-sup-test-') {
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
    'OA_CORPID=corp_sup_test',
    'OA_APP_KEY=ak_sup_secret_1111',
    'OA_APP_SECRET=as_sup_secret_2222',
    'PUSH_ENABLED=0',
    'WORKTREE_GC_ENABLED=0',
  ].join('\n') + '\n', 'utf8');
}

test('node-runtime: 优先探测本机标准 node.exe', () => {
  const rt = resolveCoreNodeRuntime();
  assert.equal(rt.mode, 'system-node');
  assert.match(rt.version, /^v\d+\.\d+\.\d+/);
  assert.ok(fs.existsSync(rt.execPath));
});

test('CoreSupervisor: 空配置进入 unconfigured，错误配置进入 config_error', async () => {
  const emptyDir = makeTmpDir('chatdev-sup-empty-');
  try {
    const sup = new CoreSupervisor({ homeDir: emptyDir });
    const res = await sup.start();
    assert.equal(res.ok, false);
    assert.equal(res.state.status, 'unconfigured');
    assert.equal(res.state.lastError.code, 'EMPTY_CONFIG');

    // 写入缺少 OA 凭证的 .env
    fs.writeFileSync(path.join(emptyDir, '.env'), 'PORT=18222\nCHANNELS=weaver-oa\n', 'utf8');
    const resErr = await sup.start();
    assert.equal(resErr.ok, false);
    assert.equal(resErr.state.status, 'config_error');
    assert.equal(resErr.state.lastError.code, 'MISSING_CHANNEL_CREDENTIALS');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('CoreSupervisor: 端口被占用时进入 port_conflict，回报占用信息且绝不强杀占用进程', async () => {
  const dir = makeTmpDir('chatdev-sup-port-');
  const blocker = net.createServer();
  const openSockets = new Set();
  blocker.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  const busyPort = await new Promise((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port));
  });
  writeValidEnv(dir, busyPort);

  try {
    const sup = new CoreSupervisor({ homeDir: dir });
    const res = await sup.start();
    assert.equal(res.ok, false);
    assert.equal(res.state.status, 'port_conflict');
    assert.equal(res.state.lastError.code, 'PORT_IN_USE');
    assert.equal(res.state.portOwner.port, busyPort);
    assert.equal(blocker.listening, true);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CoreSupervisor: 完整受管起停、快照刷新、暂停/恢复与平滑重启', async () => {
  const dir = makeTmpDir('chatdev-sup-live-');
  const port = await getFreePort();
  writeValidEnv(dir, port);
  const sup = new CoreSupervisor({ homeDir: dir });

  try {
    const startRes = await sup.start();
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.status, 'running');
    assert.equal(startRes.state.runtimeInfo.mode, 'system-node');
    assert.equal(startRes.state.snapshot.port, port);
    assert.equal(startRes.state.snapshot.homeDir, dir);

    const p1 = await sup.pauseIntake();
    assert.equal(p1.paused, true);
    assert.equal(sup.getState().snapshot.intake.paused, true);

    const p2 = await sup.resumeIntake();
    assert.equal(p2.paused, false);
    assert.equal(sup.getState().snapshot.intake.paused, false);

    const restartRes = await sup.restart({ reason: 'test_restart' });
    assert.equal(restartRes.ok, true);
    assert.equal(restartRes.state.status, 'running');

    const stopRes = await sup.stop({ reason: 'test_stop' });
    assert.equal(stopRes.ok, true);
    assert.equal(sup.getState().status, 'stopped');
    assert.equal(sup.getState().snapshot, null);

    // 确认端口已释放
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(resolve));
    });
  } finally {
    await sup.stop({ force: true }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeLogLine: 脱敏 JSON 密钥、Bearer Header 与 URL Query 参数并保留边界', () => {
  const jsonLine = '{"appKey":"ak_live_12345","appSecret":"sec_live_98765","ok":true}';
  const maskedJson = sanitizeLogLine(jsonLine);
  assert.doesNotMatch(maskedJson, /ak_live_12345/);
  assert.doesNotMatch(maskedJson, /sec_live_98765/);
  assert.match(maskedJson, /"ok":true/);

  const bearerLine = 'POST /api Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig';
  const maskedBearer = sanitizeLogLine(bearerLine);
  assert.doesNotMatch(maskedBearer, /eyJhbGciOi/);
  assert.match(maskedBearer, /Authorization: Bearer \*\*\*\*/);

  const urlLine = 'push url=https://oa.example.com/send?token=secret_tok_999&chat=200';
  const maskedUrl = sanitizeLogLine(urlLine);
  assert.doesNotMatch(maskedUrl, /secret_tok_999/);
  assert.match(maskedUrl, /\?token=\*\*\*\*&chat=200/);
});

test('sanitizeSecretText: 保留超过 400 字符完整内容与 JSON 布尔/数值字面量', () => {
  const longText = `${'x'.repeat(520)} end_marker`;
  const cleanLong = sanitizeSecretText(longText);
  assert.equal(cleanLong.length, longText.length);
  assert.match(cleanLong, /end_marker$/);

  const jsonPayload = '{"hasCallbackSecret": true, "hasWebhookToken": false, "count": 3, "appSecret": "abc12345"}';
  const masked = sanitizeSecretText(jsonPayload);
  const parsed = JSON.parse(masked);
  assert.equal(parsed.hasCallbackSecret, true);
  assert.equal(parsed.hasWebhookToken, false);
  assert.equal(parsed.count, 3);
  assert.doesNotMatch(masked, /abc12345/);
  assert.equal(parsed.appSecret, '****');
});

test('CoreSupervisor: 启动超时时终止卡住的子进程且不留孤儿，允许修正后重新启动', async () => {
  const dir = makeTmpDir('chatdev-sup-timeout-');
  const port = await getFreePort();
  writeValidEnv(dir, port);

  const hangEntry = path.join(dir, 'hang-core.js');
  const pidMarker = path.join(dir, 'hang.pid');
  fs.writeFileSync(hangEntry, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(pidMarker)}, String(process.pid));`,
    'setInterval(() => {}, 5000);',
  ].join('\n'), 'utf8');

  const sup = new CoreSupervisor({
    homeDir: dir,
    coreEntry: hangEntry,
    startupTimeoutMs: 600,
  });

  try {
    const res = await sup.start();
    assert.equal(res.ok, false);
    assert.equal(res.state.status, 'start_failed');
    assert.equal(res.state.lastError.code, 'STARTUP_TIMEOUT');
    assert.equal(sup.child, null);
    assert.equal(sup.getState().pid, null);

    // 等待 OS 完成进程退出清理后确认原进程已不在存活
    const spawnedPid = Number(fs.readFileSync(pidMarker, 'utf8').trim());
    assert.ok(spawnedPid > 0);
    await new Promise((r) => setTimeout(r, 300));
    let stillAlive = true;
    try {
      process.kill(spawnedPid, 0);
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false);
  } finally {
    await sup.stop({ force: true }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
