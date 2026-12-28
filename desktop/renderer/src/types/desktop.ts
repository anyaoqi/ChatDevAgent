export type NavRoute = 'overview' | 'connections' | 'groups' | 'patrol' | 'settings';

export type SupervisorStatus =
  | 'unconfigured'
  | 'config_error'
  | 'port_conflict'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'draining'
  | 'restarting'
  | 'start_failed';

export interface ConfigIssue {
  level: 'error' | 'warning';
  code: string;
  scope: string;
  target: string;
  message: string;
  hint: string;
}

export interface FileMeta {
  path: string;
  relativePath?: string;
  exists: boolean;
  mtimeMs: number | null;
  size: number;
  error: string | null;
}

export interface EnvFieldSummary {
  sensitive: boolean;
  present: boolean;
  value: string;
  source: 'default' | 'config/app.json' | 'config/secrets.env' | 'config/local.env' | '.env' | '.env.local' | 'unset';
}

export interface ChannelSummary {
  id: string;
  name: string;
  transport: string;
  enabled: boolean;
  ready: boolean;
  missingRequired: string[];
  credentials: Record<string, EnvFieldSummary>;
}

export interface OaRobotSecurityConfig {
  keywordEnabled: boolean;
  keywords: string[];
  ipWhitelistEnabled: boolean;
  ipWhitelist: string[];
  signEnabled: boolean;
}

export interface ChannelBindingView {
  channel: string;
  uid: string;
  name: string;
  webhookPath: string;
  webhookUrlMasked?: string;
  callbackIp?: string;
  hasCallbackSecret: boolean;
  hasWebhookToken: boolean;
  hasSignSecret: boolean;
  webhookInherited?: boolean;
  signInherited?: boolean;
  security?: OaRobotSecurityConfig;
  legacyOaField?: boolean;
}

export interface LocalTargetView {
  tool: string;
  botId: string;
  botMode: string;
  botSource: string;
  usesGlobalDefaultBackend: boolean;
  targetKey: string;
}

export interface ConnectionView {
  id: string;
  name: string;
  role: string;
  enabled: boolean;
  draft?: boolean;
  sourceType?: string;
  channelBindings: Record<string, ChannelBindingView>;
  primaryChannel: string;
  localTarget: LocalTargetView;
  maxConcurrent: number | null;
  context: { repos: boolean; worktree: boolean };
  reply: { requirePublicTag: boolean };
  extensions: string[];
  linkedGroups: Array<{ key: string; chatId: string; name: string; channel: string }>;
  issues: string[];
}

export interface ProjectView {
  key: string;
  name: string;
  baseBranch: string;
  testBranches: string[];
  modules: string[];
  repos: Array<{ role: string; path: string; exists: boolean }>;
}

export interface GroupView {
  key: string;
  channel: string;
  chatId: string;
  name: string;
  note: string;
  projectKeys: string[];
  agents: string[];
  agentsUnrestricted: boolean;
  directPermission: { mode: 'inherit' | 'allow_all' | 'allowlist'; users: string[] };
  delegateRules: Array<{
    agentId: string;
    enabled: boolean;
    people: Array<{ uid: string; name: string; aliases: string[] }>;
    permission: {
      mode: 'inherit' | 'allow_all' | 'allowlist' | 'disabled';
      users: string[];
      explicitEmptyArray?: boolean;
    };
  }>;
}

export interface ConfigurationSnapshot {
  homeDir: string;
  configDir: string;
  layout: 'empty' | 'config-dir' | 'legacy-root' | 'mixed';
  needsMigration: boolean;
  legacyFilesPresent: string[];
  isSourceCore: boolean;
  hasAnyConfigFile: boolean;
  files: {
    app: FileMeta;
    secrets: FileMeta;
    local: FileMeta;
    agents: FileMeta;
    groups: FileMeta;
    desktop: FileMeta;
    env: FileMeta;
    envLocal: FileMeta;
  };
  system: {
    port: number;
    rawPort: string;
    host: string;
    publicBaseUrl: string;
    channels: string[];
    extensions: string[];
    trackers: string[];
    agentBackend: string;
    pushEnabled: boolean;
    requireMention: boolean;
    maxParallel: number;
    agentMaxConcurrent: number;
    conflictStrategy: string;
    dataDir: string;
    logDir: string;
    worktreeRoot: string;
    agentCwd: string;
    allowedTriggerUsers: string[];
  };
  channels: ChannelSummary[];
  connections: ConnectionView[];
  legacySingleAgentMode: boolean;
  projects: ProjectView[];
  groups: GroupView[];
  env: Record<string, EnvFieldSummary>;
  issues: ConfigIssue[];
  startupReadiness: {
    canStart: boolean;
    state: 'empty' | 'error' | 'ready';
    blockingIssues: ConfigIssue[];
  };
  previews?: {
    app: string | null;
    secrets: string | null;
    local: string | null;
    agents: string | null;
    groups: string | null;
    desktop: string | null;
    env: string | null;
    envLocal: string | null;
  };
}

