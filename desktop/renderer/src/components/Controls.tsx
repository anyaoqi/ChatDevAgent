import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Ellipsis, X, type LucideIcon } from 'lucide-react';

const escapeHandlers: Array<() => void> = [];

function onGlobalEscapeKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
  const top = escapeHandlers[escapeHandlers.length - 1];
  if (!top) return;
  e.preventDefault();
  top();
}

/**
 * 栈式 Esc 快捷键钩子，多弹窗叠加时仅关闭最顶层。
 */
export function useEscapeKey(enabled: boolean, onEscape: () => void) {
  const callbackRef = useRef(onEscape);
  callbackRef.current = onEscape;

  useEffect(() => {
    if (!enabled) return;
    const entry = () => callbackRef.current();
    if (escapeHandlers.length === 0) {
      window.addEventListener('keydown', onGlobalEscapeKeyDown);
    }
    escapeHandlers.push(entry);
    return () => {
      const idx = escapeHandlers.lastIndexOf(entry);
      if (idx >= 0) escapeHandlers.splice(idx, 1);
      if (escapeHandlers.length === 0) {
        window.removeEventListener('keydown', onGlobalEscapeKeyDown);
      }
    };
  }, [enabled]);
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * 弹窗焦点约束与关闭归位：打开时聚焦弹窗内部可交互控件，Tab 仅在弹窗内循环，关闭后恢复触发焦点。
 */
export function useModalFocusTrap(enabled: boolean, panelRef: { current: HTMLElement | null }) {
  useEffect(() => {
    if (!enabled) return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const getFocusable = () => {
      const root = panelRef.current;
      if (!root) return [];
      return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
        if (el === document.activeElement) return true;
        if (el.hasAttribute('hidden') || el.closest('[hidden], [aria-hidden="true"]')) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      });
    };

    const rafId = window.requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const items = getFocusable();
      if (items.length > 0) {
        items[0].focus();
      } else {
        root.setAttribute('tabindex', '-1');
        root.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const root = panelRef.current;
      if (!root) return;
      const items = getFocusable();
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [enabled, panelRef]);
}

interface IconButtonProps {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  compact?: boolean;
}

export function IconButton({ icon: Icon, label, onClick, danger, disabled, disabledHint, compact }: IconButtonProps) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!anchor) return;
    const hide = () => setAnchor(null);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [anchor]);

  const hint = disabled && disabledHint ? label + ' · ' + disabledHint : label;
  const halfWidth = Math.min(128, hint.length * 7 + 12);
  return (
    <button type="button" className={['icon-action', danger && 'destructive', compact && 'compact'].filter(Boolean).join(' ')}
      aria-label={label} aria-disabled={disabled || undefined}
      onMouseEnter={e => setAnchor(e.currentTarget.getBoundingClientRect())}
      onMouseLeave={() => setAnchor(null)}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setAnchor(e.currentTarget.getBoundingClientRect()); }}
      onBlur={() => setAnchor(null)}
      onKeyDown={e => { if (e.key === 'Escape') setAnchor(null); }}
      onClick={() => { if (!disabled) { setAnchor(null); onClick(); } }}>
      <Icon size={compact ? 13 : 16} aria-hidden="true" />
      {anchor && createPortal(
        <span role="tooltip" className="action-tip" style={{
          left: Math.max(halfWidth, Math.min(innerWidth - halfWidth, anchor.left + anchor.width / 2)),
          ...(anchor.top > 65 ? { bottom: innerHeight - anchor.top + 7 } : { top: anchor.bottom + 7 }),
        }}>{hint}</span>, document.body)}
    </button>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measureThumb = useCallback(() => {
    const idx = options.findIndex((opt) => opt.value === value);
    const wrap = wrapRef.current;
    const btn = idx >= 0 ? itemRefs.current[idx] : null;
    if (!wrap || !btn) {
      setThumb((prev) => (prev.ready ? { left: 0, width: 0, ready: false } : prev));
      return;
    }
    const left = btn.offsetLeft;
    const width = btn.offsetWidth;
    if (width > 0) {
      setThumb({ left, width, ready: true });
    }
  }, [options, value]);

  useLayoutEffect(() => {
    measureThumb();
  }, [measureThumb]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measureThumb());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measureThumb]);

  return (
    <div ref={wrapRef} className={`segmented ${thumb.ready ? 'has-thumb' : ''}`} role="group">
      {thumb.ready && (
        <span
          aria-hidden="true"
          className="segmented-thumb"
          style={{
            width: thumb.width,
            transform: `translateX(${thumb.left - 3}px)`,
          }}
        />
      )}
      {options.map((opt, idx) => (
        <button
          key={opt.value}
          ref={(el) => {
            itemRefs.current[idx] = el;
          }}
          aria-pressed={value === opt.value}
          type="button"
          disabled={disabled}
          className={`segmented-item ${value === opt.value ? 'active' : ''}`}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel || (checked ? '关闭' : '开启')}
      title={ariaLabel || (checked ? '关闭' : '开启')}
      disabled={disabled}
      className={`toggle-btn ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof window !== 'undefined' && typeof window.chatDevDesktop?.copyText === 'function') {
    try {
      const ok = await window.chatDevDesktop.copyText(text);
      if (ok) return true;
    } catch {
      // 主进程 IPC 失败时继续降级到浏览器剪贴板 API
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限受限时继续尝试 execCommand 降级
    }
  }
  if (typeof document !== 'undefined' && document.body) {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
      document.body.removeChild(textarea);
      if (copied) return true;
    } catch {
      // 忽略降级异常
    }
  }
  return false;
}

export function CopyButton({
  text,
  label = '复制',
  copiedLabel = '已复制',
  className = 'btn btn-sm',
  iconOnly = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  iconOnly?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  async function handleCopy() {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1600);
  }

  if (iconOnly) return <IconButton label={copied ? copiedLabel : label} icon={copied ? Check : Copy}
    onClick={() => void handleCopy()} disabled={!text} />;

  return (
    <button type="button" className={className} aria-label={label || '复制回调地址'} title={label || '复制回调地址'} onClick={() => void handleCopy()} disabled={!text}>
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? copiedLabel : label}
    </button>
  );
}

export function OptionCard({
  selected,
  disabled = false,
  title,
  badge,
  description,
  footer,
  onClick,
}: {
  selected: boolean;
  disabled?: boolean;
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      className={`option-card ${selected ? 'selected' : ''} ${disabled ? 'disabled' : ''}`}
      onClick={() => { if (!disabled) onClick(); }}
    >
      <div className="option-card-title">
        <span>{title}</span>
        {badge}
      </div>
      {description && <div className="option-card-desc">{description}</div>}
      {footer && <div style={{ marginTop: 4 }}>{footer}</div>}
    </button>
  );
}

export function ChipToggle({
  selected,
  label,
  onClick,
}: {
  selected: boolean;
  label: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`chip-toggle ${selected ? 'selected' : ''}`}
      onClick={onClick}
    >
      {selected && <Check size={13} />}
      {label}
    </button>
  );
}

export interface ModalProps {
  open: boolean;
  onClose?: () => void;
  title?: ReactNode;
  ariaLabel?: string;
  headerRight?: ReactNode;
  showCloseButton?: boolean;
  closeDisabled?: boolean;
  closeOnEscape?: boolean;
  closeOnBackdrop?: boolean;
  panelClassName?: string;
  backdropClassName?: string;
  backdropStyle?: CSSProperties;
  children: ReactNode;
}

/**
 * 统一模态弹窗容器：内置 role="dialog"、aria-labelledby / aria-label、
 * 栈式 Esc 关闭、Tab 焦点循环与关闭后焦点归位。
 */
export function Modal({
  open,
  onClose,
  title,
  ariaLabel,
  headerRight,
  showCloseButton = true,
  closeDisabled = false,
  closeOnEscape = true,
  closeOnBackdrop = false,
  panelClassName = '',
  backdropClassName = '',
  backdropStyle,
  children,
}: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const canClose = Boolean(onClose) && !closeDisabled;

  useEscapeKey(open && closeOnEscape && canClose, () => onClose?.());
  useModalFocusTrap(open, panelRef);

  if (!open) return null;

  const hasTitle = title !== undefined && title !== null;
  return (
    <div
      className={backdropClassName ? `modal-backdrop ${backdropClassName}` : 'modal-backdrop'}
      style={backdropStyle}
      onClick={closeOnBackdrop && canClose ? () => onClose?.() : undefined}
    >
      <div
        ref={panelRef}
        className={panelClassName ? `modal-panel ${panelClassName}` : 'modal-panel'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hasTitle ? titleId : undefined}
        aria-label={hasTitle ? undefined : ariaLabel}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {hasTitle && (
          <div className="card-header">
            <h3 id={titleId} className="card-title">{title}</h3>
            {headerRight}
            {showCloseButton && onClose && (
              <IconButton icon={X} label="关闭" disabled={closeDisabled} onClick={onClose} />
            )}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * 统一二次确认弹窗（替代浏览器原生 window.confirm，内置 Esc 与焦点管理）。
 */
export function ConfirmModal({
  open,
  title,
  description,
  detail,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: ReactNode;
  description: ReactNode;
  detail?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal open={open} onClose={onCancel} title={title} closeDisabled={busy}>
      <div className="modal-body stack-sm">
        <div>{description}</div>
        {detail && <div className="muted" style={{ fontSize: 12.5 }}>{detail}</div>}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
        <button
          type="button"
          className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

export interface ActionMenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  disabledHint?: string;
}

/**
 * 表格行次级操作下拉菜单（Portal 定位 + Esc / 外部点击收起）。
 */
export function ActionMenu({
  items,
  label = '更多操作',
}: {
  items: ActionMenuItem[];
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ right: number; top?: number; bottom?: number }>({ right: 16, top: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(open, close);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onViewportChange = () => setOpen(false);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [open]);

  function handleToggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const openUpward = window.innerHeight - rect.bottom < 180;
    setPos({
      right: Math.max(8, window.innerWidth - rect.right),
      ...(openUpward ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
    });
    setOpen(true);
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="icon-action"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className="action-menu-popover"
          style={{
            right: pos.right,
            ...(pos.top !== undefined ? { top: pos.top } : {}),
            ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
          }}
        >
          {items.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={`action-menu-item ${item.danger ? 'danger' : ''}`}
                onClick={() => {
                  if (item.disabled) return;
                  setOpen(false);
                  item.onClick();
                }}
              >
                {Icon && <Icon size={15} style={{ marginTop: 2 }} aria-hidden="true" />}
                <div>
                  <div>{item.label}</div>
                  {item.disabled && item.disabledHint && (
                    <div className="action-menu-hint">{item.disabledHint}</div>
                  )}
                </div>
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}
