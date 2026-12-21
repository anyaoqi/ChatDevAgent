const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, dialog, nativeTheme, net } = require('electron');
const {
  resolveRuntimeRoot,
  getCoreDir,
  getCoreEntry,
  requireCore,
} = require('./runtime-paths');
const {
  resolveHomeContext,
  readDesktopPrefs,
  writeDesktopPrefs,
  ensureUpgradeBackup,
} = requireCore('src/configuration');
const { CoreSupervisor } = require('./core-supervisor');
const { createTrayManager } = require('./tray');
const { createWindowManager } = require('./window');
const { createIpcHandlers } = require('./ipc-handlers');
const { createUpdater } = require('./updater');

const REPO_ROOT = resolveRuntimeRoot();
const CORE_DIR = getCoreDir();
const CORE_ENTRY = getCoreEntry();
const PRELOAD_PATH = path.resolve(__dirname, '..', 'preload', 'index.js');
const RENDERER_INDEX = path.resolve(__dirname, '..', 'dist', 'renderer', 'index.html');
const DEV_SERVER_URL = app.isPackaged ? '' : String(process.env.CHATDEV_RENDERER_URL || '').trim();

const homeCtx = resolveHomeContext({
  argv: process.argv.slice(1),
  desktop: true,
  coreDir: CORE_DIR,
  repoRoot: REPO_ROOT,
});

// 按数据目录隔离 Electron userData 与单实例锁，避免不同数据目录互相冲突，也防止同一数据目录双开写入
// APP_USER_MODEL_ID 与 userData 目录名沿用旧标识以保障覆盖升级与既有本机配置平滑兼容
const APP_USER_MODEL_ID = 'com.chatdevagent.desktop';
const homeHash = crypto.createHash('sha1').update(homeCtx.homeDir.toLowerCase()).digest('hex').slice(0, 10);
app.setName('ChatBotLink');
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
app.setPath('userData', path.join(app.getPath('appData'), `ChatDevAgent-Shell-${homeHash}`));

const gotSingleInstanceLock = app.requestSingleInstanceLock({ homeDir: homeCtx.homeDir });
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

let isQuitting = false;
let finalQuitReady = false;
let windowManager = null;
let trayManager = null;
let supervisor = null;
let updater = null;

function formatWindowsCliArg(val) {
  const s = String(val || '');
  if (!s) return '""';
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

function applyLoginItemSetting(launchAtLogin) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  if (!app.isPackaged) return;
  try {
    const homeArg = process.platform === 'win32' ? formatWindowsCliArg(homeCtx.homeDir) : homeCtx.homeDir;
    app.setLoginItemSettings({
      openAtLogin: Boolean(launchAtLogin),
      args: ['--home', homeArg],
    });
  } catch {
    // 权限受限时静默忽略
  }
}

async function showDesktopDialog(opts) {
  const parent = windowManager?.getWindow?.();
  if (parent && !parent.isDestroyed()) {
    return dialog.showMessageBox(parent, opts);
  }
  return dialog.showMessageBox(opts);
}

