#!/usr/bin/env node
// 统一测试入口（跨平台替代手动列举测试文件）：
// 用法：node scripts/run-tests.js [all|core|desktop]

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'archive', 'build-stage', 'release', 'dist', '.git']);

const SCOPE_DIRS = {
  all: ['core/src', 'channels', 'ai/runners', 'desktop/main', 'scripts'],
  core: ['core/src', 'channels', 'ai/runners', 'scripts'],
  desktop: ['desktop/main'],
};

function collectTestFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(path.relative(REPO_ROOT, full));
    }
  }
}

function main() {
  const scope = (process.argv[2] || 'all').trim().toLowerCase();
  const relDirs = SCOPE_DIRS[scope];
  if (!relDirs) {
    console.error(`[test] 未知范围: ${scope}（可选: all / core / desktop）`);
    process.exit(1);
  }

  const files = [];
  for (const rel of relDirs) {
    collectTestFiles(path.join(REPO_ROOT, rel), files);
  }
  files.sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    console.error(`[test] 未在范围 "${scope}" 中找到任何 *.test.js 测试文件`);
    process.exit(1);
  }

  console.log(`[test] 范围=${scope}，运行 ${files.length} 个测试文件 (--test-concurrency=1)...`);
  const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  process.exit(res.status === null ? 1 : res.status);
}

main();
