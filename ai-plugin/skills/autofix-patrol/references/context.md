# 上下文推断与排障

`context.mjs` 的目标：同一份 Skill 在不同电脑、不同人、不同项目上直接可用，不需要改配置。

## 1. 身份

```bash
adev me --json
```

这是唯一权威身份来源（`id` / `username` / `nickname`）。`adev whoami` 只用于确认登录，不要解析。

- token 在 `~/.agiledev-cli.json`，只读不写、绝不打印。
- 未登录：`adev login` 或 `adev config set-token agv1_xxx`。
- 轮询默认 `--assignee me`；用户临时指定他人时按 `assignee_id` / `assignee_name` 匹配，且不要自动 claim。

## 2. 项目

推断顺序：

1. `--project <id|name>`；
2. `<stateDir>/context.json` 缓存；
3. 旧 `state.json` 的 `projectId`；
4. 旧 `bug-queue-playbook.md` 里的 `--project`；
5. 我名下缺陷只落在一个项目时，采用该项目；
6. 项目名与工作区/仓库名模糊匹配；
7. 仍无法确定 → `questions[code=project]`，附项目列表让用户选一次。

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json --save --set-project 36
```

`source` 说明推断来源（`arg` / `cache` / `legacy-state` / `mine-bugs` / `fuzzy-name`）。推断错就用 `--set-project` 覆盖，不要将错就错。

## 3. 仓库与角色

扫描工作区最多 3 层的 `.git`（跳过 `node_modules`、`.worktrees`、`dist`、`build`、`target`）：

| 角色 | 特征 |
|---|---|
| `backend` | `pom.xml` / `build.gradle` / `go.mod` / `Cargo.toml` |
| `mobile` | `manifest.json` + `pages.json`，或依赖 `@dcloudio/uni-app` |
| `frontend` | `package.json` 含 vue/react/angular/svelte，或 `src/views`、`vite.config.*`、`src/App.vue` |

角色只用于决策，不是硬限制：默认优先前端/移动端；后端有仓库且能静态验证时可以处理；`unknown` 先定位确认。

## 4. 分支

- `branch`：当前分支。
- `devBranch`：默认等于当前分支；缓存 / `--set-dev-branch` 覆盖。
- `testBranch`：默认 `test`；本地或 `origin` 存在才算 `testBranchExists=true`。
- `protectedBranch=true`（`test/master/main/dev/develop/release`）时输出 `questions[code=devBranch]`，并给出最近提交的非保护分支候选；**用户确认前不要提交**。

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json --save \
  --set-dev-branch "ynrm-admin-ui=feature/xxx,ynrm-boot=feature/xxx" \
  --set-test-branch "ynrm-admin-ui=test,ynrm-boot=test"
```

`repo=branch` 精确指定；只写一个 `branch` 表示应用到所有仓库。

## 5. Orca run

推断顺序：`run-current` → `run-list`（优先工作区匹配）→ 缓存 → `null`。

- `orca.available=false` 通常是 Orca 没启动；提示用户，或本轮降级为主 Agent 直接改。
- 一个工作区有多个 run 时优先 `run-current`，不要每轮随意换。

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json --save --set-orca-run "run_xxx"
```

## 6. worker 模型

推断顺序：`--model` → `AUTOFIX_WORKER_MODEL` → 缓存 → `null`。

`workerModel=null` 时派发省略 `--model`，让 Orca 用默认模型。不要写死模型名。

```bash
node "<skill>/scripts/context.mjs" --workspace "<workspace>" --json --save --set-model "<model>"
```

## 7. 状态目录

优先已存在的 `<workspace>/.orchestration/automation`，其次 `.autofix`；都不存在则用前者（首次写入时创建）。可用 `context.mjs --state-dir <相对路径>` 覆盖；`state.mjs` 对应参数是 `--state`，两者要指向同一目录。

## 8. 常见问题

| 现象 | 处理 |
|---|---|
| `questions` 一直有 `project` | 名下缺陷跨多项目；`--set-project` 保存一次 |
| `questions` 一直有 `devBranch` | 仓库停在保护分支；切功能分支或 `--set-dev-branch` |
| 缓存不生效 | `--save` 与 `--workspace` 要指向同一目录 |
| 项目列表为空 | `adev projects` 失败；先确认 `adev me` 正常 |
| Orca 一直不可用 | 启动 Orca；或忽略，走主 Agent 直接改 |

## 9. 安全

不要把 token 写进 `context.json`、spec、日志或汇报。`context.json` 只存项目 id、分支、run、模型等非敏感信息。误写就立即删除并轮换 token。
