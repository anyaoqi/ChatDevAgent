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
const {
  getDefaultDesktopHome,
  resolveHomeContext,
  readConfiguration,
  previewConfigLayoutMigration,
  migrateConfigLayout,
} = require('./src/configuration');
const { loadWeaverEnv } = require('./src/env');
const { SAFE_PLUGIN_ID_RE, discoverPlugins, discoverSkillExtensions } = require('./src/plugin-utils');
const { resolveDirectWindowsCommand } = require('./src/utils');
const { readLocalApiToken } = require('./src/local-auth');

const homeCtx = resolveHomeContext({ coreDir: CORE_DIR });
loadWeaverEnv(homeCtx.homeDir);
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

function getLocalAuthHeaders(includeJson = false, extraDataDirs = []) {
  const defaultDesktopHome = getDefaultDesktopHome();
  const tok = readLocalApiToken(
    [
      ...(Array.isArray(extraDataDirs) ? extraDataDirs : []),
      config.dataDir,
      homeCtx?.homeDir ? path.join(homeCtx.homeDir, 'data') : '',
      defaultDesktopHome ? path.join(defaultDesktopHome, 'data') : '',
    ],
    { port: config.port },
  );
  const headers = {};
  if (includeJson) headers['Content-Type'] = 'application/json';
  if (tok.token) headers.Authorization = `Bearer ${tok.token}`;
  return headers;
}

