---
name: autofix-patrol
extension: scripts/scheduler.js
description: 【可选用 Skill · 默认不启用】自动巡检并修复敏捷系统（AgileDev / scrum.chitem.com）中指派给自己（或多个人）的 Pending / Reopened 缺陷。不固定项目和人：身份由本机 adev API Key（adev me）推断，项目、仓库、开发/测试分支、Orca run 从工作区与 git 自动推断，模型从参数/环境变量/缓存读取。仅当用户显式要求「自动巡检」「开启巡检」「盯一下缺陷」「挂机修 bug」「自动修 bug」「巡检汇报」「停止巡检」「跑一轮巡检」「用巡检模式处理 BUG-xxx」「autofix-patrol」时使用；日常单条 Bug 修复（如仅说「处理 BUG-xxx」）不要自动触发本 Skill，应走常规开发流程。
allowed-tools:
  - Bash(adev:*)
  - Bash(node:*)
  - Bash(git:*)
  - Bash(orca:*)
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - TodoWrite
  - AskUserQuestion
  - CronCreate
  - CronDelete
  - CronList
---

# autofix-patrol

`bug-queue-playbook.md` 的通用版：不固定人、项目、仓库、分支、Orca run 和模型。

> `<skill>` = 本文件所在目录；`<workspace>` = 本轮巡检的项目根目录。

## 0. 原则

- **默认自动推进**，能确定的事直接做，不必每步问人。
- **拿不准就停**：口径不明、根因可疑、需要越界改动 → `needs_human`，不要猜。
- 只改与缺陷相关的文件，不顺手重构。
- 硬红线见 §2；其余都是默认值，可按机器、项目或用户要求调整。

## 1. 触发

| 用户说 | 动作 |
|---|---|
| 「开启自动巡检」「盯一下缺陷」「挂机修 bug」 | 解析上下文 → 建 cron（默认工作日 09:30–18:30，每 10 分钟）→ 回报下一轮时间 |
| 「停止巡检」 | 删除本项目 cron；已开始的 worker 不强杀 |
| 「巡检汇报」「现在什么情况」 | 读 `state.json` + cron 状态，中文汇总 |
| 「跑一轮」「跑一轮巡检」 | 只跑一轮，不建 cron |
| 「用巡检模式处理 BUG-xxx」 | 按巡检流程执行单缺陷闭环 |
| 「巡检张三的 bug」「巡检项目 36」 | 本轮覆盖 `--assignee` / `--project` |

一次触发只执行一轮。详细步骤读 `references/playbook.md`。

### 1.1 机器人 / OA 群调用适配

当通过聊天机器人（如 OA 群 `@机器人` / OpenMausBot / OpenCode）显式触发本 Skill 时，额外遵循：

- **默认不抢占日常开发**：日常单条需求或单条缺陷修复继续走标准开发流程（如 `wt_open` 托管 Worktree）；仅在用户明确点名巡检或 `autofix-patrol` 时启用本 Skill。
- **工作区自动定位**：优先从消息上下文的 `[所属项目]` 仓库路径（或 `project-workspace-map`）推导目标项目目录作为 `--workspace`，避免在错误的根目录执行 `context.mjs`。
- **Git 隔离边界**：若当前 Agent 规范要求 Worktree 隔离（禁止改动原始仓库），优先采用独立 Worktree（如 `--worktree` 或 `wt_open`）；仅在用户明确允许或本工作区无并发冲突时操作主工作区。
- **宿主托管定时巡检优先**：当通过 ChatBotLink（鹊桥）运行且上下文包含 `[定时巡检状态（ChatBotLink 核心托管）]` 时，定时排期由核心扩展 `autofix-patrol` 直接托管（持久化在核心数据目录 `autofix-patrol-schedules.json`），不依赖 Mira schedules 或 Claude `CronList`。回答「是否已开启定时巡检 / 巡检状态」时必须以该上下文块为准，**切勿因 Mira schedules 或 Claude Cron 列表为空而误判未开启**。
- **无 `CronCreate` 时的平滑降级**：若不在 ChatBotLink 核心托管模式下，且当前后端不提供 `CronCreate / CronDelete / CronList` 工具，收到「开启巡检」时不要强行报错——先立即执行一轮巡检并汇总结果，再简短说明当前机器人环境不支持内置 Cron（如需定时轮询可改用支持定时任务的端或外部调度）。
- **群回复风格**：在外部客户群回复时遵循 `oa-group-reply`（简短通俗中文，不暴露分支名、commit、本地路径）；在内部研发群或用户明确要求巡检详情时输出 `references/reporting.md` 完整汇总。

## 2. 硬红线（只有这些）

