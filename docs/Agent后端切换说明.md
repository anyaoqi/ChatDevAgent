# Agent 后端切换说明

转发服务支持通过 `weaver/.env` 中的 `AGENT_BACKEND` 一键切换底层 **Bot 型 AI 客户端**，OA 回调、图片/附件下载、群聊历史、群项目映射与原生引用回推等逻辑完全不变。

> 选型原则：本项目聚焦「具备常驻 Bot 会话列表、桌面端实时可见、随时可人工接管」的 Bot 型客户端（如 OpenMausBot、Orca、OpenBot 等），不再内置无头编码 CLI 后端（Claude Code / Codex / OpenCode / WorkBuddy CLI）。

---

## 当前支持与规划中的 Bot 后端

| 后端 | `AGENT_BACKEND` 值 | 状态 | 会话复用 | 桌面端实时可见 | 必填/可选配置 |
|---|---|---|---|---|---|
| **OpenMausBot** | `openmausbot`（默认） | ✅ 可用 | `--task <id>` | ✅ 原生 Task 列表 | `AGENT_BOT`（必填） |
| **Orca** | `orca` | ✅ 已实现 | 复用目标 Chat Agent | ✅ 桌面端 Chat 窗口 | `ORCA_AGENT_ID`（必填） |
| **OpenBot** | `openbot` | ✅ 可用 | 原生 Bot 持续聊天 | ✅ 原生多 Bot 桌面端 | `OPENBOT_AGENT`（必填，需开 Local scripts） |
| **Mira** | `mira` | ✅ 可用 | 原生 `sessionKey` 按群独立会话（支持多群并发） | ✅ Mira 桌面端 & 手机端实时可见 | 全部可选（自动发现 `mirasim` 与端口 `4970`；可选 `MIRA_ASSISTANT` / `MIRA_AGENT` / `MIRA_MODEL`） |
| **GrokBot** | `grokbot` | ⏳ 规划中 | 待评估 | ✅ 云端/桌面 Bot | 待接入 |
| **Meta Muse** | `muse` | ⏳ 规划中 | 待评估 | ✅ 异步 Bot 客户端 | 待接入 |

---

## 切换方法

只需修改 `weaver/.env` 中的 `AGENT_BACKEND` 一行，然后重新双击 `weaver/start.bat`（或 `start-bg.bat`）即可：

```env
# 示例：切到 OpenMausBot（默认）
AGENT_BACKEND=openmausbot

# 示例：切到 Orca
AGENT_BACKEND=orca
```

启动日志中会直接打印当前生效的后端与可用插件列表：

```text
Agent 后端: openmausbot（Bot: 95938a5c-...）  超时: 900000ms
可用后端插件: openmausbot, orca
```

---

## 各后端细节说明

### 1. OpenMausBot（`AGENT_BACKEND=openmausbot`）
- 内部命令：`openmausbot run "<AGENT_BOT>" --message-file "<file>" --task <id|new> --timeout "<N>m" --json`。
- 支持按群复用 `--task` 会话，并返回上下文 `tokens` 供按需自动换新会话。

### 2. Orca（`AGENT_BACKEND=orca`）
1. 打开 Orca 桌面应用，在左侧 Bots 栏新建或选定一个 Bot（如 `开发Agent`）；
2. 在 `weaver/.env` 中填入 `AGENT_BACKEND=orca` 和 `ORCA_BOT=开发Agent`（也可用 `ORCA_AGENT_ID=orca_session_id:xxxx` 指定固定会话）；
3. 内部自动通过 `orca bot chats --bot` 解析该 Bot 的 Home Chat 会话，依次调用 `orca agent send` → `orca agent wait` → `orca agent read`，对话过程在 Orca 桌面端实时可见，支持随时人工插话。

### 3. OpenBot（`AGENT_BACKEND=openbot`）
1. 在 OpenBot 桌面端新建或选定一个 Bot（如 `开发Agent`），在设置 **Permissions** 中打开 **Local scripts** 开关；
2. 在 `weaver/.env` 中填入 `AGENT_BACKEND=openbot` 和 `OPENBOT_AGENT=开发Agent`；
3. 适配器自动发现本机 `openbot-cli.mjs`（如 `D:\Software\OpenBot\resources\cli\openbot-cli.mjs` 或 `%LOCALAPPDATA%\Programs\OpenBot\...`），通过 `openbot-cli run <agent> - --wait --json` 经 stdin 投递消息，支持 OpenBot 重启时自动重连继续等待，所有对话在 OpenBot 桌面端实时可见。

### 4. Mira（`AGENT_BACKEND=mira`）
1. 启动 Mira 桌面端（`https://mira.pro/`），无需额外开关；
2. 在 `core/.env` 中将 `AGENT_BACKEND=mira`，支持两种运行模式：
   - **助手聊天窗口模式（`MIRA_MODE=chat`，配置了 `MIRA_ASSISTANT` 时默认）**：
     - 填入 `MIRA_ASSISTANT=dev-agent`（或 `matrix` 等已有助手 ID，可用 `mirasim chat assistants --json` 查看）；
     - 适配器自动定位该助手的私聊房间（如 `dm-ai-dev-agent+usr_...`），通过 `mirasim chat post + wait` 直接把消息发进 Mira 的**助手聊天窗口**内并等待助手回复（支持 stdin 长文本、原生图片附件与后台派发任务结果回传）；
     - 对话与任务记录全部实时出现在 Mira 助手窗口中，体验与 OpenBot 一致。
   - **工作台独立会话模式（`MIRA_MODE=session`，未配置 `MIRA_ASSISTANT` 时默认）**：
     - 通过 `mirasim ui-cli --port <port> prompt` / `send --session <sessionKey>` 在 Mira 左侧工作台按群创建独立会话；
     - 可按需选填 `MIRA_AGENT=claude|codex|opencode`、`MIRA_MODEL`、`MIRA_EFFORT`、`MIRA_ROUTE`、`MIRA_CWD`、`MIRA_PORT`、`MIRA_QUIET=1`。

---

## 注意事项

- **切换后端后**：不同客户端的会话 ID 不互通，建议发一句「新会话」或清空 `%TEMP%\weaver-callback\agent-sessions.json`（不清空的话，旧 ID 复用失败时服务也会自动退回新会话重试一次）。
- **新增 Bot 后端**：在 `weaver/plugins/backends/` 新增 `<id>.js`，导出 `{ id, name, describe(config), run(promptText, taskId, file, images, config) }` 并返回 `{ ok, text, taskId, state, error, contextTokens, promptFile, stdout, stderr }`，系统会自动发现注册。
