// @vitest-environment jsdom
/**
 * 「已编辑 N 个文件」卡片只属于**已经结束的回合**（docs/12 §3.5，2026-12-10 用户报）。
 *
 * 症状：回答还在流的时候，卡片先冒出来（钉在当时的最后一行），随后新行继续往下长，
 * 于是它看起来"夹在对话中间"。卡片是回合尾摘要，判据必须是**这一轮 closed**，
 * 而不是"这个标签还在 streaming"——前一秒才结束的回合即使后面还有一轮在跑，也该显示。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async () => () => {},
}));
vi.mock('@/lib/mockBackend', () => ({ isMock: false, mockInvoke: vi.fn(), mockOn: vi.fn() }));
vi.mock('@/lib/feedback', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  FeedbackBridge: () => null,
  confirm: vi.fn(),
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => string | number }) => ({
    getTotalSize: () => count * 88,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 88, size: 88 })),
    getOffsetForIndex: (index: number) => [index * 88] as const,
    measureElement: () => {},
    measure: () => {},
    scrollRect: { width: 0, height: 400 },
    scrollToIndex: vi.fn(),
  }),
}));

import { Transcript } from '@/features/chat/Transcript';
import { useAppConfig } from '@/stores/appConfig';
import { useMessages } from '@/stores/messages';
import { useTabs } from '@/stores/tabs';
import { mountDom, unmountDom, domContainer } from './dom-render';

const TAB = 'tab-changed';
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const cards = () => domContainer().querySelectorAll('[data-changed-files]');

/** 一条带 `edit` 工具调用的助手消息（卡片的数据源是调用参数里的 path）。 */
const editRow = (callId: string, path: string, ts: number) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id: callId, name: 'edit', arguments: { path, edits: [] } }],
  timestamp: ts,
});
/** 一条 `write` 调用：pi 的结果没有 details.patch，卡片靠 content 合成"全部新增"。 */
const writeRow = (callId: string, path: string, content: string, ts: number) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id: callId, name: 'write', arguments: { path, content } }],
  timestamp: ts,
});
const writeResult = (callId: string, path: string, ts: number) => ({
  role: 'toolResult',
  toolCallId: callId,
  toolName: 'write',
  content: [{ type: 'text', text: `Successfully wrote to ${path}` }],
  isError: false,
  timestamp: ts,
});
const answer = (text: string, ts: number) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: ts,
});
const question = (text: string, ts: number) => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: ts,
});

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async () => ({}));
  useMessages.setState({ tabs: {} });
  useTabs.setState({
    tabs: { [TAB]: { tabId: TAB, sessionFile: '/tmp/changed.jsonl', cwd: '/tmp', workerState: 'ready' } } as never,
    order: [TAB],
    activeTabId: TAB,
    unread: {},
    banner: null,
  });
  useAppConfig.setState({ railPlacement: 'off', transcriptDetail: 'standard', loaded: true });
});
afterEach(async () => {
  await unmountDom();
});

async function mount(rows: unknown[], streaming: boolean) {
  useMessages.getState().hydrate(TAB, rows as never[]);
  useMessages.setState((s) => {
    s.tabs[TAB]!.streaming = streaming;
    return s;
  });
  mountDom(<Transcript tabId={TAB} />);
  await flush();
}

describe('「已编辑 N 个文件」卡片的出现时机', () => {
  it('正在进行的那一轮：有 edit 调用也不画卡片', async () => {
    await mount([question('改一下', 1), editRow('c1', 'src/a.ts', 2), answer('改好了', 3)], true);
    expect(cards(), '正在跑的那一轮不该出现回合尾卡片').toHaveLength(0);
  });

  it('这一轮结束后才出现（哪怕后面还有一轮在跑）', async () => {
    await mount(
      [
        question('第一轮', 1),
        editRow('c1', 'src/a.ts', 2),
        answer('第一轮改好了', 3),
        question('第二轮', 4),
        { ...editRow('c2', 'src/b.ts', 5), live: [] },
      ],
      true,
    );
    expect(cards(), '已经结束的第一轮应当有卡片').toHaveLength(1);
    expect(domContainer().textContent).toContain('已编辑 1 个文件');
    expect(domContainer().textContent).toContain('src/a.ts');
    /* live 行自己的工具行里会出现 `src/b.ts`（那是过程，不是卡片）：
       这条断言只看卡片内部，确认正在跑的那一轮的文件没有被提前收进回合尾。 */
    expect(cards()[0]!.textContent, '正在跑的那一轮的文件不该提前出现在卡片里').not.toContain('src/b.ts');
  });

  it('write 没有 details.patch 也显示写入行数（用户报的"总结卡片 diff 没显示"）', async () => {
    await mount(
      [
        question('生成 DTO', 1),
        writeRow('w1', 'src/dto/AsyncTaskDTO.java', 'class A {\n  int x;\n}\n', 2),
        writeResult('w1', 'src/dto/AsyncTaskDTO.java', 3),
        answer('生成好了', 4),
      ],
      false,
    );
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.textContent).toContain('src/dto/AsyncTaskDTO.java');
    expect(cards()[0]!.textContent, 'write 的写入行数没进卡片').toContain('+3');
    expect(cards()[0]!.querySelector('.pg-cf-row')!.getAttribute('title')).toContain('write 写入');
  });

  it('整轮结束（streaming=false）后卡片出现', async () => {
    await mount([question('改一下', 1), editRow('c1', 'src/a.ts', 2), answer('改好了', 3)], false);
    expect(cards()).toHaveLength(1);
    expect(domContainer().textContent).toContain('已编辑 1 个文件');
  });
});
