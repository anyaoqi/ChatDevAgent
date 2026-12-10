const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { appendJsonl, plainify, inferImageExt, sanitizeFileName } = require('../../../core/utils');

function createWeaverOaChannel(coreConfig) {
  const CALLBACK_SECRET = process.env.CALLBACK_SECRET || '';
  const OA_AUTH_BASE = (process.env.OA_AUTH_BASE || '').replace(/\/+$/, '');
  const OA_API_BASE = (process.env.OA_API_BASE || '').replace(/\/+$/, '');
  const OA_CORPID = process.env.OA_CORPID || '';
  const OA_APP_KEY = process.env.OA_APP_KEY || '';
  const OA_APP_SECRET = process.env.OA_APP_SECRET || '';
  const ROBOT_WEBHOOK_TOKEN = process.env.ROBOT_WEBHOOK_TOKEN || '';
  const ROBOT_SIGN_SECRET = process.env.ROBOT_SIGN_SECRET || '';
  const PUSH_USER_UID = process.env.PUSH_USER_UID || '';
  const PUSH_TENANT_KEY = process.env.PUSH_TENANT_KEY || '';
  // 支持多个机器人（多个开发 Agent）：ROBOT_UID 可填逗号分隔的多个 UID，第一个作为主机器人
  const ROBOT_UIDS = String(process.env.ROBOT_UID || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ROBOT_UID = ROBOT_UIDS[0] || '';
  const OA_USE_SEND_GROUP_MSG = process.env.OA_USE_SEND_GROUP_MSG !== '0';
  const OA_ENABLE_MARKDOWN = process.env.OA_ENABLE_MARKDOWN !== '0';

  // 启动前校验本通道必填共享 OA 凭证（单机器人凭证可写在 .env，多机器人可写在 agents.json 的 oa 字段）
  const missing = [
    ['OA_AUTH_BASE', OA_AUTH_BASE],
    ['OA_API_BASE', OA_API_BASE],
    ['OA_CORPID', OA_CORPID],
    ['OA_APP_KEY', OA_APP_KEY],
    ['OA_APP_SECRET', OA_APP_SECRET],
    ['PUSH_USER_UID', PUSH_USER_UID],
    ['PUSH_TENANT_KEY', PUSH_TENANT_KEY],
  ].filter(([, v]) => !String(v || '').trim()).map(([k]) => k);

  if (missing.length) {
    throw new Error(`[weaver-oa] 缺少必填环境变量: ${missing.join(', ')}（请在 weaver/.env 中配置）`);
  }

  let agentManagerRef = null;

  // ---------- 群级 robotToken 持久化缓存（多机器人时按 agentId:chatId 隔离，避免互相覆盖） ----------
  const GROUP_TOKENS_FILE = path.join(coreConfig.logDir, 'group-tokens.json');
  let groupTokens = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(GROUP_TOKENS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') groupTokens = parsed;
  } catch { groupTokens = {}; }

  function tokenStoreKey(scid, agentId = '') {
    const id = String(scid || '').trim();
    const aid = String(agentId || '').trim();
    return aid ? `${aid}:${id}` : id;
  }

  function rememberGroupToken(scid, robotToken, agentId = '') {
    const key = tokenStoreKey(scid, agentId);
    const tok = String(robotToken || '').trim();
    if (!scid || !tok || groupTokens[key] === tok) return;
    groupTokens[key] = tok;
    try {
      fs.writeFileSync(GROUP_TOKENS_FILE, JSON.stringify(groupTokens, null, 2), 'utf8');
    } catch (e) {
      console.error('[ERROR] 写群 token 缓存失败', GROUP_TOKENS_FILE, e.message);
    }
  }

  function resolveBotConfig(agentId = '') {
    const aid = String(agentId || '').trim();
    if (aid && agentManagerRef) {
      const a = agentManagerRef.getById(aid);
      if (a) {
        return {
          agentId: a.id,
          uid: a.oa?.uid || a.botIds[0] || '',
          name: a.oa?.name || a.name || a.id,
          callbackSecret: a.oa?.callbackSecret || CALLBACK_SECRET,
          webhookToken: a.oa?.webhookToken || ROBOT_WEBHOOK_TOKEN,
          signSecret: a.oa?.signSecret || ROBOT_SIGN_SECRET,
        };
      }
    }
    return {
      agentId: '',
      uid: ROBOT_UID,
      name: '',
      callbackSecret: CALLBACK_SECRET,
      webhookToken: ROBOT_WEBHOOK_TOKEN,
      signSecret: ROBOT_SIGN_SECRET,
    };
  }

  function lookupGroupToken(scid, agentId = '') {
    const id = String(scid || '').trim();
    const aid = String(agentId || '').trim();
    if (aid) return String(groupTokens[tokenStoreKey(id, aid)] || '').trim();
    return String(groupTokens[id] || '').trim();
  }

  // ---------- OAuth2 access_token 缓存 ----------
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

  function makeSign(ts, secret) {
    const b64 = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
    return encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_'));
  }

  // ---------- 回推群消息（sendGroupMsg 优先 + 自动降级 robot/sendMsg） ----------
  async function pushViaSendGroupMsg(tk, text, usedToken, groupId, validAt, rMsgId, useMarkdown) {
    const url = `${OA_API_BASE}/papi/openapi/api/em/msg/toim/send/sendGroupMsg?access_token=${encodeURIComponent(tk)}`;
    const payload = {
      robotToken: usedToken,
      groupId: String(groupId),
      txt: text,
    };
    if (useMarkdown) payload.txtAsMK = 1;
    if (rMsgId && String(rMsgId) !== '0') payload.rMsgId = String(rMsgId);
    if (validAt.length) payload.atUsers = validAt;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  async function pushToGroup(text, robotToken, atUsers = [], opts = {}) {
    const tk = await getAccessToken();
    const usedToken = robotToken || opts.fallbackToken || ROBOT_WEBHOOK_TOKEN;
    const usedSignSecret = opts.signSecret || ROBOT_SIGN_SECRET;
    const validAt = Array.isArray(atUsers)
      ? atUsers.filter((u) => u && u.cid && u.uid).map((u) => ({ cid: String(u.cid), uid: String(u.uid) }))
      : [];
    const groupId = opts && opts.groupId ? String(opts.groupId) : '';
    const rMsgId = opts && opts.rMsgId ? String(opts.rMsgId) : '';
    const useMarkdown = Boolean(OA_ENABLE_MARKDOWN && opts.markdown !== false);

    if (OA_USE_SEND_GROUP_MSG && groupId) {
      console.log(`[回推/sendGroupMsg] 群=${groupId} token尾=${usedToken.slice(-6)}${rMsgId ? ` rMsgId=${rMsgId}` : ''}${useMarkdown ? ' [MD]' : ''}${validAt.length ? ` @${validAt.map((u) => u.uid).join(',')}` : ''}`);
      try {
        const data = await pushViaSendGroupMsg(tk, text, usedToken, groupId, validAt, rMsgId, useMarkdown);
        if (data && data.code === 200) return { data, usedGroupToken: Boolean(robotToken) };
        console.log(`[回推警告] sendGroupMsg 返回异常(${JSON.stringify(data)})，自动降级到 robot/sendMsg`);
      } catch (e) {
        console.log(`[回推警告] sendGroupMsg 请求异常(${e.message})，自动降级到 robot/sendMsg`);
      }
    }

    const ts = String(Date.now());
    const sign = makeSign(ts, usedSignSecret);
    const url = `${OA_API_BASE}/papi/openapi/api/em/msg/toim/robot/sendMsg`
      + `?access_token=${tk}&sign=${sign}&timestamp=${ts}`;
    const fallbackText = useMarkdown ? plainify(text) : text;
    console.log(`[回推/robot] token 尾号=${usedToken.slice(-6)}（${robotToken ? '来源群群级token' : '兜底主token'}）${validAt.length ? ` @${validAt.map((u) => u.uid).join(',')}` : ''}`);

    const sendPayload = async (withAt) => {
      const payload = {
        user: { uid: PUSH_USER_UID, tenantKey: PUSH_TENANT_KEY },
        token: usedToken,
        type: 0,
        txt: fallbackText,
      };
      if (withAt && validAt.length) payload.atUser = validAt;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.json();
    };

    let data = await sendPayload(true);
    if (data.code !== 200 && validAt.length) {
      console.log(`[回推警告] 带 atUser 发送失败(${JSON.stringify(data)})，降级不带 @ 重试`);
      data = await sendPayload(false);
    }
    if (data.code !== 200) {
      throw new Error(`回推失败: ${JSON.stringify(data)}`);
    }
    return { data, usedGroupToken: Boolean(robotToken) };
  }

  let pushChain = Promise.resolve();
  function pushSerial(text, robotToken, atUsers = [], opts = {}) {
    const run = pushChain.then(() => pushToGroup(text, robotToken, atUsers, opts));
    pushChain = run.catch(() => {});
    return run;
  }

  // ---------- 反查群最新触发消息 ID（实现原生气泡引用） ----------
  // 注意：泛微 getUserMsg 默认按时间正序返回最早的 N 条，必须通过 msgId 游标翻到最新一页
  const lastCursorMsgIds = {};

  async function resolveReplyMsgId({ chatId, senderId, question = '', rawImages = [], rawFiles = [] }) {
    if (!OA_USE_SEND_GROUP_MSG || !chatId || !senderId) return '';
    try {
      const tk = await getAccessToken();
      const url = `${OA_API_BASE}/papi/openapi/api/em/msg/toim/msg/getUserMsg?access_token=${encodeURIComponent(tk)}`;
      const pageSize = 50;
      let cursor = lastCursorMsgIds[String(chatId)] || '';
      let latestList = [];

      for (let page = 0; page < 10; page++) {
        const reqData = { type: 1, groupId: String(chatId), limit: pageSize };
        if (cursor) reqData.msgId = cursor;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user: { uid: PUSH_USER_UID, tenant_key: PUSH_TENANT_KEY },
            data: reqData,
          }),
        });
        const data = await res.json();
        const list = data?.data?.group_msgs;
        if (!Array.isArray(list) || !list.length) break;

        latestList = list;
        const lastId = String(list[list.length - 1]?.msgid || '');
        if (lastId) lastCursorMsgIds[String(chatId)] = lastId;
        if (list.length < pageSize || !lastId || lastId === cursor) break;
        cursor = lastId;
      }

      if (!latestList.length) return '';

      const nowSec = Math.floor(Date.now() / 1000);
      const qSnippet = String(question || '').trim().slice(0, 12);
      const imgIds = (Array.isArray(rawImages) ? rawImages : []).map((i) => i.fileId).filter(Boolean);
      const fileIds = (Array.isArray(rawFiles) ? rawFiles : []).map((f) => f.fileId).filter(Boolean);

      let fallbackId = '';
      for (let i = latestList.length - 1; i >= 0; i--) {
        const m = latestList[i];
        if (!m || !m.msgid) continue;
        if (String(m.suid) !== String(senderId)) continue;
        if (String(m.mkind) === '16') continue;
        const ageSec = nowSec - Number(m.msgtime || 0);
        if (ageSec > 120) continue;

        const rawMsg = String(m.msg || '');
        if (qSnippet && rawMsg.includes(qSnippet)) return String(m.msgid);
        if (imgIds.some((id) => rawMsg.includes(id))) return String(m.msgid);
        if (fileIds.some((id) => rawMsg.includes(id))) return String(m.msgid);
        if (!fallbackId && ageSec <= 20) fallbackId = String(m.msgid);
      }
      return fallbackId;
    } catch (e) {
      console.log(`[反查消息ID] 忽略异常: ${e.message}`);
      return '';
    }
  }

  // ---------- 媒体下载（v2/common/download） ----------
  async function downloadImage(img, ctx = {}) {
    const safeId = String(img.fileId || '').replace(/[^\w.-]/g, '_');
    const defaultExt = inferImageExt(img.name, img.mime, '');
    for (const candExt of [defaultExt, '.png', '.jpg', '.gif', '.webp']) {
      const existing = path.join(coreConfig.imageDir, `${safeId}${candExt}`);
      if (fs.existsSync(existing)) {
        const st = fs.statSync(existing);
        if (st.size > 0) {
          return { ok: true, fileId: img.fileId, name: img.name, localPath: existing, bytes: st.size, cached: true };
        }
      }
    }

    try {
      const tk = await getAccessToken();
      const uid = String(ctx.senderId || PUSH_USER_UID);
      const url = `${OA_API_BASE}/papi/openapi/api/file/v2/common/download/${encodeURIComponent(img.fileId)}`
        + `?userid=${encodeURIComponent(uid)}&access_token=${encodeURIComponent(tk)}`;
      const res = await fetch(url);
      const ct = res.headers.get('content-type') || '';
      const cd = res.headers.get('content-disposition') || '';
      const buf = Buffer.from(await res.arrayBuffer());

      if (!res.ok) return { ok: false, fileId: img.fileId, name: img.name, error: `HTTP ${res.status}: ${buf.toString('utf8').slice(0, 160)}` };
      if (ct.includes('application/json') || (buf.length < 4096 && buf.toString('utf8').trim().startsWith('{'))) {
        return { ok: false, fileId: img.fileId, name: img.name, error: `接口返回异常: ${buf.toString('utf8').slice(0, 200)}` };
      }
      if (!buf.length) return { ok: false, fileId: img.fileId, name: img.name, error: '返回空文件流' };

      const ext = inferImageExt(img.name, ct || img.mime, cd);
      const localPath = path.join(coreConfig.imageDir, `${safeId}${ext}`);
      fs.writeFileSync(localPath, buf);
      return { ok: true, fileId: img.fileId, name: img.name, localPath, bytes: buf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: img.fileId, name: img.name, error: e.message };
    }
  }

  async function downloadFile(file, ctx = {}) {
    const safeId = String(file.fileId || '').replace(/[^\w.-]/g, '_');
    if (file.size > 0 && coreConfig.maxDownloadFileBytes > 0 && file.size > coreConfig.maxDownloadFileBytes) {
      return { ok: false, fileId: file.fileId, name: file.name, error: `文件过大（${(file.size / 1048576).toFixed(1)}MB > 上限 ${(coreConfig.maxDownloadFileBytes / 1048576).toFixed(0)}MB）` };
    }

    try {
      const existingName = fs.readdirSync(coreConfig.fileDir).find((n) => n.startsWith(`${safeId}_`));
      if (existingName) {
        const existing = path.join(coreConfig.fileDir, existingName);
        const st = fs.statSync(existing);
        if (st.size > 0) {
          return { ok: true, fileId: file.fileId, name: file.name || existingName.slice(safeId.length + 1), localPath: existing, bytes: st.size, cached: true };
        }
      }
    } catch { /* 忽略 */ }

    try {
      const tk = await getAccessToken();
      const uid = String(ctx.senderId || PUSH_USER_UID);
      const url = `${OA_API_BASE}/papi/openapi/api/file/v2/common/download/${encodeURIComponent(file.fileId)}`
        + `?userid=${encodeURIComponent(uid)}&access_token=${encodeURIComponent(tk)}`;
      const res = await fetch(url);
      const ct = res.headers.get('content-type') || '';
      const cd = res.headers.get('content-disposition') || '';
      const buf = Buffer.from(await res.arrayBuffer());

      if (!res.ok) return { ok: false, fileId: file.fileId, name: file.name, error: `HTTP ${res.status}: ${buf.toString('utf8').slice(0, 160)}` };
      if (ct.includes('application/json') && buf.length < 4096) {
        const txt = buf.toString('utf8').trim();
        if (txt.includes('errcode') || txt.includes('errmsg')) {
          return { ok: false, fileId: file.fileId, name: file.name, error: `接口返回异常: ${txt.slice(0, 200)}` };
        }
      }
      if (!buf.length) return { ok: false, fileId: file.fileId, name: file.name, error: '返回空文件流' };
      if (coreConfig.maxDownloadFileBytes > 0 && buf.length > coreConfig.maxDownloadFileBytes) {
        return { ok: false, fileId: file.fileId, name: file.name, error: `文件超过大小上限（${(buf.length / 1048576).toFixed(1)}MB）` };
      }

      let rawName = file.name;
      if (!rawName && cd) {
        const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
        if (m) {
          try { rawName = decodeURIComponent(m[1]); } catch { rawName = m[1]; }
        }
      }
      const cleanName = sanitizeFileName(rawName, file.ext);
      const localPath = path.join(coreConfig.fileDir, `${safeId}_${cleanName}`);
      fs.writeFileSync(localPath, buf);
      return { ok: true, fileId: file.fileId, name: rawName || cleanName, localPath, bytes: buf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: file.fileId, name: file.name, error: e.message };
    }
  }

  // ---------- 泛微原始报文解析 ----------
  function parseInner(body) {
    try { return JSON.parse(body?.['消息内容'] || '{}'); } catch { return {}; }
  }

  function extractImages(inner) {
    if (!Array.isArray(inner?.dt)) return [];
    const seenIds = new Set();
    const imgs = [];
    for (const d of inner.dt) {
      const im = d && d.img;
      if (!im || !im.src) continue;
      const fileId = String(im.src).trim();
      if (!fileId || seenIds.has(fileId)) continue;
      seenIds.add(fileId);
      imgs.push({ fileId, name: String(im.nm || '').trim(), mime: String(im.t || '').trim(), size: Number(im.s || 0) || 0 });
    }
    return imgs;
  }

  function extractFiles(inner) {
    if (!Array.isArray(inner?.dt)) return [];
    const seenIds = new Set();
    const files = [];
    for (const d of inner.dt) {
      const f = d && d.file;
      if (!f) continue;
      const fileId = String(f.id || f.src || '').trim();
      if (!fileId || seenIds.has(fileId)) continue;
      seenIds.add(fileId);
      files.push({
        fileId,
        name: String(f.nm || f.name || '').trim(),
        ext: String(f.ext || '').trim(),
        mime: String(f.t || '').trim(),
        size: Number(f.s || 0) || 0,
      });
    }
    return files;
  }

  function extractQuestion(body, inner) {
    let text = body['触发内容'] || '';
    if (!text && Array.isArray(inner?.dt)) {
      text = inner.dt.map((d) => d?.txt?.v || '').join(' ');
    }
    const robotName = String(body?.robotName || '').trim();
    let cleaned = String(text)
      .replace(/:@[0-9]+;\s*/g, '')
      .replace(/^@\S+\s*/, '');
    if (robotName) {
      const escaped = robotName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      cleaned = cleaned.replace(new RegExp(`@${escaped}\\b\\s*`, 'g'), '');
      cleaned = cleaned.replace(new RegExp(`@${escaped}\\s*`, 'g'), '');
    }
    return cleaned.trim();
  }

  function extractRef(body, inner) {
    const ref = inner && inner.ref;
    if (!ref || typeof ref !== 'object') return null;
    const content = String(ref.rcon || '').trim();
    const id = String(ref.id || body?.['引用消息ID'] || '').trim();
    const fromName = String(ref.fname || '').trim();
    if (!content && (!id || id === '0')) return null;
    return { id, fromName, content };
  }

  // 判断指定机器人是否被 @（严格检查目标 UID，避免同群多机器人互相误触发）
  function isUidMentioned(body, inner, uid) {
    if (!uid) return false;
    const u = String(uid);
    const raw = String(body['触发内容'] || '');
    const aus = inner?.dt?.[0]?.txt?.aus;
    const list = body['@人员列表'];
    const ids = Array.isArray(list) ? list : (list ? [list] : []);
    if (Array.isArray(aus) && aus.some((a) => a && a.fd === '@' && String(a.id) === u)) return true;
    if (raw.includes(`:@${u};`)) return true;
    if (ids.some((id) => String(id) === u)) return true;
    return false;
  }

  function detectMentionedBot(body, inner, dedicatedBot = null) {
    if (dedicatedBot && dedicatedBot.agentId) {
      return (dedicatedBot.uid && isUidMentioned(body, inner, dedicatedBot.uid)) ? dedicatedBot.uid : '';
    }
    const uids = new Set(ROBOT_UIDS);
    if (agentManagerRef) {
      for (const u of agentManagerRef.listAllOaUids()) uids.add(u);
    }
    for (const uid of uids) {
      if (isUidMentioned(body, inner, uid)) return uid;
    }
    return '';
  }

  function isMentioned(body, inner, dedicatedBot = null) {
    if (detectMentionedBot(body, inner, dedicatedBot)) return true;
    const raw = String(body['触发内容'] || '');
    if (dedicatedBot && dedicatedBot.agentId) {
      const names = [dedicatedBot.name, body['robotName']].filter(Boolean);
      return names.some((n) => raw.includes(`@${n}`));
    }
    const name = body['robotName'];
    if (name && raw.includes(`@${name}`)) return true;
    return false;
  }

  function allKnownBotUids() {
    const uids = new Set(ROBOT_UIDS);
    if (agentManagerRef) {
      for (const u of agentManagerRef.listAllOaUids()) uids.add(u);
    }
    return uids;
  }

  return {
    id: 'weaver-oa',
    name: '泛微 Ecology10 OA',
    transport: 'webhook',
    capabilities: {
      markdown: Boolean(OA_USE_SEND_GROUP_MSG && OA_ENABLE_MARKDOWN),
      nativeQuote: Boolean(OA_USE_SEND_GROUP_MSG),
      images: true,
      files: true,
    },

    describe() {
      const extraRoutes = agentManagerRef
        ? agentManagerRef.load().filter((a) => a.oa).map((a) => `${a.oa.webhookPath}(${a.id})`)
        : [];
      return [
        `  [通道: weaver-oa] 泛微 Ecology10 OA`,
        `    回调路由: /callback、/webhook/weaver-oa${extraRoutes.length ? `、${extraRoutes.join('、')}` : '、/webhook/weaver-oa/<agentId>'}`,
        `    OA 认证: ${OA_AUTH_BASE}  业务: ${OA_API_BASE}`,
        `    回推通道: ${OA_USE_SEND_GROUP_MSG ? `sendGroupMsg（原生气泡引用${OA_ENABLE_MARKDOWN ? ' + Markdown 渲染' : ''}，异常自动降级 robot/sendMsg）` : 'robot/sendMsg（纯文本）'}`,
      ].join('\n');
    },

    listKnownChats() {
      const ids = new Set();
      for (const k of Object.keys(groupTokens)) {
        const idx = k.lastIndexOf(':');
        ids.add(idx > 0 ? k.slice(idx + 1) : k);
      }
      return [...ids];
    },

    hasChatRoute(chatId) {
      const id = String(chatId || '').trim();
      if (!id) return false;
      if (groupTokens[id]) return true;
      return Object.keys(groupTokens).some((k) => k.endsWith(`:${id}`));
    },

    async start(ctx) {
      agentManagerRef = ctx.services?.agentManager || null;

      // 根据回调路径解析本次回调归属的独立机器人（支持 agents.json 热重载）
      function resolveRouteBot(pathname) {
        const clean = String(pathname || '').split('?')[0];
        if (clean === '/callback' || clean === '/webhook/weaver-oa') {
          return { found: true, bot: resolveBotConfig('') };
        }
        if (agentManagerRef) {
          const byPath = agentManagerRef.findByOaPath(clean);
          if (byPath) return { found: true, bot: resolveBotConfig(byPath.id) };
          if (clean.startsWith('/webhook/weaver-oa/')) {
            const aid = clean.slice('/webhook/weaver-oa/'.length).replace(/\/+$/, '');
            const byId = agentManagerRef.getById(aid);
            if (byId) return { found: true, bot: resolveBotConfig(byId.id) };
          }
        }
        return { found: false, bot: null };
      }

      const handleCallback = async (req, res, { raw, body, pathname }) => {
        appendJsonl(coreConfig.reqLog, {
          time: new Date().toISOString(),
          channel: 'weaver-oa',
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

        const route = resolveRouteBot(pathname);
        if (!route.found) {
          console.log(`[拒绝] 未注册的 OA 机器人回调路径: ${pathname}`);
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 404, msg: `unknown OA robot route: ${pathname}` }));
          return;
        }
        const botCfg = route.bot;

        if (botCfg.callbackSecret && req.headers.secret !== botCfg.callbackSecret) {
          console.log(`[拒绝] secret 不匹配 route=${pathname} agent=${botCfg.agentId || 'default'} from ${req.socket.remoteAddress}`);
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 401, msg: 'secret mismatch' }));
          return;
        }

        if (!body || typeof body !== 'object') {
          ok({ code: 0, msg: 'ok' });
          return;
        }

        const inner = parseInner(body);
        const chatId = body['触发群组'] ? String(body['触发群组']) : (inner.scid ? String(inner.scid) : '');
        const senderId = String(body['触发人'] || '');
        const senderName = inner.sname ? String(inner.sname) : '';
        const senderCid = inner.scid ? String(inner.scid) : '';
        const text = extractQuestion(body, inner);
        const images = extractImages(inner);
        const files = extractFiles(inner);
        const ref = extractRef(body, inner);
        const mentioned = isMentioned(body, inner, botCfg);
        const mentionedUid = detectMentionedBot(body, inner, botCfg);
        const robotToken = String(body.robotToken || '');
        if (chatId && robotToken) rememberGroupToken(chatId, robotToken, botCfg.agentId);

        // 过滤任意已知机器人自己发的消息，防止多机器人同群自问自答死循环
        if (senderId && allKnownBotUids().has(senderId)) {
          console.log(`[忽略] 机器人自身消息 uid=${senderId}: ${(text || '[图片/附件]').slice(0, 40)}`);
          ok({ code: 0, msg: 'ok' });
          return;
        }

        // 立即应答 OA，防止回调超时
        ok({ code: 0, msg: 'ok' });

        // 去重键包含机器人身份：同群两个机器人同时被 @ 时互不误杀，同一机器人 7ms 双推仍正常去重
        const botTag = botCfg.agentId || botCfg.uid || 'default';
        const dedupeSeed = `bot:${botTag}|${body['触发内容'] || text}`;

        await ctx.onMessage({
          channel: 'weaver-oa',
          channelName: '泛微 OA',
          chatId,
          chatType: Number(body['消息来源']) === 0 ? 'private' : 'group',
          senderId,
          senderName,
          text,
          mentioned,
          agentId: botCfg.agentId,
          botId: botCfg.uid || mentionedUid,
          botName: String(body.robotName || botCfg.name || ''),
          images,
          files,
          ref,
          replyMsgId: (ref && ref.id && ref.id !== '0') ? String(ref.id) : '',
          atUsers: (senderCid && senderId) ? [{ cid: senderCid, uid: senderId }] : [],
          dedupeSeed,
          meta: { agentId: botCfg.agentId, robotToken, senderCid },
        });
      };

      // 同时注册旧兼容路由 `/callback`、默认 `/webhook/weaver-oa`，以及多机器人动态路由 `/webhook/weaver-oa/*`
      ctx.registerWebhook('/callback', handleCallback);
      ctx.registerWebhook('/webhook/weaver-oa', handleCallback);
      ctx.registerWebhook('/webhook/weaver-oa/*', handleCallback);
      // 若 agents.json 中配置了自定义路径（非 /webhook/weaver-oa/*），也自动注册
      if (agentManagerRef) {
        for (const a of agentManagerRef.load()) {
          const p = a.oa?.webhookPath;
          if (p && p !== '/callback' && p !== '/webhook/weaver-oa' && !p.startsWith('/webhook/weaver-oa/')) {
            ctx.registerWebhook(p, handleCallback);
          }
        }
      }
    },

    async sendMessage({ chatId, text, atUsers = [], replyMsgId = '', markdown = true, meta = {} }) {
      const botCfg = resolveBotConfig(meta.agentId || '');
      const token = String(meta.robotToken || (chatId ? lookupGroupToken(chatId, botCfg.agentId) : '') || '').trim();
      return pushSerial(text, token, atUsers, {
        groupId: chatId,
        rMsgId: replyMsgId,
        markdown,
        fallbackToken: botCfg.webhookToken,
        signSecret: botCfg.signSecret,
      });
    },

    resolveReplyMsgId,
    downloadImage,
    downloadFile,

    async stop() {
      // Webhook 型通道由共享 HTTP 服务器统一关闭
    },
  };
}

module.exports = {
  id: 'weaver-oa',
  name: '泛微 Ecology10 OA',
  create: createWeaverOaChannel,
};
