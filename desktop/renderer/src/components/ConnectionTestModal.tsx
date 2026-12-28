import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  ChannelAuthTestResult,
  ConfigurationSnapshot,
  DiscoveredToolsResult,
  OaRobotSecurityConfig,
  SupervisorState,
  VerifyCaptureEvent,
} from '../types/desktop';
import { PLATFORM_LABELS, resolveLocalBotDisplay, toolNames, type PlatformId } from '../platforms';
import { Modal } from './Controls';

export interface ConnectionTestTarget {
  id: string;
  name: string;
  platform: PlatformId;
  localTool: string;
  localBot: string;
  webhookUrl?: string;
  callbackSource?: 'public_config' | 'detected_tunnel' | 'lan_fallback';
  hasCallbackSecret?: boolean;
  oaSecurity?: OaRobotSecurityConfig;
  hasSignSecret?: boolean;
  hasWebhookToken?: boolean;
}

interface ConnectionTestModalProps {
  open: boolean;
  target: ConnectionTestTarget | null;
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  onBeforeLiveProbe?: () => Promise<boolean>;
  onClose: () => void;
}

type CheckStatus = 'checking' | 'ok' | 'warn' | 'fail';
type TestPhase = 'idle' | 'listening' | 'success' | 'failed';

interface CheckRow {
  key: string;
  label: string;
  status: CheckStatus;
  detail: string;
  action?: { label: string; busy?: boolean; onClick: () => void };
}

interface SuccessDetail {
  summary: string;
  detail?: string;
  sender?: string;
  textPreview?: string;
}

interface FailureDetail {
  reasonCode?: string;
  summary: string;
  detail?: string;
  hints: string[];
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === 'ok') return <CheckCircle2 size={16} style={{ color: 'var(--ok)', flexShrink: 0 }} />;
  if (status === 'fail') return <XCircle size={16} style={{ color: 'var(--danger)', flexShrink: 0 }} />;
  if (status === 'warn') return <AlertTriangle size={16} style={{ color: 'var(--warn)', flexShrink: 0 }} />;
  return <RefreshCw size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />;
}

function statusPill(status: CheckStatus) {
  if (status === 'ok') return <span className="pill ok">通过</span>;
  if (status === 'fail') return <span className="pill danger">异常</span>;
  if (status === 'warn') return <span className="pill warn">注意</span>;
  return <span className="pill info">检测中</span>;
}

