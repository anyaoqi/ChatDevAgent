const fs = require('node:fs');
const path = require('node:path');
const { makeChatKey, migrateLegacyDataFile } = require('./utils');

function createStorage(config) {
  const dataDir = config.dataDir || config.logDir;
  const promptDir = config.promptDir || config.logDir;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(config.logDir, { recursive: true });
  fs.mkdirSync(promptDir, { recursive: true });
  fs.mkdirSync(config.imageDir, { recursive: true });
  fs.mkdirSync(config.fileDir, { recursive: true });

  migrateLegacyDataFile(config.sessionFile, [
    config.legacyTempDir && path.join(config.legacyTempDir, 'agent-sessions.json'),
    path.join(config.logDir, 'agent-sessions.json'),
  ]);
  migrateLegacyDataFile(config.historyFile, [
    config.legacyTempDir && path.join(config.legacyTempDir, 'agent-group-history.json'),
    path.join(config.logDir, 'agent-group-history.json'),
  ]);

  // ---------- 过期文件清理 ----------
  function cleanOldLogs() {
    const now = Date.now();
    let removed = 0;

    for (const file of [config.reqLog, config.replyLog]) {
      try {
        const st = fs.statSync(file);
        if (config.logRetentionDays > 0 && now - st.mtimeMs > config.logRetentionDays * 86400000) {
          fs.unlinkSync(file);
          removed++;
          console.log(`[清理] 删除过期日志 ${path.basename(file)}`);
        }
      } catch { /* 忽略 */ }
    }

    if (config.promptRetentionDays > 0) {
      const cutoff = now - config.promptRetentionDays * 86400000;
      const dirsToClean = [...new Set([promptDir, config.logDir].filter(Boolean))];
      for (const dir of dirsToClean) {
        try {
          for (const name of fs.readdirSync(dir)) {
            const m = /^agent-prompt-(\d+)-[\w.-]+\.txt$/.exec(name);
            if (!m) continue;
            const ts = Number(m[1]);
            const fileMs = ts > 1e12 ? ts : ts * 1000;
            if (fileMs < cutoff) {
              try { fs.unlinkSync(path.join(dir, name)); removed++; } catch { /* 忽略 */ }
            }
          }
        } catch { /* 忽略 */ }
      }
    }

    if (config.imageRetentionDays > 0) {
      const cutoff = now - config.imageRetentionDays * 86400000;
      for (const dir of [config.imageDir, config.fileDir]) {
        try {
          for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            try {
              const st = fs.statSync(full);
              if (st.isFile() && st.mtimeMs < cutoff) {
                fs.unlinkSync(full);
                removed++;
              }
            } catch { /* 忽略 */ }
          }
        } catch { /* 忽略 */ }
      }
    }

    if (removed) console.log(`[清理] 共删除 ${removed} 个过期文件`);
    return removed;
  }

  cleanOldLogs();
  if (config.logRetentionDays > 0 || config.promptRetentionDays > 0 || config.imageRetentionDays > 0) {
    const cleanupTimer = setInterval(cleanOldLogs, 24 * 60 * 60 * 1000);
    cleanupTimer.unref();
  }

  // ---------- 会话映射 ----------
  let sessions = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(config.sessionFile, 'utf8'));
    if (parsed && typeof parsed === 'object') sessions = parsed;
  } catch { sessions = {}; }

  function saveSessions() {
    try {
      fs.writeFileSync(config.sessionFile, JSON.stringify(sessions, null, 2), 'utf8');
    } catch (e) {
      console.error('[ERROR] 写会话映射失败', config.sessionFile, e.message);
    }
  }

  function currentSession(channel, chatId) {
    const key = makeChatKey(channel, chatId);
    const s = sessions[key];
    if (!s || !s.taskId) return null;
    if (Date.now() - Number(s.lastAt || 0) > config.sessionIdleMs) {
      console.log(`[会话] 群=${key} 空闲超时，换新会话（旧 ${s.taskId}）`);
      delete sessions[key];
      saveSessions();
      return null;
    }
    return s.taskId;
  }

  function rememberSession(channel, chatId, taskId) {
    if (!taskId) return;
    sessions[makeChatKey(channel, chatId)] = { taskId, lastAt: Date.now() };
    saveSessions();
  }

  // 内存级「正在使用中的会话」占位表（防止并发启动的两个任务在首个任务写盘前抢到同一个 Orca Chat）
  const inFlightSessions = new Map(); // sessionId -> chatKey

  function reserveSession(channel, chatId, sessionId) {
    if (!sessionId) return false;
    const key = makeChatKey(channel, chatId);
    const sid = String(sessionId);
    const holder = inFlightSessions.get(sid);
    if (holder && holder !== key) return false;
    inFlightSessions.set(sid, key);
    return true;
  }

  function releaseSession(sessionId, channel, chatId) {
    if (!sessionId) return;
    const sid = String(sessionId);
    if (!channel && !chatId) {
      inFlightSessions.delete(sid);
      return;
    }
    const key = makeChatKey(channel, chatId);
    if (inFlightSessions.get(sid) === key) inFlightSessions.delete(sid);
  }

  // 其他群已占用（或正在并发占位）的会话 ID（避免多个群共用同一个 Agent 会话导致上下文串线）
  function claimedSessionIds(channel, chatId) {
    const self = makeChatKey(channel, chatId);
    const ids = new Set();
    for (const [key, s] of Object.entries(sessions)) {
      if (key !== self && s && s.taskId) ids.add(String(s.taskId));
    }
    for (const [sid, key] of inFlightSessions.entries()) {
      if (key !== self) ids.add(sid);
    }
    return ids;
  }

  function forgetSession(channel, chatId) {
    const key = makeChatKey(channel, chatId);
    if (sessions[key]) {
      delete sessions[key];
      saveSessions();
    }
  }

  // ---------- 群聊历史环形缓冲 ----------
  let groupHistory = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(config.historyFile, 'utf8'));
    if (parsed && typeof parsed === 'object') groupHistory = parsed;
  } catch { groupHistory = {}; }

  let historySaveTimer = null;
  function saveHistorySoon() {
    if (historySaveTimer) return;
    historySaveTimer = setTimeout(() => {
      historySaveTimer = null;
      try {
        fs.writeFileSync(config.historyFile, JSON.stringify(groupHistory, null, 2), 'utf8');
      } catch (e) {
        console.error('[ERROR] 写群聊历史失败', config.historyFile, e.message);
      }
    }, 200);
  }

  function rememberMessage(channel, chatId, who, text, images = [], files = []) {
    const validImgs = Array.isArray(images) ? images.filter((i) => i && i.localPath) : [];
    const validFiles = Array.isArray(files) ? files.filter((f) => f && f.localPath) : [];
    if (!config.historyEnabled || (!text && !validImgs.length && !validFiles.length)) return;
    const key = makeChatKey(channel, chatId);
    const now = Date.now();
    const list = Array.isArray(groupHistory[key]) ? groupHistory[key] : [];
    const fresh = list.filter((m) => now - Number(m.at || 0) <= config.historyMaxAgeMs);
    // 同一条 OA 群消息会被多个机器人回调重复推送，短时间窗口内相同发送人+相同文本只记一次历史
    const last = fresh[fresh.length - 1];
    if (last && last.who === String(who || '未知') && last.text === String(text || '') && now - Number(last.at || 0) < 1500) {
      return;
    }
    const entry = { at: now, who: String(who || '未知'), text: String(text || '') };
    if (validImgs.length) {
      entry.images = validImgs.map((i) => ({ localPath: i.localPath, name: i.name || '', fileId: i.fileId || '' }));
    }
    if (validFiles.length) {
      entry.files = validFiles.map((f) => ({ localPath: f.localPath, name: f.name || '', fileId: f.fileId || '' }));
    }
    fresh.push(entry);
    groupHistory[key] = fresh.slice(-config.historyMaxMessages);
    saveHistorySoon();
  }

  function readHistory(channel, chatId) {
    if (!config.historyEnabled) return [];
    const key = makeChatKey(channel, chatId);
    const list = Array.isArray(groupHistory[key]) ? groupHistory[key] : [];
    const now = Date.now();
    const fresh = list.filter((m) => now - Number(m.at || 0) <= config.historyMaxAgeMs);
    const mapped = fresh.map((m) => ({
      time: new Date(Number(m.at)).toLocaleTimeString('zh-CN', { hour12: false }),
      who: m.who || '未知',
      text: String(m.text || '').slice(0, config.historyItemMaxChars),
      images: Array.isArray(m.images) ? m.images.filter((i) => i && i.localPath && fs.existsSync(i.localPath)) : [],
      files: Array.isArray(m.files) ? m.files.filter((f) => f && f.localPath && fs.existsSync(f.localPath)) : [],
    }));

    if (config.historyMaxPromptChars > 0) {
      let total = 0;
      const picked = [];
      for (let i = mapped.length - 1; i >= 0; i--) {
        const imgCost = (mapped[i].images || []).reduce((acc, im) => acc + im.localPath.length + 12, 0);
        const fileCost = (mapped[i].files || []).reduce((acc, fl) => acc + fl.localPath.length + 12, 0);
        const cost = mapped[i].text.length + imgCost + fileCost + 20;
        if (total + cost > config.historyMaxPromptChars) break;
        total += cost;
        picked.push(mapped[i]);
      }
      return picked.reverse();
    }
    return mapped;
  }

  function historyTrigger(question) {
    if (config.historyAlways) return 'always';
    const text = String(question || '');
    for (const word of config.historyTriggerWords) {
      if (text.includes(word)) return word;
    }
    const hasQuestion = config.historyNoInfoWords.some((w) => text.includes(w));
    if (config.historyShortMessageChars > 0 && text.length <= config.historyShortMessageChars && !hasQuestion) {
      return '短消息兜底';
    }
    if (!hasQuestion && text.length <= 16) {
      return '指令式兜底';
    }
    return null;
  }

  // ---------- 去重 ----------
  const seen = new Map();
  function duplicateGap(channel, chatId, senderId, seed) {
    const key = `${channel || ''}|${chatId}|${senderId}|${seed}`;
    const now = Date.now();
    for (const [k, t] of seen) {
      if (now - t > config.dedupeWindowMs) seen.delete(k);
    }
    const last = seen.get(key);
    seen.set(key, now);
    return last === undefined ? null : now - last;
  }

  return {
    sessions,
    groupHistory,
    cleanOldLogs,
    currentSession,
    rememberSession,
    forgetSession,
    claimedSessionIds,
    reserveSession,
    releaseSession,
    rememberMessage,
    readHistory,
    historyTrigger,
    duplicateGap,
    getRawHistory(channel, chatId) {
      const key = makeChatKey(channel, chatId);
      return Array.isArray(groupHistory[key]) ? groupHistory[key] : [];
    },
    listHistoryKeys() {
      return Object.keys(groupHistory);
    },
    getSessionCount() {
      return Object.keys(sessions).length;
    },
  };
}

module.exports = { createStorage };
