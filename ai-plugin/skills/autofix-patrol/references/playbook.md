# 通用自动巡检与修复 Playbook

> 每次 cron 或用户触发执行**一轮**。不写死任何项目、人员、仓库、分支、Orca run 或模型。

## 0. 原则

1. **默认自动推进**：能确定的事直接做，不必每步问人。
2. **拿不准就停**：口径不明、根因可疑、需要越界改动时，标 `needs_human`，不要猜。
3. **只改与缺陷相关的文件**，不顺手重构。
4. 下面 §0.1 是硬红线，任何情况都不越过；§0.2 是默认值，可按机器、项目或用户要求调整。

### 0.1 硬红线（只有这些）

1. **不跑前端构建/打包/类型检查**：`npm/yarn/pnpm run build*`、`vite build`、`webpack`、`turbo build`、`tsc`、`vue-tsc`、`type-check`。
2. **不跑 `mvn` 编译/测试**。
3. **不在保护分支直接提交业务改动**：`test` / `master` / `main` / `dev` / `develop` / `release`。
4. **合并冲突立即停**，不自动解冲突，保留现场。
5. **修复后只转 `ToVerify`**，不自动关闭缺陷。
6. **不记录、不打印 token 或其他密钥**。
7. **不执行破坏性 git 操作**：`push --force`、`reset --hard`、删分支、`merge --abort`（冲突时保留现场）。

> 前两条是机器资源红线。用户要求在巡检里跑构建，也不要跑——让用户自己单独执行。

### 0.2 默认值（可调整）

| 项 | 默认 | 调整方式 |
|---|---|---|
| cron 频率 | 每 10 分钟 | 用户可改 5–30 分钟 |
| 并发 worker | 最多 4 个 | 按机器性能调整 |
| 单任务超时 | 15 分钟 | 复杂缺陷可放宽 |
| 是否复核 | 按风险判断（见 §4.5） | 用户可要求全部复核/全部跳过 |
| 一轮处理数量 | 队列前 N 个，N 受 worker 上限约束 | 可改为一次只处理一个 |
| worktree | 用主工作区 | 用户明确要用 worktree 时除外 |

时段闸门：cron 触发且不在时段内 → 写 `lastPollAt`，回一行「非工作时段，跳过」；用户手动说「跑一轮」「恢复」→ 立即执行，不看时段。

cron 示例（工作日，可按用户时段调整）：

```text
34,44,54 9 * * 1-5
4,14,24,34,44,54 10-17 * * 1-5
4,14,24 18 * * 1-5
```

prompt：

```text
使用 autofix-patrol skill，对工作区 <workspace> 执行一轮巡检。
无新缺陷时只回一行「巡检：无新缺陷（队列 0）」；不要解释流程。
```

## 1. 一轮流程

```text
1. context.mjs 解析上下文（questions 非空先问）
2. 时段闸门
3. state.mjs lock（上一轮未结束则跳过）
4. state.mjs read
5. 轮询敏捷系统 → 新缺陷入队
6. 队列空 / worker 满 → 汇报并 unlock 结束
7. 处理队列：读缺陷 → InProgress → 定位 → worker → 复核 → 提交/合并/推送 → 回写
8. 汇报；成功持锁则任何出口都要 unlock
```

```bash
node "<skill>/scripts/state.mjs" lock   --workspace "<workspace>" --ttl 3600
node "<skill>/scripts/state.mjs" unlock --workspace "<workspace>"
```

`locked:true` → 上一轮还没结束（或崩溃后未到 TTL），回一行「上一轮仍在进行，本轮跳过」后结束。**这种情况不是本轮持锁，绝对不要执行 unlock**，否则会释放上一轮的锁。

锁是租约锁：正常结束必须手动 unlock，崩溃时最多占用 TTL。TTL 要大于单轮最长耗时；计划并行处理多个缺陷时用 `--ttl 7200`。