async function cmdStatus() {
  const base = `http://127.0.0.1:${config.port}`;
  try {
    const healthRes = await fetch(`${base}/local/health`);
    const health = await healthRes.json();
    if (!healthRes.ok) {
      throw new Error(health.error || `HTTP ${healthRes.status}`);
    }
    const authHeaders = getLocalAuthHeaders(
      false,
      health?.homeDir ? [path.join(String(health.homeDir), 'data')] : [],
    );
    const channelsRes = await fetch(`${base}/local/channels`, { headers: authHeaders });
    const channels = await channelsRes.json();
    if (!channelsRes.ok) {
      throw new Error(channels.error || `HTTP ${channelsRes.status}`);
    }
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

function resolveSafeChannelDir(target) {
  const cleanTarget = String(target || '').trim();
  if (!SAFE_PLUGIN_ID_RE.test(cleanTarget)) {
    return { ok: false, error: `非法的通道插件标识: ${target}` };
  }
  const baseRoot = path.resolve(config.channelsDir);
  const dir = path.resolve(baseRoot, cleanTarget);
  if (!dir.startsWith(baseRoot + path.sep)) {
    return { ok: false, error: `通道插件路径越界: ${target}` };
  }
  return { ok: true, id: cleanTarget, dir };
}

function cmdInstall(target) {
  if (!target) {
    console.error('用法: node core/cli.js install <channel-id>');
    process.exit(1);
  }
  const checked = resolveSafeChannelDir(target);
  if (!checked.ok) {
    console.error(checked.error);
    process.exit(1);
  }
  const dir = checked.dir;
  const pkg = path.join(dir, 'package.json');
  if (!fs.existsSync(dir)) {
    console.error(`未找到通道插件目录: ${dir}`);
    process.exit(1);
  }
  if (!fs.existsSync(pkg)) {
    console.log(`通道插件 "${checked.id}" 无需外部 npm 依赖（零依赖）。`);
    return;
  }
  console.log(`正在为通道插件 "${checked.id}" 安装独立依赖（${dir}）...`);
  const npmCmd = process.platform === 'win32'
    ? resolveDirectWindowsCommand('npm')
    : { command: 'npm', prefixArgs: [], unwrapped: true };
  if (!npmCmd.unwrapped) {
    console.error('无法解析 npm 可执行文件（已禁止通过 cmd.exe 执行）');
    process.exit(1);
  }
  const hasLock = fs.existsSync(path.join(dir, 'package-lock.json'));
  const installSubcmd = hasLock ? 'ci' : 'install';
  const r = spawnSync(
    npmCmd.command,
    [...npmCmd.prefixArgs, installSubcmd, '--omit=dev', '--ignore-scripts'],
    { cwd: dir, stdio: 'inherit', shell: false },
  );
  process.exit(r.status === null ? 1 : r.status);
}

async function cmdLogin(target) {
  if (!target) {
    console.error('用法: node core/cli.js login <channel-id>');
    process.exit(1);
  }
  const checked = resolveSafeChannelDir(target);
  if (!checked.ok) {
    console.error(checked.error);
    process.exit(1);
  }
  const entry = path.join(checked.dir, 'index.js');
  if (!fs.existsSync(entry)) {
    console.error(`通道插件 "${checked.id}" 尚未安装（未找到 ${entry}）。`);
    process.exit(1);
  }
  const mod = require(entry);
  if (typeof mod.login !== 'function') {
    console.log(`通道插件 "${checked.id}" 无需单独扫码登录，请在 config/app.json 与 config/secrets.env 配置对应参数后启动。`);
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
  const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || 'GET').toUpperCase());
  const res = await fetch(base + apiPath, {
    method,
    headers: getLocalAuthHeaders(isMutating),
    body: isMutating ? JSON.stringify(body ?? {}) : undefined,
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
      baseBranch: one('base') || '',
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
      targetBranch: one('target') || '',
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

async function cmdReq(sub, rest) {
  const { createProductStore } = require('./src/product');
  const store = createProductStore(config);
  const { pos, flags, one } = parseFlags(rest);

  function listArg(name) {
    const v = flags[name];
    if (v === undefined) return undefined;
    return Array.isArray(v) ? v : [v];
  }

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log('产品需求池 CLI（产品助手工作流）');
    console.log('用法:');
    console.log('  node core/cli.js req list [--open] [--status draft|clarifying|ready|dispatched|closed] [--project OORS] [--keyword x] [--json]');
    console.log('  node core/cli.js req show <需求ID> [--json]');
    console.log('  node core/cli.js req create --title "标题" [--project OORS] [--type REQUIREMENT|BUG] [--priority NORMAL]');
    console.log('        [--description "背景/描述"] [--criteria "验收标准1" --criteria "验收标准2"] [--owner "负责人"]');
    console.log('        [--chat <群ID>] [--chat-name "群名"] [--sender-name "发送人"] [--source OA] [--status draft|clarifying|ready]');
    console.log('  node core/cli.js req find [--title "标题"] [--project OORS] [--keyword "关键词"] [--json]   查重相似需求');
    console.log('  node core/cli.js req update <需求ID> [--title ...] [--description ...] [--project ...] [--owner ...] [--priority ...]');
    console.log('        [--status ...] [--add-criteria "..." ...] [--set-criteria "..." ...] [--note "..."]');
    console.log('  node core/cli.js req dispatch <需求ID> [--tracker adev] [--task-type 其他] [--assignee-id 15]  创建敏捷系统通用任务（generic-tasks）并回写外部 ID');
    console.log('  node core/cli.js req close <需求ID> [--reason "..."]');
    return;
  }

  const asJson = Boolean(flags.json) || Boolean(flags.json === true);
  const out = (obj) => {
    if (asJson) { printJson(obj); return; }
    if (obj.ok === false) { console.error(obj.error || '操作失败'); return; }
    if (obj.items) {
      if (!obj.items.length) { console.log('需求池为空（或没有匹配的需求）。'); return; }
      for (const it of obj.items) {
        const ext = it.externalCode || it.externalId ? ` -> ${it.externalSystem || 'adev'} ${it.externalCode || it.externalId}` : '';
        const crit = (it.acceptanceCriteria || []).length;
        console.log(`${it.id} [${it.status}] ${it.title}${it.project ? ` (${it.project})` : ''} r${it.revision || 1} 标准${crit}条${ext}`);
      }
      return;
    }
    if (obj.item) {
      console.log(store.summarize(obj.item));
      if (obj.similar && obj.similar.length) {
        console.log('\n可能重复/关联的需求：');
        for (const s of obj.similar) {
          const it = s.item || s;
          console.log(`  · ${it.id} ${it.title} (${it.status}, 相似度 ${s.score ?? '-'})`);
        }
      }
      return;
    }
    if (obj.message) console.log(obj.message);
  };

  if (sub === 'list' || sub === 'ls') {
    const items = store.list({
      open: Boolean(flags.open),
      status: one('status') || '',
      project: one('project') || '',
      keyword: one('keyword') || '',
      limit: Number(one('limit') || 0),
    });
    out({ ok: true, items });
    return;
  }

  if (sub === 'show') {
    const item = store.get(pos[0] || one('id') || '');
    if (!item) { out({ ok: false, error: `未找到需求: ${pos[0] || one('id') || ''}` }); process.exitCode = 1; return; }
    out({ ok: true, item });
    return;
  }

  if (sub === 'find') {
    const similar = store.findSimilar({
      title: one('title') || '',
      project: one('project') || '',
      keyword: one('keyword') || one('description') || '',
    }, { limit: Number(one('limit') || 5) });
    if (asJson) printJson({ ok: true, similar });
    else {
      if (!similar.length) console.log('未找到相似需求。');
      else for (const s of similar) console.log(`${s.item.id} ${s.item.title} [${s.item.status}] (${s.item.project || '-'}) 相似度 ${s.score}`);
    }
    return;
  }

  if (sub === 'create' || sub === 'new') {
    let payload = {};
    if (one('data')) {
      try { payload = JSON.parse(one('data')); } catch { out({ ok: false, error: '--data 必须是合法 JSON' }); process.exitCode = 1; return; }
    }
    const criteria = [
      ...(payload.acceptanceCriteria || payload.criteria || []),
      ...(listArg('criteria') || []),
      ...(listArg('acceptance-criteria') || []),
    ];
    const input = {
      ...payload,
      title: one('title') || payload.title,
      project: one('project') || payload.project,
      type: one('type') || payload.type,
      priority: one('priority') || payload.priority,
      description: one('description') || one('desc') || payload.description,
      criteria,
      owner: one('owner') || one('assignee') || payload.owner,
      status: one('status') || payload.status,
      channel: one('channel') || payload.channel || 'weaver-oa',
      chatId: one('chat') || one('chat-id') || payload.chatId,
      chatName: one('chat-name') || payload.chatName,
      senderId: one('sender-id') || payload.senderId,
      senderName: one('sender-name') || payload.senderName,
      message: one('message') || payload.message,
      note: one('note') || payload.note,
      relatedTaskId: one('related-task') || payload.relatedTaskId,
    };
    try {
      const item = store.create(input);
      const similar = store.findSimilar({ title: item.title, project: item.project, keyword: item.description });
      out({
        ok: true,
        item,
        similar: similar.filter((s) => s.item.id !== item.id),
        message: `已创建需求 ${item.id}：${item.title}（${item.status}，验收标准 ${item.acceptanceCriteria.length} 条）`,
      });
    } catch (e) {
      out({ ok: false, error: e.message });
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'update' || sub === 'edit') {
    const id = pos[0] || one('id');
    if (!id) { out({ ok: false, error: '缺少需求ID' }); process.exitCode = 1; return; }
    const patch = {};
    for (const k of ['title', 'description', 'project', 'owner', 'priority', 'status', 'note', 'related-task']) {
      const v = one(k);
      if (v !== undefined) patch[k === 'related-task' ? 'relatedTaskId' : k] = v;
    }
    if (one('desc') !== undefined && patch.description === undefined) patch.description = one('desc');
    if (one('assignee') !== undefined && patch.owner === undefined) patch.owner = one('assignee');
    const add = [...(listArg('add-criteria') || []), ...(listArg('criteria') || [])];
    if (add.length) patch.addCriteria = add;
    if (listArg('set-criteria')) patch.setCriteria = listArg('set-criteria');
    if (listArg('remove-criteria')) patch.removeCriteria = listArg('remove-criteria');
    try {
      const item = store.update(id, patch);
      out({ ok: true, item, message: `已更新需求 ${item.id}（r${item.revision || 1}，状态 ${item.status}）` });
    } catch (e) {
      out({ ok: false, error: e.message });
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'close') {
    const id = pos[0] || one('id');
    if (!id) { out({ ok: false, error: '缺少需求ID' }); process.exitCode = 1; return; }
    try {
      const item = store.close(id, one('reason') || one('note') || '');
      out({ ok: true, item, message: `已关闭需求 ${item.id}` });
    } catch (e) {
      out({ ok: false, error: e.message });
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'dispatch') {
    const id = pos[0] || one('id');
    if (!id) { out({ ok: false, error: '缺少需求ID' }); process.exitCode = 1; return; }
    const item = store.get(id);
    if (!item) { out({ ok: false, error: `未找到需求: ${id}` }); process.exitCode = 1; return; }
    if (item.status === 'dispatched' && item.externalId) {
      out({ ok: true, item, message: `需求 ${item.id} 已派发过：${item.externalSystem || 'adev'} ${item.externalCode || item.externalId}` });
      return;
    }
    if (!Array.isArray(item.acceptanceCriteria) || !item.acceptanceCriteria.length) {
      out({ ok: false, error: `需求 ${item.id} 缺少验收标准，请先用 req update ${item.id} --add-criteria "..." 补齐` });
      process.exitCode = 1;
      return;
    }
    const trackerId = one('tracker') || 'adev';
    let tracker = null;
    try {
      const { createTrackerRegistry } = require('./plugins/trackers');
      const reg = createTrackerRegistry(config);
      reg.loadEnabled();
      tracker = reg.get(trackerId);
    } catch { /* 未启用时直接使用内置 adev 实例 */ }
    if (!tracker && trackerId === 'adev') {
      tracker = require('./plugins/trackers/adev').create(config);
    }
    if (!tracker || typeof tracker.createRequirement !== 'function') {
      out({ ok: false, error: `任务系统插件 ${trackerId} 不支持创建需求` });
      process.exitCode = 1;
      return;
    }
    let res;
    try {
      res = await tracker.createRequirement({
        title: item.title,
        project: one('project') || item.project,
        description: item.description,
        type: item.type,
        priority: item.priority,
        acceptanceCriteria: item.acceptanceCriteria,
        taskType: one('task-type') || '其他',
        subdomain: one('subdomain') || '',
        plannedStart: one('planned-start') || '',
        plannedEnd: one('planned-end') || '',
        storyPoints: one('story-points') !== undefined ? Number(one('story-points')) : 1,
        assigneeId: one('assignee-id') !== undefined ? one('assignee-id') : undefined,
      });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    if (!res || !res.ok) {
      out({ ok: false, error: `派发失败: ${res?.error || '未知错误'}` });
      process.exitCode = 1;
      return;
    }
    const extRef = res.id ? `#${res.id}` : (res.code || '已创建');
    const updated = store.markDispatched(item.id, {
      externalSystem: trackerId,
      externalId: res.id || '',
      externalCode: res.code || '',
      note: `已派发到 ${trackerId}（通用任务）: ${extRef}`,
    });
    out({
      ok: true,
      item: updated,
      external: { system: trackerId, id: res.id || '', code: res.code || '', stdout: res.stdout || '' },
      message: `已派发需求 ${updated.id} 到 ${trackerId}（通用任务 ${extRef}）`,
    });
    return;
  }

  out({ ok: false, error: `未知 req 子命令: ${sub}（运行 node core/cli.js req help 查看用法）` });
  process.exitCode = 2;
}

async function cmdConfig(sub, args = []) {
  const action = String(sub || 'status').trim().toLowerCase();
  const hasFlag = (name) => args.includes(`--${name}`);

  if (action === 'status' || action === 'show') {
    const snap = readConfiguration(homeCtx.homeDir, { includePreviews: false });
    console.log(`数据根目录: ${snap.homeDir}`);
    console.log(`配置目录:   ${snap.configDir}`);
    console.log(`当前布局:   ${snap.layout}${snap.needsMigration ? '（可迁移到统一 config/ 目录）' : ''}`);
    if (snap.legacyFilesPresent.length > 0) {
      console.log(`待整理旧文件: ${snap.legacyFilesPresent.join(', ')}`);
    }
    console.log('\n配置文件路径:');
    for (const [key, label] of [
      ['app', '应用配置'],
      ['secrets', '敏感凭证'],
      ['local', '本机覆盖'],
      ['agents', '连接绑定'],
      ['groups', '群与项目'],
      ['desktop', '桌面偏好'],
    ]) {
      const f = snap.files[key];
      const flag = f?.exists ? '已存在' : '未创建';
      console.log(`  - ${label} (${f?.relativePath || key}): [${flag}] ${f?.path || ''}`);
    }
    return;
  }

  if (action === 'migrate') {
    const dryRun = hasFlag('dry-run') || hasFlag('preview');
    const keepLegacy = hasFlag('keep-legacy');
    const preview = previewConfigLayoutMigration(homeCtx.homeDir);

    if (!preview.needed) {
      console.log(`[Config] 当前目录 (${preview.homeDir}) 已使用统一 config/ 布局或尚无旧版配置，无需迁移。`);
      return;
    }

    console.log(`待迁移旧文件: ${preview.legacyFiles.join(', ')}`);
    console.log(`目标配置目录: ${preview.configDir}`);
    if (preview.plan.length > 0) {
      console.log('\n迁移拆分计划:');
      for (const item of preview.plan) {
        console.log(`  • ${item.from} -> ${item.to} [${item.action}]：${item.detail}`);
      }
    }
    for (const w of preview.warnings) console.log(`  [提示] ${w}`);
    for (const e of preview.errors) console.error(`  [错误] ${e}`);

    if (!preview.canMigrate) {
      process.exitCode = 1;
      return;
    }

    if (dryRun) {
      console.log('\n[Dry-Run] 仅预览，未改动任何磁盘文件。去掉 --dry-run 即可执行迁移。');
      return;
    }

    const res = migrateConfigLayout(homeCtx.homeDir, { removeLegacy: !keepLegacy });
    if (!res.ok) {
      console.error(`[ERROR] ${res.error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n[OK] 已安全迁移到 ${res.configDir}`);
    if (res.backupId) console.log(`     自动备份编号: ${res.backupId}（可随时通过 rollbackBackup 恢复）`);
    if (res.createdFiles?.length) console.log(`     写入文件: ${res.createdFiles.join(', ')}`);
    if (res.removedLegacyFiles?.length) console.log(`     清理旧文件: ${res.removedLegacyFiles.join(', ')}`);
    return;
  }

  console.error(`未知 config 子命令: ${action}（支持: status | migrate [--dry-run] [--keep-legacy]）`);
  process.exitCode = 2;
}

async function main() {
  const cliArgs = homeCtx.remainingArgs;
  const [cmd, arg] = cliArgs;
  switch (cmd) {
    case 'list':
    case 'ls':
      cmdList();
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'config':
      await cmdConfig(arg, cliArgs.slice(2));
      break;
    case 'install':
      cmdInstall(arg);
      break;
    case 'login':
      await cmdLogin(arg);
      break;
    case 'lock':
      await cmdLock(arg, cliArgs.slice(2));
      break;
    case 'task':
      await cmdTask(arg, cliArgs.slice(2));
      break;
    case 'req':
      await cmdReq(arg, cliArgs.slice(2));
      break;
    case 'wt':
      await cmdWt(arg, cliArgs.slice(2));
      break;
    case 'gc':
      await cmdWt('gc', cliArgs.slice(1));
      break;
    default:
      console.log('ChatBotLink（鹊桥）核心管理 CLI');
      console.log('用法（支持全局参数 --home <数据目录> 或环境变量 CHATDEV_HOME）:');
      console.log('  node core/cli.js list              查看全部三层插件状态');
      console.log('  node core/cli.js status            查看运行中核心服务状态');
      console.log('  node core/cli.js config status     查看配置文件路径与目录布局状态');
      console.log('  node core/cli.js config migrate [--dry-run] [--keep-legacy]  将旧版根目录配置迁移到 config/');
      console.log('  node core/cli.js install <channel> 安装通道插件独立依赖');
      console.log('  node core/cli.js login <channel>   执行通道插件登录向导（如 wechat）');
      console.log('  node core/cli.js lock acquire|renew|release|list ...    仓库锁（短轮询无超时）');
      console.log('  node core/cli.js task list|update|files|done|abandon    任务登记表');
      console.log('  node core/cli.js req list|show|find|create|update|dispatch|close  产品需求池（产品助手工作流）');
      console.log('  node core/cli.js wt open|register|check|merge-test|close|gc 托管 Worktree、冲突检测与自动回收');
      console.log('  node core/cli.js gc [--apply] [--repo <name>]           预览(默认)或立即回收闲置安全 Worktree');
  }
}

main().catch((e) => {
  console.error('[ERROR]', e.message);
  process.exit(1);
});
