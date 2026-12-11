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
    const minutes = Math.max(1, Math.round(config.agentTimeoutMs / 60000));
    const botId = resolveBotId(config);
    if (!botId || /["`$;&|<>\\\r\n]/.test(botId)) {
      return { ok: false, error: `AGENT_BOT 未设置或含非法字符: ${botId}`, promptFile: file };
    }
    const taskArg = taskId && /^[\w.\-]+$/.test(taskId) ? `"${taskId}"` : 'new';
    const cmd = `openmausbot run "${botId}" --message-file "${file}" --task ${taskArg} --timeout "${minutes}m" --json`;
    const res = await spawnCapture(cmd, [], {
      shell: true,
      timeoutMs: config.agentTimeoutMs + 30000,
      label: 'openmausbot',
    });
    if (res.timedOut) {
      return { ok: false, error: `Agent 超时（${minutes} 分钟）`, stdout: res.stdout, stderr: res.stderr, promptFile: file };
    }
    if (res.code === -1 && res.error) {
      return { ok: false, error: res.error, stdout: res.stdout, stderr: res.stderr, promptFile: file };
    }
    return parseCliOutput(res.stdout, res.stderr, file);
  },
};
