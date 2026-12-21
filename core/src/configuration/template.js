const fs = require('node:fs');
const path = require('node:path');
const { resolveActiveConfigPaths, ensureHomeLayout } = require('./paths');
const { readConfiguration } = require('./reader');
const { loadEffectiveEnvMap } = require('./loader');
const { isSensitiveEnvKey } = require('./redact');
const { applyEnvUpdatesToAppConfig } = require('./schema');
const {
  readJsonObjectOrEmpty,
  createBackupSnapshot,
  atomicWriteFile,
  rollbackBackup,
} = require('./writer');

const TEMPLATE_FORMAT = 'chatdevagent-team-template';
const TEMPLATE_VERSION = 1;
const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

const FORBIDDEN_TEMPLATE_KEYS = new Set([
  'secrets',
  'groups',
  'allowedUsers',
  'allowedTriggerUsers',
  'delegates',
  'desktopPrefs',
  'webhookUrl',
  'webhookToken',
  'callbackSecret',
  'signSecret',
  'appSecret',
  'clientSecret',
  'botSecret',
  'botToken',
  'corpid',
  'authBase',
  'apiBase',
  'publicBaseUrl',
  'dataDir',
  'logDir',
  'worktreeRoot',
  'agentCwd',
  'channelPluginDirs',
]);

const SECRET_CHANNEL_FIELDS = ['callbackSecret', 'webhookToken', 'signSecret', 'webhookUrl', 'appSecret', 'clientSecret', 'botSecret'];

function collectSecretValues(homeDir) {
  const secrets = new Set();
  const merged = loadEffectiveEnvMap(homeDir);
  for (const [k, v] of Object.entries(merged.env || {})) {
    const val = String(v || '').trim();
    if (isSensitiveEnvKey(k) && val.length >= 4) {
      secrets.add(val);
    }
  }
  const active = resolveActiveConfigPaths(homeDir).active;
  const agentsLoaded = readJsonObjectOrEmpty(active.agentsFile, { agents: {} });
  if (!agentsLoaded.ok && agentsLoaded.error) {
    throw new Error(`读取 agents.json 失败：${agentsLoaded.error}`);
  }
  if (agentsLoaded.data?.agents) {
    for (const ag of Object.values(agentsLoaded.data.agents)) {
      if (!ag || typeof ag !== 'object') continue;
      const chMap = ag.channels && typeof ag.channels === 'object' ? ag.channels : {};
      const sources = [...Object.values(chMap)];
      if (ag.oa && typeof ag.oa === 'object') sources.push(ag.oa);
      for (const chCfg of sources) {
        if (!chCfg || typeof chCfg !== 'object') continue;
        for (const field of SECRET_CHANNEL_FIELDS) {
          const raw = String(chCfg[field] || '').trim();
          if (raw && !/^\$\{[A-Za-z0-9_]+\}$/.test(raw) && raw.length >= 4) {
            secrets.add(raw);
          }
        }
      }
    }
  }
  return [...secrets];
}

function scanObjectForForbiddenTemplateData(obj, secretValues = [], trail = '') {
  const violations = [];
  if (obj === null || obj === undefined) return violations;
  if (typeof obj === 'string') {
    if (/^[A-Za-z]:[\\/]/.test(obj) || /^\/(?:Users|home|root)\//i.test(obj)) {
      violations.push(`发现本机绝对路径 (${trail || 'root'})`);
    }
    for (const sec of secretValues) {
      if (sec && obj.includes(sec)) {
        violations.push(`发现敏感凭证残留 (${trail || 'root'})`);
        break;
      }
    }
    return violations;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      violations.push(...scanObjectForForbiddenTemplateData(item, secretValues, `${trail}[${idx}]`));
    });
    return violations;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const nextTrail = trail ? `${trail}.${k}` : k;
      if (FORBIDDEN_TEMPLATE_KEYS.has(k)) {
        violations.push(`包含模板禁止导出的字段：${nextTrail}`);
        continue;
      }
      violations.push(...scanObjectForForbiddenTemplateData(v, secretValues, nextTrail));
    }
  }
  return violations;
}

/**
 * 导出脱敏团队模板（桌面端建设方案 V2.1 §8.2 白名单机制）：
 * - 仅导出：连接角色骨架/能力开关、项目代号/名称/模块/仓库角色/分支策略、非敏感通用运行策略
 * - 严格排除：全部密钥凭证、真实群/人标识、本机磁盘路径、插件本地路径、desktop.json 与运行状态
 */
