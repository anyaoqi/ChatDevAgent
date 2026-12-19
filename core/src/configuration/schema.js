const { isSensitiveEnvKey, isSensitiveJsonField } = require('./redact');

const NON_RESTART_ENV_KEYS = new Set(['PUBLIC_BASE_URL']);

const ENV_DEFAULTS = Object.freeze({
  PORT: '17173',
  HOST: '0.0.0.0',
  PUBLIC_BASE_URL: '',
  CHANNELS: 'weaver-oa',
  OA_AUTH_MODE: 'oauth2',
  AGENT_BACKEND: 'openbot',
  PUSH_ENABLED: '1',
  REQUIRE_MENTION: '1',
  MAX_PARALLEL: '3',
  AGENT_MAX_CONCURRENT: '2',
  CONFLICT_STRATEGY: 'auto',
  RECEIPT_ENABLED: '1',
  HISTORY_ENABLED: '1',
  WORKTREE_GC_ENABLED: '1',
  GIT_BASE_BRANCH: 'master',
  GIT_TEST_BRANCHES: 'test,dev',
});

const SECRET_ENV_KEYS = new Set([
  'CALLBACK_SECRET',
  'OA_APP_KEY',
  'OA_APP_SECRET',
  'ROBOT_WEBHOOK_TOKEN',
  'ROBOT_SIGN_SECRET',
  'DINGTALK_CLIENT_SECRET',
  'FEISHU_APP_SECRET',
  'WECOM_BOT_SECRET',
  'ADEV_TOKEN',
]);

function isSecretConfigKey(key) {
  const k = String(key || '').trim();
  if (!k) return false;
  return SECRET_ENV_KEYS.has(k) || isSensitiveEnvKey(k);
}

