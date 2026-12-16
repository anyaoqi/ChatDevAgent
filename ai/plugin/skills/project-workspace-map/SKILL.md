---
name: project-workspace-map
description: 本机业务项目关键词与本地仓库路径映射、Git Worktree 隔离规范与开发任务中文回报模板。在定位 MDM/OORS/CHMS 项目代码或交付开发任务时使用。
---

# 本机项目映射与开发交付规范

## 一、项目关键词映射

| 关键词 | 项目说明 |
|---|---|
| `MDM` | MDM - 主数据管理平台 |
| `OORS` | OORS - Web 管理后台 |
| `OORS-mobile` | OORS - 移动端 |
| `CHMS` | CHMS - 营销系统 |

## 二、重点项目本地目录

| 项目 / 端 | 本地绝对路径 |
|---|---|
| OORS 后台管理前端 | `D:\Project\OORS\retail-admin-ui` |
| OORS 后端 | `D:\Project\OORS\retail-cloud` |
| OORS 移动端前端 | `D:\Project\OORS\retail-admin-uniapp` |
| OORS B2B 商城 Web 端 | `D:\Project\OORS\retail-mall-web` |
| MDM 前端 | `D:\Project\MDM\dy-mdm-web` |
| MDM 后端 | `D:\Project\MDM\dy-mdm` |
| CHMS 前端 | `D:\Project\CHMS\dy-marketing-web` |

收到涉及关键词的任务时，必须核对目标端（Web 端 / 移动端 / 后端）后再前往对应目录，防止改错项目。

## 三、Worktree 隔离与写入边界

- 禁止在原始仓库目录中直接修改业务代码或切换 Git 分支。
- **Worktree 目录位置规范（防污染业务主目录）**：
  - 优先调用核心托管工具（`wt_open` / `node core/cli.js wt open`）；若手动执行 `git worktree add`，**必须统一建在 `D:\Project\.worktrees\<任务标识>\<仓库名>` 下，严禁直接平铺建在 `D:\Project\OORS\`、`D:\Project\MDM\`、`D:\Project\CHMS\` 等业务目录中**。
  - 合并代码到 `test` 分支时，优先复用 `wt_merge_test` 或 `D:\Project\.worktrees\_integrate\<仓库名>`，**不要每次新建临时 `*-test-*` 目录**；如临时创建了合并目录，推送完成后必须立即 `git worktree remove` 清理。
- **改代码前必查最近 Git 记录（区分返工续接 vs 新建分支）**：
  - 动工前先执行 `git fetch origin --prune`、`git worktree list`、`git for-each-ref --sort=-committerdate --count=15 --format='%(committerdate:short) %(refname:short) | %(subject)' refs/heads/ refs/remotes/origin/`、`git log origin/master..origin/test --oneline -n 20`；
  - **同一未上线问题的返工/测试验收未通过**：必须复用同一个原分支继续改（原 Worktree 在则复用，已被 GC 清理则重新检出该分支到新 Worktree），不得另建重复分支；
  - **新的独立问题（或旧分支已合入 `origin/master` 上线）**：严禁搭便车改在任何旧分支里，必须基于最新 `origin/master` 新建独立分支；
  - **拿不准是否同一问题**：先列出候选旧分支与「新建分支」请用户确认。
- **Git 分支与提交规范（严格遵守 `dy-skill-git`）**：
  - 有版本号：`feature|fix/[模块-]vX.Y.Z-yaoqi-<最多2个英文词>`（如 `fix/v1.2.1-yaoqi-erp-status`）；
  - 未提版本号（默认）：**带 6 位日期 `YYMMDD`**，`feature|fix/[模块-]yaoqi-YYMMDD-<最多2个英文词>`（如 `fix/yaoqi-261211-erp-status`、`fix/yaoqi-261211-erp`）；CHMS 项目加模块前缀（`video`/`kol`/`ads`/`collect`）；
  - Commit Message：`<type>(<scope>): <中文描述≤20字>`。
- 所有正式业务代码修改必须在任务专属 Git Worktree 中完成：
  - 新需求/独立线上 Bug 从最新 `master` 建分支（`feature/...`、`fix/...`）；
  - **若用户明确要求“直接在 `<分支名>` 修复/开发”或未上线任务的测试缺陷修复，必须直接检出该已有分支（`wt_open` 传 `existingBranch` / CLI 传 `--existing-branch`）到专属 Worktree 修改并提交，严禁擅自用 `baseBranch` 另开新分支**；若检出失败则如实汇报，不得私自降级新建分支。
  - 仅在 Worktree 内改动并提交。
- **测试/验收后的发版规范（严格遵守 `dy-skill-git` 场景5）**：
  - 测试或验收完成后，如果用户 @开发助手 说了「发版」「发线上」「发生产」之类的话，**第一步必须先和用户确认发版分支和发版内容**，禁止未经确认直接合入 `master` 或触发生产流水线；
  - **用户确认以后**，按 `dy-skill-git` Skill 中的「场景5：发版到生产」流程开始发版（检查本机云效个人令牌 `ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN` / `ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID` 及权限 → 同步最新 `origin/master` 到发版分支 → 创建云效 MR 并检查冲突 → 通过 MR 合并到 `master` → 运行生产正式环境流水线并轮询至结束 → 如实通知发版成功或失败；任一条件或权限不满足立即停止并通知用户手动发版）。
- 禁止跨项目修改代码；禁止将 `test` 分支合并回任务分支或 `master`；遇合并冲突立即停止并交由人工确认。

## 四、开发任务中文执行回报模板（对内汇报）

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
