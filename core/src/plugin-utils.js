const fs = require('node:fs');
const path = require('node:path');

const SAFE_PLUGIN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

// 统一插件入口查找：支持目录型 (<dir>/<id>/index.js) 与单文件型 (<dir>/<id>.js)
function resolvePluginEntry(id, baseDir, extraDirs = [], { extraFirst = false } = {}) {
  const cleanId = String(id || '').trim();
  if (!SAFE_PLUGIN_ID_RE.test(cleanId)) return null;
  const extras = Array.isArray(extraDirs) ? extraDirs : [];
  const searchDirs = (extraFirst ? [...extras, baseDir] : [baseDir, ...extras]).filter(Boolean);
  for (const base of searchDirs) {
    const baseRoot = path.resolve(base);
    const dirEntry = path.resolve(baseRoot, cleanId, 'index.js');
    if (dirEntry.startsWith(baseRoot + path.sep) && fs.existsSync(dirEntry)) return dirEntry;
    const fileEntry = path.resolve(baseRoot, `${cleanId}.js`);
    if (fileEntry.startsWith(baseRoot + path.sep) && fs.existsSync(fileEntry)) return fileEntry;
  }
  return null;
}

// 扫描目录下全部可用插件（供 registry 与 cli.js 共用，保证发现口径唯一）
function discoverPlugins(baseDir, extraDirs = []) {
  const searchDirs = [baseDir, ...(Array.isArray(extraDirs) ? extraDirs : [])].filter(Boolean);
  const seen = new Set();
  const res = [];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const idx = path.join(dir, entry.name, 'index.js');
        if (!fs.existsSync(idx) || seen.has(entry.name)) continue;
        seen.add(entry.name);
        const pluginDir = path.join(dir, entry.name);
        res.push({
          id: entry.name,
          entry: idx,
          dir: pluginDir,
          source: dir === baseDir ? 'builtin' : 'external',
          hasPkg: fs.existsSync(path.join(pluginDir, 'package.json')),
          hasNodeModules: fs.existsSync(path.join(pluginDir, 'node_modules')),
        });
      } else if (entry.isFile() && entry.name.endsWith('.js') && entry.name !== 'index.js' && !entry.name.endsWith('.test.js')) {
        const id = entry.name.replace(/\.js$/, '');
        if (seen.has(id)) continue;
        seen.add(id);
        res.push({
          id,
          entry: path.join(dir, entry.name),
          dir,
          source: dir === baseDir ? 'builtin' : 'external',
          hasPkg: false,
          hasNodeModules: true,
        });
      }
    }
  }
  return res;
}

// 低耦合声明式发现：解析 ai/plugin/skills/<id>/SKILL.md frontmatter 中的 extension 字段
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
    const base = path.resolve(skillDir);
    if (!abs.startsWith(base + path.sep)) return null;
    return fs.existsSync(abs) ? abs : null;
  } catch {
    return null;
  }
}

function discoverSkillExtensions(repoRoot) {
  const skillsRoot = path.join(repoRoot, 'ai', 'plugin', 'skills');
  if (!fs.existsSync(skillsRoot)) return [];
  const res = [];
  for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const extEntry = resolveSkillDeclaredExtension(skillDir);
    if (!extEntry) continue;
    res.push({
      id: entry.name,
      entry: extEntry,
      dir: skillDir,
      source: 'skill',
      hasPkg: false,
      hasNodeModules: true,
    });
  }
  return res;
}

module.exports = {
  SAFE_PLUGIN_ID_RE,
  resolvePluginEntry,
  discoverPlugins,
  resolveSkillDeclaredExtension,
  discoverSkillExtensions,
};
