# Weaver 微信通道插件（`channels/wechat`）

基于腾讯微信官方 **iLink Bot API**（与 OpenClaw `@tencent-weixin/openclaw-weixin` 同源），免公网 IP、免内网穿透，手机微信扫码即可绑定个人微信私聊。

## 快速上手（3 步）

1. **（可选）安装终端二维码渲染依赖**：
   ```bash
   node weaver/cli.js install wechat
   ```
   > 不装也能用，只是终端会打印二维码 URL 而不是字符二维码。

2. **扫码登录微信**：
   直接双击 `weaver/login-wechat.bat` 或运行：
   ```bash
   node weaver/cli.js login wechat
   ```
   用手机微信扫码确认后，凭证自动保存到 `%TEMP%\weaver-callback\wechat-auth.json`。

3. **在 `weaver/.env` 中启用微信通道**（支持与泛微 OA 同时开启）：
   ```env
   CHANNELS=weaver-oa,wechat
   ```
   重启 `weaver/start.bat` 或 `start-bg.bat` 即可在微信私聊中直接发文字、图片或文件给本机 AI 员工。

## 可选环境变量

- `WECHAT_AUTH_FILE`：自定义凭证文件路径（默认 `%TEMP%\weaver-callback\wechat-auth.json`）
- `WECHAT_ALLOWED_USERS`：允许私聊触发的微信用户 ID 白名单（逗号分隔；留空不限制）
- `WECHAT_BASE_URL` / `WECHAT_CDN_BASE`：自定义 iLink 网关或 CDN 地址（默认官方地址）

## 注意事项
- iLink 协议同一微信账号同一时刻只允许一个进程长轮询 `getupdates`，请勿在两台电脑同时用同一微信号登录。
- 当前官方 iLink 主要支持个人微信**私聊**（免 `@` 直接对话）。
