import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  BackupManifest,
  ConfigurationSnapshot,
  GroupMemberInfo,
  GroupView,
  LiveGroupInfo,
  NavRoute,
  SupervisorState,
} from '../types/desktop';
import { platforms, PLATFORM_LABELS } from '../platforms';
import { ActionMenu, IconButton, ChipToggle, SegmentedControl, useEscapeKey } from '../components/Controls';

function parseUidList(raw: string): string[] {
  return raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
}

function UidListInput({
  value,
  onChange,
  placeholder,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState(() => value.join(', '));
  const valueKey = value.join(',');

  useEffect(() => {
    setDraft((prev) => (parseUidList(prev).join(',') === valueKey ? prev : value.join(', ')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valueKey]);

  return (
    <input
      value={draft}
      placeholder={placeholder}
      onChange={(e) => {
        const nextRaw = e.target.value;
        setDraft(nextRaw);
        onChange(parseUidList(nextRaw));
      }}
    />
  );
}

interface GroupsPageProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  onNavigate: (route: NavRoute, subTab?: string) => void;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}

interface DelegateDraftRule {
  agentId: string;
  permissionMode: 'inherit' | 'allowlist' | 'allow_all' | 'disabled';
  personInput: string;
  personUid: string;
  personName: string;
  personAliases: string[];
  otherPeople?: GroupView['delegateRules'][number]['people'];
  allowedTriggerUsers: string[];
}

function formatPermission(perm: { mode: string; users: string[]; explicitEmptyArray?: boolean }) {
  switch (perm.mode) {
    case 'inherit':
      return <span className="pill">继承全局</span>;
    case 'allow_all':
      return (
        <span className={`pill ${perm.explicitEmptyArray ? 'warn' : 'info'}`}>
          允许所有人{perm.explicitEmptyArray ? ' · 空数组' : ''}
        </span>
      );
    case 'allowlist':
      return <span className="pill ok">指定成员 · {perm.users.length} 人</span>;
    case 'disabled':
      return <span className="pill">已关闭</span>;
    default:
      return <span className="pill">{perm.mode}</span>;
  }
}

export function GroupsPage({ config, runtime, onNavigate, onConfigUpdated }: GroupsPageProps) {
  const [liveGroups, setLiveGroups] = useState<LiveGroupInfo[]>([]);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);

  // 群编辑状态
  const [editingGroup, setEditingGroup] = useState<{
    isNew: boolean;
    key?: string;
    channel: string;
    chatId: string;
    name: string;
    agents: string[];
    projects: string[];
    directPermissionMode: 'inherit' | 'allow_all' | 'allowlist';
    allowedUsers: string[];
    delegates: DelegateDraftRule[];
  } | null>(null);
  const [userDraft, setUserDraft] = useState('');
  const delegatesListRef = useRef<HTMLDivElement | null>(null);

  // 重置会话二次确认
  const [resetTarget, setResetTarget] = useState<GroupView | null>(null);
  const [resetAgentId, setResetAgentId] = useState('');

  // 手工验证发信
  const [sendTarget, setSendTarget] = useState<GroupView | null>(null);
  const [sendAgentId, setSendAgentId] = useState('');
  const [sendText, setSendText] = useState('ChatDevAgent 联调测试消息');
  const [sendConfirmed, setSendConfirmed] = useState(false);

  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<{ key: string; label: string } | null>(null);

  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState('');

  useEscapeKey(Boolean(editingGroup) && !saving, () => setEditingGroup(null));
  useEscapeKey(Boolean(resetTarget) && !saving, () => setResetTarget(null));
  useEscapeKey(Boolean(sendTarget) && !saving, () => setSendTarget(null));
  useEscapeKey(Boolean(deleteTarget) && !saving, () => setDeleteTarget(null));

  useEffect(() => {
    void window.chatDevDesktop.getLiveGroups()
      .then((res) => {
        if (res.ok) setLiveGroups(res.groups || []);
      })
      .catch(() => {});
  }, [config]);

  const ids = platforms(config);
  const connectionsFor = (channel: string) => config.connections.filter((c) => c.primaryChannel === channel);
  const unconfiguredLiveGroups = liveGroups.filter(
    (lg) => config.system.channels.includes(lg.channel)
      && (lg.messageCount > 0 || lg.hasRobotToken)
      && !config.groups.some((g) => g.channel === lg.channel && g.chatId === lg.chatId),
  );
  const isCoreRunning = runtime.status === 'running';

  // 当前编辑群的已识别成员（优先本群，补充同平台其他群记住的成员方便新建群复用）
  const knownMembers = useMemo<GroupMemberInfo[]>(() => {
    if (!editingGroup) return [];
    const byUid = new Map<string, GroupMemberInfo>();
    const currentGroup = liveGroups.find(
      (lg) => lg.channel === editingGroup.channel && lg.chatId === editingGroup.chatId.trim(),
    );
    for (const m of (currentGroup?.members || [])) {
      if (m.uid) byUid.set(m.uid, m);
    }
    for (const lg of liveGroups) {
      if (lg.channel !== editingGroup.channel) continue;
      for (const m of (lg.members || [])) {
        if (!m.uid) continue;
        const prev = byUid.get(m.uid);
        if (!prev) byUid.set(m.uid, m);
        else if (!prev.name && m.name) byUid.set(m.uid, { ...prev, name: m.name });
      }
    }
    return [...byUid.values()];
  }, [editingGroup, liveGroups]);

  const memberLabel = (uid: string) => {
    const found = knownMembers.find((m) => m.uid === uid);
    return found?.name ? `${found.name} · ${uid}` : uid;
  };

  function openGroupEditor(g?: GroupView | LiveGroupInfo) {
    setFeedback(null);
    setModalError('');
    setUserDraft('');
    if (!g) {
      setEditingGroup({
        isNew: true,
        channel: ids[0],
        chatId: '',
        name: '',
        agents: connectionsFor(ids[0]).slice(0, 1).map((c) => c.id),
        projects: [],
        directPermissionMode: 'inherit',
        allowedUsers: [],
        delegates: [],
      });
      return;
    }
    if ('directPermission' in g) {
      const mappedDelegates: DelegateDraftRule[] = (g.delegateRules || []).map((r) => {
        const first = r.people[0] || { name: '', uid: '', aliases: [] };
        return {
          agentId: r.agentId || '',
          permissionMode: r.permission.mode,
          otherPeople: r.people.slice(1),
          personInput: first.name || first.uid || '',
          personName: first.name || '',
          personUid: first.uid || '',
          personAliases: Array.isArray(first.aliases) ? [...first.aliases] : [],
          allowedTriggerUsers: r.permission.mode === 'allowlist' ? [...r.permission.users] : [],
        };
      });
      setEditingGroup({
        isNew: false,
        key: g.key,
        channel: g.channel,
        chatId: g.chatId,
        name: g.name,
        agents: [...g.agents],
        projects: [...g.projectKeys],
        directPermissionMode: g.directPermission.mode,
        allowedUsers: g.directPermission.mode === 'allowlist' ? [...g.directPermission.users] : [],
        delegates: mappedDelegates,
      });
    } else {
      setEditingGroup({
        isNew: true,
        channel: g.channel,
        chatId: g.chatId,
        name: g.name || g.chatId,
        agents: [...g.agents],
        projects: [...g.projects],
        directPermissionMode: 'inherit',
        allowedUsers: [],
        delegates: [],
      });
    }
  }

  function resolvePersonInput(rule: DelegateDraftRule) {
    const raw = rule.personInput.trim();
    if (!raw && !rule.personUid.trim()) return { uid: '', name: '', aliases: rule.personAliases };
    // 若用户直接通过点选选中了某成员，保留其 uid 与姓名
    if (rule.personUid && (raw === rule.personName || raw === rule.personUid || raw === `${rule.personName} · ${rule.personUid}`)) {
      return { uid: rule.personUid.trim(), name: rule.personName.trim(), aliases: rule.personAliases };
    }
    // 尝试按已知成员姓名或 UID 自动关联
    const matched = knownMembers.find((m) => m.uid === raw || (m.name && m.name === raw));
    if (matched) {
      return { uid: matched.uid, name: matched.name, aliases: rule.personAliases };
    }
    if (/^\d+$/.test(raw)) {
      return { uid: raw, name: '', aliases: rule.personAliases };
    }
    return { uid: '', name: raw, aliases: rule.personAliases };
  }

  async function handleSaveGroup() {
    if (!editingGroup) return;
    setSaving(true);
    setFeedback(null);
    setModalError('');
    try {
      const delegatesPayload = editingGroup.delegates
        .map((d) => {
          const primary = resolvePersonInput(d);
          const people = (primary.name || primary.uid)
            ? [primary, ...(d.otherPeople || [])]
            : [...(d.otherPeople || [])];
          return {
            agentId: d.agentId,
            permissionMode: d.permissionMode,
            enabled: d.permissionMode !== 'disabled',
            people,
            allowedTriggerUsers: d.permissionMode === 'allowlist' ? d.allowedTriggerUsers : undefined,
          };
        })
        .filter((d) => d.people.length > 0);

      const res = await window.chatDevDesktop.upsertGroup({
        group: {
          key: editingGroup.key,
          channel: editingGroup.channel,
          chatId: editingGroup.chatId.trim(),
          name: editingGroup.name.trim(),
          agents: editingGroup.agents,
          projects: editingGroup.projects,
          directPermissionMode: editingGroup.directPermissionMode,
          allowedUsers: editingGroup.directPermissionMode === 'allowlist' ? editingGroup.allowedUsers : undefined,
          delegates: delegatesPayload,
        },
        expectedMtimeMs: config.files.groups.mtimeMs,
        reason: `group-edit:${editingGroup.chatId.trim()}`,
      });
      if (!res.ok) {
        setModalError(res.error || '保存群配置失败');
        return;
      }
      setEditingGroup(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({ kind: 'ok', text: '群聊规则已保存，热重载立即生效。' });
    } catch (e) {
      setModalError(`保存群配置异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmResetSession() {
    if (!resetTarget) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.resetSession({
        confirmed: true,
        channel: resetTarget.channel,
        chatId: resetTarget.chatId,
        agentId: resetAgentId,
      });
      setResetTarget(null);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '重置群会话失败' });
        return;
      }
      setFeedback({
        kind: 'ok',
        text: `已清空群「${resetTarget.name || resetTarget.chatId}」的会话绑定，共清理 ${res.removedCount ?? 0} 条，下条消息将开启全新对话。`,
      });
    } catch (e) {
      setResetTarget(null);
      setFeedback({ kind: 'danger', text: `重置群会话异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmSendTest() {
    if (!sendTarget || !sendConfirmed || !sendText.trim()) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.sendTestMessage({
        confirmed: true,
        channel: sendTarget.channel,
        chatId: sendTarget.chatId,
        agentId: sendAgentId,
        text: sendText.trim(),
      });
      setSendTarget(null);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: `手工验证发信失败：${res.error}` });
        return;
      }
      if (res.dryRun) {
        setFeedback({ kind: 'warn', text: '当前全局关闭了回推，本次手工发信演练跳过，未真实发群。' });
      } else {
        setFeedback({ kind: 'ok', text: `手工验证消息已发送到群「${sendTarget.name || sendTarget.chatId}」，请在原聊天群核对。` });
      }
    } catch (e) {
      setSendTarget(null);
      setFeedback({ kind: 'danger', text: `手工验证发信异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.deleteGroup({
        key: deleteTarget.key,
        expectedMtimeMs: config.files.groups.mtimeMs,
      });
      const label = deleteTarget.label;
      setDeleteTarget(null);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '删除失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({ kind: 'ok', text: `已移除群聊规则「${label}」，原配置已自动备份。` });
    } catch (e) {
      setDeleteTarget(null);
      setFeedback({ kind: 'danger', text: `移除群聊规则异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack">
      <div className="row-between">
        <span className="secondary">按群配置可用平台机器人、谁能 @ 机器人、成员代答规则及关联业务项目。</span>
        <button className="btn btn-primary btn-sm" onClick={() => openGroupEditor()}>
          <Plus size={14} /> 新增群聊规则
        </button>
      </div>

      {feedback && <div className={`alert ${feedback.kind}`} style={{ padding: '10px 12px' }}>{feedback.text}</div>}

      {unconfiguredLiveGroups.length > 0 && (
        <div className="alert info">
          <div className="alert-title">已自动发现 {unconfiguredLiveGroups.length} 个未纳管群，点击快速纳入配置</div>
          <div className="row-wrap">
            {unconfiguredLiveGroups.map((lg) => (
              <button key={lg.key} className="btn btn-sm" onClick={() => openGroupEditor(lg)}>
                + {lg.name || lg.chatId} · {PLATFORM_LABELS[lg.channel as keyof typeof PLATFORM_LABELS] || lg.channel}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Users size={15} /> 群聊规则 · {config.groups.length}
          </h3>
        </div>
        <div className="card-body" style={{ padding: 0 }}>
          {config.groups.length === 0 ? (
            <div className="empty-state">
              <div>尚未配置任何群聊规则。</div>
              <button className="btn btn-primary btn-sm" onClick={() => openGroupEditor()}>
                <Plus size={14} /> 新增群聊规则
              </button>
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>群名称 / ID</th>
                  <th>可用平台机器人</th>
                  <th>触发权限与代答</th>
                  <th>关联项目</th>
                  <th style={{ width: 136 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {config.groups.map((g) => (
                  <tr key={g.key}>
                    <td>
                      <strong className="entity group"><Users size={16} />{g.name || '未命名群'}</strong>
                      <div className="muted meta" title={g.channel}>ID · {g.chatId}</div>
                    </td>
                    <td>
                      {g.agentsUnrestricted ? (
                        <span className="pill info">全部机器人</span>
                      ) : (
                        <div className="row-wrap" style={{ gap: 5 }}>
                          {g.agents.map((aid) => {
                            const conn = config.connections.find((c) => c.id === aid);
                            return (
                              <span key={aid} className="pill info">
                                {conn ? `${conn.name} → ${conn.localTarget.botId || conn.localTarget.tool}` : aid}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ marginBottom: 4 }}>{formatPermission(g.directPermission)}</div>
                      {g.delegateRules.length > 0 && (
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          代答：{g.delegateRules.map((r) => `${r.people.map((p) => p.name || p.uid).join('/')} · ${({ allow_all: '所有人', inherit: '跟随群设置', disabled: '已关闭', allowlist: '指定成员' })[r.permission.mode]}`).join('；')}
                        </div>
                      )}
                    </td>
                    <td>
                      {g.projectKeys.length ? (
                        <div className="row-wrap" style={{ gap: 5 }}>
                          {g.projectKeys.map((pk) => {
                            const exists = config.projects.some((p) => p.key === pk);
                            return (
                              <span
                                key={pk}
                                className={`pill ${exists ? 'signal' : 'warn'}`}
                                title={exists ? undefined : '该项目尚未在「项目管理」中定义'}
                              >
                                {pk}{!exists ? ' · 未配置' : ''}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="muted">仅问答</span>
                      )}
                    </td>
                    <td>
                      <div className="actions">
                        <button type="button" className="btn btn-sm" onClick={() => openGroupEditor(g)}>
                          <Pencil size={13} /> 编辑
                        </button>
                        <ActionMenu
                          label="更多操作"
                          items={[
                            {
                              id: 'reset',
                              label: '重置群会话',
                              icon: RotateCcw,
                              disabled: !isCoreRunning,
                              disabledHint: '需先启动本机服务',
                              onClick: () => { setResetTarget(g); setResetAgentId(''); },
                            },
                            {
                              id: 'test-send',
                              label: '发送测试消息',
                              icon: Send,
                              disabled: !isCoreRunning,
                              disabledHint: '需先启动本机服务',
                              onClick: () => {
                                setSendTarget(g);
                                setSendAgentId(connectionsFor(g.channel).find((c) => !g.agents.length || g.agents.includes(c.id))?.id || '');
                                setSendConfirmed(false);
                              },
                            },
                            {
                              id: 'delete',
                              label: '删除群规则',
                              icon: Trash2,
                              danger: true,
                              onClick: () => setDeleteTarget({ key: g.key, label: g.name || g.chatId }),
                            },
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* 群编辑弹窗 */}
      {editingGroup && (
        <div className="modal-backdrop">
          <div className="modal-panel wide" role="dialog" aria-modal="true" aria-label={editingGroup.isNew ? '新增群聊规则' : `编辑群：${editingGroup.name || editingGroup.chatId}`}>
            <div className="card-header">
              <h3 className="card-title">{editingGroup.isNew ? '新增群聊规则' : `编辑群：${editingGroup.name || editingGroup.chatId}`}</h3>
              <IconButton icon={X} label="关闭" onClick={() => setEditingGroup(null)} />
            </div>
            <div className="modal-body stack">
              {modalError && (
                <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
                  {modalError}
                </div>
              )}
              <div className="field-grid">
                <div className="field">
                  <label>平台通道</label>
                  <select
                    value={editingGroup.channel}
                    disabled={!editingGroup.isNew || ids.length === 1}
                    onChange={(e) => {
                      const channel = e.target.value;
                      setEditingGroup({
                        ...editingGroup,
                        channel,
                        chatId: '',
                        name: '',
                        delegates: [],
                        allowedUsers: [],
                        agents: connectionsFor(channel).slice(0, 1).map((c) => c.id),
                        directPermissionMode: 'inherit',
                      });
                    }}
                  >
                    {ids.map((id) => <option key={id} value={id}>{PLATFORM_LABELS[id]}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label>群稳定 ID</label>
                  <input
                    value={editingGroup.chatId}
                    disabled={!editingGroup.isNew}
                    onChange={(e) => setEditingGroup({ ...editingGroup, chatId: e.target.value })}
                    placeholder="例如 20001"
                  />
                </div>
                <div className="field" style={{ gridColumn: '1 / -1' }}>
                  <label>群展示名称</label>
                  <input
                    value={editingGroup.name}
                    onChange={(e) => setEditingGroup({ ...editingGroup, name: e.target.value })}
                    placeholder="例如：订单项目群"
                  />
                </div>
              </div>

              <div className="stack-sm">
                <div className="row-between">
                  <div style={{ fontWeight: 600, fontSize: 12.5 }}>可用平台机器人</div>
                  <span className="muted" style={{ fontSize: 12 }}>不选表示全部可用</span>
                </div>
                <div className="row-wrap">
                  {connectionsFor(editingGroup.channel).map((c) => {
                    const sel = editingGroup.agents.includes(c.id);
                    return (
                      <ChipToggle
                        key={c.id}
                        selected={sel}
                        label={`${c.name} · ${c.localTarget.botId || c.localTarget.tool}`}
                        onClick={() => setEditingGroup({
                          ...editingGroup,
                          agents: sel ? editingGroup.agents.filter((x) => x !== c.id) : [...editingGroup.agents, c.id],
                        })}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="stack-sm">
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>谁能 @ 机器人</div>
                <SegmentedControl
                  options={[
                    { value: 'inherit', label: '继承全局白名单' },
                    { value: 'allowlist', label: '仅指定成员' },
                    { value: 'allow_all', label: '允许本群所有人' },
                  ]}
                  value={editingGroup.directPermissionMode}
                  onChange={(m) => setEditingGroup({ ...editingGroup, directPermissionMode: m })}
                />
                {editingGroup.directPermissionMode === 'allowlist' && (
                  <div className="stack-sm">
                    {knownMembers.length > 0 && (
                      <div className="stack-sm" style={{ gap: 6 }}>
                        <span className="muted" style={{ fontSize: 12 }}>已识别群成员，点击直接加入或移除：</span>
                        <div className="row-wrap">
                          {knownMembers.map((m) => {
                            const sel = editingGroup.allowedUsers.includes(m.uid);
                            return (
                              <ChipToggle
                                key={m.uid}
                                selected={sel}
                                label={m.name ? `${m.name} · ${m.uid}` : m.uid}
                                onClick={() => setEditingGroup({
                                  ...editingGroup,
                                  allowedUsers: sel
                                    ? editingGroup.allowedUsers.filter((x) => x !== m.uid)
                                    : [...editingGroup.allowedUsers, m.uid],
                                })}
                              />
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {editingGroup.allowedUsers.length > 0 && (
                      <div className="row-wrap">
                        {editingGroup.allowedUsers.map((uid) => (
                          <span key={uid} className="pill info mono">
                            {memberLabel(uid)}
                            <IconButton
                              compact
                              icon={X}
                              label="移除成员"
                              onClick={() => setEditingGroup({
                                ...editingGroup,
                                allowedUsers: editingGroup.allowedUsers.filter((x) => x !== uid),
                              })}
                            />
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="row">
                      <input
                        value={userDraft}
                        onChange={(e) => setUserDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && userDraft.trim()) {
                            e.preventDefault();
                            const raw = userDraft.trim();
                            const matched = knownMembers.find((m) => m.name === raw || m.uid === raw);
                            const uid = matched ? matched.uid : raw;
                            setEditingGroup({ ...editingGroup, allowedUsers: [...new Set([...editingGroup.allowedUsers, uid])] });
                            setUserDraft('');
                          }
                        }}
                        placeholder={knownMembers.length > 0 ? '也可手动输入成员 UID 或姓名后添加' : '群内有人发言后将自动识别成员，也可直接输入 UID'}
                        style={{ flex: 1, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                      />
                      <button
                        className="btn btn-sm"
                        onClick={() => {
                          if (!userDraft.trim()) return;
                          const raw = userDraft.trim();
                          const matched = knownMembers.find((m) => m.name === raw || m.uid === raw);
                          const uid = matched ? matched.uid : raw;
                          setEditingGroup({ ...editingGroup, allowedUsers: [...new Set([...editingGroup.allowedUsers, uid])] });
                          setUserDraft('');
                        }}
                      >
                        添加
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 代答规则（带独立小标题） */}
              <div className="stack-sm">
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>代答规则</div>
                <div className="card">
                  <div className="card-header">
                    <span className="card-title" style={{ fontSize: 13 }}>群成员被 @ 时由机器人代答</span>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setEditingGroup({
                          ...editingGroup,
                          delegates: [
                            ...editingGroup.delegates,
                            {
                              agentId: editingGroup.agents[0] || connectionsFor(editingGroup.channel)[0]?.id || '',
                              permissionMode: 'inherit',
                              personInput: '',
                              personUid: '',
                              personName: '',
                              personAliases: [],
                              allowedTriggerUsers: [],
                            },
                          ],
                        });
                        requestAnimationFrame(() => {
                          delegatesListRef.current?.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                        });
                      }}
                    >
                      <Plus size={12} /> 新增代答规则
                    </button>
                  </div>
                  <div ref={delegatesListRef} className="card-body stack-sm">
                    {editingGroup.delegates.length === 0 ? (
                      <div className="muted" style={{ fontSize: 12 }}>未配置代答规则，当前仅响应直接 @ 机器人。</div>
                    ) : (
                      editingGroup.delegates.map((rule, idx) => (
                        <div key={idx} style={{ padding: 12, border: '1px solid var(--border)', borderRadius: 8 }} className="stack-sm">
                          <div className="row-between">
                            <strong style={{ fontSize: 12.5 }}>代答规则 #{idx + 1}</strong>
                            {!!rule.otherPeople?.length && <span className="muted">同时适用于 {rule.otherPeople.map((p) => p.name || p.uid).join('、')}</span>}
                            <IconButton
                              icon={Trash2}
                              danger
                              label="移除代答规则"
                              onClick={() => setEditingGroup({
                                ...editingGroup,
                                delegates: editingGroup.delegates.filter((_, i) => i !== idx),
                              })}
                            />
                          </div>
                          <div className="field-grid">
                            <div className="field">
                              <label>负责代答的连接</label>
                              <select
                                value={rule.agentId}
                                onChange={(e) => {
                                  const list = [...editingGroup.delegates];
                                  list[idx] = { ...rule, agentId: e.target.value };
                                  setEditingGroup({ ...editingGroup, delegates: list });
                                }}
                              >
                                <option value="">自动匹配当前回调连接</option>
                                {connectionsFor(editingGroup.channel).map((c) => (
                                  <option key={c.id} value={c.id}>{c.name} · {c.id}</option>
                                ))}
                              </select>
                            </div>
                            <div className="field">
                              <label>
                                被代答人
                                {rule.personUid && (
                                  <span className="pill ok mono" style={{ marginLeft: 8, fontSize: 11 }}>
                                    UID {rule.personUid}
                                  </span>
                                )}
                              </label>
                              <input
                                value={rule.personInput}
                                placeholder="填写群内显示的姓名，或下方点选已识别成员"
                                onChange={(e) => {
                                  const val = e.target.value;
                                  const matched = knownMembers.find((m) => m.name === val.trim() || m.uid === val.trim());
                                  const list = [...editingGroup.delegates];
                                  list[idx] = {
                                    ...rule,
                                    personInput: val,
                                    personUid: matched ? matched.uid : (/^\d+$/.test(val.trim()) ? val.trim() : ''),
                                    personName: matched ? matched.name : (/^\d+$/.test(val.trim()) ? '' : val.trim()),
                                  };
                                  setEditingGroup({ ...editingGroup, delegates: list });
                                }}
                              />
                            </div>
                          </div>

                          {knownMembers.length > 0 && (
                            <div className="stack-sm" style={{ gap: 6 }}>
                              <span className="muted" style={{ fontSize: 12 }}>点击选择已识别的群成员：</span>
                              <div className="row-wrap">
                                {knownMembers.map((m) => {
                                  const sel = rule.personUid === m.uid;
                                  return (
                                    <ChipToggle
                                      key={m.uid}
                                      selected={sel}
                                      label={m.name ? `${m.name} · ${m.uid}` : m.uid}
                                      onClick={() => {
                                        const list = [...editingGroup.delegates];
                                        list[idx] = {
                                          ...rule,
                                          personInput: m.name || m.uid,
                                          personUid: m.uid,
                                          personName: m.name,
                                        };
                                        setEditingGroup({ ...editingGroup, delegates: list });
                                      }}
                                    />
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          <div className="row-between">
                            <span style={{ fontSize: 12, fontWeight: 600 }}>谁可以触发此代答</span>
                            <SegmentedControl
                              options={[
                                { value: 'inherit', label: '继承群白名单' },
                                { value: 'allow_all', label: '允许所有人' },
                                { value: 'allowlist', label: '指定成员' },
                                { value: 'disabled', label: '关闭此规则' },
                              ]}
                              value={rule.permissionMode}
                              onChange={(m) => {
                                const list = [...editingGroup.delegates];
                                list[idx] = { ...rule, permissionMode: m };
                                setEditingGroup({ ...editingGroup, delegates: list });
                              }}
                            />
                          </div>
                          {rule.permissionMode === 'allowlist' && (
                            <div className="stack-sm">
                              {knownMembers.length > 0 && (
                                <div className="row-wrap">
                                  {knownMembers.map((m) => {
                                    const sel = rule.allowedTriggerUsers.includes(m.uid);
                                    return (
                                      <ChipToggle
                                        key={m.uid}
                                        selected={sel}
                                        label={m.name ? `${m.name} · ${m.uid}` : m.uid}
                                        onClick={() => {
                                          const list = [...editingGroup.delegates];
                                          const nextUsers = sel
                                            ? rule.allowedTriggerUsers.filter((x) => x !== m.uid)
                                            : [...rule.allowedTriggerUsers, m.uid];
                                          list[idx] = { ...rule, allowedTriggerUsers: nextUsers };
                                          setEditingGroup({ ...editingGroup, delegates: list });
                                        }}
                                      />
                                    );
                                  })}
                                </div>
                              )}
                              <div className="field">
                                <label>允许触发代答的成员 UID</label>
                                <UidListInput
                                  value={rule.allowedTriggerUsers}
                                  placeholder="多个 UID 用逗号分隔，或直接点选上方群成员"
                                  onChange={(nextUsers) => {
                                    const list = [...editingGroup.delegates];
                                    list[idx] = {
                                      ...rule,
                                      allowedTriggerUsers: nextUsers,
                                    };
                                    setEditingGroup({ ...editingGroup, delegates: list });
                                  }}
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              <div className="stack-sm">
                <div className="row-between">
                  <div style={{ fontWeight: 600, fontSize: 12.5 }}>关联业务项目</div>
                  {config.projects.length === 0 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setEditingGroup(null);
                        onNavigate('projects');
                      }}
                    >
                      前往项目管理
                    </button>
                  )}
                </div>
                {config.projects.length === 0 ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    尚未配置业务项目，可先前往「项目管理」添加项目与本地 Git 仓库后再回来关联。
                  </div>
                ) : (
                  <div className="row-wrap">
                    {config.projects.map((p) => {
                      const sel = editingGroup.projects.includes(p.key);
                      return (
                        <ChipToggle
                          key={p.key}
                          selected={sel}
                          label={`${p.name} · ${p.key}`}
                          onClick={() => setEditingGroup({
                            ...editingGroup,
                            projects: sel ? editingGroup.projects.filter((x) => x !== p.key) : [...editingGroup.projects, p.key],
                          })}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setEditingGroup(null)}>取消</button>
              <button
                className="btn btn-primary"
                disabled={saving || !editingGroup.chatId.trim()}
                onClick={() => void handleSaveGroup()}
              >
                <Save size={14} /> 保存群配置
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 重置本群会话二次确认弹窗 */}
      {resetTarget && (
        <div className="modal-backdrop">
          <div className="modal-panel" role="dialog" aria-modal="true" aria-label={`重置群会话：${resetTarget.name || resetTarget.chatId}`}>
            <div className="card-header">
              <h3 className="card-title"><RotateCcw size={15} /> 重置群会话：{resetTarget.name || resetTarget.chatId}</h3>
            </div>
            <div className="modal-body stack-sm">
              <div>清空本群会话绑定后，下一条消息将开启全新 AI 对话上下文，不会删除群聊历史记录或配置。</div>
              <div className="field">
                <label>选择要重置的连接范围</label>
                <select value={resetAgentId} onChange={(e) => setResetAgentId(e.target.value)}>
                  <option value="">本群全部连接</option>
                  {connectionsFor(resetTarget.channel).map((c) => (
                    <option key={c.id} value={c.id}>仅连接：{c.name} · {c.id}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={saving} onClick={() => setResetTarget(null)}>取消</button>
              <button className="btn btn-primary" disabled={saving} onClick={() => void handleConfirmResetSession()}>
                确认重置会话
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 手工验证发信弹窗 */}
      {sendTarget && (
        <div className="modal-backdrop">
          <div className="modal-panel" role="dialog" aria-modal="true" aria-label="手工发送单条验证消息">
            <div className="card-header">
              <h3 className="card-title"><Send size={15} /> 手工发送单条验证消息</h3>
              <IconButton icon={X} label="关闭" onClick={() => setSendTarget(null)} />
            </div>
            <div className="modal-body stack">
              <div className="alert warn" style={{ padding: '9px 12px' }}>
                <div className="alert-title"><AlertTriangle size={14} /> 此操作将直接向真实聊天群发送一条消息</div>
                <div>目标群：<strong>{sendTarget.name || sendTarget.chatId}</strong> · <span className="mono">{sendTarget.channel}:{sendTarget.chatId}</span>，仅用于验证回推通道是否通畅。</div>
              </div>
              <div className="field">
                <label>发送身份</label>
                <select value={sendAgentId} onChange={(e) => setSendAgentId(e.target.value)}>
                  <option value="">默认通道机器人</option>
                  {connectionsFor(sendTarget.channel).map((c) => (
                    <option key={c.id} value={c.id}>{c.name} · {c.id}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>验证消息正文</label>
                <input value={sendText} onChange={(e) => setSendText(e.target.value)} />
              </div>
              <label className="row" style={{ cursor: 'pointer', fontSize: 12.5 }}>
                <input type="checkbox" checked={sendConfirmed} onChange={(e) => setSendConfirmed(e.target.checked)} />
                我已核对目标群与机器人身份，确认人工发送这条单次验证消息
              </label>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={saving} onClick={() => setSendTarget(null)}>取消</button>
              <button
                className="btn btn-primary"
                disabled={saving || !sendConfirmed || !sendText.trim()}
                onClick={() => void handleConfirmSendTest()}
              >
                <Send size={13} /> {saving ? '发送中...' : '确认发送验证消息'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除群规则二次确认 */}
      {deleteTarget && (
        <div className="modal-backdrop">
          <div className="modal-panel" role="dialog" aria-modal="true" aria-label="确认移除群聊规则">
            <div className="card-header">
              <h3 className="card-title">确认移除群聊规则</h3>
            </div>
            <div className="modal-body stack-sm">
              <div>确定要从本机配置移除 <strong>{deleteTarget.label}</strong> 吗？</div>
              <div className="muted" style={{ fontSize: 12 }}>仅修改本机 groups.json 并自动备份，绝不会删除实际聊天群。</div>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={saving} onClick={() => setDeleteTarget(null)}>取消</button>
              <button className="btn btn-danger" disabled={saving} onClick={() => void handleConfirmDelete()}>确认移除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
