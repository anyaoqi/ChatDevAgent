import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfirmModal, CopyButton, Modal } from './Controls';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function ModalHarness({
  closeDisabled = false,
  closeOnBackdrop = false,
}: {
  closeDisabled?: boolean;
  closeOnBackdrop?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>打开弹窗</button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="测试标题"
        closeDisabled={closeDisabled}
        closeOnBackdrop={closeOnBackdrop}
      >
        <div className="modal-body">
          <button type="button">内部按钮一</button>
          <button type="button">内部按钮二</button>
        </div>
      </Modal>
    </div>
  );
}

describe('Modal', () => {
  it('渲染正确的 dialog 无障碍属性并在打开/关闭时管理焦点', async () => {
    render(<ModalHarness />);
    const trigger = screen.getByRole('button', { name: '打开弹窗' });
    trigger.focus();

    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe('测试标题');

    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    // Tab 与 Shift+Tab 闭环循环
    const closeBtn = screen.getByRole('button', { name: '关闭' });
    const btn2 = screen.getByRole('button', { name: '内部按钮二' });

    btn2.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn);

    closeBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(btn2);

    // 按 Esc 关闭并归位焦点到触发按钮
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('双层嵌套弹窗按 Esc 仅关闭最顶层', () => {
    function Nested() {
      const [outer, setOuter] = useState(true);
      const [inner, setInner] = useState(true);
      return (
        <>
          <Modal open={outer} onClose={() => setOuter(false)} title="外层弹窗">
            <div>外层内容</div>
          </Modal>
          <Modal open={inner} onClose={() => setInner(false)} title="内层弹窗">
            <div>内层内容</div>
          </Modal>
        </>
      );
    }
    render(<Nested />);
    expect(screen.getAllByRole('dialog')).toHaveLength(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('内层弹窗')).toBeNull();
    expect(screen.getByText('外层弹窗')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closeDisabled 阻止 Esc 与遮罩点击关闭，closeOnBackdrop 控制遮罩点击', () => {
    const { rerender } = render(<ModalHarness closeDisabled closeOnBackdrop />);
    fireEvent.click(screen.getByRole('button', { name: '打开弹窗' }));

    const backdrop = document.querySelector('.modal-backdrop') as HTMLElement;
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(backdrop);
    expect(screen.getByRole('dialog')).toBeTruthy();

    rerender(<ModalHarness closeDisabled={false} closeOnBackdrop />);
    fireEvent.click(backdrop);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ConfirmModal', () => {
  it('触发确认/取消回调且 busy 时禁用交互', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const { rerender } = render(
      <ConfirmModal
        open
        title="确认删除"
        description="确定继续？"
        danger
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);

    rerender(
      <ConfirmModal
        open
        busy
        title="确认删除"
        description="确定继续？"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    expect((screen.getByRole('button', { name: '确认' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('CopyButton', () => {
  it('优先调用 Electron 主进程 copyText 复制，主进程不可用时降级到 navigator.clipboard 并在卸载时清理定时器', async () => {
    const copyText = vi.fn().mockResolvedValue(true);
    const prevDesktop = window.chatDevDesktop;
    window.chatDevDesktop = { ...(prevDesktop || {}), copyText } as typeof window.chatDevDesktop;

    try {
      const { unmount } = render(<CopyButton text="https://example.com/ipc-hook" label="复制 URL" />);
      fireEvent.click(screen.getByRole('button', { name: '复制 URL' }));

      await waitFor(() => {
        expect(copyText).toHaveBeenCalledWith('https://example.com/ipc-hook');
        expect(screen.getByRole('button').textContent).toContain('已复制');
      });
      unmount();
    } finally {
      window.chatDevDesktop = prevDesktop;
    }

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const clearSpy = vi.spyOn(window, 'clearTimeout');

    const { unmount } = render(<CopyButton text="https://example.com/hook" />);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('https://example.com/hook');
      expect(screen.getByRole('button').textContent).toContain('已复制');
    });

    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });
});
