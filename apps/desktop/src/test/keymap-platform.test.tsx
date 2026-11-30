// @vitest-environment jsdom
/**
 * 平台主键归一（docs/07 §1 / §3.5）。
 *
 * 用户 2026-11-30（Windows 真机）："ctrl+w 好像无法关闭，就是快捷键有点问题"。
 * 病根不在 Tauri 菜单（Windows 的默认菜单把 Close 绑在 Alt+F4，不抢 Ctrl+W），
 * 而在 `chordOf`：它把事件原样归一成 `ctrl+w`，而默认键位表写的是 `cmd+w`
 * （mac 的平台主键）—— 两边永远不相等，于是 Windows/Linux 上所有 `Cmd/Ctrl+X`
 * 一起静默失效。这组用例分两层钉住：两种平台的字符串口径 + 窗口 keydown 真的执行命令。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCommand } from '@/lib/commands';
import {
  chordOf,
  conflictsFor,
  displayChord,
  keysFor,
  normalizeChord,
  saveOverride,
  useKeymap,
} from '@/lib/keymap';
import { mountDom, unmountDom } from './dom-render';

/** jsdom 的 KeyboardEventInit 允许只给关心的字段；其余修饰键默认 false。 */
const ev = (key: string, mods: KeyboardEventInit = {}) =>
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });

function KeymapProbe({ mac }: { mac: boolean }) {
  useKeymap(mac);
  return null;
}

beforeEach(() => {
  localStorage.removeItem('pg.keymap');
  registerCommand({ id: 'tab.close', title: '关闭当前标签', category: '会话', run: () => {} });
});

afterEach(async () => {
  await unmountDom();
});

describe('平台主键（mac = ⌘ / 其他 = Ctrl）', () => {
  it('mac：⌘ 归 cmd，Ctrl 仍是独立的 ctrl（终端键 Ctrl+` 不受影响）', () => {
    expect(chordOf(ev('w', { metaKey: true }), true)).toBe('cmd+w');
    expect(chordOf(ev('w', { ctrlKey: true }), true)).toBe('ctrl+w');
    expect(chordOf(ev('`', { ctrlKey: true }), true)).toBe('ctrl+`');
    expect(displayChord('cmd+w', true)).toBe('⌘W');
    expect(displayChord('ctrl+`', true)).toBe('⌃`');
    expect(keysFor('panel.terminal', true), 'mac 的终端键是 Control，不是 ⌘').toBe('ctrl+`');
  });

  it('Windows/Linux：Ctrl 归一成 cmd —— 默认的 cmd+w / ctrl+` 都能对上', () => {
    expect(chordOf(ev('w', { ctrlKey: true }), false)).toBe('cmd+w');
    expect(chordOf(ev('`', { ctrlKey: true }), false)).toBe('cmd+`');
    expect(normalizeChord('ctrl+`', false)).toBe('cmd+`');
    expect(keysFor('tab.close', false)).toBe('cmd+w');
    expect(keysFor('panel.terminal', false)).toBe('cmd+`');
  });

  it('Windows/Linux：冲突检测按物理键算（ctrl+w 与 cmd+w 是同一个键）', () => {
    expect(conflictsFor('ctrl+w', undefined, false)).toContain('tab.close');
  });

  it('Windows/Linux：显示仍是 Ctrl，不是 ⌘', () => {
    expect(displayChord('cmd+w', false)).toBe('Ctrl+W');
    expect(displayChord(keysFor('tab.close', false)!, false)).toBe('Ctrl+W');
    expect(displayChord(keysFor('panel.terminal', false)!, false)).toBe('Ctrl+`');
  });

  it('改绑存进 localStorage 后读出来仍是同一口径', () => {
    saveOverride('tab.close', 'ctrl+shift+q');
    expect(keysFor('tab.close', false)).toBe('cmd+shift+q');
  });

  it('Windows/Linux：Ctrl+W 按下真的执行 tab.close（不只是字符串相等）', () => {
    const run = vi.fn();
    registerCommand({ id: 'tab.close', title: '关闭当前标签', category: '会话', run });
    mountDom(<KeymapProbe mac={false} />);
    const e = ev('w', { ctrlKey: true });
    window.dispatchEvent(e);
    expect(run).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented, '匹配到命令后必须 preventDefault（别让 WebView 再处理一遍）').toBe(true);
  });

  it('mac 上 Ctrl+W 不会误触发 tab.close（两个键必须分开）', () => {
    const run = vi.fn();
    registerCommand({ id: 'tab.close', title: '关闭当前标签', category: '会话', run });
    mountDom(<KeymapProbe mac />);
    window.dispatchEvent(ev('w', { ctrlKey: true }));
    expect(run).not.toHaveBeenCalled();
    window.dispatchEvent(ev('w', { metaKey: true }));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
