const fs = require('node:fs');
const path = require('node:path');
const { buildHomePaths, resolveActiveConfigPaths, CORE_DIR, REPO_ROOT } = require('./paths');
const {
  ENV_DEFAULTS,
  findSensitiveKeysInAppConfig,
  resolveSecretPlaceholder,
} = require('./schema');
const {
  statFileSafe,
  readJsonFileSafe,
  loadEffectiveEnvMap,
} = require('./loader');
const {
  isSensitiveEnvKey,
  maskSecretValue,
  maskWebhookUrl,
  redactEnvRecord,
  redactJsonValue,
  redactRawEnvText,
} = require('./redact');

const KNOWN_CHANNELS = [
  {
    id: 'weaver-oa',
    name: '泛微 OA',
    transport: 'webhook',
    requiredEnv: ['OA_AUTH_BASE', 'OA_API_BASE', 'OA_CORPID', 'OA_APP_KEY', 'OA_APP_SECRET'],
    optionalEnv: ['OA_AUTH_MODE', 'CALLBACK_SECRET', 'ROBOT_WEBHOOK_TOKEN', 'ROBOT_SIGN_SECRET', 'ROBOT_UID', 'PUSH_USER_UID', 'PUSH_TENANT_KEY'],
  },
  {
    id: 'dingtalk',
    name: '钉钉',
    transport: 'stream',
    requiredEnv: ['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET'],
    optionalEnv: ['DINGTALK_ROBOT_CODE'],
  },
  {
    id: 'feishu',
    name: '飞书',
    transport: 'websocket',
    requiredEnv: ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'],
    optionalEnv: [],
  },
  {
    id: 'wecom',
    name: '企业微信',
    transport: 'websocket',
    requiredEnv: ['WECOM_BOT_ID', 'WECOM_BOT_SECRET'],
    optionalEnv: [],
  },
  {
    id: 'wechat',
    name: '微信（可选）',
    transport: 'long-poll',
    requiredEnv: [],
    optionalEnv: ['WECHAT_AUTH_FILE', 'WECHAT_ALLOWED_USERS'],
  },
];

// ENV_DEFAULTS 由 schema.js 统一导出

function parseCsv(val, fallback = []) {
  if (val === undefined || val === null || val === '') return [...fallback];
  return String(val).split(',').map((s) => s.trim()).filter(Boolean);
}

// 文件安全读取函数由 loader.js 统一提供

function resolveRelativeFromBase(rawPath, baseDir, fallback) {
  const clean = String(rawPath || '').trim();
  if (!clean) return fallback;
  return path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
}

function resolveLocalBotTarget(agentRaw, effectiveEnv) {
  const overrides = agentRaw?.overrides && typeof agentRaw.overrides === 'object' ? agentRaw.overrides : {};
  const explicitBackend = String(overrides.agentBackend || agentRaw?.agentBackend || '').trim();
  const backend = explicitBackend || String(effectiveEnv.AGENT_BACKEND || 'openbot').trim() || 'openbot';
  const usesGlobalDefaultBackend = !explicitBackend;

  let botId = '';
  let botMode = '';
  let botSource = 'explicit';

  if (backend === 'mira') {
    botMode = String(overrides.miraMode || agentRaw?.miraMode || effectiveEnv.MIRA_MODE || (overrides.miraAssistant || agentRaw?.miraAssistant || effectiveEnv.MIRA_ASSISTANT ? 'chat' : 'session')).trim();
    const explicitTarget = String(overrides.miraAssistant || agentRaw?.miraAssistant || overrides.miraChatRoom || agentRaw?.miraChatRoom || '').trim();
    const fallbackTarget = String(effectiveEnv.MIRA_ASSISTANT || effectiveEnv.MIRA_CHAT_ROOM || '').trim();
    botId = explicitTarget || fallbackTarget;
    if (!explicitTarget && fallbackTarget) botSource = 'env-default';
    else if (!explicitTarget) botSource = 'missing';
  } else if (backend === 'openbot') {
    const explicitTarget = String(overrides.openbotAgent || agentRaw?.openbotAgent || '').trim();
    const fallbackTarget = String(effectiveEnv.OPENBOT_AGENT || '').trim();
    botId = explicitTarget || fallbackTarget;
    if (!explicitTarget && fallbackTarget) botSource = 'env-default';
    else if (!explicitTarget) botSource = 'missing';
  } else if (backend === 'orca') {
    const explicitTarget = String(overrides.orcaBot || agentRaw?.orcaBot || overrides.orcaAgentId || agentRaw?.orcaAgentId || '').trim();
    const fallbackTarget = String(effectiveEnv.ORCA_BOT || effectiveEnv.ORCA_AGENT_ID || '').trim();
    botId = explicitTarget || fallbackTarget;
    if (!explicitTarget && fallbackTarget) botSource = 'env-default';
    else if (!explicitTarget) botSource = 'missing';
  } else if (backend === 'openmausbot') {
    const explicitTarget = String(overrides.agentBot || agentRaw?.agentBot || '').trim();
    const fallbackTarget = String(effectiveEnv.AGENT_BOT || '').trim();
    botId = explicitTarget || fallbackTarget;
    if (!explicitTarget && fallbackTarget) botSource = 'env-default';
    else if (!explicitTarget) botSource = 'missing';
  } else {
    botId = String(overrides.agentBot || agentRaw?.agentBot || '').trim();
    botSource = botId ? 'explicit' : 'unknown';
  }

  if (agentRaw.draft && botSource === 'env-default') {
    botId = '';
    botSource = 'missing';
  }
  return {
    tool: backend,
    botId,
    botMode,
    botSource,
    usesGlobalDefaultBackend,
    targetKey: botId ? `${backend}:${botMode || 'default'}:${botId}` : '',
  };
}

