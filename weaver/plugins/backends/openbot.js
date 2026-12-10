const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { extractJson } = require('../../core/utils');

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
  return '';
}

function execOpenbot(cliScript, args, stdinText, timeoutMs, cwd) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, code: 4, error: `openbot-cli 超时（${Math.round(timeoutMs / 60000)} 分钟）`, stdout, stderr });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, error: `无法启动 openbot-cli: ${e.message}`, stdout, stderr });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const parsed = extractJson(stdout);
      resolve({
        ok: code === 0,
        code,
        parsed,
        stdout,
        stderr,
        error: code === 0 ? null : ((parsed?.error || stderr || stdout).toString().trim().slice(-300) || `openbot-cli 退出码 ${code}`),
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.end(String(stdinText), 'utf8');
    } else {
      child.stdin.end();
    }
  });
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
  resolveOpenbotCli,
  describe(config) {
    const cli = resolveOpenbotCli(config);
    return `（Agent: ${config.openbotAgent || '未设置 OPENBOT_AGENT'}, CLI: ${cli ? '已就绪' : '未找到 openbot-cli.mjs'}）`;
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
    const agent = String(config.openbotAgent || '').trim();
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
      // 当群发了「新会话」（taskId 为空）时，可按需触发 new-chat；首轮若已有历史聊天直接 run 即可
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

      const text = extractReplyText(res.parsed) || String(res.stdout || '').trim();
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