## 2. 解析上下文

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json
```

- 身份只认 `identity`（来自 `adev me --json`），不写死姓名或 id。
- 项目只认 `project`，仓库/分支看 `repos`，Orca 看 `orca.run`，模型看 `workerModel`。
- `questions` 非空：一次性问完，然后 `--save` 保存（参数见 `references/context.md`）。
- `warnings` 逐条看完再继续；推断错时用 `--set-*` 覆盖，不要将错就错。

## 3. 轮询与入队

默认只查自己的：

```bash
adev bugs list --project <project.id> --assignee me --status Pending  --size 200 --json
adev bugs list --project <project.id> --assignee me --status Reopened --size 200 --json
```

用户本轮指定了别人：把 `--assignee me` 换成对应姓名，按 `assignee_id` / `assignee_name` 过滤，**不要自动 claim 或改处理人**。

筛选条件：`project_id` 匹配、状态为 `Pending` / `Reopened`、`detectKey` 不在 `seenKeys`。

```text
Pending  : <id>:Pending:<created_at>
Reopened : <id>:Reopened:<closed_at || resolved_at || created_at>
```

> 不要只用 id 去重，否则 QA 重开的缺陷不会再处理。

入队：

```bash
node "<skill>/scripts/state.mjs" enqueue --workspace "<workspace>" \
  --id <id> --code "<code>" --title "<title>" --status <status> --key "<detectKey>" --poll
```

- `skipped:true` → 已处理或已在队列；
- `updated:true` → 队列项被 QA 重开，已更新为最新打回点，按新状态处理。

没有新缺陷也要写时间戳：

```bash
node "<skill>/scripts/state.mjs" touch --workspace "<workspace>" --poll
```

**退出本轮**：队列为空、worker 已达上限、上下文有阻塞问题、或不在时段。worker 占用看 `orca orchestration worker-list --run <run> --json`，`ready/running/in_progress` 计为占用。Orca 不可用时不阻塞整轮，可降级为主 Agent 直接改（单线程），并在汇报里注明。

## 4. 处理缺陷

取出队首，记下 `id` / `code` / `status` / `key`。可以一次处理多个，但同一仓库的 git 写操作必须串行。

### 4.1 读缺陷

```bash
adev bugs show <id>
```

- 有截图必须 Read（红框就是问题现场）。
- 提取复现步骤、预期、实际、级别、版本迭代。
- 判断是否在本工作区可修：前端/移动端默认处理；后端有对应仓库且可静态验证时处理；涉及数据库、部署、外部系统或明显不属于本工作区的，转 `needs_human`。

### 4.2 认领

```bash
adev bugs transition <id> --to InProgress
```

`Pending` 与 `Reopened` 都先转 `InProgress`。

- 只处理自己的缺陷；用户要求巡检他人时，不自动改处理人。
- 缺陷已是 `InProgress` 且处理人不是本次执行者 → 跳过，不抢别人正在做的事。
- `transition` 失败：重新 `show` 看最新状态再决定，不要盲目重试。

### 4.3 定位

- Grep / Read 静态定位，确认根因和最小改动面。
- 优先 1–3 个文件；超过 5 个文件或跨多个仓库时，先判断是否超出自动修复范围。
- 转 `needs_human` 的典型情况：产品口径不明、需要改数据库/菜单权限/外部配置、后端问题但工作区没有对应仓库、需要新增依赖或改构建配置、定位失败。

```bash
adev bugs comment <id> --content "<待确认点 / 建议方案>"
node "<skill>/scripts/state.mjs" dequeue --workspace "<workspace>" \
  --id <id> --code "<code>" --result needs_human --note "<原因>"
