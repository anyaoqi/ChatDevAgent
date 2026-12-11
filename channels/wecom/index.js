const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { inferImageExt, sanitizeFileName, migrateLegacyDataFile } = require('../../core/src/utils');

function parseWecomFrame(frame) {
  const body = frame?.body || frame || {};
  const headers = frame?.headers || frame?.event || {};
  const reqId = String(headers.req_id || body.req_id || '').trim();
  const msgId = String(body.msgid || reqId || '').trim();
  const chatTypeRaw = String(body.chattype || '').toLowerCase();
  const chatType = chatTypeRaw === 'single' ? 'private' : 'group';
  const senderId = String(body.from?.userid || body.from_userid || '').trim();
  const senderName = String(body.from?.name || senderId).trim();
  const chatId = String(body.chatid || senderId || '').trim();
  const msgtype = String(body.msgtype || 'text').toLowerCase();

  let text = '';
  const images = [];
  const files = [];

  if (msgtype === 'text' || body.text?.content) {
    text = String(body.text?.content || '').replace(/^@\S+\s*/, '').trim();
  }
  if (msgtype === 'image' && body.image?.url) {
    const url = String(body.image.url).trim();
    const fileId = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
    images.push({ fileId, name: `wecom_${fileId}.png`, mime: 'image/png', url, aesKey: body.image.aeskey || '' });
  }
  if (msgtype === 'file' && body.file?.url) {
    const url = String(body.file.url).trim();
    const fn = String(body.file.filename || body.file.name || '').trim();
    const fileId = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
    files.push({ fileId, name: fn || `wecom_${fileId}`, ext: path.extname(fn), url, aesKey: body.file.aeskey || '' });
  }
  if (msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
    const parts = [];
    for (const item of body.mixed.msg_item) {
      if (item?.msgtype === 'text' && item.text?.content) {
        parts.push(String(item.text.content).replace(/^@\S+\s*/, '').trim());
      } else if (item?.msgtype === 'image' && item.image?.url) {
        const url = String(item.image.url).trim();
        const fileId = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
        images.push({ fileId, name: `wecom_${fileId}.png`, mime: 'image/png', url, aesKey: item.image.aeskey || '' });
      }
    }
    text = parts.filter(Boolean).join('\n').trim();
  }

  let ref = null;
  if (body.quote) {
    const qContent = String(body.quote.text?.content || body.quote.content || '').trim();
    if (qContent) ref = { id: String(body.quote.msgid || ''), fromName: '', content: qContent };
  }

  return {
    reqId,
    msgId,
    chatId,
    chatType,
    senderId,
    senderName,
    text,
    images,
    files,
    ref,
    // 企微智能机器人群聊中仅 @ 机器人会推送到 WS 长连接
    mentioned: true,
  };
}

