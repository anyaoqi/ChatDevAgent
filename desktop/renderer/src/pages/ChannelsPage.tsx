import { CallbackInfo, OaRobotFields } from '../components/OaRobotFields';
import { X } from 'lucide-react';

import type { OaRobotSecurityConfig } from '../types/desktop';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  QrCode,
  Radio,
  Pencil,
  RefreshCw,
  Save,
  ShieldCheck,
} from 'lucide-react';
import type {
  BackupManifest,
  ChannelAuthTestResult,
  ChannelPluginInspectItem,
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredToolsResult,
  NavRoute,
  QrMatrix,
  SupervisorState,
} from '../types/desktop';
import { IconButton, CopyButton, SegmentedControl, ToggleSwitch, useEscapeKey, useModalFocusTrap } from '../components/Controls';

import { platforms, resolveLocalBotDisplay, resolveOaCallbackUrl, toolNames, PLATFORM_LABELS, type PlatformId } from '../platforms';

interface ChannelsPageProps {
  activePlatform: PlatformId;
  setActivePlatform: (platform: PlatformId) => void;
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  onNavigate?: (route: NavRoute, subTab?: string) => void;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}

function SvgQrCode({ matrix, sizePx = 196 }: { matrix: QrMatrix; sizePx?: number }) {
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

function formatExpiry(ts: number | null) {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { hour12: false });
}

