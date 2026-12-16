# Weaver 任务系统插件（`trackers/`）

将敏捷研发管理系统（如 `adev-cli`）或外部任务系统（Jira / 云效 / 禅道 / GitHub Issues）以标准插件形式接入 `weaver` 微内核。

在 `weaver/.env` 中配置 `TRACKERS=adev` 即可启用。

## 已实现插件

| 插件 ID | 对应系统 | 说明 |
|---|---|---|
| `adev` | AgileDev 敏捷系统（`adev-cli`） | 零依赖封装本机 `adev` CLI，支持查 Bug/需求/任务/故障、按编号自动下载截图、评论回写、`createRequirement/updateRequirement`（供产品工作流 `req dispatch` 在敏捷系统创建/更新通用任务 `generic-tasks`）、`/bugs` & `/tasks` 群控快捷指令，以及默认关闭的受控巡检（`ADEV_PATROL_ENABLED=0`） |
