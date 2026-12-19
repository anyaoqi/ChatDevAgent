const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  buildHomePaths,
  readConfiguration,
  upsertAgentConnection,
  setAgentConnectionEnabled,
  deleteAgentConnection,
  upsertGroupConfig,
  upsertProjectConfig,
  listBackups,
} = require('./configuration');
const { createStorage } = require('./storage');
const { createGroupManager } = require('./groups');
const { createAgentManager } = require('./agents');
const { createPromptBuilder } = require('./prompt');
const { createEngine } = require('./engine');
const { createHttpServer } = require('./http-server');
const weaverOaPlugin = require('../../channels/weaver-oa');

function makeTmpDir(prefix = 'chatdev-m2-test-') {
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

test('M2 configuration writers: 连接/群/项目原子写入、去重校验、保留未知字段与原密钥、自动备份', () => {
  const dir = makeTmpDir('chatdev-m2-cfg-');
  try {
    // 先放一个带自定义扩展键的初始 agents.json
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
      _comment: 'keep-me',
      agents: {},
    }), 'utf8');

    const r1 = upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '1000001',
      webhookPath: '/webhook/weaver-oa/oa-dev',
      callbackSecret: 'cb_secret_keep_1',
      webhookToken: 'wh_token_keep_1',
      localTool: 'mira',
      localBot: 'dev-agent',
      miraMode: 'chat',
      contextRepos: true,
      contextWorktree: true,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.requiresRestart, false);

    // 二次更新不传 secret，应保留原密钥与 _comment
    const r1b = upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手-先锋',
      platform: 'weaver-oa',
      uid: '1000001',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(r1b.ok, true);
    const rawAgents = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8'));
    assert.equal(rawAgents._comment, 'keep-me');
    assert.equal(rawAgents.agents['oa-dev'].channels['weaver-oa'].callbackSecret, 'cb_secret_keep_1');
    assert.equal(rawAgents.agents['oa-dev'].channels['weaver-oa'].webhookToken, 'wh_token_keep_1');

    // 重复 UID 或重复 webhookPath 应被拒绝
    const dupUid = upsertAgentConnection(dir, {
      id: 'oa-dup',
      name: '冲突机器人',
      platform: 'weaver-oa',
      uid: '1000001',
      localTool: 'mira',
      localBot: 'product-beichen',
    });
    assert.equal(dupUid.ok, false);
    assert.equal(dupUid.code, 'DUPLICATE_ROBOT_UID');

    const dupPath = upsertAgentConnection(dir, {
      id: 'oa-dup2',
      name: '冲突路径',
      platform: 'weaver-oa',
      uid: '1000009',
      webhookPath: '/webhook/weaver-oa/oa-dev',
      localTool: 'mira',
      localBot: 'product-beichen',
    });
    assert.equal(dupPath.ok, false);
    assert.equal(dupPath.code, 'DUPLICATE_WEBHOOK_PATH');

    // 新增第二个 OA 机器人绑定同一 Mira 内的另一个 Bot
    const r2 = upsertAgentConnection(dir, {
      id: 'oa-product',
      name: '产品助手',
      platform: 'weaver-oa',
      uid: '1000002',
      localTool: 'mira',
      localBot: 'product-beichen',
      requirePublicTag: true,
    });
    assert.equal(r2.ok, true);

    // 写入项目与两个群
    assert.equal(upsertProjectConfig(dir, {
      key: 'ORDERS',
      name: '订单系统',
      baseBranch: 'master',
      testBranches: ['test'],
      repos: [{ role: '后端', path: dir }],
    }).ok, true);
    assert.equal(upsertProjectConfig(dir, {
      key: 'MEMBERS',
      name: '会员系统',
      baseBranch: 'main',
      testBranches: ['dev'],
      repos: [{ role: '前端', path: dir }],
    }).ok, true);
    assert.equal(upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '20001',
      name: '订单项目群',
      projects: ['ORDERS'],
      agents: ['oa-dev', 'oa-product'],
      directPermissionMode: 'allowlist',
      allowedUsers: ['u_owner'],
    }).ok, true);
    assert.equal(upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '20002',
      name: '会员项目群',
      projects: ['MEMBERS'],
      agents: ['oa-dev'],
      directPermissionMode: 'allow_all',
    }).ok, true);

    const snap = readConfiguration(dir);
    assert.equal(snap.connections.length, 2);
    assert.equal(snap.projects.length, 2);
    assert.equal(snap.groups.length, 2);
    assert.ok(listBackups(dir).length >= 3);

    // 停用与删除测试
    assert.equal(setAgentConnectionEnabled(dir, 'oa-product', false).ok, true);
    assert.equal(readConfiguration(dir).connections.find((c) => c.id === 'oa-product').enabled, false);
    assert.equal(deleteAgentConnection(dir, 'oa-product').ok, true);
    assert.equal(readConfiguration(dir).connections.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M2 核心路由验收：双 OA 机器人绑定同工具双 Bot；单机器人跨两群固定调用同一 Bot 且项目与原路回推隔离；联调探针不调 AI', async () => {
  const dir = makeTmpDir('chatdev-m2-route-');
  try {
    upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '1000001',
      localTool: 'mira',
      localBot: 'dev-agent',
      contextRepos: true,
    });
    upsertAgentConnection(dir, {
      id: 'oa-product',
      name: '产品助手',
      platform: 'weaver-oa',
      uid: '1000002',
      localTool: 'mira',
      localBot: 'product-beichen',
    });
    upsertAgentConnection(dir, {
      id: 'oa-draft',
      name: '草稿助手',
      platform: 'weaver-oa',
      uid: '1000003',
      localTool: 'mira',
      localBot: 'developer',
      draft: true,
    });
    upsertProjectConfig(dir, { key: 'ORDERS', name: '订单系统', repos: [{ role: '后端', path: 'D:\\Repos\\orders' }] });
    upsertProjectConfig(dir, { key: 'MEMBERS', name: '会员系统', repos: [{ role: '后端', path: 'D:\\Repos\\members' }] });
    upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '20001',
      name: '订单项目群',
      projects: ['ORDERS'],
      agents: ['oa-dev', 'oa-product', 'oa-draft'],
      directPermissionMode: 'allow_all',
    });
    upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '20002',
      name: '会员项目群',
      projects: ['MEMBERS'],
      agents: ['oa-dev'],
      directPermissionMode: 'allow_all',
    });

    const cfg = {
      defaultChannel: 'weaver-oa',
      agentBackend: 'mira',
      pushEnabled: true,
      dedupeWindowMs: 10000,
      requireMention: true,
      maxPending: 10,
      maxParallel: 3,
      agentMaxConcurrent: 2,
      conflictStrategy: 'auto',
      allowedTriggerUsers: [],
      groupsConfigFile: buildHomePaths(dir).groupsFile,
      agentsConfigFile: buildHomePaths(dir).agentsFile,
      historyEnabled: true,
      historyMaxMessages: 50,
      historyMaxAgeMs: 3600000,
      historyItemMaxChars: 200,
      historyMaxPromptChars: 4000,
      historyTriggerWords: [],
      historyAlways: false,
      historyShortMessageChars: 0,
      historyNoInfoWords: [],
      sessionIdleMs: 3600000,
      resetKeywords: ['/new'],
      sessionMaxContextTokens: 0,
      receiptEnabled: false,
      receiptDelayMs: 20000,
      receiptText: '已收到',
      legacyTempDir: null,
      dataDir: path.join(dir, 'data'),
      logDir: path.join(dir, 'logs'),
      promptDir: path.join(dir, 'logs', 'prompts'),
      imageDir: path.join(dir, 'logs', 'images'),
      fileDir: path.join(dir, 'logs', 'files'),
      reqLog: path.join(dir, 'logs', 'agent-requests.jsonl'),
      replyLog: path.join(dir, 'logs', 'agent-replies.jsonl'),
      sessionFile: path.join(dir, 'data', 'agent-sessions.json'),
      historyFile: path.join(dir, 'data', 'agent-group-history.json'),
      logRetentionDays: 0,
      promptRetentionDays: 0,
      imageRetentionDays: 0,
    };

    const storage = createStorage(cfg);
    const groupManager = createGroupManager(cfg);
    const agentManager = createAgentManager(cfg);
    const promptBuilder = createPromptBuilder(cfg, groupManager);

    const runCalls = [];
    const sentMessages = [];
    const observedEvents = [];

    const backendRunner = {
      getAdapter: () => ({ defaultMaxConcurrent: 1 }),
      runAgent: async (promptText, existing, _images, runCtx) => {
        runCalls.push({
          agentId: runCtx.agent?.id,
          miraAssistant: runCtx.agent?.overrides?.miraAssistant,
          chatId: runCtx.chatId,
          promptText,
        });
        return {
          ok: true,
          text: `reply-from-${runCtx.agent?.overrides?.miraAssistant}-to-${runCtx.chatId}`,
          taskId: `sess-${runCtx.agent?.id}-${runCtx.chatId}`,
        };
      },
    };
    const channelRegistry = {
      get: () => ({
        id: 'weaver-oa',
        name: '泛微 OA',
        capabilities: { markdown: true, nativeQuote: true },
        sendMessage: async (payload) => {
          sentMessages.push(payload);
          return { ok: true };
        },
      }),
    };

    const engine = createEngine({
      config: cfg,
      storage,
      groupManager,
      agentManager,
      taskRegistry: null,
      lockManager: null,
      promptBuilder,
      backendRunner,
      channelRegistry,
      runtimeHost: null,
      onStateChange: (ev) => observedEvents.push(ev),
    });

    // 1. 仅入站联调捕获模式：捕获群和发送人，但绝不调用 AI
    engine.setVerifyProbe({ active: true, agentId: 'oa-dev', channel: 'weaver-oa', mode: 'inbound_only' });
    const probeRes = await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '20001',
      chatType: 'group',
      senderId: 'u_test',
      senderName: '张三',
      text: '联调测试',
      mentioned: true,
      agentId: 'oa-dev',
      botId: '1000001',
      meta: { agentId: 'oa-dev', routePath: '/webhook/weaver-oa/oa-dev' },
    });
    assert.equal(probeRes.verifyCaptured, true);
    assert.equal(runCalls.length, 0);
    assert.ok(observedEvents.some((e) => e.stage === 'verify_capture' && e.capture.chatId === '20001' && e.capture.senderId === 'u_test'));
    engine.setVerifyProbe({ active: false });

    // 2. 草稿连接严格拒绝，绝不静默切到其他 Bot
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '20001',
      chatType: 'group',
      senderId: 'u_test',
      text: '试一下草稿',
      mentioned: true,
      agentId: 'oa-draft',
      botId: '1000003',
      meta: { agentId: 'oa-draft' },
    });
    await engine.waitForDrain(3000);
    assert.equal(runCalls.length, 0);

    // 3. 同一群 20001 同时触发 oa-dev 和 oa-product（相同文本相同发送人，不应互相去重！）
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '20001',
      chatType: 'group',
      senderId: 'u_owner',
      senderName: '安耀奇',
      text: '帮我看一下这个问题',
      mentioned: true,
      agentId: 'oa-dev',
      botId: '1000001',
      meta: { agentId: 'oa-dev' },
    });
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '20001',
      chatType: 'group',
      senderId: 'u_owner',
      senderName: '安耀奇',
      text: '帮我看一下这个问题',
      mentioned: true,
      agentId: 'oa-product',
      botId: '1000002',
      meta: { agentId: 'oa-product' },
    });
    // 4. 同一机器人 oa-dev 在第二个群 20002 收到请求 -> 调用同一个 dev-agent，注入 MEMBERS 项目，原路回推 20002
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '20002',
      chatType: 'group',
      senderId: 'u_other',
      senderName: '李四',
      text: '查一下会员接口',
      mentioned: true,
      agentId: 'oa-dev',
      botId: '1000001',
      meta: { agentId: 'oa-dev' },
    });

    const drain = await engine.waitForDrain(5000);
    assert.equal(drain.drained, true);
    assert.equal(runCalls.length, 3);

    const devOrderCall = runCalls.find((c) => c.agentId === 'oa-dev' && c.chatId === '20001');
    const devMemberCall = runCalls.find((c) => c.agentId === 'oa-dev' && c.chatId === '20002');
    const prodOrderCall = runCalls.find((c) => c.agentId === 'oa-product' && c.chatId === '20001');

    assert.equal(devOrderCall.miraAssistant, 'dev-agent');
    assert.match(devOrderCall.promptText, /订单系统/);
    assert.equal(devMemberCall.miraAssistant, 'dev-agent');
    assert.match(devMemberCall.promptText, /会员系统/);
    assert.equal(prodOrderCall.miraAssistant, 'product-beichen');
    assert.match(prodOrderCall.promptText, /订单系统/);

    assert.equal(sentMessages.length, 3);
    assert.ok(sentMessages.some((m) => m.chatId === '20001' && m.meta.agentId === 'oa-dev' && m.text.includes('dev-agent-to-20001')));
    assert.ok(sentMessages.some((m) => m.chatId === '20002' && m.meta.agentId === 'oa-dev' && m.text.includes('dev-agent-to-20002')));
    assert.ok(sentMessages.some((m) => m.chatId === '20001' && m.meta.agentId === 'oa-product' && m.text.includes('product-beichen-to-20001')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M2 OA 回调日志脱敏：校验 secret 失败与成功均绝不向 agent-requests.jsonl 写入明文 secret 或 robotToken', async () => {
  const dir = makeTmpDir('chatdev-m2-oalog-');
  const prevEnv = {
    OA_AUTH_BASE: process.env.OA_AUTH_BASE,
    OA_API_BASE: process.env.OA_API_BASE,
    OA_CORPID: process.env.OA_CORPID,
    OA_APP_KEY: process.env.OA_APP_KEY,
    OA_APP_SECRET: process.env.OA_APP_SECRET,
    CALLBACK_SECRET: process.env.CALLBACK_SECRET,
  };
  process.env.OA_AUTH_BASE = 'http://127.0.0.1:20600';
  process.env.OA_API_BASE = 'http://127.0.0.1:10600';
  process.env.OA_CORPID = 'corp_log_test';
  process.env.OA_APP_KEY = 'ak_log_test';
  process.env.OA_APP_SECRET = 'as_log_test';
  process.env.CALLBACK_SECRET = 'super_secret_cb_token_8888';

  const port = await getFreePort();
  const reqLog = path.join(dir, 'logs', 'agent-requests.jsonl');
  fs.mkdirSync(path.dirname(reqLog), { recursive: true });
  const coreCfg = {
    port,
    host: '127.0.0.1',
    maxBodyBytes: 1024 * 1024,
    dataDir: path.join(dir, 'data'),
    logDir: path.join(dir, 'logs'),
    reqLog,
    legacyTempDir: null,
    dedupeWindowMs: 10000,
    requireMention: true,
  };

  const server = createHttpServer(coreCfg, async (_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const oa = weaverOaPlugin.create(coreCfg);
  await oa.start({
    services: { agentManager: null },
    registerWebhook: (p, h) => server.registerWebhook(p, h),
    onMessage: async () => ({ accepted: true }),
  });
  await server.listen();

  try {
    // 1. 错误 secret 请求 -> 401
    const rBad = await fetch(`http://127.0.0.1:${port}/webhook/weaver-oa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', secret: 'wrong_secret_leaked_9999' },
      body: JSON.stringify({ robotToken: 'raw_robot_token_should_not_log_1111' }),
    });
    assert.equal(rBad.status, 401);

    // 2. 正确 secret 请求 -> 200
    const rGood = await fetch(`http://127.0.0.1:${port}/webhook/weaver-oa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', secret: 'super_secret_cb_token_8888' },
      body: JSON.stringify({
        robotToken: 'raw_robot_token_should_not_log_2222',
        '触发群组': '20001',
        '触发人': 'u_01',
        '触发内容': '@开发助手 你好',
      }),
    });
    assert.equal(rGood.status, 200);

    const logText = fs.readFileSync(reqLog, 'utf8');
    assert.doesNotMatch(logText, /wrong_secret_leaked_9999/);
    assert.doesNotMatch(logText, /super_secret_cb_token_8888/);
    assert.doesNotMatch(logText, /raw_robot_token_should_not_log_1111/);
    assert.doesNotMatch(logText, /raw_robot_token_should_not_log_2222/);
    assert.match(logText, /rejected_secret/);
    assert.match(logText, /accepted/);
  } finally {
    await server.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 engine.waitForDrain(timeoutMs, agentId): 按单连接排空且不被其他连接的长任务阻塞', async () => {
  const dir = makeTmpDir('chatdev-p0-drain-');
  try {
    upsertAgentConnection(dir, {
      id: 'oa-a',
      name: '助手A',
      platform: 'weaver-oa',
      uid: '7001',
      localTool: 'mira',
      localBot: 'bot-a',
    });
    upsertAgentConnection(dir, {
      id: 'oa-b',
      name: '助手B',
      platform: 'weaver-oa',
      uid: '7002',
      localTool: 'mira',
      localBot: 'bot-b',
    });
    const cfg = {
      defaultChannel: 'weaver-oa',
      agentBackend: 'mira',
      pushEnabled: false,
      requireMention: false,
      dedupeWindowMs: 10000,
      maxPending: 10,
      maxParallel: 4,
      agentMaxConcurrent: 1,
      conflictStrategy: 'auto',
      groupsConfigFile: buildHomePaths(dir).groupsFile,
      agentsConfigFile: buildHomePaths(dir).agentsFile,
      dataDir: path.join(dir, 'data'),
      logDir: path.join(dir, 'logs'),
      promptDir: path.join(dir, 'logs', 'prompts'),
      imageDir: path.join(dir, 'logs', 'images'),
      fileDir: path.join(dir, 'logs', 'files'),
      reqLog: path.join(dir, 'logs', 'req.jsonl'),
      replyLog: path.join(dir, 'logs', 'reply.jsonl'),
      sessionFile: path.join(dir, 'data', 'sessions.json'),
      historyFile: path.join(dir, 'data', 'history.json'),
      tasksFile: path.join(dir, 'data', 'tasks.json'),
      legacyTempDir: null,
      allowedTriggerUsers: [],
      gitBaseBranch: 'master',
      gitTestBranches: ['test'],
      historyEnabled: false,
      historyMaxMessages: 50,
      historyMaxAgeMs: 3600000,
      historyItemMaxChars: 200,
      historyMaxPromptChars: 4000,
      historyTriggerWords: [],
      historyAlways: false,
      historyShortMessageChars: 0,
      historyNoInfoWords: [],
      receiptEnabled: false,
      sessionIdleMs: 3600000,
      resetKeywords: [],
      logRetentionDays: 0,
      promptRetentionDays: 0,
      imageRetentionDays: 0,
    };
    const storage = createStorage(cfg);
    const groupManager = createGroupManager(cfg);
    const agentManager = createAgentManager(cfg);
    const promptBuilder = createPromptBuilder(cfg, groupManager);

    let releaseB;
    const bHold = new Promise((r) => { releaseB = r; });
    const engine = createEngine({
      config: cfg,
      storage,
      groupManager,
      agentManager,
      taskRegistry: { list: () => [], listInProjects: () => [], matchReferencedTasks: () => ({ matched: [] }), markTurnIdle: () => {} },
      lockManager: { list: () => [] },
      promptBuilder,
      backendRunner: {
        getAdapter: () => ({ defaultMaxConcurrent: 1 }),
        runAgent: async (_p, _s, _img, ctx) => {
          if (ctx.agent.id === 'oa-b') {
            await bHold;
          } else {
            await new Promise((r) => setTimeout(r, 40));
          }
          return { ok: true, text: 'done', state: 'completed', taskId: `t-${ctx.agent.id}` };
        },
      },
      channelRegistry: {
        get: () => ({ capabilities: { markdown: false, nativeQuote: false } }),
      },
    });

    await engine.handleInbound({ channel: 'weaver-oa', chatId: '100', chatType: 'group', senderId: 'u1', text: 'A', mentioned: true, agentId: 'oa-a', botId: '7001' });
    await engine.handleInbound({ channel: 'weaver-oa', chatId: '100', chatType: 'group', senderId: 'u1', text: 'B', mentioned: true, agentId: 'oa-b', botId: '7002' });

    const drainA = await engine.waitForDrain(2000, 'oa-a');
    assert.equal(drainA.drained, true);
    assert.equal(drainA.remaining.runningCount, 0);

    const drainBTimedOut = await engine.waitForDrain(80, 'oa-b');
    assert.equal(drainBTimedOut.drained, false);

    releaseB();
    const drainB = await engine.waitForDrain(2000, 'oa-b');
    assert.equal(drainB.drained, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyProbe requireMention 与全链路回推追踪：过滤未 @机器人 消息、输出 traceId、replyLog 含 agentId 且 /status 发出 push 事件', async () => {
  const dir = makeTmpDir('chatdev-m2-probe-');
  try {
    upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '8001',
      localTool: 'mira',
      localBot: 'dev-bot',
    });
    const cfg = {
      defaultChannel: 'weaver-oa',
      agentBackend: 'mira',
      pushEnabled: true,
      requireMention: true,
      dedupeWindowMs: 10000,
      maxPending: 10,
      maxParallel: 2,
      agentMaxConcurrent: 1,
      conflictStrategy: 'auto',
      groupsConfigFile: buildHomePaths(dir).groupsFile,
      agentsConfigFile: buildHomePaths(dir).agentsFile,
      dataDir: path.join(dir, 'data'),
      logDir: path.join(dir, 'logs'),
      promptDir: path.join(dir, 'logs', 'prompts'),
      imageDir: path.join(dir, 'logs', 'images'),
      fileDir: path.join(dir, 'logs', 'files'),
      reqLog: path.join(dir, 'logs', 'req.jsonl'),
      replyLog: path.join(dir, 'logs', 'reply.jsonl'),
      sessionFile: path.join(dir, 'data', 'sessions.json'),
      historyFile: path.join(dir, 'data', 'history.json'),
      tasksFile: path.join(dir, 'data', 'tasks.json'),
      legacyTempDir: null,
      allowedTriggerUsers: [],
      gitBaseBranch: 'master',
      gitTestBranches: ['test'],
      historyEnabled: true,
      historyMaxMessages: 50,
      historyMaxAgeMs: 3600000,
      historyItemMaxChars: 200,
      historyMaxPromptChars: 4000,
      historyTriggerWords: [],
      historyAlways: false,
      historyShortMessageChars: 0,
      historyNoInfoWords: [],
      receiptEnabled: false,
      sessionIdleMs: 3600000,
      resetKeywords: [],
      logRetentionDays: 0,
      promptRetentionDays: 0,
      imageRetentionDays: 0,
    };
    const storage = createStorage(cfg);
    const groupManager = createGroupManager(cfg);
    const agentManager = createAgentManager(cfg);
    const promptBuilder = createPromptBuilder(cfg, groupManager);
    const observedEvents = [];
    const sentMessages = [];

    const engine = createEngine({
      config: cfg,
      storage,
      groupManager,
      agentManager,
      taskRegistry: null,
      lockManager: null,
      promptBuilder,
      backendRunner: {
        getAdapter: () => ({ defaultMaxConcurrent: 1 }),
        runAgent: async () => ({ ok: true, text: '测试回复成功', state: 'completed', taskId: 't-1' }),
      },
      channelRegistry: {
        get: () => ({
          capabilities: { markdown: false, nativeQuote: false },
          sendMessage: async (payload) => {
            sentMessages.push(payload);
            return { ok: true };
          },
        }),
      },
      onStateChange: (ev) => observedEvents.push(ev),
    });

    const probeState = engine.setVerifyProbe({
      active: true,
      agentId: 'oa-dev',
      channel: 'weaver-oa',
      mode: 'full_observe',
      requireMention: true,
    });
    assert.equal(probeState.requireMention, true);
    assert.ok(probeState.startedAt > 0);

    // 1. 群内未 @机器人 的普通消息：不应触发 verify_capture
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '30001',
      chatType: 'group',
      senderId: 'u1',
      senderName: '测试用户',
      text: '普通闲聊消息',
      mentioned: false,
      agentId: '',
      botId: '8001',
    });
    await engine.waitForDrain(2000);
    assert.equal(observedEvents.filter((e) => e.stage === 'verify_capture').length, 0);
    assert.equal(sentMessages.length, 0);

    // 2. 默认路由未带 explicit agentId 但带 botId 8001 且 @机器人：应解析出 oa-dev 并捕获且完整回推
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '30001',
      chatType: 'group',
      senderId: 'u1',
      senderName: '测试用户',
      text: '你好请回复',
      mentioned: true,
      agentId: '',
      botId: '8001',
    });
    await engine.waitForDrain(2000);

    const capEv = observedEvents.find((e) => e.stage === 'verify_capture');
    assert.ok(capEv);
    assert.equal(capEv.agentId, 'oa-dev');
    assert.equal(capEv.capture.agentId, 'oa-dev');
    assert.ok(capEv.capture.traceId);
    assert.equal(capEv.traceId, capEv.capture.traceId);

    const pushEv = observedEvents.find((e) => e.stage === 'push' && e.traceId === capEv.traceId);
    assert.ok(pushEv);
    assert.equal(pushEv.pushStatus, 'pushed');
    assert.equal(pushEv.agentId, 'oa-dev');
    assert.equal(sentMessages.length, 1);

    // 3. /status 控制指令：应写入带 agentId 的 replyLog 并发出 stage=push 事件
    await engine.handleInbound({
      channel: 'weaver-oa',
      chatId: '30001',
      chatType: 'group',
      senderId: 'u1',
      senderName: '测试用户',
      text: '/status',
      mentioned: true,
      agentId: 'oa-dev',
      botId: '8001',
    });
    await engine.waitForDrain(2000);

    const statusCap = observedEvents.filter((e) => e.stage === 'verify_capture').at(-1);
    assert.ok(statusCap);
    const statusPush = observedEvents.find((e) => e.stage === 'push' && e.traceId === statusCap.traceId);
    assert.ok(statusPush);
    assert.equal(statusPush.pushStatus, 'pushed');
    assert.equal(statusPush.agentId, 'oa-dev');

    const replyLines = fs.readFileSync(cfg.replyLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(replyLines.length, 2);
    assert.equal(replyLines[0].agentId, 'oa-dev');
    assert.equal(replyLines[0].pushed, true);
    assert.equal(replyLines[1].agentId, 'oa-dev');
    assert.equal(replyLines[1].state, 'command');
    assert.equal(replyLines[1].pushed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
