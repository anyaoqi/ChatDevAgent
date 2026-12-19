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
