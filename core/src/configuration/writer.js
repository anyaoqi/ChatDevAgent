const fs = require('node:fs');
const path = require('node:path');
const { safeAtomicWriteFile } = require('../utils');
const { buildHomePaths, resolveActiveConfigPaths, ensureHomeLayout } = require('./paths');
const {
  isSecretConfigKey,
  applyEnvUpdatesToAppConfig,
} = require('./schema');
const { loadEffectiveEnvMap } = require('./loader');

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

function formatBackupStamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    '-',
    pad(date.getMilliseconds(), 3),
  ].join('');
}

function formatEnvValue(val) {
  const s = String(val ?? '');
  if (s === '') return '';
  if (/[\r\n]/.test(s)) {
    throw new Error('环境变量值不允许包含换行符');
  }
  if (/^\s|\s$|\s#|["']/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function applyEnvPatchToText(rawText, updates = {}) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawText ? rawText.split(/\r?\n/) : [];
  const pending = new Map();

  for (const [k, v] of Object.entries(updates)) {
    if (!VALID_ENV_KEY_RE.test(k)) {
      throw new Error(`非法配置键名：${k}`);
    }
    if (v === undefined) continue;
    pending.set(k, v);
  }

  const outLines = [];
  const handled = new Set();

  for (const line of lines) {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/.exec(line);
    if (!m || !pending.has(m[2])) {
      outLines.push(line);
      continue;
    }
    const [, prefix, key, sep] = m;
    const nextVal = pending.get(key);
    handled.add(key);
    if (nextVal === null) {
      // 删除该键
      continue;
    }
    outLines.push(`${prefix}${key}${sep}${formatEnvValue(nextVal)}`);
  }

  for (const [key, nextVal] of pending.entries()) {
    if (handled.has(key) || nextVal === null) continue;
    outLines.push(`${key}=${formatEnvValue(nextVal)}`);
  }

  const body = outLines.join(eol).replace(/(\r?\n)+$/, '');
  return body ? `${body}${eol}` : '';
}

function createBackupSnapshot(homeDir, filesToBackup, reason = 'manual-save', { createdFiles = [] } = {}) {
  const paths = ensureHomeLayout(homeDir);
  const seen = new Set();
  const existing = [];
  for (const f of (filesToBackup || [])) {
    if (!f) continue;
    const abs = path.resolve(f);
    if (seen.has(abs)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      seen.add(abs);
      existing.push(abs);
    }
  }
  const cleanCreated = Array.isArray(createdFiles)
    ? createdFiles.map((s) => String(s || '').replace(/\\/g, '/').replace(/^\/+/, '')).filter(Boolean)
    : [];
  if (!existing.length && !cleanCreated.length) return null;

  const backupId = `${formatBackupStamp()}-${Math.random().toString(36).slice(2, 6)}`;
  const backupDir = path.join(paths.backupsDir, backupId);
  fs.mkdirSync(backupDir, { recursive: true });

  const manifestFiles = [];
  for (const filePath of existing) {
    const fileName = path.basename(filePath);
    let relativePath = path.relative(paths.homeDir, filePath).replace(/\\/g, '/');
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      relativePath = fileName;
    }
    const dstBackup = path.join(backupDir, relativePath);
    fs.mkdirSync(path.dirname(dstBackup), { recursive: true });
    fs.copyFileSync(filePath, dstBackup);
    manifestFiles.push({ fileName, relativePath, originalPath: filePath });
  }
  const manifest = {
    id: backupId,
    createdAt: new Date().toISOString(),
    reason,
    files: manifestFiles,
    ...(cleanCreated.length ? { createdFiles: cleanCreated } : {}),
  };
  safeAtomicWriteFile(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  // 自动裁剪超出 50 份的陈旧自动备份，防止长期运行后磁盘无限膨胀
  try {
    const entries = fs.readdirSync(paths.backupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const staleId of entries.slice(50)) {
      fs.rmSync(path.join(paths.backupsDir, staleId), { recursive: true, force: true });
    }
  } catch { /* ignore */ }
  return manifest;
}

function atomicWriteFile(filePath, content) {
  safeAtomicWriteFile(filePath, content);
}

function checkMtimeConflict(filePath, expectedMtimeMs) {
  if (expectedMtimeMs === undefined || expectedMtimeMs === null) return null;
  const exists = fs.existsSync(filePath);
  if (!exists) {
    if (expectedMtimeMs > 0) {
      return {
        code: 'MTIME_CONFLICT',
        message: `${path.basename(filePath)} 已被外部删除，请先重新加载后再保存。`,
        currentMtimeMs: null,
      };
    }
    return null;
  }
  const currentMtimeMs = fs.statSync(filePath).mtimeMs;
  if (Math.abs(currentMtimeMs - Number(expectedMtimeMs)) > 1) {
    return {
      code: 'MTIME_CONFLICT',
      message: `${path.basename(filePath)} 在编辑期间已被外部修改，请先重载以免静默覆盖。`,
      currentMtimeMs,
    };
  }
  return null;
}

function normalizePublicBaseUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

function validateEnvUpdates(updates = {}) {
  const errors = [];
  if (Object.prototype.hasOwnProperty.call(updates, 'PORT') && updates.PORT !== null) {
    const p = Number(String(updates.PORT).trim());
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      errors.push('PORT 必须为 1~65535 之间的整数');
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'MAX_PARALLEL') && updates.MAX_PARALLEL !== null) {
    const n = Number(String(updates.MAX_PARALLEL).trim());
    if (!Number.isInteger(n) || n < 1 || n > 64) {
      errors.push('MAX_PARALLEL 必须为 1~64 之间的整数');
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'AGENT_MAX_CONCURRENT') && updates.AGENT_MAX_CONCURRENT !== null) {
    const n = Number(String(updates.AGENT_MAX_CONCURRENT).trim());
    if (!Number.isInteger(n) || n < 1 || n > 32) {
      errors.push('AGENT_MAX_CONCURRENT 必须为 1~32 之间的整数');
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'PRODUCT_REPLY_MAX_CHARS') && updates.PRODUCT_REPLY_MAX_CHARS !== null) {
    const s = String(updates.PRODUCT_REPLY_MAX_CHARS).trim();
    const n = Number(s);
    if (!s || !Number.isInteger(n) || (n !== 0 && (n < 50 || n > 2000))) {
      errors.push('PRODUCT_REPLY_MAX_CHARS 必须为 0 或 50~2000 之间的整数');
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'PATROL_DEFAULT_INTERVAL_MIN') && updates.PATROL_DEFAULT_INTERVAL_MIN !== null) {
    const s = String(updates.PATROL_DEFAULT_INTERVAL_MIN).trim();
    const n = Number(s);
    if (!s || !Number.isInteger(n) || n < 3 || n > 180) {
      errors.push('PATROL_DEFAULT_INTERVAL_MIN 必须为 3~180 之间的整数');
    }
  }
  for (const timeKey of ['PATROL_WORK_START', 'PATROL_WORK_END']) {
    if (Object.prototype.hasOwnProperty.call(updates, timeKey) && updates[timeKey] !== null) {
      const s = String(updates[timeKey]).trim();
      if (s && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) {
        errors.push(`${timeKey} 必须为 HH:MM 格式（如 09:30）`);
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'PUBLIC_BASE_URL') && updates.PUBLIC_BASE_URL !== null) {
    const raw = normalizePublicBaseUrl(updates.PUBLIC_BASE_URL);
    if (raw) {
      let valid = false;
      if (!/\s/.test(raw)) {
        try {
          const u = new URL(raw);
          valid = (u.protocol === 'http:' || u.protocol === 'https:')
            && Boolean(u.hostname)
            && !u.search
            && !u.hash;
        } catch {
          valid = false;
        }
      }
      if (!valid) {
        errors.push('PUBLIC_BASE_URL 必须是有效的 http:// 或 https:// 基础地址（不含查询参数或锚点）');
      }
    }
  }
  for (const [k, v] of Object.entries(updates)) {
    if (!VALID_ENV_KEY_RE.test(k)) errors.push(`非法配置键名：${k}`);
    if (v !== null && v !== undefined && /[\r\n]/.test(String(v))) {
      errors.push(`配置键 ${k} 的值不能包含换行符`);
    }
  }
  return errors;
}

const ALLOWED_BACKUP_RELATIVE_PATHS = new Set([
  'config/app.json',
  'config/agents.json',
  'config/groups.json',
  'config/secrets.env',
  'config/local.env',
  'config/desktop.json',
  '.env',
  '.env.local',
  'agents.json',
  'groups.json',
  'desktop.json',
  'data/agent-sessions.json',
  'data/agent-group-history.json',
  'data/group-tokens.json',
  'data/oa-runtime-meta.json',
  'data/tasks.json',
  'data/mira-watches.json',
  'data/product-requirements.json',
]);

function resolveMtimeKeyForFile(filePath, paths) {
  const abs = path.resolve(filePath);
  if (abs === path.resolve(paths.appConfigFile)) return 'app';
  if (abs === path.resolve(paths.secretsFile) || abs === path.resolve(paths.legacy.envFile)) return 'secrets';
  if (abs === path.resolve(paths.localEnvFile) || abs === path.resolve(paths.legacy.envLocalFile)) return 'local';
  return null;
}

/**
 * 统一更新应用设置与密钥：
 * - target='auto'（默认）：
 *   - 新版/空目录：非敏感配置自动写入 config/app.json，敏感密钥写入 config/secrets.env
 *   - 旧版根目录布局：就地写入 .env（保留注释与兼容）
 * - target='local' / '.env.local' / 'config/local.env'：写入当前布局的本机覆盖文件（config/local.env 或 .env.local）
 * - target='config/app.json'：仅写入非敏感字段到 config/app.json（拒绝写入敏感密钥）
 * - target='config/secrets.env'：直接写入 config/secrets.env
 */
function updateSettings(homeDir, {
  target = 'auto',
  updates = {},
  expectedMtimeMs,
  expectedMtimes = null,
  reason = 'settings-update',
} = {}) {
  const validTargets = new Set(['auto', 'local', '.env', '.env.local', 'config/app.json', 'app.json', 'config/secrets.env', 'secrets.env', 'config/local.env', 'local.env']);
  if (!validTargets.has(target)) {
    return { ok: false, code: 'INVALID_TARGET', error: `不支持的写入目标：${target}` };
  }

  const validationErrors = validateEnvUpdates(updates);
  if (validationErrors.length) {
    return { ok: false, code: 'VALIDATION_ERROR', error: validationErrors.join('；'), errors: validationErrors };
  }

  const normalizedUpdates = Object.prototype.hasOwnProperty.call(updates, 'PUBLIC_BASE_URL')
    && updates.PUBLIC_BASE_URL !== null
    && updates.PUBLIC_BASE_URL !== undefined
    ? { ...updates, PUBLIC_BASE_URL: normalizePublicBaseUrl(updates.PUBLIC_BASE_URL) }
    : { ...updates };

  const activePaths = resolveActiveConfigPaths(homeDir);
  const paths = ensureHomeLayout(homeDir);
  const writePlans = [];

  const isLocalTarget = target === 'local' || target === '.env.local' || target === 'config/local.env' || target === 'local.env';
  const isAppOnlyTarget = target === 'config/app.json' || target === 'app.json';
  const isSecretsOnlyTarget = target === 'config/secrets.env' || target === 'secrets.env';

  if (isLocalTarget) {
    const filePath = activePaths.layout === 'legacy-root' ? paths.legacy.envLocalFile : paths.localEnvFile;
    writePlans.push({ kind: 'env', filePath, updates: normalizedUpdates });
  } else if (isAppOnlyTarget) {
    const secretKeys = Object.keys(normalizedUpdates).filter((k) => isSecretConfigKey(k));
    if (secretKeys.length > 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        error: `敏感密钥（${secretKeys.join(', ')}）不允许写入 config/app.json，请写入 config/secrets.env。`,
      };
    }
    writePlans.push({ kind: 'app', filePath: paths.appConfigFile, updates: normalizedUpdates });
  } else if (isSecretsOnlyTarget) {
    writePlans.push({ kind: 'env', filePath: paths.secretsFile, updates: normalizedUpdates });
  } else if (activePaths.layout === 'legacy-root') {
    // 旧版根目录布局保持就地更新 .env，避免在用户显式迁移前产生混合配置
    writePlans.push({ kind: 'env', filePath: paths.legacy.envFile, updates: normalizedUpdates });
  } else {
    const appUpdates = {};
    const secretUpdates = {};
    for (const [k, v] of Object.entries(normalizedUpdates)) {
      if (v === undefined) continue;
      if (isSecretConfigKey(k)) secretUpdates[k] = v;
      else appUpdates[k] = v;
    }
    if (Object.keys(appUpdates).length > 0) {
      writePlans.push({ kind: 'app', filePath: paths.appConfigFile, updates: appUpdates });
    }
    if (Object.keys(secretUpdates).length > 0) {
      writePlans.push({ kind: 'env', filePath: paths.secretsFile, updates: secretUpdates });
    }
  }

  if (writePlans.length === 0) {
    return {
      ok: true,
      target,
      writtenFiles: [],
      changedKeys: [],
      backupId: null,
      mtimes: {
        app: fs.existsSync(paths.appConfigFile) ? fs.statSync(paths.appConfigFile).mtimeMs : null,
        secrets: fs.existsSync(activePaths.active.secretsFile) ? fs.statSync(activePaths.active.secretsFile).mtimeMs : null,
        local: fs.existsSync(activePaths.active.localEnvFile) ? fs.statSync(activePaths.active.localEnvFile).mtimeMs : null,
      },
    };
  }

  // 落盘前先全量校验所有目标文件的 mtime 冲突与 JSON 语法
  const prepared = [];
  for (const plan of writePlans) {
    const mtimeKey = resolveMtimeKeyForFile(plan.filePath, paths);
    const expected = expectedMtimes && mtimeKey && Object.prototype.hasOwnProperty.call(expectedMtimes, mtimeKey)
      ? expectedMtimes[mtimeKey]
      : (writePlans.length === 1 ? expectedMtimeMs : undefined);
    const conflict = checkMtimeConflict(plan.filePath, expected);
    if (conflict) {
      return { ok: false, ...conflict, error: conflict.message };
    }

    if (plan.kind === 'app') {
      const loaded = readJsonObjectOrEmpty(plan.filePath, { version: 1 });
      if (!loaded.ok) {
        return { ok: false, code: 'INVALID_JSON', error: loaded.error };
      }
      const nextApp = applyEnvUpdatesToAppConfig(loaded.data, plan.updates);
      prepared.push({
        ...plan,
        existedBefore: loaded.existed,
        relativePath: path.relative(paths.homeDir, plan.filePath).replace(/\\/g, '/'),
        content: JSON.stringify(nextApp, null, 2) + '\n',
      });
    } else {
      const existedBefore = fs.existsSync(plan.filePath);
      const currentRaw = existedBefore ? fs.readFileSync(plan.filePath, 'utf8') : '';
      const nextRaw = applyEnvPatchToText(currentRaw, plan.updates);
      prepared.push({
        ...plan,
        existedBefore,
        relativePath: path.relative(paths.homeDir, plan.filePath).replace(/\\/g, '/'),
        content: nextRaw,
      });
    }
  }

  const createdFiles = prepared.filter((p) => !p.existedBefore).map((p) => p.relativePath);
  const backup = createBackupSnapshot(
    homeDir,
    prepared.map((p) => p.filePath),
    reason,
    { createdFiles },
  );

  const writtenFiles = [];
  try {
    for (const item of prepared) {
      atomicWriteFile(item.filePath, item.content);
      const st = fs.statSync(item.filePath);
      writtenFiles.push({
        filePath: item.filePath,
        relativePath: item.relativePath,
        mtimeMs: st.mtimeMs,
        changedKeys: Object.keys(item.updates),
      });
    }
  } catch (e) {
    if (backup && backup.id) {
      try {
        rollbackBackup(homeDir, backup.id);
      } catch {
        // 回退异常不覆盖原始写入报错
      }
    }
    return { ok: false, code: 'WRITE_FAILED', error: `保存配置失败：${e.message}` };
  }

  const latestActive = resolveActiveConfigPaths(homeDir);
  return {
    ok: true,
    target,
    filePath: writtenFiles[0]?.filePath,
    mtimeMs: writtenFiles[0]?.mtimeMs,
    writtenFiles,
    mtimes: {
      app: fs.existsSync(latestActive.active.appConfigFile) ? fs.statSync(latestActive.active.appConfigFile).mtimeMs : null,
      secrets: fs.existsSync(latestActive.active.secretsFile) ? fs.statSync(latestActive.active.secretsFile).mtimeMs : null,
      local: fs.existsSync(latestActive.active.localEnvFile) ? fs.statSync(latestActive.active.localEnvFile).mtimeMs : null,
    },
    backupId: backup ? backup.id : null,
    changedKeys: Object.keys(normalizedUpdates),
  };
}

