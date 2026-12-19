const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

const {
  buildHomePaths,
  resolveActiveConfigPaths,
  loadEffectiveEnvMap,
  readConfiguration,
  updateSettings,
  upsertAgentConnection,
  upsertGroupConfig,
  writeDesktopPrefs,
  readDesktopPrefs,
  readOaRobotCredentials,
  rollbackBackup,
  previewConfigLayoutMigration,
  migrateConfigLayout,
} = require('./configuration');
const { createAgentManager } = require('./agents');
const { CoreSupervisor } = require('../../desktop/main/core-supervisor');
const { discoverAllTools } = require('../../desktop/main/tool-discovery');
const { inspectChannelPlugins } = require('../../desktop/main/channel-manager');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTmpDir(prefix = 'chatdev-cfg-layout-') {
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

test('config/ 新布局：空目录不落盘；写入自动按敏感度分流到 app.json 与 secrets.env；JSON 写入到 config/', () => {
  const dir = makeTmpDir();
  try {
    const emptySnap = readConfiguration(dir);
    assert.equal(emptySnap.layout, 'empty');
    assert.equal(emptySnap.needsMigration, false);
    assert.deepEqual(fs.readdirSync(dir), []);

    // writeDesktopPrefs 落盘到 config/desktop.json，且不影响 hasAnyConfigFile
    writeDesktopPrefs(dir, { theme: 'dark', closeBehavior: 'quit' });
    assert.equal(fs.existsSync(path.join(dir, 'config', 'desktop.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'desktop.json')), false);
    assert.equal(readDesktopPrefs(dir).theme, 'dark');
    assert.equal(readConfiguration(dir).hasAnyConfigFile, false);

    // updateSettings('auto') 自动把普通配置写入 config/app.json，敏感密钥写入 config/secrets.env
    const saveRes = updateSettings(dir, {
      target: 'auto',
      updates: {
        PORT: '18333',
        HOST: '127.0.0.1',
        CHANNELS: 'weaver-oa,feishu',
        OA_AUTH_BASE: 'http://127.0.0.1:20600',
        OA_API_BASE: 'http://127.0.0.1:10600',
        OA_CORPID: 'corp_new_layout',
        OA_APP_KEY: 'ak_secret_new_1234',
        OA_APP_SECRET: 'as_secret_new_5678',
        FEISHU_APP_ID: 'cli_feishu_001',
        FEISHU_APP_SECRET: 'fs_secret_new_9999',
        MAX_PARALLEL: '4',
        PUSH_ENABLED: '0',
      },
      reason: 'init-new-layout',
    });
    assert.equal(saveRes.ok, true);
    assert.equal(fs.existsSync(path.join(dir, '.env')), false);

    const appJson = JSON.parse(fs.readFileSync(path.join(dir, 'config', 'app.json'), 'utf8'));
    assert.equal(appJson.server.port, 18333);
    assert.equal(appJson.server.host, '127.0.0.1');
    assert.deepEqual(appJson.channels.enabled, ['weaver-oa', 'feishu']);
    assert.equal(appJson.channels.weaverOa.corpid, 'corp_new_layout');
    assert.equal(appJson.policy.maxParallel, 4);
    assert.equal(appJson.policy.pushEnabled, false);

    // 确认 config/app.json 中绝不包含任何明文敏感密钥
    const appText = fs.readFileSync(path.join(dir, 'config', 'app.json'), 'utf8');
    assert.doesNotMatch(appText, /ak_secret_new_1234|as_secret_new_5678|fs_secret_new_9999/);

    const secretsText = fs.readFileSync(path.join(dir, 'config', 'secrets.env'), 'utf8');
    assert.match(secretsText, /OA_APP_KEY=ak_secret_new_1234/);
    assert.match(secretsText, /OA_APP_SECRET=as_secret_new_5678/);
    assert.match(secretsText, /FEISHU_APP_SECRET=fs_secret_new_9999/);
    assert.doesNotMatch(secretsText, /PORT=18333/);

    // agents.json / groups.json 也自动写入 config/ 下
    assert.equal(upsertAgentConnection(dir, {
      id: 'oa-dev',
      name: '开发助手',
      platform: 'weaver-oa',
      uid: '10086',
      localTool: 'mira',
      localBot: 'dev-agent',
    }).ok, true);
    assert.equal(upsertGroupConfig(dir, {
      channel: 'weaver-oa',
      chatId: '9001',
      name: '新布局测试群',
      agents: ['oa-dev'],
    }).ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'config', 'agents.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'config', 'groups.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'agents.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'groups.json')), false);

    const snap = readConfiguration(dir);
    assert.equal(snap.layout, 'config-dir');
    assert.equal(snap.needsMigration, false);
    assert.equal(snap.startupReadiness.state, 'ready');
    assert.equal(snap.system.port, 18333);
    assert.equal(snap.env.PORT.source, 'config/app.json');
    assert.equal(snap.env.OA_APP_SECRET.source, 'config/secrets.env');
    assert.doesNotMatch(JSON.stringify(snap), /as_secret_new_5678|fs_secret_new_9999/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config/ 安全约束与优先级：拒绝向 app.json 写密钥、手写密钥告警、local.env 覆盖与 ${VAR} 占位解析', () => {
  const dir = makeTmpDir();
  try {
    const paths = buildHomePaths(dir);
    fs.mkdirSync(paths.configDir, { recursive: true });

    // 1. 禁止直接向 config/app.json 写入敏感密钥
    const rejected = updateSettings(dir, {
      target: 'config/app.json',
      updates: { OA_APP_SECRET: 'should_not_write' },
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'VALIDATION_ERROR');

    // 2. 写入 app.json + secrets.env + local.env 验证优先级：default < app.json < secrets.env < local.env
    updateSettings(dir, {
      target: 'auto',
      updates: {
        PORT: '17173',
        HOST: '0.0.0.0',
        CHANNELS: 'weaver-oa',
        OA_AUTH_BASE: 'http://127.0.0.1:20600',
        OA_API_BASE: 'http://127.0.0.1:10600',
        OA_CORPID: 'corp_base',
        OA_APP_KEY: 'ak_base_1',
        OA_APP_SECRET: 'as_base_2',
        OA_DEV_A_WEBHOOK_TOKEN: 'wh_from_secrets_9999',
        OA_DEV_A_CB_SECRET: 'cb_from_secrets_8888',
      },
    });
    updateSettings(dir, {
      target: 'local',
      updates: { PORT: '19001' },
    });

    const merged = loadEffectiveEnvMap(dir, { includeDefaults: true });
    assert.equal(merged.env.PORT, '19001');
    assert.equal(merged.sources.PORT, 'config/local.env');
    assert.equal(merged.sources.HOST, 'config/app.json');
    assert.equal(merged.sources.OA_APP_SECRET, 'config/secrets.env');

    // 3. 在 config/agents.json 中使用 ${SECRET_VAR} 引用 config/secrets.env 中的凭证
    fs.writeFileSync(paths.agentsFile, JSON.stringify({
      agents: {
        'dev-a': {
          name: '占位符机器人',
          channels: {
            'weaver-oa': {
              uid: '88801',
              webhookPath: '/webhook/weaver-oa/dev-a',
              callbackSecret: '${OA_DEV_A_CB_SECRET}',
              webhookToken: '${OA_DEV_A_WEBHOOK_TOKEN}',
            },
          },
          overrides: { agentBackend: 'mira', miraMode: 'chat', miraAssistant: 'dev-a' },
        },
      },
    }), 'utf8');

    const snap = readConfiguration(dir);
    assert.equal(snap.connections[0].channelBindings['weaver-oa'].hasCallbackSecret, true);
    assert.equal(snap.connections[0].channelBindings['weaver-oa'].hasWebhookToken, true);
    assert.doesNotMatch(JSON.stringify(snap), /wh_from_secrets_9999|cb_from_secrets_8888/);

    const oaCreds = readOaRobotCredentials(dir, 'dev-a');
    assert.equal(oaCreds.callbackSecret, 'cb_from_secrets_8888');
    assert.equal(oaCreds.webhookUrl, 'wh_from_secrets_9999');

    // agents.js 在运行时按 process.env 解析占位符
    const prevTok = process.env.OA_DEV_A_WEBHOOK_TOKEN;
    const prevCb = process.env.OA_DEV_A_CB_SECRET;
    process.env.OA_DEV_A_WEBHOOK_TOKEN = 'wh_runtime_resolved';
    process.env.OA_DEV_A_CB_SECRET = 'cb_runtime_resolved';
    try {
      const mgr = createAgentManager({ agentsConfigFile: paths.agentsFile });
      const resolved = mgr.getById('dev-a');
      assert.equal(resolved.oa.webhookToken, 'wh_runtime_resolved');
      assert.equal(resolved.oa.callbackSecret, 'cb_runtime_resolved');
    } finally {
      if (prevTok === undefined) delete process.env.OA_DEV_A_WEBHOOK_TOKEN;
      else process.env.OA_DEV_A_WEBHOOK_TOKEN = prevTok;
      if (prevCb === undefined) delete process.env.OA_DEV_A_CB_SECRET;
      else process.env.OA_DEV_A_CB_SECRET = prevCb;
    }

    // 4. 手写敏感字段到 app.json 时给出 SECRET_IN_APP_JSON 警告
    const rawApp = JSON.parse(fs.readFileSync(paths.appConfigFile, 'utf8'));
    rawApp.extraEnv = { CUSTOM_API_KEY: 'leaked_key_12345' };
    fs.writeFileSync(paths.appConfigFile, JSON.stringify(rawApp, null, 2), 'utf8');
    const warnSnap = readConfiguration(dir);
    assert.ok(warnSnap.issues.some((i) => i.code === 'SECRET_IN_APP_JSON'));
    assert.doesNotMatch(warnSnap.previews.app, /leaked_key_12345/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config/ 备份恢复、旧版布局一键迁移与迁移回滚（绝不丢失自定义项与注释）', () => {
  const dir = makeTmpDir();
  try {
    // 构造完整的旧版根目录布局
    fs.writeFileSync(path.join(dir, '.env'), [
      '# legacy header',
      'PORT=17555',
      'HOST=127.0.0.1',
      'CHANNELS=weaver-oa',
      'OA_AUTH_BASE=http://127.0.0.1:20600',
      'OA_API_BASE=http://127.0.0.1:10600',
      'OA_CORPID=corp_legacy',
      'OA_APP_KEY=ak_legacy_1234',
      'OA_APP_SECRET=as_legacy_5678',
      'CALLBACK_SECRET=cb_legacy_9999',
      'CUSTOM_KEEP_FLAG=alpha_v1',
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.env.local'), '# local override\nPUSH_ENABLED=0\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
      agents: {
        'legacy-bot': {
          name: '旧版机器人',
          channels: { 'weaver-oa': { uid: '50001', webhookPath: '/webhook/weaver-oa/legacy-bot' } },
          overrides: { agentBackend: 'openbot', openbotAgent: 'dev-bot' },
        },
      },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'groups.json'), JSON.stringify({
      projects: { P1: { name: '项目一', repos: [] } },
      groups: { '60001': { name: '旧群', projects: ['P1'], agents: ['legacy-bot'] } },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'desktop.json'), JSON.stringify({ theme: 'dark', autoStartCore: false }), 'utf8');

    const beforeSnap = readConfiguration(dir);
    assert.equal(beforeSnap.layout, 'legacy-root');
    assert.equal(beforeSnap.needsMigration, true);
    assert.deepEqual(beforeSnap.legacyFilesPresent.sort(), ['.env', '.env.local', 'agents.json', 'desktop.json', 'groups.json']);

    // 预览只读，不改动任何文件
    const preview = previewConfigLayoutMigration(dir);
    assert.equal(preview.ok, true);
    assert.equal(preview.needed, true);
    assert.equal(preview.canMigrate, true);
    assert.equal(preview.secretKeyCount, 3);
    assert.equal(preview.appKeyCount, 7);
    assert.equal(fs.existsSync(path.join(dir, 'config')), false);
    assert.doesNotMatch(JSON.stringify(preview), /ak_legacy_1234|as_legacy_5678|cb_legacy_9999/);

    // 执行迁移
    const migRes = migrateConfigLayout(dir, { removeLegacy: true });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.migrated, true);
    assert.ok(migRes.backupId);

    // 旧文件已清理，新目录文件齐全
    for (const legacyFile of ['.env', '.env.local', 'agents.json', 'groups.json', 'desktop.json']) {
      assert.equal(fs.existsSync(path.join(dir, legacyFile)), false);
      assert.equal(fs.existsSync(path.join(dir, 'config', legacyFile === '.env' ? 'secrets.env' : (legacyFile === '.env.local' ? 'local.env' : legacyFile))), true);
    }
    assert.equal(fs.existsSync(path.join(dir, 'config', 'app.json')), true);

    const appJson = JSON.parse(fs.readFileSync(path.join(dir, 'config', 'app.json'), 'utf8'));
    assert.equal(appJson.server.port, 17555);
    assert.equal(appJson.extraEnv.CUSTOM_KEEP_FLAG, 'alpha_v1');

    const afterSnap = readConfiguration(dir);
    assert.equal(afterSnap.layout, 'config-dir');
    assert.equal(afterSnap.needsMigration, false);
    assert.equal(afterSnap.system.port, 17555);
    assert.equal(afterSnap.system.pushEnabled, false);
    assert.equal(afterSnap.connections.length, 1);
    assert.equal(afterSnap.groups.length, 1);
    assert.equal(readDesktopPrefs(dir).theme, 'dark');

    // 验证新布局下的普通配置备份与回退
    const portEdit = updateSettings(dir, { target: 'auto', updates: { PORT: '17666' }, reason: 'test-new-backup' });
    assert.equal(portEdit.ok, true);
    assert.equal(readConfiguration(dir).system.port, 17666);
    const rbPort = rollbackBackup(dir, portEdit.backupId);
    assert.equal(rbPort.ok, true);
    assert.equal(readConfiguration(dir).system.port, 17555);

    // 验证迁移快照一键回退能恢复全部旧版根目录文件并清除迁移新建的 config/* 文件
    const rbMig = rollbackBackup(dir, migRes.backupId);
    assert.equal(rbMig.ok, true);
    assert.equal(fs.existsSync(path.join(dir, '.env')), true);
    assert.equal(fs.existsSync(path.join(dir, '.env.local')), true);
    assert.equal(fs.existsSync(path.join(dir, 'agents.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'groups.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'desktop.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'config', 'app.json')), false);
    assert.equal(readConfiguration(dir).layout, 'legacy-root');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config/ 全链路集成：CoreSupervisor 受管启动、tool-discovery 与 channel-manager 读取纯 config/ 目录', async () => {
  const dir = makeTmpDir('chatdev-cfg-e2e-');
  const port = await getFreePort();
  try {
    updateSettings(dir, {
      target: 'auto',
      updates: {
        PORT: String(port),
        HOST: '127.0.0.1',
        CHANNELS: 'weaver-oa',
        OA_AUTH_BASE: 'http://127.0.0.1:20600',
        OA_API_BASE: 'http://127.0.0.1:10600',
        OA_CORPID: 'corp_e2e_config_dir',
        OA_APP_KEY: 'ak_e2e_1111',
        OA_APP_SECRET: 'as_e2e_2222',
        PUSH_ENABLED: '0',
        WORKTREE_GC_ENABLED: '0',
        WECHAT_AUTH_FILE: './custom-wx-auth.json',
      },
    });
    fs.writeFileSync(path.join(dir, 'custom-wx-auth.json'), JSON.stringify({ botToken: 'wx_tok', botId: 'wx_bot_1' }), 'utf8');

    // tool-discovery 与 channel-manager 都能读取 config/app.json + config/secrets.env
    const plugins = inspectChannelPlugins(REPO_ROOT, dir);
    assert.equal(plugins.wechat.loggedIn, true);
    assert.equal(plugins.wechat.botId, 'wx_bot_1');

    const discovered = await discoverAllTools(dir);
    assert.ok(discovered.tools.mira);
    assert.ok(discovered.tools.openbot);

    // CoreSupervisor 在无根目录 .env 时基于 config/app.json + config/secrets.env 正常启动
    const sup = new CoreSupervisor({ homeDir: dir });
    try {
      const startRes = await sup.start();
      assert.equal(startRes.ok, true);
      assert.equal(startRes.state.status, 'running');
      assert.equal(startRes.state.snapshot.port, port);
      assert.equal(startRes.state.snapshot.homeDir, dir);
    } finally {
      await sup.stop({ force: true }).catch(() => {});
    }

    // 直接通过 fork core/index.js --home 验证 CLI/独立运行模式同样加载 config/
    const coreEntry = path.resolve(__dirname, '..', 'index.js');
    const port2 = await getFreePort();
    updateSettings(dir, { target: 'local', updates: { PORT: String(port2) } });
    const child = fork(coreEntry, ['--home', dir, '--managed'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, CHATDEV_HOME: '' },
    });
    try {
      const snap = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 ready 超时')), 10000);
        child.on('message', (msg) => {
          if (msg?.kind === 'event' && msg.type === 'ready') {
            clearTimeout(timer);
            resolve(msg.payload.snapshot);
          } else if (msg?.kind === 'event' && msg.type === 'startupError') {
            clearTimeout(timer);
            reject(new Error(`startupError: ${JSON.stringify(msg.payload)}`));
          }
        });
      });
      assert.equal(snap.port, port2);
    } finally {
      child.send?.({ kind: 'command', reqId: 'stop-1', action: 'shutdown' });
      await new Promise((r) => child.once('exit', r));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
