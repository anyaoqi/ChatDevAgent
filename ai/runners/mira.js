const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractJson, parseJsonLines, spawnCapture } = require('../../core/src/utils');

const MAX_INLINE_TEXT_CHARS = 16000;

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
  if (Number(ev.reply) === reqSeq) return true;
  if (Number(ev.card?.request) === reqSeq) return true;
  if (Array.isArray(ev.card?.requests) && ev.card.requests.map(Number).includes(reqSeq)) return true;
  return false;
}

function formatAskText(ev) {
  const base = String(ev?.text || '').trim();
  if (base) return base;
  const qs = Array.isArray(ev?.card?.questions) ? ev.card.questions : [];
  const firstQ = qs[0]?.question || qs[0]?.text || '';
  return firstQ ? `请在 Mira 助手窗口确认：${firstQ}` : 'Mira 助手正在等待你的确认，请在 Mira 聊天窗口回复。';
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
// 防止 [最近群聊] 等历史上下文中的 @产品助手-北辰 等意外唤醒其他助手导致串台。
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

function isProductContext(ctx = {}) {
  const agent = ctx?.agent;
  if (!agent) return false;
  return agent.role === 'product' || /(^|[-_])product([-_]|$)/i.test(String(agent.id || ''));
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

function stripBlockquotePrefix(s) {
  return String(s || '')
    .split('\n')
    .map((line) => line.replace(/^\s*>\s?/, ''))
    .join('\n')
    .trim();
}

function truncateBeforeInternalTail(s) {
  const lines = String(s || '').split('\n');
  const stopRe = /^(?:#{1,6}\s+|[-=]{3,}\s*$|【\/群回复】|\[\/群回复\]|(?:内部提示|内部备注|内部说明|内部记录|登记要点|核查范围|需要你跟|需你跟|需确认|待办|后续动作|附注|说明|备注)(?:（[^）]*）|\([^)]*\))?\s*[：:])/i;
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (kept.length > 0 && stopRe.test(trimmed)) break;
    kept.push(line);
  }
  return stripBlockquotePrefix(kept.join('\n')).trim();
}

function extractExplicitPublicReply(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const tagged = /(?:【群回复】|\[群回复\])\s*([\s\S]*?)(?:【\/群回复】|\[\/群回复\]|$)/i.exec(text);
  if (tagged && tagged[1].trim()) {
    return truncateBeforeInternalTail(tagged[1]);
  }
  return '';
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

function resolveBackgroundText(rawText, isProduct) {
  const publicReply = extractPublicReply(rawText);
  if (publicReply) return publicReply;
  // 产品助手的后台报告若未标明对外回复，留在 Mira 后台，避免泄露内部任务 ID 或技术分析
  if (isProduct) return '';
  // 开发等非产品助手面向研发群，未标明对外回复时保持回推完整结果
  return String(rawText || '').trim();
}

function createChatEventTracker({ reqSeq, target, isProduct = false }) {
  const dispatchedSeqs = new Set();
  const ownedDispatchSeqs = new Set();
  const relayedReqSeqs = new Set();
  const threadMessageSeqs = new Set();
  const seenMessages = new Map();

  function processEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;

    // 支持捕获被追踪线程内通过 edit 发出的显式【群回复】，同时同步更新已缓存消息的正文
    if (ev.kind === 'edit') {
      const targetSeq = Number(ev.target);
      if (Number.isFinite(targetSeq) && seenMessages.has(targetSeq)) {
        seenMessages.set(targetSeq, { ...seenMessages.get(targetSeq), text: ev.text });
      }
      if (ev.by === target.assistantUid && threadMessageSeqs.has(targetSeq)) {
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

    const evSeq = Number(ev.seq);
    if (Number.isFinite(evSeq) && evSeq > 0) {
      seenMessages.set(evSeq, ev);
    }

    const byAssistant = ev.by === target.assistantUid;
    const repliesToReq = matchesRequest(ev, reqSeq);
    const cardType = ev.card?.type || '';
    const hasCards = Array.isArray(ev.cards) && ev.cards.length > 0;
    const threadSeq = Number(ev.thread);
    const hasThread = Number.isFinite(threadSeq) && threadSeq > 0;
    if (hasThread && dispatchedSeqs.has(threadSeq) && Number.isFinite(evSeq)) {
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
        if (Number.isFinite(Number(ev.seq))) relayedReqSeqs.add(Number(ev.seq));
      }
      return null;
    }

    // 3. 派发新后台任务卡片（dispatch）：严格校验由目标助手发出，防止其他助手误被唤醒后抢占归属
    if (cardType === 'dispatch' && byAssistant && (repliesToReq || (!ev.card?.handedBy && !Number.isFinite(Number(ev.reply))))) {
      const dispatchSeq = Number(ev.seq);
      if (Number.isFinite(dispatchSeq)) {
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
    const matchesRelayedReq = Number.isFinite(Number(ev.card?.request)) && relayedReqSeqs.has(Number(ev.card.request));
    const recordSeq = Number(ev.card?.record);
    const matchesTaskEnd = cardType === 'task-end' && (byAssistant || ownsDispatchedThread) && (
      (Number.isFinite(recordSeq) && (dispatchedSeqs.has(recordSeq) || ownedDispatchSeqs.has(recordSeq)))
      || (byAssistant && repliesToReq)
    );
    const canRelayBackground = byAssistant || ownsDispatchedThread;
    const isBackgroundEvent = matchesTaskEnd || (canRelayBackground && inDispatchedThread && (repliesToReq || matchesRelayedReq || !Number.isFinite(Number(ev.reply))));

    if (isBackgroundEvent) {
      const finalMarker = ev.kind === 'report'
        || cardType === 'task-end'
        || (cardType === 'assist' && ['done', 'failed'].includes(String(ev.card?.state || '')));
      if (finalMarker) {
        const state = ev.state || ev.card?.state || 'done';
        const rawText = effectiveText;
        const sessionKey = String(ev.session || ev.card?.session || `${target.room}#${ev.seq}`);
        if (state === 'failed') {
          return {
            action: 'failed',
            error: rawText || 'Mira 派发任务执行失败',
            taskId: sessionKey,
            ev,
          };
        }
        const resolvedText = resolveBackgroundText(rawText, isProduct);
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
          taskId: sessionKey,
          state: 'done',
          ev,
        };
      }
      return null;
    }

    // 5. 主会话标准回复（无 thread）：严格要求目标助手发出且归属当前请求
    const hasExplicitReqRef = Number.isFinite(Number(ev.reply)) || Number.isFinite(Number(ev.card?.request));
    if (cardType === 'assist' && !hasThread && byAssistant && (repliesToReq || !hasExplicitReqRef)) {
      const state = ev.card?.state || 'done';
      const sessionKey = String(ev.card?.session || `${target.room}#${ev.seq}`);
      const replyText = effectiveText;
      if (state === 'failed') {
        return {
          action: 'failed',
          error: replyText || 'Mira 助手处理失败',
          taskId: sessionKey,
          ev,
        };
      }
      // 主会话通过 card.told 把消息转交给了已有后台线程（例如重复反馈/补充信息）：
      // 此时 ev.text 是内部转交提示，不发进群，登记对应线程并继续等待后台线程给出最终结果。
      const toldList = Array.isArray(ev.card?.told) ? ev.card.told : [];
      if (toldList.length > 0) {
        for (const item of toldList) {
          const tSeq = Number(item?.seq);
          if (Number.isFinite(tSeq) && tSeq > 0) dispatchedSeqs.add(tSeq);
        }
        return null;
      }
      if (state === 'done') {
        const extracted = extractPublicReply(replyText);
        return {
          action: 'reply',
          text: extracted || replyText,
          taskId: sessionKey,
          state: 'done',
          ev,
        };
      }
    }

    // 6. 助手发起了需要人工确认的 ask 卡片
    if (cardType === 'ask' && byAssistant && (inDispatchedThread || repliesToReq || !Number.isFinite(Number(ev.reply)))) {
      return {
        action: 'asking',
        text: formatAskText(ev),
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

function createBackgroundWatchTracker({ dispatchSeq, reqSeq, target, isProduct = false }) {
  const threadMessageSeqs = new Set();
  if (Number.isFinite(Number(dispatchSeq)) && Number(dispatchSeq) > 0) {
    threadMessageSeqs.add(Number(dispatchSeq));
  }
  const relayedReqSeqs = new Set();
  const seenMessages = new Map();
  const pushedReplies = new Set();
  let pushedCount = 0;
  let pendingHanded = false;

  function processEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;

    // 1. 捕获线程内编辑消息（kind: "edit"）中的显式【群回复】...【/群回复】，并同步更新消息缓存
    //    开发助手在跨助手接力时常将【群回复】以 edit 形式写入线程，不能漏掉；
    //    同时严格只认显式标签，绝不误推中间态开工说明或详细技术报告。
    if (ev.kind === 'edit') {
      const targetSeq = Number(ev.target);
      if (Number.isFinite(targetSeq) && seenMessages.has(targetSeq)) {
        seenMessages.set(targetSeq, { ...seenMessages.get(targetSeq), text: ev.text });
      }
      if (!threadMessageSeqs.has(targetSeq)) return null;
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

    const evSeq = Number(ev.seq);
    if (Number.isFinite(evSeq) && evSeq > 0) {
      seenMessages.set(evSeq, ev);
    }

    const cardType = ev.card?.type || '';
    const repliesToReq = matchesRequest(ev, reqSeq);
    const inDispatchedThread = Number(ev.thread) === dispatchSeq;
    const recordSeq = Number(ev.card?.record);
    const matchesTaskEnd = cardType === 'task-end' && (
      recordSeq === dispatchSeq
      || (!Number.isFinite(recordSeq) && ev.by === target.assistantUid && repliesToReq)
    );
    const isCardReplyToThread = cardType === 'card-reply' && threadMessageSeqs.has(Number(ev.card?.target));
    const isRelayedChild = Number.isFinite(Number(ev.card?.request)) && relayedReqSeqs.has(Number(ev.card.request));
    const belongsToThread = inDispatchedThread || matchesTaskEnd || isCardReplyToThread || isRelayedChild;

    if (belongsToThread && Number.isFinite(evSeq)) {
      threadMessageSeqs.add(evSeq);
    }

    // 2. 内部中继消息（包括跨助手交接 relay:join）：绝不发群，登记续期并标记交接状态
    if (isInternalRelayEvent(ev, target.assistantUid)) {
      if (belongsToThread || repliesToReq) {
        if (Number.isFinite(evSeq)) {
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

    // 3. 进度/taken/card-reply 等中间状态：保活继续监听
    if (ev.progress || isCardReplyToThread || (cardType === 'assist' && ev.card?.state === 'taken')) {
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
      || (cardType === 'assist' && ['done', 'failed'].includes(String(ev.card?.state || '')));
    if (!finalMarker) return { touched: true };

    const state = ev.state || ev.card?.state || 'done';
    if (state === 'failed') {
      return {
        failed: effectiveText || 'Mira 派发任务执行失败',
        done: true,
        touched: true,
      };
    }

    const isAsking = state === 'asking' || (Array.isArray(ev.cards) && ev.cards.length > 0);
    // 被交接的助手（或包含 doer 的 task-end）完成时，清除 pendingHanded
    if (pendingHanded) {
      const completedByOther = Boolean(ev.by && ev.by !== target.assistantUid && cardType === 'assist' && state === 'done');
      const endedAfterHandover = Boolean(cardType === 'task-end' && state === 'done');
      if (completedByOther || endedAfterHandover) {
        pendingHanded = false;
      }
    }

    const publicReply = resolveBackgroundText(effectiveText, isProduct);
    if (publicReply && !pushedReplies.has(publicReply)) {
      pushedReplies.add(publicReply);
      pushedCount += 1;
      return {
        emit: {
          text: publicReply,
          taskId: String(ev.session || ev.card?.session || `${target.room}#${ev.seq}`),
          ev,
        },
        // 交接还在进行时不退出；否则成功发出本轮对外回复后结束监听（单轮常规任务直接收尾）
        done: !pendingHanded,
        touched: true,
      };
    }

    // 本轮没有新的对外回复：
    // - 若是 asking（等待人工在 Mira 点卡片确认）或仍在跨助手交接中，绝不退出；
    // - 若整条线程尚未给群发过任何真正结果（pushedCount === 0），也继续守着等待后续轮次；
    // - 若之前已经通过 edit 发出过【群回复】，且收到最终 task-end(done) 或 handed 交卷结单且无交接待完成，则干净结束。
    if (!isAsking && !pendingHanded && state === 'done' && pushedCount > 0 && (cardType === 'task-end' || handedAnswer)) {
      return { done: true, touched: true };
    }
    return {
      suppressed: !publicReply && pushedCount === 0,
      done: false,
      touched: true,
    };
  }

  return { processEvent, threadMessageSeqs, pushedReplies };
}

// dispatch 的 said 会先回群；后台任务继续在独立监听中等待，支持多轮卡片确认、跨助手交接与 edit【群回复】捕获。
async function watchDispatchedChat({ cliPath, target, config, file, isCmdShim, afterSeq: initialAfterSeq, dispatchSeq, reqSeq, deadline, ctx }) {
  const isProduct = isProductContext(ctx);
  let afterSeq = initialAfterSeq;
  let lastStderr = '';
  const tracker = createBackgroundWatchTracker({ dispatchSeq, reqSeq, target, isProduct });

  const now0 = Date.now();
  const baseTimeout = Math.max(30000, deadline - now0);
  const idleWindowMs = Math.max(baseTimeout, Number(config.miraBackgroundIdleMs || process.env.MIRA_BACKGROUND_IDLE_MS) || 30 * 60 * 1000);
  const maxWindowMs = Math.max(idleWindowMs, Number(config.miraBackgroundMaxMs || process.env.MIRA_BACKGROUND_MAX_MS) || 2 * 60 * 60 * 1000);
  const hardDeadline = now0 + maxWindowMs;
  let activeDeadline = Math.min(hardDeadline, now0 + idleWindowMs);
  let loggedSuppressed = false;

  while (Date.now() < activeDeadline) {
    const remainSec = Math.max(1, Math.min(30, Math.ceil((activeDeadline - Date.now()) / 1000)));
    const waitArgs = ['chat', 'wait', target.room];
    if (target.asUid) waitArgs.push('--as', target.asUid);
    waitArgs.push('--after', String(afterSeq), '--timeout', String(remainSec), '--format', 'jsonl');
    const waitRes = await spawnCapture(cliPath, waitArgs, {
      cwd: config.agentCwd || process.cwd(),
      shell: isCmdShim,
      timeoutMs: (remainSec + 15) * 1000,
      label: 'mirasim-chat-background-wait',
    });
    if (waitRes.stderr) lastStderr = waitRes.stderr;
    if (waitRes.timedOut || waitRes.code === 2) continue;
    if (waitRes.code !== 0) {
      console.log(`[Mira后台结果监听失败] ${String(waitRes.stderr || waitRes.stdout || waitRes.error || '').trim().slice(-300)}`);
      return;
    }

    for (const ev of parseJsonLines(waitRes.stdout)) {
      if (Number.isFinite(Number(ev.seq)) && Number(ev.seq) > afterSeq) afterSeq = Number(ev.seq);
      const step = tracker.processEvent(ev);
      if (!step) continue;

      if (step.touched) {
        activeDeadline = Math.min(hardDeadline, Date.now() + idleWindowMs);
      }
      if (step.failed) {
        console.log(`[Mira后台任务失败] ${step.failed.slice(-300)}`);
        return;
      }
      if (step.suppressed && !loggedSuppressed) {
        loggedSuppressed = true;
        console.log(`[Mira后台中间结果未回群] 线程 #${dispatchSeq} 本轮未含「【群回复】」标记，已留在 Mira 并继续监听后续进展。`);
      }
      if (step.emit && typeof ctx.onBackgroundReply === 'function') {
        await ctx.onBackgroundReply({
          text: step.emit.text,
          taskId: step.emit.taskId,
          state: 'done',
          promptFile: file,
        });
      }
      if (step.done) return;
    }
  }
  console.log(`[Mira后台结果监听结束/超时] room=${target.room} dispatch=${dispatchSeq}${lastStderr ? ` ${String(lastStderr).trim().slice(-200)}` : ''}`);
}

// ---------- chat 模式：直接往 Mira 助手聊天窗口发消息并阻塞等待回复 ----------
async function runInChatMode(cliPath, promptText, file, images, config, ctx = {}) {
  const target = resolveChatTarget(config);
  if (!target.room) {
    return {
      ok: false,
      error: `未找到 Mira 助手 ${target.assistant} 的聊天房间，请先在 Mira 中打开一次该助手或在 core/.env 设置 MIRA_CHAT_ROOM`,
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

  const postRes = await spawnCapture(cliPath, postArgs, {
    cwd: config.agentCwd || process.cwd(),
    shell: isCmdShim,
    timeoutMs: 30000,
    stdinText: neutralizeChatMentions(formatChatDisplayPrompt(promptText, ctx), target.chatDir),
    label: 'mirasim-chat-post',
  });

  if (postRes.timedOut || !postRes.ok) {
    const rawErr = (postRes.stderr || postRes.stdout || postRes.error || '').toString().trim().slice(-300);
    return {
      ok: false,
      error: `发送消息到 Mira 助手窗口失败: ${rawErr || `退出码 ${postRes.code}`}`,
      stdout: postRes.stdout,
      stderr: postRes.stderr,
      promptFile: file,
    };
  }

  const posted = extractJson(postRes.stdout);
  const reqSeq = Number(posted?.seq);
  if (!posted?.ok || !Number.isFinite(reqSeq)) {
    return {
      ok: false,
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
  const tracker = createChatEventTracker({
    reqSeq,
    target,
    isProduct: isProductContext(ctx),
  });

  while (Date.now() < deadline) {
    const remainSec = Math.max(1, Math.min(30, Math.ceil((deadline - Date.now()) / 1000)));
    const waitArgs = ['chat', 'wait', target.room];
    if (target.asUid) waitArgs.push('--as', target.asUid);
    waitArgs.push('--after', String(afterSeq), '--timeout', String(remainSec), '--format', 'jsonl');

    const waitRes = await spawnCapture(cliPath, waitArgs, {
      cwd: config.agentCwd || process.cwd(),
      shell: isCmdShim,
      timeoutMs: (remainSec + 15) * 1000,
      label: 'mirasim-chat-wait',
    });

    if (waitRes.stderr) lastStderr = waitRes.stderr;
    if (waitRes.timedOut) continue;
    // exit code 2 表示该段等待窗口暂无新消息，继续下一轮直到总超时
    if (waitRes.code !== 0 && waitRes.code !== 2) {
      const rawErr = (waitRes.stderr || waitRes.stdout || waitRes.error || '').toString().trim().slice(-300);
      return {
        ok: false,
        error: `等待 Mira 助手回复失败: ${rawErr || `退出码 ${waitRes.code}`}`,
        stdout: waitRes.stdout,
        stderr: lastStderr,
        promptFile: file,
      };
    }

    const events = parseJsonLines(waitRes.stdout);
    for (const ev of events) {
      collectedEvents.push(ev);
      if (Number.isFinite(Number(ev.seq)) && Number(ev.seq) > afterSeq) {
        afterSeq = Number(ev.seq);
      }

      const outcome = tracker.processEvent(ev);
      if (!outcome) continue;

      if (outcome.action === 'dispatched') {
        if (typeof ctx.onBackgroundReply === 'function') {
          watchDispatchedChat({
            cliPath, target, config, file, isCmdShim,
            afterSeq, dispatchSeq: outcome.dispatchSeq, reqSeq, deadline, ctx,
          }).catch((error) => console.log(`[Mira后台结果监听异常] ${error.message}`));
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

  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath);
  const res = await spawnCapture(cliPath, args, {
    cwd,
    shell: isCmdShim,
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
    isInternalRelayEvent,
    createChatEventTracker,
    createBackgroundWatchTracker,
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
        error: '未找到 mirasim CLI，请确认已安装 Mira 或在 core/.env 中设置 MIRA_CLI_PATH',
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
