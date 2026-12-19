// 敏捷缺陷定时巡检调度器（配合 autofix-patrol Skill）
// 通过通用 register(ctx) 扩展协议接入消息宿主，按群维护定时巡检计划与静默防重入控制。
//
// 群内指令（@机器人 后发送）：
//   开启巡检 [间隔分钟] [全天] [补充说明]   | /patrol on
//   停止巡检 / 关闭巡检                    | /patrol off
//   巡检状态                               | /patrol status
//   立即巡检                               | /patrol now
//
// 可选环境变量：
//   PATROL_DEFAULT_INTERVAL_MIN=10   默认间隔（分钟，范围 3~180）
//   PATROL_WORK_START=09:30          默认工作时段开始（HH:MM）
//   PATROL_WORK_END=18:30            默认工作时段结束（HH:MM）
//   PATROL_WEEKDAYS_ONLY=1           是否默认仅工作日（1=周一至周五，0=每天）

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

let safeAtomicWriteFile = null;
let spawnCapture = null;
try {
  ({ safeAtomicWriteFile, spawnCapture } = require('../../../../../core/src/utils'));
} catch { /* 独立 skill 目录拷贝后运行时的降级兼容 */ }

const SILENT_TOKEN = '[PATROL_SILENT]';
const TICK_MS = 15 * 1000;
const INFLIGHT_TIMEOUT_MS = 40 * 60 * 1000;

function parseAdevAuthOutput(code, stdout, stderr, errMessage = '') {
  if (code !== 0) {
    const errText = (stderr || stdout || errMessage).trim();
    const notFound = /not recognized|command not found|ENOENT|不是内部或外部命令/i.test(errText);
    return {
      ok: false,
      reason: notFound ? 'not_installed' : 'unauthenticated',
      message: notFound
        ? '本机未安装 adev CLI'
        : '本机 adev 尚未登录或 API Key 无效',
    };
  }
  try {
    const s = stdout.indexOf('{');
    const e = stdout.lastIndexOf('}');
    const obj = (s >= 0 && e > s) ? JSON.parse(stdout.slice(s, e + 1)) : null;
    if (!obj || (!obj.id && !obj.username && !obj.nickname)) {
      return { ok: false, reason: 'unauthenticated', message: '本机 adev 尚未登录或返回身份为空' };
    }
    const label = obj.nickname && obj.username
      ? `${obj.nickname} (${obj.username})`
      : (obj.nickname || obj.username || `#${obj.id}`);
    return { ok: true, user: { id: obj.id, username: obj.username, nickname: obj.nickname }, label };
  } catch {
    return { ok: false, reason: 'unauthenticated', message: '无法解析 adev 身份信息，请重新登录' };
  }
}

async function checkAdevAuth(timeoutMs = 6000) {
  if (typeof spawnCapture === 'function') {
    const res = await spawnCapture('adev', ['me', '--json'], { timeoutMs, label: 'adev' });
    if (res.timedOut) {
      return { ok: false, reason: 'timeout', message: '检查 adev 登录态超时（请确认网络及 adev CLI 可用）' };
    }
    if (!res.ok && res.code === -1 && /ENOENT|未找到|无法解包/i.test(res.error || '')) {
      return { ok: false, reason: 'not_installed', message: `未找到 adev 命令（${res.error || 'ENOENT'}）` };
    }
    return parseAdevAuthOutput(res.code, res.stdout || '', res.stderr || '', res.error || '');
  }

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    const child = spawn('adev', ['me', '--json'], { shell: false, windowsHide: true });
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch { /* 忽略 */ }
      resolve({ ok: false, reason: 'timeout', message: '检查 adev 登录态超时（请确认网络及 adev CLI 可用）' });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, reason: 'not_installed', message: `未找到 adev 命令（${e.message}）` });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(parseAdevAuthOutput(code, stdout, stderr));
    });
  });
}

function buildAuthGuideText(authRes) {
  return [
    `⚠️ **无法启动敏捷巡检**：${authRes.message || '尚未登录敏捷系统'}`,
    '',
    '首次使用请先在本机终端完成身份配置（二选一）：',
    '1. 交互登录：`adev login`',
    '2. 配置 API Key：`adev config set-token <你的API_KEY>`',
    '',
    '配置完成后可运行 `adev me --json` 验证，再回到群里重新触发即可。',
  ].join('\n');
}

function parseHHMM(str, fallbackMinutes) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallbackMinutes;
  return hh * 60 + mm;
}

