// 泛微 OA 群机器人 AI 接入服务（完整版）
//
// 流程：OA 回调 -> 校验 secret -> 去重 -> 提取问题 -> 调本地大模型 -> 签名回推群消息
//
// 启动: node weaver-ai-bot.js
// 回调地址: http://192.168.2.19:17173/callback
//
// 配置（环境变量，或建 .env 后用 node --env-file=.env 启动）:
//   PORT                 监听端口，默认 17173
//   CALLBACK_SECRET      外部回调 secret，必须和 OA 里填的一致
//   OA_AUTH_BASE         OAuth2 地址，默认 http://192.168.2.241:20600
//   OA_API_BASE          业务接口地址，默认 http://192.168.2.241:10600
//   OA_CORPID            企业 corpid
//   OA_APP_KEY           开放平台应用 app_key
//   OA_APP_SECRET        开放平台应用 app_secret
//   ROBOT_WEBHOOK_TOKEN  机器人 webhook 地址（token 字段用）
//   ROBOT_SIGN_SECRET    机器人签名校验密钥
//   PUSH_USER_UID        回推时 user.uid
//   PUSH_TENANT_KEY      回推时 user.tenantKey
//   LLM_BASE_URL         OpenAI 兼容接口地址
//   LLM_API_KEY          接口密钥
//   LLM_MODEL            模型名
//   LLM_TIMEOUT_MS       单次调用超时，默认 60000
//   DEDUPE_WINDOW_MS     去重时间窗，默认 30000

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 17173);
const HOST = process.env.HOST || '0.0.0.0';
const CALLBACK_SECRET = process.env.CALLBACK_SECRET || 'wv_cb_8f3a2d9c7e1b4f60a5d2';

const OA_AUTH_BASE = (process.env.OA_AUTH_BASE || 'http://192.168.2.241:20600').replace(/\/+$/, '');
const OA_API_BASE = (process.env.OA_API_BASE || 'http://192.168.2.241:10600').replace(/\/+$/, '');
const OA_CORPID = process.env.OA_CORPID || '52966bce2614a345c925fd1c1885709b';
const OA_APP_KEY = process.env.OA_APP_KEY || 'f29549787b423433265f5c63ced9ed80';
const OA_APP_SECRET = process.env.OA_APP_SECRET || '9d13186ab707c000181fa9d754b98c1e';

const ROBOT_WEBHOOK_TOKEN = process.env.ROBOT_WEBHOOK_TOKEN
  || 'RenJaCNvI5o27IT_r5yLYsDtN8TSz1QP_cN3tCv8gaU=';
const ROBOT_SIGN_SECRET = process.env.ROBOT_SIGN_SECRET
  || 'ET288bf4f4683851ddabf93e2376397ed0';
const PUSH_USER_UID = process.env.PUSH_USER_UID || '1268626841441894415';
const PUSH_TENANT_KEY = process.env.PUSH_TENANT_KEY || 't8sjbjsg8a';
// 机器人自己的 uid，用于过滤自己推回群的消息，防止自问自答死循环
const ROBOT_UID = process.env.ROBOT_UID || '1796378010700005235';

const LLM_BASE_URL = (process.env.LLM_BASE_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_MODEL = process.env.LLM_MODEL || 'auto/deepseek-v4.1-flash-free';
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 60000);

const DEDUPE_WINDOW_MS = Number(process.env.DEDUPE_WINDOW_MS || 30000);

const LOG_DIR = process.env.LOG_DIR || path.join(process.env.TEMP || '.', 'weaver-callback');
const REQ_LOG = path.join(LOG_DIR, 'requests.jsonl');
const REPLY_LOG = path.join(LOG_DIR, 'replies.jsonl');
const MAX_BODY = 5 * 1024 * 1024;

fs.mkdirSync(LOG_DIR, { recursive: true });

function appendJsonl(file, obj) {
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  } catch (e) {
    console.error('[ERROR] 写日志失败', file, e.message);
  }
}

