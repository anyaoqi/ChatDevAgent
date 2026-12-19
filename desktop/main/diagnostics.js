const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { isPackagedRuntime, resolveRuntimeRoot, requireCore } = require('./runtime-paths');
const {
  buildHomePaths,
  resolveActiveConfigPaths,
  readConfiguration,
  loadEffectiveEnvMap,
  readDesktopPrefs,
  listBackups,
  isSensitiveEnvKey,
  redactRawEnvText,
  redactJsonValue,
  maskSecretValue,
} = requireCore('src/configuration');
const { sanitizeSecretText, sanitizeLogLine } = require('./core-supervisor');
const { inspectChannelPlugins } = require('./channel-manager');

// ── 零依赖 ZIP 归档构造器（Deflate / Store + 标准中央目录）──
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const dosTime = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((date.getSeconds() >> 1) & 0x1f);
  const year = Math.max(1980, date.getFullYear()) - 1980;
  const dosDate = ((year & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = toDosTimeDate(new Date());

  for (const item of entries) {
    const name = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name) continue;
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content ?? ''), 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);
    const useDeflate = compressed.length < rawBuf.length;
    const payload = useDeflate ? compressed : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([localHeader, nameBuf, payload]);
    localParts.push(localChunk);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localChunk.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(centralParts.length, 8);
  endRecord.writeUInt16LE(centralParts.length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, endRecord]);
}

function collectKnownSecrets(homeDir) {
  const out = new Set();
  try {
    const merged = loadEffectiveEnvMap(homeDir);
    for (const [k, v] of Object.entries(merged.env || {})) {
      const s = String(v || '').trim();
      if (isSensitiveEnvKey(k) && s.length >= 4) out.add(s);
    }
    const active = resolveActiveConfigPaths(homeDir).active;
    if (fs.existsSync(active.agentsFile)) {
      const parsed = JSON.parse(fs.readFileSync(active.agentsFile, 'utf8'));
      for (const ag of Object.values(parsed?.agents || {})) {
        for (const ch of Object.values(ag?.channels || {})) {
          for (const f of ['callbackSecret', 'webhookToken', 'signSecret', 'webhookUrl', 'appSecret', 'clientSecret', 'botSecret']) {
            const raw = String(ch?.[f] || '').trim();
            if (raw && !/^\$\{[A-Za-z0-9_]+\}$/.test(raw) && raw.length >= 4) {
              out.add(raw);
            }
          }
        }
      }
    }
  } catch {
    // 忽略读取异常
  }
  return [...out];
}

function scrubKnownSecrets(text, secretList) {
  let out = sanitizeSecretText(String(text || ''));
  for (const sec of secretList) {
    if (!sec) continue;
    if (out.includes(sec)) {
      out = out.split(sec).join(maskSecretValue(sec));
    }
  }
  return out;
}

function sanitizeSnapshotForDiagnostics(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const clone = { ...snap };
  if (Array.isArray(clone.recentEvents)) {
    clone.recentEvents = clone.recentEvents.map((ev) => ({
      at: ev.at,
      ts: ev.ts,
      traceId: ev.traceId,
      stage: ev.stage,
      level: ev.level,
      channel: ev.channel,
      agentId: ev.agentId,
      chatId: ev.chatId,
      reason: ev.reason || '',
      pushStatus: ev.pushStatus || '',
      pushError: ev.pushError ? sanitizeLogLine(ev.pushError) : '',
      // 不含原始聊天消息文本（§8.2 / A12）
      summary: ev.level === 'error' || ev.stage === 'lifecycle' ? sanitizeLogLine(ev.summary) : '[消息摘要已脱敏]',
    }));
  }
  if (Array.isArray(clone.traces)) {
    clone.traces = clone.traces.map((tr) => ({
      traceId: tr.traceId,
      startedAt: tr.startedAt,
      updatedAt: tr.updatedAt,
      channel: tr.channel,
      agentId: tr.agentId,
      chatId: tr.chatId,
      level: tr.level,
      latestStage: tr.latestStage,
      steps: Array.isArray(tr.steps)
        ? tr.steps.map((st) => ({
          at: st.at,
          stage: st.stage,
          level: st.level,
          reason: st.reason || '',
        }))
        : [],
    }));
  }
  if (clone.mira && Array.isArray(clone.mira.watches)) {
    clone.mira = {
      ...clone.mira,
      watches: clone.mira.watches.map((w) => ({
        key: w.key,
        agentId: w.agentId,
        channel: w.channel,
        chatId: w.chatId,
        startedAt: w.startedAt,
        expiresAt: w.expiresAt,
        summary: '[问题内容已排除]',
      })),
    };
  }
  return clone;
}

