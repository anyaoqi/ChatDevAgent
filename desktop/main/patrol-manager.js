const fs = require('node:fs');
const path = require('node:path');
const { requireCore } = require('./runtime-paths');
const {
  buildHomePaths,
  readConfiguration,
  atomicWriteFile,
} = requireCore('src/configuration');

function normalizeHHMM(str) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return '';
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function parseHHMM(str, fallbackMinutes) {
  const norm = normalizeHHMM(str);
  if (!norm) return fallbackMinutes;
  const [hh, mm] = norm.split(':').map(Number);
  return hh * 60 + mm;
}

function isWithinWorkWindow(now, { startMin, endMin, weekdaysOnly }) {
  if (weekdaysOnly) {
    const day = now.getDay();
    if (day === 0 || day === 6) return false;
  }
  const curMin = now.getHours() * 60 + now.getMinutes();
  return curMin >= startMin && curMin <= endMin;
}

function computeNextRunAt(fromTs, intervalMin, allDay, windowCfg) {
  const intervalMs = intervalMin * 60 * 1000;
  let candidate = fromTs + intervalMs;
  if (allDay) return candidate;
  const maxProbe = fromTs + 8 * 24 * 60 * 60 * 1000;
  while (candidate <= maxProbe) {
    const d = new Date(candidate);
    if (isWithinWorkWindow(d, windowCfg)) return candidate;
    const nextStart = new Date(d);
    nextStart.setHours(Math.floor(windowCfg.startMin / 60), windowCfg.startMin % 60, 0, 0);
    if (nextStart.getTime() <= candidate) {
      nextStart.setDate(nextStart.getDate() + 1);
    }
    candidate = nextStart.getTime();
  }
  return fromTs + intervalMs;
}

function makeKey(channel, chatId, agentId) {
  return `${channel || 'unknown'}|${chatId || 'default'}|${agentId || '_default'}`;
}

function readDefaultsAndPath(homeDir) {
  const cfg = readConfiguration(homeDir, { includePreviews: false });
  const paths = buildHomePaths(homeDir);
  const dataDir = cfg?.system?.dataDir || paths.dataDir;
  const storePath = path.join(dataDir, 'autofix-patrol-schedules.json');
  const rawInterval = Number(cfg?.env?.PATROL_DEFAULT_INTERVAL_MIN?.value || 10);
  const intervalMin = Number.isInteger(rawInterval) && rawInterval >= 3 && rawInterval <= 180 ? rawInterval : 10;
  const workStart = normalizeHHMM(cfg?.env?.PATROL_WORK_START?.value || '09:30') || '09:30';
  const workEnd = normalizeHHMM(cfg?.env?.PATROL_WORK_END?.value || '18:30') || '18:30';
  const weekdaysOnly = cfg?.env?.PATROL_WEEKDAYS_ONLY?.value !== '0';
  const extensionEnabledInConfig = Boolean(cfg?.system?.extensions?.includes('autofix-patrol'));
  return {
    storePath,
    extensionEnabledInConfig,
    defaults: {
      intervalMin,
      workStart,
      workEnd,
      weekdaysOnly,
    },
  };
}

