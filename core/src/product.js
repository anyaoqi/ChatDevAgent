const fs = require('node:fs');
const path = require('node:path');

// 产品需求池（Requirement Pool）持久化存储。
// 产品 Agent 负责在需求不明确时先沉淀在这里（draft / clarifying），
// 需求明确后整理验收标准（ready），再由派发命令在敏捷系统创建通用任务（generic-tasks）并回写 externalId（dispatched）。
function createProductStore(config = {}) {
  const file = config.productReqsFile || path.join(config.dataDir || path.join(__dirname, '..', 'data'), 'product-requirements.json');

  const STATUSES = ['draft', 'clarifying', 'ready', 'dispatched', 'closed'];
  const TYPES = ['REQUIREMENT', 'BUG'];
  const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];

  function nowIso() {
    return new Date().toISOString();
  }

  function cleanText(v, max = 4000) {
    return String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max);
  }

  function cleanList(v) {
    if (!v) return [];
    const arr = Array.isArray(v) ? v : String(v).split(/\n|;|；/);
    const seen = new Set();
    const out = [];
    for (const raw of arr) {
      const s = cleanText(raw, 500).replace(/^[-*·\s]+/, '').trim();
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    return out;
  }

  function normalizeType(v) {
    const s = String(v || '').trim().toUpperCase();
    if (s === 'BUG' || s === '缺陷' || s === '问题') return 'BUG';
    return 'REQUIREMENT';
  }

  function normalizePriority(v) {
    const s = String(v || '').trim().toUpperCase();
    if (PRIORITIES.includes(s)) return s;
    if (s === 'P1' || s === '高') return 'HIGH';
    if (s === 'P0' || s === '紧急') return 'URGENT';
    if (s === '低') return 'LOW';
    return 'NORMAL';
  }

  function normalizeStatus(v, fallback = 'draft') {
    const s = String(v || '').trim().toLowerCase();
    if (STATUSES.includes(s)) return s;
    const cn = {
      草稿: 'draft', 待澄清: 'clarifying', 待确认: 'clarifying', 待开发: 'ready', 已就绪: 'ready',
      已派发: 'dispatched', 已创建: 'dispatched', 已关闭: 'closed', 完成: 'closed',
    };
    return cn[s] || fallback;
  }

  function readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.items)) {
        return { format: parsed.format || 'chatdevagent.product-reqs.v1', items: parsed.items };
      }
    } catch { /* 文件不存在或损坏时从空池开始 */ }
    return { format: 'chatdevagent.product-reqs.v1', items: [] };
  }

  function saveState(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch {
      // Windows 上目标文件被其他进程短暂占用时降级为直接覆盖写
      fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    }
  }

  function nextId(state) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    const prefix = `REQ-${day}-`;
    let max = 0;
    for (const it of state.items) {
      if (it && typeof it.id === 'string' && it.id.startsWith(prefix)) {
        const n = Number(it.id.slice(prefix.length));
        if (Number.isFinite(n) && n > max) max = n;
      }
    }
    return `${prefix}${String(max + 1).padStart(3, '0')}`;
  }

  function findItem(state, idOrCode) {
    const key = String(idOrCode || '').trim().toLowerCase();
    if (!key) return null;
    return state.items.find((it) => String(it.id || '').toLowerCase() === key
      || (it.externalId && String(it.externalId).toLowerCase() === key)
      || (it.externalCode && String(it.externalCode).toLowerCase() === key)) || null;
  }

  function bigrams(text) {
    const s = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (!s) return new Set();
    if (s.length <= 2) return new Set([s]);
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  }

  function similarity(a, b) {
    const A = bigrams(a);
    const B = bigrams(b);
    if (!A.size || !B.size) return 0;
    let hit = 0;
    for (const x of A) if (B.has(x)) hit++;
    return (2 * hit) / (A.size + B.size);
  }

  function findSimilar(input = {}, opts = {}) {
    const state = readState();
    const title = cleanText(input.title, 200);
    const keyword = cleanText(input.keyword || input.description, 300);
    const project = cleanText(input.project, 80).toLowerCase();
    const limit = Math.max(1, Number(opts.limit) || 5);
    const out = [];
    for (const it of state.items) {
      if (!it || it.status === 'closed') continue;
      if (project && it.project && String(it.project).toLowerCase() !== project) continue;
      const titleScore = title ? similarity(title, it.title) : 0;
      const keyScore = keyword ? similarity(keyword, `${it.title} ${it.description || ''}`) : 0;
      const score = Math.max(titleScore, keyScore * 0.85);
      const keywordHit = keyword && (`${it.title} ${it.description || ''}`.toLowerCase().includes(keyword.toLowerCase()));
      if (score >= 0.35 || keywordHit) {
        out.push({ item: it, score: Number(score.toFixed(2)), reason: keywordHit ? 'keyword' : 'similar-title' });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  function list(filter = {}) {
    const state = readState();
    let items = state.items.slice();
    const status = String(filter.status || '').trim().toLowerCase();
    if (status) {
      const normalized = normalizeStatus(status, '');
      items = items.filter((it) => (normalized ? it.status === normalized : true));
    }
    if (filter.open) items = items.filter((it) => it.status !== 'closed');
    const project = cleanText(filter.project, 80).toLowerCase();
    if (project) items = items.filter((it) => String(it.project || '').toLowerCase().includes(project));
    const keyword = cleanText(filter.keyword, 200).toLowerCase();
    if (keyword) {
      items = items.filter((it) => `${it.id} ${it.title} ${it.description || ''} ${it.externalId || ''} ${it.externalCode || ''}`
        .toLowerCase().includes(keyword));
    }
    items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const limit = Number(filter.limit);
    if (Number.isFinite(limit) && limit > 0) items = items.slice(0, limit);
    return items;
  }

  function get(idOrCode) {
    return findItem(readState(), idOrCode);
  }

  function create(input = {}) {
    const state = readState();
    const title = cleanText(input.title, 300);
    if (!title) throw new Error('缺少需求标题 title');
    const now = nowIso();
    const type = normalizeType(input.type);
    const criteria = cleanList(input.acceptanceCriteria ?? input.criteria);
    const item = {
      id: nextId(state),
      type,
      title,
      description: cleanText(input.description, 5000),
      project: cleanText(input.project, 120),
      owner: cleanText(input.owner, 120),
      priority: normalizePriority(input.priority),
      status: normalizeStatus(input.status, criteria.length ? 'ready' : 'draft'),
      acceptanceCriteria: criteria,
      source: {
        channel: cleanText(input.channel || input.source?.channel, 60),
        chatId: cleanText(input.chatId || input.source?.chatId, 120),
        chatName: cleanText(input.chatName || input.source?.chatName, 160),
        senderId: cleanText(input.senderId || input.source?.senderId, 120),
        senderName: cleanText(input.senderName || input.source?.senderName, 120),
        message: cleanText(input.message || input.source?.message, 1000),
      },
      relatedTaskId: cleanText(input.relatedTaskId, 120),
      externalSystem: cleanText(input.externalSystem, 40),
      externalId: cleanText(input.externalId, 120),
      externalCode: cleanText(input.externalCode, 120),
      externalUrl: cleanText(input.externalUrl, 500),
      revision: 1,
      history: [{ at: now, action: 'created', note: cleanText(input.note, 500) }],
      createdAt: now,
      updatedAt: now,
    };
    state.items.push(item);
    saveState(state);
    return item;
  }

  function update(idOrCode, patch = {}) {
    const state = readState();
    const item = findItem(state, idOrCode);
    if (!item) throw new Error(`未找到需求: ${idOrCode}`);
    let changed = false;
    let substantive = false;

    const setField = (field, value, max) => {
      const next = cleanText(value, max);
      if (next !== String(item[field] || '')) {
        item[field] = next;
        changed = true;
        substantive = true;
      }
    };

    if (patch.title !== undefined) setField('title', patch.title, 300);
    if (patch.description !== undefined) setField('description', patch.description, 5000);
    if (patch.project !== undefined) setField('project', patch.project, 120);
    if (patch.owner !== undefined) setField('owner', patch.owner, 120);
    if (patch.type !== undefined) {
      const next = normalizeType(patch.type);
      if (next !== item.type) { item.type = next; changed = true; substantive = true; }
    }
    if (patch.priority !== undefined) {
      const next = normalizePriority(patch.priority);
      if (next !== item.priority) { item.priority = next; changed = true; substantive = true; }
    }
    if (patch.status !== undefined) {
      const next = normalizeStatus(patch.status, item.status);
      if (next !== item.status) { item.status = next; changed = true; }
    }

    const existingCriteria = Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [];
    let nextCriteria = existingCriteria;
    if (patch.acceptanceCriteria !== undefined) {
      nextCriteria = cleanList(patch.acceptanceCriteria);
    }
    if (patch.setCriteria !== undefined) {
      nextCriteria = cleanList(patch.setCriteria);
    }
    const addCriteria = cleanList(patch.addCriteria ?? patch.criteria);
    if (addCriteria.length) {
      const seen = new Set(nextCriteria.map((c) => c.toLowerCase()));
      nextCriteria = nextCriteria.slice();
      for (const c of addCriteria) {
        if (!seen.has(c.toLowerCase())) { nextCriteria.push(c); seen.add(c.toLowerCase()); }
      }
    }
    const removeCriteria = cleanList(patch.removeCriteria);
    if (removeCriteria.length) {
      const drop = new Set(removeCriteria.map((c) => c.toLowerCase()));
      nextCriteria = nextCriteria.filter((c) => !drop.has(c.toLowerCase()));
    }
    if (JSON.stringify(nextCriteria) !== JSON.stringify(existingCriteria)) {
      item.acceptanceCriteria = nextCriteria;
      changed = true;
      substantive = true;
    }

    for (const [field, max] of [['relatedTaskId', 120], ['externalSystem', 40], ['externalId', 120], ['externalCode', 120], ['externalUrl', 500]]) {
      if (patch[field] !== undefined) setField(field, patch[field], max);
    }

    const note = cleanText(patch.note, 500);
    if (changed) {
      if (substantive) item.revision = Number(item.revision || 1) + 1;
      item.updatedAt = nowIso();
      if (!Array.isArray(item.history)) item.history = [];
      item.history.push({ at: item.updatedAt, action: cleanText(patch.action, 40) || 'updated', note });
      if (item.history.length > 100) item.history = item.history.slice(-100);
      saveState(state);
    }
    return item;
  }

  function close(idOrCode, reason = '') {
    return update(idOrCode, { status: 'closed', note: reason, action: 'closed' });
  }

  function markDispatched(idOrCode, info = {}) {
    return update(idOrCode, {
      status: 'dispatched',
      externalSystem: info.externalSystem || info.system || 'adev',
      externalId: info.externalId || '',
      externalCode: info.externalCode || info.code || '',
      externalUrl: info.externalUrl || '',
      note: info.note || `已派发到 ${info.externalSystem || info.system || 'adev'}`,
      action: 'dispatched',
    });
  }

  function summarize(item) {
    if (!item) return '';
    const criteria = (item.acceptanceCriteria || []).map((c, i) => `${i + 1}. ${c}`).join('\n');
    const lines = [
      `[${item.id}] ${item.title}`,
      `类型: ${item.type} | 状态: ${item.status} | 项目: ${item.project || '-'} | 优先级: ${item.priority} | 版本: r${item.revision || 1}`,
    ];
    if (item.description) lines.push(`描述: ${item.description}`);
    if (criteria) lines.push(`验收标准:\n${criteria}`);
    if (item.externalId || item.externalCode) {
      lines.push(`外部关联: ${item.externalSystem || 'adev'} ${item.externalCode || ''}${item.externalId ? `(id=${item.externalId})` : ''}`.trim());
    }
    if (item.owner) lines.push(`负责人: ${item.owner}`);
    return lines.join('\n');
  }

  return {
    file,
    STATUSES,
    TYPES,
    PRIORITIES,
    normalizeType,
    normalizePriority,
    normalizeStatus,
    normalizeCriteria: cleanList,
    list,
    get,
    create,
    update,
    close,
    markDispatched,
    findSimilar,
    summarize,
  };
}

module.exports = { createProductStore };