```

### 4.4 派修复 worker

用 `templates/spec.md` 生成 `<stateDir>/specs/bug-<id>.spec.md`。spec 必须写清：

- 缺陷原文、复现步骤、预期/实际；
- 根因假设（是假设，不是结论）；
- **允许修改的文件白名单**（新增文件写目录级）；
- Reopened 的本轮打回点和不得回退项；
- 静态自检清单和 `=== AUTOFIX RESULT ===` 输出格式。

**跨仓库**：worker 绑定主仓库；需要改另一个仓库时，在 spec 里写绝对路径，或主 Agent 直接编辑另一个仓库。

**派发前对齐分支**（每个可能被改动的仓库）：

```bash
git -C <repo> branch --show-current   # 应等于 repo.devBranch
git -C <repo> status --short          # 不应有影响切换的未提交改动
```

不在开发分支上先 `checkout`；切不过去就停止转 `needs_human`。不要让 worker 在保护分支的工作区里改代码。

```bash
orca orchestration worker-start --run <run> \
  --spec-file "<stateDir>/specs/bug-<id>.spec.md" \
  --task-title "修复<code>" --worktree current --agent claude --json
```

- `workerModel` 有值时在 `--json` 前追加 `--model <model>`；为空则不加。
- 默认 `--worktree current`；用户明确要求独立 worktree 时才改这个参数。
- 用可见窗口，方便用户随时接管。
- 默认同一仓库同时只有一个写 worker；不同仓库可并行。

**等待与核对**：每 5 秒轮询 `worker-list` 看 `dispatchId` 的 `state`；完成后用 `orca orchestration check --run <run> --json` 读输出，解析结果块。超时先 `worker-stop`，重新派发一次；仍失败转 `needs_human`。

```bash
git -C <repo> status --short
git -C <repo> diff --stat
```

实际改动必须 ⊆ spec 白名单；越界文件回退或转 `needs_human`。结果为 `needs_human` / `blocked` 时不强行提交。

### 4.5 复核（按需）

**默认按风险判断，不必每个都复核。**

建议跳过：文案/语言包、单文件小改、样式展示、笔误、参数微调，且主 Agent 核对 diff 无异常。

建议复核：权限/数据范围、金额/订单/结算、门店与角色归属、框架扩展/缓存/SQL/事务/鉴权、改动 ≥ 3 个文件、跨前后端/跨仓库、Reopened 且上轮未通过。

复核方式：用 `templates/review.spec.md` 写只读规格，派**新** worker（不复用修复会话）。

```bash
orca orchestration worker-start --run <run> \
  --spec-file "<stateDir>/specs/bug-<id>.review.spec.md" \
  --task-title "复核<code>" --worktree current --agent claude --json
```

- `PASS` → 提交。
- `ISSUES` → 修完再复核一次；两次仍不通过 → `needs_human`。
- 跳过复核时，在 resolve 备注里写「简单改动，未单独复核」及依据。

### 4.6 提交、合并测试分支、推送

提交前确认（每个有改动的仓库）：

```bash
git -C <repo> branch --show-current   # 必须等于 repo.devBranch
git -C <repo> status --short
```

- 开发分支不能在保护分支列表中；
- 改动 ⊆ 本次白名单；
- 测试分支不存在 → 不提交，转 `needs_human`。

提交信息建议格式（可按团队规范调整）：

```text
<type>(<scope>): <中文 subject（≤20 字）> (<BUG编号>)

Co-Authored-By: Claude Code <noreply@anthropic.com>
```

```bash
git -C <repo> add -- <文件...>
git -C <repo> commit --only \
  -m "<type>(<scope>): <中文 subject> (<BUG编号>)" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>" \
  -- <文件...>
