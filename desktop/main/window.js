const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { resolveVisibleWindowBounds } = require('./window-bounds');

function isTrustedRendererUrl(targetUrl, { rendererIndexHtml = '', devServerUrl = '' } = {}) {
  let parsed;
  try {
    parsed = new URL(String(targetUrl || '').trim());
  } catch {
    return false;
  }

  if (devServerUrl) {
    try {
      const devParsed = new URL(String(devServerUrl).trim());
      return parsed.origin === devParsed.origin;
    } catch {
      return false;
    }
  }

  if (parsed.protocol === 'file:' && rendererIndexHtml) {
    try {
      const targetPath = path.resolve(fileURLToPath(parsed));
      const expectedPath = path.resolve(String(rendererIndexHtml));
      if (process.platform === 'win32') {
        return targetPath.toLowerCase() === expectedPath.toLowerCase();
      }
      return targetPath === expectedPath;
    } catch {
      return false;
    }
  }

  return false;
}

function resolveVersionedIconPath(icoPath, cacheDir) {
  if (!icoPath || !fs.existsSync(icoPath)) return '';
  if (!cacheDir) return icoPath;
  try {
    const buf = fs.readFileSync(icoPath);
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 8);
    fs.mkdirSync(cacheDir, { recursive: true });
    const fileName = `brand-icon-${hash}.ico`;
    const target = path.join(cacheDir, fileName);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, buf);
      for (const entry of fs.readdirSync(cacheDir)) {
        if (entry !== fileName && /^brand-icon-[a-f0-9]+\.ico$/i.test(entry)) {
          try {
            fs.unlinkSync(path.join(cacheDir, entry));
          } catch {
            // 旧缓存图标可能仍被系统句柄短暂占用，下次启动再清理
          }
        }
      }
    }
    return target;
  } catch {
    return icoPath;
  }
}

const TITLEBAR_OVERLAY_HEIGHT = 47;

function getWindowChromeColors(isDark, dimmed = false) {
  if (isDark) {
    return dimmed
      ? { bg: '#0E0F11', titleBarBg: '#0D0F12', symbolColor: '#54575F' }
      : { bg: '#0E0F11', titleBarBg: '#111316', symbolColor: '#A4AAB6' };
  }
  return dimmed
    ? { bg: '#F2F2EE', titleBarBg: '#757574', symbolColor: '#2C2E32' }
    : { bg: '#F2F2EE', titleBarBg: '#E8E8E2', symbolColor: '#505359' };
}

