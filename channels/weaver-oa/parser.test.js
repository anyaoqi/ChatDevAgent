const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseInner,
  resolveChatType,
  isIncompleteCallbackPayload,
  getNonMessageEventReason,
} = require('./parser');
const { createEngine } = require('../../core/src/engine');

test('resolveChatType: 带有效触发群组时即使消息来源=0也判为 group', () => {
  assert.equal(resolveChatType({ '消息来源': 0, '触发群组': '1796363260900000259', '事件类型': 13 }), 'group');
  assert.equal(resolveChatType({ '消息来源': 0, '触发群组': '1796363260900000259', '事件类型': 15 }), 'group');
  assert.equal(resolveChatType({ '消息来源': 1, '触发群组': '1796363260900000259', '事件类型': 104 }), 'group');
});

test('resolveChatType: 仅在消息来源=0且无有效群ID时判为 private', () => {
  assert.equal(resolveChatType({ '消息来源': 0, '触发群组': '0', '事件类型': 7 }), 'private');
  assert.equal(resolveChatType({ '消息来源': 0, '触发群组': '', '事件类型': 100 }), 'private');
  assert.equal(resolveChatType({ '消息来源': '', '触发群组': '' }), 'group');
  assert.equal(resolveChatType({}), 'group');
});

test('getNonMessageEventReason: 拦截成员进退群(13)、无消息体事件(15)与群系统通知(innerType=14)', () => {
  const memberJoinBody = {
    '事件类型': 13,
    '消息来源': 0,
    '群用户变动类型': 1,
    '加入群用户列表': [{ cid: '10002', uid: '1797403251700022645' }],
    '触发群组': '1796363260900000259',
    '消息内容': '',
    '触发内容': '',
  };
  assert.match(getNonMessageEventReason(memberJoinBody, parseInner(memberJoinBody)), /群成员变动事件/);

  const emptyGroupEventBody = {
    '事件类型': 15,
    '消息来源': 0,
    '群用户变动类型': '',
    '触发群组': '1796363260900000259',
    '消息内容': '',
    '触发内容': '',
  };
  assert.match(getNonMessageEventReason(emptyGroupEventBody, parseInner(emptyGroupEventBody)), /无消息体事件/);

  const systemNoticeBody = {
    '事件类型': 104,
    '消息来源': 1,
    '触发群组': '1796363260900000259',
    '触发内容': '',
    '消息内容': JSON.stringify({
      type: '14',
      dt: [{ txt: { v: '杨奇添加了机器人：敏捷系统助手-如意' } }],
    }),
  };
  assert.match(getNonMessageEventReason(systemNoticeBody, parseInner(systemNoticeBody)), /群系统通知/);
});

test('getNonMessageEventReason: 放行正常群聊、私聊文本与私聊纯图片消息', () => {
  const groupTextBody = {
    '事件类型': 104,
    '消息来源': 1,
    '触发群组': '1796363260900000259',
    '触发内容': '@开发助手-先锋 先拉取master最新代码',
    '消息内容': JSON.stringify({ type: '1', dt: [{ txt: { v: '先拉取master最新代码' } }] }),
  };
  assert.equal(getNonMessageEventReason(groupTextBody, parseInner(groupTextBody)), '');

  const privateTextBody = {
    '事件类型': 7,
    '消息来源': 0,
    '触发群组': '0',
    '触发内容': '创建吧',
    '消息内容': JSON.stringify({ type: '1', dt: [{ txt: { v: '创建吧' } }] }),
  };
  assert.equal(getNonMessageEventReason(privateTextBody, parseInner(privateTextBody)), '');

  const privateImageBody = {
    '事件类型': 100,
    '消息来源': 0,
    '触发群组': '0',
    '触发内容': '',
    '消息内容': JSON.stringify({ type: '2', dt: [{ img: { src: 'file-123' } }] }),
  };
  assert.equal(getNonMessageEventReason(privateImageBody, parseInner(privateImageBody)), '');
});

test('engine.handleInbound: 私聊空内容被拦截，群聊纯@仍被放行', async () => {
  const engine = createEngine({
    config: {
      pushEnabled: false,
      requireMention: true,
      maxParallel: 2,
      maxPending: 5,
      resetKeywords: [],
      agentBackend: 'mock',
    },
    storage: {
      duplicateGap: () => null,
      historyTrigger: () => null,
      readHistory: () => [],
      rememberMessage: () => {},
      currentSession: () => null,
      claimedSessionIds: () => [],
      rememberSession: () => {},
      forgetSession: () => {},
    },
    groupManager: {
      resolveGroupContext: () => ({ resolvedProjects: [] }),
      matchDelegates: () => [],
      isAllowedTriggerUser: () => false,
    },
    agentManager: null,
    taskRegistry: null,
    lockManager: null,
    promptBuilder: { buildPrompt: () => '' },
    backendRunner: { runAgent: async () => ({ ok: true, silent: true }) },
    channelRegistry: { get: () => null },
    runtimeHost: null,
  });

  const emptyPrivate = await engine.handleInbound({
    channel: 'weaver-oa',
    chatType: 'private',
    chatId: '0',
    senderId: 'user-1',
    text: '',
    mentioned: true,
  });
  assert.deepEqual(emptyPrivate, { accepted: false, reason: 'empty' });

  const pureGroupMention = await engine.handleInbound({
    channel: 'weaver-oa',
    chatType: 'group',
    chatId: 'group-1',
    senderId: 'user-1',
    text: '',
    mentioned: true,
  });
  assert.deepEqual(pureGroupMention, { accepted: true });

  const validPrivate = await engine.handleInbound({
    channel: 'weaver-oa',
    chatType: 'private',
    chatId: '0',
    senderId: 'user-1',
    text: '你好',
    mentioned: true,
  });
  assert.deepEqual(validPrivate, { accepted: true });
});

test('isIncompleteCallbackPayload: 精准识别仅含机器人元信息缺少事件与消息字段的 OA 残缺回调包', () => {
  const incompleteBody = {
    dbgRequestId: 'req-123',
    robotCid: 10002,
    robotName: '测试机器人2',
    robotToken: 'tok_abc',
    robotUid: 1797836191700024462,
  };
  assert.equal(isIncompleteCallbackPayload(incompleteBody, parseInner(incompleteBody)), true);

  const validGroupMsg = {
    ...incompleteBody,
    '事件类型': 104,
    '触发群组': '1796363260900000259',
    '触发内容': '@测试机器人2 你好',
    '消息内容': JSON.stringify({ type: '1', dt: [{ txt: { v: '你好' } }] }),
  };
  assert.equal(isIncompleteCallbackPayload(validGroupMsg, parseInner(validGroupMsg)), false);

  const memberJoinEvent = {
    ...incompleteBody,
    '事件类型': 13,
    '触发群组': '1796363260900000259',
    '群用户变动类型': 1,
  };
  assert.equal(isIncompleteCallbackPayload(memberJoinEvent, parseInner(memberJoinEvent)), false);
});
