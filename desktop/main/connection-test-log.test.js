const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectConnectionTestLogs } = require('./connection-test-log');

function makeTmpDir(prefix = 'chatdev-conn-test-log-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('connection-test-log: 监听期间所有日志均无消息记录时判定为失败（no_message_in_logs）', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_000_000;
    // 写入一条早于 since 的旧日志，不应干扰本次判定
    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since - 10_000).toISOString(),
        channel: 'weaver-oa',
        stage: 'accepted',
        pathname: '/webhook/weaver-oa/dev-a',
        agentId: 'dev-a',
      },
    ]);
    writeJsonl(path.join(dir, 'agent-replies.jsonl'), [
      {
        time: new Date(since - 5_000).toISOString(),
        channel: 'weaver-oa',
        agentId: 'dev-a',
        scid: '100',
        from: 'u1',
        question: '旧消息',
        pushed: true,
        agentError: null,
        pushError: null,
      },
    ]);

    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: { recentEvents: [], queue: { running: [], pending: [] }, backgroundWatches: [] },
      recentLogs: [],
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'no_message_in_logs');
    assert.equal(res.receivedMessage, false);
    assert.equal(res.repliedToGroup, false);
    assert.ok(res.hints.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: 收到入站且非错误成功回复到群时判定为成功（recentEvents 与 agent-replies.jsonl 双路径）', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_100_000;

    // 路径 A：通过 recentEvents（同一 traceId 下既有 verify_capture 又有成功 push）
    const resEvents = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: {
        recentEvents: [
          {
            ts: since + 1500,
            traceId: 'tr-1',
            stage: 'push',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            pushStatus: 'pushed',
            summary: '已原路回推至来源会话',
          },
          {
            ts: since + 500,
            traceId: 'tr-1',
            stage: 'verify_capture',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            capture: {
              traceId: 'tr-1',
              channel: 'weaver-oa',
              agentId: 'dev-a',
              chatId: '200',
              senderId: 'u1',
              senderName: '张三',
              mentioned: true,
              textPreview: '测试连接',
            },
          },
        ],
        queue: { running: [], pending: [] },
      },
      recentLogs: [],
    });
    assert.equal(resEvents.status, 'success');
    assert.equal(resEvents.receivedMessage, true);
    assert.equal(resEvents.repliedToGroup, true);
    assert.equal(resEvents.capture?.senderName, '张三');

    // 路径 B：recentEvents 为空，通过 agent-requests.jsonl + agent-replies.jsonl 判定
    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since + 400).toISOString(),
        channel: 'weaver-oa',
        stage: 'accepted',
        pathname: '/webhook/weaver-oa/dev-a',
        agentId: 'dev-a',
        chatId: '200',
        senderId: 'u1',
      },
    ]);
    writeJsonl(path.join(dir, 'agent-replies.jsonl'), [
      {
        time: new Date(since + 1800).toISOString(),
        channel: 'weaver-oa',
        agentId: 'dev-a',
        scid: '200',
        from: 'u1',
        question: '测试连接',
        answer: '收到，一切正常',
        pushed: true,
        agentError: null,
        pushError: null,
        elapsedMs: 1200,
      },
    ]);

    const resDisk = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: { recentEvents: [], queue: { running: [], pending: [] } },
      recentLogs: [],
    });
    assert.equal(resDisk.status, 'success');
    assert.equal(resDisk.receivedMessage, true);
    assert.equal(resDisk.repliedToGroup, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: 收到入站但 agentError 触发错误兜底回推（pushed=true）绝不误判为成功', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_200_000;
    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since + 300).toISOString(),
        channel: 'weaver-oa',
        stage: 'accepted',
        pathname: '/webhook/weaver-oa/dev-a',
        agentId: 'dev-a',
      },
    ]);
    writeJsonl(path.join(dir, 'agent-replies.jsonl'), [
      {
        time: new Date(since + 1400).toISOString(),
        channel: 'weaver-oa',
        agentId: 'dev-a',
        scid: '200',
        from: 'u1',
        question: '你好',
        answer: '',
        pushed: true,
        agentError: 'Mira CLI 未响应',
        pushError: null,
        elapsedMs: 1000,
      },
    ]);

    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: {
        recentEvents: [
          {
            ts: since + 1450,
            traceId: 'tr-err',
            stage: 'push',
            level: 'error',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            pushStatus: 'pushed',
            pushError: 'Mira CLI 未响应',
            summary: '调用失败：Mira CLI 未响应',
          },
          {
            ts: since + 350,
            traceId: 'tr-err',
            stage: 'verify_capture',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            capture: { traceId: 'tr-err', mentioned: true, senderId: 'u1' },
          },
        ],
        queue: { running: [], pending: [] },
      },
      recentLogs: [],
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'agent_error');
    assert.equal(res.receivedMessage, true);
    assert.equal(res.repliedToGroup, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: 监听前已启动的旧任务在 since 之后回推，绝不误判为本次测试成功', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_300_000;
    writeJsonl(path.join(dir, 'agent-replies.jsonl'), [
      {
        time: new Date(since + 2000).toISOString(),
        channel: 'weaver-oa',
        agentId: 'dev-a',
        scid: '200',
        from: 'u_old',
        question: '监听前发起的慢任务',
        answer: '完成',
        pushed: true,
        agentError: null,
        pushError: null,
        elapsedMs: 30_000, // 启动时间 = since - 28s
      },
    ]);

    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: {
        recentEvents: [
          {
            ts: since + 2050,
            traceId: 'tr-old',
            stage: 'push',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            pushStatus: 'pushed',
            summary: '已原路回推至来源会话',
          },
          {
            ts: since - 28_000,
            traceId: 'tr-old',
            stage: 'inbound',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
          },
        ],
        queue: { running: [], pending: [] },
      },
      recentLogs: [],
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'no_message_in_logs');
    assert.equal(res.receivedMessage, false);
    assert.equal(res.repliedToGroup, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: OA 回调被拒绝（rejected_secret / rejected_uid_mismatch）精准归因失败', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_400_000;
    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since + 500).toISOString(),
        channel: 'weaver-oa',
        stage: 'rejected_secret',
        pathname: '/webhook/weaver-oa/dev-a',
        agentId: 'dev-a',
        code: 401,
      },
    ]);

    const resSecret = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: { recentEvents: [], queue: { running: [], pending: [] } },
      recentLogs: [],
    });
    assert.equal(resSecret.status, 'failed');
    assert.equal(resSecret.reasonCode, 'callback_rejected');
    assert.match(resSecret.detail || '', /Secret/i);

    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since + 800).toISOString(),
        channel: 'weaver-oa',
        stage: 'rejected_uid_mismatch',
        pathname: '/webhook/weaver-oa/dev-a',
        agentId: 'dev-a',
        expectedUid: '10001',
        actualUid: '99999',
      },
    ]);

    const resUid = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: { recentEvents: [], queue: { running: [], pending: [] } },
      recentLogs: [],
    });
    assert.equal(resUid.status, 'failed');
    assert.equal(resUid.reasonCode, 'callback_rejected');
    assert.match(resUid.detail || '', /10001/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: PUSH_ENABLED=0（pushStatus=skipped）判定为失败', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_500_000;
    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'dingtalk',
      agentId: 'dt-bot',
      since,
      snapshot: {
        recentEvents: [
          {
            ts: since + 900,
            traceId: 'tr-skip',
            stage: 'push',
            level: 'info',
            channel: 'dingtalk',
            agentId: 'dt-bot',
            chatId: 'c1',
            pushStatus: 'skipped',
            summary: '按配置跳过回推（PUSH_ENABLED=0）',
          },
          {
            ts: since + 200,
            traceId: 'tr-skip',
            stage: 'verify_capture',
            level: 'info',
            channel: 'dingtalk',
            agentId: 'dt-bot',
            chatId: 'c1',
            capture: { traceId: 'tr-skip', mentioned: true, senderId: 'u1' },
          },
        ],
        queue: { running: [], pending: [] },
      },
      recentLogs: [],
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'push_disabled');
    assert.equal(res.receivedMessage, true);
    assert.equal(res.repliedToGroup, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: 收到入站且任务仍在队列运行中返回 processing', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_600_000;
    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'dev-a',
      webhookPath: '/webhook/weaver-oa/dev-a',
      since,
      snapshot: {
        recentEvents: [
          {
            ts: since + 600,
            traceId: 'tr-run',
            stage: 'running',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            summary: '开始调用本地 Bot：帮我测试一下',
          },
          {
            ts: since + 400,
            traceId: 'tr-run',
            stage: 'verify_capture',
            level: 'info',
            channel: 'weaver-oa',
            agentId: 'dev-a',
            chatId: '200',
            capture: { traceId: 'tr-run', mentioned: true, senderId: 'u1', textPreview: '帮我测试一下' },
          },
        ],
        queue: {
          runningCount: 1,
          pendingCount: 0,
          running: [
            { channel: 'weaver-oa', chatId: '200', agentId: 'dev-a', startedAt: since + 600, summary: '帮我测试一下' },
          ],
          pending: [],
        },
      },
      recentLogs: [],
    });

    assert.equal(res.status, 'processing');
    assert.equal(res.reasonCode, 'in_progress');
    assert.equal(res.receivedMessage, true);
    assert.equal(res.repliedToGroup, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connection-test-log: 识别 OA 缺少回调参数映射的残缺报文（missing_callback_fields）', () => {
  const dir = makeTmpDir();
  try {
    const since = 1_700_000_500_000;
    writeJsonl(path.join(dir, 'agent-requests.jsonl'), [
      {
        time: new Date(since + 400).toISOString(),
        channel: 'weaver-oa',
        stage: 'missing_callback_fields',
        pathname: '/webhook/weaver-oa/oa-bot',
        agentId: 'oa-bot',
        eventType: null,
        chatId: '',
        senderId: '',
        robotUid: '1797836191700024462',
        robotName: '测试机器人2',
        hasRobotToken: true,
        bodyBytes: 207,
        bodyKeys: ['dbgRequestId', 'robotCid', 'robotName', 'robotToken', 'robotUid'],
      },
    ]);

    const res = inspectConnectionTestLogs({
      logDir: dir,
      channel: 'weaver-oa',
      agentId: 'oa-bot',
      webhookPath: '/webhook/weaver-oa/oa-bot',
      since,
      snapshot: { recentEvents: [], queue: { running: [], pending: [] } },
      recentLogs: [],
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'missing_callback_fields');
    assert.equal(res.receivedMessage, false);
    assert.match(res.summary, /缺少事件类型与消息内容/);
    assert.ok(res.hints.some((h) => h.includes('事件类型')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
