const http = require('node:http');
const net = require('node:net');
const { execFile } = require('node:child_process');

function checkPortAvailability(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    const listenHost = !host || host === '0.0.0.0' || host === '::' ? '0.0.0.0' : host;
    server.once('error', (err) => {
      resolve({
        available: false,
        code: err.code || 'PORT_ERROR',
        message: err.message,
      });
    });
    server.once('listening', () => {
      server.close(() => {
        resolve({ available: true, code: null, message: null });
      });
    });
    try {
      server.listen({ port: Number(port), host: listenHost, exclusive: true });
    } catch (e) {
      resolve({ available: false, code: e.code || 'PORT_ERROR', message: e.message });
    }
  });
}

function execFileCapture(file, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : null,
      });
    });
  });
}

function probeLocalHealth(port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: '/local/health',
      method: 'GET',
      agent: false,
      headers: { Connection: 'close' },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (data && data.ok === true && Array.isArray(data.channels)) {
            return finish({
              isChatDevAgent: true,
              pid: data.pid || null,
              homeDir: data.homeDir || '',
              managed: Boolean(data.managed),
              backend: data.backend || '',
              channels: data.channels || [],
            });
          }
        } catch { /* 非 JSON 响应 */ }
        finish(null);
      });
      res.on('error', () => finish(null));
    });
    req.setTimeout(800, () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

/**
 * 只读探测端口占用信息（绝不终止或干扰占用进程）
 */
async function inspectPortOwner(port) {
  const numPort = Number(port);
  const info = {
    port: numPort,
    pid: null,
    processName: '',
    commandLine: '',
    isChatDevAgent: false,
    health: null,
  };

  if (process.platform === 'win32') {
    const psScript = [
      `$conn = Get-NetTCPConnection -LocalPort ${numPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
      'if (-not $conn) { Write-Output "{}"; exit 0 }',
      '$p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess) -ErrorAction SilentlyContinue',
      '$obj = [PSCustomObject]@{',
      '  pid = [int]$conn.OwningProcess',
      '  processName = if ($p) { [string]$p.Name } else { "" }',
      '  commandLine = if ($p) { [string]$p.CommandLine } else { "" }',
      '}',
      '$obj | ConvertTo-Json -Compress',
    ].join('; ');

    const res = await execFileCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 4500);
    if (res.ok && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed && parsed.pid) {
          info.pid = Number(parsed.pid);
          info.processName = String(parsed.processName || '');
          info.commandLine = String(parsed.commandLine || '');
        }
      } catch {
        // 忽略解析异常，继续健康探针
      }
    }
  }

  const health = await probeLocalHealth(numPort);
  if (health) {
    info.health = health;
    info.isChatDevAgent = true;
    if (!info.pid && health.pid) info.pid = Number(health.pid);
  } else if (/core[\\/]index\.js/i.test(info.commandLine)) {
    info.isChatDevAgent = true;
  }

  return info;
}

module.exports = {
  checkPortAvailability,
  inspectPortOwner,
  probeLocalHealth,
};
