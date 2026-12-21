# AGENTS.md

本文件为在本仓库中工作的 AI 编码助手（Coding Agents）提供架构地图、命令速查、工程约定与安全红线。修改代码前请先阅读对应章节。

---

## 1. 项目概览与目录地图

**ChatBotLink（鹊桥，原 ChatDevAgent）** 是一套面向个人开发者与小团队的「聊天平台机器人 ↔ 本地 AI 助手」桥接系统，采用 **三层插件化架构 + Electron 桌面端**：

```text
├── channels/                 # 第一层：聊天平台通道插件
│   ├── weaver-oa/            #   泛微 Ecology10 OA（默认，零外部依赖）
│   ├── wechat/ dingtalk/     #   个人微信 / 钉钉 / 企业微信 / 飞书（各自独立 package.json + lockfile）
│   ├── wecom/ feishu/
│   ├── index.js              #   通道注册中心（支持 CHANNEL_PLUGIN_DIRS 外部扩展）
│   └── shared.js             #   通道公共工具
├── core/                     # 第二层：纯 Node.js 零依赖核心微内核
│   ├── index.js              #   核心服务入口（支持独立运行与桌面端 IPC 受管模式）
│   ├── cli.js                #   统一运维 CLI（插件/需求池/锁/Worktree/配置迁移）
│   ├── src/                  #   引擎、队列、路由、本地 API、配置层(configuration/)、运行时(runtime/)、工作区(workspace/)
│   ├── plugins/
│   │   ├── extensions/       #   核心行为扩展（如 product-workflow）
│   │   └── trackers/         #   外部任务源插件（如 adev）
│   └── config/example/       #   配置模板（唯一应入库的配置样例）
├── ai/                       # 第三层：本地 AI 运行时与共享 Agent 资产
│   ├── runners/              #   AI 运行时插件：openbot(默认) / mira / orca / openmausbot
│   ├── souls/                #   三角色人设(developer/product/agile) + shared/redlines.md + build-prompts.js + dist/
│   ├── memory/               #   跨 AI 工具静态知识沉淀
│   └── plugin/               #   AI 客户端原生插件包（Skills / Agents / 零依赖 weaver-mcp.js）
├── desktop/                  # Windows 桌面客户端（Electron 33 + React 18 + TS + Vite 6）
│   ├── main/                 #   Electron 主进程（CommonJS .js）：核心托管、托盘、IPC、工具发现、通道管理、诊断包
│   ├── preload/              #   Preload 安全桥（window.chatDevDesktop）
│   ├── renderer/src/         #   React + TypeScript 渲染层（ESM + strict TS）
│   └── scripts/              #   构建暂存(stage-build.js)、脱敏验包(verify-package.js)、启动脚本
├── scripts/run-tests.js      # 跨平台统一 Node 单测入口（自动发现 *.test.js）
└── docs/                     # 架构蓝图、桌面端建设方案、接入说明与排障复盘
```

**不要直接编辑或提交以下本地/产物目录**（已在 `.gitignore` 中忽略）：
- 运行时状态与私密配置：`core/config/{app,agents,groups,desktop}.json`、`core/config/{secrets,local}.env`、`core/data/`、`core/logs/`、`core/backups/`、`ai/plugin/mcp-config.generated.json`
- 构建缓存与产物：`desktop/dist/`、`desktop/build-stage/`、`desktop/release/`
- 历史归档与临时文件：`archive/`、`.tmp-screens/`

---

## 2. 技术栈与模块边界

