const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { buildDiagnosticArchive } = require('./diagnostics');
const { CoreSupervisor } = require('./core-supervisor');
const { rebuildSoulPrompts, listSoulPrompts } = require('./assets-sync');
const { resolveRuntimeRoot, getCoreEntry } = require('./runtime-paths');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readZipEntries(zipBuf) {
  // 解析标准 PKZIP Local File Headers，验证 buildZipBuffer 产物结构与正文
  const out = new Map();
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(payload) : payload;
    out.set(name, raw.toString('utf8'));
    offset = dataStart + compSize;
  }
  return out;
}

test('M5 buildDiagnosticArchive: 生成合规 ZIP 诊断包，剔除敏感密钥、提示词、图片与聊天正文', () => {
  const root = makeTempDir('cda-m5-diag-');
  const home = path.join(root, 'home');
  const logDir = path.join(home, 'logs');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(logDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(logDir, 'images'), { recursive: true });

  fs.writeFileSync(path.join(home, 'config', 'app.json'), JSON.stringify({ version: 1, server: { port: 17173 } }), 'utf8');
  fs.writeFileSync(path.join(home, 'config', 'secrets.env'), 'OA_APP_SECRET=TopSecretOa987654\nWEBHOOK_TOKEN=HookTok123456\n', 'utf8');
  fs.writeFileSync(path.join(logDir, 'prompts', 'secret-prompt.txt'), '绝对不能被打包的完整提示词内容', 'utf8');
  fs.writeFileSync(path.join(logDir, 'core.log'), '2026-12-19 启动正常 ?access_token=UrlSecretToken999\n', 'utf8');
  fs.writeFileSync(
    path.join(logDir, 'agent-requests.jsonl'),
    JSON.stringify({
      ts: '2026-12-19T10:00:00Z',
      stage: 'inbound',
      channel: 'weaver-oa',
      agentId: 'dev-a',
      chatId: 'group-1',
      rawBody: '私有聊天消息正文不应该进诊断包',
      headers: { secret: 'TopSecretOa987654' },
      ok: true,
    }) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(logDir, 'agent-replies.jsonl'),
    JSON.stringify({
      ts: '2026-12-19T10:00:05Z',
      channel: 'weaver-oa',
      agentId: 'dev-a',
      chatId: 'group-1',
      reply: '私有回复正文不应出现在诊断包',
      pushed: true,
      pushStatus: 'sent',
    }) + '\n',
    'utf8',
  );

  const archive = buildDiagnosticArchive({
    homeDir: home,
    appVersion: '1.0.0',
    runtimeState: {
      status: 'running',
      pid: 12345,
      recentLogs: [{ at: '2026-12-19T10:00:00Z', stream: 'stdout', text: 'Authorization: Bearer TopSecretOa987654' }],
      snapshot: {
        mira: { watches: [{ key: 'w1', agentId: 'dev-a', summary: '客户提问敏感内容' }] },
        recentEvents: [{ at: '2026-12-19T10:00:00Z', stage: 'inbound', level: 'info', summary: '私有群聊天内容' }],
      },
    },
  });

  assert.equal(archive.ok, true);
  assert.equal(archive.zipBuffer.readUInt32LE(0), 0x04034b50);

  const files = readZipEntries(archive.zipBuffer);
  assert.ok(files.has('diagnostic-summary.json'));
  assert.ok(files.has('config-redacted/secrets.env.redacted.txt'));
  assert.ok(files.has('logs-sanitized/requests-meta.json'));
  assert.ok(files.has('logs-sanitized/replies-meta.json'));
  assert.equal([...files.keys()].some((k) => k.includes('prompts/') || k.includes('images/')), false);

  assert.ok((files.get('diagnostic-summary.json') || '').length > 400, 'diagnostic-summary.json 不应被截断为 400 字符');
  for (const [entryName, entryText] of files.entries()) {
    if (entryName.endsWith('.json')) {
      assert.doesNotThrow(() => JSON.parse(entryText), `${entryName} 应为合法 JSON`);
    }
  }

  const allText = [...files.values()].join('\n');
  assert.equal(allText.includes('TopSecretOa987654'), false);
  assert.equal(allText.includes('HookTok123456'), false);
  assert.equal(allText.includes('UrlSecretToken999'), false);
  assert.equal(allText.includes('绝对不能被打包的完整提示词内容'), false);
  assert.equal(allText.includes('私有聊天消息正文不应该进诊断包'), false);
  assert.equal(allText.includes('私有回复正文不应出现在诊断包'), false);
  assert.equal(allText.includes('客户提问敏感内容'), false);

  fs.rmSync(root, { recursive: true, force: true });
});

