/**
 * 文档预览（DSH `TextPreview`，docs/12 §6.5）：**面包屑行与"语言条"是同一行，38px**。
 *
 * 对齐要点：
 *  - 头部 38px、padding `0 6px 0 16px`、底 `0.5px` 的 border-l3 发丝线；
 *  - 路径溢出时**遮罩淡出而非省略号**（DSH 用 `mask-image`，且由测量决定是否加 `data-clipped`）；
 *  - 目录灰、文件名亮（`PathLabel`）；
 *  - 工具按钮 28px 圆钮、图标 15px、hover 才出现底色；
 *  - 代码区圆角 0、底透明（露出面板底色），行号交给 Monaco（等价于 DSH 的 CSS counter 方案）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { MonacoHost } from '@/features/common/MonacoHost';
import { Icon } from '@/features/common/Icon';
import { copyText } from '@/lib/clipboard';
import { OpenPathAction } from './OpenPathAction';
import { langForPath } from '@/features/common/monaco-langs';
import { toast } from '@/lib/feedback';
import { splitPath as splitNativePath } from '@/lib/paths';

interface PreviewData {
  path: string;
  size: number;
  lines: number;
  content: string;
  /**
   * 纯二进制（NUL / 控制字符 / 非 UTF-8）：**不按文本打开**（2026-12-10 用户要求）。
   * `content` 此时是空串，界面画占位而不是把它塞进 Monaco。
   */
  binary?: boolean;
  /** 二进制的判定原因：`nul` / `control` / `non-utf8`（给用户一句实话） */
  binaryReason?: string;
  mtimeMs?: number;
}

/** 二进制原因 → 人话（不认识的取值不多编一句）。 */
function binaryReasonText(reason: string | undefined): string {
  switch (reason) {
    case 'nul':
      return '文件头里有 NUL 字节（可执行文件 / 压缩包 / 图片等的典型特征）';
    case 'control':
      return '控制字符占比过高';
    case 'non-utf8':
      return '不是 UTF-8 文本（可能是其他编码或二进制）';
    default:
      return '不是文本文件';
  }
}

/**
 * `root` = 项目根，仅用于展示相对路径的语境（读取仍走绝对 `path`）。
 * `visible` = dockview 面板当前是否可见（透给 MonacoHost：不可见就不建编辑器）。
 */
export function FilePreview({
  path,
  root,
  visible,
}: {
  path: string;
  root?: string;
  visible?: boolean;
}) {
  const [data, setData] = useState<PreviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [nonce, setNonce] = useState(0);
  const pathRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!path || path === '__missing__') return;
    let alive = true;
    setData(null);
    setError(null);
    import('@/lib/ipc')
      .then(({ cmd }) => cmd<PreviewData>('fs_preview_read', { path }))
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        if (alive) setError(String(e));
      });
    return () => {
      alive = false;
    };
  }, [path, nonce]);

  // 路径溢出检测 → data-clipped（DSH PathLabel 同款：遮罩淡出而不是省略号）
  useEffect(() => {
    const el = pathRef.current;
    if (!el) return;
    const inner = el.firstElementChild as HTMLElement | null;
    el.toggleAttribute('data-clipped', !!inner && inner.offsetWidth > el.clientWidth);
  }, [path, data]);

  const { dir, name } = useMemo(() => splitNativePath(data?.path ?? path), [data?.path, path]);
  // 语言**只有这一处判定**（`monaco-langs.ts` 的表 + 逐门懒加载）。
  // 这里原来还有一张 16 项的本地表：`.rs`/`.java`/`.toml`/`Dockerfile`/`.rb`… 全都不在表里，
  // 于是"语言条写着 plaintext、正文一行都不上色"——正是 docs/15 规矩 25 那类静默降级。
  // 二进制文件没有语言可标：写"二进制"，别谎称能当 plaintext 高亮。
  const lang = data?.binary ? '二进制' : langForPath(data?.path ?? path);

  if (path === '__missing__') {
    return <div className="pg-missing">会话文件不存在或已删除（可关闭此标签）</div>;
  }

  return (
    <div className="pg-preview">
      {/* 38px：面包屑 + 语言 + 工具，同一行 */}
      <div className="pg-preview-head">
        <span className="pg-preview-path" ref={pathRef} title={data?.path ?? path}>
          <span className="pg-preview-pathtext">
            <span className="pg-preview-dir">{dir}</span>
            <span className="pg-preview-name">{name}</span>
          </span>
        </span>
        <span className="pg-preview-lang" title="语言">
          {lang}
        </span>
        <button
          className="pg-preview-tool"
          aria-pressed={wrap}
          title={wrap ? '关闭自动换行' : '开启自动换行'}
          disabled={data?.binary === true}
          onClick={() => setWrap((w) => !w)}
        >
          <Icon name="word-wrap" size={15} />
        </button>
        <button
          className="pg-preview-tool"
          title="重新加载"
          onClick={() => setNonce((n) => n + 1)}
        >
          <Icon name="refresh" size={15} />
        </button>
        <button
          className="pg-preview-tool"
          title="复制全文"
          disabled={!data || data.binary === true}
          onClick={() => {
            if (!data) return;
            void copyText(data.content).then((ok) => {
              if (ok) toast.success('已复制');
            });
          }}
        >
          <Icon name="copy" size={15} />
        </button>
        {/* DSH `sidebar.right.tab.document.actions` 位：用外部应用打开**这个文件**
            （系统文件关联，不是工作区目录那一档）。桌面能力不可用时它自己不渲染。 */}
        <OpenPathAction path={data?.path ?? path} />
      </div>

      <div className="pg-preview-body" data-wrap={wrap || undefined}>
        {error ? (
          <div className="pg-missing">预览失败：{error}</div>
        ) : !data ? (
          <div className="pg-missing">加载中…</div>
        ) : data.binary ? (
          /* 纯二进制：**不创建 Monaco**，也不把字节当文本渲染（那只会得到乱码）。
             占位里说清"是什么、多大、为什么"，并指向右上角的「打开方式」——
             用户真正需要的动作（交给系统应用）就在那儿。 */
          <div className="pg-preview-binary" data-preview-binary>
            <Icon name="file-binary" size={30} />
            <div className="pg-preview-binary-title">这是二进制文件，不能以文本方式预览</div>
            <div className="pg-preview-binary-note">{binaryReasonText(data.binaryReason)}</div>
            <div className="pg-preview-binary-meta">
              {(data.size / 1024).toFixed(1)} KB · 需要查看内容请用右上角的「打开方式」
            </div>
          </div>
        ) : (
          <>
            <MonacoHost value={data.content} language={lang} readOnly visible={visible} />
            <div className="pg-preview-meta">
              {data.lines.toLocaleString()} 行 · {(data.size / 1024).toFixed(1)} KB
              {root ? ` · ${data.path.startsWith(root) ? data.path.slice(root.length + 1) : ''}` : ''}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* 目录部分灰、文件名亮；分隔符判定走 `@/lib/paths`：
   Windows 路径是反斜杠，只认 `/` 会把整条路径当文件名。 */
