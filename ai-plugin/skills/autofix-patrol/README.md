# autofix-patrol

通用自动巡检与修复 Skill

## 结构

```text
autofix-patrol/
  SKILL.md                # 入口：触发、原则、硬红线、一轮最短路径
  references/
    playbook.md           # 完整执行手册
    context.md            # 身份/项目/仓库/分支/Orca/模型推断
    reporting.md          # 汇报格式
  templates/
    spec.md               # 修复 worker 规格
    review.spec.md        # 只读复核规格
    state.json            # 状态文件初始结构
  scripts/
    context.mjs           # 上下文解析
    state.mjs             # state 读写、入队、去重、锁
```

零第三方依赖，只需 Node >= 18、git、adev CLI。

## 快速开始

```bash
node "D:/Project/.claude/skills/autofix-patrol/scripts/context.mjs" --workspace "<workspace>" --json
```

按 `questions` 回答一次并保存：

```bash
node "D:/Project/.claude/skills/autofix-patrol/scripts/context.mjs" --workspace "<workspace>" --json --save \
  --set-project <id> --set-dev-branch "<repo>=<branch>" --set-model "<model>"
```

确认 `questions` 为空后，先手动跑一轮；确认 worker、提交、回写都正常，再建 cron。

## 松紧边界

**硬红线（永不越过）**

1. 不跑前端构建/打包/类型检查。
2. 不跑 `mvn`。
3. 不在保护分支直接提交业务改动。
4. 合并冲突立即停，不自动解。
5. 修复后只转 `ToVerify`，不自动关闭。
6. 不打印 token。
7. 不执行破坏性 git 操作（force push、reset --hard、删分支、merge --abort）。

**默认值（可调整）**：工作时段、cron 频率、并发 worker 数、单任务超时、是否复核、一轮处理数量、worktree 用法、提交信息格式。

详见 `SKILL.md` §3 与 `references/playbook.md` §0.2。

## 与原 playbook 的差异

| 项 | 旧 playbook | autofix-patrol |
|---|---|---|
| 人员 | 写死姓名/id | `adev me --json`，换人只换 API Key |
| 项目 | 写死 id | 参数 / 缓存 / 旧 state / 名下缺陷 / 名称匹配逐级推断 |
| 仓库 | 写死路径 | 扫描工作区并识别角色 |
| 分支 | 写死 feature 分支 | 当前分支；保护分支先询问并保存 |
| Orca run | 写死 | `run-current` → `run-list` → 缓存 |
| 模型 | 写死 | 参数 / 环境变量 / 缓存；为空交给 Orca 默认 |
| 去重 | 只看 id | `id:status:eventAt`，重开能再次处理 |
| 状态 | 手写 JSON | `state.mjs` 原子读写，兼容旧 state |

## 多项目

每个工作区有独立的 state 和 context 缓存。多仓库按仓库分别提交、分别合并测试分支。同一工作区只跑一个巡检实例，上一轮未结束则本轮跳过。

## 安装到别处

复制整个目录到 `~/.claude/skills/autofix-patrol`（全局）或目标项目的 `.claude/skills/`。

## 安全边界

- 不构建、不做全量类型检查、不跑 mvn。
- 不在保护分支提交。
- 冲突即停。
- 修复后只转 `ToVerify`。
- 不读写、不打印 API Key。
