const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const DEFAULT_REPO = 'anyaoqi/ChatDevAgent';
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const STARTUP_CHECK_DELAY_MS = 5000;
const STALE_CHECK_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_REDIRECTS = 5;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

function normalizeVersion(raw) {
  const s = String(raw || '').trim().replace(/^v/i, '');
  return s;
}

function parseSemver(raw) {
  const clean = normalizeVersion(raw);
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(clean);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: clean,
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = typeof x === 'number';
    const yNum = typeof y === 'number';
    if (xNum && yNum) return x > y ? 1 : -1;
    if (xNum && !yNum) return -1;
    if (!xNum && yNum) return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function isAllowedGithubUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_DOWNLOAD_HOSTS.has(host)) return true;
  if (host.endsWith('.githubusercontent.com')) return true;
  return false;
}

function sanitizeAssetFilename(name) {
  const base = path.basename(String(name || '').trim());
  if (!base || base === '.' || base === '..') return '';
  if (!/^[A-Za-z0-9._-]+$/.test(base)) return '';
  return base;
}

function selectReleaseAssets(assets = [], platform = process.platform, arch = process.arch) {
  const list = Array.isArray(assets) ? assets : [];
  let installer = null;
  let checksums = null;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    const url = String(item.browser_download_url || '').trim();
    if (!name || !isAllowedGithubUrl(url)) continue;

    if (/^SHA256SUMS\.txt$/i.test(name)) {
      checksums = { name, url, size: Number(item.size) || 0 };
      continue;
    }

    if (platform === 'win32' && /\.exe$/i.test(name)) {
      const lower = name.toLowerCase();
      const score = (lower.includes('setup') ? 10 : 0)
        + (lower.includes(arch.toLowerCase()) ? 5 : 0)
        + (lower.includes('chatbotlink') ? 3 : 0);
      if (!installer || score > installer._score) {
        installer = { name, url, size: Number(item.size) || 0, _score: score };
      }
    }
  }

  return {
    installer: installer ? { name: installer.name, url: installer.url, size: installer.size } : null,
    checksums,
  };
}

function parseSha256Sums(content) {
  const map = new Map();
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const fileName = path.basename(m[2].trim());
    if (fileName) map.set(fileName.toLowerCase(), hash);
  }
  return map;
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function fetchWithSafeRedirects(rawUrl, options = {}, fetchImpl = globalThis.fetch) {
  let currentUrl = String(rawUrl || '').trim();
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (!isAllowedGithubUrl(currentUrl)) {
      throw new Error(`拦截非受信任的更新源地址：${currentUrl}`);
    }
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        ...options,
        redirect: 'manual',
      });
    } catch (err) {
      if (/Redirect was cancelled/i.test(String(err?.message || ''))) {
        // Electron net.fetch 在 redirect: 'manual' 遇 302 时会抛出此错误；
        // 初始地址已通过 GitHub 官方域名白名单校验，安全回退为 follow 重定向并复核最终 URL。
        res = await fetchImpl(currentUrl, {
          ...options,
          redirect: 'follow',
        });
        if (res.url && !isAllowedGithubUrl(res.url)) {
          throw new Error(`拦截非受信任的重定向目标：${res.url}`);
        }
        return res;
      }
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) throw new Error(`更新服务器返回无效重定向 (${res.status})`);
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (res.url && !isAllowedGithubUrl(res.url)) {
      throw new Error(`拦截非受信任的重定向目标：${res.url}`);
    }
    return res;
  }
  throw new Error('更新下载重定向次数过多');
}

function buildGithubUrls(repo = DEFAULT_REPO) {
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || '').trim())
    ? String(repo).trim()
    : DEFAULT_REPO;
  return {
    repo: safeRepo,
    latestReleaseApi: `https://api.github.com/repos/${safeRepo}/releases/latest`,
    releasesPage: `https://github.com/${safeRepo}/releases`,
    changelogPage: `https://github.com/${safeRepo}/blob/main/CHANGELOG.md`,
  };
}

