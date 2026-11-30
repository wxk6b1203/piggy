/**
 * KeymapService（docs/07 §1）：chord 匹配 + 用户覆盖（localStorage）+ 冲突检测。
 * M1：单键组合（Cmd/Ctrl/Alt/Shift + key）；序列键 = M2。
 */
import { useEffect } from 'react';
import { allCommands, getCommand } from '@/lib/commands';
import { useTabs } from '@/stores/tabs';
import { isMock } from '@/lib/mockBackend';

export const DEFAULT_KEYS: Record<string, string> = {
  'palette.open': 'cmd+k',
  'settings.open': 'cmd+,',
  'session.new': 'cmd+n',
  'tab.close': 'cmd+w',
  'sidebar.toggle': 'cmd+b',
  'rightpanel.toggle': 'cmd+\\',
  'theme.toggle': 'cmd+shift+t',
  'model.pick': 'cmd+l',
  'thinking.cycle': 'cmd+e',
  'session.search': 'cmd+shift+f',
  'session.compact': 'cmd+shift+k',
  'panel.terminal': 'ctrl+`',
  'bash.toggle': 'cmd+j',
  'help.shortcuts': 'cmd+/',
};

const LS_KEY = 'pg.keymap';

/**
 * 平台主键（`cmd` = macOS 的 ⌘ / Windows & Linux 的 Ctrl）。
 *
 * 默认键位表、命令注册里的 `keys`、localStorage 里的用户覆盖**一律按 `cmd` 写**；
 * `chordOf` 与 `keysFor` 负责把两边归一到同一口径，`displayChord` 再把它显示成
 * 当前平台的按键名。这样 Windows/Linux 上按 Ctrl+W 产生的是 `cmd+w`，能匹配
 * `tab.close` 的默认键位（此前事件侧原样产出 `ctrl+w`，与键位表永远不等 ——
 * 所有 `Cmd/Ctrl+X` 在 Windows 上一起静默失效，2026-11-30 用户报 Ctrl+W 关不了标签）。
 */
const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);

/**
 * 把键位字符串归一到 `cmd` 主键口径。
 *
 * 非 mac 上 Ctrl 就是平台主键，`ctrl+` 与 `cmd+` 是同一个物理按键，统一写成 `cmd+`
 * （mac 上两者是独立按键：⌘ 是 cmd，Ctrl+` 仍是 ctrl —— 终端键不变）。
 */
export function normalizeChord(chord: string, mac = isMac): string {
  if (mac) return chord;
  return chord
    .split('+')
    .map((p) => (p === 'ctrl' ? 'cmd' : p))
    .join('+');
}

export function loadOverrides(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}');
  } catch {
    return {};
  }
}

export function saveOverride(commandId: string, chord: string | null): void {
  const all = loadOverrides();
  if (chord === null) delete all[commandId];
  else all[commandId] = normalizeChord(chord);
  localStorage.setItem(LS_KEY, JSON.stringify(all));
}

/** 命令的当前生效键位（已是 `cmd` 主键口径，可直接与 `chordOf` 的结果比较） */
export function keysFor(commandId: string, mac = isMac): string | undefined {
  const chord = loadOverrides()[commandId] ?? DEFAULT_KEYS[commandId];
  return chord === undefined ? undefined : normalizeChord(chord, mac);
}

/** 冲突检测：同一 chord 被多个命令占用（除自身） */
export function conflictsFor(chord: string, exceptCommandId?: string, mac = isMac): string[] {
  const target = normalizeChord(chord, mac);
  const owners: string[] = [];
  for (const c of allCommands()) {
    if (c.id === exceptCommandId) continue;
    if (keysFor(c.id, mac) === target) owners.push(c.id);
  }
  return owners;
}

/** KeyboardEvent → 规范 chord（mac: ⌘ = cmd、Ctrl 仍是 ctrl；win/linux: Ctrl = cmd） */
export function chordOf(e: KeyboardEvent, mac = isMac): string {
  const parts: string[] = [];
  const push = (p: string) => {
    if (!parts.includes(p)) parts.push(p);
  };
  if (e.metaKey) push('cmd');
  if (e.ctrlKey) push(mac ? 'ctrl' : 'cmd');
  if (e.altKey) push('alt');
  if (e.shiftKey) push('shift');
  let key = e.key.toLowerCase();
  if (key === ' ') key = 'space';
  if (key === 'escape') key = 'esc';
  push(key);
  return normalizeChord(parts.join('+'), mac);
}

export function displayChord(chord: string, mac = isMac): string {
  const parts = chord.split('+').map((p) => {
    if (p === 'cmd') return mac ? '⌘' : 'Ctrl';
    if (p === 'ctrl') return mac ? '⌃' : 'Ctrl';
    if (p === 'alt') return mac ? '⌥' : 'Alt';
    if (p === 'shift') return '⇧';
    return p.toUpperCase();
  });
  return parts.join(mac ? '' : '+');
}

function isEditable(t: EventTarget | null): boolean {
  return (
    t instanceof HTMLElement &&
    (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
  );
}

/** 全局 keydown 分发（App 挂载一次；带修饰键的组合在输入框内也生效） */
export function useKeymap(mac = isMac) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const chord = chordOf(e, mac);
      const hasMod = chord.includes('cmd+') || chord.includes('ctrl+');
      if (!hasMod && isEditable(e.target)) return;
      for (const c of allCommands()) {
        if (keysFor(c.id, mac) === chord) {
          if (isMock) console.debug('[keymap]', chord, '->', c.id);
          e.preventDefault();
          void getCommand(c.id)?.run({ activeTabId: useTabs.getState().activeTabId });
          return;
        }
      }
      if (isMock && chord.startsWith('cmd+')) console.debug('[keymap]', chord, '-> (无匹配命令)');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mac]);
}
