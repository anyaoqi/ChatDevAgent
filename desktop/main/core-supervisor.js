const fs = require('node:fs');
const EventEmitter = require('node:events');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const {
  isPackagedRuntime,
  resolveRuntimeRoot,
  getCoreEntry,
  requireCore,
} = require('./runtime-paths');
const { readConfiguration } = requireCore('src/configuration');
const { checkPortAvailability, inspectPortOwner } = require('./port-inspector');
const { resolveCoreNodeRuntime } = require('./node-runtime');

const MAX_LOG_LINES = 120;
const BACKOFF_DELAYS_MS = [1500, 4000, 8000];
const DEFAULT_STABILITY_WINDOW_MS = 30000;

function killProcessTree(child) {
  if (!child) return;
  try { if (child.connected) child.disconnect(); } catch { /* 忽略 */ }
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    try {
      spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    } catch { /* 忽略 */ }
  }
  try {
    if (child.exitCode === null) child.kill();
  } catch { /* 忽略 */ }
}

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'ComSpec', 'SystemRoot', 'WINDIR', 'windir',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'NVM_HOME', 'NVM_SYMLINK', 'NODE_EXTRA_CA_CERTS',
  'LANG', 'LC_ALL', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSH_AUTH_SOCK', 'GIT_SSH',
];

function buildSanitizedCoreEnv(envOverlay = {}) {
  const clean = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) clean[key] = process.env[key];
  }
  // 显式置空，避免残留环境变量干扰 --home
  clean.CHATDEV_MANAGED = '1';
  for (const [k, v] of Object.entries(envOverlay || {})) {
    if (v !== undefined && v !== null) clean[k] = String(v);
  }
  return clean;
}