function classifyPermissionMode(list) {
  if (!Array.isArray(list) || list.length === 0) return { mode: 'inherit', users: [] };
  if (list.includes('*')) return { mode: 'allow_all', users: ['*'] };
  return { mode: 'allowlist', users: list };
}

function classifyDelegatePermissionMode(rule) {
  if (rule.enabled === false) return { mode: 'disabled', users: [] };
  if (!Array.isArray(rule.allowedTriggerUsers)) return { mode: 'inherit', users: [] };
  if (rule.allowedTriggerUsers.length === 0 || rule.allowedTriggerUsers.includes('*')) {
    return { mode: 'allow_all', users: rule.allowedTriggerUsers.length === 0 ? [] : ['*'], explicitEmptyArray: rule.allowedTriggerUsers.length === 0 };
  }
  return { mode: 'allowlist', users: rule.allowedTriggerUsers };
}

function parseGroupsSnapshot(groupsData, effectiveEnv) {
  const projects = {};
  const rawProjects = groupsData?.projects && typeof groupsData.projects === 'object' ? groupsData.projects : {};
  for (const [key, proj] of Object.entries(rawProjects)) {
    if (!proj || typeof proj !== 'object') continue;
    const repos = (Array.isArray(proj.repos) ? proj.repos : []).map((r) => {
      const repoPath = String(r?.path || '').trim();
      return {
        role: String(r?.role || '').trim(),
        path: repoPath,
        exists: repoPath ? fs.existsSync(repoPath) : false,
      };
    });
    projects[key] = {
      key,
      name: String(proj.name || key),
      baseBranch: String(proj.baseBranch || effectiveEnv.GIT_BASE_BRANCH || 'master').trim() || 'master',
      testBranches: Array.isArray(proj.testBranches) && proj.testBranches.length
        ? proj.testBranches.map((b) => String(b).trim()).filter(Boolean)
        : parseCsv(effectiveEnv.GIT_TEST_BRANCHES, ['test', 'dev']),
      modules: Array.isArray(proj.modules) ? proj.modules.map((m) => String(m).trim()).filter(Boolean) : [],
      repos,
    };
  }

  const groups = [];
  const rawGroups = groupsData?.groups && typeof groupsData.groups === 'object' ? groupsData.groups : {};
  // 与 groups.resolveGroupContext 保持一致，历史裸群 ID 只属于泛微 OA。

  for (const [rawKey, g] of Object.entries(rawGroups)) {
    if (!g || typeof g !== 'object') continue;
    const colonIdx = rawKey.indexOf(':');
    const hasChannelPrefix = colonIdx > 0 && KNOWN_CHANNELS.some((c) => c.id === rawKey.slice(0, colonIdx));
    const channel = hasChannelPrefix ? rawKey.slice(0, colonIdx) : 'weaver-oa';
    const chatId = hasChannelPrefix ? rawKey.slice(colonIdx + 1) : rawKey;
    const projectKeys = Array.isArray(g.projects) ? g.projects.map(String) : (g.project ? [String(g.project)] : []);
    const allowedUsersRaw = Array.isArray(g.allowedUsers) ? g.allowedUsers.map((s) => String(s || '').trim()).filter(Boolean) : null;
    const directPermission = classifyPermissionMode(allowedUsersRaw);

    const delegateRules = [];
    const pushRule = (r, fallbackAgentId = '') => {
      if (!r || typeof r !== 'object') return;
      const peopleRaw = r.people !== undefined ? r.people : r.delegates;
      const people = (Array.isArray(peopleRaw) ? peopleRaw : [])
        .filter((p) => p && typeof p === 'object' && (p.uid || p.name))
        .map((p) => ({
          uid: String(p.uid || '').trim(),
          name: String(p.name || '').trim(),
          aliases: Array.isArray(p.aliases) ? p.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [],
        }));
      const perm = classifyDelegatePermissionMode(r);
      delegateRules.push({
        agentId: String(r.agentId || fallbackAgentId || '').trim(),
        enabled: r.enabled !== false,
        people,
        permission: perm,
      });
    };
    if (Array.isArray(g.delegates)) {
      for (const r of g.delegates) pushRule(r);
    } else if (g.delegates && typeof g.delegates === 'object') {
      for (const [aid, r] of Object.entries(g.delegates)) pushRule(r, aid);
    }
    if (g.productAssistant) pushRule(g.productAssistant, 'product-beichen');

    groups.push({
      key: rawKey,
      channel,
      chatId,
      name: String(g.name || ''),
      note: String(g.note || ''),
      projectKeys,
      agents: Array.isArray(g.agents) ? g.agents.map(String).filter(Boolean) : [],
      agentsUnrestricted: !Array.isArray(g.agents) || g.agents.length === 0,
      directPermission,
      delegateRules,
    });
  }

  return { projects, groups };
}

