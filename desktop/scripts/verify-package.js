#!/usr/bin/env node
// 安装包与解包资源检查脚本（桌面端建设方案 V2.1 §9.2 & A12）：
// 1. 检查 build-stage/ 与 release/win-unpacked/resources/（以及 app.asar 列表）
// 2. 确认必需的运行时资产、SOUL 产物与通道 SDK 全部就位
// 3. 确认绝无个人配置、敏感凭证、聊天历史、.git、测试文件或私人本机路径残留
// 4. 为 release/ 下生成的安装包写入 SHA256SUMS.txt 校验清单

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const STAGE_ROOT = path.join(DESKTOP_DIR, 'build-stage');
const RELEASE_DIR = path.join(DESKTOP_DIR, 'release');
const UNPACKED_RESOURCES = path.join(RELEASE_DIR, 'win-unpacked', 'resources');

const FORBIDDEN_FILENAMES = new Set([
  'secrets.env',
  'local.env',
  '.env',
  '.env.local',
  'agents.json',
  'groups.json',
  'desktop.json',
  'agent-sessions.json',
  'agent-group-history.json',
  'group-tokens.json',
  'oa-runtime-meta.json',
  'tasks.json',
  'mira-watches.json',
  'product-requirements.json',
  'agent-requests.jsonl',
  'agent-replies.jsonl',
  'wechat-auth.json',
  'dingtalk-webhooks.json',
  'mcp-config.generated.json',
  '.local-api-token',
]);

const FORBIDDEN_PATTERNS = [
  /D:\\Project/i,
  /\byaoqi\b/i,
  /耀琪/,
  /北辰/,
  /先锋/,
  /如意/,
];

function loadLocalSecretsForGuard() {
  const out = [];
  const candidates = [
    path.join(REPO_ROOT, 'core', 'config', 'secrets.env'),
    path.join(REPO_ROOT, 'core', 'config', 'local.env'),
    path.join(REPO_ROOT, 'core', '.env'),
  ];
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue;
    try {
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
        if (!m) continue;
        const val = m[2].trim().replace(/^["']|["']$/g, '');
        if (/(?:SECRET|TOKEN|PASSWORD|KEY)/i.test(m[1]) && val.length >= 8) {
          out.push(val);
        }
      }
    } catch {
      // 忽略
    }
  }
  return out;
}

