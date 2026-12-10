# 修复任务：<BUG编号> <标题>

## 角色

fix worker：只修改代码，不提交、不合并、不推送、不切换分支。

## 缺陷

- 编号：<BUG编号>（id <id>）
- 级别：<P1/P2/P3/P4>
- 敏捷项目：<project.name>（id <project.id>）
- 当前状态：<Pending / Reopened>
- 版本迭代：<version_iteration_name>

### 复现步骤

<steps>

### 预期行为

<expected>

### 实际行为

<actual>

### 截图

<attachments：有则写绝对路径；worker 必须 Read；无则写「无」>

## 根因判断（假设，需你在代码中验证）

<主 Agent 的定位结论：文件、函数、可疑逻辑>

## 允许修改的文件（白名单）

> 只能改下面列出的文件。需要改别的文件时，停止并在输出中说明原因。

- `<path/to/file1>`
- `<path/to/file2>`

## 修复要求

1. <按缺陷逐条写>
2. 保持项目现有命名、目录、编码风格；不做无关重构。
3. 不新增依赖，不改构建/打包配置。
4. Reopened 缺陷：
   - 本轮打回点：<打回点>
   - 不得回退此前已修好的行为：<mustNotRegress>

## 红线

- 禁止前端构建/打包/类型检查：`npm/yarn/pnpm run build*`、`vite build`、`webpack`、`turbo build`、`tsc`、`vue-tsc`、`type-check`。
- 禁止 `mvn` 编译/测试。
- 禁止 `git add` / `git commit` / `git merge` / `git push` / `git checkout`。
- 不要新建 worktree；确需时先停下说明。
- 只改白名单文件；确需越界时停下说明，不要硬改。

## 静态自检（逐条勾选）

- [ ] 改动文件 ⊆ 白名单
- [ ] 无冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`）
- [ ] 没有引入明显语法错误（仅静态阅读，不运行构建/类型检查）
- [ ] 与缺陷的预期行为逐条对应
- [ ] 没有顺手改动无关代码
- [ ] 未新增依赖 / 未改构建配置

## 输出（必须按此格式，放在会话最后）

```text
=== AUTOFIX RESULT ===
status: ok | needs_human | blocked
changedFiles:
- path/to/file1
rootCause: <一句话根因>
fixSummary: <改了什么、行为如何变化>
unverified:
- 未运行构建/类型检查
- <其他未验证点>
=== END AUTOFIX RESULT ===
```

- `status=ok`：只在确实完成修复且自检通过时使用。
- `status=needs_human`：口径不明、需要越界改动、需要改数据库/配置。
- `status=blocked`：依赖后端字段、外部服务或其他仓库。