- **Node.js 版本**：`>= 20.10.0`（CI 在 `windows-latest` 上使用 Node 22）。
- **零外部依赖红线**：`core/`、`channels/weaver-oa/`、`ai/runners/`、`ai/plugin/mcp/` 均为纯 Node.js（CommonJS），**严禁在 `core/` 引入第三方 npm 依赖**。
- **通道 SDK 隔离**：`channels/{dingtalk,feishu,wecom,wechat}/` 各自维护独立的 `package.json` 与 `package-lock.json`；打包桌面端时由 `desktop/scripts/stage-build.js` 在 `desktop/build-stage/` 中使用 `npm ci --omit=dev --ignore-scripts` 预装生产依赖。修改任一通道依赖时必须同步更新对应目录的 `package-lock.json`。
- **模块格式区分**：
  - `core/`、`channels/`、`ai/`、`desktop/main/`、`desktop/preload/`、`scripts/`：CommonJS（`.js`、`require` / `module.exports`）。
  - `desktop/renderer/src/`：ESM TypeScript + React 18（`.ts` / `.tsx`），`desktop/tsconfig.json` 开启 `strict: true`、`noUnusedLocals: true`、`noUnusedParameters: true`、`noFallthroughCasesInSwitch: true`。
- **行尾换行符（`.gitattributes`）**：默认统一使用 `LF`；仅 `*.bat`、`*.cmd`、`*.ps1` 使用 `CRLF`。

---

## 3. 常用命令与验证清单

所有命令默认在仓库根目录执行（Windows PowerShell 5.1 中连续命令请使用 `;` 而非 `&&`）：

```powershell
# 依赖安装（桌面端）
npm --prefix desktop ci

# 自动化测试
npm test                     # 运行全部 Node 单测（core/src、channels、ai/runners、desktop/main，--test-concurrency=1）
npm run test:core            # 仅运行 core/src、channels、ai/runners 单测
npm run test:desktop         # 仅运行 desktop/main 主进程单测
npm run test:ui              # 运行 desktop 渲染层 Vitest + Testing Library 测试

# 构建与类型检查
npm run build:prompts        # 编译 ai/souls/dist/*-{lite,full}.md（6 份提示词产物）
npm run typecheck            # desktop 渲染层 tsc --noEmit 检查
npm run build:renderer       # 构建 desktop 渲染层（Vite）

# 桌面端开发与 Windows 打包验包
npm --prefix desktop start           # 启动 Electron 桌面端
npm --prefix desktop run dev:renderer # 仅启动 Vite 渲染层开发服务 (localhost:5173)
npm --prefix desktop run dist:dir    # 构建未打包目录并执行脱敏验包（verify-package.js --require-unpacked）
npm run dist:win                     # 构建 NSIS Windows 安装包并执行脱敏验包与 SHA256SUMS 生成

# 核心服务与运维 CLI
node core/index.js                   # 启动核心服务（支持 --home <dir> 或 CHATDEV_HOME）
node core/cli.js list                # 查看可用通道/后端/扩展/任务源
node core/cli.js status              # 查看运行状态
node core/cli.js config migrate --dry-run # 预览旧版平铺配置向 config/ 目录迁移
node core/cli.js gc                  # 预览可安全回收的托管 Git Worktree（加 --apply 执行）
```

**提交代码前请至少通过与 `.github/workflows/ci.yml` 对齐的检查**：
1. 若修改了 `ai/souls/` 或相关 Skill：`npm run build:prompts`
2. 若修改了 `desktop/renderer/`：`npm run typecheck`、`npm run build:renderer`、`npm run test:ui`
3. 任何代码改动：`npm test`
4. 若修改了打包脚本、依赖、配置模板或发布资产：执行 `npm --prefix desktop run build:stage` 后运行 `npm --prefix desktop run build:verify`（或 `dist:dir`）确认无泄露与缺件。

---

## 4. 核心架构约定与扩展契约

### 4.1 声明式多 Agent 解耦（核心约束）
- `core/` 微内核**不得硬编码**具体角色名、人名或业务提示词，所有差异化行为均通过 `agents.json` 中的声明式字段控制：
  - `context: { repos: boolean, worktree: boolean }`（仅当 `repos=true` 时向 Prompt 注入项目仓库路径）
  - `reply: { requirePublicTag: boolean }`（是否要求通过 `【群回复】...【/群回复】` 提取外发正文）
  - `extensions: string[]`（声明启用的扩展 ID，如 `["product-workflow"]`）
  - `overrides: { agentBackend, ... }`（按 Agent 覆写运行时与参数）
