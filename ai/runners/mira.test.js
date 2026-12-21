const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mira = require('./mira');
const {
  createChatEventTracker,
  createBackgroundWatchTracker,
  formatCards,
  formatAskDetails,
  parseChoiceIndices,
  resolveChoiceReplyAnnotation,
  makeChoiceKey,
  upsertPersistedWatch,
  loadPersistedWatches,
  pendingChoices,
  activeWatches,
  isPermanentWaitError,
  resolveWaitRetryTiming,
  computeWaitRetryDelayMs,
} = mira._internal;

const TARGET = {
  assistant: 'dev-agent',
  assistantUid: 'ai-dev-agent',
  room: 'dm-ai-dev-agent+usr_test',
  asUid: 'usr_test',
  chatDir: '',
};

test('createBackgroundWatchTracker: asking 轮次与线程内 assist(done) 不提前退出，直到最终 task-end(done) 才收尾且不双推', () => {
  const tracker = createBackgroundWatchTracker({
    dispatchSeq: 64,
    reqSeq: 61,
    target: TARGET,
    requirePublicTag: false,
  });

  // 第 1 轮：task-end(asking) 弹出确认卡片 -> 推送提问，但 done 必须为 false
  const s74 = tracker.processEvent({
    seq: 74,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 61,
    text: '两个任务分析完成，请确认分支基线。',
    card: { type: 'task-end', state: 'asking', record: 64, session: 'claude:s1' },
    cards: [{ id: 'c1', title: '分支策略确认' }],
  });
  assert.equal(s74.emit.text, '两个任务分析完成，请确认分支基线。');
  assert.equal(s74.done, false);

  // 同轮紧随其后的线程内 assist(done) 与更新后的 task-end(asking) -> 均不得退出
  const s75 = tracker.processEvent({
    seq: 75,
    kind: 'message',
    by: 'ai-dev-agent',
    thread: 64,
    text: '我已完成只读分析，具体方案如下。',
    card: { type: 'assist', state: 'done', session: 'claude:s1' },
  });
  assert.equal(s75.emit.text, '我已完成只读分析，具体方案如下。');
  assert.equal(s75.done, false);

  const s76 = tracker.processEvent({
    seq: 76,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 61,
    text: '我已完成只读分析，具体方案如下。',
    card: { type: 'task-end', state: 'asking', record: 64, session: 'claude:s1' },
  });
  assert.equal(s76.emit, undefined);
  assert.equal(s76.done, false);

  // 最终轮：用户确认后，Mira 先发线程内 assist(done)，紧接着发同正文 task-end(done)
  const finalText = '两个任务已全部开发完成、解决冲突并成功提测 ✅';
  const s96 = tracker.processEvent({
    seq: 96,
    kind: 'message',
    by: 'ai-dev-agent',
    thread: 64,
    reply: 88,
    text: finalText,
    card: { type: 'assist', state: 'done', session: 'claude:s1' },
  });
  assert.equal(s96.emit.text, finalText);
  assert.equal(s96.done, false);

  const s97 = tracker.processEvent({
    seq: 97,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 88,
    text: finalText,
    card: { type: 'task-end', state: 'done', record: 64, session: 'claude:s1' },
  });
  // 同正文已被 s96 推送过，s97 不再重复 emit，但负责干净结束监听
  assert.equal(s97.emit, undefined);
  assert.equal(s97.done, true);
});

test('createChatEventTracker: 识别 card.told 转交已有线程，返回 told 动作以便续挂持久化监听', () => {
  const tracker = createChatEventTracker({
    reqSeq: 88,
    target: TARGET,
    requirePublicTag: false,
  });

  const relayRes = tracker.processEvent({
    seq: 89,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 88,
    thread: 64,
    sentVia: 'relay',
    text: '确认',
    mentions: ['ai-dev-agent'],
  });
  assert.equal(relayRes, null);

  const toldRes = tracker.processEvent({
    seq: 91,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 88,
    text: '(已转给对应开发任务处理)',
    card: {
      type: 'assist',
      state: 'done',
      request: 88,
      session: 'claude:main',
      told: [{ room: TARGET.room, seq: 64, title: '开发杨奇两个未开始任务' }],
    },
  });
  assert.equal(toldRes.action, 'told');
  assert.equal(toldRes.dispatchSeq, 64);
  assert.deepEqual(toldRes.toldSeqs, [64]);
});