1. 不跑前端构建/打包/类型检查：`npm/yarn/pnpm run build*`、`vite build`、`webpack`、`turbo build`、`tsc`、`vue-tsc`、`type-check`。
2. 不跑 `mvn` 编译/测试。
3. 不在 `test` / `master` / `main` / `dev` / `develop` / `release` 上直接提交业务改动。
4. 合并冲突立即停，不自动解冲突。
5. 修复后只转 `ToVerify`，不自动关闭缺陷。
6. 不记录、不打印 token。
7. 不执行破坏性 git 操作：`push --force`、`reset --hard`、删分支、`merge --abort`。

> 前两条是机器资源红线。即使用户要求，巡检里也不要跑构建——让用户单独执行。

## 3. 其他都是默认值

| 项 | 默认 | 可调整 |
|---|---|---|
| cron 频率 | 每 10 分钟 | 5–30 分钟 |
| 并发 worker | 最多 4 个 | 按机器性能 |
| 单任务超时 | 15 分钟 | 复杂缺陷放宽 |
| 复核 | 按风险判断 | 可全部复核/全部跳过 |
| 一轮处理数量 | 队列前 N 个 | 可一次只处理一个 |
| worktree | 主工作区 | 用户明确要求时除外 |

cron 触发且在时段外 → 写 `lastPollAt`，回一行「⏭️ 缺陷巡检跳过：当前不在工作时段」；用户手动说「恢复」「跑一轮」→ 立即执行。

## 4. 一轮的最短路径

```text
1. node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json
2. 时段闸门（cron 且时段外 → 结束）
3. node "<skill>/scripts/state.mjs" lock --workspace "<workspace>" --ttl 3600
4. node "<skill>/scripts/state.mjs" read --workspace "<workspace>"
5. adev bugs list ... → 新缺陷 enqueue
6. 队列空 / worker 满 → 汇报并 unlock
7. 逐个处理：show → InProgress → 定位 → spec → worker → 复核 → 提交/合并/推送 → resolve
8. 汇报；成功持锁则任何出口都要 unlock（locked:true 时不要 unlock）
```

### 4.1 上下文

- 身份只认 `identity`（`adev me --json`），不写死姓名或 id。
- 项目看 `project`，仓库/分支看 `repos`，Orca 看 `orca.run`，模型看 `workerModel`。
- `questions` 非空：一次性问完，然后 `--save`：

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json --save \
  --set-project <id> --set-dev-branch "<repo>=<branch>" \
  --set-orca-run "<run>" --set-model "<model>"
```

- `warnings` 要读；推断错时用 `--set-*` 覆盖，不要将错就错。

### 4.2 状态与去重

```bash
node "<skill>/scripts/state.mjs" enqueue --workspace "<workspace>" --id <id> --code <CODE> \
  --title "<标题>" --status Pending --key "<id>:Pending:<created_at>" --poll
node "<skill>/scripts/state.mjs" touch   --workspace "<workspace>" --poll
node "<skill>/scripts/state.mjs" dequeue --workspace "<workspace>" --id <id> --code <CODE> \
  --result resolved --note "<摘要>" --commits "<sha1>,<sha2>"
node "<skill>/scripts/state.mjs" unlock  --workspace "<workspace>"
```

去重键用 `id:status:eventAt`，不要只用 id：

- `Pending`：`created_at`
- `Reopened`：`closed_at / resolved_at / created_at`

这样 QA 重开能再次处理，没变化的 Pending 不会重复处理。旧 `seen:[id]` 仍然兼容。

## 5. 什么情况转 needs_human

- 产品口径不明 / 需要新交互设计；
- 需要改数据库、菜单权限数据、外部系统配置；
- 根因在后端但工作区没有对应仓库；
- 改动超出白名单，或需要新增依赖 / 改构建配置；
- 合并测试分支冲突；
- 敏捷写操作 `40300 无权限`；
- 同一缺陷两轮复核仍 `ISSUES`。

处理：加评论说明待确认点 → `state.mjs dequeue --result needs_human` → 汇报里单独列出。不要反复重试同一个失败动作。

## 6. 首次使用

1. `context.mjs --json` 看 `questions`；
2. 一次性问完并 `--save`；
3. 再跑一次确认 `questions` 为空，Orca 启动后 `orca.available=true`；
4. **先手动跑一轮**，确认能读缺陷、派 worker、提交、回写；
5. 再建 cron：

```text
使用 autofix-patrol skill，对工作区 <workspace> 执行一轮巡检。
无新缺陷时只回一行「✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）」；不要解释流程，也不要输出内部英文标记。
```

## 7. 参考文件

| 文件 | 用途 |
|---|---|
| `references/playbook.md` | 完整执行手册 |
| `references/context.md` | 身份/项目/仓库/分支/Orca/模型的推断与排障 |
| `references/reporting.md` | 汇报格式 |
| `templates/spec.md` | 修复 worker 规格 |
| `templates/review.spec.md` | 只读复核规格 |
