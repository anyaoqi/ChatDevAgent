import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from './App';
import type {
  BootstrapPayload,
  ChatDevDesktopApi,
  ConfigurationSnapshot,
  DesktopPrefs,
  SupervisorState,
} from './types/desktop';

function createMockConfig(): ConfigurationSnapshot {
  const fileMeta = (p: string) => ({ path: p, exists: true, mtimeMs: 1, size: 100, error: null });
  return {
    homeDir: 'C:/Users/tester/.chatdevagent',
    configDir: 'C:/Users/tester/.chatdevagent/config',
    layout: 'config-dir',
    needsMigration: false,
    legacyFilesPresent: [],
    isSourceCore: false,
    hasAnyConfigFile: true,
    files: {
      app: fileMeta('app.json'),
      secrets: fileMeta('secrets.env'),
      local: fileMeta('local.env'),
      agents: fileMeta('agents.json'),
      groups: fileMeta('groups.json'),
      desktop: fileMeta('desktop.json'),
      env: fileMeta('.env'),
      envLocal: fileMeta('.env.local'),
    },
    system: {
      port: 17173,
      rawPort: '17173',
      host: '127.0.0.1',
      publicBaseUrl: '',
      channels: ['weaver-oa'],
      extensions: [],
      trackers: [],
      agentBackend: 'mira',
      pushEnabled: false,
      requireMention: true,
      maxParallel: 3,
      agentMaxConcurrent: 1,
      conflictStrategy: 'queue',
      dataDir: 'C:/Users/tester/.chatdevagent/data',
      logDir: 'C:/Users/tester/.chatdevagent/logs',
      worktreeRoot: 'C:/Users/tester/.chatdevagent/worktrees',
      agentCwd: 'D:/Project',
      allowedTriggerUsers: [],
    },
    channels: [
      {
        id: 'weaver-oa',
        name: '泛微 OA',
        transport: 'webhook',
        enabled: true,
        ready: true,
        missingRequired: [],
        credentials: {},
      },
    ],
    connections: [
      {
        id: 'dev-bot',
        name: '开发助手',
        role: 'developer',
        enabled: true,
        channelBindings: {
          'weaver-oa': {
            channel: 'weaver-oa',
            uid: 'bot-1',
            name: '开发机器人',
            webhookPath: '/webhook/weaver-oa/dev-bot',
            hasCallbackSecret: true,
            hasWebhookToken: true,
            hasSignSecret: false,
          },
        },
        primaryChannel: 'weaver-oa',
        localTarget: {
          tool: 'mira',
          botId: 'dev-agent',
          botMode: 'chat',
          botSource: 'explicit',
          usesGlobalDefaultBackend: false,
          targetKey: 'mira:dev-agent',
        },
        maxConcurrent: 1,
        context: { repos: true, worktree: true },
        reply: { requirePublicTag: false },
        extensions: [],
        linkedGroups: [{ key: 'weaver-oa:g1', chatId: 'g1', name: '测试群', channel: 'weaver-oa' }],
        issues: [],
      },
    ],
    legacySingleAgentMode: false,
    projects: [
      {
        key: 'DEMO',
        name: '示例项目',
        baseBranch: 'main',
        testBranches: ['dev'],
        modules: [],
        repos: [{ role: 'main', path: 'D:/Project/demo', exists: true }],
      },
    ],
    groups: [
      {
        key: 'weaver-oa:g1',
        channel: 'weaver-oa',
        chatId: 'g1',
        name: '测试群',
        note: '',
        projectKeys: ['DEMO'],
        agents: ['dev-bot'],
        agentsUnrestricted: false,
        directPermission: { mode: 'inherit', users: [] },
        delegateRules: [],
      },
    ],
    env: {},
    issues: [],
    startupReadiness: {
      canStart: true,
      state: 'ready',
      blockingIssues: [],
    },
  };
}

