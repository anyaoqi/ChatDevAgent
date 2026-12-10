# OpenMausBot 本地多 Agent 调用 · 验证记录

验证日期：2026-12-08
验证环境：Windows 10.0.26300 / Node v25.0.0 / OpenMausBot 0.1.198（桌面版 + `openmausbot` CLI 0.1.198）
模型网关：本机 magpie `http://127.0.0.1:3425/v1`（同时支持 OpenAI Responses 与 Anthropic Messages）
验证目录：`D:\Project\ai-native-dev\openmausbot-verify\`

---

## 一、结论一览

| 阶段 0 条目 | 结论 | 证据 |
|---|---|---|
| 程序调用指定 Bot、获取结果、运行事件 | ✅ 通过 | 本文 §3、§4 |
| 产品 / 开发 Agent 独立身份、记忆、协作 | ✅ 通过 | 本文 §3 |
| 开发工具接入（Claude Code、Codex） | ✅ 通过 | 本文 §2、§3 |
| 任务动态工作目录、独立 Git Worktree | ✅ 通过 | 本文 §6 |
| 许可范围核对 | ✅ 通过（不涉及企业特性） | 本文 §7 |
| Windows 无界面后台运行与长期稳定性 | ⚠️ 部分：CLI 无界面可用、服务常驻；未做长时间稳定性观测 | 本文 §8 |
| 人工停止 / 暂停 / 幂等 / 事件流 | ✅ 通过 | 本文 §4、§5 |

---

## 二、环境与配置实测

| 项 | 实测值 |
|---|---|
| 服务 | `http://127.0.0.1:8799`，`/api/health` 返回 200，`box: off` |
| `doctor` | ready；13 个引擎 available，含 `claude`、`codex`；Bots' browser installed |
| CLI 登录 | `openmausbot login` → App 内点 Allow，`full control, until 2027-01-07` |
| 产品助手 | 引擎 `claude`（Claude Code 2.1.337），模型 `claude/group/free-never-stuck[1m]` |
| 开发助手 | 引擎 `codex`，模型 `codex/magpie::group/free-never-stuck` |
| 团队 | team.yaml 建的是「AI 员工验证」；用户在 App 中改名为 **IT开发部**（勿重复 `team apply`，否则会新建团队） |
| 房间 | 「开发助手 & 产品助手」`7aa00c00-ffce-426c-934a-de9c52ed4096`；活动任务 `efa8fb9e-5807-465c-bfd2-992a7d815355` |

### 模型选择的机制（重要）

- `claude` 引擎的模型表 = Claude Code 内置模型 + `~/.claude/settings.json` 的 `model` 字段（**不读** `modelPicker.options`）。
- 引擎模型表是**启动期缓存**：`~/.openmausbot/providers/engine-models/claude.json`，`STARTUP_MODEL_CACHE_FRESH_MS = 6 小时`，且仅当 `settings.json` 的 mtime 比 `checkedAt` 新时才在**下次启动**重新探测。
- 实测：改 `settings.json` 后必须**重启 App**，`group/free-never-stuck[1m]` 才出现在 `openmausbot models` 里。
- `codex` 引擎直接暴露 `magpie::group/free-never-stuck`（来自 `~/.codex/config.toml` 的 `[model_providers.magpie]`）。

---

## 三、多 Agent 调用（私聊链路）

命令：

```
openmausbot team apply team.yaml --dry-run     # Plan: 3 to create
openmausbot team apply team.yaml               # Applied: 3 created, 0 changed, 0 deleted
openmausbot run "产品助手" --message-file job1-prompt.md --timeout 12m --export out/job1
openmausbot wait --thread 663bb015-… --since 1796702541664
```

实测结果：

