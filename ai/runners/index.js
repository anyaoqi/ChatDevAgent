const fs = require('node:fs');
const path = require('node:path');
const { discoverPlugins } = require('../../core/src/plugin-utils');

// 规划中的 Bot 型桌面客户端后端占位（实现对应 <id>.js 后自动生效）
const PLACEHOLDERS = ['grokbot', 'muse'];

function createBackendRunner(config) {
  const registry = new Map();

  // 自动发现 ai/runners/ 及 BACKEND_PLUGIN_DIRS 中的 AI 运行时插件
  for (const item of discoverPlugins(__dirname, config.backendPluginDirs)) {
    let mod;
    try {
      mod = require(item.entry);
    } catch (e) {
      console.error(`[AI Runner] 加载插件失败 (${item.entry}): ${e.message}`);
      continue;
    }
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
          error: `AI 运行时插件 ${pid} 尚未接入（当前可用: openbot / mira / orca / openmausbot）`,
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
    const promptDir = config.promptDir || config.logDir;
    fs.mkdirSync(promptDir, { recursive: true });
    const file = path.join(promptDir, `agent-prompt-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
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

  async function resumeBackground(runtime = {}) {
    const seen = new Set();
    for (const adapter of registry.values()) {
      if (!adapter || adapter.placeholder || seen.has(adapter)) continue;
      seen.add(adapter);
      if (typeof adapter.resume === 'function') {
        try {
          await adapter.resume(config, runtime);
        } catch (e) {
          console.log(`[后端恢复监听失败] ${adapter.id}: ${e.message}`);
        }
      }
    }
  }

  async function stopAll() {
    const seen = new Set();
    for (const adapter of registry.values()) {
      if (!adapter || adapter.placeholder || seen.has(adapter)) continue;
      seen.add(adapter);
      const stopFn = typeof adapter.stopAll === 'function'
        ? () => adapter.stopAll()
        : (typeof adapter.stop === 'function' ? () => adapter.stop() : null);
      if (stopFn) {
        try {
          await stopFn();
        } catch (e) {
          console.log(`[后端停止异常] ${adapter.id}: ${e.message}`);
        }
      }
    }
  }

  return {
    runAgent,
    resumeBackground,
    stopAll,
    describeActive,
    getAdapter: (id) => registry.get(id) || null,
    listIds: () => [...new Set([...registry.values()].filter((v) => !v.placeholder).map((v) => v.id))],
  };
}

module.exports = { createBackendRunner };
