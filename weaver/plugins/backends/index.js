const fs = require('node:fs');
const path = require('node:path');

// 规划中的 Bot 型桌面客户端后端占位（实现对应 <id>.js 后自动生效）
const PLACEHOLDERS = ['grokbot', 'muse'];

function createBackendRunner(config) {
  const registry = new Map();

  // 自动发现 weaver/plugins/backends/*.js 插件
  for (const name of fs.readdirSync(__dirname)) {
    if (name === 'index.js' || !name.endsWith('.js')) continue;
    const mod = require(path.join(__dirname, name));
    if (!mod || !mod.id || typeof mod.run !== 'function') continue;
    registry.set(mod.id, mod);
    for (const alias of (mod.aliases || [])) {
      registry.set(alias, mod);
    }
  }

  for (const pid of PLACEHOLDERS) {
    if (!registry.has(pid)) {
      registry.set(pid, {
        id: pid,
        placeholder: true,
        describe: () => '（规划中，待接入）',
        run: () => Promise.resolve({
          ok: false,
          error: `Bot 后端 ${pid} 尚未接入（当前可用: openmausbot / orca）`,
          promptFile: null,
        }),
      });
    }
  }

  function describeActive() {
    const adapter = registry.get(config.agentBackend);
    if (!adapter) return '（未知后端）';
    return typeof adapter.describe === 'function' ? adapter.describe(config) : '';
  }

  function runAgent(promptText, taskId, images = [], ctx = {}) {
    const file = path.join(config.logDir, `agent-prompt-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(file, promptText, 'utf8');
    // 支持每个开发 Agent 覆写独立后端类型与参数（如 agentBackend / agentBot / orcaBot / agentCwd）
    const cfg = ctx.agent && ctx.agent.overrides ? { ...config, ...ctx.agent.overrides } : config;
    const backendId = cfg.agentBackend || config.agentBackend;
    const adapter = registry.get(backendId);
    if (!adapter) {
      return Promise.resolve({
        ok: false,
        error: `未知 Agent 后端: ${backendId}（可用: ${[...registry.keys()].join(', ')}）`,
        promptFile: file,
      });
    }
    return Promise.resolve(adapter.run(promptText, taskId, file, images, cfg, ctx));
  }

  return {
    runAgent,
    describeActive,
    listIds: () => [...new Set([...registry.values()].filter((v) => !v.placeholder).map((v) => v.id))],
  };
}

module.exports = { createBackendRunner };
