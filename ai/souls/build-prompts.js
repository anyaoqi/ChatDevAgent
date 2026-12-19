#!/usr/bin/env node
// 将 ai/souls/ 核心人设、共享红线与 ai/plugin/skills/ 里的标准 Skill 合并为可直接复制到各 AI 工具的系统提示词。
// 用法：node ai/souls/build-prompts.js
//
// 产物输出到 ai/souls/dist/：
//   - product-lite.md   : 产品 Agent 精简版（配合已安装 skills/ 的工具使用：Mira / OpenBot / Orca / OpenMausBot / Claude Code / Codex / OpenCode）
//   - product-full.md   : 产品 Agent 完整版（内联全部 Skill，适合直接粘贴到不支持 Skill 的工具）
//   - developer-lite.md : 开发 Agent 精简版
//   - developer-full.md : 开发 Agent 完整版
//   - agile-lite.md     : 敏捷助手精简版
//   - agile-full.md     : 敏捷助手完整版

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
function resolveOutDir(argv = process.argv.slice(2)) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  const eq = argv.find((a) => String(a).startsWith('--out='));
  if (eq) return path.resolve(eq.slice('--out='.length));
  return path.join(__dirname, 'dist');
}
const DIST = resolveOutDir();
const MIRA_JOB_LIMIT = 2000;

function readClean(relPath) {
  const full = path.join(ROOT, relPath);
  const raw = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
  // 去掉 SKILL.md 顶部的 YAML frontmatter
  return raw.replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
}

function build(title, sources) {
  const header = `<!-- 自动生成，请勿直接手工编辑；请修改源文件后运行 node ai/souls/build-prompts.js -->\n<!-- 源文件: ${sources.join(', ')} -->\n`;
  const body = sources.map(readClean).join('\n\n---\n\n');
  return { content: `${header}\n${body}\n`, bodyLength: body.length };
}

fs.mkdirSync(DIST, { recursive: true });

const targets = [
  {
    file: 'product-lite.md',
    checkLimit: true,
    sources: [
      'ai/souls/product/SOUL.md',
      'ai/souls/shared/redlines.md',
    ],
  },
  {
    file: 'product-full.md',
    sources: [
      'ai/souls/product/SOUL.md',
      'ai/souls/shared/redlines.md',
      'ai/plugin/skills/oa-group-reply/SKILL.md',
      'ai/plugin/skills/project-workspace-map/SKILL.md',
      'ai/plugin/skills/product-workflow/SKILL.md',
    ],
  },
  {
    file: 'developer-lite.md',
    checkLimit: true,
    sources: [
      'ai/souls/developer/SOUL.md',
      'ai/souls/shared/redlines.md',
    ],
  },
  {
    file: 'developer-full.md',
    sources: [
      'ai/souls/developer/SOUL.md',
      'ai/souls/shared/redlines.md',
      'ai/plugin/skills/project-workspace-map/SKILL.md',
      'ai/plugin/skills/dy-skill-git/SKILL.md',
    ],
  },
  {
    file: 'agile-lite.md',
    checkLimit: true,
    sources: [
      'ai/souls/agile/SOUL.md',
    ],
  },
  {
    file: 'agile-full.md',
    sources: [
      'ai/souls/agile/SOUL.md',
      'ai/souls/shared/redlines.md',
      'ai/plugin/skills/oa-group-reply/SKILL.md',
    ],
  },
];

for (const t of targets) {
  const out = path.join(DIST, t.file);
  const { content, bodyLength } = build(t.file, t.sources);
  fs.writeFileSync(out, content, 'utf8');
  const warn = (t.checkLimit && bodyLength > MIRA_JOB_LIMIT)
    ? ` [警告: 正文 ${bodyLength} chars 超过 Mira job ${MIRA_JOB_LIMIT} 上限]`
    : '';
  console.log(`[生成] ai/souls/dist/${t.file} (总 ${content.length} / 正文 ${bodyLength} chars)${warn}`);
}
