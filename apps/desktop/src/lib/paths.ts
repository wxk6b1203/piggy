/**
 * 路径字符串处理（前端）。
 *
 * **为什么要专门一个模块**：Rust 侧传给界面的路径是**平台原生**的
 * （`PathBuf::to_string_lossy()`），Windows 上就是 `C:\Users\x\proj`。
 * 而界面里到处是 `p.split('/')` 这种"只认正斜杠"的写法，
 * 于是 Windows 上：项目分组标题变成**整条路径**、标签页标题变成整条路径、
 * Monaco 认不出 `Makefile`（没有语言高亮）。
 *
 * 判定规则（Rust `Path::components` 的最小近似）：分隔符 = `/` 或 `\`。
 * POSIX 上 `\` 本来是合法文件名字符，但 Piggy 里的路径都来自 pi 与系统选择器，
 * 不存在这种文件名，所以统一两边都认——漏掉 Windows 才是真出问题。
 */

/** 最后一个分隔符的下标（`/` 或 `\`），没有则 -1。 */
export function lastSeparator(p: string): number {
  return Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
}

/** 去掉末尾分隔符后的长度（`/a/b/` → 4；`/` → 0）。 */
function trimmedLength(p: string): number {
  let end = p.length;
  while (end > 0 && (p[end - 1] === '/' || p[end - 1] === '\\')) end--;
  return end;
}

/**
 * 这条路径该用反斜杠吗（Windows 风格）。
 *
 * 判据优先级：盘符 / UNC → 是；以 `/` 开头 → 否（POSIX 绝对路径，即使混进一个
 * 反斜杠也按 POSIX 归位）；以 `\` 开头 → 是（Windows 根相对）；否则只要出现过
 * 反斜杠就按 Windows 处理（工具参数里最常见的是 `src\main\A.java`）。
 */
function usesBackslash(p: string): boolean {
  if (/^[A-Za-z]:/.test(p) || p.startsWith('\\\\')) return true;
  if (p.startsWith('/')) return false;
  return p.includes('\\');
}

/**
 * 把路径里的分隔符统一成同一种。
 *
 * ## 为什么需要它（Windows 真机上看得见）
 *
 * 一份路径的两个来源，分隔符习惯相反：
 *   - 会话 cwd 来自 Rust `PathBuf`，Windows 上是 `C:\Users\x\proj`（反斜杠）；
 *   - 工具参数 / 模型写出来的相对路径通常是 `src/main/A.java`（正斜杠）。
 *
 * 直接拼起来就是 `C:\Users\x\proj/src/main/A.java` —— 文件系统认，但界面上难看，
 * 复制到别处也带着两种斜杠。右栏文件树过去就是 `` `${dir}/${name}` `` 这么拼的
 * （2026-12-10 用户报「Windows 下会出现混合目录分隔符」），所以**拼路径前先归一**。
 *
 * @param p - 平台原生或工具参数里的路径
 * @returns 只有一种分隔符的路径（空串原样返回）
 */
