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
- 所有正式业务代码修改必须在任务专属 Git Worktree 中完成：
  - 新需求/独立线上 Bug 从最新 `master` 建分支（`feature/...`、`fix/...`）；
  - **若用户明确要求“直接在 `<分支名>` 修复/开发”或未上线任务的测试缺陷修复，必须直接检出该已有分支（`wt_open` 传 `existingBranch` / CLI 传 `--existing-branch`）到专属 Worktree 修改并提交，严禁擅自用 `baseBranch` 另开新分支**；若检出失败则如实汇报，不得私自降级新建分支。
  - 仅在 Worktree 内改动并提交。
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
