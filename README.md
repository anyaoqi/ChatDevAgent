<div align="center">

<img src="docs/assets/logo.svg" alt="ChatDevAgent Logo" width="110" height="110" />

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

它通过清晰的三层插件化架构（**聊天工具插件 `channels/` ↔ 核心微内核 `core/` ↔ 本地 AI 与 Agent 生态 `ai/`**），默认开箱支持 **泛微 OA + OpenBot**，并可按需安装启用钉钉、飞书、企微、微信及 Orca / OpenMausBot 等插件，实现：

> **群里一句话派活 ➔ 本地桥接调度 ➔ AI Agent 自动分析/编码/验证 ➔ 结果自动回传群聊**

---

## ✨ 核心特性

- 💬 **第一层 · 聊天工具插件（`channels/`）**：默认内置零依赖 **泛微 Ecology10 OA**，按需安装启用 **飞书、钉钉、企业微信、微信** 通道插件。
- ⚡ **第二层 · 核心微内核（`core/`）**：纯 Node.js 零外部依赖内核，承载路由队列、多群并发隔离、会话与历史、托管 Git Worktree 防冲突、仓库锁、本地 API 及任务/巡检扩展。
- 🤖 **第三层 · 本地 AI 与 Agent 生态（`ai/`）**：默认启用 **OpenBot** 运行时插件，可自由切换 **Orca / OpenMausBot**；同层集中管理跨 AI 工具共享的 **SOUL 人设、Skills、MCP 桥接与静态记忆沉淀**。
- 🪶 **本地优先、轻量零负担**：支持 Windows 一键前台调试、后台静默常驻与一键启停。

---

## 🏗️ 系统架构

```mermaid
flowchart LR
    subgraph Chat["一、聊天工具插件 (channels/)"]
        OA["泛微 Ecology10 OA (默认)"]
        IM["飞书 / 钉钉 / 企微 / 微信 (可选)"]
    end

    subgraph Bridge["二、项目核心微内核 (core/)"]
        Core["路由队列 / 会话历史 / Worktree与锁 / 本地API"]
        Ext["可选扩展 (trackers/adev, extensions)"]
    end

    subgraph AI["三、本地 AI 与 Agent 生态 (ai/)"]
        Backend["AI 运行时插件 (ai/runners/)\nOpenBot (默认) / Orca / OpenMausBot"]
        Soul["共享 Agent 资产\n(souls / memory / plugin: Skills + MCP)"]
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
ChatDevAgent/
├── channels/                # 💬 一、聊天工具插件（默认 weaver-oa，其余按需安装启用）
│   ├── weaver-oa/           #    泛微 Ecology10 OA（默认，零依赖）
│   ├── dingtalk/ feishu/ wecom/ wechat/
│   └── index.js             #    通道注册中心（支持 CHANNEL_PLUGIN_DIRS）
├── core/                    # ⚡ 二、项目核心微内核（底层核心能力）
│   ├── src/                 #    路由引擎、并发队列、会话历史、Worktree/锁、本地API
│   ├── plugins/             #    核心可选扩展（trackers/adev、extensions）
│   ├── index.js / cli.js    #    核心服务入口 & 管理/Worktree CLI
│   ├── .env.example / groups.example.json / agents.example.json
│   ├── data/ / logs/        #    运行时持久化状态 & 日志媒体缓存（gitignore）
│   └── start*.bat / scripts/#    Windows 一键启停与运维脚本
├── ai/                      # 🤖 三、本地 AI 与 Agent 生态（与核心解耦）
│   ├── runners/             #    AI 运行时插件：openbot（默认）/ orca / openmausbot
│   ├── souls/               #    角色人设（SOUL.md）、共享红线与 build-prompts.js
│   ├── memory/              #    跨 AI 工具静态知识与团队偏好沉淀
│   └── plugin/              #    AI 客户端原生插件包（Skills / Agents / weaver-mcp.js / install.bat）
└── docs/                    # 📚 架构蓝图、接入复盘与品牌资产（docs/assets/）
```

---

## 🚀 快速开始

### 1️⃣ 环境准备

- **Node.js** `>= 18.x`（支持原生 `--env-file` 参数）
- 任一可用 AI Agent 后端（如 OpenMausBot / OpenBot / Orca）

### 2️⃣ 配置环境变量

复制配置模板并按需填写通道、端口与后端参数：

```bash
cd core
cp .env.example .env
cp groups.example.json groups.json
cp agents.example.json agents.json
```

> 💡 默认通道为 `weaver-oa`，默认 AI 运行时为 `openbot`，详细切换参数见 [docs/Agent后端切换说明.md](docs/Agent后端切换说明.md)。

### 3️⃣ 启动核心服务

**方式一：Windows 一键脚本（推荐）**

- 🟢 双击 `core/start.bat`：前台启动，实时查看日志（`Ctrl+C` 或关闭窗口停止）
- 🌙 双击 `core/start-bg.bat`：后台静默常驻运行（日志自动写入 `core/logs/`）
- 🛑 双击 `core/stop.bat`：一键停止后台服务

**方式二：命令行启动**

```bash
node core/index.js
```

### 4️⃣ 编译 Agent 提示词 & 安装客户端插件

```bash
# 一键生成 ai/souls/dist/ 精简版与完整合并版提示词
node ai/souls/build-prompts.js

# 安装 AI 客户端插件包（OpenBot / WorkBuddy / Claude Code / OpenCode / Codex）
cd ai/plugin && install.bat
```

---

## 🔌 插件生态

| 层级 / 类型 | 目录 | 默认启用 / 可选插件 |
|---|---|---|
| 💬 **一、聊天工具插件** | `channels/` | **默认 `weaver-oa`**；可选 `feishu`、`dingtalk`、`wecom`、`wechat` |
| 🤖 **三、AI 运行时插件** | `ai/runners/` | **默认 `openbot`**；可选 `orca`、`openmausbot`（支持 `BACKEND_PLUGIN_DIRS`） |
| 📋 **二、核心任务源插件** | `core/plugins/trackers/` | 可选 `adev`（AgileDev 敏捷系统） |
| 🧩 **二、核心扩展插件** | `core/plugins/extensions/` | 可选 `autofix-patrol`（Skill 声明扩展）及自定义中间件 |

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
