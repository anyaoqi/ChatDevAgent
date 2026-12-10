#!/usr/bin/env node
// Weaver 通用消息桥接内核入口
// 架构：聊天平台插件 (channels/) + 扩展插件 (extensions/) -> 轻量微内核 (core/) -> 本地 AI 工具插件 (backends/)
//
// 启动方式：
//   node --env-file=.env index.js   （或兼容旧入口 node --env-file=.env weaver-agent-bot.js / 双击 start.bat）

const config = require('./core/config');
const { createStorage } = require('./core/storage');
const { createGroupManager } = require('./core/groups');
const { createAgentManager } = require('./core/agents');
const { createTaskRegistry } = require('./core/tasks');
const { createLockManager } = require('./core/locks');
const { createWorkspaceManager } = require('./core/workspace');
const { createPromptBuilder } = require('./core/prompt');
const { createEngine } = require('./core/engine');
const { createHttpServer } = require('./core/http-server');
const { createLocalApi } = require('./core/local-api');
const { createRuntimeHost } = require('./core/plugin-context');
const { createBackendRunner } = require('./plugins/backends');
const { createChannelRegistry } = require('./plugins/channels');
const { createExtensionRegistry } = require('./plugins/extensions');
const { createTrackerRegistry } = require('./plugins/trackers');

async function main() {
  const storage = createStorage(config);
  const groupManager = createGroupManager(config);
  const agentManager = createAgentManager(config);
  const taskRegistry = createTaskRegistry(config);
  const lockManager = createLockManager();
  const workspaceManager = createWorkspaceManager({
    config,
    groupManager,
    agentManager,
    taskRegistry,
    lockManager,
  });
  const promptBuilder = createPromptBuilder(config, groupManager);
  const backendRunner = createBackendRunner(config);
  const channelRegistry = createChannelRegistry(config);
  const extensionRegistry = createExtensionRegistry(config);
  const trackerRegistry = createTrackerRegistry(config);
  const runtimeHost = createRuntimeHost();

  let enabledChannels;
  let enabledExtensions;
  let enabledTrackers;
  try {
    enabledChannels = channelRegistry.loadEnabled();
    enabledExtensions = extensionRegistry.loadEnabled();
    enabledTrackers = trackerRegistry.loadEnabled();
  } catch (e) {
    console.error(`[FATAL] ${e.message}`);
    process.exit(1);
  }

  const engine = createEngine({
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
  });

  let httpServer;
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

  // 2. 启动全部已启用的聊天平台通道插件（每个通道持有独立可逆作用域 ctx）
  for (const ch of enabledChannels) {
    const scope = runtimeHost.createScope(`channel:${ch.id}`, sharedServices);
    if (typeof ch.stop === 'function') {
      scope.addDisposable(() => ch.stop());
    }
    await ch.start(scope);
  }

  await httpServer.listen();

  console.log('Weaver 通用消息桥接服务已启动（聊天平台插件 -> 微内核 -> 本地 AI 工具插件）');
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
  console.log(`  历史文件: ${config.historyFile}（已加载 ${storage.listHistoryKeys().length} 个群）`);
  console.log(`  请求日志: ${config.reqLog}`);
  console.log(`  回答日志: ${config.replyLog}`);
  console.log(`  日志清理: 请求/回答保留 ${config.logRetentionDays || '不限'} 天，prompt/媒体保留 ${config.promptRetentionDays || '不限'} 天（启动时 + 每 24 小时）`);
  console.log('');
  console.log('等待平台消息... (Ctrl+C 停止)');

  const shutdown = async () => {
    await runtimeHost.disposeAll();
    await httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('[FATAL]', e);
  process.exit(1);
});