function createUpdater({
  currentVersion,
  updatesDir,
  repo = DEFAULT_REPO,
  platform = process.platform,
  arch = process.arch,
  isPackaged = false,
  getPrefs = () => ({ autoCheckUpdates: true, ignoredUpdateVersion: '' }),
  updatePrefs = null,
  fetchImpl = globalThis.fetch,
  launchInstallerImpl = null,
  onBeforeInstallQuit = null,
  onAfterInstallLaunched = null,
  checkIntervalMs = CHECK_INTERVAL_MS,
  startupDelayMs = STARTUP_CHECK_DELAY_MS,
} = {}) {
  const emitter = new EventEmitter();
  const urls = buildGithubUrls(repo);
  const currentVer = normalizeVersion(currentVersion || '0.0.0');

  let startupTimer = null;
  let periodicTimer = null;
  let checkInFlight = null;
  let downloadInFlight = null;
  let downloadAbortController = null;
  let lastAttemptAt = 0;

  let state = {
    status: 'idle', // 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'
    currentVersion: currentVer,
    latestVersion: '',
    releaseName: '',
    releaseNotes: '',
    publishedAt: '',
    releaseUrl: urls.releasesPage,
    changelogUrl: urls.changelogPage,
    assetName: '',
    assetUrl: '',
    assetSize: 0,
    checksumsUrl: '',
    downloadedPath: '',
    checksumVerified: false,
    progress: {
      percent: 0,
      transferred: 0,
      total: 0,
    },
    ignoredVersion: '',
    checkedAt: '',
    error: '',
    isPackaged: Boolean(isPackaged),
    repo: urls.repo,
  };

  function getSnapshot() {
    const prefs = typeof getPrefs === 'function' ? (getPrefs() || {}) : {};
    return {
      ...state,
      ignoredVersion: normalizeVersion(prefs.ignoredUpdateVersion || ''),
      progress: { ...state.progress },
    };
  }

  function setState(patch) {
    state = {
      ...state,
      ...patch,
      progress: patch.progress ? { ...state.progress, ...patch.progress } : state.progress,
    };
    const snap = getSnapshot();
    emitter.emit('state', snap);
    return snap;
  }

  async function checkForUpdates({ manual = false } = {}) {
    if (checkInFlight) return checkInFlight;
    if (state.status === 'downloading') {
      return { ok: true, state: getSnapshot() };
    }

    const prevState = { ...state, progress: { ...state.progress } };
    lastAttemptAt = Date.now();
    setState({
      status: 'checking',
      error: '',
    });

    checkInFlight = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetchWithSafeRedirects(urls.latestReleaseApi, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `ChatBotLink/${currentVer}`,
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: controller.signal,
        }, fetchImpl);

        if (res.status === 404) {
          const snap = setState({
            status: 'up-to-date',
            latestVersion: currentVer,
            checkedAt: new Date().toISOString(),
            error: '',
          });
          return { ok: true, hasUpdate: false, state: snap };
        }

        if (!res.ok) {
          throw new Error(`检查更新失败（GitHub API 返回 HTTP ${res.status}）`);
        }

        const data = await res.json();
        const tag = String(data?.tag_name || '').trim();
        const latestVer = normalizeVersion(tag);
        if (!parseSemver(latestVer)) {
          throw new Error(`远端版本号格式无效：${tag || '空'}`);
        }

        const checkedAt = new Date().toISOString();
        const releaseUrl = isAllowedGithubUrl(data?.html_url) ? data.html_url : urls.releasesPage;
        const releaseNotes = typeof data?.body === 'string' ? data.body.trim() : '';
        const releaseName = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : `v${latestVer}`;
        const publishedAt = typeof data?.published_at === 'string' ? data.published_at : '';
        const { installer, checksums } = selectReleaseAssets(data?.assets, platform, arch);

        const cmp = compareSemver(latestVer, currentVer);
        if (cmp <= 0) {
          const snap = setState({
            status: 'up-to-date',
            latestVersion: latestVer,
            releaseName,
            releaseNotes,
            publishedAt,
            releaseUrl,
            assetName: installer?.name || '',
            assetUrl: installer?.url || '',
            assetSize: installer?.size || 0,
            checksumsUrl: checksums?.url || '',
            downloadedPath: '',
            checksumVerified: false,
            progress: { percent: 0, transferred: 0, total: 0 },
            checkedAt,
            error: '',
          });
          return { ok: true, hasUpdate: false, state: snap };
        }

        // 若此前已下载完成同一版本且本地文件仍存在，保持 downloaded 状态
        const sameDownloaded = prevState.status === 'downloaded'
          && prevState.latestVersion === latestVer
          && prevState.downloadedPath
          && fs.existsSync(prevState.downloadedPath);

        const snap = setState({
          status: sameDownloaded ? 'downloaded' : 'available',
          latestVersion: latestVer,
          releaseName,
          releaseNotes,
          publishedAt,
          releaseUrl,
          assetName: installer?.name || '',
          assetUrl: installer?.url || '',
          assetSize: installer?.size || 0,
          checksumsUrl: checksums?.url || '',
          downloadedPath: sameDownloaded ? prevState.downloadedPath : '',
          checksumVerified: sameDownloaded ? prevState.checksumVerified : false,
          progress: sameDownloaded
            ? prevState.progress
            : { percent: 0, transferred: 0, total: installer?.size || 0 },
          checkedAt,
          error: '',
        });
        return { ok: true, hasUpdate: true, state: snap };
      } catch (e) {
        const msg = e?.name === 'AbortError'
          ? '检查更新超时，请稍后重试或检查网络连接。'
          : (e?.message || '检查更新失败，请检查网络连接。');
        if (!manual) {
          // 后台自动检查失败时不覆盖已发现的新版本，静默回退为原状态
          const fallbackStatus = ['available', 'downloaded'].includes(prevState.status)
            ? prevState.status
            : 'idle';
          const snap = setState({
            status: fallbackStatus,
            error: '',
          });
          return { ok: false, silent: true, error: msg, state: snap };
        }
        const snap = setState({
          status: 'error',
          checkedAt: new Date().toISOString(),
          error: msg,
        });
        return { ok: false, error: msg, state: snap };
      } finally {
        clearTimeout(timer);
        checkInFlight = null;
      }
    })();

    return checkInFlight;
  }

  async function downloadUpdate() {
    if (downloadInFlight) return downloadInFlight;
    if (state.status === 'downloaded' && state.downloadedPath && fs.existsSync(state.downloadedPath)) {
      return { ok: true, filePath: state.downloadedPath, state: getSnapshot() };
    }
    if (!state.assetUrl || !state.assetName) {
      return {
        ok: false,
        code: 'NO_INSTALLER_ASSET',
        error: '该版本暂未附带 Windows 安装包，请前往 GitHub Release 页面手动查看。',
        state: getSnapshot(),
      };
    }
    if (!updatesDir) {
      return { ok: false, code: 'NO_UPDATES_DIR', error: '未配置更新缓存目录', state: getSnapshot() };
    }

    const safeName = sanitizeAssetFilename(state.assetName);
    if (!safeName) {
      return { ok: false, code: 'INVALID_ASSET_NAME', error: '安装包文件名非法，已拦截下载', state: getSnapshot() };
    }

    downloadInFlight = (async () => {
      const controller = new AbortController();
      downloadAbortController = controller;
      const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      const targetDir = path.resolve(updatesDir);
      fs.mkdirSync(targetDir, { recursive: true });
      const finalPath = path.join(targetDir, safeName);
      const tempPath = `${finalPath}.download`;

      setState({
        status: 'downloading',
        error: '',
        downloadedPath: '',
        checksumVerified: false,
        progress: { percent: 0, transferred: 0, total: state.assetSize || 0 },
      });

      try {
        // 先获取 SHA256SUMS.txt（若发布资产包含）
        let expectedSha256 = '';
        if (state.checksumsUrl && isAllowedGithubUrl(state.checksumsUrl)) {
          try {
            const sumRes = await fetchWithSafeRedirects(state.checksumsUrl, {
              headers: { 'User-Agent': `ChatBotLink/${currentVer}` },
              signal: controller.signal,
            }, fetchImpl);
            if (sumRes.ok) {
              const sumMap = parseSha256Sums(await sumRes.text());
              expectedSha256 = sumMap.get(safeName.toLowerCase()) || '';
            }
          } catch {
            // 忽略临时校验表拉取异常？若 checksumsUrl 明确存在但在网络波动时拉不到，下面标记为未校验或提示
          }
        }

        const res = await fetchWithSafeRedirects(state.assetUrl, {
          headers: {
            Accept: 'application/octet-stream',
            'User-Agent': `ChatBotLink/${currentVer}`,
          },
          signal: controller.signal,
        }, fetchImpl);

        if (!res.ok) {
          throw new Error(`下载安装包失败（HTTP ${res.status}）`);
        }

        const contentLen = Number(res.headers?.get?.('content-length')) || state.assetSize || 0;
        let transferred = 0;
        let lastBroadcastAt = 0;

        const outStream = fs.createWriteStream(tempPath);
        try {
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                if (!outStream.write(buf)) {
                  await new Promise((resolve) => outStream.once('drain', resolve));
                }
                transferred += buf.length;
                const now = Date.now();
                if (now - lastBroadcastAt >= 120 || (contentLen > 0 && transferred >= contentLen)) {
                  lastBroadcastAt = now;
                  const percent = contentLen > 0 ? Math.min(99, Math.round((transferred / contentLen) * 100)) : 0;
                  setState({
                    progress: { percent, transferred, total: contentLen },
                  });
                }
              }
            }
          } else {
            const arrayBuf = await res.arrayBuffer();
            const buf = Buffer.from(arrayBuf);
            outStream.write(buf);
            transferred = buf.length;
          }
          await new Promise((resolve, reject) => {
            outStream.on('error', reject);
            outStream.end(resolve);
          });
        } catch (writeErr) {
          try { outStream.destroy(); } catch { /* ignore */ }
          throw writeErr;
        }

        let checksumVerified = false;
        if (expectedSha256) {
          const actualSha256 = await computeFileSha256(tempPath);
          if (actualSha256 !== expectedSha256) {
            fs.rmSync(tempPath, { force: true });
            throw new Error('安装包 SHA-256 完整性校验失败，文件可能已损坏，请重试下载。');
          }
          checksumVerified = true;
        }

        fs.renameSync(tempPath, finalPath);

        // 清理 updatesDir 中旧版本残留安装包
        try {
          for (const ent of fs.readdirSync(targetDir)) {
            if (ent !== safeName && /\.(exe|download)$/i.test(ent)) {
              fs.rmSync(path.join(targetDir, ent), { force: true });
            }
          }
        } catch {
          // 忽略旧缓存清理异常
        }

        const totalBytes = Math.max(contentLen, transferred);
        const snap = setState({
          status: 'downloaded',
          downloadedPath: finalPath,
          checksumVerified,
          progress: { percent: 100, transferred: totalBytes, total: totalBytes },
          error: '',
        });
        return { ok: true, filePath: finalPath, checksumVerified, state: snap };
      } catch (e) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
        const msg = e?.name === 'AbortError'
          ? '已取消更新下载。'
          : (e?.message || '下载更新失败，请重试或前往 GitHub Release 页面手动下载。');
        const snap = setState({
          status: 'available',
          error: msg,
          progress: { percent: 0, transferred: 0, total: state.assetSize || 0 },
        });
        return { ok: false, error: msg, state: snap };
      } finally {
        clearTimeout(timer);
        downloadAbortController = null;
        downloadInFlight = null;
      }
    })();

    return downloadInFlight;
  }

  function cancelDownload() {
    if (downloadAbortController) {
      downloadAbortController.abort();
      return { ok: true };
    }
    return { ok: false };
  }

  async function installUpdate() {
    if (state.status !== 'downloaded' || !state.downloadedPath || !fs.existsSync(state.downloadedPath)) {
      return {
        ok: false,
        code: 'NOT_DOWNLOADED',
        error: '尚未下载完成安装包，请先下载更新。',
        state: getSnapshot(),
      };
    }

    // 确认安装包路径位于 updatesDir 内
    const resolvedDir = path.resolve(updatesDir);
    const resolvedFile = path.resolve(state.downloadedPath);
    const rel = path.relative(resolvedDir, resolvedFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, code: 'INVALID_INSTALLER_PATH', error: '安装包路径异常，已拒绝执行。', state: getSnapshot() };
    }

    try {
      const launcher = launchInstallerImpl || ((installerPath) => {
        const child = spawn(installerPath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
      });

      if (typeof onBeforeInstallQuit === 'function') {
        const canProceed = await onBeforeInstallQuit(resolvedFile);
        if (canProceed === false) {
          return { ok: false, canceled: true, state: getSnapshot() };
        }
      }

      launcher(resolvedFile);
      if (typeof onAfterInstallLaunched === 'function') {
        onAfterInstallLaunched(resolvedFile);
      }
      return { ok: true, filePath: resolvedFile, state: getSnapshot() };
    } catch (e) {
      const msg = e?.message || '启动安装程序失败，请前往缓存目录手动运行。';
      const snap = setState({ error: msg });
      return { ok: false, error: msg, state: snap };
    }
  }

  function ignoreVersion(version) {
    const targetVer = normalizeVersion(version || state.latestVersion);
    if (!targetVer) return { ok: false, state: getSnapshot() };
    if (typeof updatePrefs === 'function') {
      updatePrefs({ ignoredUpdateVersion: targetVer });
    }
    const snap = getSnapshot();
    emitter.emit('state', snap);
    return { ok: true, state: snap };
  }

  function clearIgnoredVersion() {
    if (typeof updatePrefs === 'function') {
      updatePrefs({ ignoredUpdateVersion: '' });
    }
    const snap = getSnapshot();
    emitter.emit('state', snap);
    return { ok: true, state: snap };
  }

  function startAutoCheck() {
    stopAutoCheck();
    const shouldCheck = () => {
      const prefs = typeof getPrefs === 'function' ? (getPrefs() || {}) : {};
      return prefs.autoCheckUpdates !== false;
    };

    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (shouldCheck()) {
        void checkForUpdates({ manual: false });
      }
    }, startupDelayMs);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();

    periodicTimer = setInterval(() => {
      if (shouldCheck()) {
        void checkForUpdates({ manual: false });
      }
    }, checkIntervalMs);
    if (typeof periodicTimer.unref === 'function') periodicTimer.unref();
  }

  function stopAutoCheck() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  function checkIfStale(minIntervalMs = STALE_CHECK_MS) {
    const prefs = typeof getPrefs === 'function' ? (getPrefs() || {}) : {};
    if (prefs.autoCheckUpdates === false) return;
    if (checkInFlight || state.status === 'downloading') return;
    if (Date.now() - lastAttemptAt < minIntervalMs) return;
    void checkForUpdates({ manual: false });
  }

  return {
    on: (ev, listener) => emitter.on(ev, listener),
    off: (ev, listener) => emitter.off(ev, listener),
    getState: getSnapshot,
    checkForUpdates,
    checkIfStale,
    downloadUpdate,
    cancelDownload,
    installUpdate,
    ignoreVersion,
    clearIgnoredVersion,
    startAutoCheck,
    stopAutoCheck,
  };
}

module.exports = {
  DEFAULT_REPO,
  normalizeVersion,
  parseSemver,
  compareSemver,
  isAllowedGithubUrl,
  sanitizeAssetFilename,
  selectReleaseAssets,
  parseSha256Sums,
  buildGithubUrls,
  createUpdater,
};
