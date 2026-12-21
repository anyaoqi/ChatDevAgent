const fs = require('node:fs');
const path = require('node:path');
const { parseEnvContent } = require('../env-parser');
const { resolveActiveConfigPaths, buildHomePaths, ensureHomeLayout } = require('./paths');
const { previewLegacySource, inspectStateFiles } = require('./reader');
const {
  isSecretConfigKey,
  applyEnvUpdatesToAppConfig,
} = require('./schema');
const {
  applyEnvPatchToText,
  readJsonObjectOrEmpty,
  createBackupSnapshot,
  atomicWriteFile,
  rollbackBackup,
} = require('./writer');

const SECRETS_HEADER = '# ChatBotLink（鹊桥）敏感凭证（切勿提交到 Git，也不要包含在团队模板中）';

/**
 * 只读预览：将旧版根目录布局（.env / .env.local / agents.json / groups.json / desktop.json）
 * 整理到统一 config/ 目录的拆分方案与冲突检查（绝不修改任何文件，绝不返回明文密钥）。
 */
function previewConfigLayoutMigration(homeDir) {
  const activePaths = resolveActiveConfigPaths(homeDir);
  if (!activePaths.needsMigration) {
    return {
      ok: true,
      needed: false,
      canMigrate: false,
      homeDir: activePaths.homeDir,
      configDir: activePaths.configDir,
      layout: activePaths.layout,
      legacyFiles: [],
      plan: [],
      appKeyCount: 0,
      secretKeyCount: 0,
      localKeyCount: 0,
      appKeyNames: [],
      secretKeyNames: [],
      warnings: [],
      errors: [],
    };
  }

  const plan = [];
  const warnings = [];
  const errors = [];
  const appKeyNames = [];
  const secretKeyNames = [];
  let localKeyCount = 0;

  if (activePaths.legacyExists.env) {
    try {
      const raw = fs.readFileSync(activePaths.legacy.envFile, 'utf8');
      const parsed = parseEnvContent(raw);
      for (const key of Object.keys(parsed)) {
        if (isSecretConfigKey(key)) secretKeyNames.push(key);
        else appKeyNames.push(key);
      }

      if (activePaths.newExists.app) {
        const existingApp = readJsonObjectOrEmpty(activePaths.appConfigFile, { version: 1 });
        if (!existingApp.ok) {
          errors.push(`现有 config/app.json 无效：${existingApp.error}`);
        } else {
          warnings.push('已存在 config/app.json，迁移将合并保留新配置中的已有字段，仅补充尚未设置的旧版项。');
        }
      }
      if (activePaths.newExists.secrets && secretKeyNames.length > 0) {
        warnings.push('已存在 config/secrets.env，迁移将合并保留新文件中的已有凭证。');
      }

      if (appKeyNames.length > 0) {
        plan.push({
          from: '.env',
          to: 'config/app.json',
          action: activePaths.newExists.app ? 'merge' : 'create',
          detail: `拆分 ${appKeyNames.length} 项非敏感运行参数到结构化配置`,
        });
      }
      if (secretKeyNames.length > 0) {
        plan.push({
          from: '.env',
          to: 'config/secrets.env',
          action: activePaths.newExists.secrets ? 'merge' : 'create',
          detail: `独立隔离 ${secretKeyNames.length} 项敏感凭证（值已隐藏）`,
        });
      }
      if (appKeyNames.length === 0 && secretKeyNames.length === 0) {
        warnings.push('旧版 .env 为空文件或仅含注释，迁移后将安全移除。');
      }
    } catch (e) {
      errors.push(`读取 .env 失败：${e.message}`);
    }
  }

  if (activePaths.legacyExists.envLocal) {
    try {
      const rawLocal = fs.readFileSync(activePaths.legacy.envLocalFile, 'utf8');
      const parsedLocal = parseEnvContent(rawLocal);
      localKeyCount = Object.keys(parsedLocal).length;
      if (activePaths.newExists.local) {
        warnings.push('已存在 config/local.env，迁移将合并写入旧版 .env.local 中尚未覆盖的本机项。');
      }
      plan.push({
        from: '.env.local',
        to: 'config/local.env',
        action: activePaths.newExists.local ? 'merge' : 'move',
        detail: `迁移 ${localKeyCount} 项本机临时覆盖配置`,
      });
    } catch (e) {
      errors.push(`读取 .env.local 失败：${e.message}`);
    }
  }

  const jsonMoves = [
    { key: 'agents', from: '.'.concat('/agents.json').slice(2), legacyPath: activePaths.legacy.agentsFile, newPath: activePaths.agentsFile, to: 'config/agents.json', existsNew: activePaths.newExists.agents, label: '连接与机器人绑定' },
    { key: 'groups', from: 'groups.json', legacyPath: activePaths.legacy.groupsFile, newPath: activePaths.groupsFile, to: 'config/groups.json', existsNew: activePaths.newExists.groups, label: '群规则与项目仓库映射' },
    { key: 'desktop', from: 'desktop.json', legacyPath: activePaths.legacy.desktopPrefsFile, newPath: activePaths.desktopPrefsFile, to: 'config/desktop.json', existsNew: activePaths.newExists.desktop, label: '桌面端 UI 偏好' },
  ];

  for (const item of jsonMoves) {
    if (!activePaths.legacyExists[item.key]) continue;
    const check = readJsonObjectOrEmpty(item.legacyPath, {});
    if (!check.ok) {
      errors.push(`${item.from} 无法迁移：${check.error}`);
      continue;
    }
    if (item.existsNew) {
      errors.push(`检测到 ${item.from} 与 ${item.to} 同时存在，请先人工核对保留哪一份后再执行迁移。`);
      continue;
    }
    plan.push({
      from: item.from,
      to: item.to,
      action: 'move',
      detail: `移入统一配置目录（${item.label}）`,
    });
  }

  return {
    ok: true,
    needed: true,
    canMigrate: errors.length === 0,
    homeDir: activePaths.homeDir,
    configDir: activePaths.configDir,
    layout: activePaths.layout,
    legacyFiles: activePaths.legacyFilesPresent,
    plan,
    appKeyCount: appKeyNames.length,
    secretKeyCount: secretKeyNames.length,
    localKeyCount,
    appKeyNames,
    secretKeyNames,
    warnings,
    errors,
  };
}

