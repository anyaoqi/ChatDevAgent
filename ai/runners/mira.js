const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractJson, parseJsonLines, spawnCapture, truncateBeforeInternalTail, extractExplicitPublicReply, safeAtomicWriteFile } = require('../../core/src/utils');

const MAX_INLINE_TEXT_CHARS = 16000;
const MAX_PERSISTED_PUSHED_REPLIES = 20;
const MAX_SEEN_MESSAGES = 500;
const MAX_COLLECTED_EVENTS = 200;
const MAX_PENDING_CHOICES = 200;
const PENDING_CHOICE_TTL_MS = 2 * 60 * 60 * 1000;
const WAIT_RETRY_BASE_MS = 2000;
const WAIT_RETRY_MAX_MS = 15000;

function parsePositiveSeq(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function boundMapSize(map, maxEntries) {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveWaitRetryTiming(config = {}) {
  const parseNonNeg = (raw, fallback) => {
    if (raw === undefined || raw === null) return fallback;
    const s = String(raw).trim();
    if (!s) return fallback;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const baseMs = parseNonNeg(config?.miraWaitRetryBaseMs ?? process.env.MIRA_WAIT_RETRY_BASE_MS, WAIT_RETRY_BASE_MS);
  const rawMax = parseNonNeg(config?.miraWaitRetryMaxMs ?? process.env.MIRA_WAIT_RETRY_MAX_MS, WAIT_RETRY_MAX_MS);
  return {
    baseMs,
    maxMs: Math.max(baseMs, rawMax),
  };
}

function computeWaitRetryDelayMs(attempt, timing = {}, remainingMs = Infinity) {
  const baseMs = Number.isFinite(timing?.baseMs) && timing.baseMs >= 0 ? timing.baseMs : WAIT_RETRY_BASE_MS;
  const maxMs = Number.isFinite(timing?.maxMs) && timing.maxMs >= baseMs ? timing.maxMs : Math.max(baseMs, WAIT_RETRY_MAX_MS);
  const n = Number(attempt);
  const pow = Number.isFinite(n) ? Math.min(Math.max(0, n - 1), 10) : 0;
  const exp = baseMs * (2 ** pow);
  const capped = Math.min(maxMs, exp);
  if (Number.isFinite(remainingMs)) {
    return Math.max(0, Math.min(capped, Math.max(0, remainingMs)));
  }
  return capped;
}

function isPermanentWaitError(waitRes = {}) {
  if (Number(waitRes?.code) === 64) return true;
  const text = `${waitRes?.stderr || ''}\n${waitRes?.stdout || ''}\n${waitRes?.error || ''}`;
  return /there is no room\b|is not a message\b|--after is a message number\b|missing <room>|is not a room id\b/i.test(text);
}

function refreshWaitCli(currentCliPath, config = {}) {
  const explicit = resolveOption(config, 'miraCliPath', 'MIRA_CLI_PATH');
  if (explicit) {
    return {
      cliPath: explicit,
      isCmdShim: process.platform === 'win32' && /\.(cmd|bat)$/i.test(explicit),
    };
  }
  const resolved = resolveMiraCli(config) || currentCliPath;
  return {
    cliPath: resolved,
    isCmdShim: process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved),
  };
}

// 按 room#dispatchSeq 维护当前进程内唯一后台监听器，避免 dispatch / told / asking 重复拉起多个监听导致双推
const activeWatches = new Map();
// 按 room::chatId 暂存最近一次发往群聊/私聊的待确认选项卡片，便于用户回复「1 / 选2」时准确映射到对应选项
const pendingChoices = new Map();

function resolveWatchStoreFile(config = {}) {
  if (config?.miraWatchFile) return String(config.miraWatchFile);
  if (config?.dataDir) return path.join(config.dataDir, 'mira-watches.json');
  return '';
}

function sanitizeJsonValue(val) {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') return val;
  if (Array.isArray(val)) return val.map(sanitizeJsonValue).filter((v) => v !== undefined);
  if (t === 'object' && !(val instanceof RegExp)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const sv = sanitizeJsonValue(v);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  return undefined;
}

function loadPersistedWatches(storeFile) {
  if (!storeFile || !fs.existsSync(storeFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* 损坏时忽略 */ }
  return {};
}

function savePersistedWatches(storeFile, mapObj) {
  if (!storeFile) return;
  try {
    safeAtomicWriteFile(storeFile, JSON.stringify(mapObj, null, 2));
  } catch (e) {
    console.log(`[Mira监听持久化写入失败] ${e.message}`);
  }
}

function upsertPersistedWatch(storeFile, record) {
  if (!storeFile || !record?.key) return;
  const all = loadPersistedWatches(storeFile);
  all[record.key] = sanitizeJsonValue(record);
  savePersistedWatches(storeFile, all);
}

function removePersistedWatch(storeFile, key) {
  if (!storeFile || !key) return;
  const all = loadPersistedWatches(storeFile);
  if (!(key in all)) return;
  delete all[key];
  savePersistedWatches(storeFile, all);
}

function buildDeliverySnapshot(ctx = {}, file = null) {
  if (ctx?.delivery && typeof ctx.delivery === 'object') {
    return sanitizeJsonValue({ ...ctx.delivery, promptFile: ctx.delivery.promptFile || file || null });
  }
  if (!ctx?.channel || !ctx?.chatId) return null;
  return sanitizeJsonValue({
    channel: ctx.channel,
    chatId: ctx.chatId,
    senderId: ctx.senderId || '',
    senderName: ctx.senderName || '',
    agentId: ctx.agent?.id || '',
    requirePublicTag: shouldRequirePublicTag(ctx),
    question: ctx.question || '',
    atUsers: Array.isArray(ctx.atUsers) ? ctx.atUsers : [],
    replyMsgId: ctx.replyMsgId || '',
    meta: ctx.meta || {},
    promptFile: file || null,
  });
}

function resolveMirasimHome(config = {}) {
  const raw = String(config.miraHome ?? process.env.MIRASIM_HOME ?? '').trim();
  return raw || path.join(os.homedir(), '.mirasim');
}

function resolveOption(config, camelKey, envKey) {
  return String(config?.[camelKey] ?? process.env[envKey] ?? '').trim();
}

function resolveMiraCli(config = {}) {
  const custom = resolveOption(config, 'miraCliPath', 'MIRA_CLI_PATH');
  if (custom && fs.existsSync(custom)) return custom;

  const home = resolveMirasimHome(config);
  const candidates = process.platform === 'win32'
    ? [
      path.join(home, 'bin', 'mirasim.exe'),
      path.join(home, 'bin', 'mirasim.cmd'),
    ]
    : [
      path.join(home, 'bin', 'mirasim'),
      '/usr/local/bin/mirasim',
    ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function resolveMiraPort(config = {}) {
  const explicit = resolveOption(config, 'miraPort', 'MIRA_PORT');
  if (/^\d+$/.test(explicit) && Number(explicit) > 0) return explicit;

  const runDir = path.join(resolveMirasimHome(config), 'run');
  try {
    const entries = fs.readdirSync(runDir)
      .map((name) => {
        const m = /^local-(\d+)\.token$/.exec(name);
        if (!m) return null;
        try {
          const st = fs.statSync(path.join(runDir, name));
          return { port: m[1], mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (entries.length) return entries[0].port;
  } catch { /* 目录不存在时走默认端口 */ }

  return '4970';
}

// 解析 Mira 运行模式：
// - chat：直接往 Mira 助手聊天窗口（DM/房间）发消息并等回复，消息实时显示在助手对话中
// - session：通过 ui-cli prompt/send 在工作台开独立会话
function resolveMiraMode(config = {}) {
  const raw = resolveOption(config, 'miraMode', 'MIRA_MODE').toLowerCase();
  if (raw === 'chat' || raw === 'session') return raw;
  const assistant = resolveOption(config, 'miraAssistant', 'MIRA_ASSISTANT');
  return assistant ? 'chat' : 'session';
}

function resolveChatDir(config = {}) {
  const custom = resolveOption(config, 'miraChatDir', 'MIRASIM_CHAT_DIR');
  return custom || path.join(resolveMirasimHome(config), 'chat');
}

function normalizeAssistantUid(assistant) {
  const s = String(assistant || '').trim();
  if (!s) return '';
  return s.startsWith('ai-') ? s : `ai-${s}`;
}

// 自动定位助手 DM 房间与发信用户 UID（优先匹配登录账号 usr_* 的桌面端私聊房间）
function resolveChatTarget(config = {}) {
  const assistant = resolveOption(config, 'miraAssistant', 'MIRA_ASSISTANT') || 'matrix';
  const assistantUid = normalizeAssistantUid(assistant);
  const explicitRoom = resolveOption(config, 'miraChatRoom', 'MIRA_CHAT_ROOM');
  const explicitAs = resolveOption(config, 'miraChatAs', 'MIRA_CHAT_AS');
  const chatDir = resolveChatDir(config);
  const roomsDir = path.join(chatDir, 'rooms');

  let room = explicitRoom;
  let asUid = explicitAs;

  if (!room) {
    try {
      const prefix = `dm-${assistantUid}+`;
      const dirs = fs.readdirSync(roomsDir)
        .filter((name) => name.startsWith(prefix))
        .map((name) => {
          const peer = name.slice(prefix.length);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(path.join(roomsDir, name)).mtimeMs; } catch { /* 忽略 */ }
          // 优先选已登录真实账号（usr_*），其对应 Mira 桌面端显示的助手 DM 窗口
          const priority = peer.startsWith('usr_') ? 2 : (peer === 'local-admin' ? 1 : 0);
          return { name, peer, priority, mtimeMs };
        })
        .sort((a, b) => (b.priority - a.priority) || (b.mtimeMs - a.mtimeMs));
      if (dirs.length) {
        room = dirs[0].name;
        if (!asUid) asUid = dirs[0].peer;
      }
    } catch { /* rooms 目录不存在时继续兜底 */ }
  }

  if (!asUid) {
    try {
      const usersDir = path.join(chatDir, 'users');
      const users = fs.readdirSync(usersDir).filter((u) => !u.startsWith('ai-'));
      const signedIn = users.find((u) => u.startsWith('usr_'));
      asUid = signedIn || users.find((u) => u === 'local-admin') || users[0] || '';
    } catch { /* 忽略 */ }
  }

  if (!room && asUid) {
    room = `dm-${assistantUid}+${asUid}`;
  }

  return { assistant, assistantUid, room, asUid, chatDir };
}

function isMiraSessionKey(taskId) {
  const s = String(taskId || '').trim();
  return /^[a-z0-9_-]+:[a-zA-Z0-9._-]+$/.test(s);
}

function collectAttachments(images = []) {
  const seen = new Set();
  const files = [];
  for (const img of (Array.isArray(images) ? images : [])) {
    const p = String(img?.localPath || '').trim();
    if (!p || seen.has(p) || !fs.existsSync(p)) continue;
    seen.add(p);
    files.push(p);
  }
  return files;
}

function buildTextAndFiles(promptText, promptFile, images) {
  const files = collectAttachments(images);
  const text = String(promptText || '');
  if (text.length <= MAX_INLINE_TEXT_CHARS || !promptFile || !fs.existsSync(promptFile)) {
    return { text, files };
  }
  if (!files.includes(promptFile)) files.unshift(promptFile);
  const preview = text.slice(-1200).trim();
  const compact = [
    `完整消息内容较长，已附带在文件 ${promptFile} 中，请先读取该文件完整内容再回复。`,
    '',
    '--- 尾部摘要 ---',
    preview,
  ].join('\n');
  return { text: compact, files };
}

function extractReplyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const direct = parsed.text ?? parsed.answer ?? parsed.reply?.text ?? parsed.reply ?? parsed.response?.text ?? parsed.response ?? '';
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  return '';
}

function matchesRequest(ev, reqSeq) {
  if (!ev || typeof ev !== 'object') return false;
  const req = parsePositiveSeq(reqSeq);
  if (!req) return false;
  if (parsePositiveSeq(ev.reply) === req) return true;
  if (parsePositiveSeq(ev.card?.request) === req) return true;
  if (Array.isArray(ev.card?.requests) && ev.card.requests.map(parsePositiveSeq).includes(req)) return true;
  return false;
}

function makeChoiceKey(room, chatId, senderId = '') {
  const r = String(room || '').trim();
  if (!r) return '';
  const cid = String(chatId || '').trim();
  const sid = String(senderId || '').trim();
  const scope = ((!cid || cid === '0') && sid) ? `private:${sid}` : cid;
  return `${r}::${scope}`;
}

function sweepExpiredPendingChoices(now = Date.now()) {
  for (const [k, rec] of pendingChoices.entries()) {
    if (!rec || (now - Number(rec.createdAt || 0) > PENDING_CHOICE_TTL_MS)) {
      pendingChoices.delete(k);
    }
  }
  boundMapSize(pendingChoices, MAX_PENDING_CHOICES);
}

function rememberPendingChoice(room, chatId, choice, dispatchSeq = null, senderId = '') {
  const key = makeChoiceKey(room, chatId, senderId);
  if (!key || !choice || !Array.isArray(choice.options) || !choice.options.length) return;
  const now = Date.now();
  sweepExpiredPendingChoices(now);
  pendingChoices.set(key, {
    title: String(choice.title || '').trim(),
    question: String(choice.question || '').trim(),
    multi: Boolean(choice.multi),
    options: choice.options.map((opt, idx) => ({
      index: idx + 1,
      label: String(opt?.label || '').trim(),
      value: String(opt?.value ?? opt?.label ?? '').trim(),
      description: String(opt?.description || '').trim(),
    })).filter((opt) => opt.label),
    dispatchSeq: parsePositiveSeq(dispatchSeq),
    createdAt: now,
  });
  boundMapSize(pendingChoices, MAX_PENDING_CHOICES);
}

function clearPendingChoice(room, chatId, dispatchSeq = null, senderId = '') {
  const key = makeChoiceKey(room, chatId, senderId);
  if (!key) return;
  const existing = pendingChoices.get(key);
  if (!existing) return;
  if (dispatchSeq !== null && existing.dispatchSeq && existing.dispatchSeq !== Number(dispatchSeq)) return;
  pendingChoices.delete(key);
}

function clearActiveWatchPendingChoice(room, chatId, senderId = '') {
  const targetKey = makeChoiceKey(room, chatId, senderId);
  if (!targetKey) return;
  for (const w of activeWatches.values()) {
    const wRoom = w.key.split('#')[0];
    const wChatId = w.delivery?.chatId || w.ctx?.chatId || '';
    const wSenderId = w.delivery?.senderId || w.ctx?.senderId || '';
    if (makeChoiceKey(wRoom, wChatId, wSenderId) !== targetKey) continue;
    if (typeof w.tracker?.updatePendingChoice === 'function') {
      w.tracker.updatePendingChoice(null);
      w.persist();
    }
  }
}

function normalizeChoiceText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function parseChoiceIndices(replyText, optionCount) {
  const raw = String(replyText || '').trim();
  if (!raw || !optionCount || optionCount < 1) return [];

  let nums = [];
  const singleMatch = /^(?:我?选(?:择|项)?|确认选?|第)?\s*([1-9]\d?)\s*(?:号|项|个)?(?:吧|好了|就行|可以)?[。！!]?$/.exec(raw);
  if (singleMatch) {
    nums = [Number(singleMatch[1])];
  } else {
    const multiMatch = /^(?:我?选(?:择|项)?\s*)?([1-9]\d?(?:\s*[,，、/+和与]\s*[1-9]\d?)+)\s*(?:号|项|个)?(?:吧|好了|就行|可以)?[。！!]?$/.exec(raw);
    if (!multiMatch) return [];
    nums = multiMatch[1].split(/\s*[,，、/+和与]\s*/).map(Number);
  }

  if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1 || n > optionCount)) {
    return [];
  }
  return [...new Set(nums)];
}

function resolveChoiceReplyAnnotation(questionText, pendingChoice, now = Date.now()) {
  if (!pendingChoice || !Array.isArray(pendingChoice.options) || !pendingChoice.options.length) return '';
  if (pendingChoice.createdAt && (now - pendingChoice.createdAt) > PENDING_CHOICE_TTL_MS) return '';

  const indices = parseChoiceIndices(questionText, pendingChoice.options.length);
  if (!indices.length) return '';

  const picked = indices.map((idx) => {
    const opt = pendingChoice.options[idx - 1];
    const descPart = opt.description && opt.description !== opt.label ? `（${opt.description}）` : '';
    return `第 ${idx} 项「${opt.label}」${descPart}`;
  });
  const cardRef = [
    pendingChoice.title ? `「${pendingChoice.title}」` : '',
    pendingChoice.question ? `（${pendingChoice.question}）` : '',
  ].filter(Boolean).join('');

  return `[群聊选项映射] 用户回复「${String(questionText || '').trim()}」对应刚才确认卡片${cardRef}的${picked.join('、')}`;
}

function dedupeCards(cards = []) {
  const out = [];
  const seen = new Set();
  for (const card of (Array.isArray(cards) ? cards : [])) {
    if (!card || typeof card !== 'object') continue;
    const key = card.id ? `id:${card.id}` : JSON.stringify(card);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(card);
  }
  return out;
}

function formatChoiceOptionLines(options = []) {
  const lines = [];
  const parsedOptions = [];
  for (const rawOpt of (Array.isArray(options) ? options : [])) {
    const isObj = rawOpt && typeof rawOpt === 'object';
    const label = String(isObj ? (rawOpt.label ?? rawOpt.value ?? rawOpt.text ?? '') : (rawOpt ?? '')).trim();
    if (!label) continue;
    const value = String(isObj ? (rawOpt.value ?? label) : label).trim();
    const desc = String(isObj ? (rawOpt.description ?? rawOpt.desc ?? rawOpt.hint ?? '') : '').trim();
    const index = parsedOptions.length + 1;
    parsedOptions.push({ index, label, value, description: desc });
    lines.push(`${index}. ${label}`);
    if (desc && desc !== label) {
      lines.push(`   ${desc}`);
    }
  }
  return { lines, parsedOptions };
}

// 将 Mira 交互确认卡片（ev.cards）格式化为群聊可读的纯文本结构（标题、关键信息、问题与编号选项）
function formatCards(cards = [], baseText = '') {
  const list = dedupeCards(cards);
  if (!list.length) return { text: '', replaceBase: false, choice: null };

  const normBase = normalizeChoiceText(baseText);
  const sections = [];
  const choiceEntries = [];
  let hasInputBlock = false;
  let replaceBase = false;

  for (const card of list) {
    const blocks = Array.isArray(card.blocks) ? card.blocks : [];
    const bodyParts = [];

    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const bType = String(block.type || '').toLowerCase();

      if (bType === 'facts') {
        const items = Array.isArray(block.items) ? block.items : [];
        const factLines = [];
        for (const item of items) {
          const k = String(item?.label ?? item?.key ?? '').trim();
          const v = String(item?.value ?? item?.text ?? '').trim();
          if (k && v) factLines.push(`· ${k}：${v}`);
          else if (v) factLines.push(`· ${v}`);
          else if (k) factLines.push(`· ${k}`);
        }
        if (factLines.length) bodyParts.push(factLines.join('\n'));
        continue;
      }

      if (bType === 'text' || bType === 'markdown') {
        const txt = String(block.text ?? block.content ?? '').trim();
        if (!txt) continue;
        const normTxt = normalizeChoiceText(txt);
        if (normBase && (normBase === normTxt || normBase.includes(normTxt))) continue;
        bodyParts.push(txt);
        continue;
      }

      if (['choice', 'select', 'radio', 'multi-choice', 'checkbox'].includes(bType)) {
        const { lines, parsedOptions } = formatChoiceOptionLines(block.options);
        if (!lines.length) continue;
        const isMulti = Boolean(block.multi || block.multiple || bType === 'multi-choice' || bType === 'checkbox' || Number(block.max) > 1);
        const rawLabel = String(block.label ?? block.question ?? block.title ?? '').trim();
        const labelLine = rawLabel
          ? ((isMulti && !/多选/.test(rawLabel)) ? `${rawLabel}（可多选）` : rawLabel)
          : (isMulti ? '请选择（可多选）：' : '请选择：');
        bodyParts.push([labelLine, ...lines].join('\n'));
        choiceEntries.push({
          title: String(card.title || '').trim(),
          question: rawLabel,
          multi: isMulti,
          options: parsedOptions,
        });
        continue;
      }

      if (['input', 'textarea', 'text-input'].includes(bType)) {
        const label = String(block.label ?? block.title ?? block.name ?? '').trim();
        const placeholder = String(block.placeholder ?? '').trim();
        if (label || placeholder) {
          bodyParts.push(`${label || '请补充说明'}${placeholder ? `（${placeholder}）` : ''}`);
          hasInputBlock = true;
        }
      }
    }

    if (!bodyParts.length) continue;

    const title = String(card.title || '').trim();
    const cardLines = [];
    if (title) {
      if (normBase && normBase === normalizeChoiceText(title)) {
        replaceBase = true;
      }
      cardLines.push(`【${title}】`);
    }
    cardLines.push(bodyParts.join('\n\n'));
    sections.push(cardLines.join('\n'));
  }

  if (!sections.length) {
    return { text: '', replaceBase: false, choice: null };
  }

  if (choiceEntries.length === 1) {
    sections.push(choiceEntries[0].multi
      ? '请回复选项编号（可多选，如 1、2）或文字说明。'
      : '请回复选项编号（如 1）或文字说明。');
  } else if (choiceEntries.length > 1) {
    sections.push('请按题回复对应选项编号或文字说明。');
  } else if (hasInputBlock) {
    sections.push('请直接回复你的说明。');
  }

  return {
    text: sections.join('\n\n'),
    replaceBase,
    choice: choiceEntries.length === 1 ? choiceEntries[0] : null,
  };
}

function appendCardsToText(baseText, cards = []) {
  const base = String(baseText || '').trim();
  const formatted = formatCards(cards, base);
  if (!formatted.text) {
    return { text: base, choice: null };
  }
  const merged = (base && !formatted.replaceBase)
    ? `${base}\n\n${formatted.text}`
    : formatted.text;
  return { text: merged, choice: formatted.choice };
}

function formatAskDetails(ev) {
  const base = String(ev?.text || '').trim();
  if (Array.isArray(ev?.cards) && ev.cards.length > 0) {
    const res = appendCardsToText(base, ev.cards);
    if (res.text) return res;
  }

  const qs = Array.isArray(ev?.card?.questions) ? ev.card.questions : [];
  if (qs.length > 0) {
    const parts = [];
    const choiceEntries = [];
    for (const q of qs) {
      if (!q || typeof q !== 'object') continue;
      const header = String(q.header || '').trim();
      const question = String(q.question || q.text || '').trim();
      const isMulti = Boolean(q.multiSelect || q.multi || q.multiple);
      const { lines, parsedOptions } = formatChoiceOptionLines(q.options);
      const qLines = [];
      if (header) qLines.push(`【${header}】`);
      if (question) {
        qLines.push((isMulti && !/多选/.test(question)) ? `${question}（可多选）` : question);
      }
      if (lines.length) {
        qLines.push(...lines);
        choiceEntries.push({
          title: header,
          question,
          multi: isMulti,
          options: parsedOptions,
        });
      }
      if (qLines.length) parts.push(qLines.join('\n'));
    }
    if (parts.length) {
      if (choiceEntries.length === 1) {
        parts.push(choiceEntries[0].multi
          ? '请回复选项编号（可多选，如 1、2）或文字说明。'
          : '请回复选项编号（如 1）或文字说明。');
      } else if (choiceEntries.length > 1) {
        parts.push('请按题回复对应选项编号或文字说明。');
      }
      const qBlock = parts.join('\n\n');
      return {
        text: base ? `${base}\n\n${qBlock}` : qBlock,
        choice: choiceEntries.length === 1 ? choiceEntries[0] : null,
      };
    }
  }

  if (base) return { text: base, choice: null };
  return { text: 'Mira 助手正在等待你的确认，请在 Mira 聊天窗口回复。', choice: null };
}

function formatAskText(ev) {
  return formatAskDetails(ev).text;
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectMiraMentionTokens(chatDir) {
  const tokens = new Set();
  const add = (val) => {
    const s = String(val || '').trim();
    if (s) tokens.add(s);
  };
  if (chatDir) {
    try {
      const assistantsFile = path.join(chatDir, 'assistants.json');
      if (fs.existsSync(assistantsFile)) {
        const parsed = JSON.parse(fs.readFileSync(assistantsFile, 'utf8'));
        for (const a of (Array.isArray(parsed?.assistants) ? parsed.assistants : [])) {
          if (a?.id) {
            add(a.id);
            add(normalizeAssistantUid(a.id));
          }
          add(a?.name);
        }
      }
    } catch { /* 忽略读取异常 */ }
    try {
      const usersDir = path.join(chatDir, 'users');
      if (fs.existsSync(usersDir)) {
        for (const uid of fs.readdirSync(usersDir)) {
          add(uid);
          const profileFile = path.join(usersDir, uid, 'profile.json');
          if (!fs.existsSync(profileFile)) continue;
          try {
            const p = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
            add(p?.uid);
            add(p?.name);
            if (p?.email) {
              add(p.email);
              const local = String(p.email).split('@')[0];
              add(local);
            }
          } catch { /* 忽略单个 profile 异常 */ }
        }
      }
    } catch { /* 忽略 users 目录异常 */ }
  }
  return Array.from(tokens).sort((a, b) => b.length - a.length);
}

// mirasim chat post 会自动把正文中的 @显示名 / @uid 解析为真实 mention。
// chat 模式已经通过 --mention 显式指定目标助手，因此正文里的 Mira 助手/用户 @ 必须脱敏为全角 ＠，
// 防止 [最近群聊] 等历史上下文中的 @其他助手 等意外唤醒其他助手导致串台。
function neutralizeChatMentions(text, chatDir) {
  let out = String(text || '');
  if (!out || !out.includes('@')) return out;

  // 左侧不能是邮箱本地部分/账号字符；右侧不能紧跟 ID 字符或邮箱域名的 ".xxx"
  const leftBoundary = '(^|[^A-Za-z0-9._%+-])';
  const rightBoundary = '(?![A-Za-z0-9_-]|\\.[A-Za-z])';
  const tokens = collectMiraMentionTokens(chatDir);
  for (const token of tokens) {
    const escaped = escapeRegExp(token);
    out = out.replace(new RegExp(`${leftBoundary}@(${escaped})${rightBoundary}`, 'gi'), '$1＠$2');
  }
  // 兜底：无论 chatDir 是否包含新助手，任何 @ai-<id> 都脱敏，避免唤醒未知助手
  out = out.replace(new RegExp(`${leftBoundary}@(ai-[a-z0-9][a-z0-9_-]*)${rightBoundary}`, 'gi'), '$1＠$2');
  return out;
}

function formatChatDisplayPrompt(promptText, ctx = {}) {
  const body = String(promptText || '');
  const sender = String(ctx?.senderName || ctx?.senderId || '').trim();
  if (!sender) return body;
  const scope = ctx?.chatType === 'private'
    ? '私聊'
    : (String(ctx?.groupName || '').trim() || (ctx?.chatId ? `群 ${ctx.chatId}` : '群聊'));
  return `👤 ${sender} · ${scope}\n${body}`;
}

function shouldRequirePublicTag(ctx = {}) {
  if (typeof ctx?.agent?.reply?.requirePublicTag === 'boolean') return ctx.agent.reply.requirePublicTag;
  if (typeof ctx?.delivery?.requirePublicTag === 'boolean') return ctx.delivery.requirePublicTag;
  if (typeof ctx?.delivery?.isProductAgent === 'boolean') return ctx.delivery.isProductAgent;
  return false;
}

function isInternalRelayEvent(ev, assistantUid) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.sentVia === 'relay') return true;
  if (String(ev.cid || '').startsWith('relay:')) return true;
  // 发给助手自身的无卡片消息（如主会话转交后台线程的内部任务说明）绝不是给用户的回复
  if (!ev.card && assistantUid && Array.isArray(ev.mentions) && ev.mentions.includes(assistantUid)) return true;
  return false;
}

function isHandoverMessage(ev, assistantUid) {
  if (!ev || typeof ev !== 'object') return false;
  if (isInternalRelayEvent(ev, assistantUid)) return true;
  if (!ev.card && Array.isArray(ev.mentions) && ev.mentions.some((m) => m && String(m).startsWith('ai-'))) {
    return true;
  }
  return false;
}

// Mira 的 assist(done, handed:[seq...]) 存在两种语义：
// 1) 跨助手交接：引用的 seq 是中继/转交消息（sentVia=relay 或 @其他助手）→ 应继续等被交接助手的结果；
// 2) 同助手交卷：助手先用普通消息把最终答复发到线程，再由 host 用 handed:[seq] 结单（且后续不再发 task-end）→ 引用的消息正文即最终答案。
function resolveHandedEvent(ev, seenMessages, relayedReqSeqs, assistantUid) {
  const handed = Array.isArray(ev?.card?.handed) ? ev.card.handed : [];
  if (!handed.length) return null;

  const seqs = handed.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!seqs.length) return { kind: 'unknown' };

  const answerParts = [];
  let sawHandover = false;
  for (const s of seqs) {
    if (relayedReqSeqs.has(s)) {
      sawHandover = true;
      continue;
    }
    const refEv = seenMessages.get(s);
    if (!refEv) continue;
    if (isHandoverMessage(refEv, assistantUid)) {
      sawHandover = true;
      continue;
    }
    const refCardType = refEv.card?.type || '';
    if (refEv.progress || ['item', 'dispatch', 'assist'].includes(refCardType)) continue;
    const refText = String(refEv.text || '').trim();
    if (refText) answerParts.push(refText);
  }

  if (sawHandover) return { kind: 'handover' };
  if (answerParts.length) return { kind: 'answer', text: answerParts.join('\n\n') };
  return { kind: 'unknown' };
}

function extractPublicReply(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // 1) 优先匹配显式群回复标签：【群回复】...【/群回复】 或 [群回复]...[/群回复]
  const explicit = extractExplicitPublicReply(text);
  if (explicit) return explicit;

  // 2) 兼容自然标题写法（含「给客户群的回复」「给客户群的回复建议」「建议回复xxx的话术」等），并截断后续内部段落
  const headingRe = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:给客户群的回复建议|给客户群的回复|给客户的回复建议|给客户的回复|群回复建议|群回复|对外回复|建议回复[^\n：:]{0,16}?的话术|回复[^\n：:]{0,16}?的话术)(?:（[^）\n]*）|\([^)\n]*\))?\s*(?:[：:]|\n)\s*([\s\S]*)$/i;
  const match = headingRe.exec(text);
  if (match && match[1].trim()) {
    return truncateBeforeInternalTail(match[1]);
  }

  return '';
}

function resolveBackgroundText(rawText, requirePublicTag = false) {
  const publicReply = extractPublicReply(rawText);
  if (publicReply) return publicReply;
  // 开启 requirePublicTag 的助手若后台结果未标明对外回复，留在 Mira 后台，避免泄露内部记录
  if (requirePublicTag) return '';
  // 未开启时保持回推完整结果
  return String(rawText || '').trim();
}

function createChatEventTracker({ reqSeq, target, requirePublicTag = false }) {
  const dispatchedSeqs = new Set();
  const ownedDispatchSeqs = new Set();
  const relayedReqSeqs = new Set();
  const threadMessageSeqs = new Set();
  const seenMessages = new Map();
  const pendingMainCards = [];

  function processEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;

    // 支持捕获被追踪线程内通过 edit 发出的显式【群回复】，同时同步更新已缓存消息的正文
    if (ev.kind === 'edit') {
      const targetSeq = parsePositiveSeq(ev.target);
      if (targetSeq !== null && seenMessages.has(targetSeq)) {
        seenMessages.set(targetSeq, { ...seenMessages.get(targetSeq), text: ev.text });
      }
      if (ev.by === target.assistantUid && targetSeq !== null && threadMessageSeqs.has(targetSeq)) {
        const explicit = extractExplicitPublicReply(ev.text);
        if (explicit) {
          return {
            action: 'reply',
            text: explicit,
            taskId: `${target.room}#${ev.seq}`,
            state: 'done',
            ev,
          };
        }
      }
      return null;
    }

    if (ev.kind !== 'message' && ev.kind !== 'report') return null;

    const evSeq = parsePositiveSeq(ev.seq);
    if (evSeq !== null) {
      seenMessages.set(evSeq, ev);
      boundMapSize(seenMessages, MAX_SEEN_MESSAGES);
    }

    const byAssistant = ev.by === target.assistantUid;
    const repliesToReq = matchesRequest(ev, reqSeq);
    const cardType = ev.card?.type || '';
    const hasCards = Array.isArray(ev.cards) && ev.cards.length > 0;
    const threadSeq = parsePositiveSeq(ev.thread);
    const hasThread = threadSeq !== null;
    const replySeq = parsePositiveSeq(ev.reply);
    const cardRequestSeq = parsePositiveSeq(ev.card?.request);
    if (hasThread && dispatchedSeqs.has(threadSeq) && evSeq !== null) {
      threadMessageSeqs.add(evSeq);
    }

    // 1. 忽略中间态进度提示、接单 ACK 与内部事项 item 卡片；
    //    对 card.handed 区分「跨助手交接（忽略继续等）」与「同助手普通消息交卷（提取引用正文）」
    if (ev.progress) return null;
    if (cardType === 'assist' && ev.card?.state === 'taken') return null;
    if (cardType === 'item') return null;

    let effectiveText = String(ev.text || '').trim();
    if (cardType === 'assist' && Array.isArray(ev.card?.handed) && ev.card.handed.length > 0) {
      const handedRes = resolveHandedEvent(ev, seenMessages, relayedReqSeqs, target.assistantUid);
      if (!handedRes || handedRes.kind !== 'answer') return null;
      effectiveText = handedRes.text;
    }

    // 2. 内部中继消息（sentVia: "relay" / cid: "relay:..." / @助手自身）：
    //    这是主会话发给后台任务线程的内部任务单，绝不能发到群里；同时仅登记目标助手自己唤醒的线程，防止串台。
    if (isInternalRelayEvent(ev, target.assistantUid)) {
      if (repliesToReq && byAssistant) {
        if (hasThread) dispatchedSeqs.add(threadSeq);
        if (evSeq !== null) relayedReqSeqs.add(evSeq);
      }
      return null;
    }

    // 3. 派发新后台任务卡片（dispatch）：严格校验由目标助手发出，防止其他助手误被唤醒后抢占归属
    if (cardType === 'dispatch' && byAssistant && (repliesToReq || (!ev.card?.handedBy && replySeq === null))) {
      const dispatchSeq = evSeq;
      if (dispatchSeq !== null) {
        dispatchedSeqs.add(dispatchSeq);
        ownedDispatchSeqs.add(dispatchSeq);
      }
      const publicReply = String(ev.card?.said || '').trim();
      if (publicReply) {
        return {
          action: 'dispatched',
          text: publicReply,
          dispatchSeq,
          taskId: String(ev.card?.session || `${target.room}#${ev.seq}`),
          ev,
        };
      }
      return null;
    }

    // 4. 后台任务线程最终结果回传（report / task-end / 线程内 assist done|failed）
    const inDispatchedThread = hasThread && dispatchedSeqs.has(threadSeq);
    const ownsDispatchedThread = hasThread && ownedDispatchSeqs.has(threadSeq);
    const matchesRelayedReq = cardRequestSeq !== null && relayedReqSeqs.has(cardRequestSeq);
    const recordSeq = parsePositiveSeq(ev.card?.record);
    const matchesTaskEnd = cardType === 'task-end' && (byAssistant || ownsDispatchedThread) && (
      (recordSeq !== null && (dispatchedSeqs.has(recordSeq) || ownedDispatchSeqs.has(recordSeq)))
      || (byAssistant && repliesToReq)
    );
    const canRelayBackground = byAssistant || ownsDispatchedThread;
    const isBackgroundEvent = matchesTaskEnd || (canRelayBackground && inDispatchedThread && (repliesToReq || matchesRelayedReq || replySeq === null));

    if (isBackgroundEvent) {
      const finalMarker = ev.kind === 'report'
        || cardType === 'task-end'
        || cardType === 'ask'
        || (cardType === 'assist' && ['done', 'failed'].includes(String(ev.card?.state || '')));
      if (finalMarker) {
        const state = ev.state || ev.card?.state || 'done';
        const rawText = effectiveText;
        const sessionKey = String(ev.session || ev.card?.session || `${target.room}#${ev.seq}`);
        const isAsking = state === 'asking' || cardType === 'ask' || hasCards;
        const bgDispatchSeq = (Number.isFinite(recordSeq) && recordSeq > 0)
          ? recordSeq
          : (hasThread ? threadSeq : null);
        if (state === 'failed') {
          return {
            action: 'failed',
            error: rawText || 'Mira 派发任务执行失败',
            taskId: sessionKey,
            ev,
          };
        }
        let resolvedText = '';
        let choice = null;
        if (cardType === 'ask') {
          if (requirePublicTag) {
            resolvedText = resolveBackgroundText(rawText, requirePublicTag);
          } else {
            const askRes = formatAskDetails(ev);
            resolvedText = askRes.text;
            choice = askRes.choice;
          }
        } else {
          const resolvedBase = resolveBackgroundText(rawText, requirePublicTag);
          if (!requirePublicTag && hasCards) {
            const withCards = appendCardsToText(resolvedBase, ev.cards);
            resolvedText = withCards.text;
            choice = withCards.choice;
          } else {
            resolvedText = resolvedBase;
          }
        }
        if (!resolvedText) {
          return {
            action: 'silent',
            reason: '后台结果未包含对外群回复标记，已保留在 Mira 后台',
            taskId: sessionKey,
            ev,
          };
        }
        return {
          action: 'reply',
          text: resolvedText,
          choice,
          taskId: sessionKey,
          state: isAsking ? 'asking' : 'done',
          asking: isAsking,
          dispatchSeq: bgDispatchSeq,
          ev,
        };
      }
      return null;
    }

    // 4.5 主会话在最终 assist(done) 之前发出的独立交互卡片消息（无 ev.card、有 ev.cards、无 thread）：
    //     先缓存其 cards，待紧随其后的 assist(done) 合并正文一起发往群聊，避免选项丢失。
    if (!ev.card && hasCards && !hasThread && byAssistant && (repliesToReq || replySeq === null)) {
      pendingMainCards.push(...ev.cards);
      return null;
    }

    // 5. 主会话标准回复（无 thread）：严格要求目标助手发出且归属当前请求
    const hasExplicitReqRef = replySeq !== null || cardRequestSeq !== null;
    if (cardType === 'assist' && !hasThread && byAssistant && (repliesToReq || !hasExplicitReqRef)) {
      const state = ev.card?.state || 'done';
      const sessionKey = String(ev.card?.session || `${target.room}#${ev.seq}`);
      const replyText = effectiveText;
      if (state === 'failed') {
        pendingMainCards.length = 0;
        return {
          action: 'failed',
          error: replyText || 'Mira 助手处理失败',
          taskId: sessionKey,
          ev,
        };
      }
      // 主会话通过 card.told 把消息转交给了已有后台线程（例如用户补充说明或确认卡片）：
      // 此时 ev.text 是内部转交提示，不发进群；交由外层转入（或续期）持久化后台监听，避免阻塞队列及重启丢结果。
      const toldList = Array.isArray(ev.card?.told) ? ev.card.told : [];
      if (toldList.length > 0) {
        pendingMainCards.length = 0;
        const toldSeqs = [];
        for (const item of toldList) {
          const tSeq = Number(item?.seq);
          if (Number.isFinite(tSeq) && tSeq > 0) {
            dispatchedSeqs.add(tSeq);
            toldSeqs.push(tSeq);
          }
        }
        if (toldSeqs.length > 0) {
          return {
            action: 'told',
            dispatchSeq: toldSeqs[0],
            toldSeqs,
            taskId: sessionKey,
            ev,
          };
        }
        return null;
      }
      if (state === 'done') {
        const extracted = extractPublicReply(replyText);
        const mergedCards = dedupeCards([...pendingMainCards, ...(hasCards ? ev.cards : [])]);
        pendingMainCards.length = 0;
        if (!requirePublicTag && !extracted && mergedCards.length > 0) {
          const withCards = appendCardsToText(replyText, mergedCards);
          return {
            action: 'reply',
            text: withCards.text,
            choice: withCards.choice,
            taskId: sessionKey,
            state: withCards.choice ? 'asking' : 'done',
            asking: Boolean(withCards.choice),
            ev,
          };
        }
        return {
          action: 'reply',
          text: extracted || replyText,
          choice: null,
          taskId: sessionKey,
          state: 'done',
          ev,
        };
      }
    }

    // 6. 助手发起了需要人工确认的 ask 卡片
    if (cardType === 'ask' && byAssistant && (inDispatchedThread || repliesToReq || replySeq === null)) {
      const askRes = formatAskDetails(ev);
      return {
        action: 'asking',
        text: askRes.text,
        choice: askRes.choice,
        dispatchSeq: hasThread ? threadSeq : null,
        taskId: String(ev.card?.session || `${target.room}#${ev.seq}`),
        ev,
      };
    }

    // 7. 兜底：仅主会话直接发出的无卡片（含无 ev.cards 交互卡片）、无线程、非内部中继的普通文本回复
    if (!dispatchedSeqs.size && !ev.card && !hasCards && !hasThread && ev.kind === 'message' && byAssistant && repliesToReq) {
      const replyText = String(ev.text || '').trim();
      if (replyText) {
        const extracted = extractPublicReply(replyText);
        return {
          action: 'reply',
          text: extracted || replyText,
          taskId: `${target.room}#${ev.seq}`,
          state: 'done',
          ev,
        };
      }
    }

    return null;
  }

  return { processEvent, dispatchedSeqs, ownedDispatchSeqs, relayedReqSeqs };
}