export interface VerifyCaptureEvent {
  traceId?: string;
  channel: string;
  channelName?: string;
  agentId: string;
  botId: string;
  botName: string;
  chatId: string;
  chatType: string;
  senderId: string;
  senderName: string;
  mentioned: boolean;
  routePath: string;
  textPreview: string;
  mode: 'inbound_only' | 'full_observe';
  at: string;
  ts: number;
}

export interface RuntimeEventItem {
  id: string;
  at: string;
  ts: number;
  traceId?: string;
  stage: string;
  level: string;
  channel: string;
  agentId: string;
  chatId: string;
  summary: string;
  reason: string;
  actionHint?: string;
  pushStatus?: string;
  pushError?: string;
  capture?: VerifyCaptureEvent;
  identity?: {
    channel?: string;
    agentId?: string;
    uid?: string;
    name?: string;
    webhookPath?: string;
    connectionName?: string;
    updatedFields?: string[];
  };
}

export interface EventTraceItem {
  traceId: string;
  startedAt: number;
  updatedAt: number;
  channel: string;
  agentId: string;
  chatId: string;
  level: string;
  latestStage: string;
  latestSummary: string;
  actionHint: string;
  steps: Array<{
    at: string;
    ts: number;
    stage: string;
    level: string;
    summary: string;
    reason: string;
    pushStatus: string;
  }>;
}

export interface BackgroundWatchItem {
  key: string;
  agentId: string;
  channel: string;
  chatId: string;
  room: string;
  startedAt: number | null;
  expiresAt: number | null;
  summary: string;
}

export interface ConnectionRuntimeStat {
  agentId: string;
  lastInboundAt: number | null;
  lastPushAt: number | null;
  lastPushStatus: string;
  lastPushError: string;
  lastStage: string;
  lastSummary: string;
  lastChatId: string;
}

export interface CoreRuntimeSnapshot {
  instanceId: string;
  pid: number;
  managed: boolean;
  homeDir: string;
  serviceState: string;
  startedAt: number;
  syncedAt: number;
  host: string;
  port: number;
  backend: string;
  backendSummary: string;
  pushEnabled: boolean;
  requireMention: boolean;
  conflictStrategy: string;
  channels: Array<{
    id: string;
    name: string;
    transport: string;
    status: string;
    authenticated?: boolean;
    lastInboundAt?: number | null;
    lastError?: string;
    details?: Record<string, unknown> | null;
  }>;
  trackers: string[];
  extensions: string[];
  webhookRoutes: string[];
  agents: Array<{
    id: string;
    name: string;
    enabled?: boolean;
    draft?: boolean;
    backend: string;
    channels: Record<string, { uid: string; name: string; webhookPath: string }>;
    maxConcurrent: number | null;
    paused: boolean;
    stats?: ConnectionRuntimeStat | null;
  }>;
  intake: { paused: boolean; pausedAgents: string[] };
  verifyProbe?: { active: boolean; agentId?: string; channel?: string; mode?: string };
  connectionStats?: Record<string, ConnectionRuntimeStat>;
  queue: {
    runningCount: number;
    pendingCount: number;
    running: Array<{ channel: string; chatId: string; agentId: string; startedAt: number; summary: string }>;
    pending: Array<{ channel: string; chatId: string; agentId: string; enqueuedAt: number | null; summary: string }>;
  };
  activeTasks: Array<{ id: string; agentId: string; chatId: string; branch: string; summary: string }>;
  locks: Array<{ name: string; owner: string; acquiredAt: number; expiresAt: number }>;
  knownGroups: number;
  knownSessions: number;
  backgroundWatches?: BackgroundWatchItem[];
  recentTraces?: EventTraceItem[];
  recentEvents: RuntimeEventItem[];
}

export interface PortOwnerInfo {
  port: number;
  pid: number | null;
  processName: string;
  commandLine: string;
  isChatDevAgent: boolean;
  health: {
    isChatDevAgent: boolean;
    pid: number | null;
    homeDir: string;
    managed: boolean;
    backend: string;
    channels: string[];
  } | null;
}

