const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.off(channel, listener);
}

contextBridge.exposeInMainWorld('chatDevDesktop', Object.freeze({
  getBootstrap: () => ipcRenderer.invoke('app.getBootstrap'),
  readConfig: () => ipcRenderer.invoke('config.read'),
  previewEnvUpdate: (payload) => ipcRenderer.invoke('config.previewEnvUpdate', payload),
  updateEnv: (payload) => ipcRenderer.invoke('config.updateEnv', payload),
  listBackups: () => ipcRenderer.invoke('config.listBackups'),
  rollbackBackup: (backupId) => ipcRenderer.invoke('config.rollbackBackup', { backupId }),
  createBackup: (reason) => ipcRenderer.invoke('config.createBackup', { reason }),
  pruneBackups: (keepCount) => ipcRenderer.invoke('config.pruneBackups', { keepCount }),
  previewLegacy: (sourceDir) => ipcRenderer.invoke('config.previewLegacy', { sourceDir }),
  importLegacy: (opts) => ipcRenderer.invoke('config.importLegacy', opts || {}),
  previewLayoutMigration: () => ipcRenderer.invoke('config.previewLayoutMigration'),
  applyLayoutMigration: (opts) => ipcRenderer.invoke('config.applyLayoutMigration', opts || {}),
  exportTemplatePreview: (opts) => ipcRenderer.invoke('template.exportPreview', opts || {}),
  exportTemplateFile: (opts) => ipcRenderer.invoke('template.exportFile', opts || {}),
  pickAndPreviewTemplate: () => ipcRenderer.invoke('template.pickAndPreview'),
  previewTemplateImport: (payload) => ipcRenderer.invoke('template.previewImport', payload || {}),
  applyTemplateImport: (payload) => ipcRenderer.invoke('template.applyImport', payload || {}),
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics.exportBundle'),

  getDesktopPrefs: () => ipcRenderer.invoke('desktop.getPrefs'),
  updateDesktopPrefs: (patch) => ipcRenderer.invoke('desktop.updatePrefs', patch),

  getRuntimeState: () => ipcRenderer.invoke('runtime.getState'),
  refreshSnapshot: () => ipcRenderer.invoke('runtime.refreshSnapshot'),
  startCore: () => ipcRenderer.invoke('runtime.start'),
  stopCore: (opts) => ipcRenderer.invoke('runtime.stop', opts || {}),
  restartCore: (opts) => ipcRenderer.invoke('runtime.restart', opts || {}),
  drainCore: (opts) => ipcRenderer.invoke('runtime.drain', opts || {}),
  pauseIntake: (agentId) => ipcRenderer.invoke('runtime.pauseIntake', { agentId: agentId || '' }),
  resumeIntake: (agentId) => ipcRenderer.invoke('runtime.resumeIntake', { agentId: agentId || '' }),
  inspectPort: () => ipcRenderer.invoke('runtime.inspectPort'),
  setVerifyProbe: (opts) => ipcRenderer.invoke('runtime.setVerifyProbe', opts || {}),
  inspectConnectionTestLogs: (opts) => ipcRenderer.invoke('runtime.inspectConnectionTestLogs', opts || {}),
  getLiveGroups: () => ipcRenderer.invoke('runtime.getLiveGroups'),
  gcWorktreesPreview: (repo) => ipcRenderer.invoke('runtime.gcWorktreesPreview', { repo: repo || '' }),
  gcWorktreesApply: (opts) => ipcRenderer.invoke('runtime.gcWorktreesApply', opts || {}),
  releaseLock: (opts) => ipcRenderer.invoke('runtime.releaseLock', opts || {}),
  resetSession: (opts) => ipcRenderer.invoke('runtime.resetSession', opts || {}),
  sendTestMessage: (opts) => ipcRenderer.invoke('runtime.sendTestMessage', opts || {}),

  discoverTools: () => ipcRenderer.invoke('tools.discoverAll'),
  inspectGitRepo: (dirPath) => ipcRenderer.invoke('tools.inspectGitRepo', { dirPath }),
  testOaAuth: (overrides) => ipcRenderer.invoke('oa.testAuth', overrides || {}),
  testAdev: () => ipcRenderer.invoke('tracker.testAdev'),

  inspectChannels: () => ipcRenderer.invoke('channels.inspect'),
  installChannelSdk: (channelId) => ipcRenderer.invoke('channels.installSdk', { channelId }),
  testChannelAuth: (payload) => ipcRenderer.invoke('channels.testAuth', payload || {}),
  setChannelVerified: (payload) => ipcRenderer.invoke('channels.setVerified', payload || {}),
  wechatRequestQr: () => ipcRenderer.invoke('channels.wechatRequestQr'),
  wechatPollQr: (qrcode) => ipcRenderer.invoke('channels.wechatPollQr', { qrcode }),

  previewSkillsSync: (opts) => ipcRenderer.invoke('assets.previewSkills', opts || {}),
  syncSkills: (opts) => ipcRenderer.invoke('assets.syncSkills', opts || {}),
  getMcpAsset: (opts) => ipcRenderer.invoke('assets.getMcp', opts || {}),
  testMcpHealth: () => ipcRenderer.invoke('assets.testMcpHealth'),
  listSoulPrompts: () => ipcRenderer.invoke('assets.listSouls'),
  rebuildSoulPrompts: () => ipcRenderer.invoke('assets.rebuildSouls'),

  copyOaSecret: (id) => ipcRenderer.invoke('oa.copySecret', { id }),
  upsertConnection: (payload) => ipcRenderer.invoke('connections.upsert', payload || {}),
  rebindConnection: (payload) => ipcRenderer.invoke('connections.rebind', payload || {}),
  toggleConnectionEnabled: (payload) => ipcRenderer.invoke('connections.toggleEnabled', payload || {}),
  deleteConnection: (payload) => ipcRenderer.invoke('connections.delete', payload || {}),
  upsertGroup: (payload) => ipcRenderer.invoke('groups.upsert', payload || {}),
  deleteGroup: (payload) => ipcRenderer.invoke('groups.delete', payload || {}),
  upsertProject: (payload) => ipcRenderer.invoke('projects.upsert', payload || {}),
  deleteProject: (payload) => ipcRenderer.invoke('projects.delete', payload || {}),

  pickDirectory: (opts) => ipcRenderer.invoke('system.pickDirectory', opts || {}),
  openKnownPath: (key) => ipcRenderer.invoke('system.openKnownPath', { key }),
  setOverlayDimmed: (dimmed) => ipcRenderer.invoke('window.setOverlayDimmed', { dimmed: Boolean(dimmed) }),
  quitSafely: () => ipcRenderer.invoke('app.quitSafely'),

  onRuntimeState: (cb) => subscribe('desktop:runtimeState', cb),
  onVerifyCapture: (cb) => subscribe('desktop:verifyCapture', cb),
  onNavigate: (cb) => subscribe('desktop:navigate', cb),
  onPrefsChanged: (cb) => subscribe('desktop:prefsChanged', cb),
}));
