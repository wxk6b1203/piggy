// @vitest-environment jsdom
/**
 * 输入卡高度（2026-12-10 用户要求）：
 *   · 顶边把手向上拖 = 输入框变高，向下拖 = 变矮；
 *   · 拖拽高度收在 [36, 336]；自动档按内容长到 **8 行**（196px），超过才滚动；
 *   · 双击恢复自动高度（回到 scrollHeight 驱动）。
 *
 * 组件的拖拽用指针事件驱动；jsdom 没有 `setPointerCapture`，组件里是可选调用，
 * 所以这里直接把 `pointerdown/move/up` 派发到把手上即可。jsdom 也没有布局，
 * 自动增高用可写的 `scrollHeight` 伪造。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@/lib/mockBackend', () => ({ isMock: false, mockInvoke: vi.fn(), mockOn: vi.fn() }));
vi.mock('@/lib/feedback', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn() },
  FeedbackBridge: () => null,
  confirm: vi.fn(),
}));

import { SessionWorkspaceComposer } from '@/features/chat/Composer';
import {
  autoComposerInputHeight,
  COMPOSER_INPUT_AUTO_MAX_H,
  COMPOSER_INPUT_MAX_H,
  COMPOSER_INPUT_MIN_H,
  clampComposerInputHeight,
  resizeComposerInputHeight,
} from '@/lib/composerSize';
import { useMessages } from '@/stores/messages';
import { useQueue } from '@/stores/queue';
import { domContainer, mountDom, unmountDom } from './dom-render';

const TAB = 't-resize';

function input(): HTMLTextAreaElement {
  const el = domContainer().querySelector('.pg-composer-input');
  if (!el) throw new Error('找不到输入框');
  return el as HTMLTextAreaElement;
}

function handle(): HTMLElement {
  const el = domContainer().querySelector('[data-composer-resize]');
  if (!el) throw new Error('找不到拖拽把手');
  return el as HTMLElement;
}

/** 派发一个指针事件（jsdom 没有 PointerEvent 构造器，MouseEvent 带同名字段就够 React 用）。 */
async function pointer(type: string, clientY: number): Promise<void> {
  await act(async () => {
    handle().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY }));
    await Promise.resolve();
  });
}

/** 输入文本：受控输入必须用原生 setter 绕过 React 的 value tracker。 */
async function type(value: string): Promise<void> {
  const el = input();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  invokeMock.mockImplementation(async (name: string) => {
    if (name === 'pi_get_commands') return { commands: [] };
    return {};
  });
  useQueue.setState({ tabs: {} });
  useMessages.setState({ tabs: {} });
  useMessages.getState().ensure(TAB);
  mountDom(<SessionWorkspaceComposer tabId={TAB} />);
});

afterEach(async () => {
  await unmountDom();
});

describe('composerSize（纯函数）', () => {
  it('向上拖变高、向下拖变矮（deltaY 向下为正）', () => {
    expect(resizeComposerInputHeight(100, -40)).toBe(140);
    expect(resizeComposerInputHeight(100, 40)).toBe(60);
  });

  it('拖拽上限 336 / 下限 36，NaN 退回最小值', () => {
    expect(resizeComposerInputHeight(300, -10_000)).toBe(COMPOSER_INPUT_MAX_H);
    expect(resizeComposerInputHeight(50, 10_000)).toBe(COMPOSER_INPUT_MIN_H);
    expect(clampComposerInputHeight(Number.NaN)).toBe(COMPOSER_INPUT_MIN_H);
    expect(clampComposerInputHeight(Number.POSITIVE_INFINITY)).toBe(COMPOSER_INPUT_MIN_H);
  });

  it('自动增高上限是 8 行（196px），不是拖拽上限 336', () => {
    expect(COMPOSER_INPUT_AUTO_MAX_H).toBe(196);
    expect(autoComposerInputHeight(0)).toBe(COMPOSER_INPUT_MIN_H);
    expect(autoComposerInputHeight(100)).toBe(100);
    expect(autoComposerInputHeight(10_000)).toBe(COMPOSER_INPUT_AUTO_MAX_H);
    expect(autoComposerInputHeight(Number.NaN)).toBe(COMPOSER_INPUT_MIN_H);
  });
});

