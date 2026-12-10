const { spawn } = require('node:child_process');
const { extractJson } = require('../../core/utils');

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
    return `（Bot: ${config.agentBot || '未设置 AGENT_BOT'}）`;
  },
  run(promptText, taskId, file, _images, config) {
    return new Promise((resolve) => {
      const minutes = Math.max(1, Math.round(config.agentTimeoutMs / 60000));
      if (!config.agentBot || /["`$;&|<>\\\r\n]/.test(String(config.agentBot))) {
        return resolve({ ok: false, error: `AGENT_BOT 未设置或含非法字符: ${config.agentBot}`, promptFile: file });
      }
      const taskArg = taskId && /^[\w.\-]+$/.test(taskId) ? `"${taskId}"` : 'new';
      const cmd = `openmausbot run "${config.agentBot}" --message-file "${file}" --task ${taskArg} --timeout "${minutes}m" --json`;
      let stdout = '', stderr = '', finished = false;
      const child = spawn(cmd, { shell: true, windowsHide: true });
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try { child.kill(); } catch { /* 忽略 */ }
        resolve({ ok: false, error: `Agent 超时（${minutes} 分钟）`, stdout, stderr, promptFile: file });
      }, config.agentTimeoutMs + 30000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (e) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        resolve({ ok: false, error: `无法启动 openmausbot: ${e.message}`, stdout, stderr, promptFile: file });
      });
      child.on('close', () => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        resolve(parseCliOutput(stdout, stderr, file));
      });
    });
  },
};
