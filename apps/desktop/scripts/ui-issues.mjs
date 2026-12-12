/**
 * 三项用户报障的**真浏览器复现/回归**（#2 / #4 / #5）。
 *
 * 这三个问题都不是 jsdom 量得出来的：
 *   · #2 末尾思考没被收进回合折叠 + 折叠头插入时虚拟行**重叠**（真实布局与滚动）；
 *   · #4 多行 bash 命令被摘要截成首行、且没有复制入口（真实 DOM 与剪贴板）；
 *   · #5 `write` 没有 `details.patch`，总结卡片上整行没有 diff（真实卡片数据）。
 *
 * 跑法（先起 `pnpm dev`，Vite 在 :5195）：
 *   pnpm --filter @piggy/desktop ui:issues
 *
 * 门禁的每一段都**先在旧实现上变红**再修：第 2 段点开一个折着的回合时，没有 layout
 * effect 重测行高的话 6 个过程行会叠在同一个坐标（实测 66px 重叠）；第 1 段在思考没被
 * 算进过程时折叠头是 disabled；第 3 段在 `write` 没有合成 patch 时卡片上只有路径、没有 +N。
 */
import { chromium } from 'playwright';

const URL = process.argv[2] ?? 'http://localhost:5195';
const bad = [];
const note = (ok, message) => {
  if (!ok) bad.push(message);
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({
  viewport: { width: 1280, height: 860 },
  // #4 的复制按钮要真的写进剪贴板；只断言按钮存在等于没测。
  permissions: ['clipboard-read', 'clipboard-write'],
});
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => {
  pageErrors.push(String(e));
  bad.push(`pageerror: ${String(e).split('\n')[0]}`);
});
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  // Monaco 在 mock 里没有 worker 的噪音不算；其余 error 一律报出来。
  const line = m.text().split('\n')[0];
  if (line.includes('Monaco')) return;
  bad.push(`console.error: ${line}`);
});

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15_000 });
await page.waitForFunction(() => globalThis.__piggyStores, null, {
  timeout: 15_000,
});
await page.waitForTimeout(700);

/** 灌一段 12 轮的会话：每轮都是 `[思考, 正文]`，正是截图里"末尾思考没被收进去"的形状。 */
async function seedInlineReasoning() {
  await page.evaluate(async () => {
    const { useMessages, useTabs, useAppConfig } = globalThis.__piggyStores;
    useAppConfig.getState().setTranscriptDetail('standard');
    const tabId = useTabs.getState().order[0];
    const base = Date.now() - 10_000_000;
    const rows = [];
    for (let t = 0; t < 12; t += 1) {
      const at = base + t * 100_000;
      rows.push({ role: 'user', content: `第 ${t + 1} 轮：检查模块 ${t + 1}`, timestamp: at });
      rows.push({
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: `第 ${t + 1} 轮思考：\n\n` +
              Array.from({ length: 3 }, (_, i) => `检查第 ${i + 1} 个边界条件。`).join('\n'),
          },
          { type: 'text', text: `第 ${t + 1} 轮回答：模块 ${t + 1} 检查完毕。` },
        ],
        timestamp: at + 1_000,
      });
    }
    useMessages.getState().hydrate(tabId, rows);
    await new Promise((r) => setTimeout(r, 700));
    const scroll = document.querySelector('[data-transcript-scroll]');
    scroll.scrollTop = scroll.scrollHeight;
  });
  await page.waitForTimeout(300);
}

/* ── 1. #2 末尾思考必须收进「已完成工作」：折叠时藏起，展开后回来 ── */
await seedInlineReasoning();
const folded = await page.evaluate(() => {
  const fold = document.querySelector('[data-turn-fold]');
  return {
    foldCount: document.querySelectorAll('[data-turn-fold]').length,
    thinkingRows: document.querySelectorAll('[data-thinking-row]').length,
    expandable: fold?.querySelector('.pg-turnfold-head')?.getAttribute('data-expandable') === 'true',
    disabled: fold?.querySelector('.pg-turnfold-head')?.disabled === true,
    text: document.querySelector('[data-transcript-scroll]')?.textContent ?? '',
  };
});
note(folded.foldCount > 0, '#2 没有回合折叠头可断言');
note(folded.expandable && !folded.disabled, '#2 只有 [思考, 正文] 的一轮折叠头不可点（思考没被算成过程）');
note(folded.thinkingRows === 0, `#2 折叠时还有 ${folded.thinkingRows} 行思考露在折叠外`);
note(folded.text.includes('检查完毕'), '#2 折叠把最终回答一起藏掉了');