/**
 * 兼容旧入口：委托给 updateSettings
 */
function updateEnvFile(homeDir, { target = '.env', updates = {}, expectedMtimeMs, expectedMtimes = null, reason = 'env-update' } = {}) {
  if (target !== '.env' && target !== '.env.local' && target !== 'auto' && target !== 'local') {
    return { ok: false, code: 'INVALID_TARGET', error: '只允许写入 .env 或 .env.local' };
  }
  return updateSettings(homeDir, { target, updates, expectedMtimeMs, expectedMtimes, reason });
}

function listBackups(homeDir) {
  const { backupsDir } = buildHomePaths(homeDir);
  if (!fs.existsSync(backupsDir)) return [];
  const entries = fs.readdirSync(backupsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const list = [];
  for (const entry of entries) {
    const manifestPath = path.join(backupsDir, entry.name, 'manifest.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      list.push(manifest);
    } catch {
      // 忽略损坏的备份目录
    }
  }
  list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return list;
}

function rollbackBackup(homeDir, backupId) {
  const cleanId = String(backupId || '').trim();
  if (!cleanId || /[\\/]|\.\./.test(cleanId)) {
    return { ok: false, code: 'INVALID_BACKUP_ID', error: '无效的备份编号' };
  }
  const paths = buildHomePaths(homeDir);
  const backupDir = path.join(paths.backupsDir, cleanId);
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, code: 'BACKUP_NOT_FOUND', error: `未找到备份：${cleanId}` };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const filesToRestore = [];
  const homeResolved = path.resolve(paths.homeDir);

  for (const f of manifest.files || []) {
    const rel = String(f.relativePath || f.fileName || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!ALLOWED_BACKUP_RELATIVE_PATHS.has(rel)) continue;

    // 优先按相对路径读取，同时向下兼容只存 fileName 的历史备份快照
    const srcRel = path.join(backupDir, rel);
    const srcFlat = f.fileName ? path.join(backupDir, f.fileName) : '';
    const src = fs.existsSync(srcRel) ? srcRel : (srcFlat && fs.existsSync(srcFlat) ? srcFlat : '');
    if (!src) continue;

    const dst = path.resolve(homeResolved, rel);
    if (!dst.startsWith(`${homeResolved}${path.sep}`)) continue;
    filesToRestore.push({ fileName: f.fileName || path.basename(rel), relativePath: rel, src, dst });
  }

  const createdToRemove = [];
  for (const relRaw of manifest.createdFiles || []) {
    const rel = String(relRaw || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!ALLOWED_BACKUP_RELATIVE_PATHS.has(rel)) continue;
    const dst = path.resolve(homeResolved, rel);
    if (!dst.startsWith(`${homeResolved}${path.sep}`)) continue;
    if (fs.existsSync(dst)) {
      createdToRemove.push({ relativePath: rel, dst });
    }
  }

  if (!filesToRestore.length && !createdToRemove.length) {
    return { ok: false, code: 'EMPTY_BACKUP', error: '该备份中没有可恢复的配置文件' };
  }

  // 回退前先对当前状态再打一份保护快照
  const safetyTargets = [...filesToRestore.map((f) => f.dst), ...createdToRemove.map((c) => c.dst)];
  const safetyBackup = createBackupSnapshot(
    homeDir,
    safetyTargets,
    `pre-rollback:${cleanId}`,
  );

  for (const item of filesToRestore) {
    const content = fs.readFileSync(item.src, 'utf8');
    atomicWriteFile(item.dst, content);
  }
  const restoredSet = new Set(filesToRestore.map((f) => path.resolve(f.dst)));
  for (const item of createdToRemove) {
    if (restoredSet.has(path.resolve(item.dst))) continue;
    try {
      fs.unlinkSync(item.dst);
    } catch {
      // 忽略已删除文件
    }
  }

  return {
    ok: true,
    restoredBackupId: cleanId,
    safetyBackupId: safetyBackup ? safetyBackup.id : null,
    restoredFiles: filesToRestore.map((f) => f.relativePath || f.fileName),
    removedFiles: createdToRemove.map((c) => c.relativePath),
  };
}

