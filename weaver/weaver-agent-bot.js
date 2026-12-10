// 兼容旧启动入口：核心实现已模块化拆分为 core/（内核）+ channels/（平台插件）+ backends/（AI 后端插件）
// 可继续使用 node --env-file=.env weaver-agent-bot.js 或直接运行 node --env-file=.env index.js
require('./index');