| 项 | 结果 |
|---|---|
| 首次 `run` | 12 分钟超时，**EXIT=4**，工作继续（符合文档：超时默认 `leave`） |
| `wait --since` 接力 | `state: completed`，`counts.completed=2, failed=0`，**EXIT=0** |
| 派活结构 | root（产品助手，depth 0）→ `coordinate_bots` → 子任务（开发助手，depth 1，独立 thread `7b653e72-4ff9-4c98-aa69-c295d8f028ca`）→ 子任务完成后 root resume 汇总 |
| 产物 | `dev\verify-report.md`：`2026-12-08 12:14:15` / `v25.0.0` / `bcc99b03`，与本机 `node -v` 一致 |
| 导出 | `out\job1-final\`：`job.json`（`state: completed`）、2 份 transcripts |
| 总耗时 | 约 12 分钟 |

> 注：`out\job1\` 是超时时刻的快照（`state: running`），最终态以 `out\job1-final\` 为准。

---

## 四、房间链路与事件流

### 房间（群组）里的多 Agent

```
openmausbot run --channel 7aa00c00-… --task efa8fb9e-… --message-file job2-room-prompt.md --timeout 12m
```

| 项 | 结果 |
|---|---|
| 结束状态 | `state: completed`，`counts.completed=4, failed=0`，**EXIT=0** |
| 与私聊的差异 | 导出 `out\job2-room\job.json` 中**所有节点 `threadId` 均为 `efa8fb9e-…`**：房间内队友工作不另开 thread |
| 产物 | `dev\room-verify.md`：`2026-12-08 12:33:18` / `v25.0.0` / `5d86529a` |

### 事件流

```
openmausbot events --job ac5876c8-… --until-settled > omb-events2.jsonl
```

| 项 | 结果 |
|---|---|
| 首行 | `{"kind":"hello","cursor":"ad7b5190:4991","resumed":false}` |
| 事件种类 | `hello`×1、`message`×9、`message.patch`×3 |
| 结束 | `--until-settled` 正常结束 |

### 幂等（`send --send-id`）

同一 `--send-id verify-idem-0001` 连发两次：

| 次 | taskId | messageId | at |
|---|---|---|---|
| 1 | `0a73731d-…` | `ae4665f6-…` | 1796708292324 |
| 2 | `0a73731d-…` | `ae4665f6-…` | 1796708292324 |

会话内只有 1 条用户消息，Bot 回复 `OK`。**幂等成立**。
约束：`send_id` 必须 16–80 位字母数字/`-`/`_`（短 ID 直接 exit 2）。

---

## 五、人工停止与暂停

### `interrupt --tree`

任务：开发助手循环 40 次、每次写一行时间并 `Start-Sleep -Seconds 5`。

| 时刻 | 观测 |
|---|---|
| 中断前 | `dev\loop.log` 已有 11 行，`status` 显示开发助手 `working` |
| 执行 `interrupt --channel … --task … --tree` | `success: true`，`teammates: []`（房间内无独立队友 thread，故 `--tree` 无额外对象） |
| 30 秒后 | `loop.log` **仍为 11 行**（确实停了），`status` 全部 `idle` |
| `wait --since` | `state: failed`，原因 `开发助手's work ended because it was stopped: Stopped by user`，`cancelled=1` |

### `bots pause / resume`

| 操作 | 结果 |
|---|---|
| `bots pause "开发助手"` | `paused: true`；`status` 显示 `paused` |
| 暂停期间 `send` | 被拒：`开发助手 已暂停，不接受新工作`，**exit 6** |
| `bots resume "开发助手"` | `paused: false` |
| 恢复后 `send` | `success: true`，新 taskId `4b0e1465-…` |

---

## 六、Git Worktree 隔离（阶段 0 第 5 项）

测试仓库：`openmausbot-verify\gitrepo`（`git init`，master，单文件 `README.md` = `original line`）。

任务要求：从 master 建 `verify/wt-01` → `git worktree add` 到 `…\wt-01` → 只在 worktree 内改 README 并提交 → 回报原仓库是否被改动。

**独立复核（我本机直接执行 git，不采信 Bot 自述）**：

| 检查 | 结果 |
|---|---|
| `git worktree list` | `gitrepo 2f9d98d [master]` / `wt-01 248562d [verify/wt-01]` |
| worktree 提交 | `248562d Add worktree change`（在 `init` 之上） |
| worktree README | `original line` + `worktree change` |
| 原仓库 README | `original line`（**未改动**） |
| 原仓库 `status --porcelain` | 空（干净） |
| 原仓库当前分支 | `master`（**未切换**） |
| Bot 结束状态 | `state: completed`，**EXIT=0** |

**结论：Worktree 隔离在真实 git 仓库上有效。**

---

## 七、许可范围（LICENSING.md）

| 项 | 内容 |
|---|---|
| 核心 | Apache License 2.0 |
| 例外 | `enterprise/` 目录为 source-available：可读、可构建、可在开发/测试环境自由运行；**生产环境运行其特性需组织授权密钥**；代第三方托管或白标需伙伴协议 |
| 企业特性清单 | `whitelabel`、`sso`、`admin`、`budgets`、`billing` |
| 商标 | OpenMausBot / MausBot 名称与吉祥物为 Supamaus Software Private Limited 商标；基于它做产品需自有名称 |
| 本机安装包 | `resources/server/enterprise/` **确实随包分发**（含 `LICENSE` 与 `server/index.js`） |
| 我们的用法 | 本地单机、Bot、房间、CLI、Worktree——**不涉及上述任一企业特性** |