/**
 * 为当前数据目录下现存配置文件手动创建一份备份快照。
 */
function createManualBackup(homeDir, reason = 'manual-backup') {
  const activePaths = resolveActiveConfigPaths(homeDir);
  const candidates = [
    activePaths.appConfigFile,
    activePaths.secretsFile,
    activePaths.localEnvFile,
    activePaths.agentsFile,
    activePaths.groupsFile,
    activePaths.desktopPrefsFile,
    activePaths.legacy.envFile,
    activePaths.legacy.envLocalFile,
    activePaths.legacy.agentsFile,
    activePaths.legacy.groupsFile,
    activePaths.legacy.desktopPrefsFile,
  ];
  const files = candidates.filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!files.length) {
    return { ok: false, code: 'NO_CONFIG_FILES', error: '当前数据目录下尚无配置文件可备份。' };
  }
  const cleanReason = String(reason || 'manual-backup').trim() || 'manual-backup';
  const backup = createBackupSnapshot(homeDir, files, cleanReason);
  return {
    ok: true,
    backup,
    backups: listBackups(homeDir),
  };
}

/**
 * 清理旧备份目录，仅保留最新 keepCount 份。
 */
function pruneOldBackups(homeDir, keepCount = 10) {
  const parsed = Number(keepCount);
  const keep = Math.max(1, Math.min(100, Number.isInteger(parsed) ? parsed : 10));
  const paths = buildHomePaths(homeDir);
  const all = listBackups(homeDir);
  const toRemove = all.slice(keep);
  const baseDir = path.resolve(paths.backupsDir);
  let removedCount = 0;

  for (const item of toRemove) {
    const id = String(item?.id || '').trim();
    if (!id || /[\\/]|\.\./.test(id)) continue;
    const targetDir = path.resolve(baseDir, id);
    if (!targetDir.startsWith(`${baseDir}${path.sep}`)) continue;
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      removedCount++;
    }
  }

  return {
    ok: true,
    removedCount,
    keptCount: Math.min(all.length, keep),
    backups: listBackups(homeDir),
  };
}

function readJsonObjectOrEmpty(filePath, defaultObj) {
  if (!fs.existsSync(filePath)) return { ok: true, data: { ...defaultObj }, existed: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `${path.basename(filePath)} 根节点必须是 JSON 对象` };
    }
    return { ok: true, data: parsed, existed: true };
  } catch (e) {
    return { ok: false, error: `解析 ${path.basename(filePath)} 失败：${e.message}` };
  }
}

function normalizeWebhookPath(rawPath, channelId, agentId) {
  const clean = String(rawPath || '').trim() || `/webhook/${channelId}/${agentId}`;
  return clean.startsWith('/') ? clean : `/${clean}`;
}

/**
 * 从泛微 OA 后台提供的完整 Webhook 地址中自动提取机器人 Token（也兼容直接粘贴纯 Token）
 */
