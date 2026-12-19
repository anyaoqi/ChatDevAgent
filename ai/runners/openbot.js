const fs = require('node:fs');
const path = require('node:path');
const { extractJson, spawnCapture } = require('../../core/src/utils');

function resolveOpenbotAgent(config = {}) {
  return String(config.openbotAgent ?? process.env.OPENBOT_AGENT ?? '').trim();
}

function resolveOpenbotCli(config = {}) {
  const custom = (config.openbotCliPath || process.env.OPENBOT_CLI_PATH || '').trim();
  if (custom && fs.existsSync(custom)) return custom;

  const candidates = [
    'D:\\Software\\OpenBot\\resources\\cli\\openbot-cli.mjs',
    'C:\\Software\\OpenBot\\resources\\cli\\openbot-cli.mjs',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenBot', 'resources', 'cli', 'openbot-cli.mjs') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'OpenBot', 'resources', 'cli', 'openbot-cli.mjs') : '',
    'D:\\Program Files\\OpenBot\\resources\\cli\\openbot-cli.mjs',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // PATH 兜底发现：兼容自定义便携包或全局安装目录
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  for (const dir of pathDirs) {
    for (const rel of ['openbot-cli.mjs', path.join('resources', 'cli', 'openbot-cli.mjs'), path.join('..', 'resources', 'cli', 'openbot-cli.mjs')]) {
      const candidate = path.resolve(dir, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return '';
}

async function execOpenbot(cliScript, args, stdinText, timeoutMs, cwd) {
  const res = await spawnCapture(process.execPath, [cliScript, ...args], {
    cwd,
    timeoutMs,
    stdinText,
    label: 'openbot-cli',
  });
  if (res.timedOut) {
    return { ok: false, code: 4, parsed: null, error: `openbot-cli 超时（${Math.round(timeoutMs / 60000)} 分钟）`, stdout: res.stdout, stderr: res.stderr };
  }
  const parsed = extractJson(res.stdout);
  return {
    ok: res.code === 0,
    code: res.code,
    parsed,
    stdout: res.stdout,
    stderr: res.stderr,
    error: res.code === 0 ? null : ((parsed?.error || res.stderr || res.stdout).toString().trim().slice(-300) || `openbot-cli 退出码 ${res.code}`),
  };
}

function extractReplyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const direct = parsed.answer ?? parsed.reply?.text ?? parsed.reply ?? parsed.response?.text ?? parsed.response ?? parsed.text ?? parsed.output ?? parsed.message?.text ?? parsed.message?.content ?? parsed.result?.text ?? parsed.result;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (Array.isArray(direct)) {
    const joined = direct.map((p) => (typeof p === 'string' ? p : (p?.text || p?.content || ''))).join('\n').trim();
    if (joined) return joined;
  }
  return '';
}

module.exports = {
  id: 'openbot',
  name: 'OpenBot',
  defaultMaxConcurrent: 1, // 单聊天窗口后端，默认同 Agent 串行避免踩会话
  resolveOpenbotCli,
  describe(config) {
    const cli = resolveOpenbotCli(config);
    return `（Agent: ${resolveOpenbotAgent(config) || '未设置 OPENBOT_AGENT'}, CLI: ${cli ? '已就绪' : '未找到 openbot-cli.mjs'}）`;
  },
  run(promptText, taskId, file, _images, config) {
    const cliScript = resolveOpenbotCli(config);
    if (!cliScript) {
      return Promise.resolve({
        ok: false,
        error: '未找到 openbot-cli.mjs，请确认已安装 OpenBot 或在 .env 中设置 OPENBOT_CLI_PATH',
        promptFile: file,
      });
    }
    const agent = resolveOpenbotAgent(config);
    if (!agent) {
      return Promise.resolve({
        ok: false,
        error: 'OPENBOT_AGENT 未设置（请填写 OpenBot 中的 Bot 名称或 ID，并开启其 Local scripts 权限）',
        promptFile: file,
      });
    }

    const timeoutMs = Math.max(30000, Number(config.agentTimeoutMs) || 900000);
    const minutes = Math.max(1, Math.round(timeoutMs / 60000));

    return (async () => {
      const args = ['run', agent, '-', '--wait', '--timeout', `${minutes}m`, '--json'];
      const res = await execOpenbot(cliScript, args, promptText, timeoutMs + 30000, config.agentCwd);

      if (!res.ok) {
        let hint = '';
        if (res.code === 3) hint = '（Bot 正在等待人工审批，请在 OpenBot 桌面端确认）';
        if (res.code === 5) hint = '（无法连接 OpenBot 或未找到该 Bot，请确认 OpenBot 已打开且开启了 Local scripts）';
        return {
          ok: false,
          error: `openbot-cli 执行失败${hint}: ${res.error}`,
          stdout: res.stdout,
          stderr: res.stderr,
          promptFile: file,
        };
      }

      // 若 CLI 按 JSON 返回，只从结构化字段提取正文，严禁将原始 JSON stdout 原样回发到聊天群
      const text = res.parsed ? extractReplyText(res.parsed) : String(res.stdout || '').trim();
      const deliveryId = res.parsed?.deliveryId || res.parsed?.chatId || res.parsed?.sessionId || agent;
      return {
        ok: Boolean(text),
        error: text ? null : `openbot-cli 未返回可回推文本: ${res.stdout.slice(-300)}`,
        text,
        taskId: String(deliveryId),
        state: res.parsed?.status || res.parsed?.state || 'completed',
        contextTokens: null,
        stdout: res.stdout,
        stderr: res.stderr,
        promptFile: file,
      };
    })();
  },
};
