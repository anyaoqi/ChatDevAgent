const fs = require('node:fs');
const path = require('node:path');

function createPromptBuilder(config, groupManager) {
  let cachedInlineRules = null;

  function loadInlineRules() {
    if (cachedInlineRules !== null) return cachedInlineRules;
    try {
      const rulesPath = config.inlineRulesFile || config.oaSkillFile;
      if (!rulesPath) {
        cachedInlineRules = '';
        return cachedInlineRules;
      }
      const raw = fs.readFileSync(rulesPath, 'utf8').replace(/\r\n/g, '\n');
      cachedInlineRules = raw.replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
    } catch {
      cachedInlineRules = '';
    }
    return cachedInlineRules;
  }

  function buildPrompt({
    channel = config.defaultChannel || 'weaver-oa',
    channelName = 'OA',
    chatType = 'group',
    question,
    chatId,
    senderId,
    senderName = '',
    history = [],
    images = [],
    files = [],
    ref = null,
    delegate = null,
  }) {
    const ctx = groupManager.resolveGroupContext(chatId, channel);
    const groupLabel = ctx?.groupName ? `${ctx.groupName} (${chatId || '未知'})` : (chatId || '未知');
    const who = senderName ? `${senderName} (${senderId || '未知'})` : (senderId || '未知');
    // 泛微 OA 保持与既有 skill 触发词 `[OA群消息]` 一致；其他平台自动标明平台名
    const tag = channel === 'weaver-oa'
      ? (chatType === 'private' ? '[OA私聊消息]' : '[OA群消息]')
      : `[${channelName}${chatType === 'private' ? '私聊' : '群'}消息]`;
    const lines = [`${tag} ${chatType === 'private' ? '会话' : '群'}: ${groupLabel} | 发送人: ${who}`];

    if (delegate) {
      const name = String(delegate.name || delegate.uid || '产品人员').trim();
      lines.push('', `[代答场景] 客户 @${name}，${name} 委托本助手代为回复。请以本助手身份先处理，不要冒充${name}本人；需要确认关键业务信息时集中向客户澄清，必要时提示由${name}进一步确认。`);
    }

    if (ctx && ctx.resolvedProjects.length) {
      for (const proj of ctx.resolvedProjects) {
        lines.push(`[所属项目] ${proj.name} (${proj.key})`);
        for (const r of proj.repos) {
          if (r && r.path) lines.push(`- ${r.role || '仓库'}: ${r.path}`);
        }
      }
      if (ctx.note) lines.push(`[群备注] ${ctx.note}`);
    } else if (chatId) {
      console.log(`[群映射] 未配置的会话 ${channel}:${chatId}，可在 core/groups.json 的 groups 中绑定对应项目`);
    }

    if (config.inlineAgentRules) {
      const rules = loadInlineRules();
      if (rules) lines.push('', rules);
    }

    const validCurrentImgs = Array.isArray(images) ? images.filter((i) => i && i.localPath) : [];
    const validCurrentFiles = Array.isArray(files) ? files.filter((f) => f && f.localPath) : [];
    const historyImgs = [];
    const historyFiles = [];

    if (Array.isArray(history) && history.length) {
      lines.push('', '[最近群聊]');
      for (const h of history) {
        const imgTags = (h.images || []).map((im) => {
          historyImgs.push(im);
          return `[图片: ${im.localPath}]`;
        }).join(' ');
        const fileTags = (h.files || []).map((fl) => {
          historyFiles.push(fl);
          return `[文件: ${fl.name || path.basename(fl.localPath)} -> ${fl.localPath}]`;
        }).join(' ');
        const bodyPart = [h.text, imgTags, fileTags].filter(Boolean).join(' ');
        lines.push(`${h.time} ${h.who}：${bodyPart}`);
      }
    }

    if (validCurrentImgs.length || historyImgs.length) {
      lines.push('', '[附带图片]');
      for (const im of validCurrentImgs) {
        lines.push(`- ${im.localPath}${im.name ? ` (${im.name})` : ''}`);
      }
      for (const im of historyImgs) {
        lines.push(`- [历史] ${im.localPath}${im.name ? ` (${im.name})` : ''}`);
      }
    }

    if (validCurrentFiles.length || historyFiles.length) {
      lines.push('', '[附带文件]');
      for (const fl of validCurrentFiles) {
        lines.push(`- ${fl.localPath}${fl.name ? ` (${fl.name})` : ''}`);
      }
      for (const fl of historyFiles) {
        lines.push(`- [历史] ${fl.localPath}${fl.name ? ` (${fl.name})` : ''}`);
      }
    }

    if (ref && ref.content) {
      lines.push('', '[引用消息]', `${ref.fromName ? ref.fromName + '：' : ''}${ref.content}`);
    }

    lines.push('', '[消息内容]', question || (ref?.content ? '请处理或回答上面引用的消息。' : (validCurrentFiles.length ? '请查看附带的文件并回复。' : '请查看附带图片并回复。')));
    return lines.join('\n');
  }

  return { buildPrompt };
}

module.exports = { createPromptBuilder };