function extractWebhookToken(rawUrlOrToken) {
  const s = String(rawUrlOrToken || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return s;
  try {
    const u = new URL(s);
    for (const key of ['token', 'robotToken', 'robot_token', 'key', 'access_token', 'webhookToken']) {
      const v = u.searchParams.get(key);
      if (v && v.trim()) return v.trim();
    }
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs[segs.length - 1] || '';
    if (tail && tail.length >= 8 && !/^(send|sendmsg|webhook|callback)$/i.test(tail)) {
      return tail;
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 原子新增或更新 agents.json 中的单条固定绑定连接（保留未知字段、已有密钥、自动备份）
 */
function clearLearnedOaRobotIdentity(homeDir, agentId) {
  const cleanId = String(agentId || '').trim();
  if (!cleanId) return false;
  const metaFile = path.join(buildHomePaths(homeDir).dataDir, 'oa-runtime-meta.json');
  if (!fs.existsSync(metaFile)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return false;
    let changed = false;
    for (const envMeta of Object.values(raw)) {
      if (!envMeta || typeof envMeta !== 'object') continue;
      if (envMeta.robotUids && typeof envMeta.robotUids === 'object' && cleanId in envMeta.robotUids) {
        delete envMeta.robotUids[cleanId];
        changed = true;
      }
      if (envMeta.robotNames && typeof envMeta.robotNames === 'object' && cleanId in envMeta.robotNames) {
        delete envMeta.robotNames[cleanId];
        changed = true;
      }
    }
    if (changed) {
      atomicWriteFile(metaFile, JSON.stringify(raw, null, 2));
    }
    return changed;
  } catch {
    return false;
  }
}

function upsertAgentConnection(homeDir, input = {}, { expectedMtimeMs, reason = 'connection-upsert' } = {}) {
  const id = String(input.id || '').trim();
  if (!VALID_ID_RE.test(id)) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '连接 ID 仅允许字母、数字、短横线或下划线（1~48 字符）' };
  }
  const name = String(input.name || '').trim() || id;
  const draft = Boolean(input.draft);
  const enabled = draft ? false : input.enabled !== false;
  const platform = String(input.platform || 'weaver-oa').trim() || 'weaver-oa';

  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };

  const root = { ...loaded.data };
  const agents = root.agents && typeof root.agents === 'object' && !Array.isArray(root.agents)
    ? { ...root.agents }
    : {};
  const existing = agents[id] && typeof agents[id] === 'object' ? { ...agents[id] } : {};

  // 合并平台通道绑定，保留未修改密钥
  const existingChannels = existing.channels && typeof existing.channels === 'object' ? { ...existing.channels } : {};
  const prevChannelCfg = {
    ...(platform === 'weaver-oa' && existing.oa && typeof existing.oa === 'object' ? existing.oa : {}),
    ...(existingChannels[platform] && typeof existingChannels[platform] === 'object' ? existingChannels[platform] : {}),
  };

  const nextChannelCfg = { ...prevChannelCfg };
  if (input.uid !== undefined) {
    const uidStr = String(input.uid || '').trim();
    if (uidStr) nextChannelCfg.uid = uidStr;
    else delete nextChannelCfg.uid;
  }
  if (input.robotName !== undefined) {
    const rn = String(input.robotName || '').trim();
    if (rn) nextChannelCfg.name = rn;
    else delete nextChannelCfg.name;
  } else if (!nextChannelCfg.name) {
    nextChannelCfg.name = name;
  }

  if (platform === 'weaver-oa') {
    if (input.callbackIp && require('node:net').isIPv4(input.callbackIp)) {
      nextChannelCfg.callbackIp = input.callbackIp;
    }
    nextChannelCfg.webhookPath = normalizeWebhookPath(
      input.webhookPath !== undefined ? input.webhookPath : nextChannelCfg.webhookPath,
      platform,
      id,
    );
    if (typeof input.webhookUrl === 'string' && input.webhookUrl.trim()) {
      const rawUrl = input.webhookUrl.trim();
      if (/^https?:\/\//i.test(rawUrl)) {
        nextChannelCfg.webhookUrl = rawUrl;
      }
      const extracted = extractWebhookToken(rawUrl);
      if (extracted && !(typeof input.webhookToken === 'string' && input.webhookToken.trim())) {
        nextChannelCfg.webhookToken = extracted;
      }
    }
    if (input.security && typeof input.security === 'object') {
      const sec = input.security;
      nextChannelCfg.security = {
        keywordEnabled: Boolean(sec.keywordEnabled),
        keywords: Array.isArray(sec.keywords)
          ? sec.keywords.map((s) => String(s || '').trim().slice(0, 10)).filter(Boolean).slice(0, 10)
          : [],
        ipWhitelistEnabled: Boolean(sec.ipWhitelistEnabled),
        ipWhitelist: Array.isArray(sec.ipWhitelist)
          ? sec.ipWhitelist.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 10)
          : [],
        signEnabled: Boolean(sec.signEnabled),
      };
      if (!nextChannelCfg.security.signEnabled && !input.signSecret) {
        delete nextChannelCfg.signSecret;
      }
    }
  }

  const secretFields = [
    ['callbackSecret', 'clearCallbackSecret'],
    ['webhookToken', 'clearWebhookToken'],
    ['signSecret', 'clearSignSecret'],
  ];
  for (const [field, clearFlag] of secretFields) {
    if (input[clearFlag]) {
      delete nextChannelCfg[field];
    } else if (typeof input[field] === 'string' && input[field].trim()) {
      nextChannelCfg[field] = input[field].trim();
    }
  }

  // 泛微 OA 后台不直接展示数字机器人 UID；当用户修改了 Webhook 地址/Token 或安全设置（含签名密钥），
  // 或显式要求重新识别时，自动清空旧 UID 与本地学习缓存，使新机器人可在下次回调时无感自动识别并锁定。
  const normalizeOaSec = (sec, hasSignSecret) => ({
    keywordEnabled: Boolean(sec?.keywordEnabled),
    keywords: Array.isArray(sec?.keywords) ? sec.keywords.map((s) => String(s || '').trim()).filter(Boolean) : [],
    ipWhitelistEnabled: Boolean(sec?.ipWhitelistEnabled),
    ipWhitelist: Array.isArray(sec?.ipWhitelist) ? sec.ipWhitelist.map((s) => String(s || '').trim()).filter(Boolean) : [],
    signEnabled: sec ? Boolean(sec.signEnabled) : Boolean(hasSignSecret),
  });
  const prevSecJson = JSON.stringify(normalizeOaSec(prevChannelCfg.security, Boolean(prevChannelCfg.signSecret)));
  const nextSecJson = JSON.stringify(normalizeOaSec(nextChannelCfg.security, Boolean(nextChannelCfg.signSecret)));
  const prevUidStr = String(prevChannelCfg.uid || '').trim();
  const oaWebhookChanged = platform === 'weaver-oa' && (
    (Boolean(nextChannelCfg.webhookToken) && String(nextChannelCfg.webhookToken) !== String(prevChannelCfg.webhookToken || ''))
    || (Boolean(nextChannelCfg.webhookUrl) && String(nextChannelCfg.webhookUrl) !== String(prevChannelCfg.webhookUrl || ''))
  );
  const oaSecurityChanged = platform === 'weaver-oa' && (
    (Boolean(nextChannelCfg.signSecret) && String(nextChannelCfg.signSecret) !== String(prevChannelCfg.signSecret || ''))
    || (Boolean(input.security) && prevSecJson !== nextSecJson)
  );
  const explicitNewUid = input.uid !== undefined
    && String(input.uid || '').trim() !== ''
    && String(input.uid || '').trim() !== prevUidStr;
  const shouldResetOaIdentity = platform === 'weaver-oa'
    && !explicitNewUid
    && (Boolean(input.resetRobotIdentity) || oaWebhookChanged || oaSecurityChanged);
  if (shouldResetOaIdentity) {
    delete nextChannelCfg.uid;
    if (Array.isArray(existing.botIds) && prevUidStr) {
      const filteredBotIds = existing.botIds.map(String).filter((u) => u && u !== prevUidStr);
      if (filteredBotIds.length > 0) existing.botIds = filteredBotIds;
      else delete existing.botIds;
    }
  }

  // 校验同平台唯一 webhookPath 与唯一 UID；
  // 同时落实 §7.2 约束：非 OA 平台（dingtalk / feishu / wecom / wechat）首版仅接入一套账号，阻止第二条连接覆盖或冲突。
  // 当另一条连接属于不同本地助手工具且已停用（例如从 Mira 切换到 OpenBot 后自动失效的旧连接），允许为新工具新建独立连接。
  const singleInstancePlatforms = new Set(['dingtalk', 'feishu', 'wecom', 'wechat']);
  const incomingTool = String(input.localTool || existing.overrides?.agentBackend || existing.agentBackend || '').trim();
  for (const [otherId, otherRaw] of Object.entries(agents)) {
    if (otherId === id || !otherRaw || typeof otherRaw !== 'object') continue;
    const otherCh = otherRaw.channels?.[platform] || (platform === 'weaver-oa' ? otherRaw.oa : null);
    if (!otherCh || typeof otherCh !== 'object') continue;
    const otherTool = String(otherRaw.overrides?.agentBackend || otherRaw.agentBackend || '').trim();
    const isInactiveOtherTool = otherRaw.enabled === false && Boolean(incomingTool) && Boolean(otherTool) && otherTool !== incomingTool;
    if (singleInstancePlatforms.has(platform) && !isInactiveOtherTool) {
      return {
        ok: false,
        code: 'SINGLE_PLATFORM_INSTANCE_LIMIT',
        error: `平台「${platform}」首版仅支持接入一套账号，已存在连接「${otherRaw.name || otherId} (${otherId})」，请直接编辑该连接避免覆盖。`,
      };
    }
    if (nextChannelCfg.webhookPath && otherCh.webhookPath && String(otherCh.webhookPath).trim() === nextChannelCfg.webhookPath) {
      return {
        ok: false,
        code: 'DUPLICATE_WEBHOOK_PATH',
        error: `回调路径 ${nextChannelCfg.webhookPath} 已被连接「${otherId}」占用，请使用唯一路径。`,
      };
    }
    if (!isInactiveOtherTool && nextChannelCfg.uid && otherCh.uid && String(otherCh.uid).trim() === nextChannelCfg.uid) {
      return {
        ok: false,
        code: 'DUPLICATE_ROBOT_UID',
        error: `线上机器人 UID ${nextChannelCfg.uid} 已绑定到连接「${otherId}」，每个线上机器人只能固定绑定一个本地 Bot。`,
      };
    }
  }

  if (input.robotOnly) {
    if (platform !== 'weaver-oa' || !(existing.oa || existingChannels[platform])) {
      return { ok: false, error: '机器人不存在，请刷新后重试' };
    }
    const patch = {};
    for (const key of ['security','signSecret','webhookUrl','webhookToken']) {
      if (key in nextChannelCfg) patch[key] = nextChannelCfg[key];
    }
    const updated = { ...prevChannelCfg, ...patch };
    if (input.security && !input.security.signEnabled) delete updated.signSecret;
    if (shouldResetOaIdentity) delete updated.uid;
    if (input.robotName !== undefined) {
      const rn = String(input.robotName || '').trim();
      if (rn) {
        updated.name = rn;
        if (input.syncConnectionName === true) existing.name = rn;
      }
    }
    if (existingChannels[platform]) existing.channels = { ...existingChannels, [platform]: updated };
    else existing.oa = updated;
    agents[id] = existing;
    return writeAgentFile({ ...root, agents }, false, false);
  }

  // 本地工具与具体 Bot（固定绑定写入 overrides）
  const prevExisted = Boolean(agents[id] && typeof agents[id] === 'object');
  const prevOverrides = existing.overrides && typeof existing.overrides === 'object' ? { ...existing.overrides } : {};
  const prevTool = String(prevOverrides.agentBackend || existing.agentBackend || '').trim();
  const prevMiraMode = String(prevOverrides.miraMode || existing.miraMode || 'chat').trim();
  const prevBot = prevTool === 'mira'
    ? String(prevOverrides.miraAssistant || existing.miraAssistant || prevOverrides.miraChatRoom || existing.miraChatRoom || '').trim()
    : prevTool === 'openbot'
      ? String(prevOverrides.openbotAgent || existing.openbotAgent || '').trim()
      : prevTool === 'orca'
        ? String(prevOverrides.orcaBot || existing.orcaBot || prevOverrides.orcaAgentId || existing.orcaAgentId || '').trim()
        : String(prevOverrides.agentBot || existing.agentBot || '').trim();

  const tool = String(input.localTool || prevTool || '').trim();
  const botId = input.localBot !== undefined ? String(input.localBot || '').trim() : (tool === prevTool ? prevBot : '');
  const miraMode = String(input.miraMode || prevMiraMode || 'chat').trim();

  if (!draft && (!tool || !botId)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: '启用连接前必须明确选择本地智能体工具（如 Mira / OpenBot）和具体 Bot。',
    };
  }

  const nextOverrides = { ...prevOverrides };
  if (tool) nextOverrides.agentBackend = tool;

  if (tool !== 'mira') {
    delete nextOverrides.miraMode;
    delete nextOverrides.miraAssistant;
    delete nextOverrides.miraChatRoom;
    delete nextOverrides.miraChatAs;
  }
  if (tool !== 'openbot') delete nextOverrides.openbotAgent;
  if (tool !== 'orca') {
    delete nextOverrides.orcaBot;
    delete nextOverrides.orcaAgentId;
  }
  if (tool !== 'openmausbot') delete nextOverrides.agentBot;

  if (tool === 'mira') {
    nextOverrides.miraMode = miraMode === 'session' ? 'session' : 'chat';
    if (botId) nextOverrides.miraAssistant = botId;
    else if (input.localBot !== undefined) delete nextOverrides.miraAssistant;
    if (input.miraChatRoom !== undefined) {
      const room = String(input.miraChatRoom || '').trim();
      if (room) nextOverrides.miraChatRoom = room;
      else delete nextOverrides.miraChatRoom;
    }
    if (input.miraChatAs !== undefined) {
      const asUid = String(input.miraChatAs || '').trim();
      if (asUid) nextOverrides.miraChatAs = asUid;
      else delete nextOverrides.miraChatAs;
    }
  } else if (tool === 'openbot') {
    if (botId) nextOverrides.openbotAgent = botId;
    else if (input.localBot !== undefined) delete nextOverrides.openbotAgent;
  } else if (tool === 'orca') {
    if (botId) nextOverrides.orcaBot = botId;
    else if (input.localBot !== undefined) delete nextOverrides.orcaBot;
  } else if (tool === 'openmausbot') {
    if (botId) nextOverrides.agentBot = botId;
    else if (input.localBot !== undefined) delete nextOverrides.agentBot;
  }

  const effectiveMiraMode = tool === 'mira' ? (nextOverrides.miraMode || 'chat') : '';
  const prevEffectiveMiraMode = prevTool === 'mira' ? (prevMiraMode === 'session' ? 'session' : 'chat') : '';
  const localTargetChanged = prevExisted
    && Boolean(prevTool || prevBot)
    && (tool !== prevTool || botId !== prevBot || effectiveMiraMode !== prevEffectiveMiraMode);

  const nextAgent = {
    ...existing,
    name,
    enabled,
    ...(draft ? { draft: true } : {}),
    ...(input.sourceType ? { sourceType: String(input.sourceType).trim() } : {}),
    ...(input.role !== undefined ? { role: String(input.role || '').trim() } : {}),
    ...(input.customName !== undefined ? (input.customName ? { customName: true } : {}) : {}),
    channels: {
      ...existingChannels,
      [platform]: nextChannelCfg,
    },
    overrides: nextOverrides,
    context: {
      ...(existing.context && typeof existing.context === 'object' ? existing.context : {}),
      ...(input.contextRepos !== undefined ? { repos: Boolean(input.contextRepos) } : {}),
      ...(input.contextWorktree !== undefined ? { worktree: Boolean(input.contextWorktree) } : {}),
    },
    reply: {
      ...(existing.reply && typeof existing.reply === 'object' ? existing.reply : {}),
      ...(input.requirePublicTag !== undefined ? { requirePublicTag: Boolean(input.requirePublicTag) } : {}),
    },
  };
  if (input.customName === false) delete nextAgent.customName;
  for (const k of ['agentBackend', 'miraMode', 'miraAssistant', 'miraChatRoom', 'miraChatAs', 'openbotAgent', 'orcaBot', 'orcaAgentId', 'agentBot']) {
    delete nextAgent[k];
  }
  if (!draft) delete nextAgent.draft;
  if (platform === 'weaver-oa' && nextAgent.oa) {
    // 已迁移至规范 channels['weaver-oa']，移除旧 oa 镜像避免重复编辑不同步
    delete nextAgent.oa;
  }
  if (input.maxConcurrent !== undefined) {
    const mc = Number(input.maxConcurrent);
    if (Number.isInteger(mc) && mc >= 1 && mc <= 16) nextAgent.maxConcurrent = mc;
    else if (input.maxConcurrent === null || input.maxConcurrent === '') delete nextAgent.maxConcurrent;
  }
  if (Array.isArray(input.extensions)) {
    nextAgent.extensions = input.extensions.map((s) => String(s).trim()).filter(Boolean);
  }

  agents[id] = nextAgent;
  root.agents = agents;
  return writeAgentFile(root, localTargetChanged, platform === 'weaver-oa' && nextChannelCfg.webhookPath && !nextChannelCfg.webhookPath.startsWith('/webhook/weaver-oa/'));
  
  function writeAgentFile(root, localTargetChanged, requiresRestart) {
    const backup = createBackupSnapshot(homeDir, [filePath], reason);
    try {
      atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
      if (shouldResetOaIdentity) {
        clearLearnedOaRobotIdentity(homeDir, id);
      }
      const st = fs.statSync(filePath);
      return {
        ok: true,
        id,
        filePath,
        mtimeMs: st.mtimeMs,
        backupId: backup ? backup.id : null,
        localTargetChanged,
        uidResetForRelearn: shouldResetOaIdentity,
        requiresRestart: Boolean(requiresRestart),
      };
    } catch (e) {
      return { ok: false, code: 'WRITE_FAILED', error: `写入 agents.json 失败：${e.message}` };
    }
  }
}