const APP_FIELD_SPECS = Object.freeze([
  // server
  { envKey: 'PORT', path: ['server', 'port'], type: 'number' },
  { envKey: 'HOST', path: ['server', 'host'], type: 'string' },
  { envKey: 'PUBLIC_BASE_URL', path: ['server', 'publicBaseUrl'], type: 'string' },

  // channels
  { envKey: 'CHANNELS', path: ['channels', 'enabled'], type: 'csv' },
  { envKey: 'CHANNEL_PLUGIN_DIRS', path: ['channels', 'pluginDirs'], type: 'csv' },
  { envKey: 'OA_AUTH_MODE', path: ['channels', 'weaverOa', 'authMode'], type: 'string' },
  { envKey: 'OA_AUTH_BASE', path: ['channels', 'weaverOa', 'authBase'], type: 'string' },
  { envKey: 'OA_API_BASE', path: ['channels', 'weaverOa', 'apiBase'], type: 'string' },
  { envKey: 'OA_CORPID', path: ['channels', 'weaverOa', 'corpid'], type: 'string' },
  { envKey: 'ROBOT_UID', path: ['channels', 'weaverOa', 'robotUid'], type: 'string' },
  { envKey: 'PUSH_USER_UID', path: ['channels', 'weaverOa', 'pushUserUid'], type: 'string' },
  { envKey: 'PUSH_TENANT_KEY', path: ['channels', 'weaverOa', 'pushTenantKey'], type: 'string' },
  { envKey: 'OA_USE_SEND_GROUP_MSG', path: ['channels', 'weaverOa', 'useSendGroupMsg'], type: 'boolean' },
  { envKey: 'OA_ENABLE_MARKDOWN', path: ['channels', 'weaverOa', 'enableMarkdown'], type: 'boolean' },
  { envKey: 'DINGTALK_CLIENT_ID', path: ['channels', 'dingtalk', 'clientId'], type: 'string' },
  { envKey: 'DINGTALK_ROBOT_CODE', path: ['channels', 'dingtalk', 'robotCode'], type: 'string' },
  { envKey: 'FEISHU_APP_ID', path: ['channels', 'feishu', 'appId'], type: 'string' },
  { envKey: 'WECOM_BOT_ID', path: ['channels', 'wecom', 'botId'], type: 'string' },
  { envKey: 'WECHAT_AUTH_FILE', path: ['channels', 'wechat', 'authFile'], type: 'string' },
  { envKey: 'WECHAT_ALLOWED_USERS', path: ['channels', 'wechat', 'allowedUsers'], type: 'csv' },
  { envKey: 'WECHAT_BASE_URL', path: ['channels', 'wechat', 'baseUrl'], type: 'string' },
  { envKey: 'WECHAT_CDN_BASE', path: ['channels', 'wechat', 'cdnBase'], type: 'string' },

  // runners
  { envKey: 'AGENT_BACKEND', path: ['runners', 'defaultBackend'], type: 'string' },
  { envKey: 'BACKEND_PLUGIN_DIRS', path: ['runners', 'pluginDirs'], type: 'csv' },
  { envKey: 'AGENT_CWD', path: ['runners', 'agentCwd'], type: 'string' },
  { envKey: 'AGENT_TIMEOUT_MS', path: ['runners', 'timeoutMs'], type: 'number' },
  { envKey: 'OPENBOT_AGENT', path: ['runners', 'openbot', 'agent'], type: 'string' },
  { envKey: 'OPENBOT_CLI_PATH', path: ['runners', 'openbot', 'cliPath'], type: 'string' },
  { envKey: 'MIRA_MODE', path: ['runners', 'mira', 'mode'], type: 'string' },
  { envKey: 'MIRA_ASSISTANT', path: ['runners', 'mira', 'assistant'], type: 'string' },
  { envKey: 'MIRA_CHAT_ROOM', path: ['runners', 'mira', 'chatRoom'], type: 'string' },
  { envKey: 'MIRA_CHAT_AS', path: ['runners', 'mira', 'chatAs'], type: 'string' },
  { envKey: 'MIRA_AGENT', path: ['runners', 'mira', 'agent'], type: 'string' },
  { envKey: 'MIRA_MODEL', path: ['runners', 'mira', 'model'], type: 'string' },
  { envKey: 'MIRA_EFFORT', path: ['runners', 'mira', 'effort'], type: 'string' },
  { envKey: 'MIRA_ROUTE', path: ['runners', 'mira', 'route'], type: 'string' },
  { envKey: 'MIRA_PORT', path: ['runners', 'mira', 'port'], type: 'string' },
  { envKey: 'MIRA_QUIET', path: ['runners', 'mira', 'quiet'], type: 'boolean' },
  { envKey: 'MIRA_CWD', path: ['runners', 'mira', 'cwd'], type: 'string' },
  { envKey: 'MIRA_CLI_PATH', path: ['runners', 'mira', 'cliPath'], type: 'string' },
  { envKey: 'MIRA_BACKGROUND_IDLE_MS', path: ['runners', 'mira', 'backgroundIdleMs'], type: 'number' },
  { envKey: 'MIRA_BACKGROUND_MAX_MS', path: ['runners', 'mira', 'backgroundMaxMs'], type: 'number' },
  { envKey: 'MIRA_WAIT_RETRY_BASE_MS', path: ['runners', 'mira', 'waitRetryBaseMs'], type: 'number' },
  { envKey: 'MIRA_WAIT_RETRY_MAX_MS', path: ['runners', 'mira', 'waitRetryMaxMs'], type: 'number' },
  { envKey: 'ORCA_BOT', path: ['runners', 'orca', 'bot'], type: 'string' },
  { envKey: 'ORCA_AGENT_ID', path: ['runners', 'orca', 'agentId'], type: 'string' },
  { envKey: 'ORCA_PROVIDER', path: ['runners', 'orca', 'provider'], type: 'string' },
  { envKey: 'ORCA_WORKTREE', path: ['runners', 'orca', 'worktree'], type: 'string' },
  { envKey: 'ORCA_CLI_COMMAND', path: ['runners', 'orca', 'cliCommand'], type: 'string' },
  { envKey: 'ORCA_ALLOW_FALLBACK_LAUNCH', path: ['runners', 'orca', 'allowFallbackLaunch'], type: 'boolean' },
  { envKey: 'AGENT_BOT', path: ['runners', 'openmausbot', 'bot'], type: 'string' },

  // policy
  { envKey: 'PUSH_ENABLED', path: ['policy', 'pushEnabled'], type: 'boolean' },
  { envKey: 'REQUIRE_MENTION', path: ['policy', 'requireMention'], type: 'boolean' },
  { envKey: 'ALLOWED_TRIGGER_USERS', path: ['policy', 'allowedTriggerUsers'], type: 'csv' },
  { envKey: 'DEDUPE_WINDOW_MS', path: ['policy', 'dedupeWindowMs'], type: 'number' },
  { envKey: 'MAX_PENDING', path: ['policy', 'maxPending'], type: 'number' },
  { envKey: 'CONFLICT_STRATEGY', path: ['policy', 'conflictStrategy'], type: 'string' },
  { envKey: 'MAX_PARALLEL', path: ['policy', 'maxParallel'], type: 'number' },
  { envKey: 'AGENT_MAX_CONCURRENT', path: ['policy', 'agentMaxConcurrent'], type: 'number' },
  { envKey: 'RECEIPT_ENABLED', path: ['policy', 'receipt', 'enabled'], type: 'boolean' },
  { envKey: 'RECEIPT_DELAY_MS', path: ['policy', 'receipt', 'delayMs'], type: 'number' },
  { envKey: 'RECEIPT_TEXT', path: ['policy', 'receipt', 'text'], type: 'string' },
  { envKey: 'SESSION_IDLE_MS', path: ['policy', 'session', 'idleMs'], type: 'number' },
  { envKey: 'SESSION_MAX_CONTEXT_TOKENS', path: ['policy', 'session', 'maxContextTokens'], type: 'number' },
  { envKey: 'RESET_KEYWORDS', path: ['policy', 'session', 'resetKeywords'], type: 'csv' },
  { envKey: 'HISTORY_ENABLED', path: ['policy', 'history', 'enabled'], type: 'boolean' },
  { envKey: 'HISTORY_ALWAYS', path: ['policy', 'history', 'always'], type: 'boolean' },
  { envKey: 'HISTORY_MAX_MESSAGES', path: ['policy', 'history', 'maxMessages'], type: 'number' },
  { envKey: 'HISTORY_MAX_AGE_MS', path: ['policy', 'history', 'maxAgeMs'], type: 'number' },
  { envKey: 'HISTORY_ITEM_MAX_CHARS', path: ['policy', 'history', 'itemMaxChars'], type: 'number' },
  { envKey: 'HISTORY_MAX_PROMPT_CHARS', path: ['policy', 'history', 'maxPromptChars'], type: 'number' },
  { envKey: 'HISTORY_SHORT_MESSAGE_CHARS', path: ['policy', 'history', 'shortMessageChars'], type: 'number' },
  { envKey: 'HISTORY_TRIGGER_WORDS', path: ['policy', 'history', 'triggerWords'], type: 'csv' },

  // worktree
  { envKey: 'WORKTREE_ROOT', path: ['worktree', 'root'], type: 'string' },
  { envKey: 'GIT_BRANCH_AUTHOR', path: ['worktree', 'gitBranchAuthor'], type: 'string' },
  { envKey: 'GIT_BASE_BRANCH', path: ['worktree', 'gitBaseBranch'], type: 'string' },
  { envKey: 'GIT_TEST_BRANCHES', path: ['worktree', 'gitTestBranches'], type: 'csv' },
  { envKey: 'WORKTREE_IGNORE_PATTERNS', path: ['worktree', 'ignorePatterns'], type: 'csv' },
  { envKey: 'WORKTREE_GC_ENABLED', path: ['worktree', 'gc', 'enabled'], type: 'boolean' },
  { envKey: 'WORKTREE_GC_INTERVAL_MS', path: ['worktree', 'gc', 'intervalMs'], type: 'number' },
  { envKey: 'WORKTREE_GC_TEMP_TTL_MS', path: ['worktree', 'gc', 'tempTtlMs'], type: 'number' },
  { envKey: 'WORKTREE_GC_DEV_TTL_MS', path: ['worktree', 'gc', 'devTtlMs'], type: 'number' },
  { envKey: 'WORKTREE_GC_MAX_IDLE_PER_REPO', path: ['worktree', 'gc', 'maxIdlePerRepo'], type: 'number' },
  { envKey: 'WORKTREE_GC_LOCKED_ZOMBIE_TTL_MS', path: ['worktree', 'gc', 'lockedZombieTtlMs'], type: 'number' },

  // modules
  { envKey: 'EXTENSIONS', path: ['modules', 'extensions'], type: 'csv' },
  { envKey: 'EXTENSION_PLUGIN_DIRS', path: ['modules', 'extensionPluginDirs'], type: 'csv' },
  { envKey: 'TRACKERS', path: ['modules', 'trackers'], type: 'csv' },
  { envKey: 'TRACKER_PLUGIN_DIRS', path: ['modules', 'trackerPluginDirs'], type: 'csv' },
  { envKey: 'PRODUCT_REPLY_MAX_CHARS', path: ['modules', 'productWorkflow', 'replyMaxChars'], type: 'number' },
  { envKey: 'PRODUCT_REQS_FILE', path: ['modules', 'productWorkflow', 'reqsFile'], type: 'string' },
  { envKey: 'PATROL_DEFAULT_INTERVAL_MIN', path: ['modules', 'autofixPatrol', 'defaultIntervalMin'], type: 'number' },
  { envKey: 'PATROL_WORK_START', path: ['modules', 'autofixPatrol', 'workStart'], type: 'string' },
  { envKey: 'PATROL_WORK_END', path: ['modules', 'autofixPatrol', 'workEnd'], type: 'string' },
  { envKey: 'PATROL_WEEKDAYS_ONLY', path: ['modules', 'autofixPatrol', 'weekdaysOnly'], type: 'boolean' },
  { envKey: 'ADEV_BASE_URL', path: ['modules', 'adev', 'baseUrl'], type: 'string' },
  { envKey: 'ADEV_PATROL_ENABLED', path: ['modules', 'adev', 'patrolEnabled'], type: 'boolean' },
  { envKey: 'ADEV_PATROL_INTERVAL_MIN', path: ['modules', 'adev', 'patrolIntervalMin'], type: 'number' },

  // storage
  { envKey: 'DATA_DIR', path: ['storage', 'dataDir'], type: 'string' },
  { envKey: 'LOG_DIR', path: ['storage', 'logDir'], type: 'string' },
  { envKey: 'TASKS_FILE', path: ['storage', 'tasksFile'], type: 'string' },
  { envKey: 'AGENTS_CONFIG_FILE', path: ['storage', 'agentsConfigFile'], type: 'string' },
  { envKey: 'GROUPS_CONFIG_FILE', path: ['storage', 'groupsConfigFile'], type: 'string' },
  { envKey: 'TASK_IDLE_MS', path: ['storage', 'taskIdleMs'], type: 'number' },
  { envKey: 'MAX_DOWNLOAD_FILE_MB', path: ['storage', 'maxDownloadFileMb'], type: 'number' },
  { envKey: 'LOG_RETENTION_DAYS', path: ['storage', 'logRetentionDays'], type: 'number' },
  { envKey: 'PROMPT_RETENTION_DAYS', path: ['storage', 'promptRetentionDays'], type: 'number' },
  { envKey: 'IMAGE_RETENTION_DAYS', path: ['storage', 'imageRetentionDays'], type: 'number' },
  { envKey: 'INLINE_AGENT_RULES', path: ['storage', 'inlineAgentRules'], type: 'boolean' },
  { envKey: 'INLINE_RULES_FILE', path: ['storage', 'inlineRulesFile'], type: 'string' },
]);

