import type { ConfigurationSnapshot, ConnectionView, DiscoveredToolsResult, PublicTunnelItem } from './types/desktop';

export const PLATFORM_LABELS = {
  'weaver-oa': '泛微 OA',
  dingtalk: '钉钉',
  feishu: '飞书',
  wecom: '企业微信',
  wechat: '微信',
};
export type PlatformId = keyof typeof PLATFORM_LABELS;

export const toolNames: Record<string, string> = {
  mira: 'Mira', openbot: 'OpenBot', orca: 'Orca', openmausbot: 'OpenMausBot',
};

export function platforms(config: ConfigurationSnapshot): PlatformId[] {
  const ids = config.system.channels.filter((id): id is PlatformId => Object.hasOwn(PLATFORM_LABELS, id));
  return config.hasAnyConfigFile ? ids : Object.keys(PLATFORM_LABELS) as PlatformId[];
}

// 仅过滤展示。向导、设置和写入校验始终使用完整配置，避免覆盖隐藏的连接。
export function activeView(config: ConfigurationSnapshot): ConfigurationSnapshot {
  const enabled = new Set(config.system.channels);
  const connections = config.connections.flatMap(c => {
    const primaryChannel = enabled.has(c.primaryChannel) ? c.primaryChannel
      : config.system.channels.find(id => c.channelBindings[id]);
    if (!primaryChannel) return [];
    return [{ ...c, primaryChannel, linkedGroups: c.linkedGroups.filter(g => enabled.has(g.channel)) }];
  });
  return {
    ...config, connections,
    groups: config.groups.filter(g => enabled.has(g.channel)),
    issues: config.issues.filter(i => (
      i.scope !== 'project'
      && i.code !== 'UNKNOWN_PROJECT_REF'
      && (i.scope !== 'connection' || connections.some(c => c.id === i.target))
    )),
  };
}

export function normalizePublicBaseUrl(raw?: string): string {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export interface ResolvedCallbackUrl {
  url: string;
  baseUrl: string;
  path: string;
  source: 'public_config' | 'detected_tunnel' | 'lan_fallback';
  tunnelProvider?: string;
}

export function resolveOaCallbackUrl({
  publicBaseUrl,
  detectedTunnels,
  callbackIp,
  fallbackIp,
  port,
  webhookPath,
}: {
  publicBaseUrl?: string;
  detectedTunnels?: PublicTunnelItem[];
  callbackIp?: string;
  fallbackIp?: string;
  port: number | string;
  webhookPath?: string;
}): ResolvedCallbackUrl {
  const rawPath = String(webhookPath || '').trim() || '/callback';
  const cleanPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const configuredBase = normalizePublicBaseUrl(publicBaseUrl);
  if (configuredBase) {
    return {
      url: `${configuredBase}${cleanPath}`,
      baseUrl: configuredBase,
      path: cleanPath,
      source: 'public_config',
    };
  }
  const tunnel = (detectedTunnels || []).find((t) => t.matchesPort) || detectedTunnels?.[0];
  if (tunnel && normalizePublicBaseUrl(tunnel.url)) {
    const base = normalizePublicBaseUrl(tunnel.url);
    return {
      url: `${base}${cleanPath}`,
      baseUrl: base,
      path: cleanPath,
      source: 'detected_tunnel',
      tunnelProvider: tunnel.provider,
    };
  }
  const base = `http://${callbackIp || fallbackIp || '127.0.0.1'}:${port}`;
  return {
    url: `${base}${cleanPath}`,
    baseUrl: base,
    path: cleanPath,
    source: 'lan_fallback',
  };
}

export function getPlatformRobotName(conn: ConnectionView, channelId?: string): string {
  return conn.channelBindings[channelId || conn.primaryChannel]?.name || conn.name;
}

/**
 * 基于最新 config.connections 实时计算绑定到指定本地助手的连接列表（排除草稿未绑定项与指定连接本身），
 * 避免依赖上一次 discoverTools() 的过期缓存。
 */
export function findLocalBotBindings(
  connections: ConnectionView[],
  toolId: string,
  botId: string,
  excludeConnectionId = '',
): ConnectionView[] {
  const cleanTool = String(toolId || '').trim();
  const cleanBot = String(botId || '').trim();
  const cleanExclude = String(excludeConnectionId || '').trim();
  if (!cleanTool || !cleanBot) return [];
  return (connections || []).filter((c) => {
    if (!c || (cleanExclude && c.id === cleanExclude)) return false;
    return c.localTarget?.tool === cleanTool && String(c.localTarget?.botId || '').trim() === cleanBot;
  });
}

export function resolveLocalBotDisplay(
  discovered: DiscoveredToolsResult | null | undefined,
  toolId: string,
  botId?: string,
  botMode?: string,
): { name: string; id: string; toolLabel: string; matched: boolean } {
  const cleanId = String(botId || '').trim();
  const baseTool = toolNames[toolId] || toolId || '未指定';
  const modeLabel = toolId === 'mira'
    ? (botMode === 'chat' ? '聊天窗口' : botMode === 'session' ? '独立会话' : '')
    : '';
  const toolLabel = modeLabel ? `${baseTool} · ${modeLabel}` : baseTool;
  if (!cleanId) {
    return { name: '未指定', id: '', toolLabel, matched: false };
  }
  const tool = discovered?.tools
    ? (toolId === 'mira' ? discovered.tools.mira : toolId === 'openbot' ? discovered.tools.openbot : undefined)
    : undefined;
  const matchedBot = tool?.bots.find((b) => b.id === cleanId);
  const displayName = matchedBot?.name?.trim() || cleanId;
  return {
    name: displayName,
    id: cleanId,
    toolLabel,
    matched: Boolean(matchedBot?.name && matchedBot.name.trim() !== cleanId),
  };
}
