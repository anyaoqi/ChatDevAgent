#!/usr/bin/env node
// Weaver 插件管理与诊断 CLI（零外部依赖）
// 用法：
//   node weaver/cli.js list              查看全部通道/后端/任务源/扩展插件状态
//   node weaver/cli.js status            查看当前本机运行中的 weaver 服务状态
//   node weaver/cli.js install <channel> 为带 package.json 的通道插件安装独立依赖
//   node weaver/cli.js login <channel>   执行通道插件登录向导（如 wechat 扫码登录）

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CORE_DIR = __dirname;
const { loadWeaverEnv } = require('./src/env');
const { discoverPlugins, discoverSkillExtensions } = require('./src/plugin-utils');

loadWeaverEnv(CORE_DIR);
const config = require('./src/config');

function cmdList() {
  const pluginsDir = path.join(CORE_DIR, 'plugins');
  const channels = discoverPlugins(config.channelsDir, config.channelPluginDirs);
  const backends = discoverPlugins(config.runnersDir, config.backendPluginDirs);
  const trackers = discoverPlugins(path.join(pluginsDir, 'trackers'), config.trackerPluginDirs);
  const directExts = discoverPlugins(path.join(pluginsDir, 'extensions'), config.extensionPluginDirs);
  const seenExtIds = new Set(directExts.map((e) => e.id));
  const skillExts = discoverSkillExtensions(config.repoRoot).filter((e) => !seenExtIds.has(e.id));
  const extensions = [...directExts, ...skillExts];

  const plannedChannels = ['wechat', 'dingtalk', 'wecom', 'feishu'];
  const installedChannelIds = new Set(channels.map((c) => c.id));

  console.log('=== 1. 聊天工具插件 (channels/) ===');
  for (const c of channels) {
    const enabled = config.channels.includes(c.id) ? '已启用' : '未启用';
    const depState = !c.hasPkg ? '零依赖' : (c.hasNodeModules ? '依赖已装' : '待安装依赖 (cli.js install ' + c.id + ')');
    console.log(`  ✅ ${c.id.padEnd(12)} [${enabled}]  (${depState})`);
  }
  for (const pid of plannedChannels) {
    if (!installedChannelIds.has(pid)) {
      console.log(`  ⏳ ${pid.padEnd(12)} [规划中]  (尚未安装)`);
    }
  }

  console.log('\n=== 2. 本地 AI 运行时插件 (ai/runners/) ===');
  for (const b of backends) {
    const active = config.agentBackend === b.id ? '当前激活' : '可用';
    console.log(`  ✅ ${b.id.padEnd(12)} [${active}]`);
  }

  console.log('\n=== 3. 核心任务系统插件 (core/plugins/trackers/) ===');
  if (!trackers.length) {
    console.log('  ⏳ adev         [规划中]  (敏捷系统 adev-cli 插件，见 docs/多平台通道插件规划.md)');
  } else {
    for (const t of trackers) {
      const enabled = config.trackers.includes(t.id) ? '已启用' : '未启用';
      console.log(`  ✅ ${t.id.padEnd(12)} [${enabled}]`);
    }
  }

  console.log('\n=== 4. 核心行为扩展插件 (core/plugins/extensions/ + ai/plugin/skills/) ===');
  if (!extensions.length) {
    console.log('  （暂无已安装扩展，可在 core/plugins/extensions/ 添加，见 core/plugins/extensions/README.md）');
  } else {
    for (const e of extensions) {
      const enabled = config.extensions.includes(e.id) ? '已启用' : '未启用';
      const srcTag = e.source === 'skill' ? '  (Skill 声明扩展)' : '';
      console.log(`  ✅ ${e.id.padEnd(16)} [${enabled}]${srcTag}`);
    }
  }
}

