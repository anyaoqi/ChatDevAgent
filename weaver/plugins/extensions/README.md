# Weaver 行为扩展插件（`extensions/`）

用于在不修改 `weaver/core/` 内核的前提下，以插件形式扩展消息处理链与自定义指令。

在 `weaver/.env` 中配置 `EXTENSIONS=my-ext`（支持逗号分隔多开）即可启用。

## 最小示例（`weaver/extensions/ping.js`）

```js
module.exports = {
  id: 'ping',
  name: '连通性测试指令',
  async register(ctx) {
    // 1. 注册自定义群控/私聊指令（卸载时自动反注册）
    ctx.registerCommand(['/ping', '在吗'], async ({ reply }) => {
      await reply('在线，随时待命！', { markdown: false });
      return true;
    });

    // 2. 也可监听生命周期钩子：beforeInbound / beforePrompt / afterReply
    ctx.on('afterReply', async ({ channel, chatId, answer }) => {
      // 可用于自定义审计、通知或统计
    });
  },
};
```
