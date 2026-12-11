const fs = require('node:fs');
const path = require('node:path');
const { sanitizeFileName } = require('../../core/src/utils');

function parseFeishuEvent(data) {
  const message = data?.message || {};
  const sender = data?.sender || {};
  const chatId = String(message.chat_id || '').trim();
  const chatType = String(message.chat_type || '') === 'p2p' ? 'private' : 'group';
  const msgId = String(message.message_id || '').trim();
  const parentId = String(message.parent_id || '').trim();
  const msgType = String(message.message_type || 'text').toLowerCase();
  const senderId = String(sender?.sender_id?.open_id || sender?.sender_id?.user_id || '').trim();
  const senderType = String(sender?.sender_type || '');
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];

  let contentObj = {};
  try {
    contentObj = typeof message.content === 'string' ? JSON.parse(message.content) : (message.content || {});
  } catch { contentObj = {}; }

  let text = '';
  const images = [];
  const files = [];

  const stripMentions = (s) => {
    let out = String(s || '');
    for (const m of mentions) {
      if (m && m.key) {
        const escaped = String(m.key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`${escaped}\\s*`, 'g'), '');
      }
    }
    return out.replace(/@_user_\d+\s*/g, '').trim();
  };

  if (msgType === 'text') {
    text = stripMentions(contentObj.text || '');
  } else if (msgType === 'image' && contentObj.image_key) {
    const key = String(contentObj.image_key).trim();
    images.push({ fileId: key, messageId: msgId, name: `feishu_${key.slice(0, 12)}.png`, mime: 'image/png' });
  } else if (msgType === 'file' && contentObj.file_key) {
    const key = String(contentObj.file_key).trim();
    const fn = String(contentObj.file_name || '').trim();
    files.push({ fileId: key, messageId: msgId, name: fn || `feishu_${key.slice(0, 12)}`, ext: path.extname(fn) });
  } else if (msgType === 'post') {
    // 飞书富文本（图文混排）
    const root = contentObj.zh_cn || contentObj.en_us || contentObj;
    const textParts = [];
    if (root?.title) textParts.push(String(root.title).trim());
    if (Array.isArray(root?.content)) {
      for (const row of root.content) {
        if (!Array.isArray(row)) continue;
        for (const node of row) {
          if (node?.tag === 'text' && node.text) textParts.push(String(node.text).trim());
          else if (node?.tag === 'img' && node.image_key) {
            const key = String(node.image_key).trim();
            images.push({ fileId: key, messageId: msgId, name: `feishu_${key.slice(0, 12)}.png`, mime: 'image/png' });
          }
        }
      }
    }
    text = stripMentions(textParts.join('\n'));
  }

  // 群聊里只要 mentions 非空（或私聊）视为触发
  const mentioned = chatType === 'private' ? true : mentions.length > 0;

  return {
    chatId,
    chatType,
    msgId,
    parentId,
    senderId,
    senderType,
    text,
    images,
    files,
    mentioned,
  };
}

