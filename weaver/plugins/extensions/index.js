const fs = require('node:fs');
const path = require('node:path');

function resolveExtensionEntry(id, extraDirs = [], repoRoot = '') {
  const searchDirs = [__dirname, ...extraDirs];
  for (const base of searchDirs) {
    const dirEntry = path.join(base, id, 'index.js');
    if (fs.existsSync(dirEntry)) return dirEntry;
    const fileEntry = path.join(base, `${id}.js`);
    if (fs.existsSync(fileEntry)) return fileEntry;
  }
  // 支持自动发现 ai-plugin/skills/<id>/ 随附的 weaver 扩展插件
  const root = repoRoot || path.resolve(__dirname, '..', '..', '..');
  const skillCandidates = [
    path.join(root, 'ai-plugin', 'skills', id, 'scripts', 'weaver-extension.js'),
    path.join(root, 'ai-plugin', 'skills', id, 'weaver-extension.js'),
  ];
  for (const candidate of skillCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function createExtensionRegistry(config) {
  const active = new Map();

  function loadEnabled() {
    for (const id of (config.extensions || [])) {
      const entry = resolveExtensionEntry(id, config.extensionPluginDirs, config.repoRoot);
      if (!entry) {
        throw new Error(`无法加载扩展插件 "${id}"：未在 weaver/plugins/extensions/ 或 ai-plugin/skills/${id}/ 找到入口文件`);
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
