import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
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
  SupervisorState,
} from '../types/desktop';
import { platforms, PLATFORM_LABELS } from '../platforms';
import { ActionMenu, IconButton, ChipToggle, Modal, SegmentedControl } from '../components/Controls';

function MemberMultiCombobox({
  members,
  selected,
  onChange,
  ariaLabel = '指定允许触发的群成员',
}: {
  members: GroupMemberInfo[];
  selected: string[];
  onChange: (next: string[]) => void;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const memberDisplayName = (uid: string) => {
    const found = members.find((m) => m.uid === uid);
    return found?.name?.trim() || uid;
  };

  const trimmed = query.trim();
  const lowerQuery = trimmed.toLowerCase();
  const filteredMembers = members.filter((m) => {
    if (!lowerQuery) return true;
    const name = (m.name || '').trim().toLowerCase();
    return name.includes(lowerQuery) || m.uid.toLowerCase().includes(lowerQuery);
  });

  const exactMatch = trimmed
    ? members.find((m) => m.name.trim() === trimmed || m.uid === trimmed)
    : undefined;
  const canAddCustom = Boolean(trimmed && !exactMatch && !selected.includes(trimmed));

  function toggleMember(uid: string) {
    if (selected.includes(uid)) {
      onChange(selected.filter((x) => x !== uid));
    } else {
      onChange([...selected, uid]);
    }
    setQuery('');
    inputRef.current?.focus();
  }

  function commitInput() {
    if (!trimmed) return;
    const targetUid = exactMatch ? exactMatch.uid : trimmed;
    if (!selected.includes(targetUid)) {
      onChange([...selected, targetUid]);
    }
    setQuery('');
  }

  return (
    <div ref={wrapRef} className="member-combobox">
      <div
        className={`member-combobox-control${open ? ' open' : ''}`}
        onClick={() => {
          inputRef.current?.focus();
          setOpen(true);
        }}
      >
        <div className="member-combobox-tags">
          {selected.map((uid) => (
            <span key={uid} className="pill info member-combobox-tag">
              <span>{memberDisplayName(uid)}</span>
              <button
                type="button"
                className="member-tag-remove"
                aria-label={`移除成员 ${memberDisplayName(uid)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(selected.filter((x) => x !== uid));
                }}
              >
                <X size={11} />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-label={ariaLabel}
            className="member-combobox-input"
            value={query}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (trimmed) {
                  commitInput();
                } else if (filteredMembers.length > 0) {
                  toggleMember(filteredMembers[0].uid);
                }
              } else if (e.key === 'Backspace' && !query && selected.length > 0) {
                onChange(selected.slice(0, -1));
              } else if (e.key === 'Escape' && open) {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              }
            }}
            placeholder={
              selected.length > 0
                ? '继续输入或选择成员...'
                : (members.length > 0 ? '输入或下拉选择群成员' : '输入成员名称或 UID 后按回车添加')
            }
          />
        </div>
        <button
          type="button"
          className="member-combobox-toggle"
          aria-label={open ? '收起成员列表' : '展开成员列表'}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => {
              const next = !v;
              if (next) inputRef.current?.focus();
              return next;
            });
          }}
        >
          <ChevronDown size={15} />
        </button>
      </div>

      {open && (
        <div role="listbox" aria-label="群成员列表" className="member-combobox-menu">
          {filteredMembers.map((m) => {
            const isSelected = selected.includes(m.uid);
            const displayName = m.name.trim() || m.uid;
            return (
              <button
                key={m.uid}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`member-combobox-option${isSelected ? ' selected' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => toggleMember(m.uid)}
              >
                <span>{displayName}</span>
                {isSelected && <Check size={14} className="member-combobox-check" />}
              </button>
            );
          })}
          {canAddCustom && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="member-combobox-option member-combobox-custom"
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitInput}
            >
              <Plus size={13} />
              <span>添加「{trimmed}」</span>
            </button>
          )}
          {filteredMembers.length === 0 && !canAddCustom && (
            <div className="member-combobox-empty">
              {members.length > 0 ? '无匹配成员，可直接输入后按回车添加' : '群内有人发言后将自动识别成员，也可直接输入后按回车添加'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MemberSingleCombobox({
  members,
  value,
  selectedUid,
  onChange,
  placeholder,
}: {
  members: GroupMemberInfo[];
  value: string;
  selectedUid: string;
  onChange: (next: { input: string; uid: string; name: string }) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const lower = value.trim().toLowerCase();
  const filteredMembers = members.filter((m) => {
    if (!lower) return true;
    const name = (m.name || '').trim().toLowerCase();
    return name.includes(lower) || m.uid.toLowerCase().includes(lower);
  });

  return (
    <div ref={wrapRef} className="member-combobox">
      <div
        className={`member-combobox-control${open ? ' open' : ''}`}
        onClick={() => {
          inputRef.current?.focus();
          setOpen(true);
        }}
      >
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-label="被代答人"
          className="member-combobox-input"
          value={value}
          placeholder={placeholder}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            const val = e.target.value;
            const trimmed = val.trim();
            const matched = members.find((m) => m.name.trim() === trimmed || m.uid === trimmed);
            onChange({
              input: val,
              uid: matched ? matched.uid : (/^\d+$/.test(trimmed) ? trimmed : ''),
              name: matched ? matched.name : (/^\d+$/.test(trimmed) ? '' : trimmed),
            });
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
        <button
          type="button"
          className="member-combobox-toggle"
          aria-label={open ? '收起成员列表' : '展开成员列表'}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => {
              const next = !v;
              if (next) inputRef.current?.focus();
              return next;
            });
          }}
        >
          <ChevronDown size={15} />
        </button>
      </div>

      {open && (
        <div role="listbox" aria-label="被代答人列表" className="member-combobox-menu">
          {filteredMembers.length > 0 ? filteredMembers.map((m) => {
            const isSelected = Boolean(selectedUid && selectedUid === m.uid);
            const displayName = m.name.trim() || m.uid;
            return (
              <button
                key={m.uid}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`member-combobox-option${isSelected ? ' selected' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange({ input: displayName, uid: m.uid, name: m.name });
                  setOpen(false);
                }}
              >
                <span>{displayName}</span>
                {isSelected && <Check size={14} className="member-combobox-check" />}
              </button>
            );
          }) : (
            <div className="member-combobox-empty">
              {members.length > 0 ? '无匹配成员，可直接输入姓名' : '群内有人发言后将自动识别成员，也可直接输入姓名'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface GroupsPageProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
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

export function GroupsPage({ config, runtime, onConfigUpdated }: GroupsPageProps) {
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
    directPermissionMode: 'inherit' | 'allow_all' | 'allowlist';
    allowedUsers: string[];
    delegates: DelegateDraftRule[];
  } | null>(null);
  const delegatesListRef = useRef<HTMLDivElement | null>(null);

  // 重置会话二次确认
  const [resetTarget, setResetTarget] = useState<GroupView | null>(null);
  const [resetAgentId, setResetAgentId] = useState('');

  // 手工验证发信
  const [sendTarget, setSendTarget] = useState<GroupView | null>(null);
  const [sendAgentId, setSendAgentId] = useState('');
  const [sendText, setSendText] = useState('ChatBotLink（鹊桥）联调测试消息');
  const [sendConfirmed, setSendConfirmed] = useState(false);

  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<{ key: string; label: string } | null>(null);

  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState('');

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

  function openGroupEditor(g?: GroupView | LiveGroupInfo) {
    setFeedback(null);
    setModalError('');
    if (!g) {
      setEditingGroup({
        isNew: true,
        channel: ids[0],
        chatId: '',
        name: '',
        agents: connectionsFor(ids[0]).slice(0, 1).map((c) => c.id),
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
        <span className="secondary">按群配置可用平台机器人、谁能 @ 机器人及成员代答规则。</span>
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
      <Modal
        open={Boolean(editingGroup)}
        onClose={() => setEditingGroup(null)}
        closeDisabled={saving}
        panelClassName="wide"
        title={editingGroup?.isNew ? '新增群聊规则' : `编辑群：${editingGroup?.name || editingGroup?.chatId || ''}`}
      >
        {editingGroup && (
          <>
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
                  <MemberMultiCombobox
                    members={knownMembers}
                    selected={editingGroup.allowedUsers}
                    onChange={(nextUsers) => setEditingGroup({ ...editingGroup, allowedUsers: nextUsers })}
                  />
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
                              <label>被代答人</label>
                              <MemberSingleCombobox
                                members={knownMembers}
                                value={rule.personInput}
                                selectedUid={rule.personUid}
                                placeholder="输入或下拉选择群成员"
                                onChange={(nextPerson) => {
                                  const list = [...editingGroup.delegates];
                                  list[idx] = {
                                    ...rule,
                                    personInput: nextPerson.input,
                                    personUid: nextPerson.uid,
                                    personName: nextPerson.name,
                                  };
                                  setEditingGroup({ ...editingGroup, delegates: list });
                                }}
                              />
                            </div>
                          </div>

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
                            <MemberMultiCombobox
                              members={knownMembers}
                              selected={rule.allowedTriggerUsers}
                              ariaLabel="允许触发代答的指定成员"
                              onChange={(nextUsers) => {
                                const list = [...editingGroup.delegates];
                                list[idx] = {
                                  ...rule,
                                  allowedTriggerUsers: nextUsers,
                                };
                                setEditingGroup({ ...editingGroup, delegates: list });
                              }}
                            />
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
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
          </>
        )}
      </Modal>

      {/* 重置本群会话二次确认弹窗 */}
      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        closeDisabled={saving}
        showCloseButton={false}
        title={<><RotateCcw size={15} /> 重置群会话：{resetTarget?.name || resetTarget?.chatId || ''}</>}
      >
        {resetTarget && (
          <>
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
          </>
        )}
      </Modal>

      {/* 手工验证发信弹窗 */}
      <Modal
        open={Boolean(sendTarget)}
        onClose={() => setSendTarget(null)}
        closeDisabled={saving}
        title={<><Send size={15} /> 手工发送单条验证消息</>}
      >
        {sendTarget && (
          <>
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
          </>
        )}
      </Modal>

      {/* 删除群规则二次确认 */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        closeDisabled={saving}
        showCloseButton={false}
        title="确认移除群聊规则"
      >
        {deleteTarget && (
          <>
            <div className="modal-body stack-sm">
              <div>确定要从本机配置移除 <strong>{deleteTarget.label}</strong> 吗？</div>
              <div className="muted" style={{ fontSize: 12 }}>仅修改本机 groups.json 并自动备份，绝不会删除实际聊天群。</div>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={saving} onClick={() => setDeleteTarget(null)}>取消</button>
              <button className="btn btn-danger" disabled={saving} onClick={() => void handleConfirmDelete()}>确认移除</button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
