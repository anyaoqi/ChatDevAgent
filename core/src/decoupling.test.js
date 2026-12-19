const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgentManager } = require('./agents');
const { createPromptBuilder } = require('./prompt');
const { extractExplicitPublicReply } = require('./utils');
const productWorkflowExt = require('../plugins/extensions/product-workflow');

test('agents.js: 正确解析 context / reply / extensions 声明式能力字段及默认值', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cap-test-'));
  const agentsFile = path.join(tmpDir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: {
      'dev-a': {
        name: '开发A',
        context: { repos: true, worktree: true },
      },
      'product-x': {
        name: '产品X',
        reply: { requirePublicTag: true },
        extensions: ['product-workflow'],
      },
      'agile': {
        name: '敏捷助手',
      },
    },
  }), 'utf8');

  try {
    const mgr = createAgentManager({ agentsConfigFile: agentsFile });
    const dev = mgr.getById('dev-a');
    assert.deepEqual(dev.context, { repos: true, worktree: true });
    assert.deepEqual(dev.reply, { requirePublicTag: false });
    assert.deepEqual(dev.extensions, []);

    const prod = mgr.getById('product-x');
    assert.deepEqual(prod.context, { repos: false, worktree: false });
    assert.deepEqual(prod.reply, { requirePublicTag: true });
    assert.deepEqual(prod.extensions, ['product-workflow']);

    const agile = mgr.getById('agile');
    assert.deepEqual(agile.context, { repos: false, worktree: false });
    assert.deepEqual(agile.reply, { requirePublicTag: false });
    assert.deepEqual(agile.extensions, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prompt.js: 仅当 agent.context.repos=true（或无 agent 旧模式）时注入仓库路径，且代答为客观事实', () => {
  const groupManager = {
    resolveGroupContext: () => ({
      groupName: 'OORS测试群',
      note: '',
      resolvedProjects: [
        {
          key: 'OORS',
          name: 'OORS 零售管理系统',
          repos: [{ role: '前端', path: 'D:\\Project\\OORS\\retail-admin-ui' }],
        },
      ],
    }),
  };
  const pb = createPromptBuilder({ defaultChannel: 'weaver-oa' }, groupManager);

  const agilePrompt = pb.buildPrompt({
    chatId: 'g1',
    senderId: 'u1',
    senderName: '杨奇',
    question: '查一下任务',
    agent: { id: 'agile', context: { repos: false, worktree: false } },
  });
  assert.match(agilePrompt, /\[所属项目\] OORS 零售管理系统 \(OORS\)/);
  assert.doesNotMatch(agilePrompt, /retail-admin-ui/);

  const devPrompt = pb.buildPrompt({
    chatId: 'g1',
    senderId: 'u1',
    senderName: '杨奇',
    question: '改一下页面',
    agent: { id: 'dev-a', context: { repos: true, worktree: true } },
  });
  assert.match(devPrompt, /D:\\Project\\OORS\\retail-admin-ui/);

  const legacyPrompt = pb.buildPrompt({
    chatId: 'g1',
    senderId: 'u1',
    senderName: '杨奇',
    question: '你好',
    delegate: { name: '胡杰' },
  });
  assert.match(legacyPrompt, /D:\\Project\\OORS\\retail-admin-ui/);
  assert.match(legacyPrompt, /\[代答\] 发送人 @了 胡杰，当前由本助手代答。/);
  assert.doesNotMatch(legacyPrompt, /委托本助手代为回复/);
});

test('product-workflow 扩展: 仅对声明 extensions 包含 product-workflow 的 Agent 生效', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-cap-test-'));
  const reqsFile = path.join(tmpDir, 'product-requirements.json');
  fs.writeFileSync(reqsFile, JSON.stringify({
    seq: 1,
    items: [
      { id: 'REQ-20261217-001', status: 'clarifying', title: '测试需求', project: 'OORS', revision: 1 },
    ],
  }), 'utf8');

  const commands = [];
  const hooks = {};
  const ctx = {
    services: { config: { productReqsFile: reqsFile } },
    registerCommand: (names, handler) => commands.push({ names, handler }),
    on: (ev, fn) => { hooks[ev] = fn; },
  };
  productWorkflowExt.register(ctx);

  try {
    assert.equal(productWorkflowExt._internal.isEnabledForAgent({ id: 'product-beichen', extensions: [] }), false);
    assert.equal(productWorkflowExt._internal.isEnabledForAgent({ id: 'custom-bot', extensions: ['product-workflow'] }), true);

    const basePrompt = 'hello';
    const outDisabled = await hooks.beforePrompt(basePrompt, { agent: { id: 'agile', extensions: [] } });
    assert.equal(outDisabled, basePrompt);

    const outEnabled = await hooks.beforePrompt(basePrompt, { agent: { id: 'any-bot', extensions: ['product-workflow'] } });
    assert.match(outEnabled, /\[当前需求池\]/);
    assert.match(outEnabled, /REQ-20261217-001/);

    let replied = '';
    const cmdHandler = commands[0].handler;
    const blocked = await cmdHandler({
      text: '/reqs',
      agent: { id: 'agile', extensions: [] },
      reply: async (t) => { replied = t; },
    });
    assert.equal(blocked, false);
    assert.equal(replied, '');

    const allowed = await cmdHandler({
      text: '/reqs',
      agent: { id: 'any-bot', extensions: ['product-workflow'] },
      reply: async (t) => { replied = t; },
    });
    assert.equal(allowed, true);
    assert.match(replied, /REQ-20261217-001/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('utils.extractExplicitPublicReply: 提取显式群回复标签并截断内部尾部', () => {
  const raw = [
    '内部排查记录：这里不外发。',
    '',
    '【群回复】',
    '> 已将两个任务状态改为已完成。',
    '内部备注：已核对 ID。',
    '【/群回复】',
  ].join('\n');
  assert.equal(extractExplicitPublicReply(raw), '已将两个任务状态改为已完成。');
  assert.equal(extractExplicitPublicReply('普通回复内容'), '');
});

test('product-workflow 扩展: PRODUCT_REPLY_MAX_CHARS 注入提示并在 beforeReply 对启用扩展的 Agent 截断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-reply-limit-'));
  const reqsFile = path.join(tmpDir, 'product-requirements.json');
  const hooks = {};
  const ctx = {
    services: { config: { productReqsFile: reqsFile, productReplyMaxChars: 50 } },
    registerCommand: () => {},
    on: (ev, fn) => { hooks[ev] = fn; },
  };
  productWorkflowExt.register(ctx);

  try {
    const promptWithLimit = await hooks.beforePrompt('原始消息', { agent: { id: 'p1', extensions: ['product-workflow'] } });
    assert.match(promptWithLimit, /\[群回复字数上限\] 对外群回复正文控制在 50 字以内/);

    const promptOther = await hooks.beforePrompt('原始消息', { agent: { id: 'd1', extensions: [] } });
    assert.equal(promptOther, '原始消息');

    const longText = '第一句已经把本次订单与库存模块需求核查的最终结论完整说明白了，请先确认。后面是一大段非常冗长的补充描述，用来测试超过五十个字符时是否会优先按句末标点进行自然截断。';
    const trimmed = await hooks.beforeReply(longText, { agent: { id: 'p1', extensions: ['product-workflow'] } });
    assert.ok(trimmed.length <= 50);
    assert.equal(trimmed, '第一句已经把本次订单与库存模块需求核查的最终结论完整说明白了，请先确认。');

    const untouched = await hooks.beforeReply(longText, { agent: { id: 'd1', extensions: [] } });
    assert.equal(untouched, longText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
