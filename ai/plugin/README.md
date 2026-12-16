# AI Native OA 工具插件包（WorkBuddy / Claude Code / OpenCode / Codex）

这是一个**零外部依赖、零 OA 密钥配置**的插件包，包含：
- **Skills**：`oa-group-reply`（OA 群回复与看图规范）、`project-workspace-map`（项目目录映射与开发交付规范）、`dy-skill-git`（团队 Git 工作流规范）、`product-workflow`（产品需求池、验收标准与敏捷系统通用任务派发）、`autofix-patrol`（可选用 · 敏捷系统自动巡检修复 Bug，仅显式点名巡检时触发）
- **Agents**：`oa-product`（产品助手，禁写代码）、`oa-developer`（开发助手，Worktree 隔离）
- **MCP**：`weaver-oa`（直连本机 `weaver` 服务，提供查群列表、查群历史、下载群图片、发群消息 4 个工具）

---

## 前提条件（只需配一次）

先在本机启动 **`core`** 核心常驻服务（双击 `core/start.bat` 或 `core/start-bg.bat`，默认监听 `http://127.0.0.1:17173`）。所有平台密钥仅保存在 `core/.env` 中，本插件包不需要再填任何凭证。

> 如需启用可选的敏捷自动巡检 Skill（`autofix-patrol`），首次使用前还需在本机终端完成 `adev` 身份配置（二选一）：`adev login` 或 `adev config set-token <你的API_KEY>`（可用 `adev me --json` 验证）。

---

## 安装方式

### 方式一：Windows 一键同步脚本（最省事，推荐给 WorkBuddy / OpenCode / Codex 同事）

直接双击本目录下的 **`install.bat`**，脚本会自动完成：
1. 将本包内的全部 Skill（`oa-group-reply`、`project-workspace-map`、`dy-skill-git`、`autofix-patrol`）同步到本机已安装的 `~/.workbuddy/skills/`、`~/.codebuddy/skills/` 以及通用 `~/.agents/skills/`；
2. 在本目录生成带当前电脑绝对路径的 `mcp-config.generated.json`；
3. 在 WorkBuddy 桌面端打开 **「连接器 → 自定义连接器 → 配置 MCP」**，粘贴生成的 JSON 即可立即使用 `oa_list_groups`、`oa_get_group_history`、`oa_download_image`、`oa_send_group_message`。

### 方式二：作为原生插件目录直接加载（WorkBuddy / Claude Code）

本目录同时包含 `.codebuddy-plugin/plugin.json` 和 `.claude-plugin/plugin.json`，可直接作为本地插件目录安装到 WorkBuddy 或 Claude Code 中。

---

## 常用对话示例（装好后直接这样说）

- 「帮我看一下 OA 群里最近聊了什么」→ 自动调用 `oa_list_groups` + `oa_get_group_history`
- 「把刚才群里客户发的截图打开看看是什么问题」→ 读取历史里的本地图片路径直接看图
- 「帮我把处理结果按规范回复到那个 OA 群」→ 按 `oa-group-reply` 规范生成通俗简短回复并调用 `oa_send_group_message`
- 「跑一轮巡检」/「巡检汇报」/「巡检 OORS 的 bug」→ 按需激活可选 Skill `autofix-patrol` 执行一轮敏捷缺陷巡检或汇总进展
