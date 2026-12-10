const fs = require('node:fs');

// 开发 Agent 注册表：同一个 weaver 实例下挂载多个开发 Agent。
// 每个 Agent 可配置独立 OA 机器人凭证/回调路由、后端参数（如 OpenMausBot 的 agentBot）、
// 允许修改的仓库白名单与单 Agent 并发上限。
// agents.json 不存在时返回空列表，引擎保持兼容旧的单 Agent 模式。
function createAgentManager(config) {
  let cache = { mtimeMs: -1, agents: [] };

  function normalizeOa(oa, id) {
    if (!oa || typeof oa !== 'object') return null;
    const webhookPath = String(oa.webhookPath || `/webhook/weaver-oa/${id}`).trim();
    return {
      uid: String(oa.uid || '').trim(),
      name: String(oa.name || '').trim(),
      webhookPath: webhookPath.startsWith('/') ? webhookPath : `/${webhookPath}`,
      callbackSecret: String(oa.callbackSecret || '').trim(),
      webhookToken: String(oa.webhookToken || '').trim(),
      signSecret: String(oa.signSecret || '').trim(),
    };
  }

  function load() {
    try {
      const st = fs.statSync(config.agentsConfigFile);
      if (st.mtimeMs === cache.mtimeMs) return cache.agents;
      const parsed = JSON.parse(fs.readFileSync(config.agentsConfigFile, 'utf8'));
      const raw = parsed && typeof parsed.agents === 'object' ? parsed.agents : {};
      const agents = Object.entries(raw).map(([id, a]) => {
        const oa = normalizeOa(a.oa, id);
        const botIds = new Set((a.botIds || []).map(String).filter(Boolean));
        if (oa?.uid) botIds.add(oa.uid);
        const botNames = new Set((a.botNames || []).map(String).filter(Boolean));
        if (oa?.name) botNames.add(oa.name);
        if (a.name) botNames.add(String(a.name));
        const overrides = a.overrides && typeof a.overrides === 'object' ? { ...a.overrides } : {};
        // 兼容简写：直接在 agent 顶层写 agentBot / orcaBot / agentBackend
        for (const k of ['agentBackend', 'agentBot', 'orcaBot', 'orcaAgentId', 'orcaProvider', 'orcaWorktree', 'openbotAgent', 'agentCwd']) {
          if (a[k] && !overrides[k]) overrides[k] = a[k];
        }
        return {
          id,
          name: a.name || id,
          botIds: [...botIds],
          botNames: [...botNames],
          oa,
          repos: Array.isArray(a.repos) ? a.repos.map(String).filter(Boolean) : null,
          maxConcurrent: Number.isFinite(Number(a.maxConcurrent)) && Number(a.maxConcurrent) >= 1
            ? Math.floor(Number(a.maxConcurrent))
            : null,
          overrides,
        };
      });
      if (cache.mtimeMs !== -1) console.log(`[Agent] 检测到配置变更，已热重载（${agents.length} 个 Agent）`);
      cache = { mtimeMs: st.mtimeMs, agents };
      return agents;
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`[Agent] 读取 ${config.agentsConfigFile} 失败（沿用旧缓存）: ${e.message}`);
      return cache.agents;
    }
  }

  function getById(id) {
    if (!id) return null;
    return load().find((a) => a.id === String(id)) || null;
  }

  function findByOaPath(pathname) {
    const clean = String(pathname || '').split('?')[0];
    return load().find((a) => a.oa && a.oa.webhookPath === clean) || null;
  }

  function listAllOaUids() {
    const out = new Set();
    for (const a of load()) {
      for (const uid of a.botIds) out.add(uid);
      if (a.oa?.uid) out.add(a.oa.uid);
    }
    return [...out];
  }

  // 解析负责本次消息的开发 Agent：
  // - 未配置 agents.json（空列表）→ { mode: 'legacy', agent: null }
  // - 已配置 agents.json → 严格按 agentId / botId / botName 匹配，绝不静默张冠李戴；
  //   若群里限定了 allowedAgentIds 且命中者不在其中，明确拒绝。
  function resolveAgent({ agentId = '', botId = '', botName = '', allowedAgentIds = null } = {}) {
    const all = load();
    if (!all.length) return { ok: true, mode: 'legacy', agent: null };

    let hit = null;
    if (agentId) {
      hit = all.find((a) => a.id === String(agentId)) || null;
    }
    if (!hit && (botId || botName)) {
      hit = all.find((a) => (botId && a.botIds.includes(String(botId)))
        || (botName && a.botNames.includes(String(botName)))) || null;
    }
    if (!hit) {
      return {
        ok: false,
        reason: `未匹配到已注册的开发 Agent（agentId=${agentId || '-'}, botId=${botId || '-'}, botName=${botName || '-'}）`,
        agent: null,
      };
    }
    if (Array.isArray(allowedAgentIds) && allowedAgentIds.length && !allowedAgentIds.includes(hit.id)) {
      return {
        ok: false,
        reason: `Agent「${hit.id}」不在本群允许列表 [${allowedAgentIds.join(', ')}] 中`,
        agent: null,
      };
    }
    return { ok: true, mode: 'multi', agent: hit };
  }

  return { load, getById, findByOaPath, listAllOaUids, resolveAgent };
}

module.exports = { createAgentManager };
