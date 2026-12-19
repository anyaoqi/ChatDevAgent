const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildHomePaths,
  readConfiguration,
  upsertAgentConnection,
  syncLearnedChannelIdentity,
  rebindAgentConnection,
  clearAgentSessionsOnDisk,
  updateEnvFile,
  upsertGroupConfig,
  deleteGroupConfig,
  upsertProjectConfig,
  deleteProjectConfig,
  createManualBackup,
  pruneOldBackups,
} = require('./configuration');
const { createOaStore } = require('../../channels/weaver-oa/store');
const { createStorage } = require('./storage');
const { createRuntimeState } = require('./runtime/state');

function makeTmpDir(prefix = 'chatdev-m3-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M3 群代答空值语义：disabled 写 enabled:false 而非空数组，inherit 省略 allowedTriggerUsers', () => {
  const dir = makeTmpDir();
  try {
    const res = upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '30001',
      name: '代答测试群',
      agents: ['oa-product'],
      directPermissionMode: 'allowlist',
      allowedUsers: ['u_admin'],
      delegates: [
        {
          agentId: 'oa-product',
          people: [{ name: '胡杰', uid: 'u_hj', aliases: ['杰哥'] }],
          permissionMode: 'disabled',
        },
        {
          agentId: 'oa-dev',
          people: [{ name: '张工', uid: '' }],
          permissionMode: 'inherit',
        },
        {
          agentId: 'oa-agile',
          people: [{ name: '李经理', uid: 'u_li' }],
          permissionMode: 'allow_all',
        },
        {
          agentId: 'oa-qa',
          people: [{ name: '测试', uid: 'u_qa' }],
          permissionMode: 'allowlist',
          allowedTriggerUsers: ['u_1', 'u_2'],
        },
      ],
    });
    assert.equal(res.ok, true);

    const raw = JSON.parse(fs.readFileSync(buildHomePaths(dir).groupsFile, 'utf8'));
    const rules = raw.groups['weaver-oa:30001'].delegates;
    assert.equal(rules.length, 4);

    // disabled: enabled === false 且不写空数组
    assert.equal(rules[0].enabled, false);
    assert.equal(rules[0].allowedTriggerUsers, undefined);

    // inherit: 省略 allowedTriggerUsers
    assert.equal(rules[1].enabled, true);
    assert.equal(rules[1].allowedTriggerUsers, undefined);

    // allow_all: ['*']
    assert.deepEqual(rules[2].allowedTriggerUsers, ['*']);

    // allowlist: 显式成员
    assert.deepEqual(rules[3].allowedTriggerUsers, ['u_1', 'u_2']);

    // 删除群与项目
    assert.equal(upsertProjectConfig(dir, { key: 'TMP', name: '临时项目' }).ok, true);
    assert.equal(deleteProjectConfig(dir, 'TMP').ok, true);
    assert.equal(deleteGroupConfig(dir, 'weaver-oa:30001').ok, true);
    assert.equal(readConfiguration(dir).groups.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 安全换绑：仅更新目标本地 Bot，保留线上凭证/策略并清空旧会话防继承', () => {
  const dir = makeTmpDir();
  try {
    upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '90001',
      callbackSecret: 'keep_cb_secret_xyz',
      webhookToken: 'keep_wh_token_abc',
      localTool: 'mira',
      localBot: 'dev-agent',
      miraMode: 'chat',
      contextRepos: true,
    });

    // 写入旧会话记录
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'agent-sessions.json'), JSON.stringify({
      '20001@oa-dev': { taskId: 'old-mira-session-1', lastAt: Date.now() },
      '20002@oa-dev': { taskId: 'old-mira-session-2', lastAt: Date.now() },
      '20001@oa-product': { taskId: 'other-bot-session', lastAt: Date.now() },
    }), 'utf8');

    const rb = rebindAgentConnection(dir, 'oa-dev', {
      localTool: 'openbot',
      localBot: '开发Agent-新',
    });
    assert.equal(rb.ok, true);
    assert.ok(rb.backupId);

    const cleared = clearAgentSessionsOnDisk(dir, 'oa-dev');
    assert.equal(cleared.removedCount, 2);

    const rawAgents = JSON.parse(fs.readFileSync(buildHomePaths(dir).agentsFile, 'utf8'));
    assert.equal(rawAgents.agents['oa-dev'].channels['weaver-oa'].callbackSecret, 'keep_cb_secret_xyz');
    assert.equal(rawAgents.agents['oa-dev'].channels['weaver-oa'].webhookToken, 'keep_wh_token_abc');
    assert.equal(rawAgents.agents['oa-dev'].overrides.agentBackend, 'openbot');
    assert.equal(rawAgents.agents['oa-dev'].overrides.openbotAgent, '开发Agent-新');
    assert.equal(rawAgents.agents['oa-dev'].overrides.miraAssistant, undefined);

    const remainingSessions = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'agent-sessions.json'), 'utf8'));
    assert.deepEqual(Object.keys(remainingSessions), ['20001@oa-product']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 storage.resetSessions 与 runtime/state 事件轨迹聚合及 Mira 后台等待统计', () => {
  const dir = makeTmpDir();
  try {
    const cfg = {
      dataDir: path.join(dir, 'data'),
      logDir: path.join(dir, 'logs'),
      promptDir: path.join(dir, 'logs', 'prompts'),
      imageDir: path.join(dir, 'logs', 'images'),
      fileDir: path.join(dir, 'logs', 'files'),
      reqLog: path.join(dir, 'logs', 'req.jsonl'),
      replyLog: path.join(dir, 'logs', 'reply.jsonl'),
      sessionFile: path.join(dir, 'data', 'agent-sessions.json'),
      historyFile: path.join(dir, 'data', 'agent-group-history.json'),
      legacyTempDir: null,
      sessionIdleMs: 3600000,
      logRetentionDays: 0,
      promptRetentionDays: 0,
      imageRetentionDays: 0,
    };
    const storage = createStorage(cfg);
    storage.rememberSession('weaver-oa', 'g1@oa-dev', 'sess-1');
    storage.rememberSession('weaver-oa', 'g1@oa-product', 'sess-2');
    storage.rememberSession('weaver-oa', 'g2@oa-dev', 'sess-3');

    const resGroup = storage.resetSessions({ channel: 'weaver-oa', chatId: 'g1' });
    assert.equal(resGroup.removedCount, 2);
    assert.equal(storage.getSessionCount(), 1);

    // 写入一条未过期 Mira 后台监听，验证快照采集
    fs.writeFileSync(path.join(cfg.dataDir, 'mira-watches.json'), JSON.stringify({
      'room1#10': {
        room: 'dm-ai-dev-agent+usr_1',
        expiresAt: Date.now() + 600000,
        delivery: { agentId: 'oa-dev', channel: 'weaver-oa', chatId: 'g2', question: '帮我查一下订单报错' },
      },
    }), 'utf8');

    const rt = createRuntimeState({ instanceId: 'test-1', homeCtx: { isManaged: true }, config: cfg });
    rt.recordEvent({ traceId: 'tr-abc', stage: 'inbound', channel: 'weaver-oa', agentId: 'oa-dev', chatId: 'g2', summary: '收到入站' });
    rt.recordEvent({ traceId: 'tr-abc', stage: 'route', channel: 'weaver-oa', agentId: 'oa-dev', chatId: 'g2', summary: '命中 oa-dev' });
    rt.recordEvent({ traceId: 'tr-abc', stage: 'push', level: 'error', channel: 'weaver-oa', agentId: 'oa-dev', chatId: 'g2', pushStatus: 'failed', actionHint: 'channels', summary: '回推失败' });

    const snap = rt.buildSnapshot({ storage });
    assert.equal(snap.backgroundWatches.length, 1);
    assert.equal(snap.recentTraces.length, 1);
    assert.equal(snap.recentTraces[0].steps.length, 3);
    assert.equal(snap.recentTraces[0].level, 'error');
    assert.equal(snap.recentTraces[0].actionHint, 'channels');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 upsertAgentConnection 切换本地工具时清理旧工具字段并标记 localTargetChanged，且校验扩展环境变量', () => {
  const dir = makeTmpDir('chatdev-p0-upsert-');
  try {
    const r1 = upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      localTool: 'mira',
      localBot: 'dev-agent',
      miraMode: 'chat',
      miraChatRoom: 'dm-ai-dev-agent+usr_1',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.localTargetChanged, false);

    // 未变更本地工具目标时 localTargetChanged === false
    const rSame = upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手改名',
      platform: 'weaver-oa',
      localTool: 'mira',
      localBot: 'dev-agent',
      miraMode: 'chat',
    });
    assert.equal(rSame.ok, true);
    assert.equal(rSame.localTargetChanged, false);

    // 切换为 openbot 后应清理 mira* 遗留字段并标记 localTargetChanged === true
    const rSwitch = upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手改名',
      platform: 'weaver-oa',
      localTool: 'openbot',
      localBot: 'openbot-dev',
    });
    assert.equal(rSwitch.ok, true);
    assert.equal(rSwitch.localTargetChanged, true);

    const raw = JSON.parse(fs.readFileSync(buildHomePaths(dir).agentsFile, 'utf8'));
    const ov = raw.agents['oa-dev'].overrides;
    assert.equal(ov.agentBackend, 'openbot');
    assert.equal(ov.openbotAgent, 'openbot-dev');
    assert.equal(ov.miraAssistant, undefined);
    assert.equal(ov.miraMode, undefined);
    assert.equal(ov.miraChatRoom, undefined);

    // 扩展环境变量范围校验
    const badChars = updateEnvFile(dir, { target: '.env', updates: { PRODUCT_REPLY_MAX_CHARS: '12' } });
    assert.equal(badChars.ok, false);
    assert.equal(badChars.code, 'VALIDATION_ERROR');

    const badPatrol = updateEnvFile(dir, { target: '.env', updates: { PATROL_DEFAULT_INTERVAL_MIN: '1' } });
    assert.equal(badPatrol.ok, false);
    assert.equal(badPatrol.code, 'VALIDATION_ERROR');

    const okEnv = updateEnvFile(dir, {
      target: '.env',
      updates: { PRODUCT_REPLY_MAX_CHARS: '200', PATROL_DEFAULT_INTERVAL_MIN: '15' },
    });
    assert.equal(okEnv.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 createManualBackup 与 pruneOldBackups 手动备份并仅保留最新 N 份', async () => {
  const dir = makeTmpDir('chatdev-p2-backup-');
  try {
    const emptyRes = createManualBackup(dir, 'manual-backup');
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.code, 'NO_CONFIG_FILES');

    fs.writeFileSync(path.join(dir, '.env'), 'PORT=17173\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'agents.json'), '{"agents":{}}\n', 'utf8');

    const b1 = createManualBackup(dir, 'manual-1');
    assert.equal(b1.ok, true);
    assert.equal(b1.backup.files.length, 2);
    await new Promise((r) => setTimeout(r, 15));
    const b2 = createManualBackup(dir, 'manual-2');
    await new Promise((r) => setTimeout(r, 15));
    const b3 = createManualBackup(dir, 'manual-3');
    assert.equal(b2.ok, true);
    assert.equal(b3.ok, true);
    assert.equal(b3.backups.length, 3);

    const pruneRes = pruneOldBackups(dir, 2);
    assert.equal(pruneRes.ok, true);
    assert.equal(pruneRes.removedCount, 1);
    assert.equal(pruneRes.keptCount, 2);
    assert.equal(pruneRes.backups.length, 2);
    assert.equal(pruneRes.backups.some((b) => b.id === b3.backup.id), true);
    assert.equal(pruneRes.backups.some((b) => b.id === b2.backup.id), true);
    assert.equal(pruneRes.backups.some((b) => b.id === b1.backup.id), false);
    assert.equal(fs.existsSync(path.join(dir, 'backups', b1.backup.id)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PUBLIC_BASE_URL 校验规范化与 robotOnly 同步修改 OA 机器人名称', () => {
  const dir = makeTmpDir('chatdev-public-url-');
  try {
    const badProto = updateEnvFile(dir, { target: '.env', updates: { PUBLIC_BASE_URL: 'ftp://example.com' } });
    assert.equal(badProto.ok, false);
    assert.equal(badProto.code, 'VALIDATION_ERROR');

    const badQuery = updateEnvFile(dir, { target: '.env', updates: { PUBLIC_BASE_URL: 'https://example.ts.net/?a=1' } });
    assert.equal(badQuery.ok, false);
    assert.equal(badQuery.code, 'VALIDATION_ERROR');

    const goodEnv = updateEnvFile(dir, { target: '.env', updates: { PUBLIC_BASE_URL: 'https://example.ts.net///' } });
    assert.equal(goodEnv.ok, true);
    assert.equal(readConfiguration(dir).system.publicBaseUrl, 'https://example.ts.net');

    const initConn = upsertAgentConnection(dir, {
      id: 'dev-a',
      name: '开发Agent A',
      platform: 'weaver-oa',
      robotName: '旧名字',
      webhookPath: '/callback',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(initConn.ok, true);

    const renameOnly = upsertAgentConnection(dir, {
      id: 'dev-a',
      robotOnly: true,
      platform: 'weaver-oa',
      robotName: '开发助手-先锋',
      syncConnectionName: true,
      webhookPath: '/should-not-change',
    });
    assert.equal(renameOnly.ok, true);
    const conn = readConfiguration(dir).connections[0];
    assert.equal(conn.name, '开发助手-先锋');
    assert.equal(conn.channelBindings['weaver-oa'].name, '开发助手-先锋');
    assert.equal(conn.channelBindings['weaver-oa'].webhookPath, '/callback');
    assert.equal(conn.localTarget.botId, 'dev-agent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncLearnedChannelIdentity auto-updates uid, robot name and empty token idempotently, and reader falls back to oa-runtime-meta', () => {
  const dir = makeTmpDir('chatdev-m3-identity-');
  try {
    const createRes = upsertAgentConnection(dir, {
      id: 'agile',
      name: 'agile',
      platform: 'weaver-oa',
      webhookPath: '/webhook/weaver-oa/agile',
      localTool: 'mira',
      localBot: 'agile',
    });
    assert.equal(createRes.ok, true);

    const firstSync = syncLearnedChannelIdentity(dir, {
      agentId: 'agile',
      channel: 'weaver-oa',
      uid: '1797403251700022645',
      name: '敏捷系统助手-如意',
      webhookPath: '/webhook/weaver-oa/agile',
      robotToken: 'tok_auto_12345',
    });
    assert.equal(firstSync.ok, true);
    assert.equal(firstSync.changed, true);
    assert.equal(firstSync.name, '敏捷系统助手-如意');
    assert.equal(firstSync.connectionName, '敏捷系统助手-如意');

    const secondSync = syncLearnedChannelIdentity(dir, {
      agentId: 'agile',
      channel: 'weaver-oa',
      uid: '1797403251700022645',
      name: '敏捷系统助手-如意',
      webhookPath: '/webhook/weaver-oa/agile',
      robotToken: 'tok_should_not_overwrite',
    });
    assert.equal(secondSync.ok, true);
    assert.equal(secondSync.changed, false);

    const snap = readConfiguration(dir);
    assert.equal(snap.connections[0].name, '敏捷系统助手-如意');
    assert.equal(snap.connections[0].channelBindings['weaver-oa'].uid, '1797403251700022645');
    assert.equal(snap.connections[0].channelBindings['weaver-oa'].name, '敏捷系统助手-如意');
    assert.equal(snap.connections[0].channelBindings['weaver-oa'].hasWebhookToken, true);

    // 验证当 agents.json 中未填写 uid/name 时，reader 可从 oa-runtime-meta.json 自动兜底
    const createRes2 = upsertAgentConnection(dir, {
      id: 'dev-b',
      name: 'dev-b',
      platform: 'weaver-oa',
      webhookPath: '/webhook/weaver-oa/dev-b',
      localTool: 'mira',
      localBot: 'developer',
    });
    assert.equal(createRes2.ok, true);
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const store = createOaStore(
      { dataDir, logDir: dataDir },
      { authBase: 'https://oa.example.test', corpid: 'corp-test' },
    );
    const learned = store.learnRobotIdentity({
      agentId: 'dev-b',
      robotUid: '1796956617700099999',
      robotName: '开发助手-启明',
      routePath: '/webhook/weaver-oa/dev-b',
    });
    assert.equal(learned.changed, true);
    assert.equal(store.getLearnedRobotName('dev-b'), '开发助手-启明');
    assert.equal(store.getLearnedRobotRoute('dev-b'), '/webhook/weaver-oa/dev-b');

    const snapWithFallback = readConfiguration(dir);
    const devB = snapWithFallback.connections.find((c) => c.id === 'dev-b');
    assert.equal(devB.channelBindings['weaver-oa'].uid, '1796956617700099999');
    assert.equal(devB.channelBindings['weaver-oa'].name, '开发助手-启明');
    assert.equal(devB.name, '开发助手-启明');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
