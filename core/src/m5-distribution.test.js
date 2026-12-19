const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readConfiguration,
  importLegacySource,
  rollbackBackup,
  exportSanitizedTemplate,
  previewTemplateImport,
  applyTemplateImport,
  ensureUpgradeBackup,
  readDesktopPrefs,
  writeDesktopPrefs,
  listBackups,
} = require('./configuration');
const { createLocalApi } = require('./local-api');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function invokeLocalApi(handler, { method = 'GET', url = '/local/health', body = undefined, token = 'test-local-token-m5' } = {}) {
  return new Promise((resolve) => {
    let statusCode = 200;
    let rawBody = '';
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || 'GET').toUpperCase());
    const req = {
      method,
      url,
      headers: {
        host: '127.0.0.1:17173',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(isMutating ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: '127.0.0.1' },
      on() {},
      off() {},
    };
    const res = {
      writableEnded: false,
      writeHead(code) {
        statusCode = code;
      },
      end(chunk = '') {
        rawBody += String(chunk);
        this.writableEnded = true;
        let json = null;
        try { json = JSON.parse(rawBody); } catch { json = null; }
        resolve({ status: statusCode, json, rawBody });
      },
      off() {},
    };
    Promise.resolve(handler(req, res, body)).catch((err) => {
      resolve({ status: 500, json: { ok: false, error: err.message } });
    });
  });
}