export interface SupervisorState {
  status: SupervisorStatus;
  homeDir: string;
  pid: number | null;
  instanceId: string | null;
  pendingRestart: boolean;
  runtimeInfo: { mode: string; execPath: string; version: string } | null;
  portOwner: PortOwnerInfo | null;
  lastError: { code?: string; message?: string; port?: number; issues?: ConfigIssue[] } | null;
  configReadiness: {
    state: 'empty' | 'error' | 'ready';
    canStart: boolean;
    port: number;
    host: string;
    channels: string[];
    blockingIssues: ConfigIssue[];
    issueCount: number;
  } | null;
  snapshot: CoreRuntimeSnapshot | null;
  recentLogs: Array<{ at: string; stream: string; text: string }>;
  backoffAttempt: number;
  updatedAt: number;
}

export interface ChannelPluginInspectItem {
  id: string;
  dir: string;
  needsSdk: boolean;
  sdkPackages: string[];
  sdkInstalled: boolean;
  verified: boolean;
  verifiedAt: string;
  verifiedNote: string;
  sessionWebhooks?: Array<{ chatId: string; valid: boolean; expired: boolean; expiresAt: number | null }>;
  expiredCount?: number;
  authFile?: string;
  loggedIn?: boolean;
  botId?: string;
  savedAt?: string;
}

export interface QrMatrix {
  size: number;
  modules: boolean[][];
}

export interface ChannelAuthTestResult {
  ok: boolean;
  code?: string;
  error?: string;
  elapsedMs?: number;
  tokenTail?: string;
  expiresIn?: number;
  note?: string;
}

export interface ChannelBotProfileResult {
  ok: boolean;
  channelId: string;
  name: string;
  botId: string;
  source: 'platform_api' | 'learned' | 'local_auth' | 'awaiting_callback' | 'missing_credentials' | 'unavailable' | 'error';
  note?: string;
  error?: string;
}

export interface DesktopPrefs {
  theme: 'light' | 'dark' | 'system';
  version: number;
  launchAtLogin: boolean;
  closeBehavior: 'tray' | 'quit';
  destroyWindowOnHide: boolean;
  autoStartCore: boolean;
  windowBounds: { x?: number; y?: number; width: number; height: number } | null;
  lastLegacySourceDir: string;
  onboardingDismissed: boolean;
  autoCheckUpdates?: boolean;
  ignoredUpdateVersion?: string;
  verifiedPlatforms?: Record<string, { verified: boolean; verifiedAt: string; note?: string }>;
}

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface AppUpdateState {
  status: AppUpdateStatus;
  currentVersion: string;
  latestVersion: string;
  releaseName: string;
  releaseNotes: string;
  publishedAt: string;
  releaseUrl: string;
  changelogUrl: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
  checksumsUrl: string;
  downloadedPath: string;
  checksumVerified: boolean;
  progress: {
    percent: number;
    transferred: number;
    total: number;
  };
  ignoredVersion: string;
  checkedAt: string;
  error: string;
  isPackaged: boolean;
  repo: string;
}

export interface BackupManifest {
  id: string;
  createdAt: string;
  reason: string;
  files: Array<{ fileName: string; relativePath?: string; originalPath: string }>;
  createdFiles?: string[];
}

export interface LegacyPreviewResult {
  ok: boolean;
  error?: string;
  readOnly?: boolean;
  inputDir?: string;
  resolvedCoreDir?: string;
  snapshot?: ConfigurationSnapshot;
  proposedConnections?: Array<{
    id: string;
    name: string;
    sourceType: string;
    channels: string[];
    localTool: string;
    localBot: string;
    needsConfirmation: boolean;
    defaultEnabledAfterImport: boolean;
    linkedGroupCount: number;
    notes: string[];
  }>;
  stateFiles?: Array<{
    key: string;
    file: string;
    label: string;
    path: string;
    exists: boolean;
    size: number;
    recordCount: number | null;
  }>;
  pathMappingPreview?: Array<{ key: string; oldPath: string; suggestedPath: string }>;
  risks?: Array<{ level: 'error' | 'warning'; code: string; message: string }>;
  legacyPortStatus?: {
    port: number;
    inUse: boolean;
    isChatDevAgent: boolean;
    pid: number | null;
    processName: string;
    homeDir: string;
  };
}

