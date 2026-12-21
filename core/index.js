#!/usr/bin/env node
// ChatBotLink（鹊桥）核心微内核入口
// 三层架构：聊天工具插件 (channels/) <-> 核心微内核 (core/) <-> 本地 AI 与 Agent 生态 (ai/)
//
// 启动方式：
//   node core/index.js                    （默认读取 core/，或双击 core/start.bat / core/start-bg.bat）
//   node core/index.js --home <数据目录>  （或设置环境变量 CHATDEV_HOME；自动加载该目录下的 .env + .env.local）
//   桌面端受管模式通过 Node IPC（child_process.fork）拉起；命令行直跑无父进程时静默降级为独立无头模式。

const { resolveHomeContext } = require('./src/configuration/paths');
const homeCtx = resolveHomeContext();

const { loadWeaverEnv } = require('./src/env');
const envInfo = loadWeaverEnv(homeCtx.homeDir);

const config = require('./src/config');
const { createStorage } = require('./src/storage');
const { createGroupManager } = require('./src/groups');
const { createAgentManager } = require('./src/agents');
const { createTaskRegistry } = require('./src/tasks');
const { createLockManager } = require('./src/locks');
const { createWorkspaceManager } = require('./src/workspace');
const { createPromptBuilder } = require('./src/prompt');
const { createEngine } = require('./src/engine');
const { createHttpServer } = require('./src/http-server');
const { createLocalApi } = require('./src/local-api');
const { issueLocalApiToken, cleanupLocalApiToken } = require('./src/local-auth');
const { createRuntimeHost } = require('./src/plugin-context');
const { createCoreIpc, createRuntimeState } = require('./src/runtime');
const { createBackendRunner } = require('../ai/runners');
const { createChannelRegistry } = require('../channels');
const { createExtensionRegistry } = require('./plugins/extensions');
const { createTrackerRegistry } = require('./plugins/trackers');

function classifyStartupError(err, cfg) {
  const msg = String(err?.message || err || '未知启动错误');
  if (err && err.code === 'EADDRINUSE') {
    return {
      code: 'PORT_IN_USE',
      message: `端口 ${cfg.port} 被占用，请先停掉旧进程或在设置中修改端口`,
      port: cfg.port,
      host: cfg.host,
    };
  }
  if (/缺少必填环境变量|缺少必填|配置|INVALID_/.test(msg)) {
    return {
      code: 'CONFIG_ERROR',
      message: msg,
    };
  }
  if (/插件|通道|未找到|Cannot find module/i.test(msg)) {
    return {
      code: 'PLUGIN_LOAD_ERROR',
      message: msg,
    };
  }
  return {
    code: 'STARTUP_FAILED',
    message: msg,
  };
}