未核实项：本次 `/api/health` 响应中没有 `edition` 字段，无法从接口确认当前运行的是 OSS 还是企业版构建。

---

## 八、风险与待办（必须带入方案）

| # | 发现 | 影响 | 处置建议 |
|---|---|---|---|
| 1 | **cwd 不是隔离边界**：开发助手被要求只写自己目录，却额外在产品助手目录写了一份副本 | 方案 §16「限制 Agent 文件访问范围」不能靠 `cwd` | Adapter 层加写入白名单；或用沙箱/容器；或把 worktree 之外目录设为只读 |
| 2 | **房间内所有回合共用一个 thread**：开发助手在房间内出现「上下文已用 100%：已压缩」，后续多次 `[compaction]` | 房间模式上下文增长快、记忆易丢 | 正式链路优先用「私聊派活」（队友有独立 work thread）；房间只做协调 |
| 3 | **claude 引擎模型表依赖 `settings.json.model` + 启动期缓存** | 改模型必须重启 App；`modelPicker` 里的模型 OMB 看不到 | Adapter 层记录「模型 ↔ 配置」映射，重启前后校验 |
| 4 | **CLI 在 Windows 退出时崩溃**：`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`；本次出现 **exit code = -1073740791**（而非文档约定的 0/1/2/…） | 脚本不能依赖退出码 | 自动化一律用 `--json` 解析 `ok` / `state` / `error`，退出码仅作参考 |
| 5 | **单任务耗时偏长**：worktree 任务约 35 分钟才收尾（含多次压缩） | 巡检/超时策略要留足余量 | `run --timeout` 按 30m 起步，并用 `wait --since` 接力而不是重跑 |
| 6 | **暂停语义是硬拒绝**：暂停期间 `send` 直接 exit 6，消息不入队 | 「电脑离线时消息留存、上线后补发」必须由我们自己的队列实现 | Adapter 层做消息持久化与补发，不依赖底座 |
| 7 | 团队名已在 App 内被改名（team.yaml 里是「AI 员工验证」，实际为「IT开发部」） | 再次 `team apply` 会新建团队而非更新 | 用 `team export` 导出当前状态再改，或改用 `was:` 字段 |
| 8 | 未验证：长时间后台稳定性、开机自启、`openmausbot serve` 独立无界面服务模式 | 阶段 0 第 3 项只完成一半 | 单独排一轮 24h 观测 |

---

## 九、复现命令清单

```powershell
openmausbot doctor
openmausbot models --json
openmausbot team apply D:\Project\ai-native-dev\openmausbot-verify\team.yaml --dry-run
openmausbot run "产品助手" --message-file job1-prompt.md --timeout 12m --export out\job1
openmausbot wait --thread <ID> --since <MS> --timeout 12m
openmausbot run --channel 7aa00c00-… --task efa8fb9e-… --message-file job2-room-prompt.md --timeout 12m
openmausbot events --job <ID> --until-settled
openmausbot send "开发助手" "…" --task new --send-id <16-80位>
openmausbot interrupt --channel <ID> --task <ID> --tree --json
openmausbot bots pause "开发助手" --json ; openmausbot bots resume "开发助手" --json
openmausbot export --thread <ID> --out <新目录>
```

## 十、OA 群 → 产品助手 真实链路（2026-12-08 追加）

### 形态决定

采用**推荐方案**：OA 群 → 自研转发服务 → **产品助手私聊派活**（队友有独立 work thread，不共用房间上下文）。

### 服务

| 项 | 值 |
|---|---|
| 文件 | `泛微OA群机器人接入测试\weaver-agent-bot.js`（新建，未改动原 `weaver-ai-bot.js`） |
| 端口 | **17173**（已从旧 LLM 直答服务切换过来；旧服务 PID 34468 已停止） |
| 进程 | PID 38580，回推开启（`PUSH_ENABLED=1`） |
| 流程 | OA 回调 → secret 校验 → 去重 → 过滤机器人自身消息 → 立即 200 应答 → 异步 `openmausbot run <产品助手ID> --message-file … --json` → 取 `reply.text` → 清洗 Markdown → 签名回推 |
| 队列 | 串行，单任务超时 15 分钟，队列上限 5 |
| 日志 | `%LOCALAPPDATA%\Temp\weaver-callback\agent-requests.jsonl` / `agent-replies.jsonl` |

### 实测（真实回推到群 `1783932761900000001`）

