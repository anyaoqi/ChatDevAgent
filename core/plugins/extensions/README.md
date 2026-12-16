# Weaver 行为扩展插件（`extensions/`）

用于在不修改 `weaver/core/` 内核的前提下，以插件形式扩展消息处理链与自定义指令。

在 `weaver/.env` 中配置 `EXTENSIONS=autofix-patrol`（支持逗号分隔多开）即可启用。

> 支持自动发现两类扩展入口：
> 1. `weaver/plugins/extensions/<id>.js` 或 `<id>/index.js`
> 2. Skill 声明式扩展：在 `ai-plugin/skills/<id>/SKILL.md` frontmatter 中通过 `extension: <相对路径>` 声明（按功能命名，例如 `scripts/scheduler.js`）

## 已内置插件

### `product-workflow`（产品助手需求池工作流）

向 `role: "product"` 的产品 Agent 注入工作流约束、`node core/cli.js req ...` 用法与当前需求池摘要，并提供群内零 Token 快捷指令 `/reqs`、`/需求池`（查看未关闭需求）。

产品助手按「查重 → 澄清沉淀（clarifying）→ 补齐验收标准（ready）→ 在敏捷系统创建通用任务 generic-tasks（dispatched）」流程工作；需求池持久化在 `core/data/product-requirements.json`。详见 `ai/plugin/skills/product-workflow/SKILL.md`。

> 任意 Agent 的「@某人由助手代答」规则位于 `core/groups.json` 的群级 `delegates` 数组（按 `agentId` 区分，`people` 配置被代答人员，`allowedTriggerUsers` 独立控制代答触发白名单），与直接 `@机器人` 的 `allowedUsers` 白名单互不干扰；旧版单 `productAssistant` 配置继续兼容。

在 `core/.env` 中配置：

```env
EXTENSIONS=autofix-patrol,product-workflow
```

### `autofix-patrol`（群内开关定时巡检插件）

随 Skill 打包在 `ai-plugin/skills/autofix-patrol/scripts/scheduler.js`（由 `SKILL.md` 的 `extension` 字段声明），由本地常驻的 `weaver` 充当定时器，在任意聊天群内 `@机器人` 即可远程开关挂机巡检。

> **首次使用前置条件**：本机需先安装 `adev` CLI 并完成敏捷系统登录或 API Key 配置（二选一），否则在群里发送「开启巡检 / 立即巡检」时会自动拦截并提示：
> - 交互登录：`adev login`
> - 配置 API Key：`adev config set-token <你的API_KEY>`
> - 验证身份：`adev me --json`

| 群内指令 | 说明 |
|---|---|
| `开启巡检` / `开启巡检 15` / `开启巡检 15 全天` / `/patrol on` | 开启本群定时巡检（默认工作日 `09:30–18:30` 每 10 分钟；支持自定义间隔与 `全天` 模式，无新缺陷自动静默不刷屏） |
| `停止巡检` / `关闭巡检` / `/patrol off` | 停止本群定时巡检 |
| `巡检状态` / `/patrol status` | 立即查看本群开关、频率、上次/下次巡检时间与最近结果（零 Token 消耗） |
| `立即巡检` / `/patrol now` | 不改定时开关，立即跑一轮并汇报结果 |

## 最小示例（`weaver/plugins/extensions/ping.js`）

```js
module.exports = {
  id: 'ping',
  name: '连通性测试指令',
  async register(ctx) {
    // 1. 注册自定义群控/私聊指令（卸载时自动反注册）
    ctx.registerCommand(['/ping', '在吗'], async ({ reply }) => {
      await reply('在线，随时待命！', { markdown: false });
      return true;
    });

    // 2. 也可监听生命周期钩子：beforeInbound / beforePrompt / afterReply
    ctx.on('afterReply', async ({ channel, chatId, answer }) => {
      // 可用于自定义审计、通知或统计
    });
  },
};
```