// ---------- OA access_token 缓存 ----------
// 有效期 7200 秒；提前 5 分钟主动刷新；单飞防并发重复换取。
let tokenState = { token: null, expiresAt: 0, refreshing: null };

async function fetchAccessToken() {
  const r1 = await fetch(`${OA_AUTH_BASE}/papi/openapi/oauth2/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ corpid: OA_CORPID, response_type: 'code', state: 'bot' }),
  });
  const d1 = await r1.json();
  if (!d1.code) throw new Error(`authorize 失败: ${JSON.stringify(d1)}`);

  const r2 = await fetch(`${OA_AUTH_BASE}/papi/openapi/oauth2/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      app_key: OA_APP_KEY,
      app_secret: OA_APP_SECRET,
      grant_type: 'authorization_code',
      code: d1.code,
    }),
  });
  const d2 = await r2.json();
  if (!d2.accessToken) throw new Error(`access_token 失败: ${JSON.stringify(d2)}`);

  tokenState.token = d2.accessToken;
  tokenState.expiresAt = Date.now() + Number(d2.expires_in || 7200) * 1000;
  return tokenState.token;
}

async function getAccessToken() {
  const SAFETY = 5 * 60 * 1000;
  if (tokenState.token && Date.now() + SAFETY < tokenState.expiresAt) {
    return tokenState.token;
  }
  if (!tokenState.refreshing) {
    tokenState.refreshing = fetchAccessToken().finally(() => { tokenState.refreshing = null; });
  }
  return tokenState.refreshing;
}

// ---------- 签名 ----------
// 泛微规则：sign = urlEncode(base64url(HMAC-SHA256(key=密钥, msg=timestamp + "\n" + 密钥)))
// 关键点：base64 必须是 URL-Safe 变体（+ -> -，/ -> _）
function makeSign(ts, secret) {
  const b64 = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
  return encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_'));
}

// ---------- 回推群消息 ----------
async function pushToGroup(text) {
  const tk = await getAccessToken();
  const ts = String(Date.now());
  const sign = makeSign(ts, ROBOT_SIGN_SECRET);
  const url = `${OA_API_BASE}/papi/openapi/api/em/msg/toim/robot/sendMsg`
    + `?access_token=${tk}&sign=${sign}&timestamp=${ts}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user: { uid: PUSH_USER_UID, tenantKey: PUSH_TENANT_KEY },
      token: ROBOT_WEBHOOK_TOKEN,
      type: 0,
      txt: text,
    }),
  });
  const data = await res.json();
  if (data.code !== 200) {
    throw new Error(`回推失败: ${JSON.stringify(data)}`);
  }
  return data;
}

// ---------- 去重 ----------
// OA 对同一条消息并发推送两次（间隔 7~12ms），dbgRequestId 每次不同，不能当键。
const seen = new Map();

function dedupeKey(scid, from, rawContent) {
  return `${scid}|${from}|${rawContent}`;
}

function isDuplicate(key) {
  const now = Date.now();
  for (const [k, t] of seen) {
    if (now - t > DEDUPE_WINDOW_MS) seen.delete(k);
  }
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

// ---------- 提取 ----------
function extractQuestion(body) {
  let text = body['触发内容'] || '';
  if (!text) {
    try {
      const inner = JSON.parse(body['消息内容'] || '{}');
      text = inner?.dt?.[0]?.txt?.v || '';
    } catch { /* 忽略 */ }
  }
  return text
    .replace(/^:@[0-9]+;\s*/, '')
    .replace(/^@\S+\s*/, '')
    .trim();
}

function extractScid(body) {
  try {
    const inner = JSON.parse(body['消息内容'] || '{}');
    if (inner.scid) return String(inner.scid);
  } catch { /* 忽略 */ }
  return body['触发群组'] || '';
}

// ---------- 调本地大模型 ----------
async function askLLM(question) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (LLM_API_KEY) headers.Authorization = `Bearer ${LLM_API_KEY}`;
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          {
            role: 'system',
            content: '你是群聊里的 AI 助手。回答要简洁，控制在 300 字以内。'
              + '不要使用 Markdown 语法（OA 消息不支持，会显示成星号），'
              + '需要换行用实际换行，需要强调用【】。',
          },
          { role: 'user', content: question },
        ],
        stream: false,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${detail.slice(0, 300)}`);
    }
    const data = await res.json();
    return (data?.choices?.[0]?.message?.content || '').trim();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- HTTP 服务 ----------