async function main() {
  const instanceId = `core-${process.pid}-${Date.now().toString(36)}`;
  const runtimeState = createRuntimeState({
    instanceId,
    startedAt: Date.now(),
    homeCtx,
    config,
  });

  let engine = null;
  let httpServer = null;
  let runtimeHost = null;
  let channelRegistry = null;
  let extensionRegistry = null;
  let trackerRegistry = null;
  let agentManager = null;
  let groupManager = null;
  let taskRegistry = null;
  let lockManager = null;
  let workspaceManager = null;
  let storage = null;
  let backendRunner = null;
  let wtGcInitTimer = null;
  let wtGcLoopTimer = null;
  let issuedLocalAuth = null;
  let shuttingDown = false;

  const buildCurrentSnapshot = () => runtimeState.buildSnapshot({
    engine,
    channelRegistry,
    trackerRegistry,
    extensionRegistry,
    agentManager,
    taskRegistry,
    lockManager,
    httpServer,
    storage,
    backendRunner,
  });

  let coreIpc = null;

  const gracefulShutdown = async ({ reason = 'signal', timeoutMs = 8000, exitCode = 0 } = {}) => {
    if (shuttingDown) return { shuttingDown: true };
    shuttingDown = true;
    runtimeState.setServiceState('stopping');
    runtimeState.recordEvent({ stage: 'lifecycle', level: 'info', summary: `正在停止核心服务（原因：${reason}）` });

    if (wtGcInitTimer) clearTimeout(wtGcInitTimer);
    if (wtGcLoopTimer) clearInterval(wtGcLoopTimer);
    if (httpServer && typeof httpServer.setDraining === 'function') {
      httpServer.setDraining(true);
    }

    let drainResult = { drained: true, timedOut: false, remaining: null };
    if (engine) {
      engine.pauseIntake();
      drainResult = await engine.waitForDrain(timeoutMs);
    }

    try {
      if (backendRunner && typeof backendRunner.stopAll === 'function') {
        await backendRunner.stopAll();
      }
    } catch (e) {
      console.error(`[ERROR] 停止 AI Runner 异常: ${e.message}`);
    }

    try {
      if (runtimeHost) await runtimeHost.disposeAll();
    } catch (e) {
      console.error(`[ERROR] 释放插件作用域异常: ${e.message}`);
    }

    try {
      if (storage && typeof storage.flush === 'function') storage.flush();
    } catch (e) {
      console.error(`[ERROR] 刷新存储落盘异常: ${e.message}`);
    }

    try {
      if (httpServer) await httpServer.close();
    } catch (e) {
      console.error(`[ERROR] 关闭 HTTP 服务异常: ${e.message}`);
    }

    if (issuedLocalAuth && config?.dataDir) {
      cleanupLocalApiToken(config.dataDir, issuedLocalAuth.token);
    }

    runtimeState.setServiceState('stopped');
    if (coreIpc) {
      coreIpc.sendStopped({
        reason,
        drained: drainResult.drained,
        timedOut: drainResult.timedOut,
      });
      coreIpc.detach();
    }
    setTimeout(() => process.exit(exitCode), 20);
    return { ok: true, drained: drainResult.drained, timedOut: drainResult.timedOut };
  };

  coreIpc = createCoreIpc({
    instanceId,
    onCommand: async (action, payload) => {
      switch (action) {
        case 'ping':
          return { ok: true, instanceId, pid: process.pid, serviceState: runtimeState.getServiceState() };
        case 'getSnapshot':
          return buildCurrentSnapshot();
        case 'pauseIntake':
          if (!engine) throw new Error('引擎尚未初始化');
          return engine.pauseIntake(payload?.agentId || '');
        case 'resumeIntake':
          if (!engine) throw new Error('引擎尚未初始化');
          return engine.resumeIntake(payload?.agentId || '');
        case 'drain': {
          if (!engine) return { drained: true, timedOut: false, remaining: null };
          const aid = String(payload?.agentId || '').trim();
          if (aid) {
            engine.pauseIntake(aid);
            return engine.waitForDrain(payload?.timeoutMs ?? 8000, aid);
          }
          engine.pauseIntake();
          runtimeState.setServiceState('draining');
          return engine.waitForDrain(payload?.timeoutMs ?? 15000);
        }
        case 'setVerifyProbe':
          if (!engine || typeof engine.setVerifyProbe !== 'function') {
            throw new Error('引擎尚未初始化');
          }
          return engine.setVerifyProbe(payload || {});
        case 'getGroups': {
          const cfg = groupManager ? groupManager.loadGroupsConfig() : { projects: {}, groups: {} };
          const seen = new Map();
          // 未加平台前缀的历史群只归 OA。未加载平台的记录不能重新归入当前平台。
          const addPair = (chatId, channel) => {
            if (!chatId || !channelRegistry?.has(channel)) return;
            seen.set(`${channel}:${chatId}`, { channel, chatId });
          };
          const addStoredKey = rawKey => {
            const key = String(rawKey || '').trim();
            const idx = key.indexOf(':');
            if (idx > 0) addPair(key.slice(idx + 1), key.slice(0, idx));
            else addPair(key, 'weaver-oa');
          };
          for (const k of Object.keys(cfg.groups || {})) addStoredKey(k);
          if (storage) {
            for (const k of storage.listHistoryKeys()) addStoredKey(k);
          }
          if (channelRegistry) {
            for (const ch of channelRegistry.list()) {
              if (typeof ch.listKnownChats === 'function') {
                for (const cid of ch.listKnownChats()) addPair(cid, ch.id);
              }
            }
          }
          const groups = [];
          for (const { channel, chatId } of seen.values()) {
            const ctx = groupManager ? groupManager.resolveGroupContext(chatId, channel) : null;
            const msgs = storage ? storage.getRawHistory(channel, chatId) : [];
            const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
            const chInst = channelRegistry ? channelRegistry.get(channel) : null;
            groups.push({
              channel,
              chatId,
              key: `${channel}:${chatId}`,
              name: ctx?.groupName || '',
              projects: (ctx?.resolvedProjects || []).map((p) => p.key),
              agents: ctx?.agents || [],
              messageCount: msgs.length,
              lastMessageAt: lastMsg ? new Date(Number(lastMsg.at)).toISOString() : null,
              hasRobotToken: Boolean(chInst && typeof chInst.hasChatRoute === 'function' && chInst.hasChatRoute(chatId)),
              members: storage && typeof storage.listGroupMembers === 'function' ? storage.listGroupMembers(channel, chatId) : [],
            });
          }
          return { ok: true, groups };
        }
        case 'gcWorktrees': {
          if (!workspaceManager || typeof workspaceManager.gcWorktrees !== 'function') {
            throw new Error('工作区管理器尚未初始化');
          }
          const dryRun = payload?.apply === true ? false : (payload?.dryRun !== false);
          return workspaceManager.gcWorktrees({
            dryRun,
            repo: String(payload?.repo || '').trim(),
          });
        }
        case 'releaseLock': {
          if (!lockManager) throw new Error('锁管理器尚未初始化');
          const name = String(payload?.name || '').trim();
          const owner = String(payload?.owner || '').trim();
          if (!name) throw new Error('缺少锁名称');
          const res = lockManager.release(name, owner, { force: !owner });
          if (res.ok) {
            runtimeState.recordEvent({
              stage: 'ops',
              level: 'warning',
              summary: `已人工释放残留锁 ${name}（原持有人：${owner || '强制'}）`,
            });
          }
          return { ...res, locks: lockManager.list() };
        }
        case 'testOaAuth': {
          const oa = channelRegistry ? channelRegistry.get('weaver-oa') : null;
          if (!oa || typeof oa.testAuth !== 'function') {
            return { ok: false, error: '当前运行核心未启用泛微 OA 通道' };
          }
          return oa.testAuth();
        }
        case 'resetSession': {
          if (!storage || typeof storage.resetSessions !== 'function') {
            throw new Error('存储模块尚未初始化');
          }
          const res = storage.resetSessions({
            channel: payload?.channel || '',
            chatId: payload?.chatId || '',
            agentId: payload?.agentId || '',
          });
          runtimeState.recordEvent({
            stage: 'ops',
            level: 'info',
            channel: payload?.channel || '',
            agentId: payload?.agentId || '',
            chatId: payload?.chatId || '',
            summary: `已重置会话（清理 ${res.removedCount} 条会话绑定）`,
          });
          return { ok: true, ...res };
        }
        case 'sendTestMessage': {
          if (payload?.confirmed !== true) {
            return { ok: false, error: '手工验证发信必须经过明确人工确认' };
          }
          const chId = String(payload?.channel || config.defaultChannel || 'weaver-oa').trim();
          const chatId = String(payload?.chatId || '').trim();
          const agentId = String(payload?.agentId || '').trim();
          const text = String(payload?.text || '').trim();
          if (!chatId || !text) {
            return { ok: false, error: '缺少目标群 ID 或验证消息内容' };
          }
          const ch = channelRegistry ? channelRegistry.get(chId) : null;
          if (!ch || typeof ch.sendMessage !== 'function') {
            return { ok: false, error: `通道 ${chId} 未启用或不支持发送消息` };
          }
          if (!config.pushEnabled) {
            runtimeState.recordEvent({
              stage: 'ops',
              level: 'warning',
              channel: chId,
              agentId,
              chatId,
              summary: '手工联调发信按配置跳过（PUSH_ENABLED=0）',
            });
            return { ok: true, pushed: false, dryRun: true, channel: chId, chatId, agentId };
          }
          try {
            const meta = agentId ? { agentId } : {};
            const sendRes = await ch.sendMessage({ chatId, text, markdown: false, meta });
            runtimeState.recordEvent({
              stage: 'ops',
              level: 'info',
              channel: chId,
              agentId,
              chatId,
              summary: `手工验证消息已原路发送到群 ${chatId}`,
            });
            return { ok: true, pushed: true, dryRun: false, channel: chId, chatId, agentId, usedGroupToken: Boolean(sendRes?.usedGroupToken) };
          } catch (e) {
            runtimeState.recordEvent({
              stage: 'ops',
              level: 'error',
              channel: chId,
              agentId,
              chatId,
              summary: `手工验证发信失败：${e.message}`,
            });
            return { ok: false, error: e.message };
          }
        }
        case 'extensionControl': {
          if (!runtimeHost || typeof runtimeHost.invokeControl !== 'function') {
            return { ok: false, code: 'NOT_READY', error: '核心运行时尚未初始化' };
          }
          const extId = String(payload?.extensionId || '').trim();
          const extAction = String(payload?.action || '').trim();
          if (!extId || !extAction) {
            return { ok: false, code: 'INVALID_INPUT', error: '缺少 extensionId 或 action' };
          }
          return runtimeHost.invokeControl(extId, extAction, payload?.params || {});
        }
        case 'shutdown': {
          const timeoutMs = payload?.timeoutMs ?? 8000;
          const reason = payload?.reason || 'ipc_shutdown';
          setImmediate(() => {
            void gracefulShutdown({ reason, timeoutMs, exitCode: 0 });
          });
          return { accepted: true, reason };
        }
        default:
          throw new Error(`未知核心控制命令: ${action}`);
      }
    },
    onParentDisconnect: () => {
      // 受管模式下父进程 IPC 断连后自动停止接单并优雅退出，避免残留孤儿进程
      console.error('[受管模式] 检测到父进程 IPC 断开，准备停止新接单并优雅退出...');
      void gracefulShutdown({ reason: 'parent_disconnect', timeoutMs: 5000, exitCode: 0 });
    },
  });

  runtimeState.onStateChange((change) => {
    coreIpc.sendStateChanged(change);
  });

  const failAndExit = async (err) => {
    const info = classifyStartupError(err, config);
    runtimeState.setServiceState('failed', info);
    if (runtimeHost) {
      try { await runtimeHost.disposeAll(); } catch { /* 忽略清理错误 */ }
    }
    coreIpc.sendStartupError(info);
    console.error(`[FATAL] ${info.message}`);
    setTimeout(() => process.exit(1), 30);
  };

  process.on('SIGINT', () => { void gracefulShutdown({ reason: 'SIGINT', timeoutMs: 8000, exitCode: 0 }); });
  process.on('SIGTERM', () => { void gracefulShutdown({ reason: 'SIGTERM', timeoutMs: 8000, exitCode: 0 }); });

  try {
    storage = createStorage(config);
    groupManager = createGroupManager(config);
    agentManager = createAgentManager(config);
    taskRegistry = createTaskRegistry(config);
    lockManager = createLockManager();
    workspaceManager = createWorkspaceManager({
      config,
      groupManager,
      agentManager,
      taskRegistry,
      lockManager,
    });
    const promptBuilder = createPromptBuilder(config, groupManager);
    backendRunner = createBackendRunner(config);
    channelRegistry = createChannelRegistry(config);
    extensionRegistry = createExtensionRegistry(config);
    trackerRegistry = createTrackerRegistry(config);
    runtimeHost = createRuntimeHost();

    let enabledChannels;
    let enabledExtensions;
    let enabledTrackers;
    try {
      enabledChannels = channelRegistry.loadEnabled();
      enabledExtensions = extensionRegistry.loadEnabled();
      enabledTrackers = trackerRegistry.loadEnabled();
    } catch (e) {
      failAndExit(e);
      return;
    }

    engine = createEngine({
      config,
      storage,
      groupManager,
      agentManager,
      taskRegistry,
      lockManager,
      promptBuilder,
      backendRunner,
      channelRegistry,
      runtimeHost,
      onStateChange: (ev) => runtimeState.recordEvent(ev),
    });

    issuedLocalAuth = issueLocalApiToken(config.dataDir, { port: config.port });
    config.localApiToken = issuedLocalAuth.token;

    const localApi = createLocalApi({
      config,
      storage,
      groupManager,
      agentManager,
      channelRegistry,
      trackerRegistry,
      taskRegistry,
      lockManager,
      workspaceManager,
      engine,
      httpServer: { listWebhookRoutes: () => (httpServer ? httpServer.listWebhookRoutes() : []) },
    });
    httpServer = createHttpServer(config, localApi);

    const sharedServices = {
      config,
      storage,
      groupManager,
      agentManager,
      taskRegistry,
      lockManager,
      workspaceManager,
      httpServer,
      channelRegistry,
      trackerRegistry,
      backendRunner,
      emitState: (ev) => runtimeState.recordEvent(ev),
      onMessage: (msg) => engine.handleInbound(msg),
    };

    // 1. 启动全部已启用的行为扩展插件（每个插件持有独立可逆作用域 ctx）
    for (const ext of enabledExtensions) {
      const scope = runtimeHost.createScope(`ext:${ext.id}`, sharedServices);
      await ext.register(scope);
    }

    // 2. 启动全部已启用的任务系统插件（每个插件持有独立可逆作用域 ctx）
    for (const tr of enabledTrackers) {
      const scope = runtimeHost.createScope(`tracker:${tr.id}`, sharedServices);
      if (typeof tr.stop === 'function') scope.addDisposable(() => tr.stop());
      if (typeof tr.start === 'function') await tr.start(scope);
    }

    // 3. 启动全部已启用的聊天平台通道插件（每个通道持有独立可逆作用域 ctx）
    for (const ch of enabledChannels) {
      const scope = runtimeHost.createScope(`channel:${ch.id}`, sharedServices);
      if (typeof ch.stop === 'function') {
        scope.addDisposable(() => ch.stop());
      }
      await ch.start(scope);
    }

    await httpServer.listen();

    if (typeof backendRunner.resumeBackground === 'function') {
      await backendRunner.resumeBackground({
        agentManager,
        deliverBackgroundReply: (delivery, background) => engine.deliverBackgroundReply(delivery, background),
      });
    }

    runtimeState.setServiceState('running');
    runtimeState.recordEvent({
      stage: 'lifecycle',
      level: 'info',
      summary: `核心服务已就绪（${config.host}:${config.port}，通道：${enabledChannels.map((c) => c.id).join(', ') || '无'}）`,
    });
    coreIpc.sendReady(buildCurrentSnapshot());

    console.log('Weaver 通用消息桥接服务已启动（聊天平台插件 -> 微内核 -> 本地 AI 工具插件）');
    const envSummary = envInfo.loadedFiles.length
      ? (envInfo.hasLocal
        ? `${envInfo.loadedFiles.join(' + ')}（.env.local 覆盖 ${envInfo.overriddenKeys.length} 项${envInfo.overriddenKeys.length ? `: ${envInfo.overriddenKeys.join(', ')}` : ''}）`
        : envInfo.loadedFiles.join(' + '))
      : '未发现 .env 文件（仅使用系统环境变量）';
    console.log(`  数据目录: ${config.homeDir}${homeCtx.source !== 'source-core' ? `（来源: ${homeCtx.source}）` : ''}`);
    console.log(`  环境配置: ${envSummary}`);
    console.log(`  监听: ${config.host}:${config.port}（本机 MCP API: http://127.0.0.1:${config.port}/local/health）`);
    console.log(`  已启用通道: ${enabledChannels.map((c) => c.id).join(', ')}`);
    for (const ch of enabledChannels) {
      if (typeof ch.describe === 'function') console.log(ch.describe());
    }
    if (enabledTrackers.length) {
      console.log(`  已启用任务源: ${enabledTrackers.map((t) => t.id).join(', ')}`);
      for (const tr of enabledTrackers) {
        if (typeof tr.describe === 'function') console.log(tr.describe());
      }
    }
    if (enabledExtensions.length) {
      console.log(`  已启用扩展: ${enabledExtensions.map((e) => e.id).join(', ')}`);
    }
    console.log(`  Agent 后端: ${config.agentBackend}${backendRunner.describeActive()}  超时: ${config.agentTimeoutMs}ms`);
    console.log(`  可用后端插件: ${backendRunner.listIds().join(', ')}`);
    console.log(`  会话复用: 按群沿用，空闲 ${Math.round(config.sessionIdleMs / 60000)} 分钟或发「${config.resetKeywords.join('/')}」换新`);
    console.log(`  上下文上限: ${config.sessionMaxContextTokens > 0 ? `${config.sessionMaxContextTokens} token，达到后下一条换新` : '不限（按空闲时长或手动「新会话」换新）'}`);
    console.log(`  即时回执: ${config.receiptEnabled ? `超过 ${config.receiptDelayMs}ms 未回完则发送「${config.receiptText}」` : '关闭'}`);
    console.log(`  会话映射: ${config.sessionFile}（已加载 ${storage.getSessionCount()} 个群）`);
    console.log(`  回推: ${config.pushEnabled ? '开启' : '关闭（PUSH_ENABLED=0）'}`);
    console.log(`  只回 @ 消息: ${config.requireMention ? '是（私聊免 @）' : '否（REQUIRE_MENTION=0）'}`);
    console.log(`  触发白名单: ${!config.allowedTriggerUsers.length || config.allowedTriggerUsers.includes('*') ? '不限制（全群可触发）' : `仅限 ${config.allowedTriggerUsers.join(', ')}（可在 groups.json 按群覆盖）`}`);
    console.log(`  消息模式: ${config.inlineAgentRules ? '内联 OA 回复规范（INLINE_AGENT_RULES=1）' : '精简动态消息（静态规则由 Agent 定义 / skills 承担）'}`);
    const initialGroups = groupManager.loadGroupsConfig();
    console.log(`  群项目映射: ${config.groupsConfigFile}（已配置 ${Object.keys(initialGroups.projects).length} 个项目、${Object.keys(initialGroups.groups).length} 个群，支持热更新）`);
    console.log(`  群聊历史: ${config.historyEnabled ? `开启（每群最近 ${config.historyMaxMessages} 条 / ${Math.round(config.historyMaxAgeMs / 60000)} 分钟，单次注入 prompt 上限 ${config.historyMaxPromptChars || '不限'} 字）` : '关闭（HISTORY_ENABLED=0）'}`);
    console.log(`  历史按需注入: ${config.historyAlways ? '关闭（每次都带，HISTORY_ALWAYS=1）' : `开启（${config.historyTriggerWords.length} 个触发词 + 短消息兜底≤${config.historyShortMessageChars}字）`}`);
    console.log(`  持久化目录: ${config.dataDir}（会话: ${storage.getSessionCount()} 个群 / 历史: ${storage.listHistoryKeys().length} 个群）`);
    console.log(`  日志目录: ${config.logDir}（保留 ${config.logRetentionDays || '不限'} 天，prompt/媒体保留 ${config.promptRetentionDays || '不限'} 天）`);
    console.log(`  工作区GC: ${config.worktreeGcEnabled ? `开启（每 ${Math.round(config.worktreeGcIntervalMs / 3600000)} 小时巡检；临时目录 ${Math.round(config.worktreeGcTempTtlMs / 60000)} 分钟，已推开发目录 ${Math.round(config.worktreeGcDevTtlMs / 3600000)} 小时且单仓最多留 ${config.worktreeGcMaxIdlePerRepo} 个，只删目录保留分支）` : '关闭（WORKTREE_GC_ENABLED=0）'}`);
    console.log('');
    console.log('等待平台消息... (Ctrl+C 停止)');

    // 定时自动回收闲置安全 Worktree（启动后延迟 30 秒跑一次，之后按间隔周期执行）
    if (config.worktreeGcEnabled && typeof workspaceManager.gcWorktrees === 'function') {
      const runScheduledGc = async (tag) => {
        try {
          const res = await workspaceManager.gcWorktrees({ dryRun: false });
          if (res.removed.length || res.pruned.length || res.errors.length) {
            console.log(`[WorktreeGC/${tag}] 扫描 ${res.scannedRepos} 个仓库：清理 ${res.removed.length} 个目录 / 清除 ${res.pruned.length} 条幽灵记录 / 跳过 ${res.skipped.length} 个（未提交或未推送）/ 错误 ${res.errors.length}`);
            for (const r of res.removed) console.log(`  - 已清理 [${r.repo}] ${r.path} (${r.branch || '-'}, ${r.reason})`);
            for (const e of res.errors) console.error(`  ! 清理异常 [${e.repo || '-'}] ${e.path || ''}: ${e.error}`);
          }
        } catch (e) {
          console.error(`[WorktreeGC/${tag}] 执行异常:`, e.message);
        }
      };
      wtGcInitTimer = setTimeout(() => { void runScheduledGc('启动'); }, 30000);
      wtGcLoopTimer = setInterval(() => { void runScheduledGc('定时'); }, config.worktreeGcIntervalMs);
      if (typeof wtGcInitTimer.unref === 'function') wtGcInitTimer.unref();
      if (typeof wtGcLoopTimer.unref === 'function') wtGcLoopTimer.unref();
    }
  } catch (e) {
    failAndExit(e);
  }
}

main().catch((e) => {
  console.error('[FATAL]', e);
  process.exit(1);
});
