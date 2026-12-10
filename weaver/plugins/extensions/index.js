const fs = require('node:fs');
const path = require('node:path');

function resolveExtensionEntry(id, extraDirs = []) {
  const searchDirs = [__dirname, ...extraDirs];
  for (const base of searchDirs) {
    const dirEntry = path.join(base, id, 'index.js');
    if (fs.existsSync(dirEntry)) return dirEntry;
    const fileEntry = path.join(base, `${id}.js`);
    if (fs.existsSync(fileEntry)) return fileEntry;
  }
  return null;
}

function createExtensionRegistry(config) {
  const active = new Map();

  function loadEnabled() {
    for (const id of (config.extensions || [])) {
      const entry = resolveExtensionEntry(id, config.extensionPluginDirs);
      if (!entry) {
        throw new Error(`无法加载扩展插件 "${id}"：未在 weaver/extensions/ 找到入口文件`);
      }
      const mod = require(entry);
      const registerFn = typeof mod === 'function' ? mod : (mod?.register || mod?.start);
      if (typeof registerFn !== 'function') {
        throw new Error(`扩展插件 "${id}"（${entry}）未导出 register(ctx) 函数`);
      }
      active.set(id, {
        id,
        name: mod?.name || id,
        register: registerFn,
      });
    }
    return [...active.values()];
  }

  return {
    loadEnabled,
    list: () => [...active.values()],
    listIds: () => [...active.keys()],
  };
}

module.exports = { createExtensionRegistry };