export function normalizeSeparators(p: string): string {
  if (!p) return p;
  return usesBackslash(p) ? p.replace(/\//g, '\\') : p.replace(/\\/g, '/');
}

/** 取路径最后一段（basename）。末尾分隔符忽略：`/a/b/` → `b`。 */
export function baseName(p: string): string {
  const end = trimmedLength(p);
  if (end === 0) return '';
  const cut = lastSeparator(p.slice(0, end));
  return p.slice(cut + 1, end);
}

/** 拆成 `{ dir, name }`；`dir` 保留末尾分隔符（界面要把目录部分灰显）。 */
export function splitPath(p: string): { dir: string; name: string } {
  /* 先归一：界面直接把 `dir` 画在面包屑上，混合分隔符会原样露出来
     （例：`C:\Users\x\proj/src/`）。归一之后仍保留末尾分隔符。 */
  const normalized = normalizeSeparators(p);
  const end = trimmedLength(normalized);
  if (end === 0) return { dir: normalized, name: '' };
  const cut = lastSeparator(normalized.slice(0, end));
  if (cut < 0) return { dir: '', name: normalized };
  return { dir: normalized.slice(0, cut + 1), name: normalized.slice(cut + 1, end) };
}

/** 是不是绝对路径（POSIX 的 `/`、Windows 的 `C:\` 与 UNC 的 `\\`）。 */
export function isAbsolutePath(p: string): boolean {
  if (p.startsWith('/') || p.startsWith('\\')) return true;
  return /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * 把工具参数里的路径解析成**绝对路径**。
 *
 * 工具参数里的路径两种都可能出现：`src/stores/messages.ts`（相对会话 cwd）与
 * `/tmp/render-test.py`（绝对）。预览面板读文件用的是绝对路径，所以这里补一层解析。
 *
 * **结果只含一种分隔符**：Windows 的 cwd 用反斜杠，而相对路径通常写成正斜杠，
 * 不归一就会拼出 `C:\proj/src/a.ts`（2026-12-10 用户报的就是这个）。绝对路径同理
 * （pi 出来的绝对路径也可能是混合的），这里顺手归一。
 *
 * @param cwd - 会话工作目录；拿不到时只能原样返回（预览会报"读不到"）
 * @param path - 工具参数里的路径
 */
export function resolveAgainst(cwd: string | null | undefined, path: string): string {
  if (!path) return path;
  if (isAbsolutePath(path)) return normalizeSeparators(path);
  if (!cwd) return path;
  const normalizedCwd = normalizeSeparators(cwd);
  const sep: '/' | '\\' = normalizedCwd.includes('\\') ? '\\' : '/';
  const base = normalizedCwd.replace(/[\\/]+$/, '');
  /* 去掉相对路径开头的 `./` 与分隔符（可能叠了多层），再把内部的分隔符统一。
     不能用一条正则全收：`././a` 需要反复剥，`/a` 与 `.\a` 都要处理。 */
  let rel = path;
  for (;;) {
    if (rel.startsWith('./') || rel.startsWith('.\\')) rel = rel.slice(2);
    else if (rel.startsWith('/') || rel.startsWith('\\')) rel = rel.slice(1);
    else break;
  }
  rel = rel.replace(/[\\/]+/g, sep);
  return `${base}${sep}${rel}`;
}

/** 超长路径折中的上限（字符数）；超过就掐中间，两端都留着。 */
export const PATH_DISPLAY_MAX = 56;

/**
 * 折中一条**过长**的路径：`/a/b/c/…/y/z`。
 *
 * 为什么不是"尾巴省略号"（CSS 的 `text-overflow: ellipsis`）：那样留下的正好是
 * 最长、最没有信息量的**前缀**（`/Users/wxk/Documents/Project/piggy/apps/desktop/src-tauri/targ…`），
 * 而用户要看的那一段（`…/pi-guardrails` —— 是哪个插件的哪份安装）在**末尾**被吃掉了。
 * 2026-10-13 实测：设置 › 通用 ›「内置插件」三张卡上的目录长度在 70–110 字符，
 * 卡片宽度放不下，尾省略等于"这一行白给"。
 *
 * 规则（纯函数，可测；不依赖布局）：
 *   - 不超过 [`PATH_DISPLAY_MAX`] → **原样返回**（短路径不该被动）；
 *   - 否则留头部 `PATH_DISPLAY_MAX - 28` 字符 + `…` + 尾部 27 字符，
 *     所以"从哪来"（`/Users/…`、`/app/Contents/…`）与"是哪个目录"（`pi-todo`）都还在；
 *   - 完整路径仍然挂在 `title` 上（悬停可看），所以这是一层**展示**折中，不丢信息。
 *
 * @param p - 平台原生路径（`/` 与 `\` 都当分隔符，见本模块开头）
 * @param max - 展示上限，默认 {@link PATH_DISPLAY_MAX}
 */
export function abbreviatePath(p: string, max = PATH_DISPLAY_MAX): string {
  if (p.length <= max) return p;
  /* 尾巴的预算随上限缩放：写死 27 的话，`max` 很小（测试或极窄的场景）时
     结果会比上限还长 —— 那就不叫"折中"了。上限 ≤ 3 时退化成"只留省略号"。 */
  const budget = Math.max(0, max - 1);
  if (budget === 0) return '…';
  const tail = Math.min(27, budget);
  const head = budget - tail;
  return `${p.slice(0, head)}…${p.slice(-tail)}`;
}
