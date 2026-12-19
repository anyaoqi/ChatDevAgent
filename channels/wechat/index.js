const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { inferImageExt, sanitizeFileName, plainify, migrateLegacyDataFile, safeAtomicWriteFile } = require('../../core/src/utils');
const { fetchWithTimeout, createKeyedSendQueue, readResponseBytesWithLimit } = require('../shared');

const DEFAULT_BASE_URL = (process.env.WECHAT_BASE_URL || 'https://ilinkai.weixin.qq.com').replace(/\/+$/, '');
const DEFAULT_CDN_BASE = (process.env.WECHAT_CDN_BASE || 'https://novac2c.cdn.weixin.qq.com/c2c').replace(/\/+$/, '');
const CHANNEL_VERSION = '1.0.0';

function getAuthFilePath(coreConfig) {
  if (process.env.WECHAT_AUTH_FILE) return process.env.WECHAT_AUTH_FILE;
  const target = path.join(coreConfig.dataDir || coreConfig.logDir, 'wechat-auth.json');
  migrateLegacyDataFile(target, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'wechat-auth.json'),
    path.join(coreConfig.logDir, 'wechat-auth.json'),
  ]);
  return target;
}

function getContextTokensPath(coreConfig) {
  const target = path.join(coreConfig.dataDir || coreConfig.logDir, 'wechat-context-tokens.json');
  migrateLegacyDataFile(target, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'wechat-context-tokens.json'),
    path.join(coreConfig.logDir, 'wechat-context-tokens.json'),
  ]);
  return target;
}

function randomWechatUin() {
  const num = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), 'utf8').toString('base64');
}

function buildIlinkHeaders(botToken, bodyBytesLen) {
  const headers = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': randomWechatUin(),
  };
  if (bodyBytesLen !== undefined) {
    headers['Content-Length'] = String(bodyBytesLen);
  }
  return headers;
}

function parseAesKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return null;
  // 兼容 32 位 hex 字符串或 base64 编码的 16 字节密钥
  if (/^[0-9a-fA-F]{32}$/.test(s)) {
    return Buffer.from(s, 'hex');
  }
  const b64 = Buffer.from(s, 'base64');
  if (b64.length === 16) return b64;
  // 某些情况 aes_key 是 base64(hex32)
  const asUtf8 = b64.toString('utf8').trim();
  if (/^[0-9a-fA-F]{32}$/.test(asUtf8)) {
    return Buffer.from(asUtf8, 'hex');
  }
  return null;
}

function decryptAes128Ecb(buf, aesKeyStr) {
  const key = parseAesKey(aesKeyStr);
  if (!key) return buf;
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(buf), decipher.final()]);
}

function loadAuth(authFile) {
  try {
    const data = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    if (data && data.botToken) return data;
  } catch { /* 未登录 */ }
  return null;
}

function saveAuth(authFile, data) {
  safeAtomicWriteFile(authFile, JSON.stringify(data, null, 2));
}

// 解析单条 iLink 入站消息为统一结构
function parseIlinkMessage(rawMsg) {
  const fromUserId = String(rawMsg?.from_user_id || '').trim();
  const contextToken = String(rawMsg?.context_token || '').trim();
  const msgId = String(rawMsg?.message_id || rawMsg?.seq || '').trim();
  const items = Array.isArray(rawMsg?.item_list) ? rawMsg.item_list : [];

  const textParts = [];
  const images = [];
  const files = [];
  let ref = null;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const t = Number(item.type || 0);

    // type 1: 文本
    if (t === 1 || item.text_item) {
      const txt = String(item.text_item?.text || '').trim();
      if (txt) textParts.push(txt);
    }

    // type 2: 图片
    if (t === 2 || item.image_item) {
      const im = item.image_item || {};
      const media = im.media || {};
      const encryptParam = String(media.encrypt_query_param || im.encrypt_query_param || '').trim();
      const aesKey = String(im.aeskey || media.aes_key || im.aes_key || '').trim();
      const fileId = encryptParam
        ? crypto.createHash('sha1').update(encryptParam).digest('hex').slice(0, 16)
        : String(im.md5 || msgId || Date.now());
      images.push({
        fileId,
        name: String(im.file_name || `wechat_${fileId}.jpg`),
        mime: 'image/jpeg',
        encryptParam,
        aesKey,
        url: String(im.url || media.url || '').trim(),
      });
    }

    // type 4: 文件附件
    if (t === 4 || item.file_item) {
      const fl = item.file_item || {};
      const media = fl.media || {};
      const encryptParam = String(media.encrypt_query_param || fl.encrypt_query_param || '').trim();
      const aesKey = String(fl.aeskey || media.aes_key || fl.aes_key || '').trim();
      const fileName = String(fl.file_name || fl.name || '').trim();
      const fileId = encryptParam
        ? crypto.createHash('sha1').update(encryptParam).digest('hex').slice(0, 16)
        : String(fl.md5 || msgId || Date.now());
      files.push({
        fileId,
        name: fileName || `wechat_file_${fileId}`,
        ext: path.extname(fileName),
        size: Number(fl.len || fl.file_size || 0) || 0,
        encryptParam,
        aesKey,
        url: String(fl.url || media.url || '').trim(),
      });
    }

    // 引用消息（如有）
    if (item.ref_msg) {
      const rm = item.ref_msg;
      const rContent = String(rm.title || rm.text || rm.message_item?.text_item?.text || '').trim();
      if (rContent) {
        ref = { id: String(rm.message_id || ''), fromName: '', content: rContent };
      }
    }
  }

  return {
    fromUserId,
    contextToken,
    msgId,
    text: textParts.join('\n').trim(),
    images,
    files,
    ref,
  };
}