test('M5 CHATDEV_RUNTIME_ROOT + 打包资源布局独立运行测试：CoreSupervisor 从外置资源目录起停受管核心', async () => {
  const unpackedResources = path.resolve(__dirname, '..', 'release', 'win-unpacked', 'resources');
  const stageRoot = path.resolve(__dirname, '..', 'build-stage');
  const runtimeRoot = fs.existsSync(path.join(unpackedResources, 'core', 'index.js'))
    ? unpackedResources
    : stageRoot;
  if (!fs.existsSync(path.join(runtimeRoot, 'core', 'index.js'))) {
    assert.fail('请先运行 desktop/scripts/stage-build.js 生成 build-stage');
  }

  const prevOverride = process.env.CHATDEV_RUNTIME_ROOT;
  process.env.CHATDEV_RUNTIME_ROOT = runtimeRoot;
  const home = makeTempDir('cda-m5-pkg-home-');
  const supervisor = new CoreSupervisor({
    homeDir: home,
    coreEntry: getCoreEntry(),
    repoRoot: resolveRuntimeRoot(),
  });

  try {
    assert.equal(resolveRuntimeRoot(), runtimeRoot);

    // 1. 空配置启动应识别 unconfigured 且零写盘
    const emptyRes = await supervisor.start();
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.state.status, 'unconfigured');
    assert.equal(fs.existsSync(path.join(home, 'config', 'app.json')), false);

    // 2. 写入最小配置并通过打包资源核心正常拉起 + 优雅停止
    fs.mkdirSync(path.join(home, 'config'), { recursive: true });
    const net = require('node:net');
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
      s.on('error', reject);
    });
    fs.writeFileSync(path.join(home, 'config', 'app.json'), JSON.stringify({
      version: 1,
      server: { port, host: '127.0.0.1' },
      channels: {
        enabled: ['weaver-oa'],
        weaverOa: {
          authMode: 'oauth2',
          authBase: 'http://127.0.0.1:20600',
          apiBase: 'http://127.0.0.1:10600',
          corpid: 'corp_pkg_test',
        },
      },
      runners: { defaultBackend: 'openbot' },
      policy: { pushEnabled: false },
      worktree: { gc: { enabled: false } },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(home, 'config', 'secrets.env'), 'OA_APP_KEY=ak_pkg_1111\nOA_APP_SECRET=as_pkg_2222\nCALLBACK_SECRET=TestStageSec123\n', 'utf8');

    const startRes = await supervisor.start();
    assert.equal(startRes.ok, true);
    assert.equal(startRes.state.status, 'running');
    assert.equal(startRes.state.snapshot.homeDir, home);

    const stopRes = await supervisor.stop({ reason: 'test_finish' });
    assert.equal(stopRes.ok, true);
  } finally {
    if (supervisor.status === 'running' || supervisor.status === 'starting') {
      await supervisor.stop({ force: true }).catch(() => {});
    }
    if (prevOverride === undefined) delete process.env.CHATDEV_RUNTIME_ROOT;
    else process.env.CHATDEV_RUNTIME_ROOT = prevOverride;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('M5 build-prompts --out & listSoulPrompts: 数据目录覆写提示词读写兼容只读安装目录', async () => {
  const root = makeTempDir('cda-m5-souls-');
  const home = path.join(root, 'home');
  const repoRoot = path.resolve(__dirname, '..', '..');
  const outDir = path.join(home, 'souls-dist');

  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [path.join(repoRoot, 'ai', 'souls', 'build-prompts.js'), '--out', outDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(path.join(outDir, 'developer-lite.md')), true);

  const roles = listSoulPrompts(repoRoot, home);
  const dev = roles.find((item) => item.role === 'developer');
  assert.ok(dev);
  assert.equal(dev.lite.path, path.join(outDir, 'developer-lite.md'));
  assert.equal(dev.lite.exceedsMiraLimit, false);

  fs.rmSync(root, { recursive: true, force: true });
});
