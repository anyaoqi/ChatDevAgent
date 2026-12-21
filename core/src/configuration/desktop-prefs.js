const fs = require('node:fs');
const path = require('node:path');
const { safeAtomicWriteFile } = require('../utils');
const { resolveActiveConfigPaths } = require('./paths');

const DEFAULT_DESKTOP_PREFS = Object.freeze({
  version: 1,
  theme: 'light',
  launchAtLogin: false,
  closeBehavior: 'tray', // 'tray' | 'quit'
  destroyWindowOnHide: false,
  autoStartCore: true,
  windowBounds: null,
  lastLegacySourceDir: '',
  onboardingDismissed: false,
  autoCheckUpdates: true,
  ignoredUpdateVersion: '',
  verifiedPlatforms: {},
  lastAppVersion: '',
  previousAppVersion: '',
  lastUpgradeBackupId: '',
  lastUpgradeAt: '',
});

function sanitizeDesktopPrefs(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const closeBehavior = input.closeBehavior === 'quit' ? 'quit' : 'tray';
  let windowBounds = null;
  if (input.windowBounds && typeof input.windowBounds === 'object') {
    const { x, y, width, height } = input.windowBounds;
    if (Number.isFinite(width) && Number.isFinite(height) && width >= 640 && height >= 480) {
      windowBounds = {
        ...(Number.isFinite(x) ? { x: Math.round(x) } : {}),
        ...(Number.isFinite(y) ? { y: Math.round(y) } : {}),
        width: Math.round(width),
        height: Math.round(height),
      };
    }
  }
  const verifiedPlatforms = {};
  if (input.verifiedPlatforms && typeof input.verifiedPlatforms === 'object' && !Array.isArray(input.verifiedPlatforms)) {
    for (const [k, v] of Object.entries(input.verifiedPlatforms)) {
      if (!v || typeof v !== 'object') continue;
      verifiedPlatforms[String(k)] = {
        verified: Boolean(v.verified),
        verifiedAt: typeof v.verifiedAt === 'string' ? v.verifiedAt : '',
        note: typeof v.note === 'string' ? v.note.slice(0, 120) : '',
      };
    }
  }
  return {
    version: 1,
    theme: input.theme === 'dark' || input.theme === 'system' ? input.theme : 'light',
    launchAtLogin: Boolean(input.launchAtLogin),
    closeBehavior,
    destroyWindowOnHide: Boolean(input.destroyWindowOnHide),
    autoStartCore: input.autoStartCore !== false,
    windowBounds,
    lastLegacySourceDir: typeof input.lastLegacySourceDir === 'string' ? input.lastLegacySourceDir.trim() : '',
    onboardingDismissed: Boolean(input.onboardingDismissed),
    autoCheckUpdates: input.autoCheckUpdates !== false,
    ignoredUpdateVersion: typeof input.ignoredUpdateVersion === 'string' ? input.ignoredUpdateVersion.trim().slice(0, 64) : '',
    verifiedPlatforms,
    lastAppVersion: typeof input.lastAppVersion === 'string' ? input.lastAppVersion.trim() : '',
    previousAppVersion: typeof input.previousAppVersion === 'string' ? input.previousAppVersion.trim() : '',
    lastUpgradeBackupId: typeof input.lastUpgradeBackupId === 'string' ? input.lastUpgradeBackupId.trim() : '',
    lastUpgradeAt: typeof input.lastUpgradeAt === 'string' ? input.lastUpgradeAt.trim() : '',
  };
}

function readDesktopPrefs(homeDir) {
  const { active } = resolveActiveConfigPaths(homeDir);
  const desktopPrefsFile = active.desktopPrefsFile;
  if (!fs.existsSync(desktopPrefsFile)) {
    return { ...DEFAULT_DESKTOP_PREFS };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(desktopPrefsFile, 'utf8'));
    return sanitizeDesktopPrefs(parsed);
  } catch {
    return { ...DEFAULT_DESKTOP_PREFS };
  }
}

function writeDesktopPrefs(homeDir, patch = {}) {
  const { active } = resolveActiveConfigPaths(homeDir);
  const desktopPrefsFile = active.desktopPrefsFile;
  const current = readDesktopPrefs(homeDir);
  const next = sanitizeDesktopPrefs({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  safeAtomicWriteFile(desktopPrefsFile, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * 版本覆盖升级保护（§9.2 / A13）：
 * 当检测到已有配置目录且当前应用版本与上次记录版本不同时，启动核心前自动创建完整配置备份。
 * 保持空目录零写入约束：若目标目录尚未初始化任何配置与偏好文件，不主动落盘。
 */
function ensureUpgradeBackup(homeDir, currentVersion) {
  const curVer = String(currentVersion || '').trim();
  if (!curVer) return { ok: true, backedUp: false, reason: 'no_version' };

  const activePaths = resolveActiveConfigPaths(homeDir);
  const hasAnyFile = activePaths.layout !== 'empty' || fs.existsSync(activePaths.active.desktopPrefsFile);
  if (!hasAnyFile) {
    return { ok: true, backedUp: false, reason: 'empty_home' };
  }

  const prefs = readDesktopPrefs(homeDir);
  if (prefs.lastAppVersion === curVer) {
    return { ok: true, backedUp: false, reason: 'same_version', version: curVer };
  }

  const { createManualBackup } = require('./writer');
  const prevVer = prefs.lastAppVersion || 'baseline';
  const reason = `auto-upgrade:${prevVer}->${curVer}`;
  const backupRes = createManualBackup(homeDir, reason);
  const nextPrefs = writeDesktopPrefs(homeDir, {
    previousAppVersion: prefs.lastAppVersion || '',
    lastAppVersion: curVer,
    lastUpgradeBackupId: backupRes?.ok && backupRes.backup ? backupRes.backup.id : prefs.lastUpgradeBackupId,
    lastUpgradeAt: new Date().toISOString(),
  });

  return {
    ok: true,
    backedUp: Boolean(backupRes?.ok),
    backup: backupRes?.ok ? backupRes.backup : null,
    fromVersion: prevVer,
    toVersion: curVer,
    prefs: nextPrefs,
  };
}

module.exports = {
  DEFAULT_DESKTOP_PREFS,
  sanitizeDesktopPrefs,
  readDesktopPrefs,
  writeDesktopPrefs,
  ensureUpgradeBackup,
};
