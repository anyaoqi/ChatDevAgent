const fs = require('node:fs');
const path = require('node:path');
const { inferImageExt, sanitizeFileName, migrateLegacyDataFile } = require('../../core/src/utils');

function parseDingtalkEvent(data) {
  const chatId = String(data?.conversationId || '').trim();
  const chatType = String(data?.conversationType || '') === '1' ? 'private' : 'group';
  const senderId = String(data?.senderStaffId || data?.senderId || '').trim();
  const senderName = String(data?.senderNick || '').trim();
  const msgId = String(data?.msgId || '').trim();
  const msgtype = String(data?.msgtype || 'text').toLowerCase();
  const sessionWebhook = String(data?.sessionWebhook || '').trim();
  const sessionWebhookExpiredTime = Number(data?.sessionWebhookExpiredTime || 0) || 0;

  let text = '';
  const images = [];
  const files = [];

  if (msgtype === 'text') {
    text = String(data?.text?.content || '').trim();
  } else if (msgtype === 'picture') {
    const dc = String(data?.content?.downloadCode || '').trim();
    if (dc) images.push({ fileId: dc, name: `dingtalk_${msgId || Date.now()}.png`, mime: 'image/png', downloadCode: dc });
  } else if (msgtype === 'file') {
    const dc = String(data?.content?.downloadCode || '').trim();
    const fn = String(data?.content?.fileName || '').trim();
    if (dc) files.push({ fileId: dc, name: fn || `dingtalk_${msgId || Date.now()}`, ext: path.extname(fn), downloadCode: dc });
  } else if (msgtype === 'richtext' && Array.isArray(data?.content?.richText)) {
    const textParts = [];
    for (const part of data.content.richText) {
      if (part?.text) textParts.push(String(part.text).trim());
      if (part?.pictureDownloadCode || part?.downloadCode) {
        const dc = String(part.pictureDownloadCode || part.downloadCode).trim();
        images.push({ fileId: dc, name: `dingtalk_${dc.slice(0, 10)}.png`, mime: 'image/png', downloadCode: dc });
      }
    }
    text = textParts.join(' ').trim();
  }

  return {
    chatId,
    chatType,
    senderId,
    senderName,
    msgId,
    text,
    images,
    files,
    sessionWebhook,
    sessionWebhookExpiredTime,
    // 钉钉机器人 Stream 回调在群里只有被 @ 才会推送
    mentioned: true,
  };
}

