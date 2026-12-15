/**
 * 启动核对（真浏览器 + mock IPC）：**恢复持久化布局之后，前端状态与后端 registry 是否一致**。
 *
 * 覆盖范围（说清楚，不含糊）：它断言的是**恢复之后的完整性**——
 *   · useTabs 与 dockview 面板一致（不多不少）
 *   · 每个标签在（mock 的）registry 里都还存在
 *   · 面板 id 与 params.tabId 分叉后 `focusSessionTab` 仍找得到
 *   · 每个标签都有可用的关闭按钮
 *   · 页面零错误
 *
 * ⚠️ 它**不是**「StrictMode 两轮恢复抢时序」那个 bug 的复现器：那条竞态取决于
 * tab_create 与实例切换的相对快慢，mock 快一点慢一点结论就变（实测过），
 * 不适合当回归门禁。那条时序由 `src/test/layout-restore.test.ts` **确定性地**锁住
 * （受控 promise 精确制造"恢复途中换实例"，已验证关掉修复即变红）。
 *
 * 做法（全部走应用自己的代码路径，不 mock 掉被测逻辑）：
 *   1. 干净启动，用应用的 API 开第二个会话标签，请 dockview 自己 `toJSON()` 出布局；
 *   2. 把布局里的面板 id 与 `params.tabId` 改写成"上一进程留下的"值（制造真机上必然
 *      出现的分叉），塞进 localStorage 后重载页面；
 *   3. 断言：useTabs 与面板一致、每个标签在 mock registry 里都存在、
 *      每个标签都有可用的关闭按钮、`focusSessionTab` 在分叉后仍能找到面板。
 *
 * 前置：`pnpm dev`（Vite :5195）已在跑。
 * 用法：`pnpm --filter @piggy/desktop ui:startup`
 *
 * 除了上面这三段，脚本后半还有两段独立核对（各自带起因注释）：
 *   4. **Fleet 面板**（A 层启动 + B 层 PIGGY:1 数据面）、**斜杠补全真滚动**、**代码块真高亮**；
 *   5. **文件预览真高亮**（markdown / go 的 token 颜色 + 未知扩展名必须老实纯文本）。
 * 这两段的共同点：量的是**真实 DOM 的颜色**，jsdom 里量不到（没有布局/worker），
 * 而它们要拦的 bug 恰恰是"界面上看不出错、但一个字都没上色"。
 */
import { chromium } from 'playwright';

const URL = process.argv[2] ?? 'http://localhost:5195';
const bad = [];

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
const pageErrors = [];
/* 全文留一份（`bad` 里只放首行，免得几百字的栈糊住输出）：
   React 那几条**跨行**的警告（例如 "final argument passed to useEffect changed size"）
   关键信息全在第二行以后（Previous/Incoming 两个依赖数组），只留首行等于把线索扔了。 */
const pageErrorDetails = [];
page.on('pageerror', (e) => {
  pageErrors.push(String(e));
  pageErrorDetails.push(String(e));
});
/* ⚠️ mock 里没实现的命令：`mockBackend` 的兜底分支只 warn + 返回 `{}`，
   界面表现是"点了没反应"而门禁全绿。这条把那种情况**变成可见的**：
   静态对账在 `ipc-mock-coverage.test.ts`（扫 `cmd('…')` 字面量），
   这里兜住静态扫不到的（例如 ErrorBoundary 直接 `internals.invoke('webview_log')`）。 */
const unmockedCommands = [];
page.on('console', (m) => {
  const text = m.text();
  const line = text.split('\n')[0];
  if (m.type() === 'error') {
    pageErrors.push(line);
    pageErrorDetails.push(text);
  }
  if (line.includes('[mock-ipc] 没有实现')) unmockedCommands.push(line);
});

/* ---------- 1. 干净启动，产出真实布局 ---------- */
await page.addInitScript(() => {
  localStorage.clear();
  sessionStorage.clear();
});
/* ⚠️ 这一整套门禁量的是**行**（工具行 24px、清单行、分页锚点文本…），而回合级过程折叠
   （docs/04 §2.1.6）默认会把历史回合折起来 —— 折起来是"不渲染"，量不到行。
   所以：整轮跑「完全展开」档（= 折叠关掉），折叠本身由第 25 段自己切档量。
   ⚠️ 必须在**每次 `page.goto` 之后**重新关一次：档位是 store 里的状态，重载就回默认；
   而中途几段会保存设置（`perf_config_save` 会把当时那份值写回去），所以也不能靠
   "开头设一次"。走 `__piggyStores.useAppConfig`（应用自己那一份实例），别另 import。 */
async function unfoldTranscript() {
  await page.evaluate(() => {
    globalThis.__piggyStores.useAppConfig.getState().setTranscriptDetail('verbose');
  });
}
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15000 });
await page.waitForTimeout(900);
await unfoldTranscript();
const seed = await page.evaluate(async () => {
  const [{ createTab }, editor] = await Promise.all([
    import('/src/stores/tabs.ts'),
    import('/src/features/workspace/EditorArea.tsx'),
  ]);
  const snap = await createTab({ cwd: '/Users/mock/proj', sessionPath: '/Users/mock/proj/b.jsonl' });
  editor.openSessionTab(snap, '会话 B');
  await new Promise((r) => setTimeout(r, 400));
  return globalThis.__piggyDock.toJSON();
});

/* ---------- 2. 改写成"上一进程遗留"的面板 id / tabId 后重载 ---------- */
for (const p of Object.values(seed.panels)) {
  if (p.params?.kind === 'session') p.params.tabId = `stale-${p.id}`;
}
const sessionPanelCount = Object.values(seed.panels).filter((p) => p.params?.kind === 'session').length;
let json = JSON.stringify(seed);
for (const id of Object.keys(seed.panels).filter((k) => k.startsWith('session:'))) {
  json = json.split(id).join(`${id}-old`);
}
const drifted = JSON.parse(json);

await page.addInitScript((layout) => {
  sessionStorage.clear(); // registry 从零开始：真机冷启动 Rust 进程
  localStorage.setItem('pg.mockLayout', JSON.stringify({ dockview: layout, updated_at: Date.now() }));
}, drifted);
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15000 });
await page.waitForTimeout(1500);

await unfoldTranscript();
/* ---------- 3. 断言 ---------- */
const probe = await page.evaluate(async () => {
  // ⚠️ 必须用应用自己那份 store 实例：`import('/src/stores/tabs.ts')` 可能拿到另一个
  // 模块实例（URL/HMR 时间戳不同即不同模块），断言读到的会是空 store。
  // 这个 dev-only 钩子在 src/main.tsx 里挂上。
  const { useTabs } = globalThis.__piggyStores;
  const ids = useTabs.getState().order;
  const panels = globalThis.__piggyDock.panels.map((p) => ({ id: p.id, tabId: p.params?.tabId }));
  const sessionPanels = panels.filter((p) => p.tabId);
  // 每个标签问一句"你还在 registry 里吗"：走 mock 的 tab 级命令（真机对应 Rust 的 worker_of）
  const [ipc, editor] = await Promise.all([
    import('/src/lib/ipc.ts'),
    // focusSessionTab 只读 globalThis 上的 dock api，不碰 store，所以这里重复加载无妨
    import('/src/features/workspace/EditorArea.tsx'),
  ]);
  const liveness = [];
  for (const id of ids) {
    try {
      await ipc.cmd('pi_get_available_models', { tabId: id });
      liveness.push({ id, ok: true });
    } catch (e) {
      liveness.push({ id, ok: false, err: String(e) });
    }
  }
  return {
    storeIds: ids,
    panelTabIds: sessionPanels.map((p) => p.tabId),
    driftedPanelIds: sessionPanels.filter((p) => p.id !== `session:${p.tabId}`).length,
    liveness,
    focusFirst: ids.length ? editor.focusSessionTab(ids[0]) : null,
    focusBogus: editor.focusSessionTab('does-not-exist'),
    pill: document.querySelector('.pg-model-select')?.textContent ?? null,
    closeButtons: [...document.querySelectorAll('.dv-tab')].map((t) => ({
      has: !!t.querySelector('.dv-default-tab-action'),
      isButton: t.querySelector('.dv-default-tab-action')?.tagName === 'BUTTON',
      label: t.querySelector('.dv-default-tab-action')?.getAttribute('aria-label') ?? null,
    })),
  };
});

/* ---------- 4. Fleet 面板：A 层启动 + B 层 PIGGY:1 数据面（真浏览器，走应用自己的代码） ---------- */
// 覆盖的是"IPC 参数名 → mock 状态 → 事件 → store → 渲染"这条整链路：
// 2026-09-23 之前 mock 的 fleet 处理器读 snake_case（真机走的是 camelCase），
// 于是浏览器里 templateId 恒为 "undefined"、lane 集合永远走默认分支——测试全绿而真机未知。
await page.addInitScript(() => {
  localStorage.clear();
  sessionStorage.clear();
});
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15000 });
await page.waitForTimeout(800);
await unfoldTranscript();
/* Fleet 的**右栏按钮已按用户要求隐藏**（2026-09-24），所以这里从事件总线进去：
   视图本身与 `fleet:*` 通道都还在，只是不再占一颗按钮。 */
await page.evaluate(async () => {
  const { windowEvents } = await import('/src/lib/windowEvents.ts');
  windowEvents.emit('rightbar-view', 'fleet');
});
await page.waitForSelector('.pg-fleet', { timeout: 5000 });

const fleet = await page.evaluate(async () => {
  const ipc = await import('/src/lib/ipc.ts');
  const stores = globalThis.__piggyStores;
  const tabId = stores.useTabs.getState().activeTabId;
  // A 层：启动一次编排（scout-review-build = 3 条 lane，mock 400ms 后推 fleet:changed）
  await ipc.cmd('fleet_start', { templateId: 'scout-review-build', task: '核对启动路径', cwd: '/Users/mock/proj' });
  await new Promise((r) => setTimeout(r, 1400));
  const aLaneBlocks = document.querySelectorAll('.pg-fleet-lane-block').length;
  const aRoles = [...document.querySelectorAll('.pg-fleet-lane-role')].map((e) => e.textContent);

  // A 层 steer：输入 + 回车 → fleet_steer（mock 会校验 lane 真的存在，不存在会抛错并弹 toast）
  const steerInput = document.querySelector('.pg-fleet-steer input');
  if (steerInput) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(steerInput, '只看边界条件');
    steerInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    steerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
  }
  const steerCleared = document.querySelector('.pg-fleet-steer input')?.value === '';

  // B 层：点刷新 → pi_prompt('/piggy:status') → mock 发 extension_ui_request(set_editor_text)
  //        → DialogRouter 劫持 PIGGY:1 载荷 → fleetStore → 面板出现 lane 行
  document.querySelector('.pg-fleet-refresh').click();
  await new Promise((r) => setTimeout(r, 900));
  const bRoles = [...document.querySelectorAll('.pg-fleet-lane-role')].map((e) => e.textContent);

  // 斜杠补全：列表必须**可滚动**且全部条目都在 DOM 里。
  // jsdom 测不了真实滚动（scrollHeight 恒为 0），所以这一条只能在真浏览器里立。
  const slash = await (async () => {
    const ta = document.querySelector('.pg-composer-input');
    if (!ta) return { error: '找不到输入框' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '/');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900)); // 等 pi_get_commands
    const box = document.querySelector('.pg-slash');
    const rows = [...document.querySelectorAll('.pg-slash-item')];
    if (!box) return { error: '补全列表没出现', rows: rows.length };
    const cs = getComputedStyle(box);
    const before = box.scrollTop;
    box.scrollTop = box.scrollHeight; // 滚到底
    await new Promise((r) => setTimeout(r, 60));
    const last = rows.at(-1)?.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    return {
      rows: rows.length,
      overflowY: cs.overflowY,
      scrollHeight: box.scrollHeight,
      clientHeight: box.clientHeight,
      scrollable: box.scrollHeight > box.clientHeight,
      scrolledBy: box.scrollTop - before,
      lastRowVisible: !!last && last.bottom <= boxRect.bottom + 1 && last.top >= boxRect.top - 1,
      lastRowName: rows.at(-1)?.querySelector('code')?.textContent ?? null,
    };
  })();

  // 代码块：**这一节是本次 bug 唯一能在构建/运行期拦住它的地方**。
  //
  // 起因：用户截图"代码块没有高亮也没有折叠"。根因是 `import(`shiki/langs/${id}.mjs`)`
  // —— 裸说明符 + 变量，Vite 的 dynamic-import-vars **不分析裸说明符**，构建期
  // 连 warning 都不给，产物里原样保留；浏览器执行时抛
  // `Failed to resolve module specifier`，再被 `.catch(() => setHtml(null))` 吞掉。
  // 净效果：高亮从来没生效过，而**控制台一条错误都没有**。
  //
  // 为什么必须在这里立（不能只靠单测）：vitest 走 Vite 的 SSR transform，模板字符串
  // 那条路径在 Node 里**能解析成功** —— 把代码改回坏写法，单测依然全绿。实测过。
  // 只有真浏览器的 ESM 解析 + 真实产物才认得出。所以断言打在**真实 DOM** 上：
  // 经 `useMessages.hydrate` → Transcript → MessageView → CodeBlock 整条链路。
  const code = await (async () => {
    const diffText = [
      'diff --git a/3_optimize_ws_goroutines/epoll.go b/3_optimize_ws_goroutines/epoll.go',
      'index 2da34df..0902aa3 100644',
      '--- a/3_optimize_ws_goroutines/epoll.go',
      '+++ b/3_optimize_ws_goroutines/epoll.go',
      '@@ -1,9 +1,9 @@',
      ' package main',
      ' ',
      ' import (',
      '-    "github.com/gorilla/websocket"',
      '+    "golang.org/x/sys/unix"',
      ' )',
    ].join('\n');
    const goFence = '```go\npackage main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hi")\n}\n```';
    const mid = Array.from({ length: 30 }, (_, i) => `mid ${i + 1}`).join('\n');
    const long = Array.from({ length: 60 }, (_, i) => `long ${i + 1}`).join('\n');

    stores.useMessages.getState().hydrate(tabId, [
      { role: 'toolResult', toolCallId: 'probe-diff', toolName: 'bash', content: [{ type: 'text', text: diffText }] },
      { role: 'assistant', content: [{ type: 'text', text: goFence }] },
      { role: 'toolResult', toolCallId: 'probe-mid', toolName: 'read', content: [{ type: 'text', text: mid }] },
      { role: 'toolResult', toolCallId: 'probe-long', toolName: 'read', content: [{ type: 'text', text: long }] },
    ]);
    // ⚠️ 工具行现在是**默认折叠的窄行**（24px，正文 `hidden="until-found"`），
    // 折叠时 `clientHeight === 0` —— 直接量卡片会得到"没有溢出/没有显示更多"的假结论。
    // 所以先把工具行全部点开，再量真实几何（顺带把"点得开"这件事也验了）。
    // 等 React 落地再点：hydrate 是同步写 store，DOM 不是同步更新的（实测第一版漏了这一步，
    // 点了个空集，随后一整段代码块断言集体假红）。
    await new Promise((r) => setTimeout(r, 400));
    for (const head of document.querySelectorAll('[data-tool-row] [data-disclosure-row]')) head.click();
    await new Promise((r) => setTimeout(r, 200));
    // 等 shiki wasm + 语言 chunk（首次要下载 oniguruma + 语法）
    await new Promise((r) => setTimeout(r, 3500));

    const cards = [...document.querySelectorAll('.pg-codeblock')];
    const diffCard = cards.find((c) => c.getAttribute('data-lang') === 'diff');
    const goCard = cards.find((c) => c.getAttribute('data-lang') === 'go');
    const colorOf = (el) => (el ? getComputedStyle(el).color : null);
    const pre = diffCard?.querySelector('pre');
    const moreCard = cards.find(
      (c) => c.querySelector('.pg-codeblock-more') && !c.querySelector('.pg-codeblock-body[data-collapsed]'),
    );
    const collapsedCard = cards.find((c) => c.querySelector('.pg-codeblock-body[data-collapsed]'));

    // 亮色主题下再量一次：diff 底色是 `!important` 抢回来的，主题一切就可能被
    // `background-color: transparent !important` 那条双主题规则盖掉。
    const prevTheme = document.documentElement.dataset.theme;
    document.documentElement.dataset.theme = 'light';
    await new Promise((r) => setTimeout(r, 80));
    const addBgLight = diffCard?.querySelector('.pg-dl-add')
      ? getComputedStyle(diffCard.querySelector('.pg-dl-add')).backgroundColor
      : null;
    const delBgLight = diffCard?.querySelector('.pg-dl-del')
      ? getComputedStyle(diffCard.querySelector('.pg-dl-del')).backgroundColor
      : null;
    document.documentElement.dataset.theme = prevTheme ?? 'dark';

    return {
      cards: cards.length,
      shikiCards: cards.filter((c) => c.querySelector('.shiki')).length,
      addBgLight,
      delBgLight,
      diff: diffCard
        ? {
            spans: diffCard.querySelectorAll('.shiki span').length,
            add: diffCard.querySelectorAll('.pg-dl-add').length,
            del: diffCard.querySelectorAll('.pg-dl-del').length,
            hunk: diffCard.querySelectorAll('.pg-dl-hunk').length,
            addBg: diffCard.querySelector('.pg-dl-add')
              ? getComputedStyle(diffCard.querySelector('.pg-dl-add')).backgroundColor
              : null,
            delBg: diffCard.querySelector('.pg-dl-del')
              ? getComputedStyle(diffCard.querySelector('.pg-dl-del')).backgroundColor
              : null,
            preLines: pre ? pre.textContent.split('\n').length : 0,
            preScrolls: pre ? pre.scrollHeight > pre.clientHeight : false,
          }
        : null,
      // 高亮的"真"证据：同一块的 token 颜色不止一种（全是同一个色 = 高亮没产出任何东西）
      goColors: goCard
        ? [...new Set([...goCard.querySelectorAll('.shiki span')].map(colorOf).filter(Boolean))].length
        : 0,
      // 超高时"显示更多"必须出现 —— 量错元素（量外层 body 而不是 pre）时它会**永远不出现**
      showMore: !!moreCard,
      // 折叠块的内容必须**全在 DOM 里**（折叠 ≠ 不渲染）
      collapsedLines: collapsedCard
        ? collapsedCard.querySelector('pre')?.textContent?.split('\n').length ?? 0
        : 0,
      // "静默失败"计数器：声称有语言、却没产出高亮、也**没说一句话**的卡片数。
      // 旧实现把异常 catch 成纯文本，界面上和控制台里都毫无痕迹 —— 这正是这条 bug
      // 能活很久的原因。这个数必须恒为 0。
      silentFail: cards.filter(
        (c) =>
          c.getAttribute('data-lang') &&
          !c.querySelector('.shiki') &&
          !c.querySelector('.pg-codeblock-hlwarn'),
      ).length,
      hlWarns: cards.map((c) => c.querySelector('.pg-codeblock-hlwarn')?.textContent ?? null).filter(Boolean),
      collapsedHidden: collapsedCard
        ? getComputedStyle(collapsedCard.querySelector('.pg-codeblock-body')).display === 'none'
        : false,
    };
  })();

  /* 工具窄行（用户 2026-09-23："多工具消息时主工作区空间利用率非常低，能不能跟 dsh 一样
     用窄窄的可展开的折叠"）。这里量的是**真几何**：行高、连续多行的总高、折叠时正文是否
     仍在 DOM 里、点开是否真的出现代码卡片。jsdom 里 clientHeight 恒为 0，这些只有真布局能量。 */
  const compact = await (async () => {
    const rows = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      rows.push({ role: 'user', content: [{ type: 'text', text: `第 ${turn} 轮：看一下模块 ${turn} 的边界条件并跑测试。` }] });
      rows.push({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: `先确认模块 ${turn} 的入口与测试覆盖，再看边界条件。` },
          { type: 'toolCall', id: `k${turn}-0`, name: 'read', arguments: { path: `src/module${turn}.ts` } },
          { type: 'toolCall', id: `k${turn}-1`, name: 'bash', arguments: { command: `pnpm test -- --grep boundary-${turn}` } },
          { type: 'toolCall', id: `k${turn}-2`, name: 'grep', arguments: { pattern: `boundary${turn}\\(` } },
        ],
      });
      rows.push({ role: 'toolResult', toolName: 'read', toolCallId: `k${turn}-0`, content: [{ type: 'text', text: `export function boundary${turn}() {}\n`.repeat(6) }] });
      rows.push({ role: 'toolResult', toolName: 'bash', toolCallId: `k${turn}-1`, content: [{ type: 'text', text: `PASS 12 tests\n`.repeat(3) }] });
      rows.push({ role: 'toolResult', toolName: 'grep', toolCallId: `k${turn}-2`, content: [{ type: 'text', text: `src/module${turn}.ts:12:export function boundary${turn}(` }] });
      rows.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 轮完成：12 条测试全绿。` }] });
    }
    stores.useMessages.getState().hydrate(tabId, rows);
    await new Promise((r) => setTimeout(r, 1500));

    const heads = [...document.querySelectorAll('[data-tool-row] [data-disclosure-row]')];
    const toolRows = [...document.querySelectorAll('[data-tool-row]')];
    const h = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
    const first = toolRows[0];
    const firstBody = first?.querySelector('[data-tool-body]');
    const bashRow = toolRows.find((r) => r.getAttribute('data-tool') === 'bash');
    const thinkHead = document.querySelector('[data-thinking-row] [data-disclosure-row]');
    const three = toolRows.slice(0, 3);
    const threeTop = three[0]?.getBoundingClientRect().top ?? 0;
    const threeBottom = three.at(-1)?.getBoundingClientRect().bottom ?? 0;
    const scrollHeightAll = Math.round(
      (document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`) ?? document.querySelector('.pg-transcript'))
        .scrollHeight,
    );

    /* 折叠 = 正文**不挂载**（DSH `DisclosureRow` 的 `{open && children}`）：
       所以这里量的是"正文节点在不在"，不是"藏没藏起来"。 */
    const bodyState = () => {
      const body = first?.querySelector('[data-tool-body]');
      if (!body) return 'absent';
      return body.hasAttribute('hidden') ? 'hidden' : 'mounted';
    };
    const collapsed = {
      state: bodyState(),
      display: firstBody ? getComputedStyle(firstBody).display : null,
      textLen: (firstBody?.textContent ?? '').length,
      hasCard: !!firstBody?.querySelector('.pg-codeblock'),
    };
    // 点开第一行：正文挂上 + 卡片真出现；再点回去
    heads[0]?.click();
    await new Promise((r) => setTimeout(r, 200));
    const expanded = {
      state: bodyState(),
      aria: heads[0]?.getAttribute('aria-expanded') ?? null,
      cardH: h(first?.querySelector('.pg-codeblock')),
      rowH: h(first),
      cards: toolRows.filter((r) => r.querySelector('.pg-codeblock')).length,
    };
    heads[0]?.click();
    await new Promise((r) => setTimeout(r, 150));
    const reCollapsed = bodyState();

    return {
      count: toolRows.length,
      headH: h(heads[0]),
      firstTitle: first?.querySelector('.pg-drow-title')?.textContent ?? null,
      firstSummary: first?.querySelector('.pg-trow-summary')?.textContent ?? null,
      summarySource: first?.querySelector('.pg-trow-summary')?.getAttribute('data-summary-source') ?? null,
      bashSummary: bashRow?.querySelector('.pg-trow-summary')?.textContent ?? null,
      thinkHeadH: h(thinkHead),
      threeRowSpan: Math.round(threeBottom - threeTop),
      collapsed,
      expanded,
      reCollapsed,
      scrollHeightAll,
      // 展开那一刻真的挂上了代码卡片（折叠态一个都没有是**对的**）
      cardsWhenExpanded: expanded.cards,
    };
  })();

  /* Markdown 渲染（用户 2026-09-23 截图：助手回答里的 `## 🔴 严重缺陷`、`**默认配置受影响**`、
     `---` 全是原样文本）。jsdom 能测语法，这里量的是**真浏览器里真的成了元素**：
     标题/粗体/列表/表格/分隔线/围栏卡片都在，而且**没有任何 markdown 记号残留**；
     同时钉住安全两条：原始 HTML 不进 DOM、`javascript:` 链接不做成可点链接。 */
  const markdown = await (async () => {
    const src = [
      '# 一级标题',
      '',
      '正文 **粗体** 与 `code` 和 [官网](https://example.com/x)、[坏的](javascript:alert(1))。',
      '',
      '## 二级标题',
      '',
      '- 列表一',
      '- 列表二',
      '',
      '> 引用',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '---',
      '',
      '```ts',
      'const a: number = 1',
      '```',
      '',
      '原始 HTML：<img src=x onerror="window.__pwned=1">',
    ].join(String.fromCharCode(10));
    stores.useMessages.getState().hydrate(tabId, [
      { role: 'user', content: [{ type: 'text', text: '渲染 markdown' }] },
      { role: 'assistant', content: [{ type: 'text', text: src }] },
    ]);
    await new Promise((r) => setTimeout(r, 2500));
    const scope = [...document.querySelectorAll('.pg-md')].find((el) => !el.closest('[data-thinking-row]'));
    if (!scope) return { error: '找不到助手正文的 .pg-md' };
    const text = scope.textContent ?? '';
    return {
      h1: scope.querySelector('h1')?.textContent ?? null,
      h2: scope.querySelector('h2')?.textContent ?? null,
      strong: scope.querySelector('strong')?.textContent ?? null,
      inlineCode: scope.querySelector(':not(pre) > code')?.textContent ?? null,
      listItems: scope.querySelectorAll('ul > li').length,
      quote: scope.querySelector('blockquote')?.textContent ?? null,
      hr: scope.querySelectorAll('hr').length,
      tableCells: scope.querySelectorAll('th, td').length,
      fenceCard: !!scope.querySelector('.pg-codeblock'),
      fenceLines: scope.querySelector('.pg-codeblock-lines')?.textContent ?? null,
      linkHref: scope.querySelector('a.pg-md-link')?.getAttribute('href') ?? null,
      unsafeLinks: scope.querySelectorAll('.pg-md-unsafe').length,
      htmlAsText: scope.querySelector('.pg-md-html')?.textContent ?? null,
      injected: document.querySelectorAll('.pg-md img, .pg-md script').length,
      pwned: globalThis.__pwned ?? null,
      rawMarkers: /(^|\s)(##|\*\*|```)/.test(text),
    };
  })();

  /* 任务清单（docs/03 §2.20）：todo 插件提供的计划在界面上的**真几何**。
     起因：todo 由 pi 扩展提供，Piggy 只管显示 —— 所以两件事都要量：
       ① 转录里的那一行是不是 24px 窄行、摘要/`+N`/差异在不在；
       ② 计划面板在**输入卡正上方**（DSH 的 `conversation.input.dock` 位置）、
          默认折叠、展开后列表不超 180px 且能滚。
     jsdom 量不到这些（没有布局），所以放在真浏览器门禁里。 */
  const todo = await (async () => {
    const rows = [
      { role: 'user', content: [{ type: 'text', text: '帮我做三件事：一、二、三' }] },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'td-1', name: 'todo_write', arguments: { todos: [
            { content: '写迁移脚本', status: 'pending' },
            { content: '跑回归测试', status: 'pending' },
            { content: '更新文档', status: 'pending' },
          ] } },
        ],
      },
      { role: 'toolResult', toolName: 'todo_write', toolCallId: 'td-1',
        content: [{ type: 'text', text: 'Updated todo list: 3 pending, 0 in progress, 0 completed.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'td-2', name: 'todo_write', arguments: { todos: [
            { content: '写迁移脚本', status: 'completed' },
            { content: '跑回归测试', status: 'in_progress' },
            { content: '补一条端到端验证', status: 'in_progress' },
          ] } },
        ],
      },
      { role: 'toolResult', toolName: 'todo_write', toolCallId: 'td-2',
        content: [{ type: 'text', text: 'Updated todo list: 0 pending, 2 in progress, 1 completed.' }] },
    ];
    stores.useMessages.getState().hydrate(tabId, rows);
    // 清单状态走**真实代码路径**（重连时的 piggy:resync 折叠），不是直接塞 store
    stores.useTodo.getState().noteCommit(tabId, {
      type: 'piggy:resync',
      entries: rows.map((m) => ({ type: 'message', message: m })),
    });
    await new Promise((r) => setTimeout(r, 900));

    const h = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
    const rectOf = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const todoRows = [...document.querySelectorAll('[data-todo-row]')];
    const panel = document.querySelector('[data-todo-panel]');
    const card = document.querySelector('.pg-composer-card');
    const head = panel?.querySelector('[data-todo-panel-head]');
    const beforeExpand = {
      panelH: h(panel),
      headH: h(head),
      progress: panel?.querySelector('[data-todo-progress]')?.textContent ?? null,
      source: panel?.querySelector('[data-todo-source]')?.textContent ?? null,
      listPresent: !!panel?.querySelector('[data-todo-panel-list]'),
      // 面板必须整个落在输入卡**上方**
      panelBottom: panel ? Math.round(panel.getBoundingClientRect().bottom) : null,
      cardTop: card ? Math.round(card.getBoundingClientRect().top) : null,
      widthRatio: panel && card ? +(panel.getBoundingClientRect().width / card.getBoundingClientRect().width).toFixed(3) : null,
    };
    head?.click();
    await new Promise((r) => setTimeout(r, 250));
    const list = panel?.querySelector('[data-todo-panel-list]');
    const items = list ? [...list.querySelectorAll('.pg-todo-panel-item')] : [];
    const expanded = {
      listPresent: !!list,
      listH: h(list),
      maxHeight: list ? getComputedStyle(list).maxHeight : null,
      itemH: h(items[0]),
      itemGap: items.length > 1 ? Math.round(items[1].getBoundingClientRect().top - items[0].getBoundingClientRect().bottom) : null,
      statuses: items.map((i) => i.getAttribute('data-status')),
      texts: items.map((i) => i.textContent),
      panelH: h(panel),
      aria: head?.getAttribute('aria-expanded') ?? null,
    };
    head?.click();
    await new Promise((r) => setTimeout(r, 150));
    const reCollapsed = { listPresent: !!panel?.querySelector('[data-todo-panel-list]') };

    const second = todoRows[1];
    return {
      rowCount: todoRows.length,
      rowH: h(todoRows[0]),
      firstSummary: todoRows[0]?.querySelector('[data-todo-summary]')?.textContent ?? null,
      secondSummary: second?.querySelector('[data-todo-summary]')?.textContent ?? null,
      secondExtra: second?.querySelector('[data-todo-extra]')?.textContent ?? null,
      secondDiff: second?.querySelector('[data-todo-diff]')?.textContent ?? null,
      firstHasDiff: !!todoRows[0]?.querySelector('[data-todo-diff]'),
      genericTodoRows: [...document.querySelectorAll('[data-tool-row][data-tool="todo_write"]')].length,
      beforeExpand,
      expanded,
      reCollapsed,
      panelRect: rectOf(panel),
    };
  })();

  return {
    tabId,
    aLaneBlocks,
    aRoles,
    steerCleared,
    bRoles,
    slash,
    code,
    compact,
    markdown,
    todo,
    bridged: stores.useFleet.getState().bridge.installed,
    synced: document.querySelector('.pg-fleet-synced')?.textContent ?? '',
  };
});

/* ---------- 5. 文件预览：语法高亮（真浏览器，走应用自己的代码） ---------- */
// 起因（用户截图）：打开 README.md，头部语言条写着 `markdown`，正文**一行都不上色**。
// 根因：Monaco 的 ESM 发行版一门语言都不带，而本项目此前只静态引了 json
// —— 除 .json 外的所有文件都静默降级成 plaintext，不报错、不警告。
//
// 为什么必须在这里立：`monaco.editor.create({language})` 对**未注册**的 id 会
// 静默退回纯文本（LanguageService: "Fall back to plain text if language is unknown"），
// 单测里没有 Monaco 的布局与 worker，断言颜色只会假过。所以断言打在真实 DOM 上：
// 打开的每个文件都要**不止一种 token 类/颜色**，且"语言条声称 X、正文却没有 X 的着色"
// 这种静默失败计数必须为 0 —— 它正是这条 bug 的形态。
await page.addInitScript(() => {
  localStorage.clear();
  sessionStorage.clear();
});
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15000 });
await page.waitForTimeout(800);

await unfoldTranscript();
/**
 * 顺带核实"按需"这个claim：打开两个文件，**只许**下这两个语言的定义。
 * 拦的是"有人图省事把 84 门一次全注册"（docs/10 §2.2 红线）——
 * 那种改动在界面上完全看不出来，只会让每次开预览都多下几百 KB。
 * 说明：语言名只出现在 dev 的 dep URL 里（`monaco-editor_languages_definitions_go_register.js`），
 * 产物里是 `register-<hash>.js` 认不出语言，所以这条只能在 dev 下量（ui:startup 本来就跑在 dev 上）。
 */
const langDeps = new Set();
const onLangDep = (r) => {
  const m = r.url().match(/languages[/_]definitions[/_]([a-z0-9-]+)[/_]register/);
  if (m) langDeps.add(m[1]);
};
page.on('response', onLangDep);

const preview = await page.evaluate(async () => {
  const editor = await import('/src/features/workspace/EditorArea.tsx');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 打开一个预览并等它**真的**出现 token（首次要下 monaco core + 语言 chunk，给足 20s）。 */
  async function openAndMeasure(path, title, waitMs) {
    editor.openPreviewTab('probe', path, title); // 同 key = 替换上一个，DOM 里只会有一份
    const t0 = Date.now();
    let root = null;
    while (Date.now() - t0 < waitMs) {
      await sleep(100);
      const panes = [...document.querySelectorAll('.pg-preview')];
      const last = panes.at(-1);
      if (!last || !last.querySelector('.monaco-editor')) continue; // 编辑器还没挂进来
      if (last.querySelectorAll('.view-line span[class^="mtk"]').length > 0) {
        root = last;
        break;
      }
    }
    if (!root) return { path, mounted: false };
    await sleep(250); // tokenization 是异步的，等它落定
    const spans = [...root.querySelectorAll('.view-line span[class^="mtk"]')];
    const colorOf = (el) => getComputedStyle(el).color;
    return {
      path,
      mounted: true,
      lang: root.querySelector('.pg-preview-lang')?.textContent ?? null,
      tokenSpans: spans.length,
      classes: [...new Set(spans.map((s) => s.className))].length,
      colors: [...new Set(spans.map(colorOf).filter(Boolean))].length,
      // 语言条声称有语言，正文却只有一种 token 类 = 静默降级（本次 bug 的形态）。
      // plaintext 只有一种类是应该的，不算。
      silentFallback:
        (root.querySelector('.pg-preview-lang')?.textContent ?? '') !== 'plaintext' &&
        spans.length > 0 &&
        new Set(spans.map((s) => s.className)).size < 2,
      firstLine: root.querySelector('.view-line')?.textContent ?? '',
      sampleColors: [...new Set(spans.map(colorOf).filter(Boolean))].slice(0, 6),
    };
  }

  // ① markdown（用户截图里那个）② go（多 token 类型）③ 认不出的扩展名（必须老老实实纯文本）
  const markdown = await openAndMeasure('/Users/mock/proj/README.md', 'README.md', 20000);
  const go = await openAndMeasure('/Users/mock/proj/main.go', 'main.go', 15000);
  const unknown = await openAndMeasure('/Users/mock/proj/notes.zzz', 'notes.zzz', 8000);
  return { markdown, go, unknown };
});
page.off('response', onLangDep);

/* ---------- 6. 侧栏折叠：折叠态必须留一条能把它叫回来的图标轨 ---------- */
// 起因（用户截图）：窗口里没有打开的标签、侧栏也不见了 —— 一屏黑，**没有任何可点的地方**
// 能把它展开回来（只剩 ⌘B 与命令面板）。根因是 `{sidebarOpen && <Panel…>}`：
// 折叠把侧栏连同它的入口一起从 DOM 里删了。DSH 的折叠态是留一条 56px 图标轨
// （SIDEBAR_COLLAPSED = 56，docs/12 §1.5），这里量真实几何 + 走完整回路。
//
// 为什么必须在这里立：jsdom 没有排版，react-resizable-panels 用 ResizeObserver 量 group
// 尺寸、量到 0 就整段 return，于是折叠态重新插入 Panel 会必抛
// `Panel constraints not found for index 3` —— 环境问题，不是产品问题（真浏览器干净）。
const sidebarRoundTrips = [];
{
  const snapshot = () =>
    page.evaluate(() => {
      const sb = document.querySelector('.pg-sidebar');
      const rail = document.querySelector('.pg-rail-left');
      const btn = rail?.querySelector('button[aria-label="展开侧栏"]');
      const r = rail?.getBoundingClientRect();
      const b = btn?.getBoundingClientRect();
      return {
        sidebarW: sb ? Math.round(sb.getBoundingClientRect().width) : 0,
        railW: r ? Math.round(r.width) : 0,
        expandBtn: b ? `${Math.round(b.width)}x${Math.round(b.height)}` : null,
        railButtons: [...(rail?.querySelectorAll('button') ?? [])].map((x) => x.getAttribute('aria-label')),
        tabs: document.querySelectorAll('.dv-tab').length,
      };
    });

  // 关掉全部标签：复现截图里"编辑区是空的"那半边
  await page.evaluate(async () => {
    const editor = await import('/src/features/workspace/EditorArea.tsx');
    editor.closeAllTabs();
  });
  await page.waitForTimeout(300);

  for (let i = 1; i <= 2; i++) {
    await page.click('.pg-brand-row button[title^="收起侧栏"]');
    await page.waitForTimeout(250);
    const collapsed = await snapshot();
    if (!collapsed.expandBtn) {
      sidebarRoundTrips.push({ round: i, collapsed, error: '折叠后找不到可点的展开入口' });
      break;
    }
    await page.click('.pg-rail-left button[aria-label="展开侧栏"]');
    await page.waitForTimeout(250);
    sidebarRoundTrips.push({ round: i, collapsed, expanded: await snapshot() });
  }
}

/* ---------- 6b. 右栏折叠：折叠成"图标轨那么宽"，且折叠后仍拖得回来 ---------- */
// 与第 6 段同源（折叠不能进死胡同），但机制不同：右栏用的是 react-resizable-panels
// 自己的 `collapsible` —— 面板**不收走**，只收窄到 `collapsedSize`，所以折叠后那条
// 图标轨还在（它就是折叠态唯一的出口，见 SidebarRail.tsx 那段教训）。
// 这一段量的是**两个数必须相等**：折叠后 Panel 宽 === `.pg-rightrail` 宽。
// AppFrame 的 `RIGHT_RAIL_W = 40` 与 styles.css 的 `.pg-rightrail { width: 40px }` 是
// **手工镜像**（同 tokens.css ↔ monaco-setup.ts 那条规矩）：谁改了一处忘了另一处，
// 表现是"轨道被裁掉几像素"或"折叠后旁边留一条空白"——都在 jsdom 里量不到，只有这里会红。
const rightRoundTrips = [];
{
  const snapshot = () =>
    page.evaluate(() => {
      const rail = document.querySelector('.pg-rightrail');
      const panel = rail?.closest('[data-panel]');
      const bar = document.querySelector('.pg-rightbar');
      const r = rail?.getBoundingClientRect();
      const toggle = rail?.querySelector('button[aria-expanded]');
      return {
        panelW: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
        railW: r ? Math.round(r.width) : 0,
        barW: bar ? Math.round(bar.getBoundingClientRect().width) : 0,
        // 内容在折叠时是**卸载**的（不是 CSS 藏起来）：读屏与 DOM 查询都不该再看到它
        body: !!document.querySelector('.pg-rightbar-body'),
        railLabel: rail?.getAttribute('aria-label') ?? null,
        railButtons: [...(rail?.querySelectorAll('button') ?? [])].map((x) => x.getAttribute('aria-label')),
        toggleExpanded: toggle?.getAttribute('aria-expanded') ?? null,
        tabs: document.querySelectorAll('.dv-tab').length,
      };
    });

  for (let i = 1; i <= 2; i++) {
    await page.click('.pg-rightrail button[aria-label="收起右栏"]');
    await page.waitForTimeout(250);
    const collapsed = await snapshot();
    if (!collapsed.railW) {
      rightRoundTrips.push({ round: i, collapsed, error: '折叠后找不到图标轨' });
      break;
    }
    await page.click('.pg-rightrail button[aria-label="展开右栏"]');
    await page.waitForTimeout(250);
    rightRoundTrips.push({ round: i, collapsed, expanded: await snapshot() });
  }

  /* 拖 sash 是**面板 → store** 那条同步方向（点按钮走的是 store → 面板）：
     拖到折叠阈值以下时面板自己会收起来，store 若不跟着走，图标按钮就说反话
     （界面收着、按钮写着"收起右栏"，点下去是个空操作）——这一半只有真拖得出来。 */
  const lastSash = () =>
    page.evaluate(() => {
      const rail = document.querySelector('.pg-rightrail');
      const group = rail?.closest('[data-panel]')?.parentElement;
      const sash = [...(group?.children ?? [])].filter((c) => c.className.includes('pg-sash')).at(-1);
      if (!sash) return null;
      const r = sash.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  const dragSash = async (dx) => {
    const at = await lastSash();
    if (!at) return false;
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + dx, at.y, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    return true;
  };
  // 先收起，再从折叠态往左拖出来
  await page.click('.pg-rightrail button[aria-label="收起右栏"]');
  await page.waitForTimeout(250);
  const draggedOut = (await dragSash(-160)) ? await snapshot() : null;
  // 再往右拖回去（越过阈值自动折叠）
  const draggedIn = (await dragSash(400)) ? await snapshot() : null;
  rightRoundTrips.push({ round: 'drag', draggedOut, draggedIn });
  // 收尾：回到展开态，别把后面的段落留在"右栏收着"的世界里
  await page.evaluate(() => {
    document.querySelector('.pg-rightrail button[aria-label="展开右栏"]')?.click();
  });
  await page.waitForTimeout(250);
}

/* ---------- 7. 空编辑区占位：水印 + 基础快捷键 + 中央入口 ---------- */
// 起因（用户）："空编辑区背景，描述一些基础的快捷键，有点像 vscode，然后加一些中央入口"。
// 关光标签后编辑区只剩一片黑 —— 这是上一轮就点出来的另一个死胡同。
//
// 两件事只有在真浏览器里才成立：
//   ① **按钮点得到**。第一版就被这条抓了：dockview 自己的 `.dv-watermark-container`
//      （全屏、z-index 1，它拿来做空组拖放目标）压在入口按钮上，Playwright 直接报
//      "dv-watermark intercepts pointer events" —— jsdom 永远看不见这一层。
//      所以这里除了点击，还显式做一次 elementFromPoint 命中判定。
//   ② 快捷键/标题来自**命令注册表**：真浏览器里 import 应用自己那两份模块来对，
//      而不是照着截图认字。
const emptyPane = await page.evaluate(async () => {
  const editor = await import('/src/features/workspace/EditorArea.tsx');
  editor.closeAllTabs();
  await new Promise((r) => setTimeout(r, 400));

  const root = document.querySelector('.pg-empty');
  if (!root) return { present: false };
  const logo = root.querySelector('.pg-empty-logo');
  const rowEls = [...root.querySelectorAll('.pg-empty-key-row')];
  const entryEls = [...root.querySelectorAll('.pg-empty-entry')];

  // ⚠️ 必须用 `globalThis.__piggyCommands`（应用自己那份注册表）：另 import 一份
  // `@/lib/commands` 会拿到**另一个模块实例** = 空表（实测踩过，六行标题集体假红）。
  // 键位那边可以直接 import `@/lib/keymap`：`keysFor` 读的是模块常量 + localStorage，
  // 不依赖注册表，跨实例也一致。
  const [km] = await Promise.all([import('/src/lib/keymap.ts')]);
  const cmds = globalThis.__piggyCommands;
  const mismatched = rowEls
    .map((r) => {
      const id = r.getAttribute('data-cmd');
      const cmd = id ? cmds?.getCommand(id) : undefined;
      const chord = id ? km.keysFor(id) : undefined;
      const want = chord ? km.displayChord(chord) : null;
      const got = r.querySelector('.pg-empty-kbd')?.textContent ?? null;
      const title = r.querySelector('.pg-empty-key-title')?.textContent ?? null;
      return { id, want, got, title, cmdTitle: cmd?.title ?? null };
    })
    .filter((r) => r.got !== r.want || r.cmdTitle !== r.title);

  // 命中判定：按钮中心点上最顶层的可交互元素必须就是它自己（或它的子节点）
  const hits = entryEls.map((b) => {
    const r = b.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { cmd: b.getAttribute('data-cmd'), hittable: !!top && (top === b || b.contains(top)) };
  });

  return {
    present: true,
    logo: logo?.textContent ?? null,
    logoOpacity: logo ? Number(getComputedStyle(logo).opacity) : null,
    rows: rowEls.length,
    entries: entryEls.length,
    entryCmds: entryEls.map((b) => b.getAttribute('data-cmd')),
    mismatched,
    hits,
    tabsWhileEmpty: document.querySelectorAll('.dv-tab').length,
  };
});

// 中央入口真的执行命令：点第一个（新建会话）→ 出标签、占位消失。
// ⚠️ 点击本身带 5s 超时并**吞掉异常**：被别的层挡住时 Playwright 会抛
// "intercepts pointer events"，默认 30s 超时会让整个脚本崩掉（看不到后面所有断言），
// 而这里要的是"报一条红"。
let emptyClickError = null;
if (emptyPane.present) {
  await page
    .click('.pg-empty-entry', { timeout: 5000 })
    .catch((e) => (emptyClickError = String(e).split('\n')[0]));
  await page.waitForTimeout(600);
}
const emptyAfterClick = await page.evaluate(() => ({
  tabs: document.querySelectorAll('.dv-tab').length,
  paneGone: !document.querySelector('.pg-empty'),
}));
await page.evaluate(async () => {
  const editor = await import('/src/features/workspace/EditorArea.tsx');
  editor.closeAllTabs();
});
await page.waitForTimeout(400);
const emptyBack = await page.evaluate(() => !!document.querySelector('.pg-empty'));

/* ---------- 8. 「打开方式」分裂胶囊（DSH ui-open-in-app 的 Piggy 版） ---------- */
// 起因（用户）："DSH 有个好用的功能，打开当前的工作项目到某个 IDE/编辑器内……我也想要"，
// 并指着会话头部右侧说"放在这里，稍微显著一点"。
//
// 这一段量三件 jsdom 量不到的事：
//   ① **位置与显著性**：胶囊在 `.pg-session-head-ops` 里、有边框、够大、中心点真的可点
//      （用户嫌原来那个置灰图标太隐形）；
//   ② **菜单向下弹且不出屏**：会话头部在窗口顶部，向上弹会顶飞（Picker 默认是向上）；
//   ③ **点下去送出去的到底是哪个应用、哪个目录** —— 读 mock 后端自己的调用记录
//      （`globalThis.__piggyMock`，又一次"必须拿应用自己那一份模块"）。
const openInCwd = await page.evaluate(async () => {
  const [{ createTab }, editor] = await Promise.all([
    import('/src/stores/tabs.ts'),
    import('/src/features/workspace/EditorArea.tsx'),
  ]);
  const snap = await createTab({ cwd: '/Users/mock/proj', sessionPath: '/Users/mock/proj/open-in.jsonl' });
  editor.openSessionTab(snap, '打开方式');
  await new Promise((r) => setTimeout(r, 600));
  return snap.cwd;
});

const openIn = await page.evaluate(() => {
  const head = document.querySelector('.pg-session-head-ops');
  const split = head?.querySelector('.pg-opentarget-split');
  const main = split?.querySelector('.pg-opentarget-main');
  const chev = split?.querySelector('.pg-opentarget-chevron');
  if (!head || !split || !main || !chev) return { present: false };
  const cs = getComputedStyle(split);
  const r = split.getBoundingClientRect();
  const mr = main.getBoundingClientRect();
  const top = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
  return {
    present: true,
    label: main.textContent,
    kind: split.getAttribute('data-open-target'),
    size: split.getAttribute('data-size'),
    app: main.getAttribute('data-open-target-id'),
    width: Math.round(r.width),
    height: Math.round(r.height),
    borderWidth: parseFloat(cs.borderTopWidth),
    radius: cs.borderTopRadius ?? cs.borderRadius,
    hittable: !!top && (top === main || main.contains(top)),
    // 只替掉了「打开方式」那一个占位；「更多」的置灰按钮还在（它仍是 M2 排期）
    linkExternalPlaceholderGone: !head.querySelector('i.codicon-link-external'),
    morePlaceholderStillThere: !!head.querySelector('button[title*="排期 M2"] i.codicon-more'),
    beforeChevron: !!(main.compareDocumentPosition(chev) & Node.DOCUMENT_POSITION_FOLLOWING),
  };
});

let openInMenuError = null;
if (openIn.present) {
  await page
    .click('.pg-opentarget-chevron', { timeout: 5000 })
    .catch((e) => (openInMenuError = String(e).split('\n')[0]));
  await page.waitForTimeout(300);
}
const openInMenu = await page.evaluate(() => {
  const box = document.querySelector('.pg-picker-menu');
  const anchor = document.querySelector('.pg-opentarget-split');
  const items = [...document.querySelectorAll('.pg-picker-menu .pg-picker-item')];
  const br = box?.getBoundingClientRect();
  const ar = anchor?.getBoundingClientRect();
  return {
    open: !!box,
    count: items.length,
    labels: items.map((i) => i.querySelector('.pg-picker-label')?.textContent ?? null),
    withImage: items.filter((i) => i.querySelector('img[data-icon-kind="image"]')).length,
    withGeneric: items.filter((i) => i.querySelector('svg[data-icon-kind="generic"]')).length,
    belowAnchor: br && ar ? br.top >= ar.bottom - 1 : null,
    insideViewport: br ? br.top >= 0 && br.bottom <= window.innerHeight + 1 : null,
  };
});

// 选 GoLand：记住选择 + 立刻启动 + 主按钮换成它
let openInPickError = null;
const openInPick = await page
  .evaluate(async () => {
    const items = [...document.querySelectorAll('.pg-picker-menu .pg-picker-item')];
    const target = items.find((i) => i.querySelector('.pg-picker-label')?.textContent === 'GoLand');
    if (!target) return { clicked: false };
    target.click();
    await new Promise((r) => setTimeout(r, 400));
    const main = document.querySelector('.pg-opentarget-main');
    return {
      clicked: true,
      calls: (globalThis.__piggyMock?.openCalls ?? []).map((c) => ({ ...c })),
      app: main?.getAttribute('data-open-target-id') ?? null,
      label: main?.textContent ?? null,
      stored: localStorage.getItem('piggy.open-in-app.choice'),
      menuClosed: !document.querySelector('.pg-picker-menu'),
    };
  })
  .catch((e) => {
    openInPickError = String(e).split('\n')[0];
    return { clicked: false };
  });

// 重载一次：冷启动必须读回上次选择（DSH 也是持久化 last choice）。
// ⚠️ 第 1 段注册的 addInitScript **每次导航都会清 localStorage**，所以这里把
// "重载前真实读到的那个值"原样放回去：**写**那一半由上面的 `openInPick.stored` 证明，
// 这里证明的是另一半 —— 冷启动读到已存的值就显示它（而不是永远显示列表第一个）。
const storedBeforeReload = await page.evaluate(() =>
  localStorage.getItem('piggy.open-in-app.choice'),
);
await page.addInitScript((v) => {
  if (v) localStorage.setItem('piggy.open-in-app.choice', v);
}, storedBeforeReload);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15000 });
await page.waitForTimeout(900);
await unfoldTranscript();
const openInAfterReload = await page.evaluate(() => {
  const main = document.querySelector('.pg-opentarget-main');
  return {
    present: !!main,
    app: main?.getAttribute('data-open-target-id') ?? null,
    label: main?.textContent ?? null,
    splits: document.querySelectorAll('.pg-opentarget-split').length,
  };
});

/* ---------- 9. 「打开方式」文件那一档：系统文件关联（预览头部） ---------- */
// 与第 8 段的区别是**数据源**：会话头部那颗走宿主白名单目录，预览头部这颗走
// **操作系统的文件关联**（这个 .md 现在能由哪些应用打开）。这里量的是接线对不对：
// 主按钮 = 系统默认应用、菜单列出全部处理器 + 「显示文件位置」、三条路送出的参数各不相同。
//
// 顺带把**语言判定**也量了：`.rs` 只在新表（`monaco-langs.ts`）里，
// 预览头部原来那张 16 项的本地表认不出它 —— 那正是"语言条写着 plaintext、
// 正文一行都不上色"的静默降级（docs/15 规矩 25）。
// ⚠️ 必须用 page.evaluate 读：Node 侧的 globalThis 上没有 __piggyMock
const pathCalls = () =>
  page.evaluate(() => (globalThis.__piggyMock?.pathCalls ?? []).map((c) => ({ ...c })));

const openInFile = await page.evaluate(async () => {
  const editor = await import('/src/features/workspace/EditorArea.tsx');
  editor.openPreviewTab('probe', '/Users/mock/proj/lib.rs', 'lib.rs');
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('.pg-preview-head .pg-opentarget-split')) break;
  }
  await new Promise((r) => setTimeout(r, 300));
  const pane = [...document.querySelectorAll('.pg-preview')].at(-1);
  const head = pane?.querySelector('.pg-preview-head');
  const split = head?.querySelector('.pg-opentarget-split');
  const main = split?.querySelector('.pg-opentarget-main');
  const chev = split?.querySelector('.pg-opentarget-chevron');
  if (!head || !split || !main || !chev) return { present: false };
  const cs = getComputedStyle(split);
  const r = split.getBoundingClientRect();
  const mr = main.getBoundingClientRect();
  const top = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
  return {
    present: true,
    kind: split.getAttribute('data-open-target'),
    size: split.getAttribute('data-size'),
    title: main.getAttribute('title'),
    hasIcon: !!main.querySelector('img[data-icon-kind="image"]'),
    width: Math.round(r.width),
    height: Math.round(r.height),
    borderWidth: parseFloat(cs.borderTopWidth),
    hittable: !!top && (top === main || main.contains(top)),
    // 它是文档动作位里的**最后一个**（DSH：打开方式在 wrap/reload 之后）
    lastInHead: [...head.querySelectorAll('button')].at(-1) === chev,
    // 顺带：语言条现在认得出 .rs（本地那张 16 项表认不出）
    lang: head.querySelector('.pg-preview-lang')?.textContent ?? null,
    tokens: new Set(
      [...(pane?.querySelectorAll('.view-line span[class^="mtk"]') ?? [])].map((s) => s.className),
    ).size,
  };
});

let openInFileError = null;
if (openInFile.present) {
  await page.click('.pg-preview-head .pg-opentarget-main', { timeout: 5000 })
    .catch((e) => (openInFileError = String(e).split('\n')[0]));
  await page.waitForTimeout(300);
}
const afterPrimary = (await pathCalls()).at(-1) ?? null;

if (openInFile.present) {
  await page.click('.pg-preview-head .pg-opentarget-chevron', { timeout: 5000 })
    .catch((e) => (openInFileError = String(e).split('\n')[0]));
  await page.waitForTimeout(250);
}
const fileMenu = await page.evaluate(() => {
  const items = [...document.querySelectorAll('.pg-picker-menu .pg-picker-item')];
  const box = document.querySelector('.pg-picker-menu')?.getBoundingClientRect();
  const anchor = document.querySelector('.pg-preview-head .pg-opentarget-split')?.getBoundingClientRect();
  return {
    labels: items.map((i) => i.querySelector('.pg-picker-label')?.textContent ?? null),
    withImage: items.filter((i) => i.querySelector('img[data-icon-kind="image"]')).length,
    withGeneric: items.filter((i) => i.querySelector('svg[data-icon-kind="generic"]')).length,
    belowAnchor: box && anchor ? box.top >= anchor.bottom - 1 : null,
  };
});

// 选「显示文件位置」：必须走 reveal（不是 open）
let revealError = null;
await page
  .evaluate(async () => {
    const items = [...document.querySelectorAll('.pg-picker-menu .pg-picker-item')];
    const target = items.find((i) => (i.textContent ?? '').includes('显示文件位置'));
    target?.click();
    await new Promise((r) => setTimeout(r, 400));
  })
  .catch((e) => (revealError = String(e).split('\n')[0]));
const afterReveal = (await pathCalls()).at(-1) ?? null;

/* ---------- 10. Monaco 实例：可见才创建 + 超水位回收（不再有"已达上限"的墙） ---------- */
// 起因（用户）："monaco editor 很吃资源吗？能放开限制 editor 个数吗？"
// 实测（`editor.create` 直接量，见 monaco-pool.ts 注释）：首个 ~9MB（含核心），
// 之后每个 ~0.5–1.5MB / ~70ms。真正的毛病不是开销，而是旧 `MAX_INSTANCES = 6` 那道墙：
// dockview 保留非活动面板的 React 树 → 每开一个预览标签就永久多一个实例 → 第 7 个开始
// 显示"请关闭部分预览标签"，而且关掉也回不来（"已超限"只在首次渲染算一次）。
const monacoBefore = await page.evaluate(() => ({
  live: globalThis.__piggyMonacoPool?.liveEditors() ?? -1,
  heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
}));

// 连开 8 个预览标签（每个不同 key = 不同面板，dockview 会把它们都留着）
await page.evaluate(async () => {
  const editor = globalThis.__piggyEditor;
  for (let i = 1; i <= 8; i += 1) {
    editor.openPreviewTab(`pool-${i}`, `/Users/mock/proj/pool${i}.rs`, `pool${i}.rs`);
    await new Promise((r) => setTimeout(r, 350));
  }
  await new Promise((r) => setTimeout(r, 600));
});
const monacoOpened = await page.evaluate(() => {
  const pool = globalThis.__piggyMonacoPool;
  const pane = [...document.querySelectorAll('.pg-preview')].at(-1);
  return {
    live: pool?.liveEditors() ?? -1,
    ids: pool?.liveEditorIds?.() ?? [],
    watermark: pool?.MAX_LIVE_EDITORS ?? null,
    refused: [...document.querySelectorAll('.pg-missing')].filter((n) =>
      (n.textContent ?? '').includes('上限'),
    ).length,
    tabs: document.querySelectorAll('.dv-tab').length,
    marks: document.querySelectorAll('.pg-monaco').length,
    heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    lastLang: pane?.querySelector('.pg-preview-lang')?.textContent ?? null,
    lastMounted: !!pane?.querySelector('.monaco-editor'),
  };
});

// 切回第一个标签：被回收的那个必须能**重新建出来**（预览内容要真的回来）
await page.evaluate(async () => {
  globalThis.__piggyDock?.getPanel('preview:pool-1')?.api.setActive();
  await new Promise((r) => setTimeout(r, 800));
});
const monacoSwitchedBack = await page.evaluate(() => {
  const pane = [...document.querySelectorAll('.pg-preview')].at(-1);
  const spans = [...(pane?.querySelectorAll('.view-line span[class^="mtk"]') ?? [])];
  return {
    live: globalThis.__piggyMonacoPool?.liveEditors() ?? -1,
    mounted: !!pane?.querySelector('.monaco-editor'),
    tokens: new Set(spans.map((s) => s.className)).size,
    firstLine: pane?.querySelector('.view-line')?.textContent ?? '',
    refused: [...document.querySelectorAll('.pg-missing')].filter((n) =>
      (n.textContent ?? '').includes('上限'),
    ).length,
    heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
  };
});


/* ---------- 11. 提供商配置页（「模型」一节，DSH ui-settings-models 的 Piggy 版） ----------
 * 起因（用户）："很多 GUI coding agent 都有方便的 provider/模型配置页面，帮我优化本项目的配置页"，
 * 并给了 DSH 的设置页与另一个 agent 的提供商管理页两张截图。
 *
 * 这一段要拦的是**jsdom 拦不住**的那几类失败：
 *   ① 列表根本没接上 IPC（长着提供商的样子，其实是写死的空态）；
 *   ② 密钥来源不说清楚 —— 本机真实形态就是"models.json 内联密钥 + auth.json 为空"，
 *      而 pi 的优先级是 auth > models.json > 环境变量，界面不写来源 = 改了没生效也查不出来；
 *   ③ "检测"是个假按钮（不真发请求、或发了不带地址/协议）；
 *   ④ "获取可用模型"拿回来的清单进不了模型表；
 *   ⑤ 保存的载荷形状不对（该空串删键的写成空串、该跟随现状的偷偷换地方）；
 *   ⑥ 列表不会随保存刷新（保存成功但行没变 = 用户以为没保存）。
 */
const providers = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const qa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const btn = (root, text) =>
    qa('button', root).find((b) => (b.textContent ?? '').trim() === text) ?? null;
  /** 受控输入必须用原生 setter 绕过 React 的 value tracker，否则事件被判成"值没变"。 */
  const type = async (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(30);
  };

  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(700);

  const nav = qa('.pg-settings-navitem').map((b) => (b.textContent ?? '').trim());
  const cardOf = (id) => qa('.pg-provider-card').find((c) => c.dataset.provider === id) ?? null;
  const rowIds = () => qa('.pg-provider-card').map((c) => c.dataset.provider);
  const listMeta = () => {
    const c = cardOf('cc-switch-deep-seek');
    return c ? (c.querySelector('.pg-provider-meta')?.textContent ?? '') : null;
  };
  const list = {
    nav,
    rows: rowIds(),
    dotsOn: qa('.pg-cred-dot.is-on').length,
    dotsOff: qa('.pg-cred-dot.is-off').length,
    meta: listMeta(),
    // 自定义标记与"默认"标记必须看得见
    tags: qa('.pg-provider-card .pg-provider-tag').map((t) => t.textContent),
    addButton: !!btn(document, '+ 添加模型提供商'),
  };

  // 编辑 → 检测：必须真发一次 provider_discover，并把"测了什么"写出来
  const card = cardOf('cc-switch-deep-seek');
  btn(card, '编辑')?.click();
  await sleep(300);
  const editor = cardOf('cc-switch-deep-seek')?.querySelector('.pg-provider-editor') ?? null;
  const edit = {
    present: !!editor,
    keyPlaceholder: editor?.querySelector('[data-testid="pg-key-input"]')?.placeholder ?? null,
    keyMeta: editor?.querySelector('.pg-key-meta')?.textContent ?? null,
    storeValue: editor?.querySelector('.pg-key-meta .ant-select-content')?.textContent ?? null,
    customizedCollapsed: editor ? !editor.querySelector('.pg-customized')?.open : null,
  };
  // 读 mock 后端自己的调用记录（又是"必须拿应用自己那一份模块"）
  const ops = () => (globalThis.__piggyMock?.providerOps ?? []).map((o) => ({ name: o.name, args: { ...o.args } }));
  btn(editor, '检测')?.click();
  await sleep(700);
  const probe = {
    ok: editor?.querySelector('.pg-probe-ok')?.textContent ?? null,
    error: editor?.querySelector('.pg-error')?.textContent ?? null,
    ops: ops(),
  };

  // 获取可用模型 → 勾一个 → 加入模型表
  editor?.querySelector('.pg-customized')?.setAttribute('open', '');
  await sleep(150);
  btn(editor, '获取可用模型')?.click();
  await sleep(700);
  const dialogRows = qa('[data-fetch-id]').map((r) => r.dataset.fetchId);
  const alreadyDisabled = qa('[data-fetch-id="deepseek-flash"] input').every((i) => i.disabled);
  const box = qa('[data-fetch-id="mock-pro"] input')[0] ?? null;
  box?.click();
  await sleep(150);
  const adopt = qa('.ant-modal-footer button').find((b) => (b.textContent ?? '').includes('添加所选')) ?? null;
  adopt?.click();
  await sleep(400);
  const modelRowIds = qa('.pg-modelrows-table tbody tr').map(
    (tr) => tr.querySelector('input')?.value ?? '',
  );
  const fetch = { dialogRows, alreadyDisabled, adoptedVisible: modelRowIds.includes('mock-pro'), modelRowIds };

  // 保存：先写配置、再写密钥；密钥存储位置跟随现状（这一行是 models.json 内联）
  const keyInput = editor?.querySelector('[data-testid="pg-key-input"]') ?? null;
  if (keyInput) await type(keyInput, 'sk-ui-gate-key');
  const before = ops().length;
  btn(editor, '保存')?.click();
  await sleep(1200);
  const save = {
    meta: listMeta(),
    savedNotice: document.querySelector('.pg-providers-saved')?.textContent ?? null,
    rows: rowIds(),
  };

  // 添加流程：目录里挑一个（deepseek 还没配置）→ 地址要带出目录默认值
  btn(document, '+ 添加模型提供商')?.click();
  await sleep(300);
  const selectContent = document.querySelector('[data-testid="pg-catalog-select"] .ant-select-content');
  selectContent?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await sleep(400);
  const options = qa('.ant-select-item-option').map((o) => (o.textContent ?? '').trim());
  const opt = qa('.ant-select-item-option').find((o) => (o.textContent ?? '').includes('deepseek'));
  if (opt) {
    opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    opt.click();
  }
  await sleep(400);
  const addEditor = document.querySelector('.pg-provider-addcard .pg-provider-editor');
  const add = {
    options,
    editorPresent: !!addEditor,
    // 选目录项后地址应预填成目录里的默认值（而不是空白让人自己猜）
    baseUrl: addEditor?.querySelector('[data-testid="pg-baseurl-input"]')?.value ?? null,
    apiText: addEditor?.querySelector('.pg-customized-body .ant-select-content')?.textContent ?? null,
  };
  btn(addEditor, '保存')?.click();
  await sleep(1200);
  add.rowsAfterSave = rowIds();
  add.noticeAfterSave = document.querySelector('.pg-providers-saved')?.textContent ?? null;

  return { list, edit, probe, fetch, save, add, opsAfterSave: ops().slice(before) };
});

/* ---------- 12. 配置页与预览的两个"只有真跑才会暴露"的坑（2026-09-24 用户实测反馈） ----------
 * ① **「检测」按钮的文字变成竖排单字**：`.pg-key-row` 是 flex 行，按钮 `flex-shrink` 默认 1，
 *    而中文按钮的 min-content 宽度 = **一个字**，于是"检测"两字各占一行（实测 51×44）。
 *    截图里那个按钮看起来就像坏了 —— 这类"几何塌掉"jsdom 量不到。
 * ② **第二次点「高级」JSON 就空了**：Monaco 的初值只在 create() 那一刻取一次，而值是异步读来的。
 *    第一次打开时 Monaco 还要下 chunk，值先到（正常）；第二次 chunk 已在内存里，编辑器在一个
 *    微任务内就建好了，值还没回来 → 停在初始 `{}`，且此后永不更新。
 *    顺带锁住修法的副作用：编程式写入**不许**把编辑器标成"已编辑"（保存按钮得还是灰的）。
 * ③ 顺带量一下**编辑器贡献**在不在（⌘F / 折叠）：只 import `editor.api` 时一个贡献都不在图里。
 *
 * ⚠️ ③ 必须排在 ② 之前：JSON 语言服务自己会把编辑器贡献拽进依赖图（monaco 0.56 的
 * `languages/features/json/workerManager.js` → `internal/common/workers.js`），先开「高级」
 * 的话这条核对永远是绿的 —— 那样"预览里没有折叠"这个真问题会被漏掉（反证时实测过）。
 */

/* ---------- 12a. 编辑器贡献：折叠控件（真浏览器量 DOM 装饰） ---------- */
const contributions = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await globalThis.__piggyEditor.openPreviewTab('contrib-1', '/Users/mock/proj/lib.rs', 'lib.rs');
  await sleep(1600);
  // ⚠️ 不能取 `.at(-1)`：dockview 把非活动面板的 React 树留着（DOM 里在、布局里不在），
  // 而 `MonacoHost` 对不可见面板**根本不创建**编辑器 —— 取末位会量到一个没有编辑器的隐藏面板。
  // 按"真的有尺寸"挑当前可见的那个。
  const pane = [...document.querySelectorAll('.pg-preview')].find((p) => {
    const r = p.getBoundingClientRect();
    return p.querySelector('.monaco-editor') && r.width > 50 && r.height > 50;
  });
  const ed = pane?.querySelector('.monaco-editor');
  // 点击坐标要落在**正文行**上：编辑器左边缘 +40px 是行号/装订线，实测点在那里
  // `document.activeElement` 还是 BODY（编辑器没拿到焦点）→ 后面 ⌘F 自然无效。
  const lineRect = ed?.querySelector('.view-line')?.getBoundingClientRect() ?? null;
  const boxRect = ed?.getBoundingClientRect() ?? null;
  return {
    folding: ed?.querySelectorAll('.codicon-folding-expanded, .codicon-folding-collapsed').length ?? -1,
    lines: ed?.querySelectorAll('.view-line').length ?? -1,
    clickAt: lineRect
      ? { x: Math.round(lineRect.left + 60), y: Math.round(lineRect.top + 6) }
      : boxRect
        ? { x: Math.round(boxRect.left + 150), y: Math.round(boxRect.top + 20) }
        : null,
  };
});

/* ---------- 12b. 编辑器贡献：⌘F 查找框 ----------
 * 用**真按键**：合成 keydown 在 Monaco 0.56（EditContext 输入路径）下不生效，
 * 实测合成事件 false、真按键 true —— 门禁不能因此报假红。 */
if (contributions.clickAt) {
  await page.mouse.click(contributions.clickAt.x, contributions.clickAt.y);
  await page.waitForTimeout(300);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
  await page.waitForTimeout(700);
}
contributions.findWidget = await page.evaluate(() => ({
  inDocument: document.querySelectorAll('.find-widget').length,
  inPreview: [...document.querySelectorAll('.pg-preview')].reduce(
    (n, p) => n + p.querySelectorAll('.find-widget').length, 0),
}));

/* ---------- 12c. 配置页：「检测」按钮几何 + 两次进「高级」 ---------- */
const settingsEdge = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const qa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const section = async (label) => {
    const b = qa('.pg-settings-navitem').find((x) => (x.textContent ?? '').trim() === label);
    if (!b) throw new Error(`找不到设置节：${label}`);
    b.click();
    await sleep(900);
  };
  const editorText = (file) => {
    const host = document.querySelector(`[data-raw-file="${file}"] .pg-monaco`);
    const lines = [...(host?.querySelectorAll('.view-line') ?? [])].map((l) => l.textContent ?? '');
    return { lines: lines.length, text: lines.join('\n') };
  };
  const saveDisabled = (file) => {
    const box = document.querySelector(`[data-raw-file="${file}"]`);
    // antd 会在两个汉字之间插空格，所以按"去掉空白后相等"来认
    const b = [...(box?.querySelectorAll('button') ?? [])].find(
      (x) => (x.textContent ?? '').replace(/\s/g, '') === '保存',
    );
    return b ? b.disabled : null;
  };

  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(700);

  // ① 「检测」按钮的几何
  await section('模型');
  const card = qa('.pg-provider-card')[0];
  [...(card?.querySelectorAll('button') ?? [])].find((b) => (b.textContent ?? '').trim() === '编辑')?.click();
  await sleep(500);
  const probeBtn = qa('.pg-key-row button').find((b) => (b.textContent ?? '').trim() === '检测') ?? null;
  const rect = probeBtn?.getBoundingClientRect() ?? null;
  const probe = probeBtn
    ? {
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        whiteSpace: getComputedStyle(probeBtn).whiteSpace,
        // 一行放得下：滚动高度与可视高度一致（竖排时 scrollHeight 会远超 clientHeight）
        fitsOneLine: Math.abs(probeBtn.scrollHeight - probeBtn.clientHeight) <= 2,
        rowW: Math.round(document.querySelector('.pg-key-row')?.getBoundingClientRect().width ?? 0),
      }
    : null;

  // ② 两次进「高级」
  await section('高级');
  const first = {
    models: editorText('models_read'),
    settings: editorText('settings_read'),
    saveDisabled: [saveDisabled('models_read'), saveDisabled('settings_read')],
  };
  await section('通用设置');
  await section('高级');
  const second = {
    models: editorText('models_read'),
    settings: editorText('settings_read'),
    saveDisabled: [saveDisabled('models_read'), saveDisabled('settings_read')],
  };
  return { probe, first, second };
});

/* ---------- 14. 会话标题生成 + 右键菜单（docs/03 §2.16、docs/04 §2.4） ----------
 * 三件事只有在真浏览器里才量得到或才成立：
 *   (a) **菜单的贴边内收**——jsdom 的 getBoundingClientRect 全是 0，
 *       被视口切掉一半这种坏法在那里永远量不出来（docs/15 规矩 32）；
 *   (b) 右键是**真按键**（`page.mouse.click(..., {button:'right'})`），
 *       `contextmenu` 事件在真浏览器里走的是另一条路；
 *   (c) 生成完侧栏那一行**真的换了文字**——这条要跨 IPC + 重渲染。 */
const sessionTitle = await page.evaluate(async () => {
  const qa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const rows = qa('.pg-session-row');
  return {
    rowCount: rows.length,
    firstRect: rows[0]?.getBoundingClientRect().toJSON() ?? null,
    hasIcon: !!rows[0]?.querySelector('.pg-session-titlegen'),
    iconLabel: rows[0]?.querySelector('.pg-session-titlegen')?.getAttribute('aria-label') ?? null,
    titleBefore: (rows[0]?.querySelector('.pg-session-title')?.textContent ?? '').trim(),
  };
});

// 真右键：在会话行上按下右键，菜单应该出现在指针位置附近
if (sessionTitle.firstRect) {
  await page.mouse.click(
    Math.round(sessionTitle.firstRect.x + 60),
    Math.round(sessionTitle.firstRect.y + sessionTitle.firstRect.height / 2),
    { button: 'right' },
  );
  await page.waitForTimeout(400);
}
const menuProbe = await page.evaluate(() => {
  const m = document.querySelector('.pg-menu');
  if (!m) return { present: false };
  const r = m.getBoundingClientRect();
  const items = [...m.querySelectorAll('.pg-menu-label')].map((e) => (e.textContent ?? '').trim());
  return {
    present: true,
    role: m.getAttribute('role'),
    items,
    // 贴边内收：菜单必须整个落在视口里
    insideViewport:
      r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    // 菜单项不能竖排（中文按钮塌成竖排是踩过的坑）
    anyWrapped: [...m.querySelectorAll('.pg-menu-item')].some(
      (i) => i.getBoundingClientRect().height > 40,
    ),
    focused: document.activeElement === m,
    inBody: m.parentElement === document.body || m.closest('body') !== null,
  };
});

// 右下角再开一次：必须往左上翻，而不是被切掉
const cornerProbe = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const row = document.querySelector('.pg-session-row');
  if (!row) return { ok: false };
  window.dispatchEvent(new Event('scroll', { bubbles: true }));
  await sleep(100);
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      clientX: window.innerWidth - 2,
      clientY: window.innerHeight - 2,
    }),
  );
  await sleep(250);
  const m = document.querySelector('.pg-menu');
  if (!m) return { ok: false, why: 'menu 没开' };
  const b = m.getBoundingClientRect();
  const out = {
    ok: true,
    insideViewport: b.left >= 0 && b.top >= 0 && b.right <= window.innerWidth && b.bottom <= window.innerHeight,
    // 原点在右下角 → 菜单必须整体在指针左侧/上方
    flipped:
      b.right <= window.innerWidth - 1 && b.bottom <= window.innerHeight - 1,
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(150);
  out.closedByEscape = !document.querySelector('.pg-menu');
  return out;
});

// 点「生成标题」：走完整的 IPC 往返，侧栏那一行必须换文字
let titleRun = { clicked: false };
if (sessionTitle.firstRect) {
  await page.mouse.click(
    Math.round(sessionTitle.firstRect.x + 60),
    Math.round(sessionTitle.firstRect.y + sessionTitle.firstRect.height / 2),
    { button: 'right' },
  );
  await page.waitForTimeout(300);
  const clicked = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.pg-menu-item')];
    const hit = items.find((i) => (i.textContent ?? '').includes('生成标题'));
    if (!hit) return false;
    hit.click();
    return true;
  });
  await page.waitForTimeout(900);
  titleRun = await page.evaluate(
    (before) => {
      const row = document.querySelector('.pg-session-row');
      return {
        clicked: true,
        titleAfter: (row?.querySelector('.pg-session-title')?.textContent ?? '').trim(),
        changed: (row?.querySelector('.pg-session-title')?.textContent ?? '').trim() !== before,
        menuClosed: !document.querySelector('.pg-menu'),
        ops: (globalThis.__piggyMock?.sessionTitleOps ?? []).map((o) => o.name),
      };
    },
    sessionTitle.titleBefore,
  );
  titleRun.clicked = clicked;
}

/* 14b. 改名之后**上方标题与标签页标题**也要跟着变（用户 2026-09-23 报：
 *      "点击重新生成标题之后，上方的标题也要更新"）。
 *
 * 为什么只有真浏览器能量：会话头部与标签页标题是两个不同的渲染点 ——
 * 头部读 tabs store 的 `sessionName`，标签页标题是 dockview 面板自己的 `title`
 * （我们靠 `PgTab` 里的 `api.setTitle` 推过去）。侧栏那一行读的是 `session_list`，
 * 三者**各有各的来源**，只测侧栏就会漏掉"左边变了、上面还是旧的"。
 *
 * 走用户那条原路：点行上的图标（悬停出现的那颗），而不是右键菜单。 */
const titleSync = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rowTitle = () => (document.querySelector('.pg-session-row .pg-session-title')?.textContent ?? '').trim();
  const headTitle = () => (document.querySelector('.pg-session-head-title')?.textContent ?? '').trim();
  // 活动标签页的标题：dockview 给活动那一格加 `dv-active-tab`
  const tabTitle = () =>
    (document.querySelector('.dv-tab.dv-active-tab .dv-default-tab-content')?.textContent ?? '').trim();

  // 先把这一行的会话打开（已经开着就只是聚焦）——没有打开的标签就没有"上方标题"可量
  const row = document.querySelector('.pg-session-row');
  row?.querySelector('.pg-session-title')?.click();
  await sleep(1800);
  const before = { row: rowTitle(), head: headTitle(), tab: tabTitle(), headExists: !!document.querySelector('.pg-session-head-title') };

  const icon = row?.querySelector('.pg-session-titlegen');
  if (!icon) return { before, error: '这一行没有生成标题的图标' };
  icon.click();
  await sleep(2000);
  const after = { row: rowTitle(), head: headTitle(), tab: tabTitle() };

  /* 把设置页重新激活再走：下面几段要在设置页里导航，而 dockview 会把**非活动面板
     的内容摘出 DOM** —— 刚被我点开并聚焦的会话标签把设置页挤到后台，
     `.pg-settings-navitem` 就查不到了（实测：这一段跑完下一段直接抛
     "找不到设置节：通用设置"）。 */
  globalThis.__piggyDock?.getPanel('settings')?.focus();
  await sleep(700);

  return {
    before,
    after,
    label: icon.getAttribute('aria-label'),
    // 三处必须**一致**：名字只有一个真相（会话文件里的 session_info）
    agree: after.row === after.head && after.head === after.tab,
    rowChanged: after.row !== before.row,
    headChanged: after.head !== before.head,
    tabChanged: after.tab !== before.tab,
  };
});

/* 通用设置里的「标题模型 / 思考强度」下拉（docs/04 §2.2）。
 *
 * 这里量的是三件**只有真浏览器 + 真点击**才成立的事：
 *   (a) antd 的下拉是 portal 到 body 的，jsdom 里量不到它的**实际位置**——
 *       被视口切掉一半这种坏法只有真布局看得出来（规矩 32）；
 *   (b) 选项文字是不是按 provider 分组、有没有长到折行；
 *   (c) 选完之后**值真的存下来了**（mock 会把 perf_config_save 应用到 mockTitleCfg，
 *       与真机 perf_config_save 的读-改-写同义）——只断言"发了命令"是不够的。 */
const titleSettings = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const qa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const nav = (label) => {
    const b = qa('.pg-settings-navitem').find((x) => (x.textContent ?? '').trim() === label);
    if (!b) throw new Error(`找不到设置节：${label}`);
    b.click();
  };
  const openSel = async (attr) => {
    const el = document.querySelector(`[${attr}] .ant-select-content`);
    if (!el) return false;
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await sleep(250);
    return true;
  };
  const options = () =>
    // 只在**当前可见**的那个下拉里找：antd 关掉的下拉仍留在 DOM 里
    // （加 `ant-select-dropdown-hidden`），不排除的话模型与思考两个下拉的选项会混在一起
    qa('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option').map((o) => ({
      label: (o.textContent ?? '').trim(),
      // 折行/竖排时高度会异常（中文按钮塌成竖排是踩过的坑）
      h: Math.round(o.getBoundingClientRect().height),
    }));
  const pick = async (needle) => {
    const hit = qa(
      '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
      document.body,
    ).find((o) => (o.textContent ?? '').includes(needle));
    if (!hit) return false;
    hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(350);
    return true;
  };
  // **必须拷贝**：`mockTitleCfg` 是模块里的同一个对象，直接把引用放进返回值的话，
  // Puppeteer 是在 evaluate 结束**之后**才序列化它——那时它早被后面的操作改过了，
  // 于是"选之前是什么"读出来的是"选之后是什么"。这个坑本段的第三条断言自己抓到了。
  const cfg = () => ({ ...(globalThis.__piggyMock?.mockTitleCfg ?? {}) });

  nav('通用设置');
  await sleep(900);

  const base = cfg();
  const hasModelSel = !!document.querySelector('[data-title-model-select]');
  const hasThinkingSel = !!document.querySelector('[data-title-thinking-select]');
  // 只看**真的**手动输入框：`aria-label` 在下拉上也有，而 antd 的 Select 内部
  // 就是一个带 aria-label 的 input，不区分会永远为真
  const manualFallback = !!document.querySelector('input.ant-input[aria-label="标题模型"]');

  // —— 模型下拉：打开、量位置、看分组
  const openedModel = await openSel('data-title-model-select');
  const modelBox = document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')?.getBoundingClientRect() ?? null;
  const modelOptions = options();
  const groups = qa('.ant-select-item-group', document.body).map((g) => (g.textContent ?? '').trim());
  const pickedModel = await pick('glm-5.3-flash');
  const afterModel = cfg();

  // —— 思考强度：先挑一个**不支持推理**的模型，档位必须禁用并说明原因
  await openSel('data-title-model-select');
  const pickedPlain = await pick('no-think-model');
  await sleep(250);
  const thinkingDisabled = !!document
    .querySelector('[data-title-thinking-select]')
    ?.className.includes('ant-select-disabled');
  const reasonText = (document.querySelector('[data-title-thinking-note]')?.textContent ?? '').trim();

  // —— 换回支持推理的模型，再选一个档位：值必须真的存下来
  await openSel('data-title-model-select');
  await pick('glm-5.3');
  await sleep(200);
  const openedThinking = await openSel('data-title-thinking-select');
  const thinkingOptions = options();
  const pickedThinking = await pick('极高');
  const afterThinking = cfg();

  // 顺手收摊：菜单/下拉别留着影响后面的段落
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  await sleep(150);

  return {
    hasModelSel,
    hasThinkingSel,
    manualFallback,
    base,
    openedModel,
    modelInsideViewport: modelBox
      ? modelBox.left >= 0 && modelBox.top >= 0 &&
        modelBox.right <= window.innerWidth && modelBox.bottom <= window.innerHeight
      : false,
    modelBox: modelBox
      ? { x: Math.round(modelBox.x), y: Math.round(modelBox.y), w: Math.round(modelBox.width), h: Math.round(modelBox.height) }
      : null,
    modelOptions,
    groups,
    pickedModel,
    afterModel,
    pickedPlain,
    thinkingDisabled,
    reasonText,
    openedThinking,
    thinkingOptions,
    pickedThinking,
    afterThinking,
  };
});

/* 「标题模型 / 思考强度 / 手动输入」这一行的**几何**：三个窗口宽度各量一次（docs/04 §2.4）。
 *
 * 只有真浏览器量得出来：jsdom 里 getBoundingClientRect 全是 0，而"第二个下拉被挤到
 * 下一行、第一行右边留一大片空白"恰恰是纯几何问题（用户截图里的形状）。
 * 1180 是用户当时那个窗口的宽度——**它就是这次的回归点**，所以单独量一遍。 */
const titleRowLayout = {};
for (const width of [1280, 1180, 900]) {
  await page.setViewportSize({ width, height: 860 });
  await page.waitForTimeout(500);
  titleRowLayout[width] = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.pg-settings-row')].find((r) =>
      r.querySelector('[data-title-model-select], input.pg-title-modelinput'),
    );
    const info = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        w: Math.round(r.width),
        h: Math.round(r.height),
        cy: Math.round(r.y + r.height / 2),
        right: Math.round(r.right),
      };
    };
    const btn = [...(row?.querySelectorAll('button') ?? [])].find((b) =>
      ['手动输入', '从列表里选'].includes((b.textContent ?? '').trim()),
    );
    const items = {
      model: info(document.querySelector('[data-title-model-select]')),
      thinking: info(document.querySelector('[data-title-thinking-select]')),
      btn: info(btn),
    };
    // 换行的判据：中线相差 > 20px。**不能**直接比 top——按钮比下拉矮，
    // 同一行的两者 top 天然差几个像素（第一版就是这么误判的）。
    const cys = Object.values(items).filter(Boolean).map((b) => b.cy).sort((a, b) => a - b);
    let lines = 1;
    for (let i = 1; i < cys.length; i += 1) if (cys[i] - cys[i - 1] > 20) lines += 1;
    const editor = document.querySelector('.pg-settings-editor');
    // 会话目录那一行（docs/03 §2.18）：Windows 事故里"默认地址"是这条文案暴露出来的，
    // 所以门禁要求它**必须写着一条绝对路径**，别又是一个 `.pi/agent\sessions`。
    const dirRow = [...document.querySelectorAll('.pg-settings-row')].find((r) =>
      r.querySelector('input[placeholder*=".pi/agent/sessions"]'),
    );
    const dirText = (dirRow?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return {
      sessionDir: { text: dirText, absolute: /(^|[：:])\s*(\/|[A-Za-z]:\\|\\\\)/.test(dirText) },
      editorW: Math.round(editor?.getBoundingClientRect().width ?? 0),
      editorRight: Math.round(editor?.getBoundingClientRect().right ?? 0),
      items,
      lines,
      rowOverflow: row ? Math.round(row.scrollWidth - row.clientWidth) : -1,
      docOverflow: Math.round(document.documentElement.scrollWidth - window.innerWidth),
    };
  });
}
await page.setViewportSize({ width: 1280, height: 860 });
await page.waitForTimeout(300);

/* 「关于 Piggy 与许可」（docs/03 §2.17、docs/04 §2.5）。
 *
 * 这是 GPLv3 §5(d) 要求的那个界面，所以核对的是"**真的能看见全文**"：
 *   (a) 从侧栏版本号点开（鼠标用户最自然的入口）；
 *   (b) §0 要求显示的三件事都在（版权 / 无担保 / 怎么查看全文）；
 *   (c) 全文**限高可滚**——674 行直接铺开会把对话框撑到按钮都看不见，
 *       那样 "how to view a copy of this License" 就成了一句空话（真布局才量得出来）。 */
const aboutProbe = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chip = document.querySelector('.pg-brand-version');
  if (!chip) return { ok: false, why: '侧栏没有版本号（入口没了）' };
  const tag = chip.tagName.toLowerCase();
  chip.click();
  await sleep(700);
  const box = document.querySelector('[data-legal-notices]');
  if (!box) return { ok: false, why: '点了版本号没打开对话框', tag };
  const pre = document.querySelector('[data-legal-text]');
  const modal = document.querySelector('.ant-modal');
  const mr = modal?.getBoundingClientRect();
  const pr = pre?.getBoundingClientRect();
  const rows = [...document.querySelectorAll('[data-third-party]')].map((r) =>
    (r.textContent ?? '').trim(),
  );
  // 打开状态下量：对话框要落在视口里、全文区要真的能滚
  const out = {
    ok: true,
    tag,
    title: (document.querySelector('.ant-modal-title')?.textContent ?? '').trim(),
    copyright: (document.querySelector('[data-legal-copyright]')?.textContent ?? '').trim(),
    warranty: (document.querySelector('[data-legal-warranty]')?.textContent ?? '').trim(),
    textChars: (pre?.textContent ?? '').length,
    // 滚动容器是**对话框正文**（全文区自己不限高，避免两层滚动条）
    bodyScrollable: (() => {
      const b = document.querySelector('.ant-modal-body');
      return b ? b.scrollHeight > b.clientHeight + 8 : false;
    })(),
    textHeight: pr ? Math.round(pr.height) : 0,
    textInsideViewport: pr ? pr.bottom <= window.innerWidth + window.innerHeight : false,
    modalInsideViewport: mr
      ? mr.left >= 0 && mr.top >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight
      : false,
    modalRect: mr ? { x: Math.round(mr.x), y: Math.round(mr.y), w: Math.round(mr.width), h: Math.round(mr.height) } : null,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    thirdPartyRows: rows.length,
    thirdPartyText: rows.join(' | ').slice(0, 200),
    hasLicenseLink: !!box.querySelector('a[href^="https://www.gnu.org/"]'),
    bodyHasUndefined: /undefined|NaN/.test(box.textContent ?? ''),
  };
  // 收摊：Escape 关掉，别影响后面的段落
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(400);
  out.closedByEscape = !document.querySelector('[data-legal-notices]')?.closest('.ant-modal-wrap')
    || getComputedStyle(document.querySelector('[data-legal-notices]').closest('.ant-modal-wrap')).display === 'none';
  return out;
});

/* 会话预览滚动条（docs/04 §2.6、docs/12 §3）。
 *
 * 这一段的每一条都**必须**在真布局里量：
 *   (a) 刻度是 20×2 的小线、靠 `scaleX` 表达状态 —— jsdom 里 transform 与颜色都量不出来；
 *   (b) "亮的那条跟着滚动走"要真的滚一下才成立；
 *   (c) **主体仍然居中**：两侧各加 44px 留白之后，正文列的中心必须仍在转录容器中心
 *       （差几个像素就会被看出来，而这类偏差在单测里完全不存在）；
 *   (d) 预览框不能被视口切掉、也不能盖住正文列。 */
const turnRail = { steps: {} };
{
  // 打开一个会话（列表第一行），等转录与滚动条就绪
  await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const row = document.querySelector('.pg-session-row');
    row?.click();
    await sleep(1200);
  });

  const readRail = () =>
    page.evaluate(() => {
      const wrap = document.querySelector('.pg-transcript-wrap');
      const rail = document.querySelector('[data-turn-rail]');
      const marks = [...document.querySelectorAll('[data-rail-mark]')];
      const active = marks.find((m) => m.classList.contains('is-active')) ?? null;
      const tick = (el) => {
        const before = el ? getComputedStyle(el, '::before') : null;
        return before
          ? {
              w: before.width,
              h: before.height,
              transform: before.transform,
              background: before.backgroundColor,
            }
          : null;
      };
      const col = document.querySelector('.pg-transcript > *');
      const transcript = document.querySelector('.pg-transcript');
      const r = (el) => (el ? el.getBoundingClientRect() : null);
      const wrapBox = r(wrap);
      const railBox = r(rail);
      const colBox = r(col);
      const trBox = r(transcript);
      return {
        side: wrap?.getAttribute('data-rail-side') ?? null,
        hasRail: !!rail,
        railBox: railBox ? { x: Math.round(railBox.x), w: Math.round(railBox.width), h: Math.round(railBox.height), cy: Math.round(railBox.y + railBox.height / 2) } : null,
        transcriptBox: trBox ? { x: Math.round(trBox.x), w: Math.round(trBox.width), cy: Math.round(trBox.y + trBox.height / 2) } : null,
        colBox: colBox ? { x: Math.round(colBox.x), w: Math.round(colBox.width), cx: Math.round(colBox.x + colBox.width / 2) } : null,
        markCount: marks.length,
        markBox: marks[0] ? { h: Math.round(marks[0].getBoundingClientRect().height) } : null,
        activeCount: marks.filter((m) => m.classList.contains('is-active')).length,
        activeTurn: active?.getAttribute('data-rail-mark') ?? null,
        tickRest: tick(marks.find((m) => !m.classList.contains('is-active')) ?? null),
        tickActive: tick(active),
        scrollTop: transcript ? Math.round(transcript.scrollTop) : -1,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        wrapBox: wrapBox ? { x: Math.round(wrapBox.x), w: Math.round(wrapBox.width) } : null,
      };
    });

  turnRail.steps.right = await readRail();

  // 悬停一条**靠下**的刻度：预览框必须出现、且内容对得上
  turnRail.steps.hover = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const marks = [...document.querySelectorAll('[data-rail-mark]')];
    // 挑**第 3 轮**：mock 里那一轮的回答是刻意写长的（约 300 字），
    // 只有它会超出预览框的 3 行上限，才能核对"clamp 裁掉 + 省略号 + 不被父容器切"。
    const target =
      marks.find((m) => m.getAttribute('data-rail-mark') === '3') ??
      marks[Math.min(3, marks.length - 1)];
    if (!target) return { ok: false, why: '没有刻度' };
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    await sleep(300);
    const box = document.querySelector('[data-rail-preview]');
    const r = box?.getBoundingClientRect();
    const promptEl = document.querySelector('[data-rail-preview-prompt]');
    const resEl = document.querySelector('[data-rail-preview-response]');
    const cs = (el) => (el ? getComputedStyle(el) : null);
    const lh = (el) => (el ? parseFloat(getComputedStyle(el).lineHeight) : 0);
    return {
      ok: true,
      turn: target.getAttribute('data-rail-mark'),
      prompt: (promptEl?.textContent ?? '').trim(),
      response: (resEl?.textContent ?? '').trim(),
      box: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) } : null,
      insideViewport: r ? r.x >= 0 && r.right <= window.innerWidth && r.y >= 0 && r.bottom <= window.innerHeight : false,
      // 排版：DSH 的两个 font 令牌（--dsw-font-xs-strong-13 = 500 13px/20px、--dsw-font-xxs-12 = 12px/18px）
      promptLineHeight: cs(promptEl)?.lineHeight ?? null,
      promptWeight: cs(promptEl)?.fontWeight ?? null,
      responseLineHeight: cs(resEl)?.lineHeight ?? null,
      // 正文是不是**恰好 3 行**、以及裁掉它的到底是 clamp 还是父容器的 max-height
      responseLines: resEl ? Math.round(resEl.clientHeight / lh(resEl)) : null,
      responseClamped: resEl ? resEl.scrollHeight > resEl.clientHeight : null,
      boxClipsContent: box ? box.scrollHeight > box.clientHeight + 1 : null,
      boxContentH: box?.scrollHeight ?? null,
    };
  });

  // 真鼠标（不是合成事件）：移到刻度上要出预览框，**移开要消失**。
  // 这条是用户报的那个 bug 的回归守卫：刻度只有 10px 高，鼠标移开时几乎不会落在
  // 另一条刻度上，所以"离开整条梯子"必须由 onPointerLeave 清掉。
  {
    const box = await page.evaluate(() => {
      const marks = [...document.querySelectorAll('[data-rail-mark]')];
      const el = marks[Math.min(2, marks.length - 1)];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (box) {
      await page.mouse.move(box.x, box.y);
      await page.waitForTimeout(350);
      turnRail.steps.hoverReal = await page.evaluate(() => ({
        present: !!document.querySelector('[data-rail-preview]'),
        prompt: (document.querySelector('[data-rail-preview-prompt]')?.textContent ?? '').trim(),
      }));
      // 移到正文中间（离开刻度梯）—— 注意这里在 **Node 侧**，没有 window
      const vp = page.viewportSize() ?? { width: 1280, height: 860 };
      await page.mouse.move(Math.round(vp.width / 2), 420);
      await page.waitForTimeout(350);
      turnRail.steps.leaveReal = await page.evaluate(() => ({
        present: !!document.querySelector('[data-rail-preview]'),
      }));
    } else {
      turnRail.steps.hoverReal = { present: false, prompt: '' };
      turnRail.steps.leaveReal = { present: false };
    }
  }

  // 滚一下：亮的那条要跟着换（这是"当前位置"的全部意义）
  turnRail.steps.scrolled = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const transcript = document.querySelector('.pg-transcript');
    const before = document.querySelector('[data-rail-mark].is-active')?.getAttribute('data-rail-mark') ?? null;
    if (transcript) {
      transcript.scrollTop = Math.round(transcript.scrollHeight * 0.45);
      transcript.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
    await sleep(500);
    return {
      before,
      after: document.querySelector('[data-rail-mark].is-active')?.getAttribute('data-rail-mark') ?? null,
      scrollTop: transcript ? Math.round(transcript.scrollTop) : -1,
    };
  });

  // 点一条刻度：转录要真的滚过去
  turnRail.steps.jumped = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const transcript = document.querySelector('.pg-transcript');
    const marks = [...document.querySelectorAll('[data-rail-mark]')];
    const first = marks[0];
    const before = transcript ? Math.round(transcript.scrollTop) : -1;
    first?.click();
    await sleep(700);
    return { before, after: transcript ? Math.round(transcript.scrollTop) : -1 };
  });

  // 切到左侧：滚动条换边，**正文仍然居中**
  turnRail.steps.left = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await globalThis.__piggyEditor.openSettingsTab();
    await sleep(600);
    const nav = [...document.querySelectorAll('.pg-settings-navitem')].find((x) => (x.textContent ?? '').trim() === '通用设置');
    nav?.click();
    await sleep(800);
    document.querySelector('[data-rail-option="left"]')?.click();
    await sleep(500);
    // 回到会话面板：走 dockview 的 API 而不是合成 click
    // （dockview 的标签监听的是 pointerdown 序列，`.click()` 唤不醒它）
    const panel = globalThis.__piggyDock?.panels?.find((p) => p.params?.kind === 'session');
    panel?.api?.setActive?.();
    await sleep(900);
    const wrap = document.querySelector('.pg-transcript-wrap');
    const rail = document.querySelector('[data-turn-rail]');
    const col = document.querySelector('.pg-transcript > *');
    const transcript = document.querySelector('.pg-transcript');
    const r = (el) => (el ? el.getBoundingClientRect() : null);
    const railBox = r(rail);
    const colBox = r(col);
    const trBox = r(transcript);
    return {
      side: wrap?.getAttribute('data-rail-side') ?? null,
      railX: railBox ? Math.round(railBox.x) : null,
      railLeftOfTranscript: railBox && trBox ? railBox.x < trBox.x + trBox.width / 2 : null,
      colCx: colBox ? Math.round(colBox.x + colBox.width / 2) : null,
      trCx: trBox ? Math.round(trBox.x + trBox.width / 2) : null,
    };
  });

  // 切回右侧收摊（别把状态留给后面的段落）
  turnRail.steps.restored = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await globalThis.__piggyEditor.openSettingsTab();
    await sleep(600);
    const nav = [...document.querySelectorAll('.pg-settings-navitem')].find((x) => (x.textContent ?? '').trim() === '通用设置');
    nav?.click();
    await sleep(700);
    document.querySelector('[data-rail-option="right"]')?.click();
    await sleep(400);
    const panel = globalThis.__piggyDock?.panels?.find((p) => p.params?.kind === 'session');
    panel?.api?.setActive?.();
    await sleep(700);
    const side = document.querySelector('.pg-transcript-wrap')?.getAttribute('data-rail-side') ?? null;
    // 收摊：把设置面板激活回去（本段之前是设置页在前台，别把状态改掉留给后面的段落）
    await globalThis.__piggyEditor.openSettingsTab();
    await sleep(400);
    return { side };
  });
}

/* ---------- 13. 插件页：四种来源 + 启停 + 安装任务 ----------
 * 这一页的价值全在"**状态是谁定的**"和"**操作真的落到了 pi 的文件上**"。
 * 所以核对三件事：(a) 四种来源各自的徽标/状态都渲染了；(b) 点开关会发出
 * plugin_set_enabled 且界面跟着变；(c) 点安装会真的产生一个任务并显示输出。 */
const plugins = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const qa = (sel, root = document) => [...root.querySelectorAll(sel)];
  // 自己保证设置页在前台：段与段之间不该依赖"上一段停在哪个标签"
  if (!document.querySelector('.pg-settings-navitem')) {
    await globalThis.__piggyEditor.openSettingsTab();
    await sleep(700);
  }
  const nav = (label) => {
    const b = qa('.pg-settings-navitem').find((x) => (x.textContent ?? '').trim() === label);
    if (!b) throw new Error(`找不到设置节：${label}`);
    b.click();
  };
  const ops = () =>
    (globalThis.__piggyMock?.pluginOps ?? []).map((o) => ({ name: o.name, args: { ...o.args } }));

  nav('插件');
  await sleep(700);

  const groups = qa('[data-plugin-group]').map((g) => ({
    id: g.getAttribute('data-plugin-group'),
    title: (g.querySelector('.pg-plugin-group-title')?.textContent ?? '').trim(),
    count: Number(g.getAttribute('data-plugin-count') ?? -1),
  }));
  const rows = qa('.pg-plugin-row').map((r) => ({
    key: r.getAttribute('data-plugin-key'),
    name: (r.querySelector('.pg-plugin-name')?.textContent ?? '').trim(),
    kind: (r.querySelector('.pg-plugin-kind')?.textContent ?? '').trim(),
    enabled: r.getAttribute('data-plugin-enabled') === '1',
    missing: r.classList.contains('is-missing'),
    // 行高：塌成竖排时行高会异常变大（"检测按钮竖起来"就是这个形状）
    h: Math.round(r.getBoundingClientRect().height),
  }));
  const switches = qa('.pg-plugin-row .ant-switch');
  const switchBox = switches[0]?.getBoundingClientRect() ?? null;
  const rowBox = qa('.pg-plugin-row')[0]?.getBoundingClientRect() ?? null;

  // 展开一条被 `-` 规则停用的：详情必须说清是哪一层哪条规则
  const off = qa('.pg-plugin-row').find((r) => r.getAttribute('data-plugin-enabled') === '0');
  off?.querySelector('.pg-plugin-name')?.click();
  await sleep(300);
  const enabledBy = (off?.querySelector('[data-plugin-enabled-by]')?.textContent ?? '').trim();
  const detailDl = !!off?.querySelector('.pg-plugin-detail');

  // 点开关：必须发出 plugin_set_enabled，且写完重新拉取后状态真的变了
  const before = ops().length;
  const target = qa('.pg-plugin-row').find((r) => r.getAttribute('data-plugin-key')?.includes('quiet.ts'));
  target?.querySelector('.ant-switch')?.click();
  await sleep(600);
  const sent = ops().slice(before).filter((o) => o.name === 'plugin_set_enabled');
  const afterToggle = qa('.pg-plugin-row')
    .find((r) => r.getAttribute('data-plugin-key')?.includes('quiet.ts'))
    ?.getAttribute('data-plugin-enabled');

  /* pi 内置扩展：**开关必须可点**（2026-10-09 改口径）。
     它们是合成路径 `builtin:<name>`、走普通资源解析，settings 里写 `-builtin:<name>`
     就能单独关掉（真机核对 mcp / llama.cpp 各一遍）。0.87 时代那句"不可停用、-ne 也
     关不掉"已经过期，门禁以前按那句断言"开关必须 disabled" —— 断言跟着事实走。 */
  const builtinRow = qa('.pg-plugin-row').find((r) => r.getAttribute('data-plugin-key')?.startsWith('builtin:'));
  const builtinSwitchEl = builtinRow?.querySelector('.ant-switch') ?? null;
  const builtinSwitch = builtinSwitchEl ? { disabled: builtinSwitchEl.disabled } : null;
  // 点一次：必须真的发出 plugin_set_enabled，且 key 是 `builtin:builtin:<name>`
  let builtinToggle = null;
  if (builtinSwitchEl && !builtinSwitchEl.disabled) {
    const beforeBuiltin = ops().length;
    builtinSwitchEl.click();
    await sleep(400);
    const sentB = ops().slice(beforeBuiltin).filter((o) => o.name === 'plugin_set_enabled');
    builtinToggle = sentB.length > 0 ? { key: String(sentB.at(-1).args?.key ?? ''), enabled: sentB.at(-1).args?.enabled } : null;
  }

  // 安装流程：裸包名要被拦下并给出 npm: 写法；填入示例后能装。
  //
  // ⚠️ 选择器用 `[role="dialog"]`，**不要**用 `.ant-modal-content`：
  // 那是 antd v5 的类名，6.6.5 换成了 rc-dialog 1.10 的结构
  // （`@rc-component/dialog/es/Dialog/Content/Panel.js:59,101` 只生成
  // `-body` / `-footer`，没有 `-content`）。用它选择会**静默选不到**——
  // 弹窗明明开着，断言却以为没开。
  const addBtn = qa('.pg-plugin-head-actions button')
    .find((b) => (b.textContent ?? '').replace(/\s/g, '') === '添加插件');
  const addBtnFound = !!addBtn;
  addBtn?.click();
  // ⚠️ 只认**可见**的那个对话框：antd 会把关闭的 Modal 留在 DOM 里
  // （除非组件显式 destroyOnHidden），于是 `[role="dialog"]` 可能先命中一个隐藏的空壳
  // ——本项目已经撞过一次（新增「关于与许可」对话框时，这一段全部拿到空字符串）。
  const visibleDialog = () => {
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      const wrap = d.closest('.ant-modal-wrap');
      if (!wrap || getComputedStyle(wrap).display !== 'none') return d;
    }
    return null;
  };
  const clickAt = performance.now();
  let dialogMs = -1;
  for (let i = 0; i < 60; i += 1) {
    if (visibleDialog()) {
      dialogMs = Math.round(performance.now() - clickAt);
      break;
    }
    await sleep(100);
  }
  const dlg = visibleDialog();
  const dlgBtn = (label) =>
    [...(dlg?.querySelectorAll('button') ?? [])].find(
      (b) => (b.textContent ?? '').replace(/\s/g, '') === label,
    ) ?? null;
  const input = dlg?.querySelector('input[type="text"]') ?? null;
  let bareProblem = '';
  if (input) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '@scope/pkg');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(700);
    bareProblem = (dlg.querySelector('.pg-plugin-dialog-error')?.textContent ?? '').trim();
  }
  const installDisabledWhenBad = dlgBtn('安装')?.disabled ?? null;
  dlg?.querySelectorAll('.pg-plugin-guide li button')[0]?.click();
  await sleep(700);
  const filled = input?.value ?? '';
  const installEnabled = dlgBtn('安装') ? !dlgBtn('安装').disabled : null;
  const recognized = (dlg?.querySelector('.pg-plugin-dialog-ok')?.textContent ?? '').trim();
  dlgBtn('安装')?.click();
  await sleep(1500);
  const job = document.querySelector('.pg-plugin-job');
  const jobText = (job?.textContent ?? '').trim();
  const jobLog = (job?.querySelector('.pg-plugin-job-log')?.textContent ?? '').trim();
  const installOps = ops().filter((o) => o.name === 'plugin_run');

  return {
    navLabels: qa('.pg-settings-navitem').map((b) => (b.textContent ?? '').trim()),
    groups,
    rows,
    switchRowAligned:
      switchBox && rowBox ? Math.abs(switchBox.top + switchBox.height / 2 - (rowBox.top + rowBox.height / 2)) < 12 : null,
    switchBox: switchBox ? { w: Math.round(switchBox.width), h: Math.round(switchBox.height) } : null,
    // 行内所有控件的垂直中心是否在同一条线上（塌成两行时会对不齐）
    rowCenters: (() => {
      const r = qa('.pg-plugin-row')[0];
      if (!r) return null;
      const end = r.querySelector('.pg-plugin-end');
      const cs = [...(end?.querySelectorAll('.ant-switch, button') ?? [])].map((e) => {
        const b = e.getBoundingClientRect();
        return Math.round(b.top + b.height / 2);
      });
      return cs.length === 0 ? null : Math.max(...cs) - Math.min(...cs);
    })(),
    enabledBy,
    detailDl,
    sent,
    afterToggle,
    builtinSwitch: builtinSwitch === null ? null : builtinSwitch.disabled,
    builtinToggle,
    addBtnFound,
    dialogMs,
    bareProblem,
    installDisabledWhenBad,
    filled,
    recognized,
    installEnabled,
    jobPresent: !!job,
    jobHasOutput: jobLog.includes('pi install'),
    jobText: jobText.slice(0, 200),
    installOps: installOps.map((o) => o.args),
  };
});


/* ---------- 15. 转录分页：打开即贴底 / 翻页不跳 / 回到底部（docs/03 §2.19、docs/04 §2.1）
   起因（2026-09-23 用户报）：① 长会话打开总停在**开头**；② 想"往上滚点加载更多"，还问
   这样能不能省计算。这一段每一条都只有真布局能量：贴底是几何、翻页不跳是几何、
   「回到底部」的出现条件是几何。jsdom 里 clientHeight 恒为 0，量不到任何一条。

   ⚠️ 两条纪律（都是踩过的坑）：
   · 灌 mock 数据必须走 `globalThis.__piggyMock`（**应用自己那一份**模块实例）——
     另 `import('/src/lib/mockBackend.ts')` 会拿到另一个实例，灌进去的数据应用看不见；
   · 会话必须点侧栏行打开（应用自己的路径），不要 import 一份 createTab/openSessionTab。 */
const paging = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mock = globalThis.__piggyMock;
  const stores = globalThis.__piggyStores;

  // 100 轮 = 200 行 → 4 页（mock 每页 50 行，与 Rust DEFAULT_LIMIT 一致）
  // 第 90 轮之后插一条压缩行（尾页覆盖最后约 25 轮，所以它在首屏里）：
  // 「对话里的压缩细节」这条核对不需要额外翻页就能量到
  mock.mockSetTranscriptRows(mock.mockBuildTranscript(100, { compactionAfterTurn: 90 }));
  // 先关掉前面几段留下的会话标签：点同一行会话时 openSessionTab 只会**聚焦**已有面板，
  // 不会重新装载 —— 那样量到的还是上一段用旧 mock 数据灌出来的转录（实测：17 行、无 hasMore）。
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(800);
  document.querySelector('.pg-session-row')?.click();
  await sleep(1800);

  const tabId = stores.useTabs.getState().activeTabId;
  const wrap = document.querySelector(`[data-tab-id="${tabId}"]`);
  const tr = wrap?.querySelector('.pg-transcript') ?? null;
  if (!tr) return { tabId, missing: true };

  const geom = () => ({
    scrollTop: Math.round(tr.scrollTop),
    scrollHeight: Math.round(tr.scrollHeight),
    clientHeight: Math.round(tr.clientHeight),
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
  });
  const loaded = () => (stores.useMessages.getState().tabs[tabId]?.ids ?? []).length;
  /** 阅读锚点：视口里第一条整行的文本 + 它距转录顶端的偏移。 */
  const anchor = () => {
    const top = tr.getBoundingClientRect().top;
    const rows = [...tr.querySelectorAll('.pg-vrow')];
    const first = rows.find((r) => r.getBoundingClientRect().top >= top - 1) ?? rows[0];
    return {
      text: (first?.textContent ?? '').slice(0, 24),
      top: first ? Math.round(first.getBoundingClientRect().top - top) : -1,
    };
  };
  const lastText = () => {
    const rows = [...tr.querySelectorAll('.pg-vrow')];
    return (rows.at(-1)?.textContent ?? '').slice(0, 30);
  };

  const onOpen = { ...geom(), loaded: loaded(), last: lastText() };
  const rail = wrap.querySelector('[data-turn-rail]');
  const railScroll = wrap.querySelector('.pg-rail-scroll');
  const hasOlderButton = !!tr.querySelector('[data-load-older]');
  // 刻度梯的覆盖面看的是**条目总数**（`data-rail-count`），不是 DOM 里的刻度数：
  // 梯子内部也是虚拟化的，DOM 里只有当前可视那一段（实测 49/100）。
  const railCount = Number(rail?.getAttribute('data-rail-count') ?? 0);
  const railUnloaded = Number(rail?.getAttribute('data-rail-unloaded-count') ?? 0);
  const outlineTurns = stores.useMessages.getState().tabs[tabId]?.outline?.length ?? 0;

  // 往上滚：离开底部 → 「回到底部」必须出现
  tr.scrollTop = 0;
  await sleep(250);
  // ⚠️ 「回到底部」是 `.pg-transcript` 的**兄弟**（挂在 `.pg-transcript-wrap` 上）：
  //    用 `tr.querySelector` 永远读到 null —— 这条核对曾经因此完全空转（点击也是空转）。
  const afterScrollUp = { ...geom(), toBottom: !!wrap.querySelector('[data-to-bottom]') };
  const beforePage = anchor();

  // 点「加载更早」：内容必须变多，而**阅读位置不许跳**
  tr.querySelector('[data-load-older]')?.click();
  await sleep(900);
  const anchorAfter = anchor();
  const afterPage = {
    loaded: loaded(),
    scrollHeight: Math.round(tr.scrollHeight),
    anchorBefore: beforePage,
    anchorAfter,
    drift: Math.abs(anchorAfter.top - beforePage.top),
    sameRow: anchorAfter.text === beforePage.text,
  };

  // ── 跳到**未载入**的第 1 轮：换窗（repage），只取那一页，绝不把中间那段读进来 ──
  // 先把梯子滚到顶，才能点到最后（最早）那条刻度。选最后一条 = 第 1 轮：
  // 它离当前窗口最远，"会不会把整段读进来"在这里最容易露馅。
  if (railScroll) railScroll.scrollTop = 0;
  await sleep(200);
  const marks = [...wrap.querySelectorAll('[data-rail-mark]')];
  const firstTurn = marks.find((m) => m.getAttribute('data-rail-mark') === '1') ?? marks[0];
  const loadedBeforeJump = loaded();
  const scrollHeightBeforeJump = Math.round(tr.scrollHeight);
  firstTurn?.click();
  await sleep(1800);
  const tabAfterJump = stores.useMessages.getState().tabs[tabId];
  const jump = {
    turn: firstTurn?.getAttribute('data-rail-mark') ?? null,
    loadedBefore: loadedBeforeJump,
    loadedAfter: (tabAfterJump?.ids ?? []).length,
    scrollHeightBefore: scrollHeightBeforeJump,
    scrollHeightAfter: Math.round(tr.scrollHeight),
    hasNewer: tabAfterJump?.hasNewer === true,
    toLatest: !!wrap.querySelector('[data-to-latest]'),
    showsFirstTurn: (tr.textContent ?? '').includes('第 1 轮的问题'),
  };
  // 换窗刚落地时的状态（下面 ② 会在 Node 侧用**真滚轮**往下推）
  /** 按钮几何：**带文字**的按钮不能被圆钮盒子裁掉（否则看起来像"没这个按钮"）。 */
  const buttonGeom = (sel) => {
    const el = wrap.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const text = (el.textContent ?? '').trim();
    return {
      text,
      w: Math.round(r.width),
      h: Math.round(r.height),
      // 文字比盒子还宽 = 溢出（`scrollWidth` 在按钮上是内容宽度）
      clipped: el.scrollWidth > Math.ceil(r.width) + 1,
      minText: text.length * 12, // 中文字号 12px：四个字至少 48px 宽
    };
  };
  const afterJump = {
    loaded: loaded(),
    hasNewer: stores.useMessages.getState().tabs[tabId]?.hasNewer === true,
    loadNewerBtn: !!wrap.querySelector('[data-load-newer]'),
    toLatestBtn: buttonGeom('[data-to-latest]'),
    loadNewerGeom: buttonGeom('[data-load-newer]'),
    scrollHeight: Math.round(tr.scrollHeight),
    clientHeight: Math.round(tr.clientHeight),
  };

  return {
    tabId,
    onOpen,
    hasOlderButton,
    railCount,
    railUnloaded,
    outlineTurns,
    afterScrollUp,
    afterPage,
    jump,
    afterJump,
  };
});


/* ── ③ 回到最新 / 回到底部 / 流式稳定性（读完之后回到尾部再量）── */
const pagingTail = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wrap = document.querySelector('[data-tab-id]');
  const tr = wrap.querySelector('.pg-transcript');
  const stores = globalThis.__piggyStores;
  const tabId = stores.useTabs.getState().activeTabId;
  const railScroll = wrap.querySelector('.pg-rail-scroll');
  const geom = () => ({
    scrollTop: Math.round(tr.scrollTop),
    scrollHeight: Math.round(tr.scrollHeight),
    clientHeight: Math.round(tr.clientHeight),
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
  });
  const lastText = () => {
    const rows = [...tr.querySelectorAll('.pg-vrow')];
    return (rows.at(-1)?.textContent ?? '').slice(0, 30);
  };
  /** 轮询到条件成立（比死等 sleep 稳：分页是异步的，慢一帧就会量错状态）。 */
  const waitFor = async (fn, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fn()) return true;
      await sleep(60);
    }
    return false;
  };
  const hasNewer = () => stores.useMessages.getState().tabs[tabId]?.hasNewer === true;

  // 再跳一次远的（滚轮已经读到尾部，「回到最新」这时不在），然后点「回到最新」
  if (railScroll) railScroll.scrollTop = 0;
  await sleep(250);
  [...wrap.querySelectorAll('[data-rail-mark]')]
    .find((m) => m.getAttribute('data-rail-mark') === '1')
    ?.click();
  await waitFor(hasNewer, 4000);
  wrap.querySelector('[data-to-latest]')?.click();
  await waitFor(() => !hasNewer(), 5000);
  await sleep(300);
  const tabBack = stores.useMessages.getState().tabs[tabId];
  const backToLatest = {
    hasNewer: tabBack?.hasNewer === true,
    loaded: (tabBack?.ids ?? []).length,
    last: lastText(),
    gap: geom().gap,
  };

  // 回到底部（若还显示着）
  wrap.querySelector('[data-to-bottom]')?.click();
  await sleep(300);
  const afterToBottom = { ...geom(), toBottom: !!wrap.querySelector('[data-to-bottom]') };

  /* ── 流式稳定性：用户报的"疯狂闪动"就是这个 ──
     贴在结尾时内容每帧都在长高，而"这一帧离底多远"是拿旧 scrollTop 与新 scrollHeight 比的
     —— 只看几何会把"自己贴的底"读成"读者滚上去了"，于是当前刻度在最新那轮与阅读线那轮之间
     逐帧来回翻（实测 58 ↔ 61），梯子上的亮条就闪。这里按帧采样，把三条都钉住。 */
  const streams = [];
  let streaming = true;
  const sampler = (async () => {
    while (streaming) {
      const live = tr.querySelector('[data-streaming]');
      streams.push({
        active: wrap.querySelector('[data-rail-mark].is-active')?.getAttribute('data-rail-mark') ?? '-',
        bottom: wrap.querySelector('[data-to-bottom]') ? 1 : 0,
        railTop: Math.round(railScroll?.scrollTop ?? -1),
        gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
        liveLen: live ? (live.textContent ?? '').length : -1,
      });
      await sleep(33);
    }
  })();
  globalThis.__piggyMock.mockInvoke('pi_prompt', { tabId, message: '门禁：流式稳定性' });
  await sleep(4200);
  streaming = false;
  await sampler;
  const flipsOf = (f) => {
    let n = 0;
    for (let i = 1; i < streams.length; i += 1) if (f(streams[i]) !== f(streams[i - 1])) n += 1;
    return n;
  };
  const liveLens = streams.map((x) => x.liveLen).filter((n) => n >= 0);
  // 跟随时"当前刻度只许前进"：倒退一次就说明判定被瞬时几何带跑了（亮条闪）
  let activeRegressions = 0;
  for (let i = 1; i < streams.length; i += 1) {
    const a = Number(streams[i - 1].active);
    const b = Number(streams[i].active);
    if (Number.isFinite(a) && Number.isFinite(b) && b < a) activeRegressions += 1;
  }
  /* 梯子自己滚：DSH 的跟随是**平滑**的（`preferredScrollBehavior`），一次移动会跨好几帧 ——
     所以判据不能是"值变过几次"，而是"**方向反转过几次**"。用户报的"疯狂跳动"就是反转
     （实测 592 → 311 → 521），而平滑推进是单调的。 */
  let railTopReversals = 0;
  let railTopDir = 0;
  let railTopPrev = null;
  for (const x of streams) {
    if (railTopPrev !== null) {
      const delta = x.railTop - railTopPrev;
      if (Math.abs(delta) >= 1) {
        const dir = Math.sign(delta);
        if (railTopDir !== 0 && dir !== railTopDir) railTopReversals += 1;
        railTopDir = dir;
      }
    }
    railTopPrev = x.railTop;
  }
  const streamCheck = {
    samples: streams.length,
    activeFlips: flipsOf((x) => x.active),
    activeRegressions,
    activeTrail: streams.map((x) => x.active).filter((v, i, a) => i === 0 || a[i - 1] !== v),
    bottomEver: streams.some((x) => x.bottom === 1),
    railTopFlips: flipsOf((x) => x.railTop),
    railTopReversals,
    gapMax: Math.max(...streams.map((x) => x.gap)),
    liveMonotonic: liveLens.every((n, i) => i === 0 || n >= liveLens[i - 1]),
    liveLen: liveLens.length ? [Math.min(...liveLens), Math.max(...liveLens)] : null,
  };

  return { backToLatest, afterToBottom, streamCheck };
});

/* ── ③ 点「继续往下」必须**把新内容带进视野**（只在下方追加 = 用户眼里"点了没反应"）── */
const buttonContinue = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wrap = document.querySelector('[data-tab-id]');
  const tr = wrap?.querySelector('.pg-transcript');
  const railScroll = wrap?.querySelector('.pg-rail-scroll');
  const stores = globalThis.__piggyStores;
  const tabId = stores.useTabs.getState().activeTabId;
  // 先跳远一点，回到"换窗"状态。挑**未载入**的刻度而不是写死第 1 轮：
  // 前面的段落可能已经把第 1 轮读进来了（那时点它只是滚动，不会换窗）。
  if (railScroll) railScroll.scrollTop = 0;
  await sleep(250);
  const pickUnloadedMark = () =>
    [...(wrap?.querySelectorAll('[data-rail-mark]') ?? [])].find((m) =>
      m.hasAttribute('data-rail-unloaded'),
    );
  pickUnloadedMark()?.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 4000) {
    if (stores.useMessages.getState().tabs[tabId]?.hasNewer === true) break;
    await sleep(60);
  }
  const beforeTop = Math.round(tr.scrollTop);
  const beforeLoaded = (stores.useMessages.getState().tabs[tabId]?.ids ?? []).length;
  const beforeText = (tr.textContent ?? '').slice(0, 40);
  wrap.querySelector('[data-load-newer]')?.click();
  await sleep(1400);
  const afterTop = Math.round(tr.scrollTop);
  const afterLoaded = (stores.useMessages.getState().tabs[tabId]?.ids ?? []).length;
  // 视口顶部那一行是不是"新进来的内容"（第 1 轮之后的内容）
  const topRow = [...tr.querySelectorAll('.pg-vrow')].find(
    (r) => r.getBoundingClientRect().top >= tr.getBoundingClientRect().top - 1,
  );
  return {
    beforeTop,
    afterTop,
    moved: Math.abs(afterTop - beforeTop),
    beforeLoaded,
    afterLoaded,
    added: afterLoaded - beforeLoaded,
    topText: (topRow?.textContent ?? '').slice(0, 24),
    beforeText,
    hasNewer: stores.useMessages.getState().tabs[tabId]?.hasNewer === true,
    btn: !!wrap.querySelector('[data-load-newer]'),
  };
});

if (buttonContinue.added <= 0) {
  bad.push(
    `分页：点「继续往下」没有载入新内容（点之前 hasNewer=${buttonContinue.hasNewer}，` +
      `按钮在=${buttonContinue.btn}）★`,
  );
}
// "接着往下读"的可观察证据：视口动了，而且**顶端那一行换成了新进来的内容**。
// （不按固定像素判：新内容第一行离窗口起点的行数取决于页大小，mock 与真机不同。）
if (buttonContinue.moved < 100) {
  bad.push(
    `分页：点「继续往下」之后视口只动了 ${buttonContinue.moved}px（scrollTop ${buttonContinue.beforeTop} → ${buttonContinue.afterTop}）` +
      '—— 只在下面追加、不把新内容带进视野，用户看到的是"点了没反应" ★',
  );
}
if (buttonContinue.topText === buttonContinue.beforeText) {
  bad.push(
    `分页：点「继续往下」之后视口顶端还是原来那一行（"${buttonContinue.topText}"）—— 没滚到新内容 ★`,
  );
}


/* ── ④ 向下续页：真滚轮往下推（自动续页只认滚轮；程序化滚动不许触发，否则会级联读完整段）──
   先重新跳到很远以前那一轮（此刻窗口是尾部那 50 行，不含第 1 轮 → 点它会**换窗**）。 */
const downPages = [];
{
  const jumped = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const wrap = document.querySelector('[data-tab-id]');
    const railScroll = wrap?.querySelector('.pg-rail-scroll');
    const stores = globalThis.__piggyStores;
    const tabId = stores.useTabs.getState().activeTabId;
    if (railScroll) railScroll.scrollTop = 0;
    await sleep(250);
    const unloaded = [...(wrap?.querySelectorAll('[data-rail-mark]') ?? [])].find((m) =>
      m.hasAttribute('data-rail-unloaded'),
    );
    (unloaded ?? [...(wrap?.querySelectorAll('[data-rail-mark]') ?? [])][0])?.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      if (stores.useMessages.getState().tabs[tabId]?.hasNewer === true) break;
      await sleep(60);
    }
    const tab = stores.useMessages.getState().tabs[tabId];
    return { hasNewer: tab?.hasNewer === true, loaded: (tab?.ids ?? []).length };
  });
  if (!jumped.hasNewer) bad.push('分页：滚轮那一段之前没能换窗到远处（hasNewer 未变 true）★');
  downPages.start = { loaded: jumped.loaded, hasNewer: jumped.hasNewer };

  const center = await page.evaluate(() => {
    const r = document.querySelector('.pg-transcript')?.getBoundingClientRect();
    return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
  });
  if (!center) {
    bad.push('分页：找不到转录区，向下续页那段是空转 ★');
  } else {
    await page.mouse.move(center.x, center.y);
    for (let i = 0; i < 14; i += 1) {
      await page.mouse.wheel(0, 3000);
      await page.waitForTimeout(450);
      const st = await page.evaluate(() => {
        const wrap = document.querySelector('[data-tab-id]');
        const tr = wrap?.querySelector('.pg-transcript');
        const stores = globalThis.__piggyStores;
        const tabId = stores.useTabs.getState().activeTabId;
        const tab = stores.useMessages.getState().tabs[tabId];
        const rows = [...(tr?.querySelectorAll('.pg-vrow') ?? [])];
        return {
          loaded: (tab?.ids ?? []).length,
          hasNewer: tab?.hasNewer === true,
          last: (rows.at(-1)?.textContent ?? '').slice(0, 24),
          toLatest: !!wrap?.querySelector('[data-to-latest]'),
        };
      });
      downPages.push(st);
      if (!st.hasNewer) break;
    }
  }
}
/* 数字口径（用户 2026-09-23 报 `上下文占用 20.316000000000003%`）：
   百分比必须过 `lib/tokenFormat` 的 `formatPercent` —— 环上的短标签是 DSH 的整数口径，
   环的 title 与右栏「上下文」是 3 位小数。mock 的 percent 故意留 f64 尾巴，
   所以这里一旦有人图省事写 `${pct}%`，断言立刻红。 */
const numbersMeter = await page.evaluate(() => {
  const meter = document.querySelector('.pg-ctx-meter');
  const railBtn = [...document.querySelectorAll('.pg-rightrail .pg-rail-btn')].find(
    (b) => b.getAttribute('title') === '统计',
  );
  railBtn?.click();
  return {
    label: meter?.querySelector('span')?.textContent ?? null,
    title: meter?.getAttribute('title') ?? null,
    dash: meter?.querySelector('.pg-ctx-fill')?.getAttribute('stroke-dasharray') ?? null,
    hasRailBtn: !!railBtn,
    rawPercent: globalThis.__piggyMock?.MOCK_CONTEXT_PERCENT ?? null,
  };
});
await page.waitForTimeout(400);
const numbersStats = await page.evaluate(() => {
  const el = document.querySelector('[data-ctx-percent]');
  const fill = document.querySelector('.pg-usage-fill');
  return {
    text: el?.textContent ?? null,
    attr: el?.getAttribute('data-ctx-percent') ?? null,
    width: fill ? getComputedStyle(fill).width : null,
    level: fill?.getAttribute('data-level') ?? null,
  };
});
const numbers = { meter: numbersMeter, stats: numbersStats };

/* 压缩细节（用户 2026-09-23："上下文压缩的轨迹是无法看到细节的？"）。
   两处都要能量到：
   · 对话里的压缩行（分页从会话文件读出来的那一行）——它原本只带 summary/tokensBefore，
     `firstKeptEntryId` / `details` / `usage` / `fromHook` 在 Rust 侧被丢掉了；
   · 轨迹里的「已压缩」行——它原本**连点都点不开**（`detail`/`expandable` 都没设），
     所以"看不到细节"是字面意义上的。
   mock 的压缩条目按真机形状写（`MOCK_COMPACTION_ENTRY`），夹具没细节就测不出这个 bug。 */
const compactionProbe = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const tabId = stores.useTabs.getState().activeTabId;
  const tr = document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`);
  if (!tr) return { error: '找不到转录区' };

  // 压缩行在尾页里但不在首屏（虚拟化只渲染可视行）→ 往上滚几屏找它
  let row = null;
  for (let i = 0; i < 12 && !row; i += 1) {
    row = tr.querySelector('[data-compaction-row]');
    if (row) break;
    tr.scrollTop = Math.max(0, tr.scrollTop - 600);
    await sleep(220);
  }
  const chat = {
    found: !!row,
    tokens: row?.querySelector('.pg-compaction-tokens')?.textContent ?? null,
    kept: row?.querySelector('[data-compaction-kept]')?.textContent ?? null,
    files: row?.querySelector('[data-compaction-files]')?.textContent ?? null,
    usage: row?.querySelector('[data-compaction-usage]')?.textContent ?? null,
    summary: row?.querySelector('.pg-compaction-summary summary')?.textContent ?? null,
  };
  // 页里带回来的字段（= Rust `compaction_row` 的形状，mock 与它逐字段对齐）
  const view = (stores.useMessages.getState().tabs[tabId]?.ids ?? [])
    .map((id) => stores.useMessages.getState().tabs[tabId]?.byId?.[id])
    .find((v) => v && v.role === 'compaction');
  chat.message = view
    ? {
        tokensBefore: view.message?.tokensBefore ?? null,
        firstKeptEntryId: view.message?.firstKeptEntryId ?? null,
        readFiles: view.message?.details?.readFiles?.length ?? 0,
        modifiedFiles: view.message?.details?.modifiedFiles?.length ?? 0,
        usageTokens: view.message?.usage?.totalTokens ?? null,
        fromHook: view.message?.fromHook ?? null,
        spilledSystem: 'systemMessage' in (view.message ?? {}),
      }
    : null;
  tr.scrollTop = tr.scrollHeight; // 还原：后面不再有依赖滚动位置的段落
  await sleep(200);

  // 切到「轨迹」页签
  const tab = [...document.querySelectorAll('.pg-ws-tab')].find((b) => b.textContent.trim() === '轨迹');
  if (!tab) return { error: '找不到轨迹页签', chat };
  tab.click();
  await sleep(900);

  const readRow = (el) => ({
    text: el?.querySelector('.pg-traj-ellipsis')?.textContent ?? el?.textContent?.slice(0, 80) ?? null,
    expandable: !!el?.querySelector('.pg-traj-foldbtn'),
    failed: el?.getAttribute('data-failed') ?? null,
    running: !el?.querySelector('.pg-traj-foldbtn') && /…/.test(el?.textContent ?? ''),
  });
  const findCompact = () =>
    [...document.querySelectorAll('.pg-traj-row')].find((r) => r.getAttribute('data-kind') === 'compacted') ?? null;

  const before = document.querySelectorAll('.pg-traj-row[data-kind="compacted"]').length;
  const loadedRow = findCompact();
  const loaded = readRow(loadedRow);
  // 点开：细节必须真的出现（正文里含计数、保留边界与摘要）
  loadedRow?.querySelector('.pg-traj-foldbtn')?.click();
  await sleep(200);
  const detailEl = loadedRow?.parentElement?.querySelector('.pg-traj-detail-body') ?? null;
  loaded.detail = (detailEl?.textContent ?? '').slice(0, 400);
  loaded.detailShown = !!detailEl;

  // 实时路径：start → entry_appended → end(result) 必须只留下一行，且带 estimatedTokensAfter
  const store = stores.useTrajectory.getState();
  store.appendCommit(tabId, { type: 'compaction_start', reason: 'manual' });
  store.appendCommit(tabId, { type: 'entry_appended', entry: globalThis.__piggyMock.MOCK_COMPACTION_ENTRY });
  store.appendCommit(tabId, {
    type: 'compaction_end',
    reason: 'manual',
    aborted: false,
    willRetry: false,
    result: {
      summary: globalThis.__piggyMock.MOCK_COMPACTION_SUMMARY,
      firstKeptEntryId: 'e4',
      tokensBefore: 561_660,
      estimatedTokensAfter: 18_204,
      usage: { totalTokens: 478_539, cost: { total: 0.1234 } },
      details: { readFiles: ['a.ts'], modifiedFiles: ['b.ts'] },
    },
  });
  await sleep(300);
  const liveRows = [...document.querySelectorAll('.pg-traj-row[data-kind="compacted"]')];
  const live = readRow(liveRows.at(-1) ?? null);

  // 失败态：绝不许说成"完成"
  store.appendCommit(tabId, { type: 'compaction_start', reason: 'threshold' });
  store.appendCommit(tabId, { type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, errorMessage: 'provider 返回 500' });
  await sleep(250);
  const failRows = [...document.querySelectorAll('.pg-traj-row[data-kind="compacted"]')];
  const failed = readRow(failRows.at(-1) ?? null);

  // 中断态：占位行必须改口，而不是留着"正在压缩…"
  store.appendCommit(tabId, { type: 'compaction_start', reason: 'manual' });
  store.appendCommit(tabId, { type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
  await sleep(250); // ⚠️ appendCommit 是同步写 store，React 渲染不是同步的：不等一帧会读到**上一行**
  const abortedRows = [...document.querySelectorAll('.pg-traj-row[data-kind="compacted"]')];
  const aborted = readRow(abortedRows.at(-1) ?? null);

  return {
    chat,
    traj: {
      before,
      loaded,
      live,
      liveIsNewRow: liveRows.length === before + 1,
      failed,
      aborted,
    },
  };
});

const scrolledDown = {
  /** 滚轮阶段开始时的行数（换窗刚落地）—— 单调性只看滚轮阶段自己 */
  startLoaded: downPages.start?.loaded ?? 0,
  trail: downPages.map((p) => p.loaded),
  steps: downPages.length,
  loadedFrom: downPages.start?.loaded ?? 0,
  loadedTo: downPages.at(-1)?.loaded ?? 0,
  endedAtTail: downPages.at(-1)?.hasNewer === false,
  lastText: downPages.at(-1)?.last ?? '',
  monotonic: downPages.every((p, i) => i === 0 || p.loaded >= downPages[i - 1].loaded),
  toLatestGone: downPages.at(-1)?.toLatest === false,
};

/* ---------- 15b. 刻度梯左置：类名不许和"折叠后的侧栏图标轨"撞车 ----------
 * 起因（2026-09-25 用户报："如果会话预览滚动条设置为左边，显示就会很奇怪，有错误"）：
 * 刻度梯的左右两态原来叫 `.pg-rail-left` / `.pg-rail-right`，而 `.pg-rail-left`
 * 这个名字**早被折叠后的侧栏图标轨占了**（`SidebarRail.tsx`：56px 宽、flex 列、
 * 侧栏底色 + 右边框）。左置时那个 nav 同时命中两条规则，后出现的侧栏那条赢：
 * 实测 nav 变成 **56px 宽的深色竖条**（正文左边一条黑带），里面的 `.pg-rail-scroll`
 * 在 flex 列 + `align-items:center` 下宽度塌成 **0** —— 刻度一根都看不见、点不到，
 * 预览框也弹不出来。右置时看着一切正常，所以这条只有**真的切到左边**才量得到。
 *
 * 这一段走用户那条路：设置页「通用设置」→「左侧」→ 回到会话标签量几何。
 * ⚠️ 量之前必须让会话面板回到前台：dockview 会把非活动面板的 DOM 摘掉，那时量到的是 0。 */
await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mock = globalThis.__piggyMock;
  mock.mockSetTranscriptRows(mock.mockBuildTranscript(30));
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(600);
  document.querySelector('.pg-session-row')?.click();
  await sleep(1500);
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(900);
  [...document.querySelectorAll('.pg-settings-navitem')]
    .find((b) => b.textContent === '通用设置')
    ?.click();
  await sleep(300);
  document.querySelector('[data-rail-option="left"]')?.click();
  await sleep(400);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(800);
});

const railLeft = await page.evaluate(() => {
  const wrap = document.querySelector('.pg-transcript-wrap');
  const tr = wrap?.querySelector('.pg-transcript');
  const rail = wrap?.querySelector('[data-turn-rail]');
  const scroll = rail?.querySelector('.pg-rail-scroll');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const marks = [...(rail?.querySelectorAll('[data-rail-mark]') ?? [])];
  return {
    side: wrap?.getAttribute('data-rail-side'),
    placement: rail?.getAttribute('data-rail-placement'),
    cls: rail?.className ?? '',
    wrap: box(wrap),
    transcript: box(tr),
    rail: box(rail),
    scroll: box(scroll),
    marks: marks.length,
    activeMarks: rail?.querySelectorAll('.pg-rail-mark.is-active').length ?? 0,
  };
});

// 真的用鼠标悬停其中一条刻度：预览框必须朝**正文那一侧**弹出来（不是贴左边出屏）
const hoverIndex = Math.max(0, Math.round((railLeft.marks ?? 2) / 2));
await page
  .locator('[data-turn-rail] [data-rail-mark]')
  .nth(hoverIndex)
  .hover({ timeout: 4000 })
  .catch((e) => bad.push(`刻度梯左置：悬停刻度失败（${e.message.split('\n')[0]}）★`));
await page.waitForTimeout(350);
const railPreview = await page.evaluate(() => {
  const wrap = document.querySelector('.pg-transcript-wrap');
  const rail = wrap?.querySelector('[data-turn-rail]');
  const preview = rail?.querySelector('[data-rail-preview]');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  return { preview: box(preview), rail: box(rail), text: (preview?.textContent ?? '').slice(0, 24) };
});

// 收尾：把这一项改回默认（后面几段还要用刻度梯）
await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(700);
  [...document.querySelectorAll('.pg-settings-navitem')]
    .find((b) => b.textContent === '通用设置')
    ?.click();
  await sleep(250);
  document.querySelector('[data-rail-option="right"]')?.click();
  await sleep(300);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(400);
});

{
  const rail = railLeft.rail ?? {};
  const scroll = railLeft.scroll ?? {};
  const wrap = railLeft.wrap ?? {};
  if (railLeft.side !== 'left' || railLeft.placement !== 'left') {
    bad.push(`刻度梯左置：设置页点了「左侧」，转录的 data-rail-side 还是 ${JSON.stringify(railLeft.side)} ★`);
  }
  if (/pg-rail-left\b/.test(railLeft.cls)) {
    bad.push(`刻度梯左置：nav 又拿到了 \`pg-rail-left\`（${railLeft.cls}）—— 那是折叠侧栏图标轨的类名，会把它撑成 56px 深色竖条 ★`);
  }
  if (rail.w !== 28) {
    bad.push(`刻度梯左置：刻度梯宽 ${rail.w}px（应 28）—— 撞上侧栏那条规则就会变成 56 ★`);
  }
  if (!(scroll.w > 0)) {
    bad.push(`刻度梯左置：梯子的滚动容器宽 0（flex 列 + align-items:center 把它压塌了），刻度全不可见 ★`);
  }
  if (!(rail.x - wrap.x >= 8 && rail.x - wrap.x <= 16)) {
    bad.push(`刻度梯左置：刻度梯没贴在左边（距转录带左边 ${rail.x - wrap.x}px，应约 12）★`);
  }
  if (!(railLeft.marks > 0) || railLeft.activeMarks !== 1) {
    bad.push(`刻度梯左置：刻度 ${railLeft.marks} 条 / 亮着 ${railLeft.activeMarks} 条（应 >0 且正好 1 条是当前位置）★`);
  }
  const preview = railPreview.preview;
  if (!preview) {
    bad.push('刻度梯左置：悬停刻度没有弹出预览框 ★');
  } else if (!(preview.x >= (railPreview.rail?.x ?? 0) + (railPreview.rail?.w ?? 0) - 1)) {
    bad.push(`刻度梯左置：预览框没朝正文那边弹（预览 x=${preview.x}，刻度梯右边缘 ${(railPreview.rail?.x ?? 0) + (railPreview.rail?.w ?? 0)}）★`);
  }
  if ((railPreview.text ?? '') === '') {
    bad.push('刻度梯左置：预览框是空的 ★');
  }
}

/* ---------- 16. 能力闸门：**没探测到 todo 插件时，todo 界面一点都不出现** ----------
 * 这条是用户要求的分界线："如果探测到 todo 插件并已经启用，piggy 就自动支持 todo 功能"。
 * 反过来必须同样成立：关掉能力探测之后，即便会话里全是 `todo_write` 的行，
 * 也不该冒出清单行或计划面板（否则用户会以为 Piggy 自带任务清单）。
 * 做法：把 mock 的能力开关写进 localStorage → **重载页面**走一遍真实启动探测 → 再灌同样的行。 */
// ⚠️ 不能只调 `mockSetTodoCapability(false)` 再 goto：本脚本开头注册的 init script 会在
// **每次导航**时清空 localStorage，模块状态也随重载重置。所以在导航**之前**用另一条
// init script 把开关写进去（init script 按注册顺序执行，这条在后，清空之后才跑）。
await page.addInitScript(() => {
  try {
    localStorage.setItem('piggy:mock:todo-capability', 'off');
  } catch {
    /* 无 localStorage：这一条核对会失去意义，下面的断言会红 */
  }
});
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pg-composer', { timeout: 15000 });
await page.waitForTimeout(900);
await unfoldTranscript();
const gateOff = await page.evaluate(async () => {
  const stores = globalThis.__piggyStores;
  const tabId = stores.useTabs.getState().activeTabId;
  const rows = [
    { role: 'user', content: [{ type: 'text', text: '做三件事' }] },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'g-1', name: 'todo_write', arguments: { todos: [
          { content: '一', status: 'pending' },
          { content: '二', status: 'pending' },
          { content: '三', status: 'pending' },
        ] } },
      ],
    },
    { role: 'toolResult', toolName: 'todo_write', toolCallId: 'g-1',
      content: [{ type: 'text', text: 'Updated todo list: 3 pending, 0 in progress, 0 completed.' }] },
  ];
  stores.useMessages.getState().hydrate(tabId, rows);
  stores.useTodo.getState().noteCommit(tabId, {
    type: 'piggy:resync',
    entries: rows.map((m) => ({ type: 'message', message: m })),
  });
  await new Promise((r) => setTimeout(r, 700));
  return {
    supported: stores.useTodo.getState().capability?.supported ?? null,
    panels: document.querySelectorAll('[data-todo-panel]').length,
    todoRows: document.querySelectorAll('[data-todo-row]').length,
    genericRows: document.querySelectorAll('[data-tool-row][data-tool="todo_write"]').length,
  };
});
// 这一跑结束后脚本就收尾了；Playwright 每次运行都是全新的浏览器 profile，
// localStorage 不会留到下一次（手跑 shot.mjs 也是另一个进程）。

if (gateOff.supported !== false) {
  bad.push(`能力闸门：关掉探测后 supported 仍是 ${gateOff.supported}（应 false）★`);
}
if (gateOff.panels !== 0) bad.push(`能力闸门：没插件却有 ${gateOff.panels} 个计划面板 ★`);
if (gateOff.todoRows !== 0) bad.push(`能力闸门：没插件却有 ${gateOff.todoRows} 行清单行 ★`);
if (gateOff.genericRows < 1) {
  bad.push('能力闸门：没插件时该退回通用工具行，却一行都没有 ★');
}

/* ---------- 18. 同一会话连点两次：只许有一个面板（用户 2026-09-23 报）
 *
 * 现场：快速点两下同一个会话行 →
 *   Error: dockview: panel with id session:<uuid> already exists
 *
 * 根因是"去重只做了一半"：`createTabGuarded` 按会话文件去重（那次修的是"建两个
 * worker"），双击的两次点击因此拿到**同一个快照**（同一个 tab_id），于是两次都走到
 * `openSessionTab` 的 `addPanel` —— 而 dockview 见到重复 id 是直接抛。
 *
 * 这一条只有真浏览器能量到两件事：① 真 dockview 的 `addPanel` 是**真会抛**的
 * （jsdom 里那个假面必须自己实现"重复就抛"，否则 `api()?.addPanel` 在可选链上空转，
 * 用例假绿）；② 双击是两个真实 click 事件。 */
const dblClickOpen = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);

  // 记 addPanel 调用（`__piggyDock` 就是应用自己那个 api 实例）
  const dock = globalThis.__piggyDock;
  const adds = [];
  const errors = [];
  const orig = dock.addPanel.bind(dock);
  dock.addPanel = (opts) => {
    adds.push(opts.id);
    try {
      return orig(opts);
    } catch (e) {
      errors.push(String(e));
      throw e;
    }
  };
  // 报错通道也看着（`openSession` 的 catch 会把它变成一条红色 toast）
  const toasts = [];
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        const t = (n.textContent ?? '').trim();
        if (t && /already exists|失败|Error/.test(t)) toasts.push(t.slice(0, 120));
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });

  const row = document.querySelector('.pg-session-row');
  const box = row?.getBoundingClientRect();
  if (!box) return { error: '找不到会话行' };
  const x = Math.round(box.x + 60);
  const y = Math.round(box.y + box.height / 2);
  // 顺手量一下"点击 → 转录真的画出来"（前端那一半；pi 那一半见 scripts/pi-open-cost.mjs）。
  // mock 的 tab_create 是 250ms 的**假** pi 启动，所以这个数 = 250 + 纯 UI 成本。
  const t0 = performance.now();
  let firstRowMs = null;
  const watch = () => {
    if (firstRowMs === null && document.querySelectorAll('.pg-vrow').length > 0) {
      firstRowMs = Math.round(performance.now() - t0);
      return;
    }
    if (performance.now() - t0 < 6000) requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  // 两次点击**同一个 tick 级别**的间隔（双击就是这么来的）
  row.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
  row.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
  await sleep(2600);
  mo.disconnect();
  dock.addPanel = orig;
  return {
    adds,
    dupAdds: adds.length - new Set(adds).size,
    errors,
    toasts,
    panels: dock.panels.map((p) => p.id),
    dvTabs: [...document.querySelectorAll('.dv-tab .dv-default-tab-content')].map((e) => (e.textContent ?? '').trim()),
    transcripts: document.querySelectorAll('.pg-transcript').length,
    firstRowMs,
  };
});

/* ---------- 19. 流式的内容**在 store 里**，DOM 只是它的视图（用户 2026-09-23 报：
 *   "有时候不会滚动输出？会等到完成后再全部输出"）
 *
 * 现场（真浏览器探针，先复现后修）：实时行是转录的**最后一行**、由虚拟化渲染。
 * 读者往上滚出窗口、或这一轮在窗口外开始流式，这个节点就会被卸载。旧实现把文本写进
 * **DOM 节点**（`lib/live`），节点一换就写到了看不见的地方：界面上那一行空着，
 * 直到这一轮结束、`message_end` 把整段消息交给 store 才一次性出现。切走另一个会话
 * 再切回同理（后台 tab 的帧以前被 `if (activeTabId === tabId)` 直接丢弃）。
 *
 * 现在内容活在 `stores/messages` 的 `live` 槽位里，节点只是视图（`detach` 这件事
 * 根本不存在了）。这一段量三件只有真浏览器能量的事：
 *   ① 实时行的文本长在**当前**那个节点上（滚出虚拟窗口再回来，字数不减）；
 *   ② 切到另一个会话再切回：通道上发出的字数与可见字数之差 ≈ 0（不是"整段丢"）；
 *   ③ 一轮结束时 `data-streaming` 撤掉、内容由**同一行的**提交形态接管，且不重复。
 *
 * 判据用"通道发出的字数"（`__piggyMock.mockOn` 订阅的是与应用**同一条**事件通道），
 * 所以它不依赖 mock 的分片节奏，也不怕 setTimeout 抖动。
 */
const liveBind = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const mock = globalThis.__piggyMock;
  const editor = globalThis.__piggyEditor;

  // 自己建一个会话标签：不依赖前面几段留下的状态（第 18 段做过 closeAllTabs）
  const snap = await mock.mockInvoke('tab_create', { cwd: '/Users/mock/proj' });
  editor.openSessionTab(snap, '门禁：实时块');
  const tabId = snap.tab_id;
  await sleep(400);
  // 灌够行数：实时行（最后一行）必须能真的滚出虚拟窗口，否则这一段是空转
  stores.useMessages.getState().hydrate(
    tabId,
    Array.from({ length: 200 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `第 ${i} 行：滚动负载 ${'x'.repeat(120)}` }],
      timestamp: 1_700_000_000_000 + i,
    })),
  );
  await sleep(300);
  const tr = () => document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`);
  const liveEl = () => tr()?.querySelector('[data-streaming]') ?? null;
  // 文本长度取流式那一行的**正文**（提交之后同一行还在，标记会换）
  const textLen = () => (liveEl()?.textContent ?? '').length;
  tr().scrollTop = tr().scrollHeight;
  await sleep(200);

  let sent = 0;
  const un = mock.mockOn(`pi:frame:${tabId}`, (f) => {
    for (const d of f.text ?? []) sent += (d.delta ?? '').length;
  });

  void globalThis.__piggyPerf.streamFor(3400, 16, tabId);
  await sleep(300);

  /* ① 往上滚：实时行滚出虚拟窗口（真机 = 被卸载）→ 再回到底部 */
  const outLen = textLen();
  const sentOut = sent;
  tr().scrollTop = 0;
  await sleep(150);
  const unmounted = liveEl() === null;
  await sleep(250);
  tr().scrollTop = tr().scrollHeight;
  await sleep(300);
  const backLen = textLen();
  const sentBack = sent;
  const lostOnScroll = sentBack - sentOut - Math.max(0, backLen - outLen);

  /* ② 切到另一个会话再切回来：切走那一段的帧不许丢 */
  const b = await mock.mockInvoke('tab_create', { cwd: '/Users/mock/proj' });
  editor.openSessionTab(b, '门禁：另一个会话');
  await sleep(700);
  const detachedWhileAway = tr() === null; // 内容被 dockview 摘出 DOM（组件还在）
  const focusOk = editor.focusSessionTab(tabId);
  await sleep(600);
  const backLen2 = textLen();
  const sentBack2 = sent;
  const behindAfterSwitch = sentBack2 - backLen2;

  await sleep(1400); // 让这一轮流完（streamFor 3.4s）
  const streamingDone = stores.useMessages.getState().tabs[tabId]?.streaming === false;
  const liveGoneAtEnd = liveEl() === null;
  // 转正之后：那一行还在，文本一字不少，而且**只出现一次**（不许"最后又打印一遍"）
  const streamed = '流式渲染性能压测流。';
  const visible = tr().textContent ?? '';
  const occurrences = visible.split(streamed).length - 1;
  const committedLen = (visible.match(/流式渲染性能压测流。/g) ?? []).length * streamed.length;
  const lastRowText = (tr().querySelector('.pg-vrow:last-of-type')?.textContent ?? '').length;
  un?.();

  return {
    tabId,
    unmounted,
    outLen,
    backLen,
    sentOut,
    sentBack,
    lostOnScroll,
    detachedWhileAway,
    focusOk,
    backLen2,
    sentBack2,
    behindAfterSwitch,
    streamingDone,
    liveGoneAtEnd,
    sentTotal: sent,
    committedLen,
    occurrences,
    lastRowText,
  };
});

/* ---------- 20. 流式中手动往上滚：**读者说了算**（用户 2026-09-23 报：
 *   "一直向下滚动，我希望手动向上翻滚时，不会被自动跳到最底下"）
 *
 * 现场（真浏览器探针，先复现后修）：`nextFollowingFromSample` 的第 2 条规则是
 * "内容比上次采样更高 → 是内容把底推走的，继续跟随"（它救的是 `loadTail` 换页时
 * 浏览器滚动锚定造成的假位置）。可流式时内容**每 16ms 长高一次**，于是读者滚轮那次
 * 采样也命中这条规则 → 跟随原地保持 → 下一帧贴底把人拽回去。修复前实测：
 * `wheel(0,-25)`×4 之后每 25ms 采一次，`gap` **恒为 0**、位置只是跟着内容往上长
 * —— 滚轮在手感上完全没反应。
 *
 * 改法：上滚手势**当场**交还控制权（`useTranscriptScroll` 的滚轮分支），并在 400ms 的
 * 兑现窗口内不许被"贴着底"的 25px 容差反悔 —— 一格滚轮正好 25px 上下，容差会把每一格
 * 都吞掉。跟随意图只有一个属主（`TranscriptReading`），贴底只有一条路径
 * （`ScrollFollow.toBottom` 在 `following` 为假时根本不会被调用），所以不存在
 * "引擎自己每帧把人拽回去"那类第二只手。
 *
 * 这一段必须用**真滚轮**（Playwright 的 `mouse.wheel`）：合成 `WheelEvent` 不会真的滚动。
 * 位置必须"留在原地"而 gap 继续变大 —— 那才证明是内容在长、读者没被拽走。
 */
const wheelHold = await (async () => {
  /* ⚠️ 这一段**用自己的新标签**（2026-09-25 改）：从前蹭第 19 段那个 tab，而第 19 段的
     假流式（`streamFor(3400)`）可能还没跑完 —— 实测同一份代码有时 gap 一路长上去
     （读者拿住位置），有时在 25px 容差里被拽回底部，两次采样逐帧相同，说明是**时序**
     而不是逻辑（docs/15 §4.3a 记过这条 flaky）。用干净标签之后这一段只由自己决定。
     注：这不代表应用侧没问题 —— "读者手势与残留流式叠加"那条仍未查清，缺口记在 docs/15 §4.1。 */
  const fresh = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stores = globalThis.__piggyStores;
    globalThis.__piggyEditor.closeAllTabs();
    await sleep(700);
    const row = document.querySelector('.pg-session-row');
    if (!row) return { error: '侧栏里没有会话行（点不到会话）' };
    row.click();
    /* 等转录真的挂上来**并且装载完**（`hydrated`）：`hydratePage` 会 `resetRows`，
       灌数据抢在它前面 = 那 150 行被整片重置（实测：这一段的转录只剩几百像素）。 */
    for (let i = 0; i < 60; i += 1) {
      await sleep(150);
      const id = stores.useTabs.getState().activeTabId;
      const t = stores.useMessages.getState().tabs[id];
      if (document.querySelector(`[data-tab-id="${id}"] .pg-transcript`) && t?.hydrated) return { tabId: id };
    }
    return { error: '新开的会话标签没有转录 DOM / 没有装载完' };
  });
  if (fresh.error) {
    bad.push(`回滚（第 20 段）：${fresh.error} ★`);
    return { skipped: true, error: fresh.error };
  }
  const tabId = fresh.tabId;
  const setup = await page.evaluate(async (id) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stores = globalThis.__piggyStores;
    globalThis.__piggyEditor.focusSessionTab(id);
    stores.useMessages.getState().hydrate(
      id,
      Array.from({ length: 150 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `第 ${i} 行 ${'x'.repeat(200)}` }],
        timestamp: 1_700_000_000_000 + i,
      })),
    );
    await sleep(400);
    const tr = document.querySelector(`[data-tab-id="${id}"] .pg-transcript`);
    tr.scrollTop = tr.scrollHeight;
    await sleep(250);
    void globalThis.__piggyPerf.streamFor(7000, 16, id);
    const r = tr.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, tabId);

  const read = () =>
    page.evaluate((id) => {
      const wrap = document.querySelector(`[data-tab-id="${id}"]`);
      const tr = wrap?.querySelector('.pg-transcript');
      if (!tr) return null;
      return {
        top: Math.round(tr.scrollTop),
        sh: Math.round(tr.scrollHeight),
        gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
        btn: !!wrap.querySelector('[data-to-bottom]'),
      };
    }, tabId);

  await page.mouse.move(setup.x, setup.y);
  await page.waitForTimeout(500);
  const bottom = await read();
  /* 慢速上滚（trackpad 手感）：4 × -60，每 25ms 采一次。
     ⚠️ 步长**必须明显大于跟随容差**（`FOLLOW_THRESHOLD_PX = 25`）：早先这里写的是 -25，
     正好压在容差边界上 —— 每一步滚完 gap 恰好 25，"≤25 算贴着底"于是判定继续跟随、
     把读者拽回去，下一步又是 25…… 读者永远逃不掉，量到的东西取决于这一窗口里
     流式内容有没有长过 1px（**同一份代码时红时绿**，实测 4 次里挂 3 次）。
     容差边界本身由单测钉着（`transcript-page.test.tsx` 的「容差就是容差」），
     这一段要量的是"读者说要接管之后就跟丢了"——那就得给出一个真的超出容差的手势。 */
  const nudge = [];
  for (let k = 0; k < 4; k += 1) {
    await page.mouse.wheel(0, -60);
    for (let i = 0; i < 4; i += 1) {
      await page.waitForTimeout(25);
      nudge.push(await read());
    }
  }
  /* 跟随意图在**采样落地**时结算（DSH：`scrollend` 或 500ms 的窗口）——
     这里等一小会儿再读，否则量到的是"窗口还没到"的中间态（不是判定结果）。 */
  await page.waitForTimeout(550);
  const afterNudge = await read();
  // 内容继续长 1.1s：位置必须留在原地（gap 只会变大），且「回到底部」必须出现
  const hold = [];
  for (let i = 0; i < 11; i += 1) {
    await page.waitForTimeout(100);
    hold.push(await read());
  }
  const heldTop = hold.map((x) => x.top);
  const result = {
    bottom,
    nudge: nudge.map((x) => `${x.top}/${x.gap}${x.btn ? 'B' : ''}`),
    afterNudge,
    hold: hold.map((x) => `${x.top}/${x.gap}${x.btn ? 'B' : ''}`),
    movedDuringHold: Math.max(...heldTop) - Math.min(...heldTop),
    // ⚠️ "流式在跑"要用 scrollHeight 量：跟随时 gap 恒为 0，拿 gap 当增长量会把
    // "没在流"和"读者被拽着走"混成一件事（红检时正是这样，报了一条会误导人的前置失败）
    grewDuringHold:
      Math.max(...hold.map((x) => x.sh)) - Math.min(...hold.map((x) => x.sh)),
    allHeldBtn: hold.every((x) => x.btn),
    // 滚回底部 → 跟随必须自己回来
    backToBottom: null,
    stillFollowing: null,
  };
  for (let k = 0; k < 8; k += 1) await page.mouse.wheel(0, 400);
  await page.waitForTimeout(700);
  result.backToBottom = await read();
  await page.waitForTimeout(700);
  result.stillFollowing = await read();
  return result;
})();

/* ---------- 21. 实时块里的思考/工具 = 和提交之后同一套窄行（用户 2026-09-23："工具/思考等默认折叠"）
 *
 * 现场：实时块里思考是个裸的原生 `<details>`（`▶ ◈ thinking`）、工具是个 `⚙ edit…` 芯片，
 * 与提交之后的窄行（`思考 · 首行摘要` / `编辑 · src/stores/messages.ts`，24px）完全不是一个东西。
 * 现在实时行按 `DisclosureRow` + `ThinkingRow`/`ToolRow` 的标记搭（同一套 CSS 与
 * `toolRowModel` 漏斗），于是"流式那一行"和"提交之后那一行"标题/摘要/几何都一致。
 *
 * 这一段用 `__piggyPerf.streamMixed` 走**真实帧通道**（思考 + 工具参数 JSON 增量 + 正文），
 * 并与同一份参数 hydrate 出来的提交行逐项对比：标题、摘要、行高必须一致。
 */
const liveRows = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  /* ⚠️ 这一段**自己开一个会话**（2026-09-25 改）：它原来借用第 19 段那个 tab，
     而第 20/21 段之间会关标签重开 —— 复用别人的 tab 就会踩到"那个面板已经不在了"
     （实测：`tr` 为 null，整段抛异常）。自己的数据自己开，是这一段唯一正确的依赖。 */
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelector('.pg-session-row')?.click();
  let id = '';
  for (let i = 0; i < 40; i += 1) {
    await sleep(150);
    id = stores.useTabs.getState().activeTabId;
    if (document.querySelector(`[data-tab-id="${id}"] .pg-transcript`)) break;
  }
  // 同一份参数先 hydrate 成**提交行**（parity 的参照物）
  stores.useMessages.getState().hydrate(id, [
    { role: 'user', content: [{ type: 'text', text: '参照物' }], timestamp: 1_700_000_000_000 },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先读一下 stores/messages.ts\n第二行思考' },
        {
          type: 'toolCall',
          id: 'ref-edit',
          name: 'edit',
          arguments: { file_path: 'src/stores/messages.ts', old_string: 'a', new_string: 'b' },
        },
      ],
      timestamp: 1_700_000_000_001,
    },
    {
      role: 'toolResult',
      toolCallId: 'ref-edit',
      toolName: 'edit',
      content: [{ type: 'text', text: 'ok' }],
      timestamp: 1_700_000_000_002,
    },
  ]);
  await sleep(400);
  const tr = document.querySelector(`[data-tab-id="${id}"] .pg-transcript`);
  tr.scrollTop = tr.scrollHeight;
  await sleep(200);
  void globalThis.__piggyPerf.streamMixed(2600, 16, id);
  await sleep(700);
  tr.scrollTop = tr.scrollHeight;
  await sleep(200);

  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      h: Math.round(r.height),
      title: (el.querySelector('.pg-drow-title')?.textContent ?? '').trim(),
      summary: (el.querySelector('.pg-trow-summary')?.textContent ?? '').trim(),
      source: el.querySelector('.pg-trow-summary')?.getAttribute('data-summary-source') ?? null,
      expandable: el.querySelector('[data-disclosure-row]')?.hasAttribute('data-expandable') ?? null,
    };
  };
  const live = tr.querySelector('[data-streaming]');
  const thinkBody = live?.querySelector('[data-thinking-body]') ?? null;
  const out = {
    liveThinking: box(live?.querySelector('[data-thinking-row]') ?? null),
    liveTool: box(live?.querySelector('[data-tool-row]') ?? null),
    liveToolVariant: live?.querySelector('[data-tool-row]')?.getAttribute('data-variant') ?? null,
    liveText: (live?.querySelector('.pg-md-streaming')?.textContent ?? '').slice(0, 24),
    /* 流式正文也渲染 markdown（增量解析，docs/04 §5.1）：标题与粗体在**流式中**就该成形，
       而不是等落定才出现；同时"已冻结的块"不许重建（单测按 DOM 节点身份钉死）。 */
    liveHeading: live?.querySelector('h1,h2,h3')?.textContent ?? null,
    liveBold: live?.querySelector('.pg-md-streaming strong')?.textContent ?? null,
    // 折叠：正文挂着 `hidden` 且不占高度
    // 折叠 = 不挂载（DSH 同款）：正文节点不该存在
    thinkBodyHidden: thinkBody ? (thinkBody.hasAttribute('hidden') ? 'hidden' : 'mounted') : 'absent',
    thinkBodyH: thinkBody ? Math.round(thinkBody.getBoundingClientRect().height) : null,
    // 旧标记必须没了（退回去就是红的）
    oldChip: tr.querySelectorAll('.pg-live-toolchip').length,
    oldDetails: tr.querySelectorAll('.pg-live-thinking').length,
    committedThinking: box(tr.querySelector('.pg-vrow [data-thinking-row]') ?? null),
    committedTool: box(tr.querySelector('.pg-vrow [data-tool-row][data-tool="edit"]') ?? null),
  };
  return out;
});

/* ---------- 17. 展开态跨"虚拟化卸载" + 面板回到前台要贴底（用户 2026-09-23 报）
 *
 * 两条都是**只有真浏览器能量**的几何/生命周期问题：
 *
 * ① "像思考、工具这样的，如果思考很长，先向上滚动，然后滚到最低，就无法看到过程"
 *    —— 行滚出虚拟窗口会被**卸载**，行里的 `useState` 跟着丢；展开过的行必须以
 *    "用户开过"为准活过这一次卸载（`lib/rowMemory`）。
 * ② "从一个正在运行的会话切换到另外一个会话，不是在最低位，而是在当前页的高位，
 *    而且有时候滚动位置怪怪的" —— dockview 把非活动面板的内容**摘出 DOM**
 *    （组件不卸载），此时 `scrollTop/scrollHeight/clientHeight` 全是 0：打开会话那次
 *    rAF 贴底、以及"总高变化"那条布局 effect 都会变成空操作；更坏的是那对 0 会被
 *    记成基线，把跟随意图判死。切回来时既不贴底、也不再跟随。
 *
 * 前置：本节自己灌 mock 转录并**重载**一次页面（前一段把能力开关写进了 init script，
 * 重载后 mock 的转录会回到内置那几行，所以必须重新灌）。
 */
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pg-composer', { timeout: 15000 });
await page.waitForTimeout(900);

await unfoldTranscript();
const scrollMemory = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mock = globalThis.__piggyMock;
  const stores = globalThis.__piggyStores;

  // 30 轮对话 + 尾部一条**超长思考**（要展开才看得见正文）
  const rows = [];
  for (let i = 1; i <= 30; i += 1) {
    rows.push({
      role: 'user',
      message: { role: 'user', content: [{ type: 'text', text: `第 ${i} 轮的问题` }], timestamp: 1_700_000_000_000 + i * 1000 },
    });
    rows.push({
      role: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `第 ${i} 轮的回答：${'这里是用来撑出行高的正文。'.repeat(4)}` }],
        timestamp: 1_700_000_000_500 + i * 1000,
      },
    });
  }
  rows.push({
    role: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `先量几何再决定要不要贴底。${'这一段把思考行撑得很高，展开与折叠的高度差必须一眼看得出来。'.repeat(120)}` },
        { type: 'text', text: '思考结束后的正文。' },
      ],
      timestamp: 1_700_000_100_000,
    },
  });
  mock.mockSetTranscriptRows(rows);

  const activate = (tabId) => {
    globalThis.__piggyDock.panels.find((p) => p.params?.tabId === tabId)?.api.setActive();
  };
  const geom = (tr) => ({
    top: Math.round(tr.scrollTop),
    sh: Math.round(tr.scrollHeight),
    ch: Math.round(tr.clientHeight),
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
  });

  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelectorAll('.pg-session-row')[0]?.click();
  await sleep(1800);
  const tabA = stores.useTabs.getState().activeTabId;
  const wrapA = document.querySelector(`[data-tab-id="${tabA}"]`);
  const trA = wrapA?.querySelector('.pg-transcript');
  if (!trA) return { error: '找不到转录区' };

  /* ── ① 展开长思考 → 滚到顶（行被卸载）→ 滚回底部：还必须是展开的 ── */
  trA.scrollTop = trA.scrollHeight;
  await sleep(400);
  const thinkRows = () => [...trA.querySelectorAll('[data-thinking-row]')];
  const last = thinkRows().at(-1);
  const foldedHeight = Math.round(last?.getBoundingClientRect().height ?? -1);
  last?.querySelector('[data-disclosure-row]')?.click();
  await sleep(400);
  const expandedHeight = Math.round(thinkRows().at(-1)?.getBoundingClientRect().height ?? -1);
  const openedNow = thinkRows().at(-1)?.hasAttribute('data-open') === true;

  trA.scrollTop = 0; // 滚出虚拟窗口 → 这一行会被卸载
  await sleep(700);
  const mountedWhileAway = thinkRows().length; // 0 = 真的被卸载了（否则这条核对失去意义）
  trA.scrollTop = trA.scrollHeight;
  await sleep(700);
  const back = thinkRows().at(-1) ?? null;
  const expand = {
    foldedHeight,
    expandedHeight,
    openedNow,
    mountedWhileAway,
    stillOpen: back?.hasAttribute('data-open') === true,
    heightAfterReturn: Math.round(back?.getBoundingClientRect().height ?? -1),
    gapBack: geom(trA).gap,
  };

  /* ── ② 后台（面板被摘出 DOM）里内容继续长：切回来必须贴底 ── */
  // 先在 A 可见时记一笔（下一个标签打开之后它就量不到了）
  const beforeHidden = geom(trA);
  document.querySelectorAll('.pg-session-row')[1]?.click();
  await sleep(1600);
  const tabB = stores.useTabs.getState().activeTabId;
  // 此刻 A 的面板被摘出 DOM：三个读数应当全是 0（`trA` 这个 JS 引用仍然有效）
  const hiddenGeom = {
    top: Math.round(trA.scrollTop),
    sh: Math.round(trA.scrollHeight),
    ch: Math.round(trA.clientHeight),
    connected: trA.isConnected,
  };
  // A 在后台继续跑（真流式：走 pi:frame/commit 那条真实路径）
  await mock.mockInvoke('pi_prompt', { tabId: tabA, message: '门禁：后台流式' });
  await sleep(5200);
  activate(tabA);
  await sleep(1400);
  // 按钮挂在 `.pg-transcript-wrap` 上（`.pg-transcript` 的兄弟），不在转录容器里面
  const afterReturn = { ...geom(trA), toBottom: !!wrapA.querySelector('[data-to-bottom]') };

  /* ── ③ 读者自己滚上去过：切走再切回**不许**把他拽到底部 ── */
  trA.scrollTop = 400;
  await sleep(500);
  const readerTop = Math.round(trA.scrollTop);
  activate(tabB);
  await sleep(800);
  activate(tabA);
  await sleep(1200);
  const readerKept = {
    top: Math.round(trA.scrollTop),
    expect: readerTop,
    kept: Math.abs(Math.round(trA.scrollTop) - readerTop) <= 2,
    toBottom: !!wrapA.querySelector('[data-to-bottom]'),
  };

  return { tabA, tabB, expand, beforeHidden, hiddenGeom, afterReturn, readerKept };
});

if (scrollMemory.error) bad.push(`滚动记忆：${scrollMemory.error} ★`);
else {
  const ex = scrollMemory.expand ?? {};
  if (!(ex.foldedHeight > 0 && ex.expandedHeight > ex.foldedHeight * 3)) {
    bad.push(`展开态：长思考行展开前后高度没拉开（折叠 ${ex.foldedHeight} → 展开 ${ex.expandedHeight}），这条核对失去意义`);
  }
  if (ex.openedNow !== true) bad.push('展开态：点了「思考」行却没有展开 ★');
  if (ex.mountedWhileAway !== 0) {
    bad.push(`展开态：滚到顶部时那一行还在 DOM 里（${ex.mountedWhileAway} 行），虚拟化卸载没发生 —— 这条核对失去意义`);
  }
  if (ex.stillOpen !== true) {
    bad.push('展开态：滚回来之后思考行又折上了（用户报的"看不到过程"）★');
  }
  if (!(ex.heightAfterReturn > ex.foldedHeight * 3)) {
    bad.push(`展开态：滚回来之后高度只剩 ${ex.heightAfterReturn}px（折叠态是 ${ex.foldedHeight}px）—— 展开态没保住 ★`);
  }
  const hg = scrollMemory.hiddenGeom ?? {};
  if (!(hg.connected === false || (hg.ch === 0 && hg.sh === 0))) {
    bad.push(`面板隐藏：A 被切到后台后几何仍是 ${JSON.stringify(hg)}（应被摘出 DOM / 读数为 0）`);
  }
  const ar = scrollMemory.afterReturn ?? {};
  if (!(ar.gap >= 0 && ar.gap <= 25)) {
    bad.push(`切回正在跑的会话：没贴到底（gap=${ar.gap}px，scrollTop=${ar.top}/scrollHeight=${ar.sh}）★`);
  }
  if (ar.toBottom) bad.push('切回正在跑的会话：贴到底了却还显示「回到底部」（跟随意图被判死了）★');
  const rk = scrollMemory.readerKept ?? {};
  if (rk.kept !== true) {
    bad.push(`读者位置：切走再切回被拽动了（${rk.top}，切走前是 ${rk.expect}）★`);
  }
  if (rk.toBottom !== true) bad.push('读者位置：读者滚上去过，切回来后「回到底部」不见了 ★');
}

/* ── ④ 重载（启动恢复）之后：恢复出来的会话也必须贴在结尾 ──
   这一条正是"打开会话即贴底"最容易漏的时序：面板与内容谁先就位取决于恢复过程，
   内容先到、面板后到（或反过来）都不能让视图停在这一页的高位。 */
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pg-composer', { timeout: 15000 });
await page.waitForTimeout(3000);
await unfoldTranscript();
const restoredScroll = await page.evaluate(() => {
  const wrap = document.querySelector('[data-tab-id]');
  const tr = wrap?.querySelector('.pg-transcript');
  if (!tr) return { error: '恢复后找不到转录区' };
  return {
    top: Math.round(tr.scrollTop),
    sh: Math.round(tr.scrollHeight),
    ch: Math.round(tr.clientHeight),
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
    rows: wrap.querySelectorAll('.pg-vrow').length,
    toBottom: !!wrap.querySelector('[data-to-bottom]'),
  };
});
if (restoredScroll.error) bad.push(`启动恢复：${restoredScroll.error} ★`);
else {
  if (restoredScroll.sh <= restoredScroll.ch) {
    bad.push('启动恢复：恢复出来的转录不足一屏，这条核对失去意义');
  } else if (restoredScroll.gap > 25) {
    bad.push(`启动恢复：恢复出来的会话停在离底 ${restoredScroll.gap}px 处（"当前页的高位"）★`);
  }
}

/* ---------- 22. 会话内提示行 + DIFF 展示（用户 2026-09-25 的两条要求）----------
 *
 * ① "本会话内的提示，比如重试中这种，不要展示全局，展示在会话内即可"：
 *    重试/压缩必须是**转录里的一行**（`data-notice-row`），而应用顶部的 `.pg-banner`
 *    与输入框上方那条 `pg-composer-banner` **都不许**再出现这两句话。
 * ② "DSH 可以展示 DIFF，我们能不能也搞"：三条一起量 ——
 *    工具行摘要里的 `+N −M`、展开后的行内 diff 块（含折叠开关）、
 *    改动卡片的每行行数，以及点一行开出来的 **diff 标签**（两个 hunk 都得在）。
 *
 * 数据来自 mock 那次真实的 `edit`（`MOCK_EDIT_PATCH`：加 3 删 1、两个 hunk），
 * 而且第二条 edit（styles.css）**故意没有结果** —— 它必须只显示路径、不显示行数。
 */
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pg-composer', { timeout: 15000 });
await page.waitForTimeout(900);

await unfoldTranscript();
const noticesAndDiff = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const mock = globalThis.__piggyMock;

  /* ⚠️ 这一段的会话数据**自己灌**（不靠"打开侧栏第一个会话"）：`mockTranscript`
     是模块级状态、跨段落留着，前面几段各灌过自己的长会话；而且页游标也会跟着上一次
     打开的位置走。自己灌一份带 `edit` 的转录，量到的东西才只由这一段决定。 */
  const rows = [
    {
      role: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '把 live.ts 里的引擎查询改一下' }], timestamp: 1_700_000_200_000 },
    },
    {
      role: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '好，改这三处。' },
          /* 参数按 pi 的真实 schema（`{path, edits:[{oldText,newText}]}`） */
          {
            type: 'toolCall',
            id: mock.MOCK_EDIT_CALL_ID,
            name: 'edit',
            arguments: { path: mock.MOCK_EDIT_PATH, edits: [{ oldText: 'a', newText: 'b' }] },
          },
          { type: 'toolCall', id: 'gate-write', name: 'write', arguments: { path: 'src/features/chat/Transcript.tsx', content: '…' } },
          /* 第二条 edit **故意没有结果**：没有 patch 的文件不许显示行数 */
          { type: 'toolCall', id: 'gate-edit-2', name: 'edit', arguments: { path: 'src/styles.css', edits: [{ oldText: 'a', newText: 'b' }] } },
        ],
        timestamp: 1_700_000_200_500,
      },
    },
    {
      role: 'toolResult',
      toolCallId: mock.MOCK_EDIT_CALL_ID,
      toolName: 'edit',
      message: {
        role: 'toolResult',
        toolCallId: mock.MOCK_EDIT_CALL_ID,
        toolName: 'edit',
        content: [{ type: 'text', text: `Applied 1 edit to ${mock.MOCK_EDIT_PATH}` }],
        details: { diff: mock.MOCK_EDIT_DIFF, patch: mock.MOCK_EDIT_PATCH, firstChangedLine: 2 },
        isError: false,
        timestamp: 1_700_000_200_800,
      },
    },
  ].map((r) => (r.message ? r : { role: r.role, message: r.message }));

  mock.mockSetTranscriptRows(rows);
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(600);
  document.querySelector('.pg-session-row')?.click();
  await sleep(1800);
  const tabId = stores.useTabs.getState().activeTabId;
  const wrap = document.querySelector(`[data-tab-id="${tabId}"]`);
  const tr = wrap?.querySelector('.pg-transcript');
  if (!tr) return { missing: true };
  if (!tr.querySelector('[data-tool-row][data-tool="edit"]')) {
    return {
      missing: true,
      reason: '灌进去的 edit 行没有渲染出来',
      diag: {
        rows: tr.querySelectorAll('.pg-vrow').length,
        tools: [...tr.querySelectorAll('[data-tool-row]')].map((r) => r.getAttribute('data-tool')),
      },
    };
  }

  /* ── ① 会话内提示行：重试 + 压缩各一条，且全局 banner 一个都不许有 ── */
  const apply = (ev) => stores.useMessages.getState().applyCommit(tabId, ev);
  apply({ type: 'agent_start' });
  apply({
    type: 'auto_retry_start',
    attempt: 2,
    maxAttempts: 3,
    delayMs: 4000,
    errorMessage: 'provider 500',
  });
  apply({ type: 'compaction_start', reason: 'threshold' });
  await sleep(600);
  const noticeRows = [...tr.querySelectorAll('[data-notice-row]')];
  const notices = {
    kinds: noticeRows.map((r) => r.getAttribute('data-notice')),
    retryText: (tr.querySelector('[data-notice="retry"]')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
    retryDetails: (
      tr.querySelector('[data-notice="retry"] [data-notice-details]')?.textContent ?? ''
    ).replace(/\s+/g, ' ').trim(),
    compactionIsNarrowRow: !!tr.querySelector('[data-notice="compaction"] [data-disclosure-row]'),
    globalBanner: document.querySelector('.pg-banner')?.textContent ?? null,
    composerBanner: document.querySelector('.pg-composer-banner')?.textContent ?? null,
  };
  // 撤除：end 事件之后那一行必须消失
  apply({ type: 'auto_retry_end', success: true, attempt: 2 });
  apply({ type: 'compaction_end', reason: 'threshold' });
  await sleep(400);
  notices.afterEnd = tr.querySelectorAll('[data-notice-row]').length;
  apply({ type: 'agent_settled' });

  /* ── 扩展报错：从前**完全不可见**（Rust 兜底转发成 pi:commit，前端 default 分支忽略），
     现在必须是转录里的一行，而且 `agent_settled` **不**撤它（它是事故记录，不是"正在…"）。 ── */
  apply({
    type: 'extension_error',
    extensionPath: '/Users/mock/.pi/agent/extensions/pi-todo/index.ts',
    event: 'tool_call',
    error: 'TypeError: cannot read properties of undefined (reading id)',
  });
  await sleep(400);
  const extRow = tr.querySelector('[data-notice="extension"]');
  notices.extension = {
    present: !!extRow,
    source: extRow?.getAttribute('data-notice-source') ?? null,
    text: (extRow?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    details: !!extRow?.querySelector('[data-notice-details]'),
    afterSettled: (apply({ type: 'agent_settled' }), await sleep(300), !!tr.querySelector('[data-notice="extension"]')),
  };

  /* ── ② 工具行里的 diff ── */
  const trow = tr.querySelector('[data-tool-row][data-tool="edit"]');
  const diffStat = (trow?.querySelector('[data-diff-stat]')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  // 展开（DisclosureRow 是 role=button 的一行，点它）
  trow?.querySelector('[data-disclosure-row]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await sleep(500);
  const block = trow?.querySelector('[data-diff-block]');
  const lines = [...(block?.querySelectorAll('.pg-diff-line') ?? [])];
  const kinds = lines.map((l) => l.getAttribute('data-diff-kind'));
  const fold = block?.querySelector('[data-diff-fold]');
  const foldedLines = lines.length;
  const tailText = lines.map((l) => l.textContent).join('\n');
  const toolDiff = {
    found: !!trow,
    stat: diffStat,
    hasBlock: !!block,
    foldedLines,
    kinds: [...new Set(kinds)],
    pathShown: tailText.includes(mock.MOCK_EDIT_PATH),
    addedShown: tailText.includes('const engine = engines.get(tabId);'),
    removedShown: tailText.includes('return engines.get(tabId) ?? create(tabId);'),
    secondHunkShown: tailText.includes('listeners.delete(tabId);'),
    foldLabel: fold?.textContent ?? null,
  };
  // 展开折叠：行数必须变多（而且第二个 hunk 的**上下文行**要露出来）
  fold?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await sleep(300);
  toolDiff.expandedLines = trow?.querySelectorAll('.pg-diff-line').length ?? 0;
  toolDiff.expandedTail = (
    trow?.querySelector('[data-diff-block]')?.textContent ?? ''
  ).includes('export function drop(tabId: string): void {');

  /* ── ③ 改动卡片：每行的 +N −M，没有 patch 的不许编数字 ── */
  const card = tr.querySelector('[data-changed-files]');
  const cardRows = [...(card?.querySelectorAll('.pg-cf-row') ?? [])];
  const totals = card?.querySelector('.pg-cf-stat')?.textContent ?? '';
  const changed = {
    title: card?.querySelector('.pg-cf-title')?.textContent ?? null,
    totals: totals.replace(/\s+/g, ' ').trim(),
    rows: cardRows.map((r) => ({
      path: r.querySelector('.pg-cf-path')?.textContent ?? '',
      counts: (r.querySelector('.pg-cf-counts')?.textContent ?? '').replace(/\s+/g, ''),
    })),
    live: stores.useMessages.getState().tabs[tabId]?.toolResults[mock.MOCK_EDIT_CALL_ID]?.changed ?? null,
  };

  /* ── ③b 点头部 → **文件**标签（用户 2026-09-25：上面开文件、底下开 diff）──
     先点头部：出来的是**文件预览**（`.pg-preview`），不是 diff 视图。 */
  const panelsBeforeHeader = globalThis.__piggyDock.panels.length;
  card?.querySelector('[data-cf-open="file"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await sleep(900);
  const headerOpen = {
    previews: document.querySelectorAll('.pg-preview').length,
    diffViews: document.querySelectorAll('[data-diffview]').length,
    panelsBefore: panelsBeforeHeader,
    panelsAfter: globalThis.__piggyDock.panels.length,
    label: card?.querySelector('[data-cf-open="file"]')?.getAttribute('aria-label') ?? null,
    rowLabel: card?.querySelector('[data-cf-open="diff"]')?.getAttribute('aria-label') ?? null,
  };
  /* 切回会话标签再点行（⚠️ 不能用 `closeAllTabs`：那会把会话面板连同转录 DOM 一起销毁，
     下面所有基于 `tr` 的引用就全失效了 —— 实测就是这么红的）。 */
  globalThis.__piggyEditor.focusSessionTab(tabId);
  await sleep(600);

  /* ── ④ 点一行 → diff 标签 ── */
  (document.querySelector(`[data-tab-id="${tabId}"] [data-cf-open="diff"]`) ?? cardRows[0])?.dispatchEvent(
    new MouseEvent('click', { bubbles: true }),
  );
  await sleep(900);
  const panel = document.querySelector('[data-diffview]');
  const diffTab = {
    open: !!panel,
    missing: !!document.querySelector('[data-diff-missing]'),
    path: panel?.getAttribute('data-diff-path') ?? null,
    total: (panel?.querySelector('[data-diff-total]')?.textContent ?? '').replace(/\s+/g, ''),
    hunks: [...(panel?.querySelectorAll('[data-diff-hunk-header]') ?? [])].map((h) => h.textContent),
    lines: panel?.querySelectorAll('[data-diff-line]').length ?? 0,
    view: panel?.querySelector('[data-review-view]')?.getAttribute('data-review-view') ?? null,
  };
  // 切并排：两侧都有格子，且仍然两个 hunk
  panel?.querySelector('[data-diff-tool="split"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await sleep(300);
  const splitPanel = document.querySelector('[data-diffview]');
  diffTab.splitView = splitPanel?.querySelector('[data-review-view]')?.getAttribute('data-review-view') ?? null;
  diffTab.splitCells = splitPanel?.querySelectorAll('.pg-fd-cell').length ?? 0;
  diffTab.afterSplitHunks = splitPanel?.querySelectorAll('[data-diff-hunk-header]').length ?? 0;
  // 打开文件：diff 标签里那颗按钮要能回到普通预览
  const before = globalThis.__piggyDock.panels.length;
  splitPanel?.querySelector('[data-diff-tool="open-file"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await sleep(700);
  diffTab.panelsBefore = before;
  diffTab.panelsAfter = globalThis.__piggyDock.panels.length;
  diffTab.previewTab = [...document.querySelectorAll('.dv-tab')].some((t) =>
    (t.textContent ?? '').includes('✦'),
  );

  return { notices, toolDiff, changed, headerOpen, diffTab };
});

/* ---------- 24. worker 崩/休眠：这一轮必须**当场落地**（docs/04 §2.1.5）----------
 * 缺口原文：崩了之后 `streaming` 仍是 true、实时行还挂着、"停止"按钮仍可用 —— 界面
 * 假装还在跑，而那个能把这一轮落地的 `message_end` 永远不会来。现在：
 * 崩/休眠 → `interruptTurn` 把实时块转正成一条 `stopReason='aborted'` 的消息（内容不丢）
 * + `streaming` 归假；`piggy:resync` 回来后**先丢掉那行**再灌权威条目（它不在会话文件里）。
 *
 * ⚠️ 必须在崩与 resync **之间**量：`mockCrash` 与 `mockRevive` 是拆开的两个 helper，
 * 合成的 `crashRecover` 会把中断行按设计丢掉，断言窗口只有 100ms。 */
const crashLanding = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  /* `mockCrash`/`mockRevive` 挂在 `__piggyPerf` 上（与 `streamFor`/`crashRecover` 同一个
     对象），**不是** mock 后端模块的导出。 */
  const perf = globalThis.__piggyPerf;
  /* 先开一个**会话**：跑到这里时活动标签可能是第 17/22 段留下的预览或设置页
     （`activeTabId` 此时是面板的 kind，没有转录 DOM）。 */
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelector('.pg-session-row')?.click();
  let tabId = '';
  for (let i = 0; i < 40; i += 1) {
    await sleep(150);
    tabId = stores.useTabs.getState().activeTabId;
    if (document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`)) break;
  }
  const tr = () => document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`);
  const msg = () => stores.useMessages.getState().tabs[tabId];
  if (!tr()) return { missing: true, diag: { tabId, panels: globalThis.__piggyDock.panels.length } };

  /* ⚠️ 还要等**会话装载完**（`hydrated`）：`hydratePage` 会 `resetRows`，
     若它落在流式开始之后，实时行会被整片重置掉 → 帧被丢（`!pendingId` 直接 return），
     表现就是"假流式没跑起来、崩溃前没有实时行可落地"（实测踩过）。 */
  for (let i = 0; i < 40; i += 1) {
    if (msg()?.hydrated === true && (msg()?.ids ?? []).length > 0) break;
    await sleep(150);
  }

  // 起一条假流式，等到真的流出了一段字
  void globalThis.__piggyPerf.streamFor(4000, 16, tabId);
  for (let i = 0; i < 40; i += 1) {
    await sleep(100);
    if ((msg()?.ids ?? []).some((id) => msg().byId[id]?.live)) break;
  }
  const streamingBefore = msg()?.streaming === true;
  const liveRows = document.querySelectorAll(`[data-tab-id="${tabId}"] [data-streaming]`).length;
  const textBefore = (document.querySelector(`[data-tab-id="${tabId}"] [data-streaming]`)?.textContent ?? '').length;

  perf.mockCrash(tabId);
  await sleep(500);
  const interruptedId = (msg()?.ids ?? []).find((id) => msg().byId[id]?.interrupted);
  const abortedCard = document.querySelector(`[data-tab-id="${tabId}"] .pg-turn-failure[data-kind="aborted"]`);
  const afterCrash = {
    streaming: msg()?.streaming === true,
    liveRows: document.querySelectorAll(`[data-tab-id="${tabId}"] [data-streaming]`).length,
    interruptedRows: (msg()?.ids ?? []).filter((id) => msg().byId[id]?.interrupted).length,
    abortedCard: !!abortedCard,
    textLen: (interruptedId ? document.querySelector(`[data-tab-id="${tabId}"]`)?.textContent ?? '' : '').length,
    hasToolRow: document.querySelectorAll(`[data-tab-id="${tabId}"] [data-tool-row]`).length,
  };

  perf.mockRevive(tabId);
  await sleep(600);
  const afterRevive = {
    interruptedRows: (msg()?.ids ?? []).filter((id) => msg().byId[id]?.interrupted).length,
    userRows: (msg()?.ids ?? []).filter((id) => msg().byId[id]?.role === 'user').length,
    streaming: msg()?.streaming === true,
    state: stores.useTabs.getState().tabs[tabId]?.workerState ?? null,
  };

  return { streamingBefore, liveRows, textBefore, afterCrash, afterRevive };
});

/* ---------- 25. 回合级过程折叠 + 四档密度（docs/04 §2.1.6）--------------------
 * DSH 把**完成的一轮**再折一层：`已完成工作 · 用时 12s`（33px）。这里量四件事：
 * ① 默认（标准档）历史回合被折起来 —— 过程行**不在 DOM 里**（折叠 = 不渲染）、回答留着；
 * ② 点标题能展开，展开后标题行仍在（它兼作这一轮的分隔线）；
 * ③ 档位走**设置页那条真实路径**：切到「详细」→ 没点过的那一轮过程直接可见；
 *    切到「完全展开」→ 连标题行都不画；
 * ④ 中止/失败的回合永远摊开（它是排查现场）——第 24 段已经造过一个崩溃落地，
 *    这里只核对折叠行上的状态色/文案不出现"已完成工作"。 */
const turnFolding = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const mock = globalThis.__piggyMock;

  // 两轮，每轮都有过程（思考 + 工具）与最终回答
  const rows = [];
  for (let i = 1; i <= 2; i += 1) {
    rows.push({ role: 'user', message: { role: 'user', content: [{ type: 'text', text: `第 ${i} 轮的问题` }], timestamp: 1_700_000_000_000 + i * 10_000 } });
    rows.push({
      role: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: `第 ${i} 轮的思考` },
          { type: 'toolCall', id: `fold-call-${i}`, name: 'bash', arguments: { command: `echo ${i}` } },
        ],
        timestamp: 1_700_000_000_500 + i * 10_000,
      },
    });
    rows.push({
      role: 'toolResult',
      message: {
        role: 'toolResult',
        toolCallId: `fold-call-${i}`,
        toolName: 'bash',
        content: [{ type: 'text', text: `${i}` }],
        timestamp: 1_700_000_000_800 + i * 10_000,
      },
    });
    rows.push({
      role: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: `第 ${i} 轮的最终回答` }], timestamp: 1_700_000_001_000 + i * 10_000 },
    });
  }
  mock.mockSetTranscriptRows(rows);
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelector('.pg-session-row')?.click();
  let tabId = '';
  for (let i = 0; i < 40; i += 1) {
    await sleep(150);
    tabId = stores.useTabs.getState().activeTabId;
    const t = stores.useMessages.getState().tabs[tabId];
    if (document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`) && t?.hydrated && (t?.ids ?? []).length >= 8) break;
  }
  const wrap = document.querySelector(`[data-tab-id="${tabId}"]`);
  const q = (sel) => wrap.querySelectorAll(sel);
  const read = () => ({
    folds: q('[data-turn-fold]').length,
    foldTexts: [...q('[data-turn-fold]')].map((f) => f.textContent.replace(/\s+/g, ' ').trim()),
    foldHeights: [...q('[data-turn-fold]')].map((f) => Math.round(f.getBoundingClientRect().height)),
    thinks: q('[data-thinking-row]').length,
    tools: q('[data-tool-row]').length,
    answers: [...wrap.querySelectorAll('.pg-message.pg-assistant')].length,
  });

  /* ⚠️ 门禁其余各段都跑「完全展开」（见文件头：行级核对要看得见行），
     这一段要量折叠，所以先走设置页把档位切回**标准**。 */
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(900);
  [...document.querySelectorAll('.pg-settings-navitem')].find((b) => b.textContent === '通用设置')?.click();
  await sleep(300);
  document.querySelector('[data-detail-option="standard"]')?.click();
  await sleep(400);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(600);

  const standard = read();
  // ② 点开第一轮
  q('[data-turn-fold]')[0]?.querySelector('.pg-turnfold-head')?.click();
  await sleep(400);
  const expanded = read();

  // ③ 走设置页那条真实路径切档位
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(900);
  [...document.querySelectorAll('.pg-settings-navitem')].find((b) => b.textContent === '通用设置')?.click();
  await sleep(300);
  document.querySelector('[data-detail-option="detailed"]')?.click();
  await sleep(400);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(600);
  const detailed = read();

  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(700);
  [...document.querySelectorAll('.pg-settings-navitem')].find((b) => b.textContent === '通用设置')?.click();
  await sleep(300);
  document.querySelector('[data-detail-option="verbose"]')?.click();
  await sleep(400);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(600);
  const verbose = read();

  // 收尾：切回「完全展开」（门禁其余各段的口径，见文件头）
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(700);
  [...document.querySelectorAll('.pg-settings-navitem')].find((b) => b.textContent === '通用设置')?.click();
  await sleep(300);
  document.querySelector('[data-detail-option="verbose"]')?.click();
  await sleep(300);
  globalThis.__piggyDock.panels.find((p) => p.params?.kind === 'session')?.api.setActive();
  await sleep(400);

  return { standard, expanded, detailed, verbose };
});

/* ---------- 26. 跨重启记住阅读位置（docs/04 §2.1.7）--------------------------
 * 用户 2026-09-25："跨重启记住阅读位置"。身份是**会话文件 + 行的字节偏移**（行 id 重载就变），
 * 存在 localStorage 里。这里走真浏览器：**用鼠标滚轮**滚到中间 → 等采样落地 → **重载页面**
 * （= 重启）→ 打开同一个会话 → 必须落在刚才那一行附近，而不是贴底；
 * 点「回到底部」后存的位置变回"贴底"。
 *
 * ⚠️ 为什么必须用**滚轮**而不是 `tr.scrollTop = x`：程序化写位置要么被当成"内容长高"、
 * 要么在采样落地之前就被跟随意图贴回底部（实测：写完 gap 仍是 0，整段核对失去意义）。
 * 滚轮才是"读者说的"（`movedByReader`），也是用户真实的手势。 */
const reading = { before: null, after: null, bottom: null };

const readingSetup = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const mock = globalThis.__piggyMock;
  /* 100 轮 = 200 行，够滚。⚠️ 这一段最后要**重载页面**模拟重启，而：
     · 门禁的 init script **每次导航都清 localStorage**（"干净启动"的口径）；
     · mock 的转录是模块级内存状态，重载就回内置演示会话。
     所以重载前要把"数据 + 存下来的位置"用**新注册的 init script** 重播一遍
     （真机上这两样本来就在磁盘上：pi 的 JSONL 与我们的 localStorage）。 */
  const rows = mock.mockBuildTranscript(100);
  mock.mockSetTranscriptRows(rows);
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelector('.pg-session-row')?.click();
  let tabId = '';
  for (let i = 0; i < 60; i += 1) {
    await sleep(150);
    tabId = stores.useTabs.getState().activeTabId;
    const t = stores.useMessages.getState().tabs[tabId];
    if (document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`) && t?.hydrated && (t?.ids ?? []).length > 10) break;
  }
  await sleep(500); // 让测量与首次贴底都落定，免得刚滚就被跟随拽回去
  const tr = document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`);
  if (!tr) return { error: '没有转录' };
  const r = tr.getBoundingClientRect();
  return {
    tabId,
    sessionFile: stores.useTabs.getState().tabs[tabId]?.sessionFile ?? null,
    rows: stores.useMessages.getState().tabs[tabId]?.ids.length ?? 0,
    point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(200, r.height / 2)) },
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
    seeded: rows,
  };
});

if (!readingSetup.error) {
  // 读者的手势：把指针放到转录上往上滚
  await page.mouse.move(readingSetup.point.x, readingSetup.point.y);
  await page.mouse.wheel(0, -1800);
  await page.waitForTimeout(900); // 采样窗口（500ms）落地 = 记位置的时刻
  reading.before = await page.evaluate(async (info) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stores = globalThis.__piggyStores;
    await sleep(150);
    const tr = document.querySelector(`[data-tab-id="${info.tabId}"] .pg-transcript`);
    if (!tr) return { error: '滚完之后找不到转录' };
    const top = tr.getBoundingClientRect().top;
    const rowsEls = [...tr.querySelectorAll('.pg-vrow')];
    const first = rowsEls.find((r) => r.getBoundingClientRect().top >= top - 1) ?? rowsEls[0];
    const tab = stores.useMessages.getState().tabs[info.tabId];
    const idx = first?.getAttribute('data-index');
    const saved = JSON.parse(localStorage.getItem('piggy:reading-position') ?? '{}');
    return {
      gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
      anchorOffset: idx != null ? (tab?.byId[tab?.ids[Number(idx)] ?? '']?.offset ?? null) : null,
      anchorText: (first?.textContent ?? '').slice(0, 24),
      // ⚠️ 按**本会话文件**取：前面的段各自开过会话、也存过"贴底"
      saved: info.sessionFile ? (saved[info.sessionFile] ?? null) : null,
      savedKeys: Object.keys(saved),
      rows: tab?.ids.length ?? 0,
      toBottom: !!document.querySelector('[data-to-bottom]'),
    };
  }, readingSetup);
} else {
  reading.before = readingSetup;
}

/* 重载 = "重启应用"。先注册一个 init script，把这一段长会话**与**刚存下来的位置
   在"清空之后、页面脚本之前"重新写进去（顺序：清空的 init script 先注册、先跑）。
   真机上不需要这一手：pi 的会话文件与我们的 localStorage 都还在。 */
await page.addInitScript(
  (payload) => {
    try {
      localStorage.setItem('piggy:mock:transcript', JSON.stringify(payload.rows));
      localStorage.setItem('piggy:reading-position', JSON.stringify({ [payload.file]: payload.position }));
    } catch {
      /* 没有 localStorage：这一段会红 */
    }
  },
  {
    rows: readingSetup.seeded ?? [],
    file: readingSetup.sessionFile,
    position: reading.before?.saved ?? { following: true, offset: null, delta: 0 },
  },
);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pg-transcript', { timeout: 15000 });
await page.waitForTimeout(1200);
await unfoldTranscript();
await page.waitForTimeout(400);

reading.after = await page.evaluate(async (sessionFile) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  /* ⚠️ 重载恢复的是**更早那份布局快照**（用户关标签的动作不一定写回布局），
     所以不能假设"重载完就是刚才那个会话"——像真用户那样，重启之后**再点一次**这个会话。
     按侧栏行的 `data-session-path` 精确点，不靠顺序。 */
  const row = [...document.querySelectorAll('.pg-session-row')].find(
    (r) => r.getAttribute('data-session-path') === sessionFile,
  );
  if (!row) return { error: `重载后侧栏里找不到这个会话（${sessionFile}）` };
  row.click();
  let tabId = '';
  for (let i = 0; i < 60; i += 1) {
    await sleep(150);
    const found = Object.entries(stores.useTabs.getState().tabs).find(([, t]) => t.sessionFile === sessionFile);
    const t = found ? stores.useMessages.getState().tabs[found[0]] : undefined;
    if (found && t?.hydrated && (t.ids ?? []).length > 10) {
      tabId = found[0];
      break;
    }
  }
  if (!tabId) return { error: '重载后打开会话超时' };
  await sleep(400);
  const tr = document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`);
  if (!tr) return { error: '重载后没有转录' };
  const top = tr.getBoundingClientRect().top;
  const rows = [...tr.querySelectorAll('.pg-vrow')];
  const first = rows.find((r) => r.getBoundingClientRect().top >= top - 1) ?? rows[0];
  const tab = stores.useMessages.getState().tabs[tabId];
  const idx = first?.getAttribute('data-index');
  return {
    tabId,
    file: stores.useTabs.getState().tabs[tabId]?.sessionFile ?? null,
    rows: tab?.ids.length ?? 0,
    panelRows: tr.querySelectorAll('.pg-vrow').length,
    gap: Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop),
    anchorOffset: idx != null ? (tab?.byId[tab?.ids[Number(idx)] ?? '']?.offset ?? null) : null,
    anchorText: (first?.textContent ?? '').slice(0, 24),
    saved: (() => {
      const file = stores.useTabs.getState().tabs[tabId]?.sessionFile;
      if (!file) return null;
      try {
        return JSON.parse(localStorage.getItem('piggy:reading-position') ?? '{}')[file] ?? null;
      } catch {
        return null;
      }
    })(),
    streaming: stores.useMessages.getState().tabs[tabId]?.streaming ?? null,
    toBottom: !!document.querySelector('[data-to-bottom]'),
  };
}, readingSetup.sessionFile ?? null);

// 点「回到底部」→ 存的位置变回"贴底"
reading.bottom = await page.evaluate(async (sessionFile) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelector('[data-to-bottom]')?.click();
  await sleep(700);
  const saved = JSON.parse(localStorage.getItem('piggy:reading-position') ?? '{}');
  const tr = document.querySelector('.pg-transcript');
  return {
    gap: tr ? Math.round(tr.scrollHeight - tr.clientHeight - tr.scrollTop) : null,
    saved: sessionFile ? (saved[sessionFile] ?? null) : null,
    keys: Object.keys(saved),
    file: sessionFile,
    toBottom: !!document.querySelector('[data-to-bottom]'),
  };
}, readingSetup.sessionFile ?? null);

/* ---------- 27. 提问卡（docs/06 §7）：信封 select → 转录里的卡 → ui_reply 带回回答 --------
 * 这一段走的全是真通道：mock 发的是**与 pi-ask 插件一字不差**的那个 select
 * （`piggy:ask:v1:<toolCallId>` + 单一提交项），宿主必须：不弹普通选择框、
 * 在工具行的位置上画出卡片、提交后按契约回 `ui_reply`。
 * 另外核对计划审批那一张（`exit_plan_mode`：同一张卡 + 方案全文）。 */
const askCard = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stores = globalThis.__piggyStores;
  const mock = globalThis.__piggyMock;
  const rows = [
    { role: 'user', message: { role: 'user', content: [{ type: 'text', text: '帮我改一下' }], timestamp: 1 } },
    {
      role: 'assistant',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'ask-call-1',
            name: 'ask_user_question',
            arguments: {
              questions: [
                {
                  id: 'db',
                  header: '数据来源',
                  question: '用哪个库？',
                  options: [{ label: '生产库', description: '真实数据，只读' }, { label: '测试库' }],
                },
                { id: 'files', question: '还要改哪些文件？', multiSelect: true, options: [{ label: 'src/a.ts' }, { label: 'src/b.ts' }] },
              ],
            },
          },
        ],
        timestamp: 2,
      },
    },
  ];
  mock.mockSetTranscriptRows(rows);
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(700);
  document.querySelector('.pg-session-row')?.click();
  let tabId = '';
  for (let i = 0; i < 60; i += 1) {
    await sleep(150);
    tabId = stores.useTabs.getState().activeTabId;
    const t = stores.useMessages.getState().tabs[tabId];
    if (document.querySelector(`[data-tab-id="${tabId}"] .pg-transcript`) && t?.hydrated) break;
  }
  await sleep(400);
  /* ⚠️ 这一段特意切到**标准档**（折叠开着）：第一版跑在"完全展开"档下，
     于是"提问卡被回合折叠藏起来"这个 bug 完全没被覆盖 —— 用户看不到要回答什么，
     而门禁全绿（截图时才发现）。等回答的那一轮不许折（见 `lib/turnFold.ts`）。 */
  stores.useAppConfig.getState().setTranscriptDetail('standard');
  await sleep(300);

  /* 插件发的那个请求（真通道：pi:ui-req）。`mockAskUserQuestion` 与 `streamFor`/`mockCrash`
     一样挂在 `__piggyPerf` 上，**不是** mock 模块的导出。 */
  globalThis.__piggyPerf.mockAskUserQuestion(tabId, 'ask-call-1');
  await sleep(500);
  const wrap = document.querySelector(`[data-tab-id="${tabId}"]`);
  const card = wrap.querySelector('[data-question-card]');
  const dialog = document.querySelector('.ant-modal-content');
  const collected = {
    tabId,
    card: !!card,
    // 弹了普通选择框就是错的
    dialog: !!dialog,
    questions: wrap.querySelectorAll('[data-question]').length,
    options: wrap.querySelectorAll('[data-question="db"] [data-option]').length,
    multi: wrap.querySelector('[data-question="files"] .pg-qcard-multi')?.textContent?.trim() ?? '',
    hasCustom: !!wrap.querySelector('[data-question-custom="db"]'),
    submit: !!wrap.querySelector('.pg-qcard-actions .pg-btn'),
    folds: wrap.querySelectorAll('[data-turn-fold]').length,
  };

  // 选一个 + 勾两个 + 填自由文本 → 提交
  wrap.querySelector('[data-question="db"] [data-option="生产库"]')?.click();
  wrap.querySelector('[data-question="files"] [data-option="src/a.ts"]')?.click();
  wrap.querySelector('[data-question="files"] [data-option="src/b.ts"]')?.click();
  const input = wrap.querySelector('[data-question-custom="db"]');
  if (input) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '只看不改');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await sleep(120);
  wrap.querySelector('.pg-qcard-actions .pg-btn')?.click();
  await sleep(600);

  const replies = (globalThis.__piggyMock?.uiReplies ?? []).slice();
  const pendingLeft = Object.keys(stores.useQuestions.getState().pending).length;
  // 收尾：切回门禁的统一口径（完全展开），免得影响后面的段
  stores.useAppConfig.getState().setTranscriptDetail('verbose');
  return { ...collected, replies, pendingLeft };
});

/* ---------- 28. 内置插件的可见性与开关（docs/06 §7，设置 › 通用）-------------------
 * `-e` 注入的插件在 pi 自己的"插件"页里看不见（那页扫的是发现目录），所以设置页单列一块。
 * 这一段走真路径：打开设置 → 通用 → 读到 pi-ask 这一条 → 关掉它 → **mock 那份配置真的变了**
 * → 界面上出现"这次没有注入：设置里关掉了" → 再打开还原。 */
const bundledUI = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mock = globalThis.__piggyMock;
  await globalThis.__piggyEditor.openSettingsTab();
  await sleep(900);
  [...document.querySelectorAll('.pg-settings-navitem')].find((b) => b.textContent === '通用设置')?.click();
  await sleep(500);
  const row = document.querySelector('[data-bundled="pi-ask"]');
  if (!row) return { error: '设置页里找不到内置插件那一条' };
  const before = {
    enabled: row.hasAttribute('data-enabled'),
    inject: row.hasAttribute('data-inject'),
    title: row.querySelector('.pg-bundled-title')?.textContent ?? '',
    license: row.querySelector('.pg-bundled-license')?.textContent ?? '',
    meta: row.querySelector('.pg-bundled-meta')?.textContent ?? '',
    enabledInConfig: [...(mock.mockTitleCfg.bundled ?? [])],
  };
  row.querySelector('[data-bundled-toggle="pi-ask"]')?.click();
  await sleep(700);
  const offRow = document.querySelector('[data-bundled="pi-ask"]');
  const off = {
    enabled: offRow?.hasAttribute('data-enabled') ?? null,
    inject: offRow?.hasAttribute('data-inject') ?? null,
    skip: offRow?.querySelector('[data-bundled-skip]')?.textContent?.trim() ?? null,
    enabledInConfig: [...(mock.mockTitleCfg.bundled ?? [])],
  };
  offRow?.querySelector('[data-bundled-toggle="pi-ask"]')?.click();
  await sleep(700);
  const back = {
    enabled: document.querySelector('[data-bundled="pi-ask"]')?.hasAttribute('data-enabled') ?? null,
    inject: document.querySelector('[data-bundled="pi-ask"]')?.hasAttribute('data-inject') ?? null,
    enabledInConfig: [...(mock.mockTitleCfg.bundled ?? [])],
  };
  globalThis.__piggyEditor.closeAllTabs();
  return { before, off, back };
});

/* ---------- 29. 打开会话的**第一帧反馈**（乐观 UI，2026-10-09）-------------------
 * 用户报"每个新的会话打开都要等时间"：真机上 `tab_create` 要 spawn pi 并握手
 * （macOS ~0.5s、Windows 更久），而在这之前界面上什么都没有。
 * mock 的 `tab_create` 固定 250ms 延迟 —— 这一段量的就是"这 250ms 里屏幕上有没有东西"：
 * 点击 → `[data-session-opening]` 必须在 **100ms 内**出现（远小于 250ms），
 * 之后被真面板替换（占位不许留着）。
 * ⚠️ 先 `closeAllTabs()` 清场，否则会命中去重路径、根本走不到建 tab。 */
const optimistic = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  globalThis.__piggyEditor.closeAllTabs();
  await sleep(200);
  const t0 = performance.now();
  // 走**应用自己那条漏斗**（└ 与侧栏/⌘N 同一个函数），不是另造一条路
  const created = globalThis.__piggyEditor.openSessionTabOptimistic({ name: '新会话' }, '新会话');
  let appearMs = null;
  let goneMs = null;
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const open = document.querySelector('[data-session-opening]');
    if (open && appearMs === null) appearMs = performance.now() - t0;
    if (!open && appearMs !== null && goneMs === null) goneMs = performance.now() - t0;
    if (goneMs !== null) break;
    await sleep(8);
  }
  const panels = globalThis.__piggyDock?.panels ?? [];
  const leftovers = panels.filter((p) => String(p.id ?? '').startsWith('session:pending:')).length;
  await created.catch(() => {});
  globalThis.__piggyEditor.closeAllTabs();
  return { appearMs, goneMs, panels: panels.length, leftovers };
});

await browser.close();
console.log(
  JSON.stringify(
    {
      ...probe, sessionPanelCount, pageErrors, fleet, preview, sidebarRoundTrips, rightRoundTrips, emptyPane, emptyAfterClick,
      emptyBack, openInCwd, openIn, openInMenu, openInPick, openInAfterReload,
      openInFile, afterPrimary, fileMenu, afterReveal,
      monacoBefore, monacoOpened, monacoSwitchedBack, providers, settingsEdge, contributions, plugins,
      optimistic,
      sessionTitle, menuProbe, cornerProbe, titleRun, titleSync, dblClickOpen, numbers, compactionProbe,
      scrollMemory, restoredScroll, liveBind, wheelHold, liveRows, noticesAndDiff,
    },
    null,
    1,
  ),
);

if (probe.storeIds.length === 0) bad.push('恢复后 useTabs 为空（布局恢复把标签全关了）★');
if (probe.driftedPanelIds === 0) bad.push('面板 id 与 params.tabId 没有分叉，这条核对失去意义');
if (JSON.stringify(probe.storeIds) !== JSON.stringify(probe.panelTabIds)) {
  bad.push(`useTabs 与面板不一致：store=${JSON.stringify(probe.storeIds)} panels=${JSON.stringify(probe.panelTabIds)} ★`);
}
if (probe.liveness.some((l) => !l.ok)) bad.push(`有标签在 registry 里不存在：${JSON.stringify(probe.liveness.filter((l) => !l.ok))} ★`);
if (probe.focusFirst !== true) bad.push('面板 id 分叉后 focusSessionTab 找不到面板 ★');
if (probe.focusBogus !== false) bad.push('focusSessionTab 对不存在的 tabId 应返回 false');
if (probe.closeButtons.some((b) => !b.has || !b.isButton || !b.label)) bad.push('有标签缺少可用的关闭按钮 ★');
if (probe.pill && probe.pill.includes('选择模型')) bad.push('活动标签没有可用模型（说明 store 里没有这个 tab）★');

/* Fleet：A 层用 scout-review-build 模板 → 必须正好 3 条 lane 块（参数名错了就会退化成默认模板） */
if (fleet.aLaneBlocks !== 3) bad.push(`A 层 lane 数应为 3（scout-review-build），实际 ${fleet.aLaneBlocks} ★`);
if (!fleet.aRoles.includes('scout')) bad.push(`A 层未见 scout lane：${JSON.stringify(fleet.aRoles)} ★`);
if (fleet.steerCleared !== true) bad.push('A 层 steer 回车后输入框未清空（fleet_steer 可能报错了）★');
/* Fleet：B 层点刷新后 PIGGY:1 载荷必须落到面板（mock 的 lane 行里带 " · correctness"） */
if (fleet.bridged !== true) bad.push(`B 层 bridge 未标记为已安装：installed=${String(fleet.bridged)} ★`);
if (!fleet.bRoles.some((r) => String(r).includes('correctness'))) {
  bad.push(`B 层刷新后未出现子代理 lane：${JSON.stringify(fleet.bRoles)} ★`);
}
/* 斜杠补全：全部命令在 DOM 里 + 容器真的能滚 + 滚到底能看到最后一条 */
const sl = fleet.slash ?? {};
if (sl.error) bad.push(`斜杠补全：${sl.error} ★`);
else {
  if (sl.rows <= 8) bad.push(`斜杠补全只渲染了 ${sl.rows} 条（应当列出全部匹配项）★`);
  if (sl.overflowY !== 'auto' && sl.overflowY !== 'scroll') bad.push(`补全容器 overflow-y=${sl.overflowY}，不可滚动 ★`);
  if (!sl.scrollable) bad.push(`补全容器没有溢出（scrollHeight=${sl.scrollHeight} ≤ clientHeight=${sl.clientHeight}），滚动核对失去意义`);
  if (!(sl.scrolledBy > 0)) bad.push(`补全列表 scrollTop 没变化（${sl.scrolledBy}），实际滚不动 ★`);
  if (!sl.lastRowVisible) bad.push(`滚到底后最后一条（${sl.lastRowName}）仍不在可视区内 ★`);
}
/* 代码块：真浏览器里必须真的高亮、diff 必须有增删行底色、折叠必须成立且不吞内容 */
const cb = fleet.code ?? {};
if (!cb.cards) bad.push('代码块：hydrate 之后一张代码卡片都没渲染出来 ★');
else {
  if (!cb.shikiCards) {
    bad.push('代码块：一张卡都没生成 .shiki —— 语法高亮没生效（语言 chunk 没打进产物？）★');
  }
  if (cb.goColors < 3) {
    bad.push(`代码块：go 的 token 只有 ${cb.goColors} 种颜色，等于没高亮 ★`);
  }
  if (!cb.diff) bad.push('代码块：diff 卡片没出现（inferToolLang 没认出 git diff？）★');
  else {
    if (cb.diff.spans < 10) bad.push(`代码块：diff 只有 ${cb.diff.spans} 个 token span，高亮没产出 ★`);
    if (cb.diff.add !== 1) bad.push(`代码块：diff 里"新增行"应恰好 1 行，实际 ${cb.diff.add} ★`);
    if (cb.diff.del !== 1) bad.push(`代码块：diff 里"删除行"应恰好 1 行，实际 ${cb.diff.del} ★`);
    if (cb.diff.hunk !== 1) bad.push(`代码块：diff 里块头 @@ 应有底色，实际 ${cb.diff.hunk} ★`);
    const transparent = (v) => !v || v === 'rgba(0, 0, 0, 0)' || v === 'transparent';
    if (transparent(cb.diff.addBg)) bad.push(`代码块：新增行没有底色（${cb.diff.addBg}）★`);
    if (transparent(cb.diff.delBg)) bad.push(`代码块：删除行没有底色（${cb.diff.delBg}）★`);
    if (transparent(cb.addBgLight) || transparent(cb.delBgLight)) {
      bad.push(`代码块：亮色主题下 diff 行底色被抹掉了（add=${cb.addBgLight} del=${cb.delBgLight}）★`);
    }
    // 11 行 diff 全在 DOM 里（不是被 max-height 切掉）
    if (cb.diff.preLines < 11) bad.push(`代码块：diff 只渲染了 ${cb.diff.preLines} 行（应 11 行）★`);
  }
  if (!cb.showMore) bad.push('代码块：超高块没有"显示更多"按钮（很可能量错了元素，量的是外层 body）★');
  if (cb.collapsedLines < 60) {
    bad.push(`代码块：折叠块的内容被吞了，DOM 里只有 ${cb.collapsedLines} 行（应 60 行）★`);
  }
  if (!cb.collapsedHidden) bad.push('代码块：60 行的块没有默认折叠 ★');
  if (cb.silentFail) bad.push(`代码块：有 ${cb.silentFail} 张卡"声称有语言、没高亮、也不吭声"（静默失败又回来了）★`);
}
/* 任务清单：这一段的判据全部来自"它是插件提供的"这件事 ——
   ① 转录里一行 24px（与工具行同一套几何）、摘要是 `n/m 已完成 · 当前`、并行的用 `+N` 报出、
      第二行必须比出**真实变化**（基线按调用 id 配对，配错了会集体显示"首次记录"）；
   ② 计划面板在输入卡**正上方**、默认折叠、展开后列表不超 180px、项内 gap 10px；
   ③ 一行都不能退回通用工具行（那说明 todo 分支没走到）。 */
const td = fleet.todo ?? {};
if (!td.rowCount) {
  bad.push('任务清单：转录里一行清单都没渲染（[data-todo-row] = 0）★');
} else {
  if (td.rowCount !== 2) bad.push(`任务清单：夹具是两次写入，应渲染 2 行，实际 ${td.rowCount} ★`);
  if (td.rowH == null || td.rowH > 26) bad.push(`任务清单：行高 ${td.rowH}px（应为 24px 窄行）★`);
  if (td.firstSummary !== '0/3 已完成') {
    bad.push(`任务清单：首行摘要应是「0/3 已完成」，实际 ${JSON.stringify(td.firstSummary)} ★`);
  }
  if (td.secondSummary !== '1/3 已完成 · 跑回归测试') {
    bad.push(`任务清单：第二行摘要应是「1/3 已完成 · 跑回归测试」，实际 ${JSON.stringify(td.secondSummary)} ★`);
  }
  if (td.secondExtra !== '+1') {
    bad.push(`任务清单：并行进行中应报出 +1，实际 ${JSON.stringify(td.secondExtra)} ★`);
  }
  if (td.firstHasDiff) bad.push('任务清单：第一行不该有差异摘要（它是首次记录）★');
  // 第二份把「写迁移脚本」标完成、「跑回归测试」转进行中、加了一条、去掉了「更新文档」
  if (!/新增 1/.test(td.secondDiff ?? '') || !/更新 2/.test(td.secondDiff ?? '') || !/移除 1/.test(td.secondDiff ?? '')) {
    bad.push(`任务清单：第二行差异应是「新增 1 · 更新 2 · 移除 1」，实际 ${JSON.stringify(td.secondDiff)} ★`);
  }
  if (td.genericTodoRows) {
    bad.push(`任务清单：有 ${td.genericTodoRows} 行退回了通用工具行（todo 分支没走到）★`);
  }
}
const tdb = td.beforeExpand ?? {};
if (tdb.panelH == null) {
  bad.push('任务清单：计划面板没渲染（[data-todo-panel] 找不到）★');
} else {
  if (tdb.listPresent) bad.push('任务清单：面板默认应折叠，列表却在 DOM 里 ★');
  if (tdb.panelBottom == null || tdb.cardTop == null || tdb.panelBottom > tdb.cardTop) {
    bad.push(`任务清单：面板不在输入卡正上方（面板底 ${tdb.panelBottom} / 卡顶 ${tdb.cardTop}）★`);
  }
  if (!/已完成/.test(tdb.progress ?? '') || !/进行中/.test(tdb.progress ?? '')) {
    bad.push(`任务清单：头部进度不对（${JSON.stringify(tdb.progress)}）★`);
  }
}
const tde = td.expanded ?? {};
if (!tde.listPresent) {
  bad.push('任务清单：点开头部后面板列表没出现 ★');
} else {
  if (tde.maxHeight !== '180px') bad.push(`任务清单：列表 max-height 应为 180px，实际 ${tde.maxHeight} ★`);
  if (tde.itemH != null && (tde.itemH < 18 || tde.itemH > 22)) {
    bad.push(`任务清单：列表项行高 ${tde.itemH}px（DSH 是 20px）★`);
  }
  if (tde.itemGap != null && tde.itemGap !== 8) {
    bad.push(`任务清单：列表项间距 ${tde.itemGap}px（DSH 是 8px）★`);
  }
  if ((tde.statuses ?? []).join(',') !== 'completed,in_progress,in_progress') {
    bad.push(`任务清单：展开后三态顺序不对（${JSON.stringify(tde.statuses)}）★`);
  }
  if ((tde.texts ?? []).join('|') !== '写迁移脚本|跑回归测试|补一条端到端验证') {
    bad.push(`任务清单：展开后的条目文字不对（${JSON.stringify(tde.texts)}）★`);
  }
}
if (td.reCollapsed?.listPresent) bad.push('任务清单：再点一下应折回去，列表还在 ★');

/* 工具窄行：把"空间利用率"变成可断言的真几何。
   用户报的是"多工具消息时主工作区空间利用率非常低" —— 修之前实测一个 6 行 read 结果占 258px、
   3 行 bash 占 201px，DSH 的一行是 24px。这里钉住：行高 24、连续三行的总高 = DSH 的节奏
   （24×3 + 6×2 = **84px**，行间 6px 是 DSH 的 process flow gap）、折叠时正文**不挂载**、
   点开出现代码卡片。任何一条退化（例如又把卡片整块铺开、或间距被写成 16px）都会红。 */
const cp2 = fleet.compact ?? {};
if (cp2.headH == null) {
  bad.push('工具窄行：一行都没渲染出来（hydrate 之后找不到 [data-tool-row]）★');
} else {
  if (cp2.headH > 26) {
    bad.push(`工具窄行：行高 ${cp2.headH}px（DSH 是 24px）—— 又变回"一块卡片"了 ★`);
  }
  if (cp2.count < 9) bad.push(`工具窄行：只渲染了 ${cp2.count} 行（夹具是 9 个工具调用）★`);
  if (cp2.thinkHeadH == null || cp2.thinkHeadH > 26) {
    bad.push(`工具窄行：思考行高 ${cp2.thinkHeadH}px（应为 24px 的窄行）★`);
  }
  if (cp2.threeRowSpan > 88) {
    bad.push(
      `工具窄行：连续三行占了 ${cp2.threeRowSpan}px（DSH 的节奏是 24×3 + 6×2 = 84）★`,
    );
  }
  if (cp2.firstTitle !== '读取') {
    bad.push(`工具窄行：第一行标题是 ${JSON.stringify(cp2.firstTitle)}，应为「读取」（pi 的 read）★`);
  }
  if (cp2.summarySource !== 'args') {
    bad.push(`工具窄行：摘要不是取自调用参数（source=${String(cp2.summarySource)}）—— toolCalls 索引断了？★`);
  }
  if (cp2.firstSummary !== 'src/module1.ts') {
    bad.push(`工具窄行：第一行摘要 ${JSON.stringify(cp2.firstSummary)}，应为 read 的 path 参数 ★`);
  }
  if (!/pnpm test -- --grep boundary-1/.test(cp2.bashSummary ?? '')) {
    bad.push(`工具窄行：bash 行的摘要没显示命令（读到 ${JSON.stringify(cp2.bashSummary)}）★`);
  }
  /* 折叠 = 正文**不挂载**（DSH `DisclosureRow` 的 `{open && children}`，2026-09-24 对齐）：
     判据是"折叠时正文节点根本不存在"，而不是"存在但藏起来"。 */
  if (cp2.collapsed?.state !== 'absent' || cp2.collapsed?.hasCard || cp2.collapsed?.textLen > 0) {
    bad.push(
      `工具窄行：折叠时正文还挂在 DOM 里（state=${String(cp2.collapsed?.state)} 卡片=${String(cp2.collapsed?.hasCard)} 字数=${String(cp2.collapsed?.textLen)}）★`,
    );
  }
  if (cp2.expanded?.state !== 'mounted' || cp2.expanded?.aria !== 'true') {
    bad.push(
      `工具窄行：点开后正文没挂上（state=${String(cp2.expanded?.state)} aria=${String(cp2.expanded?.aria)}）★`,
    );
  }
  if (!(cp2.expanded?.cardH > 40)) {
    bad.push(`工具窄行：点开后没出现代码卡片（cardH=${String(cp2.expanded?.cardH)}）★`);
  }
  if (cp2.expanded?.rowH <= cp2.headH) {
    bad.push(`工具窄行：展开后行高没变大（${String(cp2.expanded?.rowH)} ≤ ${String(cp2.headH)}）★`);
  }
  if (cp2.reCollapsed !== 'absent') {
    bad.push(`工具窄行：再点一次没有收回去（正文 state=${String(cp2.reCollapsed)}）★`);
  }
  if (!(cp2.cardsWhenExpanded >= 1)) {
    bad.push(`工具窄行：展开那一刻也没有代码卡片（读到 ${String(cp2.cardsWhenExpanded)}）—— 内容被吞了 ★`);
  }
}

/* Markdown 渲染：助手回答里的记号必须真的变成元素。
   用户截图里 `## 严重缺陷` / `**默认配置受影响**` / `---` 全是原样文本 —— 修好之后这里逐条钉住，
   顺便把"原始 HTML 不进 DOM""`javascript:` 不做成链接"两条安全断言也放在真浏览器里量。 */
const mdp = fleet.markdown ?? {};
if (mdp.error) bad.push(`Markdown：${mdp.error} ★`);
else {
  if (mdp.h1 !== '一级标题' || mdp.h2 !== '二级标题') {
    bad.push(`Markdown：标题没成元素（h1=${JSON.stringify(mdp.h1)} h2=${JSON.stringify(mdp.h2)}）★`);
  }
  if (mdp.strong !== '粗体') bad.push(`Markdown：粗体没成 <strong>（读到 ${JSON.stringify(mdp.strong)}）★`);
  if (mdp.inlineCode !== 'code') bad.push(`Markdown：行内代码没成 <code> ★`);
  if (mdp.listItems < 2) bad.push(`Markdown：列表只出了 ${mdp.listItems} 项 ★`);
  if (mdp.quote !== '引用') bad.push('Markdown：引用没成 <blockquote> ★');
  if (mdp.hr < 1) bad.push('Markdown：分隔线没成 <hr> ★');
  if (mdp.tableCells !== 4) bad.push(`Markdown：表格单元格 ${mdp.tableCells} 个（应为 4）★`);
  if (!mdp.fenceCard) bad.push('Markdown：围栏没走代码卡片（高亮/行数/复制都没了）★');
  if (!/1 行/.test(mdp.fenceLines ?? '')) bad.push('Markdown：围栏卡片的行数条没了 ★');
  if (mdp.linkHref !== 'https://example.com/x') {
    bad.push(`Markdown：正常链接的 href 不对（${JSON.stringify(mdp.linkHref)}）★`);
  }
  if (mdp.unsafeLinks < 1) bad.push('Markdown：`javascript:` 链接没有降级成纯文本（做成了可点链接？）★');
  if (!/onerror/.test(mdp.htmlAsText ?? '')) bad.push('Markdown：原始 HTML 没有按纯文本显示 ★');
  if (mdp.injected !== 0) bad.push(`Markdown：DOM 里出现了 ${mdp.injected} 个来自 markdown 的 img/script（原始 HTML 进 DOM 了）★`);
  if (mdp.pwned != null) bad.push('Markdown：原始 HTML 里的 onerror 被执行了 ★');
  if (mdp.rawMarkers) bad.push('Markdown：正文里还残留 `##` / `**` / ``` 记号（没渲染）★');
}

if (!preview.markdown?.mounted) bad.push('预览：markdown 文件连 Monaco 都没挂上（core chunk 没加载？）★');
else {
  if (preview.markdown.lang !== 'markdown') {
    bad.push(`预览：README.md 的语言条是 ${preview.markdown.lang}，应为 markdown ★`);
  }
  if (preview.markdown.colors < 2 || preview.markdown.classes < 2) {
    bad.push(
      `预览：README.md 只有 ${preview.markdown.colors} 种颜色 / ${preview.markdown.classes} 种 token 类，` +
        `等于没高亮（语言定义没注册？）★`,
    );
  }
  if (preview.markdown.silentFallback) {
    bad.push('预览：README.md 语言条写着 markdown，正文却全一个色 —— 静默降级成纯文本了 ★');
  }
}
if (!preview.go?.mounted) bad.push('预览：go 文件连 Monaco 都没挂上 ★');
else {
  if (preview.go.lang !== 'go') bad.push(`预览：main.go 的语言条是 ${preview.go.lang}，应为 go ★`);
  // 字符串/注释/关键字至少三种，一种色 = 没高亮
  if (preview.go.colors < 3) {
    bad.push(`预览：main.go 只有 ${preview.go.colors} 种 token 颜色（${JSON.stringify(preview.go.sampleColors)}），等于没高亮 ★`);
  }
}
if (!preview.unknown?.mounted) bad.push('预览：未知扩展名的文件没渲染出来 ★');
else {
  if (preview.unknown.lang !== 'plaintext') {
    bad.push(`预览：notes.zzz 的语言条是 ${preview.unknown.lang}，应为 plaintext（不许乱猜）★`);
  }
  if (preview.unknown.colors > 1) {
    bad.push(`预览：notes.zzz 出现了 ${preview.unknown.colors} 种颜色，纯文本不该有高亮 ★`);
  }
}
/* 按需：开了 markdown + go 两个文件，就只该下这两门语言的定义 */
const deps = [...langDeps].sort();
if (!deps.includes('markdown') || !deps.includes('go')) {
  bad.push(`预览：语言定义没按需下载（只见到 ${JSON.stringify(deps)}）—— 高亮可能根本没加载 ★`);
}
if (deps.length > 2) {
  bad.push(`预览：开了 2 个文件却下了 ${deps.length} 门语言定义 ${JSON.stringify(deps)}（有人把全语言注册接回来了？）★`);
}
/* 侧栏折叠：折叠后必须留下一条 56px 图标轨 + 可点的展开入口，且能真的来回 */
if (!sidebarRoundTrips.length) bad.push('侧栏折叠：一轮都没跑成 ★');
for (const r of sidebarRoundTrips) {
  const at = `侧栏折叠第 ${r.round} 轮`;
  if (r.error) {
    bad.push(`${at}：${r.error} —— 折叠 = 进死胡同（用户截图那个状态）★`);
    continue;
  }
  if (r.collapsed.sidebarW !== 0) bad.push(`${at}：折叠后侧栏还有 ${r.collapsed.sidebarW}px ★`);
  if (r.collapsed.railW !== 56) {
    bad.push(`${at}：折叠态图标轨宽 ${r.collapsed.railW}px，应为 56px（DSH SIDEBAR_COLLAPSED）★`);
  }
  if (!r.collapsed.expandBtn) bad.push(`${at}：图标轨上没有展开按钮 ★`);
  if (JSON.stringify(r.collapsed.railButtons) !== JSON.stringify(['展开侧栏', '新建会话', '设置'])) {
    bad.push(`${at}：图标轨按钮是 ${JSON.stringify(r.collapsed.railButtons)}（都要有可访问名）★`);
  }
  if (!(r.expanded?.sidebarW > 0)) bad.push(`${at}：点展开后侧栏没回来（宽 ${r.expanded?.sidebarW}）★`);
  if (r.expanded?.railW !== 0) bad.push(`${at}：展开后图标轨还在（宽 ${r.expanded?.railW}）★`);
  if (r.expanded?.tabs !== r.collapsed.tabs) {
    bad.push(`${at}：折来折去把标签数改了（${r.collapsed.tabs} → ${r.expanded?.tabs}）★`);
  }
}
/* 右栏折叠：折叠宽必须等于图标轨宽（RIGHT_RAIL_W ↔ .pg-rightrail width 是一对镜像数字），
   折叠后轨道还在、按钮都有可访问名，展开回得来，拖 sash 两个方向都跟得上 store */
if (!rightRoundTrips.length) bad.push('右栏折叠：一轮都没跑成 ★');
for (const r of rightRoundTrips) {
  if (r.round === 'drag') {
    if (!r.draggedOut) bad.push('右栏折叠（拖）：找不到右栏那条 sash，拖不动 ★');
    else {
      if (r.draggedOut.body !== true) bad.push('右栏折叠（拖）：从折叠态拖出来后内容没有回来 ★');
      if (r.draggedOut.toggleExpanded !== 'true') {
        bad.push('右栏折叠（拖）：拖出来了但按钮还说自己是"收起"态（面板 → store 没同步）★');
      }
      if (!(r.draggedOut.panelW > r.draggedOut.railW)) {
        bad.push(`右栏折叠（拖）：拖出来的面板宽 ${r.draggedOut.panelW}px，不比轨道宽 ★`);
      }
    }
    if (!r.draggedIn) bad.push('右栏折叠（拖）：找不到右栏那条 sash，拖不动 ★');
    else {
      if (r.draggedIn.body !== false) bad.push('右栏折叠（拖）：拖到阈值以下后内容还在（该折叠了）★');
      if (r.draggedIn.toggleExpanded !== 'false') {
        bad.push('右栏折叠（拖）：面板自己收起来了但按钮还说"收起"（面板 → store 没同步）★');
      }
      if (r.draggedIn.panelW !== r.draggedIn.railW) {
        bad.push(`右栏折叠（拖）：折叠后面板 ${r.draggedIn.panelW}px ≠ 轨道 ${r.draggedIn.railW}px ★`);
      }
    }
    continue;
  }
  const at = `右栏折叠第 ${r.round} 轮`;
  if (r.error) {
    bad.push(`${at}：${r.error} —— 折叠 = 进死胡同 ★`);
    continue;
  }
  if (r.collapsed.body !== false) bad.push(`${at}：折叠后右栏内容还在（应卸载）★`);
  if (r.collapsed.panelW !== r.collapsed.railW) {
    bad.push(
      `${at}：折叠后面板 ${r.collapsed.panelW}px ≠ 图标轨 ${r.collapsed.railW}px` +
        '（AppFrame 的 RIGHT_RAIL_W 与 styles.css 的 .pg-rightrail width 要对账）★',
    );
  }
  if (r.collapsed.railW <= 0) bad.push(`${at}：折叠后图标轨没了（折叠 = 无处可点）★`);
  if (r.collapsed.railLabel !== '折叠的右栏') {
    bad.push(`${at}：折叠态图标轨的 aria-label 是 ${r.collapsed.railLabel} ★`);
  }
  // 通知按钮的可访问名会带未读数（"通知（N 条未读）"）；门禁只核对入口存在，不锁未读数
  const railName = (label) => (typeof label === 'string' && label.startsWith('通知') ? '通知' : label);
  if (JSON.stringify(r.collapsed.railButtons.map(railName)) !== JSON.stringify(['展开右栏', '文件', '统计', '通知'])) {
    bad.push(`${at}：折叠态图标轨按钮是 ${JSON.stringify(r.collapsed.railButtons)}（都要有可访问名）★`);
  }
  if (r.collapsed.toggleExpanded !== 'false') {
    bad.push(`${at}：折叠后开关的 aria-expanded 是 ${r.collapsed.toggleExpanded} ★`);
  }
  if (r.expanded?.body !== true) bad.push(`${at}：点展开后右栏内容没回来 ★`);
  if (!(r.expanded?.panelW > r.expanded?.railW)) {
    bad.push(`${at}：展开后面板宽 ${r.expanded?.panelW}px，不比轨道宽 ★`);
  }
  if (r.expanded?.toggleExpanded !== 'true') {
    bad.push(`${at}：展开后开关的 aria-expanded 是 ${r.expanded?.toggleExpanded} ★`);
  }
  if (r.expanded?.tabs !== r.collapsed.tabs) {
    bad.push(`${at}：折来折去把标签数改了（${r.collapsed.tabs} → ${r.expanded?.tabs}）★`);
  }
}
/* 空编辑区占位：水印 + 快捷键（与注册表逐条对齐）+ 中央入口真的能点、真的执行 */
if (!emptyPane.present) bad.push('空编辑区：关光标签后没有出现占位（还是一片黑）★');
else {
  if (emptyPane.logo !== '🐷') bad.push(`空编辑区：水印是 ${emptyPane.logo} ★`);
  if (!(emptyPane.logoOpacity <= 0.15)) bad.push(`空编辑区：水印不淡（opacity ${emptyPane.logoOpacity}）★`);
  if (emptyPane.tabsWhileEmpty !== 0) bad.push(`空编辑区：占位出现时还有 ${emptyPane.tabsWhileEmpty} 个标签 ★`);
  if (emptyPane.rows < 5) bad.push(`空编辑区：只列了 ${emptyPane.rows} 条快捷键（太少，用户要的是"基础快捷键"）★`);
  if (emptyPane.mismatched.length) {
    bad.push(
      `空编辑区：快捷键/标题与命令注册表不一致 ${JSON.stringify(emptyPane.mismatched)}（写死了？）★`,
    );
  }
  if (emptyPane.entries < 3) bad.push(`空编辑区：中央入口只有 ${emptyPane.entries} 个 ★`);
  const dead = emptyPane.hits.filter((h) => !h.hittable);
  if (dead.length) {
    bad.push(`空编辑区：入口 ${JSON.stringify(dead.map((d) => d.cmd))} 点不到（被别的层挡住了？）★`);
  }
  if (!emptyAfterClick.paneGone || emptyAfterClick.tabs !== 1) {
    bad.push(
      `空编辑区：点「新建会话」没有建出标签（tabs=${emptyAfterClick.tabs}、占位消失=${emptyAfterClick.paneGone}` +
        `${emptyClickError ? `、点击异常：${emptyClickError}` : ''}）★`,
    );
  }
  if (!emptyBack) bad.push('空编辑区：再次关光标签后占位没回来 ★');
}
/* 「打开方式」：位置/显著性/菜单方向/送出参数/记忆 */
if (!openIn.present) bad.push('打开方式：会话头部右侧没有那枚分裂胶囊（用户指的就是这个位置）★');
else {
  if (openIn.label !== '访达') bad.push(`打开方式：默认主按钮是 ${openIn.label}（mock 列表第一个是"访达"）★`);
  if (openIn.kind !== 'directory') bad.push(`打开方式：会话头部那颗的 data-open-target 是 ${openIn.kind}，应为 directory ★`);
  if (openIn.size !== 'large') bad.push(`打开方式：会话头部那颗的 data-size 是 ${openIn.size}，应为 large（带应用名）★`);
  if (!openIn.hittable) bad.push('打开方式：主按钮中心点被别的层挡住，点不到 ★');
  if (!(openIn.height >= 24)) bad.push(`打开方式：胶囊只有 ${openIn.height}px 高（太隐形，用户要"显著一点"）★`);
  if (!(openIn.borderWidth > 0)) bad.push('打开方式：胶囊没有边框（跟置灰图标一样隐形）★');
  if (!(openIn.width >= 70)) bad.push(`打开方式：胶囊只有 ${openIn.width}px 宽（只有图标？用户要"显著一点"）★`);
  if (!openIn.beforeChevron) bad.push('打开方式：主按钮与箭头的顺序反了 ★');
  if (!openIn.linkExternalPlaceholderGone) bad.push('打开方式：占位按钮还在（没被真按钮替掉）★');
  if (!openIn.morePlaceholderStillThere) bad.push('打开方式：顺手把「更多」占位也删了？它仍是 M2 排期 ★');
}
if (!openInMenu.open) bad.push(`打开方式：箭头点不开菜单${openInMenuError ? `（${openInMenuError}）` : ''} ★`);
else {
  if (openInMenu.count !== 5) bad.push(`打开方式：菜单里 ${openInMenu.count} 项（mock 给了 5 个）★`);
  if (openInMenu.withImage < 1) bad.push('打开方式：一个真实应用图标都没渲染（全退化成通用方块了？）★');
  if (openInMenu.withGeneric < 1) bad.push('打开方式：图标缺失时没有退化成通用方块（会显示破图）★');
  if (openInMenu.belowAnchor !== true) bad.push('打开方式：菜单没有从胶囊下方弹出（会话头部在窗口顶部）★');
  if (openInMenu.insideViewport !== true) bad.push('打开方式：菜单超出可视区 ★');
}
if (!openInPick.clicked) {
  bad.push(`打开方式：菜单里点不到 GoLand${openInPickError ? `（${openInPickError}）` : ''} ★`);
} else {
  const last = (openInPick.calls ?? []).at(-1);
  if (!last) bad.push('打开方式：点了菜单却没送出启动请求 ★');
  else {
    if (last.id !== 'goland') bad.push(`打开方式：启动的是 ${last.id}（点的是 GoLand）★`);
    if (last.path !== openInCwd) bad.push(`打开方式：打开的目录是 ${last.path}，应为会话 cwd ${openInCwd} ★`);
  }
  if (openInPick.stored !== 'goland') bad.push(`打开方式：没记住选择（localStorage=${openInPick.stored}）★`);
  if (openInPick.app !== 'goland') bad.push(`打开方式：选完主按钮没换成 GoLand（还是 ${openInPick.app}）★`);
  if (!openInPick.menuClosed) bad.push('打开方式：选完菜单没关 ★');
}
if (!openInAfterReload.present) bad.push('打开方式：重载后按钮不见了（布局没恢复？）★');
else if (openInAfterReload.app !== 'goland') {
  bad.push(`打开方式：重载后忘掉了上次选择（变成 ${openInAfterReload.app}）★`);
}
if (openInAfterReload.splits > 1) bad.push(`打开方式：界面上出现了 ${openInAfterReload.splits} 个胶囊（会话头只有一个）★`);

/* 「打开方式」文件那一档 */
if (!openInFile.present) {
  bad.push('打开方式（文件）：预览头部没有那颗按钮（桌面能力为真时必须渲染）★');
} else {
  if (openInFile.kind !== 'file') bad.push(`打开方式（文件）：data-open-target 是 ${openInFile.kind}，应为 file ★`);
  if (openInFile.size !== 'compact') bad.push(`打开方式（文件）：data-size 是 ${openInFile.size}，应为 compact（预览头部只有图标）★`);
  if (!(openInFile.title ?? '').includes('Typora.app')) {
    bad.push(`打开方式（文件）：主按钮没指向系统默认应用（title=${openInFile.title}）★`);
  }
  if (!openInFile.hasIcon) bad.push('打开方式（文件）：默认应用的真图标没渲染出来 ★');
  if (!(openInFile.height >= 22 && openInFile.height <= 28)) bad.push(`打开方式（文件）：胶囊高 ${openInFile.height}px，与 38px 预览头部不搭 ★`);
  if (!(openInFile.borderWidth > 0)) bad.push('打开方式（文件）：胶囊没有边框 ★');
  if (!openInFile.hittable) bad.push('打开方式（文件）：主按钮中心点被别的层挡住 ★');
  if (!openInFile.lastInHead) bad.push('打开方式（文件）：它不在文档动作位的最后（DSH 在 wrap/reload 之后）★');
  if (openInFile.lang !== 'rust') bad.push(`预览：lib.rs 的语言条是 ${openInFile.lang}，应为 rust（本地语言表漏了这一门？）★`);
  if (openInFile.tokens < 2) bad.push(`预览：lib.rs 只有 ${openInFile.tokens} 种 token 类 —— .rs 静默降级成纯文本了 ★`);
}
if (openInFileError) bad.push(`打开方式（文件）：点击异常 ${openInFileError} ★`);
if (!afterPrimary) bad.push('打开方式（文件）：点主按钮没有送出任何请求 ★');
else {
  if (afterPrimary.action !== 'open') bad.push(`打开方式（文件）：主按钮送的是 action=${afterPrimary.action} ★`);
  if (afterPrimary.application !== '/Applications/Typora.app') {
    bad.push(`打开方式（文件）：主按钮没用系统默认应用（application=${afterPrimary.application}）★`);
  }
  if (afterPrimary.path !== '/Users/mock/proj/lib.rs') {
    bad.push(`打开方式（文件）：打开的是 ${afterPrimary.path}，应为预览的文件 /Users/mock/proj/lib.rs ★`);
  }
}
if (fileMenu.labels.length !== 3) bad.push(`打开方式（文件）：菜单 ${fileMenu.labels.length} 项，应为 2 个处理器 + 显示文件位置（${JSON.stringify(fileMenu.labels)}）★`);
if (!fileMenu.labels.some((l) => (l ?? '').includes('显示文件位置'))) bad.push('打开方式（文件）：菜单里没有「显示文件位置」★');
if (fileMenu.withImage < 1) bad.push('打开方式（文件）：处理器没有真图标 ★');
if (fileMenu.withGeneric < 1) bad.push('打开方式（文件）：图标缺失时没退化成通用方块 ★');
if (fileMenu.belowAnchor !== true) bad.push('打开方式（文件）：菜单没有从胶囊下方弹出 ★');
if (revealError) bad.push(`打开方式（文件）：点「显示文件位置」异常 ${revealError} ★`);
if (!afterReveal || afterReveal.action !== 'reveal') {
  bad.push(`打开方式（文件）：「显示文件位置」送出的 action=${afterReveal?.action}（应为 reveal）★`);
}
if (afterReveal && afterReveal.application !== null) {
  bad.push(`打开方式（文件）：reveal 不该带 application（送了 ${afterReveal.application}）★`);
}

/* Monaco 实例池：不许再有"已达上限"的墙，也不许每开一个标签就多留一个实例 */
if (monacoOpened.refused > 0) {
  bad.push(`Monaco：开了 8 个预览后出现 ${monacoOpened.refused} 处"实例已达上限"（旧硬上限那道墙又回来了？）★`);
}
if (monacoSwitchedBack.refused > 0) {
  bad.push('Monaco：切回旧标签后仍有"已达上限"提示（超限状态不可恢复）★');
}
if (!(monacoOpened.watermark >= 1)) {
  bad.push('Monaco：读不到实例池的水位（__piggyMonacoPool 没挂上？这条核对是空转）★');
} else if (monacoOpened.live > monacoOpened.watermark) {
  bad.push(`Monaco：开 8 个预览后活着 ${monacoOpened.live} 个实例，超过水位 ${monacoOpened.watermark}（没回收？）★`);
}
if (monacoOpened.live < 1) bad.push('Monaco：当前可见的预览反而没有实例（可见才创建过头了）★');
if (!monacoOpened.lastMounted) bad.push('Monaco：最后打开的那个预览没挂上编辑器 ★');
if (monacoOpened.lastLang !== 'rust') bad.push(`Monaco：最后那个预览的语言条是 ${monacoOpened.lastLang}，应为 rust ★`);
if (!monacoSwitchedBack.mounted) {
  bad.push('Monaco：切回被回收的标签后编辑器没重建（预览变空白了）★');
} else {
  if (monacoSwitchedBack.tokens < 2) {
    bad.push(`Monaco：切回来只有 ${monacoSwitchedBack.tokens} 种 token 类（重建后没高亮）★`);
  }
  if (!monacoSwitchedBack.firstLine.includes('mock')) {
    bad.push(`Monaco：切回来内容不对（首行 "${monacoSwitchedBack.firstLine}"）★`);
  }
}
if (monacoBefore.heapMB !== null && monacoOpened.heapMB !== null) {
  const grew = monacoOpened.heapMB - monacoBefore.heapMB;
  // 8 个实例全留着的话 ~8-12MB；这里只该多出"可见 + 水位内"的那几个
  if (grew > 40) bad.push(`Monaco：开 8 个预览多占了 ${grew}MB 堆（回收没生效？）★`);
}


/* 提供商配置页：列表 / 来源 / 检测 / 获取模型 / 保存 / 添加 */
if (providers.list.nav.join(',') !== '模型,插件,通用设置,高级') {
  bad.push(`配置页：左导航是 ${JSON.stringify(providers.list.nav)}，应为 模型/插件/通用设置/高级（DSH 版式）★`);
}
if (providers.list.rows.length < 2) {
  bad.push(`配置页：列表只有 ${JSON.stringify(providers.list.rows)} —— 没接上 provider_overview？★`);
}
if (providers.list.dotsOn < 2) bad.push(`配置页：${providers.list.rows.length} 个提供商里只有 ${providers.list.dotsOn} 个亮着"已配置"点 ★`);
if (!(providers.list.meta ?? '').includes('models.json')) {
  bad.push(`配置页：列表没说密钥来源（meta="${providers.list.meta}"）★`);
}
if (!providers.list.tags.includes('自定义') || !providers.list.tags.includes('默认')) {
  bad.push(`配置页：自定义/默认标记没渲染（tags=${JSON.stringify(providers.list.tags)}）★`);
}
if (!providers.list.addButton) bad.push('配置页：没有「+ 添加模型提供商」入口 ★');

if (!providers.edit.present) bad.push('配置页：点「编辑」没有出现编辑卡片 ★');
else {
  if (!(providers.edit.keyPlaceholder ?? '').includes('已配置')) {
    bad.push(`配置页：已配置的提供商密钥框占位是 "${providers.edit.keyPlaceholder}"（应提示已配置）★`);
  }
  if (!(providers.edit.keyMeta ?? '').includes('models.json')) {
    bad.push(`配置页：编辑卡片没写"当前生效的密钥来自哪"（"${providers.edit.keyMeta}"）★`);
  }
  if (!providers.edit.customizedCollapsed) {
    bad.push('配置页：自定义设置默认没折叠（DSH 是折叠的，密钥才是主字段）★');
  }
}
/* 会话标题 + 右键菜单（第 14 段） */
{
  const st = sessionTitle ?? {};
  if (!st.rowCount) bad.push('会话标题：侧栏一行会话都没有，这条核对失去意义 ★');
  if (!st.hasIcon) bad.push('会话标题：会话行上没有「生成标题」图标（第三个入口缺了）★');
  if (!/标题/.test(st.iconLabel ?? '')) {
    bad.push(`会话标题：图标的可访问名是 "${st.iconLabel}"，应当说明它做什么 ★`);
  }
  const mp = menuProbe ?? {};
  if (!mp.present) bad.push('会话标题：在会话行上真右键没有唤出菜单 ★');
  else {
    if (mp.role !== 'menu') bad.push(`会话标题：菜单的 role 是 ${mp.role}，应为 menu ★`);
    if (!mp.insideViewport) bad.push(`会话标题：菜单超出了视口（${JSON.stringify(mp.rect)}）★`);
    if (mp.anyWrapped) bad.push('会话标题：有菜单项被折成两行（中文文案竖排/折行）★');
    if (!mp.focused) bad.push('会话标题：菜单打开后没有拿到焦点（键盘用不了）★');
    if (!(mp.items ?? []).some((i) => String(i).includes('生成标题'))) {
      bad.push(`会话标题：菜单里没有「生成标题」（只有 ${JSON.stringify(mp.items)}）★`);
    }
    if (!(mp.items ?? []).some((i) => String(i).includes('重命名'))) {
      bad.push('会话标题：菜单里没有「重命名」——右键菜单应当是会话操作的完整入口 ★');
    }
  }
  const cp = cornerProbe ?? {};
  if (!cp.ok) bad.push(`会话标题：右下角右键这一路没跑通（${cp.why ?? '菜单没开'}）★`);
  else {
    if (!cp.insideViewport) bad.push('会话标题：在窗口右下角右键时菜单被视口切掉了（没有贴边内收）★');
    if (!cp.flipped) bad.push('会话标题：右下角右键时菜单没有往左上翻 ★');
    if (!cp.closedByEscape) bad.push('会话标题：Escape 关不掉菜单 ★');
  }
  const tr = titleRun ?? {};
  if (!tr.clicked) bad.push('会话标题：菜单里点不到「生成标题」★');
  else {
    if (!(tr.ops ?? []).includes('session_title_generate')) {
      bad.push(`会话标题：点生成没有发出 session_title_generate（发了 ${JSON.stringify(tr.ops)}）★`);
    }
    if (!tr.changed) {
      bad.push(`会话标题：生成完侧栏那一行还是「${tr.titleAfter}」——没有重新拉列表或没写回名字 ★`);
    }
    if (!tr.menuClosed) bad.push('会话标题：点了菜单项之后菜单还开着 ★');
  }

  // 18：双击只许有一个面板
  const dc = dblClickOpen ?? {};
  if (dc.error) bad.push(`连点两次：${dc.error} ★`);
  else if ((dc.adds ?? []).length === 0) {
    bad.push('连点两次：双击之后一次 addPanel 都没有（这一段是空转）★');
  } else {
    if (dc.dupAdds > 0) {
      bad.push(`连点两次：同一个面板 id 被加了 ${dc.dupAdds + 1} 次（${JSON.stringify(dc.adds)}）★`);
    }
    if ((dc.errors ?? []).length) {
      bad.push(`连点两次：addPanel 抛了 ${JSON.stringify(dc.errors.slice(0, 1))} —— 用户报的就是这条 ★`);
    }
    if ((dc.toasts ?? []).length) {
      bad.push(`连点两次：界面上冒出了报错提示 ${JSON.stringify(dc.toasts.slice(0, 1))} ★`);
    }
    if ((dc.transcripts ?? 0) > 1) {
      bad.push(`连点两次：同一个会话装了 ${dc.transcripts} 份转录（loadTail 洗了两遍）★`);
    }
    /* 前端那一半的延迟也记一笔（真 pi 那半见 `pnpm --filter @piggy/desktop pi:cost`）：
       mock 里 tab_create 固定 250ms，所以这里超出 250+250 就说明打开路径上又多了一次
       "等一个慢东西"（历史上正是 `get_entries(None)` 那类）。不按 60fps 判——CI 机器会抖。 */
    if (dc.firstRowMs === null || dc.firstRowMs === undefined) {
      bad.push('打开耗时：点了会话行之后 6 秒内没有画出任何一行转录 ★');
    } else if (dc.firstRowMs > 600) {
      bad.push(`打开耗时：点击 → 首行 ${dc.firstRowMs}ms（mock 的 250ms + UI 应 <600ms）★`);
    }
  }

  // 14b：改名要**三处一致**（侧栏 / 上方标题 / 标签页标题）
  const ts = titleSync ?? {};
  if (ts.error) bad.push(`会话标题：${ts.error} ★`);
  else if (!ts.before?.headExists) {
    bad.push('会话标题：打开会话之后没有会话头部，这一条核对失去意义');
  } else {
    if (!ts.rowChanged) bad.push(`会话标题：行上图标点完侧栏那一行还是「${ts.after?.row}」★`);
    if (!ts.headChanged) {
      bad.push(`会话标题：改名之后**上方的标题**还是「${ts.after?.head}」（用户报的就是这条）★`);
    }
    if (!ts.tabChanged) bad.push(`会话标题：改名之后标签页标题还是「${ts.after?.tab}」★`);
    if (!ts.agree) {
      bad.push(
        `会话标题：三处标题不一致（侧栏「${ts.after?.row}」/ 上方「${ts.after?.head}」/ 标签页「${ts.after?.tab}」）★`,
      );
    }
  }
}

/* 会话预览滚动条（docs/04 §2.6）：真布局下的刻度、跟随、预览与居中 */
{
  const st = turnRail?.steps ?? {};
  const right = st.right ?? {};
  if (!right.hasRail) {
    bad.push('预览滚动条：打开会话后没有画出刻度梯（开关默认是右侧）★');
  } else {
    if (right.side !== 'right') bad.push(`预览滚动条：默认应当在右侧，实际 data-rail-side=${right.side} ★`);
    if ((right.markCount ?? 0) < 2) {
      bad.push(`预览滚动条：只有 ${right.markCount} 条刻度（mock 会话有 8 轮）★`);
    }
    // 刻度本体的几何：20×2 的小线（DSH 的取值）
    const rest = right.tickRest ?? {};
    if (rest.w !== '20px' || rest.h !== '2px') {
      bad.push(`预览滚动条：刻度是 ${rest.w}×${rest.h}，应为 20px×2px ★`);
    }
    // 静息被 scaleX(0.6) 压短、当前那条是满宽 —— 用户说的"亮色的条子代表当前位置"
    if (!String(rest.transform ?? '').includes('0.6')) {
      bad.push(`预览滚动条：静息刻度没有压到 scaleX(0.6)（transform=${rest.transform}）★`);
    }
    const act = right.tickActive ?? {};
    if (!String(act.transform ?? '').includes('matrix(1, 0, 0, 1') && !String(act.transform ?? '').includes('1, 0, 0, 1')) {
      bad.push(`预览滚动条：当前刻度的 transform 不是满宽（${act.transform}）★`);
    }
    if (act.background === rest.background) {
      bad.push(`预览滚动条：当前刻度与静息刻度同色（${act.background}）——"亮的那条"看不出来 ★`);
    }
    if ((right.activeCount ?? 0) !== 1) {
      bad.push(`预览滚动条：当前刻度应当**恰好一条**，实际 ${right.activeCount} 条 ★`);
    }
    // 刻度梯落在两侧留白里：不能压到正文列
    if (right.railBox && right.colBox) {
      const railRight = right.railBox.x + right.railBox.w;
      const colRight = right.colBox.x + right.colBox.w;
      if (railRight > right.transcriptBox.x + right.transcriptBox.w) {
        bad.push('预览滚动条：超出转录容器右缘 ★');
      }
      if (right.railBox.x < colRight && railRight > right.colBox.x) {
        bad.push(`预览滚动条：与正文列重叠（rail ${JSON.stringify(right.railBox)} vs col ${JSON.stringify(right.colBox)}）★`);
      }
    }
    // **主体仍然居中**：正文列中心 ≈ 转录容器中心
    if (right.colBox && right.transcriptBox) {
      const drift = Math.abs(right.colBox.cx - right.transcriptBox.cx);
      if (drift > 12) {
        bad.push(`预览滚动条：打开后正文列偏了 ${drift}px（应仍居中于转录容器）★`);
      }
    }
    if (right.railBox && right.transcriptBox) {
      const railCy = right.railBox.cy;
      if (Math.abs(railCy - right.transcriptBox.cy) > 4) {
        bad.push(`预览滚动条：刻度梯没有竖直居中于可视带（rail cy=${railCy}, transcript cy=${right.transcriptBox.cy}）★`);
      }
    }
  }

  const hv = st.hover ?? {};
  if (!hv.ok) bad.push(`预览滚动条：悬停探针没跑起来（${hv.why ?? '?'}）★`);
  else {
    if (!hv.box) bad.push('预览滚动条：悬停没有弹出预览框 ★');
    else {
      if (!hv.insideViewport) {
        bad.push(`预览滚动条：预览框被视口切掉（${JSON.stringify(hv.box)}）★`);
      }
      if (!hv.prompt) bad.push('预览滚动条：预览框没有标题（应当是用户那条消息）★');
      if (!/第 \d+ 轮/.test(hv.prompt)) {
        bad.push(`预览滚动条：预览框标题不是用户消息（"${hv.prompt}"）★`);
      }
      if (!hv.response) bad.push('预览滚动条：预览框没有回答摘要 ★');
      if (hv.response && !hv.response.includes('回答')) {
        bad.push(`预览滚动条：预览框正文不是回答摘要（"${hv.response}"）★`);
      }
      // 排版必须照 DSH 的 font 令牌（只写 font-size 会漏行高 —— 见下一条的由来）
      if (hv.promptLineHeight !== '20px' || hv.promptWeight !== '500') {
        bad.push(`预览滚动条：标题排版不是 DSH 的 500 13px/20px（实际 ${hv.promptWeight} ${hv.promptLineHeight}）★`);
      }
      if (hv.responseLineHeight !== '18px') {
        bad.push(`预览滚动条：正文行高不是 DSH 的 18px（实际 ${hv.responseLineHeight}）★`);
      }
      // 正文恰好 3 行，且**是 clamp 裁的**（不是被父容器的 max-height 硬切）
      if (hv.responseLines !== 3) {
        bad.push(`预览滚动条：预览正文占 ${hv.responseLines} 行，应为 3 行 ★`);
      }
      if (!hv.responseClamped) {
        bad.push('预览滚动条：正文没有超出 3 行，这条核对失去意义（mock 的样本该更长）★');
      }
      // 这一条是用户报的"overflow hidden 硬切"的回归守卫：
      // 内容高度（1×20 + 4 + 3×18 + 上下 padding 20 = 98）必须 ≤ 容器的 100。
      if (hv.boxClipsContent) {
        bad.push(
          `预览滚动条：预览框内容 ${hv.boxContentH}px 超过容器高度——第 3 行连同省略号被切掉了（行高/内边距改过？）★`,
        );
      }
    }
  }

  const hr = st.hoverReal ?? {};
  if (!hr.present) {
    bad.push('预览滚动条：真鼠标移到刻度上没出预览框 ★');
  } else if (!hr.prompt) {
    bad.push('预览滚动条：真鼠标悬停的预览框没有标题 ★');
  }
  if ((st.leaveReal ?? {}).present) {
    bad.push('预览滚动条：**鼠标离开刻度梯后预览框还在**（用户报的那个 bug）★');
  }

  const sc = st.scrolled ?? {};
  if (sc.before === null || sc.before === undefined) {
    bad.push('预览滚动条：滚动前没有任何刻度被标为当前 ★');
  } else if (sc.before === sc.after) {
    bad.push(`预览滚动条：滚了 ${sc.scrollTop}px 但当前刻度没变（一直是第 ${sc.before} 轮）——没有跟随滚动 ★`);
  }

  const jp = st.jumped ?? {};
  if (!(jp.after < jp.before)) {
    bad.push(`预览滚动条：点了第一条刻度但转录没往上跳（${jp.before} → ${jp.after}）★`);
  }

  const left = st.left ?? {};
  if (left.side !== 'left') {
    bad.push(`预览滚动条：切到左侧后 data-rail-side=${left.side} ★`);
  } else if (!left.railLeftOfTranscript) {
    bad.push('预览滚动条：切到左侧后刻度梯仍在右半边 ★');
  }
  if (left.colCx !== null && left.trCx !== null && Math.abs(left.colCx - left.trCx) > 12) {
    bad.push(`预览滚动条：左侧档下正文列偏了 ${Math.abs(left.colCx - left.trCx)}px ★`);
  }
  if (st.restored?.side !== 'right') {
    bad.push(`预览滚动条：收摊时没切回右侧（${st.restored?.side}）★`);
  }
}

/* 关于与许可对话框（docs/03 §2.17）：§5(d) 的界面义务 */
{
  const a = aboutProbe ?? {};
  if (!a.ok) {
    bad.push(`关于与许可：${a.why ?? '探针没跑起来'} ★`);
  } else {
    if (a.tag !== 'button') {
      bad.push(`关于与许可：侧栏版本号是 <${a.tag}>，点不动（鼠标用户没有入口）★`);
    }
    if (!a.copyright.includes('Copyright (C) 2026 wxk6b1203')) {
      bad.push(`关于与许可：版权行不对（"${a.copyright}"）★`);
    }
    if (!a.warranty.includes('没有任何担保')) {
      bad.push(`关于与许可：无担保声明没显示（GPL §0 要求的三件事之一）★`);
    }
    if (!a.hasLicenseLink) {
      bad.push('关于与许可：没有指向 gnu.org 的许可入口 ★');
    }
    if (!a.textChars) {
      bad.push('关于与许可：界面上没有 GPL 全文 ★');
    }
    if (!a.bodyScrollable) {
      bad.push(`关于与许可：正文不可滚动（全文高 ${a.textHeight}，内容 ${a.textChars} 字）——真机 674 行会撑爆对话框 ★`);
    }
    if (!a.modalInsideViewport) {
      bad.push(`关于与许可：对话框超出视口（${JSON.stringify(a.modalRect)} / ${JSON.stringify(a.viewport)}）★`);
    }
    if ((a.thirdPartyRows ?? 0) < 5) {
      bad.push(`关于与许可：第三方组件只列了 ${a.thirdPartyRows} 条 ★`);
    }
    if (!(a.thirdPartyText ?? '').includes('MIT')) {
      bad.push('关于与许可：第三方表里没有许可名 ★');
    }
    if (a.bodyHasUndefined) {
      bad.push('关于与许可：界面上出现了 undefined / NaN（形状漂移）★');
    }
    if (!a.closedByEscape) bad.push('关于与许可：Escape 关不掉对话框 ★');
  }
}

/* 通用设置里的「标题模型 / 思考强度」下拉（docs/04 §2.2、docs/03 §2.16） */
{
  const ts = titleSettings ?? {};
  if (!ts.hasModelSel) bad.push('标题设置：没有「标题模型」下拉（应当从 pi 的模型列表里选）★');
  if (!ts.hasThinkingSel) bad.push('标题设置：没有「思考强度」下拉 ★');
  if (ts.manualFallback) {
    bad.push('标题设置：模型列表已经拿到了，却还在显示手动输入框（下拉没渲染出来？）★');
  }
  if (!ts.openedModel) bad.push('标题设置：模型下拉点不开 ★');
  else {
    if (!ts.modelInsideViewport) {
      bad.push(`标题设置：模型下拉被视口切掉了（${JSON.stringify(ts.modelBox)}）★`);
    }
    const labels = (ts.modelOptions ?? []).map((o) => o.label).join('|');
    if (!labels.includes('glm-5.3-flash')) {
      bad.push(`标题设置：模型下拉里没有 mock 的模型（只有 ${labels}）★`);
    }
    if ((ts.groups ?? []).length < 2) {
      bad.push(`标题设置：模型没有按 provider 分组（分组只有 ${JSON.stringify(ts.groups)}）★`);
    }
    if ((ts.modelOptions ?? []).some((o) => o.h > 40)) {
      bad.push(`标题设置：模型选项被折成两行（高度 ${JSON.stringify(ts.modelOptions)}）★`);
    }
    if (!(labels ?? '').includes('不支持思考')) {
      bad.push('标题设置：不支持推理的模型没有当场标出来（要等选完思考档才发现）★');
    }
  }
  if (!ts.pickedModel) bad.push('标题设置：点不中模型选项 ★');
  else if ((ts.afterModel ?? {}).model !== 'mock-glm/glm-5.3-flash') {
    // 只断言"发了命令"是不够的：这里读的是 mock 保存后的状态，
    // 与真机 perf_config_save 的读-改-写语义一致
    bad.push(`标题设置：选了模型但没存下来（mockTitleCfg.model = ${JSON.stringify(ts.afterModel?.model)}）★`);
  }
  if (!ts.pickedPlain) bad.push('标题设置：点不中"不支持思考"的那个模型 ★');
  else if (!ts.thinkingDisabled) {
    // pi 会把不支持的档位**静默降级**成 off：界面不禁用就等于骗人（规矩：不许静默失效）
    bad.push('标题设置：选了不支持推理的模型，思考强度却还能点 ★');
  } else if (!(ts.reasonText ?? '').includes('没有声明推理能力')) {
    bad.push(`标题设置：思考档禁用了但没说原因（"${ts.reasonText}"）★`);
  }
  if (!ts.openedThinking) bad.push('标题设置：思考强度下拉点不开 ★');
  else if ((ts.thinkingOptions ?? []).length !== 7) {
    bad.push(`标题设置：思考档位不是 7 个（是 ${JSON.stringify((ts.thinkingOptions ?? []).map((o) => o.label))}）★`);
  }
  if (!ts.pickedThinking) bad.push('标题设置：点不中思考档位 ★');
  else if ((ts.afterThinking ?? {}).thinking !== 'xhigh') {
    bad.push(`标题设置：选了「极高」但没存下来（mockTitleCfg.thinking = ${JSON.stringify(ts.afterThinking?.thinking)}）★`);
  }
  if ((ts.base ?? {}).thinking) {
    bad.push(`标题设置：核对开始时配置里就有思考档（${ts.base.thinking}），这条核对失去意义 ★`);
  }
}

/* 「标题模型」那一行的宽度与换行（docs/04 §2.4） */
{
  const L = titleRowLayout ?? {};
  const at = (w) => L[w] ?? {};
  // ① 正常窗口（门禁默认 1280）：必须在一行里，且不许横向溢出
  const wide = at(1280);
  if (!wide.items?.model || !wide.items?.thinking) {
    bad.push('标题设置：量不到模型/思考两个下拉（选择器变了？）★');
  } else {
    if (wide.lines !== 1) {
      bad.push(`标题设置：1280 宽窗口下这一行占 ${wide.lines} 行（应当一行放下）★`);
    }
    if ((wide.items.model?.w ?? 0) > 280 || (wide.items.thinking?.w ?? 0) > 160) {
      bad.push(
        `标题设置：两个下拉又变宽了（模型 ${wide.items.model?.w} / 思考 ${wide.items.thinking?.w}，上限 280/160）★`,
      );
    }
    if (wide.rowOverflow > 0 || wide.docOverflow > 0) {
      bad.push(`标题设置：1280 下横向溢出（行 ${wide.rowOverflow} / 文档 ${wide.docOverflow}）★`);
    }
  }
  // ② 1180 = 用户报这个问题时的窗口宽度：这里必须是**一行**
  const user = at(1180);
  if (user.lines !== 1) {
    bad.push(
      `标题设置：1180 宽窗口（用户当时的窗口）下这一行占 ${user.lines} 行——第二个下拉被挤下去了 ★`,
    );
  }
  const maxRight = Math.max(
    user.items?.model?.right ?? 0,
    user.items?.thinking?.right ?? 0,
    user.items?.btn?.right ?? 0,
  );
  if (maxRight > (user.editorRight ?? 0)) {
    bad.push(`标题设置：1180 下控件越过了内容区右缘（${maxRight} > ${user.editorRight}）★`);
  }
  // 会话目录：「当前生效」必须写着**绝对**路径（Windows 上曾经退化成相对路径）
  const dir = wide.sessionDir ?? {};
  if (!dir.text.includes('当前生效')) {
    bad.push('会话目录：设置页没显示「当前生效」的那条路径（Windows 事故就是靠它暴露的）★');
  } else if (!dir.absolute) {
    bad.push(`会话目录：「当前生效」不是绝对路径：${dir.text} ★`);
  }

  // ③ 窄窗口（900）：允许换行，但**不许溢出、不许压扁**
  const narrow = at(900);
  if (narrow.rowOverflow > 0 || narrow.docOverflow > 0) {
    bad.push(`标题设置：900 宽窗口下横向溢出（行 ${narrow.rowOverflow} / 文档 ${narrow.docOverflow}）★`);
  }
  if ((narrow.items?.thinking?.w ?? 0) < 100 || (narrow.items?.model?.w ?? 0) < 100) {
    bad.push(
      `标题设置：900 下下拉被压得太窄（模型 ${narrow.items?.model?.w} / 思考 ${narrow.items?.thinking?.w}）★`,
    );
  }
  if ((narrow.items?.btn?.h ?? 0) > 40) {
    bad.push(`标题设置：900 下「手动输入」按钮被挤成多行（高 ${narrow.items?.btn?.h}）★`);
  }
}

/* 插件页（第 13 段）：四种来源、状态归属、启停真的落到 pi 的文件上、安装真的起任务 */
{
  const p = plugins ?? {};
  const labels = p.navLabels ?? [];
  if (labels.join(',') !== '模型,插件,通用设置,高级') {
    bad.push(`插件页：左导航是 ${JSON.stringify(labels)}，应含「插件」★`);
  }
  const groupIds = (p.groups ?? []).map((g) => g.id).join(',');
  if (groupIds !== 'project,global,builtin') {
    bad.push(`插件页：分组是 ${JSON.stringify(p.groups)}，应为 本项目/全局/pi 内置（按 pi 的加载优先级排）★`);
  }
  const rows = p.rows ?? [];
  if (rows.length < 5) bad.push(`插件页：只渲染了 ${rows.length} 行（mock 有 5 条，跨四种来源）★`);
  const kinds = new Set(rows.map((r) => r.kind));
  for (const k of ['插件包', '发现目录', 'pi 内置']) {
    if (!kinds.has(k)) bad.push(`插件页：没有「${k}」类型的行（类型徽标没按来源渲染）★`);
  }
  if (!rows.some((r) => !r.enabled)) bad.push('插件页：没有"已停用"的行，停用态没渲染 ★');
  if (!rows.some((r) => r.missing)) bad.push('插件页：没有"找不到文件"的行（声明了但没装的必须显示出来）★');
  // 几何：行不能塌（按钮/开关竖排时行高会异常；这是用户实测过的坑）
  const tall = rows.filter((r) => r.h > 120);
  if (tall.length) bad.push(`插件页：有 ${tall.length} 行高 ${tall.map((r) => r.h).join('/')}px，行内元素塌成竖排了 ★`);
  if (p.switchRowAligned === false) bad.push('插件页：开关与行内容没有垂直居中（版式塌了）★');
  if (p.switchBox && !(p.switchBox.w >= 20 && p.switchBox.w <= 44 && p.switchBox.h >= 12 && p.switchBox.h <= 24)) {
    bad.push(`插件页：开关尺寸是 ${p.switchBox.w}×${p.switchBox.h}，不像一个正常的 Switch（塌了？）★`);
  }
  if (typeof p.rowCenters === 'number' && p.rowCenters > 6) {
    bad.push(`插件页：同一行里控件的垂直中心相差 ${p.rowCenters}px —— 行内元素折行了 ★`);
  }
  if (typeof p.dialogMs === 'number' && p.dialogMs > 1500) {
    bad.push(`插件页：点「添加插件」到弹窗出现用了 ${p.dialogMs}ms（超过 1.5s，用户会以为没反应）★`);
  }
  // 状态归属：规矩 30 —— 必须说得出是哪一层哪条规则
  if (!p.detailDl) bad.push('插件页：点名字没有展开详情 ★');
  if (!/规则|autoload|默认加载|内置/.test(p.enabledBy ?? '')) {
    bad.push(`插件页：展开后没说清"状态是谁定的"（"${p.enabledBy}"）★`);
  }
  // 启停：必须真的发出命令，并且写完重拉后状态翻转
  if ((p.sent ?? []).length === 0) bad.push('插件页：点开关没有发出 plugin_set_enabled ★');
  else {
    const a = p.sent.at(-1).args;
    if (a.enabled !== true) bad.push(`插件页：把停用的打开时送出的 enabled=${String(a.enabled)} ★`);
    if (!String(a.key ?? '').includes('quiet.ts')) bad.push(`插件页：送出的 key 不对（${String(a.key)}）★`);
  }
  if (p.afterToggle !== '1') {
    bad.push(`插件页：点开关后那一行仍是 data-plugin-enabled=${String(p.afterToggle)}（没重拉或没生效）★`);
  }
  /* pi 内置扩展（2026-10-09 改口径）：开关**必须可点**且点了真的写规则。
     以前的断言是反的（"必须禁用"），依据是 0.87 时代的"内置不可停用"—— 已过期。 */
  if (p.builtinSwitch === null) {
    bad.push('插件页：pi 内置那行没有渲染开关（pi 1.1.0 起它是可以停用的）★');
  } else if (p.builtinSwitch === true) {
    bad.push('插件页：pi 内置那行的开关是禁用的（pi 1.1.0 起可以停用）★');
  } else if (!p.builtinToggle) {
    bad.push('插件页：点了内置扩展的开关却没有发出 plugin_set_enabled ★');
  } else if (!String(p.builtinToggle.key).startsWith('builtin:builtin:')) {
    bad.push(`插件页：内置扩展的开关回传的 key 不对（${String(p.builtinToggle.key)}）★`);
  }
  // 安装流程
  if (!(p.dialogMs >= 0)) bad.push('插件页：点「添加插件」没打开对话框 ★');
  if (!/裸名字|npm:/.test(p.bareProblem ?? '')) {
    bad.push(`插件页：裸包名没有被拦下并提示 npm: 写法（"${p.bareProblem}"）★`);
  }
  if (p.installDisabledWhenBad !== true) {
    bad.push('插件页：来源非法时「安装」按钮仍可点 ★');
  }
  if (p.filled !== 'npm:pi-guardrails') bad.push(`插件页：「填入示例」没把示例填进输入框（"${p.filled}"）★`);
  if (!/npm/.test(p.recognized ?? '')) bad.push(`插件页：合法来源没显示"识别为什么"（"${p.recognized}"）★`);
  if (p.installEnabled !== true) bad.push('插件页：合法的来源没能让「安装」按钮可点 ★');
  if ((p.installOps ?? []).length === 0) bad.push('插件页：点安装没有发出 plugin_run ★');
  else {
    const a = p.installOps.at(-1);
    if (a.action !== 'install') bad.push(`插件页：plugin_run 的 action=${String(a.action)} ★`);
    if (a.source !== 'npm:pi-guardrails') bad.push(`插件页：plugin_run 的 source=${String(a.source)} ★`);
    if (a.scope !== 'global') bad.push(`插件页：plugin_run 的 scope=${String(a.scope)} ★`);
  }
  if (!p.jobPresent) bad.push('插件页：安装后没有出现任务面板（长任务的输出必须看得见）★');
  else if (!p.jobHasOutput) bad.push(`插件页：任务面板没有显示命令输出（"${p.jobText}"）★`);
}

const probeCall = providers.probe.ops.at(-1) ?? null;
if (!probeCall || probeCall.name !== 'provider_discover') {
  bad.push(`配置页：「检测」没有发出 provider_discover（发的是 ${probeCall?.name ?? '什么都没有'}）★`);
} else {
  const a = probeCall.args;
  if (a.provider !== 'cc-switch-deep-seek') bad.push(`配置页：检测的是 ${String(a.provider)} ★`);
  if (a.baseUrl !== 'https://api.deepseek.com/v1') bad.push(`配置页：检测没带 API 地址（${String(a.baseUrl)}）★`);
  if (a.api !== 'openai-completions') bad.push(`配置页：检测没带 API 协议（${String(a.api)}）★`);
  if (a.apiKey !== null) bad.push('配置页：没重新输密钥却把密钥送出去了（应该用已存的那把）★');
}
if (!(providers.probe.ok ?? '').includes('个模型')) {
  bad.push(`配置页：检测成功但界面没说测到了什么（${providers.probe.ok ?? providers.probe.error}）★`);
}
if (providers.fetch.dialogRows.length < 2) {
  bad.push(`配置页：获取可用模型只拿到 ${JSON.stringify(providers.fetch.dialogRows)} ★`);
}
if (!providers.fetch.alreadyDisabled) bad.push('配置页：已在表里的模型没有禁用勾选（会重复添加）★');
if (!providers.fetch.adoptedVisible) {
  bad.push(`配置页：勾选后"添加所选"没进模型表（表里是 ${JSON.stringify(providers.fetch.modelRowIds)}）★`);
}
if (!(providers.save.meta ?? '').includes('sk-mock')) {
  bad.push(`配置页：保存后列表没刷新（meta="${providers.save.meta}"）★`);
}
if (!(providers.save.savedNotice ?? '').includes('已保存')) {
  bad.push('配置页：保存后没有"已保存 XX"的回执 ★');
}
const saved = providers.opsAfterSave ?? [];
const saveIdx = saved.findIndex((o) => o.name === 'provider_save');
const keyIdx = saved.findIndex((o) => o.name === 'provider_set_key');
if (saveIdx < 0) bad.push('配置页：点保存没有发出 provider_save ★');
if (keyIdx < 0) bad.push('配置页：输入了新密钥却没有 provider_set_key ★');
if (saveIdx >= 0 && keyIdx >= 0 && saveIdx > keyIdx) {
  bad.push('配置页：先写密钥再写配置（配置写失败会留下"密钥已换、地址没换"的半张卡）★');
}
const setKeyOp = keyIdx >= 0 ? saved[keyIdx] : null;
if (setKeyOp) {
  if (setKeyOp.args.provider !== 'cc-switch-deep-seek') bad.push(`配置页：密钥写给 ${String(setKeyOp.args.provider)} ★`);
  if (setKeyOp.args.store !== 'models') {
    bad.push(`配置页：密钥存储位置没跟随现状（这一行的密钥本来在 models.json，却写到了 ${String(setKeyOp.args.store)}）★`);
  }
}
const saveOp = saveIdx >= 0 ? saved[saveIdx] : null;
const patch = (saveOp?.args.patch ?? {}) ;
if (saveOp && !('name' in patch && 'baseUrl' in patch && 'api' in patch && 'models' in patch)) {
  bad.push(`配置页：保存的载荷字段不全（${JSON.stringify(Object.keys(patch))}）★`);
}
if (providers.add.options.length > 0 && !providers.add.options.join('|').includes('deepseek')) {
  bad.push(`配置页：目录下拉里没有可添加的提供商（${JSON.stringify(providers.add.options)}）★`);
}
if (!providers.add.editorPresent) bad.push('配置页：从目录选了一个提供商却没出现编辑卡片 ★');
else if (!(providers.add.baseUrl ?? '').startsWith('https://api.deepseek.com')) {
  bad.push(`配置页：从目录添加时地址没预填目录默认值（"${providers.add.baseUrl}"）★`);
}
if (!(providers.add.rowsAfterSave ?? []).includes('deepseek')) {
  bad.push(`配置页：从目录添加并保存后，列表里没有它（${JSON.stringify(providers.add.rowsAfterSave)}）★`);
}


/* 配置页几何 + Monaco 外部值同步（用户实测反馈的两个坑） */
if (!settingsEdge.probe) bad.push('配置页：编辑卡片里找不到「检测」按钮（这条核对是空转）★');
else {
  const p = settingsEdge.probe;
  if (p.whiteSpace !== 'nowrap') bad.push(`配置页：「检测」按钮的 white-space 是 ${p.whiteSpace}，中文会被折成竖排单字 ★`);
  if (!p.fitsOneLine) bad.push(`配置页：「检测」按钮文字没在一行里放下（${p.w}×${p.h}，scrollHeight≠clientHeight）★`);
  if (!(p.h <= 36)) bad.push(`配置页：「检测」按钮高 ${p.h}px（单行应该 ~27px，44px 就是竖排两行了）★`);
  if (!(p.w >= 44)) bad.push(`配置页：「检测」按钮只有 ${p.w}px 宽（两个字 + 内边距应该 ≥44）★`);
}
const firstModels = settingsEdge.first.models;
const secondModels = settingsEdge.second.models;
if (firstModels.lines < 2 || firstModels.text.trim() === '{}') {
  bad.push(`配置页：第一次进「高级」时 models.json 编辑器是空的（${firstModels.lines} 行）★`);
}
if (secondModels.text !== firstModels.text) {
  bad.push(
    `配置页：切走再回「高级」，JSON 内容变了（第一次 ${firstModels.lines} 行 → 第二次 ${secondModels.lines} 行）` +
      '—— Monaco 的 value 只在创建时取一次，异步值到晚了就永远停在初始值 ★',
  );
}
if (settingsEdge.first.settings.lines < 2 || settingsEdge.second.settings.lines < 2) {
  bad.push('配置页：settings.json 编辑器也是空的（同一个原因）★');
}
for (const [i, d] of [...settingsEdge.first.saveDisabled, ...settingsEdge.second.saveDisabled].entries()) {
  if (d !== true) {
    bad.push(`配置页：第 ${i + 1} 次读到的保存按钮不是 disabled —— 编程式写入被当成了"用户编辑"★`);
  }
}
/* 编辑器贡献：只有 editor.api 时，预览里既没有折叠控件也唤不出 ⌘F 查找框（实测 0 / false） */
const contrib = contributions;
if (!(contrib.lines > 0)) bad.push('预览：编辑器贡献那条核对是空转（连正文行都没渲染）★');
if (!(contrib.folding > 0)) {
  bad.push('预览：没有折叠控件 —— 编辑器贡献（folding 等 59 个）没进依赖图，Monaco 退化成一个只会上色的壳 ★');
}
if (!contrib.clickAt) {
  bad.push('预览：拿不到可点的编辑器坐标，⌘F 那条核对是空转 ★');
} else if (contrib.findWidget.inDocument === 0 || contrib.findWidget.inPreview === 0) {
  bad.push(
    `预览：⌘F 唤不出查找框（全文档 ${contrib.findWidget.inDocument} 个、预览里 ${contrib.findWidget.inPreview} 个）` +
      '—— find 贡献没加载 ★',
  );
}

if (!(paging.onOpen.scrollHeight > paging.onOpen.clientHeight * 1.5)) {
  bad.push('分页：长会话没有撑出可滚高度，这一段核对是空转 ★');
} else if (paging.onOpen.gap > 25) {
  bad.push(
    `分页：打开会话停在开头（距底 ${paging.onOpen.gap}px，scrollTop ${paging.onOpen.scrollTop}）` +
      '—— "打开即贴底"没生效 ★',
  );
}
if (!paging.onOpen.last.includes('第 100 轮')) {
  bad.push(`分页：尾页最后一行不是最后一轮（读到 "${paging.onOpen.last}"）★`);
}
if (paging.onOpen.loaded > 60) {
  bad.push(`分页：首屏载入了 ${paging.onOpen.loaded} 行 —— 没有按页装载 ★`);
}
if (!paging.hasOlderButton) bad.push('分页：首屏没有「加载更早」（hasMore 没传到位）★');
// 刻度梯覆盖**整段会话**（轮廓），而内容只载入一页 —— 用户要的"预览全部、展示部分"
if (paging.outlineTurns < 90) {
  bad.push(`分页：轮次轮廓只给了 ${paging.outlineTurns} 轮（mock 是 100 轮）—— session_outline 没到位 ★`);
}
if (paging.railCount < 90) {
  bad.push(`分页：刻度梯只有 ${paging.railCount} 条 —— 又变成"只预览已载入的那段"了 ★`);
}
if (paging.railUnloaded < 40) {
  bad.push(`分页：未载入的刻度只有 ${paging.railUnloaded} 条（应当有大半没载入）★`);
}
if (paging.afterPage.loaded <= paging.onOpen.loaded) {
  bad.push(`分页：「加载更早」之后行数没变（${paging.onOpen.loaded} → ${paging.afterPage.loaded}）★`);
}
if (!paging.afterPage.sameRow) {
  bad.push(
    `分页：翻页把阅读位置换掉了（"${paging.afterPage.anchorBefore.text}" → "${paging.afterPage.anchorAfter.text}"）★`,
  );
} else if (paging.afterPage.drift > 8) {
  bad.push(`分页：翻页后同一行漂了 ${paging.afterPage.drift}px —— 高度差没有补回 scrollTop ★`);
}
// 跳到最远的那一轮：**换窗**，不是把中间整段累加进来（用户问的"会不会其实全载入了"）
if (paging.jump.turn !== '1') bad.push(`分页：没点到第 1 轮那条刻度（点到 ${paging.jump.turn}）★`);
if (!paging.jump.showsFirstTurn) {
  bad.push('分页：跳到第 1 轮之后，第 1 轮的内容没进转录 ★');
}
if (paging.jump.loadedAfter > 60) {
  bad.push(
    `分页：跳到第 1 轮载入了 ${paging.jump.loadedAfter} 行（>1 页）—— 又把中间整段读进来了，分页白做 ★`,
  );
}
if (paging.jump.scrollHeightAfter >= paging.jump.scrollHeightBefore * 0.8) {
  bad.push(
    `分页：换窗后内容高度 ${paging.jump.scrollHeightAfter}px 与换窗前 ${paging.jump.scrollHeightBefore}px 同量级` +
      '—— 像是"累加"而不是"换窗" ★',
  );
}
if (!paging.jump.hasNewer || !paging.jump.toLatest) {
  bad.push('分页：换窗后没有「回到最新」（hasNewer 没传到位）★');
}
// 向下续页：换窗之后往下滚要能一路读到尾部（改前是"滚到底就撞墙，只能点按钮"）
if (!scrolledDown.monotonic) {
  bad.push(`分页：向下续页时已载入行数不是单调增长（${scrolledDown.trail.join(' → ')}）★`);
}
if (!scrolledDown.endedAtTail) {
  bad.push(`分页：滚轮往下推了 ${scrolledDown.steps} 次还没读到会话尾部 —— 向下续页没生效 ★`);
}
if (scrolledDown.loadedTo <= scrolledDown.loadedFrom) {
  bad.push(`分页：往下滚之后行数没变（${scrolledDown.loadedFrom} → ${scrolledDown.loadedTo}）★`);
}
if (!scrolledDown.lastText.includes('第 100 轮')) {
  bad.push(`分页：往下滚到底之后最后一行不是第 100 轮（读到 "${scrolledDown.lastText}"）★`);
}
if (!scrolledDown.toLatestGone) {
  bad.push('分页：读到尾部之后「回到最新」还在（hasNewer 没转 false）★');
}
// 换窗刚落地时不许"自己往下续"：那会级联把整段读进来（用户担心的正是这个）
if (paging.jump.loadedAfter > 60) {
  bad.push(`分页：换窗落地时就载入了 ${paging.jump.loadedAfter} 行 —— 续页被程序化滚动触发了 ★`);
}
if (!paging.afterJump.hasNewer) bad.push('分页：换窗之后 hasNewer 不是 true（往下没有可续的）★');
if (!paging.afterJump.loadNewerBtn) bad.push('分页：换窗之后没有「继续往下」按钮 ★');
// 带文字的按钮必须装得下自己的文字（第一版 `.pg-to-newer` 漏了宽度 → 34px 圆钮里塞四个字，
// 文字溢出到圆外，看起来像"这个按钮没显示"）
for (const [name, g] of [
  ['继续往下', paging.afterJump.loadNewerGeom],
  ['回到最新', paging.afterJump.toLatestBtn],
]) {
  if (!g) {
    bad.push(`分页：换窗之后没有「${name}」按钮 ★`);
    continue;
  }
  if (g.clipped || g.w < g.minText) {
    bad.push(
      `分页：「${name}」的文字被盒子裁掉（盒宽 ${g.w}px，文字至少需要约 ${g.minText}px，` +
        `scrollWidth 溢出=${g.clipped}）—— 看起来像按钮没显示 ★`,
    );
  }
  if (g.h < 24 || g.h > 40) bad.push(`分页：「${name}」高度 ${g.h}px 不在 24~40 区间 ★`);
}
if (pagingTail.backToLatest.hasNewer) bad.push('分页：点了「回到最新」还是换窗状态 ★');
if (!pagingTail.backToLatest.last.includes('第 100 轮')) {
  bad.push(`分页：回到最新之后最后一行不是第 100 轮（读到 "${pagingTail.backToLatest.last}"）★`);
}
if (pagingTail.backToLatest.gap > 25) {
  bad.push(`分页：回到最新之后没贴在结尾（距底 ${pagingTail.backToLatest.gap}px）★`);
}
if (!paging.afterScrollUp.toBottom) {
  bad.push('分页：往上滚离开底部之后「回到底部」没有出现（按钮查询口径要挂在 .pg-transcript-wrap 上）★');
}
if (pagingTail.afterToBottom.gap > 25 || pagingTail.afterToBottom.toBottom) {
  bad.push(
    `分页：「回到底部」没回到位（距底 ${pagingTail.afterToBottom.gap}px，按钮还在=${pagingTail.afterToBottom.toBottom}）★`,
  );
}

/* 流式稳定性：贴底跟随时不许闪（当前刻度最多因"新一轮到达"变一次、跟随不许丢、
   梯子自己不许动、实时文本长度只增不减） */
const sc = pagingTail.streamCheck;
if (sc.samples < 40) bad.push(`分页：流式采样只有 ${sc.samples} 次，这一段核对是空转 ★`);
if (sc.activeFlips > 1) {
  bad.push(
    `分页：流式中当前刻度翻了 ${sc.activeFlips} 次（${sc.activeTrail.join(' → ')}）` +
      '—— "打开即贴底"的判定用了瞬时几何，亮条会逐帧闪 ★',
  );
}
if (sc.activeRegressions > 0) {
  bad.push(`分页：流式中当前刻度倒退了 ${sc.activeRegressions} 次 —— 贴底跟随时只许前进 ★`);
}
if (sc.bottomEver) bad.push('分页：流式中"回到底部"冒出来过 —— 跟随被自己贴的底弄丢了 ★');
if (sc.railTopReversals > 1) {
  bad.push(
    `分页：流式中梯子自己滚时方向反转了 ${sc.railTopReversals} 次（原始翻转 ${sc.railTopFlips} 次）` +
      '—— 跟随在来回跳（DSH 的 `scrollToIndex(…, "if-needed")` 只会朝一个方向推进）★',
  );
}
if (sc.gapMax > 25) bad.push(`分页：流式中离底最多 ${sc.gapMax}px —— 没贴住 ★`);
if (!sc.liveMonotonic) {
  bad.push(`分页：流式文本长度不是单调增长（${sc.liveLen?.join(' → ')}）—— 实时块被反复重置 ★`);
}

/* 流式的内容在 store 里、DOM 只是视图（用户 2026-09-23 报："有时候不会滚动输出？会等到完成后再全部输出"）。
   判据是"通道上发出去的字数"对"可见字数"，所以与 mock 的分片节奏、setTimeout 抖动都无关。 */
if (!liveBind.unmounted) {
  bad.push('实时块：往上滚之后实时行没有被虚拟化卸载 —— 这一段没测到东西（前置不成立）★');
}
if (liveBind.lostOnScroll > 60) {
  bad.push(
    `实时块：滚出窗口期间丢了 ${liveBind.lostOnScroll} 个字（通道发了 ${liveBind.sentBack - liveBind.sentOut}）` +
      '—— 内容还挂在 DOM 上？（内容必须在 store 里，节点只是视图）★',
  );
}
if (!liveBind.detachedWhileAway) {
  bad.push('实时块：切到另一个会话时旧转录还留着 —— 这一段没造出"面板被摘出 DOM"（前置不成立）');
}
if (liveBind.focusOk !== true) bad.push('实时块：切回原会话失败（focusSessionTab 返回 false）★');
if (liveBind.behindAfterSwitch > 90) {
  bad.push(
    `实时块：切走再切回之后可见文本落后 ${liveBind.behindAfterSwitch} 字` +
      '—— 切走那一段的帧被丢了（`tabEvents` 又按 activeTabId 过滤了？）★',
  );
}
if (liveBind.backLen <= liveBind.outLen) {
  bad.push(
    `实时块：回到底部之后没有把"卸载期间"的字补上（出去 ${liveBind.outLen} → 回来 ${liveBind.backLen}）★`,
  );
}
if (!liveBind.streamingDone) bad.push('实时块：这一段跑完之后 streaming 没有回到 false ★');
if (!liveBind.liveGoneAtEnd) {
  bad.push('实时块：这一轮结束后 `data-streaming` 没撤掉（那一行还标着"流式中"）★');
}
if (liveBind.committedLen !== liveBind.sentTotal) {
  bad.push(
    `实时块：转正之后可见的流式文本是 ${liveBind.committedLen} 字，通道发了 ${liveBind.sentTotal} 字` +
      '—— 少了（丢字）或多了（同一内容打印了两遍）★',
  );
}
if (liveBind.occurrences < liveBind.sentTotal / 40 - 1) {
  bad.push(
    `实时块：转正之后那段文本只出现了 ${liveBind.occurrences} 次（通道发了 ${liveBind.sentTotal} 字）` +
      '—— 提交之后那一行不完整 ★',
  );
}

/* 流式中手动往上滚：读者说了算（用户 2026-09-23 报"会被自动跳到最底下"） */
if (!wheelHold.bottom || wheelHold.bottom.gap > 25) {
  bad.push(`回滚：开始之前没贴在底部（gap=${wheelHold.bottom?.gap}）—— 这一段失去意义`);
}
if (wheelHold.afterNudge.gap <= 25) {
  bad.push(
    `回滚：滚轮往上之后还贴着底（gap=${wheelHold.afterNudge.gap}）—— 滚轮被无视了 ★` +
      `（采样：${wheelHold.nudge.join(' ')}）`,
  );
}
if (!wheelHold.afterNudge.btn) {
  bad.push('回滚：读者往上滚了却没出现「回到底部」（跟随意图没交还）★');
}
if (wheelHold.movedDuringHold > 6) {
  bad.push(
    `回滚：内容继续长的那 1.1s 里位置被拽动了 ${wheelHold.movedDuringHold}px` +
      `（应当留在原地、只有 gap 在变大）★（采样：${wheelHold.hold.join(' ')}）`,
  );
}
if (wheelHold.grewDuringHold < 100) {
  bad.push(`回滚：这 1.1s 内容只长了 ${wheelHold.grewDuringHold}px —— 流式没在跑，这一段失去意义`);
}
if (!wheelHold.allHeldBtn) bad.push('回滚：位置留住的过程中「回到底部」消失过（跟随意图被翻回去了）★');
if ((wheelHold.backToBottom?.gap ?? 999) > 25 || wheelHold.backToBottom?.btn) {
  bad.push(
    `回滚：滚回底部之后跟随没回来（gap=${wheelHold.backToBottom?.gap}，按钮=${wheelHold.backToBottom?.btn}）★`,
  );
}
if ((wheelHold.stillFollowing?.gap ?? 999) > 25) {
  bad.push(`回滚：跟随回来之后又跟丢了（0.7s 后 gap=${wheelHold.stillFollowing?.gap}）★`);
}

/* 实时块里的思考/工具：与提交行同一套窄行（用户 2026-09-23："工具/思考等默认折叠"） */
/* ⚠️ 旧标记这条要**排在最前**：它一红就说明整段退回了改造前的样子（思考是裸 details、
   工具是 ⚙ 芯片），此时下面的"窄行"断言只会报一句"没建出来"，说不清现场（红检实测过）。 */
if (liveRows.oldChip || liveRows.oldDetails) {
  bad.push(
    `实时行：还在用旧标记（⚙ 芯片 ${liveRows.oldChip} 个 / 原生 details ${liveRows.oldDetails} 个）` +
      '—— 实时块没走窄行 ★',
  );
}
if (!liveRows.liveThinking || !liveRows.liveTool) {
  bad.push(
    `实时行：思考/工具行没建出来（think=${JSON.stringify(liveRows.liveThinking)}，tool=${JSON.stringify(liveRows.liveTool)}）★`,
  );
} else {
  if (!(liveRows.liveThinking.h > 0 && liveRows.liveThinking.h <= 26)) {
    bad.push(`实时行：思考行高 ${liveRows.liveThinking.h}px（提交行是 24px 的窄行）★`);
  }
  if (liveRows.liveThinking.h !== liveRows.committedThinking?.h) {
    bad.push(
      `实时行：思考行 ${liveRows.liveThinking.h}px ≠ 提交行 ${liveRows.committedThinking?.h}px —— 两套几何 ★`,
    );
  }
  if (liveRows.liveThinking.title !== '思考') {
    bad.push(`实时行：思考行的标题是「${liveRows.liveThinking.title}」（应为「思考」）★`);
  }
  if (liveRows.liveThinking.summary !== '先读一下 stores/messages.ts') {
    bad.push(
      `实时行：思考摘要不是首行（读到「${liveRows.liveThinking.summary}」）—— 折叠摘要要不出来 ★`,
    );
  }
  /* 折叠 = 正文不挂载（DSH 同款）：`[data-thinking-body]` 应当**不在 DOM 里** */
  if (liveRows.thinkBodyHidden !== 'absent') {
    bad.push(
      `实时行：思考正文默认没折起来（正文节点=${JSON.stringify(liveRows.thinkBodyHidden)}）★`,
    );
  }
  if (liveRows.liveToolVariant !== 'edit') {
    bad.push(`实时行：工具行的 data-variant 是「${liveRows.liveToolVariant}」（应为 edit）★`);
  }
  if (liveRows.liveTool.title !== liveRows.committedTool?.title) {
    bad.push(
      `实时行：工具标题「${liveRows.liveTool.title}」≠ 提交行「${liveRows.committedTool?.title}」` +
        '—— 标题表没走同一个漏斗 ★',
    );
  }
  if (liveRows.liveTool.summary !== 'src/stores/messages.ts') {
    bad.push(
      `实时行：工具摘要不是从流式参数里抽出来的（读到「${liveRows.liveTool.summary}」）★`,
    );
  }
  if (liveRows.liveTool.source !== 'args') {
    bad.push(`实时行：工具摘要没标 data-summary-source=args（读到 ${liveRows.liveTool.source}）★`);
  }
  if (liveRows.liveTool.h !== liveRows.committedTool?.h) {
    bad.push(
      `实时行：工具行 ${liveRows.liveTool.h}px ≠ 提交行 ${liveRows.committedTool?.h}px —— 两套几何 ★`,
    );
  }
}
/* 流式正文的部分 markdown：`streamMixed` 的正文以 `## 流式标题` + `**加粗**` 开头，
   流式途中这两样就该成形（增量解析冻结前缀 + 只重解析尾部，见 features/chat/markdown.tsx）。
   退回去就是"一串井号星号一直挂到落定"—— 用户报的"最后打印"的下一层。 */
if (liveRows.liveHeading !== '流式标题') {
  bad.push(`流式正文：标题没在流式中成形（读到 ${JSON.stringify(liveRows.liveHeading)}）★`);
}
if (liveRows.liveBold !== '加粗') {
  bad.push(`流式正文：粗体没在流式中成形（读到 ${JSON.stringify(liveRows.liveBold)}）★`);
}

/* 页面错误一条都不许有。其中 `ResizeObserver loop completed with undelivered notifications`
   单独点名：它是"量自己 → 自己变 → 再量"的自触发循环（用户 2026-09-23 贴的日志里连着三条），
   表现是"没人滚，梯子自己在动"。门禁里若出现，直接指向两侧观察者（梯子的 band / 转录的贴底）。 */
if (pageErrors.length) bad.push(`页面错误 ${pageErrors.length} 条：${pageErrors.slice(0, 2).join(' | ')}`);
if (pageErrorDetails.length) {
  // 全文（最多 3 条 / 每条 1200 字）：`bad` 那行只有首行，栈与"Previous/Incoming"全在后面
  const detail = pageErrorDetails
    .slice(0, 3)
    .map((t, i) => `#${i + 1} ${t.slice(0, 1200)}`)
    .join('\n');
  console.log(`\n—— 页面错误全文（前 3 条）——\n${detail}\n—— 全文结束 ——`);
}
if (pageErrors.some((e) => /ResizeObserver loop/.test(e))) {
  bad.push('页面错误里出现 ResizeObserver 自触发循环（量了自己）★');
}

/* 数字口径：百分比不许把 f64 的尾巴印在界面上。
   先核对夹具本身有复现能力（原始值是 20.316622691292876，>3 位小数），
   再核对三处显示：环标签（DSH 整数）、环 title（3 位小数）、右栏「上下文」（3 位小数）。 */
const THREE_DECIMALS = /^\d+\.\d{3}$/;
if (!(typeof numbers.meter.rawPercent === 'number') || !/\d\.\d{4,}/.test(String(numbers.meter.rawPercent))) {
  bad.push(
    `数字口径：mock 的原始 percent=${String(numbers.meter.rawPercent)} 本身没带浮点尾巴，` +
      '这条核对失去复现能力（改回整数就等于不测了）★',
  );
}
if (numbers.meter.label == null) {
  bad.push('数字口径：输入卡下方没有上下文环（统计没上来？）★');
} else {
  if (!/^\d+%$/.test(numbers.meter.label)) {
    bad.push(
      `数字口径：环上的百分比是 "${numbers.meter.label}"，应为整数 + %（DSH 口径）★`,
    );
  }
  const m = /^上下文占用 ([\d.]+)%（(.+) \/ (.+)）$/.exec(numbers.meter.title ?? '');
  if (!m) {
    bad.push(`数字口径：环的 title 不是「上下文占用 N%（x / y）」：${JSON.stringify(numbers.meter.title)} ★`);
  } else if (!THREE_DECIMALS.test(m[1])) {
    bad.push(`数字口径：title 里的占用率 "${m[1]}" 不是 3 位小数 —— 又把原始 float 拼进去了 ★`);
  }
  if (numbers.meter.dash && !/^[\d.]+ [\d.]+$/.test(numbers.meter.dash)) {
    bad.push(`数字口径：环的 stroke-dasharray "${numbers.meter.dash}" 不是两个数 ★`);
  }
}
if (!numbers.meter.hasRailBtn) {
  bad.push('数字口径：右栏没有「统计」入口，这条核对是空转 ★');
} else if (numbers.stats.text == null) {
  bad.push('数字口径：右栏统计里没有「上下文」一行 ★');
} else {
  const shown = numbers.stats.text.replace(/%$/, '');
  if (!THREE_DECIMALS.test(shown)) {
    bad.push(`数字口径：右栏「上下文」显示 "${numbers.stats.text}"，应为 3 位小数 ★`);
  }
  if (numbers.stats.attr !== shown) {
    bad.push(`数字口径：右栏「上下文」的 data 属性 (${String(numbers.stats.attr)}) 与显示文本不一致 ★`);
  }
  if (numbers.stats.width == null || numbers.stats.level == null) {
    bad.push('数字口径：右栏没有用量条（宽度/分档读不到）★');
  }
}

/* 压缩细节：对话行 + 轨迹行 + 实时合并 + 失败态。
   用户报的是"轨迹里看不到细节"，根因有三处（夹具没细节、Rust 只转 3 个字段、
   轨迹行不可展开），所以这里逐条钉住，任何一处退化都会红。 */
{
  const cp = compactionProbe;
  if (cp.error) bad.push(`压缩细节：${cp.error} ★`);
  const chat = cp.chat ?? {};
  if (!chat.found) {
    bad.push('压缩细节：对话里找不到压缩行（mock 的尾页应当带一条）★');
  } else {
    // 对话行是"账本"（精确到个位，与右栏统计同一口径）；轨迹表格那一行才用 K 缩写
    if (!/561,660/.test(chat.tokens ?? '')) {
      bad.push(`压缩细节：对话行没显示压缩前 token（读到 ${JSON.stringify(chat.tokens)}）★`);
    }
    if (!/e4/.test(chat.kept ?? '')) {
      bad.push(`压缩细节：对话行没显示保留边界（读到 ${JSON.stringify(chat.kept)}）★`);
    }
    if (!/读 2 \/ 改 1/.test(chat.files ?? '')) {
      bad.push(`压缩细节：对话行没显示涉及文件（读到 ${JSON.stringify(chat.files)}）★`);
    }
    if (!/478,539/.test(chat.usage ?? '')) {
      bad.push(`压缩细节：对话行没显示摘要调用用量（读到 ${JSON.stringify(chat.usage)}）★`);
    }
    if (!/压缩摘要/.test(chat.summary ?? '')) {
      bad.push('压缩细节：对话行没有可展开的摘要 ★');
    }
  }
  const msg = chat.message ?? {};
  if (msg.firstKeptEntryId !== 'e4' || msg.readFiles !== 2 || msg.modifiedFiles !== 1) {
    bad.push(`压缩细节：分页行里缺字段（${JSON.stringify(msg)}）—— Rust compaction_row 又只转 3 个字段了？★`);
  }
  if (msg.usageTokens !== 478_539 || msg.fromHook !== false) {
    bad.push(`压缩细节：分页行里的 usage/fromHook 不对（${JSON.stringify(msg)}）★`);
  }
  if (msg.spilledSystem) {
    bad.push('压缩细节：分页行里混进了 systemMessage（压缩后的整份系统提示词，绝不能进转录）★');
  }

  const traj = cp.traj ?? {};
  if (!traj.loaded?.text) {
    bad.push('压缩细节：轨迹里没有「已压缩」行（mock 的 pi_get_entries 带一条）★');
  } else {
    if (!traj.loaded.expandable) {
      bad.push('压缩细节：轨迹里的压缩行**点不开**（没有 detail/expandable）—— 用户报的就是这条 ★');
    }
    if (!traj.loaded.detailShown || !/保留边界/.test(traj.loaded.detail ?? '')) {
      bad.push(`压缩细节：点开后没有细节正文（读到 ${JSON.stringify((traj.loaded.detail ?? '').slice(0, 60))}）★`);
    }
    if (!/摘要/.test(traj.loaded.detail ?? '')) {
      bad.push('压缩细节：展开的细节里没有摘要全文 ★');
    }
  }
  if (!traj.liveIsNewRow) {
    bad.push('压缩细节：实时压缩的 start/entry/end 三个事件没有合成**一行**（多推或漏推）★');
  }
  if (!/→ 约 18\.204K tok/.test(traj.live?.text ?? '')) {
    bad.push(`压缩细节：实时那一行没带上 estimatedTokensAfter（读到 ${JSON.stringify(traj.live?.text)}）★`);
  }
  if (!/上下文压缩失败：provider 返回 500/.test(traj.failed?.text ?? '')) {
    bad.push(`压缩细节：失败的压缩没说失败（读到 ${JSON.stringify(traj.failed?.text)}）—— 旧实现无条件写"完成" ★`);
  }
  if (traj.failed?.failed !== 'true') {
    bad.push('压缩细节：失败的压缩行没有 data-failed 标记 ★');
  }
  if (!/被中断/.test(traj.aborted?.text ?? '')) {
    bad.push(
      `压缩细节：中断的压缩没说中断（读到 ${JSON.stringify(traj.aborted?.text)}）—— 占位行不许留着"正在压缩…" ★`,
    );
  }
}

if (noticesAndDiff.missing) {
  bad.push(
    `会话内提示/diff：${noticesAndDiff.reason ?? '找不到转录区'}（诊断 ${JSON.stringify(noticesAndDiff.diag)}）★`,
  );
} else {
  const n = noticesAndDiff.notices ?? {};
  if (!n.kinds?.includes('retry') || !n.kinds?.includes('compaction')) {
    bad.push(`会话内提示：重试/压缩不是转录里的一行（读到 ${JSON.stringify(n.kinds)}）★`);
  }
  if (!/正在重试模型请求（2\/3）/.test(n.retryText ?? '')) {
    bad.push(`会话内提示：重试行没有带 attempt/上限（读到 ${JSON.stringify(n.retryText)}）★`);
  }
  if (!/重试延迟/.test(n.retryDetails ?? '') || !/provider 500/.test(n.retryDetails ?? '')) {
    bad.push(`会话内提示：重试详情缺延迟或失败原因（读到 ${JSON.stringify(n.retryDetails)}）★`);
  }
  if (!n.compactionIsNarrowRow) {
    bad.push('会话内提示：压缩提示不是窄行（DSH 那一行就是命令卡）★');
  }
  if (n.globalBanner !== null) {
    bad.push(`会话内提示：应用顶部还在显示会话级 banner（${JSON.stringify(n.globalBanner)}）—— 用户要的就是去掉它 ★`);
  }
  if (n.composerBanner !== null) {
    bad.push(`会话内提示：输入框上方还在显示会话级 banner（${JSON.stringify(n.composerBanner)}）★`);
  }
  if (n.afterEnd !== 0) {
    bad.push(`会话内提示：end 事件之后提示行没撤（还剩 ${n.afterEnd} 条化石行）★`);
  }
  const ext = n.extension ?? {};
  if (!ext.present) {
    bad.push('会话内提示：扩展报错（extension_error）在转录里没有出现 —— 用户看到的只会是"点了没反应" ★');
  } else {
    if (!/扩展报错/.test(ext.text ?? '') || !/pi-todo/.test(ext.source ?? '')) {
      bad.push(`会话内提示：扩展报错行没说清是谁报的（source=${JSON.stringify(ext.source)} text=${JSON.stringify(ext.text)}）★`);
    }
    if (!ext.details) bad.push('会话内提示：扩展报错行没有可展开的全文 ★');
    if (!ext.afterSettled) {
      bad.push('会话内提示：一轮落定把扩展报错撤掉了 —— 它是事故记录，不该跟着 settled 走 ★');
    }
  }

  const d = noticesAndDiff.toolDiff ?? {};
  if (d.stat !== '+3 -1') {
    bad.push(`DIFF：工具行摘要没显示加删行数（读到 ${JSON.stringify(d.stat)}，应 "+3 -1"）★`);
  }
  if (!d.hasBlock) bad.push('DIFF：展开 edit 行没有行内 diff 块 ★');
  if (d.foldedLines > 9) {
    bad.push(`DIFF：行内 diff 没按 9 行折叠（画了 ${d.foldedLines} 行）★`);
  }
  for (const kind of ['path', 'add', 'del', 'context']) {
    if (!d.kinds?.includes(kind)) {
      bad.push(`DIFF：行内 diff 没有 ${kind} 行（读到 ${JSON.stringify(d.kinds)}）★`);
    }
  }
  if (!d.pathShown || !d.addedShown || !d.removedShown) {
    bad.push(`DIFF：行内 diff 的内容不对（路径 ${d.pathShown} / 新增行 ${d.addedShown} / 删除行 ${d.removedShown}）★`);
  }
  if (!/展开剩下的 \d+ 行/.test(d.foldLabel ?? '')) {
    bad.push(`DIFF：折叠开关的文案不对（读到 ${JSON.stringify(d.foldLabel)}）★`);
  }
  if (!(d.expandedLines > d.foldedLines) || !d.expandedTail) {
    bad.push(`DIFF：展开之后行数没变多或第二段没露出来（${d.foldedLines} → ${d.expandedLines}，tail=${d.expandedTail}）★`);
  }
  if (!d.secondHunkShown) {
    bad.push('DIFF：第二个 hunk 被吞了（只画了第一个 @@ 块）★');
  }

  const c = noticesAndDiff.changed ?? {};
  if (c.title !== '已编辑 3 个文件') {
    bad.push(`改动卡片：标题不对（读到 ${JSON.stringify(c.title)}）★`);
  }
  if (!/\+3\s*-1/.test(c.totals ?? '')) {
    bad.push(`改动卡片：总计没有 "+3 -1"（读到 ${JSON.stringify(c.totals)}）★`);
  }
  const withPatch = (c.rows ?? []).find((r) => r.path === 'src/lib/live.ts');
  if (!withPatch || withPatch.counts !== '+3-1') {
    bad.push(`改动卡片：有 patch 的那一行没显示 +3 -1（读到 ${JSON.stringify(withPatch)}）★`);
  }
  const withoutPatch = (c.rows ?? []).find((r) => r.path === 'src/styles.css');
  if (!withoutPatch || withoutPatch.counts !== '') {
    bad.push(`改动卡片：没有 patch 的文件被安上了行数（读到 ${JSON.stringify(withoutPatch)}）★`);
  }
  if (c.live?.added !== 3 || c.live?.removed !== 1) {
    bad.push(`改动卡片：结果索引里的行数不对（读到 ${JSON.stringify(c.live)}）★`);
  }

  const h = noticesAndDiff.headerOpen ?? {};
  /* 头部 → 文件（用户 2026-09-25：上面开文件、底下开 diff） */
  if (!(h.previews >= 1) || (h.diffViews ?? 0) > 0) {
    bad.push(`改动卡片：点头部没有开出**文件**预览（诊断 ${JSON.stringify(h)}）★`);
  }
  if ((h.panelsAfter ?? 0) <= (h.panelsBefore ?? 0)) {
    bad.push('改动卡片：点头部没有开新标签页（点了没反应）★');
  }
  if (!/文件/.test(h.label ?? '')) {
    bad.push(`改动卡片：头部的无障碍标签没说明开什么（读到 ${JSON.stringify(h.label)}）★`);
  }
  if (!/差异/.test(h.rowLabel ?? '')) {
    bad.push(`改动卡片：行的无障碍标签没说明开 diff（读到 ${JSON.stringify(h.rowLabel)}）★`);
  }

  const t = noticesAndDiff.diffTab ?? {};
  if (!t.open || t.missing) {
    bad.push(`DIFF 标签：点改动卡片的行没有开出 diff 标签（open=${t.open} missing=${t.missing}）★`);
  }
  if (t.path !== 'src/lib/live.ts') {
    bad.push(`DIFF 标签：路径不对（读到 ${JSON.stringify(t.path)}）★`);
  }
  if (t.total !== '+3-1') {
    bad.push(`DIFF 标签：头部总计不对（读到 ${JSON.stringify(t.total)}）★`);
  }
  if ((t.hunks ?? []).length !== 2) {
    bad.push(`DIFF 标签：hunk 头数量不对（读到 ${JSON.stringify(t.hunks)}，应两个）★`);
  }
  if (!(t.lines >= 10)) {
    bad.push(`DIFF 标签：只画了 ${t.lines} 行（两个 hunk 应 ≥10 行）★`);
  }
  if (t.view !== 'unified') {
    bad.push(`DIFF 标签：默认版式不是统一视图（读到 ${JSON.stringify(t.view)}）★`);
  }
  if (t.splitView !== 'split' || !(t.splitCells > 0) || t.afterSplitHunks !== 2) {
    bad.push(`DIFF 标签：并排视图不对（view=${t.splitView} cells=${t.splitCells} hunks=${t.afterSplitHunks}）★`);
  }
  if (t.panelsAfter !== (t.panelsBefore ?? 0) + 1 || !t.previewTab) {
    bad.push(`DIFF 标签：「打开文件」没有开出预览标签（${t.panelsBefore} → ${t.panelsAfter}，preview=${t.previewTab}）★`);
  }
}

/* ---------- 23. mock 覆盖：这一轮里没有任何"没实现的命令"被调用过 ----------
 * 与 `ipc-mock-coverage.test.ts` 的静态对账互补：那条扫 `cmd('…')` 字面量，
 * 这条管真跑一遍时**实际发生**的调用（含只有运行期才知道名字的那些）。
 * `pty_write/resize/close` 是显式白名单（mock 没有真 PTY），它们不 warn —— warn 只由
 * `mockBackend` 的兜底分支发。 */
if (unmockedCommands.length > 0) {
  bad.push(
    `mock 覆盖：这一段里调到了没有实现的 mock 命令：\n    ${[...new Set(unmockedCommands)].join('\n    ')}\n` +
      '    门禁跑在 mock 上，缺 handler 会让相关界面静默失效（兜底只 warn + 返回 {}）★',
  );
}

if (crashLanding.missing) {
  bad.push(`崩溃落地：找不到转录区（诊断 ${JSON.stringify(crashLanding.diag)}）★`);
} else {
  if (!crashLanding.streamingBefore) {
    bad.push('崩溃落地：前置条件不成立（假流式没跑起来），这一条核对失去意义');
  }
  const c = crashLanding.afterCrash ?? {};
  if (c.streaming) {
    bad.push('崩溃落地：崩了之后 `streaming` 仍是 true（界面假装还在跑）★');
  }
  if (c.liveRows !== 0) {
    bad.push(`崩溃落地：崩溃后还挂着 ${c.liveRows} 个流式标记 ★`);
  }
  if (c.interruptedRows !== 1) {
    bad.push(`崩溃落地：没有落地成一条「已中止」的行（读到 ${c.interruptedRows} 行）★`);
  }
  if (!c.abortedCard) {
    bad.push('崩溃落地：没有画出「已中止」卡片（已流出的内容应当保留在上面）★');
  }
  if (!(c.textLen > 0)) {
    bad.push('崩溃落地：落地之后转录里没有任何文本（已流出的字被吃掉了？）★');
  }
  const r = crashLanding.afterRevive ?? {};
  if (r.interruptedRows !== 0) {
    bad.push(`崩溃落地：resync 之后中断行还在（${r.interruptedRows} 行）—— 它会与文件里的真身重复 ★`);
  }
  if (!(r.userRows >= 1)) {
    bad.push(`崩溃落地：resync 没有把权威条目灌进来（user 行 ${r.userRows}）★`);
  }
  if (r.streaming) {
    bad.push('崩溃落地：resync 之后 streaming 又变成 true ★');
  }
}

if (turnFolding.standard?.folds !== 2) {
  bad.push(`回合折叠：标准档应折出 2 行标题（读到 ${JSON.stringify(turnFolding.standard)}）★`);
} else {
  const s0 = turnFolding.standard;
  if (s0.thinks !== 0 || s0.tools !== 0) {
    bad.push(`回合折叠：折起来的过程行还在 DOM 里（思考 ${s0.thinks} / 工具 ${s0.tools}）—— 折叠 = 不渲染 ★`);
  }
  if (s0.answers !== 2) {
    bad.push(`回合折叠：最终回答被折进去了（助手行 ${s0.answers}，应 2）★`);
  }
  if (!s0.foldTexts.every((t) => t.includes('已完成工作'))) {
    bad.push(`回合折叠：标题文案不对（读到 ${JSON.stringify(s0.foldTexts)}）★`);
  }
  if (!s0.foldHeights.every((h) => h >= 30 && h <= 40)) {
    bad.push(`回合折叠：标题行高不是 33px 那一档（读到 ${JSON.stringify(s0.foldHeights)}）★`);
  }
  if (!/\ds/.test(s0.foldTexts[0] ?? '')) {
    bad.push(`回合折叠：标准档没显示耗时（读到 ${JSON.stringify(s0.foldTexts[0])}）★`);
  }
}
{
  const e1 = turnFolding.expanded ?? {};
  if (!(e1.thinks >= 1) || !(e1.tools >= 1)) {
    bad.push(`回合折叠：点标题没有展开过程（思考 ${e1.thinks} / 工具 ${e1.tools}）★`);
  }
  if (e1.folds !== 2) {
    bad.push(`回合折叠：展开后标题行不见了（读到 ${e1.folds} 行）—— 它兼作分隔线 ★`);
  }
}
{
  const d = turnFolding.detailed ?? {};
  // 点过的那一轮是手动展开的；**没点过**的那一轮在详细档下也该摊开
  if (!(d.thinks >= 2) || !(d.tools >= 2)) {
    bad.push(`回合折叠：详细档下没点过的那一轮没有摊开（思考 ${d.thinks} / 工具 ${d.tools}）★`);
  }
  if (!(d.folds >= 2)) {
    bad.push(`回合折叠：详细档丢了标题行（读到 ${d.folds}）★`);
  }
}
{
  const v = turnFolding.verbose ?? {};
  if (v.folds !== 0) {
    bad.push(`回合折叠：完全展开档还画着标题行（读到 ${v.folds}）★`);
  }
  if (!(v.thinks >= 2) || !(v.tools >= 2)) {
    bad.push(`回合折叠：完全展开档过程不全可见（思考 ${v.thinks} / 工具 ${v.tools}）★`);
  }
}

{
  const b = reading.before ?? {};
  const a = reading.after ?? {};
  const z = reading.bottom ?? {};
  if (b.error) {
    bad.push(`阅读位置：${b.error}（滚到中间这一步就没成）★`);
  } else if (!b.saved || b.saved.following !== false || typeof b.saved.offset !== 'number') {
    bad.push(
      `阅读位置：滚到中间之后没有把位置存下来（诊断 ${JSON.stringify({
        file: b.sessionFile,
        gap: b.gap,
        rows: b.rows,
        sidebarRows: b.sidebarRows,
        anchorOffset: b.anchorOffset,
        saved: b.saved,
        savedKeys: b.savedKeys,
      })}）★`,
    );
  } else {
    if (!a.error) {
      if (a.gap === null || a.gap === undefined || a.gap < 100) {
        bad.push(`阅读位置：重载之后贴到底了（诊断 ${JSON.stringify(a)}）——跨重启没记住 ★`);
      }
      /* 顶端往往落在锚点行**内部**（存了 `delta`），此时"视口里第一整行"是锚点的下一行 ——
         判据放宽到相邻一行，仍然足以区分"还到了那一行"与"贴底/从头开始"。 */
      const drift = typeof a.anchorOffset === 'number' ? a.anchorOffset - b.saved.offset : Number.NaN;
      if (!(Math.abs(drift) <= 1)) {
        bad.push(
          `阅读位置：重载后的锚点行不是存下来的那一行（存 offset=${b.saved.offset}，` +
            `读到 ${a.anchorOffset}，偏差 ${drift}，文本 ${JSON.stringify(a.anchorText)}）★`,
        );
      }
      if (!a.toBottom) {
        bad.push('阅读位置：落在中间却没出现「回到底部」★');
      }
    } else {
      bad.push(`阅读位置：重载后量不到（${a.error}）★`);
    }
  }
  if (!z.saved || z.saved.following !== true) {
    bad.push(
      `阅读位置：点「回到底部」之后位置没有变回"贴底"（诊断 ${JSON.stringify({
        saved: z.saved,
        file: z.file,
        keys: z.keys,
        gap: z.gap,
        toBottom: z.toBottom,
      })}）★`,
    );
  }
  if (z.gap !== null && z.gap > 25) {
    bad.push(`阅读位置：点了「回到底部」还离底 ${z.gap}px ★`);
  }
  // 收尾：把这条记录删掉，免得影响人工复跑
  void z;
}

{
  const a = askCard ?? {};
  if (!a.card) {
    bad.push('提问卡：信封 select 之后转录里没有出现卡片 ★');
  } else {
    if (a.dialog) bad.push('提问卡：不该再弹一个只有「提交」的普通选择框 ★');
    if (a.questions !== 2) bad.push(`提问卡：问题数不对（读到 ${a.questions}）★`);
    if (a.options !== 2) bad.push(`提问卡：选项数不对（读到 ${a.options}）★`);
    if (a.multi !== '可多选') bad.push(`提问卡：多选标记丢了（读到 ${JSON.stringify(a.multi)}）★`);
    if (!a.hasCustom) bad.push('提问卡：没有自由文本输入框 ★');
    if (!a.submit) bad.push('提问卡：没有提交按钮 ★');
    if (a.folds !== 0) {
      bad.push(`提问卡：等回答的那一轮被折起来了（读到 ${a.folds} 行「已完成工作」）★`);
    }
  }
  const reply = (a.replies ?? []).find((r) => r && r.id);
  if (!reply) {
    bad.push('提问卡：提交之后没有发出 ui_reply（回答送不回去）★');
  } else {
    let parsed = null;
    try {
      parsed = JSON.parse(reply.value);
    } catch {
      bad.push(`提问卡：ui_reply 的 value 不是 JSON（读到 ${JSON.stringify(reply.value)?.slice(0, 80)}）★`);
    }
    const answers = parsed?.answers ?? [];
    if (answers.length !== 2) {
      bad.push(`提问卡：回答条数不对（读到 ${answers.length}）★`);
    } else {
      if (answers[0].id !== 'db' || answers[0].selected?.[0] !== '生产库' || answers[0].custom !== '只看不改') {
        bad.push(`提问卡：第一题的回答不对（读到 ${JSON.stringify(answers[0])}）★`);
      }
      if (answers[1].id !== 'files' || (answers[1].selected ?? []).length !== 2) {
        bad.push(`提问卡：多选题没有把两个选项都带上（读到 ${JSON.stringify(answers[1])}）★`);
      }
    }
  }
  if (a.pendingLeft !== 0) {
    bad.push(`提问卡：提交之后还挂着 ${a.pendingLeft} 个待答请求（卡片会一直可点）★`);
  }
}

{
  const o = optimistic;
  if (o.appearMs === null) {
    bad.push('打开会话：点下去到「正在启动 pi…」出现之间什么都没有（用户看到的是点了没反应）★');
  } else if (o.appearMs > 100) {
    bad.push(
      `打开会话：占位标签用了 ${Math.round(o.appearMs)}ms 才出现（要求 <100ms，而 mock 的 tab_create 是 250ms）★`,
    );
  }
  if (o.goneMs === null) {
    bad.push('打开会话：占位标签一直挂着，没有换成真面板 ★');
  }
  if (o.leftovers !== 0) {
    bad.push(`打开会话：还留着 ${o.leftovers} 个占位面板 ★`);
  }
}

{
  const b = bundledUI.before ?? {};
  const o = bundledUI.off ?? {};
  const k = bundledUI.back ?? {};
  if (bundledUI.error) {
    bad.push(`内置插件：${bundledUI.error} ★`);
  } else {
    if (!b.enabled || !b.inject) {
      bad.push('内置插件：默认应当是"开着且已注入"（随包带的功能没理由先去设置里找）★');
    }
    if (!/结构化提问/.test(b.title)) bad.push(`内置插件：标题不对（读到 ${JSON.stringify(b.title)}）★`);
    if (!/GPL/.test(b.license)) bad.push(`内置插件：许可证没显示（读到 ${JSON.stringify(b.license)}）★`);
    if (!/ask_user_question/.test(b.meta)) bad.push(`内置插件：没显示它提供哪些工具（读到 ${JSON.stringify(b.meta)}）★`);
    if (o.enabled !== false || o.inject !== false) bad.push('内置插件：关掉之后界面上还是"开着/已注入"★');
    /* 关掉 pi-ask 之后，配置里**不许再有它**（别的插件开着是正常的：
       随包清单现在有三个 —— 断言"整个清单为空"会在加插件时误报）。 */
    if ((o.enabledInConfig ?? []).includes('pi-ask')) {
      bad.push(`内置插件：关掉之后配置里还留着 pi-ask（读到 ${JSON.stringify(o.enabledInConfig)}）★`);
    }
    if (!/关掉/.test(o.skip ?? '')) {
      bad.push(`内置插件：没说清这次为什么不注入（读到 ${JSON.stringify(o.skip)}）★`);
    }
    if (k.enabled !== true || k.inject !== true) bad.push('内置插件：再打开之后没有回到"开着且已注入"★');
    if (!(k.enabledInConfig ?? []).includes('pi-ask')) {
      bad.push(`内置插件：再打开之后配置里没有 pi-ask（读到 ${JSON.stringify(k.enabledInConfig)}）★`);
    }
  }
}

console.log(bad.length ? `\n❌ ${bad.join('\n❌ ')}` : '\n✅ 全部通过');
process.exit(bad.length ? 1 : 0);
