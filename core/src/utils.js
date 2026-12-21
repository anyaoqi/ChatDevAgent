const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms) {
  if (ms > 0) {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  }
}

function safeAtomicWriteFile(filePath, content, { encoding = 'utf8', mode } = {}) {
  const target = path.resolve(String(filePath));
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${target}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const writeOpts = mode !== undefined ? { encoding, mode } : encoding;

  try {
    fs.writeFileSync(tmpPath, content, writeOpts);
    const retryDelays = [15, 30, 60, 100, 150];
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, target);
        break;
      } catch (err) {
        const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!transient || attempt >= retryDelays.length) {
          throw err;
        }
        syncSleepMs(retryDelays[attempt]);
      }
    }
    if (mode !== undefined) {
      try { fs.chmodSync(target, mode); } catch { /* Windows 忽略 chmod */ }
    }
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function rotateJsonlIfTooLarge(file, maxBytes = 10 * 1024 * 1024) {
  if (!file || !(maxBytes > 0)) return;
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes) return;
    const prevFile = `${file}.prev`;
    try { if (fs.existsSync(prevFile)) fs.unlinkSync(prevFile); } catch { /* ignore */ }
    fs.renameSync(file, prevFile);
  } catch {
    // 忽略不存在或短暂占用
  }
}

function appendJsonl(file, obj, maxBytes = 10 * 1024 * 1024) {
  try {
    rotateJsonlIfTooLarge(file, maxBytes);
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

function unwrapWindowsBatchShim(shimPath) {
  try {
    const stat = fs.statSync(shimPath);
    if (!stat.isFile() || stat.size > 16384) {
      return { command: shimPath, prefixArgs: [], unwrapped: false };
    }
    const text = fs.readFileSync(shimPath, 'utf8');
    const dir = path.dirname(shimPath);
    const siblingNode = path.join(dir, 'node.exe');
    const nodeBin = fs.existsSync(siblingNode) ? siblingNode : process.execPath;

    // 1. 直接 node 包装脚本（如 测试替身 "@echo off\n\".../node.exe\" \".../script.js\" %*"）
    const directNodeMatch = /^"([^"]+\.exe)"\s+"([^"]+\.(?:[cm]?js))"\s+%\*/im.exec(text);
    if (directNodeMatch && !directNodeMatch[1].includes('%') && !directNodeMatch[2].includes('%') && fs.existsSync(directNodeMatch[2])) {
      return { command: directNodeMatch[1], prefixArgs: [directNodeMatch[2]], unwrapped: true };
    }

    // 2. npm/pnpm/yarn 常见 %dp0% / %~dp0 Node 垫片（如 adev.cmd、openmausbot.cmd、mirasim.cmd）
    const dp0JsMatch = /"(?:%dp0%|%~dp0)\\([^"]+\.(?:[cm]?js))"\s+%\*/i.exec(text);
    if (dp0JsMatch) {
      const scriptPath = path.resolve(dir, dp0JsMatch[1]);
      if (fs.existsSync(scriptPath)) {
        return { command: nodeBin, prefixArgs: [scriptPath], unwrapped: true };
      }
    }

    // 3. npm.cmd 内置 NPM_CLI_JS 垫片（SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"）
    const npmCliMatch = /SET\s+"NPM_CLI_JS=(?:%dp0%|%~dp0)\\([^"]+\.(?:[cm]?js))"/i.exec(text);
    if (npmCliMatch) {
      const scriptPath = path.resolve(dir, npmCliMatch[1]);
      if (fs.existsSync(scriptPath)) {
        return { command: nodeBin, prefixArgs: [scriptPath], unwrapped: true };
      }
    }

    // 4. .cmd 转发到同目录 .exe
    const dp0ExeMatch = /"(?:%dp0%|%~dp0)\\([^"]+\.exe)"\s+%\*/i.exec(text);
    if (dp0ExeMatch) {
      const exePath = path.resolve(dir, dp0ExeMatch[1]);
      if (fs.existsSync(exePath)) {
        return { command: exePath, prefixArgs: [], unwrapped: true };
      }
    }
  } catch {
    // 忽略解包失败，由调用方按 unwrapped=false 拒绝走 cmd.exe
  }
  return { command: shimPath, prefixArgs: [], unwrapped: false };
}

function resolveDirectWindowsCommand(command) {
  const raw = String(command || '').trim();
  if (!raw) return { command: raw, prefixArgs: [], unwrapped: false };

  let resolved = '';
  const hasSep = /[\\/]/.test(raw);
  const exts = ['.exe', '.cmd', '.bat', ''];

  if (hasSep) {
    const abs = path.resolve(raw);
    for (const ext of ['', '.exe', '.cmd', '.bat']) {
      const cand = ext && !abs.toLowerCase().endsWith(ext) ? `${abs}${ext}` : abs;
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          resolved = cand;
          break;
        }
      } catch { /* ignore */ }
    }
  } else {
    const pathEnv = String(process.env.PATH || process.env.Path || '');
    const dirs = pathEnv.split(';').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    for (const ext of exts) {
      if (resolved) break;
      for (const dir of dirs) {
        const cand = ext && !raw.toLowerCase().endsWith(ext) ? path.join(dir, `${raw}${ext}`) : path.join(dir, raw);
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            resolved = cand;
            break;
          }
        } catch { /* ignore */ }
      }
    }
  }

  const target = resolved || raw;
  if (/\.(cmd|bat)$/i.test(target)) {
    return unwrapWindowsBatchShim(target);
  }
  return { command: target, prefixArgs: [], unwrapped: true };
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

