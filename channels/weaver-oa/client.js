const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { plainify, inferImageExt, sanitizeFileName, safeAtomicWriteFile } = require('../../core/src/utils');
const { fetchWithTimeout, createKeyedSendQueue, readResponseBytesWithLimit } = require('../shared');
const {
  getQuoteObj,
  parseQuoteExtra,
  extractForwardRecord,
  extractDtImages,
  extractDtFiles,
} = require('./parser');

// 泛微 Ecology10 OA API 客户端：
// 负责 OAuth2 Token 缓存、发消息（sendGroupMsg + 降级 robot/sendMsg）、
// 原生引用消息 ID 反查、3 层引用链递归补全，以及统一的媒体下载流（图片/附件复用上传者轮询鉴权）。
function createOaClient(coreConfig, oaEnv, store) {
  // ---------- OAuth2 access_token 缓存 ----------
  const tokenState = { token: null, expiresAt: 0, refreshing: null };

  async function fetchAccessToken() {
    const r1 = await fetchWithTimeout(`${oaEnv.authBase}/papi/openapi/oauth2/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ corpid: oaEnv.corpid, response_type: 'code', state: 'bot' }),
    }, 15000);
    const d1 = await r1.json();
    if (!d1.code) throw new Error(`authorize 失败: ${JSON.stringify(d1)}`);

    const r2 = await fetchWithTimeout(`${oaEnv.authBase}/papi/openapi/oauth2/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        app_key: oaEnv.appKey,
        app_secret: oaEnv.appSecret,
        grant_type: 'authorization_code',
        code: d1.code,
      }),
    }, 15000);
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
    const url = `${oaEnv.apiBase}/papi/openapi/api/em/msg/toim/send/sendGroupMsg?access_token=${encodeURIComponent(tk)}`;
    const payload = {
      robotToken: usedToken,
      groupId: String(groupId),
      txt: text,
    };
    if (useMarkdown) payload.txtAsMK = 1;
    if (rMsgId && String(rMsgId) !== '0') payload.rMsgId = String(rMsgId);
    if (validAt.length) payload.atUsers = validAt;

    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 20000);
    return res.json();
  }

  async function pushToGroup(text, robotToken, atUsers = [], opts = {}) {
    const tk = await getAccessToken();
    const usedToken = robotToken || opts.fallbackToken || oaEnv.robotWebhookToken;
    // opts.signSecret === '' 表示对应连接显式关闭加签，不能回落全局默认密钥
    const usedSignSecret = opts.signSecret !== undefined ? opts.signSecret : oaEnv.robotSignSecret;
    const validAt = Array.isArray(atUsers)
      ? atUsers.filter((u) => u && u.cid && u.uid).map((u) => ({ cid: String(u.cid), uid: String(u.uid) }))
      : [];
    const groupId = opts && opts.groupId ? String(opts.groupId) : '';
    const rMsgId = opts && opts.rMsgId ? String(opts.rMsgId) : '';
    const useMarkdown = Boolean(oaEnv.enableMarkdown && opts.markdown !== false);

    if (oaEnv.useSendGroupMsg && groupId) {
      console.log(`[回推/sendGroupMsg] 群=${groupId} token尾=${usedToken.slice(-6)}${rMsgId ? ` rMsgId=${rMsgId}` : ''}${useMarkdown ? ' [MD]' : ''}${validAt.length ? ` @${validAt.map((u) => u.uid).join(',')}` : ''}`);
      try {
        const data = await pushViaSendGroupMsg(tk, text, usedToken, groupId, validAt, rMsgId, useMarkdown);
        if (data && data.code === 200) return { data, usedGroupToken: Boolean(robotToken) };
        console.log(`[回推警告] sendGroupMsg 返回异常(${JSON.stringify(data)})，自动降级到 robot/sendMsg`);
      } catch (e) {
        console.log(`[回推警告] sendGroupMsg 请求异常(${e.message})，自动降级到 robot/sendMsg`);
      }
    }

    const effectiveUid = store.getEffectivePushUserUid(opts.senderId);
    const effectiveTenantKey = store.getEffectiveTenantKey();
    if (!effectiveUid || !effectiveTenantKey) {
      const lacks = [!effectiveUid && 'PUSH_USER_UID', !effectiveTenantKey && 'PUSH_TENANT_KEY'].filter(Boolean).join(', ');
      throw new Error(`回推降级到 robot/sendMsg 时缺少 ${lacks}（若已开通 sendGroupMsg 请检查上方警告原因；或补充 ${lacks} 到 config/app.json 或 config/secrets.env）`);
    }

    const queryParams = [`access_token=${encodeURIComponent(tk)}`];
    if (usedSignSecret) {
      const ts = String(Date.now());
      const sign = makeSign(ts, usedSignSecret);
      queryParams.push(`sign=${sign}`, `timestamp=${ts}`);
    }
    const url = `${oaEnv.apiBase}/papi/openapi/api/em/msg/toim/robot/sendMsg?${queryParams.join('&')}`;
    const fallbackText = useMarkdown ? plainify(text) : text;
    console.log(`[回推/robot] token 尾号=${usedToken.slice(-6)}（${robotToken ? '来源群群级token' : '兜底主token'}）${usedSignSecret ? ' [已加签]' : ' [无加签]'}${validAt.length ? ` @${validAt.map((u) => u.uid).join(',')}` : ''}`);

    const sendPayload = async (withAt) => {
      const payload = {
        user: { uid: effectiveUid, tenantKey: effectiveTenantKey },
        token: usedToken,
        type: 0,
        txt: fallbackText,
      };
      if (withAt && validAt.length) payload.atUser = validAt;
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, 20000);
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

  const sendQueue = createKeyedSendQueue();
  function pushSerial(text, robotToken, atUsers = [], opts = {}) {
    const key = opts.groupId || robotToken || opts.fallbackToken || oaEnv.robotWebhookToken || 'default';
    return sendQueue.enqueue(key, () => pushToGroup(text, robotToken, atUsers, opts));
  }

  // ---------- 反查群最新触发消息 ID（实现原生气泡引用） ----------
  const lastCursorMsgIds = {};
  let warnedMissingTenantForLookup = false;

  async function resolveReplyMsgId({ chatId, senderId, question = '', rawImages = [], rawFiles = [] }) {
    if (!oaEnv.useSendGroupMsg || !chatId || !senderId) return '';
    const effectiveUid = store.getEffectivePushUserUid(senderId);
    const effectiveTenantKey = store.getEffectiveTenantKey();
    if (!effectiveUid || !effectiveTenantKey) {
      if (!warnedMissingTenantForLookup) {
        warnedMissingTenantForLookup = true;
        console.log('[反查消息ID] 未配置 PUSH_TENANT_KEY，跳过原生气泡引用反查（不影响正常回复）');
      }
      return '';
    }
    try {
      const tk = await getAccessToken();
      const url = `${oaEnv.apiBase}/papi/openapi/api/em/msg/toim/msg/getUserMsg?access_token=${encodeURIComponent(tk)}`;
      const pageSize = 50;
      let cursor = lastCursorMsgIds[String(chatId)] || '';
      let latestList = [];

      for (let page = 0; page < 10; page++) {
        const reqData = { type: 1, groupId: String(chatId), limit: pageSize };
        if (cursor) reqData.msgId = cursor;
        const res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user: { uid: effectiveUid, tenant_key: effectiveTenantKey },
            data: reqData,
          }),
        }, 15000);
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

  // ---------- O(1) 递归反查引用链（最多 3 层） ----------
  const quotedChainCache = new Map();

  async function fetchSingleGroupMsg(chatId, msgId, effectiveUid, effectiveTenantKey) {
    if (!chatId || !/^\d+$/.test(String(msgId || ''))) return null;
    const prevId = (BigInt(msgId) - 1n).toString();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const tk = await getAccessToken();
        const url = `${oaEnv.apiBase}/papi/openapi/api/em/msg/toim/msg/getUserMsg?access_token=${encodeURIComponent(tk)}`;
        const res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user: { uid: effectiveUid, tenant_key: effectiveTenantKey },
            data: { type: 1, groupId: String(chatId), msgId: prevId, limit: 5 },
          }),
        }, 15000);
        const data = await res.json();
        const list = data?.data?.group_msgs;
        return Array.isArray(list) ? (list.find((m) => m && String(m.msgid) === String(msgId)) || null) : null;
      } catch (e) {
        if (attempt === 1) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    return null;
  }

  async function fetchQuotedMessageChain({ chatId, ref, senderId, maxDepth = 3 }) {
    if (!chatId || !ref || !/^\d+$/.test(String(ref.id || ''))) {
      return { images: [], files: [], extraQuoteLines: [] };
    }

    const effectiveUid = store.getEffectivePushUserUid(senderId);
    const effectiveTenantKey = store.getEffectiveTenantKey();
    if (!effectiveUid || !effectiveTenantKey) {
      return { images: [], files: [], extraQuoteLines: [] };
    }

    const cacheKey = `${chatId}:${ref.id}`;
    const cached = quotedChainCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < 30000) {
      return { images: cached.images, files: cached.files, extraQuoteLines: cached.extraQuoteLines };
    }

    const images = [];
    const files = [];
    const extraQuoteLines = [];
    const seenImgIds = new Set();
    const seenFileIds = new Set();
    const visitedMsgIds = new Set();

    const addImgs = (arr) => {
      for (const im of arr) {
        if (!im?.fileId || seenImgIds.has(im.fileId)) continue;
        seenImgIds.add(im.fileId);
        images.push(im);
      }
    };
    const addFiles = (arr) => {
      for (const fl of arr) {
        if (!fl?.fileId || seenFileIds.has(fl.fileId)) continue;
        seenFileIds.add(fl.fileId);
        files.push(fl);
      }
    };

    try {
      let curId = String(ref.id);
      let fallbackOwnerUid = String(ref.ownerUid || '').trim();

      for (let depth = 0; depth < maxDepth; depth++) {
        if (!curId || !/^\d+$/.test(curId) || visitedMsgIds.has(curId)) break;
        visitedMsgIds.add(curId);

        const orig = await fetchSingleGroupMsg(chatId, curId, effectiveUid, effectiveTenantKey);
        if (!orig || !orig.msg) break;

        let origInner = {};
        try { origInner = JSON.parse(String(orig.msg)); } catch { origInner = {}; }
        const ownerUid = String(orig.suid || origInner.suid || fallbackOwnerUid || '').trim();

        addImgs(extractDtImages(origInner, ownerUid));
        addFiles(extractDtFiles(origInner, ownerUid));

        const fwd = extractForwardRecord(origInner);
        if (fwd && fwd.text) {
          const indent = '  '.repeat(depth);
          extraQuoteLines.push(`${indent}${fwd.text}`);
        }

        const nestedQ = getQuoteObj(origInner);
        if (!nestedQ) break;

        const nestedEx = parseQuoteExtra(nestedQ);
        const nestedOwnerUid = String(nestedQ.fuser?.uid || '').trim();
        if (nestedEx && (nestedEx.id || nestedEx.src)) {
          const nt = String(nestedQ.t || '');
          const fid = String(nestedEx.id || nestedEx.src).trim();
          if (nt === '2' || (nt !== '4' && nestedEx.w && nestedEx.h)) {
            addImgs([{
              fileId: fid,
              name: String(nestedEx.nm || nestedEx.name || '引用图片').trim(),
              mime: String(nestedEx.t || '').trim(),
              size: Number(nestedEx.s || 0) || 0,
              ...(nestedOwnerUid ? { ownerUid: nestedOwnerUid } : {}),
            }]);
          } else if (nt === '4') {
            addFiles([{
              fileId: fid,
              name: String(nestedEx.nm || nestedEx.name || '').trim(),
              ext: String(nestedEx.ext || '').trim(),
              mime: String(nestedEx.t || '').trim(),
              size: Number(nestedEx.s || 0) || 0,
              ...(nestedOwnerUid ? { ownerUid: nestedOwnerUid } : {}),
            }]);
          }
        }

        const nestedName = String(nestedQ.fname || '').trim();
        let nestedText = String(nestedQ.rcon || '').trim();
        if (!nestedText && nestedEx && (nestedEx.id || nestedEx.src)) {
          const nt = String(nestedQ.t || '');
          if (nt === '2' || (nt !== '4' && nestedEx.w && nestedEx.h)) nestedText = '[引用图片]';
          else if (nt === '4') nestedText = nestedEx.nm ? `[引用文件: ${nestedEx.nm}]` : '[引用文件]';
        }
        if (nestedText) {
          const indent = '  '.repeat(depth);
          extraQuoteLines.push(`${indent}↳ 引用 ${nestedName ? `${nestedName}：` : ''}${nestedText}`);
        }

        const nextId = String(nestedQ.id || nestedQ.oid || '').trim();
        if (!nextId || nextId === '0' || visitedMsgIds.has(nextId)) break;
        curId = nextId;
        fallbackOwnerUid = nestedOwnerUid;
      }

      if (images.length || files.length || extraQuoteLines.length) {
        console.log(`[引用反查] 引用链 ${ref.id} 解析完成（遍历 ${visitedMsgIds.size} 层）：补全 ${images.length} 张图 / ${files.length} 个附件 / ${extraQuoteLines.length} 层嵌套文本`);
      }
      quotedChainCache.set(cacheKey, { ts: Date.now(), images, files, extraQuoteLines });
      if (quotedChainCache.size > 100) {
        const firstKey = quotedChainCache.keys().next().value;
        quotedChainCache.delete(firstKey);
      }
      return { images, files, extraQuoteLines };
    } catch (e) {
      console.log(`[引用反查] 忽略异常: ${e.message}`);
      return { images, files, extraQuoteLines };
    }
  }

  // ---------- 统一媒体下载（图片/附件复用上传者 UID 轮询与 17000010 权限降级） ----------
  async function fetchBinaryWithOwnerRetry(item, ctx = {}, isImage = true) {
    const tk = await getAccessToken();
    const uidList = [...new Set([
      item.ownerUid,
      ...(Array.isArray(item.ownerUidCandidates) ? item.ownerUidCandidates : []),
      ctx.senderId,
      oaEnv.pushUserUid,
      store.getEffectivePushUserUid(),
    ].map((u) => String(u || '').trim()).filter(Boolean))];
    if (!uidList.length) uidList.push('');

    const limitBytes = isImage
      ? (coreConfig.maxDownloadImageBytes || 20 * 1024 * 1024)
      : (coreConfig.maxDownloadFileBytes > 0 ? coreConfig.maxDownloadFileBytes : 30 * 1024 * 1024);

    let lastErr = '下载失败';
    for (let i = 0; i < uidList.length; i++) {
      const uid = uidList[i];
      const q = uid ? `userid=${encodeURIComponent(uid)}&` : '';
      const url = `${oaEnv.apiBase}/papi/openapi/api/file/v2/common/download/${encodeURIComponent(item.fileId)}`
        + `?${q}access_token=${encodeURIComponent(tk)}`;
      const res = await fetchWithTimeout(url, {}, 45000);
      const ct = res.headers.get('content-type') || '';
      const cd = res.headers.get('content-disposition') || '';
      const read = await readResponseBytesWithLimit(res, limitBytes, isImage ? '图片' : '文件');
      if (!read.ok) {
        return { ok: false, error: read.error };
      }
      const buf = read.buf;

      if (!res.ok) {
        lastErr = `HTTP ${res.status}: ${buf.toString('utf8').slice(0, 160)}`;
        continue;
      }

      const looksJsonError = isImage
        ? (ct.includes('application/json') || (buf.length < 4096 && buf.toString('utf8').trim().startsWith('{')))
        : (ct.includes('application/json') && buf.length < 4096 && /errcode|errmsg/.test(buf.toString('utf8')));
      if (looksJsonError) {
        const errTxt = buf.toString('utf8').trim().slice(0, 200);
        lastErr = `接口返回异常: ${errTxt}`;
        if (errTxt.includes('17000010') && i + 1 < uidList.length) continue;
        return { ok: false, error: lastErr };
      }
      if (!buf.length) {
        lastErr = '返回空文件流';
        continue;
      }
      return { ok: true, buf, ct, cd };
    }
    return { ok: false, error: lastErr };
  }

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
      const fetched = await fetchBinaryWithOwnerRetry(img, ctx, true);
      if (!fetched.ok) return { ok: false, fileId: img.fileId, name: img.name, error: fetched.error };
      const ext = inferImageExt(img.name, fetched.ct || img.mime, fetched.cd);
      const localPath = path.join(coreConfig.imageDir, `${safeId}${ext}`);
      safeAtomicWriteFile(localPath, fetched.buf);
      return { ok: true, fileId: img.fileId, name: img.name, localPath, bytes: fetched.buf.length, cached: false };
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
      const fetched = await fetchBinaryWithOwnerRetry(file, ctx, false);
      if (!fetched.ok) return { ok: false, fileId: file.fileId, name: file.name, error: fetched.error };
      if (coreConfig.maxDownloadFileBytes > 0 && fetched.buf.length > coreConfig.maxDownloadFileBytes) {
        return { ok: false, fileId: file.fileId, name: file.name, error: `文件超过大小上限（${(fetched.buf.length / 1048576).toFixed(1)}MB）` };
      }

      let rawName = file.name;
      if (!rawName && fetched.cd) {
        const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(fetched.cd);
        if (m) {
          try { rawName = decodeURIComponent(m[1]); } catch { rawName = m[1]; }
        }
      }
      const cleanName = sanitizeFileName(rawName, file.ext);
      const localPath = path.join(coreConfig.fileDir, `${safeId}_${cleanName}`);
      safeAtomicWriteFile(localPath, fetched.buf);
      return { ok: true, fileId: file.fileId, name: rawName || cleanName, localPath, bytes: fetched.buf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: file.fileId, name: file.name, error: e.message };
    }
  }

  async function testAuth() {
    const started = Date.now();
    try {
      const tk = await fetchAccessToken();
      return {
        ok: true,
        elapsedMs: Date.now() - started,
        tokenTail: tk ? tk.slice(-4) : '',
        authBase: oaEnv.authBase,
        apiBase: oaEnv.apiBase,
        corpid: oaEnv.corpid,
      };
    } catch (e) {
      return {
        ok: false,
        elapsedMs: Date.now() - started,
        error: e.message || String(e),
        authBase: oaEnv.authBase,
        apiBase: oaEnv.apiBase,
        corpid: oaEnv.corpid,
      };
    }
  }

  return {
    getAccessToken,
    testAuth,
    pushToGroup,
    pushSerial,
    resolveReplyMsgId,
    fetchQuotedMessageChain,
    downloadImage,
    downloadFile,
  };
}

module.exports = { createOaClient };
