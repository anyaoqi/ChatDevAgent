// 敏捷缺陷定时巡检调度器（配合 autofix-patrol Skill）
// 通过通用 register(ctx) 扩展协议接入消息宿主，按群维护定时巡检计划与静默防重入控制。
//
// 群内 / 私聊指令（群里 @机器人 后发送，私聊直接发送）：
//   开启巡检 / 开启自动巡检 [间隔分钟] [全天] [补充说明] | /patrol on
//   停止巡检 / 停止自动巡检 / 关闭巡检                  | /patrol off
//   巡检状态 / 自动巡检状态 / 巡检开了吗                | /patrol status
//   立即巡检 / 现在巡检一次 / 跑一轮巡检                | /patrol now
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
const SILENT_PATTERN = '^(?:✅\\s*)?(?:缺陷)?巡检(?:完成)?[：:]\\s*(?:当前)?无新(?:增待处理)?缺陷|^(?:⏭️?\\s*|⏳\\s*)?(?:缺陷)?巡检(?:跳过)?[：:]\\s*(?:当前)?(?:非工作时段|不在工作时段|上一轮)|^巡检[：:]\\s*(?:无新缺陷|非工作时段|上一轮仍在进行)';
const TICK_MS = 15 * 1000;
const INFLIGHT_TIMEOUT_MS = 40 * 60 * 1000;
const STATUS_EMOJI_PREFIX_RE = /^(?:✅|⚠️?|❌|🔧|🛠️?|🔍|⏭️?|⏳|⏸️?|📋|🛑|🟢)/;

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

function buildPatrolPrompt({ workspaceHint, extraArgs, manual }) {
  const lines = ['使用 autofix-patrol skill 执行一轮敏捷系统缺陷巡检。'];
  if (workspaceHint) {
    lines.push(`目标工作区：${workspaceHint}`);
  }
  if (extraArgs) {
    lines.push(`附加要求：${extraArgs}`);
  }
  lines.push(
    '回复格式要求（严禁输出 [PATROL_SILENT] 等内部英文标记，不要复述排查流程）：',
    '- 无新缺陷时只回复一行：「✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）」',
    '- 非工作时段时只回复一行：「⏭️ 缺陷巡检跳过：当前不在工作时段」',
    '- 上一轮未结束时只回复一行：「⏳ 缺陷巡检跳过：上一轮巡检仍在执行中」',
    '- 若有发现、修复或需人工确认的缺陷，请输出简明中文汇总，并在状态前使用 Emoji（✅ 已修复 / ⚠️ 待人工确认 / ❌ 失败 / ⏸️ 排队中）。',
  );
  if (manual) {
    lines.push('提示：本次为人工手动触发的即时巡检，完成后请如实汇报结果。');
  }
  return lines.join('\n');
}

