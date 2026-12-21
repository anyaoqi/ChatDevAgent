# 公共 Agent 核心资产库（跨工具复用）

本目录与 `ai/plugin/skills/` 共同构成**工具无关的单一事实来源（Single Source of Truth）**，可在 **Mira / OpenMausBot / Orca / OpenBot / Claude Code / Codex / OpenCode / WorkBuddy** 等任意支持自定义 Agent/Bot 的软件中复用。

**ChatBotLink（鹊桥）**网关本身只保留通道适配、消息排队与会话路由，并通过 `core/agents.json` 中的声明式字段（`context` / `reply` / `extensions`）控制上下文注入；所有角色定位、业务流程与行为红线均沉淀在本目录与 `skills/` 中，切换底层 AI 软件时只需迁移 `SOUL` + `skills` 并更新 `core/agents.json` 的后端字段即可。

---

## 分层设计：SOUL vs Skill vs MCP

| 层级 | 目录 | 放什么 | 怎么复用 |
|---|---|---|---|
| **核心人设 + 红线** | `ai/souls/product/SOUL.md`<br>`ai/souls/developer/SOUL.md`<br>`ai/souls/agile/SOUL.md`<br>`ai/souls/shared/redlines.md` | 角色身份、职责边界、禁止 build/tsc 等全机最高红线 | 作为 Agent 的 `job` / System Prompt / `soul` 常驻生效 |
| **场景化标准 Skill** | `ai/plugin/skills/oa-group-reply/SKILL.md`<br>`ai/plugin/skills/project-workspace-map/SKILL.md`<br>`ai/plugin/skills/dy-skill-git/SKILL.md`<br>`ai/plugin/skills/product-workflow/SKILL.md`<br>`ai/plugin/skills/autofix-patrol/SKILL.md` | OA 群回复规范、本机项目目录映射、Git 工作流、产品需求池工作流、自动巡检等 | 双击 `ai/plugin/install.bat` 同步到 `~/.agents/skills/` 等目录；不支持 Skill 的工具通过 `build-prompts.js` 合并进 `*-full.md` |
| **静态知识沉淀** | `ai/memory/` | 团队约定、业务术语表、排障经验等跨工具长期知识 | 供各工具共享引用 |

---

## 各角色推荐挂载的 Skill 清单

| 角色 | 生成的 `job` / `soul` | 推荐挂载 Skills | `core/agents.json` 能力开关 |
|---|---|---|---|
| **开发助手** | `dist/developer-lite.md` | `oa-group-reply`, `project-workspace-map`, `dy-skill-git`, `autofix-patrol` | `context: { repos: true, worktree: true }` |
| **产品助手** | `dist/product-lite.md` | `oa-group-reply`, `project-workspace-map`, `product-workflow`, `adev` | `reply: { requirePublicTag: true }`, `extensions: ["product-workflow"]` |
| **敏捷助手** | `dist/agile-lite.md` | `adev`, `adev-login` | 无需额外开关（不注入代码仓库与 Worktree 提示） |

---

## 一键生成各工具可用的 Prompt

修改任意源文件后，在仓库根目录执行：

```bash
node ai/souls/build-prompts.js
```

会在 `ai/souls/dist/` 下生成 6 个即拿即用的文件：

- `ai/souls/dist/product-lite.md` / `developer-lite.md` / `agile-lite.md`：**精简版**（正文均控制在 2000 字符以内，适合 Mira 的 `job` 以及已挂载 `skills/` 的 OpenBot / Orca / OpenMausBot / Claude Code / Codex）。
- `ai/souls/dist/product-full.md` / `developer-full.md` / `agile-full.md`：**完整合并版**（自动内联对应 `skills/`，适合直接整段粘贴进**不支持 Skill** 的软件）。

---

## 同步标准 Skill 到本机全局（一次安装，多工具共享）

```powershell
# 推荐直接双击 ai\plugin\install.bat，或手动复制：
Copy-Item -Recurse -Force ai\plugin\skills\* "$env:USERPROFILE\.agents\skills\"
```

---

## 各工具迁移速查

- **Mira**：在对应助手的 `job` 中填入 `dist/*-lite.md` 去掉顶部注释后的正文，按上表配置 `skills`，并在 `core/agents.json` 设置 `agentBackend: "mira"`。
- **OpenBot / Orca / OpenMausBot**：在目标软件创建对应 Bot，将 `dist/*-lite.md`（已装 Skill）或 `dist/*-full.md`（未装 Skill）写入描述/`soul`，再更新 `core/agents.json` 的 `overrides` 即可无缝切换。
