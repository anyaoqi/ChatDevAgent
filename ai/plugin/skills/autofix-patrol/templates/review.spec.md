# 只读复核：<BUG编号> <标题>

## 角色

review worker：**只读**。禁止修改任何文件、禁止 commit、禁止构建、禁止类型检查。

## 背景

- 缺陷编号：<BUG编号>（id <id>）
- 修复 worker 结论：<fixSummary>
- 本轮允许修改的文件：<白名单>
- Reopened 打回点（如有）：<打回点>

## 复核范围

1. 实际改动是否只涉及允许修改的文件：
   ```bash
   git -C <repo> status --short
   git -C <repo> diff -- <白名单文件...>
   ```
2. 改动是否真正解决缺陷的「预期行为」，逐条对照。
3. 是否引入回归：
   - 原有调用方是否仍兼容；
   - 空值 / 边界值 / 权限 / 金额等关键分支；
   - 前后端字段、枚举、单位是否一致。
4. 是否有明显语法错误、未定义变量、错误的 import。
5. Reopened：本轮打回点是否覆盖，此前修好的行为是否被回退。

## 红线

- 只读，不修改任何文件。
- 禁止 `npm/yarn/pnpm run build*`、`vite build`、`webpack`、`turbo build`。
- 禁止 `tsc`、`vue-tsc`、`type-check`。
- 禁止 `mvn` 编译/测试。
- 禁止 git 写操作。

## 输出（必须按此格式，放在会话最后）

```text
=== REVIEW RESULT ===
verdict: PASS | ISSUES
issues:
- <问题 1：文件:行，为什么是问题，建议怎么改>
- <问题 2>
checks:
  scope: ok | violated
  logic: ok | concern
  regression: ok | concern
  syntax: ok | concern
notes: <补充说明>
unverified:
- 未运行构建/类型检查
=== END REVIEW RESULT ===
```

- `PASS`：没有阻断性问题，可以进入提交。
- `ISSUES`：列出必须修的问题；不要因为风格偏好给 `ISSUES`。