function createWecomChannel(coreConfig) {
  const botId = process.env.WECOM_BOT_ID || '';
  const secret = process.env.WECOM_BOT_SECRET || '';

  if (!botId || !secret) {
    throw new Error('[wecom] 缺少必填环境变量: WECOM_BOT_ID, WECOM_BOT_SECRET（请在 weaver/.env 中配置）');
  }

  const dataDir = coreConfig.dataDir || coreConfig.logDir;
  const reqCacheFile = path.join(dataDir, 'wecom-chats.json');
  migrateLegacyDataFile(reqCacheFile, [
    coreConfig.legacyTempDir && path.join(coreConfig.legacyTempDir, 'wecom-chats.json'),
    path.join(coreConfig.logDir, 'wecom-chats.json'),
  ]);
  let chatCache = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(reqCacheFile, 'utf8'));
    if (parsed && typeof parsed === 'object') chatCache = parsed;
  } catch { chatCache = {}; }

  function rememberChat(chatId, reqId, chatType) {
    if (!chatId) return;
    chatCache[chatId] = { reqId: reqId || chatCache[chatId]?.reqId || '', chatType, updatedAt: Date.now() };
    try {
      fs.writeFileSync(reqCacheFile, JSON.stringify(chatCache, null, 2), 'utf8');
    } catch { /* 忽略 */ }
  }

  let wsClient = null;
  let sendChain = Promise.resolve();

  async function downloadMedia(item, destDir, isImage) {
    const url = String(item.url || '').trim();
    if (!url) return { ok: false, fileId: item.fileId, name: item.name, error: '缺少下载 url' };
    const safeId = String(item.fileId || Date.now()).replace(/[^\w.-]/g, '_');

    try {
      const res = await fetch(url);
      if (!res.ok) return { ok: false, fileId: item.fileId, name: item.name, error: `HTTP ${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) return { ok: false, fileId: item.fileId, name: item.name, error: '返回空文件流' };

      let localPath;
      if (isImage) {
        const ext = inferImageExt(item.name, res.headers.get('content-type') || item.mime, res.headers.get('content-disposition') || '');
        localPath = path.join(destDir, `wc_${safeId}${ext}`);
      } else {
        if (coreConfig.maxDownloadFileBytes > 0 && buf.length > coreConfig.maxDownloadFileBytes) {
          return { ok: false, fileId: item.fileId, name: item.name, error: '文件超过大小上限' };
        }
        const cleanName = sanitizeFileName(item.name, item.ext);
        localPath = path.join(destDir, `wc_${safeId}_${cleanName}`);
      }
      fs.writeFileSync(localPath, buf);
      return { ok: true, fileId: item.fileId, name: item.name, localPath, bytes: buf.length, cached: false };
    } catch (e) {
      return { ok: false, fileId: item.fileId, name: item.name, error: e.message };
    }
  }

  return {
    id: 'wecom',
    name: '企业微信 (AIBot WS)',
    transport: 'websocket',
    capabilities: {
      markdown: true,
      nativeQuote: false,
      images: true,
      files: true,
    },

    describe() {
      return [
        `  [通道: wecom] 企业微信智能机器人 WebSocket 长连接（免公网域名与加解密）`,
        `    Bot ID: ${botId.slice(0, 8)}***`,
      ].join('\n');
    },

    listKnownChats() {
      return Object.keys(chatCache);
    },

    hasChatRoute(chatId) {
      return Boolean(chatCache[String(chatId || '').trim()]);
    },

    async start(ctx) {
      let AiBot;
      try {
        AiBot = require('@wecom/aibot-node-sdk');
        AiBot = AiBot?.default || AiBot;
      } catch {
        throw new Error('[wecom] 尚未安装独立依赖，请先运行: node weaver/cli.js install wecom');
      }

      wsClient = new AiBot.WSClient({ botId, secret });
      wsClient.on('authenticated', () => {
        console.log('[wecom] 企业微信智能机器人 WebSocket 认证成功');
      });

      const handleFrame = async (frame) => {
        try {
          const parsed = parseWecomFrame(frame);
          if (!parsed.chatId) return;
          rememberChat(parsed.chatId, parsed.reqId, parsed.chatType);
          await ctx.onMessage({
            channel: 'wecom',
            channelName: '企业微信',
            chatId: parsed.chatId,
            chatType: parsed.chatType,
            senderId: parsed.senderId,
            senderName: parsed.senderName,
            text: parsed.text,
            mentioned: parsed.mentioned,
            images: parsed.images,
            files: parsed.files,
            ref: parsed.ref,
            dedupeSeed: parsed.msgId || parsed.text,
            meta: { reqId: parsed.reqId, rawFrame: frame },
          });
        } catch (e) {
          console.error('[wecom] 处理消息帧异常:', e.message);
        }
      };

      for (const ev of ['message.text', 'message.image', 'message.mixed', 'message.file']) {
        wsClient.on(ev, handleFrame);
      }

      ctx.addDisposable(() => {
        if (wsClient && typeof wsClient.disconnect === 'function') {
          try { wsClient.disconnect(); } catch { /* 忽略 */ }
        }
        wsClient = null;
      });

      wsClient.connect();
    },

    async sendMessage({ chatId, text, markdown = true, meta = {} }) {
      if (!wsClient) throw new Error('企业微信 WebSocket 尚未连接');
      const reqId = String(meta.reqId || chatCache[String(chatId || '')]?.reqId || '').trim();

      const doSend = async () => {
        // 兼容 @wecom/aibot-node-sdk 不同版本回复方法
        if (reqId && typeof wsClient.replyMarkdown === 'function' && markdown) {
          await wsClient.replyMarkdown(reqId, text);
        } else if (reqId && typeof wsClient.replyText === 'function') {
          await wsClient.replyText(reqId, text);
        } else if (meta.rawFrame && typeof wsClient.reply === 'function') {
          await wsClient.reply(meta.rawFrame, {
            msgtype: markdown ? 'markdown' : 'text',
            [markdown ? 'markdown' : 'text']: { content: text },
          });
        } else if (chatId && typeof wsClient.sendMessage === 'function') {
          await wsClient.sendMessage(chatId, {
            msgtype: markdown ? 'markdown' : 'text',
            [markdown ? 'markdown' : 'text']: { content: text },
          });
        } else {
          throw new Error('企微回复失败：缺少有效 reqId 或 SDK 回复方法');
        }
        return { usedGroupToken: true };
      };

      const run = sendChain.then(doSend);
      sendChain = run.catch(() => {});
      return run;
    },

    downloadImage: (img) => downloadMedia(img, coreConfig.imageDir, true),
    downloadFile: (file) => downloadMedia(file, coreConfig.fileDir, false),

    async stop() {
      if (wsClient && typeof wsClient.disconnect === 'function') {
        try { wsClient.disconnect(); } catch {}
      }
      wsClient = null;
    },
  };
}

module.exports = {
  id: 'wecom',
  name: '企业微信 (AIBot WS)',
  create: createWecomChannel,
  _internal: { parseWecomFrame },
};