export interface LegacyImportResult {
  ok: boolean;
  code?: string;
  error?: string;
  importResult?: {
    ok: boolean;
    imported: boolean;
    resolvedCoreDir: string;
    homeDir: string;
    configDir: string;
    backupId: string | null;
    writtenFiles: string[];
    copiedStateFiles: Array<{ key: string; label: string; relativePath: string }>;
    warnings: string[];
  };
  config?: ConfigurationSnapshot;
  backups?: BackupManifest[];
  runtimeState?: SupervisorState;
}

export interface TeamTemplateData {
  format: string;
  version: number;
  templateName: string;
  description: string;
  exportedAt: string;
  systemPolicy: {
    channels: string[];
    agentBackend: string;
    requireMention: boolean;
    maxParallel: number;
    agentMaxConcurrent: number;
    conflictStrategy: string;
    gitBaseBranch: string;
    gitTestBranches: string[];
    extensions: string[];
    trackers: string[];
  };
  connections: Array<{
    id: string;
    name: string;
    role: string;
    platform: string;
    localTool: string;
    miraMode?: string;
    maxConcurrent: number | null;
    context: { repos: boolean; worktree: boolean };
    reply: { requirePublicTag: boolean };
    extensions: string[];
  }>;
  projects: Array<{
    key: string;
    name: string;
    baseBranch: string;
    testBranches: string[];
    modules: string[];
    repoRoles: string[];
  }>;
}

export interface TemplateImportPreview {
  ok: boolean;
  canceled?: boolean;
  code?: string;
  error?: string;
  filePath?: string;
  rawText?: string;
  template?: TeamTemplateData;
  warnings?: string[];
  hasExistingConfig?: boolean;
  connectionsPlan?: Array<TeamTemplateData['connections'][number] & { existsLocally: boolean }>;
  projectsPlan?: Array<TeamTemplateData['projects'][number] & { existsLocally: boolean }>;
}

export interface DiagnosticsExportResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
  filePath?: string;
  fileNames?: string[];
  excludedItems?: string[];
}

export type EnvSaveTarget = 'auto' | 'local' | '.env' | '.env.local' | 'config/app.json' | 'config/secrets.env' | 'config/local.env';

export interface EnvPreviewResult {
  target: string;
  targetMode?: 'auto' | 'local';
  targetFiles?: string[];
  changes: Array<{ key: string; before: string; after: string; changed?: boolean; targetFile?: string }>;
  hasChanges?: boolean;
  requiresRestart: boolean;
  shadowedByEnvLocal?: string[];
  affectedConnections: Array<{ id: string; name: string }>;
  affectedGroupCount: number;
}

export interface LayoutMigrationPreview {
  ok: boolean;
  needed: boolean;
  canMigrate: boolean;
  homeDir: string;
  configDir: string;
  layout: 'empty' | 'config-dir' | 'legacy-root' | 'mixed';
  legacyFiles: string[];
  plan: Array<{ from: string; to: string; action: 'create' | 'merge' | 'move'; detail: string }>;
  appKeyCount: number;
  secretKeyCount: number;
  localKeyCount: number;
  appKeyNames: string[];
  secretKeyNames: string[];
  warnings: string[];
  errors: string[];
}

export interface LayoutMigrationResult {
  ok: boolean;
  code?: string;
  error?: string;
  errors?: string[];
  migration?: {
    ok: boolean;
    migrated: boolean;
    homeDir: string;
    configDir: string;
    backupId: string | null;
    createdFiles: string[];
    removedLegacyFiles: string[];
  };
  config?: ConfigurationSnapshot;
  desktopPrefs?: DesktopPrefs;
  backups?: BackupManifest[];
  runtimeState?: SupervisorState;
  restartResult?: unknown;
}

export interface NetworkInterfaceItem {
  name: string;
  address: string;
  isLan: boolean;
  isVirtual: boolean;
  priority: number;
  label: string;
}

export interface DiscoveredBotItem {
  id: string;
  name: string;
  assistantUid?: string;
  roomId?: string;
  peerUid?: string;
  description?: string;
  lastTs?: string | null;
  boundTo: Array<{ id: string; name: string; enabled: boolean }>;
}

export interface DiscoveredToolInfo {
  id: 'mira' | 'openbot';
  name: string;
  installed: boolean;
  running: boolean;
  cliPath: string;
  port?: string;
  statusText: string;
  bots: DiscoveredBotItem[];
}

export interface PublicTunnelItem {
  provider: string;
  url: string;
  targetPort: number | null;
  matchesPort: boolean;
  label: string;
}

