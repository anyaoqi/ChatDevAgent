const { isLoopbackAddress, plainify } = require('./utils');

function createLocalApi({ config, storage, groupManager, agentManager, channelRegistry, trackerRegistry, taskRegistry, lockManager, workspaceManager, httpServer }) {
  function pickChannel(requested) {
    if (requested) return channelRegistry.get(String(requested).trim());
    const ids = channelRegistry.listIds();
    return ids.length ? channelRegistry.get(ids[0]) : null;
  }

  function pickTracker(requested) {
    if (!trackerRegistry) return null;
    if (requested) return trackerRegistry.get(String(requested).trim());
    const ids = trackerRegistry.listIds();
    return ids.length ? trackerRegistry.get(ids[0]) : null;
  }

  const defaultChannel = config.defaultChannel || 'weaver-oa';

  function parseNamespacedKey(key) {
    const idx = String(key).indexOf(':');
    if (idx > 0) {
      const ch = key.slice(0, idx);
      if (channelRegistry.has(ch)) {
        return { channel: ch, chatId: key.slice(idx + 1) };
      }
    }
    return { channel: defaultChannel, chatId: String(key) };
  }

  return async function handleLocalApi(req, res, body) {
    const sendJson = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      return sendJson(403, { ok: false, error: 'local API only accepts loopback connections' });
    }
    // 防内网穿透（cloudflared / frpc / nginx）反代绕过本机限制
    const hostHeader = String(req.headers.host || '').toLowerCase();
    const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHeader);
    const hasProxyHeader = Boolean(
      req.headers['cf-connecting-ip'] || req.headers['cf-ray']
      || req.headers['x-forwarded-for'] || req.headers['x-real-ip']
    );
    if (!isLocalHost || hasProxyHeader) {
      return sendJson(403, { ok: false, error: 'local API rejects proxied or non-local host requests' });
    }

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${config.port}`);
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/local/health') {
      return sendJson(200, {
        ok: true,
        port: config.port,
        backend: config.agentBackend,
        channels: channelRegistry.listIds(),
        trackers: trackerRegistry ? trackerRegistry.listIds() : [],
        agents: agentManager ? agentManager.load().map((a) => ({
          id: a.id,
          name: a.name,
          backend: a.overrides?.agentBackend || config.agentBackend,
          channels: Object.fromEntries(
            Object.entries(a.channels || {}).map(([cid, cfg]) => [cid, { webhookPath: cfg.webhookPath || null }])
          ),
          oaWebhook: a.oa?.webhookPath || null,
          maxConcurrent: a.maxConcurrent,
        })) : [],
        activeTasks: taskRegistry ? taskRegistry.list({ status: 'running' }).length : 0,
        activeLocks: lockManager ? lockManager.list().length : 0,
        conflictStrategy: config.conflictStrategy || 'auto',
        pushEnabled: config.pushEnabled,
        imageDir: config.imageDir,
        fileDir: config.fileDir,
        knownGroups: storage.listHistoryKeys().length,
      });
    }

    if (req.method === 'GET' && pathname === '/local/channels') {
      return sendJson(200, {
        ok: true,
        channels: channelRegistry.list().map((ch) => ({
          id: ch.id,
          name: ch.name,
          transport: ch.transport || 'webhook',
          capabilities: ch.capabilities || {},
        })),
        webhookRoutes: httpServer.listWebhookRoutes(),
      });
    }

    if (req.method === 'GET' && pathname === '/local/groups') {
      const filterChannel = String(parsedUrl.searchParams.get('channel') || '').trim();
      const cfg = groupManager.loadGroupsConfig();
      const pairMap = new Map();

      const addPair = (ch, id) => {
        const cleanId = String(id || '').trim();
        if (!cleanId) return;
        const cleanCh = ch || defaultChannel;
        if (filterChannel && cleanCh !== filterChannel) return;
        pairMap.set(`${cleanCh}:${cleanId}`, { channel: cleanCh, chatId: cleanId });
      };

      for (const k of Object.keys(cfg.groups || {})) {
        const { channel, chatId } = parseNamespacedKey(k);
        addPair(channel, chatId);
      }
      for (const k of storage.listHistoryKeys()) {
        const { channel, chatId } = parseNamespacedKey(k);
        addPair(channel, chatId);
      }
      for (const ch of channelRegistry.list()) {
        if (typeof ch.listKnownChats === 'function') {
          for (const cid of ch.listKnownChats()) addPair(ch.id, cid);
        }
      }

      const list = [];
      for (const { channel, chatId } of pairMap.values()) {
        const ctx = groupManager.resolveGroupContext(chatId, channel);
        const msgs = storage.getRawHistory(channel, chatId);
        const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
        const chInst = channelRegistry.get(channel);
        const hasToken = chInst && typeof chInst.hasChatRoute === 'function' ? chInst.hasChatRoute(chatId) : false;
        list.push({
          channel,
          scid: chatId,
          chatId,
          groupName: ctx?.groupName || '',
          note: ctx?.note || '',
          projects: ctx?.resolvedProjects || [],
          messageCount: msgs.length,
          lastMessageAt: lastMsg ? new Date(Number(lastMsg.at)).toISOString() : null,
          hasRobotToken: hasToken,
        });
      }
      return sendJson(200, { ok: true, groups: list });
    }

    if (req.method === 'GET' && pathname === '/local/history') {
      const scid = String(parsedUrl.searchParams.get('scid') || parsedUrl.searchParams.get('chatId') || '').trim();
      const channel = String(parsedUrl.searchParams.get('channel') || '').trim() || (pickChannel()?.id || defaultChannel);
      const limit = Math.max(1, Math.min(200, Number(parsedUrl.searchParams.get('limit') || 30)));
      if (!scid) return sendJson(400, { ok: false, error: 'missing query param: scid' });
      const all = storage.readHistory(channel, scid);
      const messages = all.slice(-limit);
      const ctx = groupManager.resolveGroupContext(scid, channel);
      return sendJson(200, {
        ok: true,
        channel,
        scid,
        chatId: scid,
        groupName: ctx?.groupName || '',
        projects: ctx?.resolvedProjects || [],
        total: all.length,
        messages,
      });
    }

    if (req.method === 'POST' && pathname === '/local/download-image') {
      const fileId = String(body?.fileId || '').trim();
      if (!fileId) return sendJson(400, { ok: false, error: 'missing body field: fileId' });
      const ch = pickChannel(body?.channel);
      if (!ch || typeof ch.downloadImage !== 'function') {
        return sendJson(400, { ok: false, error: `channel ${body?.channel || '(default)'} does not support downloadImage` });
      }
      const result = await ch.downloadImage(
        { fileId, name: String(body?.name || ''), mime: String(body?.mime || '') },
        { senderId: String(body?.userid || ''), meta: body?.meta || {} },
      );
      return sendJson(result.ok ? 200 : 502, result);
    }

    if (req.method === 'POST' && pathname === '/local/send') {
      const rawText = String(body?.text || '').trim();
      if (!rawText) return sendJson(400, { ok: false, error: 'missing body field: text' });
      const scid = String(body?.scid || body?.chatId || '').trim();
      const ch = pickChannel(body?.channel);
      if (!ch || typeof ch.sendMessage !== 'function') {
        return sendJson(400, { ok: false, error: `channel ${body?.channel || '(default)'} not available` });
      }
      const text = body?.plain === false ? rawText : plainify(rawText);
      if (!config.pushEnabled) {
        console.log(`[本机发送-演练] 通道=${ch.id} 群=${scid || '默认'}（PUSH_ENABLED=0 未实际推送）: ${text.slice(0, 80)}`);
        return sendJson(200, { ok: true, pushed: false, dryRun: true, channel: ch.id, text, scid: scid || null });
      }
      try {
        const meta = { ...(body?.meta || {}) };
        if (body?.robotToken) meta.robotToken = body.robotToken;
        const agentId = String(body?.agentId || body?.agent || meta.agentId || '').trim();
        if (agentId) meta.agentId = agentId;
        const replyMsgId = body?.replyMsgId ? String(body.replyMsgId).trim() : '';
        const atUsers = Array.isArray(body?.atUsers) ? body.atUsers.map((u) => String(u).trim()).filter(Boolean) : [];
        const useMarkdown = body?.markdown !== undefined ? Boolean(body.markdown) : (body?.plain === false);
        const sendText = useMarkdown ? rawText : text;
        const resObj = await ch.sendMessage({
          chatId: scid,
          text: sendText,
          atUsers,
          replyMsgId,
          markdown: useMarkdown,
          meta,
        });
        console.log(`[本机发送] 通道=${ch.id} 群=${scid || '默认'}${agentId ? ` agent=${agentId}` : ''}${replyMsgId ? ` [rMsgId=${replyMsgId}]` : ''} 已回推: ${sendText.slice(0, 80)}`);
        return sendJson(200, {
          ok: true,
          pushed: true,
          channel: ch.id,
          agentId: agentId || null,
          text: sendText,
          scid: scid || null,
          replyMsgId: replyMsgId || null,
          usedGroupToken: Boolean(resObj?.usedGroupToken),
        });
      } catch (e) {
        return sendJson(502, { ok: false, error: e.message });
      }
    }

    if (req.method === 'GET' && pathname === '/local/trackers') {
      const list = trackerRegistry ? trackerRegistry.list().map((t) => ({
        id: t.id,
        name: t.name,
        capabilities: t.capabilities || {},
      })) : [];
      return sendJson(200, { ok: true, trackers: list });
    }

    if (req.method === 'GET' && pathname === '/local/tracker/items') {
      const tr = pickTracker(parsedUrl.searchParams.get('tracker'));
      if (!tr) return sendJson(400, { ok: false, error: '未启用任务系统插件（请在 core/.env 中设置 TRACKERS=adev）' });
      const res = await tr.listItems({
        kind: parsedUrl.searchParams.get('kind') || 'bug',
        mine: parsedUrl.searchParams.get('mine') === '1' || parsedUrl.searchParams.get('mine') === 'true',
        project: parsedUrl.searchParams.get('project') || '',
        status: parsedUrl.searchParams.get('status') || '',
        assignee: parsedUrl.searchParams.get('assignee') || '',
        keyword: parsedUrl.searchParams.get('keyword') || '',
        size: Number(parsedUrl.searchParams.get('size') || 20),
      });
      return sendJson(res.ok ? 200 : 502, res);
    }

    if (req.method === 'GET' && pathname === '/local/tracker/item') {
      const id = String(parsedUrl.searchParams.get('id') || '').trim();
      if (!id) return sendJson(400, { ok: false, error: 'missing query param: id' });
      const tr = pickTracker(parsedUrl.searchParams.get('tracker'));
      if (!tr || typeof tr.showItem !== 'function') {
        return sendJson(400, { ok: false, error: '未启用任务系统插件（请在 core/.env 中设置 TRACKERS=adev）' });
      }
      const res = await tr.showItem(id, {
        kind: parsedUrl.searchParams.get('kind') || '',
        downloadImages: parsedUrl.searchParams.get('images') !== '0',
      });
      return sendJson(res.ok ? 200 : 502, res);
    }

    if (req.method === 'POST' && pathname === '/local/tracker/comment') {
      const tr = pickTracker(body?.tracker);
      if (!tr || typeof tr.addComment !== 'function') {
        return sendJson(400, { ok: false, error: '未启用任务系统插件或不支持评论' });
      }
      const res = await tr.addComment(body?.id, body?.content, { kind: body?.kind || '' });
      return sendJson(res.ok ? 200 : 502, res);
    }

    // ---------- 任务登记表 / 命名锁（多 Agent 防冲突） ----------
    if (req.method === 'GET' && pathname === '/local/tasks') {
      const list = taskRegistry.list({
        status: parsedUrl.searchParams.get('status') || 'running',
        agentId: parsedUrl.searchParams.get('agent') || '',
      });
      return sendJson(200, { ok: true, tasks: list });
    }

    if (req.method === 'POST' && pathname === '/local/task/update') {
      const id = String(body?.id || '').trim();
      if (!id) return sendJson(400, { ok: false, error: 'missing body field: id' });
      const t = taskRegistry.update(id, {
        branch: body?.branch,
        worktrees: body?.worktrees,
        files: Array.isArray(body?.files) ? body.files : undefined,
        status: body?.status,
      });
      if (!t) return sendJson(404, { ok: false, error: `unknown task: ${id}` });
      if (t.status !== 'running' && t.status !== 'idle') lockManager.releaseAllByOwner(t.id);
      return sendJson(200, { ok: true, task: t, overlaps: t.status === 'running' ? taskRegistry.findOverlaps(t) : [] });
    }

    if (req.method === 'GET' && pathname === '/local/locks') {
      return sendJson(200, { ok: true, locks: lockManager.list() });
    }

    if (req.method === 'POST' && pathname === '/local/lock/acquire') {
      // 单次 HTTP 最多等 25 秒，避免触碰 Node 5 分钟默认超时；更长等待由 CLI 短轮询实现
      const ac = new AbortController();
      const onClose = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onClose);
      try {
        const waitSec = Math.max(0, Math.min(25, Number(body?.waitSec || 0)));
        const r = await lockManager.acquire(String(body?.name || '').trim(), String(body?.owner || '').trim(), {
          ttlMs: Math.max(1, Number(body?.ttlSec || 1800)) * 1000,
          waitMs: waitSec * 1000,
          signal: ac.signal,
        });
        if (res.writableEnded) return;
        return sendJson(r.ok ? 200 : 409, r);
      } finally {
        res.off('close', onClose);
      }
    }

    if (req.method === 'POST' && pathname === '/local/lock/renew') {
      const r = lockManager.renew(
        String(body?.name || '').trim(),
        String(body?.owner || '').trim(),
        Math.max(1, Number(body?.ttlSec || 1800)) * 1000,
      );
      return sendJson(r.ok ? 200 : 409, r);
    }

    if (req.method === 'POST' && pathname === '/local/lock/release') {
      const r = lockManager.release(String(body?.name || '').trim(), String(body?.owner || '').trim());
      return sendJson(r.ok ? 200 : 409, r);
    }

    // ---------- 托管 Worktree 引擎（同时兼容 OpenMausBot 与 Orca） ----------
    if (workspaceManager && req.method === 'POST' && pathname === '/local/wt/open') {
      const ac = new AbortController();
      const onClose = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onClose);
      try {
        const r = await workspaceManager.open({
          taskId: body?.taskId || '',
          externalId: body?.externalId || '',
          agentId: body?.agentId || '_default',
          channel: body?.channel || defaultChannel,
          chatId: body?.chatId || '',
          summary: body?.summary || '',
          repo: body?.repo || '',
          type: body?.type || 'feature',
          desc: body?.desc || '',
          branch: body?.branch || '',
          existingBranch: body?.existingBranch || '',
          baseBranch: body?.baseBranch || 'master',
          module: body?.module || '',
          version: body?.version || '',
          user: body?.user || '',
          waitMs: Math.max(1000, Math.min(25000, Number(body?.waitSec || 25) * 1000)),
          signal: ac.signal,
        });
        if (res.writableEnded) return;
        return sendJson(r.ok ? 200 : (r.error === 'lock_failed' ? 409 : 400), r);
      } finally {
        res.off('close', onClose);
      }
    }

    if (workspaceManager && req.method === 'POST' && pathname === '/local/wt/register') {
      const r = await workspaceManager.register(body || {});
      return sendJson(r.ok ? 200 : 400, r);
    }

    if (workspaceManager && (req.method === 'GET' || req.method === 'POST') && pathname === '/local/wt/check') {
      const taskId = req.method === 'GET' ? (parsedUrl.searchParams.get('taskId') || '') : (body?.taskId || '');
      const repo = req.method === 'GET' ? (parsedUrl.searchParams.get('repo') || '') : (body?.repo || '');
      const r = await workspaceManager.check({ taskId, repo });
      return sendJson(r.ok ? 200 : 400, r);
    }

    if (workspaceManager && req.method === 'POST' && pathname === '/local/wt/merge-test') {
      const ac = new AbortController();
      const onClose = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onClose);
      try {
        const r = await workspaceManager.mergeTest({
          taskId: body?.taskId || '',
          repo: body?.repo || '',
          branch: body?.branch || '',
          targetBranch: body?.targetBranch || 'test',
          push: body?.push !== false,
          dryRun: Boolean(body?.dryRun),
          waitMs: Math.max(0, Math.min(25000, Number(body?.waitSec ?? 20) * 1000)),
          signal: ac.signal,
        });
        if (res.writableEnded) return;
        const status = r.ok ? 200 : (r.error === 'lock_busy' || r.error === 'merge_conflict' ? 409 : 400);
        return sendJson(status, r);
      } finally {
        res.off('close', onClose);
      }
    }

    if (workspaceManager && req.method === 'POST' && pathname === '/local/wt/close') {
      const r = await workspaceManager.close({
        taskId: body?.taskId || '',
        status: body?.status || 'done',
        removeWorktree: Boolean(body?.removeWorktree),
        force: Boolean(body?.force),
      });
      return sendJson(r.ok ? 200 : 400, r);
    }

    if (workspaceManager && (req.method === 'GET' || req.method === 'POST') && pathname === '/local/wt/gc') {
      const dryRun = req.method === 'GET'
        ? parsedUrl.searchParams.get('apply') !== '1'
        : body?.dryRun !== false && body?.apply !== true;
      const repo = req.method === 'GET' ? (parsedUrl.searchParams.get('repo') || '') : (body?.repo || '');
      const r = await workspaceManager.gcWorktrees({ dryRun, repo });
      return sendJson(r.ok ? 200 : 500, r);
    }

    return sendJson(404, { ok: false, error: `unknown local endpoint: ${req.method} ${pathname}` });
  };
}

module.exports = { createLocalApi };
