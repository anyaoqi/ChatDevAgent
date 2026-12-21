// 泛微 Ecology10 OA 原始报文、合并转发与引用消息纯函数解析器（无外部副作用，可独立单测）

function parseInner(body) {
  try { return JSON.parse(body?.['消息内容'] || '{}'); } catch { return {}; }
}

// 从原始 JSON 字符串精确提取 19 位 robotUid（避免 JSON.parse 解析大整数精度丢失）
function extractRobotUid(raw, body) {
  const m = /"robotUid"\s*:\s*"?(\d+)"?/.exec(String(raw || ''));
  if (m && m[1]) return m[1];
  if (body && body.robotUid !== undefined && body.robotUid !== null) {
    const s = String(body.robotUid).trim();
    if (/^\d+$/.test(s)) return s;
  }
  return '';
}

function getQuoteObj(inner) {
  if (inner && inner.ref && typeof inner.ref === 'object') return inner.ref;
  if (inner && inner.rmsg && typeof inner.rmsg === 'object') return inner.rmsg;
  return null;
}

function parseQuoteExtra(q) {
  if (!q || !q.ex) return null;
  if (typeof q.ex === 'object') return q.ex;
  try { return JSON.parse(String(q.ex)); } catch { return null; }
}

function formatForwardEntryText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  let vv = String(entry.vv || '').trim();
  if (vv && Array.isArray(entry.aus)) {
    for (const a of entry.aus) {
      if (a && a.id && a.nm) {
        vv = vv.replace(new RegExp(`:@${String(a.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`, 'g'), `@${a.nm}`);
      }
    }
  }
  vv = vv.replace(/:@[0-9]+;\s*/g, '').trim();
  const t = String(entry.t || '');
  if (!vv) {
    if (t === '2') return '[图片]';
    if (t === '4') return '[文件]';
    if (t === '17') return '[聊天记录]';
  }
  return vv;
}

// 解析泛微合并转发聊天记录（type="17"，dt[].txt 含 sc 与 cb）
function extractForwardRecord(inner) {
  if (!Array.isArray(inner?.dt)) return null;
  const node = inner.dt.find((d) => d && d.txt && (d.txt.sc || Array.isArray(d.txt.cb)));
  if (!node || !node.txt) return null;

  const sc = node.txt.sc && typeof node.txt.sc === 'object' ? node.txt.sc : {};
  const cb = Array.isArray(node.txt.cb) ? node.txt.cb : [];
  const title = String(sc?.st?.v || '聊天记录').trim();

  const lines = [`[合并转发: ${title}]`];
  const mediaEntries = [];
  const allCbSuids = [];
  for (const item of cb) {
    if (!item || typeof item !== 'object') continue;
    const suid = String(item.suid || '').trim();
    if (suid) allCbSuids.push(suid);
    const t = String(item.t || '');
    if (t === '2' || t === '4' || t === '26') mediaEntries.push({ t, suid, name: String(item.n || '').trim() });
    const who = String(item.n || '').trim();
    const bodyTxt = formatForwardEntryText(item);
    if (bodyTxt) lines.push(`${who ? `${who}：` : ''}${bodyTxt}`);
  }

  let fids = [];
  if (sc.ids) {
    try {
      const parsedIds = typeof sc.ids === 'object' ? sc.ids : JSON.parse(String(sc.ids));
      if (Array.isArray(parsedIds?.fid)) {
        fids = parsedIds.fid.map((x) => String(x || '').trim()).filter(Boolean);
      }
    } catch { /* 忽略 */ }
  }

  const fallbackCandidates = [...new Set([
    ...mediaEntries.map((m) => m.suid),
    ...allCbSuids,
    String(sc.fu || '').trim(),
    String(inner.suid || '').trim(),
  ].filter(Boolean))];

  const images = [];
  const files = [];
  const seenFids = new Set();
  fids.forEach((fid, idx) => {
    if (!fid || seenFids.has(fid)) return;
    seenFids.add(fid);
    const matched = mediaEntries[idx] || mediaEntries[0] || null;
    const primaryUid = matched?.suid || fallbackCandidates[0] || '';
    const candidates = [...new Set([primaryUid, ...fallbackCandidates].filter(Boolean))];
    const itemObj = {
      fileId: fid,
      name: '',
      mime: '',
      size: 0,
      ...(primaryUid ? { ownerUid: primaryUid } : {}),
      ...(candidates.length ? { ownerUidCandidates: candidates } : {}),
    };
    if (matched && matched.t === '4') {
      files.push({ ...itemObj, ext: '' });
    } else {
      images.push({ ...itemObj, name: '转发图片' });
    }
  });

  return {
    title,
    text: lines.length > 1 ? lines.join('\n') : lines[0],
    images,
    files,
  };
}

