const http = require('node:http');

function createHttpServer(config, localApiHandler) {
  const webhookRoutes = new Map();
  const webhookPrefixRoutes = new Map();
  let draining = false;

  function registerWebhook(pathname, handler) {
    const clean = String(pathname || '/').split('?')[0];
    if (clean.endsWith('/*')) {
      webhookPrefixRoutes.set(clean.slice(0, -1), handler);
    } else {
      webhookRoutes.set(clean, handler);
    }
  }

  function unregisterWebhook(pathname) {
    const clean = String(pathname || '/').split('?')[0];
    if (clean.endsWith('/*')) {
      webhookPrefixRoutes.delete(clean.slice(0, -1));
    } else {
      webhookRoutes.delete(clean);
    }
  }

  function matchWebhook(pathname) {
    const exact = webhookRoutes.get(pathname);
    if (exact) return exact;
    for (const [prefix, handler] of webhookPrefixRoutes) {
      if (pathname.startsWith(prefix)) return handler;
    }
    return null;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    let bodyTooLarge = false;

    req.on('data', (c) => {
      if (bodyTooLarge) return;
      size += c.length;
      if (size > config.maxBodyBytes) {
        bodyTooLarge = true;
        chunks.length = 0;
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ ok: false, code: 413, error: 'request body too large' }));
        }
        req.destroy();
      } else {
        chunks.push(c);
      }
    });

    req.on('end', async () => {
      if (bodyTooLarge || res.writableEnded) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }

      const pathname = String(req.url || '/').split('?')[0];

      // 1. 本机 API（供 MCP 与本地脚本调用，仅限 127.0.0.1 / ::1）
      if (pathname.startsWith('/local/')) {
        try {
          await localApiHandler(req, res, body);
        } catch (e) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        }
        return;
      }

      if (draining) {
        if (!res.headersSent) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ code: 503, msg: 'server shutting down' }));
        }
        return;
      }

      // 2. 已注册的聊天平台 Webhook 路由（精确路由优先，其次前缀路由）
      const handler = matchWebhook(pathname);
      if (handler) {
        try {
          await handler(req, res, { raw, body, pathname });
        } catch (e) {
          console.error(`[ERROR] Webhook ${pathname} 处理异常:`, e.message);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 500, msg: e.message }));
          }
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 404, msg: `No route for ${pathname}` }));
    });

    req.on('error', (e) => console.error('[ERROR] 读取请求失败:', e.message));
  });
  server.headersTimeout = 30000;
  server.requestTimeout = 60000;

  let listening = false;
  server.on('error', (e) => {
    // 监听成功之后的运行时服务器异常仅记日志；启动阶段错误交由 listen() reject 统一上报
    if (listening) {
      console.error(`[ERROR] HTTP 服务异常: ${e.message}`);
    }
  });

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        listening = true;
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.port, config.host);
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!listening) return resolve();
      listening = false;
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  return {
    server,
    registerWebhook,
    unregisterWebhook,
    setDraining: (val = true) => { draining = Boolean(val); },
    listWebhookRoutes: () => [
      ...webhookRoutes.keys(),
      ...[...webhookPrefixRoutes.keys()].map((p) => `${p}*`),
    ],
    listen,
    close,
  };
}

module.exports = { createHttpServer };
