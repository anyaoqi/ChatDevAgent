const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { CoreSupervisor } = require('./core-supervisor');
const { resolveVisibleWindowBounds } = require('./window-bounds');
const {
  listSourceSkills,
  previewSkillsSync,
  applySkillsSync,
  getMcpAssetStatus,
  listSoulPrompts,
} = require('./assets-sync');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTmpDir(prefix = 'chatdev-m3-assets-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

test('M3 assets-sync: Skills 差异预览、按需备份同步、稳定 MCP 释放与三角色 SOUL 读取', () => {
  const fakeUserHome = makeTmpDir('chatdev-fake-user-');
  const fakeDataHome = makeTmpDir('chatdev-fake-data-');
  try {
    const skills = listSourceSkills(REPO_ROOT);
    assert.ok(skills.length >= 3);
    const firstSkill = skills[0].id;

    // 1. 首次预览为 new
    const prev1 = previewSkillsSync(REPO_ROOT, {
      skillIds: [firstSkill],
      targetIds: ['agents-global'],
      userHome: fakeUserHome,
    });
    assert.equal(prev1.ok, true);
    assert.equal(prev1.summary.newCount, 1);

    // 2. 执行同步 -> 再次预览应为 identical
    const sync1 = applySkillsSync(REPO_ROOT, fakeDataHome, {
      skillIds: [firstSkill],
      targetIds: ['agents-global'],
      userHome: fakeUserHome,
    });
    assert.equal(sync1.ok, true);
    assert.equal(sync1.syncedCount, 1);

    const prev2 = previewSkillsSync(REPO_ROOT, {
      skillIds: [firstSkill],
      targetIds: ['agents-global'],
      userHome: fakeUserHome,
    });
    assert.equal(prev2.summary.identicalCount, 1);

    // 3. 修改目标目录中的 SKILL.md -> 预览为 modified -> 再次同步自动在 backups/ 生成备份
    const targetSkillMd = path.join(fakeUserHome, '.agents', 'skills', firstSkill, 'SKILL.md');
    fs.appendFileSync(targetSkillMd, '\n<!-- local custom edit -->\n', 'utf8');
    const prev3 = previewSkillsSync(REPO_ROOT, {
      skillIds: [firstSkill],
      targetIds: ['agents-global'],
      userHome: fakeUserHome,
    });
    assert.equal(prev3.summary.modifiedCount, 1);

    const sync2 = applySkillsSync(REPO_ROOT, fakeDataHome, {
      skillIds: [firstSkill],
      targetIds: ['agents-global'],
      userHome: fakeUserHome,
    });
    assert.equal(sync2.ok, true);
    assert.ok(sync2.backupDir && fs.existsSync(sync2.backupDir));

    // 4. 稳定外置 MCP 释放
    const mcpBefore = getMcpAssetStatus(REPO_ROOT, fakeDataHome, 17173, { release: false });
    assert.equal(mcpBefore.ok, true);
    assert.equal(mcpBefore.released, false);

    const mcpAfter = getMcpAssetStatus(REPO_ROOT, fakeDataHome, 17173, { release: true });
    assert.equal(mcpAfter.ok, true);
    assert.equal(mcpAfter.released, true);
    assert.equal(mcpAfter.upToDate, true);
    assert.ok(fs.existsSync(mcpAfter.stableScript));
    assert.match(mcpAfter.mcpJson, /weaver-mcp\.js/);

    // 5. 三角色 SOUL 提示词读取
    const souls = listSoulPrompts(REPO_ROOT);
    assert.equal(souls.length, 3);
    assert.ok(souls.every((s) => s.lite.exists && s.lite.bodyLength > 50));
  } finally {
    fs.rmSync(fakeUserHome, { recursive: true, force: true });
    fs.rmSync(fakeDataHome, { recursive: true, force: true });
  }
});

test('M3 CoreSupervisor IPC: resetSession 与 sendTestMessage（PUSH_ENABLED=0 演练跳过）', async () => {
  const dir = makeTmpDir('chatdev-m3-sup-');
  const port = await getFreePort();
  fs.writeFileSync(path.join(dir, '.env'), [
    `PORT=${port}`,
    'HOST=127.0.0.1',
    'CHANNELS=weaver-oa',
    'OA_AUTH_BASE=http://127.0.0.1:20600',
    'OA_API_BASE=http://127.0.0.1:10600',
    'OA_CORPID=corp_m3_sup',
    'OA_APP_KEY=ak_m3_1',
    'OA_APP_SECRET=as_m3_2',
    'PUSH_ENABLED=0',
    'WORKTREE_GC_ENABLED=0',
  ].join('\n') + '\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'agent-sessions.json'), JSON.stringify({
    '20001@oa-dev': { taskId: 'old-1', lastAt: Date.now() },
  }), 'utf8');

  const sup = new CoreSupervisor({ homeDir: dir });
  try {
    const started = await sup.start();
    assert.equal(started.ok, true);

    const resetRes = await sup.resetSession({ channel: 'weaver-oa', chatId: '20001' });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.removedCount, 1);

    // 未传 confirmed 必须拒绝
    const blocked = await sup.sendTestMessage({ channel: 'weaver-oa', chatId: '20001', text: 'ping', confirmed: false });
    assert.equal(blocked.ok, false);

    // confirmed=true 且 PUSH_ENABLED=0 应返回 dryRun: true
    const dryRes = await sup.sendTestMessage({ channel: 'weaver-oa', chatId: '20001', text: 'ping', confirmed: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.pushed, false);
  } finally {
    await sup.stop({ force: true }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('window-bounds: 保留可见多屏坐标、丢弃脱屏越界坐标并夹紧超大尺寸', () => {
  const displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ];
  // 位于副屏可见范围内：保留坐标
  const onSecond = resolveVisibleWindowBounds({ x: 2040, y: 80, width: 1200, height: 800 }, displays);
  assert.deepEqual(onSecond, { x: 2040, y: 80, width: 1200, height: 800 });

  // 拔掉副屏后原副屏坐标越界：丢弃 x/y 回退居中且夹紧尺寸到主屏
  const unplugged = resolveVisibleWindowBounds({ x: 2040, y: 80, width: 2200, height: 1200 }, [displays[0]]);
  assert.equal(unplugged.x, undefined);
  assert.equal(unplugged.y, undefined);
  assert.equal(unplugged.width, 1920);
  assert.equal(unplugged.height, 1040);

  // 小屏下按 workArea 夹紧宽高
  const smallDisplay = [{ workArea: { x: 0, y: 0, width: 1280, height: 720 } }];
  const clamped = resolveVisibleWindowBounds({ x: 20, y: 20, width: 1400, height: 850 }, smallDisplay);
  assert.deepEqual(clamped, { x: 20, y: 20, width: 1280, height: 720 });
});

test('previewSkillsSync: 同时探测并保留通用目录与已安装编码客户端目标（如 .claude）', () => {
  const fakeUserHome = makeTmpDir('chatdev-skills-clients-');
  try {
    fs.mkdirSync(path.join(fakeUserHome, '.claude'), { recursive: true });
    const prev = previewSkillsSync(REPO_ROOT, { userHome: fakeUserHome });
    assert.equal(prev.ok, true);
    const detectedIds = prev.targets.filter((t) => t.detected).map((t) => t.id);
    assert.ok(detectedIds.includes('agents-global'));
    assert.ok(detectedIds.includes('claude'));
    assert.ok(prev.items.some((i) => i.targetId === 'claude'));
  } finally {
    fs.rmSync(fakeUserHome, { recursive: true, force: true });
  }
});
