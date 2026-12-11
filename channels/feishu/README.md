# Weaver 飞书通道插件（`channels/feishu`）

基于飞书开放平台官方 **WebSocket 长连接**（`@larksuiteoapi/node-sdk`），免公网回调与加解密，支持群聊 `@机器人`、私聊、原生气泡引用回复与图片/文件下载。

## 启用步骤

1. 在飞书开放平台创建企业自建应用 → 开启「机器人」能力 → 权限开通 `im:message` / `im:message.group_at_msg` / `im:message.p2p_msg` / `im:resource`。
2. 在「事件与回调」中选择 **使用长连接接收事件**，订阅 `im.message.receive_v1` 并发布应用版本。
3. 安装本插件独立依赖：
   ```bash
   node weaver/cli.js install feishu
   ```
4. 在 `weaver/.env` 中配置并启用：
   ```env
   CHANNELS=weaver-oa,feishu
   FEISHU_APP_ID=cli_xxxx
   FEISHU_APP_SECRET=xxxx
   ```
5. 重启 `weaver/start.bat` 即可。