function exportSanitizedTemplate(homeDir, { templateName = '', description = '' } = {}) {
  let cfg;
  let active;
  let rawApp;
  let secretValues;
  try {
    cfg = readConfiguration(homeDir, { includePreviews: false });
    active = resolveActiveConfigPaths(homeDir).active;
    rawApp = readJsonObjectOrEmpty(active.appConfigFile, {}).data || {};
    secretValues = collectSecretValues(homeDir);
  } catch (err) {
    return {
      ok: false,
      code: 'TEMPLATE_LEAK_GUARD',
      error: `脱敏安全校验异常：${err?.message || err}`,
    };
  }

  const template = {
    format: TEMPLATE_FORMAT,
    version: TEMPLATE_VERSION,
    templateName: String(templateName || 'ChatBotLink（鹊桥）团队协作模板').trim(),
    description: String(description || '脱敏团队模板（不含凭证、本机路径、人员与群标识；导入后需由使用者选择本地机器人、Bot 与仓库路径）').trim(),
    exportedAt: new Date().toISOString(),
    systemPolicy: {
      channels: Array.isArray(cfg.system.channels) && cfg.system.channels.length ? [...cfg.system.channels] : ['weaver-oa'],
      agentBackend: cfg.system.agentBackend || 'openbot',
      requireMention: Boolean(cfg.system.requireMention),
      maxParallel: Number(cfg.system.maxParallel || 3),
      agentMaxConcurrent: Number(cfg.system.agentMaxConcurrent || 2),
      conflictStrategy: cfg.system.conflictStrategy || 'auto',
      gitBaseBranch: String(cfg.env.GIT_BASE_BRANCH?.value || rawApp?.worktree?.gitBaseBranch || 'master').trim() || 'master',
      gitTestBranches: String(cfg.env.GIT_TEST_BRANCHES?.value || (Array.isArray(rawApp?.worktree?.gitTestBranches) ? rawApp.worktree.gitTestBranches.join(',') : 'test,dev'))
        .split(',').map((s) => s.trim()).filter(Boolean),
      extensions: [...(cfg.system.extensions || [])],
      trackers: [...(cfg.system.trackers || [])],
    },
    connections: (cfg.connections || []).map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role || 'general',
      platform: c.primaryChannel || 'weaver-oa',
      localTool: c.localTarget?.tool || cfg.system.agentBackend || 'openbot',
      ...(c.localTarget?.tool === 'mira' ? { miraMode: c.localTarget.botMode || 'chat' } : {}),
      maxConcurrent: c.maxConcurrent,
      context: {
        repos: Boolean(c.context?.repos),
        worktree: Boolean(c.context?.worktree),
      },
      reply: {
        requirePublicTag: Boolean(c.reply?.requirePublicTag),
      },
      extensions: Array.isArray(c.extensions) ? [...c.extensions] : [],
    })),
    projects: (cfg.projects || []).map((p) => ({
      key: p.key,
      name: p.name,
      baseBranch: p.baseBranch || 'master',
      testBranches: Array.isArray(p.testBranches) && p.testBranches.length ? [...p.testBranches] : ['test', 'dev'],
      modules: Array.isArray(p.modules) ? [...p.modules] : [],
      repoRoles: Array.isArray(p.repos) && p.repos.length
        ? p.repos.map((r) => String(r?.role || '主仓库').trim() || '主仓库')
        : [],
    })),
  };

  const violations = scanObjectForForbiddenTemplateData(template, secretValues);
  if (violations.length > 0) {
    return {
      ok: false,
      code: 'TEMPLATE_LEAK_GUARD',
      error: `脱敏安全校验未通过：${violations.join('；')}`,
    };
  }

  return {
    ok: true,
    template,
    jsonText: JSON.stringify(template, null, 2) + '\n',
    summary: {
      connectionCount: template.connections.length,
      projectCount: template.projects.length,
      channels: template.systemPolicy.channels,
      extensions: template.systemPolicy.extensions,
      trackers: template.systemPolicy.trackers,
    },
  };
}

