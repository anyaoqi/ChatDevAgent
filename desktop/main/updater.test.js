const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  compareSemver,
  isAllowedGithubUrl,
  sanitizeAssetFilename,
  selectReleaseAssets,
  parseSha256Sums,
  createUpdater,
} = require('./updater');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('updater: compareSemver 正确比较主/次/修订号与预发布版本', () => {
  assert.equal(compareSemver('1.1.0', '1.0.0'), 1);
  assert.equal(compareSemver('v1.1.0', '1.1.0'), 0);
  assert.equal(compareSemver('1.0.9', '1.1.0'), -1);
  assert.equal(compareSemver('1.1.0', '1.1.0-beta.1'), 1);
  assert.equal(compareSemver('1.1.0-beta.2', '1.1.0-beta.1'), 1);
  assert.equal(compareSemver('2.0.0-alpha.1', '1.9.9'), 1);
});

test('updater: isAllowedGithubUrl 严格白名单拦截非 HTTPS 与第三方域名', () => {
  assert.equal(isAllowedGithubUrl('https://api.github.com/repos/anyaoqi/ChatDevAgent/releases/latest'), true);
  assert.equal(isAllowedGithubUrl('https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/ChatBotLink-Setup-1.1.0-x64.exe'), true);
  assert.equal(isAllowedGithubUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), true);
  assert.equal(isAllowedGithubUrl('https://release-assets.githubusercontent.com/abc'), true);

  assert.equal(isAllowedGithubUrl('http://github.com/anyaoqi/ChatDevAgent'), false);
  assert.equal(isAllowedGithubUrl('https://evil.github.com.attacker.com/setup.exe'), false);
  assert.equal(isAllowedGithubUrl('https://user:pass@github.com/anyaoqi/ChatDevAgent'), false);
  assert.equal(isAllowedGithubUrl('file:///C:/Windows/calc.exe'), false);
});

test('updater: sanitizeAssetFilename 与 selectReleaseAssets 正确匹配安装包与校验文件', () => {
  assert.equal(sanitizeAssetFilename('ChatBotLink-Setup-1.1.0-x64.exe'), 'ChatBotLink-Setup-1.1.0-x64.exe');
  assert.equal(sanitizeAssetFilename('../../evil.exe'), 'evil.exe');
  assert.equal(sanitizeAssetFilename('bad name with spaces.exe'), '');

  const picked = selectReleaseAssets([
    {
      name: 'SHA256SUMS.txt',
      size: 128,
      browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/SHA256SUMS.txt',
    },
    {
      name: 'ChatBotLink-Setup-1.1.0-x64.exe',
      size: 65000000,
      browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/ChatBotLink-Setup-1.1.0-x64.exe',
    },
    {
      name: 'evil.exe',
      size: 100,
      browser_download_url: 'https://attacker.example/evil.exe',
    },
  ], 'win32', 'x64');

  assert.equal(picked.installer?.name, 'ChatBotLink-Setup-1.1.0-x64.exe');
  assert.equal(picked.checksums?.name, 'SHA256SUMS.txt');
});

test('updater: parseSha256Sums 解析标准校验清单', () => {
  const hash = 'a'.repeat(64);
  const map = parseSha256Sums(`${hash}  ChatBotLink-Setup-1.1.0-x64.exe\n`);
  assert.equal(map.get('chatbotlink-setup-1.1.0-x64.exe'), hash);
});