test('M5 importLegacySource: 跨目录安全导入、相对路径重映射、Mira监听交接拦截与回滚（原目录只读不改）', () => {
  const root = makeTempDir('cda-m5-legacy-');
  const legacyRepo = path.join(root, 'legacy-repo');
  const legacyCore = path.join(legacyRepo, 'core');
  const legacyWebRepo = path.join(legacyRepo, 'orders-web');
  const targetHome = path.join(root, 'desktop-home');

  fs.mkdirSync(path.join(legacyCore, 'data'), { recursive: true });
  fs.mkdirSync(legacyWebRepo, { recursive: true });

  const envRaw = [
    'PORT=17222',
    'CHANNELS=weaver-oa',
    'AGENT_BACKEND=mira',
    'OA_CORPID=corp-test-001',
    'OA_APP_KEY=appkey-001',
    'OA_APP_SECRET=LegacySuperSecret999',
    'DATA_DIR=./data',
    'LOG_DIR=./logs',
  ].join('\n');
  fs.writeFileSync(path.join(legacyCore, '.env'), envRaw, 'utf8');
  fs.writeFileSync(path.join(legacyCore, '.env.local'), 'LOG_DIR=./local-logs\nPUSH_ENABLED=0\n', 'utf8');

  const agentsObj = {
    agents: {
      'oa-dev': {
        name: '开发助手',
        channels: {
          'weaver-oa': { uid: '100001', webhookPath: '/webhook/weaver-oa/oa-dev', callbackSecret: 'CbSec8888' },
        },
        overrides: { agentBackend: 'mira', miraAssistant: 'developer' },
      },
      'oa-draft': {
        name: '待确认连接',
        // 缺少渠道 uid/webhookPath 且依赖全局默认后端
        channels: { 'weaver-oa': { name: '未识别机器人' } },
      },
    },
  };
  fs.writeFileSync(path.join(legacyCore, 'agents.json'), JSON.stringify(agentsObj, null, 2), 'utf8');

  const groupsObj = {
    projects: {
      ORDERS: {
        name: '订单系统',
        repos: [{ role: '前端', path: '../orders-web' }],
      },
    },
    groups: {
      'weaver-oa:30001': { name: '订单群', projects: ['ORDERS'], agents: ['oa-dev'] },
    },
  };
  fs.writeFileSync(path.join(legacyCore, 'groups.json'), JSON.stringify(groupsObj, null, 2), 'utf8');
  fs.writeFileSync(path.join(legacyCore, 'data', 'agent-sessions.json'), JSON.stringify({ 'weaver-oa:30001@oa-dev': 'sess-1' }), 'utf8');
  fs.writeFileSync(path.join(legacyCore, 'data', 'mira-watches.json'), JSON.stringify({ 'watch-1': { room: 'r1' } }), 'utf8');

  // 勾选 miraWatches 但未确认停止旧服务 -> 必须拦截
  const blocked = importLegacySource(legacyRepo, targetHome, {
    includeStateKeys: ['sessions', 'miraWatches'],
    confirmMiraWatchHandoff: false,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'MIRA_WATCH_HANDOFF_REQUIRED');

  // 确认交接后正式导入
  const imported = importLegacySource(legacyRepo, targetHome, {
    includeStateKeys: ['sessions', 'miraWatches'],
    confirmMiraWatchHandoff: true,
  });
  assert.equal(imported.ok, true);
  assert.ok(imported.backupId);
  assert.equal(imported.copiedStateFiles.length, 2);

  // 原目录未发生任何改动
  assert.equal(fs.readFileSync(path.join(legacyCore, '.env'), 'utf8'), envRaw);
  assert.equal(fs.existsSync(path.join(legacyCore, 'config', 'app.json')), false);

  // 验证新目录配置与重映射结果
  const snap = readConfiguration(targetHome, { includePreviews: false });
  assert.equal(snap.layout, 'config-dir');
  assert.equal(snap.system.port, 17222);
  assert.equal(snap.system.pushEnabled, false);
  assert.equal(snap.system.dataDir, path.join(targetHome, 'data'));
  assert.equal(snap.system.logDir, path.join(targetHome, 'logs'));
  assert.equal(snap.projects[0].repos[0].path, path.resolve(legacyWebRepo));

  const devConn = snap.connections.find((c) => c.id === 'oa-dev');
  const draftConn = snap.connections.find((c) => c.id === 'oa-draft');
  assert.equal(devConn.enabled, true);
  assert.equal(draftConn.enabled, false);
  assert.equal(draftConn.draft, true);
  assert.equal(draftConn.localTarget.tool, 'mira');
  assert.equal(fs.existsSync(path.join(targetHome, 'data', 'agent-sessions.json')), true);

  // 目标目录已存在时未传 overwriteExisting 应拦截
  const secondAttempt = importLegacySource(legacyRepo, targetHome, {});
  assert.equal(secondAttempt.ok, false);
  assert.equal(secondAttempt.code, 'TARGET_EXISTS');

  // 回滚导入操作，新目录恢复为空配置状态
  const rb = rollbackBackup(targetHome, imported.backupId);
  assert.equal(rb.ok, true);
  assert.equal(readConfiguration(targetHome, { includePreviews: false }).hasAnyConfigFile, false);
  assert.equal(fs.existsSync(path.join(targetHome, 'data', 'agent-sessions.json')), false);

  fs.rmSync(root, { recursive: true, force: true });
});

test('M5 exportSanitizedTemplate & applyTemplateImport: 白名单脱敏导出、防泄露断言与安全导入', () => {
  const root = makeTempDir('cda-m5-tpl-');
  const srcHome = path.join(root, 'src-home');
  const dstHome = path.join(root, 'dst-home');

  fs.mkdirSync(path.join(srcHome, 'config'), { recursive: true });
  fs.writeFileSync(path.join(srcHome, 'config', 'app.json'), JSON.stringify({
    version: 1,
    channels: { enabled: ['weaver-oa'], weaverOa: { corpid: 'corp-secret-id' } },
    runners: { defaultBackend: 'mira' },
    policy: { requireMention: true, maxParallel: 4, agentMaxConcurrent: 2, allowedTriggerUsers: ['user-real-999'] },
    worktree: { gitBaseBranch: 'main', gitTestBranches: ['test', 'uat'] },
    modules: { extensions: ['product-workflow'], trackers: ['adev'] },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(srcHome, 'config', 'secrets.env'), 'OA_APP_SECRET=UltraSecretValue1234\nCALLBACK_SECRET=CbSecret5678\n', 'utf8');
  fs.writeFileSync(path.join(srcHome, 'config', 'agents.json'), JSON.stringify({
    agents: {
      'dev-helper': {
        name: '开发助手',
        role: 'developer',
        context: { repos: true, worktree: true },
        channels: {
          'weaver-oa': { uid: '1796378010700005235', webhookPath: '/webhook/weaver-oa/dev-helper', callbackSecret: 'InlineAgentSecret99' },
        },
        overrides: { agentBackend: 'mira', miraAssistant: 'private-dev-bot' },
      },
    },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(srcHome, 'config', 'groups.json'), JSON.stringify({
    projects: {
      ORDERS: {
        name: '订单系统',
        baseBranch: 'main',
        testBranches: ['test'],
        modules: ['cart', 'checkout'],
        repos: [{ role: '前端', path: 'D:\\PrivateWorkspace\\orders-web' }],
      },
    },
    groups: {
      'weaver-oa:88888': { name: '真实客户群', projects: ['ORDERS'], allowedUsers: ['u1001'] },
    },
  }, null, 2), 'utf8');
  writeDesktopPrefs(srcHome, { theme: 'dark', launchAtLogin: true });

  const exported = exportSanitizedTemplate(srcHome, { templateName: '研发标准模板' });
  assert.equal(exported.ok, true);
  assert.equal(exported.template.connections.length, 1);
  assert.equal(exported.template.projects.length, 1);
  assert.deepEqual(exported.template.projects[0].repoRoles, ['前端']);

  // 严格不含密钥、真实群/人、本机路径与私有 botId
  assert.equal(exported.jsonText.includes('UltraSecretValue1234'), false);
  assert.equal(exported.jsonText.includes('InlineAgentSecret99'), false);
  assert.equal(exported.jsonText.includes('PrivateWorkspace'), false);
  assert.equal(exported.jsonText.includes('真实客户群'), false);
  assert.equal(exported.jsonText.includes('user-real-999'), false);
  assert.equal(exported.jsonText.includes('private-dev-bot'), false);
  assert.equal(exported.jsonText.includes('1796378010700005235'), false);

  // 导入到空白同事机器
  const preview = previewTemplateImport(dstHome, exported.jsonText);
  assert.equal(preview.ok, true);
  const applied = applyTemplateImport(dstHome, exported.jsonText, { mode: 'merge' });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.importedConnections, ['dev-helper']);
  assert.deepEqual(applied.importedProjects, ['ORDERS']);

  const dstCfg = readConfiguration(dstHome, { includePreviews: false });
  assert.equal(dstCfg.connections[0].enabled, false);
  assert.equal(dstCfg.connections[0].draft, true);
  assert.equal(dstCfg.connections[0].localTarget.botId, '');
  assert.equal(dstCfg.projects[0].repos.length, 0);
  assert.equal(dstCfg.groups.length, 0);
  assert.equal(dstCfg.system.agentBackend, 'mira');
  assert.deepEqual(dstCfg.system.extensions, ['product-workflow']);

  // 防泄露守卫应捕获从 secrets.env 或旧版 agent.oa 字段混入可导出字段的密钥
  fs.writeFileSync(path.join(srcHome, 'config', 'secrets.env'), 'OA_APP_SECRET=leak-check-secret-9876\n', 'utf8');
  fs.writeFileSync(path.join(srcHome, 'config', 'agents.json'), JSON.stringify({
    agents: {
      'dev-helper': {
        name: '开发助手 leak-check-secret-9876',
        role: 'developer',
        oa: { callbackSecret: 'legacy-oa-secret-4321' },
      },
    },
  }, null, 2), 'utf8');
  const blockedEnv = exportSanitizedTemplate(srcHome, { templateName: '含泄露密钥模板' });
  assert.equal(blockedEnv.ok, false);
  assert.equal(blockedEnv.code, 'TEMPLATE_LEAK_GUARD');

  fs.writeFileSync(path.join(srcHome, 'config', 'groups.json'), JSON.stringify({
    projects: {
      LEAK: { name: '包含 legacy-oa-secret-4321 名称', baseBranch: 'main', testBranches: ['test'] },
    },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(srcHome, 'config', 'agents.json'), JSON.stringify({
    agents: {
      'dev-helper': {
        name: '干净连接名称',
        role: 'developer',
        oa: { callbackSecret: 'legacy-oa-secret-4321' },
      },
    },
  }, null, 2), 'utf8');
  const blockedLegacyOa = exportSanitizedTemplate(srcHome, { templateName: '含旧版 oa 泄露模板' });
  assert.equal(blockedLegacyOa.ok, false);
  assert.equal(blockedLegacyOa.code, 'TEMPLATE_LEAK_GUARD');

  fs.rmSync(root, { recursive: true, force: true });
});

test('M5 ensureUpgradeBackup: 空目录零写入，已配置目录版本变化自动创建备份', () => {
  const root = makeTempDir('cda-m5-upg-');
  const emptyHome = path.join(root, 'empty');
  const resEmpty = ensureUpgradeBackup(emptyHome, '1.0.0');
  assert.equal(resEmpty.ok, true);
  assert.equal(resEmpty.backedUp, false);
  assert.equal(fs.existsSync(emptyHome), false);

  const activeHome = path.join(root, 'active');
  fs.mkdirSync(path.join(activeHome, 'config'), { recursive: true });
  fs.writeFileSync(path.join(activeHome, 'config', 'app.json'), JSON.stringify({ version: 1, server: { port: 17173 } }), 'utf8');
  writeDesktopPrefs(activeHome, { lastAppVersion: '0.9.0' });

  const upg = ensureUpgradeBackup(activeHome, '1.0.0');
  assert.equal(upg.ok, true);
  assert.equal(upg.backedUp, true);
  assert.match(upg.backup.reason, /^auto-upgrade:0\.9\.0->1\.0\.0$/);
  assert.equal(readDesktopPrefs(activeHome).lastAppVersion, '1.0.0');
  assert.equal(readDesktopPrefs(activeHome).previousAppVersion, '0.9.0');
  assert.equal(listBackups(activeHome).length >= 1, true);

  // 同版本再次启动不重复生成升级备份
  const same = ensureUpgradeBackup(activeHome, '1.0.0');
  assert.equal(same.backedUp, false);
  assert.equal(same.reason, 'same_version');

  fs.rmSync(root, { recursive: true, force: true });
});

test('M5 /local/req/* 本机需求池接口：支持 create/find/list/show/update/close 全链路', async () => {
  const root = makeTempDir('cda-m5-req-');
  const api = createLocalApi({
    config: {
      port: 17173,
      defaultChannel: 'weaver-oa',
      dataDir: root,
      productReqsFile: path.join(root, 'product-requirements.json'),
      localApiToken: 'test-local-token-m5',
    },
    storage: { listKnownGroups: () => [] },
    groupManager: { resolveGroupContext: () => null },
    agentManager: { listAgents: () => [] },
    channelRegistry: { listIds: () => [], has: () => false, get: () => null },
    trackerRegistry: { listIds: () => [], get: () => null },
    taskRegistry: { list: () => [] },
    lockManager: { list: () => [] },
    workspaceManager: null,
    httpServer: { listWebhookRoutes: () => [] },
    engine: null,
  });

  const created = await invokeLocalApi(api, {
    method: 'POST',
    url: '/local/req/create',
    body: { title: '订单列表支持按客户筛选', project: 'DEMO', status: 'clarifying' },
  });
  assert.equal(created.status, 200);
  const reqId = created.json.item.id;
  assert.ok(reqId.startsWith('REQ-'));

  const found = await invokeLocalApi(api, {
    method: 'GET',
    url: `/local/req/find?title=${encodeURIComponent('订单列表按客户筛选')}&project=DEMO`,
  });
  assert.equal(found.status, 200);
  assert.equal(found.json.items.length >= 1, true);

  const updated = await invokeLocalApi(api, {
    method: 'POST',
    url: '/local/req/update',
    body: { id: reqId, status: 'ready', addCriteria: ['支持模糊搜索客户名称'] },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.item.status, 'ready');
  assert.deepEqual(updated.json.item.acceptanceCriteria, ['支持模糊搜索客户名称']);

  const shown = await invokeLocalApi(api, {
    method: 'GET',
    url: `/local/req/show?id=${encodeURIComponent(reqId)}`,
  });
  assert.equal(shown.status, 200);
  assert.equal(shown.json.item.id, reqId);

  const closed = await invokeLocalApi(api, {
    method: 'POST',
    url: '/local/req/close',
    body: { id: reqId, reason: '验证结束' },
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.item.status, 'closed');

  fs.rmSync(root, { recursive: true, force: true });
});

test('M5 redact: policy.session.maxContextTokens 与 pushTenantKey 等非敏感配置字段不被误判为敏感密钥', () => {
  const root = makeTempDir('cda-m5-redact-');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'app.json'), JSON.stringify({
    version: 1,
    server: { port: 17173, host: '127.0.0.1' },
    channels: { enabled: ['weaver-oa'], weaverOa: { corpid: 'c1', authBase: 'http://127.0.0.1:1', apiBase: 'http://127.0.0.1:2', pushTenantKey: 'tenant1' } },
    policy: { session: { maxContextTokens: 32000, resetKeywords: ['/new'] } },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(root, 'config', 'secrets.env'), 'OA_APP_KEY=k1\nOA_APP_SECRET=s1\n', 'utf8');

  const snap = readConfiguration(root, { includePreviews: true });
  assert.equal(snap.issues.some((i) => i.code === 'SECRET_IN_APP_JSON'), false);
  assert.match(snap.previews.app, /"maxContextTokens": 32000/);

  fs.rmSync(root, { recursive: true, force: true });
});
