#!/usr/bin/env node
// 将 agents/ 核心人设、共享红线与 ai-plugin/skills/ 里的标准 Skill 合并为可直接复制到各工具的系统提示词。
// 用法：node agents/build-prompts.js
//
// 产物输出到 agents/dist/：
//   - product-lite.md   : 产品 Agent 精简版（配合已安装 skills/ 的工具使用：Claude Code / Codex / OpenCode / Orca / OpenMausBot）
//   - product-full.md   : 产品 Agent 完整版（内联全部 Skill，适合直接粘贴到不支持 Skill 的工具，如 WorkBuddy 或未挂 Skill 的 Bot）
//   - developer-lite.md : 开发 Agent 精简版
//   - developer-full.md : 开发 Agent 完整版

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(__dirname, 'dist');

function readClean(relPath) {
  const full = path.join(ROOT, relPath);
  const raw = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
  // 去掉 SKILL.md 顶部的 YAML frontmatter
  return raw.replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
}

function build(title, sources) {
  const header = `<!-- 自动生成，请勿直接手工编辑；请修改源文件后运行 node agents/build-prompts.js -->\n<!-- 源文件: ${sources.join(', ')} -->\n`;
  const body = sources.map(readClean).join('\n\n---\n\n');
  return `${header}\n${body}\n`;
}

fs.mkdirSync(DIST, { recursive: true });

const targets = [
  {
    file: 'product-lite.md',
    sources: [
      'agents/product/SOUL.md',
      'agents/shared/redlines.md',
    ],
  },
  {
    file: 'product-full.md',
    sources: [
      'agents/product/SOUL.md',
      'agents/shared/redlines.md',
      'ai-plugin/skills/oa-group-reply/SKILL.md',
      'ai-plugin/skills/project-workspace-map/SKILL.md',
    ],
  },
  {
    file: 'developer-lite.md',
    sources: [
      'agents/developer/SOUL.md',
      'agents/shared/redlines.md',
    ],
  },
  {
    file: 'developer-full.md',
    sources: [
      'agents/developer/SOUL.md',
      'agents/shared/redlines.md',
      'ai-plugin/skills/project-workspace-map/SKILL.md',
    ],
  },
];

for (const t of targets) {
  const out = path.join(DIST, t.file);
  const content = build(t.file, t.sources);
  fs.writeFileSync(out, content, 'utf8');
  console.log(`[生成] agents/dist/${t.file} (${content.length} chars)`);
}
