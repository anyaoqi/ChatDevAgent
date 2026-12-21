const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { requireCore, requireAi } = require('./runtime-paths');
const { loadEffectiveEnvMap, readConfiguration } = requireCore('src/configuration');
const { spawnCapture } = requireCore('src/utils');
const { resolveCoreNodeRuntime } = require('./node-runtime');
const miraRunner = requireAi('runners/mira');
const openbotRunner = requireAi('runners/openbot');

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: opts.timeoutMs || 6000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        cwd: opts.cwd,
        env: opts.env,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : null,
        });
      },
    );
  });
}

function isPrivateLanIpv4(ip) {
  return (
    /^10\./.test(ip)
    || /^192\.168\./.test(ip)
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

/**
 * 自动枚举本机可用 IPv4 网卡地址（优先局域网 IP，供 OA 回调地址下拉点选）
 */
function listNetworkInterfaces() {
  const raw = os.networkInterfaces();
  const items = [];
  const seen = new Set();

  for (const [ifaceName, addrs] of Object.entries(raw || {})) {
    for (const addr of addrs || []) {
      if (!addr || addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // 跳过无效链路本地地址
      if (seen.has(addr.address)) continue;
      seen.add(addr.address);
      const isLan = isPrivateLanIpv4(addr.address);
      const isVirtual = /vEthernet|WSL|Docker|VMware|VirtualBox|Hyper-V|Loopback/i.test(ifaceName);
      items.push({
        name: ifaceName,
        address: addr.address,
        isLan,
        isVirtual,
        priority: (isLan ? 10 : 5) - (isVirtual ? 4 : 0),
        label: `${addr.address}（${ifaceName}${isVirtual ? ' · 虚拟网卡' : (isLan ? ' · 局域网推荐' : '')}）`,
      });
    }
  }

  items.sort((a, b) => (b.priority - a.priority) || a.address.localeCompare(b.address));
  items.push({
    name: 'Loopback',
    address: '127.0.0.1',
    isLan: false,
    isVirtual: false,
    priority: 0,
    label: '127.0.0.1（仅本机回环调试）',
  });
  return items;
}

function parseTailscaleFunnelStatus(stdout, configuredPort = 17173) {
  const text = String(stdout || '');
  if (!text.trim()) return [];
  const out = [];
  const seen = new Set();
  let currentHostUrl = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const hostMatch = /^(https?:\/\/[^\s()]+)\s+\(Funnel on\)/i.exec(line);
    if (hostMatch) {
      currentHostUrl = hostMatch[1].replace(/\/+$/, '');
      continue;
    }
    if (currentHostUrl) {
      const proxyMatch = /^\|\-\-\s+(\S+)\s+proxy\s+https?:\/\/[^:\s/]+:(\d+)/i.exec(line);
      if (proxyMatch) {
        const rawMount = proxyMatch[1].trim();
        const mountPath = rawMount === '/' ? '' : rawMount.replace(/\/+$/, '');
        const targetPort = Number(proxyMatch[2]);
        const url = `${currentHostUrl}${mountPath}`;
        if (seen.has(url)) continue;
        seen.add(url);
        const matchesPort = Number(configuredPort) > 0 ? targetPort === Number(configuredPort) : true;
        out.push({
          provider: 'Tailscale Funnel',
          url,
          targetPort: Number.isFinite(targetPort) ? targetPort : null,
          matchesPort,
          label: `${url}（Tailscale Funnel → :${targetPort}${matchesPort ? ' · 匹配当前端口' : ''}）`,
        });
      } else if (/^https?:\/\//i.test(line)) {
        currentHostUrl = '';
      }
    }
  }

  out.sort((a, b) => Number(b.matchesPort) - Number(a.matchesPort));
  return out;
}

async function discoverPublicTunnels(configuredPort = 17173) {
  const res = await execFileAsync('tailscale', ['funnel', 'status'], { timeoutMs: 2500 });
  if (!res.ok || !res.stdout.trim()) return [];
  return parseTailscaleFunnelStatus(res.stdout, configuredPort);
}

function parseCliJsonPayload(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch { /* 继续跳过 CLI 前置提示行（如 [mirasim] ...） */ }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmedLine = lines[i].trimStart();
    if (!trimmedLine.startsWith('{') && !trimmedLine.startsWith('[')) continue;
    const tail = lines.slice(i).join('\n').trim();
    const closeChar = trimmedLine.startsWith('[') ? ']' : '}';
    const end = tail.lastIndexOf(closeChar);
    if (end < 0) continue;
    try {
      return JSON.parse(tail.slice(0, end + 1));
    } catch { /* 继续尝试下一行 */ }
  }
  return null;
}

function parseMiraAssistantName(room, botId) {
  const title = String(room?.title || '').replace(/\s*\(DM\)\s*$/i, '').trim();
  const lastBy = String(room?.last?.by || '').trim();
  const lastName = String(room?.last?.name || '').trim();
  if (lastName && lastName !== 'host' && lastName !== 'system' && (!lastBy || lastBy.startsWith('ai-'))) {
    return lastName;
  }
  if (title.includes('↔')) {
    const parts = title.split('↔').map((s) => s.trim()).filter(Boolean);
    const nonUser = parts.find((p) => /助手|Bot|Agent|Mira|AI/i.test(p)) || parts[parts.length - 1];
    if (nonUser) return nonUser;
  }
  if (title) return title;
  return botId;
}

function buildBoundMap(connections = []) {
  const map = new Map();
  for (const c of connections) {
    const tool = c?.localTarget?.tool;
    const botId = c?.localTarget?.botId;
    if (!tool || !botId) continue;
    const key = `${tool}:${botId}`;
    const list = map.get(key) || [];
    list.push({ id: c.id, name: c.name, enabled: c.enabled });
    map.set(key, list);
  }
  return map;
}

async function discoverMira(cfgEnv = {}, connections = []) {
  const miraCfg = {
    miraCliPath: cfgEnv.MIRA_CLI_PATH || '',
    miraPort: cfgEnv.MIRA_PORT || '',
  };
  const cliPath = typeof miraRunner.resolveMiraCli === 'function' ? miraRunner.resolveMiraCli(miraCfg) : '';
  const port = typeof miraRunner.resolveMiraPort === 'function' ? miraRunner.resolveMiraPort(miraCfg) : '4970';
  const miraHome = path.join(os.homedir(), '.mirasim');
  const runDir = path.join(miraHome, 'run');
  let running = false;
  try {
    running = fs.readdirSync(runDir).some((n) => /^local-\d+\.token$/.test(n));
  } catch {
    running = false;
  }

  const boundMap = buildBoundMap(connections);
  const botById = new Map();

  if (cliPath) {
    const res = await spawnCapture(cliPath, ['chat', 'rooms', '--json'], {
      timeoutMs: 5000,
      label: 'mirasim-chat-rooms',
      stopOnStdout: (out) => Array.isArray(parseCliJsonPayload(out)),
      stopGraceMs: 250,
    });
    if (res.stdout && res.stdout.trim()) {
      const rooms = parseCliJsonPayload(res.stdout);
      if (Array.isArray(rooms)) {
        for (const room of rooms) {
          if (!room || room.kind !== 'dm') continue;
          const members = Array.isArray(room.members) ? room.members : [];
          const aiMember = members.find((m) => String(m).startsWith('ai-'));
          if (!aiMember) continue;
          const peerMember = members.find((m) => m !== aiMember) || '';
          const botId = String(aiMember).replace(/^ai-/, '');
          const priority = peerMember.startsWith('usr_') ? 2 : (peerMember === 'local-admin' ? 1 : 0);
          const prev = botById.get(botId);
          if (prev && prev.priority > priority) continue;
          botById.set(botId, {
            id: botId,
            assistantUid: aiMember,
            name: parseMiraAssistantName(room, botId),
            roomId: room.id || '',
            peerUid: peerMember,
            lastTs: room.lastTs || null,
            priority,
            boundTo: boundMap.get(`mira:${botId}`) || [],
          });
        }
      }
    }
  }

  // 目录扫描兜底（CLI 超时或无输出时仍能列出本地已建助手）
  if (botById.size === 0) {
    const roomsDir = path.join(miraHome, 'chat', 'rooms');
    try {
      for (const dirName of fs.readdirSync(roomsDir)) {
        const m = /^dm-(ai-[^+]+)\+(.+)$/.exec(dirName);
        if (!m) continue;
        const aiMember = m[1];
        const peerMember = m[2];
        const botId = aiMember.replace(/^ai-/, '');
        const priority = peerMember.startsWith('usr_') ? 2 : (peerMember === 'local-admin' ? 1 : 0);
        const prev = botById.get(botId);
        if (prev && prev.priority > priority) continue;
        botById.set(botId, {
          id: botId,
          assistantUid: aiMember,
          name: botId,
          roomId: dirName,
          peerUid: peerMember,
          lastTs: null,
          priority,
          boundTo: boundMap.get(`mira:${botId}`) || [],
        });
      }
    } catch {
      // 未安装或无房间
    }
  }

  if (cliPath) {
    const list = await spawnCapture(cliPath, ['chat', 'assistants', 'list', '--json'], {
      timeoutMs: 5000,
      label: 'mirasim-chat-assistants',
      stopOnStdout: (out) => {
        const p = parseCliJsonPayload(out);
        return Array.isArray(p) || Array.isArray(p?.assistants);
      },
      stopGraceMs: 250,
    });
    if (list.stdout && list.stdout.trim()) {
      const parsed = parseCliJsonPayload(list.stdout);
      const assistants = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.assistants) ? parsed.assistants : []);
      for (const item of assistants) {
        if (!item?.id) continue;
        const id = String(item.id);
        const bot = botById.get(id) || {
          id,
          name: item.name || id,
          assistantUid: item.uid || `ai-${id}`,
          boundTo: boundMap.get(`mira:${id}`) || [],
        };
        if (typeof item.name === 'string' && item.name.trim()) {
          bot.name = item.name.trim();
        }
        if (item.uid && !bot.assistantUid) bot.assistantUid = String(item.uid);
        if (typeof item.job === 'string') bot.description = item.job.trim();
        botById.set(id, bot);
      }
    }
  }
  const bots = [...botById.values()]
    .sort((a, b) => String(b.lastTs || '').localeCompare(String(a.lastTs || '')) || a.id.localeCompare(b.id))
    .map(({ priority: _p, ...rest }) => rest);

  return {
    id: 'mira',
    name: 'Mira',
    installed: Boolean(cliPath),
    running,
    cliPath,
    port,
    statusText: !cliPath
      ? '未检测到本机 Mira CLI'
      : (running
        ? `已就绪（发现 ${bots.length} 个助手）`
        : `已检测到 CLI（发现 ${bots.length} 个助手，桌面端未运行）`),
    bots,
  };
}