const CHAT_CONTENT_LOG_RE = /(?:^|\s)\[(?:收到|回答|后台回答|历史|静默|去重|丢弃)\](?:\s|$)|问题="/;

function isChatContentLogLine(line) {
  return CHAT_CONTENT_LOG_RE.test(String(line || ''));
}

function readFileTailUtf8(filePath, maxBytes = 512 * 1024) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    const total = Number(st.size || 0);
    if (total <= 0) return '';
    const limit = Math.max(1024, Number(maxBytes) || 512 * 1024);
    const readLen = Math.min(total, limit);
    const start = Math.max(0, total - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = fs.readSync(fd, buf, offset, readLen - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    let text = buf.subarray(0, offset).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
  }
}

function summarizeJsonlMetadata(filePath, maxLines = 120) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = readFileTailUtf8(filePath, 512 * 1024).split(/\r?\n/).filter(Boolean).slice(-maxLines);
    return lines.map((line) => {
      try {
        const rec = JSON.parse(line);
        // 只保留阶段/耗时/状态等诊断元数据，严格剔除 rawBody / headers / text / reply / question / prompt
        return {
          ts: rec.ts || rec.at || '',
          stage: rec.stage || '',
          channel: rec.channel || '',
          agentId: rec.agentId || '',
          chatId: rec.chatId || '',
          ok: rec.ok,
          pushed: rec.pushed,
          pushStatus: rec.pushStatus || '',
          reason: rec.reason || '',
          statusCode: rec.statusCode || null,
          elapsedMs: rec.elapsedMs || null,
          error: rec.error ? sanitizeLogLine(rec.error) : '',
        };
      } catch {
        return { parseError: true };
      }
    });
  } catch {
    return [];
  }
}

function tailPlainTextLog(filePath, maxLines = 200) {
  if (!fs.existsSync(filePath)) return '';
  try {
    const lines = readFileTailUtf8(filePath, 512 * 1024).split(/\r?\n/);
    return lines
      .filter((l) => !isChatContentLogLine(l))
      .slice(-maxLines)
      .map((l) => sanitizeLogLine(l))
      .join('\n');
  } catch {
    return '';
  }
}

/**
 * 构建脱敏诊断包（ZIP 二进制缓冲区 + 清单，§8.2 / §9.3 / A12）：
 * - 包含：脱敏配置、运行时快照、脱敏日志、JSONL 阶段元数据、通道与工具探测摘要
 * - 严格排除：全部密钥凭证、prompts/、images/、files/、群聊历史、原始请求体与回复正文
 */
