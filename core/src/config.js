const fs = require('node:fs');
const path = require('node:path');
const { resolveHomeContext, resolveActiveConfigPaths } = require('./configuration/paths');

const CORE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CORE_DIR, '..');
const homeCtx = resolveHomeContext({ coreDir: CORE_DIR, repoRoot: REPO_ROOT });
const HOME_DIR = homeCtx.homeDir;
const activeConfigPaths = resolveActiveConfigPaths(HOME_DIR);

function resolveDir(envVal, fallback) {
  const raw = String(envVal || '').trim();
  if (!raw) return fallback;
  return path.isAbsolute(raw) ? raw : path.resolve(HOME_DIR, raw);
}

const LEGACY_TEMP_DIR = homeCtx.disableLegacyMigration
  ? null
  : path.join(process.env.TEMP || '.', 'weaver-callback');
const DATA_DIR = resolveDir(process.env.DATA_DIR, path.join(HOME_DIR, 'data'));
const LOG_DIR = resolveDir(process.env.LOG_DIR, path.join(HOME_DIR, 'logs'));

const DEFAULT_TRIGGER_WORDS = [
  // 指代 / 上下文依赖
  '上面', '上述', '刚才', '刚刚', '之前', '前面', '刚才说', '上一条', '这条', '这个', '那个',
  '按这个', '按上面', '按之前', '如上', '根据上面', '根据之前', '接上', '继续', '接着',
  '刚才聊', '刚才讨论', '我们刚才', '刚刚说', '提到的', '说的那个', '它', '他们',
  // 开发 / 派活信号（讨论完决定开发）
  '开发', '实现', '做一下', '改一下', '按需求', '按讨论', '做这个', '开发这个', '开始做',
  '落地', '排期', '交给', '安排开发', '开始开发', '处理一下', '搞一下',
  // 信息不完整的信号词：单看这句不知道指什么
  '开始', '继续做', '接着做', '搞定了', '搞定它', '动手', '开工', '执行', '来吧',
  '这个需求', '那个需求', '需求', '方案', '按方案', '按计划', '照做', '就办', '安排',
  // 测试验收与发版信号（测试/验收完成后 @开发助手 发版时自动带群聊上下文）
  '发版', '发线上', '发生产', '发布', '上线', '确认发版', '可以发', '验收通过', '测试通过',
  // 图片、附件与合并转发指代词：先发图/发文件/转发聊天记录再 @ 机器人时自动带历史
  '图', '截图', '图片', '看图', '这张', '上图', '上面的图',
  '文件', '附件', '文档', '表格', 'excel', 'pdf', '日志',
  '转发', '聊天记录', '记录',
];

function parseCsv(val, fallback = []) {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).split(',').map((s) => s.trim()).filter(Boolean);
}

const channels = parseCsv(process.env.CHANNELS, ['weaver-oa']);