export function ChannelsPage({
  activePlatform,
  setActivePlatform,
  config,
  runtime,
  discovered,
  onNavigate,
  onConfigUpdated,
}: ChannelsPageProps) {
  const [plugins, setPlugins] = useState<Record<string, ChannelPluginInspectItem>>({});
  const selectedIp = discovered?.networkInterfaces[0]?.address;

  // OA 表单
  const [robot,setRobot] = useState<ConnectionView | null>(null);
  const [separate,setSeparate] = useState(Boolean(config.env.OA_API_BASE?.value && config.env.OA_API_BASE.value !== config.env.OA_AUTH_BASE?.value));
  const [oaAuthBase, setOaAuthBase] = useState(config.env.OA_AUTH_BASE?.value || '');
  const [oaApiBase, setOaApiBase] = useState(config.env.OA_API_BASE?.value || '');
  const [oaCorpid, setOaCorpid] = useState(config.env.OA_CORPID?.value || '');

  const [oaAppKey, setOaAppKey] = useState('');
  const [oaAppSecret, setOaAppSecret] = useState('');
  const [useSendGroupMsg, setUseSendGroupMsg] = useState(config.env.OA_USE_SEND_GROUP_MSG?.value !== '0');
  const [enableMarkdown, setEnableMarkdown] = useState(config.env.OA_ENABLE_MARKDOWN?.value !== '0');

  // 钉钉表单
  const [dtClientId, setDtClientId] = useState(config.env.DINGTALK_CLIENT_ID?.value || '');
  const [dtClientSecret, setDtClientSecret] = useState('');
  const [dtRobotCode, setDtRobotCode] = useState(config.env.DINGTALK_ROBOT_CODE?.value || '');

  // 飞书表单
  const [fsAppId, setFsAppId] = useState(config.env.FEISHU_APP_ID?.value || '');
  const [fsAppSecret, setFsAppSecret] = useState('');

  // 企业微信表单
  const [wcBotId, setWcBotId] = useState(config.env.WECOM_BOT_ID?.value || '');
  const [wcBotSecret, setWcBotSecret] = useState('');

  // 微信（可选）表单与内嵌二维码扫码
  const [wxAllowedUsers, setWxAllowedUsers] = useState(config.env.WECHAT_ALLOWED_USERS?.value || '');
  const [wxQrState, setWxQrState] = useState<{
    qrcode: string;
    qrContent: string;
    matrix: QrMatrix | null;
    status: string;
    error?: string;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const qrPollInFlightRef = useRef(false);
  const qrReqSeqRef = useRef(0);
  const syncedEnvRef = useRef(config.env);

  const [testing, setTesting] = useState(false);
  const [installingSdk, setInstallingSdk] = useState(false);
  const [authResult, setAuthResult] = useState<ChannelAuthTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);

  const loadPlugins = useCallback(async () => {
    try {
      const res = await window.chatDevDesktop.inspectChannels();
      if (mountedRef.current) setPlugins(res || {});
    } catch (e) {
      if (mountedRef.current) {
        setFeedback({ kind: 'danger', text: `读取平台插件状态失败：${e instanceof Error ? e.message : String(e)}` });
      }
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins, config]);

  useEffect(() => {
    const prev = syncedEnvRef.current;
    const prevVal = (k: string) => prev[k]?.value || '';
    const nextVal = (k: string) => config.env[k]?.value || '';

    // 仅同步未被用户在当前草稿中修改过的字段，防止后台配置刷新覆盖输入中的表单
    setOaAuthBase((cur) => (cur === prevVal('OA_AUTH_BASE') ? nextVal('OA_AUTH_BASE') : cur));
    setOaApiBase((cur) => (cur === prevVal('OA_API_BASE') ? nextVal('OA_API_BASE') : cur));
    const prevSep = Boolean(prevVal('OA_API_BASE') && prevVal('OA_API_BASE') !== prevVal('OA_AUTH_BASE'));
    const nextSep = Boolean(nextVal('OA_API_BASE') && nextVal('OA_API_BASE') !== nextVal('OA_AUTH_BASE'));
    setSeparate((cur) => (cur === prevSep ? nextSep : cur));
    setOaCorpid((cur) => (cur === prevVal('OA_CORPID') ? nextVal('OA_CORPID') : cur));
    setUseSendGroupMsg((cur) => (cur === (prev['OA_USE_SEND_GROUP_MSG']?.value !== '0') ? config.env.OA_USE_SEND_GROUP_MSG?.value !== '0' : cur));
    setEnableMarkdown((cur) => (cur === (prev['OA_ENABLE_MARKDOWN']?.value !== '0') ? config.env.OA_ENABLE_MARKDOWN?.value !== '0' : cur));
    setDtClientId((cur) => (cur === prevVal('DINGTALK_CLIENT_ID') ? nextVal('DINGTALK_CLIENT_ID') : cur));
    setDtRobotCode((cur) => (cur === prevVal('DINGTALK_ROBOT_CODE') ? nextVal('DINGTALK_ROBOT_CODE') : cur));
    setFsAppId((cur) => (cur === prevVal('FEISHU_APP_ID') ? nextVal('FEISHU_APP_ID') : cur));
    setWcBotId((cur) => (cur === prevVal('WECOM_BOT_ID') ? nextVal('WECOM_BOT_ID') : cur));
    setWxAllowedUsers((cur) => (cur === prevVal('WECHAT_ALLOWED_USERS') ? nextVal('WECHAT_ALLOWED_USERS') : cur));
    syncedEnvRef.current = config.env;
  }, [config]);


  useEffect(() => {
    setAuthResult(null);
    setFeedback(null);
    if (activePlatform !== 'wechat') {
      qrReqSeqRef.current += 1;
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    }
  }, [activePlatform]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      qrReqSeqRef.current += 1;
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const currentPlugin = plugins[activePlatform];
  const currentChannelCfg = config.channels.find((c) => c.id === activePlatform);
  const liveChannel = runtime.snapshot?.channels.find((c) => c.id === activePlatform);
  const platformConnections = config.connections.filter((c) => Boolean(c.channelBindings[activePlatform]));
  const ids = platforms(config);
  const port = runtime.snapshot?.port ?? config.system.port;

  function getCurrentEnvValue(key: string): string {
    if (key === 'OA_USE_SEND_GROUP_MSG' || key === 'OA_ENABLE_MARKDOWN') {
      return config.env[key]?.value !== '0' ? '1' : '0';
    }
    if (key === 'OA_AUTH_MODE') {
      return config.env[key]?.value || 'oauth2';
    }
    return config.env[key]?.value ?? '';
  }

  const oaDirty = activePlatform === 'weaver-oa' && (
    oaCorpid.trim() !== getCurrentEnvValue('OA_CORPID')
    || oaAuthBase.trim() !== getCurrentEnvValue('OA_AUTH_BASE')
    || (separate ? oaApiBase : oaAuthBase).trim() !== getCurrentEnvValue('OA_API_BASE')
    || (useSendGroupMsg ? '1' : '0') !== getCurrentEnvValue('OA_USE_SEND_GROUP_MSG')
    || (enableMarkdown ? '1' : '0') !== getCurrentEnvValue('OA_ENABLE_MARKDOWN')
    || oaAppKey.trim() !== ''
    || oaAppSecret.trim() !== ''
  );

  async function handleSaveOa() {
    const updates: Record<string, string> = {
      OA_CORPID: oaCorpid.trim(),
      OA_AUTH_BASE: oaAuthBase.trim(),
      OA_API_BASE: (separate ? oaApiBase : oaAuthBase).trim(),
      OA_USE_SEND_GROUP_MSG: useSendGroupMsg ? '1' : '0',
      OA_ENABLE_MARKDOWN: enableMarkdown ? '1' : '0',
    };
    if (oaAppKey.trim()) updates.OA_APP_KEY = oaAppKey.trim();
    if (oaAppSecret.trim()) updates.OA_APP_SECRET = oaAppSecret.trim();
    const ok = await saveEnvPatch(updates, '泛微 OA 开发者资料与应用管理配置已保存并自动备份。');
    if (ok) { setOaAppKey(''); setOaAppSecret(''); }
  }

  async function saveEnvPatch(rawUpdates: Record<string, string>, successMsg: string) {
    const isSecretKey = (k: string) => Boolean(config.env[k]?.sensitive) || /(?:SECRET|TOKEN|PASSWORD|KEY)/i.test(k);
    const updates = config.hasAnyConfigFile
      ? Object.fromEntries(
          Object.entries(rawUpdates).filter(([key, val]) => (
            isSecretKey(key) ? String(val).trim() !== '' : getCurrentEnvValue(key) !== String(val)
          )),
        )
      : rawUpdates;

    const changedKeys = Object.keys(updates);
    if (changedKeys.length === 0) {
      setFeedback({ kind: 'ok', text: '当前配置无变更，无需保存。' });
      return true;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const isLocalOverride = changedKeys.some((key) => {
        const src = config.env[key]?.source;
        return src === '.env.local' || src === 'config/local.env';
      });
      const res = await window.chatDevDesktop.updateEnv({
        target: isLocalOverride ? 'local' : 'auto',
        updates: !config.hasAnyConfigFile && !('CHANNELS' in updates)
          ? { ...updates, CHANNELS: activePlatform } : updates,
        expectedMtimes: {
          app: config.files.app.mtimeMs,
          secrets: config.files.secrets.mtimeMs,
          local: config.files.local.mtimeMs,
        },
        reason: `channel-${activePlatform}-update`,
      });
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '保存失败' });
        return false;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      const needRestartTip = res.runtimeState?.pendingRestart ? '，重启本机服务后生效' : '';
      setFeedback({ kind: 'ok', text: `${successMsg}${needRestartTip}` });
      return true;
    } finally {
      setSaving(false);
    }
  }

  async function handleInstallSdk() {
    setInstallingSdk(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.installChannelSdk(activePlatform);
      if (res.plugins) setPlugins(res.plugins);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: `安装 ${activePlatform} SDK 失败：${res.error}` });
      } else {
        setFeedback({ kind: 'ok', text: `${activePlatform} 官方 SDK 依赖安装成功，可继续配置凭证并测试连通。` });
      }
    } catch (e) {
      setFeedback({ kind: 'danger', text: `安装 ${activePlatform} SDK 异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setInstallingSdk(false);
    }
  }

  async function handleTestAuth() {
    setTesting(true);
    setAuthResult(null);
    try {
      let overrides: Record<string, string> = {};
      if (activePlatform === 'weaver-oa') {
        overrides = {
          ...(oaAuthBase.trim() ? { authBase: oaAuthBase.trim() } : {}),
          ...((separate ? oaApiBase : oaAuthBase).trim() ? { apiBase: (separate ? oaApiBase : oaAuthBase).trim() } : {}),
          ...(oaCorpid.trim() ? { corpid: oaCorpid.trim() } : {}),
          ...(oaAppKey.trim() ? { appKey: oaAppKey.trim() } : {}),
          ...(oaAppSecret.trim() ? { appSecret: oaAppSecret.trim() } : {}),
        };
      } else if (activePlatform === 'dingtalk') {
        overrides = {
          ...(dtClientId.trim() ? { clientId: dtClientId.trim() } : {}),
          ...(dtClientSecret.trim() ? { clientSecret: dtClientSecret.trim() } : {}),
        };
      } else if (activePlatform === 'feishu') {
        overrides = {
          ...(fsAppId.trim() ? { appId: fsAppId.trim() } : {}),
          ...(fsAppSecret.trim() ? { appSecret: fsAppSecret.trim() } : {}),
        };
      } else if (activePlatform === 'wecom') {
        overrides = {
          ...(wcBotId.trim() ? { botId: wcBotId.trim() } : {}),
          ...(wcBotSecret.trim() ? { secret: wcBotSecret.trim() } : {}),
        };
      }
      const res = await window.chatDevDesktop.testChannelAuth({ channelId: activePlatform, overrides });
      setAuthResult(res);
    } catch (e) {
      setAuthResult({ ok: false, error: `连通性检测失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setTesting(false);
    }
  }

  async function handleToggleVerified(nextVerified: boolean) {
    try {
      const res = await window.chatDevDesktop.setChannelVerified({
        channelId: activePlatform,
        verified: nextVerified,
      });
      if (res.plugins) setPlugins(res.plugins);
    } catch (e) {
      setFeedback({ kind: 'danger', text: `更新实机验收标记失败：${e instanceof Error ? e.message : String(e)}` });
    }
  }

  async function handleStartWechatQr() {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    const reqSeq = ++qrReqSeqRef.current;
    qrPollInFlightRef.current = false;
    setFeedback(null);
    setWxQrState({ qrcode: '', qrContent: '', matrix: null, status: 'loading' });
    let res;
    try {
      res = await window.chatDevDesktop.wechatRequestQr();
    } catch (e) {
      if (!mountedRef.current || reqSeq !== qrReqSeqRef.current) return;
      setWxQrState(null);
      setFeedback({ kind: 'danger', text: `申请微信二维码异常：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    if (!mountedRef.current || reqSeq !== qrReqSeqRef.current) return;
    if (!res.ok || !res.qrcode) {
      setWxQrState(null);
      setFeedback({ kind: 'danger', text: res.error || '申请微信二维码失败' });
      return;
    }
    const qrCode = res.qrcode;
    setWxQrState({
      qrcode: qrCode,
      qrContent: res.qrContent || '',
      matrix: res.matrix || null,
      status: 'wait',
    });

    pollTimerRef.current = window.setInterval(async () => {
      if (!mountedRef.current || reqSeq !== qrReqSeqRef.current) {
        if (pollTimerRef.current) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
        return;
      }
      if (qrPollInFlightRef.current) return;
      qrPollInFlightRef.current = true;
      try {
        const st = await window.chatDevDesktop.wechatPollQr(qrCode);
        if (!mountedRef.current || reqSeq !== qrReqSeqRef.current) return;
        if (st.plugins) setPlugins(st.plugins);
        if (!st.ok) {
          setWxQrState((prev) => (prev ? { ...prev, status: 'error', error: st.error } : null));
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          return;
        }
        setWxQrState((prev) => (prev ? { ...prev, status: st.status || 'wait' } : null));
        if (st.status === 'confirmed') {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          setFeedback({ kind: 'ok', text: `微信扫码登录成功（Bot ID: ${st.botId || '已保存'}）！` });
        } else if (st.status === 'expired') {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
        }
      } catch (e) {
        if (!mountedRef.current || reqSeq !== qrReqSeqRef.current) return;
        setWxQrState((prev) => (prev ? { ...prev, status: 'error', error: e instanceof Error ? e.message : String(e) } : null));
        if (pollTimerRef.current) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
      } finally {
        qrPollInFlightRef.current = false;
      }
    }, 2200);
  }

  const dingtalkWebhooks = (liveChannel?.details?.sessionWebhooks as ChannelPluginInspectItem['sessionWebhooks'])
    || currentPlugin?.sessionWebhooks
    || [];

  const baseCallbackResolution = resolveOaCallbackUrl({
    publicBaseUrl: config.system.publicBaseUrl,
    detectedTunnels: discovered?.publicTunnels,
    fallbackIp: selectedIp || '127.0.0.1',
    port,
    webhookPath: '/callback',
  });

  return (
    <div className="stack">
      {ids.length > 1 && <div className="row-wrap">
        <SegmentedControl options={ids.map(value => ({ value, label: PLATFORM_LABELS[value] }))}
          value={activePlatform} disabled={saving || testing || installingSdk} onChange={setActivePlatform} />
      </div>}

      {/* 平台总览状态条（SDK 依赖、长连接实时态、实机验收标记、一键启停通道） */}
      <div className="card channel-status-card">
        <div className="card-header">
          <div className="row-wrap">
            <h3 className="card-title">
              <Radio size={15} /> {currentChannelCfg?.name || activePlatform}
            </h3>
            
            <span className={currentChannelCfg?.missingRequired.length ? 'pill warn' : 'pill ok'}>
              {currentChannelCfg?.missingRequired.length ? '待填写应用信息' : '已填写应用信息'}
            </span>
            {currentPlugin?.needsSdk && <span className={currentPlugin.sdkInstalled ? 'pill info' : 'pill warn'}>
              {currentPlugin.sdkInstalled ? '组件已安装' : '待安装组件'}
            </span>}
            {liveChannel && <span className={liveChannel.authenticated ? 'pill ok' : 'pill warn'}>
              {liveChannel.authenticated ? '已连接' : '等待连接'}
            </span>}
            {currentPlugin?.verified && (
              <span className="pill ok">已实机验收</span>
            )}
          </div>
          <div className="row">
            {currentPlugin?.needsSdk && !currentPlugin.sdkInstalled && (
              <button className="btn btn-primary btn-sm" disabled={installingSdk} onClick={() => void handleInstallSdk()}>
                <Download size={13} /> {installingSdk ? '安装中...' : '安装组件'}
              </button>
            )}
          </div>
        </div>
        <div className="card-body row-between" style={{ padding: '10px 16px' }}>
          <span className="secondary" style={{ fontSize: 12.5 }}>
            {activePlatform === 'weaver-oa'
              ? '在连接管理中获取回调信息并绑定助手，在这里维护应用和机器人。'
              : '每个平台可接入一个账号。保存后请前往连接管理。'}
          </span>
          <div className="row">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void handleToggleVerified(!currentPlugin?.verified)}
              title="团队内部验收备忘标记，不影响机器人正常运行"
            >
              <CheckCircle2 size={13} />
              {currentPlugin?.verified ? '已验收 · 取消标记' : '记录验收状态'}
            </button>
          </div>
        </div>
      </div>

      {feedback && <div className={`alert ${feedback.kind}`}>{feedback.text}</div>}
      {authResult && (
        <div className={`alert ${authResult.ok ? 'ok' : 'danger'}`}>
          <div className="alert-title">
            {authResult.ok
              ? `鉴权 / 配置检查通过${authResult.elapsedMs ? `（${authResult.elapsedMs}ms` : ''}${authResult.tokenTail ? `，Token 尾号 ****${authResult.tokenTail}` : ''}${authResult.elapsedMs ? '）' : ''}`
              : (authResult.error || '鉴权未通过')}
          </div>
          {authResult.note && <div>{authResult.note}</div>}
        </div>
      )}

      {/* ========== 1. 泛微 OA（按 OA 后台真实模块划分：一、开发者资料 / 二、应用管理 / 三、机器人） ========== */}
      {activePlatform === 'weaver-oa' && (
        <div className="stack">
          {robot && <RobotEditor key={robot.id} robot={robot} config={config} discovered={discovered} onConfigUpdated={onConfigUpdated}
            url={resolveOaCallbackUrl({
              publicBaseUrl: config.system.publicBaseUrl,
              detectedTunnels: discovered?.publicTunnels,
              callbackIp: robot.channelBindings['weaver-oa'].callbackIp,
              fallbackIp: selectedIp || '127.0.0.1',
              port,
              webhookPath: robot.channelBindings['weaver-oa'].webhookPath,
            }).url}
            close={()=>setRobot(null)}/>}
          <details className="oa-settings" open={Boolean(currentChannelCfg?.missingRequired.length)}>
            <summary><ShieldCheck size={16} /> 企业信息与应用授权
              <span className="muted">{currentChannelCfg?.missingRequired.length ? '请补齐设置' : '查看或修改'}</span>
            </summary>
            <div className="stack">
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><Radio size={16} /> 企业信息</h3>
            </div>
            <div className="card-body stack-sm">
              <div className="field-grid">
                <div className="field">
                  <label>企业 ID · Corpid</label>
                  <input value={oaCorpid} onChange={(e) => setOaCorpid(e.target.value)} placeholder="请输入组织 Corpid" />
                </div>
                <div className="field">
                  <label>OA 地址</label>
                  <input value={oaAuthBase} onChange={e=>setOaAuthBase(e.target.value)} placeholder="https://oa.example.com"/>
                  <label className="row"><input type="checkbox" style={{width:'auto'}} checked={separate} onChange={e=>setSeparate(e.target.checked)}/>业务接口使用其他地址</label>
                  {separate && <input aria-label="业务地址" value={oaApiBase} onChange={e=>setOaApiBase(e.target.value)} placeholder="业务地址"/>}
                </div>
              </div>
            </div>
          </div>

          {/* 二、应用管理 */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><ShieldCheck size={16} /> 应用授权</h3>
            </div>
            <div className="card-body stack-sm">
              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>认证方式</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    泛微 Ecology10 开放接口固定使用 OAuth2.0 授权，需配置 app_key 与 app_secret。
                  </div>
                </div>
                <span className="pill info">OAuth2.0</span>
              </div>

              <div className="field-grid">
                <div className="field">
                  <label>app_key</label>
                  <input
                    type="password"
                    value={oaAppKey}
                    onChange={(e) => setOaAppKey(e.target.value)}
                    placeholder={config.env.OA_APP_KEY?.present ? `已保存 ${config.env.OA_APP_KEY.value}，留空不变` : '在 OA 后台「应用管理」中获取'}
                  />
                </div>
                <div className="field">
                  <label>app_secret</label>
                  <input
                    type="password"
                    value={oaAppSecret}
                    onChange={(e) => setOaAppSecret(e.target.value)}
                    placeholder={config.env.OA_APP_SECRET?.present ? `已保存 ${config.env.OA_APP_SECRET.value}，留空不变` : '在 OA 后台「应用管理」中获取'}
                  />
                </div>
              </div>

              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>优先使用 sendGroupMsg</div>
                  <div className="muted" style={{ fontSize: 12 }}>异常时自动降级 robot/sendMsg。</div>
                </div>
                <ToggleSwitch checked={useSendGroupMsg} onChange={setUseSendGroupMsg} />
              </div>
              <div className="switch-row">
                <div>
                  <div style={{ fontWeight: 600 }}>启用群消息 Markdown 渲染</div>
                  <div className="muted" style={{ fontSize: 12 }}>关闭后按纯文本回推。</div>
                </div>
                <ToggleSwitch checked={enableMarkdown} onChange={setEnableMarkdown} />
              </div>
            </div>
          </div>
            <div className="oa-settings-footer">
              <span className="secondary" style={{ fontSize: 12.5 }}>
                {oaDirty ? '有未保存的 OA 设置修改，保存后需重启本机服务生效' : '当前 OA 应用设置已同步'}
              </span>
              <div className="row">
                <button type="button" className="btn btn-sm" disabled={testing} onClick={() => void handleTestAuth()}>
                  <ShieldCheck size={13} /> {testing ? '检测中...' : '检查应用设置'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving || (config.hasAnyConfigFile && !oaDirty)}
                  onClick={() => void handleSaveOa()}
                >
                  <Save size={13} /> 保存 OA 设置
                </button>
              </div>
            </div>
            </div>
          </details>
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><CheckCircle2 size={16} /> 机器人 · {platformConnections.length}</h3>
              <div className="row">
                {baseCallbackResolution.source === 'public_config' ? (
                  <>
                    <span className="pill ok mono">穿透入口 · {baseCallbackResolution.baseUrl}</span>
                    {onNavigate && (
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => onNavigate('settings', 'network')}>修改</button>
                    )}
                  </>
                ) : baseCallbackResolution.source === 'detected_tunnel' ? (
                  <>
                    <span className="pill ok mono">已识别 {baseCallbackResolution.tunnelProvider} · {baseCallbackResolution.baseUrl}</span>
                    {onNavigate && (
                      <button type="button" className="btn btn-sm" onClick={() => onNavigate('settings', 'network')}>保存穿透地址</button>
                    )}
                  </>
                ) : (
                  <>
                    <span className="pill warn">未配置内网穿透（仅局域网）</span>
                    {onNavigate && (
                      <button type="button" className="btn btn-sm" onClick={() => onNavigate('settings', 'network')}>配置内网穿透</button>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="card-body" style={{ padding: 0 }}>
              {platformConnections.length === 0 ? (
                <div className="empty-state">
                  <div>请先在「连接管理」新建连接，获取 OA 回调信息。</div>
                </div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>机器人</th>
                      <th>凭证与安全</th>
                      <th>本地助手</th>
                      <th style={{ width: 96 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {platformConnections.map((c) => {
                      const oa = c.channelBindings['weaver-oa'];
                      const displayName = oa.name || c.name;
                      const localBotDisplay = resolveLocalBotDisplay(
                        discovered,
                        c.localTarget.tool,
                        c.localTarget.botId,
                        c.localTarget.botMode,
                      );
                      const sec = oa.security;
                      return (
                        <tr key={c.id}>
                          <td style={{ minWidth: 195 }}>
                            <div style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{displayName} {c.draft && <span className="pill warn">草稿</span>}</div>
                            <div className="mono muted" style={{ whiteSpace: 'nowrap' }}>ID · {oa.uid || '等待首次消息'}</div>
                            {c.name && c.name !== displayName && (
                              <div className="muted" style={{ fontSize: 12 }}>连接别名：{c.name}</div>
                            )}
                          </td>
                          <td>
                            <div className="row-wrap" style={{ gap: 4 }}>
                              {(oa.hasCallbackSecret || config.env.CALLBACK_SECRET?.present) && <span className="pill ok">回调密钥</span>}
                              {oa.hasWebhookToken && <span className="pill ok">Webhook 凭证</span>}
                              {sec?.signEnabled && <span className="pill info">签名校验</span>}
                              {sec?.ipWhitelistEnabled && <span className="pill">IP 白名单</span>}
                              {sec?.keywordEnabled && <span className="pill">关键词 · {sec.keywords.length}</span>}
                            </div>
                          </td>
                          <td title={localBotDisplay.id || undefined}>
                            <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                              <span className="pill info">{toolNames[c.localTarget.tool] || c.localTarget.tool}</span>
                              <strong style={{ whiteSpace: 'nowrap' }}>{localBotDisplay.name}</strong>
                            </div>
                          </td>
                          <td>
                            <button type="button" className="btn btn-sm" onClick={() => setRobot(c)}>
                              <Pencil size={13} /> 编辑
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========== 2. 钉钉 (Stream 长连接) ========== */}
      {activePlatform === 'dingtalk' && (
        <div className="stack">
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">钉钉应用信息</h3>
              <div className="row">
                <button className="btn btn-sm" disabled={testing} onClick={() => void handleTestAuth()}>
                  <ShieldCheck size={13} /> {testing ? '检测中...' : '检查钉钉设置'}
                </button>
                <button
                  className="btn btn-primary btn-sm"
                  disabled={saving}
                  onClick={async () => {
                    const updates: Record<string, string> = {
                      DINGTALK_CLIENT_ID: dtClientId.trim(),
                      DINGTALK_ROBOT_CODE: dtRobotCode.trim() || dtClientId.trim(),
                    };
                    if (dtClientSecret.trim()) updates.DINGTALK_CLIENT_SECRET = dtClientSecret.trim();
                    const ok = await saveEnvPatch(updates, '钉钉凭证已保存并自动备份。');
                    if (ok) setDtClientSecret('');
                  }}
                >
                  <Save size={13} /> 保存配置
                </button>
              </div>
            </div>
            <div className="card-body field-grid">
              <div className="field">
                <label>Client ID / AppKey</label>
                <input value={dtClientId} onChange={(e) => setDtClientId(e.target.value)} placeholder="dingxxxxxxxx" />
              </div>
              <div className="field">
                <label>Client Secret / AppSecret</label>
                <input type="password" value={dtClientSecret} onChange={(e) => setDtClientSecret(e.target.value)} placeholder={config.env.DINGTALK_CLIENT_SECRET?.present ? `已保存 ${config.env.DINGTALK_CLIENT_SECRET.value}` : '必填'} />
              </div>
              <div className="field">
                <label>Robot Code</label>
                <input value={dtRobotCode} onChange={(e) => setDtRobotCode(e.target.value)} placeholder="可选，通常与 Client ID 一致" />
              </div>
              <div className="field">
                <label>已绑定的本地 Bot 连接</label>
                <div style={{ paddingTop: 6 }}>
                  {platformConnections.length > 0
                    ? platformConnections.map((c) => <span key={c.id} className="pill info">{c.name} → {c.localTarget.tool}/{c.localTarget.botId}</span>)
                    : <span className="muted">尚未绑定连接，点击右上角「新建连接」</span>}
                </div>
              </div>
            </div>
          </div>

          {/* 钉钉专属：会话回调 sessionWebhook 有效期状态（§3 & A08） */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">会话回调有效期监控</h3>
              <span className="muted" style={{ fontSize: 12 }}>钉钉会话回调过期时不可回推，需群成员重新 @ 机器人刷新</span>
            </div>
            <div className="card-body" style={{ padding: 0 }}>
              {dingtalkWebhooks.length === 0 ? (
                <div className="empty-state" style={{ padding: '20px 16px' }}>尚无记录的钉钉群会话回调。</div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>会话 ID (conversationId)</th>
                      <th>回调状态</th>
                      <th>过期时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dingtalkWebhooks.map((w) => (
                      <tr key={w.chatId}>
                        <td className="mono">{w.chatId}</td>
                        <td>
                          {w.valid ? <span className="pill ok">可用</span> : <span className="pill danger">已过期 · 需重新 @ 刷新</span>}
                        </td>
                        <td className="mono muted">{formatExpiry(w.expiresAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========== 3. 飞书 (WebSocket 长连接) ========== */}
      {activePlatform === 'feishu' && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">飞书应用信息</h3>
            <div className="row">
              <button className="btn btn-sm" disabled={testing} onClick={() => void handleTestAuth()}>
                <ShieldCheck size={13} /> {testing ? '检测中...' : '检查飞书设置'}
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={async () => {
                  const updates: Record<string, string> = { FEISHU_APP_ID: fsAppId.trim() };
                  if (fsAppSecret.trim()) updates.FEISHU_APP_SECRET = fsAppSecret.trim();
                  const ok = await saveEnvPatch(updates, '飞书凭证已保存并自动备份。');
                  if (ok) setFsAppSecret('');
                }}
              >
                <Save size={13} /> 保存配置
              </button>
            </div>
          </div>
          <div className="card-body stack">
            <div className="field-grid">
              <div className="field">
                <label>App ID</label>
                <input value={fsAppId} onChange={(e) => setFsAppId(e.target.value)} placeholder="cli_xxxxxxxx" />
              </div>
              <div className="field">
                <label>App Secret</label>
                <input type="password" value={fsAppSecret} onChange={(e) => setFsAppSecret(e.target.value)} placeholder={config.env.FEISHU_APP_SECRET?.present ? `已保存 ${config.env.FEISHU_APP_SECRET.value}` : '必填'} />
              </div>
            </div>
            <div className="alert info" style={{ padding: '10px 12px' }}>
              <div>在飞书后台选择「使用长连接接收事件」，订阅「接收消息」事件 <span className="mono">im.message.receive_v1</span>。</div>
              <div>{liveChannel?.details?.eventSubscriptionSeen ? '已收到飞书消息' : '正在等待第一条消息'}</div>
            </div>
          </div>
        </div>
      )}

      {/* ========== 4. 企业微信 (智能机器人 WebSocket) ========== */}
      {activePlatform === 'wecom' && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">企业微信机器人信息</h3>
            <div className="row">
              <button className="btn btn-sm" disabled={testing} onClick={() => void handleTestAuth()}>
                <ShieldCheck size={13} /> {testing ? '检测中...' : '检查设置'}
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={async () => {
                  const updates: Record<string, string> = { WECOM_BOT_ID: wcBotId.trim() };
                  if (wcBotSecret.trim()) updates.WECOM_BOT_SECRET = wcBotSecret.trim();
                  const ok = await saveEnvPatch(updates, '企业微信凭证已保存并自动备份。');
                  if (ok) setWcBotSecret('');
                }}
              >
                <Save size={13} /> 保存配置
              </button>
            </div>
          </div>
          <div className="card-body field-grid">
            <div className="field">
              <label>Bot ID</label>
              <input value={wcBotId} onChange={(e) => setWcBotId(e.target.value)} placeholder="企业微信智能机器人 Bot ID" />
            </div>
            <div className="field">
              <label>Bot Secret</label>
              <input type="password" value={wcBotSecret} onChange={(e) => setWcBotSecret(e.target.value)} placeholder={config.env.WECOM_BOT_SECRET?.present ? `已保存 ${config.env.WECOM_BOT_SECRET.value}` : '必填'} />
            </div>
          </div>
        </div>
      )}

      {/* ========== 5. 微信（可选 · iLink 图形扫码登录） ========== */}
      {activePlatform === 'wechat' && (
        <div className="grid-2">
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><QrCode size={15} /> 微信 iLink 桌面图形扫码登录</h3>
              <button className="btn btn-primary btn-sm" onClick={() => void handleStartWechatQr()}>
                <RefreshCw size={13} /> {wxQrState ? '刷新二维码' : '获取登录二维码'}
              </button>
            </div>
            <div className="card-body stack" style={{ alignItems: 'center', textAlign: 'center' }}>
              {currentPlugin?.loggedIn ? (
                <div className="alert ok" style={{ width: '100%', textAlign: 'left' }}>
                  <div className="alert-title">已扫码登录微信 iLink</div>
                  <div className="mono" style={{ fontSize: 12 }}>Bot ID: {currentPlugin.botId || '已就绪'}</div>
                  <div className="muted" style={{ fontSize: 11.5 }}>凭证文件：{currentPlugin.authFile}</div>
                </div>
              ) : (
                <div className="muted">尚未登录微信 iLink。点击右上角「获取登录二维码」后使用手机微信扫码确认即可。</div>
              )}

              {wxQrState && (
                <div className="stack-sm" style={{ alignItems: 'center' }}>
                  {wxQrState.status === 'loading' && <div className="muted">正在向微信 iLink 申请二维码...</div>}
                  {wxQrState.matrix && <SvgQrCode matrix={wxQrState.matrix} />}
                  <div className="pill info">
                    {wxQrState.status === 'wait' && '等待手机微信扫码...'}
                    {wxQrState.status === 'scaned' && '已扫码，请在手机点击「确认登录」'}
                    {wxQrState.status === 'confirmed' && '扫码登录成功！凭证已自动保存'}
                    {wxQrState.status === 'expired' && '二维码已过期，请点击右上角刷新'}
                    {wxQrState.status === 'error' && `轮询异常：${wxQrState.error || ''}`}
                  </div>
                  {wxQrState.qrContent && <CopyButton text={wxQrState.qrContent} label="复制二维码链接" />}
                </div>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">微信私聊触发白名单</h3>
              <button
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={() => void saveEnvPatch({ WECHAT_ALLOWED_USERS: wxAllowedUsers.trim() }, '微信私聊白名单已保存。')}
              >
                <Save size={13} /> 保存白名单
              </button>
            </div>
            <div className="card-body stack-sm">
              <div className="field">
                <label>允许私聊触发的微信用户 ID</label>
                <input value={wxAllowedUsers} onChange={(e) => setWxAllowedUsers(e.target.value)} placeholder="留空或 * 表示不限制，多个用逗号分隔" />
                <span className="field-hint">兼容原 CLI 扫码与桌面内嵌扫码两种方式。</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function RobotEditor({robot,config,discovered,url,close,onConfigUpdated}:
  Pick<ChannelsPageProps,'config'|'discovered'|'onConfigUpdated'> & {robot:ConnectionView;url:string;close:()=>void}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const oa = robot.channelBindings['weaver-oa'];
  const effectiveHasWebhookToken = Boolean(oa.hasWebhookToken);
  const effectiveHasSignSecret = Boolean(oa.hasSignSecret);
  const [version] = useState(config.files.agents.mtimeMs);
  const [robotName,setRobotName] = useState(oa.name || robot.name || '');
  const [security,setSecurity] = useState<OaRobotSecurityConfig>(() => ({
    keywordEnabled: Boolean(oa.security?.keywordEnabled),
    keywords: oa.security?.keywords || [],
    ipWhitelistEnabled: Boolean(oa.security?.ipWhitelistEnabled),
    ipWhitelist: oa.security?.ipWhitelist || [],
    signEnabled: oa.security?.signEnabled ?? effectiveHasSignSecret,
  }));
  const [sign,setSign] = useState('');
  const [signDirty,setSignDirty] = useState(false);
  const [signInherited,setSignInherited] = useState(Boolean(oa.signInherited));
  const [webhook,setWebhook] = useState('');
  const [webhookDirty,setWebhookDirty] = useState(false);
  const [webhookInherited,setWebhookInherited] = useState(Boolean(oa.webhookInherited));
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);

  async function save(){
    if (!robotName.trim()) return setError('请填写机器人名称');
    if (security.signEnabled && !effectiveHasSignSecret && !sign.trim()) return setError('请填写签名密钥');
    if (security.keywordEnabled && !security.keywords.length) return setError('请添加关键词');
    if (security.ipWhitelistEnabled && !security.ipWhitelist.length) return setError('请添加允许的 IP');
    setBusy(true);
    try {
      const res = await window.chatDevDesktop.upsertConnection({
        connection:{robotOnly:true,id:robot.id,platform:'weaver-oa',
          robotName:robotName.trim(),syncConnectionName:true,security,
          signSecret:security.signEnabled && signDirty ? sign.trim() : undefined,
          webhookUrl:webhookDirty ? webhook.trim() : undefined},
        expectedMtimeMs:version,reason:'oa-robot-settings'
      });
      if (!res.ok) return setError(res.error || '保存失败');
      onConfigUpdated(await window.chatDevDesktop.readConfig());
      close();
    } catch { setError('保存或刷新失败，请重新查看配置'); }
    finally { setBusy(false); }
  }
  return (
    <RobotEditorFrame busy={busy} close={close} panelRef={panelRef} title={`编辑机器人 · ${oa.name || robot.name}`}>
      <div className="modal-body stack">
        {(() => {
          const lb = resolveLocalBotDisplay(discovered, robot.localTarget.tool, robot.localTarget.botId);
          return (
            <div className="row-between">
              <span title={lb.id || undefined}>
                关联助手 · <strong>{lb.name}</strong>
              </span>
              <span className="muted">回调信息只读（含 OA 外部回调 URL）</span>
            </div>
          );
        })()}
        <div className="field">
          <label>OA 机器人名称（与 OA 后台一致）</label>
          <input value={robotName} onChange={e=>setRobotName(e.target.value)} placeholder="如：开发助手-先锋" />
        </div>
        <CallbackInfo
          id={robot.id}
          url={url}
          hasSecret={Boolean(oa.hasCallbackSecret || config.env.CALLBACK_SECRET?.present)}
          maskedSecret={oa.hasCallbackSecret ? '独立密钥（已保存，安全脱敏）' : (config.env.CALLBACK_SECRET?.present ? config.env.CALLBACK_SECRET.value : undefined)}
          individual={oa.hasCallbackSecret}
        />
        <OaRobotFields networkInterfaces={discovered?.networkInterfaces || []} webhookUrl={webhook}
          hasSavedWebhookToken={effectiveHasWebhookToken} savedWebhookUrlMasked={oa.webhookUrlMasked}
          webhookInherited={webhookInherited}
          security={security} signSecret={sign} hasSavedSignSecret={effectiveHasSignSecret}
          signInherited={signInherited}
          onChangeWebhookUrl={(v)=>{setWebhook(v);setWebhookDirty(true);setWebhookInherited(false);}}
          onChangeSecurity={setSecurity}
          onChangeSignSecret={(v)=>{setSign(v);setSignDirty(true);setSignInherited(false);}}/>
      </div>
      <div className="modal-footer">
        <span role="alert" style={{color:'var(--danger)', flex: 1}}>{error}</span>
        <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy?'保存中…':'保存机器人设置'}</button>
      </div>
    </RobotEditorFrame>
  );
}

function RobotEditorFrame({ busy, close, panelRef, title, children }: {
  busy: boolean;
  close: () => void;
  panelRef: React.RefObject<HTMLDivElement>;
  title: string;
  children: React.ReactNode;
}) {
  useEscapeKey(!busy, close);
  useModalFocusTrap(true, panelRef);
  // 使用普通层叠模态容器替代原生 dialog.showModal() Top Layer，防止内部 Portal Tooltip 被遮挡
  return (
    <div className="modal-backdrop" onClick={() => !busy && close()}>
      <div
        ref={panelRef}
        className="modal-panel wide robot-editor"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-header">
          <h3 className="card-title">{title}</h3>
          <IconButton icon={X} label="关闭" disabled={busy} onClick={close} />
        </div>
        {children}
      </div>
    </div>
  );
}
