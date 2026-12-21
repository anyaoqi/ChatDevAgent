const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TAIL_BYTES = 256 * 1024;

function parseTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? raw : 0;
  }
  if (!raw) return 0;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function cleanPath(p) {
  return String(p || '').split('?')[0].trim().replace(/\/+$/, '');
}

function isDefaultAgentTag(id) {
  const s = String(id || '').trim();
  return !s || s === 'default' || s === '_default';
}

function matchesTargetAgent(
  entryAgentId,
  targetAgentId,
  entryPath = '',
  targetWebhookPath = '',
  isOnlyChannelConnection = false,
) {
  const entryAid = String(entryAgentId || '').trim();
  const targetAid = String(targetAgentId || '').trim();
  const ePath = cleanPath(entryPath);
  const tPath = cleanPath(targetWebhookPath);

  if (!targetAid) return true;
  if (entryAid && !isDefaultAgentTag(entryAid)) {
    return entryAid === targetAid;
  }
  if (tPath && ePath) {
    if (ePath === tPath) return true;
    if ((ePath === '/callback' || ePath === '/webhook/weaver-oa') && (tPath === '/callback' || tPath === '/webhook/weaver-oa' || isOnlyChannelConnection)) {
      return true;
    }
    return false;
  }
  if (isOnlyChannelConnection) return true;
  if (tPath === '/callback' || tPath === '/webhook/weaver-oa') return true;
  return false;
}

function readJsonlTail(filePath, { maxBytes = DEFAULT_TAIL_BYTES, since = 0, channel = '' } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return [];
    const readSize = Math.min(stat.size, Math.max(1024, Number(maxBytes) || DEFAULT_TAIL_BYTES));
    const offset = Math.max(0, stat.size - readSize);
    const buf = Buffer.alloc(readSize);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    const items = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const ts = parseTimestamp(parsed.time || parsed.at || parsed.ts);
      if (since > 0 && (!ts || ts < since)) continue;
      if (channel && parsed.channel && parsed.channel !== channel) continue;
      items.push({ ...parsed, _ts: ts });
    }
    return items;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 忽略关闭异常 */ }
    }
  }
}

function logLineMatchesTarget(text, { channel, agentId, webhookPath, isOnlyChannelConnection }) {
  const s = String(text || '');
  const chMatch = /通道=([a-zA-Z0-9_-]+)/.exec(s);
  if (chMatch && channel && chMatch[1] !== channel) return false;

  const aidMatch = /(?:路由Agent|agent)=([a-zA-Z0-9_.-]+)/i.exec(s);
  if (aidMatch && aidMatch[1] && aidMatch[1] !== '-' && aidMatch[1] !== '*') {
    if (!matchesTargetAgent(aidMatch[1], agentId, '', webhookPath, isOnlyChannelConnection)) {
      return false;
    }
  }

  const routeMatch = /route=([^\s]+)/.exec(s);
  if (routeMatch && routeMatch[1] && webhookPath) {
    if (!matchesTargetAgent('', agentId, routeMatch[1], webhookPath, isOnlyChannelConnection)) {
      return false;
    }
  }
  return true;
}

function defaultNoMessageHints(channel) {
  if (channel === 'weaver-oa') {
    return [
      '确认已在泛微 OA 群里真实 @ 选定的机器人发送消息，且机器人已被拉入该群。',
      '核对 OA 后台填写的回调 URL 与回调 Secret 是否与本连接配置完全一致。',
      '若使用公网穿透，请确认穿透服务正在运行并转发到当前本机核心端口。',
    ];
  }
  if (channel === 'wecom') {
    return [
      '确认已在企业微信群里真实 @ 选定的智能机器人发送消息。',
      '检查「平台机器人」中的企业微信凭证与连接状态是否正常。',
      '查看核心运行日志，确认 WebSocket 长连接已成功建立。',
    ];
  }
  if (channel === 'wechat') {
    return [
      '确认已使用微信向当前绑定的微信机器人发送消息。',
      '检查「平台机器人」中的微信扫码登录状态是否有效或已过期。',
      '查看核心运行日志，确认微信长轮询未报错中断。',
    ];
  }
  return [
    '确认已在群里真实 @ 选定的机器人发送消息，且机器人已被拉入该群。',
    '检查「平台机器人」中的应用凭证（AppKey / AppSecret 等）与回调/订阅配置。',
    '查看核心运行日志，确认通道已正常接收平台推送事件。',
  ];
}

