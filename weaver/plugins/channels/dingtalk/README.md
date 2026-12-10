# Weaver 钉钉通道插件（`channels/dingtalk`）

基于钉钉开放平台官方 **Stream 模式**（`dingtalk-stream`），免公网 IP 与内网穿透，支持群聊 `@机器人` 与单聊，自动通过 `sessionWebhook` 回复并支持图片/文件下载。

## 启用步骤

1. 在钉钉开放平台创建企业内部应用 → 开启「机器人」能力 → 消息接收模式选择 **Stream 模式**。
2. 安装本插件独立依赖：
   ```bash
   node weaver/cli.js install dingtalk
   ```
3. 在 `weaver/.env` 中配置并启用：
   ```env
   CHANNELS=weaver-oa,dingtalk
   DINGTALK_CLIENT_ID=你的AppKey_or_ClientId
   DINGTALK_CLIENT_SECRET=你的AppSecret_or_ClientSecret
   # 可选，默认与 CLIENT_ID 相同
   # DINGTALK_ROBOT_CODE=你的RobotCode
   ```
4. 重启 `weaver/start.bat` 即可。