function createMockRuntime(config: ConfigurationSnapshot): SupervisorState {
  return {
    status: 'stopped',
    homeDir: config.homeDir,
    pid: null,
    instanceId: null,
    pendingRestart: false,
    runtimeInfo: { mode: 'system-node', execPath: 'node', version: 'v22.0.0' },
    portOwner: null,
    lastError: null,
    configReadiness: {
      state: 'ready',
      canStart: true,
      port: 17173,
      host: '127.0.0.1',
      channels: ['weaver-oa'],
      blockingIssues: [],
      issueCount: 0,
    },
    snapshot: null,
    recentLogs: [],
    backoffAttempt: 0,
    updatedAt: Date.now(),
  };
}

function createMockDesktopApi(): ChatDevDesktopApi {
  const config = createMockConfig();
  const runtimeState = createMockRuntime(config);
  const desktopPrefs: DesktopPrefs = {
    theme: 'light',
    version: 1,
    launchAtLogin: false,
    closeBehavior: 'tray',
    destroyWindowOnHide: false,
    autoStartCore: false,
    windowBounds: null,
    lastLegacySourceDir: '',
    onboardingDismissed: true,
  };
  const bootstrap: BootstrapPayload = {
    appVersion: '1.0.0',
    platform: 'win32',
    electronVersion: '33.3.1',
    homeCtx: {
      homeDir: config.homeDir,
      source: 'managed',
      isManaged: true,
      isSourceCore: false,
      repoRoot: 'D:/Project/chat-dev-agent',
      coreDir: 'D:/Project/chat-dev-agent/core',
    },
    desktopPrefs,
    config,
    backups: [],
    runtimeState,
  };

  return {
    getBootstrap: vi.fn().mockResolvedValue(bootstrap),
    readConfig: vi.fn().mockResolvedValue({ config, backups: [], runtimeState }),
    previewEnvUpdate: vi.fn().mockResolvedValue({
      target: 'auto',
      changes: [],
      hasChanges: false,
      requiresRestart: false,
      affectedConnections: [],
      affectedGroupCount: 0,
    }),
    updateEnv: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    previewLayoutMigration: vi.fn().mockResolvedValue({
      ok: true,
      needed: false,
      canMigrate: false,
      homeDir: config.homeDir,
      configDir: config.configDir,
      layout: 'config-dir',
      legacyFiles: [],
      plan: [],
      appKeyCount: 0,
      secretKeyCount: 0,
      localKeyCount: 0,
      appKeyNames: [],
      secretKeyNames: [],
      warnings: [],
      errors: [],
    }),
    applyLayoutMigration: vi.fn().mockResolvedValue({ ok: true }),
    listBackups: vi.fn().mockResolvedValue([]),
    rollbackBackup: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    createBackup: vi.fn().mockResolvedValue({ ok: true, backup: null, backups: [] }),
    pruneBackups: vi.fn().mockResolvedValue({ ok: true, removedCount: 0, keptCount: 0, backups: [] }),
    previewLegacy: vi.fn().mockResolvedValue({ ok: true }),
    importLegacy: vi.fn().mockResolvedValue({ ok: true }),
    exportTemplatePreview: vi.fn().mockResolvedValue({ ok: true }),
    exportTemplateFile: vi.fn().mockResolvedValue({ ok: true }),
    pickAndPreviewTemplate: vi.fn().mockResolvedValue({ ok: true, canceled: true }),
    previewTemplateImport: vi.fn().mockResolvedValue({ ok: true }),
    applyTemplateImport: vi.fn().mockResolvedValue({ ok: true }),
    exportDiagnostics: vi.fn().mockResolvedValue({ ok: true, canceled: true }),
    getDesktopPrefs: vi.fn().mockResolvedValue(desktopPrefs),
    updateDesktopPrefs: vi.fn().mockImplementation(async (patch: Partial<DesktopPrefs>) => ({ ...desktopPrefs, ...patch })),
    getRuntimeState: vi.fn().mockResolvedValue(runtimeState),
    refreshSnapshot: vi.fn().mockResolvedValue(runtimeState),
    startCore: vi.fn().mockResolvedValue({ ok: true, state: runtimeState }),
    stopCore: vi.fn().mockResolvedValue({ ok: true }),
    restartCore: vi.fn().mockResolvedValue({ ok: true, state: runtimeState }),
    drainCore: vi.fn().mockResolvedValue({ drained: true, timedOut: false }),
    pauseIntake: vi.fn().mockResolvedValue({ ok: true, runtimeState }),
    resumeIntake: vi.fn().mockResolvedValue({ ok: true, runtimeState }),
    inspectPort: vi.fn().mockResolvedValue({ port: 17173, host: '127.0.0.1', available: true, owner: null }),
    setVerifyProbe: vi.fn().mockResolvedValue({ ok: true }),
    inspectConnectionTestLogs: vi.fn().mockResolvedValue({
      status: 'failed',
      reasonCode: 'no_message_in_logs',
      receivedMessage: false,
      repliedToGroup: false,
      summary: '未收到消息',
      hints: [],
      checkedSources: { recentEvents: 0, requestLogEntries: 0, replyLogEntries: 0, stdoutLines: 0 },
    }),
    getLiveGroups: vi.fn().mockResolvedValue({ ok: true, live: false, groups: [] }),
    gcWorktreesPreview: vi.fn().mockResolvedValue({ ok: true, dryRun: true, removed: [], pruned: [], kept: [] }),
    gcWorktreesApply: vi.fn().mockResolvedValue({ ok: true, dryRun: false, removed: [], pruned: [], kept: [] }),
    releaseLock: vi.fn().mockResolvedValue({ ok: true }),
    resetSession: vi.fn().mockResolvedValue({ ok: true, removedCount: 0 }),
    sendTestMessage: vi.fn().mockResolvedValue({ ok: true, pushed: false, dryRun: true }),
    discoverTools: vi.fn().mockResolvedValue({
      discoveredAt: Date.now(),
      networkInterfaces: [{ name: 'eth0', address: '127.0.0.1', isLan: true, isVirtual: false, priority: 1, label: '本地' }],
      publicTunnels: [],
      tools: {
        mira: { id: 'mira', name: 'Mira', installed: true, running: true, cliPath: '', statusText: '运行中', bots: [] },
        openbot: { id: 'openbot', name: 'OpenBot', installed: false, running: false, cliPath: '', statusText: '未安装', bots: [] },
      },
    }),
    inspectGitRepo: vi.fn().mockResolvedValue({ ok: true, isGitRepo: true, branches: ['main', 'dev'] }),
    testOaAuth: vi.fn().mockResolvedValue({ ok: true }),
    testAdev: vi.fn().mockResolvedValue({ ok: true }),
    inspectChannels: vi.fn().mockResolvedValue({}),
    installChannelSdk: vi.fn().mockResolvedValue({ ok: true }),
    testChannelAuth: vi.fn().mockResolvedValue({ ok: true }),
    fetchChannelBotProfile: vi.fn().mockResolvedValue({
      ok: true,
      channelId: 'weaver-oa',
      name: '',
      botId: '',
      source: 'awaiting_callback',
      note: '泛微 OA 无提前反查机器人名称接口',
    }),
    setChannelVerified: vi.fn().mockResolvedValue({ ok: true }),
    wechatRequestQr: vi.fn().mockResolvedValue({ ok: false }),
    wechatPollQr: vi.fn().mockResolvedValue({ ok: false }),
    previewSkillsSync: vi.fn().mockResolvedValue({
      ok: true,
      skills: [],
      targets: [],
      items: [],
      summary: { newCount: 0, modifiedCount: 0, identicalCount: 0, symlinkProtectedCount: 0 },
    }),
    syncSkills: vi.fn().mockResolvedValue({ ok: true, syncedCount: 0, skippedCount: 0 }),
    getMcpAsset: vi.fn().mockResolvedValue({ ok: true, released: false, upToDate: false }),
    testMcpHealth: vi.fn().mockResolvedValue({ ok: true }),
    listSoulPrompts: vi.fn().mockResolvedValue({ ok: true, prompts: [] }),
    rebuildSoulPrompts: vi.fn().mockResolvedValue({ ok: true, prompts: [] }),
    copyOaSecret: vi.fn().mockResolvedValue(true),
    copyText: vi.fn().mockResolvedValue(true),
    upsertConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    rebindConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    unbindConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    toggleConnectionEnabled: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    upsertGroup: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteGroup: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    upsertProject: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteProject: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    listPatrolSchedules: vi.fn().mockResolvedValue({
      ok: true,
      live: true,
      extensionLoaded: true,
      coreRunning: true,
      defaults: { intervalMin: 10, workStart: '09:30', workEnd: '18:30', weekdaysOnly: true },
      schedules: [],
    }),
    upsertPatrolSchedule: vi.fn().mockResolvedValue({ ok: true, live: true, schedules: [] }),
    togglePatrolSchedule: vi.fn().mockResolvedValue({ ok: true, live: true, schedules: [] }),
    runPatrolNow: vi.fn().mockResolvedValue({ ok: true, live: true, schedules: [] }),
    deletePatrolSchedule: vi.fn().mockResolvedValue({ ok: true, live: true, schedules: [] }),
    pickDirectory: vi.fn().mockResolvedValue({ canceled: true, path: '' }),
    openKnownPath: vi.fn().mockResolvedValue({ ok: true }),
    setOverlayDimmed: vi.fn().mockResolvedValue({ ok: true }),
    quitSafely: vi.fn().mockResolvedValue({ ok: true }),
    onRuntimeState: vi.fn().mockReturnValue(() => {}),
    onVerifyCapture: vi.fn().mockReturnValue(() => {}),
    onNavigate: vi.fn().mockReturnValue(() => {}),
    onPrefsChanged: vi.fn().mockReturnValue(() => {}),
  };
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('App 全路由冒烟测试', () => {
  beforeEach(() => {
    window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
    const store = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        get length() { return store.size; },
      },
    });
    window.chatDevDesktop = createMockDesktopApi();
  });

  afterEach(() => {
    cleanup();
  });

  it('无控制台报错遍历 4 个主页面（已去掉项目管理、平台机器人与本地助手）并支持向导弹窗打开/Esc 关闭', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const windowErrors: unknown[] = [];
    const onWinErr = (e: ErrorEvent) => windowErrors.push(e.error || e.message);
    window.addEventListener('error', onWinErr);

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: '运行总览' })).toBeTruthy();
      });

      // 已去掉项目管理、平台机器人与本地助手入口
      expect(screen.queryByRole('button', { name: /项目管理/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^平台机器人$/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^本地助手$/ })).toBeNull();

      const navLabels = [
        '连接管理',
        '群聊配置',
        '系统设置',
        '运行总览',
      ];
      for (const label of navLabels) {
        const navBtn = screen.getByRole('button', { name: new RegExp(label) });
        fireEvent.click(navBtn);
        await waitFor(() => {
          expect(screen.queryByText(/页面渲染遇到意外错误/)).toBeNull();
          expect(document.querySelector('main')).toBeTruthy();
        });
        if (label === '群聊配置') {
          expect(screen.queryByText('关联项目')).toBeNull();
        }
      }

      // 首页已去掉冗余「连接与服务」表；点击拓扑中的机器人节点打开编辑连接向导并验证复制 URL 与 Esc 关闭
      expect(screen.queryByText('连接与服务')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /开发机器人/ }));
      await waitFor(() => {
        expect(screen.getByRole('dialog')).toBeTruthy();
        expect(document.querySelector('.modal-backdrop')).toBeTruthy();
      });

      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: '复制 URL' }));
      await waitFor(() => {
        expect(window.chatDevDesktop.copyText).toHaveBeenCalledWith('http://127.0.0.1:17173/webhook/weaver-oa/dev-bot');
      });

      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });

      expect(windowErrors).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('error', onWinErr);
      errorSpy.mockRestore();
    }
  });

  it('新建连接遵循 3 步流程（回调配置 → 填写凭据 → 选择本地助手），自动填入名称且支持快捷释放被占助手', async () => {
    const api = window.chatDevDesktop;
    vi.mocked(api.discoverTools).mockResolvedValue({
      discoveredAt: Date.now(),
      networkInterfaces: [{ name: 'eth0', address: '127.0.0.1', isLan: true, isVirtual: false, priority: 1, label: '本地' }],
      publicTunnels: [],
      tools: {
        mira: {
          id: 'mira',
          name: 'Mira',
          installed: true,
          running: true,
          cliPath: '',
          statusText: '运行中',
          bots: [
            { id: 'dev-agent', name: '开发主助手', boundTo: [{ id: 'dev-bot', name: '开发助手', enabled: true }] },
            { id: 'qa-agent', name: '测试空闲助手', boundTo: [] },
          ],
        },
        openbot: { id: 'openbot', name: 'OpenBot', installed: false, running: false, cliPath: '', statusText: '未安装', bots: [] },
      },
    });
    vi.mocked(api.fetchChannelBotProfile).mockResolvedValue({
      ok: true,
      channelId: 'weaver-oa',
      name: 'OA自动识别机器人',
      botId: '179999999',
      source: 'learned',
      note: '已自动获取',
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /连接管理/ })).toBeTruthy();
    });

    // 前往连接管理新建连接：Step 1 回调配置 -> Step 2 填写凭据 -> Step 3 选择本地助手
    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /新建连接/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /新建连接/ }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    const wizardDialog = screen.getByRole('dialog');
    expect(within(wizardDialog).getByRole('tab', { name: /回调配置/ })).toBeTruthy();
    expect(within(wizardDialog).getByRole('tab', { name: /填写凭据/ })).toBeTruthy();
    expect(within(wizardDialog).getByRole('tab', { name: /选择本地助手/ })).toBeTruthy();
    expect(within(wizardDialog).getByText('外部回调 URL')).toBeTruthy();
    expect(within(wizardDialog).getByText('外部回调 Secret')).toBeTruthy();

    // Step 1 -> Step 2 填写凭据
    fireEvent.click(within(wizardDialog).getByRole('button', { name: /下一步：填写凭据/ }));
    await waitFor(() => {
      const input = within(wizardDialog).getByDisplayValue('OA自动识别机器人') as HTMLInputElement;
      expect(input.value).toBe('OA自动识别机器人');
      expect(within(wizardDialog).getByText('OA地址')).toBeTruthy();
      expect(within(wizardDialog).getByText('Corpid')).toBeTruthy();
    });

    // Step 2 -> Step 3 选择本地助手
    fireEvent.click(within(wizardDialog).getByRole('button', { name: /下一步：选择本地助手/ }));
    await waitFor(() => {
      expect(within(wizardDialog).getByText('测试空闲助手')).toBeTruthy();
    });
    // 已被占用的助手旁有快捷释放按钮
    expect(within(wizardDialog).getByRole('button', { name: /断开「开发机器人」并释放此助手/ })).toBeTruthy();

    fireEvent.click(within(wizardDialog).getByText('测试空闲助手'));
    expect(within(wizardDialog).queryByRole('button', { name: /测试连接/ })).toBeNull();
    expect(within(wizardDialog).getByRole('button', { name: /启用连接/ })).toBeTruthy();
  });

  it('仅启用缺陷巡检扩展时左侧导航动态显示「缺陷巡检」页面，并支持任务管理操作', async () => {
    // 1. 默认未开启 autofix-patrol 时，导航不应显示「缺陷巡检」
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /总览/ })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: /缺陷巡检/ })).toBeNull();
    cleanup();

    // 2. 开启 autofix-patrol 后，导航出现「缺陷巡检」并展示已有巡检任务与操作按钮
    const api = createMockDesktopApi();
    const boot = await api.getBootstrap();
    boot.config.system.extensions = ['autofix-patrol'];
    boot.runtimeState.status = 'running';
    vi.mocked(api.getBootstrap).mockResolvedValue(boot);
    vi.mocked(api.listPatrolSchedules).mockResolvedValue({
      ok: true,
      live: true,
      extensionLoaded: true,
      coreRunning: true,
      defaults: { intervalMin: 10, workStart: '09:30', workEnd: '18:30', weekdaysOnly: true },
      schedules: [
        {
          key: 'weaver-oa|g1|dev-bot',
          channel: 'weaver-oa',
          chatId: 'g1',
          chatType: 'group',
          agentId: 'dev-bot',
          enabled: true,
          running: false,
          intervalMin: 10,
          allDay: false,
          effectiveWorkStart: '09:30',
          effectiveWorkEnd: '18:30',
          effectiveWeekdaysOnly: true,
          windowDesc: '工作日 09:30–18:30',
          extraArgs: '',
          createdBy: 'tester',
          updatedAt: Date.now(),
          lastRunAt: Date.now() - 60000,
          lastFinishedAt: Date.now() - 40000,
          lastStatus: 'silent',
          lastSummary: '无新缺陷',
          nextRunAt: Date.now() + 600000,
        },
      ],
    });
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /缺陷巡检/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /缺陷巡检/ }));
    await waitFor(() => {
      expect(screen.getByText('测试群')).toBeTruthy();
      expect(screen.getByRole('button', { name: /执行一次/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /修改时间/ })).toBeTruthy();
    });

    // 打开修改时间弹窗
    fireEvent.click(screen.getByRole('button', { name: /修改时间/ }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText('修改巡检时间与配置')).toBeTruthy();
    });
  });

  it('编辑连接第 3 步仅展示当前已选本地工具（配置 Mira 时不出现 OpenBot）并显示助手中文名称，且更多操作中无重复换绑项', async () => {
    const api = createMockDesktopApi();
    vi.mocked(api.discoverTools).mockResolvedValue({
      discoveredAt: Date.now(),
      networkInterfaces: [{ name: 'eth0', address: '127.0.0.1', isLan: true, isVirtual: false, priority: 1, label: '本地' }],
      publicTunnels: [],
      tools: {
        mira: {
          id: 'mira',
          name: 'Mira',
          installed: true,
          running: true,
          cliPath: '',
          statusText: '运行中',
          bots: [
            { id: 'dev-agent', name: '开发助手-先锋', description: '研发岗位描述', boundTo: [] },
            { id: 'developer', name: '开发助手-启明', description: '全栈研发助手', boundTo: [] },
          ],
        },
        openbot: { id: 'openbot', name: 'OpenBot', installed: false, running: false, cliPath: '', statusText: '未安装', bots: [] },
      },
    });
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /连接管理/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }));
    await waitFor(() => {
      expect(within(screen.getByRole('table')).getByRole('button', { name: '更多操作' })).toBeTruthy();
    });
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: '更多操作' }));
    expect(screen.queryByRole('menuitem', { name: /安全换绑助手/ })).toBeNull();

    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: /选择本地助手/ }));

    await waitFor(() => {
      expect(within(dialog).getByText('Mira')).toBeTruthy();
      expect(within(dialog).queryByText('OpenBot')).toBeNull();
      expect(within(dialog).getByText('开发助手-启明')).toBeTruthy();
    });
  });

  it('检测到新版本时在右上角显示更新按钮，点击打开版本更新弹窗', async () => {
    const api = createMockDesktopApi();
    api.getUpdateState = vi.fn().mockResolvedValue({
      status: 'available',
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      releaseName: 'v1.1.0',
      releaseNotes: '### 新增 (Added)\n- **自动更新**：支持 `SHA256SUMS.txt` 校验并一键升级',
      publishedAt: '2026-12-21T08:00:00Z',
      releaseUrl: 'https://github.com/anyaoqi/ChatDevAgent/releases/tag/v1.1.0',
      changelogUrl: 'https://github.com/anyaoqi/ChatDevAgent/blob/main/CHANGELOG.md',
      assetName: 'ChatBotLink-Setup-1.1.0-x64.exe',
      assetUrl: 'https://github.com/anyaoqi/ChatDevAgent/releases/download/v1.1.0/ChatBotLink-Setup-1.1.0-x64.exe',
      assetSize: 65000000,
      checksumsUrl: '',
      downloadedPath: '',
      checksumVerified: false,
      progress: { percent: 0, transferred: 0, total: 65000000 },
      ignoredVersion: '',
      checkedAt: '2026-12-21T08:05:00Z',
      error: '',
      isPackaged: true,
      repo: 'anyaoqi/ChatDevAgent',
    });
    api.onUpdateState = vi.fn().mockReturnValue(() => {});
    api.downloadUpdate = vi.fn().mockResolvedValue({ ok: true });
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /发现新版本 v1\.1\.0/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /发现新版本 v1\.1\.0/ }));
    await waitFor(() => {
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('发现新版本')).toBeTruthy();
      expect(within(dialog).getByText('v1.1.0')).toBeTruthy();
      expect(within(dialog).getByRole('heading', { name: '新增 (Added)' })).toBeTruthy();
      expect(within(dialog).getByText('自动更新').tagName).toBe('STRONG');
      expect(within(dialog).getByText('SHA256SUMS.txt').tagName).toBe('CODE');
      expect(within(dialog).getByRole('button', { name: /立即下载更新/ })).toBeTruthy();
    });
  });

  it('系统设置中展示「关于」页签，呈现项目名称、Logo、版本并支持检测新版本', async () => {
    const api = createMockDesktopApi();
    const checkSpy = vi.fn().mockResolvedValue({
      ok: true,
      hasUpdate: false,
      state: {
        status: 'up-to-date',
        currentVersion: '1.1.0',
        latestVersion: '1.1.0',
        releaseName: 'v1.1.0',
        releaseNotes: '',
        publishedAt: '',
        releaseUrl: 'https://github.com/anyaoqi/ChatDevAgent/releases',
        changelogUrl: 'https://github.com/anyaoqi/ChatDevAgent/blob/main/CHANGELOG.md',
        assetName: '',
        assetUrl: '',
        assetSize: 0,
        checksumsUrl: '',
        downloadedPath: '',
        checksumVerified: false,
        progress: { percent: 0, transferred: 0, total: 0 },
        ignoredVersion: '',
        checkedAt: '2026-12-21T10:00:00Z',
        error: '',
        isPackaged: true,
        repo: 'anyaoqi/ChatDevAgent',
      },
    });
    api.checkForUpdates = checkSpy;
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '系统设置' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '系统设置' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '关于应用' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '关于应用' }));

    await waitFor(() => {
      expect(screen.getByAltText('ChatBotLink（鹊桥）Logo')).toBeTruthy();
      expect(screen.getByText('ChatBotLink（鹊桥）')).toBeTruthy();
      expect(screen.getByRole('button', { name: /检测新版本/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /检测新版本/ }));
    await waitFor(() => {
      expect(checkSpy).toHaveBeenCalledWith({ manual: true });
      expect(screen.getByText(/已是最新版本/)).toBeTruthy();
    });
  });

  it('编辑泛微 OA 连接修改 Webhook 时自动触发重新识别新机器人（无需手填机器人 ID）', async () => {
    const api = createMockDesktopApi();
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /连接管理/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }));
    await waitFor(() => {
      expect(within(screen.getByRole('table')).getByRole('button', { name: '编辑' })).toBeTruthy();
    });
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: '编辑' }));

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByLabelText('OA 机器人 UID')).toBeNull();

    // 切换到第 2 步「填写凭据」修改 Webhook
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步：填写凭据/ }));

    const webhookInput = await within(dialog).findByPlaceholderText(/已保存原 Token，留空保持不变/);
    fireEvent.change(webhookInput, {
      target: { value: 'https://oa.example.com/webhook/send?token=new_robot_token_9999' },
    });

    await waitFor(() => {
      expect(within(dialog).getByText(/保存后将自动重置旧机器人身份/)).toBeTruthy();
    });
  });

  it('从 Mira 切换到 OpenBot 后，原 Mira 连接显示为已失效且编辑时第 3 步展示 OpenBot 助手而非 Mira 助手', async () => {
    const api = createMockDesktopApi();
    const boot = await api.getBootstrap();
    // 系统已切换为 OpenBot，原有 Mira 连接已自动失效停用
    boot.config.system.agentBackend = 'openbot';
    boot.config.connections[0].enabled = false;
    vi.mocked(api.getBootstrap).mockResolvedValue(boot);
    vi.mocked(api.discoverTools).mockResolvedValue({
      discoveredAt: Date.now(),
      networkInterfaces: [{ name: 'eth0', address: '127.0.0.1', isLan: true, isVirtual: false, priority: 1, label: '本地' }],
      publicTunnels: [],
      tools: {
        mira: {
          id: 'mira',
          name: 'Mira',
          installed: true,
          running: true,
          cliPath: '',
          statusText: '运行中',
          bots: [{ id: 'dev-agent', name: 'Mira旧助手', boundTo: [] }],
        },
        openbot: {
          id: 'openbot',
          name: 'OpenBot',
          installed: true,
          running: true,
          cliPath: '',
          statusText: '运行中',
          bots: [{ id: 'ob-dev', name: 'OpenBot新助手', boundTo: [] }],
        },
      },
    });
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /连接管理/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }));

    // OpenBot 尚未配置连接 → 显示新建提示；原 Mira 连接在失效区且标为「已失效」
    await waitFor(() => {
      expect(screen.getByText(/当前本地助手工具（OpenBot）还没有连接配置/)).toBeTruthy();
      expect(screen.getByText('已失效')).toBeTruthy();
    });

    // 点击失效连接的「编辑」并切到第 3 步「选择本地助手」
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: '编辑' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('tab', { name: /选择本地助手/ }));

    await waitFor(() => {
      expect(within(dialog).getByText('OpenBot新助手')).toBeTruthy();
      expect(within(dialog).queryByText('Mira旧助手')).toBeNull();
    });
  });

  it('系统设置不展示网络服务、消息策略和数据迁移，群聊指定成员支持输入下拉选择且仅显示名称', async () => {
    const api = createMockDesktopApi();
    vi.mocked(api.getLiveGroups).mockResolvedValue({
      ok: true,
      live: true,
      groups: [
        {
          channel: 'weaver-oa',
          chatId: 'g1',
          key: 'weaver-oa:g1',
          name: '测试群',
          projects: [],
          agents: ['dev-bot'],
          messageCount: 3,
          lastMessageAt: null,
          hasRobotToken: true,
          members: [
            { uid: '10001', name: '张三' },
            { uid: '10002', name: '李四' },
          ],
        },
      ],
    });
    window.chatDevDesktop = api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '系统设置' })).toBeTruthy();
    });

    // 1. 系统设置已整合平台助手与桌面托盘为「通用设置」，并移除网络服务、消息策略、数据迁移
    fireEvent.click(screen.getByRole('button', { name: '系统设置' }));
    await waitFor(() => {
      const main = document.querySelector('main') as HTMLElement;
      expect(within(main).getByRole('button', { name: '通用设置' })).toBeTruthy();
      expect(within(main).getByText('桌面与托盘')).toBeTruthy();
    });
    const settingsMain = document.querySelector('main') as HTMLElement;
    expect(within(settingsMain).queryByRole('button', { name: '平台助手' })).toBeNull();
    expect(within(settingsMain).queryByRole('button', { name: '桌面托盘' })).toBeNull();
    expect(within(settingsMain).queryByRole('button', { name: '网络服务' })).toBeNull();
    expect(within(settingsMain).queryByRole('button', { name: '消息策略' })).toBeNull();
    expect(within(settingsMain).queryByRole('button', { name: '数据迁移' })).toBeNull();

    // 2. 群聊配置 → 编辑群 → 仅指定成员：输入下拉框仅显示名称、不显示 ID，支持选择和自定义输入
    fireEvent.click(screen.getByRole('button', { name: /群聊配置/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '仅指定成员' }));

    const combobox = within(dialog).getByRole('combobox', { name: '指定允许触发的群成员' });
    fireEvent.focus(combobox);

    const listbox = await within(dialog).findByRole('listbox', { name: '群成员列表' });
    const zhangOption = within(listbox).getByRole('option', { name: '张三' });
    expect(zhangOption.textContent).toBe('张三');
    expect(listbox.textContent).not.toContain('10001');
    expect(listbox.textContent).not.toContain('10002');

    // 选择「张三」并手动输入「王五」回车添加
    fireEvent.click(zhangOption);
    fireEvent.change(combobox, { target: { value: '王五' } });
    fireEvent.keyDown(combobox, { key: 'Enter' });

    fireEvent.click(within(dialog).getByRole('button', { name: /保存群配置/ }));
    await waitFor(() => {
      expect(api.upsertGroup).toHaveBeenCalledWith(expect.objectContaining({
        group: expect.objectContaining({
          directPermissionMode: 'allowlist',
          allowedUsers: ['10001', '王五'],
        }),
      }));
    });
  });
});
