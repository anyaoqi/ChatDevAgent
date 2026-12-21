const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildHomePaths,
  upsertAgentConnection,
  upsertGroupConfig,
  readConfiguration,
  readOaRobotCredentials,
  extractWebhookToken,
} = require('./configuration');
const { createAgentManager } = require('./agents');
const { createGroupManager } = require('./groups');
const dingtalkPlugin = require('../../channels/dingtalk');
const weaverOaPlugin = require('../../channels/weaver-oa');

function makeTmpDir(prefix = 'chatdev-m4-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M4 多平台路由与群隔离：同名机器人跨平台不串路、同平台重名拒绝、跨平台同名群绝不串槽', () => {
  const dir = makeTmpDir();
  try {
    // 泛微 OA 与 钉钉 各有一个名为「开发助手」的机器人，绑定不同本地 Bot
    assert.equal(upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: 'oa_uid_1',
      localTool: 'mira',
      localBot: 'dev-agent',
    }).ok, true);

    assert.equal(upsertAgentConnection(dir, {
      id: 'dt-dev',
      name: '开发助手',
      platform: 'dingtalk',
      uid: 'dt_robot_1',
      localTool: 'openbot',
      localBot: 'dt-openbot',
    }).ok, true);

    // 同一非 OA 平台尝试建第二套账号应被单账号保护拦截
    const secondDt = upsertAgentConnection(dir, {
      id: 'dt-dev-2',
      name: '钉钉二号',
      platform: 'dingtalk',
      uid: 'dt_robot_2',
      localTool: 'openbot',
      localBot: 'dt-openbot-2',
    });
    assert.equal(secondDt.ok, false);
    assert.equal(secondDt.code, 'SINGLE_PLATFORM_INSTANCE_LIMIT');

    const agentMgr = createAgentManager({ agentsConfigFile: buildHomePaths(dir).agentsFile });

    // 按 channel 隔离同名机器人匹配
    const rOa = agentMgr.resolveAgent({ channel: 'weaver-oa', botName: '开发助手' });
    assert.equal(rOa.ok, true);
    assert.equal(rOa.agent.id, 'oa-dev');

    const rDt = agentMgr.resolveAgent({ channel: 'dingtalk', botName: '开发助手' });
    assert.equal(rDt.ok, true);
    assert.equal(rDt.agent.id, 'dt-dev');

    // 显式传错平台 agentId 必须拒绝跨平台路由
    const rCross = agentMgr.resolveAgent({ channel: 'feishu', agentId: 'oa-dev' });
    assert.equal(rCross.ok, false);

    // 同平台（weaver-oa）存在两个同名机器人且未传 uid 时，必须拒绝冲突而不盲猜
    assert.equal(upsertAgentConnection(dir, {
      id: 'oa-dev-dupname',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: 'oa_uid_2',
      localTool: 'mira',
      localBot: 'developer',
    }).ok, true);
    const rConflict = agentMgr.resolveAgent({ channel: 'weaver-oa', botName: '开发助手' });
    assert.equal(rConflict.ok, false);
    assert.match(rConflict.reason, /同名机器人/);

    // 跨平台同名群隔离测试：OA 无前缀群 "99999" 绝不能被飞书/钉钉的 "99999" 误命中！
    fs.writeFileSync(buildHomePaths(dir).groupsFile, JSON.stringify({
      projects: {
        OA_PROJ: { name: 'OA项目', repos: [] },
        DT_PROJ: { name: '钉钉项目', repos: [] },
      },
      groups: {
        '99999': { name: 'OA旧裸键群', projects: ['OA_PROJ'], agents: ['oa-dev'] },
        'dingtalk:99999': { name: '钉钉同名群', projects: ['DT_PROJ'], agents: ['dt-dev'] },
      },
    }), 'utf8');

    const groupMgr = createGroupManager({
      groupsConfigFile: buildHomePaths(dir).groupsFile,
      allowedTriggerUsers: [],
      gitBaseBranch: 'master',
      gitTestBranches: ['test'],
    });

    const oaGroup = groupMgr.resolveGroupContext('99999', 'weaver-oa');
    assert.equal(oaGroup.groupName, 'OA旧裸键群');

    const dtGroup = groupMgr.resolveGroupContext('99999', 'dingtalk');
    assert.equal(dtGroup.groupName, '钉钉同名群');
    assert.deepEqual(dtGroup.resolvedProjects.map((p) => p.key), ['DT_PROJ']);

    // 飞书未配置 feishu:99999，绝不能回退命中 OA 裸键 99999！
    const fsGroup = groupMgr.resolveGroupContext('99999', 'feishu');
    assert.equal(fsGroup, null);

    // upsertGroupConfig 为非 OA 平台保存始终使用命名空间键
    assert.equal(upsertGroupConfig(dir, {
      channel: 'feishu',
      chatId: 'oc_12345',
      name: '飞书测试群',
      agents: ['fs-bot'],
    }).key, 'feishu:oc_12345');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4 钉钉通道：独立识别过期 sessionWebhook 并在回推时返回明确过期错误码', async () => {
  const dir = makeTmpDir('chatdev-m4-dt-');
  const prev = {
    DINGTALK_CLIENT_ID: process.env.DINGTALK_CLIENT_ID,
    DINGTALK_CLIENT_SECRET: process.env.DINGTALK_CLIENT_SECRET,
    DINGTALK_ROBOT_CODE: process.env.DINGTALK_ROBOT_CODE,
  };
  process.env.DINGTALK_CLIENT_ID = 'dt_client_test_001';
  process.env.DINGTALK_CLIENT_SECRET = 'dt_secret_test_002';
  process.env.DINGTALK_ROBOT_CODE = 'dt_robot_code_003';

  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'dingtalk-webhooks.json'), JSON.stringify({
      chat_expired: { url: 'https://oapi.dingtalk.com/robot/sendBySession?session=old', expiredTime: Date.now() - 60000 },
      chat_valid: { url: 'https://oapi.dingtalk.com/robot/sendBySession?session=fresh', expiredTime: Date.now() + 3600000 },
    }), 'utf8');

    const ch = dingtalkPlugin.create({ dataDir, logDir: path.join(dir, 'logs'), legacyTempDir: null });
    const status = ch.getStatus();
    assert.equal(status.details.expiredCount, 1);
    assert.equal(ch.hasChatRoute('chat_expired'), false);
    assert.equal(ch.hasChatRoute('chat_valid'), true);

    await assert.rejects(
      () => ch.sendMessage({ chatId: 'chat_expired', text: 'hello' }),
      /sessionWebhook_expired/,
    );
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OA 机器人配置增强：完整 Webhook URL 自动提取 Token、脱敏不泄露与三项安全设置持久化', () => {
  assert.equal(
    extractWebhookToken('http://oa.example.com:10600/papi/robot/send?token=abc_robot_token_9988&foo=1'),
    'abc_robot_token_9988',
  );
  assert.equal(extractWebhookToken('raw_token_only_1234'), 'raw_token_only_1234');

  const dir = makeTmpDir('chatdev-oa-sec-');
  try {
    const res = upsertAgentConnection(dir, {
      id: 'oa-sec-bot',
      name: '安全测试机器人',
      platform: 'weaver-oa',
      callbackSecret: 'wv_cb_secret_auto_1234',
      webhookUrl: 'http://oa.example.com:10600/papi/robot/send?token=secret_wh_token_7788',
      signSecret: 'ET0008236a7b7b90c64c9033d3591584fc',
      security: {
        keywordEnabled: true,
        keywords: ['助手', '回复'],
        ipWhitelistEnabled: true,
        ipWhitelist: ['192.168.1.*'],
        signEnabled: true,
      },
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(res.ok, true);

    const raw = JSON.parse(fs.readFileSync(buildHomePaths(dir).agentsFile, 'utf8'));
    const oaRaw = raw.agents['oa-sec-bot'].channels['weaver-oa'];
    assert.equal(oaRaw.webhookToken, 'secret_wh_token_7788');
    assert.equal(oaRaw.signSecret, 'ET0008236a7b7b90c64c9033d3591584fc');
    assert.deepEqual(oaRaw.security.keywords, ['助手', '回复']);
    assert.deepEqual(oaRaw.security.ipWhitelist, ['192.168.1.*']);

    // 读取配置给前端时，完整 webhookUrl 与 signSecret / callbackSecret 均严格脱敏
    const snap = readConfiguration(dir);
    const serialized = JSON.stringify(snap);
    assert.doesNotMatch(serialized, /secret_wh_token_7788/);
    assert.doesNotMatch(serialized, /ET0008236a7b7b90c64c9033d3591584fc/);
    assert.doesNotMatch(serialized, /wv_cb_secret_auto_1234/);
    const binding = snap.connections[0].channelBindings['weaver-oa'];
    assert.equal(binding.hasWebhookToken, true);
    assert.equal(binding.security.signEnabled, true);
    assert.equal(binding.security.keywordEnabled, true);
    assert.equal(binding.security.ipWhitelistEnabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('空目录不默认启用 OA，旧配置保持原来的平台默认值', () => {
  const dir = makeTmpDir();
  try {
    const empty = readConfiguration(dir);
    assert.equal(empty.startupReadiness.state, 'empty');
    assert.deepEqual(empty.system.channels, []);
    assert.equal(empty.issues.some(i => i.level === 'error'), false);
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=17173\n');
    assert.deepEqual(readConfiguration(dir).system.channels, ['weaver-oa']);
    fs.writeFileSync(path.join(dir, '.env'), 'CHANNELS=feishu\n');
    assert.deepEqual(readConfiguration(dir).system.channels, ['feishu']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('指定成员拒绝空名单和通配符，保留已保存的群权限', () => {
  const dir = makeTmpDir();
  try {
    const group = { channel: 'feishu', chatId: 'test', directPermissionMode: 'allowlist', allowedUsers: ['alice'] };
    assert.ok(upsertGroupConfig(dir, group).ok);
    for (const users of [[], ['  '], ['alice', '*']]) {
      assert.equal(upsertGroupConfig(dir, { ...group, allowedUsers: users }).ok, false);
      const rule = { people: [{ name: 'test' }], permissionMode: 'allowlist', allowedTriggerUsers: users };
      assert.equal(upsertGroupConfig(dir, { ...group, delegates: [rule] }).ok, false);
    }
    assert.deepEqual(readConfiguration(dir).groups[0].directPermission.users, ['alice']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('切换平台不改变旧版 OA 群的归属，同名群只关联本平台的机器人', () => {
  const home = makeTmpDir();
  try {
    const write = (name, data) => fs.writeFileSync(path.join(home, name), JSON.stringify(data));
    write('groups.json', { groups: { '100': { name: '旧版群' }, 'feishu:100': { name: '飞书群' } } });
    write('agents.json', { agents: {
      oa: { oa: { uid: '111' } },
      fs: { channels: { feishu: { uid: '222' } } },
    } });
    for (const channels of ['feishu', 'feishu,weaver-oa', 'weaver-oa']) {
      fs.writeFileSync(path.join(home, '.env'), 'CHANNELS=' + channels);
      const snapshot = readConfiguration(home);
      assert.equal(snapshot.groups.find(g => g.key === '100').channel, 'weaver-oa');
      assert.deepEqual(snapshot.connections.find(c => c.id === 'oa').linkedGroups.map(g => g.key), ['100']);
      assert.deepEqual(snapshot.connections.find(c => c.id === 'fs').linkedGroups.map(g => g.key), ['feishu:100']);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('OA 回调优先使用独立密钥，单独修改 Webhook 不改变连接和群规则', () => {
  const { readOaCallbackSecret } = require('./configuration/reader');
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'CALLBACK_SECRET=shared');
    fs.writeFileSync(path.join(dir, '.env.local'), 'CALLBACK_SECRET=local');
    const original = {name:'测试', enabled:false, draft:true, extensions:['test'],
      overrides:{agentBackend:'mira',miraAssistant:'demo'},
      oa:{uid:'123',callbackSecret:'independent',webhookPath:'/custom',signSecret:'preserved'}};
    const file = path.join(dir,'agents.json');
    fs.writeFileSync(file, JSON.stringify({agents:{demo:original}}));
    fs.writeFileSync(path.join(dir,'groups.json'), '{}');
    assert.equal(readOaCallbackSecret(dir), 'local');
    assert.equal(readOaCallbackSecret(dir,'demo'), 'independent');
    const webhookUrl = 'https://example.invalid/robot?token=example-token';
    assert.equal(upsertAgentConnection(dir,{id:'demo',robotOnly:true,webhookUrl,
      enabled:true,localBot:'another',callbackSecret:'changed',webhookPath:'/other'}).ok,true);
    const { uid: _clearedUid, ...expectedOaBase } = original.oa;
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).agents.demo,
      { ...original, oa: { ...expectedOaBase, webhookUrl, webhookToken: 'example-token' } });
    assert.equal(fs.readFileSync(path.join(dir,'groups.json'),'utf8'),'{}');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('OA 未绑定草稿保留指定网卡，不继承默认助手，禁止开关绕过绑定', () => {
  const { setAgentConnectionEnabled } = require('./configuration');
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir,'.env'),'AGENT_BACKEND=mira\nMIRA_ASSISTANT=default-bot\n');
    const input = { id:'new-bot', platform:'weaver-oa', localTool:'mira', draft:true, callbackIp:'192.0.2.99' };
    assert.equal(upsertAgentConnection(dir,input).ok,true);
    const draft = readConfiguration(dir).connections[0];
    assert.equal(draft.localTarget.botId,'');
    assert.equal(draft.channelBindings['weaver-oa'].callbackIp,input.callbackIp);
    assert.equal(setAgentConnectionEnabled(dir,input.id,true).ok,false);
    assert.equal(upsertAgentConnection(dir,{...input,draft:false,localBot:'demo'}).ok,true);
    assert.equal(readConfiguration(dir).connections[0].localTarget.botId,'demo');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('readConfiguration 对缺省 OA 机器人自动识别全局 .env Token/签名密钥且尊重显式关闭 signEnabled，readOaRobotCredentials 正确区分继承、独立与禁用配置', () => {
  const dir = makeTmpDir('chatdev-oa-env-fallback-');
  try {
    fs.writeFileSync(
      path.join(dir, '.env'),
      [
        'CALLBACK_SECRET=global_cb_secret_111',
        'ROBOT_WEBHOOK_TOKEN=global_wh_token_222',
        'ROBOT_SIGN_SECRET=global_sign_secret_333',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'groups.json'), '{}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'agents.json'),
      JSON.stringify({
        agents: {
          'dev-a': {
            name: '开发助手-先锋',
            oa: { uid: '1001', name: '开发助手-先锋', webhookPath: '/callback' },
            overrides: { agentBackend: 'mira', miraAssistant: 'dev-agent' },
          },
          'product-b': {
            name: '产品助手-北辰',
            channels: {
              'weaver-oa': {
                uid: '1002',
                name: '产品助手-北辰',
                webhookPath: '/webhook/weaver-oa/product-b',
                webhookUrl: 'https://oa.example.invalid/robot/send?token=own_wh_token_444',
                webhookToken: 'own_wh_token_444',
                signSecret: 'own_sign_secret_555',
                security: { keywordEnabled: false, keywords: [], ipWhitelistEnabled: false, ipWhitelist: [], signEnabled: true },
              },
            },
            overrides: { agentBackend: 'mira', miraAssistant: 'product-beichen' },
          },
          'no-sign-bot': {
            name: '关键词机器人',
            channels: {
              'weaver-oa': {
                uid: '1003',
                name: '关键词机器人',
                webhookPath: '/webhook/weaver-oa/no-sign-bot',
                security: { keywordEnabled: true, keywords: ['hi'], ipWhitelistEnabled: false, ipWhitelist: [], signEnabled: false },
              },
            },
            overrides: { agentBackend: 'mira', miraAssistant: 'developer' },
          },
        },
      }, null, 2),
      'utf8',
    );

    const snap = readConfiguration(dir);
    const serialized = JSON.stringify(snap);
    assert.doesNotMatch(serialized, /global_cb_secret_111/);
    assert.doesNotMatch(serialized, /global_wh_token_222/);
    assert.doesNotMatch(serialized, /global_sign_secret_333/);
    assert.doesNotMatch(serialized, /own_wh_token_444/);
    assert.doesNotMatch(serialized, /own_sign_secret_555/);

    const devA = snap.connections.find((c) => c.id === 'dev-a').channelBindings['weaver-oa'];
    assert.equal(devA.hasWebhookToken, true);
    assert.equal(devA.hasSignSecret, true);
    assert.equal(devA.security.signEnabled, true);
    assert.ok(devA.webhookUrlMasked);

    const noSign = snap.connections.find((c) => c.id === 'no-sign-bot').channelBindings['weaver-oa'];
    assert.equal(noSign.hasWebhookToken, true);
    assert.equal(noSign.hasSignSecret, false);
    assert.equal(noSign.security.signEnabled, false);

    const devCreds = readOaRobotCredentials(dir, 'dev-a');
    assert.equal(devCreds.callbackSecret, 'global_cb_secret_111');
    assert.equal(devCreds.webhookUrl, 'global_wh_token_222');
    assert.equal(devCreds.webhookInherited, true);
    assert.equal(devCreds.signSecret, 'global_sign_secret_333');
    assert.equal(devCreds.signInherited, true);

    const prodCreds = readOaRobotCredentials(dir, 'product-b');
    assert.equal(prodCreds.callbackSecret, 'global_cb_secret_111');
    assert.equal(prodCreds.webhookUrl, 'https://oa.example.invalid/robot/send?token=own_wh_token_444');
    assert.equal(prodCreds.webhookInherited, false);
    assert.equal(prodCreds.signSecret, 'own_sign_secret_555');
    assert.equal(prodCreds.signInherited, false);

    const noSignCreds = readOaRobotCredentials(dir, 'no-sign-bot');
    assert.equal(noSignCreds.webhookUrl, 'global_wh_token_222');
    assert.equal(noSignCreds.webhookInherited, true);
    assert.equal(noSignCreds.signSecret, '');
    assert.equal(noSignCreds.signInherited, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('weaver-oa /callback 优先路由到显式绑定该路径的连接并自动回写机器人名称与 UID', async () => {
  const dir = makeTmpDir('chatdev-oa-callback-route-');
  const envKeys = ['OA_AUTH_BASE', 'OA_API_BASE', 'OA_CORPID', 'OA_APP_KEY', 'OA_APP_SECRET', 'CALLBACK_SECRET'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.OA_AUTH_BASE = 'http://127.0.0.1:20600';
  process.env.OA_API_BASE = 'http://127.0.0.1:10600';
  process.env.OA_CORPID = 'corp_cb_test';
  process.env.OA_APP_KEY = 'ak_cb_test';
  process.env.OA_APP_SECRET = 'as_cb_test';
  process.env.CALLBACK_SECRET = 'test_cb_secret_406';

  try {
    const up = upsertAgentConnection(dir, {
      id: 'dev-a',
      name: 'dev-a',
      platform: 'weaver-oa',
      webhookPath: '/callback',
      localTool: 'mira',
      localBot: 'dev-agent',
    });
    assert.equal(up.ok, true);

    const homePaths = buildHomePaths(dir);
    fs.mkdirSync(homePaths.dataDir, { recursive: true });
    fs.mkdirSync(homePaths.logDir, { recursive: true });
    const reqLog = path.join(homePaths.logDir, 'agent-requests.jsonl');

    const agentManager = createAgentManager({ agentsConfigFile: homePaths.agentsFile });
    const oa = weaverOaPlugin.create({
      homeDir: dir,
      dataDir: homePaths.dataDir,
      logDir: homePaths.logDir,
      reqLog,
      legacyTempDir: null,
      dedupeWindowMs: 10000,
      requireMention: false,
    });

    const webhooks = new Map();
    const captured = [];
    await oa.start({
      services: { agentManager },
      registerWebhook: (routePath, handler) => webhooks.set(routePath, handler),
      onMessage: async (msg) => {
        captured.push(msg);
        return { accepted: true };
      },
    });

    const handler = webhooks.get('/callback');
    assert.equal(typeof handler, 'function');

    const body = {
      robotUid: '1796956617700020600',
      robotName: '开发助手-先锋',
      robotToken: 'tok_auto_cb_777',
      '触发群组': '20001',
      '触发人': 'u_01',
      '触发内容': '测试自动识别',
    };
    const missingResState = { statusCode: 0, raw: '' };
    await handler(
      { headers: {}, socket: { remoteAddress: '127.0.0.1', remotePort: 50000 } },
      {
        writeHead(code) { missingResState.statusCode = code; },
        end(chunk) { missingResState.raw = String(chunk || ''); },
      },
      { raw: JSON.stringify(body), body, pathname: '/callback' },
    );
    assert.equal(missingResState.statusCode, 401);

    const badResState = { statusCode: 0, raw: '' };
    await handler(
      { headers: { secret: 'wrong-secret' }, socket: { remoteAddress: '127.0.0.1', remotePort: 50000 } },
      {
        writeHead(code) { badResState.statusCode = code; },
        end(chunk) { badResState.raw = String(chunk || ''); },
      },
      { raw: JSON.stringify(body), body, pathname: '/callback' },
    );
    assert.equal(badResState.statusCode, 401);
    assert.equal(captured.length, 0);
    assert.equal(readConfiguration(dir).connections[0].channelBindings['weaver-oa'].uid, '');

    const resState = { statusCode: 0, raw: '' };
    const reqMock = { headers: { secret: 'test_cb_secret_406' }, socket: { remoteAddress: '127.0.0.1', remotePort: 50001 } };
    const resMock = {
      writeHead(code) { resState.statusCode = code; },
      end(chunk) { resState.raw = String(chunk || ''); },
    };

    await handler(reqMock, resMock, { raw: JSON.stringify(body), body, pathname: '/callback' });
    assert.equal(resState.statusCode, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].agentId, 'dev-a');
    assert.equal(captured[0].meta?.identitySynced?.agentId, 'dev-a');
    assert.equal(captured[0].meta?.identitySynced?.name, '开发助手-先锋');
    assert.equal(captured[0].meta?.identitySynced?.uid, '1796956617700020600');

    const snap = readConfiguration(dir);
    const conn = snap.connections.find((c) => c.id === 'dev-a');
    assert.equal(conn.name, '开发助手-先锋');
    assert.equal(conn.channelBindings['weaver-oa'].name, '开发助手-先锋');
    assert.equal(conn.channelBindings['weaver-oa'].uid, '1796956617700020600');
    assert.equal(conn.channelBindings['weaver-oa'].hasWebhookToken, true);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