await page.locator('[data-turn-fold] .pg-turnfold-head').first().click();
await page.waitForTimeout(250);
const unfolded = await page.evaluate(() => ({
  thinkingRows: document.querySelectorAll('[data-thinking-row]').length,
  text: document.querySelector('[data-transcript-scroll]')?.textContent ?? '',
}));
note(unfolded.thinkingRows > 0, '#2 展开回合后最终回答里的思考没有回来');
note(unfolded.text.includes('轮思考'), '#2 展开后思考行不可见');

// 再折回去，回到"贴底、折叠"的现场，供第 2 段采样。
await page.locator('[data-turn-fold] .pg-turnfold-head').first().click();
await page.waitForTimeout(200);
await page.evaluate(() => {
  const scroll = document.querySelector('[data-transcript-scroll]');
  scroll.scrollTop = scroll.scrollHeight;
});
await page.waitForTimeout(250);

/* ── 2. #2 的"有概率重叠"：展开一个折着的回合，后续行必须在同一帧被推开 ──
   这一段**重新加载页面**再灌数据：上一段遗留的虚拟化尺寸缓存/折叠记忆会让行高
   一开始就是对的，测不到"从折叠到展开"的那一帧。
   旧实现里展开的那一下只是删掉了 `plan.folded`，虚拟化器对之前 0 高的过程行仍用
   旧 `top` 渲染；ResizeObserver 要等画完才回报，于是 6 个过程行**全部叠在同一个
   坐标**上（用户说的"图表/卡片重叠"）。这里用两轮会话把目标轮与后续行都放进
   视口，点开后 4ms 采样，任何可见行相交超过 1px 都算失败。 */
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15_000 });
await page.waitForFunction(() => globalThis.__piggyStores, null, { timeout: 15_000 });
await page.waitForTimeout(500);
await page.evaluate(async () => {
  const { useMessages, useTabs, useAppConfig } = globalThis.__piggyStores;
  useAppConfig.getState().setTranscriptDetail('standard');
  const tabId = useTabs.getState().order[0];
  const at = 1_000;
  const rows = [{ role: 'user', content: '目标轮：读文件、跑命令、再总结', timestamp: at }];
  for (let i = 0; i < 6; i += 1) {
    rows.push({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `目标轮思考 ${i + 1}：\n\n` + Array.from({ length: 4 }, (_, k) => `第 ${k + 1} 行细节。`).join('\n') },
        { type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: `echo step ${i + 1}` } },
      ],
      timestamp: at + 1_000 + i * 1_000,
    });
    rows.push({
      role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash',
      content: [{ type: 'text', text: `step ${i + 1} done\nmore output` }], isError: false,
      timestamp: at + 1_500 + i * 1_000,
    });
  }
  rows.push({ role: 'assistant', content: [{ type: 'text', text: '目标轮回答完成。' }], timestamp: at + 8_000 });
  rows.push({ role: 'user', content: '后续第 1 轮', timestamp: at + 10_000 });
  rows.push({ role: 'assistant', content: [{ type: 'text', text: '后续第 1 轮回答。' }], timestamp: at + 11_000 });
  rows.push({ role: 'user', content: '后续第 2 轮', timestamp: at + 20_000 });
  rows.push({ role: 'assistant', content: [{ type: 'text', text: '后续第 2 轮回答。' }], timestamp: at + 21_000 });
  useMessages.getState().hydrate(tabId, rows);
  await new Promise((r) => setTimeout(r, 800));
});
const expandOverlap = await page.evaluate(async () => {
  const scroll = document.querySelector('[data-transcript-scroll]');
  const head = () => document.querySelector('.pg-turnfold-head');
  /* 手动开合记忆可能让这一轮默认是开着的（第 1 段点过折叠头，hydrate 后行 id 可能复用）。
     先确保它折着——"从折到开"才是要复现的那一帧。 */
  if (head()?.getAttribute('aria-expanded') === 'true') {
    head().click();
    await new Promise((r) => setTimeout(r, 300));
  }
  const foldCount = document.querySelectorAll('.pg-turnfold-head').length;
  const before = head()?.getAttribute('aria-expanded') ?? null;
  const overlaps = () => {
    const sr = scroll.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.pg-vrow')]
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { index: +el.dataset.index, top: r.top, bottom: r.bottom, height: r.height };
      })
      .filter((r) => r.height > 1 && r.bottom > sr.top + 1 && r.top < sr.bottom - 1)
      .sort((a, b) => a.top - b.top);
    const bad = [];
    for (let i = 1; i < rows.length; i += 1) {
      const overlapPx = rows[i - 1].bottom - rows[i].top;
      if (overlapPx > 1) {
        bad.push({ overlapPx: +overlapPx.toFixed(1), rows: [rows[i - 1].index, rows[i].index] });
      }
    }
    return bad;
  };
  /* MutationObserver 的回调在 React commit 之后、ResizeObserver 之前跑：
     正是旧实现"过程行已经展开、虚拟化器还没重测"的那一帧。 */
  const mutations = [];
  const mo = new MutationObserver(() => {
    const bad = overlaps();
    if (bad.length > 0) mutations.push(...bad);
  });
  const sampled = [];
  let stop = false;
  const sample = () => {
    sampled.push(...overlaps());
    if (!stop) setTimeout(sample, 4);
  };
  setTimeout(sample, 4);
  /* 先挂 observer 再点：React 19 对 discrete event 可能同步 flush，等 click 返回
     再 observe 就会漏掉 commit 后的第一次回调。 */
  mo.observe(scroll, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'data-open'] });
  head()?.click();
  await new Promise((r) => setTimeout(r, 900));
  mo.disconnect();
  stop = true;
  const after = head()?.getAttribute('aria-expanded') ?? null;
  return { mutations, sampled, foldCount, before, after };
});
note(expandOverlap.foldCount > 0 && expandOverlap.before === 'false', `#2 第 2 段前置不成立（foldCount=${expandOverlap.foldCount}, before=${expandOverlap.before}）`);
note(expandOverlap.after === 'true', '#2 点折叠头没有展开（这一段没测到东西）');
note(expandOverlap.mutations.length === 0, `#2 展开回合 commit 后可见行重叠：${JSON.stringify(expandOverlap.mutations.slice(0, 3))}`);
note(expandOverlap.sampled.length === 0, `#2 展开回合后可见行重叠：${JSON.stringify(expandOverlap.sampled.slice(0, 3))}`);
/* ── 3. #5 write 的 diff + #4 多行命令 ── */
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.dv-tab', { timeout: 15_000 });
await page.waitForFunction(() => globalThis.__piggyStores, null, { timeout: 15_000 });
await page.waitForTimeout(500);
await page.evaluate(async () => {
  const { useMessages, useTabs, useAppConfig } = globalThis.__piggyStores;
  useAppConfig.getState().setTranscriptDetail('standard');
  const tabId = useTabs.getState().order[0];
  const command = 'cd /c/Users/wxk6b/Documents/Project/cmplogadmin\nmvn -q test-compile\necho test-compile done, exit=$?';
  const rows = [
    { role: 'user', content: '生成 DTO 并编译', timestamp: 1_000 },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'src/dto/AsyncTaskDTO.java', content: 'class A {\n  int x;\n}\n' } },
        { type: 'toolCall', id: 'w2', name: 'write', arguments: { path: 'src/test/AsyncTaskDTOTest.java', content: 'class T {\n  void t() {}\n}\n' } },
        {
          type: 'toolCall',
          id: 'e1',
          name: 'edit',
          arguments: { path: 'src/dto/AsyncTaskDTO.java', edits: [{ oldText: 'int x;', newText: 'int x = 1;' }] },
        },
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command } },
      ],
      timestamp: 2_000,
    },
    { role: 'toolResult', toolCallId: 'w1', toolName: 'write', content: [{ type: 'text', text: 'Successfully wrote to src/dto/AsyncTaskDTO.java' }], isError: false, timestamp: 2_100 },
    { role: 'toolResult', toolCallId: 'w2', toolName: 'write', content: [{ type: 'text', text: 'Successfully wrote to src/test/AsyncTaskDTOTest.java' }], isError: false, timestamp: 2_200 },
    {
      role: 'toolResult',
      toolCallId: 'e1',
      toolName: 'edit',
      content: [{ type: 'text', text: 'Applied 1 edit' }],
      details: {
        patch: ['--- src/dto/AsyncTaskDTO.java', '+++ src/dto/AsyncTaskDTO.java', '@@ -1,3 +1,3 @@', ' class A {', '-  int x;', '+  int x = 1;', ' }', ''].join('\n'),
      },
      isError: false,
      timestamp: 2_300,
    },
    { role: 'toolResult', toolCallId: 'b1', toolName: 'bash', content: [{ type: 'text', text: 'test-compile done, exit=0' }], isError: false, timestamp: 2_400 },
    { role: 'assistant', content: [{ type: 'text', text: '完成。' }], timestamp: 2_500 },
  ];
  useMessages.getState().hydrate(tabId, rows);
  await new Promise((r) => setTimeout(r, 800));
});
await page.waitForTimeout(250);

