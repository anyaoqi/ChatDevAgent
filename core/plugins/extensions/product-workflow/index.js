const { createProductStore } = require('../../../src/product');

// 产品助手工作流扩展（零外部依赖）：
// 1. 向产品 Agent 的每轮 prompt 注入工作流约束、CLI 用法与当前需求池摘要；
// 2. 提供群内零 Token 快捷指令（/reqs、/需求池）查看未关闭需求。
// 需求创建/更新/派发由产品 Agent 通过 `node core/cli.js req ...` 完成，数据持久化在 core/data/product-requirements.json。
function isProductAgent(agent) {
  if (!agent) return false;
  return agent.role === 'product' || /(^|[-_])product([-_]|$)/i.test(String(agent.id || ''));
}

function register(ctx) {
  const config = ctx.services?.config;
  const storage = createProductStore(config || {});

  ctx.registerCommand(['/reqs', '/需求池', '需求池'], async ({ text, agent, chatId, channel, reply }) => {
    if (agent && !isProductAgent(agent)) return false;
    const sub = String(text || '').trim();
    const isShow = /^\/?reqs?\s+show\s+/i.test(sub);
    if (isShow) {
      const id = sub.replace(/^\/?reqs?\s+show\s+/i, '').trim();
      const item = storage.get(id);
      await reply(item ? storage.summarize(item) : `未找到需求：${id}`, { markdown: false });
      return true;
    }
    const groupManager = ctx.services?.groupManager;
    const groupCtx = groupManager && chatId ? groupManager.resolveGroupContext(chatId, channel) : null;
    const projectKeys = (groupCtx?.resolvedProjects || []).map((p) => p.key);
    let items = storage.list({ open: true, limit: 30 });
    if (projectKeys.length && items.some((it) => projectKeys.includes(String(it.project || '').toUpperCase()))) {
      items = items.filter((it) => !it.project || projectKeys.includes(String(it.project || '').toUpperCase()));
    }
    items = items.slice(0, 10);
    if (!items.length) {
      await reply('当前没有未关闭的产品需求记录。', { markdown: false });
      return true;
    }
    const lines = [`📋 当前产品需求池（${items.length} 条）`];
    for (const it of items) {
      const ext = it.externalCode ? ` -> ${it.externalCode}` : '';
      lines.push(`· ${it.id} [${it.status}] ${it.title}${it.project ? `（${it.project}）` : ''}${ext}`);
    }
    await reply(lines.join('\n'), { markdown: false });
    return true;
  });

  ctx.on('beforePrompt', async (promptText, meta = {}) => {
    if (!isProductAgent(meta.agent)) return promptText;
    // 静态工作流规则已沉淀在产品助手 job / product-workflow Skill 中，此处仅注入动态的未关闭需求池
    const items = storage.list({ open: true, limit: 8 });
    if (!items.length) return promptText;
    const poolLines = items.map((it) => {
      const ext = it.externalCode || it.externalId ? ` -> ${it.externalSystem || 'adev'} ${it.externalCode || it.externalId}` : '';
      return `- ${it.id} [${it.status}] ${it.title}${it.project ? `（${it.project}）` : ''} r${it.revision || 1}${ext}`;
    });

    return `${promptText}\n\n[当前需求池]\n${poolLines.join('\n')}`;
  });
}

module.exports = {
  id: 'product-workflow',
  name: '产品助手工作流（需求池 + 敏捷通用任务派发）',
  register,
  _internal: { isProductAgent },
};
