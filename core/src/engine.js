const crypto = require('node:crypto');
const path = require('node:path');
const { appendJsonl, plainify, extractExplicitPublicReply, buildQuoteSummary } = require('./utils');

function summarizeTextForLog(text) {
  const s = String(text ?? '');
  if (!s) return 'len=0';
  const hash = crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 8);
  return `len=${s.length}#${hash}`;
}

const STATUS_KEYWORDS = ['/status', '当前状态', '状态'];
const CLEAR_KEYWORDS = ['/clear', '取消排队', '清空队列'];

function formatChannelReply(raw, chCaps = {}) {
  const explicit = extractExplicitPublicReply(raw);
  const text = explicit || String(raw || '').trim();
  if (!text) return '';
  return chCaps.markdown ? text : plainify(text);
}

function createEngine({ config, storage, groupManager, agentManager, taskRegistry, lockManager, promptBuilder, backendRunner, channelRegistry, runtimeHost, onStateChange = null }) {
  // 按「Agent × 群」维护独立队列：
  // - 同一群 + 同一 Agent：严格串行（不打乱同一条会话线程）
  // - 同一 Agent + 不同群（场景 1）：可并行（受单 Agent maxConcurrent 上限约束，OpenMausBot 天然按 --task 独立 thread）
  // - 不同 Agent + 同一群 / 多群（场景 2 & 3）：可并行（受全局 config.maxParallel 上限约束）
  const queues = new Map(); // key(agentId|channel|chatId) -> { agentId, maxConcurrent, running, current, pending: [] }
  const agentRunning = new Map(); // agentId -> running count
  const seenSelfMsgIds = new Map(); // 真实触发消息 ID 二次精准去重（防公网隧道双推间隔 > DEDUPE_WINDOW_MS）
  let runningCount = 0;
  let inFlightInbound = 0;
  let intakePaused = false;
  const pausedAgents = new Set();
  const drainWaiters = new Set();
  let verifyProbe = { active: false, agentId: '', channel: '', mode: 'inbound_only', requireMention: false, startedAt: 0 };

  function setVerifyProbe(opts = {}) {
    verifyProbe = {
      active: Boolean(opts.active),
      agentId: String(opts.agentId || '').trim(),
      channel: String(opts.channel || '').trim(),
      mode: opts.mode === 'full_observe' ? 'full_observe' : 'inbound_only',
      requireMention: Boolean(opts.requireMention),
      startedAt: opts.active ? Date.now() : 0,
    };
    emitState({
      stage: 'verify_probe',
      level: 'info',
      channel: verifyProbe.channel,
      agentId: verifyProbe.agentId,
      summary: verifyProbe.active
        ? `已开启联调监听（模式=${verifyProbe.mode === 'inbound_only' ? '仅捕获入站不调用AI' : '全链路验证观察'}）`
        : '已关闭联调监听',
    });
    return { ...verifyProbe };
  }

  function emitTrace(traceId, step) {
    emitState({
      stage: step.stage,
      level: step.level || 'info',
      traceId,
      channel: step.channel || '',
      agentId: step.agentId || '',
      chatId: step.chatId || '',
      reason: step.reason || '',
      summary: step.summary || '',
      ...(step.pushStatus ? { pushStatus: step.pushStatus } : {}),
      ...(step.pushError ? { pushError: step.pushError } : {}),
      ...(step.matchedBot ? { matchedBot: step.matchedBot } : {}),
      ...(step.actionHint ? { actionHint: step.actionHint } : {}),
      ...(step.capture ? { capture: step.capture } : {}),
    });
  }

  function makeTraceId() {
    return `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function getVerifyProbe() {
    return { ...verifyProbe };
  }

  function emitState(ev) {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(ev);
      } catch {
        // 忽略状态回调异常
      }
    }
  }

  function pendingJobs() {
    const out = [];
    for (const q of queues.values()) {
      for (const j of q.pending) out.push(j);
    }
    return out;
  }

  function isAgentDrained(aid) {
    if ((agentRunning.get(aid) || 0) > 0) return false;
    for (const q of queues.values()) {
      if (q.agentId === aid && (q.running || q.pending.length > 0)) return false;
    }
    return inFlightInbound === 0;
  }

  function notifyDrainCheck() {
    const globalDrained = runningCount === 0 && totalPending() === 0 && inFlightInbound === 0;
    for (const waiter of [...drainWaiters]) {
      const done = waiter.agentId ? isAgentDrained(waiter.agentId) : globalDrained;
      if (done) {
        drainWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  function pauseIntake(agentId = '') {
    const aid = String(agentId || '').trim();
    if (aid) {
      pausedAgents.add(aid);
      emitState({ stage: 'intake', level: 'info', agentId: aid, summary: `连接 ${aid} 已暂停接单` });
    } else {
      intakePaused = true;
      emitState({ stage: 'intake', level: 'info', summary: '核心服务已暂停接收新消息' });
    }
    return { paused: intakePaused, pausedAgents: [...pausedAgents] };
  }

  function resumeIntake(agentId = '') {
    const aid = String(agentId || '').trim();
    if (aid) {
      pausedAgents.delete(aid);
      emitState({ stage: 'intake', level: 'info', agentId: aid, summary: `连接 ${aid} 已恢复接单` });
    } else {
      intakePaused = false;
      emitState({ stage: 'intake', level: 'info', summary: '核心服务已恢复接收新消息' });
    }
    return { paused: intakePaused, pausedAgents: [...pausedAgents] };
  }

  function waitForDrain(timeoutMs = 15000, agentId = '') {
    const aid = String(agentId || '').trim();
    const buildRemaining = () => ({
      runningCount: aid ? (agentRunning.get(aid) || 0) : runningCount,
      pendingCount: aid
        ? [...queues.values()].filter((q) => q.agentId === aid).reduce((sum, q) => sum + q.pending.length, 0)
        : totalPending(),
      inFlightInbound,
      running: aid ? runningJobs().filter((j) => j.agentId === aid) : runningJobs(),
      pending: aid ? pendingJobs().filter((j) => j.agentId === aid) : pendingJobs(),
    });
    const checkDrained = () => (
      aid ? isAgentDrained(aid) : (runningCount === 0 && totalPending() === 0 && inFlightInbound === 0)
    );
    if (checkDrained()) {
      return Promise.resolve({ drained: true, timedOut: false, remaining: buildRemaining() });
    }
    return new Promise((resolve) => {
      let done = false;
      const waiter = { agentId: aid, resolve: () => finish(true) };
      const finish = (drained) => {
        if (done) return;
        done = true;
        drainWaiters.delete(waiter);
        if (timer) clearTimeout(timer);
        resolve({ drained, timedOut: !drained, remaining: buildRemaining() });
      };
      drainWaiters.add(waiter);
      const ms = Math.max(0, Number(timeoutMs) || 0);
      const timer = ms > 0 ? setTimeout(() => finish(false), ms) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }

  function resolveAgentLimit(agent) {
    if (agent && Number.isFinite(agent.maxConcurrent) && agent.maxConcurrent >= 1) return agent.maxConcurrent;
    const backend = (agent && agent.overrides && agent.overrides.agentBackend) || config.agentBackend;
    // 由后端插件自行声明默认并发上限（如单聊天窗口后端声明 defaultMaxConcurrent: 1），内核不硬编码具体后端名
    const adapter = backendRunner && typeof backendRunner.getAdapter === 'function' ? backendRunner.getAdapter(backend) : null;
    if (adapter && Number.isFinite(adapter.defaultMaxConcurrent) && adapter.defaultMaxConcurrent >= 1) {
      return adapter.defaultMaxConcurrent;
    }
    return config.agentMaxConcurrent || 2;
  }

  function queueKey(agent, channel, chatId) {
    return `${agent ? agent.id : '_default'}|${channel || 'unknown'}|${chatId || 'default'}`;
  }

  function getQueue(agent, channel, chatId) {
    const key = queueKey(agent, channel, chatId);
    let q = queues.get(key);
    if (!q) {
      q = {
        key,
        agentId: agent ? agent.id : '_default',
        maxConcurrent: resolveAgentLimit(agent),
        running: false,
        current: null,
        pending: [],
      };
      queues.set(key, q);
    } else {
      q.maxConcurrent = resolveAgentLimit(agent);
    }
    return q;
  }

  function totalPending() {
    let n = 0;
    for (const q of queues.values()) n += q.pending.length;
    return n;
  }

  function runningJobs() {
    return [...queues.values()].filter((q) => q.running && q.current).map((q) => q.current);
  }

  async function sendViaChannel(channelId, payload) {
    if (!config.pushEnabled) return { pushed: false, dryRun: true };
    const ch = channelRegistry.get(channelId);
    if (!ch || typeof ch.sendMessage !== 'function') {
      throw new Error(`通道 ${channelId} 未注册或不支持 sendMessage`);
    }
    return ch.sendMessage(payload);
  }

  async function handleControlCommand(msg) {
    const cmd = String(msg.text || '').trim().toLowerCase();
    const { channel, chatId, atUsers = [], meta = {}, agent = null, traceId = '' } = msg;
    const aid = agent ? agent.id : '';

    if (STATUS_KEYWORDS.includes(cmd)) {
      const ctx = groupManager.resolveGroupContext(chatId, channel);
      const projNames = ctx?.resolvedProjects?.length
        ? ctx.resolvedProjects.map((p) => p.name).join('、')
        : '未绑定（请在 groups.json 配置）';
      const lines = ['📌 当前状态'];
      const jobs = runningJobs();
      if (jobs.length) {
        for (const j of jobs) {
          const sec = Math.max(1, Math.round((Date.now() - j.startedAt) / 1000));
          const elapsed = sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec}秒`;
          lines.push(`· 运行中${j.agentId ? `[${j.agentId}]` : ''}：${j.quoteSummary || j.question.slice(0, 24)}（已耗时 ${elapsed}）`);
        }
      } else {
        lines.push('· 运行中：空闲');
      }
      lines.push(`· 排队数：${totalPending()} 条（全局并发上限 ${config.maxParallel}，冲突策略 ${config.conflictStrategy || 'auto'}）`);
      lines.push(`· 当前后端：${(agent?.overrides?.agentBackend) || config.agentBackend}${agent ? `（Agent: ${agent.id}）` : ''}`);
      lines.push(`· 本群项目：${projNames}`);
      if (taskRegistry) {
        const activeTasks = taskRegistry.list({ status: 'running' });
        lines.push(`· 进行中开发任务：${activeTasks.length} 个${activeTasks.length ? '（' + activeTasks.slice(0, 5).map((t) => `${t.id}[${t.agentId}]`).join('、') + '）' : ''}`);
      }
      if (lockManager) {
        const held = lockManager.list();
        if (held.length) {
          lines.push(`· 持有中仓库锁：${held.map((l) => `${l.name}(${l.owner})`).join('、')}`);
        }
      }
      const text = lines.join('\n');
      console.log(`[指令] /status 通道=${channel} 群=${chatId} agent=${agent?.id || '-'} running=${jobs.length} pending=${totalPending()}`);
      let pushed = false;
      let pushError = null;
      if (config.pushEnabled) {
        try {
          await sendViaChannel(channel, { chatId, text, atUsers, meta, markdown: true });
          pushed = true;
        } catch (e) {
          pushError = e.message;
          console.log(`[指令回推失败] ${e.message}`);
        }
      }
      appendJsonl(config.replyLog, {
        time: new Date().toISOString(),
        channel,
        agentId: aid,
        scid: chatId,
        from: msg.senderId || '',
        question: msg.text || '',
        answer: text,
        state: 'command',
        taskId: null,
        agentError: null,
        pushed,
        pushError,
        pushEnabled: config.pushEnabled,
      });
      emitTrace(traceId || makeTraceId(), {
        stage: 'push',
        level: pushError ? 'error' : 'info',
        channel,
        agentId: aid,
        chatId,
        pushStatus: pushError ? 'failed' : (pushed ? 'pushed' : 'skipped'),
        pushError: pushError || '',
        summary: pushError
          ? `指令回推失败：${String(pushError).slice(0, 120)}`
          : (pushed ? '指令结果已原路回推至来源会话' : '按配置跳过指令回推（PUSH_ENABLED=0）'),
      });
      return true;
    }

    if (CLEAR_KEYWORDS.includes(cmd)) {
      // 只清本群 + 目标 Agent 的排队任务，绝不误清其他群或其他 Agent 的队列
      const targetAgentId = agent ? agent.id : null;
      let cleared = 0;
      for (const q of queues.values()) {
        if (targetAgentId && q.agentId !== targetAgentId) continue;
        const keep = q.pending.filter((j) => !(j.channel === channel && j.chatId === chatId));
        cleared += q.pending.length - keep.length;
        q.pending = keep;
      }
      const scopeTip = targetAgentId ? `本群 [${targetAgentId}]` : '本群';
      const text = cleared > 0
        ? `✅ 已清空${scopeTip}等待队列（取消了 ${cleared} 条排队任务，正在执行中的任务不受影响）。`
        : `${scopeTip}当前没有排队中的任务。`;
      console.log(`[指令] /clear 通道=${channel} 群=${chatId} agent=${targetAgentId || '*'} cleared=${cleared}`);
      let pushed = false;
      let pushError = null;
      if (config.pushEnabled) {
        try {
          await sendViaChannel(channel, { chatId, text, atUsers, meta, markdown: false });
          pushed = true;
        } catch (e) {
          pushError = e.message;
          console.log(`[指令回推失败] ${e.message}`);
        }
      }
      appendJsonl(config.replyLog, {
        time: new Date().toISOString(),
        channel,
        agentId: aid,
        scid: chatId,
        from: msg.senderId || '',
        question: msg.text || '',
        answer: text,
        state: 'command',
        taskId: null,
        agentError: null,
        pushed,
        pushError,
        pushEnabled: config.pushEnabled,
      });
      emitTrace(traceId || makeTraceId(), {
        stage: 'push',
        level: pushError ? 'error' : 'info',
        channel,
        agentId: aid,
        chatId,
        pushStatus: pushError ? 'failed' : (pushed ? 'pushed' : 'skipped'),
        pushError: pushError || '',
        summary: pushError
          ? `指令回推失败：${String(pushError).slice(0, 120)}`
          : (pushed ? '指令结果已原路回推至来源会话' : '按配置跳过指令回推（PUSH_ENABLED=0）'),
      });
      return true;
    }

    if (runtimeHost) {
      let customReplyCalled = false;
      let customPushed = false;
      let customPushError = null;
      const trackedReply = async (replyText, opts = {}) => {
        customReplyCalled = true;
        try {
          const res = await sendViaChannel(channel, { chatId, text: replyText, atUsers, meta, ...opts });
          if (config.pushEnabled && res?.pushed !== false && res?.dryRun !== true) {
            customPushed = true;
          }
          return res;
        } catch (e) {
          customPushError = e.message;
          throw e;
        }
      };
      const handled = await runtimeHost.runCustomCommand(cmd, {
        channel,
        chatId,
        chatType: msg.chatType || 'group',
        senderId: msg.senderId || '',
        senderName: msg.senderName || '',
        text: msg.text,
        atUsers,
        meta,
        agent,
        reply: trackedReply,
      });
      if (handled) {
        if (customReplyCalled) {
          emitTrace(traceId || makeTraceId(), {
            stage: 'push',
            level: customPushError ? 'error' : 'info',
            channel,
            agentId: aid,
            chatId,
            pushStatus: customPushError ? 'failed' : (customPushed ? 'pushed' : 'skipped'),
            pushError: customPushError || '',
            summary: customPushError
              ? `扩展指令回推失败：${String(customPushError).slice(0, 120)}`
              : (customPushed ? '扩展指令回复已原路回推至来源会话' : '按配置跳过扩展指令回推（PUSH_ENABLED=0）'),
          });
        }
        return true;
      }
    }

    return false;
  }

  function enqueue(job) {
    const q = getQueue(job.agent, job.channel, job.chatId);
    if (q.pending.length >= config.maxPending) {
      console.log(`[丢弃] 队列已满（${config.maxPending}），跳过 (${summarizeTextForLog(job.question)})`);
      if (config.pushEnabled) {
        const fullTip = `当前排队任务较多（已满 ${config.maxPending} 条），请稍等前面的处理完后再发。`;
        sendViaChannel(job.channel, {
          chatId: job.chatId,
          text: fullTip,
          atUsers: job.atUsers,
          meta: job.meta,
          markdown: false,
        }).catch((e) => console.log(`[队列满提示回推失败] ${e.message}`));
      }
      return;
    }

    job.enqueuedAt = Date.now();
    q.pending.push(job);
    emitTrace(job.traceId || makeTraceId(), {
      stage: 'queue',
      level: 'info',
      channel: job.channel,
      agentId: q.agentId,
      chatId: job.chatId,
      summary: `已入队（队列第 ${q.pending.length} 位）：${String(job.quoteSummary || job.question || '').slice(0, 60)}`,
    });
    const agentBusy = (agentRunning.get(q.agentId) || 0) >= q.maxConcurrent;
    const globalBusy = runningCount >= config.maxParallel;
    if (q.running || agentBusy || globalBusy) {
      const pos = q.pending.length;
      const isReset = config.resetKeywords.includes(String(job.question || '').trim());
      console.log(`[排队] 通道=${job.channel} 群=${job.chatId} agent=${q.agentId} 队列第 ${pos} 位（running=${runningCount}/${config.maxParallel}）: ${job.question.slice(0, 40)}`);
      if (config.receiptEnabled && !isReset && !job.meta?.suppressReceipt) {
        job.queuedNoticeSent = true;
        const tip = `已收到，当前正在处理其他任务，本条已排进队列（第 ${pos} 位），处理完马上接上。`;
        if (config.pushEnabled) {
          sendViaChannel(job.channel, {
            chatId: job.chatId,
            text: tip,
            atUsers: job.atUsers,
            meta: job.meta,
            markdown: false,
          }).catch((e) => console.log(`[排队回执失败] ${e.message}`));
        }
      }
    }
    schedule();
  }

  // 调度：遍历各「Agent × 群」队列，尊重单 Agent 并发上限与全局并发上限；
  // 当 CONFLICT_STRATEGY=a 时，同一项目内自动串行（跨项目仍并行）
  function hasRunningProjectOverlap(projectKeys) {
    if (!Array.isArray(projectKeys) || !projectKeys.length) return false;
    for (const q of queues.values()) {
      if (!q.running || !q.current) continue;
      const runningProjects = q.current.projects || [];
      if (runningProjects.some((p) => projectKeys.includes(p))) return true;
    }
    return false;
  }

  function schedule() {
    for (const q of queues.values()) {
      if (runningCount >= config.maxParallel) return;
      if (q.running || !q.pending.length) continue;
      if ((agentRunning.get(q.agentId) || 0) >= q.maxConcurrent) continue;
      if (config.conflictStrategy === 'a') {
        const nextJob = q.pending[0];
        if (hasRunningProjectOverlap(nextJob?.projects)) continue;
      }
      runQueue(q);
    }
  }

  async function runQueue(q) {
    q.running = true;
    runningCount++;
    agentRunning.set(q.agentId, (agentRunning.get(q.agentId) || 0) + 1);
    try {
      while (q.pending.length) {
        if (config.conflictStrategy === 'a' && hasRunningProjectOverlap(q.pending[0]?.projects)) {
          break;
        }
        const job = q.pending.shift();
        q.current = {
          channel: job.channel,
          chatId: job.chatId,
          question: job.question,
          quoteSummary: job.quoteSummary,
          agentId: job.agent ? job.agent.id : '',
          projects: job.projects || [],
          startedAt: Date.now(),
        };
        emitTrace(job.traceId || makeTraceId(), {
          stage: 'running',
          level: 'info',
          channel: job.channel,
          agentId: q.current.agentId,
          chatId: job.chatId,
          summary: `开始调用本地 Bot：${String(job.quoteSummary || job.question || '').slice(0, 60)}`,
        });
        try {
          await handleJob(job);
        } catch (e) {
          console.error('[ERROR] 处理任务异常', e.message);
        } finally {
          // 该轮执行结束即视为改完：自动把该 Agent 在该群的 running 任务转为 idle，不再作为并行进行中任务干扰后续消息
          if (taskRegistry && typeof taskRegistry.markTurnIdle === 'function') {
            taskRegistry.markTurnIdle({
              agentId: job.agent ? job.agent.id : '_default',
              channel: job.channel,
              chatId: job.chatId,
            });
          }
          q.current = null;
          emitTrace(job.traceId || makeTraceId(), {
            stage: 'completed',
            level: 'info',
            channel: job.channel,
            agentId: job.agent ? job.agent.id : '',
            chatId: job.chatId,
            summary: `本轮调用结束：${String(job.quoteSummary || job.question || '').slice(0, 60)}`,
          });
        }
      }
    } finally {
      q.running = false;
      runningCount--;
      const nextCount = Math.max(0, (agentRunning.get(q.agentId) || 1) - 1);
      if (nextCount === 0) agentRunning.delete(q.agentId);
      else agentRunning.set(q.agentId, nextCount);
      if (!q.pending.length) {
        queues.delete(q.key);
      }
      schedule();
      notifyDrainCheck();
    }
  }

  function formatTaskOneLine(t) {
    const wts = Object.entries(t.worktrees || {})
      .map(([r, w]) => `${r}:${(typeof w === 'object' ? w.branch : '') || t.branch || ''}`)
      .filter(Boolean)
      .join(', ');
    return `${t.id}${t.externalId ? `(${t.externalId})` : ''}${wts ? ` [${wts}]` : ''}${t.summary ? ` ${t.summary}` : ''}`;
  }

  // 动态冲突策略上下文（默认 auto）：
  // - 「进行中」严格指此时此刻有 Agent 正在并行修改的任务（改完即归 idle，不算进行中）；
  // - 常态无并行：普通新消息 0 行附加（干干净净）；仅当消息/引用明确点名旧任务号或敏捷单号时，附 1 行 [关联任务] 便于复用原 Worktree；
  // - 真正有并行任务在同时跑时：自动升级策略 B，附 2~3 行紧凑并行提醒，避免同时改同一个文件。
  function buildTaskBlock({ agent, channel, chatId, question, ref, groupCtx }) {
    const strategy = config.conflictStrategy || 'auto';
    const agentId = agent ? agent.id : '_default';
    const projectKeys = (groupCtx?.resolvedProjects || []).map((p) => p.key);

    const { matched } = taskRegistry.matchReferencedTasks(question, ref?.content);
    const myRunningIds = taskRegistry.list({ status: 'running', agentId, channel, chatId }).map((t) => t.id);
    const otherRunningTasks = taskRegistry.listInProjects(projectKeys, myRunningIds, 'running');

    const otherRunningJobs = [...queues.values()].filter((q) => {
      if (!q.running || !q.current) return false;
      if (q.current.channel === channel && q.current.chatId === chatId && (q.current.agentId || '_default') === agentId) return false;
      if (!projectKeys.length) return true;
      return (q.current.projects || []).some((p) => projectKeys.includes(p));
    });

    const useStrategyB = strategy === 'b'
      || (strategy === 'auto' && (otherRunningJobs.length > 0 || otherRunningTasks.length > 0));

    const lines = [];
    if (useStrategyB) {
      lines.push('', `[并行提醒 · 策略B] 同项目此刻有其他任务正在并行修改，请走 wt open 隔离 Worktree，勿同时修改同一文件，提交前跑 wt check：`);
      for (const o of otherRunningTasks.slice(-6)) {
        lines.push(`- 正在修改 ${formatTaskOneLine(o)}（Agent=${o.agentId} 群=${o.chatId || '-'}）`);
      }
      for (const q of otherRunningJobs.slice(0, 4)) {
        lines.push(`- 正在运行 [${q.current.agentId || '_default'}] 群=${q.current.chatId}：${String(q.current.question || '').slice(0, 40)}`);
      }
    }

    if (matched.length) {
      lines.push(`${lines.length ? '' : '\n'}[关联任务] ${matched.map(formatTaskOneLine).join('；')}（返工请传 --task 复用原 Worktree）`);
    }

    return lines.join('\n');
  }

  function matchesSilentFilter(text, meta) {
    if (!text || !meta) return false;
    const silentToken = typeof meta.silentToken === 'string' && meta.silentToken ? meta.silentToken : '';
    if (silentToken && text.includes(silentToken)) return true;
    if (meta.silentPattern) {
      try {
        const re = meta.silentPattern instanceof RegExp ? meta.silentPattern : new RegExp(String(meta.silentPattern));
        if (re.test(text)) return true;
      } catch { /* 忽略非法正则 */ }
    }
    return false;
  }

  async function deliverBackgroundReply(delivery = {}, background = {}) {
    const channel = String(delivery.channel || '').trim();
    const chatId = String(delivery.chatId || '').trim();
    if (!channel || !chatId) return { pushed: false, error: 'missing channel/chatId' };

    const ch = channelRegistry.get(channel);
    const chCaps = ch?.capabilities || {};
    const bgAgent = delivery.agentId && agentManager ? agentManager.getById(delivery.agentId) : null;
    let backgroundAnswer = formatChannelReply(background.text || '', chCaps);
    if (backgroundAnswer && runtimeHost && typeof runtimeHost.runBeforeReply === 'function') {
      backgroundAnswer = await runtimeHost.runBeforeReply(backgroundAnswer, {
        channel,
        chatId,
        agent: bgAgent,
        delivery,
      });
    }
    if (!backgroundAnswer) return { pushed: false, skipped: true };

    const isSilentReply = matchesSilentFilter(backgroundAnswer, delivery.meta);
    let backgroundPushed = false;
    let backgroundPushError = null;
    try {
      if (isSilentReply) {
        console.log(`[后台静默] 通道=${channel} 群=${chatId} 命中静默条件，不推群聊 (${summarizeTextForLog(backgroundAnswer)})`);
      } else if (config.pushEnabled) {
        await sendViaChannel(channel, {
          chatId,
          text: backgroundAnswer,
          atUsers: Array.isArray(delivery.atUsers) ? delivery.atUsers : [],
          replyMsgId: delivery.replyMsgId || '',
          markdown: Boolean(chCaps.markdown),
          meta: { ...(delivery.meta || {}), suppressReceipt: true },
        });
        backgroundPushed = true;
      }
    } catch (e) {
      backgroundPushError = e.message;
      console.log(`[后台结果回推失败] 通道=${channel} 群=${chatId} ${e.message}`);
    }
    const bgState = background.state === 'asking' ? 'background-asking' : 'background-done';
    appendJsonl(config.replyLog, {
      time: new Date().toISOString(),
      channel,
      agentId: delivery.agentId || '',
      scid: chatId,
      from: delivery.senderId || '',
      question: delivery.question || '',
      answer: backgroundAnswer,
      state: bgState,
      taskId: background.taskId || null,
      agentError: null,
      pushed: backgroundPushed,
      pushError: backgroundPushError,
      pushEnabled: config.pushEnabled,
      promptFile: background.promptFile || delivery.promptFile || null,
      receiptSent: false,
      receiptError: null,
    });
    console.log(`[后台回答] (${summarizeTextForLog(backgroundAnswer)})`);
    console.log(`[后台已回推] ${backgroundPushed}${backgroundPushError ? ` (${backgroundPushError})` : (isSilentReply ? '（静默拦截）' : '')}`);
    const pushStep = {
      stage: 'push',
      level: backgroundPushError ? 'error' : 'info',
      channel,
      agentId: delivery.agentId || '',
      chatId,
      pushStatus: backgroundPushError ? 'failed' : (backgroundPushed ? 'pushed' : (isSilentReply ? 'silent' : 'skipped')),
      pushError: backgroundPushError || '',
      summary: backgroundPushError
        ? `后台回推失败：${backgroundPushError}`
        : (backgroundPushed
          ? '后台任务结果已原路回推'
          : (isSilentReply ? '后台任务静默处理（未外发群消息）' : '后台任务结果按配置跳过回推')),
    };
    if (delivery.traceId) {
      emitTrace(delivery.traceId, pushStep);
    } else {
      emitState(pushStep);
    }
    if (runtimeHost && typeof runtimeHost.runAfterReply === 'function') {
      await runtimeHost.runAfterReply({
        channel,
        chatId,
        senderId: delivery.senderId || '',
        senderName: delivery.senderName || '',
        question: delivery.question || '',
        answer: backgroundAnswer,
        error: null,
        pushed: backgroundPushed,
        suppressed: isSilentReply,
        pushError: backgroundPushError,
        taskId: background.taskId || null,
        contextTokens: null,
        meta: delivery.meta || {},
        agent: bgAgent,
        state: bgState,
        runnerSilent: false,
        isBackground: true,
      });
    }
    return { pushed: backgroundPushed, suppressed: isSilentReply, error: backgroundPushError };
  }

  async function handleJob(job) {
    const {
      channel,
      channelName,
      chatType = 'group',
      question,
      chatId,
      senderId,
      senderName = '',
      atUsers = [],
      history = [],
      images = [],
      files = [],
      queuedNoticeSent = false,
      quoteSummary = '',
      ref = null,
      replyMsgId = '',
      meta = {},
      agent = null,
      delegate = null,
    } = job;

    // 会话按「群 × Agent」隔离：同一群里不同开发 Agent 各用各的会话，避免上下文串线
    const sessionChatId = agent ? `${chatId}@${agent.id}` : chatId;
    const started = Date.now();
    const ch = channelRegistry.get(channel);
    const chCaps = ch?.capabilities || {};

    // 群成员发重置关键词：直接换新会话，不惊动 Agent
    if (config.resetKeywords.includes(String(question).trim())) {
      storage.forgetSession(channel, sessionChatId);
      const notice = '已开启新会话，之前的上下文不再带入。请继续。';
      let pushed = false;
      let pushError = null;
      if (config.pushEnabled) {
        try {
          await sendViaChannel(channel, { chatId, text: notice, atUsers, meta, markdown: false });
          pushed = true;
        } catch (e) {
          pushError = e.message;
        }
      }
      const resetAgentId = agent ? agent.id : '';
      appendJsonl(config.replyLog, {
        time: new Date().toISOString(),
        channel, agentId: resetAgentId, scid: chatId, from: senderId, question,
        answer: notice, state: 'reset', taskId: null,
        agentError: null, pushed, pushError,
        pushEnabled: config.pushEnabled,
        elapsedMs: Date.now() - started,
        promptFile: null,
        sessionBefore: null, sessionReused: false,
      });
      console.log(`[会话] 通道=${channel} 群=${chatId} 已按关键词换新会话`);
      emitTrace(job.traceId || makeTraceId(), {
        stage: 'push',
        level: pushError ? 'error' : 'info',
        channel,
        agentId: resetAgentId,
        chatId,
        pushStatus: pushError ? 'failed' : (pushed ? 'pushed' : 'skipped'),
        pushError: pushError || '',
        summary: pushError
          ? `原路回推失败：${String(pushError).slice(0, 120)}`
          : (pushed ? '已原路回推重置会话提示' : '按配置跳过回推（PUSH_ENABLED=0）'),
      });
      return;
    }

    const existing = storage.currentSession(channel, sessionChatId);
    let promptText = promptBuilder.buildPrompt({
      channel,
      channelName,
      chatType,
      question,
      chatId,
      senderId,
      senderName,
      history,
      images,
      files,
      ref,
      delegate,
      agent,
    });
    const groupCtx = groupManager.resolveGroupContext(chatId, channel);
    // 仅在启用了 worktree 上下文能力（或无 agents.json 的旧单 Agent 模式）时注入托管 Worktree 上下文
    const includeWorktreeContext = !agent || agent.context?.worktree === true;
    if (taskRegistry && includeWorktreeContext) {
      promptText += buildTaskBlock({ agent, channel, chatId, question, ref, groupCtx });
    }
    if (runtimeHost) {
      promptText = await runtimeHost.runBeforePrompt(promptText, {
        channel, chatId, chatType, senderId, senderName, question, history, images, files, ref, agent, groupCtx, delegate, meta,
      });
    }

    // 延迟回执：Agent 迟迟没回完才发，快答不打扰群
    let receiptSent = Boolean(queuedNoticeSent);
    let receiptError = null;
    let receiptTimer = null;
    if (config.receiptEnabled && !queuedNoticeSent && !meta?.suppressReceipt) {
      receiptTimer = setTimeout(async () => {
        receiptSent = true;
        console.log(`[回执] ${config.receiptText}`);
        if (!config.pushEnabled) return;
        try {
          await sendViaChannel(channel, { chatId, text: config.receiptText, atUsers, meta, markdown: false });
        } catch (e) {
          receiptError = e.message;
          console.log(`[回执失败] ${receiptError}`);
        }
      }, config.receiptDelayMs);
    }

    let reused = Boolean(existing);
    const delivery = {
      traceId: job.traceId || '',
      channel,
      chatId,
      senderId,
      senderName,
      agentId: agent ? agent.id : '',
      requirePublicTag: Boolean(agent?.reply?.requirePublicTag),
      question,
      atUsers,
      replyMsgId,
      meta,
    };
    const runCtx = {
      channel,
      channelName,
      chatType,
      chatId,
      groupName: groupCtx?.groupName || '',
      senderId,
      senderName,
      agent,
      question,
      atUsers,
      replyMsgId,
      meta,
      delivery,
      claimedSessionIds: storage.claimedSessionIds(channel, sessionChatId),
      reserveSession: (sid) => (typeof storage.reserveSession === 'function' ? storage.reserveSession(channel, sessionChatId, sid) : true),
      releaseSession: (sid) => { if (typeof storage.releaseSession === 'function') storage.releaseSession(sid, channel, sessionChatId); },
      // Mira 助手先回接单话术、后完成后台任务时，由适配器异步回传明确标注的对外回复。
      onBackgroundReply: (background) => deliverBackgroundReply(delivery, background),
    };
    let r;
    try {
      r = await backendRunner.runAgent(promptText, existing, images, runCtx);

      // 复用旧会话失败时退回新会话重试一次（刻意静默的后台结果或无会话概念的 chat 模式不重试，避免重复发消息）
      if (existing && !r.noSessionRetry && (!r.ok || (!r.text && !r.silent))) {
        console.log(`[会话] 通道=${channel} 群=${chatId} 复用 ${existing} 失败，退回新会话重试`);
        storage.forgetSession(channel, sessionChatId);
        r = await backendRunner.runAgent(promptText, null, images, runCtx);
        reused = false;
      }
    } finally {
      if (receiptTimer) clearTimeout(receiptTimer);
    }
    console.log(`[会话] 通道=${channel} 群=${chatId} ${reused ? '沿用 ' + existing : '新开会话'}`);

    let answer = '';
    let error = null;
    let state = null;
    let taskId = null;
    let contextTokens = null;
    let runnerSilent = false;

    if (!r.ok) {
      error = r.error;
    } else if (r.silent) {
      runnerSilent = true;
      state = r.state || 'silent';
      taskId = r.taskId || null;
      contextTokens = r.contextTokens ?? null;
      if (taskId) storage.rememberSession(channel, sessionChatId, taskId);
    } else {
      state = r.state || null;
      taskId = r.taskId || null;
      contextTokens = r.contextTokens ?? null;
      answer = formatChannelReply(r.text || '', chCaps);
      if (answer && runtimeHost && typeof runtimeHost.runBeforeReply === 'function') {
        answer = await runtimeHost.runBeforeReply(answer, { channel, chatId, agent, delivery });
      }
      if (!answer) {
        error = `Agent 未给出可回推文本（state=${state}）`;
      } else {
        storage.rememberSession(channel, sessionChatId, taskId);
        if (config.sessionMaxContextTokens > 0 && contextTokens !== null && contextTokens >= config.sessionMaxContextTokens) {
          console.log(`[会话] 通道=${channel} 群=${chatId} 上下文 ${contextTokens} token ≥ ${config.sessionMaxContextTokens}，下一条换新会话`);
          storage.forgetSession(channel, sessionChatId);
        }
      }
    }

    // Mira 主会话把消息转交后台线程（told）时不会输出对外文本，此时主动补发即时回执，
    // 否则 20s 回执定时器会被提前清掉，群里在后台任务完成前收不到任何「已收到」提示。
    if (
      runnerSilent && state === 'told' &&
      config.receiptEnabled && config.pushEnabled &&
      !receiptSent && !queuedNoticeSent && !meta?.suppressReceipt
    ) {
      receiptSent = true;
      console.log(`[回执] ${config.receiptText}（后台转交）`);
      try {
        await sendViaChannel(channel, { chatId, text: config.receiptText, atUsers, meta, markdown: false });
      } catch (e) {
        receiptError = e.message;
        console.log(`[回执失败] ${receiptError}`);
      }
    }

    let pushed = false;
    let suppressed = runnerSilent;
    let pushError = null;
    const isSilentReply = Boolean(runnerSilent || matchesSilentFilter(answer, meta));
    const useNativeQuote = Boolean(chCaps.nativeQuote && chatId && replyMsgId);
    const needTextQuoteHeader = !useNativeQuote && Boolean(quoteSummary) && !meta?.suppressQuoteHeader && (
      receiptSent || queuedNoticeSent || (Date.now() - started) >= 10000 || (Array.isArray(history) && history.length > 0)
    );

    if (isSilentReply) {
      suppressed = true;
      console.log(`[静默] 通道=${channel} 群=${chatId} 命中静默条件，不推群聊${answer ? ` (${summarizeTextForLog(answer)})` : ''}`);
    } else if (answer && config.pushEnabled) {
      const finalPushText = needTextQuoteHeader ? `「回复：${quoteSummary}」\n────────────\n${answer}` : answer;
      try {
        await sendViaChannel(channel, {
          chatId,
          text: finalPushText,
          atUsers,
          replyMsgId,
          markdown: Boolean(chCaps.markdown),
          meta,
        });
        pushed = true;
      } catch (e) {
        pushError = e.message;
      }
    } else if (error && config.pushEnabled && !meta?.suppressErrorPush) {
      const fallback = '⚠️ 刚才处理遇到点异常，暂时没完成，麻烦稍后再试一下或联系人工查看。';
      const finalFailText = (!useNativeQuote && quoteSummary) ? `「回复：${quoteSummary}」\n────────────\n${fallback}` : fallback;
      try {
        await sendViaChannel(channel, {
          chatId,
          text: finalFailText,
          atUsers,
          replyMsgId,
          markdown: false,
          meta,
        });
        pushed = true;
      } catch (e) {
        pushError = e.message;
      }
    }

    appendJsonl(config.replyLog, {
      time: new Date().toISOString(),
      channel, agentId: agent ? agent.id : '', scid: chatId, from: senderId, question,
      answer, state, taskId,
      agentError: error,
      pushed, pushError,
      pushEnabled: config.pushEnabled,
      elapsedMs: Date.now() - started,
      promptFile: r.promptFile,
      stderrTail: (r.stderr || '').slice(-500),
      sessionBefore: existing,
      sessionReused: reused,
      contextTokens,
      receiptSent, receiptError,
    });

    if (error) {
      console.log(`[失败] ${error}`);
    } else if (pushError) {
      console.log(`[回答] (${summarizeTextForLog(answer)})`);
      console.log(`[回推失败] ${pushError}`);
    } else {
      console.log(`[回答] (${summarizeTextForLog(answer)})`);
      console.log(`[已回推] ${pushed}${config.pushEnabled ? '' : '（PUSH_ENABLED=0，未回推）'}`);
    }

    emitTrace(job.traceId || makeTraceId(), {
      stage: runnerSilent && state === 'told' ? 'background_wait' : 'push',
      level: (error || pushError) ? 'error' : (state === 'asking' ? 'warning' : 'info'),
      channel,
      agentId: agent ? agent.id : '',
      chatId,
      pushStatus: pushError
        ? 'failed'
        : (pushed ? 'pushed' : (runnerSilent && state === 'told' ? 'waiting_background' : (isSilentReply ? 'silent' : (!config.pushEnabled ? 'skipped' : (error ? 'failed' : 'none'))))),
      pushError: pushError || error || '',
      matchedBot: agent ? `${agent.overrides?.agentBackend || config.agentBackend}` : config.agentBackend,
      actionHint: error
        ? 'agents'
        : (pushError ? 'channels' : (!config.pushEnabled ? 'settings:policy' : '')),
      summary: error
        ? `调用失败：${String(error).slice(0, 120)}`
        : (pushError
          ? `原路回推失败：${String(pushError).slice(0, 120)}`
          : (pushed
            ? '已原路回推至来源会话'
            : (runnerSilent && state === 'told'
              ? '已转交后台线程执行，等待后台最终结果'
              : (!config.pushEnabled ? '按配置跳过回推（PUSH_ENABLED=0）' : '本轮静默处理（未外发群消息）')))),
    });

    if (runtimeHost) {
      await runtimeHost.runAfterReply({
        channel, chatId, senderId, senderName, question, answer, error, pushed, suppressed, pushError, taskId, contextTokens, meta, agent, state, runnerSilent,
      });
    }
  }

  // 统一入口：由任意聊天平台插件调用，传入标准化后的 InboundMessage
  async function handleInbound(rawMsg) {
    const traceId = makeTraceId();
    if (intakePaused) {
      console.log(`[暂停] 核心已暂停接单，忽略入站事件：通道=${rawMsg?.channel || 'unknown'} 群=${rawMsg?.chatId || '-'}`);
      emitTrace(traceId, {
        stage: 'ignored',
        level: 'warning',
        channel: rawMsg?.channel || 'unknown',
        chatId: rawMsg?.chatId || '',
        reason: 'paused',
        actionHint: 'overview',
        summary: '核心已暂停接单，忽略新入站事件',
      });
      return { accepted: false, reason: 'paused' };
    }
    let msg = rawMsg;
    if (runtimeHost) {
      const hookRes = await runtimeHost.runBeforeInbound(msg);
      if (hookRes.stop) {
        console.log(`[拦截] 通道=${msg?.channel || 'unknown'} 原因=${hookRes.reason}`);
        return { accepted: false, reason: hookRes.reason };
      }
      if (hookRes.msg) msg = hookRes.msg;
    }

    const channel = String(msg.channel || 'unknown');
    const ch = channelRegistry.get(channel);
    const channelName = msg.channelName || ch?.name || channel;
    const chatType = msg.chatType || 'group';
    const chatId = String(msg.chatId || '').trim();
    const senderId = String(msg.senderId || '').trim();
    const senderName = String(msg.senderName || '').trim();
    const question = String(msg.text || '').trim();
    const rawImages = Array.isArray(msg.images) ? msg.images : [];
    const rawFiles = Array.isArray(msg.files) ? msg.files : [];
    const ref = msg.ref || null;
    const mentioned = chatType === 'private' ? true : Boolean(msg.mentioned);
    const mentionedUsers = Array.isArray(msg.mentionedUsers) ? msg.mentionedUsers : [];
    const atUsers = Array.isArray(msg.atUsers) ? msg.atUsers : [];
    const meta = msg.meta || {};
    const explicitAgentId = String(msg.agentId || '');
    const botId = String(msg.botId || '');
    const botName = String(msg.botName || '');

    // 自动记录群内活跃成员（发言人与被 @ 人员），供桌面端群聊配置直接点选
    if (chatId && storage && typeof storage.rememberMember === 'function') {
      if (senderId && senderId !== botId) {
        storage.rememberMember(channel, chatId, senderId, senderName);
      }
      for (const m of mentionedUsers) {
        const mUid = String(m?.uid || '').trim();
        if (mUid && mUid !== botId) {
          storage.rememberMember(channel, chatId, mUid, String(m?.name || '').trim());
        }
      }
    }

    if (meta?.identitySynced?.agentId) {
      const synced = meta.identitySynced;
      emitTrace(traceId, {
        stage: 'identity_synced',
        level: 'info',
        channel,
        agentId: synced.agentId,
        chatId,
        identity: synced,
        summary: `自动识别平台机器人：${synced.name || synced.agentId}${synced.uid ? ` (${synced.uid})` : ''}`,
      });
    }

    // 向导入站联调捕获（§3 第三步 / 第四步）：
    // - inbound_only 模式在下载、扩展、AI 与自动任务之前立即拦截，绝不调用 AI；
    // - full_observe 模式记录真实入站供第四步验收，同时继续正常业务链路。
    let probeAgentId = explicitAgentId;
    if (verifyProbe.active && !probeAgentId && verifyProbe.agentId && agentManager) {
      try {
        const preProbe = agentManager.resolveAgent({
          channel,
          agentId: '',
          botId,
          botName,
        });
        if (preProbe?.ok && preProbe.agent?.id) {
          probeAgentId = preProbe.agent.id;
        }
      } catch {
        // 忽略探测解析异常
      }
    }
    const probeMatch = verifyProbe.active
      && (!verifyProbe.channel || verifyProbe.channel === channel)
      && (!verifyProbe.agentId || verifyProbe.agentId === probeAgentId)
      && (!verifyProbe.requireMention || mentioned);
    if (probeMatch) {
      const capture = {
        traceId,
        channel,
        channelName,
        agentId: probeAgentId,
        botId,
        botName,
        chatId,
        chatType,
        senderId,
        senderName,
        mentioned,
        routePath: String(meta?.routePath || ''),
        textPreview: question.slice(0, 80),
        mode: verifyProbe.mode,
        at: new Date().toISOString(),
        ts: Date.now(),
      };
      emitTrace(traceId, {
        stage: 'verify_capture',
        level: 'info',
        channel,
        agentId: probeAgentId,
        chatId,
        capture,
        summary: `联调捕获入站：群=${chatId || '-'} 发送人=${senderName || senderId || '-'}`,
      });
      if (verifyProbe.mode === 'inbound_only') {
        console.log(`[联调捕获] 通道=${channel} 路由Agent=${probeAgentId || '-'} 群=${chatId || '-'} 发送人=${senderName || senderId || '-'}（仅捕获入站，不调用AI）`);
        return { accepted: true, verifyCaptured: true, skippedExecution: true };
      }
    }

    emitTrace(traceId, {
      stage: 'inbound',
      level: 'info',
      channel,
      agentId: probeAgentId || explicitAgentId,
      chatId,
      summary: `收到入站事件（群=${chatId || '-'}，发送人=${senderName || senderId || '-'}）`,
    });

    // 1. 过滤空握手包（私聊无正文/媒体/引用时也视为无内容事件，保留群聊「纯@带历史」能力）
    const hasContent = Boolean(question || rawImages.length || rawFiles.length || (ref && ref.content));
    if (!hasContent && (chatType === 'private' || !mentioned)) {
      return { accepted: false, reason: 'empty' };
    }

    // 2. 统一去重（按 agentId/botId 隔离，避免同群两个机器人互删合法事件）
    const imgKeyPart = rawImages.map((i) => i.fileId || i.localPath || '').filter(Boolean).join(',');
    const fileKeyPart = rawFiles.map((f) => f.fileId || f.localPath || '').filter(Boolean).join(',');
    const refKeyPart = ref?.id ? `ref:${ref.id}` : (ref?.content ? `ref:${ref.content.slice(0, 24)}` : '');
    const dedupeSeed = [
      msg.dedupeSeed || question,
      imgKeyPart ? `img:${imgKeyPart}` : '',
      fileKeyPart ? `file:${fileKeyPart}` : '',
      refKeyPart,
      (!question && mentioned) ? 'pure_mention' : '',
    ].filter(Boolean).join('|');

    const dedupeScope = explicitAgentId || botId || '';
    const gap = storage.duplicateGap(channel, chatId, senderId, dedupeSeed, dedupeScope);
    if (gap !== null) {
      console.log(`[去重] 通道=${channel} 跳过重复推送（间隔 ${gap}ms）(${summarizeTextForLog(question || ref?.content || '')})`);
      return { accepted: false, reason: 'duplicate', gap };
    }

    // 3. 异步执行媒体下载、历史记录与入队（不阻塞 Webhook 立即应答）
    const processAsync = async () => {
      const okImages = [];
      for (const img of rawImages) {
        if (img.localPath) {
          okImages.push({ ok: true, ...img });
          continue;
        }
        if (ch && typeof ch.downloadImage === 'function') {
          const r = await ch.downloadImage(img, { senderId, chatId, meta });
          if (r && r.ok) {
            console.log(`[图片] 下载成功 fileId=${r.fileId} (${r.bytes}B${r.cached ? ', 复用缓存' : ''}) -> ${r.localPath}`);
            okImages.push(r);
          } else {
            console.log(`[图片失败] fileId=${img.fileId}: ${r?.error || '未知错误'}`);
          }
        }
      }

      const okFiles = [];
      for (const f of rawFiles) {
        if (f.localPath) {
          okFiles.push({ ok: true, ...f });
          continue;
        }
        if (ch && typeof ch.downloadFile === 'function') {
          const r = await ch.downloadFile(f, { senderId, chatId, meta });
          if (r && r.ok) {
            console.log(`[附件] 下载成功 fileId=${r.fileId} (${r.bytes}B${r.cached ? ', 复用缓存' : ''}) -> ${r.localPath}`);
            okFiles.push(r);
          } else {
            console.log(`[附件失败] fileId=${f.fileId} (${f.name || '未命名'}): ${r?.error || '未知错误'}`);
          }
        }
      }

      const effectiveQuestion = question || (
        ref?.content ? ref.content : (
          okFiles.length ? '请查看附带的文件并结合上下文回复。' : (
            okImages.length ? '请查看附带的图片并结合上下文回复。' : '请结合上面的最近群聊记录回复或处理。'
          )
        )
      );

      const groupCtx = groupManager.resolveGroupContext(chatId, channel);
      // 两套独立规则：
      // 1) 直接 @机器人：沿用 isAllowedTriggerUser（群级 allowedUsers / 全局 ALLOWED_TRIGGER_USERS）
      // 2) @被代答人员：匹配本群 delegates 规则，并按规则自己的 allowedTriggerUsers 独立鉴权
      const delegateMatches = (!mentioned && chatType === 'group')
        ? groupManager.matchDelegates(chatId, channel, mentionedUsers)
        : [];
      let preResolvedAgent = null;
      let delegate = null;
      if (delegateMatches.length) {
        // 只有命中代答对象时才提前解析当前回调对应的 Agent，用于选出属于它的代答规则
        if (agentManager) {
          const pre = agentManager.resolveAgent({
            channel,
            agentId: explicitAgentId,
            botId,
            botName,
            allowedAgentIds: groupCtx?.agents,
          });
          if (pre.ok) preResolvedAgent = pre.agent;
        }
        delegate = delegateMatches.find((d) => !d.agentId || (preResolvedAgent && d.agentId === preResolvedAgent.id)) || null;
      }
      const delegateAllowed = delegate
        ? groupManager.isDelegateTriggerAllowed(chatId, senderId, channel, delegate)
        : false;
      const delegateTriggered = Boolean(delegate && delegateAllowed);

      const trigger = (mentioned || delegateTriggered) ? (
        (!question && !ref?.content) ? '纯@带历史' : storage.historyTrigger(question || '')
      ) : null;

      const isInternal = Boolean(meta?.internalJob);
      // 先取快照再写入当前条，避免重复出现在历史中（内部定时任务不拉历史、也不污染群聊历史）
      const history = (!isInternal && trigger) ? storage.readHistory(channel, chatId) : [];
      if (!isInternal) {
        storage.rememberMessage(channel, chatId, senderName || senderId, question, okImages, okFiles);
      }

      // 群聊未 @机器人、也未命中属于当前 Agent 的允许代答人员：只记历史不惊动 Agent
      if (!isInternal && chatType === 'group' && config.requireMention && !mentioned && !delegateTriggered) {
        const summary = [question, okImages.length ? `[${okImages.length}张图]` : '', okFiles.length ? `[${okFiles.length}个附件]` : ''].filter(Boolean).join(' ');
        console.log(`[历史] 通道=${channel} 群=${chatId} 记录 ${senderName || senderId} (${summarizeTextForLog(summary)})`);
        return;
      }

      // 直接触发（含 @ 机器人与 REQUIRE_MENTION=0 时的免 @ 直触）：统一校验发送人白名单
      if (!isInternal && !delegate && !groupManager.isAllowedTriggerUser(chatId, senderId, channel)) {
        console.log(`[权限] 忽略非白名单用户直接触发：通道=${channel} 群=${chatId} 发送人=${senderName || '未知'} (uid=${senderId})`);
        emitTrace(traceId, {
          stage: 'permission',
          level: 'warning',
          channel,
          agentId: explicitAgentId,
          chatId,
          reason: 'user_not_allowed',
          actionHint: 'groups',
          summary: `发送人 ${senderName || senderId} 不在允许触发白名单中，已忽略`,
        });
        return;
      }

      // @被代答人员触发：使用独立代答白名单，不沿用直接 @机器人白名单
      if (!isInternal && delegate && !delegateAllowed) {
        console.log(`[权限] 忽略非代答白名单用户 @${delegate.name || '被代答人员'}：通道=${channel} 群=${chatId} 发送人=${senderName || '未知'} (uid=${senderId})`);
        emitTrace(traceId, {
          stage: 'permission',
          level: 'warning',
          channel,
          agentId: explicitAgentId,
          chatId,
          reason: 'delegate_not_allowed',
          actionHint: 'groups',
          summary: `发送人 ${senderName || senderId} 无权触发代答，已忽略`,
        });
        return;
      }

      // 路由并严格校验目标开发 Agent（已配置 agents.json 时绝不跨平台张冠李戴）
      let agent = preResolvedAgent;
      if (agentManager && !agent) {
        const resolved = agentManager.resolveAgent({
          channel,
          agentId: explicitAgentId,
          botId,
          botName,
          allowedAgentIds: groupCtx?.agents,
        });
        if (!resolved.ok) {
          console.log(`[路由拒绝] 通道=${channel} 群=${chatId}: ${resolved.reason}`);
          emitTrace(traceId, {
            stage: 'route',
            level: 'warning',
            channel,
            agentId: explicitAgentId,
            chatId,
            reason: 'route_rejected',
            actionHint: 'connections',
            summary: resolved.reason,
          });
          return;
        }
        agent = resolved.agent;
      }
      if (agent && pausedAgents.has(agent.id)) {
        console.log(`[暂停] 通道=${channel} 群=${chatId} 连接 ${agent.id} 已暂停接单，跳过触发`);
        emitTrace(traceId, {
          stage: 'route',
          level: 'warning',
          channel,
          agentId: agent.id,
          chatId,
          reason: 'agent_paused',
          actionHint: 'overview',
          summary: `连接 ${agent.id} 已暂停接单，跳过本次触发`,
        });
        return;
      }
      if (agent) {
        console.log(`[路由] 群=${chatId} -> Agent=${agent.id}（route=${explicitAgentId || '-'} botId=${botId || '-'}）`);
        emitTrace(traceId, {
          stage: 'route',
          level: 'info',
          channel,
          agentId: agent.id,
          chatId,
          summary: `已匹配固定连接 ${agent.name || agent.id}（${agent.overrides?.agentBackend || config.agentBackend}）`,
        });
      }

      // 代答只允许交给本群对应代答规则指定的 Agent，避免同群其他机器人抢答
      if (delegate && delegate.agentId && (!agent || agent.id !== delegate.agentId)) {
        console.log(`[代答跳过] 通道=${channel} 群=${chatId} @${delegate.name || '被代答人员'} 应由 ${delegate.agentId} 处理，当前路由 Agent=${agent?.id || '-'}`);
        return;
      }

      // 轻量群控指令（/status、/clear 及扩展插件自定义指令）：放在路由之后，确保只影响目标 Agent
      if (!isInternal && question && await handleControlCommand({ traceId, channel, chatId, chatType, senderId, senderName, text: question, atUsers, meta, agent })) {
        return;
      }

      // 纯图片/附件 @ 但全部下载失败：友好提示
      if (!question && (mentioned || delegateTriggered) && (rawImages.length || rawFiles.length) && !okImages.length && !okFiles.length) {
        const tip = '这个图片或文件暂时拉取失败了，麻烦重新发一下或者用文字说明下问题，我马上处理。';
        console.log(`[附件] 通道=${channel} 群=${chatId} 纯图片/附件触发且全部下载失败，回推降级提示`);
        if (config.pushEnabled) {
          try {
            await sendViaChannel(channel, { chatId, text: tip, atUsers, meta, markdown: false });
          } catch (e) {
            console.log(`[附件提示回推失败] ${e.message}`);
          }
        }
        return;
      }

      // 原生引用目标消息 ID（优先用通道直接解析的 replyMsgId；否则允许通道异步反查）
      let replyMsgId = msg.replyMsgId && String(msg.replyMsgId) !== '0' ? String(msg.replyMsgId) : '';
      let resolvedSelfMsgId = '';
      if (!replyMsgId && ch && typeof ch.resolveReplyMsgId === 'function') {
        resolvedSelfMsgId = await ch.resolveReplyMsgId({ chatId, senderId, question, rawImages, rawFiles, meta });
        replyMsgId = resolvedSelfMsgId;
      }

      // 二次精准去重：若反查出的本次真实触发消息 ID 在 120 秒内已由同一 Agent 处理过，直接跳过
      if (resolvedSelfMsgId) {
        const now = Date.now();
        for (const [k, ts] of seenSelfMsgIds) {
          if (now - ts > 120000) seenSelfMsgIds.delete(k);
        }
        if (seenSelfMsgIds.size >= 5000) {
          const oldest = seenSelfMsgIds.keys().next().value;
          if (oldest !== undefined) seenSelfMsgIds.delete(oldest);
        }
        const msgKey = `${channel}|${agent?.id || botId || 'default'}|${chatId}|${resolvedSelfMsgId}`;
        const prevTs = seenSelfMsgIds.get(msgKey);
        if (prevTs && now - prevTs <= 120000) {
          console.log(`[去重/msgId] 通道=${channel} 跳过重复消息 rMsgId=${resolvedSelfMsgId}（间隔 ${now - prevTs}ms）`);
          return;
        }
        if (prevTs !== undefined) seenSelfMsgIds.delete(msgKey);
        seenSelfMsgIds.set(msgKey, now);
      }

      const quoteSummary = buildQuoteSummary(question, history, okImages, ref, okFiles);
      console.log(`[收到] 通道=${channel} 群=${chatId} 触发人=${senderName || senderId}${delegateTriggered ? ` 代答对象=${delegate.name || delegate.uid || '-'}` : ''} 问题=${summarizeTextForLog(effectiveQuestion)}${ref?.content ? ' [带引用]' : ''}${replyMsgId ? ` [rMsgId=${replyMsgId}]` : ''}${okImages.length ? ` 附带${okImages.length}张图` : ''}${okFiles.length ? ` 附带${okFiles.length}个附件` : ''}（${trigger ? `命中「${trigger}」带 ${history.length} 条历史` : '未依赖上下文，不带历史'}）`);

      enqueue({
        traceId,
        channel,
        channelName,
        chatType,
        question: effectiveQuestion,
        chatId,
        senderId,
        senderName,
        atUsers,
        history,
        images: okImages,
        files: okFiles,
        quoteSummary,
        ref,
        replyMsgId,
        meta,
        agentId: agent ? agent.id : '_default',
        agent,
        delegate: delegateTriggered ? delegate : null,
        projects: (groupCtx?.resolvedProjects || []).map((p) => p.key),
      });
    };

    inFlightInbound++;
    processAsync()
      .catch((e) => console.error(`[ERROR] 通道=${channel} 异步处理消息失败:`, e.message))
      .finally(() => {
        inFlightInbound = Math.max(0, inFlightInbound - 1);
        notifyDrainCheck();
      });
    return { accepted: true };
  }

  return {
    handleInbound,
    deliverBackgroundReply,
    pauseIntake,
    resumeIntake,
    waitForDrain,
    setVerifyProbe,
    getVerifyProbe,
    getQueueStatus: () => ({
      runningCount,
      running: runningJobs(),
      pendingCount: totalPending(),
      pending: pendingJobs(),
      inFlightInbound,
      paused: intakePaused,
      pausedAgents: [...pausedAgents],
    }),
  };
}

module.exports = { createEngine };
