const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { isTrustedRendererUrl } = require('./window');
const { testOaCredentials } = require('./tool-discovery');
const { resolveWechatAuthPath } = require('./channel-manager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('security: isTrustedRendererUrl 严格校验渲染入口与开发服务器 origin', () => {
  const indexHtml = path.resolve(__dirname, '..', 'dist', 'renderer', 'index.html');
  const exactFileUrl = pathToFileURL(indexHtml).href;

  assert.equal(isTrustedRendererUrl(exactFileUrl, { rendererIndexHtml: indexHtml }), true);
  assert.equal(isTrustedRendererUrl(`${exactFileUrl}?route=overview#sec`, { rendererIndexHtml: indexHtml }), true);
  assert.equal(isTrustedRendererUrl('file:///C:/Windows/System32/evil.html', { rendererIndexHtml: indexHtml }), false);
  assert.equal(isTrustedRendererUrl('https://evil.example.com', { rendererIndexHtml: indexHtml }), false);

  assert.equal(
    isTrustedRendererUrl('http://localhost:5173/settings', { rendererIndexHtml: indexHtml, devServerUrl: 'http://localhost:5173' }),
    true,
  );
  assert.equal(
    isTrustedRendererUrl('http://localhost:5173.evil.com/', { rendererIndexHtml: indexHtml, devServerUrl: 'http://localhost:5173' }),
    false,
  );
});

test('security: testOaCredentials 禁止向自定义 authBase 外泄已保存的 AppKey/AppSecret 且拦截非法协议', async () => {
  const dir = makeTempDir('cda-sec-oa-');
  try {
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config', 'app.json'),
      JSON.stringify({
        version: 1,
        channels: {
          weaverOa: {
            authBase: 'https://oa.corp.example:20600',
            apiBase: 'https://oa.corp.example:10600',
            corpid: 'corp_123',
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'config', 'secrets.env'),
      'OA_APP_KEY=stored_app_key\nOA_APP_SECRET=stored_app_secret\n',
      'utf8',
    );

    const badProto = await testOaCredentials(dir, { authBase: 'file:///C:/secret' });
    assert.equal(badProto.ok, false);
    assert.equal(badProto.code, 'INVALID_URL');

    const exfilAttempt = await testOaCredentials(dir, { authBase: 'https://attacker.example:20600' });
    assert.equal(exfilAttempt.ok, false);
    assert.equal(exfilAttempt.code, 'CREDENTIALS_REQUIRED_FOR_CUSTOM_HOST');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security: resolveWechatAuthPath 将越界及 UNC 路径钳制回数据目录内', () => {
  const dir = makeTempDir('cda-sec-wx-');
  try {
    const defaultFile = path.join(dir, 'data', 'wechat-auth.json');
    assert.equal(resolveWechatAuthPath(dir, { WECHAT_AUTH_FILE: '../../outside.json' }), defaultFile);
    assert.equal(resolveWechatAuthPath(dir, { WECHAT_AUTH_FILE: '\\\\attacker\\share\\auth.json' }), defaultFile);
    assert.equal(resolveWechatAuthPath(dir, { WECHAT_AUTH_FILE: path.resolve(dir, '..', 'other.json') }), defaultFile);

    const inside = path.join(dir, 'data', 'custom-wx.json');
    assert.equal(resolveWechatAuthPath(dir, { WECHAT_AUTH_FILE: 'data/custom-wx.json' }), inside);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
