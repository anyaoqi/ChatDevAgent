const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { requireCore } = require('./runtime-paths');
const {
  buildHomePaths,
  ensureHomeLayout,
  loadEffectiveEnvMap,
  readDesktopPrefs,
  atomicWriteFile,
} = requireCore('src/configuration');
const { testOaCredentials } = require('./tool-discovery');

const INSTALLABLE_CHANNELS = new Set(['dingtalk', 'feishu', 'wecom', 'wechat']);
const ALL_CHANNEL_IDS = ['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat'];
const WECHAT_DEFAULT_BASE = 'https://ilinkai.weixin.qq.com';

function readRawEnv(homeDir) {
  return loadEffectiveEnvMap(homeDir).env;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveWechatAuthPath(homeDir, rawEnv = {}) {
  const defaultPath = path.join(buildHomePaths(homeDir).dataDir, 'wechat-auth.json');
  const custom = String(rawEnv.WECHAT_AUTH_FILE || '').trim();
  if (!custom || /^(?:\\\\|\/\/)/.test(custom)) return defaultPath;
  const homeRoot = path.resolve(homeDir);
  const resolved = path.isAbsolute(custom) ? path.resolve(custom) : path.resolve(homeRoot, custom);
  const rel = path.relative(homeRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return defaultPath;
  }
  return resolved;
}

function isDirectoryWritable(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    const probe = path.join(dirPath, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function copyChannelPluginFiles(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyChannelPluginFiles(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

function resolveEffectiveChannelDir(repoRoot, homeDir, id) {
  const overrideDir = homeDir ? path.join(homeDir, 'plugins', 'channels', id) : '';
  if (overrideDir && fs.existsSync(path.join(overrideDir, 'index.js'))) {
    return overrideDir;
  }
  return path.join(repoRoot, 'channels', id);
}

/**
 * 探测全部通道插件的 SDK 依赖安装情况、本地状态缓存与实机验收状态
 */
function inspectChannelPlugins(repoRoot, homeDir) {
  const rawEnv = readRawEnv(homeDir);
  const prefs = readDesktopPrefs(homeDir);
  const paths = buildHomePaths(homeDir);
  const verifiedMap = prefs.verifiedPlatforms || {};

  const out = {};
  for (const id of ALL_CHANNEL_IDS) {
    const dir = resolveEffectiveChannelDir(repoRoot, homeDir, id);
    const pkgPath = path.join(dir, 'package.json');
    const pkg = readJsonSafe(pkgPath);
    const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
    const needsSdk = deps.length > 0;
    const sdkInstalled = !needsSdk || deps.every((dep) => fs.existsSync(path.join(dir, 'node_modules', dep)));

    let extra = {};
    if (id === 'dingtalk') {
      const cache = readJsonSafe(path.join(paths.dataDir, 'dingtalk-webhooks.json')) || {};
      const now = Date.now();
      const webhooks = Object.entries(cache).map(([chatId, rec]) => ({
        chatId,
        valid: Boolean(rec?.url && now < Number(rec.expiredTime || 0)),
        expired: Boolean(rec?.url && now >= Number(rec.expiredTime || 0)),
        expiresAt: Number(rec?.expiredTime || 0) || null,
      }));
      extra = {
        sessionWebhooks: webhooks,
        expiredCount: webhooks.filter((w) => w.expired).length,
      };
    } else if (id === 'wechat') {
      const authFile = resolveWechatAuthPath(homeDir, rawEnv);
      const auth = readJsonSafe(authFile);
      extra = {
        authFile,
        loggedIn: Boolean(auth && auth.botToken),
        botId: auth?.botId || '',
        savedAt: auth?.savedAt || '',
      };
    }

    const ver = verifiedMap[id] || { verified: false, verifiedAt: '', note: '' };
    out[id] = {
      id,
      dir,
      needsSdk,
      sdkPackages: deps,
      sdkInstalled,
      verified: Boolean(ver.verified),
      verifiedAt: ver.verifiedAt || '',
      verifiedNote: ver.note || '',
      ...extra,
    };
  }

  return out;
}

/**
 * 在白名单通道目录中安装独立 SDK 依赖（等同 node core/cli.js install <channel>）
 * 当安装目录只读时，自动将通道插件释放到 %LOCALAPPDATA%\ChatDevAgent\plugins\channels\<id> 再安装。
 */
function installChannelSdk(repoRoot, channelId, homeDir = '') {
  const id = String(channelId || '').trim();
  if (!INSTALLABLE_CHANNELS.has(id)) {
    return Promise.resolve({ ok: false, error: `不支持安装未知或零依赖通道：${id}` });
  }
  const sourceDir = path.join(repoRoot, 'channels', id);
  if (!fs.existsSync(path.join(sourceDir, 'package.json'))) {
    return Promise.resolve({ ok: false, error: `未找到 channels/${id}/package.json` });
  }

  let dir = resolveEffectiveChannelDir(repoRoot, homeDir, id);
  let installedToUserData = dir !== sourceDir;
  if (!isDirectoryWritable(dir)) {
    if (!homeDir) {
      return Promise.resolve({ ok: false, error: `通道目录不可写：${dir}` });
    }
    const userOverrideDir = path.join(homeDir, 'plugins', 'channels', id);
    copyChannelPluginFiles(sourceDir, userOverrideDir);
    dir = userOverrideDir;
    installedToUserData = true;
  }

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : 'npm';
    const args = isWin
      ? ['/c', 'npm', 'install', '--omit=dev', '--no-audit', '--no-fund']
      : ['install', '--omit=dev', '--no-audit', '--no-fund'];

    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(cmd, args, {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (process.platform === 'win32' && child.pid) {
        try {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
        } catch { /* 忽略 */ }
      }
      try { child.kill(); } catch { /* 忽略 */ }
      resolve({ ok: false, channelId: id, error: '安装依赖超时（120 秒），请检查网络或镜像源。', stdout, stderr });
    }, 120000);

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, channelId: id, error: `无法运行 npm：${err.message}`, stdout, stderr });
    });

    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const pkg = readJsonSafe(path.join(dir, 'package.json'));
      const deps = Object.keys(pkg?.dependencies || {});
      const installed = deps.every((dep) => fs.existsSync(path.join(dir, 'node_modules', dep)));
      resolve({
        ok: code === 0 && installed,
        channelId: id,
        installDir: dir,
        installedToUserData,
        sdkInstalled: installed,
        stdout: stdout.slice(-1200),
        stderr: stderr.slice(-800),
        error: code === 0 && installed ? null : ((stderr || stdout).trim().slice(-300) || `npm 退出码 ${code}`),
      });
    });
  });
}

