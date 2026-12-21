<div align="center">

<img src="docs/assets/logo.svg" alt="ChatBotLink（鹊桥）Logo" width="110" height="110" />

# ChatBotLink · 鹊桥

**💬 连接聊天平台机器人与本地助手 Bot，在群聊中随时驱动你的本地 AI**

*多平台聊天桥接 · 任意本地助手接入 · 自动化工作流（原 ChatDevAgent）*

[![Release](https://img.shields.io/badge/Release-v1.1.0-059669?style=flat-square)](CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/Node.js-20.10%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Core](https://img.shields.io/badge/Core-Zero%20Dependencies-0284C7?style=flat-square)](#%EF%B8%8F-系统架构)
[![Architecture](https://img.shields.io/badge/Architecture-Microkernel%20%2B%20Plugins-121316?style=flat-square)](#%EF%B8%8F-系统架构)
[![MCP](https://img.shields.io/badge/MCP-Supported-FF5500?style=flat-square)](#%EF%B8%8F-目录结构)

[✨ 核心特性](#-核心特性) · [🏗️ 系统架构](#️-系统架构) · [🚀 快速开始](#-快速开始) · [🔌 插件生态](#-插件生态) · [📝 更新日志](CHANGELOG.md) · [🗺️ 演进路线图](#️-演进路线图)

</div>

---

## 📖 项目简介

**ChatBotLink（鹊桥）** 是一套面向个人开发者与小团队的 **聊天平台机器人 ↔ 本地助手 Bot 桥接体系**，可将泛微 OA、微信、钉钉、企微、飞书机器人连接到本地 OpenBot、Mira、Orca、OpenMausBot 等任意助手，覆盖研发、产品、敏捷与通用个人协作场景。

项目采用清晰的三层插件化架构（**聊天工具插件 `channels/` ↔ 核心微内核 `core/` ↔ 本地 AI 与 Agent 生态 `ai/`**），开箱即用 **泛微 Ecology10 OA + OpenBot / Mira**，并内置微信、钉钉、企业微信、飞书通道与 Orca / OpenMausBot 运行时插件，实现：

> **群里一句话派活 ➔ 本地桥接调度 ➔ AI Agent 自动分析 / 编码 / 提单 / 验证 ➔ 结果自动回传群聊**

---

## ✨ 核心特性

- 💬 **第一层 · 聊天工具插件（`channels/`）**：默认内置零依赖 **泛微 Ecology10 OA**（支持多 Agent 独立回调路由、群/私聊识别、人员代答 `delegates`、原生气泡引用 `sendGroupMsg` 与图片/文件自动下载）；已内置 **微信（iLink 扫码轮询）、钉钉（Stream）、企业微信（WebSocket）、飞书（WebSocket）** 通道插件，按需安装依赖或扫码即可启用。
- ⚡ **第二层 · 核心微内核（`core/`）**：纯 Node.js 零外部依赖内核，承载 `Agent × 群` 并发隔离队列、会话复用与按需上下文历史、声明式多 Agent 能力开关（`context` / `reply` / `extensions`）、托管 Git Worktree 防冲突与定时自动 GC、命名仓库锁、本机 MCP API（`/local/*`），以及可插拔任务源（`adev`）与扩展（`product-workflow`、`autofix-patrol`）。
- 🤖 **第三层 · 本地 AI 与 Agent 生态（`ai/`）**：内置 **4 大本地 AI 运行时插件**（`openbot` 默认、`mira` 含持久化后台任务恢复与编号多选卡片映射、`orca`、`openmausbot`）；集中管理跨工具复用的 **3 类标准角色 SOUL（开发 / 产品 / 敏捷）+ 共享红线**、静态记忆沉淀与 AI 客户端原生插件包（5 个 Skills + 2 个 Agents + 零依赖 `weaver-mcp.js`）。
- 🖥️ **Windows 桌面端（`desktop/`）**：基于 Electron + React + TypeScript 构建，提供可视化连接管理向导、桥接拓扑视图、缺陷巡检排期管理、明暗主题切换、应用内自动检查/下载更新、托管核心启停与托盘常驻、源码迁移及脱敏诊断包导出。
- 🪶 **本地优先、轻量运维**：支持 `.env` + `.env.local` 局部覆盖、配置热重载、Windows 一键前后台启停脚本、统一运维 CLI（`core/cli.js`）及统一 `npm test` 自动化测试入口。

---

## 🏗️ 系统架构

```mermaid
flowchart LR
    subgraph Chat["一、聊天工具插件 (channels/)"]
        OA["泛微 Ecology10 OA (默认)"]
        IM["微信 / 钉钉 / 企微 / 飞书 (已内置)"]
    end

    subgraph Bridge["二、项目核心微内核 (core/)"]
        Core["路由队列 / 声明式多Agent / 会话历史 / Worktree与锁 / 本地API"]
        Ext["可选扩展 (trackers/adev, product-workflow, autofix-patrol)"]
    end

    subgraph AI["三、本地 AI 与 Agent 生态 (ai/)"]
        Backend["AI 运行时插件 (ai/runners/)\nOpenBot (默认) / Mira / Orca / OpenMausBot"]
        Soul["共享 Agent 资产\n(souls: 开发/产品/敏捷 · memory · plugin: 5 Skills + MCP)"]
    end

    OA <--> Core
    IM <--> Core
    Core <--> Backend
    Core --- Ext
    Soul -.人设/Skills/MCP.-> Backend
    Soul -.MCP 调用 /local/*.-> Core
```

---

## 🗂️ 目录结构

```text
ChatBotLink/
├── channels/                    # 💬 一、聊天工具插件（默认 weaver-oa，其余均已内置按需启用）
│   ├── weaver-oa/               #    泛微 Ecology10 OA（零依赖，含 parser.test.js 单测）
│   ├── wechat/                  #    个人微信（iLink 长轮询 + 扫码登录）
│   ├── dingtalk/ feishu/ wecom/ #    钉钉 Stream / 飞书 WS / 企业微信 WS
│   └── index.js                 #    通道注册中心（支持 CHANNEL_PLUGIN_DIRS）
├── core/                        # ⚡ 二、项目核心微内核（纯 Node.js 零外部依赖）
│   ├── src/                     #    路由引擎、声明式 Agent 管理、Worktree/锁、需求池、本地 API 与 decoupling.test.js
│   ├── plugins/                 #    核心可选扩展（trackers/adev、extensions/product-workflow）
│   ├── index.js / cli.js        #    核心服务入口 & 插件 / 需求池 / 锁 / Worktree 管理 CLI
│   ├── config/                  #    统一配置目录（app.json / secrets.env / local.env / agents.json / groups.json / desktop.json，模板见 config/example/）
│   ├── data/ / logs/ / backups/ #    运行时持久化状态、日志媒体缓存与配置备份（gitignore）
│   └── start*.bat / scripts/    #    Windows 一键启停与后台守护脚本
├── ai/                          # 🤖 三、本地 AI 与 Agent 生态（与核心解耦）
│   ├── runners/                 #    AI 运行时插件：openbot（默认）/ mira（含 mira.test.js）/ orca / openmausbot
│   ├── souls/                   #    三角色人设（developer / product / agile）、共享红线、build-prompts.js 与 dist/
│   ├── memory/                  #    跨 AI 工具静态知识与团队偏好沉淀
│   └── plugin/                  #    AI 客户端原生插件包（5 Skills / 2 Agents / weaver-mcp.js / install.bat）
├── desktop/                     # 🖥️ Windows 桌面端（Electron + React + TS：连接向导 / 拓扑视图 / 明暗主题 / 诊断包）
├── scripts/run-tests.js         # 🧪 跨平台统一测试入口（npm test / test:core / test:desktop）
└── docs/                        # 📚 架构蓝图、后端切换说明、接入复盘与品牌资产（docs/assets/）
```

---

## 🚀 快速开始

### 🖥️ 方式一：Windows 桌面端安装上手（推荐）

面向日常使用与团队快速部署，无需手写配置文件，5 分钟即可跑通闭环（完整图文说明见 [同事快速开始指南](docs/同事快速开始.md)）：

1. **确认前置环境**
   - Windows 10 / 11（64 位），无需管理员权限即可用户级安装。
   - 本机已安装 **Node.js `>= 20.10`** 与 **Git**（桌面端自动复用本机环境）。
   - 已安装并登录至少一个本地 AI 客户端（如 **Mira** 或 **OpenBot**），且已创建对应助手 / Bot。

2. **下载并安装**
   - 前往 [GitHub Releases](https://github.com/anyaoqi/ChatDevAgent/releases) 下载最新安装包 `ChatBotLink-Setup-<version>-x64.exe`（可选对照同页 `SHA256SUMS.txt` 校验文件完整性）。
   - 双击安装程序完成安装（默认安装至 `%LOCALAPPDATA%\Programs\ChatBotLink`，个人配置与运行数据存放于 `%LOCALAPPDATA%\ChatDevAgent`，覆盖升级与卸载均默认保留数据）。

3. **首次初始化（三选一）**
   - **新建第一条连接**（全新用户推荐）：按 4 步连接向导完成「选平台并填写凭证（泛微 OA / 微信扫码 / 钉钉 / 飞书 / 企微）➔ 选择本地 AI 工具与具体 Bot ➔ 绑定群聊与触发白名单 ➔ 在原群 `@机器人` 实测入站与回推」。
   - **导入团队模板**（同团队新同事推荐）：导入老同事导出的脱敏 `chatbotlink-team-template.json`，自动恢复角色连接骨架与项目结构，补齐线上凭证与本地仓库路径即可启用。
   - **从旧版源码迁入**（老用户升级）：在「系统设置 → 数据与迁移」选择既有源码目录，只读预览后一键迁移至统一 `config/` 目录（不修改原源码目录）。

4. **同步 AI 资产与后台常驻**
   - 在左侧 **「本地助手」** 一键同步客户端 Skills、释放外置 MCP 入口并复制精简角色提示词。
   - 关闭主窗口默认最小化到 Windows 系统托盘常驻运行；可在 **「系统设置 → 桌面与托盘偏好」** 开启开机自启动。

5. **应用内自动更新**
   - 桌面端启动后会静默检查 GitHub Releases 新版本，发现新版本时右上角将自动显示 **`↑ 更新`** 提示按钮。
   - 点击即可查看版本变更日志、应用内下载安装包并自动进行 SHA-256 完整性校验；点击「立即安装并重启」会先安全排空后台任务并备份配置，再拉起新版安装包完成覆盖升级。
   - 也可随时在 **「系统设置 → 桌面与托盘偏好」** 或右上角 `⋯` 菜单中手动点击「检查更新」。

---

### ⌨️ 方式二：源码运行与开发者构建

适合二次开发、自定义插件或无桌面环境的纯命令行部署：

#### 1️⃣ 环境准备

- **Node.js** `>= 20.10`（内置 `fetch` 与 `node --test --test-concurrency=1`，支持原生加载配置）
- **Git**（用于托管 Worktree 隔离与分支合并）
- 任一可用 AI Agent 后端（如 OpenBot / Mira / Orca / OpenMausBot）

#### 2️⃣ 配置环境变量与映射

从 `core/config/example/` 复制配置模板到 `core/config/`，按需填写非敏感运行配置（`app.json`）、敏感凭证（`secrets.env`）、多 Agent 绑定（`agents.json`）与群项目映射（`groups.json`），支持 `local.env` 本机覆盖与配置热重载：

```bash
cd core/config
cp example/app.example.json app.json
cp example/secrets.example.env secrets.env
cp example/groups.example.json groups.json
cp example/agents.example.json agents.json
```

> 💡 如果之前已在 `core/` 或桌面端数据目录使用旧版平铺文件（`.env` / `agents.json` / `groups.json`），运行 `node core/cli.js config migrate --dry-run` 预览拆分计划，确认后执行 `node core/cli.js config migrate` 即可自动备份并迁移到 `config/`（桌面端「系统设置 → 数据与迁移」也支持一键整理）。默认通道为 `weaver-oa`，默认 AI 运行时为 `openbot`，可随时切换为 `mira` / `orca` / `openmausbot` 或在 `config/agents.json` 中按 Agent 混用，详细参数见 [docs/Agent后端切换说明.md](docs/Agent后端切换说明.md)。

#### 3️⃣ 启动服务或桌面端开发模式

**方式 A：从源码启动桌面端**

```bash
npm --prefix desktop ci
npm run build:renderer
npm --prefix desktop start
```

**方式 B：仅启动核心服务（Windows 一键脚本）**

- 🟢 双击 `core/start.bat`：前台启动，实时查看日志（`Ctrl+C` 或关闭窗口停止）
- 🌙 双击 `core/start-bg.bat`：后台静默常驻运行（日志自动写入 `core/logs/`）
- 🛑 双击 `core/stop.bat`：一键停止后台服务

**方式 C：命令行直接启动核心**

```bash
node core/index.js
```

#### 4️⃣ 编译三角色提示词 & 安装客户端插件

```bash
# 一键生成 ai/souls/dist/ 下开发 / 产品 / 敏捷 3 类角色的精简版与完整合并版提示词（共 6 份）
npm run build:prompts

# 安装 AI 客户端插件包（同步 Skills 到 ~/.agents/skills 等目录并生成本机 MCP 配置）
cd ai/plugin && install.bat
```

#### 5️⃣ 常用管理 CLI、测试与桌面端打包

```bash
# 查看插件与服务运行状态 / 安装通道依赖 / 微信扫码登录
node core/cli.js list
node core/cli.js status
node core/cli.js install <channel>
node core/cli.js login wechat

# 管理产品需求池 / 托管 Worktree 与安全清理预览
node core/cli.js req list
node core/cli.js wt check --task <id>
node core/cli.js gc [--apply]

# 运行全量单元测试（core / channels / ai / desktop）、UI 测试与桌面端类型检查
npm test
npm run test:ui
npm run typecheck

# 本地构建并脱敏校验 Windows 桌面端 NSIS 安装包（输出至 desktop/release/，含 SHA256SUMS.txt）
npm --prefix desktop ci
npm run dist:win
```

---

## 🔌 插件生态

| 层级 / 类型 | 目录 | 默认启用 / 已内置插件 |
|---|---|---|
| 💬 **一、聊天工具插件** | `channels/` | **默认 `weaver-oa`**（零依赖）；已内置 `wechat`、`dingtalk`、`wecom`、`feishu`（支持 `CHANNEL_PLUGIN_DIRS`） |
| 🤖 **三、AI 运行时插件** | `ai/runners/` | **默认 `openbot`**；已内置 `mira`、`orca`、`openmausbot`（支持 `BACKEND_PLUGIN_DIRS`） |
| 📋 **二、核心任务源插件** | `core/plugins/trackers/` | 已内置 `adev`（AgileDev 敏捷系统：查单、评论与通用任务派发） |
| 🧩 **二、核心扩展插件** | `core/plugins/extensions/` | 已内置 `product-workflow`（产品需求池 & `/reqs` 快捷指令）、`autofix-patrol`（Skill 声明扩展：定时巡检修复 Bug） |
| 🧠 **三、AI 客户端 Skills** | `ai/plugin/skills/` | `oa-group-reply`、`project-workspace-map`、`dy-skill-git`、`product-workflow`、`autofix-patrol` |

---

## 📚 核心文档

| 文档 | 说明 |
|---|---|
| [更新日志 (CHANGELOG.md)](CHANGELOG.md) | 按 Keep a Changelog 规范记录各版本新增特性、变更、修复与安全加固 |
| [同事快速开始指南](docs/同事快速开始.md) | 面向同事的 Windows 桌面版安装、模板导入、源码迁移、升级回退与诊断包说明 |
| [平台管理员接入说明](docs/平台管理员接入说明.md) | 泛微 OA、钉钉、飞书、企业微信、微信管理员配置与权限交接指南 |
| [桌面端建设方案 V2.1](docs/桌面端建设方案.md) | Electron 桌面端工程架构、M1–M5 里程碑与发布检查清单 |
| [个人 AI 服务器建设方案 V1.0](docs/个人%20AI%20服务器建设方案%20V1.0.md) | 长期演进蓝图与整体架构设计 |
| [Agent 后端切换说明](docs/Agent后端切换说明.md) | OpenBot / Mira / Orca / OpenMausBot 多后端配置与无缝切换指南 |
| [多平台通道插件规划](docs/多平台通道插件规划.md) | 泛微 OA、微信、飞书、钉钉、企微通道接口与扩展规范 |
| [泛微 OA 群机器人接入复盘](docs/泛微OA群机器人接入复盘.md) | Ecology10 OA 接入踩坑与实战总结 |
| [泛微 OA 群机器人接口修复说明](docs/泛微OA群机器人接口修复说明.md) | 关键接口问题定位与修复记录 |
| [OpenMausBot 验证记录](docs/OpenMausBot验证记录.md) | OpenMausBot 底座功能与 Windows 稳定性验证记录 |

---

## 🗺️ 演进路线图

- [x] **Phase 1**：跑通 `泛微 OA 群 ➔ core 本地中转 ➔ Agent ➔ OA 群` 核心实用闭环
- [x] **Phase 2**：完成 `channels/` ↔ `core/` ↔ `ai/` 三层插件化重构、声明式多 Agent 解耦与 `ai/plugin/` 封装
- [x] **Phase 3**：全面内置微信 / 飞书 / 钉钉 / 企微多平台通道、4 大 AI 运行时（含 Mira 恢复与卡片交互）及三角色 SOUL 体系
- [x] **Phase 4**：打通 AgileDev 任务源（`adev`）、产品需求池工作流、自动缺陷巡检与托管 Git Worktree 隔离回收闭环（**`v1.0.0` 里程碑达成**）
- [x] **Phase 5（Desktop M1–M5）**：完成 Electron Windows 桌面端、多平台长连接/扫码、安全换绑、源码迁移、脱敏团队模板、脱敏诊断包与 NSIS 安装包交付

---

<div align="center">

Made with `>_` by **[anyaoqi](https://github.com/anyaoqi)** · **ChatBotLink（鹊桥）**

</div>