function formatTime(ts) {
  if (!ts) return '暂无';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isWithinWorkWindow(now, { startMin, endMin, weekdaysOnly }) {
  if (weekdaysOnly) {
    const day = now.getDay(); // 0=Sun, 6=Sat
    if (day === 0 || day === 6) return false;
  }
  const curMin = now.getHours() * 60 + now.getMinutes();
  return curMin >= startMin && curMin <= endMin;
}

function computeNextRunAt(fromTs, intervalMin, allDay, windowCfg) {
  const intervalMs = intervalMin * 60 * 1000;
  let candidate = fromTs + intervalMs;
  if (allDay) return candidate;
  // 最多向前探测 8 天找到下一个落在工作时段的时间点
  const maxProbe = fromTs + 8 * 24 * 60 * 60 * 1000;
  while (candidate <= maxProbe) {
    const d = new Date(candidate);
    if (isWithinWorkWindow(d, windowCfg)) return candidate;
    // 跳转到当天或次日工作开始时间
    const nextStart = new Date(d);
    nextStart.setHours(Math.floor(windowCfg.startMin / 60), windowCfg.startMin % 60, 0, 0);
    if (nextStart.getTime() <= candidate) {
      nextStart.setDate(nextStart.getDate() + 1);
    }
    candidate = nextStart.getTime();
  }
  return fromTs + intervalMs;
}

function parseStartArgs(rawArgs, defaultIntervalMin) {
  let intervalMin = defaultIntervalMin;
  let allDay = false;
  const extras = [];
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (/^(全天|7x24|24h|allday|always)$/i.test(tok)) {
      allDay = true;
      continue;
    }
    const minMatch = tok.match(/^(\d{1,3})(?:分钟|分|min|m)?$/i);
    if (minMatch) {
      const n = Number(minMatch[1]);
      if (n >= 3 && n <= 180) {
        intervalMin = n;
        continue;
      }
    }
    extras.push(tok);
  }
  return { intervalMin, allDay, extraArgs: extras.join(' ') };
}

function inferWorkspaceHint(groupCtx) {
  const repos = [];
  for (const proj of (groupCtx?.resolvedProjects || [])) {
    for (const r of (proj.repos || [])) {
      if (r && r.path) repos.push(path.resolve(r.path));
    }
  }
  if (!repos.length) return '';
  if (repos.length === 1) return repos[0];
  // 多个仓库位于同一父目录（如 D:\Project\OORS\...）时优先用公共父目录作为工作区
  const parents = [...new Set(repos.map((p) => path.dirname(p)))];
  return parents.length === 1 ? parents[0] : repos[0];
}

function buildPatrolPrompt({ workspaceHint, extraArgs, silentMode }) {
  const lines = ['使用 autofix-patrol skill 执行一轮敏捷系统缺陷巡检。'];
  if (workspaceHint) {
    lines.push(`目标工作区：${workspaceHint}`);
  }
  if (extraArgs) {
    lines.push(`附加要求：${extraArgs}`);
  }
  if (silentMode) {
    lines.push(`注意：若本轮无新缺陷、非工作时段或上一轮尚未结束，请只回复一行「${SILENT_TOKEN} 巡检：无新缺陷（队列 0）」，不要解释流程（系统会自动静默不打扰群聊）。只有发现并处理了缺陷或需要人工确认时才输出简明中文汇总。`);
  } else {
    lines.push('这是人工手动触发的即时巡检，完成后请用简明中文汇总本轮结果（无新缺陷也请如实回复一行）。');
  }
  return lines.join('\n');
}

function sanitizeMetaForPersist(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  for (const k of ['agentId', 'botId', 'botName', 'groupName', 'roomName']) {
    if (meta[k] !== undefined && meta[k] !== null && meta[k] !== '') out[k] = meta[k];
  }
  return out;
}