| 指标 | 结果 |
|---|---|
| 回调应答 | `200 {"code":0,"msg":"ok"}`（约 1 秒内） |
| Agent 状态 | `state: completed`，`taskId: 529b04c9-9bf2-4080-96e1-c4ed0f2f726d` |
| 端到端耗时 | **16.5 秒**（旧 LLM 直答约 2.5–3.2 秒） |
| 回推 | `pushed: true`，`pushError: null` |
| 回推内容 | 「产品助手已接入泛微 OA 群，并且本次回复来自 OpenMausBot 本地多 Agent 底座。」 |
| 死循环防护 | OA 把机器人自己回推的消息又推回回调，服务日志出现 `[忽略] 机器人自己的消息`，**未产生二次回复** |
| 无 secret 访问 | 401 |
| 改参后回归 | 临时实例（17175，`PUSH_ENABLED=0`）跑通一次 `DRYRUN-OK`，确认参数加引号后的新代码路径可用，随后关闭 |

### 与旧服务的差异

| 项 | 旧 `weaver-ai-bot.js` | 新 `weaver-agent-bot.js` |
|---|---|---|
| 回答来源 | 直接调 magpie `auto/deepseek-v4.1-flash-free` | 产品助手（Claude Code 引擎 + magpie `group/free-never-stuck`），可派活给开发助手 |
| 耗时 | 约 2.5–3.2 秒 | 约 16 秒（单轮），派活任务会更久 |
| 能力 | 纯问答 | 需求澄清、任务拆解、可派活、可用工具与 Skill |
| 回滚 | — | `node weaver-ai-bot.js`（默认 17173）即可恢复旧行为 |

### 新增风险

| # | 发现 | 处置 |
|---|---|---|
| 9 | 转发服务依赖本机 `openmausbot` CLI 已登录（`full control, until 2027-01-07`）；登录过期或 App 未运行会导致 Agent 调用失败 | 服务已把失败写进 `agent-replies.jsonl`（`agentError`）且**不向客户群回推错误**；需要监控该字段 |
| 10 | Agent 单轮 16 秒、派活任务可达数十分钟，远慢于旧服务 | 群内体验会变慢；必要时先做「已收到，正在处理」的即时回执 |
| 11 | 机器人自身消息仍会触发 OA 回调（靠 `ROBOT_UID` 过滤） | 若 OA 侧再勾选「群聊消息事件」会放大回调量；保持只订阅「群组中@机器人事件」 |
| 12 | 服务为前台进程，机器重启后不会自动拉起 | 需要做成开机自启（计划任务），并配日志轮转 |
| 13 | 会话复用后，单个群的上下文会持续累积，长期运行必然触发压缩（房间模式已实测触发过 100% 压缩） | 已加 6 小时空闲换新 + 关键词换新 + **上下文 token 超限自动换新**（见下） |
| 14 | 回调体没有消息唯一 ID（`dbgRequestId` 每次不同、`回复消息ID` 恒为 0），去重只能靠「群+人+内容+时间窗」 | 窗口由 30 秒收紧到 **2 秒**（OA 重复推送实测 7~12ms）；代价是 2 秒内人工连发相同内容仍会被判重 |

### 去重误伤修复（2026-12-08 追加）

现象：OA 群连发两条一模一样的话，第二条被吃掉。

根因：`DEDUPE_WINDOW_MS` 原为 30000ms，而判重键是 `scid|触发人|触发内容`——人工重发与 OA 双发在键上无法区分。

改法：窗口改为 2000ms，并让日志带上间隔毫秒数。

实测（临时实例 17176，`PUSH_ENABLED=0`）：

| 场景 | 结果 |
|---|---|
| 同内容间隔 10ms 双发（模拟 OA 双推） | 第 1 条处理，第 2 条 `[去重] 跳过重复推送（间隔 69ms）` |
| 同内容间隔 5 秒发两次（模拟人工重发） | **两条都处理**，且落在同一会话（`沿用 2270e126-…`） |

### 只响应 @ 消息（2026-12-08 追加）

现象：在 OA 后台取消订阅「群聊消息事件」后，机器人仍对群里任意消息都回复。

实测根因：OA 依然把普通群消息推到回调。真实日志里非 @ 消息（`触发内容`=「你好」「你收到我的消息了吗」）的 `@人员列表` 为空、`消息内容.dt[0].txt` 里没有 `aus` 提及数组；原实现没有 @ 判断，条条都回。

判 @ 规则（任一命中即算 @，取自 12-07 真实 @ 回调样本）：

| 特征 | 字段 |
|---|---|
| 1 | `消息内容.dt[0].txt.aus[]` 中存在 `fd === '@'` 且 `id === ROBOT_UID` |
| 2 | `触发内容` 含 `:@<ROBOT_UID>;` |
| 3 | `@人员列表` 含 `ROBOT_UID`，或 `触发内容` 含 `@<robotName>` |

