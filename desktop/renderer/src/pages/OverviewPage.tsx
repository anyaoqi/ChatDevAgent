import { useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Pencil,
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  Clock,
  Eraser,
  FolderOpen,
  Lock,
  LockOpen,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredToolsResult,
  EventTraceItem,
  NavRoute,
  SupervisorState,
  WorktreeGcResult,
} from '../types/desktop';
import {
  getPlatformRobotName,
  resolveLocalBotDisplay,
  resolveOaCallbackUrl,
  toolNames,
  PLATFORM_LABELS,
  type PlatformId,
} from '../platforms';
import { IconButton, SegmentedControl, CopyButton, useEscapeKey, useModalFocusTrap } from '../components/Controls';
import { BridgeTopology } from '../components/BridgeTopology';
import { ConnectionTestModal, type ConnectionTestTarget } from '../components/ConnectionTestModal';
import type { ConfigIssue } from '../types/desktop';

function issueRoute(iss: ConfigIssue): { route: NavRoute; sub?: string } {
  if (iss.scope === 'connection') return { route: 'connections' };
  if (iss.scope === 'project') return { route: 'projects' };
  if (iss.scope === 'group') return { route: 'groups' };
  if (iss.scope === 'channel') return { route: 'channels', sub: iss.target };
  if (iss.scope === 'agents' || iss.scope === 'groups' || iss.scope === 'env') return { route: 'settings', sub: 'data' };
  return { route: 'settings', sub: 'network' };
}

interface OverviewPageProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  busyAction: string;
  onStart: () => void;
  onRestart: () => void;
  onTogglePause: (agentId?: string) => void;
  onRefresh: () => void;
  onNavigate: (route: NavRoute, subTab?: string) => void;
  onOpenWizard: (conn?: ConnectionView | null) => void;
  onOpenKnownPath: (key: 'home' | 'config' | 'data' | 'logs' | 'backups' | 'mcp') => void;
}

