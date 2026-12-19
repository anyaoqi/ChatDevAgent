/**
 * 聊天平台通道共享基础设施：
 * - 带超时的 fetch 封装（支持与外部 AbortSignal 组合）
 * - 按群/会话 ID 分片的串行发送队列（消除全局单一串行链队头阻塞，空队列自动回收）
 * - 流式分块限额读取响应字节（防止大图片/大文件无上限 arrayBuffer 内存溢出）
 */

function combineAbortSignals(signals) {
  const valid = signals.filter(Boolean);
  if (!valid.length) return undefined;
  if (valid.length === 1) return valid[0];
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(valid);
  }
  const controller = new AbortController();
  const onAbort = (src) => {
    try { controller.abort(src?.reason); } catch { controller.abort(); }
  };
  for (const s of valid) {
    if (s.aborted) {
      onAbort(s);
      return controller.signal;
    }
    s.addEventListener('abort', () => onAbort(s), { once: true });
  }
  return controller.signal;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const ms = Number(timeoutMs);
  if (!(ms > 0) || !Number.isFinite(ms)) {
    return fetch(url, options);
  }
  const timeoutSignal = AbortSignal.timeout(ms);
  const signal = combineAbortSignals([options?.signal, timeoutSignal]);
  return fetch(url, { ...options, signal });
}

function createKeyedSendQueue() {
  const queues = new Map();

  function enqueue(key, fn) {
    const k = String(key || '__default__');
    const prev = queues.get(k) || Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.catch(() => {});
    queues.set(k, tail);
    tail.finally(() => {
      if (queues.get(k) === tail) {
        queues.delete(k);
      }
    });
    return run;
  }

  return {
    enqueue,
    size: () => queues.size,
  };
}

function formatLimitMb(bytes) {
  return (bytes / 1048576).toFixed(1).replace(/\.0$/, '');
}

/**
 * 流式分块读取 HTTP 响应体积，超出 maxBytes 时立即 cancel 响应流防止内存溢出。
 * 兼容无 body reader 的测试桩响应（回退 arrayBuffer 后校验体积）。
 */
async function readResponseBytesWithLimit(res, maxBytes, label = '文件') {
  const limit = Number(maxBytes || 0);
  const rawLen = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : '';
  const declaredLen = rawLen ? Number(rawLen) : NaN;
  if (limit > 0 && Number.isFinite(declaredLen) && declaredLen > limit) {
    try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
    return {
      ok: false,
      tooLarge: true,
      bytes: declaredLen,
      error: `${label}超过大小上限（${formatLimitMb(declaredLen)}MB > ${formatLimitMb(limit)}MB）`,
    };
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (limit > 0 && total > limit) {
          try { await reader.cancel(); } catch { /* 忽略 */ }
          return {
            ok: false,
            tooLarge: true,
            bytes: total,
            error: `${label}超过大小上限（>${formatLimitMb(limit)}MB）`,
          };
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return { ok: true, buf: Buffer.concat(chunks, total) };
    } catch (e) {
      try { await reader.cancel(); } catch { /* 忽略 */ }
      throw e;
    }
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (limit > 0 && buf.length > limit) {
    return {
      ok: false,
      tooLarge: true,
      bytes: buf.length,
      error: `${label}超过大小上限（${formatLimitMb(buf.length)}MB > ${formatLimitMb(limit)}MB）`,
    };
  }
  return { ok: true, buf };
}

/**
 * 从 agentManager 中解析某通道当前应路由到的活跃 Agent ID：
 * - 自动过滤已停用（enabled === false）与草稿（draft === true）的连接
 * - 若 candidateUids 命中某个活跃连接的 uid，优先返回该连接
 * - 否则仅当恰好存在 1 个活跃绑定连接时兜底返回，避免静默落入已停用连接
 */
function resolveBoundAgentId(agentManager, channelId, candidateUids = []) {
  if (!agentManager || !channelId || typeof agentManager.load !== 'function') return '';
  const active = agentManager.load().filter((a) => (
    a && a.enabled !== false && !a.draft && Boolean(a.channels?.[channelId])
  ));
  if (!active.length) return '';
  const candidates = (Array.isArray(candidateUids) ? candidateUids : [candidateUids])
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);
  if (candidates.length > 0) {
    const exact = active.find((a) => {
      const uid = String(a.channels[channelId]?.uid ?? '').trim();
      return uid && candidates.includes(uid);
    });
    if (exact) return exact.id;
  }
  return active.length === 1 ? active[0].id : '';
}

module.exports = {
  fetchWithTimeout,
  createKeyedSendQueue,
  readResponseBytesWithLimit,
  resolveBoundAgentId,
};
