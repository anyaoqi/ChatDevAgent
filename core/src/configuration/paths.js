const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CORE_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(CORE_DIR, '..');

function getDefaultDesktopHome(env = process.env) {
  if (process.platform === 'win32') {
    const localAppData = String(env.LOCALAPPDATA || '').trim();
    if (localAppData) return path.join(localAppData, 'ChatDevAgent');
    return path.join(os.homedir(), 'AppData', 'Local', 'ChatDevAgent');
  }
  const xdg = String(env.XDG_DATA_HOME || '').trim();
  if (xdg) return path.join(xdg, 'ChatDevAgent');
  return path.join(os.homedir(), '.local', 'share', 'ChatDevAgent');
}

function parseHomeArgs(argv = process.argv.slice(2)) {
  let homeArg = '';
  let managed = false;
  const remainingArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--managed') {
      managed = true;
      continue;
    }
    if (arg === '--home') {
      const next = argv[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        homeArg = String(next).trim();
        i++;
        continue;
      }
    }
    if (arg.startsWith('--home=')) {
      homeArg = arg.slice('--home='.length).trim();
      continue;
    }
    remainingArgs.push(argv[i]);
  }

  return { homeArg, managed, remainingArgs };
}

/**
 * 统一数据目录解析顺序（桌面端建设方案 V2.1 §8.1）：
 *   1. 显式 homeDir 参数 / 命令行 --home
 *   2. 环境变量 CHATDEV_HOME
 *   3. 运行方式默认目录：
 *      - 桌面/受管模式（managed=true / desktop=true / CHATDEV_MANAGED=1）-> %LOCALAPPDATA%\ChatDevAgent
 *      - 源码直接运行 -> 原 core/
 */
