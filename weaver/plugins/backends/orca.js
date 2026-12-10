const { spawn } = require('node:child_process');
const { extractJson } = require('../../core/utils');

const ORCA_BIN = process.env.ORCA_CLI_COMMAND || 'orca';

function execOrca(args, timeoutMs, cwd) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    const child = spawn(ORCA_BIN, args, {
      cwd,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, code: -1, error: `orca 命令超时: orca ${args.slice(0, 3).join(' ')}`, stdout, stderr });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, error: `无法启动 orca: ${e.message}`, stdout, stderr });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const parsed = extractJson(stdout);
      const apiOk = parsed ? parsed.ok !== false : code === 0;
      const errMsg = parsed?.error?.message || parsed?.error?.code || (stderr || stdout).trim().slice(-300);
      resolve({
        ok: code === 0 && apiOk,
        code,
        parsed,
        error: apiOk && code === 0 ? null : (errMsg || `orca 退出码 ${code}`),
        stdout,
        stderr,
      });
    });
  });
}

function normalizeSessionId(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  return s.startsWith('orca_session_id:') ? s : `orca_session_id:${s}`;
}

function extractTextFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const candidate = entry.text ?? entry.content ?? entry.message?.content ?? entry.message?.text;
  if (typeof candidate === 'string') return candidate.trim();
  if (Array.isArray(candidate)) {
    return candidate
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && (part.type === 'text' || !part.type)) {
          return part.text || part.content || '';
        }
        return '';
      })
      .join('\n')
      .trim();
  }
  return '';
}

function extractAssistantReply(parsed) {
  const payload = parsed?.result || parsed || {};
  const list = payload.messages || payload.entries || payload.items || [];
  if (Array.isArray(list) && list.length > 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || typeof m !== 'object') continue;
      const role = String(m.role || m.author || m.sender || m.type || '').toLowerCase();
      if (role === 'assistant' || role === 'agent' || role === 'bot' || role === 'model') {
        const text = extractTextFromEntry(m);
        if (text) return text;
      }
    }
  }
  if (typeof payload.lastAssistantMessage === 'string' && payload.lastAssistantMessage.trim()) {
    return payload.lastAssistantMessage.trim();
  }
  if (typeof payload.text === 'string' && payload.text.trim()) {
    return payload.text.trim();
  }
  return '';
}

