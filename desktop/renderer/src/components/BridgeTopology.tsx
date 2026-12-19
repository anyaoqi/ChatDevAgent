import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  ChevronRight,
  ChevronsUpDown,
  Cpu,
  FolderGit2,
  Link2,
  Lock,
  Pause,
  Radio,
  Users,
} from 'lucide-react';
import type {
  ConfigurationSnapshot,
  ConnectionRuntimeStat,
  ConnectionView,
  DiscoveredToolsResult,
  NavRoute,
  SupervisorState,
} from '../types/desktop';
import {
  getPlatformRobotName,
  PLATFORM_LABELS,
  resolveLocalBotDisplay,
  toolNames,
  type PlatformId,
} from '../platforms';

export interface BridgeTopologyProps {
  config: ConfigurationSnapshot;
  runtime: SupervisorState;
  discovered: DiscoveredToolsResult | null;
  issueErrorsCount: number;
  issueWarningsCount: number;
  missingPlatform: boolean;
  showIssues: boolean;
  onToggleIssues: () => void;
  onNavigate: (route: NavRoute, subTab?: string) => void;
  onOpenWizard: (conn?: ConnectionView | null) => void;
}

interface CurveItem {
  id: string;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface TopologyGeometry {
  width: number;
  height: number;
  leftCurves: CurveItem[];
  rightCurves: CurveItem[];
}

function formatTime(ts?: number | string | null) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

function buildCubicPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(20, Math.abs(x2 - x1) * 0.54);
  const cx1 = roundCoord(x1 + dx);
  const cx2 = roundCoord(x2 - dx);
  return `M ${roundCoord(x1)} ${roundCoord(y1)} C ${cx1} ${roundCoord(y1)}, ${cx2} ${roundCoord(y2)}, ${roundCoord(x2)} ${roundCoord(y2)}`;
}

function getLatestStatTs(stat: ConnectionRuntimeStat | null | undefined): number {
  if (!stat) return 0;
  return Math.max(stat.lastInboundAt || 0, stat.lastPushAt || 0);
}