test('mira.resume: 服务重启后从持久化文件恢复监听，补推重启期间完成的最终结果并自动清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-resume-test-'));
  const watchFile = path.join(tmpDir, 'mira-watches.json');

  // 构造一个模拟 mirasim CLI：收到 chat wait --after 91 时回放 seq=96 & seq=97
  const fakeScript = path.join(tmpDir, 'fake-mirasim.js');
  const finalText = '两个任务已全部开发完成、解决冲突并成功提测 ✅';
  fs.writeFileSync(fakeScript, [
    'const args = process.argv.slice(2);',
    'const afterIdx = args.indexOf("--after");',
    'const after = afterIdx >= 0 ? Number(args[afterIdx + 1]) : 0;',
    `const finalText = ${JSON.stringify(finalText)};`,
    'if (after < 96) {',
    '  console.log(JSON.stringify({ seq: 96, kind: "message", by: "ai-dev-agent", thread: 64, reply: 88, text: finalText, card: { type: "assist", state: "done", session: "claude:s1" } }));',
    '  console.log(JSON.stringify({ seq: 97, kind: "message", by: "ai-dev-agent", reply: 88, text: finalText, card: { type: "task-end", state: "done", record: 64, session: "claude:s1" } }));',
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'), 'utf8');

  const fakeCli = process.platform === 'win32'
    ? path.join(tmpDir, 'fake-mirasim.cmd')
    : path.join(tmpDir, 'fake-mirasim.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeCli, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }

  try {
    // 写入一条进行中监听 + 一条已过期监听
    upsertPersistedWatch(watchFile, {
      key: `${TARGET.room}#64`,
      room: TARGET.room,
      assistant: 'dev-agent',
      assistantUid: 'ai-dev-agent',
      asUid: 'usr_test',
      dispatchSeq: 64,
      reqSeq: 88,
      afterSeq: 91,
      requirePublicTag: false,
      pushedReplies: ['冲突性质已查清，请确认。'],
      pushedCount: 1,
      pendingHanded: false,
      delivery: {
        channel: 'weaver-oa',
        chatId: '1796363260900000259',
        senderId: '1302358814345781419',
        agentId: 'dev-a',
        requirePublicTag: false,
        question: '确认',
        atUsers: [],
        replyMsgId: '',
        meta: { agentId: 'dev-a', robotToken: 'tok' },
      },
      createdAt: Date.now() - 120000,
      updatedAt: Date.now() - 60000,
      hardDeadline: Date.now() + 600000,
    });

    upsertPersistedWatch(watchFile, {
      key: `${TARGET.room}#10`,
      room: TARGET.room,
      assistant: 'dev-agent',
      assistantUid: 'ai-dev-agent',
      dispatchSeq: 10,
      reqSeq: 9,
      afterSeq: 10,
      delivery: { channel: 'weaver-oa', chatId: '1796363260900000259' },
      hardDeadline: Date.now() - 1000,
    });

    const delivered = [];
    const res = await mira.resume(
      { miraCliPath: fakeCli, miraWatchFile: watchFile, agentTimeoutMs: 60000 },
      {
        deliverBackgroundReply: async (delivery, background) => {
          delivered.push({ delivery, background });
        },
      }
    );

    assert.equal(res.resumed, 1);
    assert.equal(res.pruned, 1);

    // 等待恢复出的后台监听跑完（最多 3 秒）
    const active = mira._internal.activeWatches.get(`${TARGET.room}#64`);
    if (active?.promise) await active.promise;

    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].delivery.chatId, '1796363260900000259');
    assert.equal(delivered[0].background.text, finalText);
    assert.deepEqual(loadPersistedWatches(watchFile), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createBackgroundWatchTracker: task-end(asking) 附带 ev.cards 时格式化标题、facts 与编号选项并保留监听', () => {
  const tracker = createBackgroundWatchTracker({
    dispatchSeq: 64,
    reqSeq: 102,
    target: TARGET,
    requirePublicTag: false,
  });

  const ev110 = {
    seq: 110,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 102,
    text: '核实结果：release/daily 已包含这两个任务的完整改动，且与我的功能分支内容完全一致，无需返工重做。请确认下一步。',
    card: { type: 'task-end', state: 'asking', record: 64, session: 'claude:s1', asks: 109 },
    cards: [
      {
        id: 'c1',
        title: 'release/daily 分支后续处理',
        blocks: [
          {
            type: 'facts',
            items: [
              { label: 'release/daily 现状', value: '已含两任务完整改动，与功能分支一致' },
              { label: '远程分支', value: '暂无同名远程分支' },
            ],
          },
          {
            type: 'choice',
            name: 'next',
            label: '接下来怎么处理？',
            options: [
              {
                label: '无需返工，就这样（推荐）',
                value: '无需返工，就这样（推荐）',
                description: '改动已在 release/daily 上且内容正确，保持现状，不推送远程',
              },
              {
                label: '推送 release/daily 到远程',
                value: '推送 release/daily 到远程',
                description: '把该本地分支推到 origin，便于他人拉取/发版',
              },
              {
                label: '仍需返工重做',
                value: '仍需返工重做',
                description: '按你指定方式，在独立工作区重新基于 release/daily 处理两个任务',
              },
            ],
          },
        ],
      },
    ],
  };

  const step = tracker.processEvent(ev110);
  assert.equal(step.done, false);
  assert.equal(step.emit.state, 'asking');
  assert.match(step.emit.text, /核实结果：release\/daily/);
  assert.match(step.emit.text, /【release\/daily 分支后续处理】/);
  assert.match(step.emit.text, /· release\/daily 现状：已含两任务完整改动，与功能分支一致/);
  assert.match(step.emit.text, /接下来怎么处理？/);
  assert.match(step.emit.text, /1\. 无需返工，就这样（推荐）\n   改动已在 release\/daily 上且内容正确，保持现状，不推送远程/);
  assert.match(step.emit.text, /2\. 推送 release\/daily 到远程/);
  assert.match(step.emit.text, /3\. 仍需返工重做/);
  assert.match(step.emit.text, /请回复选项编号（如 1）或文字说明。/);
  assert.equal(step.emit.choice.options.length, 3);
  assert.equal(tracker.snapshot().pendingChoice.title, 'release/daily 分支后续处理');

  // 如果用户直接在 Mira 桌面端点击卡片产生 card-reply，应清理 pendingChoice 且保持监听
  const replyStep = tracker.processEvent({
    seq: 111,
    kind: 'message',
    by: 'usr_test',
    reply: 110,
    text: 'release/daily 分支后续处理：无需返工，就这样（推荐）',
    card: { type: 'card-reply', target: 110, card: 'c1', values: { next: '无需返工，就这样（推荐）' } },
  });
  assert.equal(replyStep.clearChoice, true);
  assert.equal(tracker.snapshot().pendingChoice, null);
});

test('createChatEventTracker: 主会话独立卡片消息 + 紧随 assist(done) 合并输出编号选项', () => {
  const tracker = createChatEventTracker({
    reqSeq: 36,
    target: TARGET,
    requirePublicTag: false,
  });

  // seq=37：主会话先发独立卡片消息（无 ev.card、有 ev.cards）
  const r37 = tracker.processEvent({
    seq: 37,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 36,
    text: '「创建吧」指的是哪件？',
    cards: [
      {
        id: 'c1',
        title: '「创建吧」指的是哪件？',
        blocks: [
          {
            type: 'choice',
            name: 'target',
            label: '早上杨奇私聊说「创建吧」，是让我创建哪个？',
            options: [
              { label: '敏捷需求/任务', value: '敏捷需求/任务', description: '在敏捷系统里新建单据' },
              { label: 'Git 分支/Worktree', value: 'Git 分支/Worktree', description: '为某个问题新建开发分支' },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(r37, null);

  // seq=38：紧随其后的 assist(done) 不含 ev.cards，应自动合并刚才缓存的卡片选项
  const r38 = tracker.processEvent({
    seq: 38,
    kind: 'message',
    by: 'ai-dev-agent',
    reply: 36,
    text: '「创建吧」这条没带上下文，我列了几个方向你选一下。',
    card: { type: 'assist', state: 'done', request: 36, session: 'claude:main' },
  });
  assert.equal(r38.action, 'reply');
  assert.equal(r38.state, 'asking');
  assert.match(r38.text, /「创建吧」这条没带上下文/);
  assert.match(r38.text, /【「创建吧」指的是哪件？】/);
  assert.match(r38.text, /1\. 敏捷需求\/任务\n   在敏捷系统里新建单据/);
  assert.match(r38.text, /2\. Git 分支\/Worktree/);
  assert.equal(r38.choice.options.length, 2);
});

test('formatAskDetails & createBackgroundWatchTracker: 兼容 card.type=ask 多选卡片且产品助手不泄露内部卡片', () => {
  const askEv = {
    seq: 50,
    kind: 'message',
    by: 'ai-dev-agent',
    thread: 40,
    text: '请确认需要同步处理的环境：',
    card: {
      type: 'ask',
      session: 'claude:s2',
      questions: [
        {
          header: '发布范围',
          question: '要同步更新哪些环境？',
          multiSelect: true,
          options: [
            { label: 'test 环境', description: '合并到 test 分支' },
            { label: 'release/daily', description: '合并到日常发布分支' },
          ],
        },
      ],
    },
  };

  const askInfo = formatAskDetails(askEv);
  assert.match(askInfo.text, /【发布范围】/);
  assert.match(askInfo.text, /要同步更新哪些环境？（可多选）/);
  assert.match(askInfo.text, /1\. test 环境\n   合并到 test 分支/);
  assert.match(askInfo.text, /2\. release\/daily/);
  assert.match(askInfo.text, /可多选，如 1、2/);
  assert.equal(askInfo.choice.multi, true);

  // 后台监听收到 ask 卡片应推送选项并继续保持监听
  const devTracker = createBackgroundWatchTracker({ dispatchSeq: 40, reqSeq: 39, target: TARGET, requirePublicTag: false });
  const devStep = devTracker.processEvent(askEv);
  assert.equal(devStep.done, false);
  assert.equal(devStep.emit.state, 'asking');
  assert.match(devStep.emit.text, /1\. test 环境/);

  // 开启 requirePublicTag 的助手后台未含【群回复】的内部 asking 卡片不得外泄给客户群
  const productTracker = createBackgroundWatchTracker({
    dispatchSeq: 72,
    reqSeq: 70,
    target: { ...TARGET, assistant: 'product-beichen', assistantUid: 'ai-product-beichen' },
    requirePublicTag: true,
  });
  const prodStep = productTracker.processEvent({
    seq: 78,
    kind: 'message',
    by: 'ai-product-beichen',
    reply: 70,
    text: '内部汇报：提测有冲突，请你决策下一步。',
    card: { type: 'task-end', state: 'asking', record: 72, session: 'claude:p1' },
    cards: [
      {
        id: 'c1',
        title: '提测冲突处理方案',
        blocks: [{ type: 'choice', label: '怎么处理？', options: [{ label: '按方案提测' }] }],
      },
    ],
  });
  assert.equal(prodStep.emit, undefined);
  assert.equal(prodStep.done, false);
});

test('parseChoiceIndices & resolveChoiceReplyAnnotation & run: 群聊回复编号自动映射到对应选项', async () => {
  const sampleChoice = {
    title: 'release/daily 分支后续处理',
    question: '接下来怎么处理？',
    multi: false,
    options: [
      { index: 1, label: '无需返工，就这样（推荐）', value: '无需返工，就这样（推荐）', description: '保持现状，不推送远程' },
      { index: 2, label: '推送 release/daily 到远程', value: '推送 release/daily 到远程', description: '推到 origin 便于他人拉取' },
      { index: 3, label: '仍需返工重做', value: '仍需返工重做', description: '在独立工作区重做' },
    ],
    createdAt: Date.now(),
  };

  assert.deepEqual(parseChoiceIndices('1', 3), [1]);
  assert.deepEqual(parseChoiceIndices('选2', 3), [2]);
  assert.deepEqual(parseChoiceIndices('第3个', 3), [3]);
  assert.deepEqual(parseChoiceIndices('1、2', 3), [1, 2]);
  assert.deepEqual(parseChoiceIndices('99', 3), []);
  assert.deepEqual(parseChoiceIndices('1613', 3), []);
  assert.deepEqual(parseChoiceIndices('帮我看下日志', 3), []);

  const hint = resolveChoiceReplyAnnotation('选2', sampleChoice);
  assert.match(hint, /\[群聊选项映射\]/);
  assert.match(hint, /第 2 项「推送 release\/daily 到远程」（推到 origin 便于他人拉取）/);
  assert.equal(resolveChoiceReplyAnnotation('99', sampleChoice), '');
  // 私聊 chatId='0' 按 senderId 隔离，避免多人私聊串台；群聊按 chatId 共享
  assert.equal(makeChoiceKey(TARGET.room, '0', 'u1'), `${TARGET.room}::private:u1`);
  assert.equal(makeChoiceKey(TARGET.room, '0', 'u2'), `${TARGET.room}::private:u2`);
  assert.equal(makeChoiceKey(TARGET.room, 'group-1', 'u1'), `${TARGET.room}::group-1`);

  // 开启 requirePublicTag 的助手主会话 assist(done) 同样不拼接内部 Mira 卡片
  const prodMainTracker = createChatEventTracker({
    reqSeq: 10,
    target: { ...TARGET, assistant: 'product-beichen', assistantUid: 'ai-product-beichen' },
    requirePublicTag: true,
  });
  prodMainTracker.processEvent({
    seq: 11,
    kind: 'message',
    by: 'ai-product-beichen',
    text: '内部卡片',
    cards: [{ id: 'c1', title: '内部决策', blocks: [{ type: 'choice', label: '选哪项', options: ['A', 'B'] }] }],
  });
  const prodMainRes = prodMainTracker.processEvent({
    seq: 12,
    kind: 'message',
    by: 'ai-product-beichen',
    reply: 10,
    text: '已收到，正在核查中。',
    card: { type: 'assist', state: 'done', request: 10, session: 'claude:p-main' },
  });
  assert.equal(prodMainRes.text, '已收到，正在核查中。');
  assert.equal(prodMainRes.choice, null);

  // 验证 formatCards 去重：ev.text 与 card.title 相同时不重复打印标题
  const sameTitle = formatCards([
    {
      id: 'c1',
      title: '国际化改法确认',
      blocks: [{ type: 'choice', label: '改哪项？', options: ['只改英文', '中英都改'] }],
    },
  ], '国际化改法确认');
  assert.equal(sameTitle.replaceBase, true);
  assert.match(sameTitle.text, /^【国际化改法确认】/);

  // 端到端验证：mira.run 发出「2」时自动附带 [群聊选项映射] 传给 mirasim chat post
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-choice-run-'));
  const capturedStdinFile = path.join(tmpDir, 'posted.txt');
  const fakeScript = path.join(tmpDir, 'fake-mirasim.js');
  fs.writeFileSync(fakeScript, [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args[0] === "chat" && args[1] === "post") {',
    '  const chunks = [];',
    '  process.stdin.on("data", (c) => chunks.push(c));',
    '  process.stdin.on("end", () => {',
    `    fs.writeFileSync(${JSON.stringify(capturedStdinFile)}, Buffer.concat(chunks).toString("utf8"), "utf8");`,
    '    console.log(JSON.stringify({ ok: true, seq: 201 }));',
    '    process.exit(0);',
    '  });',
    '} else if (args[0] === "chat" && args[1] === "wait") {',
    '  console.log(JSON.stringify({ seq: 202, kind: "message", by: "ai-dev-agent", reply: 201, text: "已按选项 2 推送完成。", card: { type: "assist", state: "done", request: 201, session: "claude:main" } }));',
    '  process.exit(0);',
    '} else {',
    '  process.exit(2);',
    '}',
  ].join('\n'), 'utf8');

  const fakeCli = process.platform === 'win32'
    ? path.join(tmpDir, 'fake-mirasim.cmd')
    : path.join(tmpDir, 'fake-mirasim.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeCli, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }

  const choiceKey = `${TARGET.room}::chat-100`;
  try {
    pendingChoices.set(choiceKey, sampleChoice);
    const res = await mira.run(
      '[消息内容]\n2',
      null,
      null,
      [],
      {
        miraCliPath: fakeCli,
        miraMode: 'chat',
        miraAssistant: 'dev-agent',
        miraChatRoom: TARGET.room,
        miraChatAs: TARGET.asUid,
        agentTimeoutMs: 60000,
      },
      {
        channel: 'weaver-oa',
        chatId: 'chat-100',
        senderName: '杨奇',
        groupName: 'OORS项目-敏捷需求开发',
        question: '2',
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.text, '已按选项 2 推送完成。');
    const postedText = fs.readFileSync(capturedStdinFile, 'utf8');
    assert.match(postedText, /\[群聊选项映射\]/);
    assert.match(postedText, /第 2 项「推送 release\/daily 到远程」/);
    // 消费后自动清理，避免后续消息误触发
    assert.equal(pendingChoices.has(choiceKey), false);
  } finally {
    pendingChoices.delete(choiceKey);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createFakeMiraCli(tmpDir, scriptSource) {
  const fakeScript = path.join(tmpDir, 'fake-mirasim.js');
  fs.writeFileSync(fakeScript, scriptSource, 'utf8');
  const fakeCli = process.platform === 'win32'
    ? path.join(tmpDir, 'fake-mirasim.cmd')
    : path.join(tmpDir, 'fake-mirasim.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeCli, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }
  return fakeCli;
}

test('isPermanentWaitError & computeWaitRetryDelayMs: 区分永久用法错误与重启瞬态失败并计算退避时长', () => {
  assert.equal(isPermanentWaitError({ code: 64, stderr: 'unknown flag' }), true);
  assert.equal(isPermanentWaitError({ code: 1, stderr: 'there is no room g-missing' }), true);
  assert.equal(isPermanentWaitError({ code: 1, stderr: 'dm-x#99 is not a message' }), true);
  assert.equal(isPermanentWaitError({ code: 1, stderr: '--after is a message number' }), true);
  assert.equal(isPermanentWaitError({ code: 1, stderr: 'Mira restarting / EBUSY' }), false);
  assert.equal(isPermanentWaitError({ code: -1, error: 'spawn EACCES' }), false);
  assert.equal(isPermanentWaitError({ code: 3221225786, stderr: 'process terminated' }), false);

  assert.deepEqual(resolveWaitRetryTiming({ miraWaitRetryBaseMs: 0, miraWaitRetryMaxMs: 50 }), { baseMs: 0, maxMs: 50 });
  const timing = resolveWaitRetryTiming({ miraWaitRetryBaseMs: 20, miraWaitRetryMaxMs: 50 });
  assert.deepEqual(timing, { baseMs: 20, maxMs: 50 });
  assert.equal(computeWaitRetryDelayMs(1, timing), 20);
  assert.equal(computeWaitRetryDelayMs(2, timing), 40);
  assert.equal(computeWaitRetryDelayMs(3, timing), 50);
  assert.equal(computeWaitRetryDelayMs(4, timing), 50);
  assert.equal(computeWaitRetryDelayMs(2, timing, 15), 15);
  assert.equal(computeWaitRetryDelayMs(2, timing, -5), 0);
});

test('ensureBackgroundWatch: Mira 重启导致 chat wait 连续非 0 退出时不删持久化监听，恢复后正常回推群回复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-restart-watch-'));
  const watchFile = path.join(tmpDir, 'mira-watches.json');
  const stateFile = path.join(tmpDir, 'state.json');
  const watchKey = `${TARGET.room}#272`;
  const expectedPublicReply = '首页已改为默认显示「我的关注」，已提测，请在测试环境验证。';

  const fakeCli = createFakeMiraCli(tmpDir, [
    'const fs = require("node:fs");',
    `const watchFile = ${JSON.stringify(watchFile)};`,
    `const stateFile = ${JSON.stringify(stateFile)};`,
    `const watchKey = ${JSON.stringify(watchKey)};`,
    'const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { waitCalls: 0, watchPresentOnCall: {} };',
    'state.waitCalls += 1;',
    'const call = state.waitCalls;',
    'let hasWatch = false;',
    'try { hasWatch = Boolean(JSON.parse(fs.readFileSync(watchFile, "utf8"))[watchKey]); } catch {}',
    'state.watchPresentOnCall[String(call)] = hasWatch;',
    'fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    'if (call === 1) {',
    '  console.error("mirasim: cannot start Mira.exe (EBUSY)");',
    '  process.exit(1);',
    '}',
    'if (call === 2) {',
    '  console.error("Mira process terminated during restart");',
    '  process.exit(1);',
    '}',
    'if (call === 3) {',
    '  console.log(JSON.stringify({ seq: 286, kind: "message", by: "ai-dev-agent", thread: 272, text: "This request was interrupted — picking it up again.", card: { type: "assist", state: "taken", request: 273, session: "claude:s272", reason: "host-restart" } }));',
    '  process.exit(0);',
    '}',
    'if (call === 4) {',
    `  const body = "已完成排查并提测。\\n\\n【群回复】${expectedPublicReply}【/群回复】";`,
    '  console.log(JSON.stringify({ seq: 292, kind: "message", by: "ai-dev-agent", thread: 272, reply: 284, text: body, card: { type: "assist", state: "done", session: "claude:s272" } }));',
    '  console.log(JSON.stringify({ seq: 293, kind: "message", by: "ai-dev-agent", reply: 270, text: body, card: { type: "task-end", state: "done", record: 272, session: "claude:s272" } }));',
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'));

  try {
    upsertPersistedWatch(watchFile, {
      key: watchKey,
      room: TARGET.room,
      assistant: 'dev-agent',
      assistantUid: 'ai-dev-agent',
      asUid: 'usr_test',
      dispatchSeq: 272,
      reqSeq: 270,
      afterSeq: 274,
      requirePublicTag: false,
      pushedReplies: [],
      pushedCount: 0,
      pendingHanded: false,
      delivery: {
        channel: 'weaver-oa',
        chatId: '1796363260900000259',
        senderId: '1302358814345781419',
        agentId: 'dev-a',
        requirePublicTag: false,
        question: '首页改为默认显示我的关注',
        atUsers: [],
        replyMsgId: '',
        meta: { agentId: 'dev-a', robotToken: 'tok' },
      },
      createdAt: Date.now() - 60000,
      updatedAt: Date.now() - 30000,
      hardDeadline: Date.now() + 600000,
    });

    const delivered = [];
    const res = await mira.resume(
      {
        miraCliPath: fakeCli,
        miraWatchFile: watchFile,
        agentTimeoutMs: 60000,
        miraWaitRetryBaseMs: 20,
        miraWaitRetryMaxMs: 50,
      },
      {
        deliverBackgroundReply: async (delivery, background) => {
          delivered.push({ delivery, background });
        },
      }
    );

    assert.equal(res.resumed, 1);
    const active = activeWatches.get(watchKey);
    if (active?.promise) await active.promise;

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.waitCalls, 4);
    assert.equal(state.watchPresentOnCall['2'], true);
    assert.equal(state.watchPresentOnCall['3'], true);

    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].delivery.chatId, '1796363260900000259');
    assert.equal(delivered[0].background.text, expectedPublicReply);
    assert.deepEqual(loadPersistedWatches(watchFile), {});
  } finally {
    activeWatches.delete(watchKey);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ensureBackgroundWatch: 遇到永久性 CLI 用法错误（exit code 64）立即退出并清理监听', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-perm-err-'));
  const watchFile = path.join(tmpDir, 'mira-watches.json');
  const stateFile = path.join(tmpDir, 'state.json');
  const watchKey = `${TARGET.room}#501`;

  const fakeCli = createFakeMiraCli(tmpDir, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { waitCalls: 0 };',
    'state.waitCalls += 1;',
    'fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    'console.error("mirasim chat: unknown flag --bad");',
    'process.exit(64);',
  ].join('\n'));

  try {
    upsertPersistedWatch(watchFile, {
      key: watchKey,
      room: TARGET.room,
      assistant: 'dev-agent',
      assistantUid: 'ai-dev-agent',
      asUid: 'usr_test',
      dispatchSeq: 501,
      reqSeq: 500,
      afterSeq: 501,
      delivery: { channel: 'weaver-oa', chatId: '1796363260900000259' },
      hardDeadline: Date.now() + 600000,
    });

    await mira.resume(
      {
        miraCliPath: fakeCli,
        miraWatchFile: watchFile,
        agentTimeoutMs: 60000,
        miraWaitRetryBaseMs: 20,
        miraWaitRetryMaxMs: 50,
      },
      { deliverBackgroundReply: async () => {} }
    );

    const active = activeWatches.get(watchKey);
    if (active?.promise) await active.promise;

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.waitCalls, 1);
    assert.deepEqual(loadPersistedWatches(watchFile), {});
  } finally {
    activeWatches.delete(watchKey);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runInChatMode: 主会话等待期间遇 Mira 重启瞬态失败时自动退避重试且不重复 post', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-sync-retry-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const fakeCli = createFakeMiraCli(tmpDir, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const args = process.argv.slice(2);',
    'const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { postCount: 0, waitCount: 0 };',
    'if (args[0] === "chat" && args[1] === "post") {',
    '  state.postCount += 1;',
    '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    '  console.log(JSON.stringify({ ok: true, seq: 300 }));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "chat" && args[1] === "wait") {',
    '  state.waitCount += 1;',
    '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    '  if (state.waitCount === 1) {',
    '    console.error("Mira restarting");',
    '    process.exit(1);',
    '  }',
    '  console.log(JSON.stringify({ seq: 301, kind: "message", by: "ai-dev-agent", reply: 300, text: "重启后同步回复成功", card: { type: "assist", state: "done", request: 300, session: "claude:main" } }));',
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'));

  try {
    const res = await mira.run(
      '[消息内容]\n发版成功了吗',
      null,
      null,
      [],
      {
        miraCliPath: fakeCli,
        miraMode: 'chat',
        miraAssistant: 'dev-agent',
        miraChatRoom: TARGET.room,
        miraChatAs: TARGET.asUid,
        agentTimeoutMs: 60000,
        miraWaitRetryBaseMs: 20,
        miraWaitRetryMaxMs: 50,
      },
      {
        channel: 'weaver-oa',
        chatId: 'chat-300',
        senderName: '杨奇',
        groupName: 'OORS项目-敏捷需求开发',
        question: '发版成功了吗',
      }
    );

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(res.ok, true);
    assert.equal(res.text, '重启后同步回复成功');
    assert.equal(state.postCount, 1);
    assert.equal(state.waitCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runInChatMode: chat post 输出完整有效回执后进程挂起时自动收尾并正常进入 wait 回推', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-post-hang-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const fakeCli = createFakeMiraCli(tmpDir, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const args = process.argv.slice(2);',
    'const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { postCount: 0, waitCount: 0 };',
    'if (args[0] === "chat" && args[1] === "post") {',
    '  state.postCount += 1;',
    '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    '  process.stdout.write(JSON.stringify({ ok: true, seq: 410, sequencer: "elsewhere" }) + "\\n");',
    '  // 模拟 sequencer=elsewhere 场景下子进程残留句柄挂起不退出',
    '  setTimeout(() => process.exit(0), 15000);',
    '  return;',
    '}',
    'if (args[0] === "chat" && args[1] === "wait") {',
    '  state.waitCount += 1;',
    '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
    '  console.log(JSON.stringify({ seq: 411, kind: "message", by: "ai-dev-agent", reply: 410, text: "✅ 缺陷巡检完成：当前无新增待处理缺陷（队列 0）", card: { type: "assist", state: "done", request: 410, session: "claude:main" } }));',
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'));

  try {
    const t0 = Date.now();
    const res = await mira.run(
      '[消息内容]\n执行一轮缺陷巡检',
      null,
      null,
      [],
      {
        miraCliPath: fakeCli,
        miraMode: 'chat',
        miraAssistant: 'dev-agent',
        miraChatRoom: TARGET.room,
        miraChatAs: TARGET.asUid,
        agentTimeoutMs: 60000,
      },
      {
        channel: 'weaver-oa',
        chatId: 'chat-410',
        senderName: '定时巡检',
        question: '执行一轮缺陷巡检',
      }
    );
    const elapsed = Date.now() - t0;

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(res.ok, true);
    assert.match(res.text, /缺陷巡检完成/);
    assert.equal(state.postCount, 1);
    assert.equal(state.waitCount, 1);
    assert.ok(elapsed < 8000, `收到完整 post 回执后应快速收尾进入 wait，实际耗时 ${elapsed}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
