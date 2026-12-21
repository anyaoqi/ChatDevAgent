import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock,
  MessageSquare,
  Play,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  Sliders,
  Trash2,
} from 'lucide-react';
import type {
  ConfigurationSnapshot,
  LiveGroupInfo,
  NavRoute,
  PatrolDefaults,
  PatrolListResult,
  PatrolScheduleItem,
  SupervisorState,
} from '../types/desktop';
import { getPlatformRobotName, PLATFORM_LABELS, type PlatformId } from '../platforms';
import { ConfirmModal, Modal, SegmentedControl, ToggleSwitch } from '../components/Controls';

interface PatrolPageProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  restarting?: boolean;
  onStartCore: () => void;
  onRestartCore: () => Promise<void> | void;
  onNavigate: (route: NavRoute, subTab?: string) => void;
  onSchedulesChanged?: (schedules: PatrolScheduleItem[]) => void;
}

const INTERVAL_PRESETS = ['5', '10', '15', '30'];

function formatDateTime(ts?: number | null): string {
  if (!ts || ts <= 0) return '暂无';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '暂无';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatStatusBadge(item: PatrolScheduleItem) {
  if (item.running) return <span className="pill signal">巡检执行中</span>;
  if (item.enabled) return <span className="pill ok">定时开启</span>;
  return <span className="pill">已停止</span>;
}

function formatLastStatusLabel(status: string): { text: string; tone: string } | null {
  if (!status) return null;
  if (status === 'silent') return { text: '静默无新缺陷', tone: '' };
  if (status === 'reported') return { text: '已推送汇报', tone: 'ok' };
  if (status === 'error') return { text: '执行异常', tone: 'danger' };
  return { text: status, tone: '' };
}

export function PatrolPage({
  config,
  runtime,
  restarting = false,
  onStartCore,
  onRestartCore,
  onNavigate,
  onSchedulesChanged,
}: PatrolPageProps) {
  const [data, setData] = useState<PatrolListResult | null>(null);
  const [liveGroups, setLiveGroups] = useState<LiveGroupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);

  // 新建 / 编辑弹窗状态
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<PatrolScheduleItem | null>(null);
  const [formAgentId, setFormAgentId] = useState('');
  const [formChatType, setFormChatType] = useState<'group' | 'private'>('group');
  const [formChatId, setFormChatId] = useState('');
  const [formInterval, setFormInterval] = useState('10');
  const [formAllDay, setFormAllDay] = useState(false);
  const [formUseCustomWindow, setFormUseCustomWindow] = useState(false);
  const [formWorkStart, setFormWorkStart] = useState('09:30');
  const [formWorkEnd, setFormWorkEnd] = useState('18:30');
  const [formWeekdaysOnly, setFormWeekdaysOnly] = useState(true);
  const [formSilentWhenEmpty, setFormSilentWhenEmpty] = useState(false);
  const [formExtraArgs, setFormExtraArgs] = useState('');
  const [formEnabled, setFormEnabled] = useState(true);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState('');

  // 删除确认弹窗
  const [deleteTarget, setDeleteTarget] = useState<PatrolScheduleItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const onSchedulesChangedRef = useRef(onSchedulesChanged);
  onSchedulesChangedRef.current = onSchedulesChanged;

  const loadAll = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const [patrolRes, groupsRes] = await Promise.all([
        window.chatDevDesktop.listPatrolSchedules(),
        window.chatDevDesktop.getLiveGroups().catch(() => ({ ok: false, live: false, groups: [] as LiveGroupInfo[] })),
      ]);
      setData(patrolRes);
      if (patrolRes.ok && Array.isArray(patrolRes.schedules)) {
        onSchedulesChangedRef.current?.(patrolRes.schedules);
      }
      if (groupsRes?.ok && Array.isArray(groupsRes.groups)) {
        setLiveGroups(groupsRes.groups);
      }
    } catch (e) {
      setFeedback({ kind: 'danger', text: `加载巡检任务失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, runtime.status, runtime.snapshot?.syncedAt]);

  const defaults: PatrolDefaults = data?.defaults || {
    intervalMin: Number(config.env.PATROL_DEFAULT_INTERVAL_MIN?.value || 10) || 10,
    workStart: config.env.PATROL_WORK_START?.value || '09:30',
    workEnd: config.env.PATROL_WORK_END?.value || '18:30',
    weekdaysOnly: config.env.PATROL_WEEKDAYS_ONLY?.value !== '0',
  };

  const schedules = data?.schedules || [];
  const activeCount = schedules.filter((s) => s.enabled).length;
  const runningCount = schedules.filter((s) => s.running).length;
  const isCoreRunning = runtime.status === 'running';
  const extensionLoaded = Boolean(data?.live && data?.extensionLoaded !== false);

  const availableConnections = useMemo(
    () => config.connections.filter((c) => !c.draft),
    [config.connections],
  );

  // 合并静态配置群与运行态活跃群，方便新建时下拉点选
  const selectableGroups = useMemo(() => {
    const byKey = new Map<string, { key: string; channel: string; chatId: string; name: string }>();
    for (const g of config.groups) {
      byKey.set(`${g.channel}:${g.chatId}`, {
        key: `${g.channel}:${g.chatId}`,
        channel: g.channel,
        chatId: g.chatId,
        name: g.name || g.chatId,
      });
    }
    for (const lg of liveGroups) {
      const k = `${lg.channel}:${lg.chatId}`;
      if (!byKey.has(k) && lg.chatId && lg.chatId !== '0') {
        byKey.set(k, {
          key: k,
          channel: lg.channel,
          chatId: lg.chatId,
          name: lg.name || lg.chatId,
        });
      }
    }
    return [...byKey.values()];
  }, [config.groups, liveGroups]);

  function resolveChatDisplay(item: PatrolScheduleItem): { title: string; subtitle: string } {
    if (item.chatType === 'private' || item.chatId === '0') {
      return {
        title: '私聊会话',
        subtitle: item.createdBy ? `触发人：${item.createdBy}` : `会话 ID：${item.chatId}`,
      };
    }
    const g = selectableGroups.find((x) => x.channel === item.channel && x.chatId === item.chatId);
    return {
      title: g?.name || `群聊 ${item.chatId}`,
      subtitle: g?.name && g.name !== item.chatId ? `群 ID：${item.chatId}` : `平台：${PLATFORM_LABELS[item.channel as PlatformId] || item.channel}`,
    };
  }

  function resolveRobotDisplay(item: PatrolScheduleItem): string {
    const conn = config.connections.find((c) => c.id === item.agentId);
    if (conn) return getPlatformRobotName(conn, item.channel);
    return item.agentId === '_default' ? '默认机器人' : item.agentId;
  }

  function openCreateModal() {
    setFeedback(null);
    setFormError('');
    setEditingItem(null);
    const defaultConn = availableConnections.find((c) => c.enabled) || availableConnections[0] || null;
    setFormAgentId(defaultConn?.id || '_default');
    const firstGroup = defaultConn
      ? selectableGroups.find((g) => g.channel === defaultConn.primaryChannel)
      : selectableGroups[0];
    setFormChatType(firstGroup ? 'group' : 'private');
    setFormChatId(firstGroup ? firstGroup.chatId : '0');
    setFormInterval(String(defaults.intervalMin));
    setFormAllDay(false);
    setFormUseCustomWindow(false);
    setFormWorkStart(defaults.workStart);
    setFormWorkEnd(defaults.workEnd);
    setFormWeekdaysOnly(defaults.weekdaysOnly);
    setFormSilentWhenEmpty(false);
    setFormExtraArgs('');
    setFormEnabled(true);
    setEditorOpen(true);
  }

  function openEditModal(item: PatrolScheduleItem) {
    setFeedback(null);
    setFormError('');
    setEditingItem(item);
    setFormAgentId(item.agentId || '_default');
    setFormChatType(item.chatType === 'private' || item.chatId === '0' ? 'private' : 'group');
    setFormChatId(item.chatId || '0');
    setFormInterval(String(item.intervalMin || defaults.intervalMin));
    setFormAllDay(Boolean(item.allDay));
    const hasCustom = Boolean(item.workStart || item.workEnd || typeof item.weekdaysOnly === 'boolean');
    setFormUseCustomWindow(hasCustom);
    setFormWorkStart(item.workStart || item.effectiveWorkStart || defaults.workStart);
    setFormWorkEnd(item.workEnd || item.effectiveWorkEnd || defaults.workEnd);
    setFormWeekdaysOnly(typeof item.weekdaysOnly === 'boolean' ? item.weekdaysOnly : defaults.weekdaysOnly);
    setFormSilentWhenEmpty(Boolean(item.silentWhenEmpty));
    setFormExtraArgs(item.extraArgs || '');
    setFormEnabled(Boolean(item.enabled));
    setEditorOpen(true);
  }

  async function handleSaveForm() {
    const intervalNum = Number(formInterval.trim());
    if (!Number.isInteger(intervalNum) || intervalNum < 3 || intervalNum > 180) {
      setFormError('巡检间隔须为 3 ~ 180 分钟之间的整数。');
      return;
    }
    const selectedConn = config.connections.find((c) => c.id === formAgentId);
    const channel = editingItem?.channel || selectedConn?.primaryChannel || config.system.channels[0] || 'weaver-oa';
    const chatId = formChatType === 'private' ? (formChatId.trim() || '0') : formChatId.trim();
    if (formChatType === 'group' && !chatId) {
      setFormError('请选择或填写要推送巡检结果的群聊 ID。');
      return;
    }

    setFormSaving(true);
    setFormError('');
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.upsertPatrolSchedule({
        ...(editingItem ? { key: editingItem.key } : {}),
        channel,
        chatId,
        chatType: formChatType,
        agentId: formAgentId || '_default',
        enabled: formEnabled,
        intervalMin: intervalNum,
        allDay: formAllDay,
        silentWhenEmpty: formSilentWhenEmpty,
        workStart: !formAllDay && formUseCustomWindow ? formWorkStart : '',
        workEnd: !formAllDay && formUseCustomWindow ? formWorkEnd : '',
        weekdaysOnly: !formAllDay && formUseCustomWindow ? formWeekdaysOnly : undefined,
        extraArgs: formExtraArgs.trim(),
      });
      if (!res.ok) {
        setFormError(res.error || '保存巡检任务失败');
        return;
      }
      setData(res);
      if (Array.isArray(res.schedules)) onSchedulesChanged?.(res.schedules);
      setEditorOpen(false);
      setFeedback({
        kind: 'ok',
        text: editingItem
          ? `已更新巡检任务配置${res.live ? '并实时生效' : '（启动/重启核心服务后生效）'}。`
          : `已新建定时巡检任务${res.live ? '并立即生效' : '（启动/重启核心服务后生效）'}。`,
      });
    } catch (e) {
      setFormError(`保存异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setFormSaving(false);
    }
  }

  async function handleToggle(item: PatrolScheduleItem, nextEnabled: boolean) {
    setBusyKey(item.key);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.togglePatrolSchedule({ key: item.key, enabled: nextEnabled });
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '切换定时巡检状态失败' });
        return;
      }
      setData(res);
      if (Array.isArray(res.schedules)) onSchedulesChanged?.(res.schedules);
      setFeedback({
        kind: 'ok',
        text: nextEnabled
          ? `已启动「${resolveChatDisplay(item).title}」定时巡检${res.item?.nextRunAt ? `（下次触发：${formatDateTime(res.item.nextRunAt)}）` : ''}。`
          : `已停止「${resolveChatDisplay(item).title}」定时巡检。`,
      });
    } catch (e) {
      setFeedback({ kind: 'danger', text: `切换状态异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusyKey('');
    }
  }

  async function handleRunNow(item: PatrolScheduleItem) {
    setBusyKey(item.key);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.runPatrolNow({ key: item.key });
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '触发单次巡检失败' });
        return;
      }
      setData(res);
      if (Array.isArray(res.schedules)) onSchedulesChanged?.(res.schedules);
      setFeedback({
        kind: 'ok',
        text: `已触发「${resolveChatDisplay(item).title}」执行一轮即时巡检，完成后将自动汇报结果。`,
      });
    } catch (e) {
      setFeedback({ kind: 'danger', text: `触发巡检异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusyKey('');
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.deletePatrolSchedule({ key: deleteTarget.key });
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '删除巡检任务失败' });
        return;
      }
      setData(res);
      if (Array.isArray(res.schedules)) onSchedulesChanged?.(res.schedules);
      setFeedback({ kind: 'ok', text: `已删除「${resolveChatDisplay(deleteTarget).title}」的巡检计划。` });
      setDeleteTarget(null);
    } catch (e) {
      setFeedback({ kind: 'danger', text: `删除异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setDeleting(false);
    }
  }

  const formSelectedConn = config.connections.find((c) => c.id === formAgentId);
  const formChannel = editingItem?.channel || formSelectedConn?.primaryChannel || config.system.channels[0] || 'weaver-oa';
  const filteredGroups = selectableGroups.filter((g) => g.channel === formChannel);

  return (
    <div className="stack">
      {/* 顶部概览与主操作 */}
      <div className="row-between">
        <div className="row-wrap" style={{ gap: 8 }}>
          <span className={`pill ${extensionLoaded ? 'ok' : 'warn'}`}>
            {extensionLoaded ? '调度器在线' : (isCoreRunning ? '需重启核心以加载扩展' : '核心未启动')}
          </span>
          <span className="secondary" style={{ fontSize: 13 }}>
            共 {schedules.length} 条计划 · 已开启 <strong>{activeCount}</strong> 条
            {runningCount > 0 && <> · <strong style={{ color: 'var(--accent-signal)' }}>{runningCount} 条执行中</strong></>}
            {' '}· 默认每 {defaults.intervalMin} 分钟（{defaults.weekdaysOnly ? '工作日 ' : '每天 '}{defaults.workStart}–{defaults.workEnd}）
          </span>
        </div>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('settings', 'modules')}>
            <Settings size={13} /> 默认策略
          </button>
          <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void loadAll()}>
            <RefreshCw size={13} /> 刷新
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}>
            <Plus size={14} /> 新建巡检任务
          </button>
        </div>
      </div>

      {/* 核心未运行或未加载扩展提醒 */}
      {!loading && !extensionLoaded && (
        <div className="alert warn">
          <div className="row-between">
            <div className="row" style={{ gap: 8 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>
                {isCoreRunning
                  ? '后台核心尚未加载最新「缺陷巡检」扩展，当前修改会保存到磁盘；重启后台服务后定时调度与「立即巡检」将立即可用。'
                  : '后台核心服务尚未启动，你仍可预设或修改巡检计划，启动核心服务后定时调度将自动运行。'}
              </span>
            </div>
            {isCoreRunning ? (
              <button type="button" className="btn btn-primary btn-sm" disabled={restarting} onClick={() => void onRestartCore()}>
                <RotateCcw size={13} /> {restarting ? '重启中...' : '重启核心生效'}
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" onClick={onStartCore}>
                <Play size={13} /> 启动核心服务
              </button>
            )}
          </div>
        </div>
      )}

      {feedback && <div className={`alert ${feedback.kind}`}>{feedback.text}</div>}

      {/* 任务列表 */}
      {loading && schedules.length === 0 ? (
        <div className="card">
          <div className="empty-state">正在读取缺陷巡检计划...</div>
        </div>
      ) : schedules.length === 0 ? (
        <div className="card">
          <div className="empty-state stack-sm" style={{ alignItems: 'center', padding: '40px 20px' }}>
            <Radar size={28} style={{ color: 'var(--text-muted)' }} />
            <div style={{ fontWeight: 600, fontSize: 14 }}>还没有配置定时巡检任务</div>
            <div className="muted" style={{ fontSize: 12.5, maxWidth: 460, textAlign: 'center' }}>
              你可以点击右上角「新建巡检任务」为指定群聊或私聊建立巡检计划，也可以在聊天中直接发送「开启自动巡检」创建。
            </div>
            <button type="button" className="btn btn-primary btn-sm" style={{ marginTop: 6 }} onClick={openCreateModal}>
              <Plus size={14} /> 新建第一个巡检任务
            </button>
          </div>
        </div>
      ) : (
        <div className="patrol-grid">
          {schedules.map((item) => {
            const chatDisplay = resolveChatDisplay(item);
            const robotName = resolveRobotDisplay(item);
            const platformLabel = PLATFORM_LABELS[item.channel as PlatformId] || item.channel;
            const lastStatus = formatLastStatusLabel(item.lastStatus);
            const isItemBusy = busyKey === item.key;

            return (
              <article key={item.key} className={`patrol-card ${item.enabled ? 'active' : ''}`}>
                <div className="patrol-card-head">
                  <div className="patrol-card-title-group">
                    <div className={`patrol-icon-badge ${item.running ? 'running' : (item.enabled ? 'active' : '')}`}>
                      <Radar size={16} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <strong className="patrol-card-title" title={chatDisplay.title}>{chatDisplay.title}</strong>
                        {formatStatusBadge(item)}
                      </div>
                      <div className="muted row-wrap" style={{ fontSize: 12, gap: 6, marginTop: 3 }}>
                        <span className="row" style={{ gap: 4 }}><Bot size={12} /> {robotName}</span>
                        <span>·</span>
                        <span>{platformLabel}</span>
                        <span>·</span>
                        <span className="mono">{chatDisplay.subtitle}</span>
                      </div>
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={item.enabled}
                    disabled={isItemBusy}
                    ariaLabel={`${item.enabled ? '停止' : '启动'} ${chatDisplay.title} 定时巡检`}
                    onChange={(next) => void handleToggle(item, next)}
                  />
                </div>

                <div className="patrol-meta-grid">
                  <div className="patrol-meta-item">
                    <span className="patrol-meta-label"><Clock size={12} /> 巡检频率</span>
                    <strong className="patrol-meta-value">每 {item.intervalMin} 分钟</strong>
                  </div>
                  <div className="patrol-meta-item">
                    <span className="patrol-meta-label"><CalendarClock size={12} /> 生效时段</span>
                    <strong className="patrol-meta-value">{item.windowDesc}</strong>
                  </div>
                  <div className="patrol-meta-item">
                    <span className="patrol-meta-label">上次触发</span>
                    <span className="patrol-meta-value mono">{formatDateTime(item.lastRunAt)}</span>
                  </div>
                  <div className="patrol-meta-item">
                    <span className="patrol-meta-label">下次巡检</span>
                    <span className="patrol-meta-value mono">{item.enabled ? formatDateTime(item.nextRunAt) : '未排期'}</span>
                  </div>
                </div>

                {(item.extraArgs || item.lastSummary || lastStatus) && (
                  <div className="patrol-summary-box">
                    {item.extraArgs && (
                      <div style={{ fontSize: 12 }}>
                        <span className="muted">附加范围：</span>
                        <span>{item.extraArgs}</span>
                      </div>
                    )}
                    {(item.lastSummary || lastStatus) && (
                      <div className="row-wrap" style={{ fontSize: 12, gap: 6 }}>
                        <span className="muted">最近结果：</span>
                        {lastStatus && <span className={`pill ${lastStatus.tone}`}>{lastStatus.text}</span>}
                        {item.lastSummary && (
                          <span>{item.lastSummary.replace(/\[PATROL_SILENT\]\s*/gi, '').trim()}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="patrol-card-foot">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={isItemBusy || item.running || !extensionLoaded}
                    title={
                      !extensionLoaded
                        ? '请先启动或重启核心服务以加载巡检扩展'
                        : (item.running ? '本轮巡检正在执行中' : '立即手动执行一轮巡检并汇报结果')
                    }
                    onClick={() => void handleRunNow(item)}
                  >
                    <Play size={13} />
                    {item.running ? '执行中...' : '执行一次'}
                  </button>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isItemBusy}
                      onClick={() => openEditModal(item)}
                    >
                      <Sliders size={13} /> 修改时间
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={isItemBusy}
                      aria-label={`删除 ${chatDisplay.title} 巡检任务`}
                      title="删除巡检任务"
                      onClick={() => setDeleteTarget(item)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 新建 / 编辑巡检任务弹窗 */}
      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        closeDisabled={formSaving}
        title={
          <>
            <Radar size={16} /> {editingItem ? '修改巡检时间与配置' : '新建定时巡检任务'}
          </>
        }
      >
        <div className="modal-body stack">
          {formError && (
            <div className="alert danger" role="alert" style={{ padding: '10px 12px' }}>
              {formError}
            </div>
          )}

          {!editingItem && (
            <>
              <div className="field">
                <label>执行巡检的机器人连接</label>
                <select
                  value={formAgentId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setFormAgentId(nextId);
                    const nextConn = config.connections.find((c) => c.id === nextId);
                    const nextPlat = nextConn?.primaryChannel || config.system.channels[0] || 'weaver-oa';
                    const matchedGroup = selectableGroups.find((g) => g.channel === nextPlat);
                    if (formChatType === 'group') {
                      setFormChatId(matchedGroup?.chatId || '');
                    }
                  }}
                >
                  {availableConnections.length === 0 ? (
                    <option value="_default">默认机器人</option>
                  ) : (
                    availableConnections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {getPlatformRobotName(c)} ({PLATFORM_LABELS[c.primaryChannel as PlatformId] || c.primaryChannel})
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="row-between">
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>汇报推送目标</div>
                  <div className="muted" style={{ fontSize: 12 }}>发现并处理缺陷后，自动将进展推送到所选群聊或私聊。</div>
                </div>
                <SegmentedControl
                  options={[
                    { value: 'group', label: '指定群聊' },
                    { value: 'private', label: '机器人私聊' },
                  ]}
                  value={formChatType}
                  onChange={(next) => {
                    setFormChatType(next);
                    if (next === 'private') {
                      setFormChatId('0');
                    } else {
                      setFormChatId(filteredGroups[0]?.chatId || '');
                    }
                  }}
                />
              </div>

              {formChatType === 'group' && (
                <div className="field">
                  <label>目标群聊</label>
                  {filteredGroups.length > 0 && (
                    <select
                      value={filteredGroups.some((g) => g.chatId === formChatId) ? formChatId : '__custom__'}
                      onChange={(e) => {
                        if (e.target.value !== '__custom__') setFormChatId(e.target.value);
                      }}
                    >
                      {filteredGroups.map((g) => (
                        <option key={g.key} value={g.chatId}>
                          {g.name} ({g.chatId})
                        </option>
                      ))}
                      <option value="__custom__">手动填写其他群 ID...</option>
                    </select>
                  )}
                  <input
                    value={formChatId}
                    onChange={(e) => setFormChatId(e.target.value)}
                    placeholder="输入目标群聊 ID（chatId）"
                    className="mono"
                  />
                </div>
              )}
            </>
          )}

          {editingItem && (
            <div className="binding-banner">
              <div className="row" style={{ gap: 6 }}>
                <MessageSquare size={14} />
                <strong>{resolveChatDisplay(editingItem).title}</strong>
              </div>
              <span className="muted" style={{ fontSize: 12 }}>
                {resolveRobotDisplay(editingItem)} · {PLATFORM_LABELS[editingItem.channel as PlatformId] || editingItem.channel}
              </span>
            </div>
          )}

          <div className="stack-sm">
            <div className="row-between">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>巡检频率（分钟）</div>
                <div className="muted" style={{ fontSize: 12 }}>支持点选预设或自定义 3 ~ 180 分钟。</div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <SegmentedControl
                  options={INTERVAL_PRESETS.map((m) => ({ value: m, label: `${m}分` }))}
                  value={INTERVAL_PRESETS.includes(formInterval) ? formInterval : ''}
                  onChange={setFormInterval}
                />
                <input
                  type="number"
                  min={3}
                  max={180}
                  value={formInterval}
                  onChange={(e) => setFormInterval(e.target.value.replace(/[^0-9]/g, ''))}
                  className="mono input-compact"
                  style={{ width: 72 }}
                  aria-label="自定义巡检间隔分钟数"
                />
              </div>
            </div>
          </div>

          <div className="switch-row">
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>生效时段模式</div>
              <div className="muted" style={{ fontSize: 12 }}>
                工作时段外静默跳过；选择全天将 7×24 小时持续轮询。
              </div>
            </div>
            <SegmentedControl
              options={[
                { value: 'work', label: '工作时段' },
                { value: 'allday', label: '全天 (7×24)' },
              ]}
              value={formAllDay ? 'allday' : 'work'}
              onChange={(v) => setFormAllDay(v === 'allday')}
            />
          </div>

          {!formAllDay && (
            <div className="patrol-window-box stack-sm">
              <div className="row-between">
                <div style={{ fontSize: 12.5 }}>
                  <strong>自定义本任务工作时段</strong>
                  <span className="muted" style={{ marginLeft: 8 }}>
                    {formUseCustomWindow ? '使用下方独立时段' : `沿用全局默认（${defaults.weekdaysOnly ? '工作日 ' : '每天 '}${defaults.workStart}–${defaults.workEnd}）`}
                  </span>
                </div>
                <ToggleSwitch
                  checked={formUseCustomWindow}
                  ariaLabel="自定义本任务工作时段"
                  onChange={setFormUseCustomWindow}
                />
              </div>

              {formUseCustomWindow && (
                <div className="field-grid">
                  <div className="field">
                    <label>开始时间</label>
                    <input
                      type="time"
                      value={formWorkStart}
                      onChange={(e) => setFormWorkStart(e.target.value)}
                      className="mono"
                    />
                  </div>
                  <div className="field">
                    <label>结束时间</label>
                    <input
                      type="time"
                      value={formWorkEnd}
                      onChange={(e) => setFormWorkEnd(e.target.value)}
                      className="mono"
                    />
                  </div>
                  <div className="row-between" style={{ gridColumn: '1 / -1' }}>
                    <span style={{ fontSize: 12.5 }}>仅工作日巡检（跳过周六、周日）</span>
                    <ToggleSwitch
                      checked={formWeekdaysOnly}
                      ariaLabel="仅工作日巡检"
                      onChange={setFormWeekdaysOnly}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="field">
            <label>附加巡检范围或说明（可选）</label>
            <input
              value={formExtraArgs}
              onChange={(e) => setFormExtraArgs(e.target.value)}
              placeholder="例如：仅巡检 OORS 项目，或指定 --project / --assignee 覆盖参数"
            />
          </div>

          <div className="switch-row">
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>无新缺陷时静默不发消息</div>
              <div className="muted" style={{ fontSize: 12 }}>
                默认关闭（每轮发送精简中文状态与下次巡检时间）；开启后仅在发现缺陷或需人工确认时推送。
              </div>
            </div>
            <ToggleSwitch checked={formSilentWhenEmpty} ariaLabel="无新缺陷时静默不发消息" onChange={setFormSilentWhenEmpty} />
          </div>

          <div className="switch-row">
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>保存后立即开启定时巡检</div>
              <div className="muted" style={{ fontSize: 12 }}>关闭则先保存计划，稍后可随时一键开启。</div>
            </div>
            <ToggleSwitch checked={formEnabled} ariaLabel="保存后立即开启定时巡检" onChange={setFormEnabled} />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn" disabled={formSaving} onClick={() => setEditorOpen(false)}>取消</button>
          <button type="button" className="btn btn-primary" disabled={formSaving} onClick={() => void handleSaveForm()}>
            {formSaving ? '保存中...' : (
              <>
                {editingItem ? <Save size={14} /> : <CheckCircle2 size={14} />}
                {editingItem ? '保存修改' : '创建巡检任务'}
              </>
            )}
          </button>
        </div>
      </Modal>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="删除巡检任务"
        description={
          deleteTarget
            ? <>确定要删除「<strong>{resolveChatDisplay(deleteTarget).title}</strong>」的定时巡检计划吗？</>
            : ''
        }
        detail="删除后将停止该会话的定时轮询（不会中断已在运行中的单轮任务，也不会影响机器人连接或历史聊天）。"
        confirmLabel={deleting ? '删除中...' : '确认删除'}
        danger
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