function parseAndValidateTemplate(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch (e) {
      return { ok: false, code: 'INVALID_JSON', error: `模板 JSON 解析失败：${e.message}` };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_TEMPLATE', error: '模板根节点必须是 JSON 对象' };
  }
  if (parsed.format !== TEMPLATE_FORMAT) {
    return { ok: false, code: 'INVALID_FORMAT', error: `不是有效的团队模板格式（需为 ${TEMPLATE_FORMAT}）` };
  }
  if (Number(parsed.version) !== TEMPLATE_VERSION) {
    return { ok: false, code: 'UNSUPPORTED_VERSION', error: `不支持的模板版本：${parsed.version}` };
  }

  const warnings = [];
  const rawViolations = scanObjectForForbiddenTemplateData(parsed, []);
  if (rawViolations.length > 0) {
    warnings.push(`模板内包含非白名单或绝对路径字段，导入时已自动忽略：${rawViolations.join('；')}`);
  }

  const sys = parsed.systemPolicy && typeof parsed.systemPolicy === 'object' ? parsed.systemPolicy : {};
  const channels = Array.isArray(sys.channels)
    ? sys.channels.map((s) => String(s || '').trim()).filter(Boolean)
    : ['weaver-oa'];
  const normalizedPolicy = {
    channels: channels.length ? channels : ['weaver-oa'],
    agentBackend: String(sys.agentBackend || 'openbot').trim() || 'openbot',
    requireMention: sys.requireMention !== false,
    maxParallel: Math.max(1, Math.min(64, Number(sys.maxParallel) || 3)),
    agentMaxConcurrent: Math.max(1, Math.min(32, Number(sys.agentMaxConcurrent) || 2)),
    conflictStrategy: ['auto', 'a', 'b'].includes(String(sys.conflictStrategy || 'auto').toLowerCase())
      ? String(sys.conflictStrategy || 'auto').toLowerCase()
      : 'auto',
    gitBaseBranch: String(sys.gitBaseBranch || 'master').trim() || 'master',
    gitTestBranches: Array.isArray(sys.gitTestBranches) && sys.gitTestBranches.length
      ? sys.gitTestBranches.map((b) => String(b || '').trim()).filter(Boolean)
      : ['test', 'dev'],
    extensions: Array.isArray(sys.extensions) ? sys.extensions.map((s) => String(s || '').trim()).filter(Boolean) : [],
    trackers: Array.isArray(sys.trackers) ? sys.trackers.map((s) => String(s || '').trim()).filter(Boolean) : [],
  };

  const connections = [];
  for (const rawConn of (Array.isArray(parsed.connections) ? parsed.connections : [])) {
    if (!rawConn || typeof rawConn !== 'object') continue;
    const id = String(rawConn.id || '').trim();
    if (!VALID_ID_RE.test(id)) {
      warnings.push(`跳过无效连接 ID：${id || '（空）'}`);
      continue;
    }
    const platform = String(rawConn.platform || normalizedPolicy.channels[0] || 'weaver-oa').trim() || 'weaver-oa';
    const localTool = String(rawConn.localTool || normalizedPolicy.agentBackend || 'openbot').trim() || 'openbot';
    connections.push({
      id,
      name: String(rawConn.name || id).trim(),
      role: String(rawConn.role || 'general').trim() || 'general',
      platform,
      localTool,
      ...(localTool === 'mira' ? { miraMode: rawConn.miraMode === 'session' ? 'session' : 'chat' } : {}),
      maxConcurrent: Number.isInteger(Number(rawConn.maxConcurrent)) && Number(rawConn.maxConcurrent) >= 1
        ? Number(rawConn.maxConcurrent)
        : null,
      context: {
        repos: Boolean(rawConn.context?.repos),
        worktree: Boolean(rawConn.context?.worktree),
      },
      reply: {
        requirePublicTag: Boolean(rawConn.reply?.requirePublicTag),
      },
      extensions: Array.isArray(rawConn.extensions)
        ? rawConn.extensions.map((e) => String(e || '').trim()).filter(Boolean)
        : [],
    });
  }

  const projects = [];
  for (const rawProj of (Array.isArray(parsed.projects) ? parsed.projects : [])) {
    if (!rawProj || typeof rawProj !== 'object') continue;
    const key = String(rawProj.key || '').trim();
    if (!VALID_ID_RE.test(key)) {
      warnings.push(`跳过无效项目代号：${key || '（空）'}`);
      continue;
    }
    projects.push({
      key,
      name: String(rawProj.name || key).trim(),
      baseBranch: String(rawProj.baseBranch || 'master').trim() || 'master',
      testBranches: Array.isArray(rawProj.testBranches) && rawProj.testBranches.length
        ? rawProj.testBranches.map((b) => String(b || '').trim()).filter(Boolean)
        : ['test', 'dev'],
      modules: Array.isArray(rawProj.modules)
        ? rawProj.modules.map((m) => String(m || '').trim()).filter(Boolean)
        : [],
      repoRoles: Array.isArray(rawProj.repoRoles)
        ? rawProj.repoRoles.map((r) => String(r || '').trim()).filter(Boolean)
        : [],
    });
  }

  return {
    ok: true,
    template: {
      format: TEMPLATE_FORMAT,
      version: TEMPLATE_VERSION,
      templateName: String(parsed.templateName || '团队模板').trim(),
      description: String(parsed.description || '').trim(),
      exportedAt: String(parsed.exportedAt || '').trim(),
      systemPolicy: normalizedPolicy,
      connections,
      projects,
    },
    warnings,
  };
}

