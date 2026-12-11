const path = require('node:path');
const { resolvePluginEntry, resolveSkillDeclaredExtension } = require('../../src/plugin-utils');

function resolveExtensionEntry(id, extraDirs = [], repoRoot = '') {
  const local = resolvePluginEntry(id, __dirname, extraDirs);
  if (local) return local;
  // 低耦合声明式发现：读取 ai/plugin/skills/<id>/SKILL.md frontmatter 中的 extension 字段
  const root = repoRoot || path.resolve(__dirname, '..', '..', '..');
  const declared = resolveSkillDeclaredExtension(path.join(root, 'ai', 'plugin', 'skills', id));
  if (declared) return declared;
  return null;
}

function createExtensionRegistry(config) {
  const active = new Map();

  function loadEnabled() {
    for (const id of (config.extensions || [])) {
      const entry = resolveExtensionEntry(id, config.extensionPluginDirs, config.repoRoot);
      if (!entry) {
        throw new Error(`无法加载扩展插件 "${id}"：未在 core/plugins/extensions/ 或 ai/plugin/skills/${id}/ 找到入口文件`);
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