const APP_SPEC_BY_ENV_KEY = new Map(APP_FIELD_SPECS.map((s) => [s.envKey, s]));

function getAtPath(obj, segs) {
  let cur = obj;
  for (const s of segs) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = cur[s];
  }
  return cur;
}

function setAtPath(obj, segs, val) {
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const k = segs[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k];
  }
  cur[segs[segs.length - 1]] = val;
}

function deleteAtPath(obj, segs) {
  if (!obj || typeof obj !== 'object') return;
  const parents = [];
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const k = segs[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) return;
    parents.push([cur, k]);
    cur = cur[k];
  }
  delete cur[segs[segs.length - 1]];
  // 清理变为空对象的中间层级，保留根节点与未知顶层键
  for (let i = parents.length - 1; i >= 0; i--) {
    const [parent, key] = parents[i];
    if (parent[key] && typeof parent[key] === 'object' && Object.keys(parent[key]).length === 0) {
      delete parent[key];
    } else {
      break;
    }
  }
}

function formatTypedValueToEnv(val, type) {
  if (val === undefined || val === null) return undefined;
  if (type === 'boolean') {
    if (typeof val === 'boolean') return val ? '1' : '0';
    const s = String(val).trim().toLowerCase();
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return '0';
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return '1';
    return String(val);
  }
  if (type === 'csv') {
    if (Array.isArray(val)) {
      return val.map((item) => String(item ?? '').trim()).filter(Boolean).join(',');
    }
    return String(val).split(',').map((s) => s.trim()).filter(Boolean).join(',');
  }
  if (type === 'number') {
    return String(val).trim();
  }
  return String(val);
}

