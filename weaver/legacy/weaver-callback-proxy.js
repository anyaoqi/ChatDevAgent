// 泛微 OA 群机器人「外部回调」中转服务 —— 第一阶段：只抓包，不处理
// 启动: node weaver-callback-proxy.js
// 回调地址填: http://192.168.2.19:17173/callback
//
// 行为：把 OA 推过来的请求方法、URL、请求头、请求体原样写入日志文件（JSONL），
//       同时打印到控制台；一律返回 200，不做任何业务处理。

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 17173);
const HOST = process.env.HOST || '0.0.0.0';
const LOG_DIR = process.env.LOG_DIR || path.join(process.env.TEMP || '.', 'weaver-callback');
const LOG_FILE = path.join(LOG_DIR, 'requests.jsonl');
const MAX_BODY = 5 * 1024 * 1024; // 5MB 上限，防止被撑爆

fs.mkdirSync(LOG_DIR, { recursive: true });

function appendLog(entry) {
  fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
}

const server = http.createServer((req, res) => {
  const chunks = [];
  let size = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) {
      aborted = true;
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    let parseError = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        parseError = e.message;
      }
    }

    const entry = {
      time: new Date().toISOString(),
      remote: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
      method: req.method,
      url: req.url,
      httpVersion: req.httpVersion,
      headers: req.headers,
      bodyBytes: size,
      bodyRaw: raw,
      bodyJson: parsed,
      bodyParseError: parseError,
      truncated: aborted,
    };

    try {
      appendLog(entry);
    } catch (e) {
      console.error('[ERROR] 写日志失败:', e.message);
    }

    console.log('='.repeat(70));
    console.log(`[${entry.time}] ${entry.method} ${entry.url}  from ${entry.remote}`);
    console.log('--- headers ---');
    console.log(JSON.stringify(entry.headers, null, 2));
    console.log('--- body (raw) ---');
    console.log(raw || '(empty)');
    if (parseError) console.log('--- body 解析失败 ---', parseError);
    console.log('='.repeat(70));

    // 第一阶段：先无脑返回成功，等看清 OA 的期望响应格式再调整
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 0, msg: 'ok' }));
  });

  req.on('error', (e) => {
    console.error('[ERROR] 读取请求失败:', e.message);
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[FATAL] 端口 ${PORT} 已被占用，换一个端口: PORT=17174 node weaver-callback-proxy.js`);
  } else {
    console.error('[FATAL]', e.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`泛微回调中转服务已启动`);
  console.log(`  监听: ${HOST}:${PORT}`);
  console.log(`  回调地址: http://192.168.2.19:${PORT}/callback`);
  console.log(`  日志文件: ${LOG_FILE}`);
  console.log('');
  console.log('等待 OA 回调请求... (Ctrl+C 停止)');
});