async function cmdStatus() {
  const base = `http://127.0.0.1:${config.port}`;
  try {
    const health = await fetch(`${base}/local/health`).then((r) => r.json());
    const channels = await fetch(`${base}/local/channels`).then((r) => r.json());
    console.log(`[运行中] ${base}`);
    console.log(`  当前后端: ${health.backend}`);
    console.log(`  已启用通道: ${(health.channels || []).join(', ')}`);
    console.log(`  Webhook 路由: ${(channels.webhookRoutes || []).join(', ') || '无'}`);
    if (Array.isArray(health.agents) && health.agents.length) {
      console.log(`  开发 Agent (${health.agents.length}):`);
      for (const a of health.agents) {
        console.log(`    · ${a.id} (${a.name})  后端=${a.backend}  回调=${a.oaWebhook || '默认'}  单Agent并发=${a.maxConcurrent || '默认'}`);
      }
    }
    console.log(`  活跃开发任务: ${health.activeTasks ?? 0}  持有中锁: ${health.activeLocks ?? 0}  冲突策略: ${health.conflictStrategy || 'auto'}`);
    console.log(`  回推开关: ${health.pushEnabled ? '开启' : '关闭'}`);
    console.log(`  已记录会话数: ${health.knownGroups}`);
  } catch (e) {
    console.log(`[未运行] 无法连接 ${base}（${e.message}）。可双击 core/start.bat 或 core/start-bg.bat 启动。`);
    process.exitCode = 1;
  }
}

function cmdInstall(target) {
  if (!target) {
    console.error('用法: node core/cli.js install <channel-id>');
    process.exit(1);
  }
  const dir = path.join(config.channelsDir, target);
  const pkg = path.join(dir, 'package.json');
  if (!fs.existsSync(dir)) {
    console.error(`未找到通道插件目录: ${dir}`);
    process.exit(1);
  }
  if (!fs.existsSync(pkg)) {
    console.log(`通道插件 "${target}" 无需外部 npm 依赖（零依赖）。`);
    return;
  }
  console.log(`正在为通道插件 "${target}" 安装独立依赖（${dir}）...`);
  const r = spawnSync('npm', ['install', '--omit=dev'], { cwd: dir, stdio: 'inherit', shell: true });
  process.exit(r.status || 0);
}

async function cmdLogin(target) {
  if (!target) {
    console.error('用法: node core/cli.js login <channel-id>');
    process.exit(1);
  }
  const entry = path.join(config.channelsDir, target, 'index.js');
  if (!fs.existsSync(entry)) {
    console.error(`通道插件 "${target}" 尚未安装（未找到 ${entry}）。`);
    process.exit(1);
  }
  const mod = require(entry);
  if (typeof mod.login !== 'function') {
    console.log(`通道插件 "${target}" 无需单独扫码登录，请在 core/.env 配置对应环境变量后启动。`);
    return;
  }
  await mod.login(config);
}

// ── 多 Agent 防冲突：任务登记表与命名锁（通过本机运行中的 weaver 本地 API）──
function parseFlags(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) { flags[key] = true; } else {
        (flags[key] = flags[key] === undefined ? [] : [].concat(flags[key])).push(next);
        i++;
      }
    } else pos.push(a);
  }
  const one = (k) => (Array.isArray(flags[k]) ? flags[k][flags[k].length - 1] : flags[k]);
  return { pos, flags, one };
}

