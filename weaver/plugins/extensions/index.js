const fs = require('node:fs');
const path = require('node:path');

function resolveSkillDeclaredExtension(skillDir) {
  const skillMd = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) return null;
  try {
    const raw = fs.readFileSync(skillMd, 'utf8').replace(/\r\n/g, '\n');
    const fm = raw.match(/^---\n([\s\S]*?)\n---/);
    if (!fm) return null;
    const m = fm[1].match(/^extension\s*:\s*(.+)$/m);
    if (!m) return null;
    const rel = m[1].trim().replace(/^["']|["']$/g, '');
    if (!rel) return null;
    const abs = path.resolve(skillDir, rel);
    // 安全边界：入口文件必须位于当前 Skill 目录内
    const base = path.resolve(skillDir);
    if (!abs.startsWith(base + path.sep)) return null;
    return fs.existsSync(abs) ? abs : null;
  } catch {
    return null;
  }
}

function resolveExtensionEntry(id, extraDirs = [], repoRoot = '') {
  const searchDirs = [__dirname, ...extraDirs];
  for (const base of searchDirs) {
    const dirEntry = path.join(base, id, 'index.js');
    if (fs.existsSync(dirEntry)) return dirEntry;
    const fileEntry = path.join(base, `${id}.js`);
    if (fs.existsSync(fileEntry)) return fileEntry;
  }
  // 低耦合声明式发现：读取 ai-plugin/skills/<id>/SKILL.md frontmatter 中的 extension 字段
  const root = repoRoot || path.resolve(__dirname, '..', '..', '..');
  const declared = resolveSkillDeclaredExtension(path.join(root, 'ai-plugin', 'skills', id));
  if (declared) return declared;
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