function sanitizeSecretText(text) {
  return String(text || '')
    .replace(/([?&](?:access_token|token|robotToken|robot_token|sign|secret|key|app_secret|client_secret)=)([^&\s"']+)/gi, '$1****')
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s,;"]+)/gi, '$1****')
    .replace(/((?:"?(?:SECRET|TOKEN|PASSWORD|PASSWD|APP_?KEY|APP_?SECRET|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGN_?SECRET|CALLBACK_?SECRET|CLIENT_?SECRET)"?)\s*[=:]\s*"?)([^\s,;&"'}]+)(?="|'|,|;|\s|$|\}|\])/gi, (m, p1, p2) => (
      /:\s*$/.test(p1) && /^(?:true|false|null|-?\d+(?:\.\d+)?)$/i.test(p2) ? m : `${p1}****`
    ));
}

function sanitizeLogLine(line) {
  return sanitizeSecretText(line).slice(0, 400);
}

class CoreSupervisor extends EventEmitter {
  constructor({ homeDir, coreEntry, repoRoot, nodeRuntimeOverride = null, startupTimeoutMs = 15000, stabilityWindowMs = DEFAULT_STABILITY_WINDOW_MS, backoffDelaysMs = BACKOFF_DELAYS_MS, stateEmitThrottleMs = 250 } = {}) {
    super();
    this.homeDir = path.resolve(homeDir);
    this.coreEntry = coreEntry || getCoreEntry();
    this.repoRoot = repoRoot || resolveRuntimeRoot();
    this.nodeRuntimeOverride = nodeRuntimeOverride;
    this.startupTimeoutMs = Math.max(500, Number(startupTimeoutMs) || 15000);
    this.stabilityWindowMs = Math.max(50, Number(stabilityWindowMs) || DEFAULT_STABILITY_WINDOW_MS);
    this.backoffDelaysMs = Array.isArray(backoffDelaysMs) ? backoffDelaysMs : BACKOFF_DELAYS_MS;
    this.stateEmitThrottleMs = Math.max(0, Number(stateEmitThrottleMs ?? 250));

    this.child = null;
    this.childPid = null;
    this.instanceId = null;
    this.status = 'stopped';
    this.pendingRestart = false;
    this.lastError = null;
    this.portOwner = null;
    this.runtimeInfo = null;
    this.snapshot = null;
    this.configReadiness = null;
    this.recentLogs = [];
    this.updatedAt = Date.now();

    this.intentionalStop = false;
    this.backoffAttempt = 0;
    this.backoffTimer = null;
    this.stabilityTimer = null;
    this._stateEmitTimer = null;
    this.startInFlight = null;
    this.stopInFlight = null;
    this.pendingCommands = new Map();
    this.reqSeq = 0;
  }

  _clearStateEmitTimer() {
    if (this._stateEmitTimer) {
      clearTimeout(this._stateEmitTimer);
      this._stateEmitTimer = null;
    }
  }

  _emitState() {
    this._clearStateEmitTimer();
    this.updatedAt = Date.now();
    this.emit('state', this.getState());
  }

  _scheduleEmitState() {
    this.updatedAt = Date.now();
    if (this.stateEmitThrottleMs <= 0) {
      this._emitState();
      return;
    }
    if (this._stateEmitTimer) return;
    this._stateEmitTimer = setTimeout(() => {
      this._stateEmitTimer = null;
      this.emit('state', this.getState());
    }, this.stateEmitThrottleMs);
    this._stateEmitTimer.unref?.();
  }

  _pushLog(stream, chunk) {
    const lines = String(chunk || '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
    if (!lines.length) return;
    const now = new Date().toISOString();
    for (const line of lines) {
      this.recentLogs.push({ at: now, stream, text: sanitizeLogLine(line) });
    }
    if (this.recentLogs.length > MAX_LOG_LINES) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_LOG_LINES);
    }
    this._scheduleEmitState();
  }

  _clearBackoff() {
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  _clearStabilityTimer() {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  _rejectPendingCommands(reason) {
    for (const [reqId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingCommands.delete(reqId);
    }
  }

  getState() {
    return {
      status: this.status,
      homeDir: this.homeDir,
      pid: this.childPid,
      instanceId: this.instanceId,
      pendingRestart: this.pendingRestart,
      runtimeInfo: this.runtimeInfo ? {
        mode: this.runtimeInfo.mode,
        execPath: this.runtimeInfo.execPath,
        version: this.runtimeInfo.version,
      } : null,
      portOwner: this.portOwner,
      lastError: this.lastError,
      configReadiness: this.configReadiness,
      snapshot: this.snapshot,
      recentLogs: this.recentLogs.slice(-60),
      backoffAttempt: this.backoffAttempt,
      updatedAt: this.updatedAt,
    };
  }

  markPendingRestart() {
    if (this.status === 'running' || this.status === 'starting') {
      this.pendingRestart = true;
      this._emitState();
    }
  }

  evaluateConfig() {
    const cfg = readConfiguration(this.homeDir, { includePreviews: false });
    this.configReadiness = {
      state: cfg.startupReadiness.state,
      canStart: cfg.startupReadiness.canStart,
      port: cfg.system.port,
      host: cfg.system.host,
      channels: cfg.system.channels,
      blockingIssues: cfg.startupReadiness.blockingIssues,
      issueCount: cfg.issues.length,
    };
    return cfg;
  }

  async inspectConfiguredPort() {
    const cfg = this.evaluateConfig();
    const probe = await checkPortAvailability(cfg.system.host, cfg.system.port);
    if (probe.available) {
      return { port: cfg.system.port, host: cfg.system.host, available: true, owner: null };
    }
    const owner = await inspectPortOwner(cfg.system.port);
    return { port: cfg.system.port, host: cfg.system.host, available: false, code: probe.code, owner };
  }

  sendCommand(action, payload = {}, timeoutMs = 8000) {
    if (!this.child || !this.child.connected) {
      return Promise.reject(new Error('受管核心当前未连接'));
    }
    return new Promise((resolve, reject) => {
      const reqId = `cmd-${++this.reqSeq}-${Date.now().toString(36)}`;
      const timer = setTimeout(() => {
        this.pendingCommands.delete(reqId);
        reject(new Error(`核心命令超时：${action}`));
      }, timeoutMs);
      this.pendingCommands.set(reqId, { resolve, reject, timer });
      try {
        this.child.send({ kind: 'command', reqId, action, payload });
      } catch (e) {
        clearTimeout(timer);
        this.pendingCommands.delete(reqId);
        reject(e);
      }
    });
  }

  async start({ force = false, fromBackoff = false } = {}) {
    if (this.startInFlight) return this.startInFlight;
    this.startInFlight = this._doStart({ force, fromBackoff }).finally(() => {
      this.startInFlight = null;
    });
    return this.startInFlight;
  }

  async _doStart({ force = false, fromBackoff = false } = {}) {
    this._clearBackoff();
    this._clearStabilityTimer();
    if (!fromBackoff) {
      this.backoffAttempt = 0;
    }
    if (this.child && this.child.exitCode === null && (this.status === 'running' || this.status === 'starting')) {
      return { ok: true, alreadyRunning: true, state: this.getState() };
    }

    this.intentionalStop = false;
    this.lastError = null;
    this.portOwner = null;

    // 1. 启动前静态校验配置（不启动核心即可识别空配置与致命错误）
    const cfg = this.evaluateConfig();
    if (!force && cfg.startupReadiness.state === 'empty') {
      this.status = 'unconfigured';
      this.snapshot = null;
      this.lastError = {
        code: 'EMPTY_CONFIG',
        message: '尚未初始化本机配置文件，请先在设置中配置基础参数或从旧版源码预览导入。',
      };
      this._emitState();
      return { ok: false, state: this.getState() };
    }
    if (!force && cfg.startupReadiness.state === 'error') {
      this.status = 'config_error';
      this.snapshot = null;
      const first = cfg.startupReadiness.blockingIssues[0];
      this.lastError = {
        code: first?.code || 'CONFIG_ERROR',
        message: first?.message || '配置存在阻断性错误，请修复后再启动核心服务。',
        issues: cfg.startupReadiness.blockingIssues,
      };
      this._emitState();
      return { ok: false, state: this.getState() };
    }

    // 2. 启动前只读检测端口占用（绝不强杀其他进程）
    const portCheck = await checkPortAvailability(cfg.system.host, cfg.system.port);
    if (this.intentionalStop) {
      if (this.status !== 'restarting') this.status = 'stopped';
      this._emitState();
      return { ok: false, stopped: true, state: this.getState() };
    }
    if (!portCheck.available) {
      const owner = await inspectPortOwner(cfg.system.port);
      if (this.intentionalStop) {
        if (this.status !== 'restarting') this.status = 'stopped';
        this._emitState();
        return { ok: false, stopped: true, state: this.getState() };
      }
      this.status = 'port_conflict';
      this.snapshot = null;
      this.portOwner = owner;
      this.lastError = {
        code: 'PORT_IN_USE',
        port: cfg.system.port,
        message: owner.isChatDevAgent
          ? `端口 ${cfg.system.port} 正被已有 ChatBotLink（或旧版 ChatDevAgent）服务（PID ${owner.pid || '未知'}）占用。桌面端不会强杀该进程，请先按原方式停止旧服务，或在设置中修改监听端口。`
          : `端口 ${cfg.system.port} 已被其他进程（${owner.processName || '未知进程'}，PID ${owner.pid || '未知'}）占用，请修改监听端口或释放端口后重试。`,
      };
      this._emitState();
      return { ok: false, state: this.getState() };
    }

    if (this.intentionalStop) {
      if (this.status !== 'restarting') this.status = 'stopped';
      this._emitState();
      return { ok: false, stopped: true, state: this.getState() };
    }

    // 3. 探测标准 Node 运行时（未探测到则回退 ELECTRON_RUN_AS_NODE=1）
    this.runtimeInfo = resolveCoreNodeRuntime({ override: this.nodeRuntimeOverride });
    this.status = 'starting';
    this.pendingRestart = false;
    this.snapshot = null;
    this._emitState();

    const env = buildSanitizedCoreEnv(this.runtimeInfo.envOverlay);
    const childCwd = isPackagedRuntime() && fs.existsSync(this.homeDir) ? this.homeDir : this.repoRoot;
    const child = fork(this.coreEntry, ['--home', this.homeDir, '--managed'], {
      cwd: childCwd,
      execPath: this.runtimeInfo.execPath,
      execArgv: [],
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });

    this.child = child;
    this.childPid = child.pid || null;
    this._emitState();

    if (child.stdout) child.stdout.on('data', (chunk) => this._pushLog('stdout', chunk));
    if (child.stderr) child.stderr.on('data', (chunk) => this._pushLog('stderr', chunk));

    return new Promise((resolve) => {
      let settled = false;
      const settle = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        resolve({ ok, state: this.getState() });
      };

      const startupTimer = setTimeout(() => {
        if (settled) return;
        if (this.child === child) {
          this.child = null;
          this.childPid = null;
          this.instanceId = null;
          this._rejectPendingCommands('核心进程启动超时');
        }
        killProcessTree(child);
        this.status = 'start_failed';
        this.snapshot = null;
        this.lastError = {
          code: 'STARTUP_TIMEOUT',
          message: `核心进程已启动但在 ${Math.round(this.startupTimeoutMs / 1000)} 秒内未回报就绪状态，已终止并回收该进程，请检查日志与配置。`,
        };
        this._emitState();
        settle(false);
      }, this.startupTimeoutMs);

      child.on('message', async (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.kind === 'response' && msg.reqId && this.pendingCommands.has(msg.reqId)) {
          const pending = this.pendingCommands.get(msg.reqId);
          clearTimeout(pending.timer);
          this.pendingCommands.delete(msg.reqId);
          if (msg.ok) pending.resolve(msg.data);
          else pending.reject(new Error(msg.error || '核心命令执行失败'));
          return;
        }

        if (msg.kind !== 'event') return;

        if (msg.type === 'ready') {
          this.instanceId = msg.instanceId || null;
          this.status = 'running';
          this.pendingRestart = false;
          this.lastError = null;
          this.portOwner = null;
          this.snapshot = msg.payload?.snapshot || null;
          // 仅持续稳定运行满稳定窗口后才清零退避计数，防止「ready 后秒崩」无限重启循环
          this._clearStabilityTimer();
          this.stabilityTimer = setTimeout(() => {
            this.stabilityTimer = null;
            if (this.status === 'running') {
              this.backoffAttempt = 0;
            }
          }, this.stabilityWindowMs);
          if (typeof this.stabilityTimer.unref === 'function') this.stabilityTimer.unref();
          this._emitState();
          settle(true);
          return;
        }

        if (msg.type === 'startupError') {
          const errInfo = msg.payload || { code: 'STARTUP_FAILED', message: '核心启动失败' };
          this.lastError = errInfo;
          this.snapshot = null;
          if (errInfo.code === 'PORT_IN_USE') {
            this.status = 'port_conflict';
            this.portOwner = await inspectPortOwner(errInfo.port || cfg.system.port);
          } else if (errInfo.code === 'CONFIG_ERROR') {
            this.status = 'config_error';
          } else {
            this.status = 'start_failed';
          }
          this._emitState();
          settle(false);
          return;
        }

        if (msg.type === 'stateChanged') {
          if (msg.payload?.reason === 'verify_capture' && msg.payload.capture) {
            this.emit('verifyCapture', msg.payload.capture);
          }
          if (this.snapshot && msg.payload) {
            if (msg.payload.event) {
              const prev = Array.isArray(this.snapshot.recentEvents) ? this.snapshot.recentEvents : [];
              this.snapshot = {
                ...this.snapshot,
                syncedAt: Date.now(),
                recentEvents: [msg.payload.event, ...prev].slice(0, 40),
              };
            } else {
              this.snapshot = { ...this.snapshot, syncedAt: Date.now() };
            }
          }
          this._emitState();
          // 轻量状态变化后异步刷新一次完整快照以同步队列/锁统计
          if (this.status === 'running' && (msg.payload?.reason === 'event' || msg.payload?.reason === 'verify_capture')) {
            this.refreshSnapshot().catch(() => {});
          }
          return;
        }

        if (msg.type === 'stopped') {
          if (this.status !== 'restarting') {
            this.status = 'stopped';
          }
          this.snapshot = null;
          this._emitState();
        }
      });

      child.once('error', (err) => {
        if (this.child !== child) return;
        this.lastError = {
          code: 'SPAWN_ERROR',
          message: `无法拉起核心进程：${err.message}`,
        };
        this.status = 'start_failed';
        this.snapshot = null;
        this._emitState();
        settle(false);
      });

      child.once('exit', (code, signal) => {
        this._clearStabilityTimer();
        const wasRunning = this.status === 'running';
        const prevStatus = this.status;
        const wasTracked = this.child === child;
        if (!wasTracked) {
          settle(false);
          return;
        }
        this.child = null;
        this.childPid = null;
        this.instanceId = null;
        this._rejectPendingCommands('核心进程已退出');

        if (this.intentionalStop) {
          if (this.status !== 'restarting') this.status = 'stopped';
          this.snapshot = null;
          this._emitState();
          settle(false);
          return;
        }

        // 启动阶段已明确归类为配置错误或端口冲突时不进入退避重启
        if (['config_error', 'port_conflict', 'unconfigured'].includes(prevStatus)) {
          this.snapshot = null;
          this._emitState();
          settle(false);
          return;
        }

        this.snapshot = null;
        this.status = 'start_failed';
        if (!this.lastError) {
          this.lastError = {
            code: 'UNEXPECTED_EXIT',
            message: `核心进程意外退出（exitCode=${code ?? 'null'}, signal=${signal || 'none'}）`,
          };
        }
        this._emitState();
        settle(false);

        // 运行中崩溃或启动阶段瞬态异常退出均可按有上限的退避窗口尝试自动恢复
        if ((wasRunning || prevStatus === 'starting' || prevStatus === 'start_failed') && this.backoffAttempt < this.backoffDelaysMs.length) {
          const delay = this.backoffDelaysMs[this.backoffAttempt];
          this.backoffAttempt += 1;
          this._pushLog('system', `[受管核心] ${Math.round(delay / 1000)} 秒后尝试第 ${this.backoffAttempt}/${this.backoffDelaysMs.length} 次自动恢复...`);
          this.backoffTimer = setTimeout(() => {
            this.backoffTimer = null;
            void this.start({ fromBackoff: true });
          }, delay);
          if (typeof this.backoffTimer.unref === 'function') this.backoffTimer.unref();
        }
      });
    });
  }

  async refreshSnapshot() {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return this.getState();
    }
    try {
      const snap = await this.sendCommand('getSnapshot', {}, 5000);
      this.snapshot = snap;
      this._emitState();
    } catch {
      // 忽略瞬时超时
    }
    return this.getState();
  }

  async pauseIntake(agentId = '') {
    const res = await this.sendCommand('pauseIntake', { agentId }, 5000);
    await this.refreshSnapshot();
    return res;
  }

  async resumeIntake(agentId = '') {
    const res = await this.sendCommand('resumeIntake', { agentId }, 5000);
    await this.refreshSnapshot();
    return res;
  }

  async setVerifyProbe(opts = {}) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行，无法开启入站联调捕获' };
    }
    const probe = await this.sendCommand('setVerifyProbe', opts, 5000);
    await this.refreshSnapshot();
    return { ok: true, probe };
  }

  async getLiveGroups() {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      // 核心未运行时兜底读取磁盘上的已记忆群成员，方便离线配置群规则
      const groups = [];
      try {
        const cfg = readConfiguration(this.homeDir);
        const dataDir = cfg?.system?.dataDir || path.join(this.homeDir, 'data');
        const membersPath = path.join(dataDir, 'group-members.json');
        if (fs.existsSync(membersPath)) {
          const raw = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
          if (raw && typeof raw === 'object') {
            for (const [key, bucket] of Object.entries(raw)) {
              if (!bucket || typeof bucket !== 'object') continue;
              const idx = key.indexOf(':');
              const channel = idx > 0 ? key.slice(0, idx) : 'weaver-oa';
              const chatId = idx > 0 ? key.slice(idx + 1) : key;
              const members = Object.values(bucket)
                .filter((m) => m && m.uid)
                .sort((a, b) => Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0))
                .map((m) => ({ uid: String(m.uid), name: String(m.name || ''), lastSeenAt: Number(m.lastSeenAt || 0) }));
              groups.push({
                channel,
                chatId,
                key: `${channel}:${chatId}`,
                name: '',
                projects: [],
                agents: [],
                messageCount: 0,
                lastMessageAt: null,
                hasRobotToken: false,
                members,
              });
            }
          }
        }
      } catch {
        // 忽略读取异常
      }
      return { ok: true, live: false, groups };
    }
    const res = await this.sendCommand('getGroups', {}, 5000);
    return { ok: true, live: true, groups: res?.groups || [] };
  }

  async gcWorktrees({ apply = false, repo = '' } = {}) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行，请先启动本机核心后再扫描或清理 Worktree' };
    }
    const res = await this.sendCommand('gcWorktrees', { apply: Boolean(apply), dryRun: !apply, repo }, 30000);
    await this.refreshSnapshot();
    return res;
  }

  async releaseLock({ name, owner = '' } = {}) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行' };
    }
    const res = await this.sendCommand('releaseLock', { name, owner }, 5000);
    await this.refreshSnapshot();
    return res;
  }

  async testOaAuthViaCore() {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行' };
    }
    return this.sendCommand('testOaAuth', {}, 8000);
  }

  async resetSession({ channel = '', chatId = '', agentId = '' } = {}) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行，无法重置运行中会话' };
    }
    const res = await this.sendCommand('resetSession', { channel, chatId, agentId }, 5000);
    await this.refreshSnapshot();
    return res;
  }

  async sendTestMessage({ channel = 'weaver-oa', chatId = '', agentId = '', text = '', confirmed = false } = {}) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, error: '受管核心未运行，请先启动核心后再发送手工验证消息' };
    }
    const res = await this.sendCommand('sendTestMessage', { channel, chatId, agentId, text, confirmed }, 12000);
    await this.refreshSnapshot();
    return res;
  }

  async invokeExtensionControl(extensionId, action, params = {}, timeoutMs = 8000) {
    if (!this.child || !this.child.connected || this.status !== 'running') {
      return { ok: false, code: 'CORE_NOT_RUNNING', error: '受管核心未运行' };
    }
    const res = await this.sendCommand('extensionControl', { extensionId, action, params }, timeoutMs);
    if (action !== 'list') {
      await this.refreshSnapshot().catch(() => {});
    }
    return res;
  }

  async drain({ timeoutMs = 10000 } = {}) {
    if (!this.child || !this.child.connected) {
      return { drained: true, timedOut: false, remaining: null };
    }
    this.status = 'draining';
    this._emitState();
    const res = await this.sendCommand('drain', { timeoutMs }, timeoutMs + 3000);
    return res;
  }

  async drainAgent(agentId, { timeoutMs = 8000 } = {}) {
    const aid = String(agentId || '').trim();
    if (!aid || !this.child || !this.child.connected || this.status !== 'running') {
      return { drained: true, timedOut: false, remaining: null };
    }
    return this.sendCommand('drain', { agentId: aid, timeoutMs }, timeoutMs + 2000);
  }

  async stop({ reason = 'user_stop', timeoutMs = 8000, force = false } = {}) {
    if (this.stopInFlight) return this.stopInFlight;
    this.stopInFlight = this._doStop({ reason, timeoutMs, force }).finally(() => {
      this.stopInFlight = null;
    });
    return this.stopInFlight;
  }

  async _doStop({ reason = 'user_stop', timeoutMs = 8000, force = false } = {}) {
    this._clearBackoff();
    this._clearStabilityTimer();
    this._clearStateEmitTimer();
    this.intentionalStop = true;
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.child = null;
      this.childPid = null;
      this.snapshot = null;
      this.backoffAttempt = 0;
      if (this.status !== 'restarting') this.status = 'stopped';
      this._emitState();
      return { ok: true, alreadyStopped: true };
    }

    if (this.status !== 'restarting') {
      this.status = 'draining';
      this._emitState();
    }

    const waitForExit = new Promise((resolve) => {
      if (child.exitCode !== null) return resolve({ exited: true, code: child.exitCode });
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve({ exited: false, code: null });
      }, timeoutMs + 2500);
      const onExit = (code) => {
        clearTimeout(timer);
        resolve({ exited: true, code });
      };
      child.once('exit', onExit);
    });

    if (child.connected) {
      try {
        await this.sendCommand('shutdown', { reason, timeoutMs }, Math.min(5000, timeoutMs + 1000));
      } catch {
        // 若发送失败则通过断开 IPC 触发核心自动优雅退出
        try { child.disconnect(); } catch { /* 忽略 */ }
      }
    }

    const result = await waitForExit;
    if (!result.exited) {
      if (force || !child.connected) {
        // 仅清理当前 supervisor 自身拉起且仍匹配的子进程（含 Windows 进程树），绝不按端口强杀外部进程
        killProcessTree(child);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1500);
          child.once('exit', () => { clearTimeout(t); resolve(); });
        });
      } else {
        return {
          ok: false,
          timedOut: true,
          error: '核心进程在超时时间内未完成排空退出，请检查是否有运行中任务。',
        };
      }
    }

    this.backoffAttempt = 0;
    this._clearStateEmitTimer();
    if (this.status !== 'restarting') {
      this.status = 'stopped';
    }
    this.snapshot = null;
    this._emitState();
    return { ok: true };
  }

  async restart({ reason = 'user_restart', timeoutMs = 8000 } = {}) {
    this.status = 'restarting';
    this._emitState();
    const stopRes = await this.stop({ reason, timeoutMs, force: false });
    if (!stopRes.ok) {
      if (this.child && this.child.exitCode === null && this.child.connected) {
        this.status = 'running';
      } else {
        this.status = 'stopped';
        this.snapshot = null;
      }
      this._emitState();
      return stopRes;
    }
    return this.start();
  }
}

module.exports = {
  CoreSupervisor,
  buildSanitizedCoreEnv,
  sanitizeSecretText,
  sanitizeLogLine,
};
