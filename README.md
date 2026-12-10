<div align="center">

<img src="docs/logo.svg" alt="ChatDevAgent Logo" width="110" height="110" />

# ChatDevAgent

**💬 聊着天，让 AI Agent 帮你把开发闭环跑完**

*个人 AI 员工体系 · 多平台聊天桥接 · 自动化研发工作流*

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Architecture](https://img.shields.io/badge/Architecture-Microkernel%20%2B%20Plugins-121316?style=flat-square)](#%EF%B8%8F-系统架构)
[![MCP](https://img.shields.io/badge/MCP-Supported-FF5500?style=flat-square)](#%EF%B8%8F-目录结构)
[![Status](https://img.shields.io/badge/Stage-Active%20Development-059669?style=flat-square)](#%EF%B8%8F-演进路线图)

[✨ 核心特性](#-核心特性) · [🏗️ 系统架构](#️-系统架构) · [🚀 快速开始](#-快速开始) · [🔌 插件生态](#-插件生态) · [🗺️ 演进路线图](#️-演进路线图)

</div>

---

## 📖 项目简介

**ChatDevAgent** 是一套面向个人开发者与小团队的 **聊天驱动型 AI 员工与研发协作体系**。

它通过轻量级微内核消息桥接服务（`weaver`），将日常高频使用的聊天群（泛微 OA、飞书、钉钉、企业微信、微信等）与本地 AI Agent 后端及主流 AI 编程客户端（Claude Code / OpenCode / Codex / WorkBuddy）无缝打通，实现：

> **群里一句话派活 ➔ 本地桥接调度 ➔ AI Agent 自动分析/编码/验证 ➔ 结果自动回传群聊**

---

## ✨ 核心特性

- 💬 **多通道聊天接入**：内置微内核 + 插件化通道架构，已打通 **泛微 Ecology10 OA**，并规划/预置 **飞书、钉钉、企业微信、微信** 通道插件。
- 🤖 **多 AI 后端自由切换**：通过统一后端接口与 `.env` 配置，一键切换 `OpenMausBot`、`OpenBot`、`Orca` 等不同 Agent 运行时。
- 🧩 **统一 Agent 资产管理**：集中维护产品 / 研发角色的 `SOUL.md` 与共享红线，通过 `build-prompts.js` 一键编译生成精简版与完整合并版系统提示词。
- 🛠️ **AI 客户端一键插件包**：`ai-plugin/` 为 Claude Code、WorkBuddy、OpenCode、Codex 提供统一的 `skills/`、`agents/` 及零依赖 `weaver-oa-mcp.js`。
- ⚡ **本地优先、轻量零负担**：纯 Node.js 原生运行，支持 Windows 一键前台调试、后台静默常驻与一键启停。

---

## 🏗️ 系统架构

```mermaid
flowchart LR
    subgraph Chat["💬 聊天通道 (Channels)"]
        OA["泛微 Ecology10 OA"]
        IM["飞书 / 钉钉 / 企微 / 微信"]
    end

    subgraph Bridge["⚡ weaver 微内核桥接服务"]
        Core["Core 路由与会话调度"]
        Ext["Extensions 扩展"]
        Tracker["Trackers 任务系统 (adev)"]
    end

    subgraph AI["🤖 AI 员工与后端 (Agents & Backends)"]
        Backend["Agent Backends\n(OpenMausBot / OpenBot / Orca)"]
        Soul["公共 Agent 资产\n(SOUL.md + 共享红线)"]
        Plugin["AI 客户端插件包\n(Skills + MCP)"]
    end

    OA <--> Core
    IM <--> Core
    Core <--> Backend
    Core <--> Tracker
    Core --- Ext
    Soul -.编译注入.-> Backend
    Plugin -.MCP 联动.-> Core
```

---

## 🗂️ 目录结构

```text
ChatDevAgent/
├── weaver/               # ⚡ 通用消息桥接服务（微内核 + 插件体系）
│   ├── core/             #    微内核核心调度与总线
│   ├── plugins/          #    四大类可插拔模块
│   │   ├── channels/     #      💬 聊天平台（weaver-oa / feishu / dingtalk / wecom / wechat）
│   │   ├── backends/     #      🤖 AI 后端（openmausbot / openbot / orca）
│   │   ├── trackers/     #      📋 任务系统（adev）
│   │   └── extensions/   #      🧩 功能扩展
│   ├── cli.js            #    命令行管理入口
│   ├── .env.example      #    环境变量配置模板
│   └── start*.bat        #    Windows 一键启停脚本
├── ai-plugin/            # 🧰 AI 客户端一键插件包（Skills / Agents / weaver-oa-mcp.js / install.bat）
├── agents/               # 🧠 公共 Agent 核心资产（product / developer SOUL.md、共享红线、build-prompts.js）
└── docs/                 # 📚 架构蓝图、接入复盘、接口修复与后端切换文档
```

---

## 🚀 快速开始

### 1️⃣ 环境准备

- **Node.js** `>= 18.x`（支持原生 `--env-file` 参数）
- 任一可用 AI Agent 后端（如 OpenMausBot / OpenBot / Orca）

### 2️⃣ 配置环境变量

复制配置模板并按需填写通道、端口与后端参数：

```bash
cd weaver
cp .env.example .env
cp agents.example.json agents.json
```

> 💡 详细后端切换参数请参考 [docs/Agent后端切换说明.md](docs/Agent后端切换说明.md)。

### 3️⃣ 启动桥接服务

**方式一：Windows 一键脚本（推荐）**

- 🟢 双击 `weaver/start.bat`：前台启动，实时查看日志（`Ctrl+C` 或关闭窗口停止）
- 🌙 双击 `weaver/start-bg.bat`：后台静默常驻运行（日志自动写入 `weaver/logs/`）
- 🛑 双击 `weaver/stop.bat`：一键停止后台服务

**方式二：命令行启动**

```bash
cd weaver
node --env-file=.env weaver-agent-bot.js
```

### 4️⃣ 编译 Agent 提示词 & 安装客户端插件

```bash
# 一键生成 agents/dist/ 精简版与完整合并版提示词
node agents/build-prompts.js

# 安装 AI 客户端插件包（WorkBuddy / Claude Code / OpenCode / Codex）
cd ai-plugin && install.bat
```

---

## 🔌 插件生态

| 类型 | 目录 | 已内置 / 规划插件 |
|---|---|---|
| 💬 **Channels** | `weaver/plugins/channels/` | `weaver-oa`（泛微 OA）、`feishu`、`dingtalk`、`wecom`、`wechat` |
| 🤖 **Backends** | `weaver/plugins/backends/` | `openmausbot`、`openbot`、`orca` |
| 📋 **Trackers** | `weaver/plugins/trackers/` | `adev` |
| 🧩 **Extensions** | `weaver/plugins/extensions/` | `autofix-patrol`（群内开关定时巡检）及自定义中间件扩展 |

---

## 📚 核心文档

| 文档 | 说明 |
|---|---|
| [个人 AI 服务器建设方案 V1.0](docs/个人%20AI%20服务器建设方案%20V1.0.md) | 长期演进蓝图与整体架构设计 |
| [Agent 后端切换说明](docs/Agent后端切换说明.md) | 多 AI 后端配置与无缝切换指南 |
| [多平台通道插件规划](docs/多平台通道插件规划.md) | 飞书、钉钉、企微、微信等通道扩展规范 |
| [泛微 OA 群机器人接入复盘](docs/泛微OA群机器人接入复盘.md) | Ecology10 OA 接入踩坑与实战总结 |
| [泛微 OA 群机器人接口修复说明](docs/泛微OA群机器人接口修复说明.md) | 关键接口问题定位与修复记录 |

---

## 🗺️ 演进路线图

- [x] **Phase 1**：跑通 `泛微 OA 群 ➔ weaver 本地中转 ➔ Agent ➔ OA 群` 核心实用闭环
- [x] **Phase 2**：完成微内核插件化重构、多 AI 后端切换与统一 `ai-plugin/` 封装
- [ ] **Phase 3**：全面接入飞书 / 钉钉 / 企微 / 微信多平台通道
- [ ] **Phase 4**：深度联动任务系统（Trackers）与 Git Worktree 自动研发交付闭环

---

<div align="center">

Made with `>_` by **[anyaoqi](https://github.com/anyaoqi)** · **ChatDevAgent**

</div>
