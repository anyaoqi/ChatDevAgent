const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveBoundAgentId } = require('../../channels/shared');
const { createBackendRunner } = require('../../ai/runners');
const { maskWebhookUrl, isSensitiveEnvKey, isSensitiveJsonField } = require('./configuration/redact');
const { createAgentManager } = require('./agents');
const { createEngine } = require('./engine');

function makeTmpDir(prefix = 'chatdev-b4-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('channels/shared resolveBoundAgentId: 过滤停用与草稿连接并按候选 UID 精确匹配', () => {
  const agents = [
    { id: 'disabled-one', enabled: false, draft: false, channels: { feishu: { uid: 'app_1' } } },
    { id: 'draft-one', enabled: true, draft: true, channels: { feishu: { uid: 'app_2' } } },
    { id: 'active-one', enabled: true, draft: false, channels: { feishu: { uid: 'app_3' } } },
  ];
  const mgr = { load: () => agents };

  // 即使候选 UID 命中已停用/草稿，也不返回它们；唯一活跃连接兜底
  assert.equal(resolveBoundAgentId(mgr, 'feishu', ['app_1']), 'active-one');
  assert.equal(resolveBoundAgentId(mgr, 'feishu', ['app_2']), 'active-one');
  assert.equal(resolveBoundAgentId(mgr, 'feishu', ['app_3']), 'active-one');

  // 无活跃连接时返回空字符串
  const inactiveMgr = { load: () => agents.slice(0, 2) };
  assert.equal(resolveBoundAgentId(inactiveMgr, 'feishu', ['app_1']), '');

  // 多个活跃连接时：精确命中返回对应 ID，未命中返回空字符串
  const multiMgr = {
    load: () => [
      { id: 'a1', enabled: true, draft: false, channels: { dingtalk: { uid: 'r1' } } },
      { id: 'a2', enabled: true, draft: false, channels: { dingtalk: { uid: 'r2' } } },
    ],
  };
  assert.equal(resolveBoundAgentId(multiMgr, 'dingtalk', ['r2', 'client_x']), 'a2');
  assert.equal(resolveBoundAgentId(multiMgr, 'dingtalk', ['unknown']), '');
});

test('ai/runners createBackendRunner: 外部损坏插件被隔离记录，不拖垮注册表', () => {
  const dir = makeTmpDir('chatdev-b4-runner-');
  const origError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    fs.writeFileSync(path.join(dir, 'broken.js'), 'module.exports = {{{ syntax error', 'utf8');
    const runner = createBackendRunner({
      agentBackend: 'mira',
      backendPluginDirs: [dir],
      logDir: dir,
    });
    const ids = runner.listIds();
    assert.ok(ids.includes('mira'), '内置 mira runner 应仍可用');
    assert.ok(!ids.includes('broken'), '损坏插件不应被注册');
    assert.ok(errors.some((e) => e.includes('[AI Runner] 加载插件失败') && e.includes('broken.js')));
  } finally {
    console.error = origError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redact.js: 覆盖加密密钥字段名与 Webhook URL 凭据/路径段脱敏', () => {
  assert.equal(isSensitiveEnvKey('WECOM_ENCODING_AES_KEY'), true);
  assert.equal(isSensitiveEnvKey('FEISHU_ENCRYPT_KEY'), true);
  assert.equal(isSensitiveEnvKey('MY_AES_KEY'), true);
  assert.equal(isSensitiveJsonField('encodingAesKey'), true);
  assert.equal(isSensitiveJsonField('encryptKey'), true);
  assert.equal(isSensitiveJsonField('aesKey'), true);

  // query token + user:pass
  const withCreds = maskWebhookUrl('https://alice:supersecret@oapi.dingtalk.com/robot/send?access_token=abcdef1234567890');
  assert.ok(!withCreds.includes('supersecret'));
  assert.ok(!withCreds.includes('abcdef1234567890'));
  assert.ok(withCreds.includes('****'));

  // 飞书 UUID 路径段
  const feishu = maskWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/123e4567-e89b-12d3-a456-426614174000');
  assert.ok(!feishu.includes('123e4567-e89b-12d3-a456-426614174000'));
  assert.ok(feishu.includes('****'));

  // /hook/<token>
  const hookSeg = maskWebhookUrl('https://example.com/hook/mysecretvalue123');
  assert.ok(!hookSeg.includes('mysecretvalue123'));

  // 普通内部路由不应误脱敏
  const internal = 'http://127.0.0.1:17173/webhook/weaver-oa/dev';
  assert.equal(maskWebhookUrl(internal), internal);
});

