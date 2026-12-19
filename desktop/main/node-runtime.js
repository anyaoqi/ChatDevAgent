const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function verifyNodeBinary(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return null;
  // 排除 Electron 自身可执行文件
  if (/electron\.exe$/i.test(path.basename(candidate))) return null;
  try {
    const r = spawnSync(candidate, ['-v'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r.status === 0 && /^v\d+\.\d+\.\d+/.test(String(r.stdout || '').trim())) {
      return {
        execPath: candidate,
        version: String(r.stdout || '').trim(),
      };
    }
  } catch {
    // 忽略不可执行路径
  }
  return null;
}

/**
 * 按桌面端建设方案 V2.1 §6.4 / §9.2：
 * 优先探测并复用本机已安装的 node.exe，确保 ai/runners/openbot.js 的 process.execPath 指向标准 Node；
 * 若未检测到系统 Node，再回退到当前 Electron 可执行文件 + ELECTRON_RUN_AS_NODE=1。
 */
function resolveCoreNodeRuntime(options = {}) {
  if (options.override) return options.override;

  const candidates = [];
  if (process.env.CHATDEV_NODE_PATH) {
    candidates.push(process.env.CHATDEV_NODE_PATH.trim());
  }

  if (process.platform === 'win32') {
    const whereRes = spawnSync('where.exe', ['node'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (whereRes.status === 0) {
      for (const line of String(whereRes.stdout || '').split(/\r?\n/)) {
        const p = line.trim();
        if (p && p.toLowerCase().endsWith('.exe')) candidates.push(p);
      }
    }
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const nvmSymlink = process.env.NVM_SYMLINK || '';
    candidates.push(
      path.join(pf, 'nodejs', 'node.exe'),
      path.join(pf86, 'nodejs', 'node.exe'),
      nvmSymlink ? path.join(nvmSymlink, 'node.exe') : '',
    );
  } else {
    const whichRes = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 3000 });
    if (whichRes.status === 0 && whichRes.stdout.trim()) {
      candidates.push(whichRes.stdout.trim());
    }
  }

  // 如果当前进程本身就是标准 node（例如单元测试环境），也可以直接复用
  if (!process.versions.electron) {
    candidates.push(process.execPath);
  }

  const seen = new Set();
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = path.resolve(raw);
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const verified = verifyNodeBinary(norm);
    if (verified) {
      return {
        execPath: verified.execPath,
        version: verified.version,
        mode: 'system-node',
        envOverlay: {},
      };
    }
  }

  return {
    execPath: process.execPath,
    version: `v${process.versions.node}`,
    mode: 'electron-node',
    envOverlay: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

module.exports = {
  resolveCoreNodeRuntime,
};