function buildDiagnosticArchive({
  homeDir,
  repoRoot = resolveRuntimeRoot(),
  appVersion = '0.0.0',
  runtimeState = null,
  discoveredTools = null,
} = {}) {
  const paths = buildHomePaths(homeDir);
  const cfg = readConfiguration(homeDir, { includePreviews: true });
  const prefs = readDesktopPrefs(homeDir);
  const backups = listBackups(homeDir);
  const secrets = collectKnownSecrets(homeDir);

  let channelPlugins = {};
  try {
    channelPlugins = inspectChannelPlugins(repoRoot, homeDir);
    for (const [k, v] of Object.entries(channelPlugins)) {
      if (v && typeof v === 'object') {
        channelPlugins[k] = { ...v };
        delete channelPlugins[k].authFile;
      }
    }
  } catch {
    channelPlugins = {};
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    appVersion,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    nodeVersion: process.version,
    electronVersion: process.versions.electron || '',
    isPackaged: isPackagedRuntime(),
    homeDir: cfg.homeDir,
    configDir: cfg.configDir,
    layout: cfg.layout,
    needsMigration: cfg.needsMigration,
    legacyFilesPresent: cfg.legacyFilesPresent,
    startupReadiness: cfg.startupReadiness,
    issues: cfg.issues,
    system: cfg.system,
    connectionsCount: cfg.connections.length,
    groupsCount: cfg.groups.length,
    projectsCount: cfg.projects.length,
    runtime: runtimeState ? {
      status: runtimeState.status,
      pid: runtimeState.pid,
      instanceId: runtimeState.instanceId,
      pendingRestart: runtimeState.pendingRestart,
      runtimeInfo: runtimeState.runtimeInfo,
      portOwner: runtimeState.portOwner,
      lastError: runtimeState.lastError ? { ...runtimeState.lastError, message: sanitizeLogLine(runtimeState.lastError.message) } : null,
      configReadiness: runtimeState.configReadiness,
      backoffAttempt: runtimeState.backoffAttempt,
      snapshot: sanitizeSnapshotForDiagnostics(runtimeState.snapshot),
    } : null,
    channelPlugins,
    discoveredTools: discoveredTools ? redactJsonValue(discoveredTools) : null,
    backupsCount: backups.length,
    recentBackups: backups.slice(0, 10),
    desktopPrefs: prefs,
  };

  const entries = [
    {
      name: 'diagnostic-summary.json',
      content: scrubKnownSecrets(JSON.stringify(summary, null, 2) + '\n', secrets),
    },
  ];

  // 脱敏配置文件预览
  const configPreviewFiles = [
    ['config-redacted/app.json', cfg.previews?.app],
    ['config-redacted/agents.json', cfg.previews?.agents],
    ['config-redacted/groups.json', cfg.previews?.groups],
    ['config-redacted/secrets.env.redacted.txt', cfg.previews?.secrets],
    ['config-redacted/local.env.redacted.txt', cfg.previews?.local],
    ['config-redacted/desktop.json', cfg.previews?.desktop],
  ];
  for (const [name, content] of configPreviewFiles) {
    if (content !== null && content !== undefined) {
      entries.push({ name, content: scrubKnownSecrets(content, secrets) });
    }
  }

  // 主进程脱敏日志缓冲（剔除可能包含聊天正文的历史/收发日志行）
  if (Array.isArray(runtimeState?.recentLogs) && runtimeState.recentLogs.length > 0) {
    const filteredLines = runtimeState.recentLogs
      .filter((l) => !isChatContentLogLine(l?.text))
      .map((l) => `[${l.at}] [${l.stream}] ${scrubKnownSecrets(sanitizeLogLine(l.text), secrets)}`);
    if (filteredLines.length > 0) {
      entries.push({ name: 'logs-sanitized/supervisor-recent.log', content: filteredLines.join('\n') + '\n' });
    }
  }

  // logDir 下纯文本服务日志尾部 + JSONL 元数据摘要（严禁打包 prompts / images / files / 原始消息正文）
  const logDir = cfg.system?.logDir || paths.logDir;
  if (fs.existsSync(logDir)) {
    for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(logDir, entry.name);
      if (/\.log$/i.test(entry.name)) {
        const tail = scrubKnownSecrets(tailPlainTextLog(full, 250), secrets);
        if (tail) entries.push({ name: `logs-sanitized/${entry.name}`, content: tail + '\n' });
      }
    }
    const reqMeta = summarizeJsonlMetadata(path.join(logDir, 'agent-requests.jsonl'));
    if (reqMeta.length) {
      entries.push({
        name: 'logs-sanitized/requests-meta.json',
        content: scrubKnownSecrets(JSON.stringify(reqMeta, null, 2) + '\n', secrets),
      });
    }
    const repMeta = summarizeJsonlMetadata(path.join(logDir, 'agent-replies.jsonl'));
    if (repMeta.length) {
      entries.push({
        name: 'logs-sanitized/replies-meta.json',
        content: scrubKnownSecrets(JSON.stringify(repMeta, null, 2) + '\n', secrets),
      });
    }
  }

  // 最后一层防线：在打包为 ZIP 前断言不存在任何已收集的敏感密钥原文
  for (const item of entries) {
    const txt = String(item.content || '');
    for (const sec of secrets) {
      if (sec && txt.includes(sec)) {
        throw new Error(`诊断包脱敏自检失败：文件 ${item.name} 检测到未脱敏密钥`);
      }
    }
  }

  const zipBuffer = buildZipBuffer(entries);
  return {
    ok: true,
    zipBuffer,
    fileNames: entries.map((e) => e.name),
    excludedItems: ['prompts/', 'images/', 'files/', 'agent-group-history.json', 'agent-sessions.json', 'rawBody', 'headers', 'plaintext-secrets'],
  };
}

module.exports = {
  buildZipBuffer,
  buildDiagnosticArchive,
  sanitizeSnapshotForDiagnostics,
  isChatContentLogLine,
  readFileTailUtf8,
  tailPlainTextLog,
  summarizeJsonlMetadata,
};
