const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ipcMain, dialog, shell, app, clipboard } = require('electron');
const { isPackagedRuntime, requireCore } = require('./runtime-paths');
const { isTrustedRendererUrl } = require('./window');
const {
  APP_SPEC_BY_ENV_KEY,
  SECRET_ENV_KEYS,
} = requireCore('src/configuration/schema');
const {
  buildHomePaths,
  ensureHomeLayout,
  readConfiguration,
  previewLegacySource,
  importLegacySource,
  updateSettings,
  previewConfigLayoutMigration,
  migrateConfigLayout,
  isSecretConfigKey,
  NON_RESTART_ENV_KEYS,
  upsertAgentConnection,
  rebindAgentConnection,
  unbindAgentConnection,
  clearAgentSessionsOnDisk,
  setAgentConnectionEnabled,
  disableConnectionsNotMatchingBackend,
  deleteAgentConnection,
  upsertGroupConfig,
  deleteGroupConfig,
  upsertProjectConfig,
  deleteProjectConfig,
  listBackups,
  rollbackBackup,
  createManualBackup,
  pruneOldBackups,
  readDesktopPrefs,
  writeDesktopPrefs,
  readOaCallbackSecret,
  exportSanitizedTemplate,
  previewTemplateImport,
  applyTemplateImport,
} = requireCore('src/configuration');
const { buildDiagnosticArchive } = require('./diagnostics');
const {
  discoverAllTools,
  inspectGitRepo,
  testOaCredentials,
  testAdevConnectivity,
} = require('./tool-discovery');
const {
  previewSkillsSync,
  applySkillsSync,
  getMcpAssetStatus,
  testMcpLocalEndpoint,
  listSoulPrompts,
  rebuildSoulPrompts,
} = require('./assets-sync');
const {
  inspectChannelPlugins,
  installChannelSdk,
  testChannelAuth,
  fetchChannelBotProfile,
  requestWechatQr,
  pollWechatQr,
} = require('./channel-manager');
const { inspectConnectionTestLogs } = require('./connection-test-log');
const {
  listPatrolSchedules,
  upsertPatrolSchedule,
  togglePatrolSchedule,
  runPatrolNow,
  deletePatrolSchedule,
} = require('./patrol-manager');
const { isAllowedGithubUrl } = require('./updater');

const FORBIDDEN_RENDERER_ENV_KEYS = new Set([
  'CHANNEL_PLUGIN_DIRS',
  'BACKEND_PLUGIN_DIRS',
  'EXTENSION_PLUGIN_DIRS',
  'TRACKER_PLUGIN_DIRS',
  'MIRA_CLI_PATH',
  'OPENBOT_CLI_PATH',
  'ORCA_CLI_COMMAND',
]);
const PATH_ENV_KEYS = new Set([
  'DATA_DIR',
  'LOG_DIR',
  'WORKTREE_ROOT',
  'AGENT_CWD',
  'WECHAT_AUTH_FILE',
  'PRODUCT_REQS_FILE',
  'INLINE_RULES_FILE',
]);
const HTTP_URL_ENV_KEYS = new Set([
  'OA_AUTH_BASE',
  'OA_API_BASE',
  'ADEV_BASE_URL',
  'WECHAT_BASE_URL',
  'WECHAT_CDN_BASE',
]);
const VALID_CHANNEL_IDS = new Set(['weaver-oa', 'dingtalk', 'feishu', 'wecom', 'wechat']);

function isUncPath(rawPath) {
  return /^(?:\\\\|\/\/)/.test(String(rawPath || '').trim());
}

function validateEnvUpdates(updates, homeDir) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return { ok: false, code: 'INVALID_UPDATES', error: '配置更新载荷必须是对象' };
  }
  const homeRoot = path.resolve(homeDir);
  for (const [k, v] of Object.entries(updates)) {
    if (FORBIDDEN_RENDERER_ENV_KEYS.has(k) || (!APP_SPEC_BY_ENV_KEY.has(k) && !SECRET_ENV_KEYS.has(k))) {
      return { ok: false, code: 'FORBIDDEN_ENV_KEY', error: `不允许通过桌面端界面修改配置项：${k}` };
    }
    if (v !== null && v !== undefined && String(v).trim() !== '') {
      const strVal = String(v).trim();
      if (PATH_ENV_KEYS.has(k) && isUncPath(strVal)) {
        return { ok: false, code: 'INVALID_PATH', error: `配置项 ${k} 不允许使用网络共享路径` };
      }
      if (k === 'WECHAT_AUTH_FILE') {
        const resolved = path.isAbsolute(strVal) ? path.resolve(strVal) : path.resolve(homeRoot, strVal);
        const rel = path.relative(homeRoot, resolved);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          return { ok: false, code: 'INVALID_PATH', error: 'WECHAT_AUTH_FILE 必须位于数据目录内部' };
        }
      }
      if (HTTP_URL_ENV_KEYS.has(k)) {
        try {
          const u = new URL(strVal);
          if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
            return { ok: false, code: 'INVALID_URL', error: `配置项 ${k} 必须是有效的 http/https 地址` };
          }
        } catch {
          return { ok: false, code: 'INVALID_URL', error: `配置项 ${k} 必须是有效的 http/https 地址` };
        }
      }
    }
  }
  return { ok: true };
}

