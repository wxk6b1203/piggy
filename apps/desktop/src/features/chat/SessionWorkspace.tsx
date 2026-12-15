/**
 * 会话工作面（对话|轨迹 二级页签 + 扩展 Widgets 区，docs/04 §1.10/§2.1）。
 * 头部行对齐 DSH（docs/04 §2.1）：标题 + 右侧操作；**没有模式胶囊**（权限在 Composer）。
 */
import { useState } from 'react';
import { SessionWorkspaceComposer as Composer } from './Composer';
import { Transcript } from './Transcript';
import { TrajectoryView } from './TrajectoryView';
import { SessionHead } from './SessionHead';
import { useUi } from '@/stores/ui';
import { useAppConfig } from '@/stores/appConfig';

export function SessionWorkspace({ tabId }: { tabId: string }) {
  const [view, setView] = useState<'chat' | 'traj'>('chat');
  const widgetLines = useUi((s) => s.widgets[tabId]);
  /* 预览滚动条的留白同时作用于**转录**与**输入卡**（2026-12-10 用户要求两者同宽）：
     挂在 `.pg-workspace` 上，两个子组件各自读同一个 `--pg-rail-clearance`。
     以前只有 `.pg-transcript-wrap` 有它，于是开滚动条时输入卡会比正文宽出一条。 */
  const railPlacement = useAppConfig((s) => s.railPlacement);

  return (
    <div className="pg-workspace" data-rail-side={railPlacement}>
      <SessionHead tabId={tabId} />
      <div className="pg-ws-tabs" role="tablist">
        <button
          className={`pg-ws-tab${view === 'chat' ? ' pg-ws-tab-active' : ''}`}
          role="tab"
          aria-selected={view === 'chat'}
          onClick={() => setView('chat')}
        >
          对话
        </button>
        <button
          className={`pg-ws-tab${view === 'traj' ? ' pg-ws-tab-active' : ''}`}
          role="tab"
          aria-selected={view === 'traj'}
          onClick={() => setView('traj')}
        >
          轨迹
        </button>
      </div>
      {view === 'chat' ? (
        <>
          {widgetLines && widgetLines.length > 0 && (
            <div className="pg-widget">
              {widgetLines.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          )}
          <Transcript tabId={tabId} />
          <Composer tabId={tabId} />
        </>
      ) : (
        <TrajectoryView tabId={tabId} />
      )}
    </div>
  );
}
