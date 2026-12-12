/**
 * 工具调用行（DSH `ui-tool/src/client/tool/components/ToolRow.tsx` 的窄行版）。
 *
 * 用户 2026-09-23 的反馈："多消息以及多工具消息的情况下，主工作区空间利用率非常低，
 * 能不能跟 dsh 一样，用窄窄的可展开的折叠？" —— 实测就是这个问题：
 * 每个工具结果此前都渲染成**整块代码卡片**（6 行 `read` 结果 = 258px，3 行 `bash` = 201px，
 * 每块还带 16px 上下外边距），而 DSH 的一个工具调用在对话里是**一行 24px**：
 *
 * ```text
 * ▸ 运行命令 · pnpm test          ← 折叠：图标 + 标题 + 圆点 + 摘要（一行，超长省略号）
 *   展开 ↓ 原来的代码卡片照旧（高亮/折叠/复制/行数）
 * ```
 *
 * 摘要取自**调用参数**（`toolCalls` 索引，见 stores/messages.ts），失败行取结果首行并标红
 * （DSH 的 `errorSummary`）。标题表与变体表逐条对齐 DSH，见 `toolRowModel.ts`。
 *
 * 正文**只在展开时挂载**（DSH `DisclosureRow` 的 `{open && children}`）：
 * 折叠时那一块代码卡片（含 shiki 高亮的整棵 DOM）根本不存在 —— 一屏几十个工具结果时
 * 这是实打实的开销差别。
 */
import { useMemo, useState } from 'react';
import { DisclosureRow } from '@/features/common/DisclosureRow';
import { slotKey, useRowFlag, type RowMemory } from '@/lib/rowMemory';
import { Icon } from '@/features/common/Icon';
import { diffTotals, patchOfResult, writePatchOfCall } from '@/lib/diff';
import { copyText } from '@/lib/clipboard';
import { CodeBlock } from './CodeBlock';
import { DiffBlock } from './DiffBlock';
import { inferToolLang } from './highlight';
import { toolRowModel, VARIANT_ICONS } from './toolRowModel';

export interface ToolRowProps {
  toolName: string | undefined;
  toolCallId?: string | undefined;
  /** 调用参数（`toolCalls[toolCallId]`；拿不到就是 undefined） */
  args?: Record<string, unknown> | undefined;
  isError: boolean;
  /** 结果正文（摘要兜底与错误行要用）；**流式中还没有结果 = 空串** */
  text: string;
  /**
   * 结果还没到、而且这一轮还在跑（`data-state="running"`）。
   *
   * 这一行从助手的 `toolCall` 块一出现就在（见 `ToolCallRow` 的文件头），
   * 所以"正在跑"是一个**行状态**，不是"还没渲染"。
   */
  running?: boolean | undefined;
  /** 这一行的身份：展开态记忆（见 lib/rowMemory；缺省 = 不记忆） */
  memory?: RowMemory | undefined;
  /** 结果的 `details`（pi 的结构化副产品：`edit` 的 patch 在这里） */
  details?: unknown;
}