/**
 * 统一只读平台鉴权/配置检查（绝不向群发送消息）
 */
async function testChannelAuth(homeDir, repoRoot, channelId, overrides = {}) {
  const id = String(channelId || '').trim();
  const rawEnv = readRawEnv(homeDir);

  if (id === 'weaver-oa') {
    return testOaCredentials(homeDir, overrides);
  }

  if (id === 'dingtalk') {
    const clientId = String(overrides.clientId ?? rawEnv.DINGTALK_CLIENT_ID ?? '').trim();
    const clientSecret = String(overrides.clientSecret ?? rawEnv.DINGTALK_CLIENT_SECRET ?? '').trim();
    if (!clientId || !clientSecret) {
      return { ok: false, code: 'MISSING_FIELDS', error: '缺少必填项：DINGTALK_CLIENT_ID、DINGTALK_CLIENT_SECRET' };
    }
    const started = Date.now();
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 7000);
    try {
      const res = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!data?.accessToken) {
        return {
          ok: false,
          elapsedMs: Date.now() - started,
          error: `钉钉鉴权失败（HTTP ${res.status}）：${data?.message || data?.code || JSON.stringify(data).slice(0, 160)}`,
        };
      }
      return {
        ok: true,
        elapsedMs: Date.now() - started,
        tokenTail: String(data.accessToken).slice(-4),
        expiresIn: Number(data.expireIn || 7200),
      };
    } catch (e) {
      return {
        ok: false,
        elapsedMs: Date.now() - started,
        error: e.name === 'AbortError' ? '连接钉钉鉴权接口超时（7 秒）' : `钉钉鉴权网络异常：${e.message}`,
      };
    } finally {
      clearTimeout(t);
    }
  }

  if (id === 'feishu') {
    const appId = String(overrides.appId ?? rawEnv.FEISHU_APP_ID ?? '').trim();
    const appSecret = String(overrides.appSecret ?? rawEnv.FEISHU_APP_SECRET ?? '').trim();
    if (!appId || !appSecret) {
      return { ok: false, code: 'MISSING_FIELDS', error: '缺少必填项：FEISHU_APP_ID、FEISHU_APP_SECRET' };
    }
    const started = Date.now();
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 7000);
    try {
      const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (data?.code !== 0 || !data?.tenant_access_token) {
        return {
          ok: false,
          elapsedMs: Date.now() - started,
          error: `飞书鉴权失败（code=${data?.code ?? res.status}）：${data?.msg || JSON.stringify(data).slice(0, 160)}`,
        };
      }
      return {
        ok: true,
        elapsedMs: Date.now() - started,
        tokenTail: String(data.tenant_access_token).slice(-4),
        expiresIn: Number(data.expire || 7200),
        note: 'Tenant Access Token 验证通过；仍需在飞书后台确认已启用长连接模式并订阅 im.message.receive_v1 事件。',
      };
    } catch (e) {
      return {
        ok: false,
        elapsedMs: Date.now() - started,
        error: e.name === 'AbortError' ? '连接飞书鉴权接口超时（7 秒）' : `飞书鉴权网络异常：${e.message}`,
      };
    } finally {
      clearTimeout(t);
    }
  }

  if (id === 'wecom') {
    const botId = String(overrides.botId ?? rawEnv.WECOM_BOT_ID ?? '').trim();
    const secret = String(overrides.secret ?? rawEnv.WECOM_BOT_SECRET ?? '').trim();
    const plugins = inspectChannelPlugins(repoRoot, homeDir);
    if (!botId || !secret) {
      return { ok: false, code: 'MISSING_FIELDS', error: '缺少必填项：WECOM_BOT_ID、WECOM_BOT_SECRET' };
    }
    if (!plugins.wecom?.sdkInstalled) {
      return { ok: false, code: 'SDK_NOT_INSTALLED', error: '尚未安装 @wecom/aibot-node-sdk，请先点击「一键安装 SDK 依赖」' };
    }
    return {
      ok: true,
      elapsedMs: 0,
      note: '企微 Bot ID / Secret 与 SDK 均已就绪；启动核心并启用 wecom 通道后将自动建立 WebSocket 长连接并回报认证状态。',
    };
  }

  if (id === 'wechat') {
    const authFile = resolveWechatAuthPath(homeDir, rawEnv);
    const auth = readJsonSafe(authFile);
    if (!auth || !auth.botToken) {
      return { ok: false, code: 'NOT_LOGGED_IN', error: '尚未扫码登录微信 iLink，请点击「获取登录二维码」扫码登录' };
    }
    return {
      ok: true,
      elapsedMs: 0,
      note: `微信凭证已就绪（Bot ID: ${auth.botId || '未知'}，登录时间: ${auth.savedAt || '未知'}）`,
    };
  }

  return { ok: false, error: `未知通道：${id}` };
}

