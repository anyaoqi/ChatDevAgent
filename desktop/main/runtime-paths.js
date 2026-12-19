const fs = require('node:fs');
const path = require('node:path');

let cachedRuntimeRoot = null;

function isElectronPackaged() {
  try {
    const electron = require('electron');
    return Boolean(electron && electron.app && electron.app.isPackaged);
  } catch {
    return false;
  }
}

function isPackagedRuntime() {
  if (isElectronPackaged()) return true;
  if (process.env.CHATDEV_RUNTIME_ROOT) return true;
  return false;
}

function resolveRuntimeRoot() {
  const packaged = isElectronPackaged();
  if (packaged && process.resourcesPath) {
    if (cachedRuntimeRoot) return cachedRuntimeRoot;
    const resRoot = path.resolve(process.resourcesPath);
    if (fs.existsSync(path.join(resRoot, 'core', 'index.js'))) {
      cachedRuntimeRoot = resRoot;
      return cachedRuntimeRoot;
    }
    const nested = path.join(resRoot, 'runtime');
    if (fs.existsSync(path.join(nested, 'core', 'index.js'))) {
      cachedRuntimeRoot = nested;
      return cachedRuntimeRoot;
    }
  }

  if (cachedRuntimeRoot && !process.env.CHATDEV_RUNTIME_ROOT) {
    return cachedRuntimeRoot;
  }

  const override = !packaged ? String(process.env.CHATDEV_RUNTIME_ROOT || '').trim() : '';
  if (override) {
    return path.resolve(override);
  }

  cachedRuntimeRoot = path.resolve(__dirname, '..', '..');
  return cachedRuntimeRoot;
}

function getCoreDir() {
  return path.join(resolveRuntimeRoot(), 'core');
}

function getCoreEntry() {
  return path.join(getCoreDir(), 'index.js');
}

function getChannelsDir() {
  return path.join(resolveRuntimeRoot(), 'channels');
}

function getAiDir() {
  return path.join(resolveRuntimeRoot(), 'ai');
}

function requireCore(relPath) {
  return require(path.join(getCoreDir(), relPath));
}

function requireAi(relPath) {
  return require(path.join(getAiDir(), relPath));
}

module.exports = {
  isPackagedRuntime,
  resolveRuntimeRoot,
  getCoreDir,
  getCoreEntry,
  getChannelsDir,
  getAiDir,
  requireCore,
  requireAi,
};
