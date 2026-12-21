import { useRef, useState } from 'react';
import { Bot, Cpu, FileText, Link2, Plus, RefreshCw, Unlink, X } from 'lucide-react';
import type {
  BackupManifest,
  ConfigurationSnapshot,
  ConnectionView,
  DiscoveredToolsResult,
  SupervisorState,
} from '../types/desktop';
import { getPlatformRobotName } from '../platforms';
import { CopyButton, IconButton, Modal, useEscapeKey, useModalFocusTrap } from '../components/Controls';

export function AgentsPage({
  config,
  discovered,
  onRefreshDiscover,
  onCreateConnection,
  onConfigUpdated,
}: {
  config: ConfigurationSnapshot;
  discovered: DiscoveredToolsResult | null;
  onRefreshDiscover: () => Promise<void>;
  onCreateConnection: (botId: string) => void;
  onConfigUpdated?: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}) {
  const [loadingTools, setLoadingTools] = useState(false);
  const [viewingBot, setViewingBot] = useState<{
    toolName: string;
    name: string;
    id: string;
    description: string;
  } | null>(null);
  const [unbindModal, setUnbindModal] = useState<{
    botName: string;
    connections: ConnectionView[];
    selectedId: string;
  } | null>(null);
  const [unbindAlsoDelete, setUnbindAlsoDelete] = useState(false);
  const [unbindBusy, setUnbindBusy] = useState(false);
  const [unbindError, setUnbindError] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'danger'; text: string } | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  useEscapeKey(Boolean(viewingBot), () => setViewingBot(null));
  useModalFocusTrap(Boolean(viewingBot), drawerRef);

  const backend = config.system.agentBackend;
  const tools = discovered ? Object.values(discovered.tools).filter((tool) => tool.id === backend) : [];
  const linked = (id: string) => config.connections.filter((c) => c.localTarget.tool === backend && c.localTarget.botId === id);

  function openUnbindModal(botName: string, connections: ConnectionView[]) {
    if (!connections.length) return;
    setFeedback(null);
    setUnbindError('');
    setUnbindAlsoDelete(false);
    setUnbindModal({
      botName,
      connections,
      selectedId: connections[0].id,
    });
  }

  async function handleConfirmUnbind() {
    if (!unbindModal) return;
    const target = unbindModal.connections.find((c) => c.id === unbindModal.selectedId) || unbindModal.connections[0];
    if (!target) return;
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
      setUnbindModal(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated?.({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      void onRefreshDiscover();
      setFeedback({
        kind: 'ok',
        text: unbindAlsoDelete
          ? `已断开并移除连接「${getPlatformRobotName(target)}」，本地助手「${unbindModal.botName}」已释放，现在可直接绑定新机器人。`
          : `已断开「${getPlatformRobotName(target)}」与「${unbindModal.botName}」的关联，现在可直接点击「创建连接」绑定新机器人。`,
      });
    } catch (e) {
      setUnbindError(`断开连接异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setUnbindBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="row-between">
        <span className="secondary">
          修改岗位描述和技能请前往 {tools[0]?.name || backend}；未绑定的助手可直接点击「创建连接」，已绑定助手也可直接断开关联释放后重绑。
        </span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={loadingTools}
          onClick={async () => {
            setLoadingTools(true);
            try { await onRefreshDiscover(); } finally { setLoadingTools(false); }
          }}
        >
          <RefreshCw size={13} />
          {loadingTools ? '探测中...' : '重新查找'}
        </button>
      </div>

      {feedback && <div className={`alert ${feedback.kind}`}>{feedback.text}</div>}

      {!tools.length && <div className="card"><div className="empty-state">{discovered ? '当前工具不支持自动查找' : '正在查找助手…'}</div></div>}

      {tools.map((tool) => (
        <div className="stack" key={tool.id}>
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">
                <Cpu size={15} />
                {tool.name}
                <span className={`pill ${tool.installed ? (tool.running ? 'ok' : 'warn') : ''}`}>
                  {tool.installed ? (tool.running ? '运行中' : '已安装未运行') : '未检测到'}
                </span>
              </h3>
              <span className="secondary mono" style={{ fontSize: 12 }} title={tool.cliPath}>
                {tool.bots.length} 个助手 · {tool.bots.filter((b) => linked(b.id).length).length} 个已绑定
              </span>
            </div>
            {tool.bots.length === 0 && (
              <div className="card-body">
                <div className="empty-state" style={{ padding: '20px 12px' }}>
                  <div>{tool.statusText}</div>
                </div>
              </div>
            )}
          </div>

          {tool.bots.length > 0 && (
            <div className="agent-grid">
              {tool.bots.map((bot) => {
                const bindings = linked(bot.id);
                const isBound = bindings.length > 0;
                const badgeText = Array.from(bot.name.trim()).slice(0, 2).join('') || 'AI';
                const hasDesc = Boolean(bot.description?.trim());
                return (
                  <article className="agent-card" key={bot.id}>
                    <div className="agent-card-head">
                      <div className="agent-card-identity">
                        <div className={`agent-avatar ${isBound ? 'bound' : ''}`} aria-hidden="true">
                          {badgeText}
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 650, fontSize: 14, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {bot.name}
                          </div>
                          <div className="mono muted" style={{ fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={bot.roomId || bot.id}>
                            {bot.id}
                          </div>
                        </div>
                      </div>
                      {isBound ? (
                        <span className="pill ok">已绑定 · {bindings.length}</span>
                      ) : (
                        <span className="pill">未绑定</span>
                      )}
                    </div>

                    <div className="row-wrap" style={{ gap: 5 }}>
                      {bindings.length === 0 ? (
                        <span className="muted" style={{ fontSize: 12 }}>尚未绑定线上平台机器人</span>
                      ) : (
                        bindings.map((b) => (
                          <span key={b.id} className={`pill ${b.enabled ? 'signal' : ''}`}>
                            <Link2 size={12} /> {getPlatformRobotName(b)}{!b.enabled && ' · 未启用'}
                          </span>
                        ))
                      )}
                    </div>

                    {hasDesc ? (
                      <div className="agent-role-preview">{bot.description?.trim()}</div>
                    ) : (
                      <div className="muted" style={{ fontSize: 12 }}>暂无岗位描述</div>
                    )}

                    <div className="agent-card-foot">
                      {hasDesc ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setViewingBot({
                            toolName: tool.name,
                            name: bot.name,
                            id: bot.id,
                            description: bot.description || '',
                          })}
                        >
                          <FileText size={13} /> 岗位描述
                        </button>
                      ) : (
                        <span className="muted" style={{ fontSize: 12 }}>—</span>
                      )}

                      {bindings.length === 0 ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => onCreateConnection(bot.id)}
                        >
                          <Plus size={13} /> 创建连接
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => openUnbindModal(bot.name, bindings)}
                        >
                          <Unlink size={13} /> 断开连接
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ))}

      <Modal
        open={Boolean(unbindModal)}
        onClose={() => setUnbindModal(null)}
        closeDisabled={unbindBusy}
        title={
          <>
            <Unlink size={16} /> 断开本地助手连接：{unbindModal?.botName || ''}
          </>
        }
      >
        {unbindModal && (
          <>
            <div className="modal-body stack-sm">
              {unbindError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {unbindError}
                </div>
              )}
              {unbindModal.connections.length > 1 ? (
                <div className="field">
                  <label>选择要断开的连接</label>
                  <select
                    value={unbindModal.selectedId}
                    disabled={unbindBusy}
                    onChange={(e) => setUnbindModal((prev) => (prev ? { ...prev, selectedId: e.target.value } : null))}
                  >
                    {unbindModal.connections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {getPlatformRobotName(c)} ({c.id})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  确定要断开平台机器人 <strong>{getPlatformRobotName(unbindModal.connections[0])}</strong> 与本地助手{' '}
                  <strong>{unbindModal.botName}</strong> 的关联吗？
                </div>
              )}
              <div className="muted" style={{ fontSize: 12.5 }}>
                断开后将立即释放该本地助手并清空旧会话，随后可直接将其绑定给新的平台机器人。
              </div>
              <label className="row" style={{ gap: 8, marginTop: 4, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={unbindAlsoDelete}
                  disabled={unbindBusy}
                  onChange={(e) => setUnbindAlsoDelete(e.target.checked)}
                />
                <span>同时从本机移除这条连接记录（不勾选则保留原机器人配置为待关联草稿）</span>
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" disabled={unbindBusy} onClick={() => setUnbindModal(null)}>取消</button>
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

      {viewingBot && (
        <div className="drawer-backdrop" onClick={() => setViewingBot(null)}>
          <div
            ref={drawerRef}
            className="trace-drawer drawer-wide"
            role="dialog"
            aria-modal="true"
            aria-label={`岗位描述：${viewingBot.name}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drawer-head">
              <div className="drawer-title-group">
                <Bot size={16} style={{ color: 'var(--accent-signal)' }} />
                <span style={{ fontWeight: 650, fontSize: 14 }}>岗位描述 · {viewingBot.name}</span>
              </div>
              <IconButton icon={X} label="关闭" onClick={() => setViewingBot(null)} />
            </div>
            <div className="drawer-body">
              <div className="drawer-kv-grid">
                <div className="drawer-kv-item">
                  <label>所属本地工具</label>
                  <div>{viewingBot.toolName}</div>
                </div>
                <div className="drawer-kv-item">
                  <label>助手标识 ID</label>
                  <div className="mono">{viewingBot.id}</div>
                </div>
              </div>
              <div className="soul-reader-box">{viewingBot.description}</div>
            </div>
            <div className="drawer-foot">
              <CopyButton text={viewingBot.description} label="复制描述" />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setViewingBot(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