// 终端扫码登录向导（node core/cli.js login wechat 或双击 channels/wechat/login.bat）
async function login(coreConfig, opts = {}) {
  const authFile = getAuthFilePath(coreConfig);
  const baseUrl = DEFAULT_BASE_URL;
  const timeoutMs = Number(opts?.timeoutMs || 5 * 60 * 1000);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;

  let qrcodeTerminal = null;
  try { qrcodeTerminal = require('qrcode-terminal'); } catch { /* 未装依赖时降级打印链接 */ }

  console.log('==========================================');
  console.log('  Weaver 微信通道 · 官方 iLink 扫码登录');
  console.log('==========================================');

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (opts?.signal?.aborted) throw new Error('微信扫码登录已取消。');
    if (Date.now() > deadline) throw new Error('微信扫码登录超时，请重新发起登录。');
    console.log(`\n正在向 ${baseUrl} 申请登录二维码（第 ${attempt}/3 次）...`);
    const qrRes = await fetchWithTimeout(`${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, { signal: opts?.signal }, 15000);
    const qrData = await qrRes.json();
    const qrcode = qrData?.qrcode;
    const qrContent = qrData?.qrcode_img_content || qrData?.qrcode_url;
    if (!qrcode || !qrContent) {
      throw new Error(`获取微信二维码失败: ${JSON.stringify(qrData)}`);
    }

    console.log('\n请使用手机微信扫描下方二维码并确认登录：\n');
    if (qrcodeTerminal) {
      qrcodeTerminal.generate(qrContent, { small: true });
    } else {
      console.log('（提示：运行 node weaver/cli.js install wechat 可在终端直接渲染二维码）');
    }
    console.log(`二维码内容链接: ${qrContent}\n`);

    let lastStatus = '';
    while (true) {
      if (opts?.signal?.aborted) throw new Error('微信扫码登录已取消。');
      if (Date.now() > deadline) throw new Error('微信扫码登录超时，请重新发起登录。');
      await new Promise((r) => setTimeout(r, 2000));
      if (opts?.signal?.aborted) throw new Error('微信扫码登录已取消。');
      if (Date.now() > deadline) throw new Error('微信扫码登录超时，请重新发起登录。');
      const stRes = await fetchWithTimeout(
        `${baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        { headers: { 'iLink-App-ClientVersion': '1' }, signal: opts?.signal },
        40000,
      );
      const stData = await stRes.json();
      const status = String(stData?.status || '');

      if (status !== lastStatus) {
        if (status === 'wait') console.log('[等待中] 等待手机微信扫码...');
        else if (status === 'scaned') console.log('[已扫码] 请在手机微信点击「确认登录」...');
        lastStatus = status;
      }

      if (status === 'confirmed' && stData.bot_token) {
        const auth = {
          botToken: stData.bot_token,
          botId: stData.ilink_bot_id || '',
          userId: stData.ilink_user_id || '',
          baseUrl: (stData.baseurl || baseUrl).replace(/\/+$/, ''),
          savedAt: new Date().toISOString(),
        };
        saveAuth(authFile, auth);
        console.log('\n[OK] 微信扫码登录成功！');
        console.log(`  Bot ID: ${auth.botId}`);
        console.log(`  凭证文件: ${authFile}`);
        console.log('\n下一步：在 weaver/.env 中将 CHANNELS 加上 wechat（例如 CHANNELS=weaver-oa,wechat），然后重启 weaver 即可！');
        return auth;
      }

      if (status === 'expired') {
        console.log('[已过期] 二维码已过期，正在重新获取...');
        break;
      }
    }
  }
  throw new Error('二维码多次过期，请重新运行登录命令。');
}

