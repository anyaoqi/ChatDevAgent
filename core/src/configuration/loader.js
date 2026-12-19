const fs = require('node:fs');
const path = require('node:path');
const { parseEnvContent } = require('../env-parser');
const { resolveActiveConfigPaths } = require('./paths');
const { ENV_DEFAULTS, flattenAppConfigToEnv } = require('./schema');

function statFileSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { exists: false, mtimeMs: null, size: 0 };
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: null, size: 0 };
  }
}

function readTextFileSafe(filePath) {
  const meta = statFileSafe(filePath);
  if (!meta.exists) return { ...meta, path: filePath, raw: null, error: null };
  try {
    return { ...meta, path: filePath, raw: fs.readFileSync(filePath, 'utf8'), error: null };
  } catch (e) {
    return { ...meta, path: filePath, raw: null, error: e.message };
  }
}

function readJsonFileSafe(filePath) {
  const res = readTextFileSafe(filePath);
  if (!res.exists || res.error) return { ...res, data: null };
  try {
    const data = JSON.parse(res.raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ...res, data: null, error: 'JSON 根节点必须是对象' };
    }
    return { ...res, data, error: null };
  } catch (e) {
    return { ...res, data: null, error: `JSON 语法错误: ${e.message}` };
  }
}

function toRelativePosix(baseDir, targetPath) {
  return path.relative(baseDir, targetPath).replace(/\\/g, '/');
}

function readRawConfigSources(homeDir) {
  const activePaths = resolveActiveConfigPaths(homeDir);
  const appFile = readJsonFileSafe(activePaths.active.appConfigFile);
  const secretsFile = readTextFileSafe(activePaths.active.secretsFile);
  const localEnvFile = readTextFileSafe(activePaths.active.localEnvFile);

  return {
    activePaths,
    appFile: {
      ...appFile,
      relativePath: toRelativePosix(activePaths.homeDir, activePaths.active.appConfigFile),
      isLegacy: false,
    },
    secretsFile: {
      ...secretsFile,
      relativePath: toRelativePosix(activePaths.homeDir, activePaths.active.secretsFile),
      isLegacy: path.resolve(activePaths.active.secretsFile) === path.resolve(activePaths.legacy.envFile),
    },
    localEnvFile: {
      ...localEnvFile,
      relativePath: toRelativePosix(activePaths.homeDir, activePaths.active.localEnvFile),
      isLegacy: path.resolve(activePaths.active.localEnvFile) === path.resolve(activePaths.legacy.envLocalFile),
    },
  };
}

/**
 * 读取并合并生效的扁平环境变量视图（严格只读，不依赖也不修改当前主进程 process.env）。
 * 优先级：[ENV_DEFAULTS] < config/app.json < config/secrets.env (或 .env) < config/local.env (或 .env.local)
 */
function loadEffectiveEnvMap(homeDir, { includeDefaults = false } = {}) {
  const { activePaths, appFile, secretsFile, localEnvFile } = readRawConfigSources(homeDir);
  const appEnv = appFile.data ? flattenAppConfigToEnv(appFile.data) : {};
  const baseEnv = secretsFile.raw !== null ? parseEnvContent(secretsFile.raw) : {};
  const localEnv = localEnvFile.raw !== null ? parseEnvContent(localEnvFile.raw) : {};

  const env = includeDefaults ? { ...ENV_DEFAULTS } : {};
  const sources = {};
  if (includeDefaults) {
    for (const k of Object.keys(ENV_DEFAULTS)) sources[k] = 'default';
  }
  for (const [k, v] of Object.entries(appEnv)) {
    env[k] = v;
    sources[k] = appFile.relativePath;
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    env[k] = v;
    sources[k] = secretsFile.relativePath;
  }
  for (const [k, v] of Object.entries(localEnv)) {
    env[k] = v;
    sources[k] = localEnvFile.relativePath;
  }

  return {
    env,
    sources,
    appEnv,
    baseEnv,
    localEnv,
    layout: activePaths.layout,
    activePaths,
    files: { appFile, secretsFile, localEnvFile },
  };
}

/**
 * 运行时启动配置加载器（注入 process.env）：
 * 加载优先级：外部命令行/系统环境变量 > local.env(.env.local) > secrets.env(.env) > config/app.json
 * 同时兼容旧命令 `node --env-file=.env` 预加载场景。
 */
function loadRuntimeConfiguration(homeDir) {
  const initialEnv = { ...process.env };
  const { activePaths, appFile, secretsFile, localEnvFile } = readRawConfigSources(homeDir);
  const appVars = appFile.data ? flattenAppConfigToEnv(appFile.data) : null;
  const baseVars = secretsFile.raw !== null ? parseEnvContent(secretsFile.raw) : null;
  const localVars = localEnvFile.raw !== null ? parseEnvContent(localEnvFile.raw) : null;

  const loadedFiles = [];
  const overriddenKeys = [];

  if (appFile.error) {
    console.error(`[Config] 读取 ${appFile.relativePath} 失败: ${appFile.error}`);
  }
  if (appVars) {
    loadedFiles.push(appFile.relativePath);
    for (const [k, v] of Object.entries(appVars)) {
      if (!(k in initialEnv)) {
        process.env[k] = v;
      }
    }
  }

  if (baseVars) {
    loadedFiles.push(secretsFile.relativePath);
    for (const [k, v] of Object.entries(baseVars)) {
      if (!(k in initialEnv)) {
        process.env[k] = v;
      }
    }
  }

  if (localVars) {
    loadedFiles.push(localEnvFile.relativePath);
    for (const [k, v] of Object.entries(localVars)) {
      const fromCliPreload = baseVars && (k in baseVars) && initialEnv[k] === baseVars[k];
      if (!(k in initialEnv) || fromCliPreload) {
        process.env[k] = v;
        overriddenKeys.push(k);
      }
    }
  }

  return {
    baseDir: activePaths.homeDir,
    configDir: activePaths.configDir,
    layout: activePaths.layout,
    appPath: appFile.path,
    envPath: secretsFile.path,
    localPath: localEnvFile.path,
    hasApp: Boolean(appVars),
    hasEnv: Boolean(baseVars),
    hasLocal: Boolean(localVars),
    loadedFiles,
    overriddenKeys,
  };
}

module.exports = {
  statFileSafe,
  readTextFileSafe,
  readJsonFileSafe,
  readRawConfigSources,
  loadEffectiveEnvMap,
  loadRuntimeConfiguration,
};