// 通用子进程超时执行器（供 git / orca / openbot / adev 等插件共用；禁止经 cmd.exe/sh 拼接参数以防命令注入）
function spawnCapture(command, args = [], opts = {}) {
  const {
    cwd,
    env,
    timeoutMs = 60000,
    maxBufferBytes = 8 * 1024 * 1024,
    stdinText,
    label = command,
    windowsHide = true,
    signal,
    stopOnStdout,
    stopGraceMs = 400,
  } = opts;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ ok: false, code: -1, timedOut: false, aborted: true, stdout: '', stderr: '', error: `${label} 已中止` });
    }
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let finished = false;
    let child;
    const argList = Array.isArray(args) ? args.map((a) => String(a ?? '')) : [];
    const capBytes = Number.isFinite(Number(maxBufferBytes)) && Number(maxBufferBytes) > 0
      ? Number(maxBufferBytes)
      : 8 * 1024 * 1024;

    try {
      if (process.platform === 'win32') {
        const resolved = resolveDirectWindowsCommand(command);
        if (!resolved.unwrapped) {
          return resolve({
            ok: false,
            code: -1,
            timedOut: false,
            stdout: '',
            stderr: '',
            error: `拒绝通过 cmd.exe 执行无法解包的批处理脚本: ${command}`,
          });
        }
        child = spawn(resolved.command, [...resolved.prefixArgs, ...argList], {
          cwd,
          env,
          shell: false,
          windowsHide,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } else {
        child = spawn(command, argList, {
          cwd,
          env,
          shell: false,
          windowsHide,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
    } catch (e) {
      return resolve({ ok: false, code: -1, timedOut: false, stdout: '', stderr: '', error: `无法启动 ${label}: ${e.message}` });
    }

    const killProcessTree = () => {
      try { child.stdin?.destroy(); } catch { /* 忽略 */ }
      try { child.stdout?.destroy(); } catch { /* 忽略 */ }
      try { child.stderr?.destroy(); } catch { /* 忽略 */ }
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
          killer.unref();
        }
        child.kill();
        child.unref();
      } catch { /* 忽略 */ }
    };

    let timer = null;
    let earlyTimer = null;
    const onAbort = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (earlyTimer) clearTimeout(earlyTimer);
      killProcessTree();
      resolve({ ok: false, code: -1, timedOut: false, aborted: true, stdout, stderr, error: `${label} 已中止` });
    };
    const cleanupHooks = () => {
      if (timer) clearTimeout(timer);
      if (earlyTimer) clearTimeout(earlyTimer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = timeoutMs > 0 ? setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanupHooks();
      killProcessTree();
      resolve({ ok: false, code: -1, timedOut: true, stdout, stderr, error: `${label} 超时` });
    }, timeoutMs) : null;

    if (child.stdout) {
      child.stdout.on('data', (d) => {
        if (stdoutBytes >= capBytes) return;
        const remain = capBytes - stdoutBytes;
        const slice = d.length > remain ? d.subarray(0, remain) : d;
        stdoutBytes += slice.length;
        stdout += slice.toString('utf8');
        if (!finished && !earlyTimer && typeof stopOnStdout === 'function') {
          let matched = false;
          try { matched = Boolean(stopOnStdout(stdout)); } catch { /* 忽略判定异常 */ }
          if (matched) {
            const grace = Math.max(50, Number(stopGraceMs) || 400);
            earlyTimer = setTimeout(() => {
              if (finished) return;
              finished = true;
              cleanupHooks();
              killProcessTree();
              resolve({ ok: true, code: 0, timedOut: false, earlyMatched: true, stdout, stderr, error: null });
            }, grace);
          }
        }
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        if (stderrBytes >= capBytes) return;
        const remain = capBytes - stderrBytes;
        const slice = d.length > remain ? d.subarray(0, remain) : d;
        stderrBytes += slice.length;
        stderr += slice.toString('utf8');
      });
    }
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      cleanupHooks();
      resolve({ ok: false, code: -1, timedOut: false, stdout, stderr, error: `无法启动 ${label}: ${e.message}` });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      cleanupHooks();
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
      child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ });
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
  safeAtomicWriteFile,
  plainify,
  truncateBeforeInternalTail,
  extractExplicitPublicReply,
  extractJson,
  parseJsonLines,
  resolveDirectWindowsCommand,
  inferImageExt,
  sanitizeFileName,
  buildQuoteSummary,
  isLoopbackAddress,
  makeChatKey,
  migrateLegacyDataFile,
  spawnCapture,
};