export function BridgeTopology({
  config,
  runtime,
  discovered,
  issueErrorsCount,
  issueWarningsCount,
  missingPlatform,
  showIssues,
  onToggleIssues,
  onNavigate,
  onOpenWizard,
}: BridgeTopologyProps) {
  const [expanded, setExpanded] = useState(true);
  const [showAllConns, setShowAllConns] = useState(false);
  const [hoveredConnId, setHoveredConnId] = useState<string | null>(null);
  const [hoveredAssistantKey, setHoveredAssistantKey] = useState<string | null>(null);
  const [geometry, setGeometry] = useState<TopologyGeometry>({
    width: 0,
    height: 0,
    leftCurves: [],
    rightCurves: [],
  });

  const canvasRef = useRef<HTMLDivElement>(null);
  const stageGridRef = useRef<HTMLDivElement>(null);
  const hubRef = useRef<HTMLDivElement>(null);
  const leftNodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const rightNodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastSigRef = useRef('');

  const snap = runtime.snapshot;
  const isRunning = runtime.status === 'running';
  const external = runtime.status === 'port_conflict' && runtime.portOwner?.isChatDevAgent;
  const runningCount = snap?.queue?.runningCount ?? 0;
  const pendingCount = snap?.queue?.pendingCount ?? 0;
  const locksCount = snap?.locks?.length ?? 0;
  const bgWatchCount = snap?.backgroundWatches?.length ?? 0;
  const enabledChannels = useMemo(() => config.channels.filter((ch) => ch.enabled), [config.channels]);
  const activeBackendId = config.system.agentBackend;
  const pipelineBusy = isRunning && !snap?.intake?.paused && (runningCount > 0 || pendingCount > 0);

  const busyConnIds = useMemo(
    () => new Set<string>([
      ...(snap?.queue?.running || []).map((j) => j.agentId),
      ...(snap?.activeTasks || []).map((t) => t.agentId),
    ]),
    [snap?.queue?.running, snap?.activeTasks],
  );

  const getConnStats = useCallback((connId: string): ConnectionRuntimeStat | null => (
    snap?.connectionStats?.[connId] || snap?.agents?.find((a) => a.id === connId)?.stats || null
  ), [snap]);

  const visibleConnections = useMemo(() => {
    if (config.connections.length <= 6 || showAllConns) {
      return config.connections;
    }
    return [...config.connections]
      .sort((a, b) => {
        const aBusy = busyConnIds.has(a.id) ? 1 : 0;
        const bBusy = busyConnIds.has(b.id) ? 1 : 0;
        if (aBusy !== bBusy) return bBusy - aBusy;
        const aTs = getLatestStatTs(getConnStats(a.id));
        const bTs = getLatestStatTs(getConnStats(b.id));
        if (aTs !== bTs) return bTs - aTs;
        const aEn = a.enabled && !a.draft ? 1 : 0;
        const bEn = b.enabled && !b.draft ? 1 : 0;
        return bEn - aEn;
      })
      .slice(0, 6);
  }, [config.connections, showAllConns, busyConnIds, getConnStats]);

  const boundAssistants = useMemo(() => {
    const byKey = new Map<string, {
      key: string;
      name: string;
      tool: string;
      botId: string;
      toolTag: string;
      bindings: ConnectionView[];
    }>();

    for (const conn of visibleConnections) {
      const botId = String(conn.localTarget?.botId || '').trim();
      const tool = String(conn.localTarget?.tool || '').trim();
      if (!botId) continue;
      const key = `${tool}:${botId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.bindings.push(conn);
        continue;
      }
      const display = resolveLocalBotDisplay(discovered, tool, botId, conn.localTarget.botMode);
      const modeTag = tool === 'mira'
        ? (conn.localTarget.botMode === 'session' ? '独立会话' : '聊天窗口')
        : '';
      byKey.set(key, {
        key,
        name: display.name,
        tool,
        botId,
        toolTag: [toolNames[tool] || tool, modeTag].filter(Boolean).join(' · '),
        bindings: [conn],
      });
    }
    return [...byKey.values()];
  }, [visibleConnections, discovered]);

  const latestActiveRoute = useMemo(() => {
    let best: { connId: string; assistantKey: string; robotName: string; assistantName: string; ts: number } | null = null;
    for (const conn of visibleConnections) {
      const stat = getConnStats(conn.id);
      const ts = getLatestStatTs(stat);
      if (!ts) continue;
      const tool = String(conn.localTarget?.tool || '').trim();
      const botId = String(conn.localTarget?.botId || '').trim();
      const assistantKey = botId ? `${tool}:${botId}` : '';
      const display = botId ? resolveLocalBotDisplay(discovered, tool, botId, conn.localTarget.botMode).name : '';
      if (!best || ts > best.ts) {
        best = {
          connId: conn.id,
          assistantKey,
          robotName: getPlatformRobotName(conn),
          assistantName: display || botId || '本地助手',
          ts,
        };
      }
    }
    return best;
  }, [visibleConnections, getConnStats, discovered]);

  // 计算当前应高亮的机器人连接与本地助手集合
  const { activeConnIds, activeAssistantKeys, hasExplicitHover } = useMemo(() => {
    const connSet = new Set<string>();
    const assistantSet = new Set<string>();
    const hoverActive = Boolean(hoveredConnId || hoveredAssistantKey);

    if (hoveredConnId) {
      connSet.add(hoveredConnId);
      const target = visibleConnections.find((c) => c.id === hoveredConnId);
      const botId = String(target?.localTarget?.botId || '').trim();
      const tool = String(target?.localTarget?.tool || '').trim();
      if (botId) assistantSet.add(`${tool}:${botId}`);
    } else if (hoveredAssistantKey) {
      assistantSet.add(hoveredAssistantKey);
      const matched = boundAssistants.find((a) => a.key === hoveredAssistantKey);
      for (const b of matched?.bindings || []) {
        connSet.add(b.id);
      }
    } else if (busyConnIds.size > 0) {
      for (const c of visibleConnections) {
        if (!busyConnIds.has(c.id)) continue;
        connSet.add(c.id);
        const botId = String(c.localTarget?.botId || '').trim();
        const tool = String(c.localTarget?.tool || '').trim();
        if (botId) assistantSet.add(`${tool}:${botId}`);
      }
    } else if (latestActiveRoute) {
      connSet.add(latestActiveRoute.connId);
      if (latestActiveRoute.assistantKey) assistantSet.add(latestActiveRoute.assistantKey);
    } else if (visibleConnections.length > 0) {
      const firstPrimary = visibleConnections.find((c) => c.enabled && !c.draft) || visibleConnections[0];
      connSet.add(firstPrimary.id);
      const botId = String(firstPrimary.localTarget?.botId || '').trim();
      const tool = String(firstPrimary.localTarget?.tool || '').trim();
      if (botId) assistantSet.add(`${tool}:${botId}`);
    }

    return {
      activeConnIds: connSet,
      activeAssistantKeys: assistantSet,
      hasExplicitHover: hoverActive,
    };
  }, [hoveredConnId, hoveredAssistantKey, visibleConnections, boundAssistants, busyConnIds, latestActiveRoute]);

  const activeConnIdsKey = [...activeConnIds].sort().join('|');
  const activeAssistantKeysKey = [...activeAssistantKeys].sort().join('|');
  const leftKeysKey = enabledChannels.length === 0
    ? 'no-channel'
    : visibleConnections.length === 0
      ? 'no-conn'
      : visibleConnections.map((c) => c.id).join('|');
  const rightKeysKey = boundAssistants.length === 0
    ? 'no-assistant'
    : boundAssistants.map((a) => a.key).join('|');

  const measureGeometry = useCallback(() => {
    const canvas = canvasRef.current;
    const hub = hubRef.current;
    if (!canvas || !hub) return;

    const cRect = canvas.getBoundingClientRect();
    if (cRect.width < 520 || cRect.height < 20) {
      if (lastSigRef.current !== 'empty') {
        lastSigRef.current = 'empty';
        setGeometry({ width: 0, height: 0, leftCurves: [], rightCurves: [] });
      }
      return;
    }

    const hRect = hub.getBoundingClientRect();
    if (hRect.width < 10) return;

    const hubLeftX = roundCoord(hRect.left - cRect.left);
    const hubRightX = roundCoord(hRect.right - cRect.left);
    const hubMidY = roundCoord(hRect.top - cRect.top + hRect.height / 2);

    const leftCurves: CurveItem[] = [];
    for (const [id, el] of leftNodeRefs.current.entries()) {
      if (!el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4) continue;
      const x1 = roundCoord(r.right - cRect.left);
      const y1 = roundCoord(r.top - cRect.top + r.height / 2);
      if (hubLeftX - x1 < 8) continue;
      leftCurves.push({
        id,
        x1,
        y1,
        x2: hubLeftX,
        y2: hubMidY,
        d: buildCubicPath(x1, y1, hubLeftX, hubMidY),
      });
    }

    const rightCurves: CurveItem[] = [];
    for (const [id, el] of rightNodeRefs.current.entries()) {
      if (!el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4) continue;
      const x2 = roundCoord(r.left - cRect.left);
      const y2 = roundCoord(r.top - cRect.top + r.height / 2);
      if (x2 - hubRightX < 8) continue;
      rightCurves.push({
        id,
        x1: hubRightX,
        y1: hubMidY,
        x2,
        y2,
        d: buildCubicPath(hubRightX, hubMidY, x2, y2),
      });
    }

    const nextGeom: TopologyGeometry = {
      width: roundCoord(cRect.width),
      height: roundCoord(cRect.height),
      leftCurves,
      rightCurves,
    };
    const sig = JSON.stringify(nextGeom);
    if (sig !== lastSigRef.current) {
      lastSigRef.current = sig;
      setGeometry(nextGeom);
    }
  }, []);

  useLayoutEffect(() => {
    if (!expanded) return;
    let raf1 = 0;
    let raf2 = 0;
    const schedule = () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        measureGeometry();
        raf2 = requestAnimationFrame(measureGeometry);
      });
    };

    measureGeometry();
    schedule();

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(schedule)
      : null;
    if (ro && canvasRef.current) ro.observe(canvasRef.current);
    if (ro && stageGridRef.current) ro.observe(stageGridRef.current);
    if (ro && hubRef.current) ro.observe(hubRef.current);

    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [expanded, showAllConns, leftKeysKey, rightKeysKey, activeConnIdsKey, activeAssistantKeysKey, snap?.syncedAt, measureGeometry]);

  const setLeftRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el) leftNodeRefs.current.set(id, el);
    else leftNodeRefs.current.delete(id);
  };

  const setRightRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el) rightNodeRefs.current.set(id, el);
    else rightNodeRefs.current.delete(id);
  };

  const listenHost = snap?.host ?? config.system.host;
  const listenPort = snap?.port ?? config.system.port;
  const enabledConnCount = config.connections.filter((c) => c.enabled && !c.draft).length;
  const platformSummary = enabledChannels.length === 0
    ? '未启用平台'
    : enabledChannels.map((ch) => PLATFORM_LABELS[ch.id as PlatformId] || ch.name).join('、');

  const subtitleText = snap?.intake?.paused
    ? '已暂停接收新消息 · 悬停任意机器人或助手可查看绑定链路。'
    : (runningCount > 0 || pendingCount > 0)
      ? `当前 ${runningCount} 项任务处理中、${pendingCount} 项排队中 · 悬停或点击节点可查看对应配置。`
      : latestActiveRoute
        ? `最近活跃路由：${latestActiveRoute.robotName} → ${latestActiveRoute.assistantName}（${formatTime(latestActiveRoute.ts)}）· 悬停节点可切换高亮链路。`
        : '悬停任意平台机器人或本地助手可高亮完整路由链路，点击节点跳转对应配置。';

  let hubStatusLabel = '未启动';
  let hubStatusTone: 'ok' | 'warn' | 'signal' | 'idle' = 'idle';
  if (external) {
    hubStatusLabel = '外部运行';
    hubStatusTone = 'warn';
  } else if (runtime.status === 'port_conflict') {
    hubStatusLabel = '端口占用';
    hubStatusTone = 'warn';
  } else if (snap?.intake?.paused) {
    hubStatusLabel = '已暂停接单';
    hubStatusTone = 'warn';
  } else if (isRunning && runningCount > 0) {
    hubStatusLabel = `处理中 ${runningCount}`;
    hubStatusTone = 'signal';
  } else if (isRunning) {
    hubStatusLabel = '运行中';
    hubStatusTone = 'ok';
  }

  const renderLeftCurves = () => {
    const inactive: CurveItem[] = [];
    const active: Array<CurveItem & { busy: boolean }> = [];
    for (const curve of geometry.leftCurves) {
      if (activeConnIds.has(curve.id)) {
        active.push({ ...curve, busy: busyConnIds.has(curve.id) && isRunning && !snap?.intake?.paused });
      } else {
        inactive.push(curve);
      }
    }
    return (
      <>
        {inactive.map((c) => (
          <path
            key={`l-${c.id}`}
            d={c.d}
            className={`topo-curve${hasExplicitHover ? ' dimmed' : ''}`}
          />
        ))}
        {active.map((c) => (
          <g key={`la-${c.id}`}>
            <path d={c.d} className="topo-curve active" />
            {c.busy && <path d={c.d} className="topo-curve-flow" />}
            <circle cx={c.x1} cy={c.y1} r={2.8} className="topo-anchor active" />
            <circle cx={c.x2} cy={c.y2} r={2.4} className="topo-anchor active" />
          </g>
        ))}
      </>
    );
  };

  const renderRightCurves = () => {
    const inactive: CurveItem[] = [];
    const active: Array<CurveItem & { busy: boolean }> = [];
    for (const curve of geometry.rightCurves) {
      if (activeAssistantKeys.has(curve.id)) {
        const assistant = boundAssistants.find((a) => a.key === curve.id);
        const busy = Boolean(assistant?.bindings.some((b) => busyConnIds.has(b.id)) && isRunning && !snap?.intake?.paused);
        active.push({ ...curve, busy });
      } else {
        inactive.push(curve);
      }
    }
    return (
      <>
        {inactive.map((c) => (
          <path
            key={`r-${c.id}`}
            d={c.d}
            className={`topo-curve${hasExplicitHover ? ' dimmed' : ''}`}
          />
        ))}
        {active.map((c) => (
          <g key={`ra-${c.id}`}>
            <path d={c.d} className="topo-curve active" />
            {c.busy && <path d={c.d} className="topo-curve-flow" />}
            <circle cx={c.x1} cy={c.y1} r={2.4} className="topo-anchor active" />
            <circle cx={c.x2} cy={c.y2} r={2.8} className="topo-anchor active" />
          </g>
        ))}
      </>
    );
  };

  return (
    <section className="pipeline-strip" aria-label="实时桥接拓扑">
      <div className="pipeline-head">
        <div className="topo-head-stack">
          <div className="pipeline-head-left">
            <span className="pipeline-title">
              <span className={`pulse-dot ${pipelineBusy ? 'ok live' : isRunning ? 'ok' : 'idle'}`} />
              实时桥接拓扑
            </span>
            <span className="topo-head-count">启用 {enabledConnCount} 条</span>
            <div className="pipeline-asset-links">
              <button type="button" className="pipeline-chip-link" onClick={() => onNavigate('connections')}>
                <Link2 size={12} /> 连接 <strong>{config.connections.length}</strong>
              </button>
              <button type="button" className="pipeline-chip-link" onClick={() => onNavigate('groups')}>
                <Users size={12} /> 群聊 <strong>{config.groups.length}</strong>
              </button>
              <button type="button" className="pipeline-chip-link" onClick={() => onNavigate('projects')}>
                <FolderGit2 size={12} /> 项目 <strong>{config.projects.length}</strong>
              </button>
            </div>
          </div>
          <div className="topo-subtitle">{subtitleText}</div>
        </div>

        <div className="pipeline-head-right">
          {!missingPlatform && (issueErrorsCount || issueWarningsCount) > 0 && (
            <button
              type="button"
              className={`btn btn-xs ${issueErrorsCount ? 'btn-danger' : ''}`}
              onClick={onToggleIssues}
            >
              {issueErrorsCount ? `${issueErrorsCount} 项待修复` : `${issueWarningsCount} 条提醒`}
              {showIssues ? ' · 收起' : ' · 查看'}
            </button>
          )}
          <span className="mono">同步于 {formatTime(runtime.updatedAt)}</span>
          <button
            type="button"
            className="btn btn-xs topo-toggle-btn"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
          >
            <ChevronsUpDown size={12} />
            {expanded ? '收起' : '展开'}
          </button>
        </div>
      </div>

      {!expanded ? (
        <div className="topo-collapsed-summary">
          <span>
            平台机器人：{platformSummary} · {config.connections.length} 个 → 本地服务 <span className="mono">:{listenPort}</span>（{hubStatusLabel}）→ 本地助手：已绑定 {boundAssistants.length} 个
          </span>
        </div>
      ) : (
        <>
          <div ref={canvasRef} className="topo-canvas">
            {geometry.width > 0 && geometry.height > 0 && (
              <svg
                className="topo-svg"
                width={geometry.width}
                height={geometry.height}
                viewBox={`0 0 ${geometry.width} ${geometry.height}`}
                aria-hidden="true"
              >
                {renderLeftCurves()}
                {renderRightCurves()}
              </svg>
            )}

            <div ref={stageGridRef} className="topo-stage-grid">
              {/* 左列：平台机器人 */}
              <div className="topo-col topo-col-left">
                <div className="topo-col-caption">
                  <Radio size={12} />
                  <span>平台机器人</span>
                  {enabledChannels.length === 1 && (
                    <span className="topo-col-sub">{PLATFORM_LABELS[enabledChannels[0].id as PlatformId] || enabledChannels[0].name}</span>
                  )}
                </div>

                {enabledChannels.length === 0 ? (
                  <button
                    ref={setLeftRef('no-channel')}
                    type="button"
                    className="topo-robot-card"
                    onClick={() => onNavigate('settings', 'platforms')}
                  >
                    <div className="topo-robot-top">
                      <span className="topo-dot idle" />
                      <span className="topo-robot-name">尚未启用平台，点击前往设置</span>
                    </div>
                  </button>
                ) : visibleConnections.length === 0 ? (
                  <button
                    ref={setLeftRef('no-conn')}
                    type="button"
                    className="topo-robot-card"
                    onClick={() => onOpenWizard(null)}
                  >
                    <div className="topo-robot-top">
                      <span className="topo-dot idle" />
                      <span className="topo-robot-name">暂无连接，点击新建</span>
                    </div>
                  </button>
                ) : (
                  visibleConnections.map((conn) => {
                    const robotName = getPlatformRobotName(conn);
                    const platformLabel = PLATFORM_LABELS[conn.primaryChannel as PlatformId] || conn.primaryChannel;
                    const chInfo = config.channels.find((c) => c.id === conn.primaryChannel);
                    const liveCh = snap?.channels.find((s) => s.id === conn.primaryChannel);
                    const expiredCnt = Number((liveCh?.details as { expiredCount?: number } | null)?.expiredCount || 0);
                    const isPaused = Boolean(snap?.intake?.paused || snap?.intake?.pausedAgents?.includes(conn.id));
                    const isBusy = busyConnIds.has(conn.id);
                    const isActive = activeConnIds.has(conn.id);
                    const isDimmed = hasExplicitHover && !isActive;

                    let dotTone: 'ok' | 'warn' | 'signal' | 'idle' = 'idle';
                    let stateClass = '';
                    let stateLabel = '未启动';

                    if (conn.draft) {
                      dotTone = 'warn';
                      stateClass = 'warn';
                      stateLabel = '待完成';
                    } else if (!conn.enabled) {
                      dotTone = 'idle';
                      stateLabel = '已停用';
                    } else if (conn.issues.length > 0 || (chInfo && chInfo.missingRequired.length > 0)) {
                      dotTone = 'warn';
                      stateClass = 'warn';
                      stateLabel = '待完善';
                    } else if (isBusy) {
                      dotTone = 'signal';
                      stateClass = 'signal';
                      stateLabel = '处理中';
                    } else if (isPaused) {
                      dotTone = 'warn';
                      stateClass = 'warn';
                      stateLabel = '已暂停';
                    } else if (isRunning && liveCh) {
                      if (liveCh.status === 'error') {
                        dotTone = 'warn';
                        stateClass = 'danger';
                        stateLabel = '异常';
                      } else if (liveCh.authenticated === false || expiredCnt > 0) {
                        dotTone = 'warn';
                        stateClass = 'warn';
                        stateLabel = expiredCnt > 0 ? `${expiredCnt} 群过期` : '待连接';
                      } else {
                        dotTone = 'ok';
                        stateClass = 'ok';
                        stateLabel = '在线';
                      }
                    }

                    return (
                      <button
                        key={conn.id}
                        ref={setLeftRef(conn.id)}
                        type="button"
                        className={`topo-robot-card${isActive ? ' active' : ''}${isDimmed ? ' dimmed' : ''}`}
                        onMouseEnter={() => setHoveredConnId(conn.id)}
                        onMouseLeave={() => setHoveredConnId((prev) => (prev === conn.id ? null : prev))}
                        onFocus={() => setHoveredConnId(conn.id)}
                        onBlur={() => setHoveredConnId((prev) => (prev === conn.id ? null : prev))}
                        onClick={() => onNavigate('channels', conn.primaryChannel)}
                      >
                        <div className="topo-robot-top">
                          <span className={`topo-dot ${dotTone}${isActive ? ' filled' : ''}`} />
                          <Bot size={13} className="topo-node-icon" />
                          <span className="topo-robot-name">{robotName}</span>
                        </div>
                        <div className="topo-robot-meta">
                          <span>{platformLabel}</span>
                          <span className={`topo-state-lbl ${stateClass}`}>{stateLabel}</span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {/* 中列：本地服务枢纽卡 */}
              <div className="topo-col topo-col-center">
                <div
                  ref={hubRef}
                  className={`topo-hub-card${pipelineBusy ? ' busy' : isRunning ? ' running' : ''}`}
                >
                  <img className="topo-hub-logo" src={new URL('../../../build/icon.png', import.meta.url).href} alt="" />
                  <div className="topo-hub-title">本地服务</div>
                  <div className="topo-hub-addr mono" title={snap?.pid ? `进程 PID ${snap.pid}` : undefined}>
                    {listenHost}:{listenPort}
                  </div>
                  <button
                    type="button"
                    className={`topo-hub-pill ${hubStatusTone}`}
                    onClick={() => onNavigate('settings', 'network')}
                    title="查看服务与网络配置"
                  >
                    <span>{hubStatusLabel}</span>
                    <ChevronRight size={12} />
                  </button>
                  <div className="topo-hub-stats" title={snap?.locks?.[0] ? `持有锁：${snap.locks[0].name}` : undefined}>
                    <div>
                      <strong className={`mono${runningCount > 0 ? ' signal' : ''}`}>{runningCount}</strong>
                      <span>处理</span>
                    </div>
                    <div>
                      <strong className="mono">{pendingCount}</strong>
                      <span>排队</span>
                    </div>
                    <div>
                      <strong className="mono">{locksCount}</strong>
                      <span>{locksCount > 0 ? <Lock size={9} style={{ verticalAlign: -1 }} /> : null}锁</span>
                    </div>
                    <div>
                      <strong className="mono">{bgWatchCount}</strong>
                      <span>{snap?.intake?.paused ? <Pause size={9} style={{ verticalAlign: -1 }} /> : null}等待</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 右列：已绑定本地助手 */}
              <div className="topo-col topo-col-right">
                <div className="topo-col-caption">
                  <Cpu size={12} />
                  <span>本地助手</span>
                  <span className="topo-col-sub">
                    {boundAssistants.length > 0
                      ? `${toolNames[activeBackendId] || activeBackendId} · 已绑定 ${boundAssistants.length} 个`
                      : (toolNames[activeBackendId] || activeBackendId)}
                  </span>
                </div>

                {boundAssistants.length === 0 ? (
                  <button
                    ref={setRightRef('no-assistant')}
                    type="button"
                    className="topo-assistant-card"
                    onClick={() => onNavigate('connections')}
                  >
                    <div className="topo-assistant-head">
                      <span className="topo-assistant-id">
                        <span className="topo-dot idle" />
                        <span className="topo-assistant-name">暂无已绑定助手，点击前往连接管理</span>
                      </span>
                    </div>
                  </button>
                ) : (
                  boundAssistants.map((item) => {
                    const busyJob = (snap?.queue?.running || []).find((j) =>
                      item.bindings.some((b) => b.id === j.agentId),
                    ) || (snap?.activeTasks || []).find((t) =>
                      item.bindings.some((b) => b.id === t.agentId),
                    );
                    const isBusy = Boolean(busyJob) || item.bindings.some((b) => busyConnIds.has(b.id));
                    const hasEnabled = item.bindings.some((b) => b.enabled && !b.draft);
                    const isActive = activeAssistantKeys.has(item.key);
                    const isDimmed = hasExplicitHover && !isActive;

                    let latestStat: ConnectionRuntimeStat | null = null;
                    let latestTs = 0;
                    for (const b of item.bindings) {
                      const st = getConnStats(b.id);
                      const ts = getLatestStatTs(st);
                      if (st && ts >= latestTs) {
                        latestStat = st;
                        latestTs = ts;
                      }
                    }

                    const groupKeys = new Set<string>();
                    for (const b of item.bindings) {
                      for (const g of b.linkedGroups || []) {
                        groupKeys.add(g.key);
                      }
                    }
                    const groupCount = groupKeys.size;
                    const robotNames = item.bindings.map((b) => getPlatformRobotName(b));

                    const dotTone = isBusy ? 'signal' : (hasEnabled ? 'ok' : 'idle');
                    const rightLabel = isBusy
                      ? '处理中'
                      : latestTs > 0
                        ? `最近 ${formatTime(latestTs)} · ${groupCount} 群`
                        : hasEnabled
                          ? `已绑定 · ${groupCount} 群`
                          : '已停用';
                    const showSub = isActive || isBusy;

                    return (
                      <button
                        key={item.key}
                        ref={setRightRef(item.key)}
                        type="button"
                        className={`topo-assistant-card${isActive ? ' active' : ''}${isDimmed ? ' dimmed' : ''}`}
                        onMouseEnter={() => setHoveredAssistantKey(item.key)}
                        onMouseLeave={() => setHoveredAssistantKey((prev) => (prev === item.key ? null : prev))}
                        onFocus={() => setHoveredAssistantKey(item.key)}
                        onBlur={() => setHoveredAssistantKey((prev) => (prev === item.key ? null : prev))}
                        onClick={() => onNavigate('agents')}
                      >
                        <div className="topo-assistant-head">
                          <span className="topo-assistant-id">
                            <span className={`topo-dot ${dotTone}${isActive ? ' filled' : ''}`} />
                            <Cpu size={13} className="topo-node-icon" />
                            <span className="topo-assistant-name">{item.name}</span>
                            {item.toolTag && <span className="topo-tool-tag">{item.toolTag}</span>}
                          </span>
                          <span className={`topo-state-lbl ${isBusy ? 'signal' : (hasEnabled ? 'ok' : '')}`}>
                            {rightLabel}
                          </span>
                        </div>
                        {showSub && (
                          <div className="topo-assistant-sub">
                            {busyJob ? (
                              <span className="topo-sub-signal">正在处理：{busyJob.summary}</span>
                            ) : latestStat?.lastSummary ? (
                              <span>最近动态：{latestStat.lastSummary}</span>
                            ) : (
                              <span>绑定机器人：{robotNames.join('、')} · 关联 {groupCount} 个群</span>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {config.connections.length > 6 && (
            <div className="topo-more-row">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setShowAllConns((v) => !v)}
              >
                {showAllConns ? '仅显示重点 6 条连接' : `展开全部 ${config.connections.length} 条连接`}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
