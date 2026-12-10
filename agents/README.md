# 公共 Agent 核心资产库（跨工具复用）

本目录与 `ai-plugin/skills/` 共同构成**工具无关的单一事实来源（Single Source of Truth）**，可在 **OpenMausBot / Orca / Claude Code / Codex / OpenCode / WorkBuddy** 等任意支持自定义 Agent/Bot 的软件中复用。

---

## 分层设计：SOUL vs Skill vs MCP

| 层级 | 目录 | 放什么 | 怎么复用 |
|---|---|---|---|
| **核心人设 + 红线** | `agents/product/SOUL.md`<br>`agents/developer/SOUL.md`<br>`agents/shared/redlines.md` | 角色身份、职责边界、禁止 build/tsc 等全机最高红线 | 作为 Agent 的 System Prompt / `soul` 常驻生效 |
| **场景化标准 Skill** | `ai-plugin/skills/oa-group-reply/SKILL.md`<br>`ai-plugin/skills/project-workspace-map/SKILL.md`<br>`ai-plugin/skills/dy-skill-git/SKILL.md` | OA 群回复与看图规范、本机项目目录映射、团队 Git 工作流与回报模板 | 双击 `ai-plugin/install.bat` 一键同步到 `~/.agents/skills/`、`~/.workbuddy/skills/` 等；不支持 Skill 的工具通过 `build-prompts.js` 合并进完整 Prompt |
| **MCP（后续演进）** | 暂不建设 | 需主动读写外部系统的工具（如查/建敏捷任务、主动发 OA 私聊） | 现阶段中转已自动完成收发与下图片，等接入敏捷系统时再按需抽成 MCP |

---

## 一键生成各工具可用的 Prompt

修改任意源文件后，在仓库根目录执行：

```bash
node agents/build-prompts.js
```

会在 `agents/dist/` 下生成 4 个即拿即用的文件：

- `agents/dist/product-lite.md` / `developer-lite.md`：**精简版**（仅人设 + 最高红线），适合**已加载 `skills/`** 的工具（Claude Code / Codex / OpenCode / Orca / OpenMausBot）。
- `agents/dist/product-full.md` / `developer-full.md`：**完整合并版**（自动把 `skills/` 里的规范一并内联），适合直接整段复制粘贴进**不支持 Skill** 的软件（如 WorkBuddy 或未挂 Skill 的 Bot）。

---

## 同步标准 Skill 到本机全局（一次安装，多工具共享）

如果想让 Claude Code / Codex / OpenCode / Orca / OpenMausBot 等工具自动发现这两个 Skill，在仓库根目录执行：

```powershell
# 推荐直接双击 ai-plugin\install.bat，或手动复制：
Copy-Item -Recurse -Force ai-plugin\skills\* "$env:USERPROFILE\.agents\skills\"
```

---

## 各工具接入速查

- **OpenMausBot**：将 `agents/dist/product-full.md`（或已装 Skill 时用 `product-lite.md`）写入 Bot 的 `soul`；注意 Windows 下 CLI 自动化一律使用 `--json` 解析 `ok / state / error`，不依赖退出码。
- **Orca / WorkBuddy**：在对应 Agent / Bot 的系统提示词里直接粘贴 `agents/dist/product-full.md` 或 `developer-full.md`。
- **Claude Code / Codex / OpenCode**：把 `skills/` 复制到 `~/.agents/skills/` 后，将 `agents/dist/*-lite.md` 放入对应项目或会话的系统提示词即可。
