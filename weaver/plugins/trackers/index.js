const fs = require('node:fs');
const path = require('node:path');

function resolveTrackerEntry(id, extraDirs = []) {
  const searchDirs = [__dirname, ...extraDirs];
  for (const base of searchDirs) {
    const dirEntry = path.join(base, id, 'index.js');
    if (fs.existsSync(dirEntry)) return dirEntry;
    const fileEntry = path.join(base, `${id}.js`);
    if (fs.existsSync(fileEntry)) return fileEntry;
  }
  return null;
}

function createTrackerRegistry(config) {
  const active = new Map();

  function loadEnabled() {
    for (const id of (config.trackers || [])) {
      const entry = resolveTrackerEntry(id, config.trackerPluginDirs);
      if (!entry) {
        throw new Error(`无法加载任务系统插件 "${id}"：未在 weaver/trackers/${id}/ 找到入口文件`);
      }
      const mod = require(entry);
      const factory = typeof mod === 'function' ? mod : mod?.create;
      if (typeof factory !== 'function') {
        throw new Error(`任务系统插件 "${id}"（${entry}）未导出 create(config) 工厂函数`);
      }
      const instance = factory(config);
      if (!instance || !instance.id || typeof instance.listItems !== 'function') {
        throw new Error(`任务系统插件 "${id}" 未实现标准接口（id / listItems）`);
      }
      active.set(instance.id, instance);
    }
    return [...active.values()];
  }

  return {
    loadEnabled,
    get: (id) => active.get(id) || null,
    has: (id) => active.has(id),
    list: () => [...active.values()],
    listIds: () => [...active.keys()],
  };
}

module.exports = { createTrackerRegistry };
