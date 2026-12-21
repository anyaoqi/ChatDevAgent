const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectChannelPlugins, buildQrMatrix, testChannelAuth } = require('./channel-manager');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('M4 channel-manager: 准确探测五平台 SDK 依赖、默认标为未验收，并可零额外依赖生成微信 QR 矩阵', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdev-m4-ch-'));
  try {
    const plugins = inspectChannelPlugins(REPO_ROOT, tmpHome);
    assert.equal(plugins['weaver-oa'].needsSdk, false);
    assert.equal(plugins['weaver-oa'].sdkInstalled, true);
    assert.equal(plugins['weaver-oa'].verified, false);

    assert.equal(plugins.dingtalk.needsSdk, true);
    assert.equal(plugins.feishu.needsSdk, true);
    assert.equal(plugins.wecom.needsSdk, true);
    assert.equal(plugins.wechat.needsSdk, true);
    assert.equal(plugins.wechat.loggedIn, false);

    // 缺少凭证时鉴权检查安全返回结构化错误
    const dtRes = await testChannelAuth(tmpHome, REPO_ROOT, 'dingtalk', {});
    assert.equal(dtRes.ok, false);
    assert.equal(dtRes.code, 'MISSING_FIELDS');

    const fsRes = await testChannelAuth(tmpHome, REPO_ROOT, 'feishu', {});
    assert.equal(fsRes.ok, false);
    assert.equal(fsRes.code, 'MISSING_FIELDS');

    // 验证二维码矩阵生成（源码目录未单独安装通道 SDK 时，复用 build-stage 暂存目录）
    const stageRoot = path.join(REPO_ROOT, 'desktop', 'build-stage');
    const qrRoot = fs.existsSync(path.join(REPO_ROOT, 'channels', 'wechat', 'node_modules'))
      ? REPO_ROOT
      : stageRoot;
    const qr = buildQrMatrix(qrRoot, 'https://weixin.qq.com/x/demo-test-qr');
    assert.ok(qr && qr.size >= 21);
    assert.equal(qr.modules.length, qr.size);
    assert.equal(qr.modules[0].length, qr.size);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('桌面主题切换持久化，旧版偏好默认亮色且保留其他设置', () => {
  const { readDesktopPrefs, writeDesktopPrefs } = require('../../core/src/configuration');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdev-theme-'));
  try {
    fs.writeFileSync(path.join(home, 'desktop.json'), JSON.stringify({ autoStartCore: false }));
    assert.equal(readDesktopPrefs(home).theme, 'light');
    writeDesktopPrefs(home, { theme: 'dark' });
    assert.equal(readDesktopPrefs(home).theme, 'dark');
    assert.equal(readDesktopPrefs(home).autoStartCore, false);
    writeDesktopPrefs(home, { theme: 'system' });
    assert.equal(readDesktopPrefs(home).theme, 'system');
    writeDesktopPrefs(home, { theme: 'invalid' });
    assert.equal(readDesktopPrefs(home).theme, 'light');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