function createBackgroundWatchTracker({
  dispatchSeq,
  reqSeq,
  target,
  requirePublicTag = false,
  initialPushedReplies = [],
  initialPushedCount = 0,
  initialPendingHanded = false,
  initialPendingChoice = null,
}) {
  const threadMessageSeqs = new Set();
  if (Number.isFinite(Number(dispatchSeq)) && Number(dispatchSeq) > 0) {
    threadMessageSeqs.add(Number(dispatchSeq));
  }
  const relayedReqSeqs = new Set();
  const seenMessages = new Map();
  const pushedReplies = new Set(Array.isArray(initialPushedReplies) ? initialPushedReplies.filter(Boolean) : []);
  let pushedCount = Math.max(Number(initialPushedCount) || 0, pushedReplies.size);
  let pendingHanded = Boolean(initialPendingHanded);
  let pendingChoice = initialPendingChoice && Array.isArray(initialPendingChoice.options) ? initialPendingChoice : null;
  let currentReqSeq = Number(reqSeq) || 0;

  function updateReqSeq(nextReqSeq) {
    const n = Number(nextReqSeq);
    if (Number.isFinite(n) && n > 0) currentReqSeq = n;
  }

  function updatePendingChoice(nextChoice) {
    pendingChoice = (nextChoice && Array.isArray(nextChoice.options) && nextChoice.options.length > 0)
      ? nextChoice
      : null;
  }

  function snapshot() {
    return {
      reqSeq: currentReqSeq,
      pushedReplies: [...pushedReplies].slice(-MAX_PERSISTED_PUSHED_REPLIES),
      pushedCount,
      pendingHanded,
      pendingChoice,
    };
  }

  function processEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;

    // 1. 捕获线程内编辑消息（kind: "edit"）中的显式【群回复】...【/群回复】，并同步更新消息缓存
    //    开发助手在跨助手接力时常将【群回复】以 edit 形式写入线程，不能漏掉；
    //    同时严格只认显式标签，绝不误推中间态开工说明或详细技术报告。
    if (ev.kind === 'edit') {
      const targetSeq = parsePositiveSeq(ev.target);
      if (targetSeq !== null && seenMessages.has(targetSeq)) {
        seenMessages.set(targetSeq, { ...seenMessages.get(targetSeq), text: ev.text });
      }
      if (targetSeq === null || !threadMessageSeqs.has(targetSeq)) return null;
      const explicit = extractExplicitPublicReply(ev.text);
      if (explicit && !pushedReplies.has(explicit)) {
        pushedReplies.add(explicit);
        pushedCount += 1;
        return {
          emit: {
            text: explicit,
            taskId: `${target.room}#${ev.seq}`,
            ev,
          },
          done: false,
          touched: true,
        };
      }
      return { touched: true };
    }

    if (ev.kind !== 'message' && ev.kind !== 'report') return null;

    const evSeq = parsePositiveSeq(ev.seq);
    if (evSeq !== null) {
      seenMessages.set(evSeq, ev);
      boundMapSize(seenMessages, MAX_SEEN_MESSAGES);
    }

    const cardType = ev.card?.type || '';
    const repliesToReq = matchesRequest(ev, currentReqSeq);
    const inDispatchedThread = parsePositiveSeq(ev.thread) === dispatchSeq;
    const recordSeq = parsePositiveSeq(ev.card?.record);
    const matchesTaskEnd = cardType === 'task-end' && (
      recordSeq === dispatchSeq
      || (recordSeq === null && ev.by === target.assistantUid && repliesToReq)
    );
    const cardTargetSeq = parsePositiveSeq(ev.card?.target);
    const cardRequestSeq = parsePositiveSeq(ev.card?.request);
    const isCardReplyToThread = cardType === 'card-reply' && cardTargetSeq !== null && threadMessageSeqs.has(cardTargetSeq);
    const isRelayedChild = cardRequestSeq !== null && relayedReqSeqs.has(cardRequestSeq);
    const belongsToThread = inDispatchedThread || matchesTaskEnd || isCardReplyToThread || isRelayedChild;

    if (belongsToThread && evSeq !== null) {
      threadMessageSeqs.add(evSeq);
    }

    // 2. 内部中继消息（包括跨助手交接 relay:join）：绝不发群，登记续期并标记交接状态
    if (isInternalRelayEvent(ev, target.assistantUid)) {
      if (belongsToThread || repliesToReq) {
        if (evSeq !== null) {
          relayedReqSeqs.add(evSeq);
          threadMessageSeqs.add(evSeq);
        }
        if (Array.isArray(ev.mentions) && ev.mentions.some((m) => m && m !== target.assistantUid && String(m).startsWith('ai-'))) {
          pendingHanded = true;
        }
        return { touched: true };
      }
      return null;
    }

    if (!belongsToThread) return null;

    // 3. 进度/taken/card-reply 等中间状态：保活继续监听（用户在 Mira 点了卡片则清理待选缓存）
    if (isCardReplyToThread) {
      pendingChoice = null;
      return { touched: true, clearChoice: true };
    }
    if (ev.progress || (cardType === 'assist' && ev.card?.state === 'taken')) {
      return { touched: true };
    }

    // 4. card.handed 结单事件：区分「跨助手交接」与「同助手先发普通答案再结单」
    let effectiveText = String(ev.text || '').trim();
    let handedAnswer = false;
    if (cardType === 'assist' && Array.isArray(ev.card?.handed) && ev.card.handed.length > 0) {
      const handedRes = resolveHandedEvent(ev, seenMessages, relayedReqSeqs, target.assistantUid);
      if (handedRes?.kind === 'answer') {
        effectiveText = handedRes.text;
        handedAnswer = true;
      } else {
        if (handedRes?.kind === 'handover') pendingHanded = true;
        return { touched: true };
      }
    }

    const finalMarker = ev.kind === 'report'
      || cardType === 'task-end'
      || cardType === 'ask'
      || (cardType === 'assist' && ['done', 'failed'].includes(String(ev.card?.state || '')));
    if (!finalMarker) return { touched: true };

    const state = ev.state || ev.card?.state || 'done';
    if (state === 'failed') {
      pendingChoice = null;
      return {
        failed: effectiveText || 'Mira 派发任务执行失败',
        done: true,
        touched: true,
        clearChoice: true,
      };
    }

    const hasCards = Array.isArray(ev.cards) && ev.cards.length > 0;
    const isAsking = state === 'asking' || cardType === 'ask' || hasCards;
    // 派发线程中，每轮都会先出线程内 assist(done)，紧接着才出带权威状态的 task-end(asking|done)。
    // 因此只有 task-end(done) / report / handedAnswer（且不在 asking / 跨助手交接中）才真正结束监听；
    // assist(done) 发完结果后继续等待紧随其后的 task-end，避免在 asking 轮次提前退出导致后续最终结果漏推。
    const isAuthoritativeEnd = cardType === 'task-end' || ev.kind === 'report' || handedAnswer;

    // 被交接的助手（或包含 doer 的 task-end）完成时，清除 pendingHanded
    if (pendingHanded) {
      const completedByOther = Boolean(ev.by && ev.by !== target.assistantUid && cardType === 'assist' && state === 'done');
      const endedAfterHandover = Boolean(cardType === 'task-end' && state === 'done');
      if (completedByOther || endedAfterHandover) {
        pendingHanded = false;
      }
    }

    let publicReply = '';
    let emitChoice = null;
    if (cardType === 'ask') {
      if (requirePublicTag) {
        publicReply = resolveBackgroundText(effectiveText, requirePublicTag);
      } else {
        const askRes = formatAskDetails(ev);
        publicReply = askRes.text;
        emitChoice = askRes.choice;
      }
    } else {
      const baseReply = resolveBackgroundText(effectiveText, requirePublicTag);
      if (!requirePublicTag && hasCards) {
        const withCards = appendCardsToText(baseReply, ev.cards);
        publicReply = withCards.text;
        emitChoice = withCards.choice;
      } else {
        publicReply = baseReply;
      }
    }

    const isDone = !pendingHanded && !isAsking && isAuthoritativeEnd && state === 'done';
    if (emitChoice) {
      pendingChoice = emitChoice;
    } else if (isDone) {
      pendingChoice = null;
    }

    if (publicReply && !pushedReplies.has(publicReply)) {
      pushedReplies.add(publicReply);
      pushedCount += 1;
      return {
        emit: {
          text: publicReply,
          choice: emitChoice,
          state: isAsking ? 'asking' : 'done',
          taskId: String(ev.session || ev.card?.session || `${target.room}#${ev.seq}`),
          ev,
        },
        done: isDone,
        clearChoice: isDone,
        touched: true,
      };
    }

    // 本轮没有新的对外回复：
    // - 若是 asking（等待人工在 Mira 点卡片确认）或仍在跨助手交接中，绝不退出；
    // - 若整条线程尚未给群发过任何真正结果（pushedCount === 0），也继续守着等待后续轮次；
    // - 若之前已通过 edit 或前序 assist(done) 发出过结果，且收到最终 task-end(done) / handed 交卷结单且无交接待完成，则干净结束。
    if (isDone && pushedCount > 0) {
      return { done: true, clearChoice: true, touched: true };
    }
    return {
      suppressed: !publicReply && pushedCount === 0,
      done: false,
      touched: true,
    };
  }

  return { processEvent, updateReqSeq, updatePendingChoice, snapshot, threadMessageSeqs, pushedReplies };
}