function setAgentConnectionEnabled(homeDir, id, enabled, { draft = false, expectedMtimeMs } = {}) {
  const cleanId = String(id || '').trim();
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.agents || !loaded.data.agents[cleanId]) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到连接：${cleanId}` };
  }
  const root = { ...loaded.data, agents: { ...loaded.data.agents } };
  if (root.agents[cleanId].draft && (enabled || !draft)) {
    return { ok: false, code: 'DRAFT_CONNECTION', error: '请先完成草稿中的机器人与助手绑定。' };
  }
  if (enabled) {
    const targetRaw = root.agents[cleanId];
    const connTool = String(targetRaw?.overrides?.agentBackend || targetRaw?.agentBackend || '').trim();
    const { env: effectiveEnv } = loadEffectiveEnvMap(homeDir, { includeDefaults: true });
    const activeBackend = String(effectiveEnv.AGENT_BACKEND || '').trim();
    if (connTool && activeBackend && connTool !== activeBackend) {
      return {
        ok: false,
        code: 'BACKEND_MISMATCH',
        error: `该连接绑定的是「${connTool}」，与当前本地助手工具（${activeBackend}）不一致。请先编辑连接重新选择本地助手，或切回「${connTool}」后再启用。`,
      };
    }
  }
  const next = { ...root.agents[cleanId], enabled: Boolean(enabled) };
  if (!draft) delete next.draft;
  else next.draft = true;
  root.agents[cleanId] = next;

  const backup = createBackupSnapshot(homeDir, [filePath], `connection-${enabled ? 'enable' : 'disable'}:${cleanId}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  return { ok: true, id: cleanId, enabled: Boolean(enabled), backupId: backup ? backup.id : null };
}

