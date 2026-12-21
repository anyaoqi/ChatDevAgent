import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Radio,
  RefreshCw,
  Save,
  ShieldCheck,
  Unlink,
  X,
} from 'lucide-react';
import type {
  BackupManifest,
  ChannelBotProfileResult,
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredBotItem,
  DiscoveredToolsResult,
  OaRobotSecurityConfig,
  SupervisorState,
} from '../types/desktop';
import {
  findLocalBotBindings,
  getPlatformRobotName,
  normalizePublicBaseUrl,
  platforms,
  PLATFORM_LABELS,
  resolveOaCallbackUrl,
  toolNames,
  type PlatformId,
} from '../platforms';
import { CopyButton, IconButton, Modal, OptionCard, SegmentedControl } from './Controls';
import { generateLocalCallbackSecret, CallbackInfo, OaRobotFields } from './OaRobotFields';
import { ConnectionTestModal } from './ConnectionTestModal';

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

const ROLE_PRESETS = [
  {
    key: 'dev',
    label: '开发助手',
    hint: '默认开启项目仓库路径与独立工作区',
    contextRepos: true,
    contextWorktree: true,
    requirePublicTag: false,
    extensions: [] as string[],
  },
  {
    key: 'product',
    label: '产品助手',
    hint: '默认开启「仅外发【群回复】」与产品需求池',
    contextRepos: false,
    contextWorktree: false,
    requirePublicTag: true,
    extensions: ['product-workflow'],
  },
  {
    key: 'agile',
    label: '敏捷助手',
    hint: '默认轻量问答与缺陷巡检模式',
    contextRepos: false,
    contextWorktree: false,
    requirePublicTag: false,
    extensions: [] as string[],
  },
  {
    key: 'custom',
    label: '自定义',
    hint: '默认基础问答模式，可在连接管理中按需开启策略',
    contextRepos: false,
    contextWorktree: false,
    requirePublicTag: false,
    extensions: [] as string[],
  },
];

