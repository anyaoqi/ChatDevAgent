const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { CoreSupervisor } = require('./core-supervisor');
const {
  listNetworkInterfaces,
  parseTailscaleFunnelStatus,
  discoverAllTools,
  inspectGitRepo,
  testAdevConnectivity,
} = require('./tool-discovery');
const { ICON_NAMES, encodeRgbaToPng, renderIconBitmap } = require('./tray-icons');

function makeTmpDir(prefix = 'chatdev-m2-tools-') {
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

test('tool-discovery: 自动枚举本机网卡 IP、探测 Mira/OpenBot 工具及 Git 仓库分支', async () => {
  const ifaces = listNetworkInterfaces();
  assert.ok(Array.isArray(ifaces) && ifaces.length >= 1);
  assert.ok(ifaces.some((i) => i.address === '127.0.0.1'));

  const tmp = makeTmpDir();
  try {
    const discovered = await discoverAllTools(tmp);
    assert.ok(discovered.tools.mira);
    assert.ok(discovered.tools.openbot);
    assert.ok(Array.isArray(discovered.tools.mira.bots));
    assert.ok(Array.isArray(discovered.tools.openbot.bots));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const repoInfo = await inspectGitRepo(path.resolve(__dirname, '..', '..'));
  assert.equal(repoInfo.ok, true);
  assert.equal(repoInfo.isGitRepo, true);
  assert.equal(repoInfo.repoName, 'chat-dev-agent');
  assert.ok(repoInfo.branches.includes('main'));
});

test('CoreSupervisor M2 IPC: Worktree GC 预览、释放锁与入站联调探针控制', async () => {
  const dir = makeTmpDir('chatdev-m2-sup-');
  const port = await getFreePort();
  fs.writeFileSync(path.join(dir, '.env'), [
    `PORT=${port}`,
    'HOST=127.0.0.1',
    'CHANNELS=weaver-oa',
    'OA_AUTH_BASE=http://127.0.0.1:20600',
    'OA_API_BASE=http://127.0.0.1:10600',
    'OA_CORPID=corp_m2_sup',
    'OA_APP_KEY=ak_m2_sup_1',
    'OA_APP_SECRET=as_m2_sup_2',
    'PUSH_ENABLED=0',
    'WORKTREE_GC_ENABLED=0',
  ].join('\n') + '\n', 'utf8');

  const sup = new CoreSupervisor({ homeDir: dir });
  try {
    const started = await sup.start();
    assert.equal(started.ok, true);

    const probeOn = await sup.setVerifyProbe({ active: true, agentId: 'oa-dev', channel: 'weaver-oa', mode: 'inbound_only' });
    assert.equal(probeOn.ok, true);
    assert.equal(probeOn.probe.active, true);

    const gcPreview = await sup.gcWorktrees({ apply: false });
    assert.equal(gcPreview.ok, true);
    assert.equal(gcPreview.dryRun, true);

    // 释放一个不存在的锁应幂等安全返回而不崩溃
    const rel = await sup.releaseLock({ name: 'nonexistent-lock', owner: '' });
    assert.equal(rel.ok, true);
    assert.ok(Array.isArray(rel.locks));

    const groups = await sup.getLiveGroups();
    assert.equal(groups.ok, true);
    assert.equal(groups.live, true);
  } finally {
    await sup.stop({ force: true }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTailscaleFunnelStatus: 解析根代理、子路径并按当前端口匹配优先排序', () => {
  const sample = `
# Funnel on:
#     - https://desktop-4u7btfc.tail162142.ts.net

https://other.tail.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:8080

https://desktop-4u7btfc.tail162142.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:17173
|-- /sub/ proxy http://127.0.0.1:17173
`;
  const list = parseTailscaleFunnelStatus(sample, 17173);
  assert.equal(list.length, 3);
  assert.equal(list[0].url, 'https://desktop-4u7btfc.tail162142.ts.net');
  assert.equal(list[0].matchesPort, true);
  assert.equal(list[0].targetPort, 17173);
  assert.equal(list[1].url, 'https://desktop-4u7btfc.tail162142.ts.net/sub');
  assert.equal(list[1].matchesPort, true);
  assert.equal(list[2].url, 'https://other.tail.ts.net');
  assert.equal(list[2].matchesPort, false);

  assert.deepEqual(parseTailscaleFunnelStatus('Serve is not running'), []);
});

test('testAdevConnectivity: 优先调用 /api/v1/auth/me 并在 401 时给出清晰鉴权提示', async () => {
  const dir = makeTmpDir('chatdev-m2-adev-');
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/auth/me' && req.headers.authorization === 'Bearer test-adev-token') {
      res.statusCode = 200;
      res.end(JSON.stringify({ code: 200, data: { id: 15, username: 'yangqi', nickname: '杨奇' } }));
      return;
    }
    res.statusCode = 401;
    res.end(JSON.stringify({ code: 401, message: 'unauthorized' }));
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    fs.writeFileSync(
      path.join(dir, '.env'),
      `ADEV_BASE_URL=http://127.0.0.1:${port}\nADEV_TOKEN=test-adev-token\n`,
      'utf8',
    );
    const okRes = await testAdevConnectivity(dir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.userName, '杨奇');
    assert.equal(okRes.userId, '15');
    assert.equal(okRes.hasToken, true);

    fs.writeFileSync(
      path.join(dir, '.env'),
      `ADEV_BASE_URL=http://127.0.0.1:${port}\nADEV_TOKEN=expired-token\n`,
      'utf8',
    );
    const badRes = await testAdevConnectivity(dir);
    assert.equal(badRes.ok, false);
    assert.match(badRes.error, /HTTP 401/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tray-icons & build/icon.ico: 托盘矢量图标支持亮暗主题高清 PNG 编码且 Windows ICO 多分辨率有效', () => {
  const icoPath = path.resolve(__dirname, '..', 'build', 'icon.ico');
  const icoBuf = fs.readFileSync(icoPath);
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1);
  const frameCount = icoBuf.readUInt16LE(4);
  assert.ok(frameCount >= 5);

  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(ICON_NAMES.length, 12);
  for (const name of ICON_NAMES) {
    for (const isDark of [false, true]) {
      const rgba16 = renderIconBitmap(name, 16, isDark);
      assert.equal(rgba16.length, 16 * 16 * 4);
      let hasVisiblePixel = false;
      for (let i = 3; i < rgba16.length; i += 4) {
        if (rgba16[i] > 0) {
          hasVisiblePixel = true;
          break;
        }
      }
      assert.equal(hasVisiblePixel, true, `${name} (${isDark ? 'dark' : 'light'}) 必须有可见像素`);
      const png32 = encodeRgbaToPng(renderIconBitmap(name, 32, isDark), 32, 32);
      assert.ok(png32.subarray(0, 8).equals(pngMagic));
    }
  }
});