/**
 * 切换全局本地助手工具（AGENT_BACKEND）时，自动停用所有不属于目标工具的已启用连接，
 * 避免跨工具残留启用状态；各连接原有配置保留，切回原工具后可直接重新启用。
 */
function disableConnectionsNotMatchingBackend(homeDir, targetBackend, { reason = 'switch-backend' } = {}) {
  const cleanTarget = String(targetBackend || '').trim();
  if (!cleanTarget) return { ok: true, disabledIds: [], backupId: null };
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  if (!fs.existsSync(filePath)) return { ok: true, disabledIds: [], backupId: null };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  const rawAgents = loaded.data.agents && typeof loaded.data.agents === 'object' ? loaded.data.agents : {};

  const nextAgents = { ...rawAgents };
  const disabledIds = [];
  for (const [id, raw] of Object.entries(rawAgents)) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.enabled === false) continue;
    const connTool = String(raw.overrides?.agentBackend || raw.agentBackend || '').trim();
    if (connTool && connTool !== cleanTarget) {
      nextAgents[id] = { ...raw, enabled: false };
      disabledIds.push(id);
    }
  }

  if (disabledIds.length === 0) {
    return { ok: true, disabledIds: [], backupId: null };
  }

  const backup = createBackupSnapshot(homeDir, [filePath], reason);
  atomicWriteFile(filePath, JSON.stringify({ ...loaded.data, agents: nextAgents }, null, 2) + '\n');
  return {
    ok: true,
    disabledIds,
    backupId: backup ? backup.id : null,
  };
}

function deleteAgentConnection(homeDir, id, { expectedMtimeMs } = {}) {
  const cleanId = String(id || '').trim();
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.agents || !loaded.data.agents[cleanId]) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到连接：${cleanId}` };
  }
  const root = { ...loaded.data, agents: { ...loaded.data.agents } };
  delete root.agents[cleanId];

  const backup = createBackupSnapshot(homeDir, [filePath], `connection-delete:${cleanId}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  return { ok: true, id: cleanId, backupId: backup ? backup.id : null };
}

/**
 * 原子新增或更新 groups.json 中的群配置（严格遵守 §5.2 权限空值语义，保留未知字段）
 */
function upsertGroupConfig(homeDir, input = {}, { expectedMtimeMs, reason = 'group-upsert' } = {}) {
  const channel = String(input.channel || 'weaver-oa').trim() || 'weaver-oa';
  const chatId = String(input.chatId || '').trim();
  if (!chatId) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '缺少群 ID（chatId）' };
  }
  const explicitKey = String(input.key || '').trim();
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.groupsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { projects: {}, groups: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };

  const root = {
    projects: {},
    groups: {},
    ...loaded.data,
  };
  root.groups = root.groups && typeof root.groups === 'object' ? { ...root.groups } : {};

  // 优先复用原有 key（兼容泛微纯 chatId 与 channel:chatId 两种键）
  const namespacedKey = `${channel}:${chatId}`;
  const groupKey = explicitKey
    || (Object.prototype.hasOwnProperty.call(root.groups, namespacedKey) ? namespacedKey
      : (channel === 'weaver-oa' && Object.prototype.hasOwnProperty.call(root.groups, chatId) ? chatId : namespacedKey));

  const existing = root.groups[groupKey] && typeof root.groups[groupKey] === 'object' ? { ...root.groups[groupKey] } : {};
  const nextGroup = { ...existing };

  if (input.name !== undefined) nextGroup.name = String(input.name || '').trim();
  if (input.note !== undefined) nextGroup.note = String(input.note || '').trim();
  if (Array.isArray(input.projects)) {
    nextGroup.projects = input.projects.map((p) => String(p).trim()).filter(Boolean);
    delete nextGroup.project;
  }
  if (Array.isArray(input.agents)) {
    nextGroup.agents = input.agents.map((a) => String(a).trim()).filter(Boolean);
  }
  // 空名单会继承全局权限，星号会放行所有人，均不能作为“指定成员”保存。
  const invalidMembers = (users) => !users.length || users.includes('*');
  if (input.directPermissionMode) {
    if (input.directPermissionMode === 'inherit') {
      delete nextGroup.allowedUsers;
    } else if (input.directPermissionMode === 'allow_all') {
      nextGroup.allowedUsers = ['*'];
    } else if (input.directPermissionMode === 'allowlist') {
      nextGroup.allowedUsers = Array.isArray(input.allowedUsers)
        ? input.allowedUsers.map((u) => String(u).trim()).filter(Boolean)
        : [];
      if (invalidMembers(nextGroup.allowedUsers)) {
        return { ok: false, code: 'VALIDATION_ERROR', error: '请添加至少一位指定成员，不能使用 *。' };
      }
    }
  }
  if (Array.isArray(input.delegates)) {
    // 严格落实 §5.2 空值语义：
    // - disabled: 写 enabled: false，绝不用空数组代替关闭
    // - inherit: 省略 allowedTriggerUsers（继承群直接白名单）
    // - allow_all: 写 allowedTriggerUsers: ['*']
    // - allowlist: 写 allowedTriggerUsers: [uid...]
    const normalizedDelegates = [];
    for (const raw of input.delegates) {
      if (!raw || typeof raw !== 'object') continue;
      const agentId = String(raw.agentId || '').trim();
      const people = (Array.isArray(raw.people) ? raw.people : [])
        .filter((p) => p && (String(p.name || '').trim() || String(p.uid || '').trim()))
        .map((p) => ({
          uid: String(p.uid || '').trim(),
          name: String(p.name || '').trim(),
          aliases: Array.isArray(p.aliases) ? p.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [],
        }));
      if (!people.length) continue;
      const mode = String(raw.permissionMode || (raw.enabled === false ? 'disabled' : 'inherit')).trim();
      const ruleObj = {
        agentId,
        enabled: mode !== 'disabled' && raw.enabled !== false,
        people,
      };
      if (mode === 'allow_all') {
        ruleObj.allowedTriggerUsers = ['*'];
      } else if (mode === 'allowlist') {
        ruleObj.allowedTriggerUsers = Array.isArray(raw.allowedTriggerUsers)
          ? raw.allowedTriggerUsers.map((u) => String(u || '').trim()).filter(Boolean)
          : [];
        if (invalidMembers(ruleObj.allowedTriggerUsers)) {
          return { ok: false, code: 'VALIDATION_ERROR', error: '代答规则需要至少一位指定成员，不能使用 *。' };
        }
      }
      // mode === 'inherit' 或 'disabled' 时不写 allowedTriggerUsers，避免空数组放行所有人
      normalizedDelegates.push(ruleObj);
    }
    if (normalizedDelegates.length) {
      nextGroup.delegates = normalizedDelegates;
    } else {
      delete nextGroup.delegates;
    }
    delete nextGroup.productAssistant;
  }

  root.groups[groupKey] = nextGroup;
  const backup = createBackupSnapshot(homeDir, [filePath], reason);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  const st = fs.statSync(filePath);
  return {
    ok: true,
    key: groupKey,
    filePath,
    mtimeMs: st.mtimeMs,
    backupId: backup ? backup.id : null,
  };
}