function readDiskList(storePath) {
  try {
    if (!fs.existsSync(storePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((x) => x && x.channel && x.chatId) : [];
  } catch {
    return [];
  }
}

function serializeOfflineItem(item, defaults) {
  const ws = normalizeHHMM(item.workStart) || defaults.workStart;
  const we = normalizeHHMM(item.workEnd) || defaults.workEnd;
  const wd = typeof item.weekdaysOnly === 'boolean' ? item.weekdaysOnly : defaults.weekdaysOnly;
  return {
    ...item,
    key: makeKey(item.channel, item.chatId, item.agentId),
    running: false,
    silentWhenEmpty: Boolean(item.silentWhenEmpty),
    lastSummary: item.lastSummary ? String(item.lastSummary).replace(/\[PATROL_SILENT\]\s*/gi, '').trim() : '',
    effectiveWorkStart: ws,
    effectiveWorkEnd: we,
    effectiveWeekdaysOnly: wd,
    windowDesc: item.allDay ? '全天（7×24）' : `${wd ? '工作日 ' : '每天 '}${ws}–${we}`,
  };
}

function buildOfflineListResponse(homeDir, coreRunning) {
  const { storePath, defaults, extensionEnabledInConfig } = readDefaultsAndPath(homeDir);
  const list = readDiskList(storePath)
    .map((item) => serializeOfflineItem(item, defaults))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  return {
    ok: true,
    live: false,
    extensionLoaded: false,
    coreRunning: Boolean(coreRunning),
    extensionEnabledInConfig,
    defaults,
    schedules: list,
  };
}

async function tryLiveControl(supervisor, action, params) {
  if (!supervisor || supervisor.status !== 'running' || typeof supervisor.invokeExtensionControl !== 'function') {
    return { available: false, response: null };
  }
  try {
    const res = await supervisor.invokeExtensionControl('autofix-patrol', action, params, action === 'runNow' ? 15000 : 8000);
    if (res && res.code === 'CONTROL_NOT_AVAILABLE') {
      return { available: false, response: res };
    }
    return {
      available: true,
      response: {
        ...res,
        live: true,
        extensionLoaded: true,
        coreRunning: true,
      },
    };
  } catch (e) {
    return {
      available: false,
      response: { ok: false, error: e?.message || '核心控制通信异常' },
    };
  }
}

async function listPatrolSchedules(homeDir, supervisor) {
  const live = await tryLiveControl(supervisor, 'list', {});
  if (live.available && live.response) return live.response;
  return buildOfflineListResponse(homeDir, supervisor?.status === 'running');
}

async function upsertPatrolSchedule(homeDir, supervisor, payload = {}) {
  const live = await tryLiveControl(supervisor, 'upsert', payload);
  if (live.available && live.response) return live.response;

  const { storePath, defaults } = readDefaultsAndPath(homeDir);
  const channel = String(payload.channel || 'weaver-oa').trim() || 'weaver-oa';
  const chatType = payload.chatType === 'private' ? 'private' : 'group';
  const chatId = String(payload.chatId !== undefined && payload.chatId !== null && String(payload.chatId).trim() !== ''
    ? payload.chatId
    : (chatType === 'private' ? '0' : '')).trim();
  const agentId = String(payload.agentId || '_default').trim() || '_default';
  if (!chatId) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '请指定目标群聊 ID（私聊可留空默认 0）' };
  }
  const rawInterval = Number(payload.intervalMin ?? defaults.intervalMin);
  if (!Number.isInteger(rawInterval) || rawInterval < 3 || rawInterval > 180) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '巡检间隔必须为 3~180 之间的整数分钟' };
  }
  const customStart = payload.workStart !== undefined ? normalizeHHMM(payload.workStart) : undefined;
  const customEnd = payload.workEnd !== undefined ? normalizeHHMM(payload.workEnd) : undefined;
  if (payload.workStart && !customStart) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '工作时段开始时间须为 HH:MM 格式（如 09:30）' };
  }
  if (payload.workEnd && !customEnd) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '工作时段结束时间须为 HH:MM 格式（如 18:30）' };
  }

  const list = readDiskList(storePath);
  const byKey = new Map(list.map((x) => [makeKey(x.channel, x.chatId, x.agentId), x]));
  const key = makeKey(channel, chatId, agentId);
  const prevKey = payload.key ? String(payload.key) : key;
  const prev = byKey.get(key) || (prevKey ? byKey.get(prevKey) : null) || {};
  if (prevKey && prevKey !== key) byKey.delete(prevKey);

  const enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : (prev.enabled !== false);
  const allDay = payload.allDay !== undefined ? Boolean(payload.allDay) : Boolean(prev.allDay);
  const silentWhenEmpty = payload.silentWhenEmpty !== undefined ? Boolean(payload.silentWhenEmpty) : Boolean(prev.silentWhenEmpty);
  const nextItem = {
    channel,
    chatId,
    chatType,
    agentId,
    enabled,
    intervalMin: rawInterval,
    allDay,
    silentWhenEmpty,
    extraArgs: payload.extraArgs !== undefined ? String(payload.extraArgs || '').trim() : String(prev.extraArgs || ''),
    createdBy: prev.createdBy || '桌面端',
    updatedAt: Date.now(),
    lastRunAt: prev.lastRunAt || 0,
    lastFinishedAt: prev.lastFinishedAt || 0,
    lastStatus: prev.lastStatus || '',
    lastSummary: prev.lastSummary || '',
    nextRunAt: 0,
    meta: { ...(prev.meta || {}), ...(agentId !== '_default' ? { agentId } : {}) },
  };
  if (customStart !== undefined) {
    if (customStart) nextItem.workStart = customStart;
  } else if (prev.workStart) {
    nextItem.workStart = prev.workStart;
  }
  if (customEnd !== undefined) {
    if (customEnd) nextItem.workEnd = customEnd;
  } else if (prev.workEnd) {
    nextItem.workEnd = prev.workEnd;
  }
  if (typeof payload.weekdaysOnly === 'boolean') {
    nextItem.weekdaysOnly = payload.weekdaysOnly;
  } else if (typeof prev.weekdaysOnly === 'boolean') {
    nextItem.weekdaysOnly = prev.weekdaysOnly;
  }

  if (enabled) {
    const ws = normalizeHHMM(nextItem.workStart) || defaults.workStart;
    const we = normalizeHHMM(nextItem.workEnd) || defaults.workEnd;
    const wd = typeof nextItem.weekdaysOnly === 'boolean' ? nextItem.weekdaysOnly : defaults.weekdaysOnly;
    nextItem.nextRunAt = computeNextRunAt(Date.now(), nextItem.intervalMin, allDay, {
      startMin: parseHHMM(ws, 9 * 60 + 30),
      endMin: parseHHMM(we, 18 * 60 + 30),
      weekdaysOnly: wd,
    });
  }

  byKey.set(key, nextItem);
  atomicWriteFile(storePath, JSON.stringify([...byKey.values()], null, 2) + '\n');
  const res = buildOfflineListResponse(homeDir, supervisor?.status === 'running');
  return { ...res, item: serializeOfflineItem(nextItem, defaults) };
}

