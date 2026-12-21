// 轻量 PluginContext 与可逆副作用（Clean Dispose）管理器
// 参考 DeepSeek Harness (Cordis) 理念，零外部依赖纯 Node.js 实现：
// 每个插件获得独立作用域 ctx，注册的 Webhook、钩子、命令、定时器和外部连接
// 在插件卸载或热重载时通过 dispose() 自动回滚，不留孤儿监听器或内存泄漏。

function createRuntimeHost() {
  const scopes = new Map();
  const hooks = {
    beforeInbound: [],
    beforePrompt: [],
    beforeReply: [],
    afterReply: [],
  };
  const commands = [];
  const controllers = new Map(); // pluginId -> handler(action, params)

  function addHook(name, entry) {
    if (!hooks[name]) throw new Error(`未知生命周期钩子: ${name}`);
    hooks[name].push(entry);
    return () => {
      const idx = hooks[name].indexOf(entry);
      if (idx >= 0) hooks[name].splice(idx, 1);
    };
  }

  function addCommand(entry) {
    commands.push(entry);
    return () => {
      const idx = commands.indexOf(entry);
      if (idx >= 0) commands.splice(idx, 1);
    };
  }

  function createScope(pluginId, services = {}) {
    const id = String(pluginId || 'anonymous');
    const disposables = [];
    let disposed = false;

    function track(fn) {
      if (typeof fn !== 'function') return () => {};
      if (disposed) {
        try { fn(); } catch { /* 忽略 */ }
        return () => {};
      }
      disposables.push(fn);
      return fn;
    }

    const scope = {
      id,
      config: services.config,
      services,

      addDisposable(fn) {
        return track(fn);
      },

      // 托管 Webhook 路由：dispose 时自动反注册
      registerWebhook(pathname, handler) {
        if (!services.httpServer) throw new Error(`[${id}] httpServer 尚未注入`);
        services.httpServer.registerWebhook(pathname, handler);
        const off = () => services.httpServer.unregisterWebhook(pathname);
        track(off);
        return off;
      },

      // 托管生命周期钩子：beforeInbound / beforePrompt / beforeReply / afterReply
      on(hookName, handler) {
        const off = addHook(hookName, { pluginId: id, handler });
        track(off);
        return off;
      },

      // 托管自定义群控/私聊指令
      registerCommand(keywords, handler) {
        const list = (Array.isArray(keywords) ? keywords : [keywords])
          .map((k) => String(k || '').trim().toLowerCase())
          .filter(Boolean);
        const off = addCommand({ pluginId: id, keywords: list, handler });
        track(off);
        return off;
      },

      // 托管扩展控制接口（供受管 IPC 实时读写扩展运行态，dispose 时自动撤销）
      registerControl(handler) {
        if (typeof handler !== 'function') return () => {};
        controllers.set(id, handler);
        const off = () => {
          if (controllers.get(id) === handler) controllers.delete(id);
        };
        track(off);
        return off;
      },

      // 托管定时器：dispose 时自动 clearInterval
      setInterval(fn, ms) {
        const timer = setInterval(fn, ms);
        timer.unref();
        const off = () => clearInterval(timer);
        track(off);
        return timer;
      },

      // 供通道插件向内核投递标准化入站消息
      onMessage(msg) {
        if (!services.onMessage) throw new Error(`[${id}] onMessage 尚未注入`);
        return services.onMessage(msg);
      },

      async dispose() {
        if (disposed) return;
        disposed = true;
        // 倒序清理，先撤外层监听再关底层连接
        for (let i = disposables.length - 1; i >= 0; i--) {
          try {
            await disposables[i]();
          } catch (e) {
            console.error(`[PluginContext] 清理插件 "${id}" 资源失败:`, e.message);
          }
        }
        disposables.length = 0;
        scopes.delete(id);
      },
    };

    scopes.set(id, scope);
    return scope;
  }

  async function runBeforeInbound(msg) {
    let current = msg;
    for (const { pluginId, handler } of [...hooks.beforeInbound]) {
      try {
        const res = await handler(current);
        if (res && res.stop) return { stop: true, reason: res.reason || `blocked by ${pluginId}` };
        if (res && res.msg) current = res.msg;
      } catch (e) {
        console.error(`[Hook:beforeInbound] 插件 "${pluginId}" 异常:`, e.message);
      }
    }
    return { stop: false, msg: current };
  }

  async function runBeforePrompt(promptText, ctx) {
    let current = promptText;
    for (const { pluginId, handler } of [...hooks.beforePrompt]) {
      try {
        const res = await handler(current, ctx);
        if (typeof res === 'string') current = res;
      } catch (e) {
        console.error(`[Hook:beforePrompt] 插件 "${pluginId}" 异常:`, e.message);
      }
    }
    return current;
  }

  async function runBeforeReply(replyText, ctx) {
    let current = replyText;
    for (const { pluginId, handler } of [...hooks.beforeReply]) {
      try {
        const res = await handler(current, ctx);
        if (typeof res === 'string') current = res;
      } catch (e) {
        console.error(`[Hook:beforeReply] 插件 "${pluginId}" 异常:`, e.message);
      }
    }
    return current;
  }

  async function runAfterReply(result) {
    for (const { pluginId, handler } of [...hooks.afterReply]) {
      try {
        await handler(result);
      } catch (e) {
        console.error(`[Hook:afterReply] 插件 "${pluginId}" 异常:`, e.message);
      }
    }
  }

  async function runCustomCommand(cmdLower, payload) {
    const rawText = String(payload?.text || '').trim();
    for (const entry of [...commands]) {
      // 优先匹配更长关键词，支持精确匹配或「关键词 + 空格 + 参数」
      const sortedKeywords = [...entry.keywords].sort((a, b) => b.length - a.length);
      const matched = sortedKeywords.find((k) => cmdLower === k || cmdLower.startsWith(`${k} `) || cmdLower.startsWith(`${k}\t`));
      if (!matched) continue;
      const args = rawText.slice(matched.length).trim();
      try {
        const handled = await entry.handler({ ...payload, matchedKeyword: matched, args });
        if (handled !== false) return true;
      } catch (e) {
        console.error(`[Command] 插件 "${entry.pluginId}" 执行指令 "${matched}" 异常:`, e.message);
        return true;
      }
    }
    return false;
  }

  async function disposePlugin(pluginId) {
    const scope = scopes.get(pluginId);
    if (scope) await scope.dispose();
  }

  async function disposeAll() {
    for (const id of [...scopes.keys()].reverse()) {
      await disposePlugin(id);
    }
  }

  async function invokeControl(pluginId, action, params = {}) {
    const rawId = String(pluginId || '').trim();
    const handler = controllers.get(rawId) || controllers.get(`ext:${rawId}`) || null;
    if (!handler) {
      return {
        ok: false,
        code: 'CONTROL_NOT_AVAILABLE',
        error: `扩展 "${rawId}" 当前未启用或未注册实时控制接口`,
      };
    }
    try {
      return await handler(String(action || '').trim(), params || {});
    } catch (e) {
      return {
        ok: false,
        code: 'CONTROL_ERROR',
        error: e?.message || `扩展 "${rawId}" 执行控制指令 "${action}" 失败`,
      };
    }
  }

  return {
    createScope,
    runBeforeInbound,
    runBeforePrompt,
    runBeforeReply,
    runAfterReply,
    runCustomCommand,
    invokeControl,
    hasControl: (pluginId) => {
      const rawId = String(pluginId || '').trim();
      return controllers.has(rawId) || controllers.has(`ext:${rawId}`);
    },
    disposePlugin,
    disposeAll,
    listScopes: () => [...scopes.keys()],
    getHookStats: () => ({
      beforeInbound: hooks.beforeInbound.length,
      beforePrompt: hooks.beforePrompt.length,
      beforeReply: hooks.beforeReply.length,
      afterReply: hooks.afterReply.length,
      commands: commands.length,
    }),
  };
}

module.exports = { createRuntimeHost };
