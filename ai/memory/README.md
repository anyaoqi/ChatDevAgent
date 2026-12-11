# 长期记忆与静态知识沉淀（`ai/memory/`）

本目录用于存放与具体本地 AI 工具（OpenBot / Orca / OpenMausBot / Claude Code 等）无关的**静态/半静态长期知识沉淀**，与核心调度服务（`core/`）完全解耦。

## 适合放什么

- **团队与个人开发偏好**：代码风格约定、常见踩坑清单、禁止触碰的遗留模块说明。
- **业务领域术语表**：OORS / MDM / CHMS 等业务专有名词、常见单据状态流转说明。
- **高频排障经验**：已验证有效的定位套路与环境配置备注。

## 使用建议

1. 按主题以 Markdown 文件维护（如 `domain-glossary.md`、`team-conventions.md`），保持简洁、按需增删。
2. 在 OpenBot / Orca / OpenMausBot 的 Bot 记忆目录或项目指令中引用本目录文件即可生效，无需改核心代码。
3. **不要**把密钥、Token、生产密码或个人临时聊天记录写入本目录（敏感凭证统一保存在 `core/.env`）。