function nextAvailableId(base: string, existingIds: Set<string>) {
  if (!existingIds.has(base)) return base;
  for (let i = 2; i <= 20; i++) {
    const cand = `${base}-${i}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `${base}-${Date.now().toString(36).slice(-3)}`;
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
  const [platform, setPlatform] = useState<PlatformId>(defaultPlatform);
  const oaChannel = config.channels.find((c) => c.id === 'weaver-oa');
  const oaAppReady = oaChannel?.missingRequired.length === 0;

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [discovering, setDiscovering] = useState(false);

  // Step 1: 平台与外部回调
  const [sourceType, setSourceType] = useState<'org' | 'personal'>('org');
  const [rolePreset, setRolePreset] = useState('dev');
  const [connId, setConnId] = useState(() => nextAvailableId('oa-bot', existingIds));
  const [connName, setConnName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [robotUid, setRobotUid] = useState('');
  const [resetRobotIdentity, setResetRobotIdentity] = useState(false);
  const [webhookPath, setWebhookPath] = useState(() => `/webhook/weaver-oa/${nextAvailableId('oa-bot', existingIds)}`);
  const [publicBaseUrlInput, setPublicBaseUrlInput] = useState(config.system.publicBaseUrl || '');
  const [showCallbackConfig, setShowCallbackConfig] = useState(!config.system.publicBaseUrl);
  const [callbackSecret, setCallbackSecret] = useState('');
  const [oaWebhookUrl, setOaWebhookUrl] = useState('');
  const [oaSignSecret, setOaSignSecret] = useState('');
  const [oaSecurity, setOaSecurity] = useState<OaRobotSecurityConfig>({
    keywordEnabled: false,
    keywords: [],
    ipWhitelistEnabled: false,
    ipWhitelist: [],
    signEnabled: true,
  });

  // Step 2: 本地助手（默认使用当前启用工具与推荐调用方式）
  const [localTool, setLocalTool] = useState<'mira' | 'openbot'>('mira');
  const [localBot, setLocalBot] = useState('');
  const [miraMode, setMiraMode] = useState<'chat' | 'session'>('chat');
  const [miraChatRoom, setMiraChatRoom] = useState('');
  const [miraChatAs, setMiraChatAs] = useState('');
  const [manualBotMode, setManualBotMode] = useState(false);

  // 策略默认值（由助手类型预设或编辑连接既有配置带出，不在向导中展开配置）
  const [maxConcurrent, setMaxConcurrent] = useState<number>(1);
  const [contextRepos, setContextRepos] = useState(true);
  const [contextWorktree, setContextWorktree] = useState(true);
  const [requirePublicTag, setRequirePublicTag] = useState(false);

  // 平台机器人名称自动获取
  const [botProfile, setBotProfile] = useState<ChannelBotProfileResult | null>(null);
  const [loadingBotProfile, setLoadingBotProfile] = useState(false);

  // Step 2 快捷断开原连接释放本地助手
  const [releaseTarget, setReleaseTarget] = useState<{ bot: DiscoveredBotItem; bindings: ConnectionView[] } | null>(null);
  const [releaseAlsoDelete, setReleaseAlsoDelete] = useState(false);
  const [releaseBusy, setReleaseBusy] = useState(false);
  const [releaseError, setReleaseError] = useState('');

  // 独立测试连接弹窗（仅已启用连接开放）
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

  const recommendedIp = discovered?.networkInterfaces?.[0]?.address || '';

  // 初始化编辑或新建状态
  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      persistedConnIdRef.current = null;
      botProfileSeqRef.current += 1;
      setTestModalOpen(false);
      setReleaseTarget(null);
      setBotProfile(null);
      return;
    }
    const initKey = `${editingConnection?.id || '__new__'}|${defaultPlatform}|${presetBot}`;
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

    const activeBackend: 'mira' | 'openbot' = config.system.agentBackend === 'openbot' ? 'openbot' : 'mira';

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
      const tool: 'mira' | 'openbot' = editingConnection.draft
        ? activeBackend
        : (editingConnection.localTarget.tool === 'openbot' ? 'openbot' : 'mira');
      setLocalTool(tool);
      setLocalBot(editingConnection.localTarget.botId || '');
      setMiraMode(editingConnection.localTarget.botMode === 'session' ? 'session' : 'chat');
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
      setRolePreset('dev');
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
      setContextRepos(true);
      setContextWorktree(true);
      setRequirePublicTag(false);
      setLocalTool(activeBackend);
      setLocalBot(presetBot);
      const bot = discovered?.tools[activeBackend].bots.find((item) => item.id === presetBot);
      // 不把本地助手名预填为平台机器人连接名；交由平台机器人名称自动获取或用户手动填写
      setConnName('');
      setNameTouched(false);
      setMiraChatRoom(bot?.roomId || '');
      setMiraChatAs(bot?.peerUid || '');
      setSourceType('org');
      setMaxConcurrent(1);
      setMiraMode('chat');
    }
  }, [open, editingConnection, defaultPlatform, config, existingIds, presetBot, discovered]);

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

  // 打开向导、切换平台或进入第 3 步时自动拉取平台机器人名称
  useEffect(() => {
    if (!open) return;
    if (step === 3 || platform === 'feishu' || platform === 'wechat') {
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
  const activeRolePreset = ROLE_PRESETS.find((r) => r.key === rolePreset) || ROLE_PRESETS[0];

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

  function applyRolePreset(presetKey: string) {
    setRolePreset(presetKey);
    const p = ROLE_PRESETS.find((x) => x.key === presetKey);
    if (!p || editingConnection) return;
    setContextRepos(p.contextRepos);
    setContextWorktree(p.contextWorktree);
    setRequirePublicTag(p.requirePublicTag);
  }

  async function saveOaAppEnvIfModified() {
    const updates: Record<string, string> = {};
    if (platform === 'weaver-oa' && !editingConnection && callbackSecret) {
      updates.CALLBACK_SECRET = callbackSecret;
    }
    const desiredPublicBaseUrl = normalizePublicBaseUrl(publicBaseUrlInput);
    if (platform === 'weaver-oa' && desiredPublicBaseUrl !== (config.system.publicBaseUrl || '')) {
      updates.PUBLIC_BASE_URL = desiredPublicBaseUrl;
    }
    if (!config.system.channels.includes(platform)) {
      updates.CHANNELS = [...config.system.channels, platform].filter(Boolean).join(',');
    }
    if (Object.keys(updates).length === 0) return { ok: true };
    const result = await window.chatDevDesktop.updateEnv({
      target: 'auto',
      updates,
      expectedMtimes: envMtimes.current,
      reason: `wizard-${platform}-app-config`,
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

  const savedOaBinding = editingConnection?.channelBindings['weaver-oa'];
  const savedOaSecurity = savedOaBinding?.security;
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
      const envRes = await saveOaAppEnvIfModified();
      if (!envRes.ok) {
        setErrorMsg(envRes.error || '保存平台设置失败');
        return null;
      }

      const preset = ROLE_PRESETS.find((x) => x.key === rolePreset);
      const effectiveEnabled = asDraft ? false : (enabledOverride ?? true);
      const typedName = connName.trim();
      const isCustomName = Boolean(nameTouched && typedName && typedName !== autoPlatformName);
      const finalName = typedName || autoPlatformName || connId.trim();
      const finalRobotName = isCustomName
        ? (platform === 'weaver-oa' && liveBindingName && liveBindingName !== connId.trim() ? liveBindingName : typedName)
        : (autoPlatformName || '');
      const connRes = await window.chatDevDesktop.upsertConnection({
        connection: {
          id: connId.trim(),
          name: finalName,
          customName: isCustomName,
          platform,
          sourceType,
          uid: willAutoRelearnOaRobot ? '' : robotUid.trim(),
          resetRobotIdentity: willAutoRelearnOaRobot,
          robotName: finalRobotName,
          callbackIp: platform === 'weaver-oa' ? (effectiveIp !== '127.0.0.1' ? effectiveIp : undefined) : undefined,
          webhookPath: platform === 'weaver-oa' ? (webhookPath.trim() || `/webhook/weaver-oa/${connId.trim()}`) : undefined,
          ...(platform === 'weaver-oa' ? {
            security: oaSecurity,
            signSecret: oaSecurity.signEnabled && oaSignSecret.trim() ? oaSignSecret.trim() : undefined,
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
          extensions: editingConnection ? editingConnection.extensions : (preset?.extensions || []),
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
  const canTestCurrentConnection = Boolean(isEditingNonDraft && editingConnection?.enabled);
  const canProceedStep1 = Boolean(connId.trim());
  const canProceedStep2 = Boolean(localTool && localBot.trim());
  const canJumpToStep = (targetStep: 1 | 2 | 3) => {
    if (saving) return false;
    if (editingConnection) {
      if (targetStep === 1) return true;
      if (targetStep === 2) return canProceedStep1;
      return canProceedStep1 && canProceedStep2;
    }
    return targetStep <= step;
  };

  const hasAvailableBots = Boolean(activeToolInfo?.bots.some((b) => (
    findLocalBotBindings(config.connections, localTool, b.id, connId).length === 0
  )));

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

        <div className="stepper">
          {([
            { n: 1 as const, title: '配置平台机器人' },
            { n: 2 as const, title: '配置本地助手' },
            { n: 3 as const, title: '确认并启用' },
          ]).map((s) => {
            const clickable = canJumpToStep(s.n);
            return (
              <button
                key={s.n}
                type="button"
                disabled={!clickable}
                className={`step-chip ${step === s.n ? 'active' : (step > s.n ? 'done' : '')}`}
                onClick={() => { if (clickable) setStep(s.n); }}
              >
                <span className="step-num">{s.n}</span>
                <span>{s.title}</span>
              </button>
            );
          })}
        </div>

        <div ref={bodyRef} className="modal-body stack">
          {errorMsg && (
            <div className="alert danger">
              <div className="alert-title"><AlertTriangle size={15} /> {errorMsg}</div>
            </div>
          )}

          {/* ========== STEP 1: 外部回调 / 平台 ========== */}
          {step === 1 && (
            <div className="stack">
              <div className="stack-sm">
                {ids.length > 1 && !editingConnection ? (
                  <SegmentedControl
                    options={ids.map((value) => ({ value, label: PLATFORM_LABELS[value] }))}
                    value={platform}
                    onChange={handleSelectPlatform}
                  />
                ) : (
                  <div className="row">
                    <Radio size={16} /> <strong>{PLATFORM_LABELS[platform]}</strong>
                    <ArrowRight size={15} />
                    <Cpu size={16} /> <strong>{toolNames[localTool]}</strong>
                  </div>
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
              </div>

              {platform === 'weaver-oa' ? (
                <>
                  <div className="card">
                    <div className="card-header">
                      <div className="row">
                        <strong>OA 外部回调</strong>
                        {resolvedCallback.source === 'public_config' ? (
                          <span className="pill ok">内网穿透地址</span>
                        ) : resolvedCallback.source === 'detected_tunnel' ? (
                          <span className="pill ok">已识别 {resolvedCallback.tunnelProvider}</span>
                        ) : (
                          <span className="pill warn">未配置内网穿透 · 仅局域网</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => setShowCallbackConfig((v) => !v)}
                      >
                        {showCallbackConfig ? '收起穿透设置' : '配置穿透地址 / 路径'}
                      </button>
                    </div>
                    <div className="card-body stack">
                      <span className="secondary">
                        在 OA 后台创建机器人时，复制以下两项。每个机器人使用独立的回调地址。
                      </span>
                      <CallbackInfo
                        url={fullWebhookUrl}
                        id={editingConnection?.id}
                        secret={callbackSecret}
                        hasSecret={Boolean(callbackSecret || editingConnection?.channelBindings['weaver-oa']?.hasCallbackSecret || config.env.CALLBACK_SECRET?.present)}
                        maskedSecret={editingConnection?.channelBindings['weaver-oa']?.hasCallbackSecret ? '独立密钥（已保存，安全脱敏）' : (config.env.CALLBACK_SECRET?.present ? config.env.CALLBACK_SECRET.value : undefined)}
                        individual={editingConnection?.channelBindings['weaver-oa']?.hasCallbackSecret}
                      />
                      <div className="muted" style={{ fontSize: 12 }}>
                        提示：在 OA 后台配置回调时，请同时配置事件订阅与回调参数（事件类型、触发群组、触发人、消息内容、触发内容、@人员列表、对话人、消息来源），否则 OA 仅推送机器人基础信息无法触发回复。
                      </div>
                      {(showCallbackConfig || resolvedCallback.source === 'lan_fallback') && (
                        <div className="stack-sm" style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }}>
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
                                本地部署接收 OA 回调需通过内网穿透映射到本机端口 {port}；保存时将同步写入配置。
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
                        </div>
                      )}
                      {resolvedCallback.source === 'lan_fallback' && !publicBaseUrlInput.trim() && (
                        <div className="alert warn" style={{ padding: '8px 12px', fontSize: 12 }}>
                          OA 云端无法直接访问局域网 IP，请先在上方填写你的内网穿透 HTTPS 地址（Tailscale / Cloudflare Tunnel / ngrok / frp 等均可）。
                        </div>
                      )}
                      {!oaAppReady && (
                        <span className="pill warn">启用前请在「平台机器人」填写 OA 应用信息</span>
                      )}
                    </div>
                  </div>
                  <OaRobotFields
                    networkInterfaces={discovered?.networkInterfaces || []}
                    webhookUrl={oaWebhookUrl}
                    hasSavedWebhookToken={Boolean(editingConnection?.channelBindings['weaver-oa']?.hasWebhookToken)}
                    savedWebhookUrlMasked={editingConnection?.channelBindings['weaver-oa']?.webhookUrlMasked}
                    security={oaSecurity}
                    signSecret={oaSignSecret}
                    hasSavedSignSecret={Boolean(editingConnection?.channelBindings['weaver-oa']?.hasSignSecret)}
                    onChangeWebhookUrl={setOaWebhookUrl}
                    onChangeSecurity={setOaSecurity}
                    onChangeSignSecret={setOaSignSecret}
                  />
                  {willAutoRelearnOaRobot && (
                    <div className="alert info" style={{ padding: '9px 12px', fontSize: 12.5 }}>
                      已变更 Webhook 或安全设置：保存后将自动重置旧机器人身份，收到下一条群消息或测试消息时自动识别新机器人（无需手动填写机器人 ID）。
                    </div>
                  )}
                </>
              ) : (
                <div className="card">
                  <div className="card-header">
                    <span className="card-title" style={{ fontSize: 13 }}>
                      {PLATFORM_LABELS[platform]}接入说明
                    </span>
                  </div>
                  <div className="card-body stack-sm">
                    <div className="secondary" style={{ fontSize: 13 }}>
                      {PLATFORM_LABELS[platform]}无需配置外部回调地址。系统已自动生成连接标识 <span className="mono">{connId}</span>，点击下一步直接配置负责回复的本地助手即可。
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      如尚未填写平台凭证或扫码登录，稍后可前往「平台机器人 → {PLATFORM_LABELS[platform]}」完成配置。
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ========== STEP 2: 选择本地助手 ========== */}
          {step === 2 && (
            <div className="stack">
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

              {!editingConnection && (
                <div className="row-between" style={{ gap: 8 }}>
                  <div className="row-wrap">
                    <span style={{ fontWeight: 600, fontSize: 13 }}>助手类型</span>
                    <SegmentedControl
                      options={ROLE_PRESETS.map((p) => ({ value: p.key, label: p.label }))}
                      value={rolePreset}
                      onChange={applyRolePreset}
                    />
                  </div>
                  <span className="muted" style={{ fontSize: 12 }}>{activeRolePreset.hint}</span>
                </div>
              )}

              <div className="stack-sm">
                <div style={{ fontWeight: 600 }}>选择负责回复的助手</div>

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
                          onChange={(e) => {
                            setLocalBot(e.target.value);
                          }}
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

          {/* ========== STEP 3: 最终确认并启用 ========== */}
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
                  <strong>{toolNames[localTool]} · {selectedBotMeta?.name || localBot}</strong>
                </div>
              </div>

              <div className="card">
                <div className="card-header">
                  <span className="card-title" style={{ fontSize: 13 }}>确认连接信息</span>
                  <span className="pill ok">准备就绪</span>
                </div>
                <div className="card-body stack">
                  <div className="field">
                    <div className="row-between">
                      <label style={{ margin: 0 }}>
                        连接展示名称
                        {autoPlatformName && !nameTouched && (
                          <span className="pill ok" style={{ marginLeft: 8 }}>已自动获取平台名称 · 可手动修改</span>
                        )}
                      </label>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={loadingBotProfile}
                        onClick={() => {
                          setNameTouched(false);
                          void loadPlatformBotProfile(platform, connId, webhookPath);
                        }}
                      >
                        <RefreshCw size={12} /> {loadingBotProfile ? '获取中...' : '重新获取平台名称'}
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
                          || (platform === 'weaver-oa'
                            ? '留空将在启用并收到首条消息后自动同步 OA 机器人名称，或手动输入'
                            : `留空将使用默认标识 ${connId}`)
                      }
                    />
                    <div className="muted" style={{ fontSize: 12 }}>
                      {botProfile?.note || (platform === 'weaver-oa'
                        ? '泛微 OA 启用后收到首次回调消息时，将自动识别并同步 OA 机器人名称、ID 与空缺凭证；如已手动输入名称则优先保留你的自定义名称。'
                        : '留空将使用自动获取的平台机器人名称或连接标识，你也可以随时手动修改。')}
                    </div>
                  </div>

                  <div className="stack-sm" style={{ fontSize: 13 }}>
                    <div className="switch-row" style={{ padding: '8px 0' }}>
                      <span className="muted">平台与连接 ID</span>
                      <span>
                        <strong>{PLATFORM_LABELS[platform]}</strong> · <span className="mono">{connId}</span>
                      </span>
                    </div>
                    {platform === 'weaver-oa' && (() => {
                      const liveConn = config.connections.find((c) => c.id === connId.trim());
                      const liveOa = liveConn?.channelBindings['weaver-oa'];
                      const liveUid = willAutoRelearnOaRobot ? '' : (liveOa?.uid || robotUid.trim());
                      const liveName = liveOa?.name || '';
                      return (
                        <div className="switch-row" style={{ padding: '8px 0' }}>
                          <span className="muted">OA 机器人身份</span>
                          <span className="row" style={{ gap: 6 }}>
                            {liveUid ? (
                              <>
                                <span className="pill ok">已自动识别</span>
                                <span>{liveName || effectiveName}</span>
                                <span className="mono muted">ID · {liveUid}</span>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  onClick={() => {
                                    setResetRobotIdentity(true);
                                    setRobotUid('');
                                  }}
                                >
                                  重新识别
                                </button>
                              </>
                            ) : (
                              <span className="muted">
                                {willAutoRelearnOaRobot
                                  ? '保存后将在收到下条消息时自动识别新机器人'
                                  : '等待首次回调 / 测试消息自动识别'}
                              </span>
                            )}
                          </span>
                        </div>
                      );
                    })()}

                    {platform === 'weaver-oa' && (
                      <>
                        <div className="switch-row" style={{ padding: '8px 0' }}>
                          <span className="muted">外部回调地址</span>
                          <div className="row" style={{ gap: 6 }}>
                            <span className="mono">{fullWebhookUrl}</span>
                            <CopyButton text={fullWebhookUrl} label="复制回调地址" iconOnly />
                          </div>
                        </div>
                        <div className="switch-row" style={{ padding: '8px 0' }}>
                          <span className="muted">Webhook 与安全设置</span>
                          <div className="row-wrap" style={{ gap: 5 }}>
                            {oaSecurity.signEnabled && (
                              <span className={`pill ${(oaSignSecret.trim() || editingConnection?.channelBindings['weaver-oa']?.hasSignSecret) ? 'ok' : 'warn'}`}>
                                签名校验{(oaSignSecret.trim() || editingConnection?.channelBindings['weaver-oa']?.hasSignSecret) ? ' · 已填密钥' : ' · 待填密钥'}
                              </span>
                            )}
                            {oaSecurity.ipWhitelistEnabled && <span className="pill">IP 白名单({oaSecurity.ipWhitelist.length})</span>}
                            {oaSecurity.keywordEnabled && <span className="pill">关键词({oaSecurity.keywords.length})</span>}
                            <span className={`pill ${(oaWebhookUrl.trim() || editingConnection?.channelBindings['weaver-oa']?.hasWebhookToken) ? 'ok' : ''}`}>
                              {(oaWebhookUrl.trim() || editingConnection?.channelBindings['weaver-oa']?.hasWebhookToken) ? 'Webhook 已填' : 'Webhook 首次回调自动学习'}
                            </span>
                          </div>
                        </div>
                      </>
                    )}

                    <div className="switch-row" style={{ padding: '8px 0' }}>
                      <span className="muted">负责回复的本地助手</span>
                      <span>
                        <strong>{toolNames[localTool]}</strong> · {selectedBotMeta?.name ? `${selectedBotMeta.name} · ${localBot}` : localBot}
                        {localTool === 'mira' && (
                          <span className="muted"> · {miraMode === 'session' ? '工作台独立会话' : '助手聊天窗口'}</span>
                        )}
                      </span>
                    </div>

                    <div className="switch-row" style={{ padding: '8px 0' }}>
                      <span className="muted">默认运行策略</span>
                      <div className="row-wrap" style={{ gap: 5 }}>
                        <span className="pill">同时 {maxConcurrent} 条</span>
                        {contextRepos && <span className="pill info">注入项目仓库</span>}
                        {contextWorktree && <span className="pill signal">独立工作区</span>}
                        {requirePublicTag && <span className="pill">仅外发【群回复】</span>}
                        {!contextRepos && !contextWorktree && !requirePublicTag && (
                          <span className="pill">基础问答</span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="muted" style={{ fontSize: 12.5 }}>
                {canTestCurrentConnection
                  ? '保存后即时生效；如需调整并发与策略可在「连接管理」修改，如需限定适用群、权限或代答请前往「群聊配置」。'
                  : '点击「启用连接」后即可在「连接管理」列表中对该连接发起「测试连接」验证收发。'}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <div className="row">
            {step > 1 && (
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}
              >
                <ArrowLeft size={14} /> 上一步
              </button>
            )}
            {isEditingNonDraft ? (
              <button
                type="button"
                className="btn"
                disabled={saving || !canProceedStep1 || !canProceedStep2}
                onClick={() => void handleFinish(false, editingConnection!.enabled)}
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
            {step < 3 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || (step === 1 && !canProceedStep1) || (step === 2 && !canProceedStep2)}
                onClick={() => setStep((s) => (s + 1) as 1 | 2 | 3)}
              >
                下一步
                <ArrowRight size={14} />
              </button>
            ) : (
              <>
                {canTestCurrentConnection && (
                  <button
                    type="button"
                    className="btn"
                    disabled={saving || !canProceedStep1 || !canProceedStep2}
                    onClick={() => setTestModalOpen(true)}
                  >
                    <ShieldCheck size={14} /> 测试连接
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving || !canProceedStep1 || !canProceedStep2}
                  onClick={() => void handleFinish(false, true)}
                >
                  <CheckCircle2 size={14} />
                  {saving
                    ? '保存中...'
                    : (isEditingNonDraft
                      ? (editingConnection!.enabled ? '保存并完成' : '保存并启用')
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
            hasCallbackSecret: Boolean(callbackSecret || editingConnection?.channelBindings['weaver-oa']?.hasCallbackSecret),
            oaSecurity: platform === 'weaver-oa' ? oaSecurity : undefined,
            hasSignSecret: Boolean(oaSignSecret.trim() || editingConnection?.channelBindings['weaver-oa']?.hasSignSecret),
            hasWebhookToken: Boolean(oaWebhookUrl.trim() || editingConnection?.channelBindings['weaver-oa']?.hasWebhookToken),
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
