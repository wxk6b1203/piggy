/**
 * 新建空白会话的「首轮结束后自动生成标题」（docs/03 §2.16，2026-12-10 用户要求）。
 *
 * 这里测的是**决策**，不是标题生成本身（那条路已有 `session-title.test.tsx`）：
 *   · 只对登记过的"新会话"生效；
 *   · 只认第一轮**正常完成**（失败/中止不生成，重试后的第一个成功回合再补）；
 *   · 用户已经改过名的不覆盖；
 *   · 设置里关掉就完全不动（显式入口仍可用，那是另一个函数）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));
vi.mock('@/lib/mockBackend', () => ({ isMock: false, mockInvoke: vi.fn(), mockOn: vi.fn() }));

import {
  forgetAutoTitleCandidate,
  installAutoTitleWatcher,
  markAutoTitleCandidate,
  maybeAutoTitle,
  resetAutoTitleForTest,
} from '@/lib/autoTitle';
import { useAppConfig } from '@/stores/appConfig';
import { useMessages } from '@/stores/messages';
import { useTabs } from '@/stores/tabs';

const TAB = 'tab-auto-title';
const FILE = '/tmp/auto-title.jsonl';

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[] = [];
let titleResult: Record<string, unknown>;

const flush = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const titlesGenerated = (): Call[] => calls.filter((c) => c.cmd === 'session_title_generate');

function seedTab(name: string | null = '新会话'): void {
  useTabs.setState({
    tabs: {
      [TAB]: {
        tabId: TAB,
        cwd: '/tmp',
        sessionFile: FILE,
        sessionId: 's1',
        sessionName: name,
        workerState: 'ready',
        model: null,
        thinkingLevel: null,
        permission: 'workspace',
      },
    } as never,
    order: [TAB],
    activeTabId: TAB,
    unread: {},
    banner: null,
  });
}

function seedTurn(stopReason?: 'aborted' | 'error'): void {
  useMessages.setState({ tabs: {} });
  useMessages.getState().hydrate(TAB, [
    { role: 'user', content: [{ type: 'text', text: '帮我修这个 bug' }], timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '修好了' }],
      ...(stopReason ? { stopReason, errorMessage: '失败' } : {}),
      timestamp: 2,
    },
  ] as never[]);
}

/** 走一遍真实的 `agent_start → agent_settled`（订阅者靠这个翻转触发）。 */
async function runTurn(): Promise<void> {
  useMessages.getState().applyCommit(TAB, { type: 'agent_start' });
  await flush(1);
  useMessages.getState().applyCommit(TAB, { type: 'agent_settled' });
  await flush();
}

beforeEach(() => {
  calls = [];
  resetAutoTitleForTest();
  titleResult = {
    title: '修 bug 的会话',
    raw: '修 bug 的会话',
    provider: 'mock',
    modelId: 'mock-model',
    modelUsed: 'mock/mock-model',
    thinkingUsed: null,
    elapsedMs: 1200,
    promptChars: 60,
    applied: true,
    source: {},
  };
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    calls.push({ cmd: name, args: args ?? {} });
    if (name === 'session_title_generate') return titleResult;
    if (name === 'session_list') return [];
    return {};
  });
  useAppConfig.setState({ autoTitle: true, loaded: true });
});

afterEach(() => {
  resetAutoTitleForTest();
  forgetAutoTitleCandidate(TAB);
});

describe('自动生成标题的触发条件', () => {
  it('登记过的新会话：首轮正常结束后生成一次，并把标题推给已打开标签', async () => {
    seedTab();
    seedTurn();
    markAutoTitleCandidate(TAB);
    installAutoTitleWatcher();

    await runTurn();

    expect(titlesGenerated(), '首轮结束没有发起生成').toHaveLength(1);
    expect(titlesGenerated()[0]!.args.path).toBe(FILE);
    expect(useTabs.getState().tabs[TAB]!.sessionName, '标题没有推给标签').toBe('修 bug 的会话');
    // 标题写回后要重拉侧栏（与显式入口同一条漏斗）
    expect(calls.some((c) => c.cmd === 'session_list')).toBe(true);
  });

  it('第二轮落定不再生成（自动标题只属于首轮）', async () => {
    seedTab();
    seedTurn();
    markAutoTitleCandidate(TAB);
    installAutoTitleWatcher();

    await runTurn();
    expect(titlesGenerated()).toHaveLength(1);

    // 第二轮：再来一条用户消息与回答
    useMessages.getState().applyCommit(TAB, {
      type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: '再改一处' }], timestamp: 3 },
    } as never);
    useMessages.getState().applyCommit(TAB, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '改好了' }], timestamp: 4 },
    } as never);
    await runTurn();
    expect(titlesGenerated(), '第二轮又生成了一次').toHaveLength(1);
  });

  it('没登记过的标签（打开的历史会话）不生成', async () => {
    seedTab(null);
    seedTurn();
    installAutoTitleWatcher();
    await runTurn();
    expect(titlesGenerated()).toHaveLength(0);
    expect(await maybeAutoTitle(TAB)).toBeNull();
  });

  it('用户已经改过名的标签不覆盖', async () => {
    seedTab('我自己起的名字');
    seedTurn();
    markAutoTitleCandidate(TAB);
    installAutoTitleWatcher();
    await runTurn();
    expect(titlesGenerated()).toHaveLength(0);
  });

  it('设置里关掉 → 不生成', async () => {
    useAppConfig.setState({ autoTitle: false });
    seedTab();
    seedTurn();
    markAutoTitleCandidate(TAB);
    installAutoTitleWatcher();
    await runTurn();
    expect(titlesGenerated()).toHaveLength(0);
  });

  it('失败 / 中止的回合不生成；之后的第一轮**正常完成**时再补上', async () => {
    seedTab();
    seedTurn('aborted');
    markAutoTitleCandidate(TAB);
    installAutoTitleWatcher();
    await runTurn();
    expect(titlesGenerated(), '中止的回合不该生成标题').toHaveLength(0);

    // 用户重试并正常完成：这时候才生成（"第一轮完成"指的是第一次**成功**的回合）
    useMessages.getState().applyCommit(TAB, {
      type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: '再来' }], timestamp: 3 },
    } as never);
    useMessages.getState().applyCommit(TAB, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '这次好了' }], timestamp: 4 },
    } as never);
    await runTurn();
    expect(titlesGenerated(), '正常完成的那一轮应当补上标题').toHaveLength(1);
  });
});
