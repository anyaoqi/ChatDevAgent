const fs = require('node:fs');
const path = require('node:path');

const WEAVER_DIR = path.resolve(__dirname, '..');

function parseEnvContent(raw) {
  const result = {};
  const text = String(raw || '').replace(/^\uFEFF/, '');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1);
    } else {
      // 去掉未加引号值末尾的行内注释（必须由空白引出，避免误伤 URL 或值中的 #）
      val = val.replace(/\s+#.*$/, '').trim();
    }
    result[key] = val;
  }
  return result;
}

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return parseEnvContent(fs.readFileSync(filePath, 'utf8'));
}

// 按优先级加载：外部命令行/系统环境变量 > .env.local > .env
// 同时兼容旧命令 `node --env-file=.env weaver-agent-bot.js`：
// 若某键在启动前的初始值与 .env 一致，仍允许 .env.local 将其覆盖。
function loadWeaverEnv(baseDir = WEAVER_DIR) {
  const initialEnv = { ...process.env };
  const envPath = path.join(baseDir, '.env');
  const localPath = path.join(baseDir, '.env.local');

  const baseVars = readEnvFile(envPath);
  const localVars = readEnvFile(localPath);
  const loadedFiles = [];
  const overriddenKeys = [];

  if (baseVars) {
    loadedFiles.push('.env');
    for (const [k, v] of Object.entries(baseVars)) {
      if (!(k in initialEnv)) {
        process.env[k] = v;
      }
    }
  }

  if (localVars) {
    loadedFiles.push('.env.local');
    for (const [k, v] of Object.entries(localVars)) {
      const fromCliPreload = baseVars && (k in baseVars) && initialEnv[k] === baseVars[k];
      if (!(k in initialEnv) || fromCliPreload) {
        process.env[k] = v;
        overriddenKeys.push(k);
      }
    }
  }

  return {
    baseDir,
    envPath,
    localPath,
    hasEnv: Boolean(baseVars),
    hasLocal: Boolean(localVars),
    loadedFiles,
    overriddenKeys,
  };
}

module.exports = { parseEnvContent, loadWeaverEnv };
