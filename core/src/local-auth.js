const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { safeAtomicWriteFile } = require('./utils');

const TOKEN_FILENAME = '.local-api-token';

function getLocalTokenPath(dataDir) {
  return path.join(String(dataDir || ''), TOKEN_FILENAME);
}

function issueLocalApiToken(dataDir, { port = 17173 } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  if (!dataDir) return { token, filePath: '' };

  const dir = path.resolve(String(dataDir));
  const filePath = getLocalTokenPath(dir);
  const payload = JSON.stringify({
    token,
    port: Number(port) || 17173,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  }, null, 2) + '\n';

  safeAtomicWriteFile(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  return { token, filePath };
}

function cleanupLocalApiToken(dataDir, expectedToken) {
  if (!dataDir || !expectedToken) return false;
  const filePath = getLocalTokenPath(path.resolve(String(dataDir)));
  try {
    if (!fs.existsSync(filePath)) return false;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && parsed.token === expectedToken) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {
    // 忽略清理异常
  }
  return false;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function readTokenFile(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (!token) return null;
    return {
      token,
      port: Number(parsed?.port) || null,
      pid: Number(parsed?.pid) || null,
      source: filePath,
    };
  } catch {
    return null;
  }
}

function readLocalApiToken(candidateDataDirs = [], { port = null } = {}) {
  const envToken = String(process.env.CHATDEV_LOCAL_TOKEN || '').trim();
  if (envToken) {
    return { token: envToken, port: null, pid: null, source: 'env' };
  }

  const envFile = String(process.env.CHATDEV_LOCAL_TOKEN_FILE || '').trim();
  if (envFile) {
    const fromFile = readTokenFile(envFile);
    if (fromFile) return fromFile;
  }

  const targetPort = Number(port) || null;
  const seen = new Set();
  let best = null;
  let bestRank = -1;

  for (const dir of Array.isArray(candidateDataDirs) ? candidateDataDirs : []) {
    const clean = String(dir || '').trim();
    if (!clean) continue;
    const resolved = path.resolve(clean);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const loaded = readTokenFile(getLocalTokenPath(resolved));
    if (!loaded) continue;

    const portMatch = Boolean(targetPort && loaded.port === targetPort);
    const alive = isPidAlive(loaded.pid);
    const rank = (portMatch && alive) ? 4 : portMatch ? 3 : alive ? 2 : 1;
    if (rank > bestRank) {
      best = loaded;
      bestRank = rank;
      if (rank === 4) break;
    }
  }

  return best || { token: '', port: null, pid: null, source: '' };
}

function timingSafeTokenEqual(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return false;
  const da = crypto.createHash('sha256').update(sa, 'utf8').digest();
  const db = crypto.createHash('sha256').update(sb, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

module.exports = {
  TOKEN_FILENAME,
  getLocalTokenPath,
  issueLocalApiToken,
  cleanupLocalApiToken,
  readLocalApiToken,
  timingSafeTokenEqual,
};