/**
 * 原子新增或更新 groups.json 中的业务项目与仓库路径
 */
function upsertProjectConfig(homeDir, input = {}, { expectedMtimeMs, reason = 'project-upsert' } = {}) {
  const key = String(input.key || '').trim();
  if (!VALID_ID_RE.test(key)) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '项目代号仅允许字母、数字、短横线或下划线（如 ORDERS / OORS）' };
  }
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.groupsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { projects: {}, groups: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };

  const root = {
    projects: {},
    groups: {},
    ...loaded.data,
  };
  root.projects = root.projects && typeof root.projects === 'object' ? { ...root.projects } : {};
  const existing = root.projects[key] && typeof root.projects[key] === 'object' ? { ...root.projects[key] } : {};

  const repos = Array.isArray(input.repos)
    ? input.repos
      .filter((r) => r && String(r.path || '').trim())
      .map((r) => ({
        role: String(r.role || '主仓库').trim() || '主仓库',
        path: String(r.path).trim(),
      }))
    : (existing.repos || []);

  root.projects[key] = {
    ...existing,
    name: String(input.name || existing.name || key).trim(),
    baseBranch: String(input.baseBranch || existing.baseBranch || 'master').trim() || 'master',
    testBranches: Array.isArray(input.testBranches)
      ? input.testBranches.map((b) => String(b).trim()).filter(Boolean)
      : (existing.testBranches || ['test', 'dev']),
    modules: Array.isArray(input.modules)
      ? input.modules.map((m) => String(m).trim()).filter(Boolean)
      : (existing.modules || []),
    repos,
  };

  const backup = createBackupSnapshot(homeDir, [filePath], reason);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  const st = fs.statSync(filePath);
  return {
    ok: true,
    key,
    filePath,
    mtimeMs: st.mtimeMs,
    backupId: backup ? backup.id : null,
  };
}

/**
 * 安全换绑本地 Bot（§1.3 #5 / §5.3）：
 * 只更新本地工具与具体 Bot 字段，完整保留线上机器人身份、密钥、能力策略与所有未知键，自动备份到 backups/。
 */
function rebindAgentConnection(homeDir, id, { localTool, localBot, miraMode, miraChatRoom, miraChatAs } = {}, { expectedMtimeMs, reason = '' } = {}) {
  const cleanId = String(id || '').trim();
  const tool = String(localTool || '').trim();
  const bot = String(localBot || '').trim();
  if (!cleanId || !tool || !bot) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '换绑必须明确指定目标本地工具与具体 Bot' };
  }
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.agents || !loaded.data.agents[cleanId]) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到连接：${cleanId}` };
  }

  const root = { ...loaded.data, agents: { ...loaded.data.agents } };
  const existing = { ...root.agents[cleanId] };
  const prevOverrides = existing.overrides && typeof existing.overrides === 'object' ? { ...existing.overrides } : {};
  const nextOverrides = { ...prevOverrides, agentBackend: tool };

  // 清除旧工具遗留的目标字段，避免混用
  delete nextOverrides.miraAssistant;
  delete nextOverrides.miraChatRoom;
  delete nextOverrides.miraChatAs;
  delete nextOverrides.openbotAgent;
  delete nextOverrides.orcaBot;
  delete nextOverrides.agentBot;

  if (tool === 'mira') {
    nextOverrides.miraMode = miraMode === 'session' ? 'session' : 'chat';
    nextOverrides.miraAssistant = bot;
    if (String(miraChatRoom || '').trim()) nextOverrides.miraChatRoom = String(miraChatRoom).trim();
    if (String(miraChatAs || '').trim()) nextOverrides.miraChatAs = String(miraChatAs).trim();
  } else if (tool === 'openbot') {
    nextOverrides.openbotAgent = bot;
  } else if (tool === 'orca') {
    nextOverrides.orcaBot = bot;
  } else if (tool === 'openmausbot') {
    nextOverrides.agentBot = bot;
  }

  // 同时清理顶层简写字段，确保单一真实来源在 overrides
  for (const k of ['agentBackend', 'miraMode', 'miraAssistant', 'miraChatRoom', 'miraChatAs', 'openbotAgent', 'orcaBot', 'agentBot']) {
    delete existing[k];
  }

  root.agents[cleanId] = {
    ...existing,
    overrides: nextOverrides,
  };

  const backup = createBackupSnapshot(homeDir, [filePath], reason || `rebind:${cleanId}:${tool}/${bot}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  const st = fs.statSync(filePath);
  return {
    ok: true,
    id: cleanId,
    localTool: tool,
    localBot: bot,
    mtimeMs: st.mtimeMs,
    backupId: backup ? backup.id : null,
  };
}

/**
 * 断开平台机器人与本地助手的关联：
 * 清空本地助手绑定字段并置为待重新关联的草稿（enabled=false, draft=true），
 * 完整保留平台机器人回调路径、密钥、安全策略与其他未知字段，立即释放本地助手供其他连接绑定。
 */
function unbindAgentConnection(homeDir, id, { expectedMtimeMs, reason = '' } = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId) {
    return { ok: false, code: 'VALIDATION_ERROR', error: '缺少要断开的连接 ID' };
  }
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.agents || !loaded.data.agents[cleanId]) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到连接：${cleanId}` };
  }

  const root = { ...loaded.data, agents: { ...loaded.data.agents } };
  const existing = { ...root.agents[cleanId] };
  const nextOverrides = existing.overrides && typeof existing.overrides === 'object' ? { ...existing.overrides } : {};

  for (const k of ['miraAssistant', 'miraChatRoom', 'miraChatAs', 'openbotAgent', 'orcaBot', 'orcaAgentId', 'agentBot']) {
    delete nextOverrides[k];
    delete existing[k];
  }

  root.agents[cleanId] = {
    ...existing,
    enabled: false,
    draft: true,
    overrides: nextOverrides,
  };

  const backup = createBackupSnapshot(homeDir, [filePath], reason || `connection-unbind:${cleanId}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  const st = fs.statSync(filePath);
  return {
    ok: true,
    id: cleanId,
    mtimeMs: st.mtimeMs,
    backupId: backup ? backup.id : null,
  };
}

function deleteGroupConfig(homeDir, key, { expectedMtimeMs } = {}) {
  const cleanKey = String(key || '').trim();
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.groupsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { projects: {}, groups: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.groups || !Object.prototype.hasOwnProperty.call(loaded.data.groups, cleanKey)) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到群配置：${cleanKey}` };
  }
  const root = { ...loaded.data, groups: { ...loaded.data.groups } };
  delete root.groups[cleanKey];
  const backup = createBackupSnapshot(homeDir, [filePath], `group-delete:${cleanKey}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  return { ok: true, key: cleanKey, backupId: backup ? backup.id : null };
}