// 统一确保 room#dispatchSeq 在进程内仅有一个后台监听循环，并持久化到 core/data/mira-watches.json，
// 既防 dispatch/told/asking 重复监听双推，也支持服务重启后自动从上次 afterSeq 续听补推。
function ensureBackgroundWatch({
  cliPath,
  target,
  config,
  file,
  isCmdShim,
  afterSeq: initialAfterSeq,
  dispatchSeq,
  reqSeq,
  deadline,
  ctx,
  initialPushedReplies = [],
  initialPushedCount = 0,
  initialPendingHanded = false,
  initialPendingChoice = null,
  createdAt = Date.now(),
  hardDeadline: presetHardDeadline = null,
}) {
  const dSeq = Number(dispatchSeq);
  if (!target?.room || !Number.isFinite(dSeq) || dSeq <= 0) return null;

  const key = `${target.room}#${dSeq}`;
  const storeFile = resolveWatchStoreFile(config);
  const now0 = Date.now();
  const baseTimeout = Math.max(30000, (Number(deadline) || (now0 + 900000)) - now0);
  const idleWindowMs = Math.max(baseTimeout, Number(config.miraBackgroundIdleMs || process.env.MIRA_BACKGROUND_IDLE_MS) || 30 * 60 * 1000);
  const maxWindowMs = Math.max(idleWindowMs, Number(config.miraBackgroundMaxMs || process.env.MIRA_BACKGROUND_MAX_MS) || 2 * 60 * 60 * 1000);

  const watchChatId = ctx?.chatId || ctx?.delivery?.chatId || '';
  const watchSenderId = ctx?.senderId || ctx?.delivery?.senderId || '';
  if (initialPendingChoice) {
    rememberPendingChoice(target.room, watchChatId, initialPendingChoice, dSeq, watchSenderId);
  }

  const existing = activeWatches.get(key);
  if (existing) {
    existing.ctx = ctx || existing.ctx;
    existing.file = file || existing.file;
    existing.delivery = buildDeliverySnapshot(ctx, file) || existing.delivery;
    if (Array.isArray(initialPushedReplies)) {
      for (const t of initialPushedReplies) {
        if (t) existing.tracker.pushedReplies.add(t);
      }
    }
    if (initialPendingChoice && typeof existing.tracker.updatePendingChoice === 'function') {
      existing.tracker.updatePendingChoice(initialPendingChoice);
    }
    existing.tracker.updateReqSeq(reqSeq);
    existing.hardDeadline = Math.max(existing.hardDeadline, now0 + maxWindowMs);
    existing.activeDeadline = Math.min(existing.hardDeadline, now0 + idleWindowMs);
    existing.persist();
    console.log(`[Mira后台监听续期] key=${key} reqSeq=${reqSeq} afterSeq=${existing.afterSeq}`);
    return existing.promise;
  }

  const requirePublicTag = shouldRequirePublicTag(ctx);
  const tracker = createBackgroundWatchTracker({
    dispatchSeq: dSeq,
    reqSeq,
    target,
    requirePublicTag,
    initialPushedReplies,
    initialPushedCount,
    initialPendingHanded,
    initialPendingChoice,
  });

  const hardDeadline = (Number.isFinite(Number(presetHardDeadline)) && Number(presetHardDeadline) > now0)
    ? Number(presetHardDeadline)
    : (now0 + maxWindowMs);

  const abortController = new AbortController();
  let sleepTimer = null;
  let sleepWake = null;

  const sleepAbortable = (ms) => {
    if (stateObj.stopped || !Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      sleepWake = () => {
        sleepTimer = null;
        sleepWake = null;
        resolve();
      };
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        const wake = sleepWake;
        sleepWake = null;
        if (wake) wake();
      }, ms);
    });
  };

  const stateObj = {
    key,
    stopped: false,
    afterSeq: Math.max(0, Number(initialAfterSeq) || 0),
    activeDeadline: Math.min(hardDeadline, now0 + idleWindowMs),
    hardDeadline,
    ctx,
    file,
    delivery: buildDeliverySnapshot(ctx, file),
    tracker,
    stop() {
      stateObj.stopped = true;
      try { abortController.abort(); } catch { /* 忽略 */ }
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (sleepWake) {
        const wake = sleepWake;
        sleepWake = null;
        wake();
      }
    },
    persist() {
      const snap = tracker.snapshot();
      upsertPersistedWatch(storeFile, {
        key,
        room: target.room,
        assistant: target.assistant || '',
        assistantUid: target.assistantUid || '',
        asUid: target.asUid || '',
        chatDir: target.chatDir || '',
        dispatchSeq: dSeq,
        reqSeq: snap.reqSeq,
        afterSeq: stateObj.afterSeq,
        requirePublicTag,
        pushedReplies: snap.pushedReplies,
        pushedCount: snap.pushedCount,
        pendingHanded: snap.pendingHanded,
        pendingChoice: snap.pendingChoice,
        delivery: stateObj.delivery,
        createdAt,
        updatedAt: Date.now(),
        hardDeadline: stateObj.hardDeadline,
      });
    },
    promise: null,
  };

  stateObj.persist();
  activeWatches.set(key, stateObj);

  const deliverWithRetry = async (payload) => {
    if (typeof stateObj.ctx?.onBackgroundReply !== 'function') return true;
    const retryDelays = [1000, 3000, 5000];
    for (let attempt = 0; ; attempt++) {
      if (stateObj.stopped) return false;
      try {
        await stateObj.ctx.onBackgroundReply(payload);
        return true;
      } catch (err) {
        if (stateObj.stopped || attempt >= retryDelays.length) {
          console.error(`[Mira后台推送失败，保留监听状态] key=${key}: ${err.message}`);
          return false;
        }
        console.log(`[Mira后台推送异常，${retryDelays[attempt]}ms 后重试 (${attempt + 1}/${retryDelays.length})] key=${key}: ${err.message}`);
        await sleepAbortable(retryDelays[attempt]);
      }
    }
  };

  const runLoop = async () => {
    let lastStderr = '';
    let loggedSuppressed = false;
    const retryTiming = resolveWaitRetryTiming(config);
    let activeCliPath = cliPath;
    let activeIsCmdShim = isCmdShim;
    let consecutiveWaitErrors = 0;
    try {
      while (!stateObj.stopped && Date.now() < stateObj.activeDeadline) {
        const remainSec = Math.max(1, Math.min(30, Math.ceil((stateObj.activeDeadline - Date.now()) / 1000)));
        const waitArgs = ['chat', 'wait', target.room];
        if (target.asUid) waitArgs.push('--as', target.asUid);
        waitArgs.push('--after', String(stateObj.afterSeq), '--timeout', String(remainSec), '--format', 'jsonl');
        const waitRes = await spawnCapture(activeCliPath, waitArgs, {
          cwd: config.agentCwd || process.cwd(),
          shell: false,
          timeoutMs: (remainSec + 15) * 1000,
          signal: abortController.signal,
          label: 'mirasim-chat-background-wait',
        });
        if (stateObj.stopped || waitRes.aborted) break;
        if (waitRes.stderr) lastStderr = waitRes.stderr;
        if (waitRes.timedOut || waitRes.code === 2) {
          if (consecutiveWaitErrors > 0) {
            console.log(`[Mira后台结果监听已恢复] key=${key} afterSeq=${stateObj.afterSeq}（此前连续失败 ${consecutiveWaitErrors} 次）`);
            consecutiveWaitErrors = 0;
          }
          continue;
        }
        if (waitRes.code !== 0) {
          const errMsg = String(waitRes.stderr || waitRes.stdout || waitRes.error || '').trim().slice(-300);
          if (isPermanentWaitError(waitRes)) {
            console.log(`[Mira后台结果监听失败] key=${key} code=${waitRes.code}${errMsg ? ` ${errMsg}` : ''}`);
            return;
          }
          consecutiveWaitErrors += 1;
          const delayMs = computeWaitRetryDelayMs(consecutiveWaitErrors, retryTiming, stateObj.activeDeadline - Date.now());
          if (consecutiveWaitErrors <= 3 || consecutiveWaitErrors % 5 === 0) {
            console.log(`[Mira后台结果监听等待异常，将在 ${delayMs}ms 后重试] key=${key} code=${waitRes.code} consecutive=${consecutiveWaitErrors}${errMsg ? ` ${errMsg}` : ''}`);
          }
          ({ cliPath: activeCliPath, isCmdShim: activeIsCmdShim } = refreshWaitCli(activeCliPath, config));
          await sleepAbortable(delayMs);
          continue;
        }
        if (consecutiveWaitErrors > 0) {
          console.log(`[Mira后台结果监听已恢复] key=${key} afterSeq=${stateObj.afterSeq}（此前连续失败 ${consecutiveWaitErrors} 次）`);
          consecutiveWaitErrors = 0;
        }

        let seqAdvanced = false;
        let deliveryFailed = false;
        for (const ev of parseJsonLines(waitRes.stdout)) {
          if (stateObj.stopped) break;
          if (Number.isFinite(Number(ev.seq)) && Number(ev.seq) > stateObj.afterSeq) {
            stateObj.afterSeq = Number(ev.seq);
            seqAdvanced = true;
          }
          const step = tracker.processEvent(ev);
          if (!step) continue;

          const curChatId = stateObj.delivery?.chatId || stateObj.ctx?.chatId || '';
          const curSenderId = stateObj.delivery?.senderId || stateObj.ctx?.senderId || '';
          if (step.touched) {
            stateObj.activeDeadline = Math.min(stateObj.hardDeadline, Date.now() + idleWindowMs);
          }
          if (step.clearChoice) {
            clearPendingChoice(target.room, curChatId, dSeq, curSenderId);
          }
          if (step.failed) {
            console.log(`[Mira后台任务失败] ${step.failed.slice(-300)}`);
            return;
          }
          if (step.suppressed && !loggedSuppressed) {
            loggedSuppressed = true;
            console.log(`[Mira后台中间结果未回群] 线程 #${dSeq} 本轮未含「【群回复】」标记，已留在 Mira 并继续监听后续进展。`);
          }
          if (step.emit) {
            if (step.emit.choice) {
              rememberPendingChoice(target.room, curChatId, step.emit.choice, dSeq, curSenderId);
            }
            const delivered = await deliverWithRetry({
              text: step.emit.text,
              taskId: step.emit.taskId,
              state: step.emit.state || 'done',
              promptFile: stateObj.file,
            });
            if (!delivered) {
              deliveryFailed = true;
              if (stateObj.stopped) break;
            }
          }
          if (step.done) {
            if (deliveryFailed) {
              // 保留持久化记录以便后续人工排查或服务恢复重推，不直接删除
              stateObj.persist();
              stateObj.stopped = true;
            }
            return;
          }
          stateObj.persist();
        }
        if (seqAdvanced) stateObj.persist();
      }
      if (!stateObj.stopped) {
        console.log(`[Mira后台结果监听结束/超时] room=${target.room} dispatch=${dSeq}${lastStderr ? ` ${String(lastStderr).trim().slice(-200)}` : ''}`);
      }
    } finally {
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      activeWatches.delete(key);
      if (stateObj.stopped) {
        // 停机或推送受阻保留：仅落盘最新状态，不删除持久化监听条目
        stateObj.persist();
      } else {
        clearPendingChoice(
          target.room,
          stateObj.delivery?.chatId || stateObj.ctx?.chatId || '',
          dSeq,
          stateObj.delivery?.senderId || stateObj.ctx?.senderId || ''
        );
        removePersistedWatch(storeFile, key);
      }
    }
  };

  stateObj.promise = runLoop().catch((error) => {
    console.log(`[Mira后台结果监听异常] ${error.message}`);
  });
  return stateObj.promise;
}