开关：`REQUIRE_MENTION`（默认 `1`；设 `0` 恢复「全部响应」）。命中前先做机器人自身消息过滤。

实测（临时实例 17178，`PUSH_ENABLED=0`，直接复用真实日志里的两种 payload）：

| payload | 结果 |
|---|---|
| 非 @ 的「你好」 | `[忽略] 未 @ 机器人: 你好`，**未调用 Agent** |
| 带 `aus` 的 @ 消息 | `[收到] … 问题="只回复 M1，不要做其他事"`，正常处理 |

### 上下文用量自动换新 + 即时回执（2026-12-08 追加）

| 能力 | 实现 |
|---|---|
| 用量换新 | 每次回答后从 `run --json` 的 `target.tasks[].usage.context.tokens` 读当前会话上下文 token；≥ `SESSION_MAX_CONTEXT_TOKENS`（默认 120000）则清掉映射，**下一条**起换新会话（当前这条已答完，不打断） |
| 即时回执 | Agent 超过 `RECEIPT_DELAY_MS`（默认 20000）还没回完，先往群里发 `RECEIPT_TEXT`；回答回来即取消计时。回执与回答的回推串行化（`pushSerial`），避免并发取 token / 签名互相干扰 |
| 日志字段 | `agent-replies.jsonl` 新增 `contextTokens`、`receiptSent`、`receiptError` |

实测（临时实例 17177，`PUSH_ENABLED=0`）：

| 场景 | 结果 |
|---|---|
| 阈值设 1 token、回执延迟 1 秒 | 两条消息均 `[回执] 已收到…`、`receiptSent: true`；`contextTokens` 读到 21998 / 21889，均触发 `[会话] 上下文 … ≥ 1，下一条换新会话`，映射文件为空，第二条确实新开会话 |
| 默认配置（阈值 120000、延迟 20 秒） | 单轮 13.5 秒答完，`receiptSent: false`（快答不发回执） |

默认延迟取 20 秒的依据：产品助手单轮实测 8~16 秒，原 8 秒默认值会导致几乎每条消息都发回执。

### 会话复用改造（2026-12-08 追加）

问题：原实现用 `openmausbot run`（默认 `--task new`），OA 群每条消息都在产品助手下**新开一个会话**，历史记录被切成碎片。

改法：`run` 改为 `--task <taskId>`，按 **OA 群（scid）** 维护会话映射并落盘。

| 项 | 实现 |
|---|---|
| 映射文件 | `%LOCALAPPDATA%\Temp\weaver-callback\agent-sessions.json`（`{ scid: { taskId, lastAt } }`），服务重启后继续同一会话 |
| 换新条件 | 空闲超过 `SESSION_IDLE_MS`（默认 6 小时）；或群内发送 `新会话` / `重开会话` / `/new`（不调用 Agent，直接回执「已开启新会话」） |
| 失败回退 | 复用旧会话失败（会话被删/不可用）时自动退回 `--task new` 重试一次，并清掉映射 |
| 日志字段 | `agent-replies.jsonl` 新增 `sessionBefore`、`sessionReused` |

实测（临时实例 17175，`PUSH_ENABLED=0`，群 `sesstest-group`）：

| 步骤 | 结果 |
|---|---|
| 第 1 条消息 | `[会话] 新开会话`，回答 `A1` |
| 第 2 条消息 | `[会话] 沿用 db5bee09-436a-4bf7-b751-2257639216a1`，回答 `A2`（**同一个 taskId**） |
| 发「新会话」 | `[会话] 已按关键词换新会话`，映射文件清空为 `{}` |
| 语法检查 | `node --check` 通过；正式服务已重启于 17173（PID 51440，回推开启，无 secret 仍 401） |

---

## 十一、产物索引

| 路径 | 内容 |
|---|---|
| `team.yaml` | 验证用团队定义（产品助手 = claude，开发助手 = codex） |
| `job1-prompt.md` / `job2-room-prompt.md` / `job3-interrupt-prompt.md` / `job4-worktree-prompt.md` | 四次任务提示词 |
| `dev\verify-report.md`、`dev\room-verify.md`、`dev\events-verify.txt`、`dev\loop.log` | Bot 实际产物 |
| `product\verify-report.md` | 风险 #1 的证据（越界写入） |
| `out\job1\`、`out\job1-final\`、`out\job2-room\` | 导出：job.json + transcripts |
| `gitrepo\`、`wt-01\` | Worktree 隔离测试仓库与工作区 |
| `..\泛微OA群机器人接入测试\weaver-agent-bot.js` | OA → 产品助手转发服务（正式运行于 17173） |