function parseEnvValueToTyped(rawVal, type) {
  const s = String(rawVal ?? '');
  if (type === 'boolean') {
    const low = s.trim().toLowerCase();
    if (low === '0' || low === 'false' || low === 'no' || low === 'off') return false;
    if (low === '1' || low === 'true' || low === 'yes' || low === 'on') return true;
    return s;
  }
  if (type === 'number') {
    const trimmed = s.trim();
    if (trimmed !== '' && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return s;
  }
  if (type === 'csv') {
    return s.split(',').map((item) => item.trim()).filter(Boolean);
  }
  return s;
}

function flattenAppConfigToEnv(appData) {
  const out = {};
  if (!appData || typeof appData !== 'object' || Array.isArray(appData)) return out;

  for (const spec of APP_FIELD_SPECS) {
    const val = getAtPath(appData, spec.path);
    if (val === undefined || val === null) continue;
    const str = formatTypedValueToEnv(val, spec.type);
    if (str !== undefined) {
      out[spec.envKey] = str;
    }
  }

  if (appData.extraEnv && typeof appData.extraEnv === 'object' && !Array.isArray(appData.extraEnv)) {
    for (const [k, v] of Object.entries(appData.extraEnv)) {
      if (v === undefined || v === null) continue;
      if (!(k in out)) {
        out[k] = String(v);
      }
    }
  }
  return out;
}

function cloneJsonObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  return JSON.parse(JSON.stringify(obj));
}

