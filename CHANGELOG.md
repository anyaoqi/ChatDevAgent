# 更新日志 (Changelog)

本项目所有重要变更均记录于此文件。

格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0 (SemVer)](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

---

## [1.2.0] - 2026-12-28

### 新增 (Added)

- **三步连接向导**：连接配置统一为「回调配置 ➔ 填写凭据 ➔ 选择本地助手」三步流程，将原「平台机器人」页的泛微 OA、钉钉、飞书、企业微信、微信（iLink 扫码）凭据填写、通道 SDK 安装与凭据连通性检测整合进向导。
- **跨本地助手工具连接管理**：切换系统本地助手工具（`AGENT_BACKEND`）时自动停用旧工具下已启用的连接并保留原有配置；连接管理页将当前工具连接与旧工具已失效连接分区展示，旧连接可在编辑时重新选择当前工具的助手；切回原工具后旧连接可直接重新启用。
- **群聊指定成员下拉选择**：群聊允许触发成员改为可搜索的标签下拉框（支持按名称或 UID 检索、手动输入添加），并优先展示成员名称。
- **剪贴板复制增强**：新增主进程 `system.copyText` IPC 与 `copyTextToClipboard` 降级链路，提升复制回调地址与密钥在受限环境下的成功率。
- **更新说明 Markdown 渲染**：更新弹窗零依赖支持 Markdown 排版展示更新日志。
- **自动更新代理继承**：改用 Electron `net.fetch` 继承系统代理并优化检测周期，兼容重定向响应。
- **泛微 OA 机器人身份重识别**：编辑 OA 连接时支持修改或清空机器人 UID；修改 Webhook 或安全设置后自动重置旧身份，并在下次回调时无感识别新机器人（兼容旧 `botIds`/`security` 数据与基于 mtime+size 的热重载）。

### 变更 (Changed)

- **主导航精简**：左侧导航整合为「运行总览 / 连接管理 / 群聊配置 / 缺陷巡检 / 系统设置」，移除独立的「平台机器人」「本地助手」「项目管理」页面；总览页移除连接列表与工作区/锁运维面板，桥接拓扑节点点击直接打开连接向导或跳转连接管理，并新增拓扑刷新按钮。
- **系统设置精简为四个子页**：通用设置（合并聊天平台、本地助手工具与桌面托盘偏好）、外观主题、扩展模块、关于应用；移除「网络服务」「消息策略」「数据迁移」子页。
- **连接高级策略精简**：仅保留并发上限、群回复与 Mira 调用方式配置，项目文件/独立工作区随项目管理页一并移除（保留既有配置值）。
- 移除连接操作中的独立「安全换绑助手」入口，统一由三步向导第 3 步重新选择本地助手完成。

### 修复 (Fixed)

- 同一机器人 ID 或名称匹配到多条连接时，优先命中已启用且非草稿的连接，避免旧工具停用连接干扰路由。
- 放宽跨工具停用连接的单平台实例限制与重复机器人 UID 校验，修正 UID 归属统计并增加跨工具启用保护（`BACKEND_MISMATCH`），防止工具切换后误拦新建或误路由。

---

## [1.1.1] - 2026-12-21

### 新增 (Added)

- **系统设置「关于应用」页面**：新增独立「关于应用」子页面（同时在标题栏 `⋯` 菜单补充快捷入口），展示项目 Logo、名称（鹊桥 · ChatBotLink）、当前版本、Electron 与系统运行环境信息，以及「检测新版本」、自动检测更新开关、「更新日志」与「GitHub Releases」快捷操作。
- **桌面端安装上手文档**：在 `README.md` 补充 Windows 桌面端下载安装、3 种初始化方式、AI 资产同步、托盘常驻与应用内自动更新上手指引。

### 变更 (Changed)

- **系统设置子菜单命名对齐**：将系统设置左侧 8 项子菜单统一调整为工整的 4 字名称（平台助手 / 外观主题 / 网络服务 / 消息策略 / 扩展模块 / 桌面托盘 / 数据迁移 / 关于应用），并将原桌面托盘页的版本卡片整合进「关于应用」页避免重复。

### 修复 (Fixed)

- 修复 `core/src/engine.js` 中 `waitForDrain()` 超时定时器提前 `unref()` 导致调用方等待排空时事件循环意外退出的边界问题。
- 修复干净 CI 环境下目录名断言与通道 SDK 暂存依赖测试问题，确保 Windows CI 与 Tag 发版流水线稳定通过。

---

## [1.1.0] - 2026-12-21

### 新增 (Added)

- **Windows 桌面客户端（Electron + React + TypeScript）**：
  - 完整交付桌面端 M1–M5 能力，包含总览、连接管理、平台机器人、本地助手、群聊配置、项目管理与系统设置页面。
  - 新增可视化连接向导（`ConnectionWizard`）与桥接拓扑视图（`BridgeTopology`），支持在线实测、安全换绑、断开解绑与启停控制。
  - 新增「工业精密 · 信号橙」日间陶瓷白 / 夜间炭黑双主题切换，支持无边框沉浸标题栏与圆形扩散切换动效。
  - 新增托盘常驻、开机自启动、受管核心生命周期守护、源码旧配置只读迁移、脱敏团队模板导入/导出、自动备份回退与脱敏诊断包导出。
- **缺陷巡检可视化管理（`PatrolPage`）**：
  - 新增桌面端「缺陷巡检」管理页与主进程调度管理（`patrol-manager.js`），支持在线实时生效与离线落盘兼容，可随时新建、启停、修改时间窗口及立即执行巡检任务。
- **桌面端应用内自动更新**：
  - 新增零外部依赖的 GitHub Releases 更新引擎（`desktop/main/updater.js`），支持启动静默检查、定时轮询与手动检测。
  - 检测到新版本时在桌面端右上角显示 `↑ 更新` 胶囊按钮；点击可查看版本对比与更新日志、应用内流式下载安装包、自动校验 `SHA256SUMS.txt`，并在安全排空后台服务后一键启动覆盖升级。
- **自动化 CI/CD 与 Tag 发版流水线**：
  - 新增 `.github/workflows/release.yml`：推送 `v*.*.*` 标签时自动校验版本号一致性、运行全量测试与类型检查、构建 Windows NSIS 安装包并执行脱敏验包，自动提取 `CHANGELOG.md` 对应章节创建 GitHub Release 并附带 `.exe`、`.blockmap` 与 `SHA256SUMS.txt`。
  - 新增根级统一测试入口 `scripts/run-tests.js`、Windows CI 校验（`.github/workflows/ci.yml`）与桌面端 Vitest + Testing Library 自动化 UI 测试。
- **统一配置目录架构（`config/`）**：
  - 将平铺配置重构为 `config/app.json`、`config/secrets.env`、`config/local.env`、`config/agents.json`、`config/groups.json`、`config/desktop.json`，提供只读回退兼容与 `config migrate` 一键整理工具。

### 变更 (Changed)

- **品牌升级为 ChatBotLink（鹊桥）**：全面更新桌面端标题、图标、安装包名称（`ChatBotLink-Setup-<version>-x64.exe`）与文档描述，同时保留既有本机数据目录与 `APP_USER_MODEL_ID` 以确保旧版本平滑覆盖升级。
- **通道 SDK 独立锁定**：为钉钉、飞书、企业微信、微信通道各自补齐 `package-lock.json`，并在桌面端暂存构建时使用 `npm ci --omit=dev --ignore-scripts` 与产物瘦身保证可复现交付。
- **统一无障碍弹窗组件**：收敛桌面端所有模态框至统一 `Modal` 组件，补齐键盘焦点与无障碍属性。

### 修复 (Fixed)

- 修复诊断包日志脱敏不彻底与主进程状态广播风暴问题，消除高频刷新引起的状态抖动。
- 修复连接测试日志探测、Mira 运行时参数解析与泛微 OA 消息解析的多处边界问题。
- 修复安全换绑弹窗中的工具选项过滤与助手中文名称展示问题。

### 安全 (Security)

- 新增打包脱敏验包脚本（`desktop/scripts/verify-package.js`），强制拦截个人配置、明文密钥、测试文件、私人路径以及 `app.asar` 混入多余 `node_modules`。
- 强化桌面端 IPC 来源白名单校验、微信凭据路径钳制、自定义 `authBase` 凭据防外泄与自动更新 GitHub 官方域名白名单校验。

---

## [1.0.0] - 2026-12-17

### 新增 (Added)

- 完成 **聊天平台通道（`channels/`）↔ 纯 Node.js 零依赖微内核（`core/`）↔ 本地 AI 与 Agent 生态（`ai/`）** 三层插件化架构。
- 默认内置零依赖泛微 Ecology10 OA 通道（支持多 Agent 独立路由、群/私聊识别、人员代答、气泡引用与图片/文件下载），并内置微信、钉钉、企业微信、飞书通道插件。
- 内置 OpenBot（默认）、Mira（支持持久化后台恢复与编号多选卡片映射）、Orca、OpenMausBot 四大本地 AI 运行时插件。
- 沉淀开发 / 产品 / 敏捷三角色 SOUL 与共享红线（`ai/souls/`）、跨工具静态记忆（`ai/memory/`）及原生客户端插件包（5 个 Skills + 2 个 Agents + 零依赖 `weaver-mcp.js`）。
- 集成 AgileDev 任务源（`adev`）、产品需求池工作流（`product-workflow`）、自动缺陷巡检扩展（`autofix-patrol`）、托管 Git Worktree 防冲突与自动 GC、命名仓库锁及声明式多 Agent 解耦单元测试。

---

[Unreleased]: https://github.com/anyaoqi/ChatDevAgent/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/anyaoqi/ChatDevAgent/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/anyaoqi/ChatDevAgent/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/anyaoqi/ChatDevAgent/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/anyaoqi/ChatDevAgent/releases/tag/v1.0.0
