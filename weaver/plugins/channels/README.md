# Weaver 聊天平台通道插件规范（`channels/`）

`weaver/core/` 是完全平台无关的通用内核；任何聊天平台只需在 `weaver/channels/<platform>/index.js`（或通过 `.env` 的 `CHANNEL_PLUGIN_DIRS` 指定外部插件目录）实现标准接口，即可热插拔接入，并在 `weaver/.env` 中通过 `CHANNELS=weaver-oa,wechat,...` 启用（支持同时开启多个平台）。

---

## 平台插件路线图

| 顺序 | 通道 ID | 平台 | 接入方式 | 状态 |
|---|---|---|---|---|
| 1 | `weaver-oa` | 泛微 Ecology10 OA | HTTP Webhook（`/callback`、`/webhook/weaver-oa`） | ✅ 已插件化 |
| 2 | `wechat` | 微信 | 腾讯官方 iLink Bot API 长轮询（免公网，扫码私聊） | ✅ 已实现 |
| 3 | `dingtalk` | 钉钉 | 官方 Stream 长连接（免公网回调） | ✅ 已实现 |
| 4 | `wecom` | 企业微信 | 新版智能机器人 WebSocket 长连接（免公网与加解密） | ✅ 已实现 |
| 5 | `feishu` | 飞书 | 官方 WebSocket 长连接（免公网回调，支持原生引用） | ✅ 已实现 |

---

## 插件标准接口（4 个方法）

每个通道插件 `channels/<id>/index.js` 导出 `{ id, name, create(coreConfig) }`，工厂函数返回一个通道实例：

```js
module.exports = {
  id: 'dingtalk',
  name: '钉钉',
  create(coreConfig) {
    return {
      id: 'dingtalk',
      name: '钉钉',
      transport: 'stream', // 'webhook' | 'stream' | 'websocket'
      capabilities: {
        markdown: true,
        nativeQuote: false,
        images: true,
        files: true,
      },

      // 启动通道：Webhook 型调用 ctx.registerWebhook('/webhook/dingtalk', handler)；
      // 长连接型在此建立 WS/Stream 连接，收到消息后转成统一结构调 ctx.onMessage(msg)。
      async start(ctx) {},

      // 发送消息回平台（群聊/私聊）
      async sendMessage({ chatId, text, atUsers, replyMsgId, markdown, meta }) {},

      // （可选）下载图片到本地 coreConfig.imageDir
      async downloadImage(img, ctx) {},

      // （可选）下载文件附件到本地 coreConfig.fileDir
      async downloadFile(file, ctx) {},

      // （可选）异步反查原生引用消息 ID
      async resolveReplyMsgId(params) {},

      // 优雅停止（关闭长连接等）
      async stop() {},
    };
  },
};
```

### 统一入站消息格式（传给 `ctx.onMessage(msg)`）

```js
{
  channel: 'dingtalk',        // 通道 ID
  channelName: '钉钉',        // 通道显示名
  chatId: 'cid_xxx',          // 群 ID 或私聊会话 ID
  chatType: 'group',          // 'group' | 'private'（私聊无需 @ 自动触发）
  senderId: 'user_123',
  senderName: '张三',
  text: '帮我查一下订单导出问题',
  mentioned: true,            // 群聊是否 @ 了机器人
  images: [{ fileId, name, mime, size }], // 或已落盘的 { localPath, name }
  files: [{ fileId, name, ext, mime, size }],
  ref: { id, fromName, content },         // 引用消息（可选）
  replyMsgId: '',             // 原生气泡引用 ID（可选）
  atUsers: [],                // 回推时要 @ 的人（透传给本通道 sendMessage）
  dedupeSeed: '',             // 去重内容种子
  meta: {},                   // 平台私有元数据（原样透传给 sendMessage）
}
```
