const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  buildDiagnosticArchive,
  isChatContentLogLine,
  readFileTailUtf8,
  tailPlainTextLog,
  summarizeJsonlMetadata,
} = require('./diagnostics');
const { CoreSupervisor } = require('./core-supervisor');

function makeTmpDir(prefix = 'chatdev-b4-desk-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readZipEntries(zipBuf) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? zlib.inflateRawSync(raw).toString('utf8') : raw.toString('utf8');
    entries.push({ name, content });
    offset = dataStart + compSize;
  }
  return entries;
}

test('diagnostics: 诊断包剔除聊天正文日志且保留正常系统日志', () => {
  const dir = makeTmpDir('chatdev-b4-diag-');
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const secretQ = '机密测试问题正文_DIAG_111';
  const secretA = '机密回复正文_DIAG_222';
  const secretH = '机密群历史正文_DIAG_333';

  try {
    fs.writeFileSync(path.join(logDir, 'service.log'), [
      '[启动] 核心服务已监听 17173',
      `[收到] 通道=weaver-oa 群=g1 触发人=张三 问题="${secretQ}"`,
      `[回答] ${secretA}`,
      '[去重/msgId] 通道=weaver-oa 跳过重复消息 rMsgId=m-123',
      `[历史] 通道=weaver-oa 群=g1 记录 李四: ${secretH}`,
    ].join('\n') + '\n', 'utf8');

    const archive = buildDiagnosticArchive({
      homeDir: dir,
      appVersion: '1.0.0',
      runtimeState: {
        status: 'running',
        pid: 1234,
        recentLogs: [
          { at: '2026-12-19T12:00:00.000Z', stream: 'stdout', text: '[启动] 正常日志' },
          { at: '2026-12-19T12:00:01.000Z', stream: 'stdout', text: `[收到] 通道=weaver-oa 群=g1 问题="${secretQ}"` },
          { at: '2026-12-19T12:00:02.000Z', stream: 'stdout', text: `[后台回答] ${secretA}` },
          { at: '2026-12-19T12:00:03.000Z', stream: 'stdout', text: '[去重/msgId] 通道=weaver-oa 跳过重复消息 rMsgId=m-999' },
        ],
      },
    });

    assert.equal(archive.ok, true);
    assert.equal(isChatContentLogLine('[去重/msgId] 通道=weaver-oa 跳过重复消息 rMsgId=m-1'), false);
    assert.equal(isChatContentLogLine(`[收到] 通道=weaver-oa 问题="${secretQ}"`), true);

    const entries = readZipEntries(archive.zipBuffer);
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      assert.ok(!entry.content.includes(secretQ), `${entry.name} 不应包含问题原文`);
      assert.ok(!entry.content.includes(secretA), `${entry.name} 不应包含回复原文`);
      assert.ok(!entry.content.includes(secretH), `${entry.name} 不应包含历史原文`);
    }
    const supLog = entries.find((e) => e.name === 'logs-sanitized/supervisor-recent.log');
    assert.ok(supLog, '应保留 supervisor-recent.log');
    assert.ok(supLog.content.includes('[启动] 正常日志'));
    assert.ok(supLog.content.includes('[去重/msgId]'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('diagnostics: readFileTailUtf8/tailPlainTextLog/summarizeJsonlMetadata 仅读取大文件尾部', () => {
  const dir = makeTmpDir('chatdev-b4-tail-');
  try {
    const bigLog = path.join(dir, 'big.log');
    const filler = `${'A'.repeat(200)}\n`;
    const bigContent = filler.repeat(6000) + '[尾部] tail-sentinel-line\n'; // > 1.2MB
    fs.writeFileSync(bigLog, bigContent, 'utf8');

    const tail = readFileTailUtf8(bigLog, 64 * 1024);
    assert.ok(tail.length <= 64 * 1024);
    assert.ok(tail.includes('[尾部] tail-sentinel-line'));

    const plainTail = tailPlainTextLog(bigLog, 5);
    assert.ok(plainTail.includes('[尾部] tail-sentinel-line'));

    const bigJsonl = path.join(dir, 'big.jsonl');
    const oldRec = JSON.stringify({ ts: '2026-01-01', stage: 'old', ok: true, padding: 'X'.repeat(300) }) + '\n';
    const lastRec = JSON.stringify({ ts: '2026-12-19', stage: 'tail_stage', ok: true, question: '不应导出' }) + '\n';
    fs.writeFileSync(bigJsonl, oldRec.repeat(4000) + lastRec, 'utf8'); // > 1.2MB

    const meta = summarizeJsonlMetadata(bigJsonl, 5);
    assert.equal(meta.length, 5);
    assert.equal(meta[meta.length - 1].stage, 'tail_stage');
    assert.equal(meta[meta.length - 1].question, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CoreSupervisor: 日志高频输出被节流合并，状态切换立即发出且 stop 清理定时器', async () => {
  const dir = makeTmpDir('chatdev-b4-sup-');
  try {
    const sup = new CoreSupervisor({ homeDir: dir, stateEmitThrottleMs: 120 });
    let emitCount = 0;
    sup.on('state', () => { emitCount += 1; });

    for (let i = 0; i < 50; i++) {
      sup._pushLog('stdout', `line-${i}`);
    }
    assert.equal(emitCount, 0, '节流窗口内不应立即同步广播 50 次');
    assert.ok(sup._stateEmitTimer, '应已安排节流定时器');

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(emitCount, 1, '50 条日志应被合并为 1 次 trailing 广播');

    // 状态迁移立即发出
    sup.status = 'running';
    sup.markPendingRestart();
    assert.equal(emitCount, 2, 'markPendingRestart 应立即触发 state 广播');

    // 再次排队日志后 stop 应清理定时器且不泄露额外日志广播
    sup._pushLog('stdout', 'before-stop');
    assert.ok(sup._stateEmitTimer);
    await sup.stop({ force: true });
    assert.equal(sup._stateEmitTimer, null, 'stop 后应已清理节流定时器');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
