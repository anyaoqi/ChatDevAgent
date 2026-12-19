/**
 * 受管核心 Node IPC 桥接（桌面端建设方案 V2.1 §6.1 / §6.3 / §6.4）：
 * - 当存在父进程 IPC 通道（typeof process.send === 'function'）时启用双向协议；
 * - 命令行直跑 node core/index.js 时自动静默降级为无头模式，零 Electron 依赖、零行为变化。
 */
function createCoreIpc({ instanceId, onCommand, onParentDisconnect } = {}) {
  const hasIpc = typeof process.send === 'function';
  let disconnected = false;

  function isConnected() {
    return hasIpc && !disconnected && process.connected !== false;
  }

  function send(type, payload = {}) {
    if (!isConnected()) return false;
    try {
      process.send({
        protocol: 'chatdev-core-ipc/v1',
        kind: 'event',
        type,
        instanceId,
        pid: process.pid,
        ts: Date.now(),
        payload,
      });
      return true;
    } catch {
      return false;
    }
  }

  function sendResponse(reqId, { ok, data = null, error = null }) {
    if (!isConnected()) return false;
    try {
      process.send({
        protocol: 'chatdev-core-ipc/v1',
        kind: 'response',
        reqId,
        instanceId,
        pid: process.pid,
        ts: Date.now(),
        ok: Boolean(ok),
        data,
        error,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind !== 'command' || !msg.action) return;
    const reqId = msg.reqId || '';
    if (typeof onCommand !== 'function') {
      if (reqId) sendResponse(reqId, { ok: false, error: 'no command handler registered' });
      return;
    }
    try {
      const data = await onCommand(msg.action, msg.payload || {});
      if (reqId) sendResponse(reqId, { ok: true, data });
    } catch (e) {
      if (reqId) sendResponse(reqId, { ok: false, error: e?.message || String(e) });
    }
  }

  const handleDisconnect = () => {
    disconnected = true;
    if (typeof onParentDisconnect === 'function') {
      onParentDisconnect();
    }
  };

  if (hasIpc) {
    process.on('message', handleMessage);
    process.on('disconnect', handleDisconnect);
  }

  function detach() {
    if (!hasIpc) return;
    process.off('message', handleMessage);
    process.off('disconnect', handleDisconnect);
  }

  return {
    hasIpc,
    isConnected,
    sendReady: (snapshot) => send('ready', { snapshot }),
    sendStartupError: (errInfo) => send('startupError', errInfo),
    sendStateChanged: (change) => send('stateChanged', change),
    sendStopped: (info = {}) => send('stopped', info),
    detach,
  };
}

module.exports = { createCoreIpc };
