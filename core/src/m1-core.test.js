const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');

const {
  resolveHomeContext,
  readConfiguration,
  previewLegacySource,
  updateEnvFile,
  listBackups,
  rollbackBackup,
  readDesktopPrefs,
  writeDesktopPrefs,
  redactRawEnvText,
  redactJsonValue,
} = require('./configuration');
const { createLocalApi } = require('./local-api');
const { createHttpServer } = require('./http-server');

function makeTmpDir(prefix = 'chatdev-m1-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function writeValidOaEnv(homeDir, port) {
  fs.writeFileSync(path.join(homeDir, '.env'), [
    '# test env',
    `PORT=${port}`,
    'HOST=127.0.0.1',
    'CHANNELS=weaver-oa',
    'OA_AUTH_BASE=http://127.0.0.1:20600',
    'OA_API_BASE=http://127.0.0.1:10600',
    'OA_CORPID=corp_test_001',
    'OA_APP_KEY=ak_super_secret_1234',
    'OA_APP_SECRET=as_super_secret_5678',
    'CALLBACK_SECRET=cb_secret_9999',
    'PUSH_ENABLED=0',
    'WORKTREE_GC_ENABLED=0',
  ].join('\n') + '\n', 'utf8');
}

test('configuration/paths: 解析顺序 --home > CHATDEV_HOME > managed 默认 > source core/', () => {
  const ctx1 = resolveHomeContext({
    argv: ['--home', 'D:\\CustomHome', 'status'],
    env: { CHATDEV_HOME: 'D:\\EnvHome', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
  });
  assert.equal(ctx1.source, 'cli-arg');
  assert.equal(ctx1.homeDir, path.resolve('D:\\CustomHome'));
  assert.deepEqual(ctx1.remainingArgs, ['status']);
  assert.equal(ctx1.disableLegacyMigration, true);

  const ctx2 = resolveHomeContext({
    argv: ['--managed'],
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
  });
  assert.equal(ctx2.source, 'desktop-default');
  assert.equal(ctx2.isManaged, true);
  assert.equal(ctx2.disableLegacyMigration, true);
  assert.match(ctx2.homeDir, /ChatDevAgent$/);

  const ctx3 = resolveHomeContext({ argv: [], env: {} });
  assert.equal(ctx3.source, 'source-core');
  assert.equal(ctx3.isSourceCore, true);
  assert.equal(ctx3.disableLegacyMigration, false);
});

test('configuration/redact + reader: 空目录不写盘，且配置读取严格脱敏不泄露明文密钥', () => {
  const emptyDir = makeTmpDir('chatdev-empty-');
  try {
    const emptySnap = readConfiguration(emptyDir);
    assert.equal(emptySnap.startupReadiness.state, 'empty');
    assert.equal(emptySnap.startupReadiness.canStart, false);
    assert.deepEqual(fs.readdirSync(emptyDir), []);

    writeValidOaEnv(emptyDir, 18123);
    fs.writeFileSync(path.join(emptyDir, 'agents.json'), JSON.stringify({
      agents: {
        'oa-dev': {
          name: '开发助手',
          channels: {
            'weaver-oa': {
              uid: '10001',
              webhookPath: '/webhook/weaver-oa/oa-dev',
              callbackSecret: 'cb_secret_value_abc',
              webhookToken: 'wh_token_value_xyz',
            },
          },
          overrides: { agentBackend: 'mira', miraMode: 'chat', miraAssistant: 'dev-bot' },
        },
      },
    }), 'utf8');

    const snap = readConfiguration(emptyDir);
    assert.equal(snap.startupReadiness.state, 'ready');
    assert.equal(snap.startupReadiness.canStart, true);
    assert.equal(snap.connections.length, 1);
    assert.equal(snap.connections[0].localTarget.tool, 'mira');
    assert.equal(snap.connections[0].localTarget.botId, 'dev-bot');

    const serialized = JSON.stringify(snap);
    assert.doesNotMatch(serialized, /as_super_secret_5678/);
    assert.doesNotMatch(serialized, /ak_super_secret_1234/);
    assert.doesNotMatch(serialized, /cb_secret_value_abc/);
    assert.doesNotMatch(serialized, /wh_token_value_xyz/);
    assert.doesNotMatch(redactRawEnvText('OA_APP_SECRET=my_raw_secret_8888'), /my_raw_secret_8888/);
    assert.doesNotMatch(JSON.stringify(redactJsonValue({ callbackSecret: 'raw_cb_1234' })), /raw_cb_1234/);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('configuration/reader: 检测非法 JSON、重复回调路径、共享 Bot 与旧版只读预览', () => {
  const repoDir = makeTmpDir('chatdev-legacy-repo-');
  const legacyCore = path.join(repoDir, 'core');
  fs.mkdirSync(path.join(legacyCore, 'data'), { recursive: true });
  try {
    writeValidOaEnv(legacyCore, 18124);
    fs.writeFileSync(path.join(legacyCore, 'agents.json'), JSON.stringify({
      agents: {
        bot1: {
          name: '机器人1',
          oa: { uid: '2001', webhookPath: '/webhook/weaver-oa/same' },
          overrides: { agentBackend: 'openbot', openbotAgent: 'shared-bot' },
        },
        bot2: {
          name: '机器人2',
          oa: { uid: '2002', webhookPath: '/webhook/weaver-oa/same' },
          overrides: { agentBackend: 'openbot', openbotAgent: 'shared-bot' },
        },
      },
    }), 'utf8');
    fs.writeFileSync(path.join(legacyCore, 'groups.json'), '{ broken json', 'utf8');
    fs.writeFileSync(path.join(legacyCore, 'data', 'mira-watches.json'), JSON.stringify({ w1: { active: true } }), 'utf8');

    const beforeFiles = fs.readdirSync(legacyCore).sort();
    const preview = previewLegacySource(repoDir, path.join(repoDir, 'desktop-home'));
    const afterFiles = fs.readdirSync(legacyCore).sort();

    assert.equal(preview.ok, true);
    assert.equal(preview.readOnly, true);
    assert.equal(preview.resolvedCoreDir, legacyCore);
    assert.deepEqual(afterFiles, beforeFiles);
    assert.equal(preview.snapshot.startupReadiness.state, 'error');
    const codes = preview.snapshot.issues.map((i) => i.code);
    assert.ok(codes.includes('INVALID_GROUPS_JSON'));
    assert.ok(codes.includes('DUPLICATE_WEBHOOK_PATH'));
    assert.ok(codes.includes('SHARED_BOT_TARGET'));
    assert.ok(preview.risks.some((r) => r.code === 'MIRA_BACKGROUND_WATCHES'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('configuration/writer + desktop-prefs: 保留注释、检测 mtime 冲突、生成 backups 并支持回退', () => {
  const dir = makeTmpDir('chatdev-writer-');
  try {
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, '# Header comment\nPORT=17173\nHOST=0.0.0.0\nCUSTOM_KEEP=hello\n', 'utf8');
    const initialMtime = fs.statSync(envPath).mtimeMs;

    const r1 = updateEnvFile(dir, {
      target: '.env',
      updates: { PORT: '17200', HOST: '127.0.0.1' },
      expectedMtimeMs: initialMtime,
      reason: 'test-update',
    });
    assert.equal(r1.ok, true);
    assert.ok(r1.backupId);

    const updatedText = fs.readFileSync(envPath, 'utf8');
    assert.match(updatedText, /# Header comment/);
    assert.match(updatedText, /PORT=17200/);
    assert.match(updatedText, /CUSTOM_KEEP=hello/);

    // 传入旧 mtime 应触发冲突拒绝
    const conflict = updateEnvFile(dir, {
      target: '.env',
      updates: { PORT: '17300' },
      expectedMtimeMs: initialMtime - 5000,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'MTIME_CONFLICT');

    // 校验备份列表与回退
    const backups = listBackups(dir);
    assert.equal(backups.length, 1);
    const rb = rollbackBackup(dir, r1.backupId);
    assert.equal(rb.ok, true);
    assert.match(fs.readFileSync(envPath, 'utf8'), /PORT=17173/);

    // desktop.json 独立读写
    const p0 = readDesktopPrefs(dir);
    assert.equal(p0.closeBehavior, 'tray');
    const p1 = writeDesktopPrefs(dir, { closeBehavior: 'quit', launchAtLogin: true });
    assert.equal(p1.closeBehavior, 'quit');
    assert.equal(p1.launchAtLogin, true);
    assert.equal(readDesktopPrefs(dir).closeBehavior, 'quit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local-api.js: GET /local/wt/gc?apply=1 返回 405 且绝不执行实际清理，仅 POST 可 apply', async () => {
  const calls = [];
  const port = await getFreePort();
  const token = 'test-local-token-m1';
  const fakeConfig = { port, host: '127.0.0.1', defaultChannel: 'weaver-oa', maxBodyBytes: 1024 * 1024, localApiToken: token };
  const localApi = createLocalApi({
    config: fakeConfig,
    storage: { listHistoryKeys: () => [] },
    groupManager: { loadGroupsConfig: () => ({ projects: {}, groups: {} }) },
    agentManager: { load: () => [] },
    channelRegistry: { listIds: () => [], list: () => [], has: () => false, get: () => null },
    trackerRegistry: null,
    taskRegistry: { list: () => [] },
    lockManager: { list: () => [] },
    workspaceManager: {
      gcWorktrees: async (opts) => {
        calls.push(opts);
        return { ok: true, dryRun: opts.dryRun, removed: [], pruned: [], skipped: [], errors: [] };
      },
    },
    httpServer: { listWebhookRoutes: () => [] },
  });

  const server = createHttpServer(fakeConfig, localApi);
  await server.listen();
  try {
    const rUnauth = await fetch(`http://127.0.0.1:${port}/local/wt/gc`);
    assert.equal(rUnauth.status, 401);

    const rCors = await fetch(`http://127.0.0.1:${port}/local/wt/gc`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
    });
    assert.equal(rCors.status, 403);

    const rProxy = await fetch(`http://127.0.0.1:${port}/local/wt/gc`, {
      headers: { Authorization: `Bearer ${token}`, Forwarded: 'for=1.2.3.4' },
    });
    assert.equal(rProxy.status, 403);

    const rPlainPost = await fetch(`http://127.0.0.1:${port}/local/wt/gc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ apply: true }),
    });
    assert.equal(rPlainPost.status, 415);

    const rBad = await fetch(`http://127.0.0.1:${port}/local/wt/gc?apply=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rBad.status, 405);
    assert.equal(calls.length, 0);

    const rPreview = await fetch(`http://127.0.0.1:${port}/local/wt/gc`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rPreview.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dryRun, true);

    const rPost = await fetch(`http://127.0.0.1:${port}/local/wt/gc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apply: true }),
    });
    assert.equal(rPost.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].dryRun, false);
  } finally {
    await server.close();
  }
});

function sendIpcCommand(child, action, payload = {}) {
  return new Promise((resolve, reject) => {
    const reqId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      child.off('message', onMsg);
      reject(new Error(`IPC command timeout: ${action}`));
    }, 8000);
    const onMsg = (msg) => {
      if (msg && msg.kind === 'response' && msg.reqId === reqId) {
        clearTimeout(timer);
        child.off('message', onMsg);
        if (msg.ok) resolve(msg.data);
        else reject(new Error(msg.error || `command failed: ${action}`));
      }
    };
    child.on('message', onMsg);
    child.send({ kind: 'command', reqId, action, payload });
  });
}

test('core/index.js 受管 Node IPC 生命周期：ready -> snapshot -> pause/resume -> shutdown 释放端口，以及 CLI --home 回归', async () => {
  const homeDir = makeTmpDir('chatdev-ipc-ok-');
  const port = await getFreePort();
  writeValidOaEnv(homeDir, port);

  const coreEntry = path.resolve(__dirname, '..', 'index.js');
  const child = fork(coreEntry, ['--home', homeDir, '--managed'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, CHATDEV_HOME: '' },
  });

  const events = [];
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待 ready 超时')), 10000);
    child.on('message', (msg) => {
      if (msg?.kind === 'event') events.push(msg);
      if (msg?.kind === 'event' && msg.type === 'ready') {
        clearTimeout(timer);
        resolve(msg.payload.snapshot);
      }
      if (msg?.kind === 'event' && msg.type === 'startupError') {
        clearTimeout(timer);
        reject(new Error(`意外启动失败: ${JSON.stringify(msg.payload)}`));
      }
    });
  });

  try {
    const readySnap = await readyPromise;
    assert.equal(readySnap.serviceState, 'running');
    assert.equal(readySnap.port, port);
    assert.equal(readySnap.homeDir, homeDir);

    const health = await fetch(`http://127.0.0.1:${port}/local/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.homeDir, homeDir);
    assert.equal(health.managed, true);

    // 验证 CLI --home 可以直接查询受管核心状态
    const cliStatus = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'cli.js'), '--home', homeDir, 'status'], {
      encoding: 'utf8',
    });
    assert.equal(cliStatus.status, 0);
    assert.match(cliStatus.stdout, /\[运行中\]/);

    // 测试 pauseIntake / resumeIntake / getSnapshot
    const paused = await sendIpcCommand(child, 'pauseIntake');
    assert.equal(paused.paused, true);
    const snapPaused = await sendIpcCommand(child, 'getSnapshot');
    assert.equal(snapPaused.intake.paused, true);

    const resumed = await sendIpcCommand(child, 'resumeIntake');
    assert.equal(resumed.paused, false);

    // 优雅停服并确认释放端口
    const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    await sendIpcCommand(child, 'shutdown', { reason: 'test_done', timeoutMs: 3000 });
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0);
    assert.ok(events.some((e) => e.type === 'stopped'));

    // 确认端口已彻底释放
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(resolve));
    });
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('core/index.js 受管模式：空配置回报 CONFIG_ERROR，端口冲突回报 PORT_IN_USE 且不杀死占口进程', async () => {
  const coreEntry = path.resolve(__dirname, '..', 'index.js');

  // 1) 空配置
  const emptyHome = makeTmpDir('chatdev-ipc-empty-');
  try {
    const child = fork(coreEntry, ['--home', emptyHome, '--managed'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, CHATDEV_HOME: '', OA_AUTH_BASE: '', OA_API_BASE: '', OA_CORPID: '', OA_APP_KEY: '', OA_APP_SECRET: '' },
    });
    const errPayload = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等待 CONFIG_ERROR 超时')), 8000);
      child.on('message', (m) => {
        if (m?.kind === 'event' && m.type === 'startupError') {
          clearTimeout(t);
          resolve(m.payload);
        }
      });
    });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(errPayload.code, 'CONFIG_ERROR');
    assert.equal(code, 1);
  } finally {
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }

  // 2) 端口冲突
  const busyHome = makeTmpDir('chatdev-ipc-port-');
  const blocker = net.createServer();
  const busyPort = await new Promise((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port));
  });
  writeValidOaEnv(busyHome, busyPort);

  try {
    const child = fork(coreEntry, ['--home', busyHome, '--managed'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, CHATDEV_HOME: '' },
    });
    const errPayload = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等待 PORT_IN_USE 超时')), 8000);
      child.on('message', (m) => {
        if (m?.kind === 'event' && m.type === 'startupError') {
          clearTimeout(t);
          resolve(m.payload);
        }
      });
    });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(errPayload.code, 'PORT_IN_USE');
    assert.equal(errPayload.port, busyPort);
    assert.equal(code, 1);
    assert.equal(blocker.listening, true);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(busyHome, { recursive: true, force: true });
  }
});

test('core/index.js 受管模式：父进程 IPC 断连时自动优雅退出', async () => {
  const homeDir = makeTmpDir('chatdev-ipc-disc-');
  const port = await getFreePort();
  writeValidOaEnv(homeDir, port);

  const coreEntry = path.resolve(__dirname, '..', 'index.js');
  const child = fork(coreEntry, ['--home', homeDir, '--managed'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, CHATDEV_HOME: '' },
  });

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等待 ready 超时')), 8000);
      child.on('message', (m) => {
        if (m?.kind === 'event' && m.type === 'ready') {
          clearTimeout(t);
          resolve();
        }
      });
    });

    const exitPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('断连后核心未自动退出')), 8000);
      child.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    child.disconnect();
    const code = await exitPromise;
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
