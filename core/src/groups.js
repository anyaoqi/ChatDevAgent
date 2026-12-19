const fs = require('node:fs');

function createGroupManager(config) {
  let groupsCache = { mtimeMs: -1, data: { projects: {}, groups: {} } };

  function loadGroupsConfig() {
    try {
      const st = fs.statSync(config.groupsConfigFile);
      if (st.mtimeMs === groupsCache.mtimeMs) return groupsCache.data;
      const parsed = JSON.parse(fs.readFileSync(config.groupsConfigFile, 'utf8'));
      const data = {
        projects: parsed && typeof parsed.projects === 'object' ? parsed.projects : {},
        groups: parsed && typeof parsed.groups === 'object' ? parsed.groups : {},
      };
      if (groupsCache.mtimeMs !== -1) {
        console.log(`[群映射] 检测到配置变更，已热重载（${Object.keys(data.projects).length} 个项目，${Object.keys(data.groups).length} 个群）`);
      }
      groupsCache = { mtimeMs: st.mtimeMs, data };
      return data;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        console.error(`[群映射] 读取 ${config.groupsConfigFile} 失败（沿用旧缓存）: ${e.message}`);
      }
      return groupsCache.data;
    }
  }

  function normalizeDelegatePeople(list) {
    const out = [];
    for (const d of (Array.isArray(list) ? list : [])) {
      if (!d || typeof d !== 'object') continue;
      const uid = String(d.uid || '').trim();
      const name = String(d.name || '').trim();
      const aliases = Array.isArray(d.aliases) ? d.aliases.map((s) => String(s || '').trim()).filter(Boolean) : [];
      if (!uid && !name) continue;
      out.push({ uid, name, aliases });
    }
    return out;
  }

  // 通用「代答」规则：任意 Agent 都可以为本群指定的人员代答。
  // 支持：
  //   "delegates": [ { "agentId": "product-beichen", "people": [...], "allowedTriggerUsers": ["*"] } ]
  // 或按 agentId 映射：
  //   "delegates": { "product-beichen": { "people": [...], "allowedTriggerUsers": ["*"] } }
  // 并向下兼容旧版 "productAssistant" 配置（视为 product-beichen 的代答规则）。
  function normalizeDelegateRules(group) {
    const rules = [];
    const addRule = (raw, defaultAgentId = '') => {
      if (!raw || typeof raw !== 'object') return;
      const agentId = String(raw.agentId || defaultAgentId || '').trim();
      const people = normalizeDelegatePeople(raw.people !== undefined ? raw.people : raw.delegates);
      const allowedTriggerUsers = Array.isArray(raw.allowedTriggerUsers)
        ? raw.allowedTriggerUsers.map((s) => String(s || '').trim()).filter(Boolean)
        : null;
      rules.push({
        agentId,
        enabled: raw.enabled !== false,
        people,
        allowedTriggerUsers,
      });
    };
    const rawDelegates = group && group.delegates;
    if (Array.isArray(rawDelegates)) {
      for (const r of rawDelegates) addRule(r);
    } else if (rawDelegates && typeof rawDelegates === 'object') {
      for (const [agentId, r] of Object.entries(rawDelegates)) addRule(r, agentId);
    }
    if (group && group.productAssistant) addRule(group.productAssistant, 'product-beichen');
    return rules.filter((r) => r.enabled && r.people.length);
  }

  // 支持按 `${channel}:${chatId}` 精确配置；
  // 仅泛微 OA（或未传 channel）向下兼容无前缀 `${chatId}`，非 OA 平台严格按命名空间匹配，防止跨平台同名群串路！
  function resolveGroupContext(chatId, channel = '') {
    const cfg = loadGroupsConfig();
    const id = String(chatId || '').trim();
    if (!id) return null;
    const ch = String(channel || '').trim();
    const namespaced = ch ? `${ch}:${id}` : '';
    const allowBareKey = !ch || ch === 'weaver-oa';
    const group = (namespaced && cfg.groups[namespaced]) || (allowBareKey ? cfg.groups[id] : null) || null;
    if (!group) return null;

    const projectKeys = Array.isArray(group.projects) ? group.projects : (group.project ? [group.project] : []);
    const resolvedProjects = projectKeys.map((pk) => {
      const proj = cfg.projects[pk];
      if (!proj) {
        return {
          key: pk,
          name: pk,
          baseBranch: config.gitBaseBranch || 'master',
          testBranches: Array.isArray(config.gitTestBranches) ? config.gitTestBranches : ['test', 'dev'],
          modules: [],
          repos: [],
        };
      }
      return {
        key: pk,
        name: proj.name || pk,
        baseBranch: String(proj.baseBranch || config.gitBaseBranch || 'master').trim() || 'master',
        testBranches: Array.isArray(proj.testBranches) && proj.testBranches.length
          ? proj.testBranches.map((b) => String(b).trim()).filter(Boolean)
          : (Array.isArray(config.gitTestBranches) ? config.gitTestBranches : ['test', 'dev']),
        modules: Array.isArray(proj.modules) ? proj.modules.map((m) => String(m).trim()).filter(Boolean) : [],
        repos: Array.isArray(proj.repos) ? proj.repos : [],
      };
    });

    return {
      groupName: group.name || '',
      note: group.note || '',
      agents: Array.isArray(group.agents) ? group.agents.map(String) : null,
      allowedUsers: Array.isArray(group.allowedUsers) ? group.allowedUsers.map((s) => String(s).trim()).filter(Boolean) : null,
      delegateRules: normalizeDelegateRules(group),
      resolvedProjects,
    };
  }

  function isAllowedTriggerUser(chatId, uid, channel = '') {
    const ctx = resolveGroupContext(chatId, channel);
    const list = (ctx && ctx.allowedUsers && ctx.allowedUsers.length) ? ctx.allowedUsers : config.allowedTriggerUsers;
    if (!list.length || list.includes('*')) return true;
    return list.includes(String(uid || '').trim());
  }

  // 「代答」匹配：只匹配本群 delegates 规则中配置的人员。
  // 配置了 uid 时严格按 uid；未配置 uid 时才用姓名/别名兜底，避免同名误触发。
  // 返回所有命中规则（可能同时配置了多个 Agent 的代答对象），由引擎按当前路由 Agent 取对应项。
  function matchDelegates(chatId, channel = '', mentionedUsers = [], agentId = '') {
    const ctx = resolveGroupContext(chatId, channel);
    const rules = ctx?.delegateRules || [];
    if (!rules.length) return [];
    const mentions = Array.isArray(mentionedUsers) ? mentionedUsers : [];
    const out = [];
    for (const rule of rules) {
      if (agentId && rule.agentId && rule.agentId !== agentId) continue;
      for (const d of rule.people) {
        let hit = false;
        if (d.uid) {
          hit = mentions.some((m) => String(m?.uid || '').trim() === d.uid);
        } else {
          const names = [d.name, ...(d.aliases || [])].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
          hit = mentions.some((m) => names.includes(String(m?.name || '').trim().toLowerCase()));
        }
        if (hit) {
          out.push({
            uid: d.uid,
            name: d.name,
            agentId: rule.agentId,
            allowedTriggerUsers: rule.allowedTriggerUsers,
          });
          break;
        }
      }
    }
    return out;
  }

  function matchDelegate(chatId, channel = '', mentionedUsers = [], agentId = '') {
    return matchDelegates(chatId, channel, mentionedUsers, agentId)[0] || null;
  }

  // 「代答触发白名单」独立于「直接 @机器人白名单」：
  // 未单独配置时，才沿用群级 allowedUsers / 全局 ALLOWED_TRIGGER_USERS。
  function isDelegateTriggerAllowed(chatId, uid, channel = '', delegate = null) {
    if (!delegate) return false;
    const list = delegate.allowedTriggerUsers;
    if (Array.isArray(list)) {
      if (!list.length || list.includes('*')) return true;
      return list.includes(String(uid || '').trim());
    }
    return isAllowedTriggerUser(chatId, uid, channel);
  }

  return {
    loadGroupsConfig,
    resolveGroupContext,
    isAllowedTriggerUser,
    matchDelegates,
    matchDelegate,
    isDelegateTriggerAllowed,
  };
}

module.exports = { createGroupManager };