function previewTemplateImport(homeDir, rawInput) {
  const checked = parseAndValidateTemplate(rawInput);
  if (!checked.ok) return checked;

  const current = readConfiguration(homeDir, { includePreviews: false });
  const existingConnIds = new Set((current.connections || []).map((c) => c.id));
  const existingProjKeys = new Set((current.projects || []).map((p) => p.key));

  const connectionsPlan = checked.template.connections.map((c) => ({
    ...c,
    existsLocally: existingConnIds.has(c.id),
  }));
  const projectsPlan = checked.template.projects.map((p) => ({
    ...p,
    existsLocally: existingProjKeys.has(p.key),
  }));

  return {
    ok: true,
    template: checked.template,
    warnings: checked.warnings,
    hasExistingConfig: current.hasAnyConfigFile,
    connectionsPlan,
    projectsPlan,
  };
}

/**
 * 导入脱敏团队模板到当前数据目录（§8.2 / §5.2）：
 * - 新建的连接默认保持未启用（enabled: false, draft: true），必须由新同事选定线上机器人与本地 Bot
 * - 项目不写入任何虚构路径（repos 置空，repoRolesHint 供页面指引选择本地目录）
 * - 写入前自动在 backups/ 备份，支持一键回退
 */
function applyTemplateImport(homeDir, rawInput, { mode = 'merge' } = {}) {
  const preview = previewTemplateImport(homeDir, rawInput);
  if (!preview.ok) return preview;

  const { template } = preview;
  const targetPaths = resolveActiveConfigPaths(homeDir);
  ensureHomeLayout(homeDir);

  const appLoaded = readJsonObjectOrEmpty(targetPaths.active.appConfigFile, { version: 1 });
  const agentsLoaded = readJsonObjectOrEmpty(targetPaths.active.agentsFile, { agents: {} });
  const groupsLoaded = readJsonObjectOrEmpty(targetPaths.active.groupsFile, { projects: {}, groups: {} });
  if (!appLoaded.ok) return { ok: false, code: 'INVALID_JSON', error: appLoaded.error };
  if (!agentsLoaded.ok) return { ok: false, code: 'INVALID_JSON', error: agentsLoaded.error };
  if (!groupsLoaded.ok) return { ok: false, code: 'INVALID_JSON', error: groupsLoaded.error };

  const policyEnvPatch = {
    CHANNELS: template.systemPolicy.channels.join(','),
    AGENT_BACKEND: template.systemPolicy.agentBackend,
    REQUIRE_MENTION: template.systemPolicy.requireMention ? '1' : '0',
    MAX_PARALLEL: String(template.systemPolicy.maxParallel),
    AGENT_MAX_CONCURRENT: String(template.systemPolicy.agentMaxConcurrent),
    CONFLICT_STRATEGY: template.systemPolicy.conflictStrategy,
    GIT_BASE_BRANCH: template.systemPolicy.gitBaseBranch,
    GIT_TEST_BRANCHES: template.systemPolicy.gitTestBranches.join(','),
    EXTENSIONS: template.systemPolicy.extensions.join(','),
    TRACKERS: template.systemPolicy.trackers.join(','),
  };

  const baseApp = mode === 'replace' ? { version: 1 } : { version: 1, ...appLoaded.data };
  const nextApp = applyEnvUpdatesToAppConfig(baseApp, policyEnvPatch);

  const nextAgentsRoot = mode === 'replace'
    ? { agents: {} }
    : { ...agentsLoaded.data, agents: { ...(agentsLoaded.data.agents || {}) } };

  const importedConnections = [];
  const skippedConnections = [];
  for (const conn of template.connections) {
    if (mode !== 'replace' && Object.prototype.hasOwnProperty.call(nextAgentsRoot.agents, conn.id)) {
      skippedConnections.push(conn.id);
      continue;
    }
    const overrides = {
      agentBackend: conn.localTool,
      ...(conn.localTool === 'mira' ? { miraMode: conn.miraMode || 'chat' } : {}),
    };
    const channelObj = {
      [conn.platform]: conn.platform === 'weaver-oa'
        ? { name: conn.name, webhookPath: `/webhook/weaver-oa/${conn.id}` }
        : { name: conn.name },
    };
    nextAgentsRoot.agents[conn.id] = {
      name: conn.name,
      role: conn.role,
      enabled: false,
      draft: true,
      ...(conn.maxConcurrent ? { maxConcurrent: conn.maxConcurrent } : {}),
      context: { ...conn.context },
      reply: { ...conn.reply },
      ...(conn.extensions.length ? { extensions: [...conn.extensions] } : {}),
      channels: channelObj,
      overrides,
    };
    importedConnections.push(conn.id);
  }

  const nextGroupsRoot = mode === 'replace'
    ? { projects: {}, groups: {} }
    : {
      projects: { ...(groupsLoaded.data.projects || {}) },
      groups: { ...(groupsLoaded.data.groups || {}) },
      ...groupsLoaded.data,
    };
  if (mode !== 'replace') {
    nextGroupsRoot.projects = { ...(groupsLoaded.data.projects || {}) };
    nextGroupsRoot.groups = { ...(groupsLoaded.data.groups || {}) };
  }

  const importedProjects = [];
  const skippedProjects = [];
  for (const proj of template.projects) {
    if (mode !== 'replace' && Object.prototype.hasOwnProperty.call(nextGroupsRoot.projects, proj.key)) {
      skippedProjects.push(proj.key);
      continue;
    }
    nextGroupsRoot.projects[proj.key] = {
      name: proj.name,
      baseBranch: proj.baseBranch,
      testBranches: [...proj.testBranches],
      modules: [...proj.modules],
      repos: [],
      ...(proj.repoRoles.length ? { repoRolesHint: [...proj.repoRoles] } : {}),
    };
    importedProjects.push(proj.key);
  }

  const writes = [
    {
      filePath: targetPaths.active.appConfigFile,
      relativePath: path.relative(targetPaths.homeDir, targetPaths.active.appConfigFile).replace(/\\/g, '/'),
      existedBefore: fs.existsSync(targetPaths.active.appConfigFile),
      content: JSON.stringify(nextApp, null, 2) + '\n',
    },
    {
      filePath: targetPaths.active.agentsFile,
      relativePath: path.relative(targetPaths.homeDir, targetPaths.active.agentsFile).replace(/\\/g, '/'),
      existedBefore: fs.existsSync(targetPaths.active.agentsFile),
      content: JSON.stringify(nextAgentsRoot, null, 2) + '\n',
    },
    {
      filePath: targetPaths.active.groupsFile,
      relativePath: path.relative(targetPaths.homeDir, targetPaths.active.groupsFile).replace(/\\/g, '/'),
      existedBefore: fs.existsSync(targetPaths.active.groupsFile),
      content: JSON.stringify(nextGroupsRoot, null, 2) + '\n',
    },
  ];

  const filesToBackup = writes.filter((w) => w.existedBefore).map((w) => w.filePath);
  const createdFiles = writes.filter((w) => !w.existedBefore).map((w) => w.relativePath);
  const backup = createBackupSnapshot(homeDir, filesToBackup, 'team-template-import', { createdFiles });

  try {
    for (const w of writes) {
      atomicWriteFile(w.filePath, w.content);
    }
    return {
      ok: true,
      backupId: backup ? backup.id : null,
      importedConnections,
      skippedConnections,
      importedProjects,
      skippedProjects,
      warnings: preview.warnings,
    };
  } catch (e) {
    if (backup && backup.id) {
      try {
        rollbackBackup(homeDir, backup.id);
      } catch {
        // 忽略二次回退异常
      }
    }
    return { ok: false, code: 'TEMPLATE_IMPORT_FAILED', error: `导入团队模板失败已回退：${e.message}` };
  }
}

module.exports = {
  TEMPLATE_FORMAT,
  TEMPLATE_VERSION,
  exportSanitizedTemplate,
  previewTemplateImport,
  applyTemplateImport,
};
