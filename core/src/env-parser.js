function parseEnvContent(raw) {
  const result = {};
  const text = String(raw || '').replace(/^\uFEFF/, '');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\([nrt"\\])/g, (_, ch) => {
        if (ch === 'n') return '\n';
        if (ch === 'r') return '\r';
        if (ch === 't') return '\t';
        if (ch === '"') return '"';
        if (ch === '\\') return '\\';
        return ch;
      });
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1);
    } else {
      // 去掉未加引号值末尾的行内注释（必须由空白引出，避免误伤 URL 或值中的 #）
      val = val.replace(/\s+#.*$/, '').trim();
    }
    result[key] = val;
  }
  return result;
}

module.exports = { parseEnvContent };