async function stopCoreForShutdown(reasonPrefix = 'app_quit') {
  if (supervisor && ['running', 'starting', 'draining', 'restarting'].includes(supervisor.status)) {
    const snap = supervisor.snapshot;
    const activeCount = (snap?.queue?.runningCount || 0) + (snap?.queue?.pendingCount || 0);
    if (activeCount > 0) {
      const choice = await showDesktopDialog({
        type: 'warning',
        title: reasonPrefix === 'update_install' ? '确认停止服务并安装更新' : '确认安全退出',
        message: `当前仍有 ${activeCount} 项运行中或排队中的处理任务。`,
        detail: reasonPrefix === 'update_install'
          ? '选择「等待排空并安装」将暂停接收新消息并等待当前任务结束，再启动新版安装程序；选择「取消」将稍后更新。'
          : '选择「等待排空并退出」将暂停接收新消息并等待当前任务结束；选择「取消」将保持后台运行。',
        buttons: [reasonPrefix === 'update_install' ? '等待排空并安装' : '等待排空并退出', '取消'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response !== 0) {
        return false;
      }
    }
    const stopRes = await supervisor.stop({ reason: reasonPrefix, timeoutMs: 10000, force: false });
    if (!stopRes.ok) {
      const choice = await showDesktopDialog({
        type: 'warning',
        title: '核心服务仍在排空',
        message: stopRes.error || '核心进程尚未在超时时间内退出。',
        buttons: ['继续等待', '强制结束受管核心并继续', '取消'],
        defaultId: 0,
        cancelId: 2,
      });
      if (choice.response === 2) {
        return false;
      }
      if (choice.response === 0) {
        const secondStop = await supervisor.stop({ reason: `${reasonPrefix}_wait`, timeoutMs: 20000, force: false });
        if (!secondStop.ok) {
          const finalChoice = await showDesktopDialog({
            type: 'warning',
            title: '核心服务仍未完成退出',
            message: secondStop.error || '二次等待排空仍未完成，是否强制结束受管核心进程？',
            buttons: ['强制结束并继续', '取消'],
            defaultId: 0,
            cancelId: 1,
          });
          if (finalChoice.response !== 0) {
            return false;
          }
          await supervisor.stop({ reason: `${reasonPrefix}_force`, timeoutMs: 2000, force: true });
        }
      } else {
        await supervisor.stop({ reason: `${reasonPrefix}_force`, timeoutMs: 2000, force: true });
      }
    }
  }
  return true;
}

async function quitSafely() {
  if (isQuitting) return;
  isQuitting = true;

  const stopped = await stopCoreForShutdown('app_quit');
  if (!stopped) {
    isQuitting = false;
    return;
  }

  finalQuitReady = true;
  if (updater) updater.stopAutoCheck();
  if (trayManager) trayManager.destroy();
  app.quit();
}

app.on('second-instance', () => {
  if (windowManager) {
    windowManager.show('overview');
  }
});

app.on('window-all-closed', () => {
  // 托盘常驻模式：不因主窗口关闭而退出主进程，保留托盘与受管核心
  if (isQuitting) {
    app.quit();
  }
});

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
});

app.on('before-quit', (event) => {
  if (finalQuitReady) return;
  isQuitting = true;
  if (supervisor && ['running', 'starting', 'draining', 'restarting'].includes(supervisor.status)) {
    event.preventDefault();
    void (async () => {
      try {
        await supervisor.stop({ reason: 'before_quit', timeoutMs: 8000, force: true });
      } catch { /* 忽略 */ }
      finalQuitReady = true;
      if (trayManager) trayManager.destroy();
      app.quit();
    })();
  } else if (trayManager) {
    trayManager.destroy();
  }
});