module.exports = {
  id: 'autofix-patrol',
  name: '群内开关定时巡检插件',

  async register(ctx) {
    const config = ctx.config;
    const groupManager = ctx.services?.groupManager;
    const defaultIntervalMin = Math.max(3, Math.min(180, Number(process.env.PATROL_DEFAULT_INTERVAL_MIN || 10) || 10));
    const windowCfg = {
      startMin: parseHHMM(process.env.PATROL_WORK_START || '09:30', 9 * 60 + 30),
      endMin: parseHHMM(process.env.PATROL_WORK_END || '18:30', 18 * 60 + 30),
      weekdaysOnly: process.env.PATROL_WEEKDAYS_ONLY !== '0',
    };
    const windowDesc = `${windowCfg.weekdaysOnly ? '工作日 ' : '每天 '}${process.env.PATROL_WORK_START || '09:30'}–${process.env.PATROL_WORK_END || '18:30'}`;

    const dataDir = config.dataDir || config.logDir;
    const storePath = path.join(dataDir, 'autofix-patrol-schedules.json');
    if (!fs.existsSync(storePath)) {
      const legacyCandidates = [
        config.legacyTempDir && path.join(config.legacyTempDir, 'autofix-patrol-schedules.json'),
        config.logDir && path.join(config.logDir, 'autofix-patrol-schedules.json'),
      ].filter((p) => p && path.resolve(p) !== path.resolve(storePath));
      for (const oldPath of legacyCandidates) {
        if (fs.existsSync(oldPath)) {
          try {
            fs.mkdirSync(path.dirname(storePath), { recursive: true });
            fs.copyFileSync(oldPath, storePath);
            console.log(`[autofix-patrol] 已迁移巡检配置: ${oldPath} -> ${storePath}`);
            break;
          } catch { /* 忽略 */ }
        }
      }
    }
    const schedules = new Map();
    const inFlight = new Map(); // key -> { startedAt, manual }

    function makeKey(channel, chatId, agentId) {
      return `${channel || 'unknown'}|${chatId || 'default'}|${agentId || '_default'}`;
    }

    function loadSchedules() {
      try {
        if (!fs.existsSync(storePath)) return;
        const raw = fs.readFileSync(storePath, 'utf8');
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return;
        const now = Date.now();
        for (const item of list) {
          if (!item || !item.channel || !item.chatId) continue;
          const key = makeKey(item.channel, item.chatId, item.agentId);
          // 重启恢复时避免积压立刻暴击，重新计算下一次触发点
          if (item.enabled && (!item.nextRunAt || item.nextRunAt < now)) {
            item.nextRunAt = computeNextRunAt(now, item.intervalMin || defaultIntervalMin, Boolean(item.allDay), windowCfg);
          }
          schedules.set(key, item);
        }
      } catch (e) {
        console.error('[autofix-patrol] 读取巡检配置失败:', e.message);
      }
    }

    function saveSchedules() {
      const payload = JSON.stringify([...schedules.values()], null, 2);
      try {
        if (typeof safeAtomicWriteFile === 'function') {
          safeAtomicWriteFile(storePath, payload);
          return;
        }
        fs.mkdirSync(path.dirname(storePath), { recursive: true });
        const tmp = `${storePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
        try {
          fs.writeFileSync(tmp, payload, 'utf8');
          fs.renameSync(tmp, storePath);
        } catch (err) {
          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 忽略 */ }
          throw err;
        }
      } catch (e) {
        console.error('[autofix-patrol] 保存巡检配置失败:', e.message);
      }
    }

    function isRunning(key) {
      const state = inFlight.get(key);
      if (!state) return false;
      if (Date.now() - state.startedAt > INFLIGHT_TIMEOUT_MS) {
        inFlight.delete(key);
        return false;
      }
      return true;
    }

    async function triggerPatrol(item, { manual = false, extraArgsOverride = '' } = {}) {
      const key = makeKey(item.channel, item.chatId, item.agentId);
      if (isRunning(key)) {
        return { ok: false, reason: 'already_running' };
      }

      const now = Date.now();
      const groupCtx = groupManager ? groupManager.resolveGroupContext(item.chatId, item.channel) : null;
      const workspaceHint = inferWorkspaceHint(groupCtx);
      const effectiveExtras = extraArgsOverride || item.extraArgs || '';
      const prompt = buildPatrolPrompt({
        workspaceHint,
        extraArgs: effectiveExtras,
        silentMode: !manual,
      });

      inFlight.set(key, { startedAt: now, manual });
      item.lastRunAt = now;
      if (!manual && item.enabled) {
        item.nextRunAt = computeNextRunAt(now, item.intervalMin, Boolean(item.allDay), windowCfg);
      }
      saveSchedules();

      const res = await ctx.onMessage({
        channel: item.channel,
        chatType: item.chatType || 'group',
        chatId: item.chatId,
        senderId: 'autofix-patrol',
        senderName: '定时巡检',
        text: prompt,
        mentioned: true,
        atUsers: [],
        agentId: item.agentId && item.agentId !== '_default' ? item.agentId : '',
        dedupeSeed: `patrol:${key}:${now}`,
        meta: {
          ...(item.meta || {}),
          internalJob: true,
          suppressReceipt: !manual,
          suppressQuoteHeader: true,
          suppressErrorPush: !manual,
          silentToken: manual ? '' : SILENT_TOKEN,
          silentPattern: manual ? '' : '^巡检[：:]\\s*(无新缺陷|非工作时段|上一轮仍在进行)',
          patrolKey: key,
          patrolManual: manual,
        },
      });

      if (!res || res.accepted === false) {
        inFlight.delete(key);
        return { ok: false, reason: res?.reason || 'rejected' };
      }
      return { ok: true };
    }

    // 1. 开启定时巡检
    ctx.registerCommand(['开启巡检', '开启自动巡检', '挂机修bug', '挂机修 bug', '/patrol on'], async ({
      channel, chatId, chatType, senderName, senderId, agent, meta, args, reply,
    }) => {
      const auth = await checkAdevAuth();
      if (!auth.ok) {
        await reply(buildAuthGuideText(auth), { markdown: true });
        return true;
      }

      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      const { intervalMin, allDay, extraArgs } = parseStartArgs(args, defaultIntervalMin);
      const now = Date.now();
      const prev = schedules.get(key) || {};
      const nextRunAt = computeNextRunAt(now, intervalMin, allDay, windowCfg);

      const item = {
        channel,
        chatId,
        chatType: chatType || 'group',
        agentId,
        enabled: true,
        intervalMin,
        allDay,
        extraArgs,
        createdBy: senderName || senderId || 'unknown',
        updatedAt: now,
        lastRunAt: prev.lastRunAt || 0,
        lastFinishedAt: prev.lastFinishedAt || 0,
        lastStatus: prev.lastStatus || '',
        lastSummary: prev.lastSummary || '',
        nextRunAt,
        meta: sanitizeMetaForPersist(meta),
      };
      schedules.set(key, item);
      saveSchedules();

      const lines = [
        '✅ **已开启本群定时巡检**（`autofix-patrol`）',
        `· 敏捷身份：${auth.label}`,
        `· 频率：每 **${intervalMin}** 分钟一次`,
        `· 时段：${allDay ? '全天（7×24）' : windowDesc}`,
        `· 下次巡检：${formatTime(nextRunAt)}`,
      ];
      if (extraArgs) lines.push(`· 附加范围：${extraArgs}`);
      lines.push('· 策略：无新缺陷静默不刷屏，有修复进展或需人工确认时自动推送本群（发送「停止巡检」可随时关闭）。');

      console.log(`[autofix-patrol] 开启定时巡检 key=${key} user=${auth.label} interval=${intervalMin}m allDay=${allDay} next=${formatTime(nextRunAt)}`);
      await reply(lines.join('\n'), { markdown: true });
      return true;
    });

    // 2. 停止定时巡检
    ctx.registerCommand(['停止巡检', '关闭巡检', '暂停巡检', '/patrol off'], async ({
      channel, chatId, agent, reply,
    }) => {
      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      const item = schedules.get(key);
      if (!item || !item.enabled) {
        await reply('本群当前未开启定时巡检。', { markdown: false });
        return true;
      }
      item.enabled = false;
      item.nextRunAt = 0;
      item.updatedAt = Date.now();
      saveSchedules();
      console.log(`[autofix-patrol] 停止定时巡检 key=${key}`);
      await reply('🛑 已停止本群定时巡检（如当前有正在进行中的一轮巡检，会自然跑完不强杀）。', { markdown: false });
      return true;
    });

    // 3. 查询巡检状态（秒回，不耗大模型 Token）
    ctx.registerCommand(['巡检状态', '/patrol status'], async ({
      channel, chatId, agent, reply,
    }) => {
      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      const item = schedules.get(key);
      if (!item) {
        await reply(`📋 本群尚未开启定时巡检。\n发送「开启巡检」即可按默认每 ${defaultIntervalMin} 分钟（${windowDesc}）开始自动巡检。`, { markdown: false });
        return true;
      }
      const running = isRunning(key);
      const lines = [
        '📋 **本群定时巡检状态**',
        `· 开关：${item.enabled ? '🟢 已开启' : '⚪ 已停止'}${running ? '（⏳ 本轮执行中）' : ''}`,
        `· 频率：每 ${item.intervalMin} 分钟 | 时段：${item.allDay ? '全天（7×24）' : windowDesc}`,
        `· 上次触发：${formatTime(item.lastRunAt)}`,
        `· 下次巡检：${item.enabled ? formatTime(item.nextRunAt) : '未排期'}`,
      ];
      if (item.extraArgs) lines.push(`· 附加范围：${item.extraArgs}`);
      if (item.lastSummary) lines.push(`· 最近结果：${item.lastSummary}`);
      await reply(lines.join('\n'), { markdown: true });
      return true;
    });

    // 4. 立即执行一轮巡检（不影响定时开关，结果必回报）
    ctx.registerCommand(['立即巡检', '/patrol now'], async ({
      channel, chatId, chatType, senderName, senderId, agent, meta, args, reply,
    }) => {
      const auth = await checkAdevAuth();
      if (!auth.ok) {
        await reply(buildAuthGuideText(auth), { markdown: true });
        return true;
      }

      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      let item = schedules.get(key);
      if (!item) {
        item = {
          channel,
          chatId,
          chatType: chatType || 'group',
          agentId,
          enabled: false,
          intervalMin: defaultIntervalMin,
          allDay: false,
          extraArgs: '',
          createdBy: senderName || senderId || 'unknown',
          updatedAt: Date.now(),
          lastRunAt: 0,
          lastFinishedAt: 0,
          lastStatus: '',
          lastSummary: '',
          nextRunAt: 0,
          meta: sanitizeMetaForPersist(meta),
        };
        schedules.set(key, item);
      } else {
        item.meta = { ...(item.meta || {}), ...sanitizeMetaForPersist(meta) };
      }

      const res = await triggerPatrol(item, { manual: true, extraArgsOverride: args });
      if (!res.ok) {
        await reply(res.reason === 'already_running'
          ? '⏳ 本群上一轮巡检还在执行中，请稍候完成后再试。'
          : `⚠️ 无法触发即时巡检（${res.reason}）。`, { markdown: false });
        return true;
      }
      await reply('🔍 已触发一轮即时巡检，结果出来后我会立即汇报。', { markdown: false });
      return true;
    });

    // 5. 监听巡检执行完成，释放防重入锁并记录结果摘要
    ctx.on('afterReply', async (res) => {
      const key = res?.meta?.patrolKey;
      if (!key) return;
      inFlight.delete(key);
      const item = schedules.get(key);
      if (!item) return;
      item.lastFinishedAt = Date.now();
      if (res.error) {
        item.lastStatus = 'error';
        item.lastSummary = `执行异常：${String(res.error).slice(0, 80)}`;
      } else if (res.suppressed) {
        item.lastStatus = 'silent';
        item.lastSummary = String(res.answer || '无新缺陷').replace(SILENT_TOKEN, '').trim().slice(0, 80);
      } else {
        item.lastStatus = 'reported';
        item.lastSummary = String(res.answer || '已完成巡检').replace(/\s+/g, ' ').trim().slice(0, 80);
      }
      saveSchedules();
    });

    // 6. 恢复已持久化计划并启动托管定时器（dispose 时自动清理）
    loadSchedules();
    const enabledCount = [...schedules.values()].filter((s) => s.enabled).length;
    console.log(`[autofix-patrol] 群内定时巡检插件已加载（恢复 ${enabledCount} 个活跃计划，默认 ${defaultIntervalMin} 分钟 / ${windowDesc}）`);

    ctx.setInterval(async () => {
      const now = Date.now();
      const nowDate = new Date(now);
      for (const item of schedules.values()) {
        if (!item.enabled) continue;
        if (!item.nextRunAt || now < item.nextRunAt) continue;
        if (!item.allDay && !isWithinWorkWindow(nowDate, windowCfg)) {
          item.nextRunAt = computeNextRunAt(now, item.intervalMin, false, windowCfg);
          saveSchedules();
          continue;
        }
        const key = makeKey(item.channel, item.chatId, item.agentId);
        if (isRunning(key)) {
          // 上一轮未结束，延后一个周期避免堆叠
          item.nextRunAt = computeNextRunAt(now, item.intervalMin, Boolean(item.allDay), windowCfg);
          saveSchedules();
          console.log(`[autofix-patrol] 上一轮仍在进行，跳过本轮 key=${key}`);
          continue;
        }
        try {
          console.log(`[autofix-patrol] 到点触发定时巡检 key=${key}`);
          await triggerPatrol(item, { manual: false });
        } catch (e) {
          inFlight.delete(key);
          console.error(`[autofix-patrol] 触发定时巡检异常 key=${key}:`, e.message);
        }
      }
    }, TICK_MS);
  },
};