module.exports = {
  id: 'orca',
  name: 'Orca Chat Agent',
  describe(config) {
    if (config.orcaBot) {
      return `（Bot: ${config.orcaBot}）`;
    }
    if (config.orcaAgentId) {
      return `（固定会话: ${config.orcaAgentId}）`;
    }
    return `（自动按群创建 Chat 会话, provider: ${config.orcaProvider || 'claude'}）`;
  },
  run(promptText, taskId, file, _images, config, ctx = {}) {
    const claimed = ctx.claimedSessionIds || new Set();
    const reserveSession = typeof ctx.reserveSession === 'function' ? ctx.reserveSession : () => true;
    const releaseSession = typeof ctx.releaseSession === 'function' ? ctx.releaseSession : () => {};
    const cwd = config.agentCwd;
    const totalTimeoutMs = Math.max(30000, Number(config.agentTimeoutMs) || 900000);
    const deadline = Date.now() + totalTimeoutMs;

    return (async () => {
      let sessionId = normalizeSessionId(config.orcaAgentId || taskId);
      let reservedId = '';
      const tryReserve = (id) => {
        if (!id) return false;
        if (!reserveSession(id)) return false;
        reservedId = id;
        return true;
      };

      try {
        // 若配置了 ORCA_BOT（Bot 名称），自动解析该 Bot 下未被其他群/并发任务占用的 Chat 会话
        if (!sessionId && config.orcaBot) {
          const chatsRes = await execOrca(['bot', 'chats', '--bot', config.orcaBot, '--json'], 30000, cwd);
          if (!chatsRes.ok) {
            return {
              ok: false,
              error: `orca bot chats 查找 Bot「${config.orcaBot}」失败: ${chatsRes.error}`,
              stdout: chatsRes.stdout,
              stderr: chatsRes.stderr,
              promptFile: file,
            };
          }
          const chats = chatsRes.parsed?.result?.chats || [];
          // 跳过已关闭会话以及 Orca 内部共享房间会话（bot-group-member-*），防止把 OA 群消息误投到共享房间
          const openChats = chats.filter((c) => c && c.id && !c.closed && !String(c.id).startsWith('bot-group-member-'));
          if (!openChats.length) {
            return {
              ok: false,
              error: `Bot「${config.orcaBot}」下未找到可用的 Chat 会话，请先在 Orca 中打开该 Bot`,
              stdout: chatsRes.stdout,
              stderr: chatsRes.stderr,
              promptFile: file,
            };
          }
          // 优先选未被其他群占用、且能原子占位的 Chat（先 Home Chat 再其余 Chat）
          const ordered = [...openChats.filter((c) => c.home), ...openChats.filter((c) => !c.home)];
          const picked = ordered.find((c) => {
            const norm = normalizeSessionId(c.id);
            return !claimed.has(norm) && tryReserve(norm);
          });
          if (picked) {
            sessionId = normalizeSessionId(picked.id);
          } else if (config.orcaAllowFallbackLaunch) {
            console.log(`[orca] Bot「${config.orcaBot}」现有会话均被其他群占用，已显式开启 fallback，为 ${ctx.chatId || '当前群'} 新建独立 Chat`);
          } else {
            return {
              ok: false,
              error: `Bot「${config.orcaBot}」当前 ${openChats.length} 个会话均已被其他群占用。为防止丢失 Bot 人设，未自动退回裸 Chat——请在 Orca 中为该 Bot 新开一个 Chat，或改用 Worktree 模式（配置 orcaWorktree / 去掉 orcaBot）。`,
              stdout: chatsRes.stdout,
              stderr: chatsRes.stderr,
              promptFile: file,
            };
          }
        }

        // 若未配置 ORCA_BOT / ORCA_AGENT_ID 且当前无历史会话，在 Orca 中启动一个新的 Chat Agent 会话（支持绑定目标 Worktree）
        if (!sessionId) {
          const launchArgs = [
            'agent', 'launch',
            '--agent', config.orcaProvider || 'claude',
            '--surface', 'chat',
            '--json',
          ];
          const targetWt = ctx.worktreeSelector || config.orcaWorktree;
          if (targetWt) {
            launchArgs.push('--worktree', targetWt);
          }
          const launched = await execOrca(launchArgs, 60000, cwd);
          if (!launched.ok) {
            return {
              ok: false,
              error: `orca agent launch 失败（请确认 Orca 桌面端已打开）: ${launched.error}`,
              stdout: launched.stdout,
              stderr: launched.stderr,
              promptFile: file,
            };
          }
          const res = launched.parsed?.result || launched.parsed || {};
          const createdId = res.outcome?.sessionId || res.outcome?.orcaSessionId || res.orcaSessionId || res.sessionId || res.agent?.orcaSessionId || '';
          sessionId = normalizeSessionId(createdId);
          if (!sessionId) {
            return {
              ok: false,
              error: `orca agent launch 未返回 sessionId: ${launched.stdout.slice(-300)}`,
              stdout: launched.stdout,
              stderr: launched.stderr,
              promptFile: file,
            };
          }
          tryReserve(sessionId);
        } else if (!reservedId) {
          tryReserve(sessionId);
        }

        // 1. 发送消息到 Orca Chat 会话（原生 argv 数组传参，完整保留换行与特殊字符）
        const sent = await execOrca(['agent', 'send', sessionId, promptText, '--json'], 60000, cwd);
        if (!sent.ok) {
          return {
            ok: false,
            error: `orca agent send 失败: ${sent.error}`,
            stdout: sent.stdout,
            stderr: sent.stderr,
            promptFile: file,
          };
        }

        const sendRes = sent.parsed?.result || sent.parsed || {};
        const requestId = sendRes.receipt?.requestId || sendRes.mutation?.requestId || sendRes.requestId || sendRes.request_id || sendRes.id || '';
        if (!requestId) {
          return {
            ok: false,
            error: `orca agent send 未返回 requestId: ${sent.stdout.slice(-300)}`,
            stdout: sent.stdout,
            stderr: sent.stderr,
            promptFile: file,
          };
        }

        // 2. 分段等待回复结束（orca agent wait 单次上限 600 秒）
        let lastWait = null;
        while (true) {
          const remainingSec = Math.floor((deadline - Date.now()) / 1000);
          if (remainingSec <= 0) {
            return {
              ok: false,
              error: `orca agent wait 超时（${Math.round(totalTimeoutMs / 60000)} 分钟）`,
              stdout: lastWait?.stdout || sent.stdout,
              stderr: lastWait?.stderr || sent.stderr,
              promptFile: file,
            };
          }
          const sliceSec = Math.max(5, Math.min(600, remainingSec));
          lastWait = await execOrca(['agent', 'wait', requestId, '--timeout', String(sliceSec), '--json'], (sliceSec + 30) * 1000, cwd);
          const waitRes = lastWait.parsed?.result || lastWait.parsed || {};
          const waitStatus = String(waitRes.status || waitRes.state || '').toLowerCase();

          if (lastWait.ok || waitStatus === 'done') {
            break;
          }
          if (lastWait.code === 2 || waitStatus === 'timed_out') {
            continue;
          }
          return {
            ok: false,
            error: `orca agent wait 失败（status=${waitStatus || 'unknown'}）: ${lastWait.error}`,
            stdout: lastWait.stdout,
            stderr: lastWait.stderr,
            promptFile: file,
          };
        }

        // 3. 读取最新助手回复
        const read = await execOrca(['agent', 'read', sessionId, '--limit', '10', '--json'], 30000, cwd);
        if (!read.ok) {
          return {
            ok: false,
            error: `orca agent read 失败: ${read.error}`,
            stdout: read.stdout,
            stderr: read.stderr,
            promptFile: file,
          };
        }

        const text = extractAssistantReply(read.parsed);
        return {
          ok: Boolean(text),
          error: text ? null : `orca agent read 未提取到助手回复: ${read.stdout.slice(-300)}`,
          text,
          taskId: sessionId,
          state: 'completed',
          contextTokens: null,
          stdout: read.stdout,
          stderr: read.stderr,
          promptFile: file,
        };
      } finally {
        if (reservedId) releaseSession(reservedId);
      }
    })();
  },
};
