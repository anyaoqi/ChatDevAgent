const fs = require('node:fs');
const path = require('node:path');

const MAX_RECENT_EVENTS = 100;
const MAX_TRACES = 50;

function readMiraBackgroundWatches(config) {
  const file = config?.dataDir ? path.join(config.dataDir, 'mira-watches.json') : '';
  if (!file || !fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const now = Date.now();
    return Object.entries(parsed)
      .map(([key, rec]) => ({
        key,
        agentId: rec?.delivery?.agentId || '',
        channel: rec?.delivery?.channel || '',
        chatId: rec?.delivery?.chatId || '',
        room: rec?.room || '',
        startedAt: rec?.startedAt || rec?.createdAt || null,
        expiresAt: rec?.expiresAt || rec?.hardDeadline || null,
        summary: String(rec?.delivery?.question || '').slice(0, 80),
      }))
      .filter((w) => !w.expiresAt || Number(w.expiresAt) > now);
  } catch {
    return [];
  }
}

function createRuntimeState({ instanceId, startedAt = Date.now(), homeCtx, config }) {
  const recentEvents = [];
  const traces = new Map();
  const connectionStats = new Map();
  let serviceState = 'starting';
  let lastError = null;
  const listeners = new Set();

  function touchConnectionStat(agentId, patch = {}) {
    const key = String(agentId || '_default');
    const prev = connectionStats.get(key) || {
      agentId: key,
      lastInboundAt: null,
      lastPushAt: null,
      lastPushStatus: 'none',
      lastPushError: '',
      lastStage: '',
      lastSummary: '',
      lastChatId: '',
    };
    connectionStats.set(key, { ...prev, ...patch });
  }

  function emitChange(reason, patch = {}) {
    const payload = {
      reason,
      serviceState,
      ts: Date.now(),
      ...patch,
    };
    for (const fn of listeners) {
      try {
        fn(payload);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  function setServiceState(next, err = null) {
    serviceState = next;
    lastError = err;
    emitChange('service_state', { error: err });
  }

  function recordEvent(ev = {}) {
    const item = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      ts: Date.now(),
      traceId: ev.traceId || '',
      stage: String(ev.stage || 'info'),
      level: String(ev.level || 'info'),
      channel: ev.channel || '',
      agentId: ev.agentId || '',
      chatId: ev.chatId || '',
      summary: String(ev.summary || '').slice(0, 240),
      reason: ev.reason || '',
      ...(ev.actionHint ? { actionHint: ev.actionHint } : {}),
      ...(ev.pushStatus ? { pushStatus: ev.pushStatus } : {}),
      ...(ev.pushError ? { pushError: ev.pushError } : {}),
      ...(ev.capture ? { capture: ev.capture } : {}),
    };

    if (item.traceId) {
      let tr = traces.get(item.traceId);
      if (!tr) {
        tr = {
          traceId: item.traceId,
          startedAt: item.ts,
          updatedAt: item.ts,
          channel: item.channel,
          agentId: item.agentId,
          chatId: item.chatId,
          level: item.level,
          latestStage: item.stage,
          latestSummary: item.summary,
          actionHint: item.actionHint || '',
          steps: [],
        };
        traces.set(item.traceId, tr);
        if (traces.size > MAX_TRACES) {
          const oldestKey = traces.keys().next().value;
          if (oldestKey) traces.delete(oldestKey);
        }
      }
      tr.updatedAt = item.ts;
      if (item.channel && !tr.channel) tr.channel = item.channel;
      if (item.agentId) tr.agentId = item.agentId;
      if (item.chatId && !tr.chatId) tr.chatId = item.chatId;
      tr.latestStage = item.stage;
      tr.latestSummary = item.summary;
      if (item.actionHint) tr.actionHint = item.actionHint;
      if (item.level === 'error' || (item.level === 'warning' && tr.level !== 'error')) {
        tr.level = item.level;
      }
      tr.steps.push({
        at: item.at,
        ts: item.ts,
        stage: item.stage,
        level: item.level,
        summary: item.summary,
        reason: item.reason,
        pushStatus: item.pushStatus || '',
      });
    }
    if (item.stage === 'inbound' || item.stage === 'verify_capture') {
      touchConnectionStat(item.agentId, {
        lastInboundAt: item.ts,
        lastStage: item.stage,
        lastSummary: item.summary,
        lastChatId: item.chatId || '',
      });
    } else if (item.stage === 'push') {
      touchConnectionStat(item.agentId, {
        lastPushAt: item.ts,
        lastPushStatus: ev.pushStatus || 'none',
        lastPushError: ev.pushError || '',
        lastStage: item.stage,
        lastSummary: item.summary,
        lastChatId: item.chatId || '',
      });
    } else if (item.agentId && ['queue', 'running', 'completed', 'ignored'].includes(item.stage)) {
      touchConnectionStat(item.agentId, {
        lastStage: item.stage,
        lastSummary: item.summary,
        lastChatId: item.chatId || '',
      });
    }
    recentEvents.unshift(item);
    if (recentEvents.length > MAX_RECENT_EVENTS) {
      recentEvents.length = MAX_RECENT_EVENTS;
    }
    emitChange(item.stage === 'verify_capture' ? 'verify_capture' : 'event', {
      event: item,
      ...(ev.capture ? { capture: ev.capture } : {}),
    });
    return item;
  }

  function onStateChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function buildSnapshot({
    engine,
    channelRegistry,
    trackerRegistry,
    extensionRegistry,
    agentManager,
    taskRegistry,
    lockManager,
    httpServer,
    storage,
    backendRunner,
  } = {}) {
    const queue = engine && typeof engine.getQueueStatus === 'function'
      ? engine.getQueueStatus()
      : { runningCount: 0, pendingCount: 0, running: [], pending: [], paused: false, pausedAgents: [] };
    const tasks = taskRegistry ? taskRegistry.list({ status: 'running' }) : [];
    const locks = lockManager ? lockManager.list() : [];
    const agents = agentManager ? agentManager.load().map((a) => {
      const stat = connectionStats.get(a.id) || null;
      return {
        id: a.id,
        name: a.name,
        enabled: a.enabled !== false,
        draft: Boolean(a.draft),
        backend: a.overrides?.agentBackend || config.agentBackend,
        channels: Object.fromEntries(
          Object.entries(a.channels || {}).map(([cid, cfg]) => [
            cid,
            { uid: cfg.uid || '', name: cfg.name || '', webhookPath: cfg.webhookPath || '' },
          ]),
        ),
        maxConcurrent: a.maxConcurrent,
        paused: Array.isArray(queue.pausedAgents) && queue.pausedAgents.includes(a.id),
        stats: stat,
      };
    }) : [];

    return {
      instanceId,
      pid: process.pid,
      managed: Boolean(homeCtx?.isManaged),
      homeDir: config.homeDir || config.coreDir,
      serviceState,
      lastError,
      startedAt,
      syncedAt: Date.now(),
      host: config.host,
      port: config.port,
      backend: config.agentBackend,
      backendSummary: backendRunner && typeof backendRunner.describeActive === 'function' ? backendRunner.describeActive() : '',
      pushEnabled: config.pushEnabled,
      requireMention: config.requireMention,
      conflictStrategy: config.conflictStrategy || 'auto',
      channels: channelRegistry ? channelRegistry.list().map((ch) => {
        const live = typeof ch.getStatus === 'function' ? ch.getStatus() : null;
        return {
          id: ch.id,
          name: ch.name,
          transport: ch.transport || 'webhook',
          status: live?.state || 'active',
          authenticated: live?.authenticated ?? true,
          lastInboundAt: live?.lastInboundAt || null,
          lastError: live?.lastError || '',
          details: live?.details || null,
        };
      }) : [],
      trackers: trackerRegistry ? trackerRegistry.listIds() : [],
      extensions: extensionRegistry ? extensionRegistry.listIds() : [],
      webhookRoutes: httpServer && typeof httpServer.listWebhookRoutes === 'function' ? httpServer.listWebhookRoutes() : [],
      agents,
      intake: {
        paused: Boolean(queue.paused),
        pausedAgents: queue.pausedAgents || [],
      },
      queue: {
        runningCount: queue.runningCount || 0,
        pendingCount: queue.pendingCount || 0,
        running: (queue.running || []).map((j) => ({
          channel: j.channel,
          chatId: j.chatId,
          agentId: j.agentId || '',
          startedAt: j.startedAt,
          projects: j.projects || [],
          summary: String(j.quoteSummary || j.question || '').slice(0, 80),
        })),
        pending: (queue.pending || []).map((j) => ({
          channel: j.channel,
          chatId: j.chatId,
          agentId: j.agentId || '',
          enqueuedAt: j.enqueuedAt || null,
          summary: String(j.quoteSummary || j.question || '').slice(0, 80),
        })),
      },
      activeTasks: tasks.map((t) => ({
        id: t.id,
        agentId: t.agentId,
        channel: t.channel,
        chatId: t.chatId,
        branch: t.branch || '',
        status: t.status,
        summary: t.summary || '',
        updatedAt: t.updatedAt,
      })),
      locks: locks.map((l) => ({
        name: l.name,
        owner: l.owner,
        acquiredAt: l.acquiredAt,
        expiresAt: l.expiresAt,
      })),
      knownGroups: storage ? storage.listHistoryKeys().length : 0,
      knownSessions: storage ? storage.getSessionCount() : 0,
      backgroundWatches: readMiraBackgroundWatches(config),
      verifyProbe: engine && typeof engine.getVerifyProbe === 'function' ? engine.getVerifyProbe() : { active: false },
      connectionStats: Object.fromEntries(connectionStats.entries()),
      recentTraces: [...traces.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30),
      recentEvents: recentEvents.slice(0, 40),
    };
  }

  return {
    instanceId,
    setServiceState,
    getServiceState: () => serviceState,
    recordEvent,
    onStateChange,
    buildSnapshot,
  };
}

module.exports = { createRuntimeState };
