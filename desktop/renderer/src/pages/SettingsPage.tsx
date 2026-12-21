import { normalizePublicBaseUrl, PLATFORM_LABELS, toolNames } from '../platforms';
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ClipboardList,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  Info,
  Monitor,
  Sun,
  Moon,
  Palette,
  Network,
  Puzzle,
  Radar,
  Radio,
  Cpu,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import type {
  AdevTestResult,
  AppUpdateState,
  BackupManifest,
  ConfigurationSnapshot,
  DesktopPrefs,
  DiscoveredToolsResult,
  LayoutMigrationPreview,
  LegacyPreviewResult,
  NavRoute,
  SupervisorState,
  TeamTemplateData,
  TemplateImportPreview,
} from '../types/desktop';
import {
  ChipToggle,
  ConfirmModal,
  OptionCard,
  SegmentedControl,
  ToggleSwitch,
} from '../components/Controls';

export type SettingsTab = 'appearance' | 'platforms' | 'network' | 'policy' | 'modules' | 'legacy' | 'desktop' | 'data' | 'about';

interface SettingsPageProps {
  tab: SettingsTab;
  setTab: (next: SettingsTab) => void;
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  desktopPrefs: DesktopPrefs;
  backups: BackupManifest[];
  repoRoot: string;
  appVersion?: string;
  electronVersion?: string;
  platform?: string;
  updateState?: AppUpdateState | null;
  onCheckUpdates?: () => void;
  onOpenUpdateModal?: () => void;
  onOpenReleasePage?: () => void;
  onOpenChangelog?: () => void;
  isPackaged?: boolean;
  discovered?: DiscoveredToolsResult | null;
  legacyFocusSeq?: number;
  templateFocusSeq?: number;
  policyPushFocusSeq?: number;
  restarting?: boolean;
  onRestartCore: () => Promise<void> | void;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
  onPrefsUpdated: (next: DesktopPrefs) => void;
  onOpenKnownPath: (key: 'home' | 'config' | 'data' | 'logs' | 'backups' | 'mcp') => void;
  onNavigate?: (route: NavRoute, subTab?: string) => void;
  patrolSummary?: { total: number; active: number };
  onReloadAll: () => void;
}

const PORT_PRESETS = ['17173', '17174', '17175', '17180'];

function withCurrentOption(presets: string[], current: string, format: (v: string) => string) {
  const opts = presets.map((v) => ({ value: v, label: format(v) }));
  if (current && !presets.includes(current)) {
    opts.push({ value: current, label: `${format(current)}（当前）` });
  }
  return opts;
}

function formatBackupReason(reason: string): string {
  const r = String(reason || '').trim();
  if (!r) return '自动备份';
  if (r === 'manual-backup') return '手动创建备份';
  if (r.startsWith('pre-rollback:')) return `回退前保护备份 (${r.slice('pre-rollback:'.length)})`;
  if (r === 'settings-platforms-save') return '保存平台与助手设置';
  if (r === 'settings-network-save') return '保存服务与网络设置';
  if (r === 'settings-policy-save') return '保存消息与并发策略';
  if (r === 'settings-modules-save') return '保存扩展与任务源设置';
  if (r === 'config-layout-migration') return '配置目录统一迁移';
  if (r === 'legacy-source-import') return '从旧版源码目录导入';
  if (r === 'team-template-import') return '导入脱敏团队模板';
  if (r.startsWith('auto-upgrade:')) return `版本升级自动备份 (${r.slice('auto-upgrade:'.length)})`;
  if (r.startsWith('channel-')) return `保存通道配置 (${r.slice('channel-'.length).replace(/-update$/, '')})`;
  if (r.startsWith('rebind:')) return `安全换绑 (${r.slice('rebind:'.length)})`;
  if (r.startsWith('wizard-')) return `向导保存 (${r.slice('wizard-'.length)})`;
  if (r.startsWith('group-')) return `群规则变更 (${r})`;
  if (r.startsWith('project-')) return `项目配置变更 (${r})`;
  return r;
}

function getEffectiveEnvFrom(cfg: ConfigurationSnapshot, key: string): string {
  switch (key) {
    case 'PORT': return String(cfg.system.port);
    case 'HOST': return cfg.system.host;
    case 'PUBLIC_BASE_URL': return cfg.system.publicBaseUrl || '';
    case 'CHANNELS': return cfg.system.channels.join(',');
    case 'AGENT_BACKEND': return cfg.system.agentBackend;
    case 'EXTENSIONS': return cfg.system.extensions.join(',');
    case 'TRACKERS': return cfg.system.trackers.join(',');
    case 'MAX_PARALLEL': return String(cfg.system.maxParallel);
    case 'AGENT_MAX_CONCURRENT': return String(cfg.system.agentMaxConcurrent);
    case 'CONFLICT_STRATEGY': return cfg.system.conflictStrategy;
    case 'PUSH_ENABLED': return cfg.system.pushEnabled ? '1' : '0';
    case 'REQUIRE_MENTION': return cfg.system.requireMention ? '1' : '0';
    case 'PATROL_DEFAULT_INTERVAL_MIN': return cfg.env[key]?.value || '10';
    case 'PATROL_WORK_START': return cfg.env[key]?.value || '09:30';
    case 'PATROL_WORK_END': return cfg.env[key]?.value || '18:30';
    case 'PATROL_WEEKDAYS_ONLY': return cfg.env[key]?.value !== '0' ? '1' : '0';
    case 'PRODUCT_REPLY_MAX_CHARS': return cfg.env[key]?.value || '200';
    default: return cfg.env[key]?.value ?? '';
  }
}