// ---------- chat 模式：直接往 Mira 助手聊天窗口发消息并阻塞等待回复 ----------
async function runInChatMode(cliPath, promptText, file, images, config, ctx = {}) {
  const target = resolveChatTarget(config);
  if (!target.room) {
    return {
      ok: false,
      error: `未找到 Mira 助手 ${target.assistant} 的聊天房间，请先在 Mira 中打开一次该助手或在 config/app.json 中设置 runners.mira.chatRoom（MIRA_CHAT_ROOM）`,
      promptFile: file,
    };
  }

  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath);
  const timeoutMs = Math.max(30000, Number(config.agentTimeoutMs) || 900000);
  const attachFiles = collectAttachments(images);

  const postArgs = ['chat', 'post', target.room];
  if (target.asUid) postArgs.push('--as', target.asUid);
  if (target.assistantUid) postArgs.push('--mention', target.assistantUid);
  for (const f of attachFiles) postArgs.push('--file', f);
  postArgs.push('-', '--json');

  const choiceKey = makeChoiceKey(target.room, ctx?.chatId, ctx?.senderId);
  const pendingChoice = choiceKey ? pendingChoices.get(choiceKey) : null;
  const choiceHint = resolveChoiceReplyAnnotation(ctx?.question, pendingChoice);
  let outgoingText = formatChatDisplayPrompt(promptText, ctx);
  if (choiceHint) {
    outgoingText = `${outgoingText}\n\n${choiceHint}`;
    pendingChoices.delete(choiceKey);
    clearActiveWatchPendingChoice(target.room, ctx?.chatId, ctx?.senderId);
  }

  const hasValidPostAck = (rawOut) => {
    const j = extractJson(rawOut);
    return Boolean(j?.ok && parsePositiveSeq(j.seq) !== null);
  };

  const postRes = await spawnCapture(cliPath, postArgs, {
    cwd: config.agentCwd || process.cwd(),
    shell: false,
    timeoutMs: 30000,
    stdinText: neutralizeChatMentions(outgoingText, target.chatDir),
    label: 'mirasim-chat-post',
    stopOnStdout: hasValidPostAck,
    stopGraceMs: 500,
  });

  const posted = extractJson(postRes.stdout);
  const reqSeq = parsePositiveSeq(posted?.seq);

  if (posted?.ok && reqSeq !== null) {
    if (postRes.earlyMatched || postRes.timedOut || !postRes.ok) {
      console.log(`[Mira chat post] 已收到有效回执 seq=${reqSeq}（${postRes.earlyMatched ? '进程退出挂起已自动收尾' : `退出异常 code=${postRes.code} timedOut=${Boolean(postRes.timedOut)}`}），继续等待助手回复`);
    }
  } else if (postRes.timedOut || !postRes.ok) {
    const rawErr = (postRes.stderr || postRes.stdout || postRes.error || '').toString().trim().slice(-300);
    return {
      ok: false,
      noSessionRetry: true,
      error: `发送消息到 Mira 助手窗口失败: ${rawErr || `退出码 ${postRes.code}`}`,
      stdout: postRes.stdout,
      stderr: postRes.stderr,
      promptFile: file,
    };
  } else {
    return {
      ok: false,
      noSessionRetry: true,
      error: `无法解析 Mira chat post 返回: ${String(postRes.stdout || '').trim().slice(-300)}`,
      stdout: postRes.stdout,
      stderr: postRes.stderr,
      promptFile: file,
    };
  }

  let afterSeq = reqSeq;
  const deadline = Date.now() + timeoutMs;
  const collectedEvents = [];
  let lastStderr = postRes.stderr || '';
  const retryTiming = resolveWaitRetryTiming(config);
  let activeCliPath = cliPath;
  let activeIsCmdShim = isCmdShim;
  let consecutiveWaitErrors = 0;
  const tracker = createChatEventTracker({
    reqSeq,
    target,
    requirePublicTag: shouldRequirePublicTag(ctx),
  });

  while (Date.now() < deadline) {
    const remainSec = Math.max(1, Math.min(30, Math.ceil((deadline - Date.now()) / 1000)));
    const waitArgs = ['chat', 'wait', target.room];
    if (target.asUid) waitArgs.push('--as', target.asUid);
    waitArgs.push('--after', String(afterSeq), '--timeout', String(remainSec), '--format', 'jsonl');

    const waitRes = await spawnCapture(activeCliPath, waitArgs, {
      cwd: config.agentCwd || process.cwd(),
      shell: false,
      timeoutMs: (remainSec + 15) * 1000,
      label: 'mirasim-chat-wait',
    });

    if (waitRes.stderr) lastStderr = waitRes.stderr;
    if (waitRes.timedOut || waitRes.code === 2) {
      if (consecutiveWaitErrors > 0) {
        console.log(`[Mira主会话等待已恢复] room=${target.room} reqSeq=${reqSeq} afterSeq=${afterSeq}（此前连续失败 ${consecutiveWaitErrors} 次）`);
        consecutiveWaitErrors = 0;
      }
      continue;
    }
    if (waitRes.code !== 0) {
      const rawErr = (waitRes.stderr || waitRes.stdout || waitRes.error || '').toString().trim().slice(-300);
      if (isPermanentWaitError(waitRes)) {
        return {
          ok: false,
          error: `等待 Mira 助手回复失败: ${rawErr || `退出码 ${waitRes.code}`}`,
          stdout: waitRes.stdout,
          stderr: lastStderr,
          promptFile: file,
        };
      }
      consecutiveWaitErrors += 1;
      const delayMs = computeWaitRetryDelayMs(consecutiveWaitErrors, retryTiming, deadline - Date.now());
      if (consecutiveWaitErrors <= 3 || consecutiveWaitErrors % 5 === 0) {
        console.log(`[Mira主会话等待异常，将在 ${delayMs}ms 后重试] room=${target.room} reqSeq=${reqSeq} code=${waitRes.code} consecutive=${consecutiveWaitErrors}${rawErr ? ` ${rawErr}` : ''}`);
      }
      ({ cliPath: activeCliPath, isCmdShim: activeIsCmdShim } = refreshWaitCli(activeCliPath, config));
      await sleep(delayMs);
      continue;
    }
    if (consecutiveWaitErrors > 0) {
      console.log(`[Mira主会话等待已恢复] room=${target.room} reqSeq=${reqSeq} afterSeq=${afterSeq}（此前连续失败 ${consecutiveWaitErrors} 次）`);
      consecutiveWaitErrors = 0;
    }

    const events = parseJsonLines(waitRes.stdout);
    for (const ev of events) {
      collectedEvents.push(ev);
      if (collectedEvents.length > MAX_COLLECTED_EVENTS) {
        collectedEvents.splice(0, collectedEvents.length - MAX_COLLECTED_EVENTS);
      }
      if (Number.isFinite(Number(ev.seq)) && Number(ev.seq) > afterSeq) {
        afterSeq = Number(ev.seq);
      }

      const outcome = tracker.processEvent(ev);
      if (!outcome) continue;

      if (outcome.action === 'dispatched') {
        if (typeof ctx.onBackgroundReply === 'function') {
          ensureBackgroundWatch({
            cliPath: activeCliPath, target, config, file, isCmdShim: activeIsCmdShim,
            afterSeq, dispatchSeq: outcome.dispatchSeq, reqSeq, deadline, ctx,
          });
        }
        return {
          ok: true,
          error: null,
          text: outcome.text,
          taskId: outcome.taskId,
          state: 'dispatched',
          contextTokens: null,
          stdout: JSON.stringify(outcome.ev),
          stderr: lastStderr,
          promptFile: file,
        };
      }

      if (outcome.action === 'told') {
        if (typeof ctx.onBackgroundReply === 'function') {
          ensureBackgroundWatch({
            cliPath: activeCliPath, target, config, file, isCmdShim: activeIsCmdShim,
            afterSeq: reqSeq, dispatchSeq: outcome.dispatchSeq, reqSeq, deadline, ctx,
          });
          return {
            ok: true,
            error: null,
            text: '',
            silent: true,
            taskId: outcome.taskId,
            state: 'told',
            contextTokens: null,
            stdout: JSON.stringify(outcome.ev),
            stderr: lastStderr,
            promptFile: file,
          };
        }
        continue;
      }

      if (outcome.action === 'failed') {
        return {
          ok: false,
          error: outcome.error,
          taskId: outcome.taskId,
          state: 'failed',
          stdout: JSON.stringify(outcome.ev),
          stderr: lastStderr,
          promptFile: file,
        };
      }

      if (outcome.action === 'asking') {
        if (outcome.choice) {
          rememberPendingChoice(target.room, ctx?.chatId, outcome.choice, outcome.dispatchSeq, ctx?.senderId);
        }
        if (outcome.dispatchSeq && typeof ctx.onBackgroundReply === 'function') {
          ensureBackgroundWatch({
            cliPath: activeCliPath,
            target,
            config,
            file,
            isCmdShim: activeIsCmdShim,
            afterSeq,
            dispatchSeq: outcome.dispatchSeq,
            reqSeq,
            deadline,
            ctx,
            initialPushedReplies: outcome.text ? [outcome.text] : [],
            initialPushedCount: outcome.text ? 1 : 0,
            initialPendingChoice: outcome.choice || null,
          });
        }
        return {
          ok: true,
          error: null,
          text: outcome.text,
          taskId: outcome.taskId,
          state: 'asking',
          contextTokens: null,
          stdout: JSON.stringify(outcome.ev),
          stderr: lastStderr,
          promptFile: file,
        };
      }

      if (outcome.action === 'silent') {
        console.log(`[Mira后台结果未回群] ${outcome.reason}`);
        return {
          ok: true,
          error: null,
          text: '',
          silent: true,
          taskId: outcome.taskId,
          state: 'silent',
          contextTokens: null,
          stdout: JSON.stringify(outcome.ev),
          stderr: lastStderr,
          promptFile: file,
        };
      }

      if (outcome.action === 'reply') {
        if (outcome.choice) {
          rememberPendingChoice(target.room, ctx?.chatId, outcome.choice, outcome.dispatchSeq, ctx?.senderId);
        }
        if (outcome.asking && outcome.dispatchSeq && typeof ctx.onBackgroundReply === 'function') {
          ensureBackgroundWatch({
            cliPath: activeCliPath,
            target,
            config,
            file,
            isCmdShim: activeIsCmdShim,
            afterSeq,
            dispatchSeq: outcome.dispatchSeq,
            reqSeq,
            deadline,
            ctx,
            initialPushedReplies: outcome.text ? [outcome.text] : [],
            initialPushedCount: outcome.text ? 1 : 0,
            initialPendingChoice: outcome.choice || null,
          });
        }
        return {
          ok: Boolean(outcome.text),
          error: outcome.text ? null : 'Mira 助手未返回文本内容',
          text: outcome.text,
          taskId: outcome.taskId,
          state: outcome.state || 'done',
          contextTokens: null,
          stdout: JSON.stringify(outcome.ev),
          stderr: lastStderr,
          promptFile: file,
        };
      }
    }
  }

  return {
    ok: false,
    noSessionRetry: true,
    error: `等待 Mira 助手（${target.room}）回复超时（${Math.round(timeoutMs / 60000)} 分钟），请确认 Mira 桌面端正在运行`,
    stdout: JSON.stringify(collectedEvents.slice(-5)),
    stderr: lastStderr,
    promptFile: file,
  };
}