function readConfiguration(homeDir, options = {}) {
  const merged = loadEffectiveEnvMap(homeDir, { includeDefaults: true });
  const {
    env: effectiveEnv,
    sources: envSources,
    baseEnv,
    localEnv,
    activePaths: paths,
    files: { appFile, secretsFile, localEnvFile },
  } = merged;

  const agentsFilePath = resolveRelativeFromBase(effectiveEnv.AGENTS_CONFIG_FILE, paths.homeDir, paths.active.agentsFile);
  const groupsFilePath = resolveRelativeFromBase(effectiveEnv.GROUPS_CONFIG_FILE, paths.homeDir, paths.active.groupsFile);
  const desktopFilePath = paths.active.desktopPrefsFile;
  const dataDir = resolveRelativeFromBase(effectiveEnv.DATA_DIR, paths.homeDir, paths.dataDir);
  const logDir = resolveRelativeFromBase(effectiveEnv.LOG_DIR, paths.homeDir, paths.logDir);
  const isSourceCore = path.resolve(paths.homeDir).toLowerCase() === path.resolve(CORE_DIR).toLowerCase();
  const defaultWorktreeRoot = isSourceCore ? path.join(REPO_ROOT, '..', '.worktrees') : paths.worktreeDir;
  const worktreeRoot = resolveRelativeFromBase(effectiveEnv.WORKTREE_ROOT, paths.homeDir, defaultWorktreeRoot);
  const agentCwd = resolveRelativeFromBase(effectiveEnv.AGENT_CWD, paths.homeDir, isSourceCore ? REPO_ROOT : paths.homeDir);

  const agentsFile = readJsonFileSafe(agentsFilePath);
  const groupsFile = readJsonFileSafe(groupsFilePath);
  const desktopFile = readJsonFileSafe(desktopFilePath);
  const oaRuntimeMetaFile = readJsonFileSafe(path.join(dataDir, 'oa-runtime-meta.json'));

  const oaRuntimeFallback = { uids: {}, names: {}, routes: {} };
  if (oaRuntimeMetaFile.data && typeof oaRuntimeMetaFile.data === 'object' && !Array.isArray(oaRuntimeMetaFile.data)) {
    const scopeEntries = Object.entries(oaRuntimeMetaFile.data).filter(([, v]) => v && typeof v === 'object');
    const preferredBase = String(effectiveEnv.OA_API_BASE || effectiveEnv.OA_AUTH_BASE || '').replace(/\/+$/, '').toLowerCase();
    scopeEntries.sort(([ka], [kb]) => {
      const aMatch = preferredBase && ka.toLowerCase().includes(preferredBase) ? 1 : 0;
      const bMatch = preferredBase && kb.toLowerCase().includes(preferredBase) ? 1 : 0;
      return aMatch - bMatch;
    });
    for (const [, scopeVal] of scopeEntries) {
      if (scopeVal.robotUids && typeof scopeVal.robotUids === 'object') {
        for (const [aid, uid] of Object.entries(scopeVal.robotUids)) {
          if (/^\d+$/.test(String(uid || '').trim())) oaRuntimeFallback.uids[aid] = String(uid).trim();
        }
      }
      if (scopeVal.robotNames && typeof scopeVal.robotNames === 'object') {
        for (const [aid, name] of Object.entries(scopeVal.robotNames)) {
          if (String(name || '').trim()) oaRuntimeFallback.names[aid] = String(name).trim();
        }
      }
      if (scopeVal.robotRoutes && typeof scopeVal.robotRoutes === 'object') {
        for (const [aid, route] of Object.entries(scopeVal.robotRoutes)) {
          if (String(route || '').trim()) oaRuntimeFallback.routes[aid] = String(route).trim();
        }
      }
    }
  }

  const issues = [];
  const hasAnyConfigFile = appFile.exists || secretsFile.exists || localEnvFile.exists || agentsFile.exists || groupsFile.exists;

  if (!hasAnyConfigFile) {
    issues.push({
      level: 'warning',
      code: 'EMPTY_CONFIG',
      scope: 'system',
      target: paths.homeDir,
      message: '当前数据目录尚未初始化任何配置文件（config/app.json / config/secrets.env / config/agents.json）。',
      hint: '可先在设置中保存基础监听配置，或使用「从旧版源码预览/导入」检查现有配置。',
    });
  }

  if (appFile.error) {
    issues.push({ level: 'error', code: 'INVALID_APP_JSON', scope: 'system', target: appFile.path, message: `${appFile.relativePath} 解析失败：${appFile.error}`, hint: '请修正 JSON 语法或从备份恢复。' });
  } else if (appFile.data) {
    const leakedSecretPaths = findSensitiveKeysInAppConfig(appFile.data);
    if (leakedSecretPaths.length > 0) {
      issues.push({
        level: 'warning',
        code: 'SECRET_IN_APP_JSON',
        scope: 'system',
        target: appFile.path,
        message: `检测到 ${appFile.relativePath} 中包含敏感字段（${leakedSecretPaths.join('、')}），建议仅在 config/secrets.env 中保存密钥。`,
        hint: '请将这些密钥移入 config/secrets.env，避免随通用配置误分享。',
      });
    }
  }
  if (secretsFile.error) {
    issues.push({ level: 'error', code: 'ENV_READ_ERROR', scope: 'env', target: secretsFile.path, message: `读取 ${secretsFile.relativePath} 失败：${secretsFile.error}`, hint: '请检查文件权限或编码。' });
  }
  if (localEnvFile.error) {
    issues.push({ level: 'error', code: 'ENV_LOCAL_READ_ERROR', scope: 'env', target: localEnvFile.path, message: `读取 ${localEnvFile.relativePath} 失败：${localEnvFile.error}`, hint: '请检查文件权限或编码。' });
  }
  if (agentsFile.error) {
    issues.push({ level: 'error', code: 'INVALID_AGENTS_JSON', scope: 'agents', target: agentsFilePath, message: `agents.json 解析失败：${agentsFile.error}`, hint: '请修正 JSON 语法或从备份恢复。' });
  }
  if (groupsFile.error) {
    issues.push({ level: 'error', code: 'INVALID_GROUPS_JSON', scope: 'groups', target: groupsFilePath, message: `groups.json 解析失败：${groupsFile.error}`, hint: '请修正 JSON 语法或从备份恢复。' });
  }

  const rawPort = String(effectiveEnv.PORT || '17173').trim();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    issues.push({
      level: 'error',
      code: 'INVALID_PORT',
      scope: 'system',
      target: 'PORT',
      message: `端口配置 PORT=${rawPort} 无效，必须为 1~65535 之间的整数。`,
      hint: '请在系统设置中修改 PORT 后保存。',
    });
  }

  // 空目录尚未选择平台，已有配置仍兼容旧版默认 OA。
  const enabledChannels = hasAnyConfigFile ? parseCsv(effectiveEnv.CHANNELS, ['weaver-oa']) : [];
  const channelSummaries = KNOWN_CHANNELS.map((meta) => {
    const enabled = enabledChannels.includes(meta.id);
    const missingRequired = meta.requiredEnv.filter((k) => !String(effectiveEnv[k] || '').trim());
    const credentials = {};
    for (const k of [...meta.requiredEnv, ...meta.optionalEnv]) {
      const val = String(effectiveEnv[k] || '').trim();
      credentials[k] = {
        present: Boolean(val),
        sensitive: isSensitiveEnvKey(k),
        value: isSensitiveEnvKey(k) ? (val ? maskSecretValue(val) : '') : val,
        source: envSources[k] || 'unset',
      };
    }

    if (enabled && missingRequired.length > 0) {
      issues.push({
        level: 'error',
        code: 'MISSING_CHANNEL_CREDENTIALS',
        scope: 'channel',
        target: meta.id,
        message: `已启用通道「${meta.name} (${meta.id})」缺少必填配置：${missingRequired.join(', ')}`,
        hint: '请补齐通道应用凭证，或暂时停用该通道后再启动本机核心服务。',
      });
    }

    return {
      id: meta.id,
      name: meta.name,
      transport: meta.transport,
      enabled,
      ready: !enabled || missingRequired.length === 0,
      missingRequired,
      credentials,
    };
  });

  const { projects, groups } = parseGroupsSnapshot(groupsFile.data, effectiveEnv);

  const connections = [];
  const webhookOwners = new Map();
  const uidOwners = new Map();
  const botTargetOwners = new Map();

  const buildChannelBinding = (cid, cfg, id, extra = {}) => {
    const sec = cfg.security && typeof cfg.security === 'object' ? cfg.security : {};
    const resolvedWebhookUrl = resolveSecretPlaceholder(String(cfg.webhookUrl || '').trim(), effectiveEnv);
    const resolvedCallbackSecret = resolveSecretPlaceholder(String(cfg.callbackSecret || '').trim(), effectiveEnv);
    const perWebhookToken = resolveSecretPlaceholder(String(cfg.webhookToken || '').trim(), effectiveEnv);
    const perSignSecret = resolveSecretPlaceholder(String(cfg.signSecret || '').trim(), effectiveEnv);
    const effectiveWebhookToken = perWebhookToken || (cid === 'weaver-oa' ? envOaWebhookToken : '');
    const effectiveSignSecret = sec.signEnabled === false
      ? ''
      : (perSignSecret || (cid === 'weaver-oa' ? envOaSignSecret : ''));
    return {
      channel: cid,
      uid: cfg.uid !== undefined ? String(cfg.uid).trim() : '',
      name: cfg.name !== undefined ? String(cfg.name).trim() : '',
      webhookPath: cfg.webhookPath
        ? (String(cfg.webhookPath).startsWith('/') ? String(cfg.webhookPath).trim() : `/${String(cfg.webhookPath).trim()}`)
        : (cid === 'weaver-oa' ? `/webhook/weaver-oa/${id}` : ''),
      webhookUrlMasked: resolvedWebhookUrl
        ? maskWebhookUrl(resolvedWebhookUrl)
        : (effectiveWebhookToken ? maskSecretValue(effectiveWebhookToken) : ''),
      callbackIp: typeof cfg.callbackIp === 'string' ? cfg.callbackIp : '',
      hasCallbackSecret: Boolean(resolvedCallbackSecret),
      hasWebhookToken: Boolean(effectiveWebhookToken),
      hasSignSecret: Boolean(effectiveSignSecret),
      webhookInherited: cid === 'weaver-oa' && !resolvedWebhookUrl && !perWebhookToken && Boolean(envOaWebhookToken),
      signInherited: cid === 'weaver-oa' && sec.signEnabled !== false && !perSignSecret && Boolean(envOaSignSecret),
      security: {
        keywordEnabled: Boolean(sec.keywordEnabled),
        keywords: Array.isArray(sec.keywords) ? sec.keywords.map((s) => String(s).trim()).filter(Boolean) : [],
        ipWhitelistEnabled: Boolean(sec.ipWhitelistEnabled),
        ipWhitelist: Array.isArray(sec.ipWhitelist) ? sec.ipWhitelist.map((s) => String(s).trim()).filter(Boolean) : [],
        signEnabled: sec.signEnabled !== undefined ? Boolean(sec.signEnabled) : Boolean(effectiveSignSecret),
      },
      ...extra,
    };
  };

  const envOaWebhookToken = String(effectiveEnv.ROBOT_WEBHOOK_TOKEN || '').trim();
  const envOaSignSecret = String(effectiveEnv.ROBOT_SIGN_SECRET || '').trim();
  const rawAgents = agentsFile.data?.agents && typeof agentsFile.data.agents === 'object' ? agentsFile.data.agents : {};
  const agentIds = Object.keys(rawAgents);

  for (const [id, raw] of Object.entries(rawAgents)) {
    if (!raw || typeof raw !== 'object') continue;
    const channelBindings = {};
    if (raw.channels && typeof raw.channels === 'object') {
      for (const [cid, cfg] of Object.entries(raw.channels)) {
        if (!cfg || typeof cfg !== 'object') continue;
        channelBindings[cid] = buildChannelBinding(cid, cfg, id);
      }
    }
    if (raw.oa && typeof raw.oa === 'object' && !channelBindings['weaver-oa']) {
      channelBindings['weaver-oa'] = buildChannelBinding('weaver-oa', raw.oa, id, { legacyOaField: true });
    }

    if (channelBindings['weaver-oa']) {
      if (!channelBindings['weaver-oa'].uid && oaRuntimeFallback.uids[id]) {
        channelBindings['weaver-oa'].uid = oaRuntimeFallback.uids[id];
      }
      if ((!channelBindings['weaver-oa'].name || channelBindings['weaver-oa'].name === id) && oaRuntimeFallback.names[id]) {
        channelBindings['weaver-oa'].name = oaRuntimeFallback.names[id];
      }
    }

    const boundChannels = Object.keys(channelBindings);
    const localTarget = resolveLocalBotTarget(raw, effectiveEnv);
    const linkedGroups = groups
      .filter((g) => !boundChannels.length || boundChannels.includes(g.channel))
      .filter((g) => g.agentsUnrestricted || g.agents.includes(id))
      .map((g) => ({ key: g.key, chatId: g.chatId, name: g.name || g.chatId, channel: g.channel }));

    const connIssues = [];

    if (boundChannels.length > 1) {
      const msg = `连接「${id}」在一个记录中挂载了多个平台通道（${boundChannels.join(', ')}），迁移/管理时建议拆分或核对引用关系。`;
      connIssues.push(msg);
      issues.push({ level: 'warning', code: 'MULTI_CHANNEL_AGENT', scope: 'connection', target: id, message: msg, hint: '确认各平台身份是否按独立连接管理。' });
    }

    for (const [cid, b] of Object.entries(channelBindings)) {
      if (b.webhookPath) {
        const key = `${cid}:${b.webhookPath}`;
        if (webhookOwners.has(key)) {
          const msg = `回调路径 ${b.webhookPath} 被「${webhookOwners.get(key)}」与「${id}」重复使用。`;
          connIssues.push(msg);
          issues.push({ level: 'error', code: 'DUPLICATE_WEBHOOK_PATH', scope: 'connection', target: id, message: msg, hint: '请为每个机器人配置唯一的回调路径。' });
        } else {
          webhookOwners.set(key, id);
        }
      }
      if (b.uid) {
        const key = `${cid}:${b.uid}`;
        const prevOwner = uidOwners.get(key);
        const curEnabled = raw.enabled !== false;
        const curTool = localTarget.tool;
        if (prevOwner) {
          const crossToolInactive = prevOwner.tool !== curTool && (!prevOwner.enabled || !curEnabled);
          if (!crossToolInactive) {
            const msg = `线上机器人 UID ${b.uid}（${cid}）被「${prevOwner.id}」与「${id}」重复绑定。`;
            connIssues.push(msg);
            issues.push({ level: 'error', code: 'DUPLICATE_ROBOT_UID', scope: 'connection', target: id, message: msg, hint: '每个线上机器人只能固定绑定一条连接。' });
          }
          if (curEnabled && !prevOwner.enabled) {
            uidOwners.set(key, { id, tool: curTool, enabled: curEnabled });
          }
        } else {
          uidOwners.set(key, { id, tool: curTool, enabled: curEnabled });
        }
      }
    }

    if (localTarget.usesGlobalDefaultBackend) {
      const msg = `连接「${id}」未显式指定 agentBackend，当前继承全局默认（${localTarget.tool}）。`;
      connIssues.push(msg);
      issues.push({ level: 'warning', code: 'IMPLICIT_DEFAULT_BACKEND', scope: 'connection', target: id, message: msg, hint: '建议在连接中显式写入工具与具体 Bot，避免修改全局默认值导致误切。' });
    }

    if (localTarget.targetKey) {
      const prev = botTargetOwners.get(localTarget.targetKey);
      if (prev) {
        const msg = `连接「${id}」与「${prev}」指向同一个本地 Bot（${localTarget.tool} / ${localTarget.botId}），可能共用同一聊天窗口。`;
        connIssues.push(msg);
        issues.push({ level: 'warning', code: 'SHARED_BOT_TARGET', scope: 'connection', target: id, message: msg, hint: '建议为每个线上机器人分别绑定独立本地 Bot。' });
      } else {
        botTargetOwners.set(localTarget.targetKey, id);
      }
    } else if (!raw.draft) {
      const msg = `连接「${id}」尚未指定具体本地 Bot（${localTarget.tool}）。`;
      connIssues.push(msg);
      issues.push({ level: 'warning', code: 'MISSING_LOCAL_BOT', scope: 'connection', target: id, message: msg, hint: '请在本地智能体或连接详情中指定目标 Bot。' });
    }

    const rawConnName = String(raw.name || '').trim();
    const resolvedConnName = (rawConnName && rawConnName !== id)
      ? rawConnName
      : String(channelBindings['weaver-oa']?.name || rawConnName || id);

    connections.push({
      id,
      name: resolvedConnName,
      role: String(raw.role || raw.overrides?.role || '').trim(),
      enabled: raw.enabled !== false,
      draft: Boolean(raw.draft),
      sourceType: String(raw.sourceType || '').trim(),
      channelBindings,
      primaryChannel: boundChannels[0] || enabledChannels[0] || 'weaver-oa',
      localTarget,
      maxConcurrent: Number.isFinite(Number(raw.maxConcurrent)) ? Math.floor(Number(raw.maxConcurrent)) : null,
      context: {
        repos: Boolean(raw.context?.repos),
        worktree: Boolean(raw.context?.worktree),
      },
      reply: {
        requirePublicTag: Boolean(raw.reply?.requirePublicTag),
      },
      extensions: Array.isArray(raw.extensions) ? raw.extensions.map(String) : [],
      linkedGroups,
      issues: connIssues,
    });
  }

  // 校验群引用与仓库路径
  for (const proj of Object.values(projects)) {
    for (const repo of proj.repos) {
      if (repo.path && !repo.exists) {
        issues.push({
          level: 'warning',
          code: 'MISSING_REPO_PATH',
          scope: 'project',
          target: proj.key,
          message: `项目「${proj.name} (${proj.key})」配置的仓库路径不存在：${repo.path}`,
          hint: '如该电脑未克隆此仓库，请在「群与项目」中核对或更新本地路径。',
        });
      }
    }
  }

  for (const g of groups) {
    for (const pk of g.projectKeys) {
      if (!projects[pk]) {
        issues.push({
          level: 'warning',
          code: 'UNKNOWN_PROJECT_REF',
          scope: 'group',
          target: g.key,
          message: `群「${g.name || g.chatId}」引用了未定义的项目代号：${pk}`,
          hint: '请在 groups.json 的 projects 中补全该项目配置。',
        });
      }
    }
    if (agentIds.length > 0) {
      for (const aid of g.agents) {
        if (!agentIds.includes(aid)) {
          issues.push({
            level: 'warning',
            code: 'UNKNOWN_AGENT_REF',
            scope: 'group',
            target: g.key,
            message: `群「${g.name || g.chatId}」允许列表引用了未在 agents.json 注册的连接：${aid}`,
            hint: '请检查连接 ID 拼写或补建对应连接。',
          });
        }
      }
    }
    for (const rule of g.delegateRules) {
      if (rule.permission.explicitEmptyArray) {
        issues.push({
          level: 'warning',
          code: 'DELEGATE_EMPTY_ALLOWLIST',
          scope: 'group',
          target: g.key,
          message: `群「${g.name || g.chatId}」的代答规则（${rule.agentId || '默认'}）显式配置了空数组 allowedTriggerUsers: []，当前语义为允许所有人触发。`,
          hint: '若本意是关闭代答，请改用 enabled: false。',
        });
      }
    }
  }

  const blockingIssues = issues.filter((i) => i.level === 'error');
  const readinessState = !hasAnyConfigFile
    ? 'empty'
    : (blockingIssues.length > 0 ? 'error' : 'ready');

  const envRedacted = {};
  for (const [k, v] of Object.entries(effectiveEnv)) {
    envRedacted[k] = {
      sensitive: isSensitiveEnvKey(k),
      present: Boolean(String(v ?? '').trim()),
      value: isSensitiveEnvKey(k) ? (String(v ?? '').trim() ? maskSecretValue(v) : '') : String(v ?? ''),
      source: envSources[k] || 'default',
    };
  }

  const includePreviews = options.includePreviews !== false;
  const toRel = (filePath) => path.relative(paths.homeDir, filePath).replace(/\\/g, '/');

  const filesObj = {
    app: { path: appFile.path, relativePath: appFile.relativePath, exists: appFile.exists, mtimeMs: appFile.mtimeMs, size: appFile.size, error: appFile.error },
    secrets: { path: secretsFile.path, relativePath: secretsFile.relativePath, exists: secretsFile.exists, mtimeMs: secretsFile.mtimeMs, size: secretsFile.size, error: secretsFile.error },
    local: { path: localEnvFile.path, relativePath: localEnvFile.relativePath, exists: localEnvFile.exists, mtimeMs: localEnvFile.mtimeMs, size: localEnvFile.size, error: localEnvFile.error },
    agents: { path: agentsFilePath, relativePath: toRel(agentsFilePath), exists: agentsFile.exists, mtimeMs: agentsFile.mtimeMs, size: agentsFile.size, error: agentsFile.error },
    groups: { path: groupsFilePath, relativePath: toRel(groupsFilePath), exists: groupsFile.exists, mtimeMs: groupsFile.mtimeMs, size: groupsFile.size, error: groupsFile.error },
    desktop: { path: desktopFilePath, relativePath: toRel(desktopFilePath), exists: desktopFile.exists, mtimeMs: desktopFile.mtimeMs, size: desktopFile.size, error: desktopFile.error },
  };
  filesObj.env = filesObj.secrets;
  filesObj.envLocal = filesObj.local;

  const previewsObj = includePreviews ? {
    app: appFile.data !== null ? JSON.stringify(redactJsonValue(appFile.data), null, 2) : (appFile.raw !== null ? '/* 无法解析为 JSON，已隐藏原始内容以防密钥泄露 */' : null),
    secrets: secretsFile.raw !== null ? redactRawEnvText(secretsFile.raw) : null,
    local: localEnvFile.raw !== null ? redactRawEnvText(localEnvFile.raw) : null,
    agents: agentsFile.data !== null ? JSON.stringify(redactJsonValue(agentsFile.data), null, 2) : (agentsFile.raw !== null ? '/* 无法解析为 JSON，已隐藏原始内容以防密钥泄露 */' : null),
    groups: groupsFile.data !== null ? JSON.stringify(redactJsonValue(groupsFile.data), null, 2) : (groupsFile.raw !== null ? '/* 无法解析为 JSON */' : null),
    desktop: desktopFile.data !== null ? JSON.stringify(desktopFile.data, null, 2) : (desktopFile.raw !== null ? '/* 无法解析为 JSON */' : null),
  } : undefined;
  if (previewsObj) {
    previewsObj.env = previewsObj.secrets;
    previewsObj.envLocal = previewsObj.local;
  }

  return {
    homeDir: paths.homeDir,
    configDir: paths.configDir,
    layout: paths.layout,
    needsMigration: paths.needsMigration,
    legacyFilesPresent: paths.legacyFilesPresent,
    isSourceCore,
    hasAnyConfigFile,
    files: filesObj,
    system: {
      port: Number.isInteger(port) ? port : 17173,
      rawPort,
      host: String(effectiveEnv.HOST || '0.0.0.0').trim() || '0.0.0.0',
      publicBaseUrl: String(effectiveEnv.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
      channels: enabledChannels,
      extensions: parseCsv(effectiveEnv.EXTENSIONS, []),
      trackers: parseCsv(effectiveEnv.TRACKERS, []),
      agentBackend: String(effectiveEnv.AGENT_BACKEND || 'openbot').trim() || 'openbot',
      pushEnabled: effectiveEnv.PUSH_ENABLED !== '0',
      requireMention: effectiveEnv.REQUIRE_MENTION !== '0',
      maxParallel: Math.max(1, Number(effectiveEnv.MAX_PARALLEL || 3)),
      agentMaxConcurrent: Math.max(1, Number(effectiveEnv.AGENT_MAX_CONCURRENT || 2)),
      conflictStrategy: String(effectiveEnv.CONFLICT_STRATEGY || 'auto').trim().toLowerCase() || 'auto',
      dataDir,
      logDir,
      worktreeRoot,
      agentCwd,
      allowedTriggerUsers: parseCsv(effectiveEnv.ALLOWED_TRIGGER_USERS, []),
    },
    channels: channelSummaries,
    connections,
    legacySingleAgentMode: connections.length === 0 && hasAnyConfigFile,
    projects: Object.values(projects),
    groups,
    env: envRedacted,
    envBaseRedacted: redactEnvRecord(baseEnv),
    envLocalRedacted: redactEnvRecord(localEnv),
    issues,
    startupReadiness: {
      canStart: readinessState === 'ready',
      state: readinessState,
      blockingIssues,
    },
    previews: previewsObj,
  };
}