function scanRuntimeTree(rootDir, label, localSecrets) {
  const errors = [];
  if (!fs.existsSync(rootDir)) {
    errors.push(`[${label}] 目录不存在：${rootDir}`);
    return { errors, fileCount: 0 };
  }

  const requiredPaths = [
    'core/index.js',
    'core/cli.js',
    'core/src/configuration/index.js',
    'core/src/configuration/template.js',
    'core/config/example/app.example.json',
    'core/config/example/agents.example.json',
    'core/config/example/groups.example.json',
    'channels/index.js',
    'channels/weaver-oa/index.js',
    'channels/dingtalk/node_modules',
    'channels/feishu/node_modules',
    'channels/wecom/node_modules',
    'channels/wechat/node_modules',
    'ai/runners/mira.js',
    'ai/runners/openbot.js',
    'ai/souls/dist/developer-lite.md',
    'ai/souls/dist/product-lite.md',
    'ai/souls/dist/agile-lite.md',
    'ai/plugin/mcp/weaver-mcp.js',
  ];
  for (const rel of requiredPaths) {
    if (!fs.existsSync(path.join(rootDir, rel))) {
      errors.push(`[${label}] 缺少必要运行时文件或依赖：${rel}`);
    }
  }

  let fileCount = 0;
  function walk(dir, inNodeModules = false) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');

      if (entry.name === '.git') {
        errors.push(`[${label}] 发现残留 .git 目录：${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (!inNodeModules && ['data', 'logs', 'backups', 'worktrees'].includes(entry.name)) {
          errors.push(`[${label}] 发现残留运行时目录：${rel}`);
          continue;
        }
        walk(full, inNodeModules || entry.name === 'node_modules');
        continue;
      }
      if (!entry.isFile()) continue;
      fileCount++;

      if (!inNodeModules) {
        if (FORBIDDEN_FILENAMES.has(entry.name) && !rel.includes('/example/')) {
          errors.push(`[${label}] 发现禁止打包的个人/运行时文件：${rel}`);
        }
        if (/\.test\.js$/i.test(entry.name)) {
          errors.push(`[${label}] 发现测试文件未排除：${rel}`);
        }
        if (/\.(js|mjs|cjs|json|md|txt|bat|ps1|env|yml|yaml|html|css)$/i.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          // scheduler.js 注释中的泛化路径提示跳过外，其余不允许私人标识或个人盘符
          const isCommentOnly = rel === 'ai/plugin/skills/autofix-patrol/scripts/scheduler.js';
          if (!isCommentOnly) {
            for (const re of FORBIDDEN_PATTERNS) {
              if (re.test(text)) {
                errors.push(`[${label}] 在 ${rel} 检测到私人路径或标识匹配 ${re}`);
              }
            }
          }
          for (const sec of localSecrets) {
            if (text.includes(sec)) {
              errors.push(`[${label}] 在 ${rel} 检测到本机密钥原文泄露！`);
            }
          }
        }
      }
    }
  }
  walk(rootDir, false);
  return { errors, fileCount };
}

function checkAppAsar(asarPath) {
  const errors = [];
  if (!fs.existsSync(asarPath)) {
    errors.push(`[app.asar] 缺失打包文件：${asarPath}`);
    return errors;
  }
  const asarStat = fs.statSync(asarPath);
  if (asarStat.size > 5 * 1024 * 1024) {
    const mb = (asarStat.size / (1024 * 1024)).toFixed(2);
    errors.push(`[app.asar] 体积异常过大（${mb} MB > 5 MB），疑似混入多余 node_modules`);
  }
  try {
    const asar = require('@electron/asar');
    const files = asar.listPackage(asarPath);
    for (const f of files) {
      const norm = String(f || '').replace(/\\/g, '/');
      if (/(?:^|\/)node_modules\//i.test(norm)) {
        errors.push(`[app.asar] 发现不应打包进 asar 的 node_modules 条目：${norm}`);
        break;
      }
      if (/\.test\.js$/i.test(norm)) {
        errors.push(`[app.asar] 发现未排除的测试文件：${norm}`);
      }
      if (/\/(secrets\.env|local\.env|\.env|agents\.json|groups\.json)$/i.test(norm)) {
        errors.push(`[app.asar] 发现禁止包含的配置文件：${norm}`);
      }
    }
    const mb = (asarStat.size / (1024 * 1024)).toFixed(2);
    console.log(`[Verify] app.asar 检查完成（共 ${files.length} 条目，${mb} MB）`);
  } catch (e) {
    errors.push(`[app.asar] 无法读取包内容：${e.message}`);
  }
  return errors;
}

function writeReleaseChecksums() {
  if (!fs.existsSync(RELEASE_DIR)) return;
  const files = fs.readdirSync(RELEASE_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && /\.(exe|msi|zip|blockmap)$/i.test(d.name))
    .map((d) => d.name)
    .sort();
  if (!files.length) return;
  const lines = [];
  for (const name of files) {
    const buf = fs.readFileSync(path.join(RELEASE_DIR, name));
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    lines.push(`${hash}  ${name}`);
  }
  const outPath = path.join(RELEASE_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
  console.log(`[Verify] 已生成校验文件：${outPath}`);
}

function main() {
  const requireUnpacked = process.argv.includes('--require-unpacked');
  const localSecrets = loadLocalSecretsForGuard();
  const allErrors = [];

  const stageRes = scanRuntimeTree(STAGE_ROOT, 'build-stage', localSecrets);
  allErrors.push(...stageRes.errors);
  console.log(`[Verify] build-stage 检查完成（扫描 ${stageRes.fileCount} 个文件）`);

  if (fs.existsSync(UNPACKED_RESOURCES)) {
    const unpackedRes = scanRuntimeTree(UNPACKED_RESOURCES, 'win-unpacked/resources', localSecrets);
    allErrors.push(...unpackedRes.errors);
    console.log(`[Verify] win-unpacked/resources 检查完成（扫描 ${unpackedRes.fileCount} 个文件）`);
    allErrors.push(...checkAppAsar(path.join(UNPACKED_RESOURCES, 'app.asar')));
  } else if (requireUnpacked) {
    allErrors.push(`[win-unpacked] 未找到已打包目录：${UNPACKED_RESOURCES}`);
  }

  if (allErrors.length > 0) {
    console.error('\n[Verify] 发现以下问题：');
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  writeReleaseChecksums();
  console.log('[Verify] 全部打包资源与泄露检查通过（0 异常）。');
}

main();