const card = await page.evaluate(() => ({
  rows: [...document.querySelectorAll('.pg-cf-row')].map((el) => ({
    text: el.textContent ?? '',
    title: el.getAttribute('title') ?? '',
  })),
  error: document.querySelector('[data-changed-files]')?.textContent ?? '',
}));
const dto = card.rows.find((r) => r.text.includes('AsyncTaskDTO.java'));
const test = card.rows.find((r) => r.text.includes('AsyncTaskDTOTest.java'));
note(!!dto && dto.text.includes('+4') && dto.text.includes('-1'), `#5 write+edit 同路径没有聚合行数：${dto?.text}`);
note(!!test && test.text.includes('+3'), `#5 write 新建文件没有显示 +N：${test?.text}`);
note(!dto?.title.includes('没有差异信息'), '#5 write 的文件仍被标成"没有差异信息"');

// 展开回合并打开 bash 行：完整命令 + 复制
await page.locator('[data-turn-fold] .pg-turnfold-head').first().click();
await page.waitForTimeout(250);
await page.locator('[data-tool-row][data-tool="bash"] [data-disclosure-row]').click();
await page.waitForTimeout(200);
const commandBlock = await page.evaluate(() => {
  const block = document.querySelector('[data-command-block]');
  return {
    text: block?.querySelector('.pg-commandblock-pre')?.textContent ?? '',
    copyLabel: block?.querySelector('.pg-commandblock-btn')?.getAttribute('aria-label') ?? '',
  };
});
note(commandBlock.text.split('\n').length === 3, `#4 展开后命令只剩 ${commandBlock.text.split('\n').length} 行：${JSON.stringify(commandBlock.text)}`);
note(commandBlock.copyLabel === '复制完整命令', '#4 没有独立的复制命令入口');
await page.locator('[data-command-block] .pg-commandblock-btn').click();
const copied = await page.evaluate(() => navigator.clipboard.readText());
note(copied === commandBlock.text, '#4 复制出来的不是完整命令');