function formatCaptureInfo(ev) {
  if (!ev) return null;
  if (ev.capture && typeof ev.capture === 'object') {
    return {
      chatId: ev.capture.chatId || ev.chatId || '',
      senderId: ev.capture.senderId || '',
      senderName: ev.capture.senderName || '',
      textPreview: ev.capture.textPreview || '',
      at: ev.capture.at || ev.at || '',
    };
  }
  if (ev.chatId || ev.senderId || ev.from || ev.question) {
    return {
      chatId: ev.chatId || ev.scid || '',
      senderId: ev.senderId || ev.from || '',
      senderName: ev.senderName || '',
      textPreview: String(ev.question || ev.summary || '').slice(0, 80),
      at: ev.at || ev.time || '',
    };
  }
  return null;
}

function inspectConnectionTestLogs({
  logDir = '',
  channel = '',
  agentId = '',
  webhookPath = '',
  since = 0,
  snapshot = null,
  recentLogs = [],
  isOnlyChannelConnection = false,
} = {}) {
  const minTs = Math.max(0, Number(since) || 0);
  const targetChannel = String(channel || '').trim();
  const targetAgentId = String(agentId || '').trim();
  const targetWebhookPath = cleanPath(webhookPath);

  // 1. 解析 snapshot.recentEvents（同时记录监听前已存在的 traceId，防止误把旧任务完结当成新消息回复）
  const allEvents = Array.isArray(snapshot?.recentEvents) ? snapshot.recentEvents : [];
  const preExistingTraceIds = new Set();
  const matchedEvents = [];
  for (const ev of allEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const ts = parseTimestamp(ev.ts || ev.at);
    if (minTs > 0 && (!ts || ts < minTs)) {
      if (ev.traceId) preExistingTraceIds.add(ev.traceId);
      continue;
    }
    if (targetChannel && ev.channel && ev.channel !== targetChannel) continue;
    const evPath = ev.capture?.routePath || '';
    if (!matchesTargetAgent(ev.agentId, targetAgentId, evPath, targetWebhookPath, isOnlyChannelConnection)) {
      continue;
    }
    matchedEvents.push({ ...ev, _ts: ts });
  }
  // recentEvents 为倒序，翻转为时间正序便于因果判定
  matchedEvents.reverse();

  // 2. 读取 agent-requests.jsonl 与 agent-replies.jsonl
  const reqEntries = (logDir
    ? readJsonlTail(path.join(logDir, 'agent-requests.jsonl'), { since: minTs, channel: targetChannel })
    : []).filter((entry) => {
    const entryPath = entry.pathname || entry.url || '';
    return matchesTargetAgent(entry.agentId, targetAgentId, entryPath, targetWebhookPath, isOnlyChannelConnection);
  });

  const allReplyEntries = (logDir
    ? readJsonlTail(path.join(logDir, 'agent-replies.jsonl'), { since: minTs, channel: targetChannel })
    : []).filter((entry) => matchesTargetAgent(entry.agentId, targetAgentId, '', targetWebhookPath, isOnlyChannelConnection));

  // 过滤掉明确早于监听开始前就已发起的慢任务回复
  const replyEntries = allReplyEntries.filter((entry) => {
    if (minTs > 0 && typeof entry.elapsedMs === 'number' && Number.isFinite(entry.elapsedMs)) {
      if (entry._ts - entry.elapsedMs < minTs - 2000) return false;
    }
    return true;
  });

  // 3. 过滤控制台日志 recentLogs
  const matchedLogs = (Array.isArray(recentLogs) ? recentLogs : []).filter((item) => {
    if (!item || !item.text) return false;
    const ts = parseTimestamp(item.at);
    if (minTs > 0 && (!ts || ts < minTs)) return false;
    return logLineMatchesTarget(item.text, {
      channel: targetChannel,
      agentId: targetAgentId,
      webhookPath: targetWebhookPath,
      isOnlyChannelConnection,
    });
  });

  // 4. 聚合入站消息证据与 traceId
  const inboundTraceIds = new Set();
  const inboundTimestamps = [];
  let latestCapture = null;

  for (const ev of matchedEvents) {
    if (ev.stage === 'verify_capture') {
      if (ev.capture?.mentioned !== false) {
        if (ev.traceId) inboundTraceIds.add(ev.traceId);
        if (ev._ts > 0) inboundTimestamps.push(ev._ts);
        latestCapture = formatCaptureInfo(ev) || latestCapture;
      }
    } else if (ev.stage === 'inbound') {
      if (ev.traceId) inboundTraceIds.add(ev.traceId);
      if (ev._ts > 0) inboundTimestamps.push(ev._ts);
      if (!latestCapture) latestCapture = formatCaptureInfo(ev);
    }
  }

  const isIncompleteOaReq = (e) => (
    e.stage === 'missing_callback_fields'
    || (
      e.stage === 'accepted'
      && (e.channel === 'weaver-oa' || targetChannel === 'weaver-oa')
      && (e.eventType === null || e.eventType === undefined || e.eventType === '')
      && !e.chatId
      && !e.senderId
      && Number(e.bodyBytes || 0) > 0
      && Number(e.bodyBytes || 0) < 400
    )
  );
  const incompleteReqs = reqEntries.filter(isIncompleteOaReq);
  const acceptedReqs = reqEntries.filter((e) => !isIncompleteOaReq(e) && (e.stage === 'accepted' || (!e.stage && e.bodyJson)));
  for (const req of acceptedReqs) {
    if (req._ts > 0) inboundTimestamps.push(req._ts);
    if (!latestCapture) {
      latestCapture = {
        chatId: req.chatId || req.bodyJson?.['触发群组'] || '',
        senderId: req.senderId || req.bodyJson?.['触发人'] || '',
        senderName: '',
        textPreview: String(req.bodyJson?.['触发内容'] || '').slice(0, 80),
        at: req.time || '',
      };
    }
  }

  for (const rep of replyEntries) {
    if (rep.question || rep.from) {
      if (rep._ts > 0) inboundTimestamps.push(rep._ts);
      if (!latestCapture) latestCapture = formatCaptureInfo(rep);
    }
  }

  const logInboundHits = matchedLogs.filter((l) => /\[(收到|联调捕获)\]/.test(l.text));
  for (const l of logInboundHits) {
    const ts = parseTimestamp(l.at);
    if (ts > 0) inboundTimestamps.push(ts);
  }

  const hasVerifyCapture = matchedEvents.some((ev) => ev.stage === 'verify_capture' && ev.capture?.mentioned !== false);
  const hasInboundEvent = matchedEvents.some((ev) => ev.stage === 'inbound');
  const hasAcceptedReq = acceptedReqs.length > 0;
  const hasReplyInbound = replyEntries.some((rep) => Boolean(rep.question || rep.from));
  const hasLogInbound = logInboundHits.length > 0;

  const receivedMessage = Boolean(
    hasVerifyCapture || hasInboundEvent || hasAcceptedReq || hasReplyInbound || hasLogInbound,
  );
  const earliestInboundTs = inboundTimestamps.length ? Math.min(...inboundTimestamps) : minTs;

  // 5. 聚合「成功回复到群」证据（严格要求：无 agentError、无 pushError、且属于监听后入站消息）
  const successPushEvent = [...matchedEvents].reverse().find((ev) => {
    if (ev.stage !== 'push') return false;
    if (ev.pushStatus !== 'pushed') return false;
    if (ev.level === 'error' || ev.pushError) return false;
    if (ev.traceId) {
      if (preExistingTraceIds.has(ev.traceId)) return false;
      if (inboundTraceIds.size > 0 && !inboundTraceIds.has(ev.traceId)) return false;
    }
    if (earliestInboundTs > 0 && ev._ts > 0 && ev._ts < earliestInboundTs) return false;
    return true;
  });

  const nonInboundPushTraceIds = new Set(
    matchedEvents
      .filter((ev) => ev.stage === 'push' && ev.traceId && (preExistingTraceIds.has(ev.traceId) || (inboundTraceIds.size > 0 && !inboundTraceIds.has(ev.traceId))))
      .map((ev) => ev.traceId),
  );

  const successReplyEntry = [...replyEntries].reverse().find((rep) => {
    if (rep.pushed !== true) return false;
    if (rep.agentError || rep.pushError) return false;
    if (earliestInboundTs > 0 && rep._ts > 0 && rep._ts < earliestInboundTs) return false;
    if ((rep.state === 'background-done' || rep.state === 'background-asking') && nonInboundPushTraceIds.size > 0 && !successPushEvent) {
      return false;
    }
    return true;
  });

  const repliedToGroup = Boolean(successPushEvent || successReplyEntry);

  const checkedSources = {
    recentEvents: matchedEvents.length,
    requestLogEntries: reqEntries.length,
    replyLogEntries: replyEntries.length,
    stdoutLines: matchedLogs.length,
  };

  if (receivedMessage && repliedToGroup) {
    return {
      status: 'success',
      reasonCode: 'verified_roundtrip',
      receivedMessage: true,
      repliedToGroup: true,
      summary: '已收到群内 @机器人 消息并成功回复到群，测试连接成功。',
      detail: successPushEvent?.summary || '全链路收发验证通过。',
      hints: [],
      capture: latestCapture,
      checkedSources,
    };
  }

  // 6. 检查明确异常（在判定 processing 前先排查明确报错/拦截）
  const pushSkippedEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'push' && ev.pushStatus === 'skipped');
  const pushSkippedReply = [...replyEntries].reverse().find((rep) => rep.pushEnabled === false && !rep.pushed && !rep.agentError && !rep.pushError && rep.state !== 'told');
  const pushSkippedLog = matchedLogs.find((l) => /PUSH_ENABLED=0/.test(l.text));
  if (pushSkippedEvent || pushSkippedReply || pushSkippedLog) {
    return {
      status: 'failed',
      reasonCode: 'push_disabled',
      receivedMessage,
      repliedToGroup: false,
      summary: '已收到消息但未开启向群回推（PUSH_ENABLED=0），测试连接失败。',
      detail: pushSkippedEvent?.summary || '当前服务处于仅记录不回推模式，机器人回复未发送到群里。',
      hints: [
        '前往「系统设置 → 消息策略」开启向群回复消息（PUSH_ENABLED=1）。',
        '开启后重新点击「开始监听消息」并在群里 @机器人 发送消息验证。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const agentErrorReply = [...replyEntries].reverse().find((rep) => Boolean(rep.agentError));
  const agentErrorEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'push' && ev.level === 'error' && String(ev.summary || '').startsWith('调用失败'));
  const agentErrorLog = [...matchedLogs].reverse().find((l) => l.text.startsWith('[失败]'));
  if (agentErrorReply || agentErrorEvent || agentErrorLog) {
    const errText = agentErrorReply?.agentError || agentErrorEvent?.pushError || agentErrorLog?.text || '本地助手调用异常';
    return {
      status: 'failed',
      reasonCode: 'agent_error',
      receivedMessage,
      repliedToGroup: false,
      summary: '已收到消息，但本地助手处理失败，未能正常回复到群。',
      detail: String(errText).slice(0, 240),
      hints: [
        '检查绑定的本地助手（如 Mira / OpenBot）是否正在运行且接口可用。',
        '查看核心日志中的详细报错并核对连接配置的本地助手 ID。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const pushFailReply = [...replyEntries].reverse().find((rep) => Boolean(rep.pushError));
  const pushFailEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'push' && (ev.pushStatus === 'failed' || Boolean(ev.pushError)));
  const pushFailLog = [...matchedLogs].reverse().find((l) => /\[(回推失败|后台结果回推失败|指令回推失败)\]/.test(l.text));
  if (pushFailReply || pushFailEvent || pushFailLog) {
    const errText = pushFailReply?.pushError || pushFailEvent?.pushError || pushFailLog?.text || '消息回推到群失败';
    return {
      status: 'failed',
      reasonCode: 'push_failed',
      receivedMessage,
      repliedToGroup: false,
      summary: '已生成回复，但向群里发送消息失败，请检查发送配置。',
      detail: String(errText).slice(0, 240),
      hints: [
        '检查当前平台机器人凭证（AppKey / AppSecret / Webhook Token / 签名密钥）是否有效。',
        '确认机器人未被移出群聊且拥有在群内发言的权限。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const silentEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'push' && ev.pushStatus === 'silent');
  if (silentEvent) {
    return {
      status: 'failed',
      reasonCode: 'silent_reply',
      receivedMessage,
      repliedToGroup: false,
      summary: '已收到消息，但本轮处理被标记为静默，未向群里发送回复。',
      detail: silentEvent.summary || '本地助手本轮未产出对外群回复内容。',
      hints: [
        '请尝试在群里 @机器人 发送一条明确的问题（如“你好，请回复测试”）。',
        '检查连接高级设置中是否开启了限制外部回复的策略。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const permEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'permission');
  const permLog = [...matchedLogs].reverse().find((l) => l.text.startsWith('[权限]'));
  if (permEvent || permLog) {
    return {
      status: 'failed',
      reasonCode: 'permission_denied',
      receivedMessage,
      repliedToGroup: false,
      summary: '已收到群消息，但当前发送人不在触发白名单内，已被权限规则忽略。',
      detail: permEvent?.summary || permLog?.text || '',
      hints: [
        '前往「群聊与项目」检查该群的允许触发人员或全局触发白名单配置。',
        '将测试账号加入允许列表后重新发起测试。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const routeRejectEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'route' && ev.level !== 'info');
  const routeRejectLog = [...matchedLogs].reverse().find((l) => l.text.startsWith('[路由拒绝]'));
  if (routeRejectEvent || routeRejectLog) {
    return {
      status: 'failed',
      reasonCode: 'route_rejected',
      receivedMessage,
      repliedToGroup: false,
      summary: '已收到消息，但连接路由或启用状态检查未通过。',
      detail: routeRejectEvent?.summary || routeRejectLog?.text || '',
      hints: [
        '确认当前连接已启用（非草稿、非暂停状态）且在当前群允许列表内。',
        '检查机器人 UID / 名称配置是否与其他连接冲突。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  const pausedEvent = [...matchedEvents].reverse().find((ev) => ev.stage === 'ignored');
  const pausedLog = [...matchedLogs].reverse().find((l) => l.text.startsWith('[暂停]'));
  if (pausedEvent || pausedLog) {
    return {
      status: 'failed',
      reasonCode: 'intake_paused',
      receivedMessage,
      repliedToGroup: false,
      summary: '核心服务当前处于暂停接单状态，已忽略本次消息。',
      detail: pausedEvent?.summary || pausedLog?.text || '',
      hints: [
        '前往「运行概览」恢复全局或该连接的接单状态后再测试。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  // 7. 检查 OA 回调参数缺失（仅推来机器人基础元信息，缺少事件类型与消息内容）或入口层被拒绝的日志
  const missingFieldsEvent = [...matchedEvents].reverse().find(
    (ev) => ev.stage === 'callback_warning' && ev.reason === 'missing_callback_fields',
  );
  const missingFieldsReq = incompleteReqs.length ? incompleteReqs[incompleteReqs.length - 1] : null;
  if (!receivedMessage && (missingFieldsEvent || missingFieldsReq)) {
    const botLabel = missingFieldsReq?.robotName || targetAgentId || 'OA 机器人';
    const keysHint = Array.isArray(missingFieldsReq?.bodyKeys) && missingFieldsReq.bodyKeys.length
      ? `（仅收到字段：${missingFieldsReq.bodyKeys.join(', ')}）`
      : (missingFieldsReq?.bodyBytes ? `（仅收到 ${missingFieldsReq.bodyBytes} 字节基础信息，无事件类型与群消息体）` : '');
    return {
      status: 'failed',
      reasonCode: 'missing_callback_fields',
      receivedMessage: false,
      repliedToGroup: false,
      summary: `已收到 ${botLabel} 的 OA 回调，但报文中缺少事件类型与消息内容，无法触发回复。`,
      detail: missingFieldsEvent?.summary || `回调地址与 Secret 已联通，但泛微 OA 后台尚未给该机器人配置完整的回调参数${keysHint}。`,
      hints: [
        '前往泛微 OA 后台该机器人的「事件/回调参数」设置，补齐事件订阅与消息字段映射。',
        '建议对照已正常工作的 OA 机器人，确认勾选：事件类型、触发群组、触发人、触发内容、消息内容、@人员列表、对话人、消息来源等参数。',
        '在 OA 后台保存配置后，重新在群里 @该机器人 测试即可。',
      ],
      capture: null,
      checkedSources,
    };
  }

  const rejectedReq = [...reqEntries].reverse().find((e) => (
    e.stage === 'rejected_secret'
    || e.stage === 'rejected_uid_mismatch'
    || e.stage === 'rejected_route'
    || e.stage === 'empty_body'
  ));
  const rejectedLog = [...matchedLogs].reverse().find((l) => l.text.startsWith('[拒绝]'));
  if (rejectedReq || rejectedLog) {
    let detail = rejectedLog?.text || '';
    if (rejectedReq?.stage === 'rejected_secret') {
      detail = 'OA 回调 Secret 校验失败（HTTP 401），请核对 OA 后台与本连接的回调 Secret。';
    } else if (rejectedReq?.stage === 'rejected_uid_mismatch') {
      detail = `OA 回调机器人 UID 不一致（期望：${rejectedReq.expectedUid || '-'}，实际：${rejectedReq.actualUid || '-'}）。`;
    } else if (rejectedReq?.stage === 'rejected_route') {
      detail = `未注册的回调路径：${rejectedReq.pathname || '-'}`;
    } else if (rejectedReq?.stage === 'empty_body') {
      detail = '收到 OA 回调请求但报文内容为空。';
    }
    return {
      status: 'failed',
      reasonCode: 'callback_rejected',
      receivedMessage: false,
      repliedToGroup: false,
      summary: '回调请求被核心服务拒绝，请检查回调配置。',
      detail,
      hints: [
        '核对 OA 后台配置的回调地址与回调 Secret 是否和桌面端完全一致。',
        '若配置了机器人 UID，请确认其与 OA 机器人实际 UID 一致。',
      ],
      capture: null,
      checkedSources,
    };
  }

  // 8. 检查是否仍在处理中（已收到消息且在队列执行/等待后台结果）
  const activeQueueJobs = [
    ...(Array.isArray(snapshot?.queue?.running) ? snapshot.queue.running : []),
    ...(Array.isArray(snapshot?.queue?.pending) ? snapshot.queue.pending : []),
  ].filter((job) => (
    (!targetChannel || !job.channel || job.channel === targetChannel)
    && matchesTargetAgent(job.agentId, targetAgentId, '', targetWebhookPath, isOnlyChannelConnection)
  ));

  const waitingTrace = [...inboundTraceIds].some((tid) => {
    const traceEvs = matchedEvents.filter((ev) => ev.traceId === tid);
    const hasActiveStage = traceEvs.some((ev) => ev.stage === 'queue' || ev.stage === 'running' || ev.stage === 'background_wait');
    const hasTerminal = traceEvs.some((ev) => ev.stage === 'push' || ev.stage === 'completed');
    return hasActiveStage && !hasTerminal;
  });

  const hasBackgroundWait = matchedEvents.some((ev) => ev.stage === 'background_wait' && (!ev.traceId || inboundTraceIds.has(ev.traceId)));
  const hasNewWatch = Array.isArray(snapshot?.backgroundWatches) && snapshot.backgroundWatches.some((w) => (
    (!targetChannel || !w.channel || w.channel === targetChannel)
    && matchesTargetAgent(w.agentId, targetAgentId, '', targetWebhookPath, isOnlyChannelConnection)
    && (!minTs || !w.startedAt || Number(w.startedAt) >= minTs - 2000)
  ));

  if (receivedMessage && (activeQueueJobs.length > 0 || waitingTrace || hasBackgroundWait || hasNewWatch)) {
    return {
      status: 'processing',
      reasonCode: 'in_progress',
      receivedMessage: true,
      repliedToGroup: false,
      summary: '已在日志中检测到收到的消息，本地助手正在处理中，请稍候等待回复到群。',
      detail: activeQueueJobs[0]?.summary || '任务正在队列中执行，完成后将自动判定结果。',
      hints: [],
      capture: latestCapture,
      checkedSources,
    };
  }

  // 9. 收到消息但未命中 @机器人 或未完成回复
  const historyOnlyLog = matchedLogs.find((l) => l.text.startsWith('[历史]'));
  if (receivedMessage || historyOnlyLog) {
    if (historyOnlyLog || (hasInboundEvent && !hasVerifyCapture && replyEntries.length === 0)) {
      return {
        status: 'failed',
        reasonCode: 'not_mentioned_or_ignored',
        receivedMessage: true,
        repliedToGroup: false,
        summary: '已收到群消息，但未触发机器人回复（可能未正确 @ 当前机器人）。',
        detail: historyOnlyLog?.text || '核心已收到群消息事件，但未满足 @机器人 触发条件。',
        hints: [
          '请确认在群里发送消息时真实选中了 @当前机器人（而非纯文本输入 @）。',
          '核对连接的机器人 UID 与机器人名称是否与群内实际机器人一致。',
        ],
        capture: latestCapture,
        checkedSources,
      };
    }
    return {
      status: 'failed',
      reasonCode: 'received_without_reply',
      receivedMessage: true,
      repliedToGroup: false,
      summary: '日志中已记录收到消息，但未检测到成功回复到群的记录，请检查配置。',
      detail: '消息未能完成处理并回推到群，请核对本地助手与平台发送配置。',
      hints: [
        '展开下方「环境与配置自检」，确认本地助手运行正常且已匹配目标助手。',
        '确认平台发送凭证（如 Webhook Token / 签名密钥）配置无误。',
      ],
      capture: latestCapture,
      checkedSources,
    };
  }

  // 10. 全部日志均无相关消息记录
  return {
    status: 'failed',
    reasonCode: 'no_message_in_logs',
    receivedMessage: false,
    repliedToGroup: false,
    summary: '日志中未检测到任何消息记录，测试连接失败，请再检查一遍配置。',
    detail: '核心运行事件、请求日志与回复日志中均未记录到本连接的新消息。',
    hints: defaultNoMessageHints(targetChannel),
    capture: null,
    checkedSources,
  };
}

module.exports = {
  cleanPath,
  matchesTargetAgent,
  readJsonlTail,
  inspectConnectionTestLogs,
};
