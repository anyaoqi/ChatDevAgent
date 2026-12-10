# Weaver 企业微信通道插件（`channels/wecom`）

基于企业微信官方新版 **智能机器人 WebSocket 长连接**（`@wecom/aibot-node-sdk`），免公网域名、免 SHA1 与 AES/XML 加解密，支持群聊 `@机器人` 与私聊。

## 启用步骤

1. 在企业微信管理后台创建「智能机器人」，选择 **长连接模式** 并获取 `Bot ID` 与 `Secret`。
2. 安装本插件独立依赖：
   ```bash
   node weaver/cli.js install wecom
   ```
3. 在 `weaver/.env` 中配置并启用：
   ```env
   CHANNELS=weaver-oa,wecom
   WECOM_BOT_ID=你的BotId
   WECOM_BOT_SECRET=你的BotSecret
   ```
4. 重启 `weaver/start.bat` 即可。