async function discoverOpenBot(cfgEnv = {}, connections = []) {
  const obCfg = { openbotCliPath: cfgEnv.OPENBOT_CLI_PATH || '' };
  const cliPath = typeof openbotRunner.resolveOpenbotCli === 'function' ? openbotRunner.resolveOpenbotCli(obCfg) : '';
  const boundMap = buildBoundMap(connections);

  if (!cliPath) {
    return {
      id: 'openbot',
      name: 'OpenBot',
      installed: false,
      running: false,
      cliPath: '',
      statusText: '未检测到 OpenBot（如需使用请安装 OpenBot 并开启 Local scripts）',
      bots: [],
    };
  }

  const nodeRt = resolveCoreNodeRuntime();
  const env = { ...process.env, ...(nodeRt.envOverlay || {}) };
  const res = await execFileAsync(nodeRt.execPath, [cliPath, 'list', '--json'], { timeoutMs: 5000, env });

  const parsed = parseCliJsonPayload(res.stdout) || parseCliJsonPayload(res.stderr);

  const bots = [];
  let running = false;
  let statusText = '';

  const rawList = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.agents) ? parsed.agents : (Array.isArray(parsed?.items) ? parsed.items : null));

  if (rawList) {
    running = true;
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || item.agentId || item.name || '').trim();
      const name = String(item.name || item.title || id).trim();
      if (!id) continue;
      bots.push({
        id,
        name,
        description: String(item.description || '').trim(),
        boundTo: boundMap.get(`openbot:${id}`) || boundMap.get(`openbot:${name}`) || [],
      });
    }
    statusText = `已就绪（发现 ${bots.length} 个 Bot）`;
  } else {
    const errMsg = String(parsed?.error || res.error || '').trim();
    if (parsed?.exitCode === 5 || /not running|Local scripts/i.test(errMsg)) {
      statusText = '已安装 CLI，但 OpenBot 未运行或未开启 Local scripts';
    } else {
      statusText = errMsg || '无法读取 OpenBot Bot 列表，可手动填写 Bot 名称';
    }
  }

  return {
    id: 'openbot',
    name: 'OpenBot',
    installed: true,
    running,
    cliPath,
    statusText,
    bots,
  };
}