// ---------- session 模式：通过 ui-cli prompt/send 在工作台运行独立会话 ----------
async function runInSessionMode(cliPath, promptText, taskId, file, images, config) {
  const port = resolveMiraPort(config);
  const timeoutMs = Math.max(30000, Number(config.agentTimeoutMs) || 900000);
  const cwd = resolveOption(config, 'miraCwd', 'MIRA_CWD') || config.agentCwd || process.cwd();
  const assistant = resolveOption(config, 'miraAssistant', 'MIRA_ASSISTANT');
  const agent = resolveOption(config, 'miraAgent', 'MIRA_AGENT');
  const model = resolveOption(config, 'miraModel', 'MIRA_MODEL');
  const effort = resolveOption(config, 'miraEffort', 'MIRA_EFFORT');
  const route = resolveOption(config, 'miraRoute', 'MIRA_ROUTE');
  const quiet = resolveOption(config, 'miraQuiet', 'MIRA_QUIET') === '1';

  const { text: textArg, files: attachFiles } = buildTextAndFiles(promptText, file, images);
  const reuseSession = isMiraSessionKey(taskId) ? String(taskId).trim() : '';

  const args = ['ui-cli', '--port', port];
  if (reuseSession) {
    args.push('send', '--session', reuseSession, '--timeout', String(timeoutMs));
  } else {
    args.push('prompt', '--cwd', cwd, '--timeout', String(timeoutMs));
    if (assistant) args.push('--assistant', assistant);
    if (agent) args.push('--agent', agent);
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (route) args.push('--route', route);
    if (quiet) args.push('--quiet');
  }
  for (const f of attachFiles) {
    args.push('--file', f);
  }
  args.push('--text', textArg);

  const res = await spawnCapture(cliPath, args, {
    cwd,
    shell: false,
    timeoutMs: timeoutMs + 30000,
    label: 'mirasim',
  });

  if (res.timedOut) {
    return {
      ok: false,
      error: `Mira 执行超时（${Math.round(timeoutMs / 60000)} 分钟）`,
      stdout: res.stdout,
      stderr: res.stderr,
      promptFile: file,
    };
  }

  const parsed = extractJson(res.stdout);
  if (!res.ok) {
    const rawErr = (parsed?.error || res.stderr || res.stdout || res.error || '').toString().trim().slice(-300);
    const connHint = /ECONNREFUSED|connect|not listening|unreachable|token/i.test(rawErr)
      ? `（无法连接 Mira 本地服务端口 ${port}，请确认 Mira 桌面端已启动）`
      : '';
    return {
      ok: false,
      error: `Mira 执行失败${connHint}: ${rawErr || `退出码 ${res.code}`}`,
      stdout: res.stdout,
      stderr: res.stderr,
      promptFile: file,
    };
  }

  if (!parsed) {
    return {
      ok: false,
      error: `无法解析 Mira JSON 输出: ${String(res.stdout || '').trim().slice(-300)}`,
      stdout: res.stdout,
      stderr: res.stderr,
      promptFile: file,
    };
  }

  const sessionKey = String(parsed.sessionKey || reuseSession || '').trim() || null;
  const replyText = extractReplyText(parsed);
  const phase = parsed.phase || parsed.status || (parsed.settled ? 'done' : 'running');

  if (parsed.error) {
    return {
      ok: false,
      error: `Mira 返回错误: ${parsed.error}`,
      taskId: sessionKey,
      state: phase,
      stdout: res.stdout,
      stderr: res.stderr,
      promptFile: file,
    };
  }

  if (parsed.settled === false && !replyText) {
    const hasPending = Array.isArray(parsed.pendingInteractions) && parsed.pendingInteractions.length > 0;
    return {
      ok: false,
      error: hasPending
        ? `Mira 会话（${sessionKey || '-'}）正在等待人工审批/交互，请在 Mira 桌面端确认`
        : `Mira 回合尚未完成（phase=${phase}, session=${sessionKey || '-'}）`,
      taskId: sessionKey,
      state: phase,
      stdout: res.stdout,
      stderr: res.stderr,
      promptFile: file,
    };
  }

  return {
    ok: Boolean(replyText),
    error: replyText ? null : `Mira 未返回可回推文本（phase=${phase}）`,
    text: replyText,
    taskId: sessionKey,
    state: phase,
    contextTokens: null,
    stdout: res.stdout,
    stderr: res.stderr,
    promptFile: file,
  };
}