const config = {
  homeDir: HOME_DIR,
  configDir: activeConfigPaths.configDir,
  configLayout: activeConfigPaths.layout,
  homeSource: homeCtx.source,
  isManaged: homeCtx.isManaged,
  disableLegacyMigration: homeCtx.disableLegacyMigration,
  backupsDir: homeCtx.paths.backupsDir,
  mcpDir: homeCtx.paths.mcpDir,
  coreDir: CORE_DIR,
  weaverDir: CORE_DIR, // 兼容旧字段名
  repoRoot: REPO_ROOT,
  channelsDir: path.join(REPO_ROOT, 'channels'),
  aiDir: path.join(REPO_ROOT, 'ai'),
  runnersDir: path.join(REPO_ROOT, 'ai', 'runners'),

  // 网络监听
  port: Number(process.env.PORT || 17173),
  host: process.env.HOST || '0.0.0.0',
  publicBaseUrl: String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  maxBodyBytes: 5 * 1024 * 1024,

  // 第一层：启用的聊天平台通道插件（默认 weaver-oa，支持逗号分隔多开）
  channels,
  defaultChannel: channels[0] || 'weaver-oa',
  channelPluginDirs: (() => {
    const userChannelsDir = path.join(HOME_DIR, 'plugins', 'channels');
    const configured = parseCsv(process.env.CHANNEL_PLUGIN_DIRS, []);
    return fs.existsSync(userChannelsDir) && !configured.includes(userChannelsDir)
      ? [userChannelsDir, ...configured]
      : configured;
  })(),
  // 核心可选扩展插件（如 autofix-patrol、敏感词过滤、自定义指令）
  extensions: parseCsv(process.env.EXTENSIONS, []),
  extensionPluginDirs: parseCsv(process.env.EXTENSION_PLUGIN_DIRS, []),
  // 核心可选任务系统插件（如 adev）
  trackers: parseCsv(process.env.TRACKERS, []),
  trackerPluginDirs: parseCsv(process.env.TRACKER_PLUGIN_DIRS, []),

  // 第三层：本地 AI 运行时插件（默认 openbot，可切 orca / openmausbot 或外部插件）
  agentBackend: process.env.AGENT_BACKEND || 'openbot',
  backendPluginDirs: parseCsv(process.env.BACKEND_PLUGIN_DIRS, []),
  agentCwd: process.env.AGENT_CWD
    ? resolveDir(process.env.AGENT_CWD, '')
    : (homeCtx.isSourceCore ? REPO_ROOT : HOME_DIR),
  agentTimeoutMs: Number(process.env.AGENT_TIMEOUT_MS || 900000),

  // 通用收发与触发控制
  pushEnabled: process.env.PUSH_ENABLED !== '0',
  dedupeWindowMs: Number(process.env.DEDUPE_WINDOW_MS || 10000),
  requireMention: process.env.REQUIRE_MENTION !== '0',
  maxPending: Number(process.env.MAX_PENDING || 10),
  // 并行策略（策略 B）：按「Agent × 群」分队列，同群同 Agent 串行，跨群或跨 Agent 均可并行；
  // 同时受单 Agent 并发上限（agentMaxConcurrent）与全局并发上限（maxParallel）双重保护，防本机过载。
  // 冲突防撞策略：auto（默认，平时轻量策略A零冗余，检测到并发/多任务自动升级策略B）| a（同项目串行）| b（始终并行提醒）
  conflictStrategy: ['auto', 'a', 'b'].includes(String(process.env.CONFLICT_STRATEGY || 'auto').trim().toLowerCase())
    ? String(process.env.CONFLICT_STRATEGY || 'auto').trim().toLowerCase()
    : 'auto',
  maxParallel: Math.max(1, Number(process.env.MAX_PARALLEL || 3)),
  agentMaxConcurrent: Math.max(1, Number(process.env.AGENT_MAX_CONCURRENT || 2)),
  tasksFile: process.env.TASKS_FILE ? resolveDir(process.env.TASKS_FILE, '') : path.join(DATA_DIR, 'tasks.json'),
  productReqsFile: process.env.PRODUCT_REQS_FILE ? resolveDir(process.env.PRODUCT_REQS_FILE, '') : path.join(DATA_DIR, 'product-requirements.json'),
  productReplyMaxChars: Math.max(0, Number(process.env.PRODUCT_REPLY_MAX_CHARS || 0)),
  taskIdleMs: Number(process.env.TASK_IDLE_MS || 48 * 60 * 60 * 1000),
  // 任务专属 Worktree 根目录与默认 Git 策略（支持在 groups.json 按项目覆写）
  worktreeRoot: process.env.WORKTREE_ROOT
    ? resolveDir(process.env.WORKTREE_ROOT, '')
    : (homeCtx.isSourceCore ? path.join(REPO_ROOT, '..', '.worktrees') : homeCtx.paths.worktreeDir),
  gitBranchAuthor: String(process.env.GIT_BRANCH_AUTHOR || '').trim(),
  gitBaseBranch: String(process.env.GIT_BASE_BRANCH || 'master').trim() || 'master',
  gitTestBranches: parseCsv(process.env.GIT_TEST_BRANCHES, ['test', 'dev']),
  worktreeIgnorePatterns: parseCsv(process.env.WORKTREE_IGNORE_PATTERNS, ['.orca', '.orca-preparing']),
  // Worktree 自动回收（GC）策略：只删满足安全条件的 Worktree 目录，保留 Git 分支
  worktreeGcEnabled: process.env.WORKTREE_GC_ENABLED !== '0',
  worktreeGcIntervalMs: Math.max(60000, Number(process.env.WORKTREE_GC_INTERVAL_MS || 6 * 60 * 60 * 1000)),
  worktreeGcTempTtlMs: Math.max(60000, Number(process.env.WORKTREE_GC_TEMP_TTL_MS || 60 * 60 * 1000)),
  worktreeGcDevTtlMs: Math.max(60000, Number(process.env.WORKTREE_GC_DEV_TTL_MS || 24 * 60 * 60 * 1000)),
  worktreeGcMaxIdlePerRepo: Math.max(0, Number(process.env.WORKTREE_GC_MAX_IDLE_PER_REPO ?? 3)),
  worktreeGcLockedZombieTtlMs: Math.max(60000, Number(process.env.WORKTREE_GC_LOCKED_ZOMBIE_TTL_MS || 24 * 60 * 60 * 1000)),
  allowedTriggerUsers: parseCsv(process.env.ALLOWED_TRIGGER_USERS, []),
  groupsConfigFile: process.env.GROUPS_CONFIG_FILE ? resolveDir(process.env.GROUPS_CONFIG_FILE, '') : activeConfigPaths.active.groupsFile,
  agentsConfigFile: process.env.AGENTS_CONFIG_FILE ? resolveDir(process.env.AGENTS_CONFIG_FILE, '') : activeConfigPaths.active.agentsFile,

  // 群聊历史
  historyEnabled: process.env.HISTORY_ENABLED !== '0',
  historyMaxMessages: Number(process.env.HISTORY_MAX_MESSAGES || 300),
  historyMaxAgeMs: Number(process.env.HISTORY_MAX_AGE_MS || 5 * 60 * 60 * 1000),
  historyItemMaxChars: Number(process.env.HISTORY_ITEM_MAX_CHARS || 200),
  historyMaxPromptChars: Number(process.env.HISTORY_MAX_PROMPT_CHARS || 12000),
  historyTriggerWords: parseCsv(process.env.HISTORY_TRIGGER_WORDS, DEFAULT_TRIGGER_WORDS),
  historyAlways: process.env.HISTORY_ALWAYS === '1',
  historyShortMessageChars: Number(process.env.HISTORY_SHORT_MESSAGE_CHARS || 8),
  historyNoInfoWords: ['吗', '么', '什么', '怎么', '如何', '为什么', '哪', '谁', '多少', '?', '？'],

  // 会话复用
  sessionIdleMs: Number(process.env.SESSION_IDLE_MS || 12 * 60 * 60 * 1000),
  resetKeywords: parseCsv(process.env.RESET_KEYWORDS, ['新会话', '重开会话', '/new']),
  sessionMaxContextTokens: Number(process.env.SESSION_MAX_CONTEXT_TOKENS || 0),

  // 即时回执
  receiptEnabled: process.env.RECEIPT_ENABLED !== '0',
  receiptDelayMs: Number(process.env.RECEIPT_DELAY_MS || 20000),
  receiptText: process.env.RECEIPT_TEXT || '已收到，正在处理，请稍候。',

  // 持久化状态（dataDir）与日志/临时媒体缓存（logDir）分离
  legacyTempDir: LEGACY_TEMP_DIR,
  dataDir: DATA_DIR,
  logDir: LOG_DIR,
  promptDir: path.join(LOG_DIR, 'prompts'),
  imageDir: path.join(LOG_DIR, 'images'),
  fileDir: path.join(LOG_DIR, 'files'),
  reqLog: path.join(LOG_DIR, 'agent-requests.jsonl'),
  replyLog: path.join(LOG_DIR, 'agent-replies.jsonl'),
  sessionFile: path.join(DATA_DIR, 'agent-sessions.json'),
  historyFile: path.join(DATA_DIR, 'agent-group-history.json'),
  maxDownloadFileBytes: Number(process.env.MAX_DOWNLOAD_FILE_MB || 30) * 1024 * 1024,
  logRetentionDays: Number(process.env.LOG_RETENTION_DAYS || 30),
  promptRetentionDays: Number(process.env.PROMPT_RETENTION_DAYS || 7),
  imageRetentionDays: Number(process.env.IMAGE_RETENTION_DAYS || 7),
};

module.exports = config;