async function callApi(method, apiPath, body) {
  const base = `http://127.0.0.1:${config.port}`;
  const res = await fetch(base + apiPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function printJson(obj) { console.log(JSON.stringify(obj, null, 2)); }

async function cmdLock(sub, rest) {
  const { pos, one } = parseFlags(rest);
  if (sub === 'list') {
    printJson((await callApi('GET', '/local/locks')).data);
    return;
  }
  const name = pos[0];
  const owner = one('owner');
  if (!name || !owner || !['acquire', 'release', 'renew'].includes(sub)) {
    console.error('用法: lock acquire <name> --owner <任务ID> [--wait 秒] [--ttl 秒] | lock renew <name> --owner <任务ID> [--ttl 秒] | lock release <name> --owner <任务ID> | lock list');
    process.exit(2);
  }
  if (sub === 'release') {
    const { status, data } = await callApi('POST', '/local/lock/release', { name, owner });
    printJson(data);
    if (status >= 400) process.exitCode = 1;
    return;
  }
  if (sub === 'renew') {
    const { status, data } = await callApi('POST', '/local/lock/renew', { name, owner, ttlSec: Number(one('ttl') || 1800) });
    printJson(data);
    if (status >= 400) process.exitCode = 1;
    return;
  }
  // 短轮询等待：每次 HTTP 最多挂 15 秒，彻底规避 Node 5 分钟超时与幽灵占锁
  const totalWaitMs = Math.max(0, Number(one('wait') || 0)) * 1000;
  const ttlSec = Number(one('ttl') || 1800);
  const started = Date.now();
  const deadline = started + totalWaitMs;
  let last = { status: 409, data: { ok: false, error: 'locked' } };
  let lastLogAt = 0;

  while (true) {
    const remainSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const sliceSec = totalWaitMs > 0 ? Math.min(15, Math.max(1, remainSec)) : 0;
    last = await callApi('POST', '/local/lock/acquire', { name, owner, waitSec: sliceSec, ttlSec });
    if (last.status < 400 && last.data.ok) {
      printJson(last.data);
      return;
    }
    if (Date.now() >= deadline || (last.data.error !== 'locked' && last.data.error !== 'wait_timeout')) {
      printJson(last.data);
      process.exitCode = 1;
      return;
    }
    if (Date.now() - lastLogAt >= 30000) {
      lastLogAt = Date.now();
      console.error(`[锁等待] ${name} 正被 ${last.data.holder || '其他任务'} 持有，已等待 ${Math.round((Date.now() - started) / 1000)}s...`);
    }
  }
}

async function cmdWt(sub, rest) {
  const { pos, flags, one } = parseFlags(rest);
  if (sub === 'open') {
    const body = {
      taskId: one('task') || '',
      externalId: one('external-id') || '',
      agentId: one('agent') || '_default',
      channel: one('channel') || config.defaultChannel,
      chatId: one('chat') || '',
      summary: one('summary') || '',
      repo: one('repo') || pos[0] || '',
      type: one('type') || 'feature',
      desc: one('desc') || '',
      branch: one('branch') || '',
      existingBranch: one('existing-branch') || '',
      baseBranch: one('base') || 'master',
      module: one('module') || '',
      version: one('version') || '',
      user: one('user') || '',
      waitSec: 20,
    };
    const { status, data } = await callApi('POST', '/local/wt/open', body);
    printJson(data);
    if (status >= 400 || !data.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'register') {
    const body = {
      taskId: one('task') || '',
      externalId: one('external-id') || '',
      agentId: one('agent') || '_default',
      channel: one('channel') || config.defaultChannel,
      chatId: one('chat') || '',
      summary: one('summary') || '',
      repo: one('repo') || '',
      worktreePath: one('path') || pos[0] || '',
      branch: one('branch') || '',
    };
    const { status, data } = await callApi('POST', '/local/wt/register', body);
    printJson(data);
    if (status >= 400 || !data.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'check') {
    const qs = new URLSearchParams();
    if (one('task')) qs.set('taskId', one('task'));
    if (one('repo') || pos[0]) qs.set('repo', one('repo') || pos[0]);
    const { status, data } = await callApi('GET', `/local/wt/check?${qs.toString()}`);
    printJson(data);
    if (status >= 400 || !data.ok) process.exitCode = 1;
    else if (data.hasConflicts) {
      console.error('⚠️ 检测到跨任务/跨 Worktree 真实改动文件冲突，请先停下并同步人工确认！');
      process.exitCode = 3;
    }
    return;
  }
  if (sub === 'merge-test') {
    const totalWaitMs = Math.max(0, Number(one('wait') ?? 600)) * 1000;
    const deadline = Date.now() + totalWaitMs;
    const payload = {
      taskId: one('task') || '',
      repo: one('repo') || pos[0] || '',
      branch: one('branch') || '',
      targetBranch: one('target') || 'test',
      push: !flags['no-push'],
      dryRun: Boolean(flags['dry-run']),
      waitSec: 15,
    };
    while (true) {
      const { status, data } = await callApi('POST', '/local/wt/merge-test', payload);
      if (data.ok) {
        printJson(data);
        return;
      }
      if (data.error === 'lock_busy' && Date.now() < deadline) {
        console.error(`[合并等待] merge:${payload.repo || '?'} 正被 ${data.lockError?.holder || '其他任务'} 占用，继续排队...`);
        continue;
      }
      printJson(data);
      process.exitCode = data.error === 'merge_conflict' ? 4 : 1;
      return;
    }
  }
  if (sub === 'close') {
    const taskId = one('task') || pos[0] || '';
    const { status, data } = await callApi('POST', '/local/wt/close', {
      taskId,
      status: flags.abandon ? 'abandoned' : 'done',
      removeWorktree: Boolean(flags['remove-worktree']),
      force: Boolean(flags.force),
    });
    printJson(data);
    if (status >= 400 || !data.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'gc') {
    const apply = Boolean(flags.apply);
    const repo = one('repo') || pos[0] || '';
    // 若本地服务未运行，也可直接本地实例化 workspaceManager 执行，避免依赖服务存活
    let data;
    try {
      const res = await callApi('POST', '/local/wt/gc', { apply, dryRun: !apply, repo });
      data = res.data;
    } catch {
      const { createGroupManager } = require('./src/groups');
      const { createAgentManager } = require('./src/agents');
      const { createTaskRegistry } = require('./src/tasks');
      const { createLockManager } = require('./src/locks');
      const { createWorkspaceManager } = require('./src/workspace');
      const wm = createWorkspaceManager({
        config,
        groupManager: createGroupManager(config),
        agentManager: createAgentManager(config),
        taskRegistry: createTaskRegistry(config),
        lockManager: createLockManager(),
      });
      data = await wm.gcWorktrees({ dryRun: !apply, repo });
    }
    printJson(data);
    if (!data.ok) process.exitCode = 1;
    return;
  }
  console.error('用法: wt open|register|check|merge-test|close|gc ...');
  process.exit(2);
}

async function cmdTask(sub, rest) {
  const { pos, flags, one } = parseFlags(rest);
  if (sub === 'list') {
    const q = new URLSearchParams({ status: one('status') || 'active' });
    if (one('agent')) q.set('agent', one('agent'));
    printJson((await callApi('GET', `/local/tasks?${q}`)).data);
    return;
  }
  const id = pos[0];
  if (!id) {
    console.error('用法: task list | task update <任务ID> [--branch x] [--worktree 仓库=路径] | task files <任务ID> <路径...> | task done|abandon <任务ID>');
    process.exit(2);
  }
  const body = { id };
  if (sub === 'update') {
    if (one('branch')) body.branch = one('branch');
    const wts = [].concat(flags.worktree || []).filter((s) => typeof s === 'string');
    if (wts.length) {
      body.worktrees = {};
      for (const w of wts) { const i = w.indexOf('='); if (i > 0) body.worktrees[w.slice(0, i)] = w.slice(i + 1); }
    }
  } else if (sub === 'files') {
    body.files = pos.slice(1);
  } else if (sub === 'done') {
    body.status = 'done';
  } else if (sub === 'abandon') {
    body.status = 'abandoned';
  } else {
    console.error(`未知 task 子命令: ${sub}`);
    process.exit(2);
  }
  const { status, data } = await callApi('POST', '/local/task/update', body);
  printJson(data);
  if (status >= 400) process.exitCode = 1;
  else if (data.overlaps && data.overlaps.length) {
    console.error('⚠️ 检测到与其他进行中任务的文件重叠，请先停下并等人工确认。');
    process.exitCode = 3;
  }
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case 'list':
    case 'ls':
      cmdList();
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'install':
      cmdInstall(arg);
      break;
    case 'login':
      await cmdLogin(arg);
      break;
    case 'lock':
      await cmdLock(arg, process.argv.slice(4));
      break;
    case 'task':
      await cmdTask(arg, process.argv.slice(4));
      break;
    case 'wt':
      await cmdWt(arg, process.argv.slice(4));
      break;
    case 'gc':
      await cmdWt('gc', process.argv.slice(3));
      break;
    default:
      console.log('ChatDevAgent 核心管理 CLI');
      console.log('用法:');
      console.log('  node core/cli.js list              查看全部三层插件状态');
      console.log('  node core/cli.js status            查看运行中核心服务状态');
      console.log('  node core/cli.js install <channel> 安装通道插件独立依赖');
      console.log('  node core/cli.js login <channel>   执行通道插件登录向导（如 wechat）');
      console.log('  node core/cli.js lock acquire|renew|release|list ...    仓库锁（短轮询无超时）');
      console.log('  node core/cli.js task list|update|files|done|abandon    任务登记表');
      console.log('  node core/cli.js wt open|register|check|merge-test|close|gc 托管 Worktree、冲突检测与自动回收');
      console.log('  node core/cli.js gc [--apply] [--repo <name>]           预览(默认)或立即回收闲置安全 Worktree');
  }
}

main().catch((e) => {
  console.error('[ERROR]', e.message);
  process.exit(1);
});