export interface DiscoveredToolsResult {
  discoveredAt: number;
  networkInterfaces: NetworkInterfaceItem[];
  publicTunnels?: PublicTunnelItem[];
  tools: {
    mira: DiscoveredToolInfo;
    openbot: DiscoveredToolInfo;
  };
}

export interface GitRepoInfo {
  ok: boolean;
  error?: string;
  isGitRepo?: boolean;
  path?: string;
  repoName?: string;
  currentBranch?: string;
  branches?: string[];
  suggestedBaseBranch?: string;
  suggestedTestBranches?: string[];
}

export interface OaAuthTestResult {
  ok: boolean;
  code?: string;
  error?: string;
  elapsedMs?: number;
  tokenTail?: string;
  expiresIn?: number;
  authBase?: string;
  apiBase?: string;
  corpid?: string;
  missing?: string[];
}

export interface WorktreeGcItem {
  repo: string;
  path: string;
  branch?: string;
  reason: string;
}

export interface WorktreeGcResult {
  ok: boolean;
  dryRun?: boolean;
  error?: string;
  scannedRepos?: number;
  removed?: WorktreeGcItem[];
  pruned?: WorktreeGcItem[];
  kept?: WorktreeGcItem[];
  skipped?: WorktreeGcItem[];
  errors?: Array<{ repo?: string; path?: string; error: string }>;
}

export interface GroupMemberInfo {
  uid: string;
  name: string;
  lastSeenAt?: number;
}

export interface LiveGroupInfo {
  channel: string;
  chatId: string;
  key: string;
  name: string;
  projects: string[];
  agents: string[];
  messageCount: number;
  lastMessageAt: string | null;
  hasRobotToken: boolean;
  members?: GroupMemberInfo[];
}

export interface AdevTestResult {
  ok: boolean;
  cliInstalled?: boolean;
  cliVersion?: string;
  baseURL?: string;
  hasToken?: boolean;
  elapsedMs?: number;
  userName?: string;
  userId?: string;
  error?: string;
}

export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  dirPath: string;
  fileCount: number;
}

export interface SkillTargetMeta {
  id: string;
  name: string;
  category: string;
  path: string;
  detected: boolean;
  recommended: boolean;
}

export interface SkillDiffItem {
  targetId: string;
  targetName: string;
  skillId: string;
  skillName: string;
  dstDir: string;
  status: 'new' | 'modified' | 'identical' | 'symlink_protected';
  changedFiles: string[];
  reason: string;
}

export interface SkillsPreviewResult {
  ok: boolean;
  skills: SkillMeta[];
  targets: SkillTargetMeta[];
  items: SkillDiffItem[];
  summary: {
    newCount: number;
    modifiedCount: number;
    identicalCount: number;
    symlinkProtectedCount: number;
  };
}

export interface McpAssetStatus {
  ok: boolean;
  error?: string;
  srcScript?: string;
  stableScript?: string;
  released?: boolean;
  upToDate?: boolean;
  localUrl?: string;
  mcpJson?: string;
}

export interface SoulPromptVariant {
  exists: boolean;
  fileName: string;
  path: string;
  content: string;
  bodyLength: number;
  exceedsMiraLimit: boolean;
  mtimeMs: number | null;
}

export interface SoulPromptRole {
  role: string;
  label: string;
  desc: string;
  lite: SoulPromptVariant;
  full: SoulPromptVariant;
}

export interface ConfigMutationResponse {
  ok: boolean;
  code?: string;
  error?: string;
  result?: { requiresRestart?: boolean; id?: string; key?: string; backupId?: string | null; clearedSessions?: number };
  config?: ConfigurationSnapshot;
  backups?: BackupManifest[];
  runtimeState?: SupervisorState;
}

export interface BootstrapPayload {
  appVersion: string;
  platform: string;
  electronVersion: string;
  homeCtx: {
    homeDir: string;
    source: string;
    isManaged: boolean;
    isSourceCore: boolean;
    isPackaged?: boolean;
    repoRoot: string;
    coreDir: string;
  };
  desktopPrefs: DesktopPrefs;
  config: ConfigurationSnapshot;
  backups: BackupManifest[];
  runtimeState: SupervisorState;
}

export interface PatrolDefaults {
  intervalMin: number;
  workStart: string;
  workEnd: string;
  weekdaysOnly: boolean;
}

