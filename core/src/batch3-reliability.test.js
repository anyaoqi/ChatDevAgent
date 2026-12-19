const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { safeAtomicWriteFile, makeChatKey } = require('./utils');
const { parseEnvContent } = require('./env-parser');
const { createStorage } = require('./storage');
const { createProductStore } = require('./product');
const { createHttpServer } = require('./http-server');
const { createKeyedSendQueue, readResponseBytesWithLimit } = require('../../channels/shared');
const { createOaClient } = require('../../channels/weaver-oa/client');
const { _internal: feishuInternal } = require('../../channels/feishu/index');
const { _internal: wecomInternal } = require('../../channels/wecom/index');
const { TOOLS, executeTool, createMcpSession } = require('../../ai/plugin/mcp/weaver-mcp');
const miraRunner = require('../../ai/runners/mira');
const openbotRunner = require('../../ai/runners/openbot');
const orcaRunner = require('../../ai/runners/orca');

function makeTmpDir(prefix = 'chatdev-b3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestStorageConfig(dir) {
  return {
    dataDir: path.join(dir, 'data'),
    logDir: path.join(dir, 'logs'),
    promptDir: path.join(dir, 'prompts'),
    imageDir: path.join(dir, 'images'),
    fileDir: path.join(dir, 'files'),
    reqLog: path.join(dir, 'logs', 'req.jsonl'),
    replyLog: path.join(dir, 'logs', 'reply.jsonl'),
    sessionFile: path.join(dir, 'data', 'sessions.json'),
    historyFile: path.join(dir, 'data', 'history.json'),
    sessionIdleMs: 3600000,
    dedupeWindowMs: 5000,
    historyEnabled: true,
    historyMaxMessages: 100,
    historyMaxAgeMs: 3600000,
    historyItemMaxChars: 200,
    historyMaxPromptChars: 4000,
    historyTriggerWords: [],
    historyAlways: false,
    historyShortMessageChars: 0,
    historyNoInfoWords: [],
  };
}