function createIpcHandlers({
  homeCtx,
  supervisor,
  windowManager,
  updater = null,
  rendererIndexHtml = '',
  devServerUrl = '',
  onPrefsChanged,
  onQuitSafely,
}) {
  let clipboardClearTimer = null;

  function assertTrustedSender(event) {
    if (!isTrustedRendererUrl(event?.senderFrame?.url || '', { rendererIndexHtml, devServerUrl })) {
      throw new Error('拒绝来自非受信任来源的 IPC 调用');
    }
  }

  function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      const safeArgs = args.map((arg, idx) => (idx === 0 && arg === null ? {} : arg));
      return fn(...safeArgs);
    });
  }

  handle('app.getBootstrap', async () => {
    const config = readConfiguration(homeCtx.homeDir);
    const desktopPrefs = readDesktopPrefs(homeCtx.homeDir);
    const backups = listBackups(homeCtx.homeDir);
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      electronVersion: process.versions.electron,
      homeCtx: {
        homeDir: homeCtx.homeDir,
        source: homeCtx.source,
        isManaged: homeCtx.isManaged,
        isSourceCore: homeCtx.isSourceCore,
        isPackaged: isPackagedRuntime(),
        repoRoot: homeCtx.repoRoot,
        coreDir: homeCtx.coreDir,
      },
      desktopPrefs,
      config,
      backups,
      runtimeState: supervisor.getState(),
    };
  });

  handle('config.read', async () => {
    const config = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();
    return {
      config,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
    };
  });

  handle('config.previewEnvUpdate', async (payload = {}) => {
    const rawTarget = String(payload.target || 'auto').trim() || 'auto';
    const isLocalMode = rawTarget === 'local' || rawTarget === '.env.local' || rawTarget === 'config/local.env';
    const updates = payload.updates && typeof payload.updates === 'object' ? payload.updates : {};
    const validUpdates = validateEnvUpdates(updates, homeCtx.homeDir);
    if (!validUpdates.ok) {
      throw new Error(validUpdates.error);
    }
    const current = readConfiguration(homeCtx.homeDir, { includePreviews: false });

    const resolveTargetFileForKey = (k) => {
      if (isLocalMode) {
        return current.layout === 'legacy-root' ? '.env.local' : 'config/local.env';
      }
      if (rawTarget === 'config/app.json' || rawTarget === 'app.json') return 'config/app.json';
      if (rawTarget === 'config/secrets.env' || rawTarget === 'secrets.env') return 'config/secrets.env';
      if (current.layout === 'legacy-root') return '.env';
      return isSecretConfigKey(k) ? 'config/secrets.env' : 'config/app.json';
    };

    const changes = [];
    const targetFileSet = new Set();
    for (const [k, nextRaw] of Object.entries(updates)) {
      const prevEntry = current.env[k];
      const prevVal = prevEntry ? (prevEntry.sensitive ? (prevEntry.present ? prevEntry.value : '（未设置）') : prevEntry.value) : '（未设置）';
      const isSecret = Boolean(prevEntry?.sensitive) || isSecretConfigKey(k);
      const nextVal = nextRaw === null
        ? '（清除）'
        : (isSecret ? (String(nextRaw).trim() ? '（将替换为新值）' : '（清空）') : String(nextRaw));
      const changed = isSecret
        ? (nextRaw === null ? Boolean(prevEntry?.present) : String(nextRaw).trim() !== '')
        : (nextRaw === null ? Boolean(prevEntry?.present) : String(prevEntry?.value ?? '') !== String(nextRaw));
      const targetFile = resolveTargetFileForKey(k);
      if (changed) targetFileSet.add(targetFile);
      changes.push({ key: k, before: prevVal, after: nextVal, changed, targetFile });
    }

    const targetFiles = targetFileSet.size > 0
      ? [...targetFileSet]
      : [isLocalMode
        ? (current.layout === 'legacy-root' ? '.env.local' : 'config/local.env')
        : (current.layout === 'legacy-root' ? '.env' : 'config/app.json')];

    const hasChanges = changes.some((c) => c.changed);
    const requiresRestart = changes.some((c) => c.changed && !NON_RESTART_ENV_KEYS.has(c.key))
      && ['running', 'starting'].includes(supervisor.status);
    const shadowedByEnvLocal = !isLocalMode
      ? Object.keys(updates).filter((k) => {
        const src = current.env[k]?.source;
        return src === '.env.local' || src === 'config/local.env';
      })
      : [];

    return {
      target: targetFiles.join(' + '),
      targetMode: isLocalMode ? 'local' : 'auto',
      targetFiles,
      changes,
      hasChanges,
      requiresRestart,
      shadowedByEnvLocal,
      affectedConnections: current.connections.map((c) => ({ id: c.id, name: c.name })),
      affectedGroupCount: current.groups.length,
    };
  });

  handle('config.updateEnv', async (payload = {}) => {
    const target = String(payload.target || 'auto').trim() || 'auto';
    const updates = payload.updates && typeof payload.updates === 'object' ? payload.updates : {};
    const validUpdates = validateEnvUpdates(updates, homeCtx.homeDir);
    if (!validUpdates.ok) {
      return validUpdates;
    }
    const expectedMtimeMs = payload.expectedMtimeMs;
    const expectedMtimes = payload.expectedMtimes && typeof payload.expectedMtimes === 'object' ? payload.expectedMtimes : null;
    const restartNow = Boolean(payload.restartNow);
    const prevBackend = Object.prototype.hasOwnProperty.call(updates, 'AGENT_BACKEND')
      ? readConfiguration(homeCtx.homeDir, { includePreviews: false }).system.agentBackend
      : '';

    const writeRes = updateSettings(homeCtx.homeDir, {
      target,
      updates,
      expectedMtimeMs,
      expectedMtimes,
      reason: String(payload.reason || 'desktop-settings').slice(0, 60),
    });
    if (!writeRes.ok) {
      return writeRes;
    }

    let disabledConnections = [];
    const nextBackend = Object.prototype.hasOwnProperty.call(updates, 'AGENT_BACKEND')
      ? String(updates.AGENT_BACKEND || '').trim()
      : '';
    if (nextBackend && nextBackend !== prevBackend) {
      const disableRes = disableConnectionsNotMatchingBackend(homeCtx.homeDir, nextBackend, {
        reason: `switch-backend:${prevBackend || 'default'}->${nextBackend}`,
      });
      if (disableRes.ok && Array.isArray(disableRes.disabledIds)) {
        disabledConnections = disableRes.disabledIds;
      }
    }

    const nextConfig = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();

    let restartResult = null;
    const needsRestart = Object.keys(updates).some((k) => !NON_RESTART_ENV_KEYS.has(k));
    if (needsRestart && ['running', 'starting'].includes(supervisor.status)) {
      if (restartNow) {
        restartResult = await supervisor.restart({ reason: 'config_apply' });
      } else {
        supervisor.markPendingRestart();
      }
    }

    return {
      ok: true,
      writeResult: writeRes,
      disabledConnections,
      config: nextConfig,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
      restartResult,
    };
  });

  handle('config.previewLayoutMigration', async () => (
    previewConfigLayoutMigration(homeCtx.homeDir)
  ));

  handle('config.applyLayoutMigration', async (payload = {}) => {
    const removeLegacy = payload.removeLegacy !== false;
    const restartNow = Boolean(payload.restartNow);
    const migration = migrateConfigLayout(homeCtx.homeDir, { removeLegacy });
    if (!migration.ok) {
      return migration;
    }
    const nextConfig = readConfiguration(homeCtx.homeDir);
    const nextPrefs = readDesktopPrefs(homeCtx.homeDir);
    if (typeof onPrefsChanged === 'function') {
      onPrefsChanged(nextPrefs);
    }
    supervisor.evaluateConfig();

    let restartResult = null;
    if (migration.migrated && ['running', 'starting'].includes(supervisor.status)) {
      if (restartNow) {
        restartResult = await supervisor.restart({ reason: 'config_layout_migration' });
      } else {
        supervisor.markPendingRestart();
      }
    }

    return {
      ok: true,
      migration,
      config: nextConfig,
      desktopPrefs: nextPrefs,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
      restartResult,
    };
  });

  handle('config.listBackups', async () => {
    return listBackups(homeCtx.homeDir);
  });

  handle('config.rollbackBackup', async (payload = {}) => {
    const backupId = String(payload.backupId || '').trim();
    const res = rollbackBackup(homeCtx.homeDir, backupId);
    if (!res.ok) return res;
    const config = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();
    if (['running', 'starting'].includes(supervisor.status)) {
      supervisor.markPendingRestart();
    }
    return {
      ok: true,
      rollback: res,
      config,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
    };
  });

  handle('config.createBackup', async (payload = {}) => (
    createManualBackup(homeCtx.homeDir, payload.reason || 'manual-backup')
  ));

  handle('config.pruneBackups', async (payload = {}) => (
    pruneOldBackups(homeCtx.homeDir, payload.keepCount ?? 10)
  ));

  handle('template.exportPreview', async (payload = {}) => (
    exportSanitizedTemplate(homeCtx.homeDir, {
      templateName: payload.templateName || '',
      description: payload.description || '',
    })
  ));

  handle('template.exportFile', async (payload = {}) => {
    const exported = exportSanitizedTemplate(homeCtx.homeDir, {
      templateName: payload.templateName || '',
      description: payload.description || '',
    });
    if (!exported.ok) return exported;

    const win = windowManager.getWindow();
    const res = await dialog.showSaveDialog(win || undefined, {
      title: '导出脱敏团队模板',
      defaultPath: path.join(os.homedir(), 'chatbotlink-team-template.json'),
      filters: [{ name: 'ChatBotLink 模板 (JSON)', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) {
      return { ok: true, canceled: true };
    }
    fs.writeFileSync(res.filePath, exported.jsonText, 'utf8');
    return {
      ok: true,
      canceled: false,
      filePath: res.filePath,
      summary: exported.summary,
    };
  });

  handle('template.pickAndPreview', async () => {
    const win = windowManager.getWindow();
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '选择脱敏团队模板文件',
      defaultPath: os.homedir(),
      properties: ['openFile'],
      filters: [{ name: '团队模板 JSON', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths.length) {
      return { ok: true, canceled: true };
    }
    const filePath = res.filePaths[0];
    try {
      const st = fs.statSync(filePath);
      if (st.size > 1024 * 1024) {
        return {
          ok: false,
          canceled: false,
          error: '模板文件超过 1 MB 上限，请确认选择了正确的脱敏模板 JSON 文件',
        };
      }
    } catch (e) {
      return { ok: false, canceled: false, error: `读取模板文件失败：${e.message}` };
    }
    const rawText = fs.readFileSync(filePath, 'utf8');
    const preview = previewTemplateImport(homeCtx.homeDir, rawText);
    return {
      ...preview,
      canceled: false,
      filePath,
      rawText,
    };
  });

  handle('template.previewImport', async (payload = {}) => (
    previewTemplateImport(homeCtx.homeDir, payload.template ?? payload.rawText ?? '')
  ));

  handle('template.applyImport', async (payload = {}) => {
    const mode = payload.mode === 'replace' ? 'replace' : 'merge';
    if (['running', 'starting'].includes(supervisor.status)) {
      await supervisor.stop({ reason: 'team_template_import' });
    }
    const res = applyTemplateImport(homeCtx.homeDir, payload.template ?? payload.rawText ?? '', { mode });
    if (!res.ok) return res;
    const config = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();
    return {
      ok: true,
      importResult: res,
      config,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
    };
  });

  handle('diagnostics.exportBundle', async () => {
    if (supervisor.status === 'running') {
      await supervisor.refreshSnapshot().catch(() => {});
    }
    let discoveredTools = null;
    try {
      discoveredTools = await discoverAllTools(homeCtx.homeDir);
    } catch {
      discoveredTools = null;
    }
    const archive = buildDiagnosticArchive({
      homeDir: homeCtx.homeDir,
      repoRoot: homeCtx.repoRoot,
      appVersion: app.getVersion(),
      runtimeState: supervisor.getState(),
      discoveredTools,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const win = windowManager.getWindow();
    const saveRes = await dialog.showSaveDialog(win || undefined, {
      title: '导出脱敏诊断包',
      defaultPath: path.join(os.homedir(), `chatbotlink-diagnostics-${stamp}.zip`),
      filters: [{ name: 'ZIP 诊断包', extensions: ['zip'] }],
    });
    if (saveRes.canceled || !saveRes.filePath) {
      return { ok: true, canceled: true };
    }
    fs.writeFileSync(saveRes.filePath, archive.zipBuffer);
    return {
      ok: true,
      canceled: false,
      filePath: saveRes.filePath,
      fileNames: archive.fileNames,
      excludedItems: archive.excludedItems,
    };
  });

  handle('config.previewLegacy', async (payload = {}) => {
    const fallbackDir = isPackagedRuntime() ? '' : homeCtx.repoRoot;
    const sourceDir = String(payload.sourceDir || '').trim() || fallbackDir;
    if (isUncPath(sourceDir)) {
      return { ok: false, code: 'INVALID_PATH', error: '不支持网络共享路径' };
    }
    const result = previewLegacySource(sourceDir, homeCtx.homeDir);
    if (result.ok) {
      writeDesktopPrefs(homeCtx.homeDir, { lastLegacySourceDir: result.resolvedCoreDir });
      try {
        const port = result.snapshot?.system?.port || 17173;
        const host = result.snapshot?.system?.host || '0.0.0.0';
        const { checkPortAvailability, inspectPortOwner } = require('./port-inspector');
        const check = await checkPortAvailability(host, port);
        if (!check.available) {
          const owner = await inspectPortOwner(port);
          result.legacyPortStatus = {
            port,
            inUse: true,
            isChatDevAgent: Boolean(owner?.isChatDevAgent),
            pid: owner?.pid || null,
            processName: owner?.processName || '',
            homeDir: owner?.health?.homeDir || '',
          };
        } else {
          result.legacyPortStatus = { port, inUse: false, isChatDevAgent: false, pid: null, processName: '', homeDir: '' };
        }
      } catch {
        // 端口探测异常不阻断预览
      }
    }
    return result;
  });

  handle('config.importLegacy', async (payload = {}) => {
    const fallbackDir = isPackagedRuntime() ? '' : homeCtx.repoRoot;
    const sourceDir = String(payload.sourceDir || '').trim() || fallbackDir;
    if (isUncPath(sourceDir)) {
      return { ok: false, code: 'INVALID_PATH', error: '不支持网络共享路径' };
    }
    const preview = previewLegacySource(sourceDir, homeCtx.homeDir);
    if (!preview.ok) return preview;

    const port = preview.snapshot?.system?.port || 17173;
    const host = preview.snapshot?.system?.host || '0.0.0.0';
    const { checkPortAvailability, inspectPortOwner } = require('./port-inspector');
    const portCheck = await checkPortAvailability(host, port);
    if (!portCheck.available) {
      const owner = await inspectPortOwner(port);
      const isOurManaged = supervisor.childPid && owner?.pid === supervisor.childPid;
      if (owner?.isChatDevAgent && !isOurManaged && !payload.ignoreRunningLegacyPort) {
        return {
          ok: false,
          code: 'LEGACY_SERVICE_RUNNING',
          error: `检测到端口 ${port} 上仍有外部 ChatBotLink / 旧版 ChatDevAgent 服务运行中（PID ${owner.pid || '未知'}）。按迁移交接规范，请先停止旧服务后再执行导入（避免双实例并发收信或重复恢复 Mira 监听）。`,
        };
      }
    }

    if (['running', 'starting'].includes(supervisor.status)) {
      await supervisor.stop({ reason: 'legacy_source_import' });
    }

    const importRes = importLegacySource(sourceDir, homeCtx.homeDir, {
      overwriteExisting: Boolean(payload.overwriteExisting),
      includeStateKeys: Array.isArray(payload.includeStateKeys) ? payload.includeStateKeys : [],
      confirmMiraWatchHandoff: Boolean(payload.confirmMiraWatchHandoff),
      enableUnconfirmed: Boolean(payload.enableUnconfirmed),
    });
    if (!importRes.ok) return importRes;

    const config = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();
    return {
      ok: true,
      importResult: importRes,
      config,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
    };
  });

  handle('desktop.getPrefs', async () => {
    return readDesktopPrefs(homeCtx.homeDir);
  });

  handle('desktop.updatePrefs', async (patch = {}) => {
    const next = writeDesktopPrefs(homeCtx.homeDir, patch);
    if (typeof onPrefsChanged === 'function') {
      onPrefsChanged(next);
    }
    return next;
  });

  handle('runtime.getState', async () => supervisor.getState());
  handle('runtime.refreshSnapshot', async () => supervisor.refreshSnapshot());
  handle('runtime.start', async () => supervisor.start());
  handle('runtime.stop', async (payload = {}) => supervisor.stop({
    reason: payload.reason || 'user_stop',
    timeoutMs: Number(payload.timeoutMs || 8000),
    force: Boolean(payload.force),
  }));
  handle('runtime.restart', async (payload = {}) => supervisor.restart({
    reason: payload.reason || 'user_restart',
    timeoutMs: Number(payload.timeoutMs || 8000),
  }));
  handle('runtime.drain', async (payload = {}) => supervisor.drain({
    timeoutMs: Number(payload.timeoutMs || 10000),
  }));
  handle('runtime.pauseIntake', async (payload = {}) => {
    const res = await supervisor.pauseIntake(payload.agentId || '');
    return { ok: true, intake: res, runtimeState: supervisor.getState() };
  });
  handle('runtime.resumeIntake', async (payload = {}) => {
    const res = await supervisor.resumeIntake(payload.agentId || '');
    return { ok: true, intake: res, runtimeState: supervisor.getState() };
  });
  handle('runtime.inspectPort', async () => supervisor.inspectConfiguredPort());
  handle('runtime.setVerifyProbe', async (payload = {}) => supervisor.setVerifyProbe(payload));
  handle('runtime.inspectConnectionTestLogs', async (payload = {}) => {
    if (supervisor.status === 'running') {
      await supervisor.refreshSnapshot().catch(() => {});
    }
    const cfg = readConfiguration(homeCtx.homeDir, { includePreviews: false });
    const homePaths = buildHomePaths(homeCtx.homeDir);
    const channel = String(payload.channel || '').trim();
    const agentId = String(payload.agentId || '').trim();
    const conn = cfg.connections.find((c) => c.id === agentId) || null;
    const webhookPath = String(
      payload.webhookPath
      || (channel && conn?.channelBindings?.[channel]?.webhookPath)
      || '',
    ).trim();
    const channelConnCount = channel
      ? cfg.connections.filter((c) => Boolean(c.channelBindings?.[channel])).length
      : cfg.connections.length;
    const state = supervisor.getState();
    return inspectConnectionTestLogs({
      logDir: cfg.system?.logDir || homePaths.logDir,
      channel,
      agentId,
      webhookPath,
      since: Number(payload.since || 0),
      snapshot: state.snapshot,
      recentLogs: state.recentLogs,
      isOnlyChannelConnection: channelConnCount <= 1,
    });
  });
  handle('runtime.getLiveGroups', async () => supervisor.getLiveGroups());
  handle('runtime.gcWorktreesPreview', async (payload = {}) => supervisor.gcWorktrees({
    apply: false,
    repo: String(payload.repo || '').trim(),
  }));
  handle('runtime.gcWorktreesApply', async (payload = {}) => {
    if (payload.confirmed !== true) {
      return { ok: false, error: '安全回收 Worktree 必须经过人工二次确认' };
    }
    return supervisor.gcWorktrees({
      apply: true,
      repo: String(payload.repo || '').trim(),
    });
  });
  handle('runtime.releaseLock', async (payload = {}) => {
    if (payload.confirmed !== true) {
      return { ok: false, error: '释放残留锁必须经过人工二次确认' };
    }
    return supervisor.releaseLock({
      name: String(payload.name || '').trim(),
      owner: String(payload.owner || '').trim(),
    });
  });
  handle('runtime.resetSession', async (payload = {}) => {
    if (payload.confirmed !== true) {
      return { ok: false, error: '重置会话必须经过人工二次确认' };
    }
    return supervisor.resetSession({
      channel: String(payload.channel || '').trim(),
      chatId: String(payload.chatId || '').trim(),
      agentId: String(payload.agentId || '').trim(),
    });
  });
  handle('runtime.sendTestMessage', async (payload = {}) => {
    if (payload.confirmed !== true) {
      return { ok: false, error: '手工联调发信必须经过明确人工二次确认' };
    }
    return supervisor.sendTestMessage({
      channel: String(payload.channel || 'weaver-oa').trim(),
      chatId: String(payload.chatId || '').trim(),
      agentId: String(payload.agentId || '').trim(),
      text: String(payload.text || '').trim(),
      confirmed: true,
    });
  });

  // 自动探测（网卡 IP、Mira 助手、OpenBot Bot、Git 仓库分支）、OA 与 adev 连通检测
  handle('tools.discoverAll', async () => discoverAllTools(homeCtx.homeDir));
  handle('tools.inspectGitRepo', async (payload = {}) => {
    const dirPath = String(payload.dirPath || '').trim();
    if (isUncPath(dirPath)) {
      return { ok: false, error: '不支持网络共享路径' };
    }
    return inspectGitRepo(dirPath);
  });
  handle('oa.testAuth', async (payload = {}) => testOaCredentials(homeCtx.homeDir, payload || {}));
  handle('tracker.testAdev', async () => testAdevConnectivity(homeCtx.homeDir));

  // 多平台通道依赖探测/安装、鉴权测试、微信图形扫码登录与验收标记（M4）
  handle('channels.inspect', async () => inspectChannelPlugins(homeCtx.repoRoot, homeCtx.homeDir));
  handle('channels.installSdk', async (payload = {}) => {
    const res = await installChannelSdk(homeCtx.repoRoot, payload.channelId || '', homeCtx.homeDir);
    return {
      ...res,
      plugins: inspectChannelPlugins(homeCtx.repoRoot, homeCtx.homeDir),
    };
  });
  handle('channels.testAuth', async (payload = {}) => testChannelAuth(
    homeCtx.homeDir,
    homeCtx.repoRoot,
    payload.channelId || 'weaver-oa',
    payload.overrides || {},
  ));
  handle('channels.fetchBotProfile', async (payload = {}) => {
    const channelId = String(payload.channelId || 'weaver-oa').trim();
    if (!VALID_CHANNEL_IDS.has(channelId)) {
      return { ok: false, channelId, name: '', botId: '', source: 'error', error: `无效的平台标识：${channelId}` };
    }
    return fetchChannelBotProfile(homeCtx.homeDir, channelId, {
      agentId: String(payload.agentId || '').trim(),
      webhookPath: String(payload.webhookPath || '').trim(),
    });
  });
  handle('channels.setVerified', async (payload = {}) => {
    const id = String(payload.channelId || '').trim();
    if (!VALID_CHANNEL_IDS.has(id)) {
      return { ok: false, error: `无效的平台标识：${id}` };
    }
    const current = readDesktopPrefs(homeCtx.homeDir);
    const nextMap = {
      ...(current.verifiedPlatforms || {}),
      [id]: {
        verified: Boolean(payload.verified),
        verifiedAt: payload.verified ? new Date().toISOString() : '',
        note: String(payload.note || '').slice(0, 120),
      },
    };
    const nextPrefs = writeDesktopPrefs(homeCtx.homeDir, { verifiedPlatforms: nextMap });
    if (typeof onPrefsChanged === 'function') onPrefsChanged(nextPrefs);
    return {
      ok: true,
      desktopPrefs: nextPrefs,
      plugins: inspectChannelPlugins(homeCtx.repoRoot, homeCtx.homeDir),
    };
  });
  handle('channels.wechatRequestQr', async () => requestWechatQr(homeCtx.repoRoot, homeCtx.homeDir));
  handle('channels.wechatPollQr', async (payload = {}) => {
    const res = await pollWechatQr(homeCtx.homeDir, payload.qrcode || '');
    return {
      ...res,
      plugins: inspectChannelPlugins(homeCtx.repoRoot, homeCtx.homeDir),
    };
  });

  // Skills / MCP / SOUL 资产管理与同步（M3）
  handle('assets.previewSkills', async (payload = {}) => previewSkillsSync(homeCtx.repoRoot, {
    skillIds: Array.isArray(payload?.skillIds) ? payload.skillIds : undefined,
    targetIds: Array.isArray(payload?.targetIds) ? payload.targetIds : undefined,
  }));
  handle('assets.syncSkills', async (payload = {}) => applySkillsSync(homeCtx.repoRoot, homeCtx.homeDir, {
    skillIds: Array.isArray(payload?.skillIds) ? payload.skillIds : [],
    targetIds: Array.isArray(payload?.targetIds) ? payload.targetIds : [],
  }));
  handle('assets.getMcp', async (payload = {}) => {
    const cfg = readConfiguration(homeCtx.homeDir, { includePreviews: false });
    const port = supervisor.snapshot?.port || cfg.system.port;
    return getMcpAssetStatus(homeCtx.repoRoot, homeCtx.homeDir, port, { release: Boolean(payload.release) });
  });
  handle('assets.testMcpHealth', async () => {
    const cfg = readConfiguration(homeCtx.homeDir, { includePreviews: false });
    const port = supervisor.snapshot?.port || cfg.system.port;
    return testMcpLocalEndpoint(port);
  });
  handle('assets.listSouls', async () => ({ ok: true, prompts: listSoulPrompts(homeCtx.repoRoot, homeCtx.homeDir) }));
  handle('assets.rebuildSouls', async () => rebuildSoulPrompts(homeCtx.repoRoot, homeCtx.homeDir));

  // 连接、群与项目原子配置写入
  const syncAfterConfigWrite = async (writeRes, { restartIfNeeded = false } = {}) => {
    if (!writeRes.ok) return writeRes;
    const config = readConfiguration(homeCtx.homeDir);
    supervisor.evaluateConfig();
    if (writeRes.requiresRestart && ['running', 'starting'].includes(supervisor.status)) {
      if (restartIfNeeded) {
        await supervisor.restart({ reason: 'route_config_change' });
      } else {
        supervisor.markPendingRestart();
      }
    } else if (supervisor.status === 'running') {
      await supervisor.refreshSnapshot();
    }
    return {
      ok: true,
      result: writeRes,
      config,
      backups: listBackups(homeCtx.homeDir),
      runtimeState: supervisor.getState(),
    };
  };

  handle('oa.copySecret', ({ id } = {}) => {
    const secret = readOaCallbackSecret(homeCtx.homeDir, id);
    if (!secret) return false;
    clipboard.writeText(secret);
    if (clipboardClearTimer) {
      clearTimeout(clipboardClearTimer);
      clipboardClearTimer = null;
    }
    clipboardClearTimer = setTimeout(() => {
      clipboardClearTimer = null;
      try {
        if (clipboard.readText() === secret) {
          clipboard.clear();
        }
      } catch {
        // 忽略后台清空剪贴板异常
      }
    }, 60000);
    if (typeof clipboardClearTimer.unref === 'function') clipboardClearTimer.unref();
    return true;
  });

  handle('system.copyText', ({ text } = {}) => {
    const value = typeof text === 'string' ? text : '';
    if (!value || value.length > 1024 * 1024) return false;
    clipboard.writeText(value);
    return true;
  });

  handle('connections.upsert', async (payload = {}) => {
    const connInput = payload.connection || {};
    const id = String(connInput.id || '').trim();
    const isLive = supervisor.status === 'running';
    let pausedHere = false;

    try {
      const res = upsertAgentConnection(homeCtx.homeDir, connInput, {
        expectedMtimeMs: payload.expectedMtimeMs,
        reason: payload.reason || 'connection-upsert',
      });
      if (!res.ok) return res;

      let clearedSessions = 0;
      if (res.localTargetChanged && id) {
        if (isLive && !res.requiresRestart) {
          await supervisor.pauseIntake(id);
          pausedHere = true;
          await supervisor.drainAgent(id, { timeoutMs: 8000 }).catch(() => ({ drained: false }));
          const resetRes = await supervisor.resetSession({ agentId: id }).catch(() => ({ removedCount: 0 }));
          clearedSessions = resetRes?.removedCount || 0;
          await supervisor.resumeIntake(id).catch(() => {});
          pausedHere = false;
        } else {
          const diskReset = clearAgentSessionsOnDisk(homeCtx.homeDir, id);
          clearedSessions = diskReset.removedCount || 0;
        }
      }

      const syncRes = await syncAfterConfigWrite(res, { restartIfNeeded: Boolean(payload.restartIfNeeded) });
      if (syncRes.ok && syncRes.result) {
        syncRes.result = { ...syncRes.result, clearedSessions };
      }
      return syncRes;
    } catch (e) {
      if (pausedHere && id) await supervisor.resumeIntake(id).catch(() => {});
      return { ok: false, error: e.message || '保存连接配置失败' };
    }
  });

  // 安全换绑协调流（§1.3 #5 / §5.3）：暂停接单 -> 排空在途任务 -> 清空旧会话防新 Bot 继承 -> 原子写入并备份 -> 恢复接单
  handle('connections.rebind', async (payload = {}) => {
    const id = String(payload.id || '').trim();
    const isLive = supervisor.status === 'running';
    let pausedHere = false;
    let clearedSessions = 0;

    try {
      if (isLive) {
        await supervisor.pauseIntake(id);
        pausedHere = true;
        const drainRes = await supervisor.drainAgent(id, { timeoutMs: 8000 });
        if (!drainRes?.drained) {
          await supervisor.resumeIntake(id).catch(() => {});
          pausedHere = false;
          return {
            ok: false,
            code: 'AGENT_BUSY',
            error: '该连接仍有运行中任务未结束，请稍后再试换绑以免串写会话。',
          };
        }
      }

      const writeRes = rebindAgentConnection(
        homeCtx.homeDir,
        id,
        {
          localTool: payload.localTool,
          localBot: payload.localBot,
          miraMode: payload.miraMode,
          miraChatRoom: payload.miraChatRoom,
          miraChatAs: payload.miraChatAs,
        },
        {
          expectedMtimeMs: payload.expectedMtimeMs,
          reason: `safe-rebind:${id}`,
        },
      );

      if (!writeRes.ok) {
        if (pausedHere) await supervisor.resumeIntake(id).catch(() => {});
        return writeRes;
      }

      // 新 Bot 绝不继承旧 Bot 会话 ID（在线通过 IPC 清理，离线直接清理落盘会话表）
      if (isLive) {
        const resetRes = await supervisor.resetSession({ agentId: id }).catch(() => ({ removedCount: 0 }));
        clearedSessions = resetRes?.removedCount || 0;
        await supervisor.resumeIntake(id).catch(() => {});
        pausedHere = false;
        await supervisor.refreshSnapshot();
      } else {
        const diskReset = clearAgentSessionsOnDisk(homeCtx.homeDir, id);
        clearedSessions = diskReset.removedCount || 0;
      }

      return {
        ok: true,
        result: { ...writeRes, clearedSessions },
        config: readConfiguration(homeCtx.homeDir),
        backups: listBackups(homeCtx.homeDir),
        runtimeState: supervisor.getState(),
      };
    } catch (e) {
      if (pausedHere) await supervisor.resumeIntake(id).catch(() => {});
      return { ok: false, error: e.message || '换绑过程异常，已保留原绑定' };
    }
  });

  // 断开平台机器人与本地助手的关联：暂停接单 -> 排空在途任务 -> 清空本地助手绑定并置为草稿 -> 清空旧会话 -> 恢复接单
  handle('connections.unbind', async (payload = {}) => {
    const id = String(payload.id || '').trim();
    if (!id) return { ok: false, code: 'VALIDATION_ERROR', error: '缺少要断开的连接 ID' };
    const isLive = supervisor.status === 'running';
    let pausedHere = false;
    let clearedSessions = 0;

    try {
      if (isLive) {
        await supervisor.pauseIntake(id);
        pausedHere = true;
        const drainRes = await supervisor.drainAgent(id, { timeoutMs: 8000 });
        if (!drainRes?.drained) {
          await supervisor.resumeIntake(id).catch(() => {});
          pausedHere = false;
          return {
            ok: false,
            code: 'AGENT_BUSY',
            error: '该连接仍有运行中任务未结束，请稍后再试断开连接。',
          };
        }
      }

      const writeRes = unbindAgentConnection(homeCtx.homeDir, id, {
        expectedMtimeMs: payload.expectedMtimeMs,
        reason: `connection-unbind:${id}`,
      });
      if (!writeRes.ok) {
        if (pausedHere) await supervisor.resumeIntake(id).catch(() => {});
        return writeRes;
      }

      if (isLive) {
        const resetRes = await supervisor.resetSession({ agentId: id }).catch(() => ({ removedCount: 0 }));
        clearedSessions = resetRes?.removedCount || 0;
        await supervisor.resumeIntake(id).catch(() => {});
        pausedHere = false;
        await supervisor.refreshSnapshot();
      } else {
        const diskReset = clearAgentSessionsOnDisk(homeCtx.homeDir, id);
        clearedSessions = diskReset.removedCount || 0;
      }

      const config = readConfiguration(homeCtx.homeDir);
      supervisor.evaluateConfig();
      return {
        ok: true,
        result: { ...writeRes, clearedSessions },
        config,
        backups: listBackups(homeCtx.homeDir),
        runtimeState: supervisor.getState(),
      };
    } catch (e) {
      if (pausedHere) await supervisor.resumeIntake(id).catch(() => {});
      return { ok: false, error: e.message || '断开连接过程异常，已保留原绑定' };
    }
  });

  handle('connections.toggleEnabled', async (payload = {}) => {
    const res = setAgentConnectionEnabled(homeCtx.homeDir, payload.id, Boolean(payload.enabled), {
      draft: Boolean(payload.draft),
      expectedMtimeMs: payload.expectedMtimeMs,
    });
    return syncAfterConfigWrite(res);
  });

  handle('connections.delete', async (payload = {}) => {
    const id = String(payload.id || '').trim();
    const res = deleteAgentConnection(homeCtx.homeDir, id, {
      expectedMtimeMs: payload.expectedMtimeMs,
    });
    if (!res.ok) return res;
    let clearedSessions = 0;
    if (id) {
      if (supervisor.status === 'running') {
        const resetRes = await supervisor.resetSession({ agentId: id }).catch(() => ({ removedCount: 0 }));
        clearedSessions = resetRes?.removedCount || 0;
      } else {
        const diskReset = clearAgentSessionsOnDisk(homeCtx.homeDir, id);
        clearedSessions = diskReset.removedCount || 0;
      }
    }
    const syncRes = await syncAfterConfigWrite(res);
    if (syncRes.ok && syncRes.result) {
      syncRes.result = { ...syncRes.result, clearedSessions };
    }
    return syncRes;
  });

  handle('groups.upsert', async (payload = {}) => {
    const res = upsertGroupConfig(homeCtx.homeDir, payload.group || {}, {
      expectedMtimeMs: payload.expectedMtimeMs,
      reason: payload.reason || 'group-upsert',
    });
    return syncAfterConfigWrite(res);
  });

  handle('groups.delete', async (payload = {}) => {
    const res = deleteGroupConfig(homeCtx.homeDir, payload.key, {
      expectedMtimeMs: payload.expectedMtimeMs,
    });
    return syncAfterConfigWrite(res);
  });

  handle('projects.upsert', async (payload = {}) => {
    const res = upsertProjectConfig(homeCtx.homeDir, payload.project || {}, {
      expectedMtimeMs: payload.expectedMtimeMs,
      reason: payload.reason || 'project-upsert',
    });
    return syncAfterConfigWrite(res);
  });

  handle('projects.delete', async (payload = {}) => {
    const res = deleteProjectConfig(homeCtx.homeDir, payload.key, {
      expectedMtimeMs: payload.expectedMtimeMs,
    });
    return syncAfterConfigWrite(res);
  });

  // 缺陷巡检任务实时管理（在线走核心扩展实时生效，离线兼容读写磁盘排期）
  handle('patrol.list', async () => listPatrolSchedules(homeCtx.homeDir, supervisor));
  handle('patrol.upsert', async (payload = {}) => upsertPatrolSchedule(homeCtx.homeDir, supervisor, payload));
  handle('patrol.toggle', async (payload = {}) => togglePatrolSchedule(homeCtx.homeDir, supervisor, payload));
  handle('patrol.runNow', async (payload = {}) => runPatrolNow(homeCtx.homeDir, supervisor, payload));
  handle('patrol.delete', async (payload = {}) => deletePatrolSchedule(homeCtx.homeDir, supervisor, payload));

  handle('system.pickDirectory', async (payload = {}) => {
    const win = windowManager.getWindow();
    const requestedDefault = typeof payload.defaultPath === 'string' && !isUncPath(payload.defaultPath) && fs.existsSync(payload.defaultPath)
      ? payload.defaultPath
      : (isPackagedRuntime() ? os.homedir() : homeCtx.repoRoot);
    const res = await dialog.showOpenDialog(win || undefined, {
      title: String(payload.title || '选择目录'),
      defaultPath: requestedDefault,
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths.length) {
      return { canceled: true, path: '' };
    }
    return { canceled: false, path: res.filePaths[0] };
  });

  handle('system.openKnownPath', async (payload = {}) => {
    const key = String(payload.key || '').trim();
    const paths = buildHomePaths(homeCtx.homeDir);
    const allowed = {
      home: paths.homeDir,
      config: paths.configDir,
      data: paths.dataDir,
      logs: paths.logDir,
      backups: paths.backupsDir,
      mcp: paths.mcpDir,
    };
    const targetPath = allowed[key];
    if (!targetPath) {
      return { ok: false, error: `不允许打开未知路径标识：${key}` };
    }
    ensureHomeLayout(homeCtx.homeDir);
    const errMsg = await shell.openPath(targetPath);
    return { ok: !errMsg, path: targetPath, error: errMsg || null };
  });

  handle('window.setOverlayDimmed', async (payload = {}) => {
    if (typeof windowManager?.setOverlayDimmed === 'function') {
      windowManager.setOverlayDimmed(Boolean(payload?.dimmed));
    }
    return { ok: true };
  });

  // 应用自动更新（GitHub Releases）
  handle('updater.getState', async () => (updater ? updater.getState() : null));
  handle('updater.check', async (payload = {}) => {
    if (!updater) return { ok: false, error: '当前运行环境不支持检查更新' };
    return updater.checkForUpdates({ manual: payload?.manual !== false });
  });
  handle('updater.download', async () => {
    if (!updater) return { ok: false, error: '当前运行环境不支持下载更新' };
    return updater.downloadUpdate();
  });
  handle('updater.cancelDownload', async () => {
    if (!updater) return { ok: false };
    return updater.cancelDownload();
  });
  handle('updater.install', async () => {
    if (!updater) return { ok: false, error: '当前运行环境不支持安装更新' };
    return updater.installUpdate();
  });
  handle('updater.ignoreVersion', async (payload = {}) => {
    if (!updater) return { ok: false };
    return payload?.clear
      ? updater.clearIgnoredVersion()
      : updater.ignoreVersion(payload?.version || '');
  });
  handle('updater.openReleasePage', async () => {
    const url = updater?.getState?.()?.releaseUrl || '';
    if (!isAllowedGithubUrl(url)) {
      return { ok: false, error: '无效的发布页地址' };
    }
    await shell.openExternal(url);
    return { ok: true, url };
  });
  handle('updater.openChangelog', async () => {
    const url = updater?.getState?.()?.changelogUrl || '';
    if (!isAllowedGithubUrl(url)) {
      return { ok: false, error: '无效的更新日志地址' };
    }
    await shell.openExternal(url);
    return { ok: true, url };
  });

  handle('app.quitSafely', async () => {
    if (typeof onQuitSafely === 'function') {
      void onQuitSafely();
    }
    return { ok: true };
  });
}

module.exports = { createIpcHandlers };