function buildEventFailureDetail(ev: {
  stage: string;
  level?: string;
  pushStatus?: string;
  pushError?: string;
  reason?: string;
  summary?: string;
}): FailureDetail {
  if (ev.stage === 'push' && ev.pushStatus === 'skipped') {
    return {
      reasonCode: 'push_disabled',
      summary: '已收到消息，但当前未开启向群回推（PUSH_ENABLED=0），测试连接失败。',
      detail: ev.summary || '服务处于仅记录不回推模式。',
      hints: [
        '请确认配置文件中 PUSH_ENABLED 未被关闭（默认开启向群回复）。',
        '恢复默认后重新点击「开始监听消息」进行测试。',
      ],
    };
  }
  if (ev.stage === 'push' && ev.level === 'error' && String(ev.summary || '').startsWith('调用失败')) {
    return {
      reasonCode: 'agent_error',
      summary: '已收到消息，但本地助手处理失败，未能正常回复到群。',
      detail: ev.pushError || ev.summary || '本地助手执行异常',
      hints: [
        '检查绑定的本地助手（如 Mira / OpenBot）是否正在运行且接口正常。',
        '展开下方「环境与配置自检」核对本地助手匹配状态。',
      ],
    };
  }
  if (ev.stage === 'push' && (ev.pushStatus === 'failed' || Boolean(ev.pushError))) {
    return {
      reasonCode: 'push_failed',
      summary: '已生成回复，但向群里发送消息失败，请检查配置。',
      detail: ev.pushError || ev.summary || '回推群消息失败',
      hints: [
        '核对平台机器人凭证（AppKey / AppSecret / Webhook Token / 签名密钥）是否正确。',
        '确认机器人未被移出群聊且具有群内发言权限。',
      ],
    };
  }
  if (ev.stage === 'push' && ev.pushStatus === 'silent') {
    return {
      reasonCode: 'silent_reply',
      summary: '已收到消息，但本轮处理未产生对外群回复。',
      detail: ev.summary || '本地助手本轮静默处理',
      hints: [
        '请尝试在群里 @机器人 发送一条明确的问题（如“你好，请回复测试”）。',
        '检查连接高级设置中的回复策略配置。',
      ],
    };
  }
  if (ev.stage === 'permission') {
    return {
      reasonCode: 'permission_denied',
      summary: '已收到群消息，但当前发送人不在触发白名单内，已被权限规则忽略。',
      detail: ev.summary || '',
      hints: [
        '前往「群聊配置」检查该群的允许触发人员或全局触发白名单配置。',
        '将当前测试账号加入允许触发列表后重试。',
      ],
    };
  }
  if (ev.stage === 'callback_warning' && ev.reason === 'missing_callback_fields') {
    return {
      reasonCode: 'missing_callback_fields',
      summary: '已收到泛微 OA 回调请求，但报文中缺少事件类型与消息内容，无法触发回复。',
      detail: ev.summary || '回调地址与 Secret 已联通，但 OA 后台未给该机器人配置完整的回调参数。',
      hints: [
        '前往泛微 OA 后台该机器人的「事件/回调参数」设置，补齐事件订阅与消息字段映射。',
        '建议对照已正常工作的 OA 机器人，确认勾选：事件类型、触发群组、触发人、触发内容、消息内容、@人员列表、对话人、消息来源等参数。',
        '在 OA 后台保存配置后，重新在群里 @该机器人 测试即可。',
      ],
    };
  }
  if (ev.stage === 'ignored') {
    return {
      reasonCode: 'intake_paused',
      summary: '核心服务当前处于暂停接单状态，已忽略本次消息。',
      detail: ev.summary || '',
      hints: ['前往「运行总览」恢复全局或该连接的接单状态后再测试。'],
    };
  }
  return {
    reasonCode: 'route_rejected',
    summary: '已收到消息，但连接路由或启用状态校验未通过。',
    detail: ev.summary || '',
    hints: [
      '确认该连接已启用（非草稿、非暂停状态）且在当前群允许列表内。',
      '检查机器人 UID 与名称是否与其他连接冲突。',
    ],
  };
}