test('utils.safeAtomicWriteFile 原子落盘且不遗留 tmp 临时文件', () => {
  const dir = makeTmpDir('chatdev-b3-atomic-');
  try {
    const file = path.join(dir, 'nested', 'state.json');
    safeAtomicWriteFile(file, '{"ok":1}\n');
    safeAtomicWriteFile(file, Buffer.from('{"ok":2}\n', 'utf8'));
    assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":2}\n');
    const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp.'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('env-parser 单遍反转义保留 Windows 路径与 字面量\\\\n', () => {
  const parsed = parseEnvContent([
    'WIN_PATH="C:\\\\Users\\\\dev\\\\repo"',
    'ESCAPED_LITERAL="line1\\\\nline2"',
    'REAL_NEWLINE="a\\nb"',
  ].join('\n'));
  assert.equal(parsed.WIN_PATH, 'C:\\Users\\dev\\repo');
  assert.equal(parsed.ESCAPED_LITERAL, 'line1\\nline2');
  assert.equal(parsed.REAL_NEWLINE, 'a\nb');
});

test('storage: @chatroom 会话准确重置且 flush() 立即刷新防抖脏数据', () => {
  const dir = makeTmpDir('chatdev-b3-store-');
  try {
    const cfg = makeTestStorageConfig(dir);
    const st = createStorage(cfg);
    st.rememberSession('wechat', '123456@chatroom', 'sess-1', 'dev-a');
    st.rememberSession('wechat', '999999@chatroom', 'sess-2', 'dev-a');
    st.rememberMessage('weaver-oa', 'group-1', '张三', '你好');
    st.flush();

    const persistedHist = JSON.parse(fs.readFileSync(cfg.historyFile, 'utf8'));
    assert.equal(persistedHist[makeChatKey('weaver-oa', 'group-1')].length, 1);

    const res = st.resetSessions({ channel: 'wechat', chatId: '123456@chatroom' });
    assert.equal(res.removedCount, 1);
    assert.equal(st.currentSession('wechat', '123456@chatroom', 'dev-a'), null);
    assert.equal(st.currentSession('wechat', '999999@chatroom', 'dev-a'), 'sess-2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('product.findSimilar 同时尊重 opts 与 input 中的 limit/threshold', () => {
  const dir = makeTmpDir('chatdev-b3-prod-');
  try {
    const store = createProductStore({ productReqsFile: path.join(dir, 'reqs.json') });
    store.create({ title: '导出订单报表增加店铺筛选', project: 'MDM' });
    store.create({ title: '导出订单报表支持按状态筛选', project: 'MDM' });
    store.create({ title: '导出订单报表增加时间筛选', project: 'MDM' });

    const limitedViaOpts = store.findSimilar({ title: '导出订单报表筛选' }, { limit: 1, threshold: 0.2 });
    assert.equal(limitedViaOpts.length, 1);
    const limitedViaInput = store.findSimilar({ title: '导出订单报表筛选', limit: 2, threshold: 0.99 });
    assert.equal(limitedViaInput.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('http-server: setDraining(true) 拒收外部回调并保持 /local/health；超限请求体返回 413', async () => {
  const net = require('node:net');
  const freePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const srv = createHttpServer({
    host: '127.0.0.1',
    port: freePort,
    maxBodyBytes: 48,
    defaultChannel: 'weaver-oa',
  }, async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  srv.registerWebhook('/webhook/test', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });

  await srv.listen();
  try {
    const bigRes = await fetch(`http://127.0.0.1:${freePort}/webhook/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(200) }),
    });
    assert.equal(bigRes.status, 413);

    srv.setDraining(true);
    const drainWebhook = await fetch(`http://127.0.0.1:${freePort}/webhook/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
    });
    assert.equal(drainWebhook.status, 503);

    const localHealth = await fetch(`http://127.0.0.1:${freePort}/local/health`);
    assert.equal(localHealth.status, 200);
  } finally {
    await srv.close();
  }
});

test('channels/shared: 分片发信队列跨群互不阻塞，流式限额读取在超限后立即 cancel', async () => {
  const queue = createKeyedSendQueue();
  const order = [];
  let releaseSlow;
  const slowDone = new Promise((r) => { releaseSlow = r; });

  const pSlow = queue.enqueue('chat-slow', async () => {
    await slowDone;
    order.push('slow');
  });
  const pFast = queue.enqueue('chat-fast', async () => {
    order.push('fast');
  });
  await pFast;
  assert.deepEqual(order, ['fast']);
  releaseSlow();
  await pSlow;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['fast', 'slow']);
  assert.equal(queue.size(), 0);

  let canceled = false;
  const bigStreamRes = {
    headers: new Headers(),
    body: new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        canceled = true;
      },
    }),
  };
  const readRes = await readResponseBytesWithLimit(bigStreamRes, 1500, '测试文件');
  assert.equal(readRes.ok, false);
  assert.equal(readRes.tooLarge, true);
  assert.equal(canceled, true);
});

test('channels/weaver-oa/client: signSecret="" 时显式关闭加签且不回退全局密钥', async (t) => {
  const requests = [];
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (url, opts) => {
    requests.push({ url: String(url), opts });
    if (String(url).includes('/oauth2/authorize')) {
      return new Response(JSON.stringify({ code: 'auth-code' }), { status: 200 });
    }
    if (String(url).includes('/oauth2/access_token')) {
      return new Response(JSON.stringify({ accessToken: 'tk-123', expires_in: 7200 }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 200, msg: 'ok' }), { status: 200 });
  };

  const client = createOaClient(
    { imageDir: os.tmpdir(), fileDir: os.tmpdir(), maxDownloadFileBytes: 1024 * 1024 },
    {
      authBase: 'https://oa.example.test',
      apiBase: 'https://oa.example.test',
      corpid: 'corp1',
      appKey: 'key1',
      appSecret: 'sec1',
      robotWebhookToken: 'global-tok',
      robotSignSecret: 'GLOBAL_SECRET_SHOULD_NOT_BE_USED',
      useSendGroupMsg: false,
      enableMarkdown: true,
    },
    {
      getEffectivePushUserUid: () => 'uid-1',
      getEffectiveTenantKey: () => 'tenant-1',
    },
  );

  await client.pushToGroup('hello', 'conn-tok', [], { signSecret: '' });
  const sendReq = requests.find((r) => r.url.includes('/robot/sendMsg'));
  assert.ok(sendReq);
  assert.equal(sendReq.url.includes('sign='), false);
});

test('channels/feishu & wecom: 飞书仅命中机器人 open_id 触发，企微正确解密 32 字节 PKCS#7 AES-256-CBC 媒体', () => {
  const otherMentionEvent = {
    sender: { sender_id: { open_id: 'ou_user1' }, sender_type: 'user' },
    message: {
      chat_id: 'oc_1',
      chat_type: 'group',
      message_id: 'om_1',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 请问进度如何' }),
      mentions: [{ key: '@_user_1', name: 'Alice', id: { open_id: 'ou_alice' } }],
    },
  };
  const ignored = feishuInternal.parseFeishuEvent(otherMentionEvent, 'ou_bot');
  assert.equal(ignored.mentioned, false);
  assert.equal(ignored.text, '@Alice 请问进度如何');

  const botMentionEvent = {
    ...otherMentionEvent,
    message: {
      ...otherMentionEvent.message,
      mentions: [{ key: '@_user_1', name: 'MyBot', id: { open_id: 'ou_bot' } }],
    },
  };
  const triggered = feishuInternal.parseFeishuEvent(botMentionEvent, 'ou_bot');
  assert.equal(triggered.mentioned, true);
  assert.equal(triggered.text, '请问进度如何');

  // 构造 WeCom 32 字节块大小 PKCS#7 填充的 AES-256-CBC 密文
  const key = crypto.randomBytes(32);
  const aesKeyB64 = key.toString('base64').replace(/=+$/, '');
  const iv = key.subarray(0, 16);
  const plain = Buffer.from('PNG_WECOM_MEDIA_TEST_OK', 'utf8');
  const padLen = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);

  const decrypted = wecomInternal.decryptWecomAes256Cbc(encrypted, aesKeyB64);
  assert.deepEqual(decrypted, plain);
});

test('weaver-mcp: Buffer 分片解析含多头与中文载荷、对称回复 Content-Length、异常 JSON 回 -32700、EOF 等候在途请求及 wt_open isError', async (t) => {
  const oaTool = TOOLS.find((x) => x.name === 'oa_send_group_message');
  assert.ok(oaTool.inputSchema.properties.channel);

  const outputs = [];
  let exited = false;
  let resolveSlowTool;
  const slowToolGate = new Promise((r) => { resolveSlowTool = r; });

  const session = createMcpSession({
    write: (s) => outputs.push(s),
    onIdleExit: () => { exited = true; },
    exec: async (name) => {
      if (name === 'slow_op') {
        await slowToolGate;
        return { text: '{"ok":true}', isError: false };
      }
      return { text: '{"ok":false}', isError: true };
    },
  });

  const payloadObj = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_op', arguments: { note: '中文多字节校验🚀' } } };
  const bodyBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const frameBuf = Buffer.concat([
    Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${bodyBuf.length}\r\n\r\n`, 'utf8'),
    bodyBuf,
  ]);

  // 故意在多字节 UTF-8 字符中间切分到达的 Buffer，验证不会因 UTF-8 截断出错
  const splitAt = frameBuf.length - 8;
  session.pushChunk(frameBuf.subarray(0, splitAt));
  assert.equal(session.getInFlightCount(), 0);
  session.pushChunk(frameBuf.subarray(splitAt));
  assert.equal(session.getInFlightCount(), 1);

  // 输入非法 JSON 时返回 -32700 Parse error
  const badBody = Buffer.from('{bad', 'utf8');
  session.pushChunk(Buffer.from(`Content-Length: ${badBody.length}\r\n\r\n`, 'utf8'));
  session.pushChunk(badBody);

  // stdin 提前 EOF 时必须等在途工具完成后才退出
  session.end();
  assert.equal(exited, false);
  resolveSlowTool();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(exited, true);
  assert.ok(outputs.some((o) => o.includes('-32700')));
  assert.ok(outputs.some((o) => o.startsWith('Content-Length:') && o.includes('"id":1')));

  // 验证 wt_open HTTP 502 时返回 isError: true 且保留 JSON 内容
  const server = http.createServer((_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'merge_conflict', conflictFiles: ['a.js'] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origUrl = process.env.WEAVER_LOCAL_URL;
  const origTok = process.env.CHATDEV_LOCAL_TOKEN;
  t.after(() => {
    if (origUrl === undefined) delete process.env.WEAVER_LOCAL_URL;
    else process.env.WEAVER_LOCAL_URL = origUrl;
    if (origTok === undefined) delete process.env.CHATDEV_LOCAL_TOKEN;
    else process.env.CHATDEV_LOCAL_TOKEN = origTok;
    server.close();
  });
  process.env.WEAVER_LOCAL_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.CHATDEV_LOCAL_TOKEN = 'test-tok';
  const wtRes = await executeTool('wt_merge_test', { taskId: 'T1' });
  assert.equal(wtRes.isError, true);
  assert.ok(wtRes.text.includes('merge_conflict'));
});

test('AI runners: mira parsePositiveSeq、orca orcaCliPath/旧回复防重放、openbot 不发送原始 JSON stdout', async () => {
  // 1. Mira parsePositiveSeq 修复 Number(null)===0 问题
  assert.equal(miraRunner._internal.parsePositiveSeq(null), null);
  assert.equal(miraRunner._internal.parsePositiveSeq(0), null);
  assert.equal(miraRunner._internal.parsePositiveSeq('42'), 42);
  const tracker = miraRunner._internal.createChatEventTracker({
    reqSeq: 100,
    target: { room: 'r1', assistantUid: 'ai-dev' },
  });
  const dispatchOutcome = tracker.processEvent({
    kind: 'message',
    seq: 101,
    by: 'ai-dev',
    reply: null,
    card: { type: 'dispatch', said: '正在排查中' },
  });
  assert.equal(dispatchOutcome?.action, 'dispatched');

  // 2. Orca 配置 orcaCliPath 生效 & 仅提取基线之后的新回复
  const orcaOpts = orcaRunner._internal.resolveOrcaOptions({ orcaCliPath: 'D:\\Tools\\custom-orca.exe' });
  assert.equal(orcaOpts.bin, 'D:\\Tools\\custom-orca.exe');
  const baseline = orcaRunner._internal.buildReadBaseline({
    messages: [{ id: 'm1', role: 'assistant', text: '上一轮旧回复' }],
  });
  const staleOnly = orcaRunner._internal.extractAssistantReply({
    messages: [{ id: 'm1', role: 'assistant', text: '上一轮旧回复' }],
  }, baseline);
  assert.equal(staleOnly, '');
  const freshReply = orcaRunner._internal.extractAssistantReply({
    messages: [
      { id: 'm1', role: 'assistant', text: '上一轮旧回复' },
      { id: 'm2', role: 'user', text: '新问题' },
      { id: 'm3', role: 'assistant', text: '本轮新回复' },
    ],
  }, baseline);
  assert.equal(freshReply, '本轮新回复');

  // 3. OpenBot JSON 解析后 text 为空时不再将原始 JSON stdout 发给群聊
  const dir = makeTmpDir('chatdev-b3-openbot-');
  try {
    const cliFile = path.join(dir, 'openbot-cli.mjs');
    fs.writeFileSync(cliFile, `process.stdout.write(JSON.stringify({ status: 'completed', answer: '' }));`, 'utf8');
    const obRes = await openbotRunner.run('hello', '', null, [], {
      openbotCliPath: cliFile,
      openbotAgent: 'demo-bot',
      agentTimeoutMs: 30000,
    });
    assert.equal(obRes.ok, false);
    assert.match(obRes.error, /未返回可回推文本/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
