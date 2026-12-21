import type { ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { AppUpdateState } from '../types/desktop';
import { Modal } from './Controls';

interface UpdateModalProps {
  open: boolean;
  appVersion: string;
  state: AppUpdateState | null;
  busy: boolean;
  onClose: () => void;
  onCheck: () => void;
  onDownload: () => void;
  onCancelDownload: () => void;
  onInstall: () => void;
  onIgnore: (version: string) => void;
  onOpenReleasePage: () => void;
  onOpenChangelog: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      out.push(text.slice(lastIdx, match.index));
    }
    if (match[1] !== undefined) {
      out.push(<code key={`${keyPrefix}-c-${idx++}`} className="update-md-code">{match[1]}</code>);
    } else if (match[2] !== undefined) {
      out.push(<strong key={`${keyPrefix}-b-${idx++}`}>{match[2]}</strong>);
    } else if (match[3] !== undefined) {
      out.push(<span key={`${keyPrefix}-l-${idx++}`} className="update-md-link">{match[3]}</span>);
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < text.length) {
    out.push(text.slice(lastIdx));
  }
  return out;
}

function ReleaseNotesMarkdown({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={`code-${i}`} className="update-md-pre">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    if (/^-{3,}$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="update-md-hr" />);
      i++;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(
        <div key={`h-${i}`} role="heading" aria-level={Math.min(level + 2, 6)} className={`update-md-h update-md-h${level}`}>
          {renderInlineMarkdown(headingMatch[2].trim(), `h-${i}`)}
        </div>,
      );
      i++;
      continue;
    }

    if (trimmed.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        quoteLines.push(lines[i].trim().slice(2));
        i++;
      }
      blocks.push(
        <blockquote key={`q-${i}`} className="update-md-quote">
          {renderInlineMarkdown(quoteLines.join(' '), `q-${i}`)}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: Array<{ indent: number; text: string; lineIdx: number }> = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const m = /^(\s*)[-*]\s+(.+)$/.exec(lines[i]);
        if (m) items.push({ indent: m[1].length, text: m[2].trim(), lineIdx: i });
        i++;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="update-md-list">
          {items.map((item) => (
            <li
              key={`li-${item.lineIdx}`}
              className={item.indent >= 2 ? 'update-md-subitem' : undefined}
            >
              {renderInlineMarkdown(item.text, `li-${item.lineIdx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ text: string; lineIdx: number }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const m = /^\s*\d+\.\s+(.+)$/.exec(lines[i]);
        if (m) items.push({ text: m[1].trim(), lineIdx: i });
        i++;
      }
      blocks.push(
        <ol key={`ol-${i}`} className="update-md-list ordered">
          {items.map((item) => (
            <li key={`oli-${item.lineIdx}`}>
              {renderInlineMarkdown(item.text, `oli-${item.lineIdx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !lines[i].trim().startsWith('```')
      && !/^#{1,4}\s+/.test(lines[i].trim())
      && !/^-{3,}$/.test(lines[i].trim())
      && !lines[i].trim().startsWith('> ')
      && !/^\s*[-*]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <p key={`p-${i}`} className="update-md-p">
        {renderInlineMarkdown(paraLines.join(' '), `p-${i}`)}
      </p>,
    );
  }

  return <div className="update-notes-md">{blocks}</div>;
}

export function UpdateModal({
  open,
  appVersion,
  state,
  busy,
  onClose,
  onCheck,
  onDownload,
  onCancelDownload,
  onInstall,
  onIgnore,
  onOpenReleasePage,
  onOpenChangelog,
}: UpdateModalProps) {
  const status = state?.status || 'idle';
  const currentVer = state?.currentVersion || appVersion;
  const latestVer = state?.latestVersion || '';
  const isDownloading = status === 'downloading';
  const isDownloaded = status === 'downloaded';
  const isAvailable = status === 'available';
  const isChecking = status === 'checking';
  const isUpToDate = status === 'up-to-date';
  const isError = status === 'error';
  const percent = state?.progress?.percent ?? 0;
  const transferred = state?.progress?.transferred ?? 0;
  const total = state?.progress?.total || state?.assetSize || 0;
  const publishedText = formatDate(state?.publishedAt || '');
  const hasInstaller = Boolean(state?.assetUrl && state?.assetName);

  const titleText = isDownloaded
    ? '更新已就绪'
    : isDownloading
      ? '正在下载新版本'
      : isAvailable
        ? '发现新版本'
        : isChecking
          ? '正在检查更新'
          : isUpToDate
            ? '当前已是最新版本'
            : '应用版本更新';

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeOnBackdrop={!isDownloading}
      title={
        <>
          <ArrowUp size={16} style={{ color: isDownloaded ? 'var(--ok)' : 'var(--info)' }} />
          {titleText}
        </>
      }
    >
      <div className="modal-body stack-sm">
        <div className="update-version-banner">
          <div className="row" style={{ gap: 8 }}>
            <span className="pill mono">v{currentVer}</span>
            {latestVer && latestVer !== currentVer && (
              <>
                <ArrowRight size={14} className="muted" />
                <span className={`pill mono ${isDownloaded ? 'ok' : 'info'}`}>v{latestVer}</span>
              </>
            )}
          </div>
          <div className="row" style={{ gap: 8 }}>
            {publishedText && <span className="muted mono" style={{ fontSize: 11.5 }}>{publishedText}</span>}
            {state?.assetSize ? (
              <span className="muted mono" style={{ fontSize: 11.5 }}>{formatBytes(state.assetSize)}</span>
            ) : null}
          </div>
        </div>

        {isChecking && (
          <div className="update-status-row muted">
            <RefreshCw size={14} className="conn-test-spin" />
            <span>正在连接 GitHub Releases 检测最新版本...</span>
          </div>
        )}

        {isUpToDate && (
          <div className="alert ok" style={{ padding: '10px 12px' }}>
            <div className="row" style={{ gap: 8 }}>
              <CheckCircle2 size={15} />
              <span>当前运行的 ChatBotLink（鹊桥）v{currentVer} 已是最新正式版本。</span>
            </div>
          </div>
        )}

        {(isError || state?.error) && (
          <div className="alert danger" style={{ padding: '10px 12px' }}>
            <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
              <AlertTriangle size={15} style={{ marginTop: 2 }} />
              <span>{state?.error || '检查更新失败，请稍后重试。'}</span>
            </div>
          </div>
        )}

        {isDownloading && (
          <div className="stack-xs">
            <div className="row-between" style={{ fontSize: 12 }}>
              <span className="secondary">正在下载 {state?.assetName || '安装包'}...</span>
              <span className="mono muted">
                {percent}%{total > 0 ? ` · ${formatBytes(transferred)} / ${formatBytes(total)}` : ''}
              </span>
            </div>
            <div className="update-progress-track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
              <div className="update-progress-fill" style={{ width: `${Math.max(4, percent)}%` }} />
            </div>
          </div>
        )}

        {isDownloaded && (
          <div className="alert ok" style={{ padding: '10px 12px' }}>
            <div className="stack-xs">
              <div className="row" style={{ gap: 8 }}>
                <ShieldCheck size={15} />
                <strong>
                  安装包已下载完成{state?.checksumVerified ? '，并通过 SHA-256 完整性校验' : ''}
                </strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                点击「立即安装并重启」将先安全停止后台服务，再启动新版安装程序；你的全部本地配置、密钥与历史记录将完整保留。
              </div>
            </div>
          </div>
        )}

        {state?.releaseNotes && (isAvailable || isDownloading || isDownloaded) && (
          <div className="stack-xs">
            <div className="row-between">
              <span className="muted" style={{ fontSize: 12, fontWeight: 600 }}>更新说明</span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={onOpenChangelog}
              >
                完整更新日志 <ExternalLink size={12} />
              </button>
            </div>
            <div className="update-notes-box">
              <ReleaseNotesMarkdown content={state.releaseNotes} />
            </div>
          </div>
        )}

        {isAvailable && !hasInstaller && (
          <div className="alert warn" style={{ padding: '10px 12px', fontSize: 12.5 }}>
            该 Release 暂未检测到适配的 Windows 安装包，请点击下方「查看 Release」前往 GitHub 手动下载。
          </div>
        )}
      </div>

      <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
        <div className="row" style={{ gap: 6 }}>
          {isAvailable && latestVer && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => {
                onIgnore(latestVer);
                onClose();
              }}
            >
              忽略此版本
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onOpenReleasePage}
          >
            <ExternalLink size={13} /> GitHub Release
          </button>
        </div>

        <div className="row" style={{ gap: 8 }}>
          {isDownloading ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onCancelDownload}
            >
              <X size={13} /> 取消下载
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onClose}
            >
              稍后
            </button>
          )}

          {isDownloaded && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={onInstall}
            >
              <ArrowUp size={13} /> 立即安装并重启
            </button>
          )}

          {isAvailable && hasInstaller && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={onDownload}
            >
              <Download size={13} /> 立即下载更新
            </button>
          )}

          {(isUpToDate || isError || status === 'idle') && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isChecking || busy}
              onClick={onCheck}
            >
              <RefreshCw size={13} /> 重新检查
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
