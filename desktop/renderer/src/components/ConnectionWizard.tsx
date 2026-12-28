import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Save,
  ShieldCheck,
  Unlink,
  X,
} from 'lucide-react';
import type {
  BackupManifest,
  ChannelAuthTestResult,
  ChannelBotProfileResult,
  ChannelPluginInspectItem,
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredBotItem,
  DiscoveredToolsResult,
  OaRobotSecurityConfig,
  QrMatrix,
  SupervisorState,
} from '../types/desktop';
import {
  findLocalBotBindings,
  getPlatformRobotName,
  normalizePublicBaseUrl,
  platforms,
  PLATFORM_LABELS,
  resolveLocalBotDisplay,
  resolveOaCallbackUrl,
  toolNames,
  type PlatformId,
} from '../platforms';
import { ChipToggle, CopyButton, IconButton, Modal, OptionCard, SegmentedControl } from './Controls';
import { ConnectionTestModal } from './ConnectionTestModal';

function generateLocalCallbackSecret(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `wv_cb_${hex}`;
}

function previewExtractedToken(rawUrlOrToken: string): string {
  const s = rawUrlOrToken.trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    return s.length <= 6 ? '****' : `${s.slice(0, 2)}****${s.slice(-4)}`;
  }
  try {
    const u = new URL(s);
    for (const key of ['token', 'robotToken', 'robot_token', 'key', 'access_token', 'webhookToken']) {
      const v = u.searchParams.get(key)?.trim();
      if (v) return v.length <= 6 ? '****' : `${v.slice(0, 2)}****${v.slice(-4)}`;
    }
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs[segs.length - 1] || '';
    if (tail && tail.length >= 8 && !/^(send|sendmsg|webhook|callback)$/i.test(tail)) {
      return `${tail.slice(0, 2)}****${tail.slice(-4)}`;
    }
    return '';
  } catch {
    return '';
  }
}

interface ConnectionWizardProps {
  open: boolean;
  editingConnection?: ConnectionView | null;
  defaultPlatform?: PlatformId;
  presetBot?: string;
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  onRefreshDiscover: () => Promise<void>;
  onChooseDraft: (connection: ConnectionView | null) => void;
  onClose: () => void;
  onPersisted?: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
  onCompleted: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}

const PLATFORM_ID_PREFIX: Record<PlatformId, string> = {
  'weaver-oa': 'oa',
  dingtalk: 'dt',
  feishu: 'fs',
  wecom: 'wc',
  wechat: 'wx',
};

