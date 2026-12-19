const { extractJson, spawnCapture } = require('../../core/src/utils');

const MAX_ORCA_ARG_PROMPT_CHARS = 22000;

function resolveOrcaOptions(config = {}) {
  return {
    bin: String(config.orcaCliPath || config.orcaCliCommand || process.env.ORCA_CLI_COMMAND || 'orca').trim() || 'orca',
    bot: String(config.orcaBot ?? process.env.ORCA_BOT ?? '').trim(),
    agentId: String(config.orcaAgentId ?? process.env.ORCA_AGENT_ID ?? '').trim(),
    provider: String(config.orcaProvider ?? process.env.ORCA_PROVIDER ?? 'claude').trim() || 'claude',
    worktree: String(config.orcaWorktree ?? process.env.ORCA_WORKTREE ?? '').trim(),
    allowFallbackLaunch: config.orcaAllowFallbackLaunch !== undefined
      ? Boolean(config.orcaAllowFallbackLaunch)
      : process.env.ORCA_ALLOW_FALLBACK_LAUNCH === '1',
  };
}

async function execOrca(args, timeoutMs, cwd, bin = 'orca') {
  const res = await spawnCapture(bin, args, {
    cwd,
    timeoutMs,
    label: `orca ${args.slice(0, 3).join(' ')}`,
  });
  if (res.timedOut) {
    return {
      ok: false,
      timedOut: true,
      code: res.code ?? -1,
      parsed: null,
      error: `orca 命令超时（${Math.round(timeoutMs / 1000)}s）`,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  if (res.code === -1 && res.error) {
    return { ok: false, timedOut: false, code: -1, parsed: null, error: res.error, stdout: res.stdout, stderr: res.stderr };
  }
  const parsed = extractJson(res.stdout);
  const apiOk = parsed ? parsed.ok !== false : res.code === 0;
  const errMsg = parsed?.error?.message || parsed?.error?.code || (res.stderr || res.stdout).trim().slice(-300);
  return {
    ok: res.code === 0 && apiOk,
    timedOut: false,
    code: res.code,
    parsed,
    error: apiOk && res.code === 0 ? null : (errMsg || `orca 退出码 ${res.code}`),
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function clipPromptForCliArg(promptText, promptFile) {
  const raw = String(promptText || '');
  if (raw.length <= MAX_ORCA_ARG_PROMPT_CHARS) return raw;
  const hint = promptFile ? `（完整上下文已保存于 ${promptFile}，超长部分请直接读取该文件）` : '（超长正文已省略中间段落）';
  const headLen = 9000;
  const tailLen = 9000;
  return `${raw.slice(0, headLen)}\n\n... ${hint} ...\n\n${raw.slice(-tailLen)}`;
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

function extractMessageList(parsed) {
  const payload = parsed?.result || parsed || {};
  const list = payload.messages || payload.entries || payload.items || [];
  return Array.isArray(list) ? list : [];
}

function getEntryId(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.id || entry.messageId || entry.msgId || entry.seq || '').trim();
}

function getEntryFingerprint(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const role = String(entry.role || entry.author || entry.sender || entry.type || '').toLowerCase();
  const id = getEntryId(entry);
  const ts = String(entry.createdAt || entry.timestamp || entry.at || '').trim();
  const txt = extractTextFromEntry(entry);
  return `${role}|${id}|${ts}|${txt}`;
}

function buildReadBaseline(parsed) {
  const payload = parsed?.result || parsed || {};
  const list = extractMessageList(parsed);
  const lastEntry = list.length ? list[list.length - 1] : null;
  return {
    lastId: lastEntry ? getEntryId(lastEntry) : '',
    lastFp: lastEntry ? getEntryFingerprint(lastEntry) : '',
    lastAssistantText: typeof payload.lastAssistantMessage === 'string' ? payload.lastAssistantMessage.trim() : '',
    scalarText: typeof payload.text === 'string' ? payload.text.trim() : '',
  };
}

function extractAssistantReply(parsed, baseline = null) {
  const payload = parsed?.result || parsed || {};
  let list = extractMessageList(parsed);
  if (baseline && list.length > 0) {
    let idx = -1;
    if (baseline.lastId) {
      idx = list.findIndex((m) => getEntryId(m) === baseline.lastId);
    }
    if (idx < 0 && baseline.lastFp) {
      idx = list.map(getEntryFingerprint).lastIndexOf(baseline.lastFp);
    }
    if (idx >= 0) {
      list = list.slice(idx + 1);
    }
  }
  if (list.length > 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || typeof m !== 'object') continue;
      const role = String(m.role || m.author || m.sender || m.type || '').toLowerCase();
      if (role === 'assistant' || role === 'agent' || role === 'bot' || role === 'model') {
        const text = extractTextFromEntry(m);
        if (text) return text;
      }
    }
    if (baseline) return '';
  }
  if (typeof payload.lastAssistantMessage === 'string' && payload.lastAssistantMessage.trim()) {
    const t = payload.lastAssistantMessage.trim();
    if (!baseline || t !== baseline.lastAssistantText) return t;
  }
  if (typeof payload.text === 'string' && payload.text.trim()) {
    const t = payload.text.trim();
    if (!baseline || t !== baseline.scalarText) return t;
  }
  return '';
}

module.exports = {
  id: 'orca',
  name: 'Orca Chat Agent',
  _internal: { resolveOrcaOptions, extractAssistantReply, buildReadBaseline, clipPromptForCliArg },
  describe(config) {
    const opts = resolveOrcaOptions(config);
    if (opts.bot) {
      return `（Bot: ${opts.bot}）`;
    }
    if (opts.agentId) {
      return `（固定会话: ${opts.agentId}）`;
    }
    return `（自动按群创建 Chat 会话, provider: ${opts.provider}）`;
  },
  run(promptText, taskId, file, _images, config, ctx = {}) {
    const opts = resolveOrcaOptions(config);
    const claimed = ctx.claimedSessionIds || new Set();
    const reserveSession = typeof ctx.reserveSession === 'function' ? ctx.reserveSession : () => true;
    const releaseSession = typeof ctx.releaseSession === 'function' ? ctx.releaseSession : () => {};
    const cwd = config.agentCwd;
    const rawTimeout = Number(config.agentTimeoutMs);
    const totalTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(24 * 60 * 60 * 1000, Math.max(10000, rawTimeout))
      : 900000;
    const deadline = Date.now() + totalTimeoutMs;

    return (async () => {
      let sessionId = normalizeSessionId(opts.agentId || taskId);
      let justLaunched = false;
      let reservedId = '';
      const tryReserve = (id) => {
        if (!id) return false;
        if (!reserveSession(id)) return false;
        reservedId = id;
        return true;
      };

      try {
        // 若配置了 ORCA_BOT（Bot 名称），自动解析该 Bot 下未被其他群/并发任务占用的 Chat 会话
        if (!sessionId && opts.bot) {
          const chatsRes = await execOrca(['bot', 'chats', '--bot', opts.bot, '--json'], 30000, cwd, opts.bin);
          if (!chatsRes.ok) {
            return {
              ok: false,
              error: `orca bot chats 查找 Bot「${opts.bot}」失败: ${chatsRes.error}`,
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
              error: `Bot「${opts.bot}」下未找到可用的 Chat 会话，请先在 Orca 中打开该 Bot`,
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
          } else if (opts.allowFallbackLaunch) {
            console.log(`[orca] Bot「${opts.bot}」现有会话均被其他群占用，已显式开启 fallback，为 ${ctx.chatId || '当前群'} 新建独立 Chat`);
          } else {
            return {
              ok: false,
              error: `Bot「${opts.bot}」当前 ${openChats.length} 个会话均已被其他群占用。为防止丢失 Bot 人设，未自动退回裸 Chat——请在 Orca 中为该 Bot 新开一个 Chat，或改用 Worktree 模式（配置 orcaWorktree / 去掉 orcaBot）。`,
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
            '--agent', opts.provider,
            '--surface', 'chat',
            '--json',
          ];
          const targetWt = ctx.worktreeSelector || opts.worktree;
          if (targetWt) {
            launchArgs.push('--worktree', targetWt);
          }
          const launched = await execOrca(launchArgs, 60000, cwd, opts.bin);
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
          justLaunched = true;
        } else if (!reservedId) {
          tryReserve(sessionId);
        }

        // 在复用既有会话时记录发信前最后一条消息游标，防止 wait 结束后误读取上一轮旧回复
        let baseline = null;
        if (!justLaunched && sessionId) {
          const preRead = await execOrca(['agent', 'read', sessionId, '--limit', '10', '--json'], 15000, cwd, opts.bin);
          if (preRead.ok && preRead.parsed) {
            baseline = buildReadBaseline(preRead.parsed);
          }
        }

        // 1. 发送消息到 Orca Chat 会话（使用 -- 隔离开头 - 参数，超长文本安全裁剪并保留完整提示文件引用）
        const safePrompt = clipPromptForCliArg(promptText, file);
        const sent = await execOrca(['agent', 'send', '--json', '--', sessionId, safePrompt], 60000, cwd, opts.bin);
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
          lastWait = await execOrca(['agent', 'wait', requestId, '--timeout', String(sliceSec), '--json'], (sliceSec + 30) * 1000, cwd, opts.bin);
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
        const read = await execOrca(['agent', 'read', sessionId, '--limit', '10', '--json'], 30000, cwd, opts.bin);
        if (!read.ok) {
          return {
            ok: false,
            error: `orca agent read 失败: ${read.error}`,
            stdout: read.stdout,
            stderr: read.stderr,
            promptFile: file,
          };
        }

        const text = extractAssistantReply(read.parsed, baseline);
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
