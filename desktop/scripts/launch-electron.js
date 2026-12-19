#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const desktopDir = path.resolve(__dirname, '..');
const rendererIndex = path.join(desktopDir, 'dist', 'renderer', 'index.html');
const electronPath = require('electron');

if (!process.env.CHATDEV_RENDERER_URL && !fs.existsSync(rendererIndex)) {
  console.log('[Desktop] 未检测到渲染层构建产物，先执行 npm run build:renderer ...');
  const buildRes = spawnSync('npm', ['run', 'build:renderer'], {
    cwd: desktopDir,
    stdio: 'inherit',
    shell: true,
  });
  if (buildRes.status !== 0) {
    process.exit(buildRes.status || 1);
  }
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const args = ['.', ...process.argv.slice(2)];
const child = spawn(electronPath, args, {
  cwd: desktopDir,
  env: cleanEnv,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
