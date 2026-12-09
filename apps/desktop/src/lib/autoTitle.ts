/**
 * 新建空白会话的**首轮结束后自动生成标题**（docs/03 §2.16，2026-12-10 用户要求）。
 *
 * ## 为什么放在 store 订阅里，而不是 `message_end` 的处理分支
 *
 * 生成标题要起一个**一次性 pi 进程**（`session_title_generate`），这是副作用。
 * `stores/messages.ts` 的 `applyCommit` 是 `pi:frame` 落地路径，仓库红线明确要求
 * 那条路上**不做**这种副作用（见 AGENTS.md 的前端红线、`docs/15` 规矩）。
 * 所以这里只订阅"某个标签从 streaming → 空闲"这一个状态翻转，副作用在订阅者里发生：
 * 与渲染解耦，也不拖慢帧。
 *
 * ## 候选是谁
 *
 * 只有**新建**的会话（`openSessionTabOptimistic` 没有 `sessionPath` 的那一支）会被
 * `markAutoTitleCandidate` 登记。打开一个历史会话（哪怕它没名字）不在此列 —— 用户要的是
 * "新建的空白对话"在第一轮之后有个标题，不是把每一份老会话都重新命名。
 *
 * ## 为什么只认"第一次**正常完成**的落定"
 *
 * "第一轮结束后"是一次性事件，但**失败/中止的那次不算**：用户中止或 pi 报错之后
 * 重试并完成，仍然应该拿到标题。发起过（`attempted`）或用户已经改过名（名字不再是
 * 占位名 `新会话`）的标签跳过；自动路径失败不反复重试（每轮都起一次进程会更糟）。
 */
import { generateTitle } from './sessionTitle';
import { useAppConfig } from '@/stores/appConfig';
import { useMessages, type MessageView, type TabMessages } from '@/stores/messages';
import { useSessions } from '@/stores/sessions';
import { applySessionName, useTabs } from '@/stores/tabs';

/** 新建会话的占位名（`newSessionTab` / 侧栏新建 / 首屏创建都用它）。 */
export const NEW_SESSION_NAME = '新会话';

/** 已登记为"新会话"的标签（只加不减；数量等于本次进程里新建过的会话数）。 */
const candidates = new Set<string>();
/** 已经发起过一次生成（成功或失败都算）——避免多轮落定反复起进程。 */
const attempted = new Set<string>();
/** 正在生成（防止同一标签的两次落定重入）。 */
const inFlight = new Set<string>();

interface AutoTitleGlobals {
  __piggyAutoTitleWatcher?: () => void;
}
const g = globalThis as unknown as AutoTitleGlobals;

/** 登记一个新建的空白会话（见文件头「候选是谁」）。 */
export function markAutoTitleCandidate(tabId: string): void {
  candidates.add(tabId);
}

/** 标签关闭/重建时清掉登记（目前只在测试里用得到；集合很小，不清也不漏）。 */
export function forgetAutoTitleCandidate(tabId: string): void {
  candidates.delete(tabId);
  attempted.delete(tabId);
  inFlight.delete(tabId);
}

/** 这一轮是不是**正常完成**（失败/中止/中断落地都不算）。 */
function turnCompleted(tab: TabMessages): boolean {
  let lastAssistant: MessageView | null = null;
  for (const id of tab.ids) {
    const row = tab.byId[id];
    if (!row) continue;
    if (row.role === 'assistant' && !row.live) lastAssistant = row;
  }
  if (!lastAssistant) return false;
  if (lastAssistant.interrupted) return false;
  const m = lastAssistant.message as { stopReason?: string; errorMessage?: unknown };
  if (m.stopReason === 'aborted' || m.stopReason === 'error') return false;
  if (typeof m.errorMessage === 'string' && m.errorMessage !== '') return false;
  return true;
}

/** 至少有过一条用户消息（标题素材的来源；没有就没什么可命名）。 */
function hasUserMessage(tab: TabMessages): boolean {
  for (const id of tab.ids) {
    if (tab.byId[id]?.role === 'user') return true;
  }
  return false;
}

/**
 * 首轮落定后的判定与发起（导出只给测试直接驱动；生产路径走订阅）。
 *
 * @returns 真的发起了生成时返回标题；否则 `null`（跳过原因见文件头）
 */
export async function maybeAutoTitle(tabId: string): Promise<string | null> {
  if (!candidates.has(tabId) || attempted.has(tabId) || inFlight.has(tabId)) return null;
  if (!useAppConfig.getState().autoTitle) return null;
  const tab = useTabs.getState().tabs[tabId];
  if (!tab?.sessionFile) return null;
  /* 用户已经手动改过名（或恢复出来的会话本来就有名字）→ 不覆盖。
     占位名 `新会话` 是新建时由调用方传的，不算"用户命过名"。 */
  const name = tab.sessionName?.trim();
  if (name && name !== NEW_SESSION_NAME) return null;

  const msgs = useMessages.getState().tabs[tabId];
  if (!msgs || msgs.streaming) return null;
  if (!hasUserMessage(msgs) || !turnCompleted(msgs)) return null;

  const path = tab.sessionFile;
  attempted.add(tabId);
  inFlight.add(tabId);
  try {
    const r = await generateTitle(path);
    if (r.applied) {
      applySessionName(path, r.title);
      await useSessions.getState().load();
    }
    return r.title;
  } catch (e) {
    /* 自动路径**不弹 toast**：用户没有主动点任何东西，失败只留日志。
       （显式入口 `generateTitleForActiveTab` 会弹，因为那是用户点的。） */
    console.warn(`[autoTitle] 会话 ${path} 自动生成标题失败：${String(e)}`);
    return null;
  } finally {
    inFlight.delete(tabId);
  }
}

/**
 * 安装订阅（应用启动时一次；返回卸载函数）。
 *
 * HMR/StrictMode 会重复调用：用 `globalThis` 去重，第二次返回空卸载函数，
 * 免得把第一次的订阅拆掉（那会让自动标题在开发态"看起来时好时坏"）。
 */
export function installAutoTitleWatcher(): () => void {
  if (g.__piggyAutoTitleWatcher) return () => {};
  let prev = new Map<string, boolean>();
  for (const [id, t] of Object.entries(useMessages.getState().tabs)) prev.set(id, t.streaming);

  const unsub = useMessages.subscribe((state) => {
    const next = new Map<string, boolean>();
    for (const [id, t] of Object.entries(state.tabs)) {
      next.set(id, t.streaming);
      if (prev.get(id) === true && t.streaming === false) {
        /* 每次落定都问一次；`maybeAutoTitle` 自己会用 `attempted` 保证只发起一次，
           并在"这一轮失败/中止"时直接返回（下一次正常完成再来）。 */
        void maybeAutoTitle(id);
      }
    }
    prev = next;
  });

  const dispose = () => {
    unsub();
    delete g.__piggyAutoTitleWatcher;
  };
  g.__piggyAutoTitleWatcher = dispose;
  return dispose;
}

/** 测试用：清空所有内部登记（生产代码不调用）。 */
export function resetAutoTitleForTest(): void {
  g.__piggyAutoTitleWatcher?.();
  candidates.clear();
  attempted.clear();
  inFlight.clear();
}
