const crypto = require('node:crypto');
const { appendJsonl } = require('../../core/src/utils');

function timingSafeSecretEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const da = crypto.createHash('sha256').update(sa, 'utf8').digest();
  const db = crypto.createHash('sha256').update(sb, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}
const { syncLearnedChannelIdentity } = require('../../core/src/configuration/writer');
const { createOaStore } = require('./store');
const { createOaClient } = require('./client');
const {
  parseInner,
  extractRobotUid,
  extractImages,
  extractFiles,
  extractQuestion,
  extractRef,
  extractMentionedUsers,
  isUidMentioned,
  resolveChatType,
  isIncompleteCallbackPayload,
  getNonMessageEventReason,
} = require('./parser');

function createWeaverOaChannel(coreConfig) {
  const syncedIdentityCache = new Map();
  const robotUids = String(process.env.ROBOT_UID || '').split(',').map((s) => s.trim()).filter(Boolean);
  const oaEnv = {
    callbackSecret: process.env.CALLBACK_SECRET || '',
    authBase: (process.env.OA_AUTH_BASE || '').replace(/\/+$/, ''),
    apiBase: (process.env.OA_API_BASE || '').replace(/\/+$/, ''),
    corpid: process.env.OA_CORPID || '',
    appKey: process.env.OA_APP_KEY || '',
    appSecret: process.env.OA_APP_SECRET || '',
    robotWebhookToken: process.env.ROBOT_WEBHOOK_TOKEN || '',
    robotSignSecret: process.env.ROBOT_SIGN_SECRET || '',
    pushUserUid: process.env.PUSH_USER_UID || '',
    pushTenantKey: process.env.PUSH_TENANT_KEY || '',
    robotUids,
    robotUid: robotUids[0] || '',
    useSendGroupMsg: process.env.OA_USE_SEND_GROUP_MSG !== '0',
    enableMarkdown: process.env.OA_ENABLE_MARKDOWN !== '0',
  };

  // 启动前校验本通道必填共享 OA 凭证
  const missing = [
    ['OA_AUTH_BASE', oaEnv.authBase],
    ['OA_API_BASE', oaEnv.apiBase],
    ['OA_CORPID', oaEnv.corpid],
    ['OA_APP_KEY', oaEnv.appKey],
    ['OA_APP_SECRET', oaEnv.appSecret],
  ].filter(([, v]) => !String(v || '').trim()).map(([k]) => k);

  if (missing.length) {
    throw new Error(`[weaver-oa] 缺少必填配置: ${missing.join(', ')}（请在 config/app.json 与 config/secrets.env 中配置）`);
  }

  let agentManagerRef = null;
  let lastInboundAt = null;
  const store = createOaStore(coreConfig, oaEnv);
  const client = createOaClient(coreConfig, oaEnv, store);
  const inboundDedupe = new Map(); // 同步入口去重（位于所有 await 之前，消除 OA 双推并发竞态）

  function getAgentOaCfg(agent) {
    if (!agent) return null;
    if (agentManagerRef && typeof agentManagerRef.getChannelConfig === 'function') {
      return agentManagerRef.getChannelConfig(agent, 'weaver-oa');
    }
    return agent.channels?.['weaver-oa'] || agent.oa || null;
  }

  function resolveBotConfig(agentId = '') {
    const aid = String(agentId || '').trim();
    if (aid && agentManagerRef) {
      const a = agentManagerRef.getById(aid);
      if (a) {
        const oaCfg = getAgentOaCfg(a);
        return {
          agentId: a.id,
          uid: oaCfg?.uid || a.botIds[0] || store.getLearnedRobotUid(a.id) || '',
          name: oaCfg?.name || a.name || a.id,
          callbackSecret: oaCfg?.callbackSecret || oaEnv.callbackSecret,
          webhookToken: oaCfg?.webhookToken || oaEnv.robotWebhookToken,
          signSecret: oaCfg?.security?.signEnabled === false ? '' : (oaCfg?.signSecret || oaEnv.robotSignSecret),
        };
      }
    }
    return {
      agentId: '',
      uid: oaEnv.robotUid || store.getLearnedRobotUid('default') || '',
      name: '',
      callbackSecret: oaEnv.callbackSecret,
      webhookToken: oaEnv.robotWebhookToken,
      signSecret: oaEnv.robotSignSecret,
    };
  }

  function allKnownBotUids() {
    const uids = new Set(oaEnv.robotUids);
    for (const u of store.getLearnedRobotUidValues()) uids.add(u);
    if (agentManagerRef) {
      const listFn = agentManagerRef.listChannelUids
        ? () => agentManagerRef.listChannelUids('weaver-oa')
        : () => agentManagerRef.listAllOaUids();
      for (const u of listFn()) uids.add(u);
    }
    return uids;
  }

  function detectMentionedBot(body, inner, dedicatedBot = null, callbackRobotUid = '') {
    if (dedicatedBot && dedicatedBot.agentId) {
      const candidates = [...new Set([dedicatedBot.uid, callbackRobotUid].filter(Boolean))];
      for (const uid of candidates) {
        if (isUidMentioned(body, inner, uid)) return uid;
      }
      return '';
    }
    const uids = allKnownBotUids();
    if (callbackRobotUid) uids.add(String(callbackRobotUid));
    for (const uid of uids) {
      if (isUidMentioned(body, inner, uid)) return uid;
    }
    return '';
  }

  function isMentioned(body, inner, dedicatedBot = null, callbackRobotUid = '') {
    if (detectMentionedBot(body, inner, dedicatedBot, callbackRobotUid)) return true;
    const raw = String(body['触发内容'] || '');
    if (dedicatedBot && dedicatedBot.agentId) {
      const names = [dedicatedBot.name, body['robotName']].filter(Boolean);
      return names.some((n) => raw.includes(`@${n}`));
    }
    const name = body['robotName'];
    if (name && raw.includes(`@${name}`)) return true;
    return false;
  }

  return {
    id: 'weaver-oa',
    name: '泛微 Ecology10 OA',
    transport: 'webhook',
    capabilities: {
      markdown: Boolean(oaEnv.useSendGroupMsg && oaEnv.enableMarkdown),
      nativeQuote: Boolean(oaEnv.useSendGroupMsg),
      images: true,
      files: true,
    },

    describe() {
      const extraRoutes = agentManagerRef
        ? agentManagerRef.load().map((a) => ({ a, oa: getAgentOaCfg(a) })).filter((x) => x.oa).map((x) => `${x.oa.webhookPath}(${x.a.id})`)
        : [];
      const effRobot = oaEnv.robotUid || store.getLearnedRobotUid('default');
      const effUser = store.getEffectivePushUserUid();
      const effTenant = store.getEffectiveTenantKey();
      return [
        '  [通道: weaver-oa] 泛微 Ecology10 OA',
        `    回调路由: /callback、/webhook/weaver-oa${extraRoutes.length ? `、${extraRoutes.join('、')}` : '、/webhook/weaver-oa/<agentId>'}`,
        `    OA 认证: ${oaEnv.authBase}  业务: ${oaEnv.apiBase}`,
        `    回推通道: ${oaEnv.useSendGroupMsg ? `sendGroupMsg（原生气泡引用${oaEnv.enableMarkdown ? ' + Markdown 渲染' : ''}，异常自动降级 robot/sendMsg）` : 'robot/sendMsg（纯文本）'}`,
        `    身份元数据: ROBOT_UID=${effRobot || '待回调自动识别'}  PUSH_USER_UID=${effUser || '待回调自动识别'}  PUSH_TENANT_KEY=${effTenant || '未配置(仅降级/反查需要)'}`,
      ].join('\n');
    },

    listKnownChats: store.listKnownChats,
    hasChatRoute: store.hasChatRoute,
    getStatus() {
      return {
        state: 'listening',
        authenticated: true,
        lastInboundAt,
        lastError: '',
        details: { authBase: oaEnv.authBase, apiBase: oaEnv.apiBase },
      };
    },

    async start(ctx) {
      agentManagerRef = ctx.services?.agentManager || null;

      function resolveRouteBot(pathname) {
        const clean = String(pathname || '').split('?')[0];
        if (agentManagerRef) {
          const byPath = agentManagerRef.findByChannelPath
            ? agentManagerRef.findByChannelPath('weaver-oa', clean)
            : agentManagerRef.findByOaPath(clean);
          if (byPath) return { found: true, bot: resolveBotConfig(byPath.id) };
          if (clean.startsWith('/webhook/weaver-oa/')) {
            const aid = clean.slice('/webhook/weaver-oa/'.length).replace(/\/+$/, '');
            const byId = agentManagerRef.getById(aid);
            if (byId) return { found: true, bot: resolveBotConfig(byId.id) };
          }
        }
        if (clean === '/callback' || clean === '/webhook/weaver-oa') {
          const hasConfiguredOaAgents = agentManagerRef && typeof agentManagerRef.load === 'function'
            && agentManagerRef.load().some((a) => !a?.draft && a?.enabled !== false && (a?.channels?.['weaver-oa'] || a?.oa));
          if (hasConfiguredOaAgents && !oaEnv.callbackSecret && process.env.OA_ALLOW_INSECURE_NO_SECRET !== '1') {
            return { found: false, bot: null };
          }
          return { found: true, bot: resolveBotConfig('') };
        }
        return { found: false, bot: null };
      }

      const redactHeadersForLog = (headers = {}) => {
        const out = {};
        for (const [k, v] of Object.entries(headers || {})) {
          const lk = String(k).toLowerCase();
          if (lk === 'secret' || lk === 'authorization' || lk.includes('token') || lk.includes('key') || lk.includes('cookie')) {
            out[k] = v ? '****' : '';
          } else {
            out[k] = v;
          }
        }
        return out;
      };

      const logSanitizedRequest = (stage, req, pathname, extra = {}) => {
        appendJsonl(coreConfig.reqLog, {
          time: new Date().toISOString(),
          channel: 'weaver-oa',
          stage,
          remote: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
          method: req.method,
          pathname,
          headers: redactHeadersForLog(req.headers),
          ...extra,
        });
      };

      const handleCallback = async (req, res, { raw, body, pathname }) => {
        const ok = (obj) => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(obj));
        };

        const route = resolveRouteBot(pathname);
        if (!route.found) {
          logSanitizedRequest('rejected_route', req, pathname, { code: 404 });
          console.log(`[拒绝] 未注册的 OA 机器人回调路径: ${pathname}`);
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 404, msg: `unknown OA robot route: ${pathname}` }));
          return;
        }
        const botCfg = route.bot;

        if (!botCfg.callbackSecret) {
          if (process.env.OA_ALLOW_INSECURE_NO_SECRET !== '1') {
            logSanitizedRequest('rejected_missing_secret', req, pathname, { code: 401, agentId: botCfg.agentId || 'default' });
            console.log(`[拒绝] 未配置回调 secret route=${pathname} agent=${botCfg.agentId || 'default'} from ${req.socket.remoteAddress}`);
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 401, msg: 'callback secret not configured' }));
            return;
          }
        } else if (!timingSafeSecretEqual(req.headers.secret, botCfg.callbackSecret)) {
          logSanitizedRequest('rejected_secret', req, pathname, { code: 401, agentId: botCfg.agentId || 'default' });
          console.log(`[拒绝] secret 不匹配 route=${pathname} agent=${botCfg.agentId || 'default'} from ${req.socket.remoteAddress}`);
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 401, msg: 'secret mismatch' }));
          return;
        }

        if (!body || typeof body !== 'object') {
          logSanitizedRequest('empty_body', req, pathname, { agentId: botCfg.agentId || 'default' });
          ok({ code: 0, msg: 'ok' });
          return;
        }

        const inner = parseInner(body);
        const callbackRobotUid = extractRobotUid(raw, body);
        const callbackRobotName = String(body.robotName || body.robot_name || body['机器人名称'] || '').trim();
        const callbackRobotToken = String(body.robotToken || '').trim();

        // 校验回调路径绑定的机器人 UID 与回调载荷中的机器人身份一致性（§7.2）
        // 若用户已更换新机器人的 Webhook Token 且回调携带的 robotToken 与新配置一致，则自动放行并刷新绑定为新机器人 UID。
        if (botCfg.agentId && botCfg.uid && callbackRobotUid && String(botCfg.uid) !== String(callbackRobotUid)) {
          const tokenMatchedNewRobot = Boolean(
            callbackRobotToken
            && botCfg.webhookToken
            && timingSafeSecretEqual(callbackRobotToken, botCfg.webhookToken),
          );
          if (tokenMatchedNewRobot) {
            console.log(`[weaver-oa] 回调 robotToken 与当前配置一致，自动更新机器人 UID (${botCfg.agentId}): ${botCfg.uid} -> ${callbackRobotUid}`);
            botCfg.uid = callbackRobotUid;
            syncedIdentityCache.delete(botCfg.agentId);
          } else {
            logSanitizedRequest('rejected_uid_mismatch', req, pathname, {
              agentId: botCfg.agentId,
              expectedUid: botCfg.uid,
              actualUid: callbackRobotUid,
            });
            console.log(`[拒绝] 回调路径与机器人身份不一致 route=${pathname} expectedUid=${botCfg.uid} actualUid=${callbackRobotUid}`);
            ok({ code: 0, msg: 'ignored_uid_mismatch' });
            return;
          }
        }

        let identitySynced = null;

        if (callbackRobotUid || callbackRobotName || pathname) {
          store.learnRobotIdentity({
            agentId: botCfg.agentId,
            robotUid: callbackRobotUid,
            robotName: callbackRobotName,
            routePath: pathname,
          });
        }

        if (botCfg.agentId && coreConfig?.homeDir && (callbackRobotUid || callbackRobotName || callbackRobotToken || pathname)) {
          const fp = `${callbackRobotUid}|${callbackRobotName}|${pathname}|${Boolean(callbackRobotToken)}`;
          if (syncedIdentityCache.get(botCfg.agentId) !== fp) {
            try {
              const syncRes = syncLearnedChannelIdentity(coreConfig.homeDir, {
                agentId: botCfg.agentId,
                channel: 'weaver-oa',
                uid: callbackRobotUid,
                name: callbackRobotName,
                webhookPath: pathname,
                robotToken: callbackRobotToken,
                reason: `auto-identify:${botCfg.agentId}`,
              });
              if (syncRes?.ok) {
                syncedIdentityCache.set(botCfg.agentId, fp);
                if (syncRes.uid && !botCfg.uid) botCfg.uid = syncRes.uid;
                if (syncRes.name) botCfg.name = syncRes.name;
                if (syncRes.changed) {
                  identitySynced = {
                    channel: 'weaver-oa',
                    agentId: botCfg.agentId,
                    uid: syncRes.uid || callbackRobotUid,
                    name: syncRes.name || callbackRobotName,
                    webhookPath: syncRes.webhookPath || pathname,
                    connectionName: syncRes.connectionName || '',
                    updatedFields: syncRes.updatedFields || [],
                  };
                  console.log(`[weaver-oa] 已自动同步机器人身份至配置 (${botCfg.agentId}): ${identitySynced.name || '-'} (${identitySynced.uid || '-'})`);
                }
              }
            } catch (e) {
              console.warn(`[weaver-oa] 自动同步机器人身份失败 (${botCfg.agentId}): ${e.message}`);
            }
          }
        }
        lastInboundAt = Date.now();

        if (isIncompleteCallbackPayload(body, inner)) {
          const bodyKeys = Object.keys(body).slice(0, 20);
          logSanitizedRequest('missing_callback_fields', req, pathname, {
            agentId: botCfg.agentId || 'default',
            eventType: null,
            chatId: '',
            senderId: '',
            robotUid: callbackRobotUid || botCfg.uid || '',
            robotName: String(body.robotName || botCfg.name || ''),
            hasRobotToken: Boolean(body.robotToken),
            bodyBytes: Buffer.byteLength(String(raw || ''), 'utf8'),
            bodyKeys,
          });
          console.log(`[警告] 收到 OA 回调但缺少事件与消息字段 route=${pathname} agent=${botCfg.agentId || 'default'} keys=[${bodyKeys.join(', ')}]（请在泛微 OA 后台检查该机器人的回调参数配置）`);
          if (typeof ctx.services?.emitState === 'function') {
            if (identitySynced?.agentId) {
              ctx.services.emitState({
                stage: 'identity_synced',
                level: 'info',
                channel: 'weaver-oa',
                agentId: identitySynced.agentId,
                chatId: '',
                identity: identitySynced,
                summary: `自动识别平台机器人：${identitySynced.name || identitySynced.agentId}${identitySynced.uid ? ` (${identitySynced.uid})` : ''}`,
              });
            }
            ctx.services.emitState({
              stage: 'callback_warning',
              level: 'warning',
              channel: 'weaver-oa',
              agentId: botCfg.agentId || '',
              chatId: '',
              reason: 'missing_callback_fields',
              actionHint: 'channels',
              summary: `已收到 ${String(body.robotName || botCfg.name || botCfg.agentId || 'OA 机器人')} 回调，但报文缺少事件与消息字段（仅收到：${bodyKeys.join(', ')}），请在 OA 后台补齐回调参数映射`,
            });
          }
          ok({ code: 0, msg: 'ok' });
          return;
        }

        logSanitizedRequest('accepted', req, pathname, {
          agentId: botCfg.agentId || 'default',
          eventType: body['事件类型'] ?? null,
          chatId: body['触发群组'] ? String(body['触发群组']) : (inner.scid ? String(inner.scid) : ''),
          senderId: String(body['触发人'] || ''),
          robotUid: callbackRobotUid || botCfg.uid || '',
          robotName: String(body.robotName || botCfg.name || ''),
          hasRobotToken: Boolean(body.robotToken),
          bodyBytes: Buffer.byteLength(String(raw || ''), 'utf8'),
        });

        const maybeTenant = body.tenantKey || body.tenant_key || inner.tenantKey || inner.tenant_key
          || req.headers['tenantkey'] || req.headers['x-tenant-key'] || '';
        if (maybeTenant) store.learnTenantKey(maybeTenant);

        const chatId = body['触发群组'] ? String(body['触发群组']) : (inner.scid ? String(inner.scid) : '');
        const senderId = String(body['触发人'] || '');
        const senderName = inner.sname ? String(inner.sname) : '';
        const senderCid = inner.scid ? String(inner.scid) : '';
        const text = extractQuestion(body, inner);
        const mentionedUsers = extractMentionedUsers(body, inner);
        const images = extractImages(inner);
        const files = extractFiles(inner);
        const ref = extractRef(body, inner);
        let mentioned = isMentioned(body, inner, botCfg, callbackRobotUid);
        const mentionedUid = detectMentionedBot(body, inner, botCfg, callbackRobotUid);
        // 默认 /callback 路由可能同时收到同群多机器人的全量群消息：
        // 只有真正 @ 到本回调机器人自己时才算触发，避免 @产品助手 却误触发开发助手。
        if (!botCfg.agentId) {
          const ownUid = String(callbackRobotUid || botCfg.uid || oaEnv.robotUid || store.getLearnedRobotUid('default') || '').trim();
          if (ownUid) {
            const ownName = String(body.robotName || '').trim();
            const rawTrigger = String(body['触发内容'] || '');
            mentioned = isUidMentioned(body, inner, ownUid) || Boolean(ownName && rawTrigger.includes(`@${ownName}`));
          }
        }
        const robotToken = String(body.robotToken || '');
        if (chatId && robotToken) store.rememberGroupToken(chatId, robotToken, botCfg.agentId);

        // 过滤非消息类系统事件（成员进退群 eventType=13、无消息体群事件 eventType=15、群系统通知 inner.type=14）
        const ignoreReason = getNonMessageEventReason(body, inner);
        if (ignoreReason) {
          console.log(`[忽略] ${ignoreReason} route=${pathname} chat=${chatId || '-'}`);
          ok({ code: 0, msg: 'ok' });
          return;
        }

        // 过滤任意已知机器人自己发的消息，防止多机器人同群自问自答死循环
        const knownBots = allKnownBotUids();
        if (callbackRobotUid) knownBots.add(callbackRobotUid);
        if (senderId && knownBots.has(senderId)) {
          console.log(`[忽略] 机器人自身消息 uid=${senderId}: ${(text || '[图片/附件]').slice(0, 40)}`);
          ok({ code: 0, msg: 'ok' });
          return;
        }

        if (senderId) store.learnPushUserUid(senderId);
        ok({ code: 0, msg: 'ok' });

        // 去重键包含机器人身份：同群两个机器人同时被 @ 时互不误杀
        const botTag = botCfg.agentId || botCfg.uid || callbackRobotUid || 'default';
        const dedupeSeed = `bot:${botTag}|${body['触发内容'] || text}`;
        const rawMediaKey = [
          images.map((i) => i.fileId).join(','),
          files.map((f) => f.fileId).join(','),
          ref?.id ? `ref:${ref.id}` : '',
        ].filter(Boolean).join('|');
        const syncDedupeKey = `${chatId}|${senderId}|${dedupeSeed}|${rawMediaKey}`;
        const nowMs = Date.now();
        const dedupeWin = Number(coreConfig.dedupeWindowMs || 10000);
        for (const [k, ts] of inboundDedupe) {
          if (nowMs - ts > dedupeWin) inboundDedupe.delete(k);
        }
        const prevInboundTs = inboundDedupe.get(syncDedupeKey);
        if (prevInboundTs && nowMs - prevInboundTs <= dedupeWin) {
          console.log(`[去重/入口] 跳过重复 OA 回调（eventType=${body['事件类型'] ?? '-'} 间隔 ${nowMs - prevInboundTs}ms）: ${(text || ref?.content || '[图片/附件]').slice(0, 40)}`);
          return;
        }
        inboundDedupe.set(syncDedupeKey, nowMs);

        // 若触发机器人且带引用/回复，递归反查引用链（最多 3 层）补全嵌套引用文本、图片与附件
        const chatType = resolveChatType(body);
        if (ref && (mentioned || chatType === 'private' || !coreConfig.requireMention)) {
          const extra = await client.fetchQuotedMessageChain({ chatId, ref, senderId });
          if (extra.extraQuoteLines.length) {
            ref.content = [ref.content, ...extra.extraQuoteLines].filter(Boolean).join('\n');
          }
          if (extra.images.length) {
            const seen = new Set(images.map((i) => i.fileId));
            for (const im of extra.images) {
              if (!seen.has(im.fileId)) { seen.add(im.fileId); images.push(im); }
            }
          }
          if (extra.files.length) {
            const seen = new Set(files.map((f) => f.fileId));
            for (const fl of extra.files) {
              if (!seen.has(fl.fileId)) { seen.add(fl.fileId); files.push(fl); }
            }
          }
        }

        await ctx.onMessage({
          channel: 'weaver-oa',
          channelName: '泛微 OA',
          chatId,
          chatType,
          senderId,
          senderName,
          text,
          mentioned,
          mentionedUsers,
          agentId: botCfg.agentId,
          botId: botCfg.uid || callbackRobotUid || mentionedUid,
          botName: String(body.robotName || botCfg.name || ''),
          images,
          files,
          ref,
          replyMsgId: (ref && ref.id && ref.id !== '0') ? String(ref.id) : '',
          atUsers: (senderCid && senderId) ? [{ cid: senderCid, uid: senderId }] : [],
          dedupeSeed,
          meta: {
            agentId: botCfg.agentId,
            robotToken,
            senderCid,
            senderId,
            routePath: pathname,
            sourceChannel: 'weaver-oa',
            ...(identitySynced ? { identitySynced } : {}),
          },
        });
      };

      ctx.registerWebhook('/callback', handleCallback);
      ctx.registerWebhook('/webhook/weaver-oa', handleCallback);
      ctx.registerWebhook('/webhook/weaver-oa/*', handleCallback);
      if (agentManagerRef) {
        for (const a of agentManagerRef.load()) {
          const p = getAgentOaCfg(a)?.webhookPath;
          if (p && p !== '/callback' && p !== '/webhook/weaver-oa' && !p.startsWith('/webhook/weaver-oa/')) {
            ctx.registerWebhook(p, handleCallback);
          }
        }
      }
    },

    async sendMessage({ chatId, text, atUsers = [], replyMsgId = '', markdown = true, meta = {} }) {
      const botCfg = resolveBotConfig(meta.agentId || '');
      const token = String(meta.robotToken || (chatId ? store.lookupGroupToken(chatId, botCfg.agentId) : '') || '').trim();
      return client.pushSerial(text, token, atUsers, {
        groupId: chatId,
        rMsgId: replyMsgId,
        markdown,
        fallbackToken: botCfg.webhookToken,
        signSecret: botCfg.signSecret,
        senderId: meta.senderId || '',
      });
    },

    testAuth: client.testAuth,
    resolveReplyMsgId: client.resolveReplyMsgId,
    downloadImage: client.downloadImage,
    downloadFile: client.downloadFile,

    async stop() {},
  };
}

module.exports = {
  id: 'weaver-oa',
  name: '泛微 Ecology10 OA',
  create: createWeaverOaChannel,
};
