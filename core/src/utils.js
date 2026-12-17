const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function appendJsonl(file, obj) {
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  } catch (e) {
    console.error('[ERROR] 写日志失败', file, e.message);
  }
}

function plainify(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```/g, ''))
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .trim();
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

function extractJson(stdout) {
  const s = String(stdout || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

function parseJsonLines(text) {
  const events = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try { events.push(JSON.parse(line)); } catch { /* 忽略非 JSON 行 */ }
  }
  return events;
}

function quoteShellArg(v) {
  return `"${String(v || '').replace(/"/g, '\\"')}"`;
}

function inferImageExt(name, mime, contentDisposition) {
  const fromName = (n) => {
    const m = /\.(png|jpe?g|gif|webp|bmp)$/i.exec(String(n || ''));
    return m ? '.' + m[1].toLowerCase().replace('jpeg', 'jpg') : '';
  };
  let ext = fromName(name);
  if (!ext && contentDisposition) {
    const m = /filename="?([^";]+)"?/i.exec(contentDisposition);
    if (m) ext = fromName(m[1]);
  }
  if (!ext && mime) {
    if (mime.includes('png')) ext = '.png';
    else if (mime.includes('jpeg') || mime.includes('jpg')) ext = '.jpg';
    else if (mime.includes('gif')) ext = '.gif';
    else if (mime.includes('webp')) ext = '.webp';
    else if (mime.includes('bmp')) ext = '.bmp';
  }
  return ext || '.png';
}

function sanitizeFileName(name, fallbackExt = '') {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (base) {
    if (fallbackExt && !path.extname(base)) return `${base}.${fallbackExt.replace(/^\./, '')}`;
    return base.slice(0, 80);
  }
  return fallbackExt ? `attachment.${fallbackExt.replace(/^\./, '')}` : 'attachment.bin';
}

// 生成简短的引用摘要：优先用用户显式引用的原消息（ref.content）；
// 否则如果当前 @ 消息是「处理一下 / 优化一下」这类短指令，自动从最近群聊历史里抓上一条具体的需求描述。
function buildQuoteSummary(question, history = [], images = [], ref = null, files = []) {
  const clean = (s) => String(s || '')
    .replace(/:@[0-9]+;\s*/g, '')
    .replace(/^@\S+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const trimQuote = (s, max = 28) => (s.length > max ? s.slice(0, max) + '…' : s);
  const isVagueShort = (s) => {
    if (!s) return true;
    if (s.length <= 12 && /^(请|麻烦|帮我)?(处理|优化|改|看|修|做|执行|安排|搞|弄|核实|确认|查|开始|继续)/.test(s)) return true;
    return s.length <= 6 && !/[？?]/.test(s);
  };

  const refText = clean(ref?.content || '');
  if (refText) return trimQuote(refText);

  const q = clean(question);
  if (q && !isVagueShort(q)) return trimQuote(q);

  if (Array.isArray(history) && history.length) {
    for (let i = history.length - 1; i >= 0; i--) {
      const h = clean(history[i]?.text || '');
      if (h && h.length > 4 && !isVagueShort(h)) return trimQuote(h);
    }
  }
  if (q) return trimQuote(q);
  if (Array.isArray(files) && files.length) return `文件：${trimQuote(files[0].name || '附件', 22)}`;
  if (Array.isArray(images) && images.length) return '你刚才发的图片';
  return '';
}

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// 默认通道（weaver-oa）沿用纯 chatId 作为存储键以向后兼容旧 sessions/history 文件；
// 其他通道使用 `${channel}:${chatId}` 避免跨平台 ID 冲突。
function makeChatKey(channel, chatId) {
  const id = String(chatId || 'default').trim();
  if (!channel || channel === 'weaver-oa') return id;
  return `${channel}:${id}`;
}

// 平滑迁移旧版散落在 %TEMP%/weaver-callback 或 weaver/ 根目录的状态文件到 dataDir（不删源文件，零破坏）
function migrateLegacyDataFile(targetPath, legacyPaths = []) {
  if (!targetPath || fs.existsSync(targetPath)) return false;
  const list = Array.isArray(legacyPaths) ? legacyPaths : [legacyPaths];
  for (const src of list) {
    if (!src || path.resolve(src) === path.resolve(targetPath)) continue;
    try {
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.copyFileSync(src, targetPath);
        console.log(`[迁移] ${src} -> ${targetPath}`);
        return true;
      }
    } catch (e) {
      console.error(`[迁移警告] 复制 ${src} 到 ${targetPath} 失败: ${e.message}`);
    }
  }
  return false;
}

// 通用子进程超时执行器（供 git / orca / openbot / adev 等插件共用，避免重复实现 spawn + timeout）
function spawnCapture(command, args = [], opts = {}) {
  const {
    cwd,
    env,
    shell = false,
    timeoutMs = 60000,
    stdinText,
    label = command,
    windowsHide = true,
  } = opts;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    let child;
    try {
      const hasArgs = Array.isArray(args) && args.length > 0;
      const shellCmd = (shell && hasArgs)
        ? [quoteShellArg(command), ...args.map(quoteShellArg)].join(' ')
        : command;
      child = shell
        ? spawn(shellCmd, { cwd, env, shell: true, windowsHide, stdio: ['pipe', 'pipe', 'pipe'] })
        : spawn(command, args, { cwd, env, shell: false, windowsHide, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, code: -1, timedOut: false, stdout: '', stderr: '', error: `无法启动 ${label}: ${e.message}` });
    }

    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch { /* 忽略 */ }
      resolve({ ok: false, code: -1, timedOut: true, stdout, stderr, error: `${label} 超时` });
    }, timeoutMs) : null;

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve({ ok: false, code: -1, timedOut: false, stdout, stderr, error: `无法启动 ${label}: ${e.message}` });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: code === 0,
        code: code === null ? -1 : code,
        timedOut: false,
        stdout,
        stderr,
        error: code === 0 ? null : ((stderr || stdout).trim().slice(-400) || `${label} 退出码 ${code}`),
      });
    });

    if (child.stdin) {
      if (stdinText !== undefined && stdinText !== null) {
        child.stdin.end(String(stdinText), 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}

module.exports = {
  appendJsonl,
  plainify,
  truncateBeforeInternalTail,
  extractExplicitPublicReply,
  extractJson,
  parseJsonLines,
  quoteShellArg,
  inferImageExt,
  sanitizeFileName,
  buildQuoteSummary,
  isLoopbackAddress,
  makeChatKey,
  migrateLegacyDataFile,
  spawnCapture,
};