describe('输入卡顶边拖拽', () => {
  it('向上拖 → 写内联高度；继续拖不会超过 336', async () => {
    // 自动档在 jsdom 里量到 0 → 落到最小高度 36
    expect(input().style.height).toBe(`${COMPOSER_INPUT_MIN_H}px`);
    // jsdom 里 getBoundingClientRect 是 0 → 起点退回最小高度 36
    await pointer('pointerdown', 300);
    await pointer('pointermove', 200);
    expect(input().style.height).toBe('136px');

    await pointer('pointermove', -10_000);
    expect(input().style.height).toBe(`${COMPOSER_INPUT_MAX_H}px`);
    await pointer('pointerup', -10_000);
    // 松手后高度保持（用户拖出来的尺寸不该自己弹回去）
    expect(input().style.height).toBe(`${COMPOSER_INPUT_MAX_H}px`);
  });

  it('向下拖变矮，但不会低于 36', async () => {
    await pointer('pointerdown', 100);
    await pointer('pointermove', 100 - 200); // 先把高度拉高到 236
    expect(input().style.height).toBe('236px');
    await pointer('pointermove', 100 + 10_000);
    expect(input().style.height).toBe(`${COMPOSER_INPUT_MIN_H}px`);
    await pointer('pointerup', 100 + 10_000);
  });

  it('双击恢复自动高度（回到 scrollHeight 驱动）', async () => {
    await pointer('pointerdown', 300);
    await pointer('pointermove', 260);
    expect(input().style.height).toBe('76px');
    await pointer('pointerup', 260);

    await act(async () => {
      handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await Promise.resolve();
    });
    expect(input().style.height).toBe(`${COMPOSER_INPUT_MIN_H}px`);
  });

  it('键盘可达：↑ 变高、↓ 变矮', async () => {
    await act(async () => {
      handle().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
      await Promise.resolve();
    });
    // jsdom 量不到几何 → 从最小高度 36 起，↑ 加 16
    expect(input().style.height).toBe('52px');
    await act(async () => {
      handle().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
      await Promise.resolve();
    });
    expect(input().style.height).toBe('36px');
  });
});

describe('输入卡自动增高', () => {
  it('按 scrollHeight 长高，最多 8 行；超过之后才滚动', async () => {
    const el = input();
    let scroll = 300;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scroll });

    await type('一段很长、会折成很多行的文字');
    expect(el.style.height, '超过 8 行应当夹到 196px，而不是拖拽上限 336').toBe(
      `${COMPOSER_INPUT_AUTO_MAX_H}px`,
    );

    scroll = 100;
    await type('两行左右');
    expect(el.style.height, '内容变少时高度要跟着回落').toBe('100px');

    scroll = 0;
    await type('');
    expect(el.style.height).toBe(`${COMPOSER_INPUT_MIN_H}px`);
  });

  it('手动高度是下限：内容超过它时自动高度优先，内容变短后回到手动高度', async () => {
    const el = input();
    let scroll = 50;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scroll });

    await pointer('pointerdown', 300);
    await pointer('pointermove', 200);
    expect(el.style.height).toBe('136px');
    await type('手动高度内的内容');
    expect(el.style.height, '内容没超过手动高度时不该变').toBe('136px');

    scroll = 300;
    await type('很长很长\n'.repeat(20));
    expect(el.style.height, '内容超过手动高度时应当按自动高度长到 8 行').toBe(
      `${COMPOSER_INPUT_AUTO_MAX_H}px`,
    );

    scroll = 80;
    await type('短内容');
    expect(el.style.height, '内容缩回去后应当回到手动高度').toBe('136px');
  });
});