/**
 * 将旧版根目录布局安全迁移到 config/ 目录：
 * - 先校验并全量备份到 backups/（含 createdFiles，支持一键回退到迁移前根目录状态）
 * - 使用临时文件原子写入目标文件
 * - 任一步失败自动回退，绝不留下半套状态
 */
function migrateConfigLayout(homeDir, { removeLegacy = true } = {}) {
  const preview = previewConfigLayoutMigration(homeDir);
  if (!preview.needed) {
    return {
      ok: true,
      migrated: false,
      homeDir: preview.homeDir,
      configDir: preview.configDir,
      layout: preview.layout,
      backupId: null,
      createdFiles: [],
      removedLegacyFiles: [],
    };
  }
  if (!preview.canMigrate) {
    return {
      ok: false,
      code: 'MIGRATION_BLOCKED',
      error: preview.errors.join('；'),
      errors: preview.errors,
    };
  }

  const activePaths = resolveActiveConfigPaths(homeDir);
  ensureHomeLayout(homeDir);

  const writes = [];
  const legacyToRemove = [];

  if (activePaths.legacyExists.env) {
    const rawEnv = fs.readFileSync(activePaths.legacy.envFile, 'utf8');
    const parsed = parseEnvContent(rawEnv);
    const appUpdates = {};
    const secretUpdates = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isSecretConfigKey(k)) secretUpdates[k] = v;
      else appUpdates[k] = v;
    }

    if (Object.keys(appUpdates).length > 0) {
      const existingApp = readJsonObjectOrEmpty(activePaths.appConfigFile, { version: 1 });
      if (!existingApp.ok) {
        return { ok: false, code: 'INVALID_JSON', error: existingApp.error };
      }
      // 保留 config/app.json 中已明确配置的值，再用旧 .env 补全
      const mergedFromLegacy = applyEnvUpdatesToAppConfig({ version: 1 }, appUpdates);
      const nextApp = activePaths.newExists.app
        ? deepMergePreserveTarget(mergedFromLegacy, existingApp.data)
        : mergedFromLegacy;
      writes.push({
        filePath: activePaths.appConfigFile,
        relativePath: 'config/app.json',
        existedBefore: activePaths.newExists.app,
        content: JSON.stringify(nextApp, null, 2) + '\n',
      });
    }

    if (Object.keys(secretUpdates).length > 0) {
      const existedBefore = activePaths.newExists.secrets;
      const existingSecretsRaw = existedBefore
        ? fs.readFileSync(activePaths.secretsFile, 'utf8')
        : `${SECRETS_HEADER}\n`;
      const existingParsed = existedBefore ? parseEnvContent(existingSecretsRaw) : {};
      const filteredUpdates = {};
      for (const [k, v] of Object.entries(secretUpdates)) {
        if (!Object.prototype.hasOwnProperty.call(existingParsed, k)) {
          filteredUpdates[k] = v;
        }
      }
      const nextSecretsRaw = Object.keys(filteredUpdates).length > 0
        ? applyEnvPatchToText(existingSecretsRaw, filteredUpdates)
        : existingSecretsRaw;
      writes.push({
        filePath: activePaths.secretsFile,
        relativePath: 'config/secrets.env',
        existedBefore,
        content: nextSecretsRaw,
      });
    }
    legacyToRemove.push({ rel: '.env', path: activePaths.legacy.envFile });
  }

  if (activePaths.legacyExists.envLocal) {
    const rawLocal = fs.readFileSync(activePaths.legacy.envLocalFile, 'utf8');
    if (activePaths.newExists.local) {
      const existingLocalRaw = fs.readFileSync(activePaths.localEnvFile, 'utf8');
      const existingParsed = parseEnvContent(existingLocalRaw);
      const legacyParsed = parseEnvContent(rawLocal);
      const patch = {};
      for (const [k, v] of Object.entries(legacyParsed)) {
        if (!Object.prototype.hasOwnProperty.call(existingParsed, k)) patch[k] = v;
      }
      const nextLocalRaw = Object.keys(patch).length > 0
        ? applyEnvPatchToText(existingLocalRaw, patch)
        : existingLocalRaw;
      writes.push({
        filePath: activePaths.localEnvFile,
        relativePath: 'config/local.env',
        existedBefore: true,
        content: nextLocalRaw,
      });
    } else {
      writes.push({
        filePath: activePaths.localEnvFile,
        relativePath: 'config/local.env',
        existedBefore: false,
        content: rawLocal,
      });
    }
    legacyToRemove.push({ rel: '.env.local', path: activePaths.legacy.envLocalFile });
  }

  const jsonCopies = [
    { key: 'agents', rel: 'agents.json', legacyPath: activePaths.legacy.agentsFile, newPath: activePaths.agentsFile, newRel: 'config/agents.json', existedBefore: activePaths.newExists.agents },
    { key: 'groups', rel: 'groups.json', legacyPath: activePaths.legacy.groupsFile, newPath: activePaths.groupsFile, newRel: 'config/groups.json', existedBefore: activePaths.newExists.groups },
    { key: 'desktop', rel: 'desktop.json', legacyPath: activePaths.legacy.desktopPrefsFile, newPath: activePaths.desktopPrefsFile, newRel: 'config/desktop.json', existedBefore: activePaths.newExists.desktop },
  ];
  for (const item of jsonCopies) {
    if (!activePaths.legacyExists[item.key]) continue;
    const rawJson = fs.readFileSync(item.legacyPath, 'utf8');
    writes.push({
      filePath: item.newPath,
      relativePath: item.newRel,
      existedBefore: item.existedBefore,
      content: rawJson,
    });
    legacyToRemove.push({ rel: item.rel, path: item.legacyPath });
  }

  const filesToBackup = [
    ...legacyToRemove.map((l) => l.path),
    ...writes.filter((w) => w.existedBefore).map((w) => w.filePath),
  ];
  const createdFiles = writes.filter((w) => !w.existedBefore).map((w) => w.relativePath);
  const backup = createBackupSnapshot(homeDir, filesToBackup, 'config-layout-migration', { createdFiles });

  try {
    for (const item of writes) {
      atomicWriteFile(item.filePath, item.content);
    }
    const removedLegacyFiles = [];
    if (removeLegacy) {
      for (const item of legacyToRemove) {
        if (fs.existsSync(item.path)) {
          fs.unlinkSync(item.path);
          removedLegacyFiles.push(item.rel);
        }
      }
    }
    return {
      ok: true,
      migrated: true,
      homeDir: activePaths.homeDir,
      configDir: activePaths.configDir,
      backupId: backup ? backup.id : null,
      createdFiles: writes.map((w) => w.relativePath),
      removedLegacyFiles,
    };
  } catch (e) {
    if (backup && backup.id) {
      try {
        rollbackBackup(homeDir, backup.id);
      } catch {
        // 忽略二次回退报错
      }
    }
    return { ok: false, code: 'MIGRATION_FAILED', error: `迁移失败已自动回退：${e.message}` };
  }
}

