const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveDirectWindowsCommand, spawnCapture } = require('./utils');
const { resolvePluginEntry } = require('./plugin-utils');
const { assertSafeGitRef } = require('./workspace/git');
const { createEngine } = require('./engine');
const { createStorage } = require('./storage');
const { createGroupManager } = require('./groups');
const { createPromptBuilder } = require('./prompt');
const { readLocalApiToken, getLocalTokenPath } = require('./local-auth');
const dingtalkPlugin = require('../../channels/dingtalk');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('security: resolveDirectWindowsCommand 与 spawnCapture 安全解包 .cmd 且防命令注入', async () => {
  const dir = makeTempDir('cda-sec-cmd-');
  try {
    const echoScript = path.join(dir, 'echo-argv.js');
    fs.writeFileSync(
      echoScript,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      'utf8',
    );

    if (process.platform === 'win32') {
      const fakeShim = path.join(dir, 'safe-shim.cmd');
      fs.writeFileSync(fakeShim, `@echo off\r\n"${process.execPath}" "${echoScript}" %*\r\n`, 'utf8');

      const resolved = resolveDirectWindowsCommand(fakeShim);
      assert.equal(resolved.unwrapped, true);
      assert.equal(path.resolve(resolved.command).toLowerCase(), path.resolve(process.execPath).toLowerCase());

      const markerFile = path.join(dir, 'pwned.txt');
      const payload = `" & echo pwned > "${markerFile}" & echo "%PATH%`;
      const res = await spawnCapture(fakeShim, ['--text', payload], { cwd: dir, shell: true });
      assert.equal(res.ok, true);
      assert.equal(fs.existsSync(markerFile), false, '不应触发 cmd.exe 命令注入');
      assert.deepEqual(JSON.parse(res.stdout), ['--text', payload]);

      const rawBat = path.join(dir, 'unsafe-arbitrary.cmd');
      fs.writeFileSync(rawBat, '@echo off\r\necho dangerous %*\r\n', 'utf8');
      const rawResolved = resolveDirectWindowsCommand(rawBat);
      assert.equal(rawResolved.unwrapped, false);
      const blocked = await spawnCapture(rawBat, ['arg1'], { cwd: dir, shell: true });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /拒绝通过 cmd\.exe 执行/);
    } else {
      const payload = '$(echo pwned) `id`';
      const res = await spawnCapture(process.execPath, [echoScript, '--text', payload], { cwd: dir, shell: true });
      assert.equal(res.ok, true);
      assert.deepEqual(JSON.parse(res.stdout), ['--text', payload]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security: resolvePluginEntry 拒绝路径穿越与分隔符注入', () => {
  const dir = makeTempDir('cda-sec-plug-');
  try {
    const insideDir = path.join(dir, 'plugins');
    const escapedFile = path.join(dir, 'evil.js');
    fs.mkdirSync(insideDir, { recursive: true });
    fs.writeFileSync(escapedFile, 'module.exports = {};', 'utf8');

    assert.equal(resolvePluginEntry('../evil', insideDir), null);
    assert.equal(resolvePluginEntry('a/../../evil', insideDir), null);
    assert.equal(resolvePluginEntry('foo\\bar', insideDir), null);
    assert.equal(resolvePluginEntry('', insideDir), null);

    const validFile = path.join(insideDir, 'good-plugin.js');
    fs.writeFileSync(validFile, 'module.exports = {};', 'utf8');
    assert.equal(resolvePluginEntry('good-plugin', insideDir), validFile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security: assertSafeGitRef 拒绝选项注入与非法引用名', () => {
  for (const bad of ['', '-o', '--exec=evil', '../x', 'a..b', 'feat branch', 'feat.lock', 'a@{1}', '/leading', 'trailing/']) {
    const r = assertSafeGitRef(bad);
    assert.equal(r.ok, false, `应拒绝非法 ref: ${JSON.stringify(bad)}`);
  }
  assert.equal(assertSafeGitRef('feat/req-101-fix').ok, true);
});

test('security: 钉钉通道拒绝非 https / 非 dingtalk.com 的 SSRF sessionWebhook', async () => {
  const { isValidDingtalkWebhookUrl } = dingtalkPlugin._internal;
  assert.equal(isValidDingtalkWebhookUrl('https://oapi.dingtalk.com/robot/sendBySession?session=abc'), true);
  assert.equal(isValidDingtalkWebhookUrl('https://sub.dingtalk.com/hook'), true);
  assert.equal(isValidDingtalkWebhookUrl('http://127.0.0.1:17173/local/send'), false);
  assert.equal(isValidDingtalkWebhookUrl('https://evil.example.com/oapi.dingtalk.com'), false);
  assert.equal(isValidDingtalkWebhookUrl('https://user:pass@oapi.dingtalk.com/hook'), false);

  const dir = makeTempDir('cda-sec-dt-');
  const prevId = process.env.DINGTALK_CLIENT_ID;
  const prevSec = process.env.DINGTALK_CLIENT_SECRET;
  process.env.DINGTALK_CLIENT_ID = 'dt_client_test';
  process.env.DINGTALK_CLIENT_SECRET = 'dt_secret_test';
  try {
    const ch = dingtalkPlugin.create({
      dataDir: dir,
      logDir: dir,
      imageDir: dir,
      fileDir: dir,
      legacyTempDir: null,
      defaultChannel: 'dingtalk',
      maxDownloadFileBytes: 1024 * 1024,
    });
    await assert.rejects(
      () => ch.sendMessage({
        chatId: 'dt-1',
        text: 'hello',
        meta: { sessionWebhook: 'http://127.0.0.1:8080/internal' },
      }),
      /无效或不受信任/,
    );
  } finally {
    if (prevId === undefined) delete process.env.DINGTALK_CLIENT_ID;
    else process.env.DINGTALK_CLIENT_ID = prevId;
    if (prevSec === undefined) delete process.env.DINGTALK_CLIENT_SECRET;
    else process.env.DINGTALK_CLIENT_SECRET = prevSec;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security: REQUIRE_MENTION=0 时仍强制校验发送人白名单，禁止未授权用户直触', async () => {
  const dir = makeTempDir('cda-sec-eng-');
  let invoked = 0;
  try {
    const cfg = {
      requireMention: false,
      defaultChannel: 'weaver-oa',
      dedupeWindowMs: 5000,
      maxParallel: 1,
      agentMaxConcurrent: 1,
      conflictStrategy: 'auto',
      pushEnabled: false,
      receiptEnabled: false,
      historyEnabled: false,
      historyMaxMessages: 20,
      historyMaxAgeMs: 3600000,
      historyItemMaxChars: 200,
      historyMaxPromptChars: 4000,
      historyTriggerWords: [],
      historyAlways: false,
      historyShortMessageChars: 0,
      historyNoInfoWords: [],
      sessionIdleMs: 60000,
      resetKeywords: ['新会话'],
      groupsConfigFile: path.join(dir, 'groups.json'),
      agentsConfigFile: path.join(dir, 'agents.json'),
      dataDir: dir,
      logDir: dir,
      promptDir: dir,
      imageDir: dir,
      fileDir: dir,
      reqLog: path.join(dir, 'req.jsonl'),
      replyLog: path.join(dir, 'reply.jsonl'),
      sessionFile: path.join(dir, 'sessions.json'),
      historyFile: path.join(dir, 'history.json'),
      tasksFile: path.join(dir, 'tasks.json'),
      legacyTempDir: null,
      allowedTriggerUsers: ['allowed-user'],
      gitBaseBranch: 'master',
      gitTestBranches: ['test'],
      logRetentionDays: 0,
      promptRetentionDays: 0,
      imageRetentionDays: 0,
      agentTimeoutMs: 10000,
    };
    const storage = createStorage(cfg);
    const groupManager = createGroupManager(cfg);
    const promptBuilder = createPromptBuilder(cfg, groupManager);
    const engine = createEngine({
      config: cfg,
      storage,
      groupManager,
      agentManager: null,
      taskRegistry: { list: () => [], listInProjects: () => [], matchReferencedTasks: () => ({ matched: [] }), markTurnIdle: () => {} },
      lockManager: { list: () => [] },
      promptBuilder,
      backendRunner: {
        getAdapter: () => ({ defaultMaxConcurrent: 1 }),
        runAgent: async () => {
          invoked += 1;
          return { ok: true, text: 'ok' };
        },
      },
      channelRegistry: { get: () => null },
      runtimeHost: null,
    });

    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: 'group-1',
      chatType: 'group',
      senderId: 'stranger-999',
      senderName: '路人',
      text: '帮我改代码',
      mentioned: false,
    });
    assert.equal(invoked, 0, '非白名单用户即使未 @ 也不得触发 AI');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security: readLocalApiToken 优先命中同端口且 PID 存活的受管目录 Token，避免过期文件遮蔽', () => {
  const dir = makeTempDir('cda-sec-tok-');
  try {
    const staleDir = path.join(dir, 'stale');
    const liveDir = path.join(dir, 'live');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(liveDir, { recursive: true });

    fs.writeFileSync(
      getLocalTokenPath(staleDir),
      JSON.stringify({ token: 'stale-dead-token', port: 17173, pid: 999999 }),
      'utf8',
    );
    fs.writeFileSync(
      getLocalTokenPath(liveDir),
      JSON.stringify({ token: 'live-active-token', port: 17173, pid: process.pid }),
      'utf8',
    );

    const found = readLocalApiToken([staleDir, liveDir], { port: 17173 });
    assert.equal(found.token, 'live-active-token');
    assert.equal(found.pid, process.pid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
