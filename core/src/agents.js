const fs = require('node:fs');
const { resolveSecretPlaceholder } = require('./configuration/schema');

// 开发 Agent 注册表：同一个 weaver 实例下挂载多个开发 Agent。
// 每个 Agent 可配置独立 OA 机器人凭证/回调路由、后端参数（如 OpenMausBot 的 agentBot）、
// 允许修改的仓库白名单与单 Agent 并发上限。
// agents.json 不存在时返回空列表，引擎保持兼容旧的单 Agent 模式。
function createAgentManager(config) {
  let cache = { mtimeMs: -1, size: -1, agents: [] };

  function normalizeChannelBinding(rawBinding, channelId, agentId) {
    if (!rawBinding || typeof rawBinding !== 'object') return null;
    const out = {};
    for (const [k, v] of Object.entries(rawBinding)) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'string') {
        const trimmed = v.trim();
        out[k] = ['callbackSecret', 'webhookToken', 'signSecret', 'webhookUrl'].includes(k)
          ? resolveSecretPlaceholder(trimmed, process.env)
          : trimmed;
      } else {
        out[k] = v;
      }
    }
    if (channelId === 'weaver-oa' || out.webhookPath) {
      const wp = String(out.webhookPath || `/webhook/${channelId}/${agentId}`).trim();
      out.webhookPath = wp.startsWith('/') ? wp : `/${wp}`;
    }
    if (out.uid !== undefined) out.uid = String(out.uid).trim();
    if (out.name !== undefined) out.name = String(out.name).trim();
    return out;
  }

  function load() {
    try {
      const st = fs.statSync(config.agentsConfigFile);
      if (st.mtimeMs === cache.mtimeMs && st.size === cache.size) return cache.agents;
      const parsed = JSON.parse(fs.readFileSync(config.agentsConfigFile, 'utf8'));
      const raw = parsed && typeof parsed.agents === 'object' ? parsed.agents : {};
      const agents = Object.entries(raw).map(([id, a]) => {
        const channels = {};
        if (a.channels && typeof a.channels === 'object') {
          for (const [chId, binding] of Object.entries(a.channels)) {
            const norm = normalizeChannelBinding(binding, chId, id);
            if (norm) channels[chId] = norm;
          }
        }
        // 向下兼容旧版顶层 `oa` 字段
        if (a.oa && typeof a.oa === 'object' && !channels['weaver-oa']) {
          const normOa = normalizeChannelBinding(a.oa, 'weaver-oa', id);
          if (normOa) channels['weaver-oa'] = normOa;
        }
        const oa = channels['weaver-oa'] || null;

        const botIds = new Set((a.botIds || []).map(String).filter(Boolean));
        const botNames = new Set((a.botNames || []).map(String).filter(Boolean));
        if (a.name) botNames.add(String(a.name));
        for (const chCfg of Object.values(channels)) {
          if (chCfg.uid) botIds.add(String(chCfg.uid));
          if (chCfg.name) botNames.add(String(chCfg.name));
        }

        const overrides = a.overrides && typeof a.overrides === 'object' ? { ...a.overrides } : {};
        // 兼容简写：直接在 agent 顶层写后端覆盖参数
        for (const k of ['agentBackend', 'agentBot', 'orcaBot', 'orcaAgentId', 'orcaProvider', 'orcaWorktree', 'openbotAgent', 'miraMode', 'miraAssistant', 'miraChatRoom', 'miraChatAs', 'miraAgent', 'miraModel', 'miraEffort', 'miraRoute', 'miraPort', 'miraCwd', 'agentCwd', 'gitBranchAuthor']) {
          if (a[k] && !overrides[k]) overrides[k] = a[k];
        }
        return {
          id,
          name: a.name || id,
          enabled: a.enabled !== false,
          draft: Boolean(a.draft),
          role: String(a.role || overrides.role || '').trim().toLowerCase(),
          botIds: [...botIds],
          botNames: [...botNames],
          channels,
          oa,
          repos: Array.isArray(a.repos) ? a.repos.map(String).filter(Boolean) : null,
          gitBranchAuthor: String(a.gitBranchAuthor || overrides.gitBranchAuthor || '').trim(),
          maxConcurrent: Number.isFinite(Number(a.maxConcurrent)) && Number(a.maxConcurrent) >= 1
            ? Math.floor(Number(a.maxConcurrent))
            : null,
          context: {
            repos: Boolean(a.context?.repos),
            worktree: Boolean(a.context?.worktree),
          },
          reply: {
            requirePublicTag: Boolean(a.reply?.requirePublicTag),
          },
          extensions: Array.isArray(a.extensions) ? a.extensions.map(String).filter(Boolean) : [],
          overrides,
        };
      });
      if (cache.mtimeMs !== -1) console.log(`[Agent] 检测到配置变更，已热重载（${agents.length} 个 Agent）`);
      cache = { mtimeMs: st.mtimeMs, size: st.size, agents };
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

  function getChannelConfig(agentOrId, channelId) {
    const a = typeof agentOrId === 'string' ? getById(agentOrId) : agentOrId;
    if (!a || !channelId) return null;
    return a.channels?.[channelId] || null;
  }

  function findByChannelPath(channelId, pathname) {
    const clean = String(pathname || '').split('?')[0];
    return load().find((a) => a.channels?.[channelId]?.webhookPath === clean) || null;
  }

  function listChannelUids(channelId) {
    const out = new Set();
    for (const a of load()) {
      for (const uid of a.botIds) out.add(uid);
      const chCfg = a.channels?.[channelId];
      if (chCfg?.uid) out.add(chCfg.uid);
    }
    return [...out];
  }

  // 向下兼容旧 OA 专属别名
  function findByOaPath(pathname) {
    return findByChannelPath('weaver-oa', pathname);
  }

  function listAllOaUids() {
    return listChannelUids('weaver-oa');
  }

  // 解析负责本次消息的开发 Agent（M4 多平台隔离加固）：
  // - 未配置 agents.json（空列表）→ { mode: 'legacy', agent: null }
  // - 已配置 agents.json → 严格按 channel 作用域 + agentId / botId / botName 匹配，绝不跨平台张冠李戴；
  //   同名冲突直接拒绝；草稿/停用拒绝；若群里限定了 allowedAgentIds 且命中者不在其中，明确拒绝。
  function resolveAgent({ channel = '', agentId = '', botId = '', botName = '', allowedAgentIds = null } = {}) {
    const all = load();
    if (!all.length) return { ok: true, mode: 'legacy', agent: null };

    const ch = String(channel || '').trim();
    const chScoped = ch ? all.filter((a) => Boolean(a.channels && a.channels[ch])) : all;
    const pool = ch ? chScoped : all;
    const activePool = pool.filter((a) => a.enabled !== false && !a.draft);
    const pickMatch = (matches, conflictMsg) => {
      if (matches.length <= 1) return { hit: matches[0] || null };
      const activeMatches = matches.filter((m) => m.enabled !== false && !m.draft);
      if (activeMatches.length === 1) return { hit: activeMatches[0] };
      if (activeMatches.length > 1) return { error: conflictMsg(activeMatches) };
      return { error: conflictMsg(matches) };
    };

    let hit = null;
    if (agentId) {
      hit = all.find((a) => a.id === String(agentId)) || null;
      if (hit && ch && Object.keys(hit.channels || {}).length > 0 && !hit.channels[ch]) {
        return {
          ok: false,
          reason: `连接「${hit.id}」未绑定平台 ${ch}，拒绝跨平台路由`,
          agent: null,
        };
      }
    }

    if (!hit && botId) {
      const uidStr = String(botId).trim();
      const matches = pool.filter((a) => {
        const chCfg = ch ? a.channels?.[ch] : null;
        if (chCfg && chCfg.uid) return String(chCfg.uid) === uidStr;
        return a.botIds.includes(uidStr);
      });
      const picked = pickMatch(
        matches,
        (list) => `平台 ${ch || '*'} 存在多个绑定同一机器人 ID (${uidStr}) 的连接：[${list.map((m) => m.id).join(', ')}]，已拒绝处理`,
      );
      if (picked.error) return { ok: false, reason: picked.error, agent: null };
      hit = picked.hit;
    }

    if (!hit && botName) {
      const nameStr = String(botName).trim();
      const matches = pool.filter((a) => {
        const chCfg = ch ? a.channels?.[ch] : null;
        if (chCfg && chCfg.name) return String(chCfg.name) === nameStr;
        return a.botNames.includes(nameStr);
      });
      const picked = pickMatch(
        matches,
        (list) => `平台 ${ch || '*'} 存在同名机器人「${nameStr}」（连接：[${list.map((m) => m.id).join(', ')}]），请配置唯一稳定 ID 区分`,
      );
      if (picked.error) return { ok: false, reason: picked.error, agent: null };
      hit = picked.hit;
    }

    // 同平台仅存在 1 条启用连接（或仅有 1 条连接）且未显式写 uid 时，允许该平台的单账号连接直接命中（绝不跨平台命中其他平台连接）
    if (!hit && ch) {
      const candidatePool = activePool.length === 1 ? activePool : (pool.length === 1 ? pool : []);
      if (candidatePool.length === 1) {
        const only = candidatePool[0];
        const chCfg = only.channels?.[ch];
        if (!chCfg?.uid || !botId) {
          hit = only;
        }
      }
    }
    // 历史兼容：无 channel 信息且仅 1 个未绑定 uid 的全局 Agent
    if (!hit && !ch && all.length === 1 && !all[0].botIds.length) {
      hit = all[0];
    }

    if (!hit) {
      return {
        ok: false,
        reason: `未匹配到平台 ${ch || '*'} 已注册的连接（agentId=${agentId || '-'}, botId=${botId || '-'}, botName=${botName || '-'}）`,
        agent: null,
      };
    }
    if (hit.enabled === false || hit.draft) {
      return {
        ok: false,
        reason: `连接「${hit.name || hit.id}」当前为${hit.draft ? '草稿' : '已停用'}状态，拒绝触发`,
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

  return {
    load,
    getById,
    getChannelConfig,
    findByChannelPath,
    listChannelUids,
    findByOaPath,
    listAllOaUids,
    resolveAgent,
  };
}

module.exports = { createAgentManager };
