const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { requireCore } = require('./runtime-paths');
const { buildHomePaths, ensureHomeLayout } = requireCore('src/configuration');
const { resolveCoreNodeRuntime } = require('./node-runtime');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function walkFilesRelative(dirPath, prefix = '') {
  const out = new Map();
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of walkFilesRelative(full, rel)) out.set(k, v);
    } else if (entry.isFile()) {
      out.set(rel, sha256File(full));
    }
  }
  return out;
}

function parseSkillFrontmatter(skillMdPath, fallbackName) {
  let name = fallbackName;
  let description = '';
  try {
    const raw = fs.readFileSync(skillMdPath, 'utf8').replace(/\r\n/g, '\n');
    const fm = /^---\n([\s\S]*?)\n---/.exec(raw);
    if (fm) {
      const n = /^name:\s*(.+)$/m.exec(fm[1]);
      const d = /^description:\s*(.+)$/m.exec(fm[1]);
      if (n) name = n[1].trim().replace(/^["']|["']$/g, '');
      if (d) description = d[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* 使用默认名 */ }
  return { name, description };
}

function listSourceSkills(repoRoot) {
  const skillsRoot = path.join(repoRoot, 'ai', 'plugin', 'skills');
  if (!fs.existsSync(skillsRoot)) return [];
  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  return entries.map((d) => {
    const dirPath = path.join(skillsRoot, d.name);
    const skillMd = path.join(dirPath, 'SKILL.md');
    const meta = parseSkillFrontmatter(skillMd, d.name);
    const files = walkFilesRelative(dirPath);
    return {
      id: d.name,
      name: meta.name || d.name,
      description: meta.description || '',
      dirPath,
      fileCount: files.size,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

function discoverSkillTargets(userHome = os.homedir()) {
  const targets = [
    {
      id: 'agents-global',
      name: '通用 Agent Skills (~/.agents/skills)',
      category: '全局通用（Mira / Antigravity）',
      path: path.join(userHome, '.agents', 'skills'),
      detected: true,
      recommended: true,
    },
    {
      id: 'claude',
      name: 'Claude Code (~/.claude/skills)',
      category: '编码客户端',
      path: path.join(userHome, '.claude', 'skills'),
      detected: fs.existsSync(path.join(userHome, '.claude')),
      recommended: false,
    },
    {
      id: 'codex',
      name: 'Codex (~/.codex/skills)',
      category: '编码客户端',
      path: path.join(userHome, '.codex', 'skills'),
      detected: fs.existsSync(path.join(userHome, '.codex')),
      recommended: false,
    },
    {
      id: 'opencode',
      name: 'OpenCode (~/.config/opencode/skills)',
      category: '编码客户端',
      path: path.join(userHome, '.config', 'opencode', 'skills'),
      detected: fs.existsSync(path.join(userHome, '.config', 'opencode')),
      recommended: false,
    },
    {
      id: 'workbuddy',
      name: 'WorkBuddy (~/.workbuddy/skills)',
      category: '桌面客户端',
      path: path.join(userHome, '.workbuddy', 'skills'),
      detected: fs.existsSync(path.join(userHome, '.workbuddy')),
      recommended: false,
    },
    {
      id: 'codebuddy',
      name: 'CodeBuddy (~/.codebuddy/skills)',
      category: '桌面客户端',
      path: path.join(userHome, '.codebuddy', 'skills'),
      detected: fs.existsSync(path.join(userHome, '.codebuddy')),
      recommended: false,
    },
  ];

  const openBotAgentsDir = path.join(userHome, 'OpenBot', 'Agents');
  if (fs.existsSync(openBotAgentsDir)) {
    try {
      for (const d of fs.readdirSync(openBotAgentsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        targets.push({
          id: `openbot:${d.name}:agents`,
          name: `OpenBot Agent (${d.name}) · .agents/skills`,
          category: 'OpenBot 隔离目录',
          path: path.join(openBotAgentsDir, d.name, '.agents', 'skills'),
          detected: true,
          recommended: false,
        });
      }
    } catch { /* 忽略不可读目录 */ }
  }

  return targets;
}

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function diffSkillDirectory(srcDir, dstDir) {
  if (isSymlinkPath(dstDir)) {
    return { status: 'symlink_protected', changedFiles: [], reason: '目标为符号链接，默认跳过以防破坏链接源' };
  }
  if (!fs.existsSync(dstDir)) {
    const srcFiles = walkFilesRelative(srcDir);
    return { status: 'new', changedFiles: [...srcFiles.keys()], reason: `新增 ${srcFiles.size} 个文件` };
  }
  const srcMap = walkFilesRelative(srcDir);
  const dstMap = walkFilesRelative(dstDir);
  const changed = [];
  for (const [rel, hash] of srcMap.entries()) {
    if (!dstMap.has(rel) || dstMap.get(rel) !== hash) {
      changed.push(rel);
    }
  }
  if (changed.length === 0) {
    return { status: 'identical', changedFiles: [], reason: '已是最新版本' };
  }
  return { status: 'modified', changedFiles: changed, reason: `${changed.length} 个文件有更新` };
}

/**
 * Skills 同步差异预览（纯只读，绝不改动目标目录）
 */
function previewSkillsSync(repoRoot, { skillIds, targetIds, userHome = os.homedir() } = {}) {
  const allSkills = listSourceSkills(repoRoot);
  const allTargets = discoverSkillTargets(userHome);
  const pickedSkills = Array.isArray(skillIds) && skillIds.length
    ? allSkills.filter((s) => skillIds.includes(s.id))
    : allSkills;
  const pickedTargets = Array.isArray(targetIds) && targetIds.length
    ? allTargets.filter((t) => targetIds.includes(t.id))
    : allTargets.filter((t) => t.detected);

  const items = [];
  for (const target of pickedTargets) {
    for (const skill of pickedSkills) {
      const dstDir = path.join(target.path, skill.id);
      const diff = diffSkillDirectory(skill.dirPath, dstDir);
      items.push({
        targetId: target.id,
        targetName: target.name,
        skillId: skill.id,
        skillName: skill.name,
        dstDir,
        ...diff,
      });
    }
  }

  return {
    ok: true,
    skills: allSkills,
    targets: allTargets,
    items,
    summary: {
      newCount: items.filter((i) => i.status === 'new').length,
      modifiedCount: items.filter((i) => i.status === 'modified').length,
      identicalCount: items.filter((i) => i.status === 'identical').length,
      symlinkProtectedCount: items.filter((i) => i.status === 'symlink_protected').length,
    },
  };
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

/**
 * 按勾选范围执行安全 Skills 同步（覆盖前自动在 backups/ 备份旧版，跳过符号链接保护目标）
 */
function applySkillsSync(repoRoot, homeDir, { skillIds = [], targetIds = [], userHome = os.homedir() } = {}) {
  if (!Array.isArray(skillIds) || !skillIds.length || !Array.isArray(targetIds) || !targetIds.length) {
    return { ok: false, error: '请至少勾选一个 Skill 和一个目标客户端目录' };
  }
  const preview = previewSkillsSync(repoRoot, { skillIds, targetIds, userHome });
  const paths = ensureHomeLayout(homeDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupRoot = path.join(paths.backupsDir, `skills-sync-${stamp}`);
  let backupUsed = false;

  const synced = [];
  const skipped = [];

  for (const item of preview.items) {
    const skill = preview.skills.find((s) => s.id === item.skillId);
    if (!skill) continue;

    if (item.status === 'symlink_protected') {
      skipped.push({ ...item, skipReason: 'symlink_protected' });
      continue;
    }
    if (item.status === 'identical') {
      skipped.push({ ...item, skipReason: 'identical' });
      continue;
    }

    if (item.status === 'modified' && fs.existsSync(item.dstDir)) {
      const safeTarget = item.targetId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const bkDir = path.join(backupRoot, safeTarget, item.skillId);
      copyDirRecursive(item.dstDir, bkDir);
      backupUsed = true;
    }

    copyDirRecursive(skill.dirPath, item.dstDir);
    synced.push({ targetId: item.targetId, skillId: item.skillId, status: item.status, dstDir: item.dstDir });
  }

  return {
    ok: true,
    syncedCount: synced.length,
    skippedCount: skipped.length,
    backupDir: backupUsed ? backupRoot : null,
    synced,
    skipped,
  };
}

/**
 * 释放并检查稳定外置 MCP 入口（%LOCALAPPDATA%\ChatDevAgent\mcp\weaver-mcp.js，§9.2）
 */
function getMcpAssetStatus(repoRoot, homeDir, port = 17173, { release = false } = {}) {
  const srcScript = path.join(repoRoot, 'ai', 'plugin', 'mcp', 'weaver-mcp.js');
  const paths = buildHomePaths(homeDir);
  const stableScript = path.join(paths.mcpDir, 'weaver-mcp.js');

  if (!fs.existsSync(srcScript)) {
    return { ok: false, error: `未找到 MCP 源脚本：${srcScript}` };
  }

  if (release) {
    ensureHomeLayout(homeDir);
    fs.copyFileSync(srcScript, stableScript);
  }

  const released = fs.existsSync(stableScript);
  const upToDate = released && sha256File(srcScript) === sha256File(stableScript);
  const effectiveScript = released ? stableScript : srcScript;
  const localUrl = `http://127.0.0.1:${port}`;
  const mcpConfigObj = {
    mcpServers: {
      'weaver-oa': {
        command: 'node',
        args: [effectiveScript],
        env: {
          WEAVER_LOCAL_URL: localUrl,
        },
      },
    },
  };

  return {
    ok: true,
    srcScript,
    stableScript,
    released,
    upToDate,
    localUrl,
    mcpJson: JSON.stringify(mcpConfigObj, null, 2),
  };
}

function testMcpLocalEndpoint(port = 17173) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: '/local/health',
      method: 'GET',
      agent: false,
      headers: { Connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({
            ok: res.statusCode === 200 && Boolean(data?.ok),
            statusCode: res.statusCode,
            port: Number(port),
            backend: data?.backend || '',
            channels: data?.channels || [],
            knownGroups: data?.knownGroups ?? 0,
          });
        } catch {
          resolve({ ok: false, error: `本机端口 ${port} 返回非 JSON 响应` });
        }
      });
    });
    req.setTimeout(2500, () => {
      req.destroy();
      resolve({ ok: false, error: `连接 http://127.0.0.1:${port}/local/health 超时` });
    });
    req.on('error', (e) => resolve({ ok: false, error: `无法连接本机核心服务（127.0.0.1:${port}）：${e.message}` }));
    req.end();
  });
}

function isDirectoryWritable(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取三角色已编译 SOUL 提示词（developer / product / agile 的 lite 与 full 版本）
 * 若安装目录只读且用户在 homeDir/souls-dist 重编译过，优先读取可写数据目录版本。
 */
function listSoulPrompts(repoRoot, homeDir = '') {
  const builtinDistDir = path.join(repoRoot, 'ai', 'souls', 'dist');
  const userDistDir = homeDir ? path.join(homeDir, 'souls-dist') : '';
  const roles = [
    { role: 'developer', label: '开发助手', desc: '代码排查、Worktree 隔离开发、测试提测与发版规范' },
    { role: 'product', label: '产品助手', desc: '需求查重、需求池沉淀、客户澄清、【群回复】外发边界' },
    { role: 'agile', label: '敏捷助手', desc: '敏捷任务/缺陷查询、巡检汇总与研发协同' },
  ];
  const MIRA_LIMIT = 2000;

  return roles.map((r) => {
    const readVariant = (variant) => {
      const fileName = `${r.role}-${variant}.md`;
      const userPath = userDistDir ? path.join(userDistDir, fileName) : '';
      const builtinPath = path.join(builtinDistDir, fileName);
      const fullPath = (userPath && fs.existsSync(userPath)) ? userPath : builtinPath;
      if (!fs.existsSync(fullPath)) {
        return { exists: false, fileName, path: fullPath, content: '', bodyLength: 0, exceedsMiraLimit: false, mtimeMs: null };
      }
      const raw = fs.readFileSync(fullPath, 'utf8');
      const st = fs.statSync(fullPath);
      const body = raw.replace(/^(?:<!--[\s\S]*?-->\s*)+/, '').trim();
      return {
        exists: true,
        fileName,
        path: fullPath,
        content: raw,
        bodyLength: body.length,
        exceedsMiraLimit: variant === 'lite' && body.length > MIRA_LIMIT,
        mtimeMs: st.mtimeMs,
      };
    };

    return {
      ...r,
      lite: readVariant('lite'),
      full: readVariant('full'),
    };
  });
}

function rebuildSoulPrompts(repoRoot, homeDir = '') {
  const script = path.join(repoRoot, 'ai', 'souls', 'build-prompts.js');
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, error: `未找到编译脚本：${script}` });
  }
  const builtinDistDir = path.join(repoRoot, 'ai', 'souls', 'dist');
  const writableBuiltin = isDirectoryWritable(builtinDistDir);
  const outArgs = (!writableBuiltin && homeDir) ? ['--out', path.join(homeDir, 'souls-dist')] : [];
  const execCwd = homeDir && fs.existsSync(homeDir) ? homeDir : repoRoot;
  const nodeRt = resolveCoreNodeRuntime();
  return new Promise((resolve) => {
    execFile(
      nodeRt.execPath,
      [script, ...outArgs],
      { cwd: execCwd, timeout: 10000, windowsHide: true, env: { ...process.env, ...(nodeRt.envOverlay || {}) } },
      (err, stdout, stderr) => {
        if (err) {
          return resolve({ ok: false, error: (stderr || err.message || '编译失败').trim(), stdout: String(stdout || '') });
        }
        resolve({
          ok: true,
          output: String(stdout || '').trim(),
          prompts: listSoulPrompts(repoRoot, homeDir),
        });
      },
    );
  });
}

module.exports = {
  listSourceSkills,
  discoverSkillTargets,
  previewSkillsSync,
  applySkillsSync,
  getMcpAssetStatus,
  testMcpLocalEndpoint,
  listSoulPrompts,
  rebuildSoulPrompts,
};