function createDingtalkChannel(coreConfig) {
  const clientId = process.env.DINGTALK_CLIENT_ID || '';
  const clientSecret = process.env.DINGTALK_CLIENT_SECRET || '';
  const robotCode = process.env.DINGTALK_ROBOT_CODE || clientId;

  if (!clientId || !clientSecret) {
    throw new Error('[dingtalk] 缺少必填环境变量: DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET（请在 weaver/.env 中配置）');
  }

  const dataDir = coreConfig.dataDir || coreConfig.logDir;
  const webhookCacheFile = path.join(dataDir, 'dingtalk-webhooks.json');
  migrateLegacyDataFile(webhookCacheFile, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'dingtalk-webhooks.json'),
    path.join(coreConfig.logDir, 'dingtalk-webhooks.json'),
  ]);
  let webhookCache = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(webhookCacheFile, 'utf8'));
    if (parsed && typeof parsed === 'object') webhookCache = parsed;
  } catch { webhookCache = {}; }

  function rememberWebhook(chatId, url, expiredTime) {
    if (!chatId || !url) return;
    webhookCache[chatId] = { url, expiredTime: expiredTime || (Date.now() + 2 * 60 * 60 * 1000) };
    try {
      fs.writeFileSync(webhookCacheFile, JSON.stringify(webhookCache, null, 2), 'utf8');
    } catch { /* 忽略 */ }
  }

  let tokenCache = { token: null, expiresAt: 0 };
  async function getAccessToken() {
    if (tokenCache.token && Date.now() + 60000 < tokenCache.expiresAt) return tokenCache.token;
    const res = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    });
    const data = await res.json();
    if (!data?.accessToken) throw new Error(`获取钉钉 accessToken 失败: ${JSON.stringify(data)}`);
    tokenCache = { token: data.accessToken, expiresAt: Date.now() + Number(data.expireIn || 7200) * 1000 };
    return tokenCache.token;
  }

  async function downloadByCode(item, destDir, isImage) {
    const code = String(item.downloadCode || item.fileId || '').trim();
    if (!code) return { ok: false, fileId: item.fileId, name: item.name, error: '缺少 downloadCode' };
    const safeId = code.replace(/[^\w.-]/g, '_').slice(0, 32);

    try {
      const tk = await getAccessToken();
      const r1 = await fetch('https://api.dingtalk.com/v1.0/robot/messageFiles/download', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': tk,
        },
        body: JSON.stringify({ downloadCode: code, robotCode }),
      });
      const d1 = await r1.json();
      if (!d1?.downloadUrl) {
        return { ok: false, fileId: item.fileId, name: item.name, error: `换取下载地址失败: ${JSON.stringify(d1).slice(0, 180)}` };
      }
      const r2 = await fetch(d1.downloadUrl);
      if (!r2.ok) return { ok: false, fileId: item.fileId, name: item.name, error: `下载文件 HTTP ${r2.status}` };
      const buf = Buffer.from(await r2.arrayBuffer());
      if (!buf.length) return { ok: false, fileId: item.fileId, name: item.name, error: '返回空文件流' };

      let localPath;
      if (isImage) {
        const ext = inferImageExt(item.name, r2.headers.get('content-type') || item.mime, r2.headers.get('content-disposition') || '');
        localPath = path.join(destDir, `dt_${safeId}${ext}`);
      } else {
        if (coreConfig.maxDownloadFileBytes > 0 && buf.length > coreConfig.maxDownloadFileBytes) {
          return { ok: false, fileId: item.fileId, name: item.name, error: `文件超过大小上限` };
        }
        const cleanName = sanitizeFileName(item.name, item.ext);
        localPath = path.join(destDir, `dt_${safeId}_${cleanName}`);
      }
      fs.writeFileSync(localPath, buf);
      return { ok: true, fileId: item.fileId, name: item.name, localPath, bytes: buf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: item.fileId, name: item.name, error: e.message };
    }
  }

  let client = null;
  let sendChain = Promise.resolve();

  return {
    id: 'dingtalk',
    name: '钉钉 (Stream)',
    transport: 'stream',
    capabilities: {
      markdown: true,
      nativeQuote: false,
      images: true,
      files: true,
    },

    describe() {
      return [
        `  [通道: dingtalk] 钉钉官方 Stream 长连接（免公网回调）`,
        `    ClientId: ${clientId.slice(0, 8)}***  RobotCode: ${robotCode.slice(0, 8)}***`,
      ].join('\n');
    },

    listKnownChats() {
      return Object.keys(webhookCache);
    },

    hasChatRoute(chatId) {
      const rec = webhookCache[String(chatId || '').trim()];
      return Boolean(rec && rec.url && Date.now() < rec.expiredTime);
    },

    async start(ctx) {
      let sdk;
      try {
        sdk = require('dingtalk-stream');
      } catch {
        throw new Error('[dingtalk] 尚未安装独立依赖，请先运行: node weaver/cli.js install dingtalk');
      }
      const { DWClient, TOPIC_ROBOT } = sdk;
      client = new DWClient({ clientId, clientSecret });

      client.registerCallbackListener(TOPIC_ROBOT, async (res) => {
        try {
          const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
          const parsed = parseDingtalkEvent(data);
          if (parsed.chatId && parsed.sessionWebhook) {
            rememberWebhook(parsed.chatId, parsed.sessionWebhook, parsed.sessionWebhookExpiredTime);
          }
          await ctx.onMessage({
            channel: 'dingtalk',
            channelName: '钉钉',
            chatId: parsed.chatId,
            chatType: parsed.chatType,
            senderId: parsed.senderId,
            senderName: parsed.senderName,
            text: parsed.text,
            mentioned: parsed.mentioned,
            images: parsed.images,
            files: parsed.files,
            atUsers: parsed.senderId ? [parsed.senderId] : [],
            dedupeSeed: parsed.msgId || parsed.text,
            meta: { sessionWebhook: parsed.sessionWebhook },
          });
        } catch (e) {
          console.error('[dingtalk] 处理机器人回调异常:', e.message);
        }
        return { status: 200, body: 'success' };
      });

      ctx.addDisposable(() => {
        if (client && typeof client.disconnect === 'function') {
          try { client.disconnect(); } catch { /* 忽略 */ }
        }
        client = null;
      });

      await client.connect();
    },

    async sendMessage({ chatId, text, atUsers = [], markdown = true, meta = {} }) {
      const targetUrl = String(meta.sessionWebhook || webhookCache[String(chatId || '')]?.url || '').trim();
      if (!targetUrl) {
        throw new Error(`钉钉会话 ${chatId} 缺少有效的 sessionWebhook（需由群成员 @ 机器人触发后自动刷新）`);
      }

      const doSend = async () => {
        const body = markdown
          ? {
              msgtype: 'markdown',
              markdown: { title: text.slice(0, 24).replace(/\s+/g, ' '), text },
              at: atUsers.length ? { atUserIds: atUsers.map(String) } : undefined,
            }
          : {
              msgtype: 'text',
              text: { content: text },
              at: atUsers.length ? { atUserIds: atUsers.map(String) } : undefined,
            };
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (data?.errcode && data.errcode !== 0) {
          throw new Error(`钉钉回推失败: ${JSON.stringify(data)}`);
        }
        return { data, usedGroupToken: true };
      };

      const run = sendChain.then(doSend);
      sendChain = run.catch(() => {});
      return run;
    },

    downloadImage: (img) => downloadByCode(img, coreConfig.imageDir, true),
    downloadFile: (file) => downloadByCode(file, coreConfig.fileDir, false),

    async stop() {
      if (client && typeof client.disconnect === 'function') {
        try { client.disconnect(); } catch {}
      }
      client = null;
    },
  };
}

module.exports = {
  id: 'dingtalk',
  name: '钉钉 (Stream)',
  create: createDingtalkChannel,
  _internal: { parseDingtalkEvent },
};