function isInsideDir(candidatePath, baseDir) {
  const abs = path.resolve(candidatePath);
  const base = path.resolve(baseDir);
  return abs.toLowerCase() === base.toLowerCase()
    || abs.toLowerCase().startsWith(`${base.toLowerCase()}${path.sep}`);
}

function resolveLegacyRepoPath(rawRepoPath, resolvedCoreDir) {
  const raw = String(rawRepoPath || '').trim();
  if (!raw || path.isAbsolute(raw)) return raw;
  const fromCore = path.resolve(resolvedCoreDir, raw);
  const parentDir = path.dirname(resolvedCoreDir);
  const fromParent = path.resolve(parentDir, raw);
  if (fs.existsSync(fromCore)) return fromCore;
  if (fs.existsSync(fromParent)) return fromParent;
  return fromCore;
}

function remapLegacyEnvMap(rawEnv, resolvedCoreDir) {
  const out = {};
  const remapped = [];
  const pathKeys = new Set(['DATA_DIR', 'LOG_DIR', 'AGENT_CWD', 'WORKTREE_ROOT']);
  const parentDir = path.dirname(resolvedCoreDir);

  for (const [k, v] of Object.entries(rawEnv || {})) {
    if (!pathKeys.has(k)) {
      out[k] = v;
      continue;
    }
    const rawVal = String(v || '').trim();
    if (!rawVal) continue;
    const absVal = path.isAbsolute(rawVal) ? path.resolve(rawVal) : path.resolve(resolvedCoreDir, rawVal);
    if (k === 'DATA_DIR' || k === 'LOG_DIR') {
      // DATA_DIR 与 LOG_DIR 始终归入新数据目录，避免新桌面实例继续向旧源码目录写日志与数据
      remapped.push({ key: k, from: rawVal, to: '（重置为新数据目录默认路径）' });
      continue;
    }
    if (!path.isAbsolute(rawVal) || isInsideDir(absVal, resolvedCoreDir) || isInsideDir(absVal, parentDir)) {
      remapped.push({ key: k, from: rawVal, to: '（重置为新数据目录默认路径）' });
      continue;
    }
    out[k] = absVal;
  }
  return { env: out, remapped };
}

