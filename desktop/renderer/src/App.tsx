import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowUp,
  Cpu,
  Ellipsis,
  FolderGit2,
  Info,
  PanelLeftClose,
  PanelLeftOpen,
  Monitor,
  Moon,
  Play,
  Power,
  Radar,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Sun,
  Users,
  X,
} from 'lucide-react';
import type {
  AppUpdateState,
  BackupManifest,
  BootstrapPayload,
  ConfigurationSnapshot,
  ConnectionView,
  DesktopPrefs,
  DiscoveredToolsResult,
  NavRoute,
  SupervisorState,
} from './types/desktop';
import { StatusPill } from './components/StatusPill';
import { Modal } from './components/Controls';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ConnectionWizard } from './components/ConnectionWizard';
import { UpdateModal } from './components/UpdateModal';
import { OverviewPage } from './pages/OverviewPage';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { ChannelsPage } from './pages/ChannelsPage';
import { activeView, platforms, PLATFORM_LABELS, toolNames, type PlatformId } from './platforms';
import { AgentsPage } from './pages/AgentsPage';
import { GroupsPage } from './pages/GroupsPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { PatrolPage } from './pages/PatrolPage';
import { SettingsPage, type SettingsTab } from './pages/SettingsPage';

type NavItemDef = { id: NavRoute; label: string; icon: typeof Activity };

const NAV_GROUPS: Array<{ title: string; items: NavItemDef[] }> = [
  {
    title: '工作台',
    items: [
      { id: 'overview', label: '总览', icon: Activity },
    ],
  },
  {
    title: '连接与通道',
    items: [
      { id: 'connections', label: '连接管理', icon: ArrowLeftRight },
      { id: 'channels', label: '平台机器人', icon: Radio },
      { id: 'agents', label: '本地助手', icon: Cpu },
    ],
  },
  {
    title: '项目与规则',
    items: [
      { id: 'groups', label: '群聊配置', icon: Users },
      { id: 'projects', label: '项目管理', icon: FolderGit2 },
    ],
  },
];

const PATROL_NAV_ITEM: NavItemDef = { id: 'patrol', label: '缺陷巡检', icon: Radar };

const SETTINGS_NAV: NavItemDef = { id: 'settings', label: '系统设置', icon: Settings };

const ALL_NAV_ITEMS: NavItemDef[] = [
  ...NAV_GROUPS.flatMap((g) => g.items),
  PATROL_NAV_ITEM,
  SETTINGS_NAV,
];

const IS_WIN_ELECTRON = typeof navigator !== 'undefined'
  && /Electron/i.test(navigator.userAgent)
  && /Windows/i.test(navigator.userAgent);