async function togglePatrolSchedule(homeDir, supervisor, payload = {}) {
  const live = await tryLiveControl(supervisor, 'toggle', payload);
  if (live.available && live.response) return live.response;

  const { storePath, defaults } = readDefaultsAndPath(homeDir);
  const key = String(payload.key || '').trim();
  const list = readDiskList(storePath);
  const idx = list.findIndex((x) => makeKey(x.channel, x.chatId, x.agentId) === key);
  if (idx < 0) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到巡检任务：${key}` };
  }
  const item = { ...list[idx] };
  const nextEnabled = Boolean(payload.enabled);
  item.enabled = nextEnabled;
  item.updatedAt = Date.now();
  if (nextEnabled) {
    const ws = normalizeHHMM(item.workStart) || defaults.workStart;
    const we = normalizeHHMM(item.workEnd) || defaults.workEnd;
    const wd = typeof item.weekdaysOnly === 'boolean' ? item.weekdaysOnly : defaults.weekdaysOnly;
    item.nextRunAt = computeNextRunAt(Date.now(), item.intervalMin || defaults.intervalMin, Boolean(item.allDay), {
      startMin: parseHHMM(ws, 9 * 60 + 30),
      endMin: parseHHMM(we, 18 * 60 + 30),
      weekdaysOnly: wd,
    });
  } else {
    item.nextRunAt = 0;
  }
  list[idx] = item;
  atomicWriteFile(storePath, JSON.stringify(list, null, 2) + '\n');
  const res = buildOfflineListResponse(homeDir, supervisor?.status === 'running');
  return { ...res, item: serializeOfflineItem(item, defaults) };
}

async function runPatrolNow(homeDir, supervisor, payload = {}) {
  const live = await tryLiveControl(supervisor, 'runNow', payload);
  if (live.available && live.response) return live.response;
  const running = supervisor?.status === 'running';
  return {
    ok: false,
    code: running ? 'EXTENSION_NOT_LOADED' : 'CORE_NOT_RUNNING',
    error: running
      ? '后台核心尚未加载「缺陷巡检」扩展，请先重启后台服务后再执行单次巡检。'
      : '后台核心服务未运行，请先启动后台服务后再执行单次巡检。',
  };
}

async function deletePatrolSchedule(homeDir, supervisor, payload = {}) {
  const live = await tryLiveControl(supervisor, 'delete', payload);
  if (live.available && live.response) return live.response;

  const { storePath } = readDefaultsAndPath(homeDir);
  const key = String(payload.key || '').trim();
  const list = readDiskList(storePath);
  const nextList = list.filter((x) => makeKey(x.channel, x.chatId, x.agentId) !== key);
  if (nextList.length === list.length) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到巡检任务：${key}` };
  }
  atomicWriteFile(storePath, JSON.stringify(nextList, null, 2) + '\n');
  return buildOfflineListResponse(homeDir, supervisor?.status === 'running');
}

module.exports = {
  listPatrolSchedules,
  upsertPatrolSchedule,
  togglePatrolSchedule,
  runPatrolNow,
  deletePatrolSchedule,
};