export interface PatrolScheduleItem {
  key: string;
  channel: string;
  chatId: string;
  chatType: 'group' | 'private';
  agentId: string;
  enabled: boolean;
  running: boolean;
  intervalMin: number;
  allDay: boolean;
  silentWhenEmpty?: boolean;
  workStart?: string;
  workEnd?: string;
  weekdaysOnly?: boolean;
  effectiveWorkStart: string;
  effectiveWorkEnd: string;
  effectiveWeekdaysOnly: boolean;
  windowDesc: string;
  extraArgs: string;
  createdBy: string;
  updatedAt: number;
  lastRunAt: number;
  lastFinishedAt: number;
  lastStatus: string;
  lastSummary: string;
  nextRunAt: number;
}

export interface PatrolListResult {
  ok: boolean;
  code?: string;
  error?: string;
  live?: boolean;
  extensionLoaded?: boolean;
  coreRunning?: boolean;
  extensionEnabledInConfig?: boolean;
  defaults?: PatrolDefaults;
  schedules?: PatrolScheduleItem[];
  item?: PatrolScheduleItem;
}

export interface ConnectionTestLogInspectResult {
  status: 'success' | 'processing' | 'failed';
  reasonCode: string;
  receivedMessage: boolean;
  repliedToGroup: boolean;
  summary: string;
  detail?: string;
  hints: string[];
  capture?: {
    chatId?: string;
    senderId?: string;
    senderName?: string;
    textPreview?: string;
    at?: string;
  } | null;
  checkedSources: {
    recentEvents: number;
    requestLogEntries: number;
    replyLogEntries: number;
    stdoutLines: number;
  };
}