/**
 * 老用户从源码目录迁移执行（桌面端建设方案 V2.1 §9.1）：
 * - 绝不修改源目录任何文件
 * - 整合源目录配置为目标目录 config/{app.json, secrets.env, local.env, agents.json, groups.json}
 * - 无法确认身份或单机器人历史连接默认保持未启用（enabled: false, draft: true），禁止自动放行
 * - 写入前在目标目录 backups/ 创建完整回滚快照，任一步失败自动回退
 */
function importLegacySource(inputDir, targetHomeDir, options = {}) {
  const preview = previewLegacySource(inputDir, targetHomeDir);
  if (!preview.ok) return preview;

  const resolvedCoreDir = path.resolve(preview.resolvedCoreDir);
  const absTarget = path.resolve(targetHomeDir);
  if (resolvedCoreDir.toLowerCase() === absTarget.toLowerCase()) {
    return {
      ok: false,
      code: 'SAME_DIRECTORY',
      error: '源目录与目标数据目录相同，无需跨目录导入；若要整理旧版根目录布局，请使用「一键整理到 config/」。',
    };
  }

  if (!preview.snapshot?.hasAnyConfigFile) {
    return {
      ok: false,
      code: 'NO_LEGACY_FILES',
      error: `源目录 ${resolvedCoreDir} 未检测到任何可导入配置文件。`,
    };
  }

  const targetPaths = resolveActiveConfigPaths(absTarget);
  const targetHasBusiness = targetPaths.layout !== 'empty'
    && (targetPaths.newExists.app || targetPaths.newExists.secrets || targetPaths.newExists.agents || targetPaths.newExists.groups
      || targetPaths.legacyExists.env || targetPaths.legacyExists.agents || targetPaths.legacyExists.groups);
  if (targetHasBusiness && !options.overwriteExisting) {
    return {
      ok: false,
      code: 'TARGET_EXISTS',
      error: '当前数据目录已存在配置，如需导入并覆盖请勾选确认（覆盖前会自动创建备份）。',
    };
  }

  const includeStateKeys = Array.isArray(options.includeStateKeys)
    ? options.includeStateKeys.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const stateFileMap = new Map(inspectStateFiles(preview.snapshot.system.dataDir).map((f) => [f.key, f]));
  const miraWatchInfo = stateFileMap.get('miraWatches');
  if (includeStateKeys.includes('miraWatches') && miraWatchInfo?.exists && (miraWatchInfo.recordCount || 0) > 0 && !options.confirmMiraWatchHandoff) {
    return {
      ok: false,
      code: 'MIRA_WATCH_HANDOFF_REQUIRED',
      error: '源目录存在进行中的 Mira 后台回复监听，迁移该文件前必须先确认已停止旧服务，以免两个实例同时恢复同一条后台回复。',
    };
  }

  const srcPaths = resolveActiveConfigPaths(resolvedCoreDir);
  const warnings = [];
  const writes = [];
  const stateCopies = [];

  // 1. 组装 app.json 与 secrets.env
  let baseApp = { version: 1 };
  if (srcPaths.newExists.app) {
    const loadedApp = readJsonObjectOrEmpty(srcPaths.appConfigFile, { version: 1 });
    if (!loadedApp.ok) {
      return { ok: false, code: 'INVALID_SOURCE_JSON', error: `源目录 config/app.json 无效：${loadedApp.error}` };
    }
    baseApp = { ...loadedApp.data, version: loadedApp.data.version || 1 };
    if (baseApp.storage && typeof baseApp.storage === 'object') {
      baseApp.storage = { ...baseApp.storage };
      delete baseApp.storage.dataDir;
      delete baseApp.storage.logDir;
    }
    if (baseApp.worktree && typeof baseApp.worktree === 'object') {
      baseApp.worktree = { ...baseApp.worktree };
      if (baseApp.worktree.root && (isInsideDir(baseApp.worktree.root, resolvedCoreDir) || !path.isAbsolute(baseApp.worktree.root))) {
        delete baseApp.worktree.root;
      }
    }
    if (baseApp.runners && typeof baseApp.runners === 'object') {
      baseApp.runners = { ...baseApp.runners };
      if (baseApp.runners.agentCwd && (isInsideDir(baseApp.runners.agentCwd, resolvedCoreDir) || !path.isAbsolute(baseApp.runners.agentCwd))) {
        delete baseApp.runners.agentCwd;
      }
    }
  }

  const secretUpdates = {};
  const appUpdates = {};
  const srcEnvFile = srcPaths.newExists.secrets
    ? srcPaths.secretsFile
    : (srcPaths.legacyExists.env ? srcPaths.legacy.envFile : '');
  if (srcEnvFile && fs.existsSync(srcEnvFile)) {
    const rawEnv = parseEnvContent(fs.readFileSync(srcEnvFile, 'utf8'));
    const { env: cleanedEnv, remapped } = remapLegacyEnvMap(rawEnv, resolvedCoreDir);
    for (const r of remapped) {
      warnings.push(`路径已重映射：${r.key} (${r.from} -> ${r.to})`);
    }
    for (const [k, v] of Object.entries(cleanedEnv)) {
      if (isSecretConfigKey(k)) secretUpdates[k] = v;
      else appUpdates[k] = v;
    }
  }

  if (Object.keys(appUpdates).length > 0) {
    const fromEnv = applyEnvUpdatesToAppConfig({ version: 1 }, appUpdates);
    baseApp = srcPaths.newExists.app ? deepMergePreserveTarget(fromEnv, baseApp) : fromEnv;
  }
  writes.push({
    filePath: targetPaths.appConfigFile,
    relativePath: 'config/app.json',
    existedBefore: targetPaths.newExists.app,
    content: JSON.stringify(baseApp, null, 2) + '\n',
  });

  if (Object.keys(secretUpdates).length > 0) {
    writes.push({
      filePath: targetPaths.secretsFile,
      relativePath: 'config/secrets.env',
      existedBefore: targetPaths.newExists.secrets,
      content: applyEnvPatchToText(`${SECRETS_HEADER}\n`, secretUpdates),
    });
  }

  const srcLocalFile = srcPaths.newExists.local
    ? srcPaths.localEnvFile
    : (srcPaths.legacyExists.envLocal ? srcPaths.legacy.envLocalFile : '');
  if (srcLocalFile && fs.existsSync(srcLocalFile)) {
    const parsedLocal = parseEnvContent(fs.readFileSync(srcLocalFile, 'utf8'));
    const { env: cleanedLocal, remapped } = remapLegacyEnvMap(parsedLocal, resolvedCoreDir);
    for (const r of remapped) {
      warnings.push(`本机覆盖路径已重映射：${r.key} (${r.from} -> ${r.to})`);
    }
    if (Object.keys(cleanedLocal).length > 0) {
      writes.push({
        filePath: targetPaths.localEnvFile,
        relativePath: 'config/local.env',
        existedBefore: targetPaths.newExists.local,
        content: applyEnvPatchToText('', cleanedLocal),
      });
    }
  }

  // 2. 转换并固化 agents.json（身份不明或单机器人模式默认不启用）
  let agentsRoot = { agents: {} };
  const srcAgentsFile = srcPaths.newExists.agents
    ? srcPaths.agentsFile
    : (srcPaths.legacyExists.agents ? srcPaths.legacy.agentsFile : '');
  const proposedMap = new Map((preview.proposedConnections || []).map((c) => [c.id, c]));

  if (srcAgentsFile && fs.existsSync(srcAgentsFile)) {
    const loadedAgents = readJsonObjectOrEmpty(srcAgentsFile, { agents: {} });
    if (!loadedAgents.ok) {
      return { ok: false, code: 'INVALID_SOURCE_JSON', error: `源目录 agents.json 无效：${loadedAgents.error}` };
    }
    agentsRoot = { ...loadedAgents.data, agents: {} };
    const rawAgents = loadedAgents.data.agents && typeof loadedAgents.data.agents === 'object' ? loadedAgents.data.agents : {};
    for (const [id, rawAgent] of Object.entries(rawAgents)) {
      if (!rawAgent || typeof rawAgent !== 'object') continue;
      const cloned = { ...rawAgent };
      const prop = proposedMap.get(id);
      if (prop) {
        const overrides = cloned.overrides && typeof cloned.overrides === 'object' ? { ...cloned.overrides } : {};
        if (!overrides.agentBackend && !cloned.agentBackend) {
          overrides.agentBackend = prop.localTool;
        }
        cloned.overrides = overrides;
        if (prop.needsConfirmation && !options.enableUnconfirmed) {
          cloned.enabled = false;
          cloned.draft = true;
          warnings.push(`连接「${prop.name || id}」缺少明确绑定或机器人身份，导入后已保持未启用，请核对后开启。`);
        }
      }
      agentsRoot.agents[id] = cloned;
    }
  } else if (preview.proposedConnections?.length === 1 && preview.proposedConnections[0].sourceType === 'legacy-env') {
    const def = preview.proposedConnections[0];
    const primaryChannel = def.channels[0] || 'weaver-oa';
    const overrides = { agentBackend: def.localTool };
    if (def.localBot && def.localBot !== '（未设置）') {
      if (def.localTool === 'mira') overrides.miraAssistant = def.localBot;
      else if (def.localTool === 'openbot') overrides.openbotAgent = def.localBot;
      else if (def.localTool === 'orca') overrides.orcaBot = def.localBot;
      else if (def.localTool === 'openmausbot') overrides.agentBot = def.localBot;
    }
    agentsRoot.agents[def.id] = {
      name: def.name,
      enabled: false,
      draft: true,
      channels: {
        [primaryChannel]: { name: def.name },
      },
      overrides,
    };
    warnings.push('源目录为单机器人历史模式，已生成待确认连接 default-legacy（未启用），请在绑定具体 Bot 与线上身份后启用。');
  }

  writes.push({
    filePath: targetPaths.agentsFile,
    relativePath: 'config/agents.json',
    existedBefore: targetPaths.newExists.agents,
    content: JSON.stringify(agentsRoot, null, 2) + '\n',
  });

  // 3. 转换 groups.json（先按旧目录解析相对仓库路径，保留所有未知键）
  const srcGroupsFile = srcPaths.newExists.groups
    ? srcPaths.groupsFile
    : (srcPaths.legacyExists.groups ? srcPaths.legacy.groupsFile : '');
  if (srcGroupsFile && fs.existsSync(srcGroupsFile)) {
    const loadedGroups = readJsonObjectOrEmpty(srcGroupsFile, { projects: {}, groups: {} });
    if (!loadedGroups.ok) {
      return { ok: false, code: 'INVALID_SOURCE_JSON', error: `源目录 groups.json 无效：${loadedGroups.error}` };
    }
    const groupsRoot = { ...loadedGroups.data };
    if (groupsRoot.projects && typeof groupsRoot.projects === 'object') {
      const nextProjects = {};
      for (const [pk, proj] of Object.entries(groupsRoot.projects)) {
        if (!proj || typeof proj !== 'object') {
          nextProjects[pk] = proj;
          continue;
        }
        const nextRepos = Array.isArray(proj.repos)
          ? proj.repos.map((r) => (r && r.path ? { ...r, path: resolveLegacyRepoPath(r.path, resolvedCoreDir) } : r))
          : proj.repos;
        nextProjects[pk] = { ...proj, ...(nextRepos ? { repos: nextRepos } : {}) };
      }
      groupsRoot.projects = nextProjects;
    }
    writes.push({
      filePath: targetPaths.groupsFile,
      relativePath: 'config/groups.json',
      existedBefore: targetPaths.newExists.groups,
      content: JSON.stringify(groupsRoot, null, 2) + '\n',
    });
  }

  // 4. 收集可选状态文件迁移清单
  const targetHomePaths = buildHomePaths(absTarget);
  for (const key of includeStateKeys) {
    const info = stateFileMap.get(key);
    if (!info || !info.exists) continue;
    const dstPath = path.join(targetHomePaths.dataDir, info.file);
    stateCopies.push({
      key,
      label: info.label,
      file: info.file,
      srcPath: info.path,
      dstPath,
      relativePath: `data/${info.file}`,
      existedBefore: fs.existsSync(dstPath),
    });
  }

  ensureHomeLayout(absTarget);
  const filesToBackup = [
    ...writes.filter((w) => w.existedBefore).map((w) => w.filePath),
    ...stateCopies.filter((s) => s.existedBefore).map((s) => s.dstPath),
  ];
  const createdFiles = [
    ...writes.filter((w) => !w.existedBefore).map((w) => w.relativePath),
    ...stateCopies.filter((s) => !s.existedBefore).map((s) => s.relativePath),
  ];
  const backup = createBackupSnapshot(absTarget, filesToBackup, 'legacy-source-import', { createdFiles });

  try {
    for (const w of writes) {
      atomicWriteFile(w.filePath, w.content);
    }
    for (const s of stateCopies) {
      atomicWriteFile(s.dstPath, fs.readFileSync(s.srcPath, 'utf8'));
    }
    return {
      ok: true,
      imported: true,
      resolvedCoreDir,
      homeDir: absTarget,
      configDir: targetHomePaths.configDir,
      backupId: backup ? backup.id : null,
      writtenFiles: writes.map((w) => w.relativePath),
      copiedStateFiles: stateCopies.map((s) => ({ key: s.key, label: s.label, relativePath: s.relativePath })),
      warnings,
    };
  } catch (e) {
    if (backup && backup.id) {
      try {
        rollbackBackup(absTarget, backup.id);
      } catch {
        // 忽略二次回退异常
      }
    }
    return { ok: false, code: 'IMPORT_FAILED', error: `源码导入失败已自动回退：${e.message}` };
  }
}

function deepMergePreserveTarget(baseObj, targetObj) {
  const out = { ...baseObj };
  for (const [k, v] of Object.entries(targetObj || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergePreserveTarget(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

module.exports = {
  previewConfigLayoutMigration,
  migrateConfigLayout,
  importLegacySource,
};