function extractDtImages(inner, ownerUid = '') {
  const seenIds = new Set();
  const imgs = [];
  if (Array.isArray(inner?.dt)) {
    for (const d of inner.dt) {
      const im = d && d.img;
      if (!im || !im.src) continue;
      const fileId = String(im.src).trim();
      if (!fileId || seenIds.has(fileId)) continue;
      seenIds.add(fileId);
      imgs.push({
        fileId,
        name: String(im.nm || '').trim(),
        mime: String(im.t || '').trim(),
        size: Number(im.s || 0) || 0,
        ...(ownerUid ? { ownerUid } : {}),
      });
    }
  }
  const fwd = extractForwardRecord(inner);
  if (fwd && fwd.images.length) {
    for (const im of fwd.images) {
      if (!im.fileId || seenIds.has(im.fileId)) continue;
      seenIds.add(im.fileId);
      imgs.push(im);
    }
  }
  return imgs;
}

function extractImages(inner) {
  const imgs = extractDtImages(inner);
  const seenIds = new Set(imgs.map((i) => i.fileId));
  // 兼容引用/回复纯图片消息（ref/rmsg 中 t="2" 且 ex 含 {"id":"...","w":...,"h":...}）
  const q = getQuoteObj(inner);
  const ex = parseQuoteExtra(q);
  if (q && ex) {
    const qType = String(q.t || '');
    const isQuotedImg = qType === '2' || (qType !== '4' && Boolean(ex.w && ex.h));
    const fileId = String(ex.id || ex.src || '').trim();
    const ownerUid = String(q.fuser?.uid || '').trim();
    if (isQuotedImg && fileId && !seenIds.has(fileId)) {
      seenIds.add(fileId);
      imgs.push({
        fileId,
        name: String(ex.nm || ex.name || '引用图片').trim(),
        mime: String(ex.t || '').trim(),
        size: Number(ex.s || 0) || 0,
        ...(ownerUid ? { ownerUid } : {}),
      });
    }
  }
  return imgs;
}

function extractDtFiles(inner, ownerUid = '') {
  const seenIds = new Set();
  const files = [];
  if (Array.isArray(inner?.dt)) {
    for (const d of inner.dt) {
      const f = d && d.file;
      if (!f) continue;
      const fileId = String(f.id || f.src || '').trim();
      if (!fileId || seenIds.has(fileId)) continue;
      seenIds.add(fileId);
      files.push({
        fileId,
        name: String(f.nm || f.name || '').trim(),
        ext: String(f.ext || '').trim(),
        mime: String(f.t || '').trim(),
        size: Number(f.s || 0) || 0,
        ...(ownerUid ? { ownerUid } : {}),
      });
    }
  }
  const fwd = extractForwardRecord(inner);
  if (fwd && fwd.files.length) {
    for (const fl of fwd.files) {
      if (!fl.fileId || seenIds.has(fl.fileId)) continue;
      seenIds.add(fl.fileId);
      files.push(fl);
    }
  }
  return files;
}

