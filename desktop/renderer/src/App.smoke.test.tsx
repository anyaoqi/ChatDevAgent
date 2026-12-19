import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    upsertConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    rebindConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    toggleConnectionEnabled: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteConnection: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    upsertGroup: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteGroup: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    upsertProject: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
    deleteProject: vi.fn().mockResolvedValue({ ok: true, config, backups: [], runtimeState }),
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

  it('无控制台报错遍历 7 个页面并支持向导弹窗打开/Esc 关闭', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const windowErrors: unknown[] = [];
    const onWinErr = (e: ErrorEvent) => windowErrors.push(e.error || e.message);
    window.addEventListener('error', onWinErr);

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /总览/ })).toBeTruthy();
      });

      const navLabels = [
        '连接管理',
        '平台机器人',
        '本地助手',
        '群聊配置',
        '项目管理',
        '系统设置',
        '总览',
      ];
      for (const label of navLabels) {
        const navBtn = screen.getByRole('button', { name: new RegExp(label) });
        fireEvent.click(navBtn);
        await waitFor(() => {
          expect(screen.queryByText(/页面渲染遇到意外错误/)).toBeNull();
          expect(document.querySelector('main')).toBeTruthy();
        });
      }

      // 在总览页点击「编辑连接」打开连接向导弹窗并断言 dialog + Esc 关闭
      fireEvent.click(screen.getByRole('button', { name: /编辑连接/ }));
      await waitFor(() => {
        expect(screen.getByRole('dialog')).toBeTruthy();
        expect(document.querySelector('.modal-backdrop')).toBeTruthy();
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
});