function createWechatChannel(coreConfig) {
  const authFile = getAuthFilePath(coreConfig);
  const contextTokensFile = getContextTokensPath(coreConfig);
  const allowedUsers = (process.env.WECHAT_ALLOWED_USERS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);

  let auth = loadAuth(authFile);
  let contextTokens = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(contextTokensFile, 'utf8'));
    if (parsed && typeof parsed === 'object') contextTokens = parsed;
  } catch { contextTokens = {}; }

  function rememberContextToken(userId, token) {
    const key = String(userId || '').trim();
    const tok = String(token || '').trim();
    if (!key || !tok || contextTokens[key] === tok) return;
    contextTokens[key] = tok;
    try {
      safeAtomicWriteFile(contextTokensFile, JSON.stringify(contextTokens, null, 2));
    } catch (e) {
      console.error('[ERROR] 写微信 context_token 缓存失败:', e.message);
    }
  }

  let stopped = false;
  let activeAbort = null;
  let backoffTimer = null;
  let backoffWake = null;
  let updatesBuf = '';
  let agentManagerRef = null;
  let pollState = auth ? 'ready' : 'unauthenticated';
  let lastInboundAt = null;
  let lastError = '';

  function cancelBackoffSleep() {
    if (backoffTimer) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
    if (backoffWake) {
      const wake = backoffWake;
      backoffWake = null;
      wake();
    }
  }

  function sleepAbortable(ms) {
    if (stopped) return Promise.resolve();
    return new Promise((resolve) => {
      backoffWake = () => {
        backoffTimer = null;
        backoffWake = null;
        resolve();
      };
      backoffTimer = setTimeout(() => {
        backoffTimer = null;
        const wake = backoffWake;
        backoffWake = null;
        if (wake) wake();
      }, ms);
    });
  }

  function resolveBoundAgentId() {
    if (!agentManagerRef) return '';
    const all = agentManagerRef.load().filter((a) => Boolean(a.channels?.wechat));
    const exact = auth?.botId ? all.find((a) => String(a.channels.wechat.uid || '') === String(auth.botId)) : null;
    if (exact) return exact.id;
    return all.length === 1 ? all[0].id : '';
  }
  const sendQueue = createKeyedSendQueue();

  async function postIlink(endpoint, payload, signal) {
    if (!auth || !auth.botToken) {
      throw new Error('微信尚未登录，请先执行 node weaver/cli.js login wechat');
    }
    const baseUrl = (auth.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const bodyStr = JSON.stringify(payload);
    const res = await fetchWithTimeout(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: buildIlinkHeaders(auth.botToken, Buffer.byteLength(bodyStr, 'utf8')),
      body: bodyStr,
      signal,
    }, signal ? 55000 : 20000);
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ret: -1, raw: text }; }
    return { status: res.status, data };
  }

  async function downloadCdnMedia(item, destDir, isImage) {
    const safeId = String(item.fileId || Date.now()).replace(/[^\w.-]/g, '_');
    if (isImage) {
      for (const ext of ['.jpg', '.png', '.gif', '.webp']) {
        const existing = path.join(destDir, `wx_${safeId}${ext}`);
        if (fs.existsSync(existing) && fs.statSync(existing).size > 0) {
          return { ok: true, fileId: item.fileId, name: item.name, localPath: existing, bytes: fs.statSync(existing).size, cached: true };
        }
      }
    }

    const downloadUrl = item.encryptParam
      ? `${DEFAULT_CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(item.encryptParam)}`
      : item.url;
    if (!downloadUrl) {
      return { ok: false, fileId: item.fileId, name: item.name, error: '缺少 CDN 下载参数（encrypt_query_param / url）' };
    }

    const limitBytes = isImage
      ? (coreConfig.maxDownloadImageBytes || 20 * 1024 * 1024)
      : (coreConfig.maxDownloadFileBytes > 0 ? coreConfig.maxDownloadFileBytes : 30 * 1024 * 1024);

    try {
      const res = await fetchWithTimeout(downloadUrl, {}, 45000);
      if (!res.ok) {
        return { ok: false, fileId: item.fileId, name: item.name, error: `CDN HTTP ${res.status}` };
      }
      const read = await readResponseBytesWithLimit(res, limitBytes, isImage ? '图片' : '文件');
      if (!read.ok) {
        return { ok: false, fileId: item.fileId, name: item.name, error: read.error };
      }
      const rawBuf = read.buf;
      if (!rawBuf.length) {
        return { ok: false, fileId: item.fileId, name: item.name, error: 'CDN 返回空文件流' };
      }
      const plainBuf = item.aesKey ? decryptAes128Ecb(rawBuf, item.aesKey) : rawBuf;
      if (!isImage && limitBytes > 0 && plainBuf.length > limitBytes) {
        return { ok: false, fileId: item.fileId, name: item.name, error: `文件超过大小上限（${(plainBuf.length / 1048576).toFixed(1)}MB）` };
      }

      let localPath;
      if (isImage) {
        let ext = inferImageExt(item.name, res.headers.get('content-type') || item.mime, '');
        if (plainBuf.length > 4 && plainBuf[0] === 0x89 && plainBuf[1] === 0x50) ext = '.png';
        else if (plainBuf.length > 3 && plainBuf[0] === 0xff && plainBuf[1] === 0xd8) ext = '.jpg';
        else if (plainBuf.length > 4 && plainBuf.subarray(0, 4).toString('ascii') === 'GIF8') ext = '.gif';
        localPath = path.join(destDir, `wx_${safeId}${ext}`);
      } else {
        const cleanName = sanitizeFileName(item.name, item.ext);
        localPath = path.join(destDir, `wx_${safeId}_${cleanName}`);
      }
      safeAtomicWriteFile(localPath, plainBuf);
      return { ok: true, fileId: item.fileId, name: item.name, localPath, bytes: plainBuf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: item.fileId, name: item.name, error: e.message };
    }
  }

  async function sendTextRaw(toUserId, text, contextToken) {
    const tok = String(contextToken || contextTokens[toUserId] || '').trim();
    if (!tok) {
      throw new Error(`缺少用户 ${toUserId} 的 context_token（需先由该用户在微信发来一条消息后才能回复）`);
    }
    const payload = {
      msg: {
        to_user_id: String(toUserId),
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: tok,
        item_list: [
          {
            type: 1,
            text_item: { text: plainify(text) },
          },
        ],
      },
      base_info: { channel_version: CHANNEL_VERSION },
    };
    const { status, data } = await postIlink('/ilink/bot/sendmessage', payload);
    if (status !== 200 || (data?.ret !== undefined && data.ret !== 0)) {
      throw new Error(`微信 sendmessage 失败 (HTTP ${status}): ${JSON.stringify(data)}`);
    }
    return data;
  }

  return {
    id: 'wechat',
    name: '微信 (iLink)',
    transport: 'long-polling',
    capabilities: {
      markdown: false,
      nativeQuote: false,
      images: true,
      files: true,
    },

    describe() {
      if (!auth) {
        return `  [通道: wechat] 微信 (iLink) —— ⚠️ 尚未扫码登录，请运行: node weaver/cli.js login wechat`;
      }
      return [
        `  [通道: wechat] 微信 (iLink 官方长轮询)`,
        `    Bot ID: ${auth.botId || '未知'}  网关: ${auth.baseUrl || DEFAULT_BASE_URL}`,
        `    凭证文件: ${authFile}`,
      ].join('\n');
    },

    listKnownChats() {
      return Object.keys(contextTokens);
    },

    hasChatRoute(chatId) {
      return Boolean(contextTokens[String(chatId || '').trim()]);
    },

    async start(ctx) {
      agentManagerRef = ctx.services?.agentManager || null;
      auth = loadAuth(authFile);
      if (!auth) {
        pollState = 'unauthenticated';
        lastError = '尚未扫码登录微信 iLink';
        console.warn('[wechat] 未检测到登录凭证，跳过长轮询启动。请先运行: node core/cli.js login wechat 或在桌面端扫码登录');
        return;
      }

      stopped = false;
      pollState = 'polling';
      lastError = '';
      ctx.addDisposable(() => {
        stopped = true;
        cancelBackoffSleep();
        if (activeAbort) {
          try { activeAbort.abort(); } catch { /* 忽略 */ }
          activeAbort = null;
        }
      });

      const pollLoop = async () => {
        let backoffMs = 2000;
        while (!stopped) {
          activeAbort = new AbortController();
          const timeoutId = setTimeout(() => {
            try { activeAbort?.abort(); } catch {}
          }, 45000);

          try {
            const { status, data } = await postIlink(
              '/ilink/bot/getupdates',
              { get_updates_buf: updatesBuf, base_info: { channel_version: CHANNEL_VERSION } },
              activeAbort.signal,
            );
            clearTimeout(timeoutId);
            activeAbort = null;

            if (status !== 200) {
              throw new Error(`HTTP ${status}: ${JSON.stringify(data).slice(0, 200)}`);
            }
            if (data?.ret && data.ret !== 0) {
              throw new Error(`ret=${data.ret} ${data.errmsg || ''}`);
            }

            backoffMs = 2000;
            pollState = 'polling';
            lastError = '';
            if (typeof data?.get_updates_buf === 'string' && data.get_updates_buf) {
              updatesBuf = data.get_updates_buf;
            }

            const msgs = Array.isArray(data?.msgs) ? data.msgs : [];
            for (const rawMsg of msgs) {
              if (!rawMsg || Number(rawMsg.message_type) === 2) continue;
              const parsed = parseIlinkMessage(rawMsg);
              if (!parsed.fromUserId || parsed.fromUserId === auth.botId) continue;

              if (allowedUsers.length && !allowedUsers.includes('*') && !allowedUsers.includes(parsed.fromUserId)) {
                console.log(`[wechat] 忽略非白名单私聊用户: ${parsed.fromUserId}`);
                continue;
              }

              if (parsed.contextToken) {
                rememberContextToken(parsed.fromUserId, parsed.contextToken);
              }

              lastInboundAt = Date.now();
              const boundAgentId = resolveBoundAgentId();
              await ctx.onMessage({
                channel: 'wechat',
                channelName: '微信',
                chatId: parsed.fromUserId,
                chatType: 'private',
                senderId: parsed.fromUserId,
                senderName: parsed.fromUserId,
                text: parsed.text,
                mentioned: true,
                agentId: boundAgentId,
                botId: auth.botId || '',
                botName: '微信机器人',
                images: parsed.images,
                files: parsed.files,
                ref: parsed.ref,
                dedupeSeed: parsed.msgId || parsed.text,
                meta: { contextToken: parsed.contextToken, sourceInstance: `wechat:${auth.botId || 'default'}`, agentId: boundAgentId },
              });
            }
          } catch (e) {
            clearTimeout(timeoutId);
            activeAbort = null;
            if (stopped) break;
            if (e.name === 'AbortError') continue; // 长轮询超时正常续连
            pollState = 'backing_off';
            lastError = e.message || String(e);
            console.log(`[wechat] 长轮询异常（${backoffMs / 1000}s 后重试）: ${e.message}`);
            await sleepAbortable(backoffMs);
            backoffMs = Math.min(30000, backoffMs * 2);
          }
        }
      };

      pollLoop().catch((e) => {
        if (!stopped) console.error('[wechat] 轮询循环意外退出:', e.message);
      });
    },

    async sendMessage({ chatId, text, meta = {} }) {
      const target = String(chatId || '').trim();
      if (!target) throw new Error('微信发送消息缺少目标 chatId (to_user_id)');
      const data = await sendQueue.enqueue(target, () => sendTextRaw(target, text, meta.contextToken));
      return { data, usedGroupToken: true };
    },

    async downloadImage(img) {
      return downloadCdnMedia(img, coreConfig.imageDir, true);
    },

    async downloadFile(file) {
      return downloadCdnMedia(file, coreConfig.fileDir, false);
    },

    async stop() {
      stopped = true;
      pollState = 'stopped';
      cancelBackoffSleep();
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }
    },

    getStatus() {
      return {
        state: pollState,
        authenticated: Boolean(auth && auth.botToken),
        lastInboundAt,
        lastError,
        details: {
          botId: auth?.botId || '',
          authFile,
        },
      };
    },
  };
}

module.exports = {
  id: 'wechat',
  name: '微信 (iLink)',
  create: createWechatChannel,
  login,
  // 导出内部纯函数便于单元测试
  _internal: { parseIlinkMessage, parseAesKey, decryptAes128Ecb },
};