function readRawEnvMap(homeDir) {
  return loadEffectiveEnvMap(homeDir).env;
}

async function discoverAllTools(homeDir) {
  const config = readConfiguration(homeDir, { includePreviews: false });
  const rawEnv = readRawEnvMap(homeDir);
  const [mira, openbot, publicTunnels] = await Promise.all([
    discoverMira(rawEnv, config.connections),
    discoverOpenBot(rawEnv, config.connections),
    discoverPublicTunnels(config.system.port),
  ]);
  const networkInterfaces = listNetworkInterfaces();
  return {
    discoveredAt: Date.now(),
    networkInterfaces,
    publicTunnels,
    tools: { mira, openbot },
  };
}

/**
 * 选择本地目录后自动探测 Git 仓库名与现存分支（供群与项目一键选择，避免手敲分支名）
 */
async function inspectGitRepo(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean || !fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) {
    return { ok: false, error: '目录不存在' };
  }
  const abs = path.resolve(clean);
  const top = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: abs, timeoutMs: 4000 });
  if (!top.ok || !top.stdout.trim()) {
    return {
      ok: true,
      isGitRepo: false,
      path: abs,
      repoName: path.basename(abs),
      currentBranch: '',
      branches: ['master', 'main', 'test', 'dev'],
      suggestedBaseBranch: 'master',
      suggestedTestBranches: ['test', 'dev'],
    };
  }
  const rootPath = path.resolve(top.stdout.trim());
  const cur = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootPath, timeoutMs: 4000 });
  const br = await execFileAsync('git', ['branch', '-a', '--format=%(refname:short)'], { cwd: rootPath, timeoutMs: 4000 });

  const branchSet = new Set();
  for (const line of (br.stdout || '').split(/\r?\n/)) {
    const cleanBr = line.trim().replace(/^origin\//, '');
    if (!cleanBr || cleanBr === 'HEAD' || cleanBr.includes('->')) continue;
    branchSet.add(cleanBr);
  }
  const branches = [...branchSet];
  const suggestedBaseBranch = branches.includes('master')
    ? 'master'
    : (branches.includes('main') ? 'main' : (cur.stdout.trim() || branches[0] || 'master'));
  const suggestedTestBranches = ['test', 'dev', 'uat', 'staging'].filter((b) => branchSet.has(b));

  return {
    ok: true,
    isGitRepo: true,
    path: rootPath,
    repoName: path.basename(rootPath),
    currentBranch: cur.ok ? cur.stdout.trim() : '',
    branches: branches.length ? branches : ['master', 'main', 'test', 'dev'],
    suggestedBaseBranch,
    suggestedTestBranches: suggestedTestBranches.length ? suggestedTestBranches : ['test', 'dev'],
  };
}

