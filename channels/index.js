const { resolvePluginEntry } = require('../core/src/plugin-utils');

const PLANNED_CHANNELS = {
  wechat: '微信通道插件（规划顺序 #2，尚未安装；可通过微信框架/桥接插件接入 channels/wechat/）',
  dingtalk: '钉钉通道插件（规划顺序 #3，尚未安装；推荐 Stream 长连接模式，免公网回调）',
  wecom: '企业微信通道插件（规划顺序 #4，尚未安装；支持自建应用回调与群机器人）',
  feishu: '飞书通道插件（规划顺序 #5，尚未安装；推荐官方 WebSocket 长连接模式，免公网回调）',
};

function createChannelRegistry(config) {
  const active = new Map();

  function loadEnabled() {
    for (const id of config.channels) {
      const entry = resolvePluginEntry(id, __dirname, config.channelPluginDirs, { extraFirst: true });
      if (!entry) {
        const hint = PLANNED_CHANNELS[id] || `未在 channels/${id}/ 找到插件入口`;
        throw new Error(`无法加载聊天平台插件 "${id}"：${hint}`);
      }
      const mod = require(entry);
      const factory = typeof mod === 'function' ? mod : mod?.create;
      if (typeof factory !== 'function') {
        throw new Error(`通道插件 "${id}"（${entry}）未导出 create(config) 工厂函数`);
      }
      const instance = factory(config);
      if (!instance || !instance.id || typeof instance.start !== 'function' || typeof instance.sendMessage !== 'function') {
        throw new Error(`通道插件 "${id}" 未实现标准接口（id / start / sendMessage）`);
      }
      active.set(instance.id, instance);
    }
    return [...active.values()];
  }

  return {
    loadEnabled,
    get: (id) => active.get(id) || null,
    has: (id) => active.has(id),
    list: () => [...active.values()],
    listIds: () => [...active.keys()],
  };
}

module.exports = { createChannelRegistry };