git -C <repo> checkout <repo.testBranch>
git -C <repo> pull --ff-only <repo.remote> <repo.testBranch>
git -C <repo> merge <repo.devBranch>
git -C <repo> push <repo.remote> <repo.testBranch>
git -C <repo> checkout <repo.devBranch>
```

- 不用 `git add .` / `git commit -a`，只提交白名单文件。
- 多仓库分别提交；一个仓库成功、另一个失败时，保留已完成仓库的现场，整单转 `needs_human`，汇报失败的是哪个仓库。
- `checkout` 失败或工作区有非本次改动：确认清楚再切，否则停止转 `needs_human`。
- `pull` / `push` 失败（无上游、网络、非快进被拒）：停止，**不 force push**，转 `needs_human`。

**冲突处理**：`merge` 非 0 或出现 `UU/AA/DD` → 立即停止，**不执行 `merge --abort`**，保留现场，记 `needs_human`，汇报冲突文件。按团队 git 流程人工处理。

### 4.7 更新敏捷与状态

```bash
adev bugs resolve <id> --notes "<改了什么、行为变化、已/未复核、未运行构建>"
adev bugs comment <id> --content "<面向测试的验证要点>"
```

- `resolve` 默认 `fixed` → `ToVerify`。
- 必须诚实写明未验证点（未构建、未类型检查、未执行 SQL 等）。
- `40300 无权限`：不重试，提示用户分配写权限，转 `needs_human`。

```bash
node "<skill>/scripts/state.mjs" dequeue --workspace "<workspace>" \
  --id <id> --code "<code>" --result resolved \
  --note "<根因 + 改动 + 复核结论 + commit>" --commits "<sha1>,<sha2>"
```

## 5. 汇报

- **有处理**：每个缺陷 4–8 行，带敏捷编码；写根因、改动文件、复核结论、提交号、敏捷状态。
- **无处理**：只回一行，如「巡检：无新缺陷（队列 0）」。
- **needs_human**：单独列出需要谁做什么，不要埋进段落。
- **部分失败**：写清失败环节和保留的现场。

详细格式见 `references/reporting.md`。

## 6. 停止 / 恢复 / 跳过

- 「停止自动巡检」：删除本项目 cron；已开始的 worker 不强杀，结束后不再派新 worker。
- 「恢复」：重建 cron；不在时段内就立即手动跑一轮。
- 「跳过某个缺陷」：

```bash
node "<skill>/scripts/state.mjs" skip --workspace "<workspace>" \
  --id <id> --key "<detectKey>" --code "<code>" --note "用户要求跳过"
```

  同时在该缺陷下加评论，避免 QA 误以为还在自动处理。

## 7. 异常

| 情况 | 处理 |
|---|---|
| `adev` 未登录 / 401 | 提示 `adev login` 或 `adev config set-token`，本轮结束 |
| 写操作 40300 | 提示分配写权限，转 `needs_human`，不重试 |
| Orca 不可用 | 提示启动 Orca；可降级为主 Agent 直接改 |
| worker 超时 / 失联 | `worker-stop` → 重试一次 → 仍失败转 `needs_human` |
| 当前分支是保护分支 | 停止提交，问开发分支并 `--save` |
| 测试分支不存在 | 不提交，转 `needs_human` |
| 合并冲突 | 停止，保留现场，转 `needs_human` |
| 工作区有无关未提交改动 | 不要提交这些文件；必要时询问用户 |
| 同一缺陷反复重开 | 每轮读最新内容，spec 覆盖新打回点，不要假设上轮已修好 |

## 8. 接入新项目 / 新同事

1. 在目标工作区跑 `context.mjs --json`，看 `questions`；
2. 回答后 `--save` 保存；
3. 再跑一次确认 `questions` 为空，`adev me`、`git`、`orca run-current` 都正常；
4. **先手动跑一轮**（不要直接建 cron），确认能读缺陷、派 worker、提交、回写；
5. 确认后再建 cron。

新同事只需登录自己的 adev API Key：`--assignee me` 自动指向他，项目/分支从各自工作区推断，不需要改 Skill。

旧 `bug-queue-playbook.md` 的 state（`seen` / `queue` / `processed`）直接兼容。接管后停掉旧 cron，避免同一缺陷被两套流程处理。
