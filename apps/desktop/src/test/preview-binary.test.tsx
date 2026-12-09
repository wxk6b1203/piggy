// @vitest-environment jsdom
/**
 * 二进制文件预览（2026-12-10 用户要求："识别不要打开纯二进制的文件"）。
 *
 * 真机侧 `fs_preview_read` 认出二进制后返回 `binary: true`（不返回内容）；
 * 前端**不能**再把它塞进 Monaco（那只会得到乱码或一行读取失败），而是画一块占位：
 * 说清"这是二进制、为什么、多大"，把"真的要看"导向右上角的「打开方式」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));
vi.mock('@/lib/mockBackend', () => ({ isMock: false, mockInvoke: vi.fn(), mockOn: vi.fn() }));
vi.mock('@/lib/feedback', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  FeedbackBridge: () => null,
  confirm: vi.fn(),
}));
vi.mock('@/features/preview/OpenPathAction', () => ({ OpenPathAction: () => null }));

/** Monaco 是重资产：这条用例只关心"有没有被创建"，用一个可断言的哨兵替身。 */
vi.mock('@/features/common/MonacoHost', () => ({
  MonacoHost: ({ value }: { value: string }) => <div data-fake-monaco>{value}</div>,
}));

import { FilePreview } from '@/features/preview/FilePreview';
import { domContainer, mountDom, unmountDom } from './dom-render';

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (name: string) => {
    if (name === 'fs_preview_read') {
      return {
        path: '/tmp/A.class',
        size: 4096,
        lines: 0,
        content: '',
        binary: true,
        binaryReason: 'nul',
        mtimeMs: 1,
      };
    }
    return {};
  });
});
afterEach(async () => {
  await unmountDom();
});

describe('二进制文件预览', () => {
  it('不创建 Monaco、不显示乱码，画"二进制文件"占位并说明原因', async () => {
    mountDom(<FilePreview path="/tmp/A.class" />);
    await flush();

    const box = domContainer().querySelector('[data-preview-binary]');
    expect(box, '没有画二进制占位').toBeTruthy();
    expect(box!.textContent).toContain('二进制文件');
    expect(box!.textContent).toContain('NUL');
    expect(box!.textContent).toContain('4.0 KB');
    expect(domContainer().querySelector('[data-fake-monaco]'), '二进制不该交给 Monaco').toBeNull();
    // 语言条也别谎称是文本
    expect(domContainer().querySelector('.pg-preview-lang')!.textContent).toBe('二进制');
  });
});
