const { extractJson, spawnCapture } = require('../../core/src/utils');

function resolveBotId(config = {}) {
  return String(config.agentBot ?? process.env.AGENT_BOT ?? '').trim();
}

function readContextTokens(parsed) {
  const tasks = parsed?.target?.tasks;
  if (!Array.isArray(tasks)) return null;
  const current = tasks.find((t) => t && t.taskId === parsed.threadId);
  const tokens = current?.usage?.context?.tokens;
  return Number.isFinite(Number(tokens)) ? Number(tokens) : null;
}

function parseCliOutput(stdout, stderr, promptFile) {
  const parsed = extractJson(stdout);
  const result = { ok: true, parsed, stdout, stderr, promptFile, text: '', taskId: null, state: null, contextTokens: null };
  if (!parsed) {
    result.ok = false;
    result.error = '无法解析 openmausbot 的 JSON 输出';
    return result;
  }
  result.state = parsed.state || parsed.status || null;
  result.taskId = parsed.threadId || parsed.taskId || null;
  result.text = parsed.reply?.text || parsed.text || parsed.reply || '';
  result.contextTokens = readContextTokens(parsed);
  if (!result.text) {
    result.ok = false;
    result.error = `Agent 未给出可回推文本（state=${result.state}）`;
  }
  return result;
}

module.exports = {
  id: 'openmausbot',
  name: 'OpenMausBot',
  describe(config) {
    return `（Bot: ${resolveBotId(config) || '未设置 AGENT_BOT'}）`;
  },
  async run(promptText, taskId, file, _images, config) {
    const timeoutMs = Math.max(30000, Number(config?.agentTimeoutMs) || 900000);
    const minutes = Math.max(1, Math.round(timeoutMs / 60000));
    const botId = resolveBotId(config);
    if (!botId || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(botId)) {
      return { ok: false, error: `AGENT_BOT 未设置或含非法字符: ${botId}`, promptFile: file };
    }
    const filePath = String(file || '').trim();
    if (!filePath || /[\r\n\0]/.test(filePath)) {
      return { ok: false, error: '无效的提示词文件路径', promptFile: file };
    }
    const taskArg = taskId && /^[\w.\-]+$/.test(String(taskId)) ? String(taskId) : 'new';
    const res = await spawnCapture(
      'openmausbot',
      ['run', botId, '--message-file', filePath, '--task', taskArg, '--timeout', `${minutes}m`, '--json'],
      {
        shell: false,
        timeoutMs: timeoutMs + 30000,
        label: 'openmausbot',
      },
    );
    if (res.timedOut) {
      return { ok: false, error: `Agent 超时（${minutes} 分钟）`, stdout: res.stdout, stderr: res.stderr, promptFile: file };
    }
    if (res.code === -1 && res.error) {
      return { ok: false, error: res.error, stdout: res.stdout, stderr: res.stderr, promptFile: file };
    }
    return parseCliOutput(res.stdout, res.stderr, file);
  },
};