function extractFiles(inner) {
  const files = extractDtFiles(inner);
  const seenIds = new Set(files.map((f) => f.fileId));
  // 兼容引用/回复文件消息（ref/rmsg 中 t="4" 且 ex 含 fileId）
  const q = getQuoteObj(inner);
  const ex = parseQuoteExtra(q);
  if (q && ex && String(q.t || '') === '4') {
    const fileId = String(ex.id || ex.src || '').trim();
    const ownerUid = String(q.fuser?.uid || '').trim();
    if (fileId && !seenIds.has(fileId)) {
      seenIds.add(fileId);
      files.push({
        fileId,
        name: String(ex.nm || ex.name || '').trim(),
        ext: String(ex.ext || '').trim(),
        mime: String(ex.t || '').trim(),
        size: Number(ex.s || 0) || 0,
        ...(ownerUid ? { ownerUid } : {}),
      });
    }
  }
  return files;
}

function extractQuestion(body, inner) {
  let text = body['触发内容'] || '';
  if (!text && Array.isArray(inner?.dt)) {
    text = inner.dt.map((d) => d?.txt?.v || '').join(' ');
  }
  if (!String(text || '').trim()) {
    const fwd = extractForwardRecord(inner);
    if (fwd && fwd.text) return fwd.text;
  }
  const robotName = String(body?.robotName || '').trim();
  let cleaned = String(text)
    .replace(/:@[0-9]+;\s*/g, '')
    .replace(/^@\S+\s*/, '');
  if (robotName) {
    const escaped = robotName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`@${escaped}\\b\\s*`, 'g'), '');
    cleaned = cleaned.replace(new RegExp(`@${escaped}\\s*`, 'g'), '');
  }
  return cleaned.trim();
}

function extractRef(body, inner) {
  const q = getQuoteObj(inner);
  if (!q) return null;
  const ex = parseQuoteExtra(q);
  let content = String(q.rcon || '').trim();
  if (!content) {
    const qType = String(q.t || '');
    if (qType === '17') {
      content = '[聊天记录]';
    } else if (ex && (ex.id || ex.src)) {
      if (qType === '2' || (qType !== '4' && ex.w && ex.h)) {
        content = '[引用图片]';
      } else if (qType === '4') {
        const nm = String(ex.nm || ex.name || '').trim();
        content = nm ? `[引用文件: ${nm}]` : '[引用文件]';
      }
    }
  }
  const id = String(q.id || q.oid || body?.['引用消息ID'] || body?.['回复消息ID'] || '').trim();
  const fromName = String(q.fname || '').trim();
  const type = String(q.t || '').trim();
  const ownerUid = String(q.fuser?.uid || '').trim();
  if (!content && (!id || id === '0')) return null;
  return { id, fromName, content, type, ownerUid };
}

// 提取本条消息中所有被 @ 的人员（机器人或普通群成员）。
// 返回 [{ uid, name }]，供「允许谁 @机器人」与「@产品人员由助手代答」两套规则分别判定。
function extractMentionedUsers(body, inner) {
  const byUid = new Map();
  const add = (uid, name = '') => {
    const id = String(uid == null ? '' : uid).trim();
    if (!id) return;
    const nm = String(name || '').trim();
    const prev = byUid.get(id);
    if (prev) {
      if (nm && !prev.name) prev.name = nm;
    } else {
      byUid.set(id, { uid: id, name: nm });
    }
  };

  const dt = Array.isArray(inner?.dt) ? inner.dt : [];
  for (const d of dt) {
    const aus = d?.txt?.aus;
    if (!Array.isArray(aus)) continue;
    for (const a of aus) {
      if (!a || a.fd !== '@') continue;
      add(a.id, a.nm || a.name || '');
    }
  }

  const raw = String(body?.['触发内容'] || '');
  for (const m of raw.matchAll(/:@(\d+);/g)) add(m[1]);

  const list = body?.['@人员列表'];
  const ids = Array.isArray(list) ? list : (list ? [list] : []);
  for (const id of ids) add(id);

  return [...byUid.values()];
}