function inspectStateFiles(dataDir) {
  const candidates = [
    { key: 'sessions', file: 'agent-sessions.json', label: '群会话映射' },
    { key: 'history', file: 'agent-group-history.json', label: '群聊历史缓存' },
    { key: 'groupTokens', file: 'group-tokens.json', label: 'OA 群级回推凭证缓存' },
    { key: 'oaMeta', file: 'oa-runtime-meta.json', label: 'OA 自动学习元数据' },
    { key: 'tasks', file: 'tasks.json', label: '开发任务登记表' },
    { key: 'miraWatches', file: 'mira-watches.json', label: 'Mira 后台回复监听状态' },
    { key: 'productReqs', file: 'product-requirements.json', label: '产品需求池' },
  ];
  return candidates.map((item) => {
    const fullPath = path.join(dataDir, item.file);
    const st = statFileSafe(fullPath);
    let recordCount = null;
    if (st.exists && st.size <= 5 * 1024 * 1024) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (Array.isArray(parsed)) recordCount = parsed.length;
        else if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.items)) recordCount = parsed.items.length;
          else if (Array.isArray(parsed.tasks)) recordCount = parsed.tasks.length;
          else recordCount = Object.keys(parsed).length;
        }
      } catch {
        recordCount = null;
      }
    }
    return {
      ...item,
      path: fullPath,
      exists: st.exists,
      size: st.size,
      mtimeMs: st.mtimeMs,
      recordCount,
    };
  });
}