function validateHttpBaseUrl(rawUrl, fieldName) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: `${fieldName} 仅支持 http 或 https 协议` };
    }
    if (u.username || u.password) {
      return { ok: false, error: `${fieldName} 不允许内嵌用户名或密码` };
    }
    return { ok: true, url: u };
  } catch {
    return { ok: false, error: `${fieldName} 不是合法的 URL` };
  }
}

/**
 * 独立检验泛微 OA OAuth2 鉴权连通性（纯只读，绝不发送任何群消息；支持复用已存密钥或表单临时覆写）
 */
async function testOaCredentials(homeDir, overrides = {}) {
  const rawEnv = readRawEnvMap(homeDir);
  const authBase = String(overrides.authBase ?? rawEnv.OA_AUTH_BASE ?? '').trim().replace(/\/+$/, '');
  const apiBase = String(overrides.apiBase ?? rawEnv.OA_API_BASE ?? '').trim().replace(/\/+$/, '');
  const corpid = String(overrides.corpid ?? rawEnv.OA_CORPID ?? '').trim();

  const authUrlChk = authBase ? validateHttpBaseUrl(authBase, 'OA_AUTH_BASE') : null;
  const apiUrlChk = apiBase ? validateHttpBaseUrl(apiBase, 'OA_API_BASE') : null;
  if (authUrlChk && !authUrlChk.ok) {
    return { ok: false, code: 'INVALID_URL', error: authUrlChk.error };
  }
  if (apiUrlChk && !apiUrlChk.ok) {
    return { ok: false, code: 'INVALID_URL', error: apiUrlChk.error };
  }

  let customAuthHost = false;
  if (overrides.authBase !== undefined && String(overrides.authBase).trim() !== '' && authUrlChk?.ok) {
    const storedAuthRaw = String(rawEnv.OA_AUTH_BASE || '').trim();
    const storedChk = storedAuthRaw ? validateHttpBaseUrl(storedAuthRaw, 'OA_AUTH_BASE') : null;
    if (!storedChk?.ok || authUrlChk.url.origin !== storedChk.url.origin) {
      customAuthHost = true;
    }
  }

  if (customAuthHost && (!String(overrides.appKey || '').trim() || !String(overrides.appSecret || '').trim())) {
    return {
      ok: false,
      code: 'CREDENTIALS_REQUIRED_FOR_CUSTOM_HOST',
      error: '修改认证服务地址时，请一并填写对应的 AppKey 与 AppSecret 再测试',
    };
  }

  const appKey = customAuthHost
    ? String(overrides.appKey || '').trim()
    : String(overrides.appKey ?? rawEnv.OA_APP_KEY ?? '').trim();
  const appSecret = customAuthHost
    ? String(overrides.appSecret || '').trim()
    : String(overrides.appSecret ?? rawEnv.OA_APP_SECRET ?? '').trim();

  const missing = [
    ['OA_AUTH_BASE', authBase],
    ['OA_API_BASE', apiBase],
    ['OA_CORPID', corpid],
    ['OA_APP_KEY', appKey],
    ['OA_APP_SECRET', appSecret],
  ].filter(([, v]) => !v).map(([k]) => k);

  if (missing.length) {
    return {
      ok: false,
      code: 'MISSING_FIELDS',
      error: `缺少泛微 OA 应用必填配置：${missing.join(', ')}`,
      missing,
    };
  }

  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 7000);
  try {
    const r1 = await fetch(`${authBase}/papi/openapi/oauth2/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ corpid, response_type: 'code', state: 'desktop_verify' }),
      signal: ac.signal,
    });
    const d1 = await r1.json().catch(() => ({}));
    if (!d1.code) {
      return {
        ok: false,
        code: 'AUTH_AUTHORIZE_FAILED',
        elapsedMs: Date.now() - started,
        error: `OA authorize 鉴权失败（HTTP ${r1.status}）：${d1.msg || d1.errmsg || JSON.stringify(d1).slice(0, 160)}`,
      };
    }

    const r2 = await fetch(`${authBase}/papi/openapi/oauth2/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        app_key: appKey,
        app_secret: appSecret,
        grant_type: 'authorization_code',
        code: d1.code,
      }),
      signal: ac.signal,
    });
    const d2 = await r2.json().catch(() => ({}));
    if (!d2.accessToken) {
      return {
        ok: false,
        code: 'AUTH_TOKEN_FAILED',
        elapsedMs: Date.now() - started,
        error: `OA access_token 获取失败（HTTP ${r2.status}）：${d2.msg || d2.errmsg || JSON.stringify(d2).slice(0, 160)}`,
      };
    }

    return {
      ok: true,
      elapsedMs: Date.now() - started,
      authBase,
      apiBase,
      corpid,
      expiresIn: Number(d2.expires_in || 7200),
      tokenTail: String(d2.accessToken).slice(-4),
    };
  } catch (e) {
    return {
      ok: false,
      code: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      elapsedMs: Date.now() - started,
      error: e.name === 'AbortError' ? '连接 OA 鉴权地址超时（7 秒），请检查内网或地址拼写' : `无法访问 OA 鉴权服务：${e.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 敏捷系统（adev）只读连通性检测（不暴露 API Key 明文）
 */
async function testAdevConnectivity(homeDir) {
  const rawEnv = readRawEnvMap(homeDir);
  let fileCfg = {};
  for (const cfgPath of [path.join(os.homedir(), '.agiledev-cli.json'), path.join(process.cwd(), 'adev.config.json')]) {
    try {
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileCfg = parsed;
          break;
        }
      }
    } catch { /* 忽略损坏文件 */ }
  }

  const baseURL = (
    String(rawEnv.ADEV_BASE_URL || process.env.ADEV_BASE_URL || fileCfg.baseURL || 'https://scrum.chitem.com')
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/api\/v1$/i, '')
  ) || 'https://scrum.chitem.com';
  const token = String(rawEnv.ADEV_TOKEN || process.env.ADEV_TOKEN || fileCfg.token || '').trim();

  const ver = process.platform === 'win32'
    ? await execFileAsync('cmd.exe', ['/c', 'adev', '--version'], { timeoutMs: 4000 })
    : await execFileAsync('adev', ['--version'], { timeoutMs: 4000 });
  const cliInstalled = ver.ok && Boolean((ver.stdout || ver.stderr).trim());
  const cliVersion = cliInstalled ? (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] : '';

  if (!token) {
    return {
      ok: false,
      cliInstalled,
      cliVersion,
      baseURL,
      hasToken: false,
      error: '未检测到敏捷系统登录凭证（请运行 adev login 或 adev config set-token <token>，或配置 ADEV_TOKEN）',
    };
  }

  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const requestMe = (endpoint) => fetch(`${baseURL}/api/v1${endpoint}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    let res = await requestMe('/auth/me');
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => null);
      res = await requestMe('/users/me');
    }
    const payload = await res.json().catch(() => null);
    if (!res.ok || (payload && payload.code !== undefined && payload.code !== 200)) {
      const errorMsg = res.status === 401
        ? '敏捷系统鉴权未通过（HTTP 401）：登录已过期或 API Key 无效，请重新执行 adev login 或更新 ADEV_TOKEN'
        : `敏捷系统鉴权未通过（HTTP ${res.status}）：${payload?.message || res.statusText || '请检查配置与网络'}`;
      return {
        ok: false,
        cliInstalled,
        cliVersion,
        baseURL,
        hasToken: true,
        elapsedMs: Date.now() - started,
        error: errorMsg,
      };
    }
    const userObj = payload?.data || payload || {};
    return {
      ok: true,
      cliInstalled,
      cliVersion,
      baseURL,
      hasToken: true,
      elapsedMs: Date.now() - started,
      userName: String(userObj.nickname || userObj.real_name || userObj.name || userObj.realName || userObj.username || '已认证用户'),
      userId: userObj.id !== undefined && userObj.id !== null ? String(userObj.id) : '',
    };
  } catch (e) {
    return {
      ok: false,
      cliInstalled,
      cliVersion,
      baseURL,
      hasToken: true,
      elapsedMs: Date.now() - started,
      error: e.name === 'AbortError' ? '连接敏捷系统超时（6 秒）' : `连接敏捷系统失败：${e.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  listNetworkInterfaces,
  parseTailscaleFunnelStatus,
  parseCliJsonPayload,
  parseMiraAssistantName,
  discoverPublicTunnels,
  discoverMira,
  discoverOpenBot,
  discoverAllTools,
  inspectGitRepo,
  testOaCredentials,
  testAdevConnectivity,
};