export interface ChatDevDesktopApi {
  getBootstrap: () => Promise<BootstrapPayload>;
  readConfig: () => Promise<{ config: ConfigurationSnapshot; backups: BackupManifest[]; runtimeState: SupervisorState }>;
  previewEnvUpdate: (payload: { target?: EnvSaveTarget; updates: Record<string, string | null> }) => Promise<EnvPreviewResult>;
  updateEnv: (payload: {
    target?: EnvSaveTarget;
    updates: Record<string, string | null>;
    expectedMtimeMs?: number | null;
    expectedMtimes?: { app?: number | null; secrets?: number | null; local?: number | null };
    restartNow?: boolean;
    reason?: string;
  }) => Promise<{
    ok: boolean;
    code?: string;
    error?: string;
    disabledConnections?: string[];
    config?: ConfigurationSnapshot;
    backups?: BackupManifest[];
    runtimeState?: SupervisorState;
  }>;
  previewLayoutMigration: () => Promise<LayoutMigrationPreview>;
  applyLayoutMigration: (opts?: { removeLegacy?: boolean; restartNow?: boolean }) => Promise<LayoutMigrationResult>;
  listBackups: () => Promise<BackupManifest[]>;
  rollbackBackup: (backupId: string) => Promise<{
    ok: boolean;
    error?: string;
    config?: ConfigurationSnapshot;
    backups?: BackupManifest[];
    runtimeState?: SupervisorState;
  }>;
  createBackup: (reason?: string) => Promise<{
    ok: boolean;
    error?: string;
    backup?: BackupManifest | null;
    backups?: BackupManifest[];
  }>;
  pruneBackups: (keepCount?: number) => Promise<{
    ok: boolean;
    error?: string;
    removedCount?: number;
    keptCount?: number;
    backups?: BackupManifest[];
  }>;
  previewLegacy: (sourceDir?: string) => Promise<LegacyPreviewResult>;
  importLegacy: (opts?: {
    sourceDir?: string;
    overwriteExisting?: boolean;
    includeStateKeys?: string[];
    confirmMiraWatchHandoff?: boolean;
    enableUnconfirmed?: boolean;
  }) => Promise<LegacyImportResult>;
  exportTemplatePreview: (opts?: { templateName?: string; description?: string }) => Promise<{
    ok: boolean;
    error?: string;
    template?: TeamTemplateData;
    jsonText?: string;
    summary?: { connectionCount: number; projectCount: number; channels: string[]; extensions: string[]; trackers: string[] };
  }>;
  exportTemplateFile: (opts?: { templateName?: string; description?: string }) => Promise<{
    ok: boolean;
    canceled?: boolean;
    filePath?: string;
    error?: string;
    summary?: { connectionCount: number; projectCount: number; channels: string[]; extensions: string[]; trackers: string[] };
  }>;
  pickAndPreviewTemplate: () => Promise<TemplateImportPreview>;
  previewTemplateImport: (payload: { template?: TeamTemplateData; rawText?: string }) => Promise<TemplateImportPreview>;
  applyTemplateImport: (payload: { template?: TeamTemplateData; rawText?: string; mode?: 'merge' | 'replace' }) => Promise<{
    ok: boolean;
    code?: string;
    error?: string;
    importResult?: {
      ok: boolean;
      backupId: string | null;
      importedConnections: string[];
      skippedConnections: string[];
      importedProjects: string[];
      skippedProjects: string[];
      warnings: string[];
    };
    config?: ConfigurationSnapshot;
    backups?: BackupManifest[];
    runtimeState?: SupervisorState;
  }>;
  exportDiagnostics: () => Promise<DiagnosticsExportResult>;
  getDesktopPrefs: () => Promise<DesktopPrefs>;
  updateDesktopPrefs: (patch: Partial<DesktopPrefs>) => Promise<DesktopPrefs>;
  getRuntimeState: () => Promise<SupervisorState>;
  refreshSnapshot: () => Promise<SupervisorState>;
  startCore: () => Promise<{ ok: boolean; state: SupervisorState }>;
  stopCore: (opts?: { reason?: string; timeoutMs?: number; force?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  restartCore: (opts?: { reason?: string; timeoutMs?: number }) => Promise<{ ok: boolean; state?: SupervisorState; error?: string }>;
  drainCore: (opts?: { timeoutMs?: number }) => Promise<{ drained: boolean; timedOut: boolean }>;
  pauseIntake: (agentId?: string) => Promise<{ ok: boolean; runtimeState: SupervisorState }>;
  resumeIntake: (agentId?: string) => Promise<{ ok: boolean; runtimeState: SupervisorState }>;
  inspectPort: () => Promise<{ port: number; host: string; available: boolean; owner: PortOwnerInfo | null }>;
  setVerifyProbe: (opts: { active: boolean; agentId?: string; channel?: string; mode?: 'inbound_only' | 'full_observe'; requireMention?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  inspectConnectionTestLogs: (opts: { channel: string; agentId?: string; webhookPath?: string; since: number }) => Promise<ConnectionTestLogInspectResult>;
  getLiveGroups: () => Promise<{ ok: boolean; live: boolean; groups: LiveGroupInfo[] }>;
  gcWorktreesPreview: (repo?: string) => Promise<WorktreeGcResult>;
  gcWorktreesApply: (opts: { confirmed: boolean; repo?: string }) => Promise<WorktreeGcResult>;
  releaseLock: (opts: { confirmed: boolean; name: string; owner?: string }) => Promise<{ ok: boolean; error?: string }>;
  resetSession: (opts: { confirmed: boolean; channel?: string; chatId?: string; agentId?: string }) => Promise<{ ok: boolean; removedCount?: number; error?: string }>;
  sendTestMessage: (opts: { confirmed: boolean; channel?: string; chatId: string; agentId?: string; text: string }) => Promise<{ ok: boolean; pushed?: boolean; dryRun?: boolean; error?: string }>;
  discoverTools: () => Promise<DiscoveredToolsResult>;
  inspectGitRepo: (dirPath: string) => Promise<GitRepoInfo>;
  testOaAuth: (overrides?: { authBase?: string; apiBase?: string; corpid?: string; appKey?: string; appSecret?: string }) => Promise<OaAuthTestResult>;
  testAdev: () => Promise<AdevTestResult>;
  inspectChannels: () => Promise<Record<string, ChannelPluginInspectItem>>;
  installChannelSdk: (channelId: string) => Promise<{ ok: boolean; channelId?: string; sdkInstalled?: boolean; error?: string; plugins?: Record<string, ChannelPluginInspectItem> }>;
  testChannelAuth: (payload: { channelId: string; overrides?: Record<string, string> }) => Promise<ChannelAuthTestResult>;
  fetchChannelBotProfile: (payload: { channelId: string; agentId?: string; webhookPath?: string }) => Promise<ChannelBotProfileResult>;
  setChannelVerified: (payload: { channelId: string; verified: boolean; note?: string }) => Promise<{ ok: boolean; desktopPrefs?: DesktopPrefs; plugins?: Record<string, ChannelPluginInspectItem> }>;
  wechatRequestQr: () => Promise<{ ok: boolean; qrcode?: string; qrContent?: string; matrix?: QrMatrix | null; error?: string }>;
  wechatPollQr: (qrcode: string) => Promise<{ ok: boolean; status?: string; botId?: string; error?: string; plugins?: Record<string, ChannelPluginInspectItem> }>;
  previewSkillsSync: (opts?: { skillIds?: string[]; targetIds?: string[] }) => Promise<SkillsPreviewResult>;
  syncSkills: (opts: { skillIds: string[]; targetIds: string[] }) => Promise<{ ok: boolean; syncedCount?: number; skippedCount?: number; backupDir?: string | null; error?: string }>;
  getMcpAsset: (opts?: { release?: boolean }) => Promise<McpAssetStatus>;
  testMcpHealth: () => Promise<{ ok: boolean; port?: number; backend?: string; channels?: string[]; knownGroups?: number; error?: string }>;
  listSoulPrompts: () => Promise<{ ok: boolean; prompts: SoulPromptRole[] }>;
  rebuildSoulPrompts: () => Promise<{ ok: boolean; output?: string; prompts?: SoulPromptRole[]; error?: string }>;
  copyOaSecret: (id?: string) => Promise<boolean>;
  copyText?: (text: string) => Promise<boolean>;
  upsertConnection: (payload: { connection: Record<string, unknown>; expectedMtimeMs?: number | null; reason?: string; restartIfNeeded?: boolean }) => Promise<ConfigMutationResponse>;
  rebindConnection: (payload: { id: string; localTool: string; localBot: string; miraMode?: string; miraChatRoom?: string; miraChatAs?: string; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  unbindConnection: (payload: { id: string; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  toggleConnectionEnabled: (payload: { id: string; enabled: boolean; draft?: boolean; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  deleteConnection: (payload: { id: string; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  upsertGroup: (payload: { group: Record<string, unknown>; expectedMtimeMs?: number | null; reason?: string }) => Promise<ConfigMutationResponse>;
  deleteGroup: (payload: { key: string; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  upsertProject: (payload: { project: Record<string, unknown>; expectedMtimeMs?: number | null; reason?: string }) => Promise<ConfigMutationResponse>;
  deleteProject: (payload: { key: string; expectedMtimeMs?: number | null }) => Promise<ConfigMutationResponse>;
  listPatrolSchedules: () => Promise<PatrolListResult>;
  upsertPatrolSchedule: (payload: {
    key?: string;
    channel: string;
    chatId: string;
    chatType?: 'group' | 'private';
    agentId?: string;
    enabled?: boolean;
    intervalMin?: number;
    allDay?: boolean;
    silentWhenEmpty?: boolean;
    workStart?: string;
    workEnd?: string;
    weekdaysOnly?: boolean;
    extraArgs?: string;
  }) => Promise<PatrolListResult>;
  togglePatrolSchedule: (payload: { key: string; enabled: boolean }) => Promise<PatrolListResult>;
  runPatrolNow: (payload: { key: string; extraArgs?: string }) => Promise<PatrolListResult>;
  deletePatrolSchedule: (payload: { key: string }) => Promise<PatrolListResult>;
  pickDirectory: (opts?: { title?: string; defaultPath?: string }) => Promise<{ canceled: boolean; path: string }>;
  openKnownPath: (key: 'home' | 'config' | 'data' | 'logs' | 'backups' | 'mcp') => Promise<{ ok: boolean; path?: string; error?: string }>;
  setOverlayDimmed?: (dimmed: boolean) => Promise<{ ok: boolean }>;
  getUpdateState?: () => Promise<AppUpdateState | null>;
  checkForUpdates?: (opts?: { manual?: boolean }) => Promise<{ ok: boolean; hasUpdate?: boolean; error?: string; state?: AppUpdateState }>;
  downloadUpdate?: () => Promise<{ ok: boolean; filePath?: string; checksumVerified?: boolean; error?: string; state?: AppUpdateState }>;
  cancelUpdateDownload?: () => Promise<{ ok: boolean }>;
  installUpdate?: () => Promise<{ ok: boolean; canceled?: boolean; error?: string; state?: AppUpdateState }>;
  ignoreUpdateVersion?: (opts?: { version?: string; clear?: boolean }) => Promise<{ ok: boolean; state?: AppUpdateState }>;
  openReleasePage?: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  openChangelogPage?: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  quitSafely: () => Promise<{ ok: boolean }>;
  onRuntimeState: (cb: (state: SupervisorState) => void) => () => void;
  onVerifyCapture: (cb: (capture: VerifyCaptureEvent) => void) => () => void;
  onNavigate: (cb: (payload: { route: NavRoute }) => void) => () => void;
  onPrefsChanged: (cb: (prefs: DesktopPrefs) => void) => () => void;
  onUpdateState?: (cb: (state: AppUpdateState) => void) => () => void;
}

declare global {
  interface Window {
    chatDevDesktop: ChatDevDesktopApi;
  }
}