- 修改上述逻辑时必须保持 `core/src/decoupling.test.js` 中的隔离不变量。

### 4.2 统一配置目录与多模式路径解析
- 数据目录由 `core/src/configuration/paths.js` 的 `resolveHomeContext()` 统一解析，优先级固定为：
  1. 显式 `homeDir` / 命令行 `--home`
  2. 环境变量 `CHATDEV_HOME`
  3. 桌面/受管模式（`--managed` / `CHATDEV_MANAGED=1`）默认 `%LOCALAPPDATA%\ChatDevAgent`（非 Windows 为 `~/.local/share/ChatDevAgent`）
  4. 源码直跑默认 `core/`
- 新版配置统一位于 `<home>/config/`（`app.json`、`secrets.env`、`local.env`、`agents.json`、`groups.json`、`desktop.json`），同时保持对旧版平铺文件的只读回退兼容。
- **新增或修改配置项时**，需同步检查并更新：
  - `core/src/configuration/` 下的 `schema.js`、`reader.js`、`writer.js`、`redact.js`、`template.js`、`migrate.js`
  - `core/src/config.js` 与 `core/config/example/` 中的示例模板

### 4.3 三类插件契约
- **聊天通道插件（`channels/<id>/index.js`）**：导出 `create(config)` 工厂函数（或直接导出函数），实例必须实现 `{ id, start(scope), sendMessage(opts) }`，按需实现 `stop()`、`describe()`、`listKnownChats()`、`hasChatRoute(chatId)`、`testAuth()`。
- **AI 运行时插件（`ai/runners/<id>.js`）**：导出 `{ id, run(promptText, taskId, promptFile, images, cfg, ctx) }`，按需导出 `aliases`、`describe(config)`、`resume(config, runtime)`、`stop()` / `stopAll()`。
- **核心扩展与任务源（`core/plugins/{extensions,trackers}/`）**：通过 `runtimeHost.createScope(name, sharedServices)` 接收独立可逆作用域 `ctx`（`services`、`registerCommand`、`on`、`addDisposable`），所有定时器/监听器/连接必须登记释放逻辑，确保 `disposeAll()` 可干净停服。

### 4.4 SOUL 与 Skills 单一事实来源
- 角色人设位于 `ai/souls/{developer,product,agile}/SOUL.md`，全机红线位于 `ai/souls/shared/redlines.md`，场景技能位于 `ai/plugin/skills/*/SKILL.md`。
- **禁止手改** `ai/souls/dist/*-{lite,full}.md`；修改源文件后必须执行 `npm run build:prompts` 重新生成，且保持 `*-lite.md` 正文精简（≤ 2000 字符）。

### 4.5 桌面端主进程 ↔ 渲染进程 IPC 边界
- 渲染进程只能通过 `window.chatDevDesktop`（在 `desktop/preload/index.js` 通过 `contextBridge.exposeInMainWorld` + `Object.freeze` 暴露）与主进程通信。
- 新增或变更 IPC 能力时，必须**同步更新三处**：
  1. `desktop/main/ipc-handlers.js`（处理器与入参校验）
  2. `desktop/preload/index.js`（桥接方法）
  3. `desktop/renderer/src/types/desktop.ts`（TypeScript 类型定义）
- 主进程与受管核心之间通过 Node IPC（`core/src/runtime/ipc.js` ↔ `desktop/main/core-supervisor.js`）通信；新增受管命令时需同步更新 `core/index.js` 的 `onCommand` 与 `core-supervisor.js`。

---

## 5. 安全、隐私与打包红线

本仓库已有专门的安全单测（`core/src/security-batch2.test.js`、`desktop/main/security.test.js`）与打包泄露拦截（`desktop/scripts/verify-package.js`），改动时严禁破坏以下防线：

