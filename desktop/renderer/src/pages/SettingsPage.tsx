import { PLATFORM_LABELS, toolNames } from '../platforms';
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Info,
  Monitor,
  Moon,
  Palette,
  Puzzle,
  Radar,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Wrench,
} from 'lucide-react';
import type {
  AdevTestResult,
  AppUpdateState,
  BackupManifest,
  ConfigurationSnapshot,
  DesktopPrefs,
  NavRoute,
  SupervisorState,
} from '../types/desktop';
import {
  ChipToggle,
  SegmentedControl,
  ToggleSwitch,
} from '../components/Controls';

export type SettingsTab = 'general' | 'appearance' | 'modules' | 'about';

interface SettingsPageProps {
  tab: SettingsTab;
  setTab: (next: SettingsTab) => void;
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  desktopPrefs: DesktopPrefs;
  appVersion?: string;
  electronVersion?: string;
  platform?: string;
  updateState?: AppUpdateState | null;
  onCheckUpdates?: () => void;
  onOpenUpdateModal?: () => void;
  onOpenReleasePage?: () => void;
  onOpenChangelog?: () => void;
  isPackaged?: boolean;
  restarting?: boolean;
  onRestartCore: () => Promise<void> | void;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
  onPrefsUpdated: (next: DesktopPrefs) => void;
  onNavigate?: (route: NavRoute, subTab?: string) => void;
  patrolSummary?: { total: number; active: number };
}

function getEffectiveEnvFrom(cfg: ConfigurationSnapshot, key: string): string {
  switch (key) {
    case 'CHANNELS': return cfg.system.channels.join(',');
    case 'AGENT_BACKEND': return cfg.system.agentBackend;
    case 'EXTENSIONS': return cfg.system.extensions.join(',');
    case 'TRACKERS': return cfg.system.trackers.join(',');
    case 'PATROL_DEFAULT_INTERVAL_MIN': return cfg.env[key]?.value || '10';
    case 'PATROL_WORK_START': return cfg.env[key]?.value || '09:30';
    case 'PATROL_WORK_END': return cfg.env[key]?.value || '18:30';
    case 'PATROL_WEEKDAYS_ONLY': return cfg.env[key]?.value !== '0' ? '1' : '0';
    default: return cfg.env[key]?.value ?? '';
  }
}