/**
 * 使用已内置的 qrcode-terminal QR 矩阵算法生成标准二维布尔矩阵，供前端绘制清晰 SVG 二维码（零额外依赖）
 */
function buildQrMatrix(repoRoot, text, homeDir = '') {
  try {
    const channelDir = resolveEffectiveChannelDir(repoRoot, homeDir, 'wechat');
    const qrVendorDir = path.join(channelDir, 'node_modules', 'qrcode-terminal', 'vendor', 'QRCode');
    const QRCode = require(qrVendorDir);
    const QRErrorCorrectLevel = require(path.join(qrVendorDir, 'QRErrorCorrectLevel'));
    const qr = new QRCode(-1, QRErrorCorrectLevel.L);
    qr.addData(String(text));
    qr.make();
    const size = qr.getModuleCount();
    const modules = [];
    for (let r = 0; r < size; r++) {
      const row = [];
      for (let c = 0; c < size; c++) {
        row.push(Boolean(qr.isDark(r, c)));
      }
      modules.push(row);
    }
    return { size, modules };
  } catch {
    return null;
  }
}

async function requestWechatQr(repoRoot, homeDir) {
  const rawEnv = readRawEnv(homeDir);
  const baseUrl = String(rawEnv.WECHAT_BASE_URL || WECHAT_DEFAULT_BASE).trim().replace(/\/+$/, '');
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 8000);
  try {
    const res = await fetch(`${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, { signal: ac.signal });
    const data = await res.json().catch(() => ({}));
    const qrcode = String(data?.qrcode || '').trim();
    const qrContent = String(data?.qrcode_img_content || data?.qrcode_url || '').trim();
    if (!qrcode || !qrContent) {
      return { ok: false, error: `获取微信二维码失败：${JSON.stringify(data).slice(0, 180)}` };
    }
    const matrix = buildQrMatrix(repoRoot, qrContent, homeDir);
    return { ok: true, qrcode, qrContent, baseUrl, matrix };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? '申请微信二维码超时' : `请求微信二维码失败：${e.message}` };
  } finally {
    clearTimeout(t);
  }
}

async function pollWechatQr(homeDir, qrcode) {
  const rawEnv = readRawEnv(homeDir);
  const baseUrl = String(rawEnv.WECHAT_BASE_URL || WECHAT_DEFAULT_BASE).trim().replace(/\/+$/, '');
  const code = String(qrcode || '').trim();
  if (!code) return { ok: false, error: '缺少 qrcode 标识' };

  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 6000);
  try {
    const res = await fetch(
      `${baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(code)}`,
      { headers: { 'iLink-App-ClientVersion': '1' }, signal: ac.signal },
    );
    const data = await res.json().catch(() => ({}));
    const status = String(data?.status || 'wait');

    if (status === 'confirmed' && data.bot_token) {
      ensureHomeLayout(homeDir);
      const authFile = resolveWechatAuthPath(homeDir, rawEnv);
      const auth = {
        botToken: data.bot_token,
        botId: data.ilink_bot_id || '',
        userId: data.ilink_user_id || '',
        baseUrl: String(data.baseurl || baseUrl).replace(/\/+$/, ''),
        savedAt: new Date().toISOString(),
      };
      atomicWriteFile(authFile, JSON.stringify(auth, null, 2) + '\n');
      return { ok: true, status: 'confirmed', botId: auth.botId, authFile };
    }

    return { ok: true, status };
  } catch (e) {
    return { ok: false, status: 'error', error: e.message };
  } finally {
    clearTimeout(t);
  }
}

module.exports = {
  resolveWechatAuthPath,
  inspectChannelPlugins,
  installChannelSdk,
  testChannelAuth,
  buildQrMatrix,
  requestWechatQr,
  pollWechatQr,
};
