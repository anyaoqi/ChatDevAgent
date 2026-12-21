const { Tray, Menu, nativeTheme } = require('electron');
const { getBrandIcon } = require('./icon');
const { getTrayMenuIcon } = require('./tray-icons');

const STATUS_LABELS = {
  running: '运行中',
  starting: '启动中',
  restarting: '重启中',
  draining: '正在排空',
  unconfigured: '未配置',
  config_error: '配置异常',
  port_conflict: '端口被占用',
  start_failed: '启动失败',
  stopped: '已停止',
};

function createTrayManager({
  onShowMain,
  onOpenSettings,
  onStartCore,
  onStopCore,
  onRestartCore,
  onToggleLaunchAtLogin,
  onQuitSafely,
}) {
  let tray = null;
  let lastStatus = 'stopped';
  let lastMenuKey = '';
  let lastSupervisorState = null;
  let lastDesktopPrefs = null;

  function updateMenu(supervisorState, desktopPrefs, { force = false } = {}) {
    lastSupervisorState = supervisorState || lastSupervisorState;
    lastDesktopPrefs = desktopPrefs || lastDesktopPrefs;
    if (!tray) return;

    const status = supervisorState?.status || 'stopped';
    const label = STATUS_LABELS[status] || status;
    const port = supervisorState?.snapshot?.port || supervisorState?.configReadiness?.port || 17173;
    const isRunning = status === 'running';
    const isBusy = status === 'starting' || status === 'restarting' || status === 'draining';
    const hasError = ['config_error', 'port_conflict', 'start_failed'].includes(status);
    const hasProblem = hasError || status === 'unconfigured';
    const launchAtLogin = Boolean(desktopPrefs?.launchAtLogin);
    const isDark = Boolean(nativeTheme?.shouldUseDarkColors);

    const menuKey = [status, port, launchAtLogin ? 1 : 0, isDark ? 1 : 0].join('|');
    if (!force && menuKey === lastMenuKey) return;
    lastMenuKey = menuKey;

    if (status !== lastStatus) {
      lastStatus = status;
      try {
        tray.setImage(getBrandIcon(status));
      } catch {
        // 忽略图标更新异常
      }
    }

    const statusIconName = isBusy
      ? 'status-busy'
      : isRunning
        ? 'status-running'
        : hasError
          ? 'status-error'
          : 'status-stopped';

    tray.setToolTip(`鹊桥（ChatBotLink）· 本地服务：${label}${isRunning ? ` (:${port})` : ''}`);

    const template = [
      {
        label: `本地服务：${label}${isRunning ? ` (:${port})` : ''}`,
        icon: getTrayMenuIcon(statusIconName, isDark),
        enabled: false,
      },
      { type: 'separator' },
      {
        label: '打开主界面',
        icon: getTrayMenuIcon('window', isDark),
        click: () => onShowMain('overview'),
      },
      {
        label: hasProblem ? '查看异常与设置' : '系统设置',
        icon: getTrayMenuIcon('settings', isDark),
        click: () => onOpenSettings(),
      },
      { type: 'separator' },
      ...(isRunning
        ? [
            {
              label: '重启本地服务',
              icon: getTrayMenuIcon('restart', isDark),
              enabled: !isBusy,
              click: () => onRestartCore?.(),
            },
            {
              label: '停止本地服务',
              icon: getTrayMenuIcon('stop', isDark),
              enabled: !isBusy,
              click: () => onStopCore(),
            },
          ]
        : [
            {
              label: '启动本地服务',
              icon: getTrayMenuIcon('start', isDark),
              enabled: !isBusy,
              click: () => onStartCore(),
            },
          ]),
      {
        label: '登录时自动启动',
        icon: getTrayMenuIcon(launchAtLogin ? 'checkbox-on' : 'checkbox-off', isDark),
        click: () => onToggleLaunchAtLogin(!launchAtLogin),
      },
      { type: 'separator' },
      {
        label: '退出 ChatBotLink',
        icon: getTrayMenuIcon('quit', isDark),
        click: () => onQuitSafely(),
      },
    ];

    tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  const handleThemeUpdated = () => {
    if (tray && lastSupervisorState) {
      updateMenu(lastSupervisorState, lastDesktopPrefs);
    }
  };

  function init(initialState, initialPrefs) {
    if (tray) return tray;
    tray = new Tray(getBrandIcon(initialState?.status || 'stopped'));
    tray.on('click', () => onShowMain(''));
    tray.on('double-click', () => onShowMain(''));
    nativeTheme.on('updated', handleThemeUpdated);
    updateMenu(initialState, initialPrefs, { force: true });
    return tray;
  }

  function destroy() {
    nativeTheme.off('updated', handleThemeUpdated);
    lastMenuKey = '';
    if (tray) {
      tray.destroy();
      tray = null;
    }
  }

  return {
    init,
    updateMenu,
    destroy,
  };
}

module.exports = { createTrayManager, STATUS_LABELS };