function createWindowManager({
  preloadPath,
  rendererIndexHtml,
  devServerUrl = '',
  appUserModelId = 'com.chatdevagent.desktop',
  getDesktopPrefs,
  saveWindowBounds,
  isQuitting,
  onQuitRequested,
}) {
  const { app, BrowserWindow, screen, nativeTheme } = require('electron');
  const { getBrandIcon } = require('./icon');
  let win = null;
  let readyToShow = false;
  let overlayDimmed = false;

  const resolveIsDark = () => {
    const prefs = typeof getDesktopPrefs === 'function' ? getDesktopPrefs() : null;
    if (prefs?.theme === 'dark') return true;
    if (prefs?.theme === 'light') return false;
    return Boolean(nativeTheme.shouldUseDarkColors);
  };

  const applyWindowChrome = (isDark = resolveIsDark()) => {
    if (!win || win.isDestroyed()) return;
    const nextChrome = getWindowChromeColors(isDark, overlayDimmed);
    win.setBackgroundColor(nextChrome.bg);
    if (process.platform === 'win32' && typeof win.setTitleBarOverlay === 'function') {
      try {
        win.setTitleBarOverlay({
          color: nextChrome.titleBarBg,
          symbolColor: nextChrome.symbolColor,
          height: TITLEBAR_OVERLAY_HEIGHT,
        });
      } catch {
        // 忽略旧环境不支持动态更新覆盖标题栏的情况
      }
    }
  };

  function createWindow() {
    if (win && !win.isDestroyed()) return win;

    const prefs = getDesktopPrefs();
    const safeBounds = resolveVisibleWindowBounds(prefs?.windowBounds, screen.getAllDisplays());
    const isDark = prefs.theme === 'dark' || (prefs.theme === 'system' && nativeTheme.shouldUseDarkColors);
    overlayDimmed = false;
    const chrome = getWindowChromeColors(isDark, overlayDimmed);
    readyToShow = false;

    const isPackaged = Boolean(app?.isPackaged);
    const rawIcoPath = path.resolve(__dirname, '..', 'build', 'icon.ico');
    const devIcoPath = process.platform === 'win32' && !isPackaged && fs.existsSync(rawIcoPath)
      ? resolveVersionedIconPath(rawIcoPath, app.getPath('userData'))
      : '';

    win = new BrowserWindow({
      width: safeBounds.width,
      height: safeBounds.height,
      minWidth: 960,
      minHeight: 620,
      ...(Number.isFinite(safeBounds.x) && Number.isFinite(safeBounds.y) ? { x: safeBounds.x, y: safeBounds.y } : {}),
      title: '鹊桥 · ChatBotLink',
      backgroundColor: chrome.bg,
      ...(process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden',
            titleBarOverlay: {
              color: chrome.titleBarBg,
              symbolColor: chrome.symbolColor,
              height: TITLEBAR_OVERLAY_HEIGHT,
            },
          }
        : {}),
      show: false,
      autoHideMenuBar: true,
      icon: devIcoPath || getBrandIcon(),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
      },
    });

    if (process.platform === 'win32' && typeof win.setAppDetails === 'function') {
      try {
        const desktopRoot = path.resolve(__dirname, '..');
        win.setAppDetails({
          appId: appUserModelId,
          appIconPath: devIcoPath || process.execPath,
          appIconIndex: 0,
          relaunchCommand: isPackaged
            ? `"${process.execPath}"`
            : `"${process.execPath}" "${desktopRoot}"`,
          relaunchDisplayName: '鹊桥（ChatBotLink）',
        });
      } catch {
        // 忽略旧环境不支持 setAppDetails 的情况
      }
    }

    // 安全限制：禁止渲染层弹出未知新窗口、挂载 webview、请求高危权限或导航/重定向到非受信任地址
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());
    const guardRendererUrl = (event, targetUrl) => {
      if (!isTrustedRendererUrl(targetUrl, { rendererIndexHtml, devServerUrl })) {
        event.preventDefault();
      }
    };
    win.webContents.on('will-navigate', guardRendererUrl);
    win.webContents.on('will-redirect', guardRendererUrl);
    if (win.webContents.session) {
      if (typeof win.webContents.session.setPermissionRequestHandler === 'function') {
        win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      }
      if (typeof win.webContents.session.setPermissionCheckHandler === 'function') {
        win.webContents.session.setPermissionCheckHandler(() => false);
      }
    }

    const syncWindowBackground = () => {
      applyWindowChrome();
    };
    nativeTheme.on('updated', syncWindowBackground);

    const persistBounds = () => {
      if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      try {
        saveWindowBounds(win.getBounds());
      } catch (e) {
        console.error('[Desktop] 保存窗口尺寸位置失败:', e.message);
      }
    };
    let boundsTimer = null;
    const clearBoundsTimer = () => {
      if (boundsTimer) {
        clearTimeout(boundsTimer);
        boundsTimer = null;
      }
    };
    const scheduleSaveBounds = () => {
      clearBoundsTimer();
      boundsTimer = setTimeout(() => {
        boundsTimer = null;
        persistBounds();
      }, 300);
    };
    win.on('resize', scheduleSaveBounds);
    win.on('move', scheduleSaveBounds);

    win.on('close', (event) => {
      clearBoundsTimer();
      if (isQuitting()) {
        persistBounds();
        return;
      }
      const currentPrefs = getDesktopPrefs();
      if (currentPrefs.closeBehavior === 'quit') {
        event.preventDefault();
        onQuitRequested();
        return;
      }
      // 默认关窗保留托盘与受管核心；可选销毁渲染窗口释放内存
      event.preventDefault();
      persistBounds();
      if (currentPrefs.destroyWindowOnHide) {
        readyToShow = false;
        win.destroy();
        win = null;
      } else {
        win.hide();
      }
    });

    win.on('closed', () => {
      clearBoundsTimer();
      nativeTheme.off('updated', syncWindowBackground);
      overlayDimmed = false;
      readyToShow = false;
      win = null;
    });

    win.once('ready-to-show', () => {
      readyToShow = true;
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });

    if (devServerUrl) {
      win.loadURL(devServerUrl);
    } else {
      win.loadFile(rendererIndexHtml);
    }

    return win;
  }

  function show(route = '') {
    const w = createWindow();
    if (readyToShow) {
      if (w.isMinimized()) w.restore();
      if (!w.isVisible()) w.show();
      w.focus();
    }
    if (route) {
      const sendNav = () => {
        if (w && !w.isDestroyed()) {
          w.webContents.send('desktop:navigate', { route });
        }
      };
      if (w.webContents.isLoading()) {
        w.webContents.once('did-finish-load', sendNav);
      } else {
        sendNav();
      }
    }
    return w;
  }

  function broadcast(channel, payload) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }

  function getWindow() {
    return win && !win.isDestroyed() ? win : null;
  }

  function setOverlayDimmed(dimmed) {
    overlayDimmed = Boolean(dimmed);
    applyWindowChrome();
  }

  return {
    createWindow,
    show,
    broadcast,
    getWindow,
    setOverlayDimmed,
  };
}

module.exports = { createWindowManager, isTrustedRendererUrl, resolveVersionedIconPath };