test('agents.js: 同 mtimeMs 但文件 size 变化时仍触发热重载', () => {
  const dir = makeTmpDir('chatdev-b4-agents-');
  const file = path.join(dir, 'agents.json');
  try {
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    fs.writeFileSync(file, JSON.stringify({ agents: { a1: { name: 'Alpha' } } }), 'utf8');
    fs.utimesSync(file, fixedTime, fixedTime);

    const mgr = createAgentManager({ agentsConfigFile: file });
    assert.deepEqual(mgr.load().map((a) => a.id), ['a1']);

    fs.writeFileSync(file, JSON.stringify({ agents: { a1: { name: 'Alpha' }, b2: { name: 'Beta' } } }), 'utf8');
    fs.utimesSync(file, fixedTime, fixedTime);

    assert.deepEqual(mgr.load().map((a) => a.id), ['a1', 'b2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine.js: stdout 日志不包含原始用户问题与回复正文', async () => {
  const dir = makeTmpDir('chatdev-b4-engine-');
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  const secretQuestion = '机密客户问题_XYZ_987654';
  const secretAnswer = '机密AI回复正文_ABC_123456';

  try {
    let runDoneResolve;
    const runDone = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('runAgent 未在预期时间内完成')), 3000);
      runDoneResolve = () => { clearTimeout(t); resolve(); };
    });
    const engine = createEngine({
      config: {
        maxPending: 5,
        maxParallel: 2,
        requireMention: false,
        pushEnabled: false,
        receiptEnabled: false,
        resetKeywords: [],
        replyLog: path.join(dir, 'replies.jsonl'),
        requestLog: path.join(dir, 'requests.jsonl'),
        logDir: dir,
      },
      storage: {
        duplicateGap: () => null,
        historyTrigger: () => null,
        readHistory: () => [],
        rememberMessage: () => {},
        currentSession: () => null,
        claimedSessionIds: () => [],
        rememberSession: () => {},
        forgetSession: () => {},
        reserveSession: () => true,
        releaseSession: () => {},
      },
      groupManager: {
        isAllowedTriggerUser: () => true,
        resolveGroupContext: () => ({ resolvedProjects: [], agents: [], projects: [] }),
        matchDelegates: () => [],
        isDelegateTriggerAllowed: () => false,
        recordMember: () => {},
        rememberGroup: () => {},
      },
      agentManager: {
        load: () => [],
        resolveAgent: () => ({ ok: true, agent: null }),
        getById: () => null,
      },
      taskRegistry: null,
      lockManager: {
        acquire: () => ({ ok: true, release: () => {} }),
        list: () => [],
      },
      promptBuilder: {
        buildPrompt: () => 'prompt',
      },
      backendRunner: {
        runAgent: async () => {
          setImmediate(runDoneResolve);
          return { ok: true, text: secretAnswer, state: 'told', taskId: 's1' };
        },
      },
      channelRegistry: {
        get: () => ({ id: 'weaver-oa', capabilities: {}, send: async () => {} }),
        getCapabilities: () => ({}),
      },
      runtimeHost: null,
    });

    const res = await engine.handleInbound({
      channel: 'weaver-oa',
      chatType: 'private',
      chatId: 'chat-1',
      senderId: 'u-1',
      senderName: '测试人',
      text: secretQuestion,
      mentioned: true,
    });
    assert.equal(res.accepted, true);
    await runDone;
    await new Promise((r) => setTimeout(r, 80));

    const joined = logs.join('\n');
    assert.ok(!joined.includes(secretQuestion), 'stdout 日志不应包含用户问题原文');
    assert.ok(!joined.includes(secretAnswer), 'stdout 日志不应包含 AI 回复原文');
    assert.ok(logs.some((l) => l.includes('[收到]') && l.includes('len=')));
    assert.ok(logs.some((l) => l.includes('[回答]') && l.includes('len=')));
  } finally {
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduler.js 与 agile soul 产物校验', () => {
  const schedulerPath = path.resolve(__dirname, '../../ai/plugin/skills/autofix-patrol/scripts/scheduler.js');
  const schedulerSrc = fs.readFileSync(schedulerPath, 'utf8');
  assert.ok(!schedulerSrc.includes('shell: true'), 'scheduler.js 不应再使用 shell: true');

  const litePath = path.resolve(__dirname, '../../ai/souls/dist/agile-lite.md');
  const fullPath = path.resolve(__dirname, '../../ai/souls/dist/agile-full.md');
  const lite = fs.readFileSync(litePath, 'utf8');
  const full = fs.readFileSync(fullPath, 'utf8');
  assert.notEqual(lite, full, 'agile-full.md 与 agile-lite.md 不应再完全相同');
  const liteBody = lite.replace(/^<!--[\s\S]*?-->\s*/g, '').trim();
  assert.ok(liteBody.length <= 2000, `agile-lite.md 正文长度应 <= 2000，当前为 ${liteBody.length}`);
  assert.ok(full.includes('共享红线'), 'agile-full.md 应包含 shared/redlines.md');
});

test('configuration/writer: unbindAgentConnection 释放本地助手保留平台配置，syncLearnedChannelIdentity 遵守 customName', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cda-unbind-test-'));
  try {
    const {
      upsertAgentConnection,
      unbindAgentConnection,
      syncLearnedChannelIdentity,
      readConfiguration,
    } = require('./configuration');

    const upRes = upsertAgentConnection(dir, {
      id: 'oa-bot',
      name: 'oa-bot',
      customName: false,
      platform: 'weaver-oa',
      robotName: '',
      webhookPath: '/webhook/weaver-oa/oa-bot',
      webhookToken: 'tok_secret_123456',
      localTool: 'mira',
      localBot: 'dev-agent',
      miraMode: 'chat',
      enabled: true,
      draft: false,
    });
    assert.equal(upRes.ok, true);

    // 首次回调学习到真实 OA 机器人名称，未自定义时同步更新顶层 name 与渠道 name
    const syncRes = syncLearnedChannelIdentity(dir, {
      agentId: 'oa-bot',
      channel: 'weaver-oa',
      uid: '1797836191700024462',
      name: 'OA研发助手',
      webhookPath: '/webhook/weaver-oa/oa-bot',
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.changed, true);
    assert.equal(syncRes.connectionName, 'OA研发助手');

    // 断开关联：清空本地助手绑定并置为草稿，但保留 OA 回调路径与密钥
    const unbindRes = unbindAgentConnection(dir, 'oa-bot');
    assert.equal(unbindRes.ok, true);
    const snapAfterUnbind = readConfiguration(dir, { includePreviews: false });
    const conn = snapAfterUnbind.connections.find((c) => c.id === 'oa-bot');
    assert.ok(conn);
    assert.equal(conn.draft, true);
    assert.equal(conn.enabled, false);
    assert.equal(conn.localTarget.botId, '');
    assert.equal(conn.channelBindings['weaver-oa'].uid, '1797836191700024462');
    assert.equal(conn.channelBindings['weaver-oa'].hasWebhookToken, true);

    // 用户手动设置自定义展示名称（customName=true）后，自动同步不得覆盖顶层名称
    const customUp = upsertAgentConnection(dir, {
      id: 'oa-bot',
      name: '我的自定义展示名',
      customName: true,
      platform: 'weaver-oa',
      robotName: 'OA研发助手',
      localTool: 'mira',
      localBot: 'dev-agent',
      enabled: true,
      draft: false,
    });
    assert.equal(customUp.ok, true);
    const syncRes2 = syncLearnedChannelIdentity(dir, {
      agentId: 'oa-bot',
      channel: 'weaver-oa',
      uid: '1797836191700024462',
      name: 'OA改名后机器人',
    });
    assert.equal(syncRes2.ok, true);
    assert.equal(syncRes2.name, 'OA改名后机器人');
    assert.equal(syncRes2.connectionName, '我的自定义展示名');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autofix-patrol/scheduler.js: 提及巡检时注入核心托管状态，且支持常见自然语言状态指令', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cda-patrol-sched-'));
  const { createRuntimeHost } = require('./plugin-context');
  const patrolExt = require('../../ai/plugin/skills/autofix-patrol/scripts/scheduler.js');
  const host = createRuntimeHost();
  try {
    const nextRunAt = Date.now() + 10 * 60 * 1000;
    fs.writeFileSync(
      path.join(dir, 'autofix-patrol-schedules.json'),
      JSON.stringify([
        {
          channel: 'weaver-oa',
          chatId: '0',
          chatType: 'private',
          agentId: 'oa-bot',
          enabled: true,
          intervalMin: 10,
          allDay: false,
          extraArgs: '',
          createdBy: 'tester',
          updatedAt: Date.now(),
          lastRunAt: 0,
          lastFinishedAt: 0,
          lastStatus: '',
          lastSummary: '',
          nextRunAt,
          meta: { agentId: 'oa-bot' },
        },
      ]),
      'utf8',
    );

    const scope = host.createScope('ext:autofix-patrol', {
      config: { dataDir: dir, logDir: dir },
      onMessage: async () => ({ accepted: true }),
    });
    await patrolExt.register(scope);

    // 1. 日常无关问题不注入巡检状态
    const unrelated = await host.runBeforePrompt('基础提示词', {
      channel: 'weaver-oa',
      chatId: '0',
      chatType: 'private',
      question: '帮我看下登录接口报错',
      agent: { id: 'oa-bot' },
    });
    assert.equal(unrelated, '基础提示词');

    // 1.5 定时/手动巡检任务自身绝不注入巡检状态（避免把刚置为 inFlight 的本轮误报给 AI 成上一轮仍在执行中）
    const selfPatrol = await host.runBeforePrompt('基础提示词', {
      channel: 'weaver-oa',
      chatId: '0',
      chatType: 'private',
      senderId: 'autofix-patrol',
      question: '使用 autofix-patrol skill 执行一轮敏捷系统缺陷巡检。',
      agent: { id: 'oa-bot' },
      meta: { patrolKey: 'weaver-oa|0|oa-bot', internalJob: true },
    });
    assert.equal(selfPatrol, '基础提示词');

    // 2. 自然语言询问自动巡检时，自动注入核心托管的真实状态
    const patrolAsk = await host.runBeforePrompt('基础提示词', {
      channel: 'weaver-oa',
      chatId: '0',
      chatType: 'private',
      question: '看一下现在自动巡检是否在进行中（每10分钟巡检一次）',
      agent: { id: 'oa-bot' },
    });
    assert.match(patrolAsk, /\[定时巡检状态（ChatBotLink 核心托管）\]/);
    assert.match(patrolAsk, /已开启/);
    assert.match(patrolAsk, /每 10 分钟一次/);
    assert.match(patrolAsk, /切勿因 Mira schedules 或 Claude Cron 为空而回答未开启/);

    // 3. 扩充后的自然语言状态指令直接秒回
    let replied = '';
    const hit = await host.runCustomCommand('巡检开了吗', {
      channel: 'weaver-oa',
      chatId: '0',
      chatType: 'private',
      text: '巡检开了吗',
      agent: { id: 'oa-bot' },
      reply: async (txt) => { replied = txt; },
    });
    assert.equal(hit, true);
    assert.match(replied, /当前会话定时巡检状态/);
    assert.match(replied, /已开启/);

    // 3.5 beforeReply 清洗历史 [PATROL_SILENT]，转为带状态 Emoji 的中文并附下次巡检时间
    const formattedSilent = await host.runBeforeReply('[PATROL_SILENT] 巡检：无新缺陷（队列 0）', {
      channel: 'weaver-oa',
      chatId: '0',
      delivery: { meta: { patrolKey: 'weaver-oa|0|oa-bot', patrolManual: false } },
    });
    assert.ok(!formattedSilent.includes('PATROL_SILENT'), '外发文案不得暴露 PATROL_SILENT');
    assert.match(formattedSilent, /^✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）/);
    assert.match(formattedSilent, /🕒 下次巡检：\d{2}-\d{2} \d{2}:\d{2}/);

    const formattedOffHours = await host.runBeforeReply('巡检：非工作时段，跳过', {
      channel: 'weaver-oa',
      chatId: '0',
      delivery: { meta: { patrolKey: 'weaver-oa|0|oa-bot', patrolManual: false } },
    });
    assert.match(formattedOffHours, /^⏭️ 缺陷巡检跳过：当前不在工作时段/);
    assert.match(formattedOffHours, /🕒 下次巡检：/);

    const formattedWarn = await host.runBeforeReply('需要你决策：BUG-101 口径待人工确认', {
      channel: 'weaver-oa',
      chatId: '0',
      delivery: { meta: { patrolKey: 'weaver-oa|0|oa-bot', patrolManual: false } },
    });
    assert.match(formattedWarn, /^⚠️ 需要你决策/);

    // 4. 通过通用 extensionControl 实时修改单任务时间、启停与删除
    const upRes = await host.invokeControl('autofix-patrol', 'upsert', {
      key: 'weaver-oa|0|oa-bot',
      channel: 'weaver-oa',
      chatId: '0',
      chatType: 'private',
      agentId: 'oa-bot',
      enabled: true,
      intervalMin: 20,
      allDay: false,
      workStart: '08:30',
      workEnd: '20:00',
      weekdaysOnly: false,
      silentWhenEmpty: true,
      skipAuthCheck: true,
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.item.intervalMin, 20);
    assert.equal(upRes.item.windowDesc, '每天 08:30–20:00');
    assert.equal(upRes.item.silentWhenEmpty, true);

    const offRes = await host.invokeControl('autofix-patrol', 'toggle', {
      key: 'weaver-oa|0|oa-bot',
      enabled: false,
    });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.item.enabled, false);

    const delRes = await host.invokeControl('autofix-patrol', 'delete', {
      key: 'weaver-oa|0|oa-bot',
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.schedules.length, 0);
  } finally {
    await host.disposeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine.js: Mira 后台回推支持静默过滤并触发 afterReply', async () => {
  const { createRuntimeHost } = require('./plugin-context');
  const dir = makeTmpDir('chatdev-b4-bg-silent-');
  const host = createRuntimeHost();
  const sent = [];
  const afterCalls = [];
  try {
    const scope = host.createScope('ext:test-bg', {});
    scope.on('afterReply', (res) => { afterCalls.push(res); });

    const engine = createEngine({
      config: {
        maxPending: 5,
        maxParallel: 2,
        requireMention: false,
        pushEnabled: true,
        receiptEnabled: false,
        resetKeywords: [],
        replyLog: path.join(dir, 'replies.jsonl'),
        requestLog: path.join(dir, 'requests.jsonl'),
        logDir: dir,
      },
      storage: {
        duplicateGap: () => null,
        historyTrigger: () => null,
        readHistory: () => [],
        rememberMessage: () => {},
        currentSession: () => null,
        claimedSessionIds: () => [],
        rememberSession: () => {},
        forgetSession: () => {},
        reserveSession: () => true,
        releaseSession: () => {},
      },
      groupManager: {
        isAllowedTriggerUser: () => true,
        resolveGroupContext: () => ({ resolvedProjects: [], agents: [], projects: [] }),
        matchDelegates: () => [],
        isDelegateTriggerAllowed: () => false,
        recordMember: () => {},
        rememberGroup: () => {},
      },
      agentManager: {
        load: () => [],
        resolveAgent: () => ({ ok: true, agent: null }),
        getById: () => null,
      },
      taskRegistry: null,
      lockManager: { acquire: () => ({ ok: true, release: () => {} }), list: () => [] },
      promptBuilder: { buildPrompt: () => 'prompt' },
      backendRunner: { runAgent: async () => ({ ok: true, text: '', silent: true, state: 'told' }) },
      channelRegistry: {
        get: () => ({ capabilities: { markdown: true }, sendMessage: async (msg) => { sent.push(msg); return { pushed: true }; } }),
      },
      runtimeHost: host,
    });

    // 1. 命中静默规则时不外发群消息，但触发 afterReply(suppressed=true)
    const r1 = await engine.deliverBackgroundReply(
      {
        channel: 'weaver-oa',
        chatId: 'g1',
        meta: { patrolKey: 'k1', silentPattern: '^✅ 缺陷巡检完成：当前无新增待处理缺陷' },
      },
      { text: '✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）', state: 'done' },
    );
    assert.equal(r1.pushed, false);
    assert.equal(r1.suppressed, true);
    assert.equal(sent.length, 0);
    assert.equal(afterCalls.length, 1);
    assert.equal(afterCalls[0].suppressed, true);

    // 2. 未开启静默时正常外发并触发 afterReply(pushed=true)
    const r2 = await engine.deliverBackgroundReply(
      {
        channel: 'weaver-oa',
        chatId: 'g1',
        meta: { patrolKey: 'k1', silentPattern: '' },
      },
      { text: '✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）\n🕒 下次巡检：12-21 16:40', state: 'done' },
    );
    assert.equal(r2.pushed, true);
    assert.equal(r2.suppressed, false);
    assert.equal(sent.length, 1);
    assert.equal(afterCalls.length, 2);
    assert.equal(afterCalls[1].pushed, true);
  } finally {
    await host.disposeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertAgentConnection: 修改 OA Webhook 或签名密钥时自动清空旧 UID 及 oa-runtime-meta 学习缓存', () => {
  const { upsertAgentConnection, readConfiguration } = require('./configuration');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbl-oa-relearn-'));
  try {
    // 1. 初始创建带已学习 UID 的 OA 连接并模拟 oa-runtime-meta 缓存
    const initRes = upsertAgentConnection(dir, {
      id: 'oa-bot',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '1797836191700024462',
      webhookUrl: 'https://oa.example.com/send?token=old_token_1111',
      signSecret: 'old_sign_secret',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(initRes.ok, true);

    const metaFile = path.join(dir, 'data', 'oa-runtime-meta.json');
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    fs.writeFileSync(metaFile, JSON.stringify({
      'https://oa.example|corp1': {
        robotUids: { 'oa-bot': '1797836191700024462', other: '999' },
        robotNames: { 'oa-bot': '开发助手', other: '其他' },
      },
    }), 'utf8');

    // 2. 仅修改新的 Webhook 地址（仍携带旧 uid 字段）-> 自动清空旧 uid 与缓存
    const upRes = upsertAgentConnection(dir, {
      id: 'oa-bot',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '1797836191700024462',
      webhookUrl: 'https://oa.example.com/send?token=new_token_2222',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.uidResetForRelearn, true);

    const snap = readConfiguration(dir, { includePreviews: false });
    const conn = snap.connections.find((c) => c.id === 'oa-bot');
    assert.equal(conn.channelBindings['weaver-oa'].uid, '');

    const metaAfter = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    assert.equal(metaAfter['https://oa.example|corp1'].robotUids['oa-bot'], undefined);
    assert.equal(metaAfter['https://oa.example|corp1'].robotUids.other, '999');

    // 3. robotOnly 模式修改签名密钥也应自动清空旧 uid
    upsertAgentConnection(dir, {
      id: 'oa-bot',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '1797843665700024558',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    const robotOnlyRes = upsertAgentConnection(dir, {
      id: 'oa-bot',
      platform: 'weaver-oa',
      robotOnly: true,
      security: { signEnabled: true, keywordEnabled: false, keywords: [], ipWhitelistEnabled: false, ipWhitelist: [] },
      signSecret: 'brand_new_sign_secret',
    });
    assert.equal(robotOnlyRes.ok, true);
    assert.equal(robotOnlyRes.uidResetForRelearn, true);
    const snap2 = readConfiguration(dir, { includePreviews: false });
    assert.equal(snap2.connections.find((c) => c.id === 'oa-bot').channelBindings['weaver-oa'].uid, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('切换本地助手工具时自动停用旧工具连接、禁止跨工具启用，且切回原工具后可直接重新启用', () => {
  const dir = makeTmpDir('chatdev-switch-backend-');
  try {
    const {
      updateSettings,
      upsertAgentConnection,
      setAgentConnectionEnabled,
      disableConnectionsNotMatchingBackend,
      readConfiguration,
      buildHomePaths,
    } = require('./configuration');

    // 1. 初始工具为 Mira，创建并启用钉钉连接 dt-mira
    assert.equal(updateSettings(dir, { target: 'auto', updates: { AGENT_BACKEND: 'mira', CHANNELS: 'dingtalk' } }).ok, true);
    assert.equal(upsertAgentConnection(dir, {
      id: 'dt-mira',
      name: '钉钉Mira助手',
      platform: 'dingtalk',
      uid: 'dt_robot_shared',
      localTool: 'mira',
      localBot: 'mira-dev',
      enabled: true,
    }).ok, true);

    // 2. 切换全局工具为 OpenBot，并自动停用原 Mira 连接
    assert.equal(updateSettings(dir, { target: 'auto', updates: { AGENT_BACKEND: 'openbot' } }).ok, true);
    const disableRes = disableConnectionsNotMatchingBackend(dir, 'openbot', { reason: 'switch-backend:mira->openbot' });
    assert.equal(disableRes.ok, true);
    assert.deepEqual(disableRes.disabledIds, ['dt-mira']);

    const snapAfterSwitch = readConfiguration(dir, { includePreviews: false });
    assert.equal(snapAfterSwitch.connections.find((c) => c.id === 'dt-mira').enabled, false);

    // 3. 当前为 OpenBot 时，禁止直接启用仍绑定 Mira 的旧连接
    const mismatchEnable = setAgentConnectionEnabled(dir, 'dt-mira', true);
    assert.equal(mismatchEnable.ok, false);
    assert.equal(mismatchEnable.code, 'BACKEND_MISMATCH');

    // 4. 允许在 OpenBot 下新建同平台独立连接，且路由优先命中已启用的 OpenBot 连接
    const openbotConn = upsertAgentConnection(dir, {
      id: 'dt-openbot',
      name: '钉钉OpenBot助手',
      platform: 'dingtalk',
      uid: 'dt_robot_shared',
      localTool: 'openbot',
      localBot: 'ob-dev',
      enabled: true,
    });
    assert.equal(openbotConn.ok, true);

    const agentMgr = createAgentManager({ agentsConfigFile: buildHomePaths(dir).agentsFile });
    const resolved = agentMgr.resolveAgent({ channel: 'dingtalk', botId: 'dt_robot_shared' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.agent.id, 'dt-openbot');

    // 5. 切回 Mira 时自动停用 OpenBot 连接，原先配置的 Mira 连接可直接重新启用
    assert.equal(updateSettings(dir, { target: 'auto', updates: { AGENT_BACKEND: 'mira' } }).ok, true);
    const disableOpenbot = disableConnectionsNotMatchingBackend(dir, 'mira', { reason: 'switch-backend:openbot->mira' });
    assert.deepEqual(disableOpenbot.disabledIds, ['dt-openbot']);

    const reEnableMira = setAgentConnectionEnabled(dir, 'dt-mira', true);
    assert.equal(reEnableMira.ok, true);
    assert.equal(reEnableMira.enabled, true);

    const resolvedBack = agentMgr.resolveAgent({ channel: 'dingtalk', botId: 'dt_robot_shared' });
    assert.equal(resolvedBack.ok, true);
    assert.equal(resolvedBack.agent.id, 'dt-mira');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
