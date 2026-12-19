import type { SupervisorStatus } from '../types/desktop';

export const STATUS_META: Record<
  SupervisorStatus,
  { label: string; tone: 'ok' | 'warn' | 'danger' | 'info' | 'neutral' }
> = {
  running: { label: '运行中', tone: 'ok' },
  starting: { label: '启动中', tone: 'info' },
  restarting: { label: '重启中', tone: 'info' },
  draining: { label: '排空中', tone: 'warn' },
  unconfigured: { label: '未配置', tone: 'neutral' },
  config_error: { label: '配置异常', tone: 'danger' },
  port_conflict: { label: '端口被占用', tone: 'warn' },
  start_failed: { label: '启动失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'neutral' },
};

export function StatusPill({
  status,
  pendingRestart = false,
  compact = false,
}: {
  status: SupervisorStatus;
  pendingRestart?: boolean;
  compact?: boolean;
}) {
  const meta = STATUS_META[status] || { label: status, tone: 'neutral' };
  const toneClass = meta.tone === 'neutral' ? '' : meta.tone;
  const dotLiveClass = status === 'running' ? 'live' : '';
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className={`pill ${toneClass} ${compact ? 'pill-compact' : ''}`}>
        <span className={`pill-dot ${dotLiveClass}`} />
        {meta.label}
      </span>
      {!compact && pendingRestart && (
        <span className="pill warn">已保存，待重启</span>
      )}
    </span>
  );
}