/**
 * 旧版源码目录只读迁移预览（桌面端建设方案 V2.1 §9.1 & M1 交付项）：
 * - 绝不修改源目录任何文件
 * - 自动识别项目根目录或 core/ 目录
 * - 输出发现的平台、连接映射、群与项目、失效仓库、相对路径转换预览及风险提示
 */
function previewLegacySource(inputDir, targetHomeDir) {
  const cleanInput = String(inputDir || '').trim();
  if (!cleanInput) {
    return { ok: false, error: '请提供需要预览的旧版源码目录（项目根目录或 core/ 目录）。' };
  }
  const absInput = path.resolve(cleanInput);
  if (!fs.existsSync(absInput) || !fs.statSync(absInput).isDirectory()) {
    return { ok: false, error: `目录不存在或不可读取：${absInput}` };
  }

  let resolvedCoreDir = absInput;
  const nestedCore = path.join(absInput, 'core');
  const looksLikeCore = (dir) => (
    fs.existsSync(path.join(dir, 'config', 'app.json'))
    || fs.existsSync(path.join(dir, 'config', 'secrets.env'))
    || fs.existsSync(path.join(dir, 'config', 'agents.json'))
    || fs.existsSync(path.join(dir, 'config', 'groups.json'))
    || fs.existsSync(path.join(dir, '.env'))
    || fs.existsSync(path.join(dir, '.env.local'))
    || fs.existsSync(path.join(dir, 'agents.json'))
    || fs.existsSync(path.join(dir, 'groups.json'))
    || fs.existsSync(path.join(dir, 'index.js'))
  );

  if (!looksLikeCore(absInput) && fs.existsSync(nestedCore) && fs.statSync(nestedCore).isDirectory()) {
    resolvedCoreDir = nestedCore;
  } else if (
    fs.existsSync(nestedCore)
    && !fs.existsSync(path.join(absInput, '.env'))
    && !fs.existsSync(path.join(absInput, 'config', 'app.json'))
    && (fs.existsSync(path.join(nestedCore, '.env')) || fs.existsSync(path.join(nestedCore, 'config', 'app.json')))
  ) {
    resolvedCoreDir = nestedCore;
  }

  const snapshot = readConfiguration(resolvedCoreDir, { includePreviews: true });
  const targetPaths = targetHomeDir ? buildHomePaths(targetHomeDir) : null;
  const stateFiles = inspectStateFiles(snapshot.system.dataDir);
  const risks = [];

  if (!snapshot.hasAnyConfigFile) {
    risks.push({
      level: 'warning',
      code: 'NO_LEGACY_FILES',
      message: `在 ${resolvedCoreDir} 未检测到 .env / .env.local / agents.json / groups.json。`,
    });
  }

  const proposedConnections = [];
  if (snapshot.connections.length > 0) {
    for (const c of snapshot.connections) {
      const channels = Object.keys(c.channelBindings);
      const hasIdentity = Object.values(c.channelBindings).some((b) => Boolean(b.uid || b.webhookPath));
      proposedConnections.push({
        id: c.id,
        name: c.name,
        sourceType: 'agents.json',
        channels: channels.length ? channels : [c.primaryChannel],
        localTool: c.localTarget.tool,
        localBot: c.localTarget.botId || '（未显式指定）',
        needsConfirmation: !hasIdentity || c.localTarget.usesGlobalDefaultBackend || c.localTarget.botSource !== 'explicit',
        defaultEnabledAfterImport: hasIdentity && c.localTarget.botSource === 'explicit',
        linkedGroupCount: c.linkedGroups.length,
        notes: [
          ...(c.localTarget.usesGlobalDefaultBackend ? [`依赖全局默认后端 ${c.localTarget.tool}，导入后将显式固定`] : []),
          ...(!hasIdentity ? ['缺少明确机器人身份，导入后保持未启用'] : []),
          ...(c.linkedGroups.length > 1 && ['openbot', 'mira'].includes(c.localTarget.tool)
            ? [`同一本地 Bot 将服务 ${c.linkedGroups.length} 个群，需核对工具侧上下文隔离`] : []),
        ],
      });
    }
  } else if (snapshot.hasAnyConfigFile) {
    const defaultBackend = snapshot.system.agentBackend;
    const defaultBot = defaultBackend === 'mira'
      ? (snapshot.env.MIRA_ASSISTANT?.value || snapshot.env.MIRA_CHAT_ROOM?.value || '')
      : defaultBackend === 'openbot'
        ? (snapshot.env.OPENBOT_AGENT?.value || '')
        : defaultBackend === 'orca'
          ? (snapshot.env.ORCA_BOT?.value || snapshot.env.ORCA_AGENT_ID?.value || '')
          : (snapshot.env.AGENT_BOT?.value || '');

    proposedConnections.push({
      id: 'default-legacy',
      name: '默认单机器人连接（待确认）',
      sourceType: 'legacy-env',
      channels: snapshot.system.channels,
      localTool: defaultBackend,
      localBot: defaultBot || '（未设置）',
      needsConfirmation: true,
      defaultEnabledAfterImport: false,
      linkedGroupCount: snapshot.groups.length,
      notes: ['源目录未配置 agents.json，属于历史单机器人模式；导入时需人工确认具体绑定目标后再启用。'],
    });
    risks.push({
      level: 'warning',
      code: 'LEGACY_SINGLE_ROBOT_MODE',
      message: '旧配置为单机器人模式（无 agents.json），导入后将生成待确认连接且不会自动启用。',
    });
  }

  for (const issue of snapshot.issues) {
    if (['SHARED_BOT_TARGET', 'MULTI_CHANNEL_AGENT', 'MISSING_REPO_PATH', 'DUPLICATE_WEBHOOK_PATH', 'DUPLICATE_ROBOT_UID', 'INVALID_AGENTS_JSON', 'INVALID_GROUPS_JSON', 'MISSING_CHANNEL_CREDENTIALS'].includes(issue.code)) {
      risks.push({
        level: issue.level,
        code: issue.code,
        message: issue.message,
      });
    }
  }

  const hasActiveMiraWatches = stateFiles.some((f) => f.key === 'miraWatches' && f.exists && (f.recordCount || 0) > 0);
  if (hasActiveMiraWatches) {
    risks.push({
      level: 'warning',
      code: 'MIRA_BACKGROUND_WATCHES',
      message: '检测到旧目录存在 Mira 后台回复监听记录，切换前务必先停止旧服务，避免两个实例同时恢复同一条后台回复。',
    });
  }

  const pathMappingPreview = [
    { key: 'DATA_DIR', oldPath: snapshot.system.dataDir, suggestedPath: targetPaths ? targetPaths.dataDir : snapshot.system.dataDir },
    { key: 'LOG_DIR', oldPath: snapshot.system.logDir, suggestedPath: targetPaths ? targetPaths.logDir : snapshot.system.logDir },
    { key: 'WORKTREE_ROOT', oldPath: snapshot.system.worktreeRoot, suggestedPath: targetPaths ? targetPaths.worktreeDir : snapshot.system.worktreeRoot },
    { key: 'AGENT_CWD', oldPath: snapshot.system.agentCwd, suggestedPath: targetPaths ? targetPaths.homeDir : snapshot.system.agentCwd },
  ];

  return {
    ok: true,
    readOnly: true,
    inputDir: absInput,
    resolvedCoreDir,
    snapshot,
    proposedConnections,
    stateFiles,
    pathMappingPreview,
    risks,
  };
}

