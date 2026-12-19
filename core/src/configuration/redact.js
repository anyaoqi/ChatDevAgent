const SENSITIVE_ENV_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APP_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|COOKIE|AUTH_KEY|CLIENT_SECRET|SIGN_SECRET|CALLBACK_SECRET)/i;
const SENSITIVE_JSON_FIELD_RE = /(?:secret|token|password|passwd|api_?key|app_?key|app_?secret|client_?secret|sign_?secret|callback_?secret|private_?key|access_?key|credential|cookie)/i;

function maskWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    for (const k of [...u.searchParams.keys()]) {
      const val = u.searchParams.get(k) || '';
      if (/(?:token|key|secret|sign|auth)/i.test(k) && val) {
        u.searchParams.set(k, maskSecretValue(val));
      }
    }
    return u.toString();
  } catch {
    return maskSecretValue(s);
  }
}

// 明确非敏感的环境键白名单（避免误伤）
const NON_SENSITIVE_ENV_KEYS = new Set([
  'SESSION_MAX_CONTEXT_TOKENS',
  'RESET_KEYWORDS',
  'GIT_BRANCH_AUTHOR',
]);

function isSensitiveEnvKey(key) {
  const k = String(key || '').trim();
  if (!k || NON_SENSITIVE_ENV_KEYS.has(k)) return false;
  return SENSITIVE_ENV_KEY_RE.test(k);
}

const NON_SENSITIVE_JSON_FIELDS = new Set([
  'sessionMaxContextTokens',
  'maxContextTokens',
  'maxTokens',
  'contextTokens',
  'resetKeywords',
  'keywordEnabled',
  'keywords',
  'pushTenantKey',
]);

function isSensitiveJsonField(fieldName) {
  const name = String(fieldName || '').trim();
  if (!name) return false;
  if (NON_SENSITIVE_JSON_FIELDS.has(name)) return false;
  return SENSITIVE_JSON_FIELD_RE.test(name);
}

function maskSecretValue(value) {
  const raw = String(value ?? '');
  if (!raw) return '';
  if (raw.length <= 4) return '****';
  if (raw.length <= 8) return `${raw.slice(0, 1)}****${raw.slice(-1)}`;
  return `${raw.slice(0, 2)}****${raw.slice(-4)}`;
}

function redactEnvRecord(record = {}) {
  const out = {};
  for (const [k, v] of Object.entries(record)) {
    if (isSensitiveEnvKey(k)) {
      const present = Boolean(String(v ?? '').trim());
      out[k] = {
        sensitive: true,
        present,
        masked: present ? maskSecretValue(v) : '',
      };
    } else {
      out[k] = {
        sensitive: false,
        present: Boolean(String(v ?? '').trim()),
        value: String(v ?? ''),
      };
    }
  }
  return out;
}

function redactJsonValue(value, keyName = '') {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (keyName && isSensitiveJsonField(keyName)) {
      return value.trim() ? maskSecretValue(value) : '';
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'webhookUrl' && typeof v === 'string') {
        out[k] = maskWebhookUrl(v);
      } else if (isSensitiveJsonField(k)) {
        const s = typeof v === 'string' ? v : (v === null || v === undefined ? '' : String(v));
        out[k] = s.trim() ? maskSecretValue(s) : '';
      } else {
        out[k] = redactJsonValue(v, k);
      }
    }
    return out;
  }
  return value;
}

function redactRawEnvText(rawText) {
  return String(rawText || '')
    .split(/\r?\n/)
    .map((line) => {
      const m = /^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)(.*)$/.exec(line);
      if (!m) return line;
      const [, prefix, key, rawVal] = m;
      if (!isSensitiveEnvKey(key)) return line;
      const trimmedVal = rawVal.trim();
      if (!trimmedVal) return line;
      return `${prefix}${maskSecretValue(trimmedVal.replace(/^["']|["']$/g, ''))}`;
    })
    .join('\n');
}

module.exports = {
  isSensitiveEnvKey,
  isSensitiveJsonField,
  maskSecretValue,
  maskWebhookUrl,
  redactEnvRecord,
  redactJsonValue,
  redactRawEnvText,
};
