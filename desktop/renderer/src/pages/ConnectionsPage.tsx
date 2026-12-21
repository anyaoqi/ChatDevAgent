import {
  findLocalBotBindings,
  getPlatformRobotName,
  resolveLocalBotDisplay,
  resolveOaCallbackUrl,
  toolNames,
  PLATFORM_LABELS,
  type PlatformId,
} from '../platforms';
import { useState } from 'react';
import {
  AlertCircle,
  Bot,
  ArrowLeftRight,
  Copy,
  Pencil,
  Plus,
  RefreshCw,
  Repeat,
  Save,
  ShieldCheck,
  Sliders,
  Trash2,
  Unlink,
} from 'lucide-react';
import type {
  BackupManifest,
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredToolsResult,
  SupervisorState,
} from '../types/desktop';
import {
  ActionMenu,
  ChipToggle,
  Modal,
  OptionCard,
  SegmentedControl,
  ToggleSwitch,
} from '../components/Controls';
import { ConnectionTestModal, type ConnectionTestTarget } from '../components/ConnectionTestModal';

interface ConnectionsPageProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  onRefreshDiscover: () => Promise<void>;
  onOpenWizard: (conn?: ConnectionView | null) => void;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}

export function ConnectionsPage({
  config,
  runtime,
  discovered,
  onRefreshDiscover,
  onOpenWizard,
  onConfigUpdated,
}: ConnectionsPageProps) {
  const [confirmDelete, setConfirmDelete] = useState<ConnectionView | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<ConnectionView | null>(null);
  const [unbindAlsoDelete, setUnbindAlsoDelete] = useState(false);
  const [unbindBusy, setUnbindBusy] = useState(false);
  const [unbindError, setUnbindError] = useState('');
  const [testTarget, setTestTarget] = useState<ConnectionTestTarget | null>(null);

  // 高级设置 · 并发、项目文件、群回复与 Mira 调用方式
  const [policyTarget, setPolicyTarget] = useState<ConnectionView | null>(null);
  const [policyName, setPolicyName] = useState('');
  const [policyMaxConcurrent, setPolicyMaxConcurrent] = useState<'1' | '2' | '3'>('1');
  const [policyContextRepos, setPolicyContextRepos] = useState(false);
  const [policyContextWorktree, setPolicyContextWorktree] = useState(false);
  const [policyRequirePublicTag, setPolicyRequirePublicTag] = useState(false);
  const [policyMiraMode, setPolicyMiraMode] = useState<'chat' | 'session'>('chat');
  const [policySaving, setPolicySaving] = useState(false);
  const [policyError, setPolicyError] = useState('');

  // 安全换绑状态
  const [rebindTarget, setRebindTarget] = useState<ConnectionView | null>(null);
  const [rebindTool, setRebindTool] = useState<'mira' | 'openbot'>('mira');
  const [rebindBot, setRebindBot] = useState('');
  const [rebindMiraMode, setRebindMiraMode] = useState<'chat' | 'session'>('chat');
  const [rebindRoom, setRebindRoom] = useState('');
  const [rebindAs, setRebindAs] = useState('');
  const [manualBotInput, setManualBotInput] = useState(false);
  const [rebindBusy, setRebindBusy] = useState(false);
  const [rebindError, setRebindError] = useState('');

  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'danger'; text: string } | null>(null);
  const bestIp = discovered?.networkInterfaces?.[0]?.address || '127.0.0.1';
  const port = runtime.snapshot?.port ?? config.system.port;

  function openPolicyModal(conn: ConnectionView) {
    setFeedback(null);
    setPolicyError('');
    setPolicyTarget(conn);
    setPolicyName(conn.name || conn.id);
    setPolicyMaxConcurrent(
      conn.maxConcurrent === 2 ? '2' : (conn.maxConcurrent === 3 ? '3' : '1'),
    );
    setPolicyContextRepos(conn.context.repos);
    setPolicyContextWorktree(conn.context.worktree);
    setPolicyRequirePublicTag(conn.reply.requirePublicTag);
    setPolicyMiraMode(conn.localTarget.botMode === 'session' ? 'session' : 'chat');
  }

  async function handleSavePolicy() {
    if (!policyTarget) return;
    setPolicySaving(true);
    setFeedback(null);
    setPolicyError('');
    try {
      const plat = (['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat'].includes(policyTarget.primaryChannel)
        ? policyTarget.primaryChannel
        : 'weaver-oa') as PlatformId;
      const binding = policyTarget.channelBindings[plat];
      const nextName = policyName.trim() || policyTarget.id;
      const res = await window.chatDevDesktop.upsertConnection({
        connection: {
          id: policyTarget.id,
          name: nextName,
          platform: plat,
          sourceType: policyTarget.sourceType,
          uid: binding?.uid || '',
          // 策略弹窗仅编辑连接展示名与执行策略，不能覆盖线上平台机器人原名
          robotName: binding?.name || undefined,
          callbackIp: plat === 'weaver-oa' ? binding?.callbackIp : undefined,
          webhookPath: plat === 'weaver-oa' ? binding?.webhookPath : undefined,
          localTool: policyTarget.localTarget.tool,
          localBot: policyTarget.localTarget.botId,
          miraMode: policyTarget.localTarget.tool === 'mira' ? policyMiraMode : undefined,
          maxConcurrent: Number(policyMaxConcurrent),
          contextRepos: policyContextRepos,
          contextWorktree: policyContextWorktree,
          requirePublicTag: policyRequirePublicTag,
          extensions: policyTarget.extensions,
          draft: Boolean(policyTarget.draft),
          enabled: policyTarget.enabled,
        },
        expectedMtimeMs: config.files.agents.mtimeMs,
        reason: `connection-policy:${policyTarget.id}`,
      });
      if (!res.ok) {
        setPolicyError(res.error || '保存高级策略失败');
        return;
      }
      setPolicyTarget(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({ kind: 'ok', text: `已保存「${nextName}」的并发、项目文件与群回复策略，原配置已自动备份。` });
    } catch (e) {
      setPolicyError(`保存高级策略失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setPolicySaving(false);
    }
  }

  function openTestModal(conn: ConnectionView) {
    const plat = (['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat'].includes(conn.primaryChannel)
      ? conn.primaryChannel
      : 'weaver-oa') as PlatformId;
    const oa = conn.channelBindings['weaver-oa'];
    const resolvedCallback = oa?.webhookPath
      ? resolveOaCallbackUrl({
          publicBaseUrl: config.system.publicBaseUrl,
          detectedTunnels: discovered?.publicTunnels,
          callbackIp: oa.callbackIp,
          fallbackIp: bestIp,
          port,
          webhookPath: oa.webhookPath,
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
      hasCallbackSecret: Boolean(oa?.hasCallbackSecret),
      oaSecurity: oa?.security,
      hasSignSecret: Boolean(oa?.hasSignSecret),
      hasWebhookToken: Boolean(oa?.hasWebhookToken),
    });
  }

  async function handleToggle(conn: ConnectionView, nextEnabled: boolean) {
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.toggleConnectionEnabled({
        id: conn.id,
        enabled: nextEnabled,
        draft: false,
        expectedMtimeMs: config.files.agents.mtimeMs,
      });
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '切换失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
    } catch (e) {
      setFeedback({ kind: 'danger', text: `切换连接状态异常：${e instanceof Error ? e.message : String(e)}` });
    }
  }

  async function handleConfirmDelete() {
    if (!confirmDelete) return;
    const target = confirmDelete;
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.deleteConnection({
        id: target.id,
        expectedMtimeMs: config.files.agents.mtimeMs,
      });
      setConfirmDelete(null);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '移除失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      void onRefreshDiscover();
      setFeedback({ kind: 'ok', text: `已从本机移除连接登记 ${target.id}，原配置已自动备份。` });
    } catch (e) {
      setConfirmDelete(null);
      setFeedback({ kind: 'danger', text: `移除连接异常：${e instanceof Error ? e.message : String(e)}` });
    }
  }

  function openUnbindModal(conn: ConnectionView) {
    setFeedback(null);
    setUnbindError('');
    setUnbindAlsoDelete(false);
    setUnbindTarget(conn);
  }

  async function handleConfirmUnbind() {
    if (!unbindTarget) return;
    const target = unbindTarget;
    setUnbindBusy(true);
    setUnbindError('');
    setFeedback(null);
    try {
      const res = unbindAlsoDelete
        ? await window.chatDevDesktop.deleteConnection({
            id: target.id,
            expectedMtimeMs: config.files.agents.mtimeMs,
          })
        : await window.chatDevDesktop.unbindConnection({
            id: target.id,
            expectedMtimeMs: config.files.agents.mtimeMs,
          });
      if (!res.ok) {
        setUnbindError(res.error || '断开连接失败');
        return;
      }
      setUnbindTarget(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      void onRefreshDiscover();
      const localDisplay = resolveLocalBotDisplay(discovered, target.localTarget.tool, target.localTarget.botId);
      setFeedback({
        kind: 'ok',
        text: unbindAlsoDelete
          ? `已断开并移除连接「${getPlatformRobotName(target)}」，本地助手「${localDisplay.name}」已释放为空闲可选。`
          : `已断开「${getPlatformRobotName(target)}」与本地助手「${localDisplay.name}」的关联，该助手现已空闲可重新绑定。`,
      });
    } catch (e) {
      setUnbindError(`断开连接异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setUnbindBusy(false);
    }
  }

  function openRebindModal(conn: ConnectionView) {
    setFeedback(null);
    setRebindError('');
    setRebindTarget(conn);
    const tool = conn.localTarget.tool === 'openbot'
      ? 'openbot'
      : (conn.localTarget.tool === 'mira' ? 'mira' : (config.system.agentBackend === 'openbot' ? 'openbot' : 'mira'));
    setRebindTool(tool);
    setRebindBot(conn.localTarget.tool === tool ? conn.localTarget.botId : '');
    setRebindMiraMode(conn.localTarget.botMode === 'session' ? 'session' : 'chat');
    setRebindRoom('');
    setRebindAs('');
    setManualBotInput(false);
    void onRefreshDiscover();
  }

  async function handleConfirmRebind() {
    if (!rebindTarget || !rebindBot.trim()) return;
    setRebindBusy(true);
    setFeedback(null);
    setRebindError('');
    try {
      const res = await window.chatDevDesktop.rebindConnection({
        id: rebindTarget.id,
        localTool: rebindTool,
        localBot: rebindBot.trim(),
        miraMode: rebindMiraMode,
        miraChatRoom: rebindRoom.trim() || undefined,
        miraChatAs: rebindAs.trim() || undefined,
        expectedMtimeMs: config.files.agents.mtimeMs,
      });
      if (!res.ok) {
        setRebindError(res.error || '安全换绑失败，已保留原绑定');
        return;
      }
      setRebindTarget(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({
        kind: 'ok',
        text: `安全换绑成功：${rebindTarget.name} 现已固定绑定至 ${rebindTool} / ${rebindBot.trim()}，已清理 ${res.result?.clearedSessions ?? 0} 条旧会话并自动备份原配置。`,
      });
    } catch (e) {
      setRebindError(`安全换绑异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRebindBusy(false);
    }
  }

  const rebindToolInfo = discovered?.tools?.[rebindTool] || null;
  const rebindActiveJobs = rebindTarget && runtime.snapshot
    ? runtime.snapshot.queue.running.filter((j) => j.agentId === rebindTarget.id).length
      + runtime.snapshot.queue.pending.filter((j) => j.agentId === rebindTarget.id).length
    : 0;

  return (
    <div className="stack">
      <div className="row-between">
        <span className="secondary">
          已启用 {config.connections.filter((c) => c.enabled && !c.draft).length} 条 · 点击「功能」标签可调整并发、项目文件与群回复策略
        </span>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenWizard(null)}>
          <Plus size={14} /> 新建连接
        </button>
      </div>

      {feedback && <div className={`alert ${feedback.kind}`}>{feedback.text}</div>}

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <ArrowLeftRight size={15} /> 机器人连接 · {config.connections.length}
          </h3>
        </div>
        <div className="card-body" style={{ padding: 0 }}>
          {config.connections.length === 0 ? (
            <div className="empty-state">
              <div>还没有连接。点击右上角「新建连接」开始设置。</div>
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 68 }}>启用</th>
                  <th>平台机器人</th>
                  <th>本地助手</th>
                  <th>功能与策略</th>
                  <th style={{ width: 80 }}>关联群</th>
                  <th style={{ width: 218 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {config.connections.map((c) => {
                  const oa = config.system.channels.includes('weaver-oa') ? c.channelBindings['weaver-oa'] : undefined;
                  const platformDisplayName = getPlatformRobotName(c);
                  const localBotDisplay = resolveLocalBotDisplay(
                    discovered,
                    c.localTarget.tool,
                    c.localTarget.botId,
                    c.localTarget.botMode,
                  );
                  const fullUrl = oa?.webhookPath
                    ? resolveOaCallbackUrl({
                        publicBaseUrl: config.system.publicBaseUrl,
                        detectedTunnels: discovered?.publicTunnels,
                        callbackIp: oa.callbackIp,
                        fallbackIp: bestIp,
                        port,
                        webhookPath: oa.webhookPath,
                      }).url
                    : '';
                  return (
                    <tr key={c.id}>
                      <td>
                        {c.draft ? (
                          <span className="pill warn">待完成</span>
                        ) : (
                          <ToggleSwitch
                            checked={c.enabled}
                            ariaLabel={`切换连接 ${c.name}`}
                            onChange={(next) => void handleToggle(c, next)}
                          />
                        )}
                      </td>
                      <td>
                        <strong className="entity" title={[c.id, oa?.webhookPath].filter(Boolean).join(' · ')}>
                          <Bot size={17} /> {platformDisplayName}
                        </strong>
                        <div className="muted meta">
                          {PLATFORM_LABELS[c.primaryChannel as PlatformId]}
                          {c.name && c.name !== platformDisplayName ? ` · 别名：${c.name}` : ''}
                        </div>
                      </td>
                      <td>
                        <div title={localBotDisplay.id || undefined}>
                          <strong>{localBotDisplay.name}</strong>
                        </div>
                        <div className="muted meta">
                          {localBotDisplay.toolLabel}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="policy-trigger"
                          onClick={() => openPolicyModal(c)}
                          title="点击调整并发、项目文件与群回复策略"
                        >
                          <div className="row-wrap" style={{ gap: 5 }}>
                            {c.context.repos && <span className="pill info">仓库</span>}
                            {c.context.worktree && <span className="pill signal">独立工作区</span>}
                            {c.reply.requirePublicTag && <span className="pill">仅群回复</span>}
                            <span className="pill">
                              同时 {c.maxConcurrent ?? (['mira', 'openbot'].includes(c.localTarget.tool) ? 1 : config.system.agentMaxConcurrent)} 条
                            </span>
                          </div>
                        </button>
                      </td>
                      <td>
                        <div>{c.linkedGroups.length} 个群</div>
                        {c.issues.length > 0 && (
                          <div className="row" style={{ gap: 4, color: 'var(--warn)', fontSize: 12, marginTop: 3 }}>
                            <AlertCircle size={12} style={{ flexShrink: 0 }} />
                            <span>{c.issues[0]}</span>
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={c.draft || !c.enabled}
                            title={
                              c.draft
                                ? '请先完成配置并启用后再测试连接'
                                : (!c.enabled ? '请先启用该连接后再测试连接' : '测试连接')
                            }
                            onClick={() => openTestModal(c)}
                          >
                            <ShieldCheck size={13} /> 测试连接
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => onOpenWizard(c)}>
                            <Pencil size={13} /> {c.draft ? '继续' : '编辑'}
                          </button>
                          <ActionMenu
                            label="更多操作"
                            items={[
                              {
                                id: 'policy',
                                label: '策略与高级设置',
                                icon: Sliders,
                                onClick: () => openPolicyModal(c),
                              },
                              ...(!c.draft ? [{
                                id: 'rebind',
                                label: '安全换绑助手',
                                icon: Repeat,
                                onClick: () => openRebindModal(c),
                              }] : []),
                              ...(c.localTarget.botId ? [{
                                id: 'unbind',
                                label: '断开连接（解除关联）',
                                icon: Unlink,
                                onClick: () => openUnbindModal(c),
                              }] : []),
                              ...(fullUrl ? [{
                                id: 'copy',
                                label: '复制回调地址',
                                icon: Copy,
                                onClick: () => {
                                  void navigator.clipboard.writeText(fullUrl).then(() => {
                                    setFeedback({ kind: 'ok', text: `已复制 ${c.name} 的回调地址。` });
                                  }).catch(() => {});
                                },
                              }] : []),
                              {
                                id: 'delete',
                                label: '删除连接',
                                icon: Trash2,
                                danger: true,
                                onClick: () => setConfirmDelete(c),
                              },
                            ]}
                          />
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

      {/* 独立测试连接弹窗 */}
      <ConnectionTestModal
        open={Boolean(testTarget)}
        target={testTarget}
        config={config}
        runtime={runtime}
        discovered={discovered}
        onClose={() => setTestTarget(null)}
      />

      {/* 策略与高级设置弹窗（原向导中的高级设置归位于此） */}
      <Modal
        open={Boolean(policyTarget)}
        onClose={() => setPolicyTarget(null)}
        closeDisabled={policySaving}
        title={
          <>
            <Sliders size={16} /> 策略与高级设置：{policyTarget?.name}
          </>
        }
      >
        {policyTarget && (
          <>
            <div className="modal-body stack">
              {policyError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {policyError}
                </div>
              )}
              <div className="field">
                <label>连接展示名称</label>
                <input
                  value={policyName}
                  onChange={(e) => setPolicyName(e.target.value)}
                  placeholder={policyTarget.id}
                />
              </div>

              <div className="row-between">
                <div>
                  <div style={{ fontWeight: 600 }}>同时处理的消息数</div>
                  <div className="muted" style={{ fontSize: 12 }}>建议一次处理一条，避免不同对话互相干扰。</div>
                </div>
                <SegmentedControl
                  options={[
                    { value: '1', label: '1 · 串行' },
                    { value: '2', label: '2 · 并发' },
                    { value: '3', label: '3 · 并发' },
                  ]}
                  value={policyMaxConcurrent}
                  onChange={setPolicyMaxConcurrent}
                />
              </div>

              <div className="stack-sm">
                <div style={{ fontWeight: 600, fontSize: 13 }}>项目文件与群回复策略</div>
                <div className="row-wrap">
                  <ChipToggle
                    selected={policyContextRepos}
                    label="注入关联项目本地仓库路径"
                    onClick={() => setPolicyContextRepos((v) => !v)}
                  />
                  <ChipToggle
                    selected={policyContextWorktree}
                    label="启用托管 Worktree 上下文"
                    onClick={() => setPolicyContextWorktree((v) => !v)}
                  />
                  <ChipToggle
                    selected={policyRequirePublicTag}
                    label="仅外发【群回复】标签内容"
                    onClick={() => setPolicyRequirePublicTag((v) => !v)}
                  />
                </div>
              </div>

              {policyTarget.localTarget.tool === 'mira' && (
                <div className="row-between">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>Mira 调用方式</div>
                    <div className="muted" style={{ fontSize: 12 }}>推荐使用助手聊天窗口模式，所有对话在 Mira 客户端实时可见。</div>
                  </div>
                  <SegmentedControl
                    options={[
                      { value: 'chat', label: '助手聊天窗口' },
                      { value: 'session', label: '工作台独立会话' },
                    ]}
                    value={policyMiraMode}
                    onChange={setPolicyMiraMode}
                  />
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" disabled={policySaving} onClick={() => setPolicyTarget(null)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={policySaving}
                onClick={() => void handleSavePolicy()}
              >
                <Save size={14} /> {policySaving ? '保存中...' : '保存策略'}
              </button>
            </div>
          </>
        )}
      </Modal>

      {/* M3 安全换绑弹窗（预览受影响群 + 自动暂停接单 + 清空旧会话 + 备份落盘） */}
      <Modal
        open={Boolean(rebindTarget)}
        onClose={() => setRebindTarget(null)}
        closeDisabled={rebindBusy}
        panelClassName="wide"
        title={
          <>
            <Repeat size={16} /> 安全换绑本地助手：{rebindTarget ? getPlatformRobotName(rebindTarget) : ''}
          </>
        }
      >
        {rebindTarget && (
          <>
            <div className="modal-body stack">
              {rebindError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {rebindError}
                </div>
              )}
              <div className="binding-banner">
                <div>
                  当前绑定：<strong>{getPlatformRobotName(rebindTarget)}</strong> ⇄{' '}
                  {(() => {
                    const lb = resolveLocalBotDisplay(discovered, rebindTarget.localTarget.tool, rebindTarget.localTarget.botId);
                    return (
                      <span title={lb.id || undefined}>
                        {toolNames[rebindTarget.localTarget.tool] || rebindTarget.localTarget.tool} / <strong>{lb.name}</strong>
                      </span>
                    );
                  })()}
                </div>
                <span className="pill ink">影响 {rebindTarget.linkedGroups.length} 个群</span>
              </div>

              <div className="alert info" style={{ padding: '10px 12px' }}>
                <div className="alert-title"><ShieldCheck size={15} /> 换绑影响范围与安全保障</div>
                <div>
                  受影响群：{rebindTarget.linkedGroups.length > 0 ? rebindTarget.linkedGroups.map((g) => g.name).join('、') : '暂未绑定特定群，按全局生效'}。
                  {rebindActiveJobs > 0 && ` 当前该连接有 ${rebindActiveJobs} 条运行/排队任务，旧请求将按原快照完成。`}
                  确认后将自动暂停本连接接单 → 清空旧助手会话 ID → 备份并原子切换 → 恢复接单。
                </div>
              </div>

              {(() => {
                const candidateTools = new Set<'mira' | 'openbot'>();
                if (config.system.agentBackend === 'openbot') candidateTools.add('openbot');
                else if (config.system.agentBackend === 'mira') candidateTools.add('mira');
                if (rebindTarget.localTarget.tool === 'mira' || rebindTarget.localTarget.tool === 'openbot') {
                  candidateTools.add(rebindTarget.localTarget.tool);
                }
                if (candidateTools.size === 0) candidateTools.add(rebindTool);
                const toolOptions = [...candidateTools].map((t) => ({
                  value: t,
                  label: toolNames[t] || t,
                }));
                return (
                  <div className="row-between">
                    <div className="row-wrap">
                      <strong>本地工具</strong>
                      {toolOptions.length > 1 ? (
                        <SegmentedControl
                          options={toolOptions}
                          value={rebindTool}
                          onChange={(nextTool) => {
                            setRebindTool(nextTool);
                            setRebindBot(rebindTarget.localTarget.tool === nextTool ? rebindTarget.localTarget.botId : '');
                            setRebindRoom('');
                            setRebindAs('');
                            setManualBotInput(false);
                          }}
                        />
                      ) : (
                        <span className="pill ink">{toolNames[rebindTool] || rebindTool}</span>
                      )}
                      <span className={rebindToolInfo?.running ? 'pill ok' : 'pill warn'}>
                        {rebindToolInfo?.running ? '运行中' : rebindToolInfo?.installed ? '未运行' : '未检测到'}
                      </span>
                    </div>
                    <div className="row">
                      {rebindTool === 'mira' && (
                        <SegmentedControl
                          options={[
                            { value: 'chat', label: '助手聊天窗口' },
                            { value: 'session', label: '工作台会话' },
                          ]}
                          value={rebindMiraMode}
                          onChange={setRebindMiraMode}
                        />
                      )}
                      <button className="btn btn-sm" onClick={() => void onRefreshDiscover()}>
                        <RefreshCw size={12} /> 刷新列表
                      </button>
                      <button className="btn btn-sm" onClick={() => setManualBotInput((v) => !v)}>
                        {manualBotInput ? '点选列表' : '手动填写'}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {!manualBotInput && rebindToolInfo && rebindToolInfo.bots.length > 0 ? (
                <div className="grid-2">
                  {rebindToolInfo.bots.map((bot) => {
                    const otherBounds = findLocalBotBindings(config.connections, rebindTool, bot.id, rebindTarget.id);
                    const isBoundByOther = otherBounds.length > 0;
                    return (
                      <OptionCard
                        key={bot.id}
                        selected={rebindBot === bot.id}
                        disabled={isBoundByOther}
                        title={bot.name}
                        badge={
                          isBoundByOther
                            ? <span className="pill warn">已被 {otherBounds.map((b) => getPlatformRobotName(b)).join('、')} 绑定</span>
                            : <span className="pill ok">空闲可选</span>
                        }
                        description={<span className="mono">ID: {bot.id}</span>}
                        onClick={() => {
                          setRebindBot(bot.id);
                          setRebindRoom(bot.roomId || '');
                          setRebindAs(bot.peerUid || '');
                        }}
                      />
                    );
                  })}
                </div>
              ) : (
                <div className="field">
                  <label>新目标本地助手标识</label>
                  <input value={rebindBot} onChange={(e) => setRebindBot(e.target.value)} placeholder={rebindTool === 'mira' ? 'dev-agent' : '开发Agent'} />
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={rebindBusy} onClick={() => setRebindTarget(null)}>取消</button>
              <button
                className="btn btn-primary"
                disabled={rebindBusy || !rebindBot.trim()}
                onClick={() => void handleConfirmRebind()}
              >
                <Repeat size={14} />
                {rebindBusy
                  ? '正在安全换绑...'
                  : `确认换绑到 ${toolNames[rebindTool] || rebindTool} / ${(rebindBot && resolveLocalBotDisplay(discovered, rebindTool, rebindBot).name) || '...'}`}
              </button>
            </div>
          </>
        )}
      </Modal>

      {/* 断开连接（解除平台机器人与本地助手关联）弹窗 */}
      <Modal
        open={Boolean(unbindTarget)}
        onClose={() => setUnbindTarget(null)}
        closeDisabled={unbindBusy}
        title={
          <>
            <Unlink size={16} /> 断开连接：{unbindTarget ? getPlatformRobotName(unbindTarget) : ''}
          </>
        }
      >
        {unbindTarget && (
          <>
            <div className="modal-body stack-sm">
              {unbindError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {unbindError}
                </div>
              )}
              <div>
                确定要断开 <strong>{getPlatformRobotName(unbindTarget)}</strong> 与本地助手{' '}
                <strong>
                  {resolveLocalBotDisplay(discovered, unbindTarget.localTarget.tool, unbindTarget.localTarget.botId).name}
                </strong>{' '}
                的关联吗？
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                断开后将立即释放该本地助手为空闲可选，并清空旧会话，方便你将其关联到新的平台机器人。
              </div>
              <label className="row" style={{ gap: 8, marginTop: 4, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={unbindAlsoDelete}
                  disabled={unbindBusy}
                  onChange={(e) => setUnbindAlsoDelete(e.target.checked)}
                />
                <span>同时从本机移除这条连接记录（不勾选则保留机器人回调与密钥为待关联草稿）</span>
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" disabled={unbindBusy} onClick={() => setUnbindTarget(null)}>取消</button>
              <button
                type="button"
                className={`btn ${unbindAlsoDelete ? 'btn-danger' : 'btn-primary'}`}
                disabled={unbindBusy}
                onClick={() => void handleConfirmUnbind()}
              >
                <Unlink size={14} />
                {unbindBusy ? '正在断开...' : (unbindAlsoDelete ? '断开并移除连接' : '确认断开关联')}
              </button>
            </div>
          </>
        )}
      </Modal>

      {/* 移除连接确认弹窗 */}
      <Modal
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        showCloseButton={false}
        title={`移除本地连接登记：${confirmDelete?.name || ''}`}
      >
        {confirmDelete && (
          <>
            <div className="modal-body stack-sm">
              <div>确定要从本机 <span className="mono">agents.json</span> 移除连接 <strong>{confirmDelete.id}</strong> 吗？</div>
              {confirmDelete.linkedGroups.length > 0 && (
                <div className="alert warn" style={{ padding: '10px 12px' }}>
                  当前有 {confirmDelete.linkedGroups.length} 个群引用该连接：{confirmDelete.linkedGroups.map((g) => g.name).join('、')}。
                </div>
              )}
              <div className="muted" style={{ fontSize: 12.5 }}>
                移除仅作用于本机配置并自动备份，绝不会删除平台机器人、本地助手或仓库。
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setConfirmDelete(null)}>取消</button>
              <button className="btn btn-danger" onClick={() => void handleConfirmDelete()}>确认移除</button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