test('updater: 完整检查 -> 下载 -> SHA-256 校验 -> 拉起安装流程', async () => {
  const dir = makeTempDir('cbl-updater-');
  try {
    const installerPayload = Buffer.from('mock-nsis-installer-binary-v1.1.0');
    const installerHash = crypto.createHash('sha256').update(installerPayload).digest('hex');
    const launchedPaths = [];

    const mockFetch = async (url) => {
      if (url.endsWith('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v1.1.0',
            name: 'v1.1.0',
            body: '## 新增\n- 支持应用内自动更新',
            published_at: '2026-12-21T08:00:00Z',
            html_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/tag/v1.1.0',
            assets: [
              {
                name: 'ChatBotLink-Setup-1.1.0-x64.exe',
                size: installerPayload.length,
                browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/ChatBotLink-Setup-1.1.0-x64.exe',
              },
              {
                name: 'SHA256SUMS.txt',
                size: 100,
                browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/SHA256SUMS.txt',
              },
            ],
          }),
        };
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return {
          ok: true,
          status: 200,
          text: async () => `${installerHash}  ChatBotLink-Setup-1.1.0-x64.exe\n`,
        };
      }
      if (url.endsWith('.exe')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(installerPayload.length) }),
          arrayBuffer: async () => installerPayload.buffer.slice(installerPayload.byteOffset, installerPayload.byteOffset + installerPayload.byteLength),
        };
      }
      return { ok: false, status: 404 };
    };

    const updater = createUpdater({
      currentVersion: '1.0.0',
      updatesDir: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
      launchInstallerImpl: (p) => launchedPaths.push(p),
    });

    const checkRes = await updater.checkForUpdates({ manual: true });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.hasUpdate, true);
    assert.equal(checkRes.state.status, 'available');
    assert.equal(checkRes.state.latestVersion, '1.1.0');

    const dlRes = await updater.downloadUpdate();
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.checksumVerified, true);
    assert.equal(dlRes.state.status, 'downloaded');
    assert.equal(fs.existsSync(dlRes.filePath), true);

    const installRes = await updater.installUpdate();
    assert.equal(installRes.ok, true);
    assert.equal(launchedPaths.length, 1);
    assert.equal(launchedPaths[0], dlRes.filePath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater: SHA-256 校验失败时拒绝保留安装包并报错', async () => {
  const dir = makeTempDir('cbl-updater-badsum-');
  try {
    const installerPayload = Buffer.from('corrupted-payload');
    const mockFetch = async (url) => {
      if (url.endsWith('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v1.1.0',
            name: 'v1.1.0',
            body: '',
            html_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/tag/v1.1.0',
            assets: [
              {
                name: 'ChatBotLink-Setup-1.1.0-x64.exe',
                size: installerPayload.length,
                browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/ChatBotLink-Setup-1.1.0-x64.exe',
              },
              {
                name: 'SHA256SUMS.txt',
                size: 90,
                browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/SHA256SUMS.txt',
              },
            ],
          }),
        };
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return {
          ok: true,
          status: 200,
          text: async () => `${'0'.repeat(64)}  ChatBotLink-Setup-1.1.0-x64.exe\n`,
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(installerPayload.length) }),
        arrayBuffer: async () => installerPayload.buffer.slice(installerPayload.byteOffset, installerPayload.byteOffset + installerPayload.byteLength),
      };
    };

    const updater = createUpdater({
      currentVersion: '1.0.0',
      updatesDir: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
    });

    await updater.checkForUpdates({ manual: true });
    const dlRes = await updater.downloadUpdate();
    assert.equal(dlRes.ok, false);
    assert.match(dlRes.error, /SHA-256/);
    assert.equal(dlRes.state.status, 'available');
    assert.equal(fs.readdirSync(dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater: 兼容 Electron net.fetch 遇 302 抛出 Redirect was cancelled 时自动安全回退 follow', async () => {
  const dir = makeTempDir('cbl-updater-redir-');
  try {
    const payload = Buffer.from('mock-exe-via-electron-net-fetch');
    const mockNetFetch = async (url, opts = {}) => {
      if (url.endsWith('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v1.1.2',
            name: 'v1.1.2',
            body: 'fix',
            html_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/tag/v1.1.2',
            assets: [
              {
                name: 'ChatBotLink-Setup-1.1.2-x64.exe',
                size: payload.length,
                browser_download_url: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.2/ChatBotLink-Setup-1.1.2-x64.exe',
              },
            ],
          }),
        };
      }
      if (opts.redirect === 'manual') {
        throw new Error('Redirect was cancelled');
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/github-production-release-asset/123',
        headers: new Headers({ 'content-length': String(payload.length) }),
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      };
    };

    const updater = createUpdater({
      currentVersion: '1.1.1',
      updatesDir: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockNetFetch,
    });

    const checkRes = await updater.checkForUpdates({ manual: true });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.hasUpdate, true);

    const dlRes = await updater.downloadUpdate();
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.state.status, 'downloaded');
    assert.equal(fs.existsSync(dlRes.filePath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