export function ConnectionTestModal({
  open,
  target,
  config,
  runtime,
  discovered,
  onBeforeLiveProbe,
  onClose,
}: ConnectionTestModalProps) {
  const [testing, setTesting] = useState(false);
  const [startingCore, setStartingCore] = useState(false);
  const [authResult, setAuthResult] = useState<ChannelAuthTestResult | null>(null);
  const [toolResult, setToolResult] = useState<DiscoveredToolsResult | null>(discovered);
  const [checksOpen, setChecksOpen] = useState(false);

  const [phase, setPhase] = useState<TestPhase>('idle');
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState('');
  const [probeSince, setProbeSince] = useState(0);
  const [captured, setCaptured] = useState<VerifyCaptureEvent | null>(null);
  const [checkingLogs, setCheckingLogs] = useState(false);
  const [processingHint, setProcessingHint] = useState('');
  const [successDetail, setSuccessDetail] = useState<SuccessDetail | null>(null);
  const [failureDetail, setFailureDetail] = useState<FailureDetail | null>(null);

  const reqSeq = useRef(0);
  const checkSeqRef = useRef(0);
  const phaseRef = useRef<TestPhase>('idle');
  const probeSinceRef = useRef(0);
  const targetRef = useRef<ConnectionTestTarget | null>(target);
  targetRef.current = target;

  const targetKey = open && target ? `${target.id}::${target.platform}` : '';

  const conn = useMemo(
    () => (target ? config.connections.find((c) => c.id === target.id) || null : null),
    [config.connections, target],
  );
  const robotDisplayName = (target && conn?.channelBindings[target.platform]?.name) || target?.name || target?.id || '机器人';
  const webhookPath = (target && conn?.channelBindings[target.platform]?.webhookPath) || '';
  const isOnlyChannelConn = useMemo(() => {
    if (!target) return false;
    return config.connections.filter((c) => Boolean(c.channelBindings[target.platform])).length <= 1;
  }, [config.connections, target]);

  const stopProbeQuietly = useCallback(() => {
    void window.chatDevDesktop.setVerifyProbe({ active: false }).catch(() => {});
  }, []);

  const handleClose = useCallback(() => {
    reqSeq.current += 1;
    checkSeqRef.current += 1;
    phaseRef.current = 'idle';
    probeSinceRef.current = 0;
    stopProbeQuietly();
    onClose();
  }, [onClose, stopProbeQuietly]);

  const runChecks = useCallback(async () => {
    const activeTarget = targetRef.current;
    if (!activeTarget) return;
    const seq = ++reqSeq.current;
    setTesting(true);
    setAuthResult(null);
    try {
      const [auth, tools] = await Promise.all([
        window.chatDevDesktop.testChannelAuth({ channelId: activeTarget.platform, overrides: {} }).catch((e) => ({
          ok: false,
          error: e instanceof Error ? e.message : '检测平台凭证失败',
        })),
        window.chatDevDesktop.discoverTools().catch(() => null),
      ]);
      if (seq !== reqSeq.current) return;
      setAuthResult(auth);
      if (tools) setToolResult(tools);
    } finally {
      if (seq === reqSeq.current) setTesting(false);
    }
  }, []);

  // 打开弹窗或切换目标连接时重置所有状态，并后台执行环境与配置自检
  useEffect(() => {
    if (!open || !targetKey) return;
    checkSeqRef.current += 1;
    phaseRef.current = 'idle';
    probeSinceRef.current = 0;
    setPhase('idle');
    setChecksOpen(false);
    setProbeBusy(false);
    setProbeError('');
    setProbeSince(0);
    setCaptured(null);
    setCheckingLogs(false);
    setProcessingHint('');
    setSuccessDetail(null);
    setFailureDetail(null);
    setToolResult(discovered);
    void runChecks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetKey]);

  // 监听实时入站捕获事件（依赖 targetKey 稳定订阅，避免父组件重渲染误关闭探针）
  useEffect(() => {
    if (!open || !targetKey) return;
    const off = window.chatDevDesktop.onVerifyCapture((cap) => {
      const activeTarget = targetRef.current;
      if (!activeTarget || phaseRef.current !== 'listening') return;
      if (cap.channel !== activeTarget.platform) return;
      if (cap.agentId && cap.agentId !== activeTarget.id) return;
      if (cap.mentioned !== true) return;
      if (probeSinceRef.current > 0 && cap.ts && cap.ts < probeSinceRef.current) return;
      setCaptured(cap);
      setProcessingHint('');
    });
    return () => {
      off();
      stopProbeQuietly();
    };
  }, [open, targetKey, stopProbeQuietly]);

  // 结合实时运行事件流判定「收到消息且成功回复到群」或明确失败
  useEffect(() => {
    if (!open || !target || phase !== 'listening' || probeSince <= 0) return;

    const events = (runtime.snapshot?.recentEvents || []).filter((e) => {
      if (!e || e.ts < probeSince) return false;
      if (e.channel && e.channel !== target.platform) return false;
      if (!e.agentId || e.agentId === target.id) return true;
      return isOnlyChannelConn && (e.agentId === 'default' || e.agentId === '_default');
    });
    if (!events.length) return;

    // 兜底同步 verify_capture（防止 IPC 瞬时丢失）
    const eventCapture = events.find(
      (e) => e.stage === 'verify_capture' && e.capture && e.capture.mentioned !== false,
    )?.capture || null;
    if (!captured && eventCapture) {
      setCaptured(eventCapture);
      setProcessingHint('');
    }

    const activeCapture = captured || eventCapture;

    if (activeCapture) {
      const relevant = events.filter((e) => {
        if (activeCapture.traceId && e.traceId) {
          return e.traceId === activeCapture.traceId;
        }
        return e.ts >= activeCapture.ts;
      });

      const successPush = relevant.find(
        (e) => e.stage === 'push' && e.pushStatus === 'pushed' && e.level !== 'error' && !e.pushError,
      );
      if (successPush) {
        stopProbeQuietly();
        phaseRef.current = 'success';
        setPhase('success');
        setProcessingHint('');
        setSuccessDetail({
          summary: target.platform === 'wechat'
            ? '已收到微信消息并成功回复'
            : '已收到群内 @机器人 消息并成功回复到群',
          detail: successPush.summary || '全链路收发验证通过。',
          sender: activeCapture.senderName || activeCapture.senderId,
          textPreview: activeCapture.textPreview,
        });
        return;
      }

      const terminalFail = relevant.find((e) => (
        (e.stage === 'push' && (
          e.level === 'error'
          || Boolean(e.pushError)
          || e.pushStatus === 'failed'
          || e.pushStatus === 'skipped'
          || e.pushStatus === 'silent'
        ))
        || e.stage === 'permission'
        || e.stage === 'ignored'
        || (e.stage === 'route' && e.level !== 'info')
      ));
      if (terminalFail) {
        stopProbeQuietly();
        phaseRef.current = 'failed';
        setPhase('failed');
        setProcessingHint('');
        setFailureDetail(buildEventFailureDetail(terminalFail));
        return;
      }
    } else {
      // 未触发 verify_capture 但被核心明确拒绝/暂停/检测到残缺 OA 回调包的实时事件
      const earlyReject = events.find(
        (e) => (
          e.stage === 'ignored'
          || e.stage === 'permission'
          || (e.stage === 'route' && e.level !== 'info')
          || (e.stage === 'callback_warning' && e.reason === 'missing_callback_fields')
        ),
      );
      if (earlyReject) {
        stopProbeQuietly();
        phaseRef.current = 'failed';
        setPhase('failed');
        setProcessingHint('');
        setFailureDetail(buildEventFailureDetail(earlyReject));
      }
    }
  }, [open, target, phase, probeSince, captured, isOnlyChannelConn, runtime.snapshot?.recentEvents, stopProbeQuietly]);

  // 保持本地探测工具列表与外层最新 discovered 同步
  useEffect(() => {
    if (discovered) setToolResult(discovered);
  }, [discovered]);

  // 组件卸载时兜底撤销后台监听与进行中探针请求
  useEffect(() => () => {
    reqSeq.current += 1;
    checkSeqRef.current += 1;
    if (phaseRef.current === 'listening') {
      phaseRef.current = 'idle';
      void window.chatDevDesktop.setVerifyProbe({ active: false }).catch(() => {});
    }
  }, []);

  if (!open || !target) return null;

  async function handleStartCore() {
    setStartingCore(true);
    try {
      const started = await window.chatDevDesktop.startCore();
      if (!started.ok) {
        setProbeError(started.state?.lastError?.message || '启动核心服务失败，请查看日志。');
      }
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e));
    } finally {
      setStartingCore(false);
    }
  }

  async function handleStartListening() {
    const activeTarget = targetRef.current;
    if (!activeTarget || probeBusy || checkingLogs) return;
    const myCheckSeq = ++checkSeqRef.current;
    setProbeError('');
    setProcessingHint('');
    setFailureDetail(null);
    setSuccessDetail(null);
    setProbeBusy(true);
    try {
      if (onBeforeLiveProbe) {
        const ok = await onBeforeLiveProbe();
        if (myCheckSeq !== checkSeqRef.current) return;
        if (!ok) {
          setProbeError('请先确保连接配置完整后再开始监听。');
          return;
        }
      }
      if (runtime.status === 'port_conflict' && runtime.portOwner?.isChatDevAgent) {
        setProbeError('当前端口被外部 ChatBotLink 服务占用，桌面端无法直接挂接监听。请先停掉外部进程并在桌面端启动核心服务后再试。');
        return;
      }
      if (runtime.status !== 'running') {
        const started = await window.chatDevDesktop.startCore();
        if (myCheckSeq !== checkSeqRef.current) {
          return;
        }
        if (!started.ok) {
          setProbeError(started.state.lastError?.message || '本机核心服务启动失败，无法开启监听。');
          return;
        }
      }
      const startedAt = Date.now();
      setCaptured(null);
      setProbeSince(startedAt);
      probeSinceRef.current = startedAt;
      const res = await window.chatDevDesktop.setVerifyProbe({
        active: true,
        agentId: activeTarget.id,
        channel: activeTarget.platform,
        mode: 'full_observe',
        requireMention: true,
      });
      if (myCheckSeq !== checkSeqRef.current) {
        stopProbeQuietly();
        return;
      }
      if (!res.ok) {
        setProbeError(res.error || '无法开启消息监听');
        return;
      }
      phaseRef.current = 'listening';
      setPhase('listening');
    } catch (e) {
      if (myCheckSeq === checkSeqRef.current) {
        setProbeError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setProbeBusy(false);
    }
  }

  function handleCancelListening() {
    checkSeqRef.current += 1;
    stopProbeQuietly();
    phaseRef.current = 'idle';
    probeSinceRef.current = 0;
    setPhase('idle');
    setProbeSince(0);
    setCaptured(null);
    setProbeError('');
    setProcessingHint('');
  }

  async function handleConfirmSent() {
    const activeTarget = targetRef.current;
    if (!activeTarget || checkingLogs || probeBusy) return;
    const seq = ++checkSeqRef.current;
    setProbeError('');
    setCheckingLogs(true);
    try {
      const res = await window.chatDevDesktop.inspectConnectionTestLogs({
        channel: activeTarget.platform,
        agentId: activeTarget.id,
        webhookPath,
        since: probeSinceRef.current,
      });
      if (seq !== checkSeqRef.current || phaseRef.current !== 'listening') return;

      if (res.status === 'success') {
        stopProbeQuietly();
        phaseRef.current = 'success';
        setPhase('success');
        setProcessingHint('');
        setSuccessDetail({
          summary: res.summary,
          detail: res.detail,
          sender: res.capture?.senderName || res.capture?.senderId || captured?.senderName || captured?.senderId,
          textPreview: res.capture?.textPreview || captured?.textPreview,
        });
        return;
      }

      if (res.status === 'processing') {
        setProcessingHint(res.summary || '已在日志中检测到收到的消息，本地助手正在处理中，请稍候等待回复到群。');
        return;
      }

      stopProbeQuietly();
      phaseRef.current = 'failed';
      setPhase('failed');
      setProcessingHint('');
      setFailureDetail({
        reasonCode: res.reasonCode,
        summary: res.summary || '日志中未检测到任何消息记录，测试连接失败，请再检查一遍配置。',
        detail: res.detail,
        hints: Array.isArray(res.hints) ? res.hints : [],
      });
    } catch (e) {
      if (seq !== checkSeqRef.current) return;
      setProbeError(e instanceof Error ? e.message : '核查日志时出现异常，请稍后重试。');
    } finally {
      if (seq === checkSeqRef.current) setCheckingLogs(false);
    }
  }

  // 组装底部折叠自检项
  const effectiveTools = toolResult || discovered;
  const toolInfo = effectiveTools?.tools?.[target.localTool as 'mira' | 'openbot'] || null;
  const matchedBot = toolInfo?.bots.find((b) => b.id === target.localBot || b.name === target.localBot);
  const externalCore = runtime.status === 'port_conflict' && runtime.portOwner?.isChatDevAgent;
  const port = runtime.snapshot?.port ?? config.system.port;
  const oaSecretReady = Boolean(target.hasCallbackSecret || config.env.CALLBACK_SECRET?.present);

  const checks: CheckRow[] = [
    {
      key: 'platform',
      label: `${PLATFORM_LABELS[target.platform]}平台凭证`,
      status: testing && !authResult
        ? 'checking'
        : (authResult?.ok ? 'ok' : 'fail'),
      detail: testing && !authResult
        ? '正在校验平台应用凭证与接口连通性...'
        : (authResult?.ok
          ? `${authResult.note || '凭证有效，接口连通正常'}${authResult.elapsedMs ? `（${authResult.elapsedMs}ms）` : ''}`
          : (authResult?.error || '平台凭证校验未通过，请在「连接管理」编辑连接检查凭据配置')),
    },
    {
      key: 'tool',
      label: `本地助手 · ${toolNames[target.localTool] || target.localTool}`,
      status: testing && !toolResult
        ? 'checking'
        : !target.localBot
          ? 'fail'
          : !toolInfo
            ? 'warn'
            : !toolInfo.installed
              ? 'fail'
              : !toolInfo.running
                ? 'warn'
                : matchedBot
                  ? 'ok'
                  : 'warn',
      detail: testing && !toolResult
        ? '正在探测本地助手运行状态...'
        : !target.localBot
          ? '尚未指定负责回复的本地助手'
          : !toolInfo
            ? `已指定助手 ${target.localBot}，当前工具不支持自动探测`
            : !toolInfo.installed
              ? `${toolInfo.name} 未安装或未检测到`
              : !toolInfo.running
                ? `${toolInfo.name} 已安装但当前未运行，请先启动 ${toolInfo.name}`
                : matchedBot
                  ? `${toolInfo.name} 运行中，已匹配助手「${matchedBot.name}」 · ${matchedBot.id}`
                  : `${toolInfo.name} 运行中，但未在发现列表中找到「${target.localBot}」，请核对 ID`,
    },
    {
      key: 'core',
      label: '本机核心服务',
      status: runtime.status === 'running' || externalCore
        ? 'ok'
        : (runtime.status === 'starting' ? 'checking' : 'warn'),
      detail: runtime.status === 'running'
        ? `服务运行中，监听端口 ${port}`
        : externalCore
          ? `检测到外部 ChatBotLink 服务正在运行，端口 ${port}`
          : '核心服务当前未启动，开始监听时将自动尝试启动',
      ...(runtime.status !== 'running' && !externalCore && runtime.status !== 'starting' ? {
        action: {
          label: startingCore ? '启动中...' : '启动服务',
          busy: startingCore,
          onClick: () => void handleStartCore(),
        },
      } : {}),
    },
  ];

  if (target.platform === 'weaver-oa') {
    const isLanFallback = target.callbackSource === 'lan_fallback';
    checks.push({
      key: 'callback',
      label: 'OA 回调配置',
      status: !target.webhookUrl || !oaSecretReady || isLanFallback ? 'warn' : 'ok',
      detail: target.webhookUrl && oaSecretReady
        ? (isLanFallback
          ? `当前回调地址为局域网地址（${target.webhookUrl}），云端 OA 无法直接访问，请前往「系统设置 → 服务与网络」配置内网穿透地址`
          : `回调地址与密钥已就绪：${target.webhookUrl}`)
        : (!oaSecretReady ? '尚未配置外部回调 Secret，请先在编辑连接的「回调配置」中生成保存' : '回调地址未完整生成'),
    });

    const sec = target.oaSecurity;
    const signMissing = Boolean(sec?.signEnabled && !target.hasSignSecret);
    const hasWebhook = Boolean(target.hasWebhookToken);
    const secStatus: CheckStatus = signMissing ? 'warn' : (hasWebhook ? 'ok' : 'warn');
    const secDetails: string[] = [];
    if (sec?.signEnabled) {
      secDetails.push(target.hasSignSecret ? '签名校验已配置密钥' : '已开启签名校验，但尚未填写签名密钥，回推可能验签失败');
    } else if (sec?.ipWhitelistEnabled || sec?.keywordEnabled) {
      secDetails.push('已勾选安全策略');
    } else {
      secDetails.push('尚未启用签名校验等安全设置');
    }
    secDetails.push(hasWebhook ? 'Webhook 凭证已就绪' : '未填 Webhook 地址，首次群回调时可自动学习');

    checks.push({
      key: 'oa-webhook-security',
      label: 'OA Webhook 与安全设置',
      status: secStatus,
      detail: secDetails.join(' · '),
    });
  }

  const okCount = checks.filter((c) => c.status === 'ok').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = warnCount > 0;
  const isWechat = target.platform === 'wechat';

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={
        <>
          <ShieldCheck size={16} /> 测试连接
        </>
      }
      backdropStyle={{ zIndex: 75 }}
    >

        <div className="modal-body stack">
          <div className="binding-banner">
            <div className="row" style={{ minWidth: 0 }}>
              <Radio size={15} />
              <strong>{PLATFORM_LABELS[target.platform]} · {captured?.botName || target.name || target.id}</strong>
            </div>
            <ArrowLeftRight size={14} style={{ opacity: 0.7, flexShrink: 0 }} />
            <div className="row" style={{ minWidth: 0 }}>
              <Cpu size={15} />
              {(() => {
                const lb = resolveLocalBotDisplay(discovered, target.localTool, target.localBot);
                return (
                  <strong>
                    {toolNames[target.localTool] || target.localTool} · {lb.name}
                    {lb.matched ? ` (${lb.id})` : ''}
                  </strong>
                );
              })()}
            </div>
          </div>

          <div className="card">
            <div className="conn-test-stage">
              {phase === 'idle' && (
                <>
                  <div className="conn-test-badge idle">
                    <Radio size={26} />
                  </div>
                  <div className="stack-sm" style={{ gap: 6 }}>
                    <div className="conn-test-title">实机群聊收发验证</div>
                    <p className="conn-test-prompt">
                      {isWechat
                        ? `点击下方按钮后，向微信机器人「${robotDisplayName}」发送一条消息，系统将验证接收与回复完整链路。`
                        : `点击下方按钮后，在${PLATFORM_LABELS[target.platform]}群里 @${robotDisplayName} 发送一条消息，系统将验证接收与成功回复到群。`}
                    </p>
                  </div>
                  <div className="conn-test-cta">
                    <button
                      type="button"
                      className="btn btn-primary conn-test-main-btn"
                      disabled={probeBusy}
                      onClick={() => void handleStartListening()}
                    >
                      <Radio size={15} /> {probeBusy ? '正在开启监听...' : '开始监听消息'}
                    </button>
                  </div>
                  {probeError && (
                    <div className="alert danger conn-test-alert">
                      {probeError}
                    </div>
                  )}
                </>
              )}

              {phase === 'listening' && (
                <>
                  <div className="conn-test-badge listening">
                    <Radio size={26} />
                  </div>
                  <div className="stack-sm" style={{ gap: 6 }}>
                    <div className="conn-test-title">
                      {captured ? '已收到消息，等待回复到群...' : '正在监听消息...'}
                    </div>
                    {!captured ? (
                      <p className="conn-test-prompt">
                        {isWechat ? (
                          <>请用微信向 <strong>{robotDisplayName}</strong> 发送一条消息</>
                        ) : (
                          <>请在{PLATFORM_LABELS[target.platform]}群里 <strong>@{robotDisplayName}</strong> 发送一条消息</>
                        )}
                        <span className="conn-test-subprompt">
                          收到消息并且机器人成功回复到群后，将自动展示测试连接成功。
                        </span>
                      </p>
                    ) : (
                      <div className="stack-sm" style={{ gap: 6 }}>
                        <p className="conn-test-prompt">
                          已捕获来自 <strong>{captured.senderName || captured.senderId || '群成员'}</strong> 的消息
                          {captured.textPreview ? `：「${captured.textPreview}」` : ''}，正在等待本地助手处理并回复到群。
                        </p>
                        {(captured.botName || captured.botId) && (
                          <div className="row-wrap" style={{ justifyContent: 'center' }}>
                            <span className="pill ok">
                              已自动识别平台机器人：{captured.botName || target.name || target.id}
                              {captured.botId ? ` · ID ${captured.botId}` : ''}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="conn-test-steps">
                    <span className={`pill ${captured ? 'ok' : 'info'}`}>
                      {captured ? '✓ 1. 已收到消息' : '1. 等待发送消息'}
                    </span>
                    <span className={`pill ${captured ? 'info' : ''}`}>
                      2. 等待回复到群
                    </span>
                  </div>

                  {processingHint && (
                    <div className="alert info conn-test-alert">
                      {processingHint}
                    </div>
                  )}

                  {probeError && (
                    <div className="alert danger conn-test-alert">
                      {probeError}
                    </div>
                  )}

                  <div className="conn-test-cta">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={checkingLogs || probeBusy}
                      onClick={() => void handleConfirmSent()}
                    >
                      {checkingLogs ? (
                        <>
                          <RefreshCw size={14} className="conn-test-spin" /> 正在核查日志...
                        </>
                      ) : (
                        '我已发送'
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={checkingLogs || probeBusy}
                      onClick={handleCancelListening}
                    >
                      取消监听
                    </button>
                  </div>
                </>
              )}

              {phase === 'success' && (
                <>
                  <div className="conn-test-badge ok">
                    <CheckCircle2 size={28} />
                  </div>
                  <div className="stack-sm" style={{ gap: 6 }}>
                    <div className="conn-test-title">测试连接成功</div>
                    <p className="conn-test-prompt">
                      {successDetail?.summary || '已成功收到群内 @机器人 消息，并完成回复推送到群。'}
                    </p>
                    {(successDetail?.sender || successDetail?.textPreview) && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        触发人：{successDetail.sender || '群成员'}
                        {successDetail.textPreview ? ` · 内容：「${successDetail.textPreview}」` : ''}
                      </div>
                    )}
                    {(captured?.botName || captured?.botId) && (
                      <div className="row-wrap" style={{ justifyContent: 'center' }}>
                        <span className="pill ok">
                          已自动同步平台机器人：{captured.botName || target.name || target.id}
                          {captured.botId ? ` · ID ${captured.botId}` : ''}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="conn-test-steps">
                    <span className="pill ok">✓ 已收到消息</span>
                    <span className="pill ok">✓ 已成功回复到群</span>
                  </div>
                  <div className="conn-test-cta">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={probeBusy}
                      onClick={() => void handleStartListening()}
                    >
                      <RefreshCw size={13} /> 重新测试
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={handleClose}
                    >
                      完成
                    </button>
                  </div>
                </>
              )}

              {phase === 'failed' && (
                <>
                  <div className="conn-test-badge danger">
                    <XCircle size={28} />
                  </div>
                  <div className="stack-sm" style={{ gap: 6 }}>
                    <div className="conn-test-title">测试连接失败</div>
                    <p className="conn-test-prompt">
                      {failureDetail?.summary || '日志中未检测到任何消息记录，测试连接失败，请再检查一遍配置。'}
                    </p>
                    {failureDetail?.detail && (
                      <div className="alert danger conn-test-alert">
                        {failureDetail.detail}
                      </div>
                    )}
                  </div>
                  {failureDetail?.hints && failureDetail.hints.length > 0 && (
                    <ul className="conn-test-hints">
                      {failureDetail.hints.map((hint, idx) => (
                        <li key={idx}>{hint}</li>
                      ))}
                    </ul>
                  )}
                  <div className="conn-test-cta">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={probeBusy}
                      onClick={() => void handleStartListening()}
                    >
                      <RefreshCw size={13} /> 重新监听测试
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setChecksOpen(true)}
                    >
                      查看环境自检
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>

          <details
            className="card wizard-advanced conn-test-diagnostics"
            open={checksOpen}
            onToggle={(e) => setChecksOpen(e.currentTarget.open)}
          >
            <summary className="conn-test-diagnostics-summary">
              <span>环境与配置自检</span>
              <span className="row" style={{ gap: 6 }}>
                {testing ? (
                  <span className="pill info">检测中...</span>
                ) : hasFail ? (
                  <span className="pill danger">存在异常</span>
                ) : hasWarn ? (
                  <span className="pill warn">{okCount} 通过 · {warnCount} 注意</span>
                ) : (
                  <span className="pill ok">全部通过</span>
                )}
              </span>
            </summary>
            <div className="card-body stack-sm" style={{ padding: '4px 16px 14px', borderTop: '1px solid var(--border)' }}>
              {checks.map((item) => (
                <div key={item.key} className="switch-row" style={{ alignItems: 'flex-start' }}>
                  <div className="row" style={{ alignItems: 'flex-start', gap: 10, flex: 1, minWidth: 0 }}>
                    <div style={{ marginTop: 2 }}><StatusIcon status={item.status} /></div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{item.label}</div>
                      <div className="muted" style={{ fontSize: 12, wordBreak: 'break-all' }}>{item.detail}</div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                    {item.action && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={item.action.busy}
                        onClick={item.action.onClick}
                      >
                        <Play size={12} /> {item.action.label}
                      </button>
                    )}
                    {statusPill(item.status)}
                  </div>
                </div>
              ))}
              <div className="row-between" style={{ paddingTop: 6 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  {testing
                    ? '正在检测核心连接项...'
                    : !hasFail && !hasWarn
                      ? '基础环境与凭证均已就绪。'
                      : hasFail
                        ? '存在异常项，建议排查配置后再验证。'
                        : '存在提醒项，请确认后使用。'}
                </span>
                <button type="button" className="btn btn-sm" disabled={testing} onClick={() => void runChecks()}>
                  <RefreshCw size={13} /> {testing ? '检测中...' : '重新检测'}
                </button>
              </div>
            </div>
          </details>
        </div>

        <div className="modal-footer">
          <div className="row" style={{ gap: 8 }}>
            {phase === 'failed' ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => void window.chatDevDesktop.openKnownPath('logs')}
              >
                <FolderOpen size={13} /> 打开日志目录
              </button>
            ) : (
              <span className="secondary" style={{ fontSize: 12.5 }}>
                {phase === 'listening'
                  ? '正在实时监听，也可点击上方「我已发送」核查日志'
                  : phase === 'success'
                    ? '连接收发链路验证通过，可以正常使用'
                    : '点击「开始监听消息」即可验证群内完整收发'}
              </span>
            )}
          </div>
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" onClick={handleClose}>
              {phase === 'success' ? '完成' : '关闭'}
            </button>
          </div>
        </div>
    </Modal>
  );
}