export function SettingsPage({
  tab,
  setTab,
  config,
  runtime,
  desktopPrefs,
  appVersion = '',
  electronVersion = '',
  platform = '',
  updateState = null,
  onCheckUpdates,
  onOpenUpdateModal,
  onOpenReleasePage,
  onOpenChangelog,
  isPackaged = false,
  restarting = false,
  onRestartCore,
  onConfigUpdated,
  onPrefsUpdated,
  onNavigate,
  patrolSummary,
}: SettingsPageProps) {
  const activeTab: SettingsTab = tab;

  useEffect(() => {
    document.querySelector('.content-scroll')?.scrollTo(0, 0);
    setSaveFeedback(null);
  }, [activeTab]);

  const isLocalSource = (src?: string) => src === '.env.local' || src === 'config/local.env';

  // 配置状态与实时自动保存引擎
  const [multi, setMulti] = useState(config.system.channels.length > 1);
  const [selectedChannels, setSelectedChannels] = useState<string[]>(config.system.channels);
  const [selectedExtensions, setSelectedExtensions] = useState<string[]>(config.system.extensions);
  const [selectedTrackers, setSelectedTrackers] = useState<string[]>(config.system.trackers);
  const [agentBackend, setAgentBackend] = useState(config.system.agentBackend);

  const [saveFeedback, setSaveFeedback] = useState<{ kind: 'ok' | 'danger' | 'warn'; text: string } | null>(null);
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [restartPromptDismissed, setRestartPromptDismissed] = useState(false);

  // 扩展参数与 adev 连通检测
  const [patrolInterval, setPatrolInterval] = useState(config.env.PATROL_DEFAULT_INTERVAL_MIN?.value || '10');
  const [patrolWorkStart, setPatrolWorkStart] = useState(config.env.PATROL_WORK_START?.value || '09:30');
  const [patrolWorkEnd, setPatrolWorkEnd] = useState(config.env.PATROL_WORK_END?.value || '18:30');
  const [patrolWeekdaysOnly, setPatrolWeekdaysOnly] = useState(config.env.PATROL_WEEKDAYS_ONLY?.value !== '0');
  const [adevTesting, setAdevTesting] = useState(false);
  const [adevResult, setAdevResult] = useState<AdevTestResult | null>(null);

  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prevPendingRestartRef = useRef(Boolean(runtime.pendingRestart));

  function syncDraftFromConfig(nextCfg: ConfigurationSnapshot) {
    setSelectedChannels(nextCfg.system.channels);
    setMulti((prev) => (nextCfg.system.channels.length > 1 ? true : prev));
    setSelectedExtensions(nextCfg.system.extensions);
    setSelectedTrackers(nextCfg.system.trackers);
    setAgentBackend(nextCfg.system.agentBackend);
    setPatrolInterval(nextCfg.env.PATROL_DEFAULT_INTERVAL_MIN?.value || '10');
    setPatrolWorkStart(nextCfg.env.PATROL_WORK_START?.value || '09:30');
    setPatrolWorkEnd(nextCfg.env.PATROL_WORK_END?.value || '18:30');
    setPatrolWeekdaysOnly(nextCfg.env.PATROL_WEEKDAYS_ONLY?.value !== '0');
  }

  useEffect(() => {
    syncDraftFromConfig(config);
  }, [config]);

  useEffect(() => {
    const wasPending = prevPendingRestartRef.current;
    const isPending = Boolean(runtime.pendingRestart);
    if (wasPending && !isPending && runtime.status === 'running') {
      setRestartPromptDismissed(false);
    }
    prevPendingRestartRef.current = isPending;
  }, [runtime.pendingRestart, runtime.status]);

  function queueAutoSave(
    rawUpdates: Record<string, string>,
    opts: { reason: string },
  ): Promise<void> {
    const task = saveQueueRef.current.then(async () => {
      const cur = latestConfigRef.current;
      const updates = cur.hasAnyConfigFile
        ? Object.fromEntries(
            Object.entries(rawUpdates).filter(([key, val]) => getEffectiveEnvFrom(cur, key) !== String(val)),
          )
        : rawUpdates;
      const changedKeys = Object.keys(updates);
      if (changedKeys.length === 0) return;

      const target = changedKeys.some((key) => isLocalSource(cur.env[key]?.source)) ? 'local' : 'auto';

      setAutoSaveState('saving');
      setSaveFeedback((prev) => (prev?.kind === 'warn' || prev?.kind === 'danger' ? null : prev));
      try {
        const res = await window.chatDevDesktop.updateEnv({
          target,
          updates,
          expectedMtimes: {
            app: cur.files.app.mtimeMs,
            secrets: cur.files.secrets.mtimeMs,
            local: cur.files.local.mtimeMs,
          },
          restartNow: false,
          reason: opts.reason,
        });
        if (!res.ok) {
          syncDraftFromConfig(latestConfigRef.current);
          setAutoSaveState('error');
          setSaveFeedback({
            kind: res.code === 'MTIME_CONFLICT' ? 'warn' : 'danger',
            text: res.error || '自动保存失败',
          });
          return;
        }
        if (res.config) {
          latestConfigRef.current = res.config;
        }
        if (res.config && res.backups && res.runtimeState) {
          onConfigUpdated({
            config: res.config,
            backups: res.backups,
            runtimeState: res.runtimeState,
          });
        }
        if (updates.AGENT_BACKEND && Array.isArray(res.disabledConnections) && res.disabledConnections.length > 0) {
          const nextLabel = toolNames[updates.AGENT_BACKEND] || updates.AGENT_BACKEND;
          setSaveFeedback({
            kind: 'warn',
            text: `已将本地助手工具切换为「${nextLabel}」，原工具下 ${res.disabledConnections.length} 条连接已自动失效并取消启用；请前往「连接管理」启用已有连接或新建连接。`,
          });
        }
        const nextStatus = res.runtimeState?.status ?? runtime.status;
        if (nextStatus === 'running' || nextStatus === 'starting') {
          setRestartPromptDismissed(false);
        }
        setAutoSaveState('saved');
      } catch (e) {
        syncDraftFromConfig(latestConfigRef.current);
        setAutoSaveState('error');
        setSaveFeedback({ kind: 'danger', text: `自动保存失败：${e instanceof Error ? e.message : String(e)}` });
      }
    });
    saveQueueRef.current = task.catch(() => {});
    return task;
  }

  async function handleRestartNow() {
    setSaveFeedback(null);
    await onRestartCore();
    setRestartPromptDismissed(false);
    setSaveFeedback({ kind: 'ok', text: '后台服务已重启，最新配置已生效。' });
  }

  async function handleUpdatePref(patch: Partial<DesktopPrefs>) {
    try {
      const next = await window.chatDevDesktop.updateDesktopPrefs(patch);
      onPrefsUpdated(next);
    } catch {
      setSaveFeedback({ kind: 'danger', text: '无法保存偏好，请检查数据目录是否可写。' });
    }
  }

  const isCoreActive = runtime.status === 'running' || runtime.status === 'starting';
  const showRestartBanner = Boolean(runtime.pendingRestart && isCoreActive && !restartPromptDismissed);

  function renderAutoSaveBadge() {
    if (autoSaveState === 'saving') {
      return <span className="pill">自动保存中…</span>;
    }
    if (runtime.pendingRestart && isCoreActive) {
      return (
        <button
          type="button"
          className="pill warn dry-run-pill"
          disabled={restarting}
          onClick={() => void handleRestartNow()}
          title="配置已自动保存，点击立即重启后台服务生效"
        >
          <RotateCcw size={12} /> {restarting ? '正在重启…' : '已保存 · 重启后生效'}
        </button>
      );
    }
    if (autoSaveState === 'saved') {
      return <span className="pill ok">{isCoreActive ? '已自动保存' : '已自动保存 · 启动服务时生效'}</span>;
    }
    return <span className="pill ok">修改自动保存</span>;
  }

  return (
    <div className="settings-layout">
      <nav className="subnav">
        {[
          { id: 'general' as const, label: '通用设置', icon: SlidersHorizontal },
          { id: 'appearance' as const, label: '外观主题', icon: Palette },
          { id: 'modules' as const, label: '扩展模块', icon: Puzzle },
          { id: 'about' as const, label: '关于应用', icon: Info },
        ].map((item) => {
          const Icon = item.icon;
          const showRestartDot = Boolean(runtime.pendingRestart && isCoreActive && item.id === activeTab);
          return (
            <button
              key={item.id}
              type="button"
              className={`subnav-item ${activeTab === item.id ? 'active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              <Icon size={15} />
              <span>{item.label}</span>
              {showRestartDot && <span className="dirty-dot" title="已自动保存，重启后台服务后生效" />}
            </button>
          );
        })}
      </nav>

      <div className="stack">
        {showRestartBanner && (
          <div className="restart-banner" role="status">
            <div className="restart-banner-body">
              <div className="restart-banner-title">
                <RotateCcw size={15} />
                <span>配置已自动保存，重启后台服务后生效</span>
              </div>
              <div className="restart-banner-desc">
                修改已实时写入配置文件；当前运行中的后台服务仍使用旧配置，可现在重启立即生效，或稍后在顶部状态栏一键重启。
              </div>
            </div>
            <div className="restart-banner-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={restarting}
                onClick={() => setRestartPromptDismissed(true)}
              >
                稍后重启
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={restarting}
                onClick={() => void handleRestartNow()}
              >
                <RotateCcw size={13} />
                {restarting ? '正在重启...' : '现在重启'}
              </button>
            </div>
          </div>
        )}

        {saveFeedback && (
          <div className={`alert ${saveFeedback.kind}`}>
            <span>{saveFeedback.text}</span>
          </div>
        )}

        {activeTab === 'appearance' && (
          <section className="card">
            <div className="card-header">
              <h3 className="card-title"><Palette size={17} /> 主题</h3>
              <span className="pill ok">更改即时生效</span>
            </div>
            <div className="card-body stack">
              <div className="theme-options">
                {([
                  { id: 'light' as const, label: '亮色 · 陶瓷白', icon: Sun },
                  { id: 'dark' as const, label: '暗色 · 炭黑', icon: Moon },
                  { id: 'system' as const, label: '跟随系统', icon: Monitor },
                ]).map(({ id: theme, label, icon: ThemeIcon }) => (
                  <button
                    type="button"
                    className="theme-option"
                    key={theme}
                    aria-pressed={desktopPrefs.theme === theme}
                    onClick={() => void handleUpdatePref({ theme })}
                  >
                    <span className={`theme-sample ${theme}`} aria-hidden="true"><i /><i /><i /></span>
                    <span className="row">
                      <ThemeIcon size={17} />
                      {label}
                      {desktopPrefs.theme === theme && <CheckCircle2 size={17} />}
                    </span>
                  </button>
                ))}
              </div>
              <span className="secondary">选择后立即生效，下次打开时沿用。「跟随系统」会自动同步 Windows 浅色/深色模式。</span>
            </div>
          </section>
        )}

        {activeTab === 'general' && (
          <div className="stack">
            <div className="card platform-settings">
              <div className="card-header">
                <div className="row">
                  <h3 className="card-title"><Radio size={17} /> 聊天平台</h3>
                  {renderAutoSaveBadge()}
                </div>
                <label className="row">
                  同时使用多个平台
                  <ToggleSwitch ariaLabel="同时使用多个平台" checked={multi} onChange={(next) => {
                    setMulti(next);
                    if (!next && selectedChannels.length > 1) {
                      const trimmed = selectedChannels.slice(0, 1);
                      setSelectedChannels(trimmed);
                      void queueAutoSave({ CHANNELS: trimmed.join(',') }, { reason: 'settings-platforms-save' });
                    }
                  }} />
                </label>
              </div>
              <div className="card-body stack">
                <div className="platform-options">
                  {Object.entries(PLATFORM_LABELS).map(([id, label]) => (
                    <ChipToggle key={id} label={label} selected={selectedChannels.includes(id)}
                      onClick={() => {
                        if (multi) {
                          if (selectedChannels.includes(id)) {
                            if (selectedChannels.length <= 1) {
                              setSaveFeedback({ kind: 'warn', text: '请至少保留一个聊天平台。' });
                              return;
                            }
                            const next = selectedChannels.filter((x) => x !== id);
                            setSelectedChannels(next);
                            void queueAutoSave({ CHANNELS: next.join(',') }, { reason: 'settings-platforms-save' });
                          } else {
                            const next = [...selectedChannels, id];
                            setSelectedChannels(next);
                            void queueAutoSave({ CHANNELS: next.join(',') }, { reason: 'settings-platforms-save' });
                          }
                        } else {
                          const next = [id];
                          setSelectedChannels(next);
                          void queueAutoSave({ CHANNELS: next.join(',') }, { reason: 'settings-platforms-save' });
                        }
                      }} />
                  ))}
                </div>
                <p className="secondary">只显示已选择的平台。切换后保留原平台的机器人、群规则和凭证。</p>
                <h3 className="card-title"><Cpu size={17} /> 本地助手工具</h3>
                <div className="platform-options">
                  {Object.entries(toolNames).map(([id, label]) => (
                    <ChipToggle key={id} label={label} selected={agentBackend === id} onClick={() => {
                      setAgentBackend(id);
                      void queueAutoSave({ AGENT_BACKEND: id }, { reason: 'settings-platforms-save' });
                    }} />
                  ))}
                </div>
                <p className="secondary">切换本地助手工具后，原工具下已启用的连接会自动失效并取消启用；若新工具已有连接配置可在「连接管理」直接启用，否则需新建连接。</p>
                {!['mira', 'openbot'].includes(agentBackend) && <div className="alert warn">该工具仅支持已有配置。新建连接和自动查找需要选择 Mira 或 OpenBot。</div>}
                <div className="autosave-hint settings-save">
                  更改自动保存并留档备份；调整平台或本地助手后需重启后台服务生效。
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title"><Monitor size={15} /> 桌面与托盘</h3>
                <span className="pill ok">更改即时生效</span>
              </div>
              <div className="card-body stack-sm">
                <div className="switch-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>关闭主窗口时的行为</div>
                    <div className="muted" style={{ fontSize: 12 }}>默认最小化到 Windows 系统托盘，后台保留受管核心运行。</div>
                  </div>
                  <SegmentedControl
                    options={[
                      { value: 'tray', label: '隐藏到托盘' },
                      { value: 'quit', label: '直接安全退出' },
                    ]}
                    value={desktopPrefs.closeBehavior}
                    onChange={(v) => void handleUpdatePref({ closeBehavior: v })}
                  />
                </div>

                <div className="switch-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>隐藏到托盘时销毁渲染窗口释放内存</div>
                    <div className="muted" style={{ fontSize: 12 }}>再次点击托盘时重建窗口并自动拉取全量运行快照。</div>
                  </div>
                  <ToggleSwitch
                    checked={desktopPrefs.destroyWindowOnHide}
                    onChange={(v) => void handleUpdatePref({ destroyWindowOnHide: v })}
                  />
                </div>

                <div className="switch-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>打开应用时启动本机服务</div>
                    <div className="muted" style={{ fontSize: 12 }}>配置缺失或端口占用时仍正常打开窗口并引导修复。</div>
                  </div>
                  <ToggleSwitch
                    checked={desktopPrefs.autoStartCore}
                    onChange={(v) => void handleUpdatePref({ autoStartCore: v })}
                  />
                </div>

                <div className="switch-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>登录 Windows 时自动启动 ChatBotLink（鹊桥）</div>
                    <div className="muted" style={{ fontSize: 12 }}>仅恢复已明确保存的启用状态，不自动放行草稿或未授权连接。</div>
                  </div>
                  <ToggleSwitch
                    checked={desktopPrefs.launchAtLogin}
                    onChange={(v) => void handleUpdatePref({ launchAtLogin: v })}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 扩展模块 */}
        {activeTab === 'modules' && (() => {
          const adevOn = selectedTrackers.includes('adev');
          const patrolOn = selectedExtensions.includes('autofix-patrol');

          const toggleExtension = (extId: string, enable: boolean) => {
            const next = enable
              ? (selectedExtensions.includes(extId) ? selectedExtensions : [...selectedExtensions, extId])
              : selectedExtensions.filter((x) => x !== extId);
            setSelectedExtensions(next);
            void queueAutoSave({ EXTENSIONS: next.join(',') }, { reason: 'settings-modules-save' });
          };

          const toggleTracker = (trId: string, enable: boolean) => {
            const next = enable
              ? (selectedTrackers.includes(trId) ? selectedTrackers : [...selectedTrackers, trId])
              : selectedTrackers.filter((x) => x !== trId);
            setSelectedTrackers(next);
            void queueAutoSave({ TRACKERS: next.join(',') }, { reason: 'settings-modules-save' });
          };

          const commitPatrolInterval = (rawVal: string) => {
            const n = Number(String(rawVal || '').trim());
            if (!Number.isInteger(n) || n < 3 || n > 180) {
              setSaveFeedback({ kind: 'warn', text: '默认巡检间隔须为 3 ~ 180 分钟之间的整数。' });
              setPatrolInterval(config.env.PATROL_DEFAULT_INTERVAL_MIN?.value || '10');
              return;
            }
            const clean = String(n);
            setPatrolInterval(clean);
            void queueAutoSave({ PATROL_DEFAULT_INTERVAL_MIN: clean }, { reason: 'settings-modules-save' });
          };

          return (
            <div className="stack">
              <div className="row-between">
                <div className="row" style={{ gap: 8 }}>
                  <Puzzle size={16} />
                  <strong>扩展与任务源</strong>
                  {renderAutoSaveBadge()}
                </div>
                <span className="muted" style={{ fontSize: 12 }}>
                  按需开启模块；基础问答用户可全部保持关闭
                </span>
              </div>

              <section className={`card module-card ${adevOn ? 'enabled' : ''}`}>
                <div className="card-header module-card-head">
                  <div className="row" style={{ gap: 10 }}>
                    <div className={`module-card-icon ${adevOn ? 'active' : ''}`}>
                      <Wrench size={16} />
                    </div>
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>敏捷系统 adev</strong>
                        <span className="pill">任务系统</span>
                        <span className={`pill ${adevOn ? 'ok' : ''}`}>{adevOn ? '已开启' : '未开启'}</span>
                      </div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        连接本机 adev-cli，供开发、产品、敏捷与巡检扩展查询缺陷及派发任务。
                      </div>
                    </div>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={adevTesting}
                      onClick={async () => {
                        setAdevTesting(true);
                        setAdevResult(null);
                        try {
                          setAdevResult(await window.chatDevDesktop.testAdev());
                        } catch (e) {
                          setAdevResult({ ok: false, error: `检测 adev 异常：${e instanceof Error ? e.message : String(e)}` });
                        } finally {
                          setAdevTesting(false);
                        }
                      }}
                    >
                      <ShieldCheck size={13} />
                      {adevTesting ? '检测中...' : '检测连通性'}
                    </button>
                    <ToggleSwitch
                      ariaLabel="开启敏捷系统 adev"
                      checked={adevOn}
                      onChange={(next) => toggleTracker('adev', next)}
                    />
                  </div>
                </div>
                {(adevResult || (patrolOn && !adevOn)) && (
                  <div className="card-body stack-sm">
                    {adevResult && (
                      <div className={`alert ${adevResult.ok ? 'ok' : 'danger'}`} style={{ padding: '9px 12px' }}>
                        {adevResult.ok
                          ? `敏捷系统连通正常：${adevResult.userName}（${adevResult.baseURL}，耗时 ${adevResult.elapsedMs}ms${adevResult.cliVersion ? `，CLI ${adevResult.cliVersion}` : ''}）`
                          : adevResult.error}
                      </div>
                    )}
                    {patrolOn && !adevOn && (
                      <div className="alert warn" style={{ padding: '9px 12px' }}>
                        <div className="row-between">
                          <span>已开启「缺陷巡检」，但未开启「敏捷系统 adev」，自动巡检依赖 adev 读取缺陷列表。</span>
                          <button type="button" className="btn btn-sm" onClick={() => toggleTracker('adev', true)}>
                            立即开启 adev
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>

              <section className={`card module-card ${patrolOn ? 'enabled' : ''}`}>
                <div className="card-header module-card-head">
                  <div className="row" style={{ gap: 10 }}>
                    <div className={`module-card-icon ${patrolOn ? 'active' : ''}`}>
                      <Radar size={16} />
                    </div>
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>缺陷巡检 · autofix-patrol</strong>
                        <span className="pill">功能扩展</span>
                        <span className={`pill ${patrolOn ? 'ok' : ''}`}>{patrolOn ? '已开启' : '未开启'}</span>
                      </div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        按群或私聊定时巡检敏捷系统 Pending / Reopened 缺陷，支持群控指令与桌面端可视化任务管理。
                      </div>
                    </div>
                  </div>
                  <div className="row">
                    {patrolOn && onNavigate && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onNavigate('patrol')}
                      >
                        管理巡检任务 <ArrowRight size={13} />
                      </button>
                    )}
                    <ToggleSwitch
                      ariaLabel="开启缺陷巡检扩展"
                      checked={patrolOn}
                      onChange={(next) => toggleExtension('autofix-patrol', next)}
                    />
                  </div>
                </div>

                {patrolOn && (
                  <div className="card-body stack">
                    <div className="switch-row">
                      <div>
                        <div style={{ fontWeight: 600 }}>默认巡检间隔</div>
                        <div className="muted" style={{ fontSize: 12 }}>新建定时巡检时的默认轮询频率（3 ~ 180 分钟）。</div>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <SegmentedControl
                          options={['5', '10', '15', '30'].map((m) => ({ value: m, label: `${m} 分钟` }))}
                          value={['5', '10', '15', '30'].includes(patrolInterval) ? patrolInterval : ''}
                          onChange={(next) => {
                            setPatrolInterval(next);
                            void queueAutoSave({ PATROL_DEFAULT_INTERVAL_MIN: next }, { reason: 'settings-modules-save' });
                          }}
                        />
                        <input
                          type="number"
                          min={3}
                          max={180}
                          value={patrolInterval}
                          onChange={(e) => setPatrolInterval(e.target.value.replace(/[^0-9]/g, ''))}
                          onBlur={() => commitPatrolInterval(patrolInterval)}
                          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                          className="mono input-compact"
                          style={{ width: 68 }}
                          aria-label="自定义默认巡检间隔分钟"
                        />
                      </div>
                    </div>

                    <div className="switch-row">
                      <div>
                        <div style={{ fontWeight: 600 }}>默认工作时段</div>
                        <div className="muted" style={{ fontSize: 12 }}>非全天巡检任务仅在此时段内触发，时段外静默跳过。</div>
                      </div>
                      <div className="patrol-time-range">
                        <input
                          type="time"
                          value={patrolWorkStart}
                          aria-label="工作时段开始时间"
                          className="mono input-compact"
                          onChange={(e) => {
                            const val = e.target.value;
                            setPatrolWorkStart(val);
                            if (/^([01]?\d|2[0-3]):[0-5]\d$/.test(val)) {
                              void queueAutoSave({ PATROL_WORK_START: val }, { reason: 'settings-modules-save' });
                            }
                          }}
                        />
                        <span className="muted">至</span>
                        <input
                          type="time"
                          value={patrolWorkEnd}
                          aria-label="工作时段结束时间"
                          className="mono input-compact"
                          onChange={(e) => {
                            const val = e.target.value;
                            setPatrolWorkEnd(val);
                            if (/^([01]?\d|2[0-3]):[0-5]\d$/.test(val)) {
                              void queueAutoSave({ PATROL_WORK_END: val }, { reason: 'settings-modules-save' });
                            }
                          }}
                        />
                      </div>
                    </div>

                    <div className="switch-row">
                      <div>
                        <div style={{ fontWeight: 600 }}>默认仅在工作日巡检</div>
                        <div className="muted" style={{ fontSize: 12 }}>开启后周末静默跳过（单条任务可在「缺陷巡检」中独立覆写为全天）。</div>
                      </div>
                      <ToggleSwitch
                        ariaLabel="默认仅在工作日巡检"
                        checked={patrolWeekdaysOnly}
                        onChange={(next) => {
                          setPatrolWeekdaysOnly(next);
                          void queueAutoSave({ PATROL_WEEKDAYS_ONLY: next ? '1' : '0' }, { reason: 'settings-modules-save' });
                        }}
                      />
                    </div>

                    {onNavigate && (
                      <div className="module-card-footer">
                        <span className="secondary" style={{ fontSize: 12.5 }}>
                          {patrolSummary
                            ? `当前共 ${patrolSummary.total} 条巡检计划（${patrolSummary.active} 条定时开启）· 支持随时启停、立即执行与调整时间`
                            : '在「缺陷巡检」页面可新建、启停、立即执行或单独调整每条巡检计划的时间'}
                        </span>
                        <button type="button" className="btn btn-sm" onClick={() => onNavigate('patrol')}>
                          打开巡检任务管理 <ArrowRight size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>

              <div className="autosave-hint settings-save">
                扩展开关与默认策略修改后自动保存并留档备份，重启后台服务后生效；单条巡检任务的启停、时间修改与立即执行在「缺陷巡检」页面实时生效。
              </div>
            </div>
          );
        })()}

        {/* 关于应用 */}
        {activeTab === 'about' && (() => {
          const displayVer = appVersion || updateState?.currentVersion || '1.1.0';
          const hasPendingUpdate = Boolean(
            updateState && ['available', 'downloading', 'downloaded'].includes(updateState.status),
          );
          const platformLabel = platform === 'win32'
            ? 'Windows'
            : platform === 'darwin'
              ? 'macOS'
              : platform === 'linux'
                ? 'Linux'
                : (platform || 'Windows');
          const repoSlug = updateState?.repo || 'anyaoqi/ChatDevAgent';
          return (
            <div className="stack">
              <div className="card">
                <div className="card-body stack">
                  <div className="about-hero">
                    <div className="about-hero-brand">
                      <img
                        className="about-logo"
                        src={new URL('../../../build/icon.png', import.meta.url).href}
                        alt="ChatBotLink（鹊桥）Logo"
                      />
                      <div className="stack-xs">
                        <div className="about-title-row">
                          <h2 className="about-name">鹊桥</h2>
                          <span className="brand-sub">ChatBotLink</span>
                          <span className="pill mono">v{displayVer}</span>
                        </div>
                        <div className="secondary" style={{ fontSize: 13 }}>
                          连接聊天平台机器人与本地助手 Bot，在群聊中随时驱动你的本地 AI。
                        </div>
                      </div>
                    </div>

                    <div className="about-hero-actions">
                      {hasPendingUpdate && onOpenUpdateModal ? (
                        <button type="button" className="btn btn-primary btn-sm" onClick={onOpenUpdateModal}>
                          <ArrowUp size={14} />
                          {updateState?.status === 'downloaded'
                            ? '立即安装更新'
                            : updateState?.status === 'downloading'
                              ? `下载中 ${updateState.progress.percent}%`
                              : `更新至 v${updateState?.latestVersion}`}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={updateState?.status === 'checking'}
                          onClick={() => onCheckUpdates?.()}
                        >
                          <RefreshCw size={14} className={updateState?.status === 'checking' ? 'conn-test-spin' : ''} />
                          {updateState?.status === 'checking' ? '正在检测...' : '检测新版本'}
                        </button>
                      )}
                      {onOpenChangelog && (
                        <button type="button" className="btn btn-sm" onClick={onOpenChangelog}>
                          更新日志 <ExternalLink size={12} />
                        </button>
                      )}
                      {onOpenReleasePage && (
                        <button type="button" className="btn btn-sm" onClick={onOpenReleasePage}>
                          GitHub Releases <ExternalLink size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {updateState?.status === 'up-to-date' && (
                    <div className="alert ok" style={{ padding: '10px 12px' }}>
                      <div className="row-between">
                        <span className="row" style={{ gap: 6 }}>
                          <CheckCircle2 size={15} /> 当前运行的 ChatBotLink v{displayVer} 已是最新版本
                        </span>
                        {updateState.checkedAt && (
                          <span className="mono muted" style={{ fontSize: 11.5 }}>
                            检查时间：{new Date(updateState.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {hasPendingUpdate && updateState && (
                    <div className="alert info" style={{ padding: '10px 12px' }}>
                      <div className="row-between">
                        <span>
                          发现新版本 <strong className="mono">v{updateState.latestVersion}</strong>
                          {updateState.ignoredVersion === updateState.latestVersion ? '（已忽略右上角提示）' : ''}
                        </span>
                        {onOpenUpdateModal && (
                          <button type="button" className="btn btn-sm" onClick={onOpenUpdateModal}>
                            查看更新详情
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {updateState?.status === 'error' && updateState.error && (
                    <div className="alert danger" style={{ padding: '10px 12px', fontSize: 12.5 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <AlertTriangle size={14} />
                        <span>{updateState.error}</span>
                      </div>
                    </div>
                  )}

                  <div className="switch-row" style={{ paddingTop: 4, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <div style={{ fontWeight: 600 }}>自动检测新版本</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        启动应用后静默检测 GitHub Releases 新版本，有可用更新时在右上角显示「更新」提示按钮。
                      </div>
                    </div>
                    <ToggleSwitch
                      ariaLabel="开启自动检测新版本"
                      checked={desktopPrefs.autoCheckUpdates !== false}
                      onChange={(v) => void handleUpdatePref({ autoCheckUpdates: v })}
                    />
                  </div>
                </div>
              </div>

              <div className="card">
                <div className="card-header">
                  <h3 className="card-title"><Info size={15} /> 版本与运行环境</h3>
                  <span className="pill">{isPackaged ? '桌面安装版' : '源码开发模式'}</span>
                </div>
                <div className="card-body">
                  <div className="about-meta-grid">
                    <div className="about-meta-item">
                      <span className="muted">项目名称</span>
                      <strong>ChatBotLink（鹊桥）</strong>
                    </div>
                    <div className="about-meta-item">
                      <span className="muted">当前版本</span>
                      <span className="mono">v{displayVer}</span>
                    </div>
                    <div className="about-meta-item">
                      <span className="muted">Electron 版本</span>
                      <span className="mono">{electronVersion ? `v${electronVersion}` : '—'}</span>
                    </div>
                    <div className="about-meta-item">
                      <span className="muted">运行平台</span>
                      <span>{platformLabel}</span>
                    </div>
                    <div className="about-meta-item">
                      <span className="muted">核心架构</span>
                      <span>三层插件微内核（channels / core / ai）</span>
                    </div>
                    <div className="about-meta-item">
                      <span className="muted">开源仓库与协议</span>
                      <span className="mono">{repoSlug} · MIT</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}
