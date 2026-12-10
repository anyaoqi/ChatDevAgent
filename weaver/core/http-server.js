const http = require('node:http');

function createHttpServer(config, localApiHandler) {
  const webhookRoutes = new Map();
  const webhookPrefixRoutes = new Map();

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

    req.on('data', (c) => {
      size += c.length;
      if (size > config.maxBodyBytes) req.destroy();
      else chunks.push(c);
    });

    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }

      const pathname = String(req.url || '/').split('?')[0];

      // 1. 本机 API（供 MCP 与本地脚本调用，仅限 127.0.0.1 / ::1）
      if (pathname.startsWith('/local/')) {
        try {
          await localApiHandler(req, res, body);
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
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

  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE'
      ? `[FATAL] 端口 ${config.port} 被占用，请先停掉旧进程或在 weaver/.env 修改 PORT`
      : `[FATAL] ${e.message}`);
    process.exit(1);
  });

  function listen() {
    return new Promise((resolve) => {
      server.listen(config.port, config.host, () => resolve());
    });
  }

  function close() {
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    server,
    registerWebhook,
    unregisterWebhook,
    listWebhookRoutes: () => [
      ...webhookRoutes.keys(),
      ...[...webhookPrefixRoutes.keys()].map((p) => `${p}*`),
    ],
    listen,
    close,
  };
}

module.exports = { createHttpServer };
