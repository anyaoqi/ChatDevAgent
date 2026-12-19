#!/usr/bin/env node
// 干净构建暂存脚本（桌面端建设方案 V2.1 §9.2）：
// 从源码仓库按显式白名单拷贝 core/、channels/、ai/ 到 desktop/build-stage/，
// 严格排除本机个人配置、密钥、日志、缓存、.git 与测试文件，并在干净目录预装通道 SDK 生产依赖。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const STAGE_ROOT = path.join(DESKTOP_DIR, 'build-stage');

const SKIP_CHANNEL_INSTALL = process.argv.includes('--skip-channel-install');

const EXCLUDED_NAMES = new Set([
  '.git',
  'node_modules',
  'data',
  'logs',
  'backups',
  'worktrees',
  'tmp',
]);

function shouldExcludeRelative(relPosix) {
  const parts = relPosix.split('/');
  const base = parts[parts.length - 1];

  if (parts.some((p) => EXCLUDED_NAMES.has(p))) return true;
  if (/\.test\.js$/i.test(base)) return true;
  if (/^\.env(\.|$)/i.test(base) && !/\.example/i.test(base)) return true;
  if (relPosix.startsWith('core/config/') && relPosix !== 'core/config/example' && !relPosix.startsWith('core/config/example/')) return true;
  if (relPosix === 'core/agents.json' || relPosix === 'core/groups.json' || relPosix === 'core/tasks.json' || relPosix === 'core/desktop.json') return true;
  if (relPosix.startsWith('core/scripts/dev/')) return true;
  if (relPosix === 'ai/plugin/mcp-config.generated.json') return true;
  if (relPosix === 'channels/wechat/wechat-auth.json' || relPosix === 'channels/dingtalk/dingtalk-webhooks.json') return true;
  if (base === '.local-api-token') return true;
  if (/\.log$/i.test(base) || /\.tmp/i.test(base)) return true;

  return false;
}

function copyFilteredTree(srcDir, dstDir, relBase) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`缺少源目录：${srcDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = `${relBase}/${entry.name}`;
    if (shouldExcludeRelative(rel)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredTree(src, dst, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function runCommand(cmd, args, cwd) {
  const isWin = process.platform === 'win32';
  const execCmd = isWin ? 'cmd.exe' : cmd;
  const execArgs = isWin ? ['/c', cmd, ...args] : args;
  const r = spawnSync(execCmd, execArgs, { cwd, stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) {
    throw new Error(`命令执行失败 (${cmd} ${args.join(' ')})，退出码 ${r.status}`);
  }
}

function main() {
  console.log(`[Stage] 清理暂存目录：${STAGE_ROOT}`);
  fs.rmSync(STAGE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(STAGE_ROOT, { recursive: true });

  console.log('[Stage] 按白名单复制 core/、channels/、ai/ ...');
  copyFilteredTree(path.join(REPO_ROOT, 'core'), path.join(STAGE_ROOT, 'core'), 'core');
  copyFilteredTree(path.join(REPO_ROOT, 'channels'), path.join(STAGE_ROOT, 'channels'), 'channels');
  copyFilteredTree(path.join(REPO_ROOT, 'ai'), path.join(STAGE_ROOT, 'ai'), 'ai');

  // 在暂存目录重新生成最新三角色提示词产物
  console.log('[Stage] 编译三角色 SOUL 提示词产物...');
  const buildPromptsScript = path.join(STAGE_ROOT, 'ai', 'souls', 'build-prompts.js');
  const buildRes = spawnSync(process.execPath, [buildPromptsScript], { cwd: STAGE_ROOT, stdio: 'inherit', windowsHide: true });
  if (buildRes.status !== 0) {
    throw new Error(`build-prompts.js 执行失败，退出码 ${buildRes.status}`);
  }

const PRUNE_NODE_MODULE_DIRS = new Set(['test', 'tests', '__tests__', 'docs', 'doc', 'example', 'examples', '.github']);
const PRUNE_NODE_MODULE_FILE_RE = /\.(map|d\.ts|d\.mts|d\.cts|tsbuildinfo)$/i;

function pruneChannelNodeModules(nodeModulesDir) {
  let removedFiles = 0;
  let removedDirs = 0;
  let reclaimedBytes = 0;
  if (!fs.existsSync(nodeModulesDir)) {
    return { removedFiles, removedDirs, reclaimedBytes };
  }

  function sumDirBytes(dir) {
    let total = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) total += sumDirBytes(full);
      else if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore */ }
      }
    }
    return total;
  }

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (PRUNE_NODE_MODULE_DIRS.has(ent.name.toLowerCase())) {
          reclaimedBytes += sumDirBytes(full);
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs++;
        } else {
          walk(full);
        }
      } else if (ent.isFile() && PRUNE_NODE_MODULE_FILE_RE.test(ent.name)) {
        try { reclaimedBytes += fs.statSync(full).size; } catch { /* ignore */ }
        fs.unlinkSync(full);
        removedFiles++;
      }
    }
  }
  walk(nodeModulesDir);
  return { removedFiles, removedDirs, reclaimedBytes };
}

  // 在干净暂存目录预装带 package.json 的通道 SDK 生产依赖（钉钉 / 飞书 / 企微 / 微信）
  if (!SKIP_CHANNEL_INSTALL) {
    const channelsStage = path.join(STAGE_ROOT, 'channels');
    for (const entry of fs.readdirSync(channelsStage, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const chDir = path.join(channelsStage, entry.name);
      const pkgFile = path.join(chDir, 'package.json');
      if (!fs.existsSync(pkgFile)) continue;
      const hasLock = fs.existsSync(path.join(chDir, 'package-lock.json'));
      const installSubcmd = hasLock ? 'ci' : 'install';
      console.log(`[Stage] 为 channels/${entry.name} 安装生产依赖 (npm ${installSubcmd} --omit=dev --ignore-scripts)...`);
      runCommand('npm', [installSubcmd, '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], chDir);
      const pruned = pruneChannelNodeModules(path.join(chDir, 'node_modules'));
      if (pruned.removedFiles > 0 || pruned.removedDirs > 0) {
        const mb = (pruned.reclaimedBytes / (1024 * 1024)).toFixed(2);
        console.log(`[Stage] 精简 channels/${entry.name}/node_modules：移除 ${pruned.removedDirs} 个冗余目录、${pruned.removedFiles} 个映射/声明文件（释放 ${mb} MB）`);
      }
    }
  } else {
    console.log('[Stage] 已跳过通道 SDK 安装（--skip-channel-install）');
  }

  console.log('[Stage] 干净资源暂存完成。');
}

main();