export function App() {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('sidebarCollapsed') === 'true');
  const [route, setRoute] = useState<NavRoute>('overview');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('platforms');
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [config, setConfig] = useState<ConfigurationSnapshot | null>(null);
  const [runtime, setRuntime] = useState<SupervisorState | null>(null);
  const [desktopPrefs, setDesktopPrefs] = useState<DesktopPrefs | null>(null);
  const [backups, setBackups] = useState<BackupManifest[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredToolsResult | null>(null);
  const [channelTab, setChannelTab] = useState<PlatformId>('weaver-oa');
  const [presetBot, setPresetBot] = useState('');
  const visible = useMemo(() => config && activeView(config), [config]);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardConn, setWizardConn] = useState<ConnectionView | null>(null);
  const [wizardPlatform, setWizardPlatform] = useState<PlatformId>('weaver-oa');
  const [busyAction, setBusyAction] = useState('');
  const [loadError, setLoadError] = useState('');
  const [wizardNotice, setWizardNotice] = useState('');
  const [patrolSummary, setPatrolSummary] = useState<{ total: number; active: number }>({ total: 0, active: 0 });
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [updateState, setUpdateState] = useState<AppUpdateState | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateActionBusy, setUpdateActionBusy] = useState(false);
  const [legacyFocusSeq, setLegacyFocusSeq] = useState(0);
  const [templateFocusSeq, setTemplateFocusSeq] = useState(0);
  const [policyPushFocusSeq, setPolicyPushFocusSeq] = useState(0);
  const bootstrapSeqRef = useRef(0);
  const discoverInFlightRef = useRef<Promise<void> | null>(null);
  const themeTransitioningRef = useRef(false);
  const [systemDark, setSystemDark] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false
  ));

  const resolvedDark = desktopPrefs
    ? (desktopPrefs.theme === 'dark' || (desktopPrefs.theme === 'system' && systemDark))
    : systemDark;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolvedDark ? 'dark' : 'light';
  }, [resolvedDark]);

  const handleToggleTheme = (e: MouseEvent<HTMLButtonElement>) => {
    if (themeTransitioningRef.current) return;
    const nextTheme: 'light' | 'dark' = resolvedDark ? 'light' : 'dark';
    const rect = e.currentTarget.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    type ViewTransitionDoc = Document & {
      startViewTransition?: (cb: () => void) => {
        ready: Promise<void>;
        finished: Promise<void>;
      };
    };
    const startVT = (document as ViewTransitionDoc).startViewTransition?.bind(document);

    const persistTheme = () => {
      void window.chatDevDesktop.updateDesktopPrefs({ theme: nextTheme })
        .then((next) => setDesktopPrefs(next))
        .catch(() => {});
    };

    if (!reduceMotion && typeof startVT === 'function') {
      themeTransitioningRef.current = true;
      const vt = startVT(() => {
        flushSync(() => {
          document.documentElement.dataset.theme = nextTheme;
          setDesktopPrefs((prev) => (prev ? { ...prev, theme: nextTheme } : prev));
        });
      });
      vt.ready
        .then(() => {
          persistTheme();
          document.documentElement.animate(
            {
              clipPath: [
                `circle(0px at ${x}px ${y}px)`,
                `circle(${endRadius}px at ${x}px ${y}px)`,
              ],
            },
            {
              duration: 460,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            },
          );
        })
        .catch(() => {
          persistTheme();
        });
      vt.finished
        .finally(() => {
          themeTransitioningRef.current = false;
        })
        .catch(() => {});
    } else {
      document.documentElement.dataset.theme = nextTheme;
      setDesktopPrefs((prev) => (prev ? { ...prev, theme: nextTheme } : prev));
      persistTheme();
    }
  };

  useEffect(() => {
    if (!IS_WIN_ELECTRON || typeof window.chatDevDesktop?.setOverlayDimmed !== 'function') return;
    let lastHasModal: boolean | null = null;
    const syncDimmed = () => {
      const hasModal = Boolean(document.querySelector('.modal-backdrop'));
      if (hasModal !== lastHasModal) {
        lastHasModal = hasModal;
        void window.chatDevDesktop.setOverlayDimmed?.(hasModal);
      }
    };
    syncDimmed();
    const observer = new MutationObserver(syncDimmed);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (lastHasModal) {
        void window.chatDevDesktop.setOverlayDimmed?.(false);
      }
    };
  }, []);

  const refreshDiscover = useCallback(async () => {
    if (discoverInFlightRef.current) return discoverInFlightRef.current;
    discoverInFlightRef.current = (async () => {
      try {
        const res = await window.chatDevDesktop.discoverTools();
        setDiscovered(res);
      } catch {
        // 探测异常不阻断主界面加载
      } finally {
        discoverInFlightRef.current = null;
      }
    })();
    return discoverInFlightRef.current;
  }, []);

  const refreshConfigSnapshot = useCallback(async () => {
    const seq = ++bootstrapSeqRef.current;
    try {
      const latest = await window.chatDevDesktop.readConfig();
      if (seq !== bootstrapSeqRef.current) return;
      setConfig(latest.config);
      setBackups(latest.backups);
      setRuntime(latest.runtimeState);
    } catch (e) {
      if (seq === bootstrapSeqRef.current) {
        setWizardNotice(e instanceof Error ? e.message : String(e));
      }
    }
  }, []);

  const loadBootstrap = useCallback(async ({ skipDiscover = false } = {}) => {
    const seq = ++bootstrapSeqRef.current;
    try {
      const data = await window.chatDevDesktop.getBootstrap();
      if (seq !== bootstrapSeqRef.current) return;
      setBootstrap(data);
      setConfig(data.config);
      setRuntime(data.runtimeState);
      setDesktopPrefs(data.desktopPrefs);
      setBackups(data.backups);
      setLoadError('');
      if (!skipDiscover) void refreshDiscover();
    } catch (e) {
      if (seq === bootstrapSeqRef.current) {
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    }
  }, [refreshDiscover]);

  const syncedTraceKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void loadBootstrap();
    if (typeof window.chatDevDesktop?.getUpdateState === 'function') {
      void window.chatDevDesktop.getUpdateState()
        .then((next) => { if (next) setUpdateState(next); })
        .catch(() => {});
    }
    const offRuntime = window.chatDevDesktop.onRuntimeState((next) => {
      setRuntime(next);
    });
    const offNav = window.chatDevDesktop.onNavigate(({ route: nextRoute }) => {
      setRoute(nextRoute);
    });
    const offPrefs = window.chatDevDesktop.onPrefsChanged((nextPrefs) => {
      setDesktopPrefs(nextPrefs);
    });
    const offUpdate = typeof window.chatDevDesktop?.onUpdateState === 'function'
      ? window.chatDevDesktop.onUpdateState((next) => setUpdateState(next))
      : () => {};
    return () => {
      offRuntime();
      offNav();
      offPrefs();
      offUpdate();
    };
  }, [loadBootstrap]);

  useEffect(() => {
    const events = runtime?.snapshot?.recentEvents;
    if (!Array.isArray(events) || events.length === 0) return;
    let hasNewIdentitySync = false;
    for (const ev of events) {
      if (ev.stage !== 'identity_synced') continue;
      const key = `${ev.traceId || ev.ts}:${ev.agentId || ''}`;
      if (!syncedTraceKeysRef.current.has(key)) {
        syncedTraceKeysRef.current.add(key);
        if (syncedTraceKeysRef.current.size > 200) {
          const oldest = syncedTraceKeysRef.current.values().next().value;
          if (oldest) syncedTraceKeysRef.current.delete(oldest);
        }
        hasNewIdentitySync = true;
      }
    }
    if (hasNewIdentitySync) {
      void refreshConfigSnapshot();
    }
  }, [runtime?.snapshot?.recentEvents, refreshConfigSnapshot]);

  const patrolEnabled = Boolean(config?.system?.extensions?.includes('autofix-patrol'));

  const handlePatrolSchedulesChanged = useCallback((list: Array<{ enabled?: boolean }>) => {
    const total = list.length;
    const active = list.filter((s) => s.enabled).length;
    setPatrolSummary((prev) => (prev.total === total && prev.active === active ? prev : { total, active }));
  }, []);

  useEffect(() => {
    if (!patrolEnabled) {
      setPatrolSummary((prev) => (prev.total === 0 && prev.active === 0 ? prev : { total: 0, active: 0 }));
      if (route === 'patrol') setRoute('overview');
      return;
    }
    if (typeof window.chatDevDesktop?.listPatrolSchedules !== 'function') return;
    let cancelled = false;
    void window.chatDevDesktop.listPatrolSchedules()
      .then((res) => {
        if (cancelled || !res?.ok || !Array.isArray(res.schedules)) return;
        handlePatrolSchedulesChanged(res.schedules);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [patrolEnabled, route, runtime?.status, runtime?.snapshot?.syncedAt, handlePatrolSchedulesChanged]);

  const applyNavigate = (nextRoute: NavRoute, subTab?: string) => {
    setRoute(nextRoute);
    if (nextRoute === 'channels' && subTab) setChannelTab(subTab as PlatformId);
    if (nextRoute === 'settings') {
      if (subTab === 'legacy') {
        setSettingsTab('data');
        setLegacyFocusSeq((n) => n + 1);
      } else if (subTab === 'template') {
        setSettingsTab('data');
        setTemplateFocusSeq((n) => n + 1);
      } else if (subTab === 'policy:push') {
        setSettingsTab('policy');
        setPolicyPushFocusSeq((n) => n + 1);
      } else {
        setSettingsTab((subTab || 'platforms') as SettingsTab);
      }
    }
  };

  const handleNavigate = (nextRoute: NavRoute, subTab?: string) => {
    applyNavigate(nextRoute, subTab);
  };

  const handleOpenWizard = (conn?: ConnectionView | null, defaultPlatform?: PlatformId, bot = '') => {
    if (config && !platforms(config).length) {
      setWizardNotice('请先在「系统设置 → 平台与助手」中选择至少一个聊天平台，再新建连接。');
      handleNavigate('settings', 'platforms');
      return;
    }
    const targetTool = conn?.localTarget.tool || config?.system.agentBackend || '';
    if (config && !['openbot', 'mira'].includes(targetTool)) {
      const toolLabel = toolNames[targetTool] || targetTool;
      setWizardNotice(`当前选择的「${toolLabel}」暂不支持向导自动新建，请先切换为 Mira 或 OpenBot。`);
      handleNavigate('settings', 'platforms');
      return;
    }
    setWizardNotice('');
    setPresetBot(bot);
    setWizardConn(conn || null);
    const ids = config ? platforms(config) : [];
    setWizardPlatform(defaultPlatform || (ids.includes(channelTab) ? channelTab : ids[0]) || 'weaver-oa');
    setWizardOpen(true);
    void refreshDiscover();
  };

  const handleConfigUpdated = (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => {
    setConfig(next.config);
    setBackups(next.backups);
    setRuntime(next.runtimeState);
    void refreshDiscover();
  };

  const runRuntimeAction = async (label: string, fn?: () => Promise<unknown>) => {
    setBusyAction(label);
    try {
      if (fn) {
        const res = await fn();
        const resObj = (res && typeof res === 'object')
          ? res as { ok?: boolean; error?: string; state?: { lastError?: string } }
          : null;
        if (resObj && resObj.ok === false) {
          setWizardNotice(resObj.error || resObj.state?.lastError || '服务操作未成功，请查看状态提示或日志。');
        } else {
          setWizardNotice('');
        }
      }
      await refreshConfigSnapshot();
    } catch (e) {
      setWizardNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction('');
    }
  };

  const handleStartCore = () => void runRuntimeAction('start', () => window.chatDevDesktop.startCore());
  const handleStopCore = () => void runRuntimeAction('stop', () => window.chatDevDesktop.stopCore());
  const handleRestartCore = () => runRuntimeAction('restart', () => window.chatDevDesktop.restartCore());

  const handleCheckUpdates = async (openModal = false) => {
    if (openModal) setUpdateModalOpen(true);
    if (typeof window.chatDevDesktop?.checkForUpdates !== 'function') return;
    setUpdateActionBusy(true);
    try {
      const res = await window.chatDevDesktop.checkForUpdates({ manual: true });
      if (res?.state) setUpdateState(res.state);
    } finally {
      setUpdateActionBusy(false);
    }
  };

  const handleDownloadUpdate = async () => {
    if (typeof window.chatDevDesktop?.downloadUpdate !== 'function') return;
    setUpdateActionBusy(true);
    try {
      const res = await window.chatDevDesktop.downloadUpdate();
      if (res?.state) setUpdateState(res.state);
    } finally {
      setUpdateActionBusy(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (typeof window.chatDevDesktop?.installUpdate !== 'function') return;
    setUpdateActionBusy(true);
    try {
      const res = await window.chatDevDesktop.installUpdate();
      if (res?.state) setUpdateState(res.state);
    } finally {
      setUpdateActionBusy(false);
    }
  };

  const handleIgnoreUpdate = async (version: string) => {
    if (typeof window.chatDevDesktop?.ignoreUpdateVersion !== 'function') return;
    const res = await window.chatDevDesktop.ignoreUpdateVersion({ version });
    if (res?.state) setUpdateState(res.state);
  };

  if (loadError) {
    return (
      <div style={{ padding: 32 }}>
        <div className="alert danger">
          <div className="alert-title">桌面端初始化失败</div>
          <div>{loadError}</div>
          <div>
            <button className="btn btn-sm" onClick={() => void loadBootstrap()}>重试加载</button>
          </div>
        </div>
      </div>
    );
  }

  if (!bootstrap || !config || !visible || !runtime || !desktopPrefs) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}>
        正在加载 ChatBotLink（鹊桥）桌面端...
      </div>
    );
  }

  const ids = platforms(config);
  const activePlatform = ids.includes(channelTab) ? channelTab : ids[0];
  const external = runtime.status === 'port_conflict' && runtime.portOwner?.isChatDevAgent;
  const channelErrors = config.issues.filter(i => i.level === 'error' && i.scope === 'channel');
  const errorCount = visible.issues.filter(i => i.level === 'error' && i.scope !== 'channel').length;
  const displayStatus = runtime.status === 'unconfigured' && config.hasAnyConfigFile
    ? 'stopped' : runtime.status;
  const isRunning = runtime.status === 'running';
  const isTransitioning = ['starting', 'restarting', 'draining'].includes(runtime.status);
  const isPortConflict = runtime.status === 'port_conflict';
  const serviceBusy = isTransitioning || Boolean(busyAction);
  const activeJobs = (runtime.snapshot?.queue?.runningCount ?? 0) + (runtime.snapshot?.queue?.pendingCount ?? 0);
  const showStopButton = isRunning
    || runtime.status === 'draining'
    || runtime.status === 'restarting'
    || busyAction === 'stop'
    || busyAction === 'restart';
  const conflictTooltip = external
    ? '检测到外部服务运行中，桌面端无法直接启停；请先停止原服务后再重新检测'
    : '端口被其他进程占用，请先释放端口或更换监听端口';
  const activeNav = ALL_NAV_ITEMS.find((n) => n.id === route) || ALL_NAV_ITEMS[0];
  const listenPort = runtime.snapshot?.port ?? config.system.port;
  const showUpdatePill = Boolean(
    updateState
    && (
      updateState.status === 'downloading'
      || updateState.status === 'downloaded'
      || (
        updateState.status === 'available'
        && updateState.latestVersion
        && updateState.latestVersion !== updateState.ignoredVersion
      )
    ),
  );
  const updatePillLabel = updateState?.status === 'downloaded'
    ? '重启更新'
    : updateState?.status === 'downloading'
      ? (updateState.progress.percent > 0 ? `${updateState.progress.percent}%` : '下载中')
      : '更新';
  const updatePillTitle = updateState?.status === 'downloaded'
    ? `v${updateState.latestVersion} 已下载完成，点击立即安装并重启`
    : updateState?.status === 'downloading'
      ? `正在下载 v${updateState.latestVersion} (${updateState.progress.percent}%)，点击查看进度`
      : `发现新版本 v${updateState?.latestVersion || ''}，点击查看更新内容`;

  const getNavBadge = (id: NavRoute): { text: string; tone?: 'danger' | 'warn' } | null => {
    if (id === 'connections' && visible.connections.length > 0) {
      return { text: String(visible.connections.length) };
    }
    if (id === 'channels' && channelErrors.length) {
      return { text: String(channelErrors.length), tone: 'warn' };
    }
    if (id === 'groups' && visible.groups.length > 0) {
      return { text: String(visible.groups.length) };
    }
    if (id === 'projects' && visible.projects.length > 0) {
      return { text: String(visible.projects.length) };
    }
    if (id === 'patrol' && patrolSummary.active > 0) {
      return { text: String(patrolSummary.active) };
    }
    if (id === 'settings' && errorCount > 0) {
      return { text: String(errorCount), tone: 'danger' };
    }
    if (id === 'overview' && runtime.status === 'port_conflict' && !external) {
      return { text: '端口占用', tone: 'warn' };
    }
    return null;
  };

  const renderNavButton = (item: NavItemDef) => {
    const Icon = item.icon;
    const badge = getNavBadge(item.id);
    return (
      <button
        key={item.id}
        data-route={item.id}
        aria-label={item.label}
        title={collapsed ? item.label : undefined}
        aria-current={route === item.id ? 'page' : undefined}
        className={`nav-item ${route === item.id ? 'active' : ''}`}
        onClick={() => handleNavigate(item.id, item.id === 'channels' ? channelErrors[0]?.target : undefined)}
      >
        <span className="nav-item-left">
          <Icon size={16} />
          {!collapsed && <span>{item.label}</span>}
        </span>
        {badge && !collapsed && <span className={`nav-badge ${badge.tone || ''}`}>{badge.text}</span>}
      </button>
    );
  };

  const shellClassName = [
    'app-shell',
    collapsed && 'collapsed',
    IS_WIN_ELECTRON && 'has-win-overlay',
  ].filter(Boolean).join(' ');

  return (
    <div className={shellClassName}>
      <header className="app-titlebar">
        <div className="titlebar-left">
          <button
            type="button"
            className="panel-toggle"
            title={collapsed ? '展开侧栏' : '收起侧栏'}
            aria-controls="main-nav"
            aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
            aria-expanded={!collapsed}
            onClick={() => {
              setCollapsed(!collapsed);
              localStorage.setItem('sidebarCollapsed', String(!collapsed));
            }}
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
          <div className="brand">
            <img className="brand-mark" src={new URL('../../build/icon.png', import.meta.url).href} alt="" />
            <span className="brand-title">鹊桥</span>
            <span className="brand-sub">ChatBotLink</span>
          </div>
        </div>

        <div className="titlebar-right">
          {config.hasAnyConfigFile && (
            <div className="titlebar-service-pill">
              {external ? (
                <span className="pill warn pill-compact"><Activity size={12} /> 外部服务</span>
              ) : (
                <StatusPill status={displayStatus} compact />
              )}
              <span className="mono titlebar-port">:{listenPort}</span>
              <span className="titlebar-pill-divider" aria-hidden="true" />
              <button
                type="button"
                className="titlebar-icon-btn"
                disabled={!isRunning || serviceBusy || isPortConflict}
                onClick={handleRestartCore}
                aria-label="重启核心服务"
                title={isPortConflict
                  ? conflictTooltip
                  : !isRunning
                    ? '服务未运行，请先启动服务'
                    : runtime.pendingRestart
                      ? '配置已变更，点击重启生效'
                      : '平滑重启后台服务'}
              >
                <RotateCcw size={13} />
              </button>
              {showStopButton ? (
                <button
                  type="button"
                  className="btn btn-danger btn-xs"
                  disabled={serviceBusy || isPortConflict}
                  onClick={() => setConfirmStopOpen(true)}
                  title={isPortConflict ? conflictTooltip : '安全关闭后台服务'}
                >
                  <Square size={11} />
                  {busyAction === 'stop' || runtime.status === 'draining' ? '关闭中...' : '关闭'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ink btn-xs"
                  disabled={serviceBusy || isPortConflict}
                  onClick={handleStartCore}
                  title={isPortConflict ? conflictTooltip : '启动后台服务'}
                >
                  <Play size={11} />
                  {busyAction === 'start' || runtime.status === 'starting' ? '启动中...' : '启动'}
                </button>
              )}
            </div>
          )}

          {showUpdatePill && (
            <button
              type="button"
              className={`titlebar-update-pill ${updateState?.status === 'downloaded' ? 'ready' : ''}`}
              title={updatePillTitle}
              aria-label={updatePillTitle}
              onClick={() => setUpdateModalOpen(true)}
            >
              <ArrowUp size={13} aria-hidden="true" />
              <span>{updatePillLabel}</span>
            </button>
          )}

          <button
            type="button"
            className="theme-toggle-btn"
            data-dark={resolvedDark ? 'true' : 'false'}
            title={resolvedDark ? '切换为亮色模式' : '切换为暗色模式'}
            aria-label={resolvedDark ? '切换为亮色模式' : '切换为暗色模式'}
            onClick={handleToggleTheme}
          >
            <Sun size={16} className="theme-icon theme-icon-sun" aria-hidden="true" />
            <Moon size={16} className="theme-icon theme-icon-moon" aria-hidden="true" />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm more-trigger"
            title="更多操作"
            aria-label="更多操作"
            onClick={(e) => {
              const menu = document.getElementById('app-menu')!;
              menu.togglePopover();
              if (menu.matches(':popover-open')) menu.querySelector('button')?.focus();
              else e.currentTarget.focus();
            }}
          >
            <Ellipsis size={16} />
          </button>
          <div id="app-menu" ref={(el) => { if (el) el.popover = 'auto'; }} onClick={(e) => e.currentTarget.hidePopover()}>
            <button type="button" onClick={() => handleNavigate('settings', 'desktop')}><Monitor size={15} /> 桌面与托盘</button>
            <button type="button" onClick={() => void handleCheckUpdates(true)}><RefreshCw size={15} /> 检查更新</button>
            <button type="button" onClick={() => handleNavigate('settings', 'about')}><Info size={15} /> 关于 ChatBotLink</button>
            <button type="button" onClick={() => void window.chatDevDesktop.quitSafely()}><Power size={15} /> 安全退出程序</button>
          </div>
        </div>
      </header>

      <div className="app-workspace">
        <aside className="sidebar">
          <nav className="nav-list" id="main-nav" aria-label="主导航">
            {NAV_GROUPS.map((group) => {
              const items = group.title === '项目与规则' && patrolEnabled
                ? [...group.items, PATROL_NAV_ITEM]
                : group.items;
              return (
                <div key={group.title} className="nav-group">
                  {!collapsed && <div className="nav-group-label">{group.title}</div>}
                  {items.map(renderNavButton)}
                </div>
              );
            })}
          </nav>

          <div className="sidebar-footer">
            <div className="sidebar-settings-wrap">
              {renderNavButton(SETTINGS_NAV)}
            </div>
          </div>
        </aside>

        <div className="main-area">
          <div className="page-bar">
            <div className="page-bar-left">
              <h1 className="page-bar-title">{activeNav.label}</h1>
              {external && (
                <span className="pill warn"><Activity size={12} /> 外部服务运行中</span>
              )}
              {runtime.pendingRestart && isRunning && (
                <button
                  type="button"
                  className="pill warn dry-run-pill"
                  title="配置已修改，点击平滑重启生效"
                  onClick={handleRestartCore}
                >
                  <RotateCcw size={12} /> 配置已保存 · 点击重启生效
                </button>
              )}
              {config.hasAnyConfigFile && !config.system.pushEnabled && (
                <button
                  type="button"
                  className="pill warn dry-run-pill"
                  title="当前处于演练模式，已关闭发回原群聊，点击前往切换"
                  onClick={() => handleNavigate('settings', 'policy:push')}
                >
                  <AlertTriangle size={12} /> 演练模式 · 不发回群聊
                </button>
              )}
            </div>
            <div className="page-bar-right">
              {config.hasAnyConfigFile && (
                <button
                  type="button"
                  className="context-picker"
                  title="在系统设置中切换平台与助手"
                  onClick={() => handleNavigate('settings', 'platforms')}
                >
                  <Radio size={14} /> {ids.map((id) => PLATFORM_LABELS[id]).join('、') || '选择平台'}
                  <ArrowLeftRight size={12} />
                  <Cpu size={14} /> {toolNames[config.system.agentBackend] || config.system.agentBackend}
                </button>
              )}
            </div>
          </div>

          <main key={route} className="content-scroll" data-page={route}>
          {wizardNotice && (
            <div className="alert warn" style={{ marginBottom: 14 }}>
              <div className="row-between">
                <span className="alert-title"><AlertTriangle size={15} /> {wizardNotice}</span>
                <button type="button" className="icon-action compact" aria-label="关闭提示" onClick={() => setWizardNotice('')}>
                  <X size={14} />
                </button>
              </div>
            </div>
          )}
          <ErrorBoundary key={route} onReset={() => void refreshConfigSnapshot()}>
            {route === 'overview' && (
              <OverviewPage
                config={visible}
                runtime={runtime}
                discovered={discovered}
                busyAction={busyAction}
                onStart={handleStartCore}
                onRestart={handleRestartCore}
                onTogglePause={(agentId) => void runRuntimeAction('pause', () => {
                  if (agentId) {
                    const isPaused = runtime.snapshot?.intake.pausedAgents.includes(agentId);
                    return isPaused
                      ? window.chatDevDesktop.resumeIntake(agentId)
                      : window.chatDevDesktop.pauseIntake(agentId);
                  }
                  return runtime.snapshot?.intake.paused
                    ? window.chatDevDesktop.resumeIntake()
                    : window.chatDevDesktop.pauseIntake();
                })}
                onRefresh={() => void runRuntimeAction('refresh', () => window.chatDevDesktop.refreshSnapshot())}
                onNavigate={handleNavigate}
                onOpenWizard={handleOpenWizard}
                onOpenKnownPath={(key) => void window.chatDevDesktop.openKnownPath(key)}
              />
            )}

            {route === 'connections' && (
              <ConnectionsPage
                config={visible}
                runtime={runtime}
                discovered={discovered}
                onRefreshDiscover={refreshDiscover}
                onOpenWizard={handleOpenWizard}
                onConfigUpdated={handleConfigUpdated}
              />
            )}

            {route === 'channels' && !activePlatform && <button className="btn" onClick={() => handleNavigate('settings', 'platforms')}>选择聊天平台</button>}
            {route === 'channels' && activePlatform && (
              <ChannelsPage
                activePlatform={activePlatform}
                setActivePlatform={setChannelTab}
                config={config}
                runtime={runtime}
                discovered={discovered}
                onNavigate={handleNavigate}
                onConfigUpdated={handleConfigUpdated}
              />
            )}

            {route === 'agents' && (
              <AgentsPage
                config={visible}
                discovered={discovered}
                onRefreshDiscover={refreshDiscover}
                onCreateConnection={(botId) => handleOpenWizard(null, undefined, botId)}
                onConfigUpdated={handleConfigUpdated}
              />
            )}

            {route === 'groups' && (
              <GroupsPage
                config={visible}
                runtime={runtime}
                onNavigate={handleNavigate}
                onConfigUpdated={handleConfigUpdated}
              />
            )}

            {route === 'projects' && (
              <ProjectsPage
                config={visible}
                onConfigUpdated={handleConfigUpdated}
              />
            )}

            {route === 'patrol' && patrolEnabled && (
              <PatrolPage
                config={visible}
                runtime={runtime}
                restarting={busyAction === 'restart' || runtime.status === 'restarting'}
                onStartCore={handleStartCore}
                onRestartCore={handleRestartCore}
                onNavigate={handleNavigate}
                onSchedulesChanged={handlePatrolSchedulesChanged}
              />
            )}

            {route === 'settings' && (
              <SettingsPage
                tab={settingsTab}
                setTab={setSettingsTab}
                config={config}
                runtime={runtime}
                desktopPrefs={desktopPrefs}
                backups={backups}
                repoRoot={bootstrap.homeCtx.repoRoot}
                appVersion={bootstrap.appVersion}
                electronVersion={bootstrap.electronVersion}
                platform={bootstrap.platform}
                updateState={updateState}
                onCheckUpdates={() => void handleCheckUpdates(false)}
                onOpenUpdateModal={() => setUpdateModalOpen(true)}
                onOpenReleasePage={() => void window.chatDevDesktop.openReleasePage?.()}
                onOpenChangelog={() => void window.chatDevDesktop.openChangelogPage?.()}
                isPackaged={Boolean(bootstrap.homeCtx.isPackaged)}
                discovered={discovered}
                legacyFocusSeq={legacyFocusSeq}
                templateFocusSeq={templateFocusSeq}
                policyPushFocusSeq={policyPushFocusSeq}
                restarting={busyAction === 'restart' || runtime.status === 'restarting'}
                onRestartCore={handleRestartCore}
                onConfigUpdated={handleConfigUpdated}
                onPrefsUpdated={setDesktopPrefs}
                onOpenKnownPath={(key) => void window.chatDevDesktop.openKnownPath(key)}
                onNavigate={handleNavigate}
                patrolSummary={patrolSummary}
                onReloadAll={() => void runRuntimeAction('reload')}
              />
            )}
          </ErrorBoundary>
        </main>
        </div>
      </div>

      <ErrorBoundary key={wizardOpen ? 'wizard-open' : 'wizard-closed'} onReset={() => setWizardOpen(false)}>
        <ConnectionWizard
          open={wizardOpen}
          editingConnection={wizardConn}
          onChooseDraft={conn=>handleOpenWizard(conn,'weaver-oa')}
          defaultPlatform={wizardPlatform}
          presetBot={presetBot}
          config={config}
          runtime={runtime}
          discovered={discovered}
          onRefreshDiscover={refreshDiscover}
          onClose={() => setWizardOpen(false)}
          onPersisted={(next) => {
            setConfig(next.config);
            setBackups(next.backups);
            setRuntime(next.runtimeState);
          }}
          onCompleted={(next) => {
            handleConfigUpdated(next);
            if (!wizardConn) setRoute('overview');
          }}
        />
      </ErrorBoundary>

      <UpdateModal
        open={updateModalOpen}
        appVersion={bootstrap.appVersion}
        state={updateState}
        busy={updateActionBusy}
        onClose={() => setUpdateModalOpen(false)}
        onCheck={() => void handleCheckUpdates(false)}
        onDownload={() => void handleDownloadUpdate()}
        onCancelDownload={() => void window.chatDevDesktop.cancelUpdateDownload?.()}
        onInstall={() => void handleInstallUpdate()}
        onIgnore={(ver) => void handleIgnoreUpdate(ver)}
        onOpenReleasePage={() => void window.chatDevDesktop.openReleasePage?.()}
        onOpenChangelog={() => void window.chatDevDesktop.openChangelogPage?.()}
      />

      <Modal
        open={confirmStopOpen}
        onClose={() => setConfirmStopOpen(false)}
        closeDisabled={Boolean(busyAction)}
        closeOnBackdrop
        title={
          <>
            <AlertTriangle size={16} style={{ color: 'var(--warn)' }} /> 确认关闭后台服务
          </>
        }
      >
            <div className="modal-body stack-sm">
              <div>关闭后将停止接收与处理线上机器人消息，直至再次点击「启动服务」。</div>
              {activeJobs > 0 ? (
                <div className="alert warn" style={{ padding: '10px 12px' }}>
                  当前仍有 {activeJobs} 条处理中或排队中的任务，确认后将先暂停接单并等待排空，再安全停止服务。
                </div>
              ) : (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  当前无进行中任务；此操作仅停止后台核心服务，不会关闭桌面端窗口。
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                disabled={Boolean(busyAction)}
                onClick={() => setConfirmStopOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={Boolean(busyAction)}
                onClick={() => {
                  setConfirmStopOpen(false);
                  handleStopCore();
                }}
              >
                <Power size={14} /> 确认关闭服务
              </button>
            </div>
      </Modal>
    </div>
  );
}