function applyEnvUpdatesToAppConfig(existingAppData, updates = {}) {
  const next = cloneJsonObject(existingAppData);
  if (next.version === undefined) {
    next.version = 1;
  }

  for (const [key, rawVal] of Object.entries(updates || {})) {
    if (rawVal === undefined) continue;
    const spec = APP_SPEC_BY_ENV_KEY.get(key);
    if (spec) {
      if (rawVal === null) {
        deleteAtPath(next, spec.path);
      } else {
        setAtPath(next, spec.path, parseEnvValueToTyped(rawVal, spec.type));
      }
    } else if (rawVal === null) {
      if (next.extraEnv && typeof next.extraEnv === 'object') {
        delete next.extraEnv[key];
        if (Object.keys(next.extraEnv).length === 0) delete next.extraEnv;
      }
    } else {
      if (!next.extraEnv || typeof next.extraEnv !== 'object' || Array.isArray(next.extraEnv)) {
        next.extraEnv = {};
      }
      next.extraEnv[key] = String(rawVal);
    }
  }

  return next;
}

function findSensitiveKeysInAppConfig(appData) {
  const findings = [];
  if (!appData || typeof appData !== 'object') return findings;

  const walk = (node, prefix = '') => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${prefix}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '_comment' || k === 'version') continue;
      const fullPath = prefix ? `${prefix}.${k}` : k;
      if (prefix === 'extraEnv') {
        if (isSecretConfigKey(k) && String(v ?? '').trim()) {
          findings.push(fullPath);
        }
        continue;
      }
      if (isSensitiveJsonField(k) && v !== null && v !== undefined && String(v).trim() !== '') {
        findings.push(fullPath);
        continue;
      }
      if (v && typeof v === 'object') {
        walk(v, fullPath);
      }
    }
  };

  walk(appData);
  return findings;
}

function isSecretPlaceholder(rawValue) {
  return typeof rawValue === 'string' && /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(rawValue.trim());
}

function resolveSecretPlaceholder(rawValue, envMap = process.env) {
  if (typeof rawValue !== 'string') return rawValue;
  const trimmed = rawValue.trim();
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (!m) return rawValue;
  return String(envMap?.[m[1]] ?? '').trim();
}

module.exports = {
  NON_RESTART_ENV_KEYS,
  ENV_DEFAULTS,
  SECRET_ENV_KEYS,
  APP_FIELD_SPECS,
  APP_SPEC_BY_ENV_KEY,
  isSecretConfigKey,
  flattenAppConfigToEnv,
  applyEnvUpdatesToAppConfig,
  findSensitiveKeysInAppConfig,
  isSecretPlaceholder,
  resolveSecretPlaceholder,
};