export function ToolRow({
  toolName,
  toolCallId,
  args,
  isError,
  text,
  running = false,
  memory,
  details,
}: ToolRowProps) {
  /* 展开态记忆在行外：滚出虚拟窗口的行会被卸载，行内 useState 会跟着丢
     （用户报："工具行展开看完，滚上去再滚回底部又折回去了"）。 */
  const [open, setOpen] = useRowFlag(slotKey(memory, 'tool'), 'open');
  const model = toolRowModel(toolName, args, text, isError);
  const { lang } = inferToolLang(toolName, text);
  /* 文件改动（`edit`…）的**实际** diff：从结果的 `details.patch` 解析
     （pi 自己算好的那份，不是拿调用参数猜的）。没有 patch 的工具 → null → 走原来的代码块。 */
  const realPatch = useMemo(() => patchOfResult(toolName ?? '', details), [toolName, details]);
  /* `write` 的 details 是 undefined（pi 不给旧内容），但卡片/工具行仍要显示它写了多少行：
     结果落地且没失败时，从调用参数的 content 合成"全部新增"的 patch。 */
  const writePatch = useMemo(
    () => (text !== '' && !isError ? writePatchOfCall(toolName, args) : null),
    [toolName, args, text, isError],
  );
  const patch = realPatch ?? writePatch;
  const changed = useMemo(() => (patch ? diffTotals(patch.hunks) : null), [patch]);
  /* bash / powershell 的**完整命令**：摘要只取首行（DSH 口径），多行脚本真正跑的是什么
     只能从展开后的正文看。把命令原文放在输出卡片上方，并给一个独立的复制入口。 */
  const command = model.variant === 'bash' && typeof args?.command === 'string' ? args.command : '';

  return (
    <div
      className="pg-trow"
      data-tool-row
      data-tool={toolName ?? undefined}
      data-variant={model.variant}
      data-state={running ? 'running' : model.state}
      data-tool-call-id={toolCallId || undefined}
      data-open={open || undefined}
    >
      <DisclosureRow
        icon={<Icon name={VARIANT_ICONS[model.variant]} size={14} />}
        title={model.title}
        running={running}
        open={open}
        /* 结果还没到就没有正文可展开——除了 bash：命令本身在调用参数里，跑到一半也能
           展开看完整脚本并复制（长命令最常见的诉求就是"它到底在跑什么"）。 */
        expandable={text !== '' || command.trim() !== ''}
        onToggle={() => setOpen((v) => !v)}
        keepContentWhenOpen
        rowClassName="pg-trow-head"
        bodyProps={{ 'data-tool-body': '1' }}
        collapsedContent={
          <>
            {model.summary ? (
              <>
                <span className="pg-trow-sep" aria-hidden="true" />
                <span
                  className="pg-trow-summary"
                  data-summary-source={model.summaryFromResult ? 'result' : 'args'}
                  title={command || model.summary}
                >
                  {model.summary}
                </span>
              </>
            ) : null}
            {/* 改动行数（DSH `ToolRow` 的 `diffStat`）：`+12 -3` 跟在摘要后面。
                只在真有 patch 时出现 —— 不臆造 +0 -0。 */}
            {changed ? (
              <span className="pg-trow-diffstat" data-diff-stat>
                <span className="pg-diff-added">+{changed.added}</span>{' '}
                <span className="pg-diff-removed">-{changed.removed}</span>
              </span>
            ) : null}
          </>
        }
      >
        {/* 正文：bash 先给**完整命令**（多行脚本不再只剩首行，且有独立复制），
            文件改动给 **diff**（DSH 的 `diffBody` 分支），其余照旧是那块代码卡片。 */}
        {command.trim() !== '' ? <CommandBlock command={command} /> : null}
        {patch ? (
          <DiffBlock patch={patch} />
        ) : text !== '' ? (
          <CodeBlock
            code={text}
            lang={lang}
            title={toolName ?? 'tool'}
            collapsible
            memoryKey={slotKey(memory, 'tool:body')}
          />
        ) : null}
      </DisclosureRow>
    </div>
  );
}

/**
 * 展开后的完整命令（bash / powershell）。
 *
 * 摘要行按 DSH 口径只占一行，多行脚本会被 `firstLine` 截掉后半段；这里把调用参数里的
 * `command` 原文整段显示出来，并把复制按钮放在这个块自己的头部 —— 复制的是**命令**，
 * 不是下面的输出（输出卡片有它自己的复制按钮）。
 */
function CommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="pg-commandblock" data-command-block>
      <div className="pg-commandblock-bar">
        <span className="pg-commandblock-title">命令</span>
        <button
          type="button"
          className="pg-commandblock-btn"
          title={copied ? '已复制' : '复制完整命令'}
          aria-label="复制完整命令"
          onClick={() => {
            void copyText(command).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
        </button>
      </div>
      <pre className="pg-commandblock-pre">{command}</pre>
    </div>
  );
}
