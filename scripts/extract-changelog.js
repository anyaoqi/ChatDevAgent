#!/usr/bin/env node
// 从 CHANGELOG.md 提取指定版本（例如 v1.1.0 或 1.1.0）的更新说明，
// 供 GitHub Actions Release 流水线自动生成 Release 正文，并可选附加 SHA256SUMS.txt 校验摘要。

const fs = require('node:fs');
const path = require('node:path');

function normalizeVersion(raw) {
  return String(raw || '').trim().replace(/^refs\/tags\//, '').replace(/^v/i, '');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractVersionNotes(markdown, rawVersion) {
  const version = normalizeVersion(rawVersion);
  if (!version) return '';
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const headingRe = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(version)}\\]?(?:\\s+-\\s+[^\\n]*)?\\s*$`,
    'm',
  );
  const match = headingRe.exec(text);
  if (!match) return '';

  const startIdx = match.index + match[0].length;
  const rest = text.slice(startIdx);
  const nextHeadingRe = /^##\s+\S|^\[[^\]]+\]:\s+https?:\/\//m;
  const nextMatch = nextHeadingRe.exec(rest);
  const section = (nextMatch ? rest.slice(0, nextMatch.index) : rest)
    .replace(/\n---\s*$/, '')
    .trim();

  return section;
}

function buildReleaseBody({ version, changelogText, sha256Text = '' }) {
  const ver = normalizeVersion(version);
  const notes = extractVersionNotes(changelogText, ver);
  const blocks = [];

  if (notes) {
    blocks.push(notes);
  } else {
    blocks.push(`ChatBotLink（鹊桥）\`v${ver}\` 正式发布。详情请查看 [CHANGELOG.md](CHANGELOG.md)。`);
  }

  const trimmedSums = String(sha256Text || '').trim();
  if (trimmedSums) {
    blocks.push([
      '### 校验信息 (SHA-256)',
      '',
      '```text',
      trimmedSums,
      '```',
    ].join('\n'));
  }

  return blocks.join('\n\n') + '\n';
}

function parseArgs(argv) {
  const opts = {
    version: '',
    changelog: path.resolve(__dirname, '..', 'CHANGELOG.md'),
    sha256: '',
    output: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (a === '--changelog' && argv[i + 1]) opts.changelog = path.resolve(argv[++i]);
    else if (a === '--sha256' && argv[i + 1]) opts.sha256 = path.resolve(argv[++i]);
    else if (a === '--output' && argv[i + 1]) opts.output = path.resolve(argv[++i]);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.version) {
    console.error('用法: node scripts/extract-changelog.js --version v1.1.0 [--changelog CHANGELOG.md] [--sha256 path] [--output out.md]');
    process.exit(1);
  }
  const changelogText = fs.existsSync(opts.changelog) ? fs.readFileSync(opts.changelog, 'utf8') : '';
  const sha256Text = opts.sha256 && fs.existsSync(opts.sha256) ? fs.readFileSync(opts.sha256, 'utf8') : '';
  const body = buildReleaseBody({
    version: opts.version,
    changelogText,
    sha256Text,
  });
  if (opts.output) {
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
    fs.writeFileSync(opts.output, body, 'utf8');
    console.log(`[ReleaseNotes] 已提取 v${normalizeVersion(opts.version)} 更新说明至 ${opts.output}`);
  } else {
    process.stdout.write(body);
  }
}

module.exports = {
  normalizeVersion,
  extractVersionNotes,
  buildReleaseBody,
};