const server = http.createServer((req, res) => {
  const chunks = [];
  let size = 0;

  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) req.destroy();
    else chunks.push(c);
  });

  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }

    appendJsonl(REQ_LOG, {
      time: new Date().toISOString(),
      remote: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
      method: req.method,
      url: req.url,
      headers: req.headers,
      bodyRaw: raw,
      bodyJson: body,
    });

    const ok = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    // 1. 校验 secret
    if (req.headers.secret !== CALLBACK_SECRET) {
      console.log(`[拒绝] secret 不匹配 from ${req.socket.remoteAddress}`);
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 401, msg: 'secret mismatch' }));
      return;
    }

    const question = body ? extractQuestion(body) : '';
    const scid = body ? extractScid(body) : '';
    const from = body?.['触发人'] || '';

    // 握手包（无消息内容）直接放行
    if (!question) { ok({ code: 0, msg: 'ok' }); return; }

    // 机器人自己发的消息一律忽略，否则会自问自答无限循环
    if (String(from) === String(ROBOT_UID)) {
      console.log(`[忽略] 机器人自己的消息: ${question.slice(0, 40)}`);
      ok({ code: 0, msg: 'ok' });
      return;
    }

    // 2. 去重
    if (isDuplicate(dedupeKey(scid, from, body['触发内容'] || question))) {
      console.log(`[去重] 跳过重复推送: ${question}`);
      ok({ code: 0, msg: 'ok' });
      return;
    }

    console.log(`[收到] 群=${scid} 触发人=${from} 问题=${JSON.stringify(question)}`);

    // 先响应，避免 OA 等超时；后续异步处理
    ok({ code: 0, msg: 'ok' });

    // 3. 调模型
    const started = Date.now();
    let answer = '';
    let error = null;
    try {
      answer = await askLLM(question);
    } catch (e) {
      error = e.message;
    }

    // 4. 回推
    let pushed = false;
    let pushError = null;
    if (answer) {
      try {
        await pushToGroup(answer);
        pushed = true;
      } catch (e) {
        pushError = e.message;
      }
    }

    appendJsonl(REPLY_LOG, {
      time: new Date().toISOString(),
      scid, from, question, answer,
      llmError: error,
      pushed, pushError,
      elapsedMs: Date.now() - started,
      model: LLM_MODEL,
    });

    if (error) {
      console.log(`[失败] 模型调用: ${error}`);
    } else if (pushError) {
      console.log(`[回答] ${answer}`);
      console.log(`[回推失败] ${pushError}`);
    } else {
      console.log(`[回答] ${answer}`);
      console.log(`[已回推] ${pushed}`);
    }
  });

  req.on('error', (e) => console.error('[ERROR] 读取请求失败:', e.message));
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE'
    ? `[FATAL] 端口 ${PORT} 被占用，换端口: PORT=17174 node weaver-ai-bot.js`
    : `[FATAL] ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('泛微群机器人 AI 接入服务已启动');
  console.log(`  监听: ${HOST}:${PORT}`);
  console.log(`  回调地址: http://192.168.2.19:${PORT}/callback`);
  console.log(`  OA 认证: ${OA_AUTH_BASE}  业务: ${OA_API_BASE}`);
  console.log(`  大模型: ${LLM_BASE_URL}  model=${LLM_MODEL}`);
  console.log(`  请求日志: ${REQ_LOG}`);
  console.log(`  回答日志: ${REPLY_LOG}`);
  console.log('');
  console.log('等待 OA 回调... (Ctrl+C 停止)');
});