function cleanPatrolSummary(rawText) {
  const stripped = String(rawText || '')
    .replace(/\[PATROL_SILENT\]\s*/gi, '')
    .replace(/\r?\n\s*🕒\s*(?:下次巡检|定时巡检未开启)[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 100);
}

function formatPatrolReply(rawText, { enabled = false, nextRunAt = 0, manual = false } = {}) {
  let text = String(rawText || '').replace(/\[PATROL_SILENT\]\s*/gi, '').trim();
  if (!text) {
    text = '✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）';
  } else {
    const emptyMatch = text.match(/^(?:✅\s*)?(?:缺陷)?巡检(?:完成)?[：:]\s*(?:当前)?无新(?:增待处理)?缺陷(?:[（(]([^）)]*)[）)])?[。.]?$/);
    const offHoursMatch = text.match(/^(?:⏭️?\s*)?(?:缺陷)?巡检(?:跳过)?[：:]\s*(?:当前)?(?:非工作时段|不在工作时段).*$/);
    const runningMatch = text.match(/^(?:⏳\s*)?(?:缺陷)?巡检(?:跳过)?[：:]\s*上一轮.*$/);
    const busyMatch = text.match(/^(?:⏸️?\s*)?(?:缺陷)?巡检[：:]\s*(.+worker\s*已满.*)$/i);

    if (emptyMatch) {
      const detail = emptyMatch[1] && emptyMatch[1].trim() ? `（${emptyMatch[1].trim()}）` : '（队列 0）';
      text = `✅ 缺陷巡检完成：当前无新增待处理缺陷${detail}`;
    } else if (offHoursMatch) {
      text = '⏭️ 缺陷巡检跳过：当前不在工作时段';
    } else if (runningMatch) {
      text = '⏳ 缺陷巡检跳过：上一轮巡检仍在执行中';
    } else if (busyMatch) {
      text = `⏸️ 缺陷巡检排队中：${busyMatch[1].trim()}`;
    } else if (!STATUS_EMOJI_PREFIX_RE.test(text)) {
      if (/失败|异常|冲突|阻塞|未完成|报错/.test(text)) {
        text = `❌ ${text}`;
      } else if (/待人工|需人工|需要你|人工确认|needs_human/i.test(text)) {
        text = `⚠️ ${text}`;
      } else {
        text = `✅ ${text}`;
      }
    }
  }

  if (!/下次巡检|定时巡检未开启/.test(text)) {
    if (enabled && nextRunAt) {
      text += `\n🕒 下次巡检：${formatTime(nextRunAt)}`;
    } else if (manual && !enabled) {
      text += '\n🕒 定时巡检未开启（本次为手动巡检）';
    }
  }
  return text;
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
    const defaultWorkStart = normalizeHHMM(process.env.PATROL_WORK_START || '09:30') || '09:30';
    const defaultWorkEnd = normalizeHHMM(process.env.PATROL_WORK_END || '18:30') || '18:30';
    const windowCfg = {
      startMin: parseHHMM(defaultWorkStart, 9 * 60 + 30),
      endMin: parseHHMM(defaultWorkEnd, 18 * 60 + 30),
      weekdaysOnly: process.env.PATROL_WEEKDAYS_ONLY !== '0',
    };
    const windowDesc = `${windowCfg.weekdaysOnly ? '工作日 ' : '每天 '}${defaultWorkStart}–${defaultWorkEnd}`;

    function resolveItemWindowCfg(item) {
      const ws = normalizeHHMM(item?.workStart) || defaultWorkStart;
      const we = normalizeHHMM(item?.workEnd) || defaultWorkEnd;
      const wd = typeof item?.weekdaysOnly === 'boolean' ? item.weekdaysOnly : windowCfg.weekdaysOnly;
      return {
        workStart: ws,
        workEnd: we,
        startMin: parseHHMM(ws, windowCfg.startMin),
        endMin: parseHHMM(we, windowCfg.endMin),
        weekdaysOnly: wd,
        desc: item?.allDay ? '全天（7×24）' : `${wd ? '工作日 ' : '每天 '}${ws}–${we}`,
      };
    }

    function serializeSchedule(item) {
      const key = makeKey(item.channel, item.chatId, item.agentId);
      const win = resolveItemWindowCfg(item);
      return {
        ...item,
        key,
        running: isRunning(key),
        silentWhenEmpty: Boolean(item.silentWhenEmpty),
        lastSummary: item.lastSummary ? cleanPatrolSummary(item.lastSummary) : '',
        effectiveWorkStart: win.workStart,
        effectiveWorkEnd: win.workEnd,
        effectiveWeekdaysOnly: win.weekdaysOnly,
        windowDesc: win.desc,
      };
    }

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
            const itemWin = resolveItemWindowCfg(item);
            item.nextRunAt = computeNextRunAt(now, item.intervalMin || defaultIntervalMin, Boolean(item.allDay), itemWin);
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
        manual,
      });

      inFlight.set(key, { startedAt: now, manual });
      item.lastRunAt = now;
      if (!manual && item.enabled) {
        const itemWin = resolveItemWindowCfg(item);
        item.nextRunAt = computeNextRunAt(now, item.intervalMin, Boolean(item.allDay), itemWin);
      }
      saveSchedules();

      const useSilentSuppression = !manual && item.silentWhenEmpty === true;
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
          silentToken: useSilentSuppression ? SILENT_TOKEN : '',
          silentPattern: useSilentSuppression ? SILENT_PATTERN : '',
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
        silentWhenEmpty: Boolean(prev.silentWhenEmpty),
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

      const scopeLabel = chatType === 'private' ? '当前会话' : '本群';
      const lines = [
        `✅ **已开启${scopeLabel}定时巡检**（\`autofix-patrol\`）`,
        `· 敏捷身份：${auth.label}`,
        `· 频率：每 **${intervalMin}** 分钟一次`,
        `· 时段：${allDay ? '全天（7×24）' : windowDesc}`,
        `· 下次巡检：${formatTime(nextRunAt)}`,
      ];
      if (extraArgs) lines.push(`· 附加范围：${extraArgs}`);
      lines.push(item.silentWhenEmpty
        ? `· 策略：无新缺陷静默不刷屏，有修复进展或需人工确认时自动推送${scopeLabel}（发送「停止巡检」可随时关闭，发送「巡检状态」可随时查看）。`
        : `· 策略：每轮巡检完成后自动推送简明状态与下次巡检时间（发送「停止巡检」可随时关闭，发送「巡检状态」可随时查看）。`);

      console.log(`[autofix-patrol] 开启定时巡检 key=${key} user=${auth.label} interval=${intervalMin}m allDay=${allDay} next=${formatTime(nextRunAt)}`);
      await reply(lines.join('\n'), { markdown: true });
      return true;
    });

    // 2. 停止定时巡检
    ctx.registerCommand(['停止巡检', '停止自动巡检', '关闭巡检', '关闭自动巡检', '暂停巡检', '/patrol off'], async ({
      channel, chatId, chatType, agent, reply,
    }) => {
      const scopeLabel = chatType === 'private' ? '当前会话' : '本群';
      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      const item = schedules.get(key);
      if (!item || !item.enabled) {
        await reply(`${scopeLabel}当前未开启定时巡检。`, { markdown: false });
        return true;
      }
      item.enabled = false;
      item.nextRunAt = 0;
      item.updatedAt = Date.now();
      saveSchedules();
      console.log(`[autofix-patrol] 停止定时巡检 key=${key}`);
      await reply(`🛑 已停止${scopeLabel}定时巡检（如当前有正在进行中的一轮巡检，会自然跑完不强杀）。`, { markdown: false });
      return true;
    });

    // 3. 查询巡检状态（秒回，不耗大模型 Token）
    ctx.registerCommand(['巡检状态', '自动巡检状态', '查看巡检状态', '巡检开了吗', '自动巡检开了吗', '是否开启巡检', '是否开启自动巡检', '/patrol status'], async ({
      channel, chatId, chatType, agent, reply,
    }) => {
      const scopeLabel = chatType === 'private' ? '当前会话' : '本群';
      const agentId = agent?.id || '_default';
      const key = makeKey(channel, chatId, agentId);
      const item = schedules.get(key);
      if (!item) {
        await reply(`📋 ${scopeLabel}尚未开启定时巡检。\n发送「开启巡检」即可按默认每 ${defaultIntervalMin} 分钟（${windowDesc}）开始自动巡检。`, { markdown: false });
        return true;
      }
      const running = isRunning(key);
      const itemWin = resolveItemWindowCfg(item);
      const lines = [
        `📋 **${scopeLabel}定时巡检状态**`,
        `· 开关：${item.enabled ? '🟢 已开启' : '⚪ 已停止'}${running ? '（⏳ 本轮执行中）' : ''}`,
        `· 频率：每 ${item.intervalMin} 分钟 | 时段：${itemWin.desc}`,
        `· 上次触发：${formatTime(item.lastRunAt)}`,
        `· 下次巡检：${item.enabled ? formatTime(item.nextRunAt) : '未排期'}`,
      ];
      if (item.extraArgs) lines.push(`· 附加范围：${item.extraArgs}`);
      if (item.lastSummary) lines.push(`· 最近结果：${cleanPatrolSummary(item.lastSummary)}`);
      await reply(lines.join('\n'), { markdown: true });
      return true;
    });

    // 4. 立即执行一轮巡检（不影响定时开关，结果必回报）
    ctx.registerCommand(['立即巡检', '现在巡检一次', '跑一轮巡检', '手动巡检一次', '/patrol now'], async ({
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
          ? '⏳ 上一轮巡检还在执行中，请稍候完成后再试。'
          : `⚠️ 无法触发即时巡检（${res.reason}）。`, { markdown: false });
        return true;
      }
      await reply('🔍 已触发一轮即时巡检，结果出来后我会立即汇报。', { markdown: false });
      return true;
    });

    // 5. 当用户自然语言询问或提及巡检时，向 Prompt 注入 ChatBotLink 核心托管的真实定时巡检状态，
    //    避免后端 AI 仅检查自身 Cron/Mira schedules 为空而误答「未开启」。
    //    注意：定时/手动触发的巡检任务自身绝不注入，防止把刚置为 inFlight 的本轮误报成「上一轮仍在执行中」。
    ctx.on('beforePrompt', (promptText, pctx = {}) => {
      if (pctx.meta?.patrolKey || pctx.meta?.internalJob || pctx.senderId === 'autofix-patrol') {
        return promptText;
      }
      const q = String(pctx.question || '');
      if (!/巡检|autofix[-_]?patrol|定时修\s*bug|挂机修\s*bug/i.test(q)) {
        return promptText;
      }
      const agentId = pctx.agent?.id || '_default';
      const key = makeKey(pctx.channel, pctx.chatId, agentId);
      const item = schedules.get(key);
      const running = isRunning(key);
      const otherEnabled = [...schedules.entries()]
        .filter(([k, s]) => k !== key && s && s.enabled)
        .map(([, s]) => `${s.channel}:${s.chatId}(${s.agentId}, 每${s.intervalMin}分钟, 下次${formatTime(s.nextRunAt)})`);

      const lines = ['', '[定时巡检状态（ChatBotLink 核心托管）]'];
      if (item && item.enabled) {
        const itemWin = resolveItemWindowCfg(item);
        lines.push('- 开关：已开启（由 ChatBotLink 核心扩展 autofix-patrol 托管调度，不依赖 Mira schedules 或 Claude Cron）');
        lines.push(`- 频率：每 ${item.intervalMin} 分钟一次 | 时段：${itemWin.desc}`);
        lines.push(`- 当前执行态：${running ? '本轮巡检执行中' : '等待下一次到点触发'}`);
        lines.push(`- 上次触发：${formatTime(item.lastRunAt)} | 下次巡检：${formatTime(item.nextRunAt)}`);
        if (item.extraArgs) lines.push(`- 附加范围：${item.extraArgs}`);
        if (item.lastSummary) lines.push(`- 最近结果：${item.lastSummary}`);
        lines.push('- 重要提示：向用户汇报定时巡检是否开启时，请以此真实状态为准，切勿因 Mira schedules 或 Claude Cron 为空而回答未开启。');
      } else {
        lines.push('- 开关：当前会话未开启定时巡检（提示用户发送「开启自动巡检」即可由核心开启定时调度）。');
        if (item && item.lastRunAt) {
          lines.push(`- 最近一次运行：${formatTime(item.lastRunAt)}${item.lastSummary ? `（${item.lastSummary}）` : ''}`);
        }
      }
      if (otherEnabled.length) {
        lines.push(`- 本机其他会话活跃巡检（${otherEnabled.length}）：${otherEnabled.join('；')}`);
      }
      return `${promptText}\n${lines.join('\n')}`;
    });

    // 5.5 统一清洗与美化巡检回复：去除内部 [PATROL_SILENT] 标记、补齐状态 Emoji 并附带下次巡检时间
    ctx.on('beforeReply', (replyText, rctx = {}) => {
      const patrolMeta = rctx?.delivery?.meta;
      const key = patrolMeta?.patrolKey;
      if (!key) return replyText;
      const item = schedules.get(key);
      let nextRunAt = item?.enabled ? (item.nextRunAt || 0) : 0;
      if (item?.enabled && (!nextRunAt || nextRunAt <= Date.now())) {
        const itemWin = resolveItemWindowCfg(item);
        nextRunAt = computeNextRunAt(Date.now(), item.intervalMin || defaultIntervalMin, Boolean(item.allDay), itemWin);
      }
      return formatPatrolReply(replyText, {
        enabled: Boolean(item?.enabled),
        nextRunAt,
        manual: Boolean(patrolMeta?.patrolManual),
      });
    });

    // 6. 监听巡检执行完成，释放防重入锁并记录结果摘要
    ctx.on('afterReply', async (res) => {
      const key = res?.meta?.patrolKey;
      if (!key) return;
      // Mira 主会话仅将任务转交后台线程（told）时，巡检尚未真正结束，等待后台回推后再释放并落盘摘要
      if (res.runnerSilent && res.state === 'told') return;
      inFlight.delete(key);
      const item = schedules.get(key);
      if (!item) return;
      item.lastFinishedAt = Date.now();
      if (res.error) {
        item.lastStatus = 'error';
        item.lastSummary = `❌ 执行异常：${String(res.error).slice(0, 80)}`;
      } else if (res.suppressed) {
        item.lastStatus = 'silent';
        item.lastSummary = cleanPatrolSummary(res.answer || '✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）');
      } else {
        item.lastStatus = 'reported';
        item.lastSummary = cleanPatrolSummary(res.answer || '✅ 已完成本轮缺陷巡检');
      }
      saveSchedules();
    });

    // 7. 暴露实时受管控制接口（供桌面端无需重启直接管理巡检任务）
    if (typeof ctx.registerControl === 'function') {
      const listResponse = () => ({
        ok: true,
        live: true,
        defaults: {
          intervalMin: defaultIntervalMin,
          workStart: defaultWorkStart,
          workEnd: defaultWorkEnd,
          weekdaysOnly: windowCfg.weekdaysOnly,
        },
        schedules: [...schedules.values()]
          .map(serializeSchedule)
          .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.updatedAt || 0) - Number(a.updatedAt || 0)),
      });

      ctx.registerControl(async (action, params = {}) => {
        if (action === 'list') {
          return listResponse();
        }

        if (action === 'upsert') {
          const channel = String(params.channel || 'weaver-oa').trim() || 'weaver-oa';
          const chatType = params.chatType === 'private' ? 'private' : 'group';
          const chatId = String(params.chatId !== undefined && params.chatId !== null && String(params.chatId).trim() !== ''
            ? params.chatId
            : (chatType === 'private' ? '0' : '')).trim();
          const agentId = String(params.agentId || '_default').trim() || '_default';
          if (!chatId) {
            return { ok: false, code: 'VALIDATION_ERROR', error: '请指定目标群聊 ID（私聊可留空默认 0）' };
          }
          const rawInterval = Number(params.intervalMin ?? defaultIntervalMin);
          if (!Number.isInteger(rawInterval) || rawInterval < 3 || rawInterval > 180) {
            return { ok: false, code: 'VALIDATION_ERROR', error: '巡检间隔必须为 3~180 之间的整数分钟' };
          }
          const customStart = params.workStart !== undefined ? normalizeHHMM(params.workStart) : undefined;
          const customEnd = params.workEnd !== undefined ? normalizeHHMM(params.workEnd) : undefined;
          if (params.workStart && !customStart) {
            return { ok: false, code: 'VALIDATION_ERROR', error: '工作时段开始时间须为 HH:MM 格式（如 09:30）' };
          }
          if (params.workEnd && !customEnd) {
            return { ok: false, code: 'VALIDATION_ERROR', error: '工作时段结束时间须为 HH:MM 格式（如 18:30）' };
          }

          const key = makeKey(channel, chatId, agentId);
          const prev = schedules.get(key) || (params.key ? schedules.get(String(params.key)) : null) || {};
          const prevKey = params.key ? String(params.key) : key;
          if (prevKey && prevKey !== key && schedules.has(prevKey)) {
            schedules.delete(prevKey);
          }

          const enabled = params.enabled !== undefined ? Boolean(params.enabled) : (prev.enabled !== false);
          if (enabled && !prev.enabled && params.skipAuthCheck !== true) {
            const auth = await checkAdevAuth();
            if (!auth.ok) {
              return { ok: false, code: 'ADEV_AUTH_REQUIRED', error: auth.message || '本机 adev 尚未登录，无法开启定时巡检' };
            }
          }

          const allDay = params.allDay !== undefined ? Boolean(params.allDay) : Boolean(prev.allDay);
          const silentWhenEmpty = params.silentWhenEmpty !== undefined ? Boolean(params.silentWhenEmpty) : Boolean(prev.silentWhenEmpty);
          const nextItem = {
            channel,
            chatId,
            chatType,
            agentId,
            enabled,
            intervalMin: rawInterval,
            allDay,
            silentWhenEmpty,
            extraArgs: params.extraArgs !== undefined ? String(params.extraArgs || '').trim() : String(prev.extraArgs || ''),
            createdBy: prev.createdBy || '桌面端',
            updatedAt: Date.now(),
            lastRunAt: prev.lastRunAt || 0,
            lastFinishedAt: prev.lastFinishedAt || 0,
            lastStatus: prev.lastStatus || '',
            lastSummary: prev.lastSummary || '',
            nextRunAt: 0,
            meta: sanitizeMetaForPersist({ ...(prev.meta || {}), agentId: agentId !== '_default' ? agentId : undefined }),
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
          if (typeof params.weekdaysOnly === 'boolean') {
            nextItem.weekdaysOnly = params.weekdaysOnly;
          } else if (typeof prev.weekdaysOnly === 'boolean') {
            nextItem.weekdaysOnly = prev.weekdaysOnly;
          }

          if (enabled) {
            const itemWin = resolveItemWindowCfg(nextItem);
            nextItem.nextRunAt = computeNextRunAt(Date.now(), nextItem.intervalMin, allDay, itemWin);
          }

          schedules.set(key, nextItem);
          saveSchedules();
          console.log(`[autofix-patrol] 桌面端更新巡检计划 key=${key} enabled=${enabled} interval=${nextItem.intervalMin}m next=${formatTime(nextItem.nextRunAt)}`);
          return { ...listResponse(), item: serializeSchedule(nextItem) };
        }

        if (action === 'toggle') {
          const key = String(params.key || '').trim();
          const item = schedules.get(key);
          if (!item) {
            return { ok: false, code: 'NOT_FOUND', error: `未找到巡检任务：${key}` };
          }
          const nextEnabled = Boolean(params.enabled);
          if (nextEnabled && !item.enabled && params.skipAuthCheck !== true) {
            const auth = await checkAdevAuth();
            if (!auth.ok) {
              return { ok: false, code: 'ADEV_AUTH_REQUIRED', error: auth.message || '本机 adev 尚未登录，无法启动定时巡检' };
            }
          }
          item.enabled = nextEnabled;
          item.updatedAt = Date.now();
          if (nextEnabled) {
            const itemWin = resolveItemWindowCfg(item);
            item.nextRunAt = computeNextRunAt(Date.now(), item.intervalMin || defaultIntervalMin, Boolean(item.allDay), itemWin);
          } else {
            item.nextRunAt = 0;
          }
          saveSchedules();
          console.log(`[autofix-patrol] 桌面端${nextEnabled ? '启动' : '停止'}定时巡检 key=${key}`);
          return { ...listResponse(), item: serializeSchedule(item) };
        }

        if (action === 'runNow') {
          const key = String(params.key || '').trim();
          const item = schedules.get(key);
          if (!item) {
            return { ok: false, code: 'NOT_FOUND', error: `未找到巡检任务：${key}` };
          }
          const auth = await checkAdevAuth();
          if (!auth.ok) {
            return { ok: false, code: 'ADEV_AUTH_REQUIRED', error: auth.message || '本机 adev 尚未登录，无法执行巡检' };
          }
          const res = await triggerPatrol(item, { manual: true, extraArgsOverride: String(params.extraArgs || '').trim() });
          if (!res.ok) {
            return {
              ok: false,
              code: res.reason === 'already_running' ? 'ALREADY_RUNNING' : 'TRIGGER_FAILED',
              error: res.reason === 'already_running'
                ? '该巡检任务上一轮仍在执行中，请稍候完成后再试。'
                : `触发巡检失败（${res.reason}）`,
            };
          }
          console.log(`[autofix-patrol] 桌面端触发单次立即巡检 key=${key}`);
          return { ...listResponse(), item: serializeSchedule(item) };
        }

        if (action === 'delete') {
          const key = String(params.key || '').trim();
          if (!schedules.has(key)) {
            return { ok: false, code: 'NOT_FOUND', error: `未找到巡检任务：${key}` };
          }
          schedules.delete(key);
          inFlight.delete(key);
          saveSchedules();
          console.log(`[autofix-patrol] 桌面端删除巡检任务 key=${key}`);
          return listResponse();
        }

        return { ok: false, code: 'UNKNOWN_ACTION', error: `未知巡检控制指令：${action}` };
      });
    }

    // 8. 恢复已持久化计划并启动托管定时器（dispose 时自动清理）
    loadSchedules();
    const enabledCount = [...schedules.values()].filter((s) => s.enabled).length;
    console.log(`[autofix-patrol] 群内定时巡检插件已加载（恢复 ${enabledCount} 个活跃计划，默认 ${defaultIntervalMin} 分钟 / ${windowDesc}）`);

    ctx.setInterval(async () => {
      const now = Date.now();
      const nowDate = new Date(now);
      for (const item of schedules.values()) {
        if (!item.enabled) continue;
        if (!item.nextRunAt || now < item.nextRunAt) continue;
        const itemWin = resolveItemWindowCfg(item);
        if (!item.allDay && !isWithinWorkWindow(nowDate, itemWin)) {
          item.nextRunAt = computeNextRunAt(now, item.intervalMin, false, itemWin);
          saveSchedules();
          continue;
        }
        const key = makeKey(item.channel, item.chatId, item.agentId);
        if (isRunning(key)) {
          // 上一轮未结束，延后一个周期避免堆叠
          item.nextRunAt = computeNextRunAt(now, item.intervalMin, Boolean(item.allDay), itemWin);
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