app.whenReady().then(async () => {
  ensureUpgradeBackup(homeCtx.homeDir, app.getVersion());
  const initialPrefs = readDesktopPrefs(homeCtx.homeDir);
  let currentPrefs = initialPrefs;
  nativeTheme.themeSource = initialPrefs.theme;
  let loginEnabled = Boolean(initialPrefs.launchAtLogin);
  applyLoginItemSetting(loginEnabled);

  supervisor = new CoreSupervisor({
    homeDir: homeCtx.homeDir,
    coreEntry: CORE_ENTRY,
    repoRoot: REPO_ROOT,
  });

  windowManager = createWindowManager({
    preloadPath: PRELOAD_PATH,
    rendererIndexHtml: RENDERER_INDEX,
    devServerUrl: DEV_SERVER_URL,
    appUserModelId: APP_USER_MODEL_ID,
    getDesktopPrefs: () => currentPrefs,
    saveWindowBounds: (bounds) => {
      currentPrefs = writeDesktopPrefs(homeCtx.homeDir, { windowBounds: bounds });
      return currentPrefs;
    },
    isQuitting: () => isQuitting,
    onQuitRequested: () => { void quitSafely(); },
  });

  trayManager = createTrayManager({
    onShowMain: (route) => windowManager.show(route),
    onOpenSettings: () => windowManager.show('settings'),
    onStartCore: () => { void supervisor.start(); },
    onStopCore: () => { void supervisor.stop({ reason: 'tray_stop' }); },
    onRestartCore: () => { void supervisor.restart({ reason: 'tray_restart' }); },
    onToggleLaunchAtLogin: (enabled) => {
      const next = writeDesktopPrefs(homeCtx.homeDir, { launchAtLogin: enabled });
      currentPrefs = next;
      loginEnabled = next.launchAtLogin;
      applyLoginItemSetting(next.launchAtLogin);
      trayManager.updateMenu(supervisor.getState(), next);
      windowManager.broadcast('desktop:prefsChanged', next);
    },
    onQuitSafely: () => { void quitSafely(); },
  });

  updater = createUpdater({
    currentVersion: app.getVersion(),
    updatesDir: path.join(app.getPath('userData'), 'updates'),
    isPackaged: app.isPackaged,
    fetchImpl: (url, opts) => net.fetch(url, opts),
    getPrefs: () => currentPrefs,
    updatePrefs: (patch) => {
      const next = writeDesktopPrefs(homeCtx.homeDir, patch);
      currentPrefs = next;
      windowManager?.broadcast?.('desktop:prefsChanged', next);
      return next;
    },
    onBeforeInstallQuit: async () => {
      if (isQuitting) return false;
      isQuitting = true;
      const stopped = await stopCoreForShutdown('update_install');
      if (!stopped) {
        isQuitting = false;
        return false;
      }
      return true;
    },
    onAfterInstallLaunched: () => {
      finalQuitReady = true;
      updater?.stopAutoCheck();
      if (trayManager) trayManager.destroy();
      app.quit();
    },
  });

  createIpcHandlers({
    homeCtx,
    supervisor,
    windowManager,
    updater,
    rendererIndexHtml: RENDERER_INDEX,
    devServerUrl: DEV_SERVER_URL,
    onPrefsChanged: (nextPrefs) => {
      currentPrefs = nextPrefs;
      nativeTheme.themeSource = nextPrefs.theme;
      if (loginEnabled !== nextPrefs.launchAtLogin) {
        loginEnabled = nextPrefs.launchAtLogin;
        applyLoginItemSetting(loginEnabled);
      }
      trayManager.updateMenu(supervisor.getState(), nextPrefs);
      windowManager.broadcast('desktop:prefsChanged', nextPrefs);
      if (updater) {
        windowManager.broadcast('desktop:updateState', updater.getState());
      }
    },
    onQuitSafely: quitSafely,
  });

  updater.on('state', (nextUpdateState) => {
    windowManager.broadcast('desktop:updateState', nextUpdateState);
  });
  updater.startAutoCheck();

  app.on('browser-window-focus', () => {
    updater?.checkIfStale?.();
  });

  supervisor.on('state', (state) => {
    trayManager.updateMenu(state, currentPrefs);
    windowManager.broadcast('desktop:runtimeState', state);
  });

  supervisor.on('verifyCapture', (capture) => {
    windowManager.broadcast('desktop:verifyCapture', capture);
  });

  trayManager.init(supervisor.getState(), initialPrefs);

  // 确保即使没有配置、配置报错或端口被占，主窗口也能正常打开并进入设置
  if (!DEV_SERVER_URL && !fs.existsSync(RENDERER_INDEX)) {
    console.error(`[Desktop] 未找到前端构建产物：${RENDERER_INDEX}，请先运行 npm run build:renderer`);
  }
  windowManager.show();

  if (initialPrefs.autoStartCore) {
    void supervisor.start();
  } else {
    supervisor.evaluateConfig();
    trayManager.updateMenu(supervisor.getState(), initialPrefs);
  }
});
