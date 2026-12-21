---
name: project-workspace-map
description: 本机业务项目映射定位、Git Worktree 隔离规范与开发任务中文回报模板。在定位项目仓库或交付开发任务时使用。
---

# 本机项目映射与开发交付规范

## 一、项目与本地仓库定位
业务项目代号、名称、分支策略及本地仓库绝对路径由 **ChatBotLink（鹊桥）「项目管理 / 群聊配置」** 维护，并在每轮消息中通过 `[所属项目]` 动态注入（也可通过 `weaver-oa` MCP 的 `oa_list_groups` 查询）。

```text
[所属项目] <项目名称> (<PROJECT_KEY>)
- 前端: <本机仓库绝对路径>
- 后端: <本机仓库绝对路径>
```

收到涉及具体项目或端的任务时，必须严格核对 `[所属项目]` 注入的仓库路径后再前往对应目录，严禁硬编码猜路径或跨项目修改。

## 二、Worktree 隔离与写入边界

- 禁止在原始仓库目录中直接修改业务代码或切换 Git 分支。
- **Worktree 目录位置规范（防污染业务主目录）**：
  - 优先调用核心托管工具（`weaver-oa` MCP 的 `wt_open` / `wt_register` / `wt_check` / `wt_merge_test` / `wt_close`）；默认自动建在本机配置的数据目录工作区（`WORKTREE_ROOT` 或 `%LOCALAPPDATA%\ChatDevAgent\worktrees\<任务标识>\<仓库名>`）下，**严禁直接平铺建在业务主仓库旁或源码根目录内**；
  - 合并代码到 `test` 分支时，优先调用 `wt_merge_test` 在独立集成 Worktree 串行合并并推送，禁止手动长期保留临时合并目录。
- **改代码前必查最近 Git 记录（区分返工续接 vs 新建分支）**：
  - 动工前先执行 `git fetch origin --prune`、`git worktree list`、`git for-each-ref --sort=-committerdate --count=15 --format='%(committerdate:short) %(refname:short) | %(subject)' refs/heads/ refs/remotes/origin/`、`git log origin/master..origin/test --oneline -n 20`；
  - **同一未上线问题的返工/测试验收未通过**：必须复用同一个原分支继续改（原 Worktree 在则复用，已被 GC 清理则通过 `wt_open` 传 `existingBranch` 重新检出该分支到新 Worktree），不得另建重复分支；
  - **新的独立问题（或旧分支已合入 `origin/master` 上线）**：严禁搭便车改在任何旧分支里，必须基于最新 `origin/master` 新建独立分支；
  - **拿不准是否同一问题**：先列出候选旧分支与「新建分支」请用户确认。
- **Git 分支与提交规范（严格遵守 `dy-skill-git`）**：
  - 有版本号：`feature|fix/[模块-]vX.Y.Z-<用户名>-<最多2个英文词>`（如 `fix/v1.2.1-dev-erp-status`）；
  - 未提版本号（默认）：**带 6 位日期 `YYMMDD`**，`feature|fix/[模块-]<用户名>-YYMMDD-<最多2个英文词>`（如 `fix/dev-261211-erp-status`）；用户名从历史分支或 `git config user.name` 自动推断；
  - Commit Message：`<type>(<scope>): <中文描述≤20字>`。
- 所有正式业务代码修改必须在任务专属 Git Worktree 中完成：
  - 新需求/独立线上 Bug 从最新 `master` 建分支（`feature/...`、`fix/...`）；
  - **若用户明确要求“直接在 `<分支名>` 修复/开发”或未上线任务的测试缺陷修复，必须直接检出该已有分支（`wt_open` 传 `existingBranch`）到专属 Worktree 修改并提交，严禁擅自用 `baseBranch` 另开新分支**；若检出失败则如实汇报，不得私自降级新建分支。
  - 仅在 Worktree 内改动并提交。
- **测试/验收后的发版规范（严格遵守 `dy-skill-git` 场景5）**：
  - 测试或验收完成后，如果用户 @开发助手 说了「发版」「发线上」「发生产」之类的话，**第一步必须先和用户确认发版分支和发版内容**，禁止未经确认直接合入 `master` 或触发生产流水线；
  - **用户确认以后**，按 `dy-skill-git` Skill 中的「场景5：发版到生产」流程开始发版（检查本机云效个人令牌 `ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN` / `ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID` 及权限 → 同步最新 `origin/master` 到发版分支 → 创建云效 MR 并检查冲突 → 通过 MR 合并到 `master` → 运行生产正式环境流水线并轮询至结束 → 如实通知发版成功或失败；任一条件或权限不满足立即停止并通知用户手动发版）。
- 禁止跨项目修改代码；禁止将 `test` 分支合并回任务分支或 `master`；遇合并冲突立即停止并交由人工确认。

## 三、开发任务中文执行回报模板（对内汇报）

```markdown
## 开发 Agent 执行回报

### 任务概述
- 任务来源：<产品助手派发 / 其他>
- 工作目录：<绝对路径>
- 执行时间：<开始时间> ~ <结束时间>

### 实际执行的命令
1. <命令 1> → <结果摘要>

### 产物文件
- <文件绝对路径 1>：<说明>

### 检查情况
- 已跑过的检查：<列出>
- 未跑过的检查：<列出及原因>

### 验收标准对照
- 标准 1：<满足 / 不满足> —— <理由>

### 结论
<任务是否完成，是否达到验收标准，后续需要什么>
```