function readOaRobotCredentials(homeDir, id) {
  const merged = loadEffectiveEnvMap(homeDir);
  const env = merged.env;
  const paths = merged.activePaths;
  const file = resolveRelativeFromBase(env.AGENTS_CONFIG_FILE, paths.homeDir, paths.active.agentsFile);
  const agent = id && readJsonFileSafe(file).data?.agents?.[id];
  const oa = agent?.channels?.['weaver-oa'] || agent?.oa || {};

  const perBotWebhookUrl = resolveSecretPlaceholder(String(oa.webhookUrl || '').trim(), env);
  const perBotWebhookToken = resolveSecretPlaceholder(String(oa.webhookToken || '').trim(), env);
  const envWebhookToken = String(env.ROBOT_WEBHOOK_TOKEN || '').trim();
  const perBotSignSecret = resolveSecretPlaceholder(String(oa.signSecret || '').trim(), env);
  const envSignSecret = String(env.ROBOT_SIGN_SECRET || '').trim();
  const signDisabled = oa?.security?.signEnabled === false;
  const callbackSecret = resolveSecretPlaceholder(String(oa.callbackSecret || '').trim(), env) || String(env.CALLBACK_SECRET || '').trim();

  return {
    callbackSecret,
    webhookUrl: perBotWebhookUrl || perBotWebhookToken || envWebhookToken || '',
    webhookInherited: !perBotWebhookUrl && !perBotWebhookToken && Boolean(envWebhookToken),
    signSecret: signDisabled ? '' : (perBotSignSecret || envSignSecret || ''),
    signInherited: !signDisabled && !perBotSignSecret && Boolean(envSignSecret),
  };
}

function readOaCallbackSecret(homeDir, id) {
  return readOaRobotCredentials(homeDir, id).callbackSecret;
}

module.exports = {
  readOaCallbackSecret,
  readOaRobotCredentials,
  KNOWN_CHANNELS,
  ENV_DEFAULTS,
  readConfiguration,
  previewLegacySource,
  inspectStateFiles,
};