1. **严禁泄露凭据与个人路径**：
   - 严禁提交任何 `.env`、`secrets.env`、`local.env`、`*.pem`、`*.key`、真实 Token/AppSecret 或个人运行时 JSON/日志。
   - 生产代码、示例模板、Skills、文档中**不得硬编码**个人本地盘符路径（例如本机工作区绝对路径）或私人/内部账号标识；`verify-package.js` 会在打包检查阶段对 `core/`、`channels/`、`ai/` 做明文与本机密钥扫描。
2. **命令注入与路径穿越防护**：
   - Windows 下调用外部 `.cmd`/CLI 工具必须复用 `core/src/utils.js` 的 `resolveDirectWindowsCommand` 与 `spawnCapture`，禁止用未转义用户输入拼接 `cmd.exe` 字符串。
   - 插件加载必须经过 `core/src/plugin-utils.js` 的 `resolvePluginEntry`（防 `../` 与分隔符穿越）。
   - Git 分支/引用名必须经过 `core/src/workspace/git.js` 的 `assertSafeGitRef`（防 `-o` / `--exec` 等选项注入）。
   - 外部配置传入的文件路径（如微信凭据路径）必须钳制在数据目录内，拒绝目录穿越与 UNC 路径（`\\host\share`）。
3. **SSRF 与凭据防外泄**：
   - 通道回调/Webhook URL 必须做协议与域名白名单校验（如钉钉 `isValidDingtalkWebhookUrl` 仅允许 `https` 且域名归属 `dingtalk.com`，拒绝内网地址与带认证信息的 URL）。
   - 连接测试（如 `testOaCredentials`）禁止在用户指定自定义 `authBase` 时自动携带本地已保存的 AppKey/AppSecret 发送请求。
4. **Electron 与诊断脱敏**：
   - 严禁放宽 `desktop/main/window.js` 中的 `isTrustedRendererUrl` 校验。
   - 日志、团队模板导出、诊断包导出必须经过 `core/src/configuration/redact.js` 脱敏处理。
   - 本机 MCP API（`/local/*`）依赖 `core/src/local-auth.js` 动态签发的 `.local-api-token` 鉴权，严禁默认开放免鉴权访问。
5. **打包体积与纯净度**：
   - `desktop/release/win-unpacked/resources/app.asar` 严禁混入 `node_modules`、`*.test.js` 或个人配置文件，体积上限为 `5 MB`（由 `verify-package.js` 强制校验）。

---

## 6. 测试与 Git 协作规范

- **Node 单元测试**：
  - 使用 Node.js 原生 `node:test` + `node:assert/strict`，文件命名为 `*.test.js`，就近放置在 `core/src/`、`channels/*/`、`ai/runners/`、`desktop/main/`。
  - 统一由 `scripts/run-tests.js` 自动发现并以 `--test-concurrency=1` 串行执行；测试中涉及磁盘写入必须使用 `fs.mkdtempSync(path.join(os.tmpdir(), ...))` 并在 `finally` 中清理，禁止污染仓库内的真实配置或数据目录。
- **桌面端 UI 测试**：
  - 使用 Vitest + `@testing-library/react` + `jsdom`，文件命名为 `*.test.tsx`，位于 `desktop/renderer/src/`。
- **提交信息规范**：
  - 采用中文 Conventional Commits 风格，例如：`feat(core): ...`、`feat(desktop): ...`、`fix: ...`、`refactor(desktop): ...`、`chore: ...`、`docs: ...`。
- **深度背景文档**：
  - 桌面端设计与发布规范：`docs/桌面端建设方案.md`
  - AI 后端配置与切换：`docs/Agent后端切换说明.md`
  - 多平台通道接口与接入：`docs/多平台通道插件规划.md`、`docs/平台管理员接入说明.md`
  - 长期架构蓝图：`docs/个人 AI 服务器建设方案 V1.0.md`
