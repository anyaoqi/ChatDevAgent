const fs = require('node:fs');
const path = require('node:path');
const { migrateLegacyDataFile } = require('../../core/src/utils');

// 泛微 OA 持久化状态管理：
// 1. oa-runtime-meta.json：按 OA 环境隔离的自动学习元数据（robotUids / pushUserUid / pushTenantKey）
// 2. group-tokens.json：群级 robotToken 缓存（多机器人时按 agentId:chatId 隔离）
function createOaStore(coreConfig, oaEnv) {
  const dataDir = coreConfig.dataDir || coreConfig.logDir;
  const envScopeKey = `${oaEnv.authBase}|${oaEnv.corpid}`;

  const runtimeMetaFile = path.join(dataDir, 'oa-runtime-meta.json');
  migrateLegacyDataFile(runtimeMetaFile, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'oa-runtime-meta.json'),
    path.join(coreConfig.logDir, 'oa-runtime-meta.json'),
  ]);

  let runtimeMetaStore = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(runtimeMetaFile, 'utf8'));
    if (parsed && typeof parsed === 'object') runtimeMetaStore = parsed;
  } catch { runtimeMetaStore = {}; }

  function getEnvMeta() {
    if (!runtimeMetaStore[envScopeKey] || typeof runtimeMetaStore[envScopeKey] !== 'object') {
      runtimeMetaStore[envScopeKey] = { robotUids: {}, pushUserUid: '', pushTenantKey: '' };
    }
    const m = runtimeMetaStore[envScopeKey];
    if (!m.robotUids || typeof m.robotUids !== 'object') m.robotUids = {};
    return m;
  }

  function saveRuntimeMeta() {
    try {
      fs.mkdirSync(path.dirname(runtimeMetaFile), { recursive: true });
      fs.writeFileSync(runtimeMetaFile, JSON.stringify(runtimeMetaStore, null, 2), 'utf8');
    } catch (e) {
      console.error('[ERROR] 写 OA 运行时元数据缓存失败', runtimeMetaFile, e.message);
    }
  }

  function learnRobotUid(uid, agentId = '') {
    const clean = String(uid || '').trim();
    if (!/^\d+$/.test(clean)) return;
    const key = String(agentId || '').trim() || 'default';
    const m = getEnvMeta();
    if (m.robotUids[key] === clean) return;
    m.robotUids[key] = clean;
    saveRuntimeMeta();
    console.log(`[weaver-oa] 已自动识别机器人 UID (${key}): ${clean}`);
  }

  function learnPushUserUid(uid) {
    const clean = String(uid || '').trim();
    if (!/^\d+$/.test(clean)) return;
    const m = getEnvMeta();
    if (m.pushUserUid === clean) return;
    m.pushUserUid = clean;
    saveRuntimeMeta();
    if (!oaEnv.pushUserUid) {
      console.log(`[weaver-oa] 已自动识别推送用户 UID: ${clean}`);
    }
  }

  function learnTenantKey(tk) {
    const clean = String(tk || '').trim();
    if (!clean) return;
    const m = getEnvMeta();
    if (m.pushTenantKey === clean) return;
    m.pushTenantKey = clean;
    saveRuntimeMeta();
    if (!oaEnv.pushTenantKey) {
      console.log(`[weaver-oa] 已自动识别 tenantKey: ${clean}`);
    }
  }

  function getLearnedRobotUid(agentId = '') {
    const m = getEnvMeta();
    const key = String(agentId || '').trim() || 'default';
    return String(m.robotUids[key] || '').trim();
  }

  function getLearnedRobotUidValues() {
    return Object.values(getEnvMeta().robotUids || {}).filter(Boolean).map(String);
  }

  function getEffectivePushUserUid(preferredUid = '') {
    return String(preferredUid || '').trim()
      || oaEnv.pushUserUid
      || String(getEnvMeta().pushUserUid || '').trim();
  }

  function getEffectiveTenantKey() {
    return oaEnv.pushTenantKey || String(getEnvMeta().pushTenantKey || '').trim();
  }

  // ---------- 群级 robotToken 持久化缓存 ----------
  const groupTokensFile = path.join(dataDir, 'group-tokens.json');
  migrateLegacyDataFile(groupTokensFile, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'group-tokens.json'),
    path.join(coreConfig.logDir, 'group-tokens.json'),
  ]);

  let groupTokens = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(groupTokensFile, 'utf8'));
    if (parsed && typeof parsed === 'object') groupTokens = parsed;
  } catch { groupTokens = {}; }

  function tokenStoreKey(scid, agentId = '') {
    const id = String(scid || '').trim();
    const aid = String(agentId || '').trim();
    return aid ? `${aid}:${id}` : id;
  }

  function rememberGroupToken(scid, robotToken, agentId = '') {
    const key = tokenStoreKey(scid, agentId);
    const tok = String(robotToken || '').trim();
    if (!scid || !tok || groupTokens[key] === tok) return;
    groupTokens[key] = tok;
    try {
      fs.mkdirSync(path.dirname(groupTokensFile), { recursive: true });
      fs.writeFileSync(groupTokensFile, JSON.stringify(groupTokens, null, 2), 'utf8');
    } catch (e) {
      console.error('[ERROR] 写群 token 缓存失败', groupTokensFile, e.message);
    }
  }

  function lookupGroupToken(scid, agentId = '') {
    const id = String(scid || '').trim();
    const aid = String(agentId || '').trim();
    if (aid) return String(groupTokens[tokenStoreKey(id, aid)] || '').trim();
    return String(groupTokens[id] || '').trim();
  }

  function listKnownChats() {
    const ids = new Set();
    for (const k of Object.keys(groupTokens)) {
      const idx = k.lastIndexOf(':');
      ids.add(idx > 0 ? k.slice(idx + 1) : k);
    }
    return [...ids];
  }

  function hasChatRoute(chatId) {
    const id = String(chatId || '').trim();
    if (!id) return false;
    if (groupTokens[id]) return true;
    return Object.keys(groupTokens).some((k) => k.endsWith(`:${id}`));
  }

  return {
    learnRobotUid,
    learnPushUserUid,
    learnTenantKey,
    getLearnedRobotUid,
    getLearnedRobotUidValues,
    getEffectivePushUserUid,
    getEffectiveTenantKey,
    rememberGroupToken,
    lookupGroupToken,
    listKnownChats,
    hasChatRoute,
  };
}

module.exports = { createOaStore };