function deleteProjectConfig(homeDir, key, { expectedMtimeMs } = {}) {
  const cleanKey = String(key || '').trim();
  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.groupsFile;
  const conflict = checkMtimeConflict(filePath, expectedMtimeMs);
  if (conflict) return { ok: false, ...conflict, error: conflict.message };

  const loaded = readJsonObjectOrEmpty(filePath, { projects: {}, groups: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  if (!loaded.data.projects || !Object.prototype.hasOwnProperty.call(loaded.data.projects, cleanKey)) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到项目：${cleanKey}` };
  }
  const root = { ...loaded.data, projects: { ...loaded.data.projects } };
  delete root.projects[cleanKey];
  const backup = createBackupSnapshot(homeDir, [filePath], `project-delete:${cleanKey}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  return { ok: true, key: cleanKey, backupId: backup ? backup.id : null };
}

/**
 * 自动将渠道运行期间学习到的机器人身份信息（UID / 名称 / 回调路径 / 空缺令牌）同步回 agents.json。
 * 仅当配置中确实发生变化时才备份并原子写入，避免日常消息产生多余磁盘写操作。
 */
function syncLearnedChannelIdentity(
  homeDir,
  {
    agentId,
    channel = 'weaver-oa',
    uid = '',
    name = '',
    webhookPath = '',
    robotToken = '',
    reason = '',
  } = {},
) {
  const cleanId = String(agentId || '').trim();
  if (!cleanId) return { ok: false, code: 'INVALID_INPUT', error: '缺少连接 ID' };
  const cleanChannel = String(channel || 'weaver-oa').trim() || 'weaver-oa';
  const cleanUid = /^\d+$/.test(String(uid || '').trim()) ? String(uid || '').trim() : '';
  const cleanName = String(name || '').trim();
  let cleanPath = String(webhookPath || '').trim();
  if (cleanPath && !cleanPath.startsWith('/')) cleanPath = `/${cleanPath}`;
  const cleanToken = String(robotToken || '').trim();

  if (!cleanUid && !cleanName && !cleanPath && !cleanToken) {
    return { ok: true, changed: false, id: cleanId };
  }

  ensureHomeLayout(homeDir);
  const filePath = resolveActiveConfigPaths(homeDir).active.agentsFile;
  if (!fs.existsSync(filePath)) {
    return { ok: false, code: 'NOT_FOUND', error: `未找到配置文件：${filePath}` };
  }

  const loaded = readJsonObjectOrEmpty(filePath, { agents: {} });
  if (!loaded.ok) return { ok: false, code: 'INVALID_JSON', error: loaded.error };
  const root = loaded.data && typeof loaded.data === 'object' ? { ...loaded.data } : { agents: {} };
  const agents = root.agents && typeof root.agents === 'object' ? { ...root.agents } : {};
  const existing = agents[cleanId];
  if (!existing || typeof existing !== 'object') {
    return { ok: false, code: 'NOT_FOUND', error: `未找到连接：${cleanId}` };
  }

  const channelsObj = existing.channels && typeof existing.channels === 'object' ? { ...existing.channels } : {};
  const prevChannelCfg = channelsObj[cleanChannel] && typeof channelsObj[cleanChannel] === 'object'
    ? { ...channelsObj[cleanChannel] }
    : (cleanChannel === 'weaver-oa' && existing.oa && typeof existing.oa === 'object' ? { ...existing.oa } : {});
  const nextChannelCfg = { ...prevChannelCfg };

  const updatedFields = [];
  const prevChannelName = String(prevChannelCfg.name || '').trim();
  const prevUid = String(prevChannelCfg.uid || '').trim();
  const prevPath = String(prevChannelCfg.webhookPath || '').trim();
  const prevToken = String(prevChannelCfg.webhookToken || '').trim();

  if (cleanUid && prevUid !== cleanUid) {
    nextChannelCfg.uid = cleanUid;
    updatedFields.push('uid');
  }
  if (cleanName && prevChannelName !== cleanName) {
    nextChannelCfg.name = cleanName;
    updatedFields.push('name');
  }
  if (cleanPath && !prevPath) {
    nextChannelCfg.webhookPath = cleanPath;
    updatedFields.push('webhookPath');
  }
  if (cleanToken && !prevToken) {
    nextChannelCfg.webhookToken = cleanToken;
    updatedFields.push('webhookToken');
  }

  channelsObj[cleanChannel] = nextChannelCfg;
  const nextAgent = {
    ...existing,
    channels: channelsObj,
  };
  if (cleanChannel === 'weaver-oa' && existing.oa && typeof existing.oa === 'object') {
    nextAgent.oa = {
      ...existing.oa,
      ...(nextChannelCfg.uid ? { uid: nextChannelCfg.uid } : {}),
      ...(nextChannelCfg.name ? { name: nextChannelCfg.name } : {}),
      ...(nextChannelCfg.webhookPath ? { webhookPath: nextChannelCfg.webhookPath } : {}),
      ...(nextChannelCfg.webhookToken ? { webhookToken: nextChannelCfg.webhookToken } : {}),
    };
  }

  const curTopName = String(existing.name || '').trim();
  const overrides = existing.overrides && typeof existing.overrides === 'object' ? existing.overrides : {};
  const knownLocalBots = [
    existing.localBot,
    overrides.miraAssistant,
    overrides.miraChatRoom,
    overrides.openbotAgent,
    overrides.orcaBot,
    overrides.orcaAgentId,
    overrides.agentBot,
    existing.miraAssistant,
    existing.openbotAgent,
    existing.orcaBot,
    existing.agentBot,
  ].map((s) => String(s || '').trim()).filter(Boolean);
  const isDefaultTopName = existing.customName !== true && (
    !curTopName
    || curTopName === cleanId
    || knownLocalBots.includes(curTopName)
    || (prevChannelName && curTopName === prevChannelName)
    || /^新建连接/.test(curTopName)
  );

  if (cleanName && isDefaultTopName && curTopName !== cleanName) {
    nextAgent.name = cleanName;
    updatedFields.push('connectionName');
  }

  if (updatedFields.length === 0) {
    return {
      ok: true,
      changed: false,
      id: cleanId,
      channel: cleanChannel,
      uid: String(nextChannelCfg.uid || ''),
      name: String(nextChannelCfg.name || ''),
      webhookPath: String(nextChannelCfg.webhookPath || ''),
    };
  }

  agents[cleanId] = nextAgent;
  root.agents = agents;

  const backup = createBackupSnapshot(homeDir, [filePath], reason || `identity-sync:${cleanId}`);
  atomicWriteFile(filePath, JSON.stringify(root, null, 2) + '\n');
  const st = fs.statSync(filePath);
  return {
    ok: true,
    changed: true,
    id: cleanId,
    channel: cleanChannel,
    uid: String(nextChannelCfg.uid || ''),
    name: String(nextChannelCfg.name || ''),
    webhookPath: String(nextChannelCfg.webhookPath || ''),
    connectionName: String(nextAgent.name || ''),
    updatedFields,
    mtimeMs: st.mtimeMs,
    backupId: backup ? backup.id : null,
  };
}

function clearAgentSessionsOnDisk(homeDir, agentId) {
  const aid = String(agentId || '').trim();
  if (!aid) return { removedCount: 0 };
  const paths = buildHomePaths(homeDir);
  const sessFile = path.join(paths.dataDir, 'agent-sessions.json');
  if (!fs.existsSync(sessFile)) return { removedCount: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { removedCount: 0 };
    const suffix = `@${aid}`;
    let removedCount = 0;
    for (const key of Object.keys(parsed)) {
      if (key.endsWith(suffix)) {
        delete parsed[key];
        removedCount++;
      }
    }
    if (removedCount > 0) {
      atomicWriteFile(sessFile, JSON.stringify(parsed, null, 2) + '\n');
    }
    return { removedCount };
  } catch {
    return { removedCount: 0 };
  }
}

module.exports = {
  applyEnvPatchToText,
  readJsonObjectOrEmpty,
  extractWebhookToken,
  createBackupSnapshot,
  atomicWriteFile,
  updateSettings,
  updateEnvFile,
  upsertAgentConnection,
  syncLearnedChannelIdentity,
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
};