function formatTime(ts?: number | string | null) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function formatDuration(sinceMs?: number) {
  if (!sinceMs) return '—';
  const sec = Math.max(0, Math.round((Date.now() - sinceMs) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

export function OverviewPage({
  config,
  runtime,
  discovered,
  busyAction,
  onStart,
  onRestart,
  onTogglePause,
  onRefresh,
  onNavigate,
  onOpenWizard,
  onOpenKnownPath,
}: OverviewPageProps) {
  const [testTarget, setTestTarget] = useState<ConnectionTestTarget | null>(null);
  const snap = runtime.snapshot;
  const external = runtime.status === 'port_conflict' && runtime.portOwner?.isChatDevAgent;
  const isRunning = runtime.status === 'running';
  const isTransitioning = ['starting', 'restarting', 'draining'].includes(runtime.status);
  const missingPlatform = config.channels.find(ch => ch.enabled && ch.missingRequired.length);
  const issueErrors = config.issues.filter((i) => i.level === 'error');
  const otherErrors = issueErrors.filter(i => i.scope !== 'channel');
  const issueWarnings = config.issues.filter((i) => i.level === 'warning');

  // 安全运维：Worktree GC 预览与二次确认清理 + 残留锁二次确认释放
  const [gcLoading, setGcLoading] = useState(false);
  const [gcPreview, setGcPreview] = useState<WorktreeGcResult | null>(null);
  const [confirmGcOpen, setConfirmGcOpen] = useState(false);
  const [confirmLock, setConfirmLock] = useState<{ name: string; owner: string } | null>(null);
  const [opsFeedback, setOpsFeedback] = useState<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);
  const [showIssues, setShowIssues] = useState(false);
  const owner = runtime.portOwner;
  const extHome = owner?.health?.homeDir || '';
  const sameHome = Boolean(extHome) && extHome.toLowerCase() === String(runtime.homeDir || '').toLowerCase();

  // M3 事件诊断筛选与阶段时间线详情弹窗
  const [traceFilter, setTraceFilter] = useState<'all' | 'problems'>('all');
  const [traceAgentFilter, setTraceAgentFilter] = useState<string>('all');
  const [selectedTrace, setSelectedTrace] = useState<EventTraceItem | null>(null);
  const [clearedLogMarker, setClearedLogMarker] = useState<{ at: string; text: string } | null>(null);
  const logListRef = useRef<HTMLDivElement>(null);
  const traceDrawerRef = useRef<HTMLDivElement>(null);

  useEscapeKey(confirmGcOpen && !gcLoading, () => setConfirmGcOpen(false));
  useEscapeKey(Boolean(confirmLock), () => setConfirmLock(null));
  useEscapeKey(Boolean(selectedTrace), () => setSelectedTrace(null));
  useModalFocusTrap(Boolean(selectedTrace), traceDrawerRef);

  const visibleLogs = (() => {
    if (!clearedLogMarker) return runtime.recentLogs;
    let idx = -1;
    for (let i = runtime.recentLogs.length - 1; i >= 0; i--) {
      if (runtime.recentLogs[i].at === clearedLogMarker.at && runtime.recentLogs[i].text === clearedLogMarker.text) {
        idx = i;
        break;
      }
    }
    return idx >= 0 ? runtime.recentLogs.slice(idx + 1) : runtime.recentLogs;
  })();

  async function handleGcPreview() {
    setGcLoading(true);
    setOpsFeedback(null);
    try {
      const res = await window.chatDevDesktop.gcWorktreesPreview();
      setGcPreview(res);
      if (!res.ok) {
        setOpsFeedback({ kind: 'danger', text: res.error || 'Worktree 扫描失败' });
      }
    } catch (e) {
      setOpsFeedback({ kind: 'danger', text: `Worktree 扫描异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setGcLoading(false);
    }
  }

  async function handleGcApply() {
    setGcLoading(true);
    setOpsFeedback(null);
    try {
      const res = await window.chatDevDesktop.gcWorktreesApply({ confirmed: true });
      setConfirmGcOpen(false);
      setGcPreview(res);
      if (res.ok) {
        setOpsFeedback({
          kind: 'ok',
          text: `安全回收完成：清理 ${res.removed?.length ?? 0} 个闲置目录、清除 ${res.pruned?.length ?? 0} 条幽灵记录、跳过 ${res.skipped?.length ?? 0} 个未提交/未推送目录，Git 分支均已保留。`,
        });
      } else {
        setOpsFeedback({ kind: 'danger', text: res.error || '回收失败' });
      }
    } catch (e) {
      setConfirmGcOpen(false);
      setOpsFeedback({ kind: 'danger', text: `安全回收异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setGcLoading(false);
    }
  }

  async function handleConfirmReleaseLock() {
    if (!confirmLock) return;
    const lockInfo = confirmLock;
    setOpsFeedback(null);
    try {
      const res = await window.chatDevDesktop.releaseLock({
        confirmed: true,
        name: lockInfo.name,
        owner: lockInfo.owner,
      });
      setConfirmLock(null);
      if (res.ok) {
        setOpsFeedback({ kind: 'ok', text: `已释放残留锁：${lockInfo.name}` });
        onRefresh();
      } else {
        setOpsFeedback({ kind: 'danger', text: res.error || '释放锁失败' });
      }
    } catch (e) {
      setConfirmLock(null);
      setOpsFeedback({ kind: 'danger', text: `释放锁异常：${e instanceof Error ? e.message : String(e)}` });
    }
  }

  const gcCleanableCount = (gcPreview?.removed?.length ?? 0) + (gcPreview?.pruned?.length ?? 0);
  const filteredTraces = (snap?.recentTraces || []).filter((t) => {
    if (t.channel && !config.system.channels.includes(t.channel)) return false;
    if (traceFilter === 'problems' && t.level === 'info') return false;
    if (traceAgentFilter !== 'all' && t.agentId !== traceAgentFilter) return false;
    return true;
  });

  const STAGE_LABELS: Record<string, string> = {
    inbound: '接收',
    verify_capture: '联调捕获',
    route: '绑定匹配',
    permission: '群权限',
    queue: '排队',
    running: '调用 Bot',
    completed: '执行结束',
    background_wait: '等待后台',
    push: '原路回推',
    ignored: '已忽略',
    ops: '运维操作',
  };

  const navigateActionHint = (hint: string) => {
    setSelectedTrace(null);
    if (hint === 'groups') onNavigate('groups');
    else if (hint === 'connections') onNavigate('connections');
    else if (hint === 'channels') onNavigate('channels');
    else if (hint === 'agents') onNavigate('agents');
    else if (hint === 'settings:policy') onNavigate('settings', 'policy');
    else onNavigate('overview');
  };

  if (!config.hasAnyConfigFile && !isRunning && !isTransitioning && !['port_conflict', 'start_failed', 'config_error'].includes(runtime.status)) {
    return (
      <section className="setup">
        <div className="setup-intro">
          <h2>让本地助手在群里回复消息</h2>
          <p>支持泛微 OA、钉钉、飞书、企业微信和微信。设置过程中可以保存草稿，稍后继续。</p>
          <button className="btn btn-primary" onClick={() => onOpenWizard(null)}>
            <Plus size={16} /> 新建第一条连接
          </button>
        </div>
        <ol>
          <li>
            <div><strong>选择聊天平台</strong><p>准备好机器人的应用信息。需要安装平台组件或扫码登录时，先打开「平台机器人」。</p></div>
            <button className="btn btn-sm" onClick={() => onNavigate('channels')}>平台机器人 <ArrowRight size={14} /></button>
          </li>
          <li>
            <div><strong>选择本地助手</strong><p>向导会自动查找这台电脑上已有的 Mira 或 OpenBot 助手。</p></div>
            <button className="btn btn-sm" onClick={() => onNavigate('agents')}>查看本地助手 <ArrowRight size={14} /></button>
          </li>
          <li>
            <div><strong>在测试群里试用</strong><p>先设置谁可以使用，再在群里 @机器人，检查能否收到回复。</p></div>
          </li>
        </ol>
        <footer>
          <button className="btn btn-sm" onClick={() => onNavigate('settings', 'legacy')}>从旧版源码导入</button>
          <button className="btn btn-sm" onClick={() => onNavigate('settings', 'template')}>导入团队模板</button>
          <button className="btn btn-sm" onClick={() => onNavigate('settings', 'network')}>网络设置</button>
        </footer>
      </section>
    );
  }

  return (
    <div className="stack">
      {/* 端口冲突提示（绝不强杀外部进程） */}
      {runtime.status === 'port_conflict' && (
        <div className={external ? 'service-banner external' : 'service-banner'}>
          {external ? <Activity size={21} /> : <AlertTriangle size={21} />}
          <div>
            <strong>{external ? '已有 ChatDevAgent 在运行' : '其他程序占用了服务端口'} · {runtime.portOwner?.port ?? config.system.port}</strong>
            <div>{external ? '桌面端无法管理该服务。要切换到桌面端，请先停止原服务，再重新检测。'
              : '请先释放端口，或在网络设置中更换端口。'}</div>
            {owner && (owner.pid || owner.processName) && (
              <div className="row-wrap owner-meta">
                {owner.pid && <span className="mono">PID {owner.pid}</span>}
                {owner.processName && <span className="mono">{owner.processName}</span>}
                {owner.health?.backend && <span>助手工具 {toolNames[owner.health.backend] || owner.health.backend}</span>}
                {Boolean(owner.health?.channels?.length) && (
                  <span>平台 {owner.health!.channels.map((c) => PLATFORM_LABELS[c as PlatformId] || c).join('、')}</span>
                )}
                {owner.pid && <CopyButton text={`Stop-Process -Id ${owner.pid}`} label="复制停止命令" />}
              </div>
            )}
            {external && extHome && (
              <div className="owner-meta row-wrap" style={{ gap: 6 }}>
                <span>该服务的配置目录：<span className="mono">{extHome}</span></span>
                {sameHome ? (
                  <span className="pill ok">与桌面端相同</span>
                ) : (
                  <span className="pill warn">与桌面端目录不一致 · 桌面修改不会生效</span>
                )}
              </div>
            )}
            {external && (
              <div className="owner-meta">若原服务由 core/start-bg.bat 启动，可运行 core/stop.bat 停止；前台窗口直接关闭即可。</div>
            )}
          </div>
          <div className="row-wrap">
            <button className="btn btn-sm" onClick={() => onNavigate('settings', 'network')}>网络设置</button>
            <button className="btn btn-primary btn-sm" disabled={Boolean(busyAction)} onClick={onStart}>
              <RefreshCw size={14} /> 重新检测并启动
            </button>
          </div>
        </div>
      )}

      {/* 配置异常或启动失败 */}
      {(runtime.status === 'config_error' || runtime.status === 'start_failed') && (
        <div className="alert danger">
          <div className="alert-title">
            <AlertTriangle size={16} />
            {runtime.status === 'config_error' ? '请先补齐设置，再启动服务' : '核心启动失败'}
          </div>
          <div>{runtime.lastError?.message || '请查看下方异常项并前往对应模块修复。'}</div>
          {issueErrors.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {issueErrors.slice(0, 4).map((iss, idx) => (
                <li key={`${iss.code}-${idx}`}>
                  {iss.message} <span className="muted">（{iss.hint}）</span>
                </li>
              ))}
            </ul>
          )}
          <div className="row-wrap">
            <button className="btn btn-primary btn-sm" onClick={() => onNavigate('channels', missingPlatform?.id)}>
              补齐平台机器人凭证
              <ArrowRight size={14} />
            </button>
            <button className="btn btn-sm" onClick={() => onNavigate('settings', 'network')}>
              前往系统设置
            </button>
            <button className="btn btn-sm" disabled={Boolean(busyAction)} onClick={onStart}>
              重试启动
            </button>
          </div>
        </div>
      )}

      {runtime.pendingRestart && isRunning && (
        <div className="alert warn">
          <div className="row-between">
            <span className="alert-title">
              <RotateCcw size={15} /> 设置已保存，重启服务后生效
            </span>
            <button className="btn btn-primary btn-sm" disabled={Boolean(busyAction)} onClick={onRestart}>
              立即排空并重启
            </button>
          </div>
        </div>
      )}

      {missingPlatform && !['config_error', 'start_failed'].includes(runtime.status) && (
        <div className="alert warn">
          <div className="row-between">
            <strong>{missingPlatform.name} 还缺少应用信息，补齐后才能收发消息。</strong>
            <button className="btn btn-sm" onClick={() => onNavigate('channels', missingPlatform.id)}>去填写 <ArrowRight size={14} /></button>
          </div>
        </div>
      )}

      {/* 实时信号桥接拓扑（Magpie 风格 SVG 贝塞尔路由图） */}
      <BridgeTopology
        config={config}
        runtime={runtime}
        discovered={discovered}
        issueErrorsCount={otherErrors.length}
        issueWarningsCount={issueWarnings.length}
        missingPlatform={Boolean(missingPlatform)}
        showIssues={showIssues}
        onToggleIssues={() => setShowIssues((v) => !v)}
        onNavigate={onNavigate}
        onOpenWizard={onOpenWizard}
      />

      {showIssues && (otherErrors.length > 0 || issueWarnings.length > 0) && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              <AlertTriangle size={16} /> 配置检查 · {otherErrors.length} 项待修复 · {issueWarnings.length} 条提醒
            </h3>
            <IconButton icon={X} label="收起" onClick={() => setShowIssues(false)} />
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 86 }}>级别</th>
                  <th>问题与建议</th>
                  <th style={{ width: 110 }}>处理</th>
                </tr>
              </thead>
              <tbody>
                {[...otherErrors, ...issueWarnings].map((iss, idx) => {
                  const target = issueRoute(iss);
                  return (
                    <tr key={`${iss.code}-${iss.target}-${idx}`}>
                      <td><span className={`pill ${iss.level === 'error' ? 'danger' : 'warn'}`}>{iss.level === 'error' ? '待修复' : '提醒'}</span></td>
                      <td>
                        <div>{iss.message}</div>
                        {iss.hint && <div className="muted" style={{ fontSize: 12 }}>{iss.hint}</div>}
                      </td>
                      <td>
                        <button className="btn btn-sm" onClick={() => onNavigate(target.route, target.sub)}>
                          前往处理 <ArrowRight size={13} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 连接总览表 + 核心控制栏 */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Activity size={16} />
            连接与服务
          </h3>
          <div className="row-wrap">
            {isRunning && runtime.status !== 'port_conflict' && (
              <button className="btn btn-sm" disabled={isTransitioning || Boolean(busyAction)} onClick={() => onTogglePause()}>
                {snap?.intake.paused ? <Play size={14} /> : <Pause size={14} />}
                {snap?.intake.paused ? '恢复接单' : '暂停接单'}
              </button>
            )}
            {runtime.status !== 'port_conflict' && (
              <button className="btn btn-sm" disabled={Boolean(busyAction)} onClick={onRefresh}>
                <RefreshCw size={14} /> 刷新
              </button>
            )}
          </div>
        </div>

        <div className="card-body" style={{ padding: 0 }}>
          {config.connections.length === 0 ? (
            <div className="empty-state">
              <div>还没有固定连接。点击右上角「新建连接」选择平台和本地助手。</div>
              <div className="row-wrap">
                <button className="btn btn-sm" onClick={() => onNavigate('settings', 'legacy')}>
                  只读预览旧版配置
                </button>
              </div>
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>平台机器人</th>
                  <th>本地助手</th>
                  <th>状态 / 最近收信</th>
                  <th>最近回复</th>
                  <th style={{ width: 150 }}>快捷操作</th>
                </tr>
              </thead>
              <tbody>
                {config.connections.map((conn) => {
                  const oa = conn.channelBindings[conn.primaryChannel];
                  const platformDisplayName = getPlatformRobotName(conn);
                  const localBotDisplay = resolveLocalBotDisplay(
                    discovered,
                    conn.localTarget.tool,
                    conn.localTarget.botId,
                    conn.localTarget.botMode,
                  );
                  const channel = snap?.channels.find(ch => ch.id === conn.primaryChannel);
                  const liveAgent = snap?.agents.find((a) => a.id === conn.id);
                  const stat = liveAgent?.stats || snap?.connectionStats?.[conn.id] || null;
                  return (
                    <tr key={conn.id}>
                      <td>
                        <strong className="entity" title={[conn.id, oa?.webhookPath].filter(Boolean).join(' · ')}>
                          <Bot size={17} />{platformDisplayName}
                        </strong>
                        <div className="meta muted" title={oa?.webhookPath}>
                          {PLATFORM_LABELS[conn.primaryChannel as PlatformId]}
                          {conn.name && conn.name !== platformDisplayName ? ` · 别名：${conn.name}` : ''}
                        </div>
                      </td>
                      <td>
                        <div title={localBotDisplay.id || undefined}>
                          <strong>{localBotDisplay.name}</strong>
                        </div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {localBotDisplay.toolLabel} · 关联 {conn.linkedGroups.length} 个群
                        </div>
                      </td>
                      <td>
                        <div className="row-wrap" style={{ gap: 5 }}>
                          {conn.draft ? (
                            <span className="pill warn">草稿</span>
                          ) : !conn.enabled ? (
                            <span className="pill">已停用</span>
                          ) : liveAgent?.paused ? (
                            <span className="pill warn">已暂停</span>
                          ) : isRunning && (!channel || !liveAgent || channel.authenticated === false || channel.status === 'error') ? (
                            <span className="pill warn">{runtime.pendingRestart ? '等待重启' : '尚未连接'}</span>
                          ) : isRunning ? (
                            <span className="pill ok">就绪</span>
                          ) : (
                            <span className="pill">{external ? '未接管' : '等待启动'}</span>
                          )}
                          {stat?.lastInboundAt && (
                            <span className="muted mono" style={{ fontSize: 11.5 }}>
                              收到 {formatTime(stat.lastInboundAt)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        {stat?.lastPushAt ? (
                          <span className={`pill ${stat.lastPushStatus === 'pushed' ? 'ok' : (stat.lastPushStatus === 'failed' ? 'danger' : 'warn')}`}>
                            {stat.lastPushStatus === 'pushed' ? '已回复' : (stat.lastPushStatus === 'failed' ? '失败' : '已跳过')} · {formatTime(stat.lastPushAt)}
                          </span>
                        ) : (
                          <span className="muted">尚无记录</span>
                        )}
                      </td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          <IconButton
                            icon={ShieldCheck}
                            label="测试连接"
                            onClick={() => {
                              const plat = (['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat'].includes(conn.primaryChannel)
                                ? conn.primaryChannel
                                : 'weaver-oa') as PlatformId;
                              const oaBinding = conn.channelBindings['weaver-oa'];
                              const bestIp = discovered?.networkInterfaces?.[0]?.address || '127.0.0.1';
                              const port = snap?.port ?? config.system.port;
                              const resolvedCallback = oaBinding?.webhookPath
                                ? resolveOaCallbackUrl({
                                    publicBaseUrl: config.system.publicBaseUrl,
                                    detectedTunnels: discovered?.publicTunnels,
                                    callbackIp: oaBinding.callbackIp,
                                    fallbackIp: bestIp,
                                    port,
                                    webhookPath: oaBinding.webhookPath,
                                  })
                                : null;
                              setTestTarget({
                                id: conn.id,
                                name: getPlatformRobotName(conn),
                                platform: plat,
                                localTool: conn.localTarget.tool,
                                localBot: conn.localTarget.botId,
                                webhookUrl: resolvedCallback?.url,
                                callbackSource: resolvedCallback?.source,
                                hasCallbackSecret: Boolean(oaBinding?.hasCallbackSecret),
                                oaSecurity: oaBinding?.security,
                                hasSignSecret: Boolean(oaBinding?.hasSignSecret),
                                hasWebhookToken: Boolean(oaBinding?.hasWebhookToken),
                              });
                            }}
                          />
                          <IconButton icon={Pencil} label={conn.draft ? '继续设置' : '编辑连接'} onClick={() => onOpenWizard(conn)} />
                          {isRunning && conn.enabled && !conn.draft && (
                            <IconButton
                              icon={liveAgent?.paused ? Play : Pause}
                              label={liveAgent?.paused ? '恢复连接' : '暂停连接'}
                              disabled={isTransitioning || Boolean(busyAction)}
                              disabledHint="正在执行服务操作"
                              onClick={() => onTogglePause(conn.id)}
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {opsFeedback && (
        <div className={`alert ${opsFeedback.kind}`} style={{ padding: '10px 12px' }}>
          <div className="row-between">
            <span>{opsFeedback.text}</span>
            <IconButton compact icon={X} label="关闭提示" onClick={() => setOpsFeedback(null)} />
          </div>
        </div>
      )}

      <details className="advanced-ops">
        <summary>高级维护 · 服务地址、工作区与仓库锁</summary>
        <div className="row-wrap secondary service-info">
          <span className="mono">{snap?.host ?? config.system.host}:{snap?.port ?? config.system.port}</span>
          <span>平台：{config.system.channels.join('、') || '无'}</span>
          {snap && <span>PID {snap.pid} · {runtime.runtimeInfo?.version} · {snap.activeTasks.length} 个开发任务</span>}
          <span>最后同步 {formatTime(runtime.updatedAt)}</span>
        </div>
      {/* M2 安全运维面板：Worktree GC 预览回收 + 异常残留锁释放 */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <ShieldAlert size={16} />
            工作区与锁安全运维
          </h3>
          <div className="row-wrap">
            <button
              className="btn btn-sm"
              disabled={!isRunning || gcLoading}
              onClick={() => void handleGcPreview()}
            >
              <Trash2 size={13} />
              {gcLoading ? '扫描中...' : '扫描可回收 Worktree'}
            </button>
            <button className="btn btn-sm" onClick={() => onOpenKnownPath('logs')}>
              <FolderOpen size={13} /> 打开日志目录
            </button>
          </div>
        </div>
        <div className="card-body stack-sm">
          {/* 持有中的仓库锁 */}
          <div className="stack-sm">
            <div className="row-between">
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                <Lock size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
                当前持有中的仓库锁 · {snap?.locks?.length ?? 0}
              </div>
              <span className="muted" style={{ fontSize: 12 }}>仅在 Agent 异常中断导致长期卡锁时人工释放</span>
            </div>
            {!snap || snap.locks.length === 0 ? (
              <div className="muted" style={{ fontSize: 12.5 }}>
                {isRunning ? '当前没有活跃仓库锁。' : '核心未运行时不持有内存锁。'}
              </div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>锁名称</th>
                    <th>持有人任务</th>
                    <th>已持有时长</th>
                    <th style={{ width: 110 }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.locks.map((lk) => (
                    <tr key={lk.name}>
                      <td className="mono">{lk.name}</td>
                      <td className="mono">{lk.owner}</td>
                      <td className="mono muted">{formatDuration(lk.acquiredAt)}</td>
                      <td>
                        <IconButton icon={LockOpen} label="强制释放仓库锁" danger onClick={() => setConfirmLock({ name: lk.name, owner: lk.owner })} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* Worktree GC 预览结果 */}
          {gcPreview && gcPreview.ok && (
            <div className="card" style={{ background: 'var(--bg-subtle)' }}>
              <div className="card-header" style={{ background: 'transparent' }}>
                <span className="card-title" style={{ fontSize: 13 }}>
                  Worktree 安全回收预览 · 扫描 {gcPreview.scannedRepos ?? 0} 个仓库
                </span>
                {gcCleanableCount > 0 && gcPreview.dryRun && (
                  <button className="btn btn-danger btn-sm" onClick={() => setConfirmGcOpen(true)}>
                    确认回收 {gcCleanableCount} 项
                  </button>
                )}
              </div>
              <div className="card-body stack-sm" style={{ fontSize: 12.5 }}>
                <div className="row-wrap">
                  <span className="pill info">可安全清理目录：{gcPreview.removed?.length ?? 0}</span>
                  <span className="pill">幽灵记录：{gcPreview.pruned?.length ?? 0}</span>
                  <span className="pill warn">受保护跳过：{gcPreview.skipped?.length ?? 0}</span>
                  <span className="pill">保留活跃/近期目录：{gcPreview.kept?.length ?? 0}</span>
                </div>
                {(gcPreview.removed?.length || 0) > 0 && (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {gcPreview.removed!.map((item, idx) => (
                      <li key={idx} className="mono">[{item.repo}] {item.path} ({item.branch || '-'}, {item.reason})</li>
                    ))}
                  </ul>
                )}
                {gcCleanableCount === 0 && (
                  <div className="muted">当前没有需要清理的闲置安全 Worktree 目录。</div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      </details>

      {/* 最近事件诊断轨迹（支持按异常/连接筛选、点开看完整阶段时间线与一键排查跳转） + 脱敏日志 */}
      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              <Clock size={15} /> 最近消息 · 点击查看详情
            </h3>
            <div className="row" style={{ gap: 6 }}>
              <SegmentedControl
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'problems', label: '仅异常' },
                ]}
                value={traceFilter}
                onChange={setTraceFilter}
              />
              {config.connections.length > 0 && (
                <select
                  value={traceAgentFilter}
                  onChange={(e) => setTraceAgentFilter(e.target.value)}
                  className="select-compact"
                >
                  <option value="all">全部连接</option>
                  {config.connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </div>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            {!snap || filteredTraces.length === 0 ? (
              <div className="empty-state" style={{ padding: '24px 16px' }}>
                <div className="muted">
                  {isRunning
                    ? (traceFilter === 'problems' ? '当前没有异常或拦截记录。' : '还没有收到消息。收到后，点击记录可查看处理详情。')
                    : '桌面端启动服务后，将显示消息处理进度。'}
                </div>
              </div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 72 }}>时间</th>
                    <th style={{ width: 92 }}>最终阶段</th>
                    <th>摘要</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTraces.slice(0, 12).map((tr) => (
                    <tr
                      key={tr.traceId}
                      tabIndex={0}
                      role="button"
                      className={`trace-row-clickable ${selectedTrace?.traceId === tr.traceId ? 'trace-row-selected' : ''}`}
                      aria-label={`查看诊断轨迹：${tr.latestSummary}`}
                      onClick={() => setSelectedTrace(tr)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedTrace(tr);
                        }
                      }}
                    >
                      <td className="mono muted">{formatTime(tr.updatedAt)}</td>
                      <td>
                        <span className={`pill ${tr.level === 'warning' ? 'warn' : tr.level === 'error' ? 'danger' : 'info'}`}>
                          {STAGE_LABELS[tr.latestStage] || tr.latestStage}
                        </span>
                      </td>
                      <td>
                        <div>{tr.latestSummary}</div>
                        <div className="muted mono" style={{ fontSize: 11 }}>
                          {tr.agentId || tr.channel || 'system'}{tr.chatId ? ` · 群 ${tr.chatId}` : ''} · {tr.steps.length} 步
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              <Terminal size={15} /> 服务日志
            </h3>
            <div className="row" style={{ gap: 5 }}>
              <button
                type="button"
                className="btn btn-sm"
                title="导出不含密钥和聊天正文的脱敏诊断 ZIP"
                onClick={async () => {
                  setOpsFeedback(null);
                  try {
                    const res = await window.chatDevDesktop.exportDiagnostics();
                    if (!res.ok) {
                      setOpsFeedback({ kind: 'danger', text: res.error || '导出诊断包失败' });
                    } else if (!res.canceled) {
                      setOpsFeedback({ kind: 'ok', text: `已导出脱敏诊断包：${res.filePath}` });
                    }
                  } catch (e) {
                    setOpsFeedback({ kind: 'danger', text: e instanceof Error ? e.message : String(e) });
                  }
                }}
              >
                <ArrowDownToLine size={13} /> 导出诊断包
              </button>
              {runtime.recentLogs.length > 0 && (
                <>
                  <CopyButton
                    text={visibleLogs.map((l) => `[${formatTime(l.at)}] ${l.text}`).join('\n')}
                    label="复制日志"
                    iconOnly
                  />
                  <IconButton
                    icon={ArrowDownToLine}
                    label="滚动到底部"
                    disabled={visibleLogs.length === 0}
                    onClick={() => {
                      if (logListRef.current) logListRef.current.scrollTop = logListRef.current.scrollHeight;
                    }}
                  />
                  <IconButton
                    icon={Eraser}
                    label="清空视图"
                    disabled={visibleLogs.length === 0}
                    onClick={() => {
                      const last = runtime.recentLogs[runtime.recentLogs.length - 1];
                      if (last) setClearedLogMarker({ at: last.at, text: last.text });
                    }}
                  />
                </>
              )}
            </div>
          </div>
          <div className="card-body">
            {runtime.recentLogs.length === 0 ? (
              external ? (
                <div className="stack-sm" style={{ padding: '12px 0' }}>
                  <div className="muted">当前端口由外部服务运行，控制台输出未由桌面端接管。</div>
                  <div>
                    <button className="btn btn-sm" onClick={() => onOpenKnownPath('logs')}>
                      <FolderOpen size={13} /> 打开日志目录
                    </button>
                  </div>
                </div>
              ) : (
                <div className="muted" style={{ padding: '12px 0' }}>暂无进程输出。</div>
              )
            ) : visibleLogs.length === 0 ? (
              <div className="row-between" style={{ padding: '12px 0' }}>
                <span className="muted">已清空当前日志视图，磁盘日志不受影响，新输出到达后自动显示。</span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setClearedLogMarker(null)}>
                  恢复显示
                </button>
              </div>
            ) : (
              <div ref={logListRef} className="log-list">
                {visibleLogs.map((l, idx) => (
                  <div
                    key={`${l.at}-${idx}`}
                    className={l.stream === 'stderr' ? 'log-stderr' : l.stream === 'system' ? 'log-system' : ''}
                  >
                    <span style={{ opacity: 0.55 }}>[{formatTime(l.at)}]</span> {l.text}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Worktree GC 二次确认弹窗 */}
      {confirmGcOpen && gcPreview && (
        <div className="modal-backdrop">
          <div className="modal-panel" role="dialog" aria-modal="true" aria-label="二次确认：安全回收闲置 Worktree">
            <div className="card-header">
              <h3 className="card-title">二次确认：安全回收闲置 Worktree</h3>
            </div>
            <div className="modal-body stack-sm">
              <div>
                即将清理 <strong>{gcPreview.removed?.length ?? 0}</strong> 个满足「工作区干净 + 已推送远端」条件的闲置目录，并清除 <strong>{gcPreview.pruned?.length ?? 0}</strong> 条幽灵记录。
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                所有 Git 分支、主仓库以及存在未提交/未推送改动的目录都会完整保留，绝不强删脏目录。
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={gcLoading} onClick={() => setConfirmGcOpen(false)}>取消</button>
              <button className="btn btn-danger" disabled={gcLoading} onClick={() => void handleGcApply()}>
                {gcLoading ? '正在清理...' : '确认执行安全清理'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 释放残留锁二次确认弹窗 */}
      {confirmLock && (
        <div className="modal-backdrop">
          <div className="modal-panel" role="dialog" aria-modal="true" aria-label="二次确认：强制释放残留锁">
            <div className="card-header">
              <h3 className="card-title">二次确认：强制释放残留锁</h3>
            </div>
            <div className="modal-body stack-sm">
              <div>
                确定要释放锁 <span className="mono"><strong>{confirmLock.name}</strong></span> · 原持有人 <span className="mono">{confirmLock.owner}</span> 吗？
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                请先确认对应任务已不再执行 Git 操作，避免并发合入冲突。
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setConfirmLock(null)}>取消</button>
              <button className="btn btn-danger" onClick={() => void handleConfirmReleaseLock()}>
                确认释放锁
              </button>
            </div>
          </div>
        </div>
      )}

      {/* M3 事件阶段诊断右侧滑出检视抽屉（接收→绑定匹配→群权限→排队→调用→后台等待→回推） */}
      {selectedTrace && (
        <div className="drawer-backdrop" onClick={() => setSelectedTrace(null)}>
          <div
            ref={traceDrawerRef}
            className="trace-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="事件处理诊断轨迹"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drawer-head">
              <div className="drawer-title-group">
                <span className="mono" style={{ fontWeight: 650 }}>{selectedTrace.traceId}</span>
                <span className={`pill ${selectedTrace.level === 'warning' ? 'warn' : selectedTrace.level === 'error' ? 'danger' : 'signal'}`}>
                  {STAGE_LABELS[selectedTrace.latestStage] || selectedTrace.latestStage}
                </span>
              </div>
              <IconButton icon={X} label="关闭" onClick={() => setSelectedTrace(null)} />
            </div>

            <div className="drawer-body">
              <div>
                <div style={{ fontSize: 14, fontWeight: 650, color: 'var(--text-primary)', lineHeight: 1.5 }}>
                  {selectedTrace.latestSummary}
                </div>
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  更新于 {formatTime(selectedTrace.updatedAt)} · 共 {selectedTrace.steps.length} 个阶段
                </div>
              </div>

              <div className="drawer-kv-grid">
                <div className="drawer-kv-item">
                  <label>聊天平台</label>
                  <div>{PLATFORM_LABELS[selectedTrace.channel as PlatformId] || selectedTrace.channel || '—'}</div>
                </div>
                <div className="drawer-kv-item">
                  <label>连接 / 助手</label>
                  <div className="mono">{selectedTrace.agentId || '默认'}</div>
                </div>
                <div className="drawer-kv-item">
                  <label>来源群</label>
                  <div className="mono">{selectedTrace.chatId || '—'}</div>
                </div>
                <div className="drawer-kv-item">
                  <label>当前状态</label>
                  <div>{STAGE_LABELS[selectedTrace.latestStage] || selectedTrace.latestStage}</div>
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 12 }}>
                  处理阶段时间线
                </div>
                <div className="trace-timeline">
                  {selectedTrace.steps.map((st, idx) => {
                    const isLast = idx === selectedTrace.steps.length - 1;
                    const nodeTone = st.level === 'warning'
                      ? 'warn'
                      : st.level === 'error'
                        ? 'danger'
                        : (isLast ? 'signal' : 'ok');
                    return (
                      <div key={`${st.ts}-${idx}`} className="trace-step">
                        <span className={`trace-node ${nodeTone}`} />
                        <div className="trace-step-head">
                          <span className="trace-step-stage">{STAGE_LABELS[st.stage] || st.stage}</span>
                          <span className="trace-step-time">{formatTime(st.ts)}</span>
                        </div>
                        <div className="trace-step-desc">{st.summary}</div>
                        {st.reason && <div className="trace-step-reason">原因码：{st.reason}</div>}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="drawer-foot">
              <CopyButton text={selectedTrace.traceId} label="复制追踪 ID" />
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn btn-sm" onClick={() => setSelectedTrace(null)}>关闭</button>
                {selectedTrace.actionHint && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => navigateActionHint(selectedTrace.actionHint)}>
                    前往排查 <ArrowRight size={13} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <ConnectionTestModal
        open={Boolean(testTarget)}
        target={testTarget}
        config={config}
        runtime={runtime}
        discovered={discovered}
        onClose={() => setTestTarget(null)}
      />
    </div>
  );
}