function createFeishuChannel(coreConfig) {
  const appId = process.env.FEISHU_APP_ID || '';
  const appSecret = process.env.FEISHU_APP_SECRET || '';

  if (!appId || !appSecret) {
    throw new Error('[feishu] 缺少必填环境变量: FEISHU_APP_ID, FEISHU_APP_SECRET（请在 weaver/.env 中配置）');
  }

  const knownChats = new Set();
  let client = null;
  let wsClient = null;
  let sendChain = Promise.resolve();

  async function downloadResource(item, destDir, isImage) {
    if (!client) return { ok: false, fileId: item.fileId, name: item.name, error: '飞书客户端未初始化' };
    const messageId = String(item.messageId || '').trim();
    const fileKey = String(item.fileId || '').trim();
    if (!messageId || !fileKey) {
      return { ok: false, fileId: fileKey, name: item.name, error: '缺少 messageId 或 file_key' };
    }

    const safeKey = fileKey.replace(/[^\w.-]/g, '_').slice(0, 32);
    const targetPath = isImage
      ? path.join(destDir, `fs_${safeKey}.png`)
      : path.join(destDir, `fs_${safeKey}_${sanitizeFileName(item.name, item.ext)}`);

    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
      return { ok: true, fileId: fileKey, name: item.name, localPath: targetPath, bytes: fs.statSync(targetPath).size, cached: true };
    }

    try {
      const resp = await client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: isImage ? 'image' : 'file' },
      });
      if (resp && typeof resp.writeFile === 'function') {
        await resp.writeFile(targetPath);
      } else if (Buffer.isBuffer(resp)) {
        fs.writeFileSync(targetPath, resp);
      } else {
        return { ok: false, fileId: fileKey, name: item.name, error: '未知的飞书资源返回流格式' };
      }
      const st = fs.statSync(targetPath);
      return { ok: true, fileId: fileKey, name: item.name, localPath: targetPath, bytes: st.size, cached: false };
    } catch (e) {
      return { ok: false, fileId: fileKey, name: item.name, error: e.message };
    }
  }

  return {
    id: 'feishu',
    name: '飞书 (WS 长连接)',
    transport: 'websocket',
    capabilities: {
      markdown: true,
      nativeQuote: true,
      images: true,
      files: true,
    },

    describe() {
      return [
        `  [通道: feishu] 飞书官方 WebSocket 长连接（免公网回调，支持原生引用回复）`,
        `    App ID: ${appId.slice(0, 8)}***`,
      ].join('\n');
    },

    listKnownChats() {
      return [...knownChats];
    },

    hasChatRoute(chatId) {
      return knownChats.has(String(chatId || '').trim());
    },

    async start(ctx) {
      let lark;
      try {
        lark = require('@larksuiteoapi/node-sdk');
      } catch {
        throw new Error('[feishu] 尚未安装独立依赖，请先运行: node weaver/cli.js install feishu');
      }

      client = new lark.Client({ appId, appSecret, appType: lark.AppType.SelfBuild });
      const eventDispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          try {
            const parsed = parseFeishuEvent(data);
            if (!parsed.chatId || parsed.senderType === 'app') return;
            knownChats.add(parsed.chatId);

            await ctx.onMessage({
              channel: 'feishu',
              channelName: '飞书',
              chatId: parsed.chatId,
              chatType: parsed.chatType,
              senderId: parsed.senderId,
              senderName: parsed.senderId,
              text: parsed.text,
              mentioned: parsed.mentioned,
              images: parsed.images,
              files: parsed.files,
              replyMsgId: parsed.msgId,
              dedupeSeed: parsed.msgId || parsed.text,
              meta: { parentId: parsed.parentId },
            });
          } catch (e) {
            console.error('[feishu] 处理消息事件异常:', e.message);
          }
        },
      });

      wsClient = new lark.WSClient({ appId, appSecret, loggerLevel: lark.LoggerLevel.warn });
      ctx.addDisposable(() => {
        if (wsClient && typeof wsClient.close === 'function') {
          try { wsClient.close(); } catch { /* 忽略 */ }
        }
        wsClient = null;
      });

      await wsClient.start({ eventDispatcher });
    },

    async sendMessage({ chatId, text, replyMsgId = '', markdown = true }) {
      if (!client) throw new Error('飞书客户端未启动');

      const doSend = async () => {
        const msgType = markdown ? 'interactive' : 'text';
        const content = markdown
          ? JSON.stringify({
              schema: '2.0',
              body: { elements: [{ tag: 'markdown', content: text }] },
            })
          : JSON.stringify({ text });

        if (replyMsgId) {
          const res = await client.im.message.reply({
            path: { message_id: String(replyMsgId) },
            data: { msg_type: msgType, content },
          });
          return { data: res, usedGroupToken: true };
        }
        const res = await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: String(chatId), msg_type: msgType, content },
        });
        return { data: res, usedGroupToken: true };
      };

      const run = sendChain.then(doSend);
      sendChain = run.catch(() => {});
      return run;
    },

    downloadImage: (img) => downloadResource(img, coreConfig.imageDir, true),
    downloadFile: (file) => downloadResource(file, coreConfig.fileDir, false),

    async stop() {
      if (wsClient && typeof wsClient.close === 'function') {
        try { wsClient.close(); } catch {}
      }
      wsClient = null;
    },
  };
}

module.exports = {
  id: 'feishu',
  name: '飞书 (WS 长连接)',
  create: createFeishuChannel,
  _internal: { parseFeishuEvent },
};