function nextAvailableId(base: string, existingIds: Set<string>) {
  if (!existingIds.has(base)) return base;
  for (let i = 2; i <= 20; i++) {
    const cand = `${base}-${i}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `${base}-${Date.now().toString(36).slice(-3)}`;
}

function WizardWechatQr({ matrix, sizePx = 176 }: { matrix: QrMatrix; sizePx?: number }) {
  const quiet = 2;
  const viewSize = matrix.size + quiet * 2;
  const rects: Array<{ x: number; y: number }> = [];
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r][c]) rects.push({ x: c + quiet, y: r + quiet });
    }
  }
  return (
    <div className="wechat-qr-frame">
      <svg
        width={sizePx}
        height={sizePx}
        viewBox={`0 0 ${viewSize} ${viewSize}`}
        style={{ background: '#ffffff', display: 'block' }}
        shapeRendering="crispEdges"
      >
        <rect width={viewSize} height={viewSize} fill="#ffffff" />
        {rects.map((pt, i) => (
          <rect key={i} x={pt.x} y={pt.y} width={1} height={1} fill="#121316" />
        ))}
      </svg>
    </div>
  );
}

export function ConnectionWizard({
  open,
  editingConnection = null,
  defaultPlatform = 'weaver-oa',
  presetBot = '',
  config,
  runtime,
  discovered,
  onRefreshDiscover,
  onChooseDraft,
  onClose,
  onPersisted,
  onCompleted,
}: ConnectionWizardProps) {
  const existingIds = useMemo(() => new Set(config.connections.flatMap((c) => {
    const path = c.channelBindings['weaver-oa']?.webhookPath;
    return path?.startsWith('/webhook/weaver-oa/') ? [c.id, path.split('/').pop()!] : [c.id];
  })), [config.connections]);

  const ids = platforms(config);
  const activeBackend: 'mira' | 'openbot' = config.system.agentBackend === 'openbot' ? 'openbot' : 'mira';
  const [platform, setPlatform] = useState<PlatformId>(defaultPlatform);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [discovering, setDiscovering] = useState(false);

  // Step 1: 回调配置
  const [sourceType, setSourceType] = useState<'org' | 'personal'>('org');
  const [connId, setConnId] = useState(() => nextAvailableId('oa-bot', existingIds));
  const [robotUid, setRobotUid] = useState('');
  const [resetRobotIdentity, setResetRobotIdentity] = useState(false);
  const [webhookPath, setWebhookPath] = useState(() => `/webhook/weaver-oa/${nextAvailableId('oa-bot', existingIds)}`);
  const [publicBaseUrlInput, setPublicBaseUrlInput] = useState(config.system.publicBaseUrl || '');
  const [showCallbackConfig, setShowCallbackConfig] = useState(!config.system.publicBaseUrl);
  const [callbackSecret, setCallbackSecret] = useState('');
  const [secretCopyState, setSecretCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const secretCopyTimerRef = useRef<number | null>(null);

  // Step 2: 填写凭据
  const [connName, setConnName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [oaAuthBase, setOaAuthBase] = useState('');
  const [oaApiBase, setOaApiBase] = useState('');
  const [oaSeparateApiBase, setOaSeparateApiBase] = useState(false);
  const [oaCorpid, setOaCorpid] = useState('');
  const [oaAppKey, setOaAppKey] = useState('');
  const [oaAppSecret, setOaAppSecret] = useState('');
  const [oaWebhookUrl, setOaWebhookUrl] = useState('');
  const [oaSignSecret, setOaSignSecret] = useState('');
  const [oaSecurity, setOaSecurity] = useState<OaRobotSecurityConfig>({
    keywordEnabled: false,
    keywords: [],
    ipWhitelistEnabled: false,
    ipWhitelist: [],
    signEnabled: true,
  });
  const [kwInput, setKwInput] = useState('');
  const [ipInput, setIpInput] = useState('');

  // 非 OA 平台凭据与通道插件状态（SDK 安装 / 凭据检测 / 微信扫码）
  const [dtClientId, setDtClientId] = useState('');
  const [dtClientSecret, setDtClientSecret] = useState('');
  const [dtRobotCode, setDtRobotCode] = useState('');
  const [fsAppId, setFsAppId] = useState('');
  const [fsAppSecret, setFsAppSecret] = useState('');
  const [wcBotId, setWcBotId] = useState('');
  const [wcBotSecret, setWcBotSecret] = useState('');
  const [wxAllowedUsers, setWxAllowedUsers] = useState('');
  const [channelPlugins, setChannelPlugins] = useState<Record<string, ChannelPluginInspectItem>>({});
  const [installingSdk, setInstallingSdk] = useState(false);
  const [testingAuth, setTestingAuth] = useState(false);
  const [authTestResult, setAuthTestResult] = useState<ChannelAuthTestResult | null>(null);
  const [wxQrState, setWxQrState] = useState<{
    qrcode: string;
    qrContent: string;
    matrix: QrMatrix | null;
    status: string;
    error?: string;
  } | null>(null);
  const wxPollTimerRef = useRef<number | null>(null);
  const wxPollInFlightRef = useRef(false);
  const wxReqSeqRef = useRef(0);

  // Step 3: 选择本地助手（始终跟随当前系统所选的本地助手工具）
  const [localTool, setLocalTool] = useState<'mira' | 'openbot'>(activeBackend);
  const [localBot, setLocalBot] = useState('');
  const [miraMode, setMiraMode] = useState<'chat' | 'session'>('chat');
  const [miraChatRoom, setMiraChatRoom] = useState('');
  const [miraChatAs, setMiraChatAs] = useState('');
  const [manualBotMode, setManualBotMode] = useState(false);

  // 策略默认值（编辑时保留原连接既有策略）
  const [maxConcurrent, setMaxConcurrent] = useState<number>(1);
  const [contextRepos, setContextRepos] = useState(false);
  const [contextWorktree, setContextWorktree] = useState(false);
  const [requirePublicTag, setRequirePublicTag] = useState(false);

  // 平台机器人名称自动获取
  const [botProfile, setBotProfile] = useState<ChannelBotProfileResult | null>(null);
  const [loadingBotProfile, setLoadingBotProfile] = useState(false);

  // Step 3 快捷断开原连接释放本地助手
  const [releaseTarget, setReleaseTarget] = useState<{ bot: DiscoveredBotItem; bindings: ConnectionView[] } | null>(null);
  const [releaseAlsoDelete, setReleaseAlsoDelete] = useState(false);
  const [releaseBusy, setReleaseBusy] = useState(false);
  const [releaseError, setReleaseError] = useState('');

  // 独立测试连接弹窗（仅已启用且匹配当前工具的连接开放）
  const [testModalOpen, setTestModalOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const agentsVersion = useRef(config.files.agents.mtimeMs);
  const envMtimes = useRef({
    app: config.files.app.mtimeMs,
    secrets: config.files.secrets.mtimeMs,
    local: config.files.local.mtimeMs,
  });
  const initializedKeyRef = useRef<string | null>(null);
  const persistedConnIdRef = useRef<string | null>(null);
  const botProfileSeqRef = useRef(0);
  const nameTouchedRef = useRef(false);
  nameTouchedRef.current = nameTouched;

  const stopWechatPoll = useCallback(() => {
    wxReqSeqRef.current += 1;
    wxPollInFlightRef.current = false;
    if (wxPollTimerRef.current !== null) {
      window.clearInterval(wxPollTimerRef.current);
      wxPollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    if (secretCopyTimerRef.current !== null) window.clearTimeout(secretCopyTimerRef.current);
    stopWechatPoll();
  }, [stopWechatPoll]);

  useEffect(() => {
    if (!open || step !== 2) {
      stopWechatPoll();
      return;
    }
    if (typeof window.chatDevDesktop?.inspectChannels !== 'function') return;
    let cancelled = false;
    void window.chatDevDesktop.inspectChannels()
      .then((res) => { if (!cancelled) setChannelPlugins(res || {}); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, step, platform, stopWechatPoll]);

  const recommendedIp = discovered?.networkInterfaces?.[0]?.address || '';

  // 初始化编辑或新建状态（切换系统本地助手工具时强制同步最新工具与助手列表）
  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      persistedConnIdRef.current = null;
      botProfileSeqRef.current += 1;
      setTestModalOpen(false);
      setReleaseTarget(null);
      setBotProfile(null);
      setSecretCopyState('idle');
      setAuthTestResult(null);
      setWxQrState(null);
      stopWechatPoll();
      return;
    }
    const initKey = `${editingConnection?.id || '__new__'}|${defaultPlatform}|${presetBot}|${activeBackend}`;
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    persistedConnIdRef.current = null;

    agentsVersion.current = config.files.agents.mtimeMs;
    envMtimes.current = {
      app: config.files.app.mtimeMs,
      secrets: config.files.secrets.mtimeMs,
      local: config.files.local.mtimeMs,
    };
    setManualBotMode(false);
    setStep(1);
    setErrorMsg('');
    setTestModalOpen(false);
    setReleaseTarget(null);
    setBotProfile(null);
    setSecretCopyState('idle');
    setAuthTestResult(null);
    setWxQrState(null);
    stopWechatPoll();
    setKwInput('');
    setIpInput('');

    // 初始化平台级凭据草稿
    const authBase = config.env.OA_AUTH_BASE?.value || '';
    const apiBase = config.env.OA_API_BASE?.value || '';
    setOaAuthBase(authBase);
    setOaApiBase(apiBase);
    setOaSeparateApiBase(Boolean(apiBase && apiBase !== authBase));
    setOaCorpid(config.env.OA_CORPID?.value || '');
    setOaAppKey('');
    setOaAppSecret('');
    setDtClientId(config.env.DINGTALK_CLIENT_ID?.value || '');
    setDtClientSecret('');
    setDtRobotCode(config.env.DINGTALK_ROBOT_CODE?.value || '');
    setFsAppId(config.env.FEISHU_APP_ID?.value || '');
    setFsAppSecret('');
    setWcBotId(config.env.WECOM_BOT_ID?.value || '');
    setWcBotSecret('');
    setWxAllowedUsers(config.env.WECHAT_ALLOWED_USERS?.value || '');

    // 本地助手工具始终与当前系统设置保持一致，彻底避免切换工具后仍停留在旧工具助手列表
    setLocalTool(activeBackend);

    if (editingConnection) {
      const editPlat = (['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat'].includes(editingConnection.primaryChannel)
        ? editingConnection.primaryChannel
        : 'weaver-oa') as PlatformId;
      setPlatform(editPlat);
      const binding = editingConnection.channelBindings[editPlat];
      const bindingName = String(binding?.name || '').trim();
      const topName = String(editingConnection.name || '').trim();
      const preferredName = (bindingName && bindingName !== editingConnection.id)
        ? bindingName
        : (topName && topName !== editingConnection.id ? topName : '');
      setConnId(editingConnection.id);
      setConnName(preferredName);
      setNameTouched(!editingConnection.draft && Boolean(topName && bindingName && topName !== bindingName));
      setSourceType(editingConnection.sourceType === 'personal' ? 'personal' : 'org');
      setResetRobotIdentity(false);
      setRobotUid(binding?.uid || '');
      setWebhookPath(binding?.webhookPath || `/webhook/weaver-oa/${editingConnection.id}`);
      setPublicBaseUrlInput(config.system.publicBaseUrl || '');
      setShowCallbackConfig(false);
      setCallbackSecret('');
      setOaWebhookUrl('');
      setOaSignSecret('');
      setOaSecurity(binding?.security ? {
        keywordEnabled: Boolean(binding.security.keywordEnabled),
        keywords: [...(binding.security.keywords || [])],
        ipWhitelistEnabled: Boolean(binding.security.ipWhitelistEnabled),
        ipWhitelist: [...(binding.security.ipWhitelist || [])],
        signEnabled: Boolean(binding.security.signEnabled),
      } : {
        keywordEnabled: false,
        keywords: [],
        ipWhitelistEnabled: false,
        ipWhitelist: [],
        signEnabled: Boolean(binding?.hasSignSecret ?? true),
      });

      const matchesActiveTool = editingConnection.localTarget.tool === activeBackend;
      setLocalBot(matchesActiveTool ? (editingConnection.localTarget.botId || '') : '');
      setMiraMode(matchesActiveTool && editingConnection.localTarget.botMode === 'session' ? 'session' : 'chat');
      setMaxConcurrent(editingConnection.maxConcurrent ?? 1);
      setContextRepos(editingConnection.context.repos);
      setContextWorktree(editingConnection.context.worktree);
      setRequirePublicTag(editingConnection.reply.requirePublicTag);
      setMiraChatRoom('');
      setMiraChatAs('');
    } else {
      const initPlat = defaultPlatform || 'weaver-oa';
      setPlatform(initPlat);
      const pref = PLATFORM_ID_PREFIX[initPlat] || 'oa';
      const defId = nextAvailableId(`${pref}-bot`, existingIds);
      setConnId(defId);
      setResetRobotIdentity(false);
      setRobotUid(
        initPlat === 'dingtalk' ? (config.env.DINGTALK_ROBOT_CODE?.value || config.env.DINGTALK_CLIENT_ID?.value || '')
          : initPlat === 'feishu' ? (config.env.FEISHU_APP_ID?.value || '')
            : initPlat === 'wecom' ? (config.env.WECOM_BOT_ID?.value || '')
              : '',
      );
      setWebhookPath(`/webhook/weaver-oa/${defId}`);
      setPublicBaseUrlInput(config.system.publicBaseUrl || '');
      setShowCallbackConfig(!config.system.publicBaseUrl);
      setCallbackSecret(config.env.CALLBACK_SECRET?.present ? '' : generateLocalCallbackSecret());
      setOaWebhookUrl('');
      setOaSignSecret('');
      setOaSecurity({
        keywordEnabled: false,
        keywords: [],
        ipWhitelistEnabled: false,
        ipWhitelist: [],
        signEnabled: true,
      });
      setContextRepos(false);
      setContextWorktree(false);
      setRequirePublicTag(false);
      setLocalBot(presetBot);
      const bot = discovered?.tools[activeBackend]?.bots.find((item) => item.id === presetBot);
      setConnName('');
      setNameTouched(false);
      setMiraChatRoom(bot?.roomId || '');
      setMiraChatAs(bot?.peerUid || '');
      setSourceType('org');
      setMaxConcurrent(1);
      setMiraMode('chat');
    }
  }, [open, editingConnection, defaultPlatform, config, existingIds, presetBot, discovered, activeBackend]);

  const loadPlatformBotProfile = useCallback(async (targetPlatform: PlatformId, targetId: string, targetPath: string) => {
    if (typeof window.chatDevDesktop?.fetchChannelBotProfile !== 'function') return;
    const seq = ++botProfileSeqRef.current;
    setLoadingBotProfile(true);
    try {
      const res = await window.chatDevDesktop.fetchChannelBotProfile({
        channelId: targetPlatform,
        agentId: targetId.trim(),
        webhookPath: targetPlatform === 'weaver-oa' ? targetPath.trim() : '',
      });
      if (seq !== botProfileSeqRef.current) return;
      setBotProfile(res);
      if (res.ok && res.name && !nameTouchedRef.current) {
        setConnName(res.name);
      }
      if (res.ok && res.botId) {
        setRobotUid((cur) => cur || res.botId);
      }
    } catch {
      // 自动探测失败不阻断向导，用户仍可手填或留空
    } finally {
      if (seq === botProfileSeqRef.current) setLoadingBotProfile(false);
    }
  }, []);

  // 进入第 2 步（填写凭据）或飞书/微信初始化时尝试自动拉取平台机器人名称
  useEffect(() => {
    if (!open) return;
    if (step === 2 || platform === 'feishu' || platform === 'wechat') {
      void loadPlatformBotProfile(platform, connId, webhookPath);
    }
  }, [open, step, platform, connId, webhookPath, loadPlatformBotProfile]);

  // 运行期间若后台通过回调自动同步了平台机器人身份，在用户未手动改名时自动回填
  useEffect(() => {
    if (!open || !connId.trim()) return;
    const liveConn = config.connections.find((c) => c.id === connId.trim());
    const liveBinding = liveConn?.channelBindings?.[platform];
    if (!liveBinding) return;
    const syncedName = String(liveBinding.name || '').trim();
    if (syncedName && syncedName !== connId.trim() && !nameTouchedRef.current) {
      setConnName((cur) => (cur ? cur : syncedName));
    }
    if (liveBinding.uid && !resetRobotIdentity) {
      setRobotUid((cur) => cur || liveBinding.uid);
    }
  }, [open, config.connections, connId, platform, resetRobotIdentity]);

  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) bodyRef.current?.scrollTo({ top: 0 });
  }, [open, step, errorMsg]);

  if (!open) return null;

  const port = runtime.snapshot?.port ?? config.system.port;
  const savedCallbackIp = editingConnection?.channelBindings['weaver-oa']?.callbackIp || '';
  const effectiveIp = (savedCallbackIp && discovered?.networkInterfaces.some((ni) => ni.address === savedCallbackIp))
    ? savedCallbackIp
    : (recommendedIp || savedCallbackIp || '127.0.0.1');
  const resolvedCallback = resolveOaCallbackUrl({
    publicBaseUrl: publicBaseUrlInput,
    detectedTunnels: discovered?.publicTunnels,
    callbackIp: effectiveIp,
    fallbackIp: effectiveIp,
    port,
    webhookPath,
  });
  const fullWebhookUrl = resolvedCallback.url;

  const oaBinding = editingConnection?.channelBindings['weaver-oa'];
  const individualSecret = Boolean(oaBinding?.hasCallbackSecret);
  const hasSavedCallbackSecret = Boolean(callbackSecret || individualSecret || config.env.CALLBACK_SECRET?.present);
  const secretDisplayValue = callbackSecret
    ? callbackSecret
    : hasSavedCallbackSecret
      ? (individualSecret
        ? '独立密钥（已保存，安全脱敏）'
        : (config.env.CALLBACK_SECRET?.value || '已配置（出于安全不在界面显示明文）'))
      : '尚未配置密钥';

  const activeToolInfo = discovered?.tools?.[localTool] || null;
  const selectedBotMeta = activeToolInfo?.bots.find((b) => b.id === localBot) || null;
  const liveConn = config.connections.find((c) => c.id === connId.trim()) || null;
  const liveBindingName = String(liveConn?.channelBindings?.[platform]?.name || '').trim();
  const autoPlatformName = String(
    botProfile?.name
    || (liveBindingName && liveBindingName !== connId.trim() ? liveBindingName : '')
    || '',
  ).trim();
  const effectiveName = connName.trim() || autoPlatformName || connId.trim();
  const extractedTokenMask = previewExtractedToken(oaWebhookUrl);
  const lanIps = (discovered?.networkInterfaces || []).filter((n) => n.address !== '127.0.0.1');
  const editingSwitchedBackend = Boolean(
    editingConnection
    && !editingConnection.draft
    && editingConnection.localTarget.tool
    && editingConnection.localTarget.tool !== activeBackend,
  );
  const previousLocalDisplay = editingSwitchedBackend && editingConnection
    ? resolveLocalBotDisplay(discovered, editingConnection.localTarget.tool, editingConnection.localTarget.botId)
    : null;

  const currentPlugin = channelPlugins[platform];

  async function handleInstallSdk() {
    setInstallingSdk(true);
    setErrorMsg('');
    try {
      const res = await window.chatDevDesktop.installChannelSdk(platform);
      if (res.plugins) setChannelPlugins(res.plugins);
      if (!res.ok) {
        setErrorMsg(`安装 ${PLATFORM_LABELS[platform]} 组件失败：${res.error || '未知错误'}`);
      }
    } catch (e) {
      setErrorMsg(`安装组件异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setInstallingSdk(false);
    }
  }

  async function handleTestCredentials() {
    setTestingAuth(true);
    setAuthTestResult(null);
    try {
      let overrides: Record<string, string> = {};
      if (platform === 'weaver-oa') {
        overrides = {
          ...(oaAuthBase.trim() ? { authBase: oaAuthBase.trim() } : {}),
          ...((oaSeparateApiBase ? oaApiBase : oaAuthBase).trim() ? { apiBase: (oaSeparateApiBase ? oaApiBase : oaAuthBase).trim() } : {}),
          ...(oaCorpid.trim() ? { corpid: oaCorpid.trim() } : {}),
          ...(oaAppKey.trim() ? { appKey: oaAppKey.trim() } : {}),
          ...(oaAppSecret.trim() ? { appSecret: oaAppSecret.trim() } : {}),
        };
      } else if (platform === 'dingtalk') {
        overrides = {
          ...(dtClientId.trim() ? { clientId: dtClientId.trim() } : {}),
          ...(dtClientSecret.trim() ? { clientSecret: dtClientSecret.trim() } : {}),
        };
      } else if (platform === 'feishu') {
        overrides = {
          ...(fsAppId.trim() ? { appId: fsAppId.trim() } : {}),
          ...(fsAppSecret.trim() ? { appSecret: fsAppSecret.trim() } : {}),
        };
      } else if (platform === 'wecom') {
        overrides = {
          ...(wcBotId.trim() ? { botId: wcBotId.trim() } : {}),
          ...(wcBotSecret.trim() ? { secret: wcBotSecret.trim() } : {}),
        };
      }
      const res = await window.chatDevDesktop.testChannelAuth({ channelId: platform, overrides });
      setAuthTestResult(res);
    } catch (e) {
      setAuthTestResult({ ok: false, error: `凭据校验失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTestingAuth(false);
    }
  }

  async function handleStartWechatQr() {
    stopWechatPoll();
    const seq = ++wxReqSeqRef.current;
    setErrorMsg('');
    setWxQrState({ qrcode: '', qrContent: '', matrix: null, status: 'loading' });
    try {
      const res = await window.chatDevDesktop.wechatRequestQr();
      if (seq !== wxReqSeqRef.current) return;
      if (!res.ok || !res.qrcode) {
        setWxQrState(null);
        setErrorMsg(res.error || '申请微信二维码失败');
        return;
      }
      const qrCode = res.qrcode;
      setWxQrState({ qrcode: qrCode, qrContent: res.qrContent || '', matrix: res.matrix || null, status: 'wait' });
      wxPollTimerRef.current = window.setInterval(async () => {
        if (seq !== wxReqSeqRef.current) {
          stopWechatPoll();
          return;
        }
        if (wxPollInFlightRef.current) return;
        wxPollInFlightRef.current = true;
        try {
          const st = await window.chatDevDesktop.wechatPollQr(qrCode);
          if (seq !== wxReqSeqRef.current) return;
          if (st.plugins) setChannelPlugins(st.plugins);
          if (!st.ok) {
            setWxQrState((prev) => (prev ? { ...prev, status: 'error', error: st.error } : null));
            stopWechatPoll();
            return;
          }
          setWxQrState((prev) => (prev ? { ...prev, status: st.status || 'wait' } : null));
          if (st.status === 'confirmed' || st.status === 'expired') {
            stopWechatPoll();
          }
        } catch (e) {
          if (seq !== wxReqSeqRef.current) return;
          setWxQrState((prev) => (prev ? { ...prev, status: 'error', error: e instanceof Error ? e.message : String(e) } : null));
          stopWechatPoll();
        } finally {
          wxPollInFlightRef.current = false;
        }
      }, 2200);
    } catch (e) {
      if (seq !== wxReqSeqRef.current) return;
      setWxQrState(null);
      setErrorMsg(`申请微信二维码异常：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function handleCopySavedSecret() {
    if (secretCopyTimerRef.current !== null) window.clearTimeout(secretCopyTimerRef.current);
    try {
      const ok = await window.chatDevDesktop.copyOaSecret(editingConnection?.id);
      setSecretCopyState(ok ? 'copied' : 'error');
    } catch {
      setSecretCopyState('error');
    }
    secretCopyTimerRef.current = window.setTimeout(() => {
      secretCopyTimerRef.current = null;
      setSecretCopyState('idle');
    }, 2400);
  }

  function handleSelectPlatform(nextPlat: PlatformId) {
    if (editingConnection || platform === nextPlat) return;
    setPlatform(nextPlat);
    const pref = PLATFORM_ID_PREFIX[nextPlat] || 'bot';
    const nextId = nextAvailableId(`${pref}-bot`, existingIds);
    setConnId(nextId);
    if (nextPlat === 'weaver-oa') setWebhookPath(`/webhook/weaver-oa/${nextId}`);
    setResetRobotIdentity(false);
    if (nextPlat === 'dingtalk') setRobotUid(config.env.DINGTALK_ROBOT_CODE?.value || config.env.DINGTALK_CLIENT_ID?.value || '');
    else if (nextPlat === 'feishu') setRobotUid(config.env.FEISHU_APP_ID?.value || '');
    else if (nextPlat === 'wecom') setRobotUid(config.env.WECOM_BOT_ID?.value || '');
    else setRobotUid('');
  }

  function addKeyword() {
    const kw = kwInput.trim().slice(0, 10);
    if (!kw || oaSecurity.keywords.length >= 10 || oaSecurity.keywords.includes(kw)) return;
    setOaSecurity({ ...oaSecurity, keywordEnabled: true, keywords: [...oaSecurity.keywords, kw] });
    setKwInput('');
  }

  function addIp(ipVal?: string) {
    const ip = (ipVal ?? ipInput).trim();
    if (!ip || oaSecurity.ipWhitelist.length >= 10 || oaSecurity.ipWhitelist.includes(ip)) return;
    setOaSecurity({ ...oaSecurity, ipWhitelistEnabled: true, ipWhitelist: [...oaSecurity.ipWhitelist, ip] });
    if (!ipVal) setIpInput('');
  }

  async function savePlatformEnvIfModified() {
    const updates: Record<string, string> = {};
    if (platform === 'weaver-oa') {
      if (!editingConnection && callbackSecret) {
        updates.CALLBACK_SECRET = callbackSecret;
      }
      const desiredPublicBaseUrl = normalizePublicBaseUrl(publicBaseUrlInput);
      if (desiredPublicBaseUrl !== (config.system.publicBaseUrl || '')) {
        updates.PUBLIC_BASE_URL = desiredPublicBaseUrl;
      }
      const nextAuthBase = oaAuthBase.trim();
      const nextApiBase = (oaSeparateApiBase ? oaApiBase : oaAuthBase).trim();
      const nextCorpid = oaCorpid.trim();
      if (nextAuthBase !== (config.env.OA_AUTH_BASE?.value || '')) {
        updates.OA_AUTH_BASE = nextAuthBase;
      }
      if (nextApiBase !== (config.env.OA_API_BASE?.value || '')) {
        updates.OA_API_BASE = nextApiBase;
      }
      if (nextCorpid !== (config.env.OA_CORPID?.value || '')) {
        updates.OA_CORPID = nextCorpid;
      }
      if (oaAppKey.trim()) updates.OA_APP_KEY = oaAppKey.trim();
      if (oaAppSecret.trim()) updates.OA_APP_SECRET = oaAppSecret.trim();
    } else if (platform === 'dingtalk') {
      const nextClientId = dtClientId.trim();
      const nextRobotCode = dtRobotCode.trim() || nextClientId;
      if (nextClientId !== (config.env.DINGTALK_CLIENT_ID?.value || '')) {
        updates.DINGTALK_CLIENT_ID = nextClientId;
      }
      if (nextRobotCode !== (config.env.DINGTALK_ROBOT_CODE?.value || '')) {
        updates.DINGTALK_ROBOT_CODE = nextRobotCode;
      }
      if (dtClientSecret.trim()) updates.DINGTALK_CLIENT_SECRET = dtClientSecret.trim();
    } else if (platform === 'feishu') {
      const nextAppId = fsAppId.trim();
      if (nextAppId !== (config.env.FEISHU_APP_ID?.value || '')) {
        updates.FEISHU_APP_ID = nextAppId;
      }
      if (fsAppSecret.trim()) updates.FEISHU_APP_SECRET = fsAppSecret.trim();
    } else if (platform === 'wecom') {
      const nextBotId = wcBotId.trim();
      if (nextBotId !== (config.env.WECOM_BOT_ID?.value || '')) {
        updates.WECOM_BOT_ID = nextBotId;
      }
      if (wcBotSecret.trim()) updates.WECOM_BOT_SECRET = wcBotSecret.trim();
    } else if (platform === 'wechat') {
      const nextAllowed = wxAllowedUsers.trim();
      if (nextAllowed !== (config.env.WECHAT_ALLOWED_USERS?.value || '')) {
        updates.WECHAT_ALLOWED_USERS = nextAllowed;
      }
    }

    if (!config.system.channels.includes(platform)) {
      updates.CHANNELS = [...config.system.channels, platform].filter(Boolean).join(',');
    }
    if (Object.keys(updates).length === 0) return { ok: true };
    const result = await window.chatDevDesktop.updateEnv({
      target: 'auto',
      updates,
      expectedMtimes: envMtimes.current,
      reason: `wizard-${platform}-credentials`,
    });
    if (result.ok && result.config) {
      envMtimes.current = {
        app: result.config.files.app.mtimeMs,
        secrets: result.config.files.secrets.mtimeMs,
        local: result.config.files.local.mtimeMs,
      };
    }
    return result;
  }

  const savedOaSecurity = oaBinding?.security;
  const oaSecurityEdited = Boolean(
    editingConnection
    && platform === 'weaver-oa'
    && (
      Boolean(oaSignSecret.trim())
      || (savedOaSecurity && (
        Boolean(savedOaSecurity.signEnabled) !== Boolean(oaSecurity.signEnabled)
        || Boolean(savedOaSecurity.keywordEnabled) !== Boolean(oaSecurity.keywordEnabled)
        || Boolean(savedOaSecurity.ipWhitelistEnabled) !== Boolean(oaSecurity.ipWhitelistEnabled)
        || JSON.stringify(savedOaSecurity.keywords || []) !== JSON.stringify(oaSecurity.keywords || [])
        || JSON.stringify(savedOaSecurity.ipWhitelist || []) !== JSON.stringify(oaSecurity.ipWhitelist || [])
      ))
    ),
  );
  const willAutoRelearnOaRobot = Boolean(
    editingConnection
    && platform === 'weaver-oa'
    && (resetRobotIdentity || Boolean(oaWebhookUrl.trim()) || oaSecurityEdited),
  );

  async function persistConnection({
    asDraft,
    enabledOverride,
  }: {
    asDraft: boolean;
    enabledOverride?: boolean;
  }) {
    if (!editingConnection && persistedConnIdRef.current !== connId.trim() && existingIds.has(connId.trim())) {
      setErrorMsg('这个连接 ID 已在使用，请更换连接标识后重试。');
      return null;
    }
    setSaving(true);
    setErrorMsg('');
    try {
      const envRes = await savePlatformEnvIfModified();
      if (!envRes.ok) {
        setErrorMsg(envRes.error || '保存平台凭据失败');
        return null;
      }

      const effectiveEnabled = asDraft ? false : (enabledOverride ?? true);
      const typedName = connName.trim();
      const isCustomName = Boolean(nameTouched && typedName && typedName !== autoPlatformName);
      const finalName = typedName || autoPlatformName || connId.trim();
      const finalRobotName = isCustomName
        ? (platform === 'weaver-oa' && liveBindingName && liveBindingName !== connId.trim() ? liveBindingName : typedName)
        : (autoPlatformName || '');
      const resolvedUid = platform === 'dingtalk'
        ? (dtRobotCode.trim() || dtClientId.trim() || robotUid.trim())
        : platform === 'feishu'
          ? (fsAppId.trim() || robotUid.trim())
          : platform === 'wecom'
            ? (wcBotId.trim() || robotUid.trim())
            : (willAutoRelearnOaRobot ? '' : robotUid.trim());

      const nextOaSecurity: OaRobotSecurityConfig = {
        ...oaSecurity,
        signEnabled: Boolean(oaSignSecret.trim() || oaSecurity.signEnabled || oaBinding?.hasSignSecret),
      };

      const connRes = await window.chatDevDesktop.upsertConnection({
        connection: {
          id: connId.trim(),
          name: finalName,
          customName: isCustomName,
          platform,
          sourceType,
          uid: resolvedUid,
          resetRobotIdentity: willAutoRelearnOaRobot,
          robotName: finalRobotName,
          callbackIp: platform === 'weaver-oa' ? (effectiveIp !== '127.0.0.1' ? effectiveIp : undefined) : undefined,
          webhookPath: platform === 'weaver-oa' ? (webhookPath.trim() || `/webhook/weaver-oa/${connId.trim()}`) : undefined,
          ...(platform === 'weaver-oa' ? {
            security: nextOaSecurity,
            signSecret: oaSignSecret.trim() || undefined,
            webhookUrl: oaWebhookUrl.trim() || undefined,
          } : {}),
          localTool,
          localBot: localBot.trim(),
          miraMode,
          miraChatRoom: miraChatRoom.trim() || undefined,
          miraChatAs: miraChatAs.trim() || undefined,
          maxConcurrent,
          contextRepos,
          contextWorktree,
          requirePublicTag,
          extensions: editingConnection ? editingConnection.extensions : [],
          draft: asDraft,
          enabled: effectiveEnabled,
        },
        expectedMtimeMs: agentsVersion.current,
        reason: asDraft ? `wizard-draft:${connId}` : `wizard-save:${connId}`,
      });

      if (!connRes.ok) {
        setErrorMsg(connRes.error || '保存连接配置失败');
        return null;
      }

      if (connRes.config) agentsVersion.current = connRes.config.files.agents.mtimeMs;
      persistedConnIdRef.current = connId.trim();
      return connRes;
    } catch (e) {
      setErrorMsg(`保存连接配置异常：${e instanceof Error ? e.message : String(e)}`);
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleFinish(asDraft: boolean, enabledOverride?: boolean) {
    const res = await persistConnection({ asDraft, enabledOverride });
    if (res && res.config && res.backups && res.runtimeState) {
      onCompleted({
        config: res.config,
        backups: res.backups,
        runtimeState: res.runtimeState,
      });
      onClose();
    }
  }

  async function handleConfirmReleaseBot() {
    if (!releaseTarget) return;
    setReleaseBusy(true);
    setReleaseError('');
    try {
      let latestMtime = agentsVersion.current;
      let latestPayload: {
        config: ConfigurationSnapshot;
        backups: BackupManifest[];
        runtimeState: SupervisorState;
      } | null = null;
      for (const boundConn of releaseTarget.bindings) {
        const res = releaseAlsoDelete
          ? await window.chatDevDesktop.deleteConnection({
              id: boundConn.id,
              expectedMtimeMs: latestMtime,
            })
          : await window.chatDevDesktop.unbindConnection({
              id: boundConn.id,
              expectedMtimeMs: latestMtime,
            });
        if (!res.ok) {
          setReleaseError(res.error || `断开原连接「${boundConn.id}」失败`);
          return;
        }
        if (res.config && res.backups && res.runtimeState) {
          latestMtime = res.config.files.agents.mtimeMs;
          agentsVersion.current = latestMtime;
          latestPayload = {
            config: res.config,
            backups: res.backups,
            runtimeState: res.runtimeState,
          };
        }
      }
      if (latestPayload) {
        onPersisted?.(latestPayload);
      }
      const releasedBot = releaseTarget.bot;
      setLocalBot(releasedBot.id);
      setMiraChatRoom(releasedBot.roomId || '');
      setMiraChatAs(releasedBot.peerUid || '');
      setReleaseTarget(null);
      void onRefreshDiscover();
    } catch (e) {
      setReleaseError(`断开原连接异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReleaseBusy(false);
    }
  }

  const isEditingNonDraft = Boolean(editingConnection && !editingConnection.draft);
  const canTestCurrentConnection = Boolean(
    isEditingNonDraft
    && editingConnection?.enabled
    && !editingSwitchedBackend
    && localBot.trim(),
  );
  const canProceedStep1 = Boolean(connId.trim());
  const canProceedStep2 = Boolean(connId.trim());
  const canFinishStep3 = Boolean(localTool && localBot.trim());
  const canJumpToStep = (targetStep: 1 | 2 | 3) => {
    if (saving) return false;
    if (editingConnection) return true;
    return targetStep <= step;
  };

  const hasAvailableBots = Boolean(activeToolInfo?.bots.some((b) => (
    findLocalBotBindings(config.connections, localTool, b.id, connId).length === 0
  )));

  const wizardSteps: Array<{ n: 1 | 2 | 3; title: string }> = [
    { n: 1, title: '回调配置' },
    { n: 2, title: '填写凭据' },
    { n: 3, title: '选择本地助手' },
  ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeDisabled={saving || releaseBusy}
      closeOnEscape={!saving && !testModalOpen && !releaseTarget}
      panelClassName="wide"
      ariaLabel={editingConnection ? '编辑连接' : '新建连接'}
    >
      <div className="card-header">
        <h3 className="card-title">
          <ArrowLeftRight size={16} />
          {editingConnection ? `编辑连接：${getPlatformRobotName(editingConnection)}` : '新建连接'}
        </h3>
        <IconButton icon={X} label="关闭" disabled={saving} onClick={onClose} />
      </div>

      <div className="stepper" role="tablist" aria-label="连接配置步骤">
        {wizardSteps.map((s, idx) => {
          const clickable = canJumpToStep(s.n);
          const isDone = step > s.n || (Boolean(editingConnection) && s.n < step);
          const isActive = step === s.n;
          return (
            <Fragment key={s.n}>
              <div className="step-item">
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  disabled={!clickable}
                  className={`step-chip ${isActive ? 'active' : (isDone ? 'done' : '')}`}
                  onClick={() => { if (clickable) setStep(s.n); }}
                >
                  <span className="step-num">
                    {isDone ? <Check size={13} /> : s.n}
                  </span>
                  <span>{s.title}</span>
                </button>
                {idx < wizardSteps.length - 1 && (
                  <span className={`step-line ${step > s.n ? 'done' : ''}`} aria-hidden="true" />
                )}
              </div>
            </Fragment>
          );
        })}
      </div>

      <div ref={bodyRef} className="modal-body stack">
        {errorMsg && (
          <div className="alert danger">
            <div className="alert-title"><AlertTriangle size={15} /> {errorMsg}</div>
          </div>
        )}

        {/* ========== STEP 1: 回调配置 ========== */}
        {step === 1 && (
          <div className="stack">
            {ids.length > 1 && !editingConnection && (
              <SegmentedControl
                options={ids.map((value) => ({ value, label: PLATFORM_LABELS[value] }))}
                value={platform}
                onChange={handleSelectPlatform}
              />
            )}

            {platform === 'weaver-oa'
              && (!editingConnection || editingConnection.draft)
              && config.connections.some((c) => c.draft && c.channelBindings['weaver-oa']) && (
                <div className="field">
                  <label>选择草稿或新建回调</label>
                  <select
                    value={editingConnection?.id || ''}
                    onChange={(e) => onChooseDraft(config.connections.find((c) => c.id === e.target.value) || null)}
                  >
                    <option value="">为新机器人生成回调</option>
                    {config.connections
                      .filter((c) => c.draft && c.channelBindings['weaver-oa'])
                      .map((c) => (
                        <option key={c.id} value={c.id}>{c.name} · {c.id} · 草稿</option>
                      ))}
                  </select>
                </div>
              )}

            {platform === 'weaver-oa' ? (
              <div className="stack">
                <p className="secondary" style={{ margin: 0, fontSize: 13, lineHeight: 1.65 }}>
                  以下两项由系统生成，只读不可修改。请在泛微 OA 机器人编辑页 → 「回调设置」选择「自定义回调」，分别填入「外部回调 URL」和「外部回调 Secret」；保存凭据后回调地址保持不变。
                </p>

                <div className="field-grid">
                  <div className="field">
                    <label>外部回调 URL</label>
                    <input readOnly value={fullWebhookUrl} className="mono" />
                  </div>
                  <div className="field">
                    <label>外部回调 Secret</label>
                    <input readOnly value={secretDisplayValue} className="mono" />
                  </div>
                </div>

                <div className="wizard-copy-bar">
                  <div className="row-wrap">
                    <CopyButton text={fullWebhookUrl} label="复制 URL" />
                    {callbackSecret ? (
                      <CopyButton text={callbackSecret} label="复制 Secret" />
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!hasSavedCallbackSecret}
                        onClick={() => { void handleCopySavedSecret(); }}
                      >
                        {secretCopyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
                        {secretCopyState === 'copied'
                          ? '已复制（60s 后自动清空）'
                          : secretCopyState === 'error'
                            ? '复制失败'
                            : '复制 Secret'}
                      </button>
                    )}
                  </div>
                  <div className="row-wrap">
                    {resolvedCallback.source === 'public_config' ? (
                      <span className="pill ok">内网穿透地址</span>
                    ) : resolvedCallback.source === 'detected_tunnel' ? (
                      <span className="pill ok">已识别 {resolvedCallback.tunnelProvider}</span>
                    ) : (
                      <span className="pill warn">未配置内网穿透 · 仅局域网</span>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setShowCallbackConfig((v) => !v)}
                    >
                      {showCallbackConfig ? '收起穿透设置' : '配置穿透地址 / 路径'}
                    </button>
                  </div>
                </div>

                {(showCallbackConfig || resolvedCallback.source === 'lan_fallback') && (
                  <div className="stack-sm" style={{ padding: '12px 14px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }}>
                    <div className="field-grid">
                      <div className="field">
                        <label>内网穿透基础地址（PUBLIC_BASE_URL）</label>
                        <input
                          value={publicBaseUrlInput}
                          onChange={(e) => setPublicBaseUrlInput(e.target.value)}
                          placeholder="https://your-tunnel.example.com（Tailscale / Cloudflare / ngrok / frp）"
                          className="mono"
                        />
                        <span className="field-hint">
                          本地接收 OA 回调需将本机端口 {port} 映射到公网 HTTPS 地址；保存时同步写入配置。
                        </span>
                      </div>
                      <div className="field">
                        <label>回调路径（可选，默认独立路径）</label>
                        <input
                          value={webhookPath}
                          onChange={(e) => setWebhookPath(e.target.value)}
                          placeholder={`/webhook/weaver-oa/${connId || 'oa-bot'}`}
                          className="mono"
                        />
                        <span className="field-hint">
                          每个新机器人默认使用独立路径；兼容旧版单路由机器人可填 /callback。
                        </span>
                      </div>
                    </div>
                    {Boolean(discovered?.publicTunnels?.length) && (
                      <div className="row-wrap" style={{ fontSize: 12 }}>
                        <span className="muted">检测到本机穿透通道：</span>
                        {discovered!.publicTunnels!.map((t) => (
                          <button
                            key={t.url}
                            type="button"
                            className="btn btn-sm"
                            disabled={normalizePublicBaseUrl(publicBaseUrlInput) === normalizePublicBaseUrl(t.url)}
                            onClick={() => setPublicBaseUrlInput(t.url)}
                          >
                            使用探测到的 {t.provider}（{t.url}）
                          </button>
                        ))}
                      </div>
                    )}
                    {resolvedCallback.source === 'lan_fallback' && !publicBaseUrlInput.trim() && (
                      <div className="alert warn" style={{ padding: '8px 12px', fontSize: 12 }}>
                        OA 云端无法直接访问局域网 IP，请先在上方填写你的内网穿透 HTTPS 地址。
                      </div>
                    )}
                  </div>
                )}

                <div className="wizard-divider" />

                <div className="muted" style={{ fontSize: 12.5, lineHeight: 1.65 }}>
                  「事件订阅」只勾选「群组中@机器人事件」（不要勾选群聊全部消息，避免机器人回复自己）。请在 OA 回调设置中同时勾选事件类型、触发群组、触发人、消息内容、触发内容、@人员列表等参数；外部回调 Secret 仅本机可见。
                </div>
              </div>
            ) : (
              <div className="card">
                <div className="card-header">
                  <span className="card-title" style={{ fontSize: 13 }}>
                    {PLATFORM_LABELS[platform]}接入说明
                  </span>
                </div>
                <div className="card-body stack-sm">
                  <div className="secondary" style={{ fontSize: 13 }}>
                    {PLATFORM_LABELS[platform]}采用长连接或扫码方式接入，无需配置外部回调 URL。系统已自动分配连接标识 <span className="mono">{connId}</span>，请点击「下一步：填写凭据」继续配置。
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ========== STEP 2: 填写凭据 ========== */}
        {step === 2 && (
          <div className="stack">
            {currentPlugin?.needsSdk && !currentPlugin.sdkInstalled && (
              <div className="alert warn" style={{ padding: '10px 12px' }}>
                <div className="row-between">
                  <span>{PLATFORM_LABELS[platform]} 依赖组件尚未安装，安装后才能正常连接。</span>
                  <button type="button" className="btn btn-primary btn-sm" disabled={installingSdk} onClick={() => void handleInstallSdk()}>
                    <Download size={13} /> {installingSdk ? '安装中...' : '安装组件'}
                  </button>
                </div>
              </div>
            )}

            {authTestResult && (
              <div className={`alert ${authTestResult.ok ? 'ok' : 'danger'}`} style={{ padding: '9px 12px', fontSize: 12.5 }}>
                <div className="alert-title">
                  {authTestResult.ok
                    ? `凭据校验通过${authTestResult.elapsedMs ? `（${authTestResult.elapsedMs}ms` : ''}${authTestResult.tokenTail ? `，Token 尾号 ****${authTestResult.tokenTail}` : ''}${authTestResult.elapsedMs ? '）' : ''}`
                    : (authTestResult.error || '凭据校验未通过')}
                </div>
                {authTestResult.note && <div>{authTestResult.note}</div>}
              </div>
            )}

            <div className="field-grid">
              <div className="field">
                <div className="row-between">
                  <label style={{ margin: 0 }}>名称</label>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={loadingBotProfile}
                    onClick={() => {
                      setNameTouched(false);
                      void loadPlatformBotProfile(platform, connId, webhookPath);
                    }}
                  >
                    <RefreshCw size={11} /> {loadingBotProfile ? '获取中...' : '自动获取'}
                  </button>
                </div>
                <input
                  value={connName}
                  onChange={(e) => {
                    setNameTouched(true);
                    setConnName(e.target.value);
                  }}
                  placeholder={
                    autoPlatformName
                    || (platform === 'weaver-oa' ? '如：OA助手（留空则在首次回调时自动同步）' : `如：${PLATFORM_LABELS[platform]}助手`)
                  }
                />
              </div>

              <div className="field">
                <label>渠道</label>
                <div className="wizard-channel-box">
                  <span className="pill">{PLATFORM_LABELS[platform]}</span>
                  <span className="muted" style={{ fontSize: 12 }}>创建后不可修改</span>
                </div>
              </div>

              {platform === 'weaver-oa' && (
                <>
                  <div className="field">
                    <label>OA地址</label>
                    <input
                      value={oaAuthBase}
                      onChange={(e) => setOaAuthBase(e.target.value)}
                      placeholder="https://oa.example.com"
                      className="mono"
                    />
                    <span className="field-hint">OAuth2 地址与业务接口地址统一使用此地址</span>
                    <label className="row" style={{ gap: 6, fontSize: 12, marginTop: 2, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        style={{ width: 'auto' }}
                        checked={oaSeparateApiBase}
                        onChange={(e) => setOaSeparateApiBase(e.target.checked)}
                      />
                      <span className="muted">业务接口使用其他地址</span>
                    </label>
                    {oaSeparateApiBase && (
                      <input
                        aria-label="业务接口地址"
                        value={oaApiBase}
                        onChange={(e) => setOaApiBase(e.target.value)}
                        placeholder="https://oa-api.example.com"
                        className="mono"
                      />
                    )}
                  </div>

                  <div className="field">
                    <label>Corpid</label>
                    <input
                      value={oaCorpid}
                      onChange={(e) => setOaCorpid(e.target.value)}
                      placeholder="请输入企业 Corpid"
                      className="mono"
                    />
                    <span className="field-hint">泛微 OA 后台「开发者资料」中的企业唯一标识。</span>
                  </div>

                  <div className="field">
                    <label>app_key</label>
                    <input
                      value={oaAppKey}
                      onChange={(e) => setOaAppKey(e.target.value)}
                      placeholder={
                        config.env.OA_APP_KEY?.present
                          ? `已配置（${config.env.OA_APP_KEY.value}）· 留空保留，填写则替换`
                          : '请输入 OA 应用 app_key'
                      }
                      className="mono"
                    />
                  </div>

                  <div className="field">
                    <label>app_secret</label>
                    <input
                      type="password"
                      value={oaAppSecret}
                      onChange={(e) => setOaAppSecret(e.target.value)}
                      placeholder={
                        config.env.OA_APP_SECRET?.present
                          ? '已配置 · 留空保留，填写则替换'
                          : '请输入 OA 应用 app_secret'
                      }
                      className="mono"
                    />
                  </div>

                  <div className="field">
                    <label>webhook</label>
                    <input
                      value={oaWebhookUrl}
                      onChange={(e) => setOaWebhookUrl(e.target.value)}
                      placeholder={
                        oaBinding?.webhookUrlMasked
                          ? `已保存：${oaBinding.webhookUrlMasked}，留空保持不变`
                          : (oaBinding?.hasWebhookToken
                            ? '已保存原 Token，留空保持不变'
                            : 'OA 机器人编辑页的 Webhook 地址或 Token；可留空，首次回调自动学习')
                      }
                      className="mono"
                    />
                    {/^https?:\/\//i.test(oaWebhookUrl.trim()) && extractedTokenMask && (
                      <span className="field-hint">
                        已自动识别机器人 Token：<strong className="mono">{extractedTokenMask}</strong>，保存后将脱敏存储。
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label>签名校验</label>
                    <input
                      value={oaSignSecret}
                      onChange={(e) => {
                        setOaSignSecret(e.target.value);
                        if (e.target.value.trim() && !oaSecurity.signEnabled) {
                          setOaSecurity((prev) => ({ ...prev, signEnabled: true }));
                        }
                      }}
                      placeholder={
                        oaBinding?.hasSignSecret
                          ? 'OA 「安全设置 → 签名校验」的 token（已配置，留空保留）'
                          : 'OA 「安全设置 → 签名校验」的 token（可选，留空保留）'
                      }
                      className="mono"
                    />
                  </div>
                </>
              )}

              {platform === 'dingtalk' && (
                <>
                  <div className="field">
                    <label>Client ID / AppKey</label>
                    <input
                      value={dtClientId}
                      onChange={(e) => setDtClientId(e.target.value)}
                      placeholder="dingxxxxxxxx"
                      className="mono"
                    />
                  </div>
                  <div className="field">
                    <label>Client Secret / AppSecret</label>
                    <input
                      type="password"
                      value={dtClientSecret}
                      onChange={(e) => setDtClientSecret(e.target.value)}
                      placeholder={
                        config.env.DINGTALK_CLIENT_SECRET?.present
                          ? '已配置 · 留空保留，填写则替换'
                          : '请输入钉钉应用 Client Secret'
                      }
                      className="mono"
                    />
                  </div>
                  <div className="field" style={{ gridColumn: '1 / -1' }}>
                    <label>Robot Code（可选）</label>
                    <input
                      value={dtRobotCode}
                      onChange={(e) => setDtRobotCode(e.target.value)}
                      placeholder="留空默认与 Client ID 一致"
                      className="mono"
                    />
                  </div>
                </>
              )}

              {platform === 'feishu' && (
                <>
                  <div className="field">
                    <label>App ID</label>
                    <input
                      value={fsAppId}
                      onChange={(e) => setFsAppId(e.target.value)}
                      placeholder="cli_xxxxxxxx"
                      className="mono"
                    />
                  </div>
                  <div className="field">
                    <label>App Secret</label>
                    <input
                      type="password"
                      value={fsAppSecret}
                      onChange={(e) => setFsAppSecret(e.target.value)}
                      placeholder={
                        config.env.FEISHU_APP_SECRET?.present
                          ? '已配置 · 留空保留，填写则替换'
                          : '请输入飞书应用 App Secret'
                      }
                      className="mono"
                    />
                  </div>
                </>
              )}

              {platform === 'wecom' && (
                <>
                  <div className="field">
                    <label>Bot ID</label>
                    <input
                      value={wcBotId}
                      onChange={(e) => setWcBotId(e.target.value)}
                      placeholder="企业微信智能机器人 Bot ID"
                      className="mono"
                    />
                  </div>
                  <div className="field">
                    <label>Bot Secret</label>
                    <input
                      type="password"
                      value={wcBotSecret}
                      onChange={(e) => setWcBotSecret(e.target.value)}
                      placeholder={
                        config.env.WECOM_BOT_SECRET?.present
                          ? '已配置 · 留空保留，填写则替换'
                          : '请输入企业微信机器人 Secret'
                      }
                      className="mono"
                    />
                  </div>
                </>
              )}

              {platform === 'wechat' && (
                <>
                  <div className="card" style={{ gridColumn: '1 / -1' }}>
                    <div className="card-header">
                      <span className="card-title" style={{ fontSize: 13 }}>
                        <QrCode size={14} /> 微信 iLink 扫码登录
                      </span>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleStartWechatQr()}>
                        <RefreshCw size={12} /> {wxQrState ? '刷新二维码' : '获取登录二维码'}
                      </button>
                    </div>
                    <div className="card-body stack-sm" style={{ alignItems: 'center', textAlign: 'center' }}>
                      {currentPlugin?.loggedIn ? (
                        <div className="alert ok" style={{ width: '100%', textAlign: 'left', padding: '8px 12px' }}>
                          <div className="alert-title">已扫码登录微信 iLink</div>
                          <div className="mono" style={{ fontSize: 12 }}>Bot ID: {currentPlugin.botId || '已就绪'}</div>
                        </div>
                      ) : (
                        <div className="muted" style={{ fontSize: 12.5 }}>
                          点击右上角「获取登录二维码」，使用手机微信扫码确认登录。
                        </div>
                      )}
                      {wxQrState && (
                        <div className="stack-sm" style={{ alignItems: 'center' }}>
                          {wxQrState.status === 'loading' && <div className="muted">正在申请二维码...</div>}
                          {wxQrState.matrix && <WizardWechatQr matrix={wxQrState.matrix} />}
                          <span className="pill info">
                            {wxQrState.status === 'wait' && '等待手机微信扫码...'}
                            {wxQrState.status === 'scaned' && '已扫码，请在手机点击「确认登录」'}
                            {wxQrState.status === 'confirmed' && '扫码登录成功！凭证已自动保存'}
                            {wxQrState.status === 'expired' && '二维码已过期，请点击刷新'}
                            {wxQrState.status === 'error' && `轮询异常：${wxQrState.error || ''}`}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="field" style={{ gridColumn: '1 / -1' }}>
                    <label>微信私聊触发白名单（可选）</label>
                    <input
                      value={wxAllowedUsers}
                      onChange={(e) => setWxAllowedUsers(e.target.value)}
                      placeholder="留空或 * 表示不限制，多个用逗号分隔"
                    />
                  </div>
                </>
              )}
            </div>

            {platform !== 'wechat' && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={testingAuth}
                  onClick={() => void handleTestCredentials()}
                >
                  <ShieldCheck size={13} /> {testingAuth ? '校验中...' : '校验应用凭据'}
                </button>
              </div>
            )}

            {platform === 'weaver-oa' && willAutoRelearnOaRobot && (
              <div className="alert info" style={{ padding: '9px 12px', fontSize: 12.5 }}>
                已变更 Webhook 或安全设置：保存后将自动重置旧机器人身份，收到下一条群消息或测试消息时自动识别新机器人（无需手动填写机器人 ID）。
              </div>
            )}

            {platform === 'weaver-oa' && (
              <details className="wizard-more-security">
                <summary>更多安全设置（IP 白名单 / 自定义关键词 · 可选）</summary>
                <div className="stack-sm">
                  <div className="row-wrap">
                    <ChipToggle
                      selected={oaSecurity.signEnabled}
                      label="签名校验"
                      onClick={() => setOaSecurity({ ...oaSecurity, signEnabled: !oaSecurity.signEnabled })}
                    />
                    <ChipToggle
                      selected={oaSecurity.ipWhitelistEnabled}
                      label="IP 白名单"
                      onClick={() => setOaSecurity({ ...oaSecurity, ipWhitelistEnabled: !oaSecurity.ipWhitelistEnabled })}
                    />
                    <ChipToggle
                      selected={oaSecurity.keywordEnabled}
                      label="自定义关键词"
                      onClick={() => setOaSecurity({ ...oaSecurity, keywordEnabled: !oaSecurity.keywordEnabled })}
                    />
                  </div>

                  {oaSecurity.ipWhitelistEnabled && (
                    <div className="stack-sm">
                      {lanIps.length > 0 && (
                        <div className="row-wrap" style={{ fontSize: 12 }}>
                          <span className="muted">本机探测 IP：</span>
                          {lanIps.slice(0, 3).map((ni) => (
                            <button key={ni.address} type="button" className="btn btn-xs" onClick={() => addIp(ni.address)}>
                              + {ni.address}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="row-wrap">
                        {oaSecurity.ipWhitelist.map((ip) => (
                          <span key={ip} className="pill info mono">
                            {ip}
                            <IconButton compact icon={X} label="移除 IP" onClick={() => setOaSecurity({ ...oaSecurity, ipWhitelist: oaSecurity.ipWhitelist.filter((x) => x !== ip) })} />
                          </span>
                        ))}
                      </div>
                      <div className="row">
                        <input
                          value={ipInput}
                          onChange={(e) => setIpInput(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addIp(); } }}
                          placeholder="输入 IP 地址或地址段，如 123.12.1.*"
                          className="mono"
                          style={{ flex: 1 }}
                        />
                        <button type="button" className="btn btn-sm" disabled={oaSecurity.ipWhitelist.length >= 10} onClick={() => addIp()}>
                          <Plus size={12} /> 添加
                        </button>
                      </div>
                    </div>
                  )}

                  {oaSecurity.keywordEnabled && (
                    <div className="stack-sm">
                      <div className="row-wrap">
                        {oaSecurity.keywords.map((kw) => (
                          <span key={kw} className="pill info">
                            {kw}
                            <IconButton compact icon={X} label="移除关键词" onClick={() => setOaSecurity({ ...oaSecurity, keywords: oaSecurity.keywords.filter((x) => x !== kw) })} />
                          </span>
                        ))}
                      </div>
                      <div className="row">
                        <input
                          value={kwInput}
                          maxLength={10}
                          onChange={(e) => setKwInput(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addKeyword(); } }}
                          placeholder="输入关键词，最多 10 个字符"
                          style={{ flex: 1 }}
                        />
                        <button type="button" className="btn btn-sm" disabled={oaSecurity.keywords.length >= 10} onClick={addKeyword}>
                          <Plus size={12} /> 添加
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </details>
            )}
          </div>
        )}

        {/* ========== STEP 3: 选择本地助手 ========== */}
        {step === 3 && (
          <div className="stack">
            <div className="binding-banner">
              <div className="row">
                <Radio size={15} />
                <strong>{PLATFORM_LABELS[platform]} · {effectiveName}</strong>
              </div>
              <ArrowLeftRight size={15} style={{ opacity: 0.7 }} />
              <div className="row">
                <Cpu size={15} />
                <strong>
                  {toolNames[localTool]} · {selectedBotMeta?.name || localBot || '请选择助手'}
                </strong>
              </div>
            </div>

            {editingSwitchedBackend && previousLocalDisplay && (
              <div className="alert warn" style={{ padding: '10px 12px', fontSize: 12.5 }}>
                该连接原绑定于「{toolNames[editingConnection!.localTarget.tool] || editingConnection!.localTarget.tool} · {previousLocalDisplay.name}」，当前系统本地助手工具已切换为「{toolNames[activeBackend]}」，原连接已失效停用。请从下方重新选择「{toolNames[activeBackend]}」助手后保存并启用。
              </div>
            )}

            <div className="row-between">
              <div className="row-wrap">
                <Cpu size={16} />
                <strong>{toolNames[localTool]}</strong>
                <span className={activeToolInfo?.running ? 'pill ok' : 'pill warn'}>
                  {activeToolInfo?.running ? '运行中' : activeToolInfo?.installed ? '未运行' : '未检测到'}
                </span>
                <span className="muted">{activeToolInfo?.bots.length || 0} 个助手</span>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={discovering}
                  onClick={async () => {
                    setDiscovering(true);
                    try { await onRefreshDiscover(); } finally { setDiscovering(false); }
                  }}
                >
                  <RefreshCw size={13} />
                  {discovering ? '查找中...' : '重新查找'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setManualBotMode((v) => !v)}
                >
                  {manualBotMode ? '返回助手列表' : '手动填写 ID'}
                </button>
              </div>
            </div>

            <div className="stack-sm">
              <div style={{ fontWeight: 600 }}>选择负责回复的本地助手</div>

              {!manualBotMode && activeToolInfo && activeToolInfo.bots.length > 0 ? (
                <>
                  <div className="grid-2">
                    {activeToolInfo.bots.map((bot) => {
                      const otherBindings = findLocalBotBindings(config.connections, localTool, bot.id, connId);
                      const isBoundByOther = otherBindings.length > 0;
                      const boundNames = otherBindings.map((b) => getPlatformRobotName(b)).join('、');
                      return (
                        <div key={bot.id} className="stack-sm" style={{ gap: 6 }}>
                          <OptionCard
                            selected={localBot === bot.id}
                            disabled={isBoundByOther}
                            title={bot.name}
                            badge={
                              isBoundByOther
                                ? <span className="pill warn">已被 {boundNames} 绑定</span>
                                : <span className="pill ok">空闲可选</span>
                            }
                            description={<span className="mono">ID: {bot.id}{bot.roomId ? ' · 房间已自动匹配' : ''}</span>}
                            onClick={() => {
                              setLocalBot(bot.id);
                              setMiraChatRoom(bot.roomId || '');
                              setMiraChatAs(bot.peerUid || '');
                            }}
                          />
                          {isBoundByOther && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ alignSelf: 'flex-start' }}
                              onClick={() => {
                                setReleaseError('');
                                setReleaseAlsoDelete(false);
                                setReleaseTarget({ bot, bindings: otherBindings });
                              }}
                            >
                              <Unlink size={12} /> 断开「{boundNames}」并释放此助手
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {!hasAvailableBots && (
                    <div className="alert warn" style={{ padding: '9px 12px', fontSize: 12.5 }}>
                      当前发现的助手均已被其他连接绑定；你可以点击对应助手下方的「断开并释放」，或前往 {toolNames[localTool]} 新建助手后点击「重新查找」。
                    </div>
                  )}
                </>
              ) : (
                <div className="card">
                  <div className="card-body field-grid">
                    <div className="field">
                      <label>{localTool === 'mira' ? 'Mira 助手标识' : 'OpenBot 名称或 ID'}</label>
                      <input
                        value={localBot}
                        onChange={(e) => setLocalBot(e.target.value)}
                        placeholder={localTool === 'mira' ? 'dev-agent' : '开发Agent'}
                      />
                      <span className="field-hint">
                        {activeToolInfo && activeToolInfo.bots.length === 0
                          ? `${activeToolInfo.statusText}；也可直接手填后保存。`
                          : '填写目标助手的稳定 ID 或名称。'}
                      </span>
                    </div>
                    {localTool === 'mira' && (
                      <div className="field">
                        <label>指定房间 ID</label>
                        <input
                          value={miraChatRoom}
                          onChange={(e) => setMiraChatRoom(e.target.value)}
                          placeholder="留空自动匹配，如 dm-ai-dev-agent+usr_..."
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="modal-footer">
        <div className="row">
          {step > 1 ? (
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}
            >
              <ArrowLeft size={14} /> 上一步
            </button>
          ) : (
            <button type="button" className="btn" disabled={saving} onClick={onClose}>
              返回列表
            </button>
          )}
          {isEditingNonDraft ? (
            <button
              type="button"
              className="btn"
              disabled={saving || !canProceedStep1 || !canFinishStep3}
              onClick={() => void handleFinish(false, editingSwitchedBackend ? true : editingConnection!.enabled)}
            >
              <Save size={14} /> 保存修改
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={saving || !connId.trim()}
              onClick={() => void handleFinish(true)}
            >
              <Save size={14} /> 保存为草稿
            </button>
          )}
        </div>

        <div className="row">
          {step === 1 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || !canProceedStep1}
              onClick={() => setStep(2)}
            >
              下一步：填写凭据
              <ArrowRight size={14} />
            </button>
          )}
          {step === 2 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || !canProceedStep2}
              onClick={() => setStep(3)}
            >
              下一步：选择本地助手
              <ArrowRight size={14} />
            </button>
          )}
          {step === 3 && (
            <>
              {canTestCurrentConnection && (
                <button
                  type="button"
                  className="btn"
                  disabled={saving || !canProceedStep1 || !canFinishStep3}
                  onClick={() => setTestModalOpen(true)}
                >
                  <ShieldCheck size={14} /> 测试连接
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || !canProceedStep1 || !canFinishStep3}
                onClick={() => void handleFinish(false, true)}
              >
                <CheckCircle2 size={14} />
                {saving
                  ? '保存中...'
                  : (isEditingNonDraft
                    ? (editingConnection!.enabled && !editingSwitchedBackend ? '保存并完成' : '保存并启用')
                    : '启用连接')}
              </button>
            </>
          )}
        </div>
      </div>

      {canTestCurrentConnection && (
        <ConnectionTestModal
          open={testModalOpen}
          target={{
            id: connId.trim(),
            name: effectiveName,
            platform,
            localTool,
            localBot: localBot.trim(),
            webhookUrl: platform === 'weaver-oa' ? fullWebhookUrl : undefined,
            callbackSource: platform === 'weaver-oa' ? resolvedCallback.source : undefined,
            hasCallbackSecret: Boolean(callbackSecret || oaBinding?.hasCallbackSecret),
            oaSecurity: platform === 'weaver-oa' ? oaSecurity : undefined,
            hasSignSecret: Boolean(oaSignSecret.trim() || oaBinding?.hasSignSecret),
            hasWebhookToken: Boolean(oaWebhookUrl.trim() || oaBinding?.hasWebhookToken),
          }}
          config={config}
          runtime={runtime}
          discovered={discovered}
          onClose={() => setTestModalOpen(false)}
        />
      )}

      <Modal
        open={Boolean(releaseTarget)}
        onClose={() => setReleaseTarget(null)}
        closeDisabled={releaseBusy}
        backdropStyle={{ zIndex: 75 }}
        title={
          <>
            <Unlink size={16} /> 断开原连接并释放本地助手：{releaseTarget?.bot.name || ''}
          </>
        }
      >
        {releaseTarget && (
          <>
            <div className="modal-body stack-sm">
              {releaseError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {releaseError}
                </div>
              )}
              <div>
                本地助手 <strong>{releaseTarget.bot.name}</strong> 当前正绑定在{' '}
                <strong>{releaseTarget.bindings.map((b) => getPlatformRobotName(b)).join('、')}</strong>。
                确认断开原关联并立即释放给当前新连接使用吗？
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                断开过程将安全清空旧连接的会话，防止新旧机器人串话；原配置会自动备份。
              </div>
              <label className="row" style={{ gap: 8, marginTop: 4, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={releaseAlsoDelete}
                  disabled={releaseBusy}
                  onChange={(e) => setReleaseAlsoDelete(e.target.checked)}
                />
                <span>同时移除原连接记录（不勾选则保留原机器人回调配置为待关联草稿）</span>
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" disabled={releaseBusy} onClick={() => setReleaseTarget(null)}>取消</button>
              <button
                type="button"
                className={`btn ${releaseAlsoDelete ? 'btn-danger' : 'btn-primary'}`}
                disabled={releaseBusy}
                onClick={() => void handleConfirmReleaseBot()}
              >
                <Unlink size={14} />
                {releaseBusy ? '正在断开...' : '确认断开并选用'}
              </button>
            </div>
          </>
        )}
      </Modal>
    </Modal>
  );
}
