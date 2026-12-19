const fs = require('node:fs');
const path = require('node:path');
const { sanitizeFileName, safeAtomicWriteFile } = require('../../core/src/utils');
const { fetchWithTimeout, createKeyedSendQueue } = require('../shared');

function parseFeishuEvent(data, botOpenIdOrOpts = '') {
  const cleanBotOpenId = typeof botOpenIdOrOpts === 'string'
    ? botOpenIdOrOpts.trim()
    : String(botOpenIdOrOpts?.botOpenId || '').trim();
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

  const isBotMention = (m) => {
    if (!m || m.key === '@_all') return false;
    if (!cleanBotOpenId) return true;
    const mentionOpenId = String(m?.id?.open_id || m?.open_id || '').trim();
    return Boolean(mentionOpenId) && mentionOpenId === cleanBotOpenId;
  };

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
      if (!m || !m.key) continue;
      const escaped = String(m.key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (isBotMention(m)) {
        out = out.replace(new RegExp(`${escaped}\\s*`, 'g'), '');
      } else if (m.name) {
        out = out.replace(new RegExp(escaped, 'g'), `@${m.name}`);
      }
    }
    if (!cleanBotOpenId) {
      out = out.replace(/@_user_\d+\s*/g, '');
    }
    return out.trim();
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

  // 群聊里仅当明确 @ 当前机器人（获知 open_id 时精确校验）或私聊才触发
  const mentioned = chatType === 'private' ? true : mentions.some(isBotMention);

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
  let agentManagerRef = null;
  let botOpenId = '';
  const sendQueue = createKeyedSendQueue();
  let connState = 'disconnected';
  let eventSubscriptionSeen = false;
  let lastInboundAt = null;
  let lastError = '';
  const sourceInstance = `feishu:${appId}`;

  async function resolveBotOpenId() {
    if (botOpenId) return botOpenId;
    try {
      if (client && typeof client.request === 'function') {
        const info = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
        const oid = String(info?.bot?.open_id || info?.data?.bot?.open_id || '').trim();
        if (oid) {
          botOpenId = oid;
          return oid;
        }
      }
      const tkRes = await fetchWithTimeout('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      }, 10000);
      const tkData = await tkRes.json();
      if (!tkData?.tenant_access_token) return '';
      const infoRes = await fetchWithTimeout('https://open.feishu.cn/open-apis/bot/v3/info', {
        method: 'GET',
        headers: { Authorization: `Bearer ${tkData.tenant_access_token}` },
      }, 10000);
      const infoData = await infoRes.json();
      const oid = String(infoData?.bot?.open_id || infoData?.data?.bot?.open_id || '').trim();
      if (oid) botOpenId = oid;
      return botOpenId;
    } catch (e) {
      console.warn('[feishu] 获取机器人 open_id 失败，将回退通用 mentions 判定:', e.message);
      return '';
    }
  }

  function resolveBoundAgentId() {
    if (!agentManagerRef) return '';
    const all = agentManagerRef.load().filter((a) => Boolean(a.channels?.feishu));
    const exact = all.find((a) => a.channels.feishu.uid && String(a.channels.feishu.uid) === String(appId));
    if (exact) return exact.id;
    return all.length === 1 ? all[0].id : '';
  }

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
    const limitBytes = isImage
      ? (coreConfig.maxDownloadImageBytes || 20 * 1024 * 1024)
      : (coreConfig.maxDownloadFileBytes > 0 ? coreConfig.maxDownloadFileBytes : 30 * 1024 * 1024);

    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
      return { ok: true, fileId: fileKey, name: item.name, localPath: targetPath, bytes: fs.statSync(targetPath).size, cached: true };
    }

    try {
      const resp = await client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: isImage ? 'image' : 'file' },
      });
      if (resp && typeof resp.getReadableStream === 'function') {
        const stream = resp.getReadableStream();
        const chunks = [];
        let total = 0;
        for await (const chunk of stream) {
          const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bufChunk.length;
          if (limitBytes > 0 && total > limitBytes) {
            if (typeof stream.destroy === 'function') stream.destroy();
            return { ok: false, fileId: fileKey, name: item.name, error: `${isImage ? '图片' : '文件'}超过大小上限` };
          }
          chunks.push(bufChunk);
        }
        const merged = Buffer.concat(chunks, total);
        if (!merged.length) return { ok: false, fileId: fileKey, name: item.name, error: '返回空文件流' };
        safeAtomicWriteFile(targetPath, merged);
      } else if (resp && typeof resp.writeFile === 'function') {
        const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
        try {
          await resp.writeFile(tmpPath);
          const tmpStat = fs.statSync(tmpPath);
          if (!tmpStat.size) {
            try { fs.unlinkSync(tmpPath); } catch { /* 忽略 */ }
            return { ok: false, fileId: fileKey, name: item.name, error: '返回空文件流' };
          }
          if (limitBytes > 0 && tmpStat.size > limitBytes) {
            try { fs.unlinkSync(tmpPath); } catch { /* 忽略 */ }
            return { ok: false, fileId: fileKey, name: item.name, error: `${isImage ? '图片' : '文件'}超过大小上限` };
          }
          fs.renameSync(tmpPath, targetPath);
        } catch (err) {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* 忽略 */ }
          throw err;
        }
      } else if (Buffer.isBuffer(resp)) {
        if (!resp.length) return { ok: false, fileId: fileKey, name: item.name, error: '返回空文件流' };
        if (limitBytes > 0 && resp.length > limitBytes) {
          return { ok: false, fileId: fileKey, name: item.name, error: `${isImage ? '图片' : '文件'}超过大小上限` };
        }
        safeAtomicWriteFile(targetPath, resp);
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

    getStatus() {
      return {
        state: connState,
        authenticated: connState === 'connected',
        lastInboundAt,
        lastError,
        details: {
          sourceInstance,
          botOpenId,
          eventSubscriptionSeen,
          knownChatCount: knownChats.size,
        },
      };
    },

    async start(ctx) {
      agentManagerRef = ctx.services?.agentManager || null;
      let lark;
      try {
        lark = require('@larksuiteoapi/node-sdk');
      } catch {
        connState = 'error';
        lastError = '尚未安装 @larksuiteoapi/node-sdk 依赖';
        throw new Error('[feishu] 尚未安装独立依赖，请先运行: node core/cli.js install feishu');
      }

      connState = 'connecting';
      client = new lark.Client({ appId, appSecret, appType: lark.AppType.SelfBuild });
      await resolveBotOpenId();
      const eventDispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          try {
            if (!botOpenId) await resolveBotOpenId();
            const parsed = parseFeishuEvent(data, botOpenId);
            if (!parsed.chatId || parsed.senderType === 'app') return;
            knownChats.add(parsed.chatId);
            eventSubscriptionSeen = true;
            lastInboundAt = Date.now();
            const boundAgentId = resolveBoundAgentId();

            await ctx.onMessage({
              channel: 'feishu',
              channelName: '飞书',
              chatId: parsed.chatId,
              chatType: parsed.chatType,
              senderId: parsed.senderId,
              senderName: parsed.senderId,
              text: parsed.text,
              mentioned: parsed.mentioned,
              agentId: boundAgentId,
              botId: appId,
              botName: '飞书机器人',
              images: parsed.images,
              files: parsed.files,
              replyMsgId: parsed.msgId,
              dedupeSeed: parsed.msgId || parsed.text,
              meta: { parentId: parsed.parentId, sourceInstance, agentId: boundAgentId },
            });
          } catch (e) {
            lastError = e.message;
            console.error('[feishu] 处理消息事件异常:', e.message);
          }
        },
      });

      wsClient = new lark.WSClient({ appId, appSecret, loggerLevel: lark.LoggerLevel.warn });
      ctx.addDisposable(() => {
        connState = 'disconnected';
        if (wsClient && typeof wsClient.close === 'function') {
          try { wsClient.close(); } catch { /* 忽略 */ }
        }
        wsClient = null;
      });

      try {
        await wsClient.start({ eventDispatcher });
        connState = 'connected';
        lastError = '';
      } catch (e) {
        connState = 'error';
        lastError = e.message || String(e);
        throw e;
      }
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
          if (res && res.code !== undefined && Number(res.code) !== 0) {
            throw new Error(`飞书回复消息失败 (code=${res.code}): ${res.msg || JSON.stringify(res)}`);
          }
          return { data: res, usedGroupToken: true };
        }
        const res = await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: String(chatId), msg_type: msgType, content },
        });
        if (res && res.code !== undefined && Number(res.code) !== 0) {
          throw new Error(`飞书发送消息失败 (code=${res.code}): ${res.msg || JSON.stringify(res)}`);
        }
        return { data: res, usedGroupToken: true };
      };

      return sendQueue.enqueue(String(chatId || ''), doSend);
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