module.exports = {
  id: 'mira',
  aliases: ['mirasim'],
  name: 'Mira',
  defaultMaxConcurrent: 1, // 默认助手 DM 聊天模式同助手串行，避免互相抢 seq；session 模式可在 agents.json 放开 maxConcurrent
  resolveMiraCli,
  resolveMiraPort,
  resolveMiraMode,
  resolveChatTarget,
  _internal: {
    collectMiraMentionTokens,
    neutralizeChatMentions,
    extractExplicitPublicReply,
    extractPublicReply,
    resolveBackgroundText,
    formatCards,
    appendCardsToText,
    formatAskDetails,
    formatAskText,
    parseChoiceIndices,
    resolveChoiceReplyAnnotation,
    rememberPendingChoice,
    clearPendingChoice,
    makeChoiceKey,
    pendingChoices,
    isInternalRelayEvent,
    createChatEventTracker,
    createBackgroundWatchTracker,
    resolveWatchStoreFile,
    loadPersistedWatches,
    upsertPersistedWatch,
    removePersistedWatch,
    ensureBackgroundWatch,
    activeWatches,
    parsePositiveSeq,
    stopAllWatches: async () => {
      const watches = [...activeWatches.values()];
      for (const w of watches) {
        if (typeof w?.stop === 'function') w.stop();
      }
      await Promise.allSettled(watches.map((w) => w?.promise).filter(Boolean));
    },
    isPermanentWaitError,
    resolveWaitRetryTiming,
    computeWaitRetryDelayMs,
  },

  async stopAll() {
    const watches = [...activeWatches.values()];
    for (const w of watches) {
      if (typeof w?.stop === 'function') w.stop();
    }
    await Promise.allSettled(watches.map((w) => w?.promise).filter(Boolean));
  },

  // 服务重启后自动恢复尚未完成的 Mira 后台线程监听，防止重启期间或重启后完成的任务结果漏推
  async resume(config = {}, runtime = {}) {
    const storeFile = resolveWatchStoreFile(config);
    if (!storeFile || !fs.existsSync(storeFile)) return { resumed: 0, pruned: 0 };
    if (typeof runtime?.deliverBackgroundReply !== 'function') return { resumed: 0, pruned: 0 };

    const all = loadPersistedWatches(storeFile);
    const entries = Object.values(all);
    if (!entries.length) return { resumed: 0, pruned: 0 };

    const globalCliPath = resolveMiraCli(config);
    const now = Date.now();
    let resumed = 0;
    let pruned = 0;

    for (const entry of entries) {
      const key = entry?.key;
      const hardDeadline = Number(entry?.hardDeadline) || 0;
      if (!key || !entry?.room || !entry?.dispatchSeq || !entry?.delivery?.channel || !entry?.delivery?.chatId || (hardDeadline > 0 && hardDeadline <= now)) {
        if (key) removePersistedWatch(storeFile, key);
        pruned += 1;
        continue;
      }

      const agent = (entry.delivery.agentId && runtime.agentManager && typeof runtime.agentManager.getById === 'function')
        ? runtime.agentManager.getById(entry.delivery.agentId)
        : null;
      const effCfg = agent && agent.overrides ? { ...config, ...agent.overrides } : config;
      const entryCliPath = resolveMiraCli(effCfg) || globalCliPath;
      if (!entryCliPath) continue;
      const entryIsCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(entryCliPath);
      const target = {
        assistant: entry.assistant || '',
        assistantUid: entry.assistantUid || normalizeAssistantUid(entry.assistant || ''),
        room: entry.room,
        asUid: entry.asUid || '',
        chatDir: entry.chatDir || resolveChatDir(effCfg),
      };
      const delivery = {
        ...entry.delivery,
        requirePublicTag: typeof entry.delivery?.requirePublicTag === 'boolean'
          ? entry.delivery.requirePublicTag
          : Boolean(entry.requirePublicTag ?? entry.isProduct ?? entry.delivery?.isProductAgent),
      };
      const ctx = {
        channel: delivery.channel,
        chatId: delivery.chatId,
        senderId: delivery.senderId || '',
        senderName: delivery.senderName || '',
        agent,
        delivery,
        onBackgroundReply: (background) => runtime.deliverBackgroundReply(delivery, background),
      };

      ensureBackgroundWatch({
        cliPath: entryCliPath,
        target,
        config: effCfg,
        file: delivery.promptFile || null,
        isCmdShim: entryIsCmdShim,
        afterSeq: Number(entry.afterSeq) || 0,
        dispatchSeq: Number(entry.dispatchSeq),
        reqSeq: Number(entry.reqSeq) || 0,
        deadline: now + (Number(effCfg.agentTimeoutMs) || 900000),
        ctx,
        initialPushedReplies: Array.isArray(entry.pushedReplies) ? entry.pushedReplies : [],
        initialPushedCount: Number(entry.pushedCount) || 0,
        initialPendingHanded: Boolean(entry.pendingHanded),
        initialPendingChoice: entry.pendingChoice || null,
        createdAt: Number(entry.createdAt) || now,
        hardDeadline,
      });
      resumed += 1;
    }

    if (resumed || pruned) {
      console.log(`[Mira监听恢复] 启动恢复 ${resumed} 条进行中后台任务监听${pruned ? `（清理过期 ${pruned} 条）` : ''}`);
    }
    return { resumed, pruned };
  },

  describe(config = {}) {
    const cli = resolveMiraCli(config);
    const mode = resolveMiraMode(config);
    if (mode === 'chat') {
      const target = resolveChatTarget(config);
      return `（模式: 助手窗口 chat, 助手: ${target.assistant}, 房间: ${target.room || '未找到'}, CLI: ${cli ? '已就绪' : '未找到 mirasim'}）`;
    }
    const port = resolveMiraPort(config);
    const assistant = resolveOption(config, 'miraAssistant', 'MIRA_ASSISTANT');
    const agent = resolveOption(config, 'miraAgent', 'MIRA_AGENT');
    const target = assistant
      ? `Assistant: ${assistant}`
      : (agent ? `Agent: ${agent}` : '默认 Agent');
    return `（模式: 工作台 session, ${target}, 端口: ${port}, CLI: ${cli ? '已就绪' : '未找到 mirasim'}）`;
  },

  async run(promptText, taskId, file, images, config = {}, ctx = {}) {
    const cliPath = resolveMiraCli(config);
    if (!cliPath) {
      return {
        ok: false,
        error: '未找到 mirasim CLI，请确认已安装 Mira 或在 config/app.json 中设置 runners.mira.cliPath（MIRA_CLI_PATH）',
        promptFile: file,
      };
    }
    const mode = resolveMiraMode(config);
    if (mode === 'chat') {
      return runInChatMode(cliPath, promptText, file, images, config, ctx);
    }
    return runInSessionMode(cliPath, promptText, taskId, file, images, config);
  },
};