function resolveHomeContext({
  homeDir = '',
  argv = process.argv.slice(2),
  env = process.env,
  managed = false,
  desktop = false,
  coreDir = CORE_DIR,
  repoRoot = REPO_ROOT,
} = {}) {
  const parsed = parseHomeArgs(argv);
  const envHome = String(env.CHATDEV_HOME || '').trim();
  const isManaged = Boolean(managed || desktop || parsed.managed || env.CHATDEV_MANAGED === '1');

  let resolvedHome = '';
  let source = 'source-core';

  if (String(homeDir || '').trim()) {
    resolvedHome = path.resolve(String(homeDir).trim());
    source = 'explicit';
  } else if (parsed.homeArg) {
    resolvedHome = path.resolve(parsed.homeArg);
    source = 'cli-arg';
  } else if (envHome) {
    resolvedHome = path.resolve(envHome);
    source = 'env';
  } else if (isManaged) {
    resolvedHome = path.resolve(getDefaultDesktopHome(env));
    source = 'desktop-default';
  } else {
    resolvedHome = path.resolve(coreDir);
    source = 'source-core';
  }

  const resolvedCoreDir = path.resolve(coreDir);
  const isSourceCore = path.resolve(resolvedHome).toLowerCase() === resolvedCoreDir.toLowerCase();

  return {
    homeDir: resolvedHome,
    source,
    isManaged,
    isSourceCore,
    disableLegacyMigration: isManaged || !isSourceCore,
    coreDir: resolvedCoreDir,
    repoRoot: path.resolve(repoRoot),
    remainingArgs: parsed.remainingArgs,
    paths: buildHomePaths(resolvedHome),
  };
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function buildHomePaths(homeDir) {
  const root = path.resolve(homeDir);
  const configDir = path.join(root, 'config');
  const secretsFile = path.join(configDir, 'secrets.env');
  const localEnvFile = path.join(configDir, 'local.env');

  return {
    homeDir: root,
    configDir,
    appConfigFile: path.join(configDir, 'app.json'),
    secretsFile,
    localEnvFile,
    agentsFile: path.join(configDir, 'agents.json'),
    groupsFile: path.join(configDir, 'groups.json'),
    desktopPrefsFile: path.join(configDir, 'desktop.json'),
    // 兼容别名：新布局下对应 config/secrets.env 与 config/local.env
    envFile: secretsFile,
    envLocalFile: localEnvFile,
    legacy: {
      envFile: path.join(root, '.env'),
      envLocalFile: path.join(root, '.env.local'),
      agentsFile: path.join(root, 'agents.json'),
      groupsFile: path.join(root, 'groups.json'),
      desktopPrefsFile: path.join(root, 'desktop.json'),
    },
    dataDir: path.join(root, 'data'),
    logDir: path.join(root, 'logs'),
    backupsDir: path.join(root, 'backups'),
    mcpDir: path.join(root, 'mcp'),
    worktreeDir: path.join(root, 'worktrees'),
  };
}

/**
 * 纯只读解析当前数据目录的配置布局与各文件实际生效路径：
 * - 新版统一目录：config/{app.json, secrets.env, local.env, agents.json, groups.json, desktop.json}
 * - 旧版根目录：{.env, .env.local, agents.json, groups.json, desktop.json}
 * - 新目录文件存在时优先使用新版路径；否则回退兼容旧版路径；均不存在时指向新版 config/* 规范路径。
 */
function resolveActiveConfigPaths(homeDir) {
  const paths = buildHomePaths(homeDir);

  const newExists = {
    app: isExistingFile(paths.appConfigFile),
    secrets: isExistingFile(paths.secretsFile),
    local: isExistingFile(paths.localEnvFile),
    agents: isExistingFile(paths.agentsFile),
    groups: isExistingFile(paths.groupsFile),
    desktop: isExistingFile(paths.desktopPrefsFile),
  };

  const legacyExists = {
    env: isExistingFile(paths.legacy.envFile),
    envLocal: isExistingFile(paths.legacy.envLocalFile),
    agents: isExistingFile(paths.legacy.agentsFile),
    groups: isExistingFile(paths.legacy.groupsFile),
    desktop: isExistingFile(paths.legacy.desktopPrefsFile),
  };

  // desktop.json 属于桌面 UI 偏好，不单独把空目录判定为已配置业务目录
  const hasAnyNewBusiness = newExists.app || newExists.secrets || newExists.local || newExists.agents || newExists.groups;
  const hasAnyLegacyBusiness = legacyExists.env || legacyExists.envLocal || legacyExists.agents || legacyExists.groups;

  let layout = 'empty';
  if (hasAnyNewBusiness && hasAnyLegacyBusiness) layout = 'mixed';
  else if (hasAnyNewBusiness) layout = 'config-dir';
  else if (hasAnyLegacyBusiness) layout = 'legacy-root';
  else if (newExists.desktop && !legacyExists.desktop) layout = 'config-dir';
  else if (legacyExists.desktop && !newExists.desktop) layout = 'legacy-root';
  else if (newExists.desktop && legacyExists.desktop) layout = 'mixed';

  const pick = (isNew, newPath, isLegacy, legacyPath) => {
    if (isNew) return newPath;
    if (isLegacy) return legacyPath;
    return newPath;
  };

  const active = {
    appConfigFile: paths.appConfigFile,
    secretsFile: pick(newExists.secrets, paths.secretsFile, legacyExists.env, paths.legacy.envFile),
    localEnvFile: pick(newExists.local, paths.localEnvFile, legacyExists.envLocal, paths.legacy.envLocalFile),
    agentsFile: pick(newExists.agents, paths.agentsFile, legacyExists.agents, paths.legacy.agentsFile),
    groupsFile: pick(newExists.groups, paths.groupsFile, legacyExists.groups, paths.legacy.groupsFile),
    desktopPrefsFile: pick(newExists.desktop, paths.desktopPrefsFile, legacyExists.desktop, paths.legacy.desktopPrefsFile),
  };
  // envFile / envLocalFile 与 secretsFile / localEnvFile 保持同步别名
  active.envFile = active.secretsFile;
  active.envLocalFile = active.localEnvFile;

  const legacyFilesPresent = [];
  if (legacyExists.env) legacyFilesPresent.push('.env');
  if (legacyExists.envLocal) legacyFilesPresent.push('.env.local');
  if (legacyExists.agents) legacyFilesPresent.push('agents.json');
  if (legacyExists.groups) legacyFilesPresent.push('groups.json');
  if (legacyExists.desktop) legacyFilesPresent.push('desktop.json');

  return {
    ...paths,
    layout,
    newExists,
    legacyExists,
    active,
    needsMigration: legacyFilesPresent.length > 0,
    legacyFilesPresent,
  };
}

function ensureHomeLayout(homeDir) {
  const paths = buildHomePaths(homeDir);
  for (const dir of [paths.homeDir, paths.configDir, paths.dataDir, paths.logDir, paths.backupsDir, paths.mcpDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

module.exports = {
  CORE_DIR,
  REPO_ROOT,
  getDefaultDesktopHome,
  parseHomeArgs,
  resolveHomeContext,
  buildHomePaths,
  resolveActiveConfigPaths,
  ensureHomeLayout,
};