// 判断指定机器人是否被 @（严格检查目标 UID，避免同群多机器人互相误触发）
function isUidMentioned(body, inner, uid) {
  if (!uid) return false;
  const u = String(uid);
  const raw = String(body['触发内容'] || '');
  const aus = inner?.dt?.[0]?.txt?.aus;
  const list = body['@人员列表'];
  const ids = Array.isArray(list) ? list : (list ? [list] : []);
  if (Array.isArray(aus) && aus.some((a) => a && a.fd === '@' && String(a.id) === u)) return true;
  if (raw.includes(`:@${u};`)) return true;
  if (ids.some((id) => String(id) === u)) return true;
  return false;
}

function hasGroupId(body) {
  const g = String(body?.['触发群组'] ?? '').trim();
  return Boolean(g && g !== '0');
}

// 判定会话类型：泛微 OA 的非消息类群事件（如成员进退群 eventType=13、群事件 eventType=15）
// 会带 消息来源=0 但同时带有真实 触发群组 ID；只有 消息来源=0 且无有效群 ID 才是私聊。
function resolveChatType(body) {
  if (hasGroupId(body)) return 'group';
  const src = body?.['消息来源'];
  if (src === '' || src === null || src === undefined) return 'group';
  return Number(src) === 0 ? 'private' : 'group';
}

// 识别「仅含基础机器人元信息、缺少事件与消息字段」的残缺 OA 回调包
// （常见于 OA 后台新建机器人后漏配回调参数/字段映射，仅推来 robotUid/robotName/robotToken 等约 200B 基础字段）
function isIncompleteCallbackPayload(body, inner) {
  if (!body || typeof body !== 'object') return false;
  const hasEventType = body['事件类型'] !== undefined && body['事件类型'] !== null && String(body['事件类型']).trim() !== '';
  const hasGroup = hasGroupId(body);
  const hasRawMessage = Boolean(String(body['消息内容'] || '').trim());
  const hasTriggerText = Boolean(String(body['触发内容'] || '').trim());
  const hasMemberChange = Boolean(
    String(body['群用户变动类型'] ?? '').trim()
    || (Array.isArray(body['加入群用户列表']) && body['加入群用户列表'].length > 0)
    || (Array.isArray(body['退出群用户列表']) && body['退出群用户列表'].length > 0),
  );
  const hasInnerContent = Boolean(inner && typeof inner === 'object' && Object.keys(inner).length > 0);
  if (hasEventType || hasGroup || hasRawMessage || hasTriggerText || hasMemberChange || hasInnerContent) {
    return false;
  }
  return Boolean(body.robotUid || body.robotName || body.robotToken || body.robotCid || body.dbgRequestId);
}

// 识别非聊天消息的系统/成员变动事件（避免写入群聊历史或误触发机器人回复）
function getNonMessageEventReason(body, inner) {
  if (!body || typeof body !== 'object') return '空报文';
  const groupChangeType = String(body['群用户变动类型'] ?? '').trim();
  const joined = body['加入群用户列表'];
  const left = body['退出群用户列表'];
  if (
    groupChangeType
    || (Array.isArray(joined) && joined.length > 0)
    || (Array.isArray(left) && left.length > 0)
  ) {
    return `群成员变动事件(eventType=${body['事件类型'] ?? '-'}, changeType=${groupChangeType || '-'})`;
  }
  const hasRawMessage = Boolean(String(body['消息内容'] || '').trim());
  const hasTriggerText = Boolean(String(body['触发内容'] || '').trim());
  if (!hasRawMessage && !hasTriggerText) {
    return `无消息体事件(eventType=${body['事件类型'] ?? '-'})`;
  }
  if (inner && String(inner.type || '').trim() === '14') {
    return `群系统通知(eventType=${body['事件类型'] ?? '-'}, innerType=14)`;
  }
  return '';
}

module.exports = {
  parseInner,
  extractRobotUid,
  getQuoteObj,
  parseQuoteExtra,
  formatForwardEntryText,
  extractForwardRecord,
  extractDtImages,
  extractImages,
  extractDtFiles,
  extractFiles,
  extractQuestion,
  extractRef,
  extractMentionedUsers,
  isUidMentioned,
  resolveChatType,
  isIncompleteCallbackPayload,
  getNonMessageEventReason,
};