export function SettingsPage({
  tab,
  setTab,
  config,
  runtime,
  desktopPrefs,
  backups,
  repoRoot,
  appVersion = '',
  electronVersion = '',
  platform = '',
  updateState = null,
  onCheckUpdates,
  onOpenUpdateModal,
  onOpenReleasePage,
  onOpenChangelog,
  isPackaged = false,
  discovered = null,
  legacyFocusSeq = 0,
  templateFocusSeq = 0,
  policyPushFocusSeq = 0,
  restarting = false,
  onRestartCore,
  onConfigUpdated,
  onPrefsUpdated,
  onOpenKnownPath,
  onNavigate,
  patrolSummary,
  onReloadAll,
}: SettingsPageProps) {
  const activeTab: SettingsTab = tab === 'legacy' ? 'data' : tab;

  useEffect(() => {
    document.querySelector('.content-scroll')?.scrollTo(0, 0);
    setSaveFeedback(null);
  }, [activeTab]);

  const isLocalSource = (src?: string) => src === '.env.local' || src === 'config/local.env';

  // 配置状态与实时自动保存引擎
  const [targetMode, setTargetMode] = useState<'auto' | 'local'>(() => (
    isLocalSource(config.env.PORT?.source) || isLocalSource(config.env.HOST?.source) ? 'local' : 'auto'
  ));
  const [port, setPort] = useState(String(config.system.port));
  const [host, setHost] = useState<'0.0.0.0' | '127.0.0.1'>(
    config.system.host === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
  );
  const [publicBaseUrl, setPublicBaseUrl] = useState(config.system.publicBaseUrl || '');
  const [multi, setMulti] = useState(config.system.channels.length > 1);
  const [selectedChannels, setSelectedChannels] = useState<string[]>(config.system.channels);
  const [selectedExtensions, setSelectedExtensions] = useState<string[]>(config.system.extensions);
  const [selectedTrackers, setSelectedTrackers] = useState<string[]>(config.system.trackers);
  const [agentBackend, setAgentBackend] = useState(config.system.agentBackend);
  const [pushEnabled, setPushEnabled] = useState(config.system.pushEnabled);
  const [requireMention, setRequireMention] = useState(config.system.requireMention);
  const [maxParallel, setMaxParallel] = useState(String(config.system.maxParallel));
  const [agentMaxConcurrent, setAgentMaxConcurrent] = useState(String(config.system.agentMaxConcurrent));
  const [conflictStrategy, setConflictStrategy] = useState(config.system.conflictStrategy);

  const [portProbeText, setPortProbeText] = useState('');
  const [portError, setPortError] = useState('');
  const [publicUrlError, setPublicUrlError] = useState('');
  const [saveFeedback, setSaveFeedback] = useState<{ kind: 'ok' | 'danger' | 'warn'; text: string } | null>(null);
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [lastSavedInstant, setLastSavedInstant] = useState(false);
  const [restartPromptDismissed, setRestartPromptDismissed] = useState(false);

  // 旧版源码只读预览与导入执行
  const [legacyDir, setLegacyDir] = useState(desktopPrefs.lastLegacySourceDir || (isPackaged ? '' : repoRoot));
  const [legacyLoading, setLegacyLoading] = useState(false);
  const [legacyImporting, setLegacyImporting] = useState(false);
  const [legacyPreview, setLegacyPreview] = useState<LegacyPreviewResult | null>(null);
  const [legacyStateKeys, setLegacyStateKeys] = useState<string[]>([]);
  const [legacyOverwrite, setLegacyOverwrite] = useState(false);
  const [legacyConfirmMira, setLegacyConfirmMira] = useState(false);

  // 脱敏团队模板导出/导入 & 脱敏诊断包
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateExportPreview, setTemplateExportPreview] = useState<{ template: TeamTemplateData; jsonText: string } | null>(null);
  const [templateImportPreview, setTemplateImportPreview] = useState<TemplateImportPreview | null>(null);
  const [templateImportMode, setTemplateImportMode] = useState<'merge' | 'replace'>('merge');
  const [diagBusy, setDiagBusy] = useState(false);
  const templateSectionRef = useRef<HTMLDivElement>(null);

  // 扩展参数与 adev 连通检测（M3）
  const [patrolInterval, setPatrolInterval] = useState(config.env.PATROL_DEFAULT_INTERVAL_MIN?.value || '10');
  const [patrolWorkStart, setPatrolWorkStart] = useState(config.env.PATROL_WORK_START?.value || '09:30');
  const [patrolWorkEnd, setPatrolWorkEnd] = useState(config.env.PATROL_WORK_END?.value || '18:30');
  const [patrolWeekdaysOnly, setPatrolWeekdaysOnly] = useState(config.env.PATROL_WEEKDAYS_ONLY?.value !== '0');
  const [productReplyMaxChars, setProductReplyMaxChars] = useState(config.env.PRODUCT_REPLY_MAX_CHARS?.value || '200');
  const [adevTesting, setAdevTesting] = useState(false);
  const [adevResult, setAdevResult] = useState<AdevTestResult | null>(null);

  // 脱敏文件预览、目录迁移与备份恢复交互
  const [previewFileKey, setPreviewFileKey] = useState<'app' | 'secrets' | 'local' | 'agents' | 'groups' | 'desktop'>(() => (
    config.layout === 'legacy-root' ? 'secrets' : 'app'
  ));
  const [migrationPreview, setMigrationPreview] = useState<LayoutMigrationPreview | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<BackupManifest | null>(null);
  const [confirmPruneOpen, setConfirmPruneOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [showAllBackups, setShowAllBackups] = useState(false);
  const [legacyExpanded, setLegacyExpanded] = useState(legacyFocusSeq > 0);
  const legacyDetailsRef = useRef<HTMLDetailsElement>(null);
  const pushRowRef = useRef<HTMLDivElement>(null);
  const [highlightPushRow, setHighlightPushRow] = useState(false);

  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;
  const targetModeRef = useRef(targetMode);
  targetModeRef.current = targetMode;
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightSavesRef = useRef(0);
  const portFocusedRef = useRef(false);
  const publicUrlFocusedRef = useRef(false);
  const prevPendingRestartRef = useRef(Boolean(runtime.pendingRestart));

  useEffect(() => {
    if (legacyFocusSeq <= 0) return;
    setLegacyExpanded(true);
    const timer = window.setTimeout(() => {
      legacyDetailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [legacyFocusSeq]);

  useEffect(() => {
    if (templateFocusSeq <= 0) return;
    const timer = window.setTimeout(() => {
      templateSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [templateFocusSeq]);

  useEffect(() => {
    if (policyPushFocusSeq <= 0) return;
    setHighlightPushRow(true);
    const scrollTimer = window.setTimeout(() => {
      pushRowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
    const highlightTimer = window.setTimeout(() => {
      setHighlightPushRow(false);
    }, 2400);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(highlightTimer);
    };
  }, [policyPushFocusSeq]);

  function syncDraftFromConfig(nextCfg: ConfigurationSnapshot, { forceInputs = false } = {}) {
    setTargetMode(isLocalSource(nextCfg.env.PORT?.source) || isLocalSource(nextCfg.env.HOST?.source) ? 'local' : 'auto');
    if (forceInputs || !portFocusedRef.current) {
      setPort(String(nextCfg.system.port));
    }
    setHost(nextCfg.system.host === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0');
    if (forceInputs || !publicUrlFocusedRef.current) {
      setPublicBaseUrl(nextCfg.system.publicBaseUrl || '');
    }
    setSelectedChannels(nextCfg.system.channels);
    setMulti((prev) => (nextCfg.system.channels.length > 1 ? true : prev));
    setSelectedExtensions(nextCfg.system.extensions);
    setSelectedTrackers(nextCfg.system.trackers);
    setAgentBackend(nextCfg.system.agentBackend);
    setPushEnabled(nextCfg.system.pushEnabled);
    setRequireMention(nextCfg.system.requireMention);
    setMaxParallel(String(nextCfg.system.maxParallel));
    setAgentMaxConcurrent(String(nextCfg.system.agentMaxConcurrent));
    setConflictStrategy(nextCfg.system.conflictStrategy);
    setPatrolInterval(nextCfg.env.PATROL_DEFAULT_INTERVAL_MIN?.value || '10');
    setPatrolWorkStart(nextCfg.env.PATROL_WORK_START?.value || '09:30');
    setPatrolWorkEnd(nextCfg.env.PATROL_WORK_END?.value || '18:30');
    setPatrolWeekdaysOnly(nextCfg.env.PATROL_WEEKDAYS_ONLY?.value !== '0');
    setProductReplyMaxChars(nextCfg.env.PRODUCT_REPLY_MAX_CHARS?.value || '200');
  }

  useEffect(() => {
    syncDraftFromConfig(config);
    if (config.layout === 'legacy-root' && previewFileKey === 'app') {
      setPreviewFileKey('secrets');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    opts: { tab: SettingsTab; targetOverride?: 'auto' | 'local'; reason: string },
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

      const target = opts.targetOverride
        ?? (opts.tab === 'network'
          ? targetModeRef.current
          : (changedKeys.some((key) => isLocalSource(cur.env[key]?.source)) ? 'local' : 'auto'));

      inFlightSavesRef.current += 1;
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
          syncDraftFromConfig(latestConfigRef.current, { forceInputs: true });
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
        const needsRestart = changedKeys.some((k) => k !== 'PUBLIC_BASE_URL');
        const nextStatus = res.runtimeState?.status ?? runtime.status;
        const activeNow = nextStatus === 'running' || nextStatus === 'starting';
        if (needsRestart && activeNow) {
          setRestartPromptDismissed(false);
          setLastSavedInstant(false);
        } else {
          setLastSavedInstant(changedKeys.every((k) => k === 'PUBLIC_BASE_URL'));
        }
        setAutoSaveState('saved');
      } catch (e) {
        syncDraftFromConfig(latestConfigRef.current, { forceInputs: true });
        setAutoSaveState('error');
        setSaveFeedback({ kind: 'danger', text: `自动保存失败：${e instanceof Error ? e.message : String(e)}` });
      } finally {
        inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1);
      }
    });
    saveQueueRef.current = task.catch(() => {});
    return task;
  }

  function commitPort(rawVal: string) {
    const trimmed = rawVal.trim();
    const fallbackPort = String(latestConfigRef.current.system.port);
    if (!trimmed) {
      setPort(fallbackPort);
      setPortError('');
      return;
    }
    const parsed = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      setPortError('端口需为 1–65535 之间的有效整数');
      return;
    }
    setPortError('');
    setPort(String(parsed));
    if (String(parsed) !== fallbackPort || !latestConfigRef.current.hasAnyConfigFile) {
      void queueAutoSave({ PORT: String(parsed) }, { tab: 'network', reason: 'settings-network-save' });
    }
  }

  function commitPublicBaseUrl(rawVal: string) {
    const normalized = normalizePublicBaseUrl(rawVal);
    if (normalized) {
      try {
        const u = new URL(normalized);
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
          setPublicUrlError('请输入有效的 http:// 或 https:// 地址（不含用户名或密码）');
          return;
        }
      } catch {
        setPublicUrlError('请输入有效的 http:// 或 https:// 地址');
        return;
      }
    }
    setPublicUrlError('');
    setPublicBaseUrl(normalized);
    if (normalized !== (latestConfigRef.current.system.publicBaseUrl || '')) {
      void queueAutoSave({ PUBLIC_BASE_URL: normalized }, { tab: 'network', reason: 'settings-network-save' });
    }
  }

  function handleSelectTab(next: SettingsTab) {
    if (next === activeTab) return;
    if (activeTab === 'network') {
      portFocusedRef.current = false;
      publicUrlFocusedRef.current = false;
      commitPort(port);
      commitPublicBaseUrl(publicBaseUrl);
    }
    setTab(next);
  }

  async function handleRestartNow() {
    setSaveFeedback(null);
    await onRestartCore();
    setRestartPromptDismissed(false);
    setSaveFeedback({ kind: 'ok', text: '后台服务已重启，最新配置已生效。' });
  }

  const isCoreActive = runtime.status === 'running' || runtime.status === 'starting';
  const showRestartBanner = Boolean(runtime.pendingRestart && isCoreActive && !restartPromptDismissed);

  function renderAutoSaveBadge(allowInstantSavedLabel = false) {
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
      if (allowInstantSavedLabel || lastSavedInstant) {
        return <span className="pill ok">已自动保存 · 即时生效</span>;
      }
      return <span className="pill ok">{isCoreActive ? '已自动保存' : '已自动保存 · 启动服务时生效'}</span>;
    }
    return <span className="pill ok">修改自动保存</span>;
  }

  async function handleInspectPort() {
    setPortProbeText('正在只读检测当前端口...');
    try {
      const res = await window.chatDevDesktop.inspectPort();
      if (res.available) {
        setPortProbeText(`端口 ${res.port} 当前空闲可用。`);
      } else {
        const o = res.owner;
        setPortProbeText(
          `端口 ${res.port} 已被占用（PID=${o?.pid ?? '未知'}，进程=${o?.processName || '未知'}${o?.isChatDevAgent ? '，识别为已有 ChatBotLink / 旧版实例' : ''}）。点击上方推荐端口一键切换即可。`,
        );
      }
    } catch (e) {
      setPortProbeText(`检测端口占用异常：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function handleRunLegacyPreview(dirOverride?: string) {
    const dir = (dirOverride ?? legacyDir).trim();
    setLegacyLoading(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.previewLegacy(dir);
      setLegacyPreview(res);
      setLegacyStateKeys([]);
      setLegacyConfirmMira(false);
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `预览旧版目录失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setLegacyLoading(false);
    }
  }

  async function handleImportLegacy() {
    if (!legacyPreview?.ok) return;
    setLegacyImporting(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.importLegacy({
        sourceDir: legacyPreview.resolvedCoreDir || legacyDir.trim(),
        overwriteExisting: legacyOverwrite,
        includeStateKeys: legacyStateKeys,
        confirmMiraWatchHandoff: legacyConfirmMira,
      });
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '导入旧版配置失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      const bk = res.importResult?.backupId ? `（备份编号 ${res.importResult.backupId}，支持随时回退）` : '';
      const warnCount = res.importResult?.warnings?.length || 0;
      setSaveFeedback({
        kind: warnCount > 0 ? 'warn' : 'ok',
        text: `已从旧版源码安全导入到当前数据目录${bk}。原目录文件未做任何修改；${warnCount > 0 ? '部分连接保持未启用状态，请前往「连接管理」核对后开启。' : '请核对群、仓库路径与连接状态后启动服务。'}`,
      });
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `导入旧版配置异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setLegacyImporting(false);
    }
  }

  async function handlePreviewTemplateExport() {
    setTemplateBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.exportTemplatePreview();
      if (!res.ok || !res.template || !res.jsonText) {
        setSaveFeedback({ kind: 'danger', text: res.error || '生成脱敏团队模板失败' });
        return;
      }
      setTemplateExportPreview({ template: res.template, jsonText: res.jsonText });
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `预览脱敏模板失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTemplateBusy(false);
    }
  }

  async function handleExportTemplateFile() {
    setTemplateBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.exportTemplateFile();
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '导出模板失败' });
        return;
      }
      if (!res.canceled) {
        setSaveFeedback({
          kind: 'ok',
          text: `已导出脱敏团队模板至：${res.filePath}（包含 ${res.summary?.connectionCount ?? 0} 条连接骨架与 ${res.summary?.projectCount ?? 0} 个项目代号，已剔除所有凭证与本机路径）`,
        });
      }
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `导出团队模板异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTemplateBusy(false);
    }
  }

  async function handlePickTemplateImport() {
    setTemplateBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.pickAndPreviewTemplate();
      if (res.canceled) return;
      setTemplateImportPreview(res);
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '模板校验失败' });
      }
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `读取团队模板异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTemplateBusy(false);
    }
  }

  async function handleApplyTemplateImport() {
    if (!templateImportPreview?.ok || !templateImportPreview.template) return;
    setTemplateBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.applyTemplateImport({
        template: templateImportPreview.template,
        mode: templateImportMode,
      });
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '导入团队模板失败' });
        return;
      }
      setTemplateImportPreview(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      const bk = res.importResult?.backupId ? `（备份 ${res.importResult.backupId}）` : '';
      setSaveFeedback({
        kind: 'ok',
        text: `已导入团队模板${bk}：新建 ${res.importResult?.importedConnections.length ?? 0} 条连接草稿与 ${res.importResult?.importedProjects.length ?? 0} 个项目。请前往「连接管理」绑定线上机器人与本地 Bot，并在「项目管理」配置本机仓库目录。`,
      });
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `导入团队模板异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTemplateBusy(false);
    }
  }

  async function handleExportDiagnostics() {
    setDiagBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.exportDiagnostics();
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '导出诊断包失败' });
        return;
      }
      if (!res.canceled) {
        setSaveFeedback({
          kind: 'ok',
          text: `已导出脱敏诊断包：${res.filePath}（含 ${res.fileNames?.length ?? 0} 个脱敏文件；已排除明文密钥、完整提示词、图片附件与群聊正文）`,
        });
      }
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `导出诊断包异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setDiagBusy(false);
    }
  }

  async function handlePickLegacyDir() {
    try {
      const res = await window.chatDevDesktop.pickDirectory({
        title: '选择 ChatBotLink / 旧版 ChatDevAgent 项目根目录或 core/ 目录',
        defaultPath: legacyDir || (isPackaged ? undefined : repoRoot),
      });
      if (!res.canceled && res.path) {
        setLegacyDir(res.path);
        await handleRunLegacyPreview(res.path);
      }
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `选择旧版目录失败：${e instanceof Error ? e.message : String(e)}` });
    }
  }

  async function handleUpdatePref(patch: Partial<DesktopPrefs>) {
    try {
      const next = await window.chatDevDesktop.updateDesktopPrefs(patch);
      onPrefsUpdated(next);
    } catch {
      setSaveFeedback({ kind: 'danger', text: '无法保存偏好，请检查数据目录是否可写。' });
    }
  }

  async function handleRollback(backupId: string) {
    setBackupBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.rollbackBackup(backupId);
      setRollbackTarget(null);
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '回退失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setSaveFeedback({ kind: 'ok', text: `已恢复备份 ${backupId}，回退前当前配置已另存保护备份。` });
    } catch (e) {
      setRollbackTarget(null);
      setSaveFeedback({ kind: 'danger', text: `恢复备份异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleCreateBackup() {
    setBackupBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.createBackup('manual-backup');
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '创建备份失败' });
        return;
      }
      if (res.backups) {
        onConfigUpdated({ config, backups: res.backups, runtimeState: runtime });
      } else {
        onReloadAll();
      }
      setSaveFeedback({ kind: 'ok', text: `已创建手动备份：${res.backup?.id || '最新快照'}` });
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `创建备份异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleConfirmPrune() {
    setBackupBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.pruneBackups(10);
      setConfirmPruneOpen(false);
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '清理旧备份失败' });
        return;
      }
      if (res.backups) {
        onConfigUpdated({ config, backups: res.backups, runtimeState: runtime });
      } else {
        onReloadAll();
      }
      setSaveFeedback({ kind: 'ok', text: `已清理 ${res.removedCount ?? 0} 份旧备份，保留最新 ${res.keptCount ?? 10} 份。` });
    } catch (e) {
      setConfirmPruneOpen(false);
      setSaveFeedback({ kind: 'danger', text: `清理旧备份异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBackupBusy(false);
    }
  }

  async function handlePreviewLayoutMigration() {
    setMigrationBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.previewLayoutMigration();
      setMigrationPreview(res);
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `预览目录迁移失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setMigrationBusy(false);
    }
  }

  async function handleApplyLayoutMigration(restartNow = false) {
    setMigrationBusy(true);
    setSaveFeedback(null);
    try {
      const res = await window.chatDevDesktop.applyLayoutMigration({ removeLegacy: true, restartNow });
      if (!res.ok) {
        setSaveFeedback({ kind: 'danger', text: res.error || '配置目录迁移失败' });
        return;
      }
      setMigrationPreview(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setPreviewFileKey('app');
      const backupTip = res.migration?.backupId ? `（已自动备份 ${res.migration.backupId}）` : '';
      const restartTip = restartNow ? '，已触发平滑重启。' : (res.runtimeState?.pendingRestart ? '，重启本机服务后按新目录生效。' : '。');
      setSaveFeedback({
        kind: 'ok',
        text: `已将散落配置安全整理到 config/ 目录${backupTip}${restartTip}`,
      });
    } catch (e) {
      setSaveFeedback({ kind: 'danger', text: `应用目录迁移异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setMigrationBusy(false);
    }
  }

  const previewContent = config.previews?.[previewFileKey];
  const displayedBackups = showAllBackups ? backups : backups.slice(0, 15);

  return (
    <div className="settings-layout">
      {/* 左侧按模块清晰分类子导航 */}
      <nav className="subnav">
        {[
          { id: 'platforms' as const, label: '平台助手', icon: Radio },
          { id: 'appearance' as const, label: '外观主题', icon: Palette },
          { id: 'network' as const, label: '网络服务', icon: Network },
          { id: 'policy' as const, label: '消息策略', icon: Sliders },
          { id: 'modules' as const, label: '扩展模块', icon: Puzzle },
          { id: 'desktop' as const, label: '桌面托盘', icon: Monitor },
          { id: 'data' as const, label: '数据迁移', icon: Database },
          { id: 'about' as const, label: '关于应用', icon: Info },
        ].map((item) => {
          const Icon = item.icon;
          const showRestartDot = Boolean(runtime.pendingRestart && isCoreActive && item.id === activeTab);
          return (
            <button
              key={item.id}
              type="button"
              className={`subnav-item ${activeTab === item.id ? 'active' : ''}`}
              onClick={() => handleSelectTab(item.id)}
            >
              <Icon size={15} />
              <span>{item.label}</span>
              {showRestartDot && <span className="dirty-dot" title="已自动保存，重启后台服务后生效" />}
            </button>
          );
        })}
      </nav>

      {/* 右侧对应配置模块 */}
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
            <div className="row-between">
              <span>{saveFeedback.text}</span>
              {saveFeedback.kind === 'warn' && saveFeedback.text.includes('冲突') && (
                <button className="btn btn-sm" onClick={onReloadAll}>重载磁盘配置</button>
              )}
            </div>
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

        {activeTab === 'platforms' && (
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
                    void queueAutoSave({ CHANNELS: trimmed.join(',') }, { tab: 'platforms', reason: 'settings-platforms-save' });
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
                          void queueAutoSave({ CHANNELS: next.join(',') }, { tab: 'platforms', reason: 'settings-platforms-save' });
                        } else {
                          const next = [...selectedChannels, id];
                          setSelectedChannels(next);
                          void queueAutoSave({ CHANNELS: next.join(',') }, { tab: 'platforms', reason: 'settings-platforms-save' });
                        }
                      } else {
                        const next = [id];
                        setSelectedChannels(next);
                        void queueAutoSave({ CHANNELS: next.join(',') }, { tab: 'platforms', reason: 'settings-platforms-save' });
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
                    void queueAutoSave({ AGENT_BACKEND: id }, { tab: 'platforms', reason: 'settings-platforms-save' });
                  }} />
                ))}
              </div>
              <p className="secondary">新连接使用所选工具。已有固定绑定不会自动更换，可在连接管理中换绑。</p>
              {!['mira', 'openbot'].includes(agentBackend) && <div className="alert warn">该工具仅支持已有配置。新建连接和自动查找需要选择 Mira 或 OpenBot。</div>}
              <div className="autosave-hint settings-save">
                更改自动保存并留档备份；调整平台或本地助手后需重启后台服务生效。
              </div>
            </div>
          </div>
        )}

        {/* 模块 1：服务与网络 */}
        {activeTab === 'network' && (
          <div className="card">
            <div className="card-header">
              <div className="row">
                <h3 className="card-title"><Network size={15} /> 服务与网络</h3>
                {renderAutoSaveBadge(true)}
              </div>
              <div className="row">
                <button className="btn btn-sm" onClick={() => void handleInspectPort()}>检测端口占用</button>
              </div>
            </div>
            <div className="card-body stack">
              {portProbeText && <div className="alert info" style={{ padding: '9px 12px' }}>{portProbeText}</div>}

              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>允许访问的范围</div>
                  <div className="muted" style={{ fontSize: 12 }}>{config.system.channels.includes('weaver-oa') ? '接收来自 OA 服务器的消息时，请允许局域网访问。' : '仅在其他设备需要访问这台电脑时开启局域网访问。'}</div>
                </div>
                <SegmentedControl
                  options={[
                    { value: '0.0.0.0', label: '局域网可达 (0.0.0.0)' },
                    { value: '127.0.0.1', label: '仅本机 (127.0.0.1)' },
                  ]}
                  value={host}
                  onChange={(next) => {
                    setHost(next);
                    void queueAutoSave({ HOST: next }, { tab: 'network', reason: 'settings-network-save' });
                  }}
                />
              </div>

              <div className="stack-sm">
                <div style={{ fontWeight: 600 }}>服务端口</div>
                <div className="row-wrap">
                  {PORT_PRESETS.map((p) => (
                    <ChipToggle key={p} selected={port === p} label={p} onClick={() => {
                      setPortError('');
                      setPort(p);
                      void queueAutoSave({ PORT: p }, { tab: 'network', reason: 'settings-network-save' });
                    }} />
                  ))}
                  <input
                    value={port}
                    onChange={(e) => {
                      setPortError('');
                      setPort(e.target.value.replace(/[^0-9]/g, ''));
                    }}
                    onFocus={() => { portFocusedRef.current = true; }}
                    onBlur={() => {
                      portFocusedRef.current = false;
                      commitPort(port);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.currentTarget.blur();
                      }
                    }}
                    placeholder="自定义端口"
                    className="mono input-compact"
                    style={{ width: 112 }}
                  />
                </div>
                {portError && <div className="field-error">{portError}</div>}
                <div className="muted" style={{ fontSize: 12 }}>
                  {config.system.channels.includes('weaver-oa') ? '更换端口后，请同步更新 OA 后台的回调地址（输入后失焦或按 Enter 自动保存，重启生效）。' : '更换端口后，请同步更新使用本机服务的客户端（输入后失焦或按 Enter 自动保存，重启生效）。'}
                </div>
              </div>

              <div className="field">
                <label>外网回调地址（内网穿透 · PUBLIC_BASE_URL）</label>
                <input
                  value={publicBaseUrl}
                  onChange={(e) => {
                    setPublicUrlError('');
                    setPublicBaseUrl(e.target.value);
                  }}
                  onFocus={() => { publicUrlFocusedRef.current = true; }}
                  onBlur={() => {
                    publicUrlFocusedRef.current = false;
                    commitPublicBaseUrl(publicBaseUrl);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.currentTarget.blur();
                    }
                  }}
                  placeholder="https://your-domain.example.com（如 Tailscale Funnel / Cloudflare Tunnel / ngrok / frp）"
                  className="mono"
                />
                {publicUrlError && <div className="field-error">{publicUrlError}</div>}
                <span className="field-hint">
                  本地接入泛微 OA 回调需通过内网穿透将本机端口（{port || config.system.port}）映射到公网 HTTPS 地址；输入后失焦或按 Enter 自动保存并即时生效（无需重启服务）。
                </span>
                {Boolean(discovered?.publicTunnels?.length) && (
                  <div className="row-wrap" style={{ marginTop: 4 }}>
                    <span className="muted" style={{ fontSize: 12 }}>检测到本机穿透通道：</span>
                    {discovered!.publicTunnels!.map((t) => {
                      const applied = normalizePublicBaseUrl(publicBaseUrl) === normalizePublicBaseUrl(t.url);
                      return (
                        <button
                          key={t.url}
                          type="button"
                          className="btn btn-sm"
                          disabled={applied}
                          onClick={() => {
                            const normalized = normalizePublicBaseUrl(t.url);
                            setPublicUrlError('');
                            setPublicBaseUrl(normalized);
                            void queueAutoSave({ PUBLIC_BASE_URL: normalized }, { tab: 'network', reason: 'settings-network-save' });
                          }}
                        >
                          {applied ? `已填入：${t.url}` : `填入：${t.label}`}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="row-between settings-save">
                <details className="config-preview">
                  <summary>高级 · 保存位置</summary>
                  <SegmentedControl
                    options={config.layout === 'legacy-root'
                      ? [{ value: 'auto', label: '.env（标准）' }, { value: 'local', label: '.env.local（本机覆盖）' }]
                      : [{ value: 'auto', label: 'config/app.json（标准）' }, { value: 'local', label: 'config/local.env（本机覆盖）' }]}
                    value={targetMode}
                    onChange={setTargetMode}
                  />
                </details>
                <span className="autosave-hint">服务端口与访问范围修改后需重启生效；外网回调地址保存即生效。</span>
              </div>
            </div>
          </div>
        )}

        {/* 模块 2：消息与并发策略 */}
        {activeTab === 'policy' && (
          <div className="card">
            <div className="card-header">
              <div className="row">
                <h3 className="card-title"><Sliders size={15} /> 消息与并发</h3>
                {renderAutoSaveBadge()}
              </div>
            </div>
            <div className="card-body stack">
              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>整台电脑同时处理的任务数</div>
                  <div className="muted" style={{ fontSize: 12 }}>同一时刻整台电脑允许并行执行的最大任务数。</div>
                </div>
                <SegmentedControl
                  options={withCurrentOption(['1', '2', '3', '5'], maxParallel, (v) => `${v} 任务`)}
                  value={maxParallel}
                  onChange={(next) => {
                    setMaxParallel(next);
                    void queueAutoSave({ MAX_PARALLEL: next }, { tab: 'policy', reason: 'settings-policy-save' });
                  }}
                />
              </div>

              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>每个助手同时处理的任务数</div>
                  <div className="muted" style={{ fontSize: 12 }}>通用全局上限；Mira 聊天窗口与 OpenBot 默认单连接 1 并发，除非在单连接高级设置中单独覆写。</div>
                </div>
                <SegmentedControl
                  options={withCurrentOption(['1', '2', '3'], agentMaxConcurrent, (v) => `${v} 并发`)}
                  value={agentMaxConcurrent}
                  onChange={(next) => {
                    setAgentMaxConcurrent(next);
                    void queueAutoSave({ AGENT_MAX_CONCURRENT: next }, { tab: 'policy', reason: 'settings-policy-save' });
                  }}
                />
              </div>

              <div className="stack-sm">
                <div style={{ fontWeight: 600 }}>多项任务同时修改代码时</div>
                <div className="grid-3">
                  <OptionCard
                    selected={conflictStrategy === 'auto'}
                    title="自动判断"
                    description="检测到任务并行时提醒使用独立工作区。"
                    onClick={() => {
                      setConflictStrategy('auto');
                      void queueAutoSave({ CONFLICT_STRATEGY: 'auto' }, { tab: 'policy', reason: 'settings-policy-save' });
                    }}
                  />
                  <OptionCard
                    selected={conflictStrategy === 'a'}
                    title="同项目排队"
                    description="同一业务项目的多个写任务强制排队串行执行。"
                    onClick={() => {
                      setConflictStrategy('a');
                      void queueAutoSave({ CONFLICT_STRATEGY: 'a' }, { tab: 'policy', reason: 'settings-policy-save' });
                    }}
                  />
                  <OptionCard
                    selected={conflictStrategy === 'b'}
                    title="始终提醒"
                    description="提醒使用独立工作区，并在提交前检查冲突。"
                    onClick={() => {
                      setConflictStrategy('b');
                      void queueAutoSave({ CONFLICT_STRATEGY: 'b' }, { tab: 'policy', reason: 'settings-policy-save' });
                    }}
                  />
                </div>
              </div>

              <div
                ref={pushRowRef}
                id="policy-push-row"
                className={`switch-row ${highlightPushRow ? 'policy-highlight' : ''}`}
              >
                <div>
                  <div style={{ fontWeight: 600 }}>将回复发回原群聊</div>
                  <div className="muted" style={{ fontSize: 12 }}>开启后自动将助手回复发回原群聊；关闭后进入演练模式，仅本地处理不向群内发送消息。</div>
                </div>
                <ToggleSwitch
                  checked={pushEnabled}
                  onChange={(next) => {
                    setPushEnabled(next);
                    void queueAutoSave({ PUSH_ENABLED: next ? '1' : '0' }, { tab: 'policy', reason: 'settings-policy-save' });
                  }}
                />
              </div>

              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>仅在群里被 @ 时回复</div>
                  <div className="muted" style={{ fontSize: 12 }}>开启后未 @ 机器人的群聊消息只静默记入上下文历史；私聊始终免 @。</div>
                </div>
                <ToggleSwitch
                  checked={requireMention}
                  onChange={(next) => {
                    setRequireMention(next);
                    void queueAutoSave({ REQUIRE_MENTION: next ? '1' : '0' }, { tab: 'policy', reason: 'settings-policy-save' });
                  }}
                />
              </div>

              <div className="autosave-hint settings-save">
                所有策略修改自动保存并自动备份旧文件，重启后台服务后生效。
              </div>
            </div>
          </div>
        )}

        {/* 模块 3：扩展与任务源（分模块独立卡片：任务源 / 缺陷巡检 / 产品需求管理） */}
        {activeTab === 'modules' && (() => {
          const adevOn = selectedTrackers.includes('adev');
          const patrolOn = selectedExtensions.includes('autofix-patrol');
          const productOn = selectedExtensions.includes('product-workflow');

          const toggleExtension = (extId: string, enable: boolean) => {
            const next = enable
              ? (selectedExtensions.includes(extId) ? selectedExtensions : [...selectedExtensions, extId])
              : selectedExtensions.filter((x) => x !== extId);
            setSelectedExtensions(next);
            void queueAutoSave({ EXTENSIONS: next.join(',') }, { tab: 'modules', reason: 'settings-modules-save' });
          };

          const toggleTracker = (trId: string, enable: boolean) => {
            const next = enable
              ? (selectedTrackers.includes(trId) ? selectedTrackers : [...selectedTrackers, trId])
              : selectedTrackers.filter((x) => x !== trId);
            setSelectedTrackers(next);
            void queueAutoSave({ TRACKERS: next.join(',') }, { tab: 'modules', reason: 'settings-modules-save' });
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
            void queueAutoSave({ PATROL_DEFAULT_INTERVAL_MIN: clean }, { tab: 'modules', reason: 'settings-modules-save' });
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

              {/* 1. 任务系统：敏捷系统 adev */}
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

              {/* 2. 功能扩展：缺陷巡检 autofix-patrol */}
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
                            void queueAutoSave({ PATROL_DEFAULT_INTERVAL_MIN: next }, { tab: 'modules', reason: 'settings-modules-save' });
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
                              void queueAutoSave({ PATROL_WORK_START: val }, { tab: 'modules', reason: 'settings-modules-save' });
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
                              void queueAutoSave({ PATROL_WORK_END: val }, { tab: 'modules', reason: 'settings-modules-save' });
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
                          void queueAutoSave({ PATROL_WEEKDAYS_ONLY: next ? '1' : '0' }, { tab: 'modules', reason: 'settings-modules-save' });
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

              {/* 3. 功能扩展：产品需求管理 product-workflow */}
              <section className={`card module-card ${productOn ? 'enabled' : ''}`}>
                <div className="card-header module-card-head">
                  <div className="row" style={{ gap: 10 }}>
                    <div className={`module-card-icon ${productOn ? 'active' : ''}`}>
                      <ClipboardList size={16} />
                    </div>
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>产品需求管理 · product-workflow</strong>
                        <span className="pill">功能扩展</span>
                        <span className={`pill ${productOn ? 'ok' : ''}`}>{productOn ? '已开启' : '未开启'}</span>
                      </div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        为启用该扩展的产品助手注入需求池上下文，支持 /reqs 群控查询与外发字数限制。
                      </div>
                    </div>
                  </div>
                  <ToggleSwitch
                    ariaLabel="开启产品需求管理扩展"
                    checked={productOn}
                    onChange={(next) => toggleExtension('product-workflow', next)}
                  />
                </div>
                {productOn && (
                  <div className="card-body">
                    <div className="switch-row">
                      <div>
                        <div style={{ fontWeight: 600 }}>产品助手群回复字数上限</div>
                        <div className="muted" style={{ fontSize: 12 }}>只限制外发群聊的简短回复字数，不影响后台分析。</div>
                      </div>
                      <SegmentedControl
                        options={withCurrentOption(['150', '200', '300'], productReplyMaxChars, (n) => `${n} 字`)}
                        value={productReplyMaxChars}
                        onChange={(next) => {
                          setProductReplyMaxChars(next);
                          void queueAutoSave({ PRODUCT_REPLY_MAX_CHARS: next }, { tab: 'modules', reason: 'settings-modules-save' });
                        }}
                      />
                    </div>
                  </div>
                )}
              </section>

              <div className="autosave-hint settings-save">
                扩展开关与默认策略修改后自动保存并留档备份，重启后台服务后生效；单条巡检任务的启停、时间修改与立即执行在「缺陷巡检」页面实时生效。
              </div>
            </div>
          );
        })()}

        {/* 模块 5：桌面与托盘偏好 */}
        {activeTab === 'desktop' && (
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
        )}

        {/* 模块 6：数据与迁移（数据目录、历史备份、旧版配置只读预览） */}
        {activeTab === 'data' && (
          <div className="stack">
            <div className="card">
              <div className="card-header">
                <h3 className="card-title"><Database size={15} /> 数据与配置目录</h3>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={diagBusy}
                    onClick={() => void handleExportDiagnostics()}
                    title="导出脱敏后的配置、状态快照与日志摘要 ZIP（不含明文密钥、提示词与聊天正文）"
                  >
                    <Download size={13} /> {diagBusy ? '打包中...' : '导出脱敏诊断包'}
                  </button>
                  <button className="btn btn-sm" onClick={() => onOpenKnownPath('config')}><FolderOpen size={13} /> 配置目录</button>
                  <button className="btn btn-sm" onClick={() => onOpenKnownPath('home')}>数据根目录</button>
                  <button className="btn btn-sm" onClick={() => onOpenKnownPath('logs')}>日志目录</button>
                  <button className="btn btn-sm" onClick={() => onOpenKnownPath('backups')}>备份目录</button>
                  <button className="btn btn-sm" onClick={onReloadAll}><RefreshCw size={13} /> 重新扫描</button>
                </div>
              </div>
              <div className="card-body stack-sm">
                <div className="row-between">
                  <div className="stack-xs">
                    <span className="mono muted">{config.configDir}</span>
                    <span className="muted" style={{ fontSize: 11.5 }}>根目录：{config.homeDir}</span>
                  </div>
                  <span className={`pill ${config.layout === 'config-dir' ? 'ok' : (config.needsMigration ? 'warn' : '')}`}>
                    {config.layout === 'config-dir'
                      ? '统一 config/ 目录'
                      : (config.layout === 'mixed' ? '混合布局（待整理）' : (config.layout === 'legacy-root' ? '旧版根目录布局' : '未初始化'))}
                  </span>
                </div>
                <details className="config-preview">
                  <summary>查看配置文件</summary>
                  <SegmentedControl
                    options={[
                      ...(config.layout === 'legacy-root' ? [] : [{ value: 'app' as const, label: 'config/app.json' }]),
                      { value: 'secrets' as const, label: config.files.secrets.relativePath || 'config/secrets.env' },
                      { value: 'local' as const, label: config.files.local.relativePath || 'config/local.env' },
                      { value: 'agents' as const, label: config.files.agents.relativePath || 'config/agents.json' },
                      { value: 'groups' as const, label: config.files.groups.relativePath || 'config/groups.json' },
                      { value: 'desktop' as const, label: config.files.desktop.relativePath || 'config/desktop.json' },
                    ]}
                    value={previewFileKey}
                    onChange={setPreviewFileKey}
                  />
                {previewContent !== null && previewContent !== undefined ? (
                  <pre className="code-box">{previewContent}</pre>
                ) : (
                  <div className="muted">该配置文件尚未创建。</div>
                )}
                </details>
              </div>
            </div>

            {config.needsMigration && (
              <div className="card">
                <div className="card-header">
                  <div className="row">
                    <h3 className="card-title"><FolderOpen size={15} /> 统一配置目录迁移</h3>
                    <span className="pill warn">发现 {config.legacyFilesPresent.length} 个旧版根目录文件</span>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={migrationBusy}
                      onClick={() => void handlePreviewLayoutMigration()}
                    >
                      <Search size={13} /> {migrationBusy ? '分析中...' : '预览拆分方案'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={migrationBusy || (migrationPreview !== null && !migrationPreview.canMigrate)}
                      onClick={() => void handleApplyLayoutMigration(false)}
                    >
                      <Save size={13} /> 一键整理到 config/
                    </button>
                  </div>
                </div>
                <div className="card-body stack-sm">
                  <div className="secondary" style={{ fontSize: 12.5 }}>
                    当前在根目录检测到散落配置文件：<span className="mono">{config.legacyFilesPresent.join('、')}</span>。
                    一键整理会将普通配置拆入 <span className="mono">config/app.json</span>、敏感密钥独立隔离到 <span className="mono">config/secrets.env</span>，
                    其余配置文件移入 <span className="mono">config/</span>，并在操作前自动创建完整备份（支持随时回退）。
                  </div>
                  {migrationPreview && migrationPreview.needed && (
                    <div className="stack-sm">
                      {migrationPreview.errors.length > 0 && (
                        <div className="alert danger">
                          <ul style={{ margin: 0, paddingLeft: 18 }}>
                            {migrationPreview.errors.map((err, i) => <li key={i}>{err}</li>)}
                          </ul>
                        </div>
                      )}
                      {migrationPreview.warnings.length > 0 && (
                        <div className="alert warn">
                          <ul style={{ margin: 0, paddingLeft: 18 }}>
                            {migrationPreview.warnings.map((w, i) => <li key={i}>{w}</li>)}
                          </ul>
                        </div>
                      )}
                      <table className="table">
                        <thead>
                          <tr>
                            <th>来源文件</th>
                            <th>目标位置</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {migrationPreview.plan.map((item, idx) => (
                            <tr key={idx}>
                              <td className="mono">{item.from}</td>
                              <td className="mono">{item.to}</td>
                              <td>{item.detail}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {migrationPreview.canMigrate && runtime.status === 'running' && (
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={migrationBusy}
                            onClick={() => void handleApplyLayoutMigration(true)}
                          >
                            整理并平滑重启服务
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div ref={templateSectionRef} id="team-template-card" className="card">
              <div className="card-header">
                <h3 className="card-title"><Upload size={15} /> 脱敏团队模板（导入 / 导出）</h3>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={templateBusy}
                    onClick={() => void handlePreviewTemplateExport()}
                  >
                    <Search size={13} /> 预览导出内容
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={templateBusy}
                    onClick={() => void handleExportTemplateFile()}
                  >
                    <Download size={13} /> 导出脱敏模板
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={templateBusy}
                    onClick={() => void handlePickTemplateImport()}
                  >
                    <Upload size={13} /> 导入团队模板
                  </button>
                </div>
              </div>
              <div className="card-body stack-sm">
                <div className="secondary" style={{ fontSize: 12.5 }}>
                  采用严格白名单导出：仅分享连接角色骨架、能力开关、项目代号/模块/仓库角色及分支策略；
                  自动排除全部密钥凭证、真实群/成员名单、本机路径与桌面偏好，适合发给新同事快速初始化。
                </div>

                {templateExportPreview && (
                  <div className="stack-xs">
                    <div className="row-between">
                      <span className="pill ok">已通过脱敏自检（{templateExportPreview.template.connections.length} 条连接骨架 · {templateExportPreview.template.projects.length} 个项目）</span>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTemplateExportPreview(null)}>收起预览</button>
                    </div>
                    <pre className="code-box">{templateExportPreview.jsonText}</pre>
                  </div>
                )}

                {templateImportPreview && templateImportPreview.ok && templateImportPreview.template && (
                  <div className="stack-sm" style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                    <div className="row-between">
                      <div>
                        <strong>待导入模板：{templateImportPreview.template.templateName}</strong>
                        <div className="muted" style={{ fontSize: 12 }}>{templateImportPreview.filePath}</div>
                      </div>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTemplateImportPreview(null)}>取消</button>
                    </div>
                    {Boolean(templateImportPreview.warnings?.length) && (
                      <div className="alert warn">
                        <ul style={{ margin: 0, paddingLeft: 18 }}>
                          {templateImportPreview.warnings!.map((w, i) => <li key={i}>{w}</li>)}
                        </ul>
                      </div>
                    )}
                    <div className="grid-2">
                      <div className="metric-card">
                        <div className="metric-label">将导入连接草稿（默认未启用）</div>
                        <div className="metric-value">{templateImportPreview.connectionsPlan?.length ?? 0} 条</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {(templateImportPreview.connectionsPlan || []).map((c) => `${c.name} (${c.platform} → ${c.localTool})`).join('、') || '无'}
                        </div>
                      </div>
                      <div className="metric-card">
                        <div className="metric-label">将导入项目骨架（需重选本地目录）</div>
                        <div className="metric-value">{templateImportPreview.projectsPlan?.length ?? 0} 个</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {(templateImportPreview.projectsPlan || []).map((p) => `${p.key}${p.repoRoles.length ? ` [${p.repoRoles.join('/')}]` : ''}`).join('、') || '无'}
                        </div>
                      </div>
                    </div>
                    <div className="row-between">
                      <SegmentedControl
                        options={[
                          { value: 'merge' as const, label: '合并新增（保留已有项）' },
                          { value: 'replace' as const, label: '覆盖连接与项目（自动备份）' },
                        ]}
                        value={templateImportMode}
                        onChange={setTemplateImportMode}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={templateBusy}
                        onClick={() => void handleApplyTemplateImport()}
                      >
                        <Save size={13} /> {templateBusy ? '正在导入...' : '确认导入模板'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title"><History size={15} /> 历史配置备份 · 共 {backups.length} 份</h3>
                <div className="row-wrap">
                  <button type="button" className="btn btn-sm" disabled={backupBusy} onClick={() => void handleCreateBackup()}>
                    <Save size={13} /> 立即备份
                  </button>
                  {backups.length > 10 && (
                    <button type="button" className="btn btn-sm" disabled={backupBusy} onClick={() => setConfirmPruneOpen(true)}>
                      <Trash2 size={13} /> 清理旧备份
                    </button>
                  )}
                </div>
              </div>
              <div className="card-body" style={{ padding: 0 }}>
                {backups.length === 0 ? (
                  <div className="empty-state" style={{ padding: '20px 16px' }}>
                    <div className="muted">尚无历史备份记录。每次修改并保存配置前都会自动在此留档。</div>
                  </div>
                ) : (
                  <table className="table backup-table">
                    <thead>
                      <tr>
                        <th className="nowrap">时间 / 编号</th>
                        <th>原因</th>
                        <th>包含文件</th>
                        <th className="nowrap" style={{ width: 96 }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedBackups.map((b) => (
                        <tr key={b.id}>
                          <td className="nowrap">
                            <div>{new Date(b.createdAt).toLocaleString('zh-CN', { hour12: false })}</div>
                            <div className="mono muted" style={{ fontSize: 11 }}>{b.id}</div>
                          </td>
                          <td>
                            <span title={b.reason}>{formatBackupReason(b.reason)}</span>
                          </td>
                          <td>
                            <div className="row-wrap" style={{ gap: 4 }}>
                              {b.files.map((f) => (
                                <span key={f.relativePath || f.fileName} className="pill mono">{f.relativePath || f.fileName}</span>
                              ))}
                            </div>
                          </td>
                          <td className="nowrap">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={backupBusy}
                              onClick={() => setRollbackTarget(b)}
                            >
                              <History size={13} /> 恢复
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              {backups.length > 15 && (
                <div className="oa-settings-footer">
                  <span className="muted" style={{ fontSize: 12 }}>
                    当前显示最近 {displayedBackups.length} 份，共 {backups.length} 份。
                  </span>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowAllBackups((v) => !v)}>
                    {showAllBackups ? '收起，仅看最近 15 份' : `查看全部 ${backups.length} 份备份`}
                  </button>
                </div>
              )}
            </div>

            <details
              ref={legacyDetailsRef}
              id="legacy-preview-card"
              className="oa-settings"
              open={legacyExpanded}
              onToggle={(e) => setLegacyExpanded(e.currentTarget.open)}
            >
              <summary>
                <Search size={16} /> 从旧版源码目录迁移 · 只读解析 & 安全导入
                <span className="muted">迁移工具</span>
              </summary>
              <div className="card">
                <div className="card-body stack">
                  <div className="row">
                    <input
                      value={legacyDir}
                      onChange={(e) => setLegacyDir(e.target.value)}
                      placeholder="选择已有源码项目根目录或 core/ 目录"
                      className="mono"
                      style={{ flex: 1, fontSize: 12.5 }}
                    />
                    <button type="button" className="btn" onClick={() => void handlePickLegacyDir()}>
                      <FolderOpen size={14} /> 选择目录
                    </button>
                    <button type="button" className="btn btn-primary" disabled={legacyLoading} onClick={() => void handleRunLegacyPreview()}>
                      <Search size={14} /> {legacyLoading ? '解析中...' : '只读预览'}
                    </button>
                  </div>

                  {legacyPreview && !legacyPreview.ok && <div className="alert danger">{legacyPreview.error}</div>}

                  {legacyPreview && legacyPreview.ok && legacyPreview.snapshot && (
                    <div className="stack">
                      <div className="grid-4">
                        <div className="metric-card">
                          <div className="metric-label">源目录（只读）</div>
                          <div className="mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>{legacyPreview.resolvedCoreDir}</div>
                        </div>
                        <div className="metric-card">
                          <div className="metric-label">识别连接</div>
                          <div className="metric-value">{legacyPreview.proposedConnections?.length ?? 0} 条</div>
                        </div>
                        <div className="metric-card">
                          <div className="metric-label">群 / 项目</div>
                          <div className="metric-value">{legacyPreview.snapshot.groups.length} / {legacyPreview.snapshot.projects.length}</div>
                        </div>
                        <div className="metric-card">
                          <div className="metric-label">风险项</div>
                          <div className="metric-value">{legacyPreview.risks?.length ?? 0} 项</div>
                        </div>
                      </div>

                      {legacyPreview.legacyPortStatus?.inUse && legacyPreview.legacyPortStatus.isChatDevAgent && (
                        <div className="alert danger">
                          <div className="alert-title"><AlertTriangle size={15} /> 检测到旧版服务仍在运行（端口 {legacyPreview.legacyPortStatus.port} · PID {legacyPreview.legacyPortStatus.pid || '未知'}）</div>
                          <div style={{ fontSize: 12.5 }}>
                            迁移交接前请先停止旧源码服务（如运行 <span className="mono">core/stop.bat</span> 或关闭旧进程），避免新旧两个实例同时收信或重复恢复 Mira 后台监听。
                          </div>
                        </div>
                      )}

                      {legacyPreview.risks && legacyPreview.risks.length > 0 && (
                        <div className="alert warn">
                          <div className="alert-title"><AlertTriangle size={15} /> 迁移前核对提示</div>
                          <ul style={{ margin: 0, paddingLeft: 18 }}>
                            {legacyPreview.risks.map((r, i) => <li key={i}>{r.message}</li>)}
                          </ul>
                        </div>
                      )}

                      <table className="table">
                        <thead>
                          <tr>
                            <th>建议连接</th>
                            <th>平台</th>
                            <th>解析出的本地 Bot</th>
                            <th>迁移核对状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(legacyPreview.proposedConnections || []).map((c) => (
                            <tr key={c.id}>
                              <td><strong>{c.name}</strong> <span className="mono muted">({c.id})</span></td>
                              <td className="mono">{c.channels.join(', ')}</td>
                              <td className="mono">{c.localTool} / {c.localBot}</td>
                              <td>
                                <span className={`pill ${c.needsConfirmation ? 'warn' : 'ok'}`}>
                                  {c.needsConfirmation ? '导入后保持未启用（待确认）' : '目标清晰'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>

                      {Boolean(legacyPreview.stateFiles?.some((f) => f.exists)) && (
                        <div className="stack-xs">
                          <div style={{ fontWeight: 600, fontSize: 13 }}>可选一并迁入的数据文件（原目录只读保留）</div>
                          <div className="row-wrap">
                            {legacyPreview.stateFiles!.filter((f) => f.exists).map((sf) => {
                              const isSelected = legacyStateKeys.includes(sf.key);
                              return (
                                <ChipToggle
                                  key={sf.key}
                                  selected={isSelected}
                                  onClick={() => {
                                    setLegacyStateKeys((prev) => isSelected
                                      ? prev.filter((k) => k !== sf.key)
                                      : [...prev, sf.key]);
                                  }}
                                  label={`${sf.label}${sf.recordCount !== null ? ` (${sf.recordCount})` : ''}`}
                                />
                              );
                            })}
                          </div>
                          {legacyStateKeys.includes('miraWatches') && (
                            <label className="row" style={{ gap: 8, fontSize: 12.5, color: 'var(--warn)' }}>
                              <input
                                type="checkbox"
                                checked={legacyConfirmMira}
                                onChange={(e) => setLegacyConfirmMira(e.target.checked)}
                              />
                              我已停止旧服务，确认由桌面端接管 Mira 后台回复监听（严禁双实例同时恢复）
                            </label>
                          )}
                        </div>
                      )}

                      <div className="row-between" style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                        <div>
                          {config.hasAnyConfigFile && (
                            <label className="row" style={{ gap: 8, fontSize: 12.5 }}>
                              <input
                                type="checkbox"
                                checked={legacyOverwrite}
                                onChange={(e) => setLegacyOverwrite(e.target.checked)}
                              />
                              覆盖当前数据目录中的已有配置（导入前会自动备份至 backups/）
                            </label>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={
                            legacyImporting
                            || !legacyPreview.snapshot.hasAnyConfigFile
                            || (config.hasAnyConfigFile && !legacyOverwrite)
                            || (legacyStateKeys.includes('miraWatches') && !legacyConfirmMira)
                            || Boolean(legacyPreview.legacyPortStatus?.inUse && legacyPreview.legacyPortStatus.isChatDevAgent)
                          }
                          onClick={() => void handleImportLegacy()}
                        >
                          <Save size={14} /> {legacyImporting ? '正在导入...' : '安全导入到当前数据目录'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </details>
          </div>
        )}

        {/* 模块 7：关于（项目名称、Logo、版本与自动更新检测） */}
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

      <ConfirmModal
        open={Boolean(rollbackTarget)}
        busy={backupBusy}
        title="恢复历史配置备份"
        description={rollbackTarget ? (
          <span>
            确定将配置恢复到备份 <span className="mono"><strong>{rollbackTarget.id}</strong></span>（{new Date(rollbackTarget.createdAt).toLocaleString('zh-CN', { hour12: false })}）吗？
          </span>
        ) : null}
        detail={rollbackTarget ? `将覆盖文件：${rollbackTarget.files.map((f) => f.relativePath || f.fileName).join('、')}。恢复前会自动为当前配置创建保护快照。` : undefined}
        confirmLabel={backupBusy ? '正在恢复...' : '确认恢复'}
        onCancel={() => setRollbackTarget(null)}
        onConfirm={() => { if (rollbackTarget) void handleRollback(rollbackTarget.id); }}
      />

      <ConfirmModal
        open={confirmPruneOpen}
        busy={backupBusy}
        danger
        title="清理旧配置备份"
        description={`将仅保留最新的 10 份备份，移除更早的 ${Math.max(0, backups.length - 10)} 份历史备份。`}
        detail="该操作会删除 backups/ 下对应旧快照目录，不影响当前正在使用的配置文件。"
        confirmLabel={backupBusy ? '正在清理...' : '确认清理'}
        onCancel={() => setConfirmPruneOpen(false)}
        onConfirm={() => void handleConfirmPrune()}
      />
    </div>
  );
}