// 打开 write-only 文件的 diff 页：要能画、要说明"没有旧内容"
await page.locator('[data-changed-files] .pg-cf-row').filter({ hasText: 'AsyncTaskDTOTest.java' }).click();
await page.waitForTimeout(600);
const diff = await page.evaluate(() => {
  const root = document.querySelector('[data-diffview]');
  return {
    exists: !!root,
    note: root?.querySelector('[data-diff-note="write"]')?.textContent ?? '',
    added: root?.querySelectorAll('.pg-fd-line.pg-fd-add').length ?? 0,
    total: root?.querySelector('[data-diff-total]')?.textContent ?? '',
  };
});
note(diff.exists, '#5 点 write-only 行没有打开 diff 页');
note(diff.note.includes('write 写入'), '#5 合成 diff 没有如实说明"没有旧内容"');
note(diff.added > 0 && diff.total.includes('+3'), `#5 write-only diff 没画出内容：${JSON.stringify(diff)}`);

await page.screenshot({ path: '/tmp/piggy-ui-issues.png' });
await browser.close();

if (pageErrors.length) note(false, `页面异常 ${pageErrors.length} 条`);
if (bad.length > 0) {
  console.error(`\n✗ ui:issues 失败 ${bad.length} 条：`);
  for (const line of bad) console.error(`  · ${line}`);
  process.exitCode = 1;
} else {
  console.log('✓ ui:issues 全绿：末尾思考折叠、展开无行重叠、write diff、完整命令与复制');
}
