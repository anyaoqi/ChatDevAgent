const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractVersionNotes, buildReleaseBody } = require('./extract-changelog');

test('extract-changelog: 正确提取真实 CHANGELOG.md 中的 1.1.0 与 1.0.0 章节', () => {
  const changelogPath = path.resolve(__dirname, '..', 'CHANGELOG.md');
  const content = fs.readFileSync(changelogPath, 'utf8');

  const notes110 = extractVersionNotes(content, 'v1.1.0');
  assert.match(notes110, /### 新增 \(Added\)/);
  assert.match(notes110, /自动更新/);
  assert.doesNotMatch(notes110, /## \[1\.0\.0\]/);

  const notes100 = extractVersionNotes(content, '1.0.0');
  assert.match(notes100, /三层插件化架构/);
  assert.doesNotMatch(notes100, /\[Unreleased\]:/);
});

test('extract-changelog: buildReleaseBody 附加 SHA-256 校验区块并在缺失版本时优雅回退', () => {
  const body = buildReleaseBody({
    version: 'v9.9.9',
    changelogText: '# Changelog\n',
    sha256Text: 'abc123  ChatBotLink-Setup-9.9.9-x64.exe\n',
  });
  assert.match(body, /v9\.9\.9/);
  assert.match(body, /### 校验信息 \(SHA-256\)/);
  assert.match(body, /ChatBotLink-Setup-9\.9\.9-x64\.exe/);
});
