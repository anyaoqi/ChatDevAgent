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

  // 支持按 `${channel}:${chatId}` 精确配置，也兼容直接写 `${chatId}`（如泛微旧配置）
  function resolveGroupContext(chatId, channel = '') {
    const cfg = loadGroupsConfig();
    const id = String(chatId || '').trim();
    if (!id) return null;
    const namespaced = channel ? `${channel}:${id}` : '';
    const group = (namespaced && cfg.groups[namespaced]) || cfg.groups[id] || null;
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
      resolvedProjects,
    };
  }

  function isAllowedTriggerUser(chatId, uid, channel = '') {
    const ctx = resolveGroupContext(chatId, channel);
    const list = (ctx && ctx.allowedUsers && ctx.allowedUsers.length) ? ctx.allowedUsers : config.allowedTriggerUsers;
    if (!list.length || list.includes('*')) return true;
    return list.includes(String(uid || '').trim());
  }

  return {
    loadGroupsConfig,
    resolveGroupContext,
    isAllowedTriggerUser,
  };
}

module.exports = { createGroupManager };
