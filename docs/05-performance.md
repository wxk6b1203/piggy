# 05 · 性能与资源优化专章（内存 / CPU / GPU）

> 上游：[01-architecture.md](01-architecture.md)、[04-frontend-design.md](04-frontend-design.md)、[02-pi-rpc-integration.md](02-pi-rpc-integration.md)

性能是 Piggy 的一等需求（00 G3/G4）。本文给出：预算表（§2）、每条预算对应的机制（§3–§5）、测量与回归方法（§6）。

## 1. 资源画像（现实约束）

| 项 | 当前量级 | 来源 |
|---|---|---|
| pi worker（Node 进程） | 空闲 RSS：约 133MB（`-ne` 零扩展）、139MB（+ Piggy 注入的 bridge/守卫/3 个内置插件）、193MB（+ 本机用户已装扩展）；流式中更高 | 2026-12-15 本机 macOS、pi 1.10.0，`ps` 进程树实测 |
| WebView 基线 | 平台 System WebView 的开销（随平台与系统版本变化，未单独测量） | 系统 WebView |
| 事件速率 | `message_update` 可达数百~数千条/秒（逐 token） | 02 §4.2 |
| 长会话 | 数千~上万条消息，单消息可含大 diff / 长输出 | session-format |
| 打开会话的启动成本 | 11.13MB 会话：起进程 + `get_state` ≈ 484ms；其中 pi 裸启动 236ms、用户扩展 +209ms | §5.6b |

结论：**最大内存变量 = 活跃 worker 数（以及用户安装的扩展）；最大 CPU 变量 = 事件处理路径上的每条开销**。两者都必须被结构性约束，而非尽力而为。按 pi 1.10.0 实测，§2 的 `≤130MB/worker` 验收线已低于当前实际值（133–193MB），需要重新校准。

## 2. 预算表（验收线）

| 指标 | 预算 | 当前校验 | 对应机制 |
|---|---|---|---|
| 应用空载 RSS（0 worker） | < 150MB（含 WebView） | 人工（未接自动门禁） | §4.1 回收、无轮询 |
| 每增 1 活跃 tab（worker） | 增量 ≤ 130MB | 人工；pi 1.10.0 实测 133–193MB，**已超线、待校准** | §4.2 上限 |
| Monaco 按需加载后增量 RSS | ≤ 60MB（含 workers；未加载时 = 0） | `ui:startup` 第 10 段本地断言堆增长 ≤ 40MB（8 个预览标签；非 CI） | 10 §2.3 实例池 + 懒加载 |
| 空载 CPU | < 1%（无动画时 ≈ 0%） | 人工（前端无待续 rAF/定时器） | §3.1 无轮询、§5.4 |
| 流式期间主进程 CPU | < 10% | 未单独断言（perf S1 以帧率/longtask 代理） | §3.2/§3.3 |
| 流式期间 UI 帧率 | ≥ 55fps（录制判定） | perf S1 门禁：fps ≥ 45、longtask ≤ 3（headless 保守下限）；本机 perf-lite 实测 57fps / 0 longtask | 04 §4 |
| 键入到渲染延迟 | < 16ms | 人工 | 04 §7 |
| 冷启动到可交互 | < 2s（SSD，无 worker） | 人工；打开会话另见 §5.6b | §4.1 会话列表零进程 |
| 打开 1 万条消息会话 | < 1.5s 首屏，滚动 55fps+ | perf S3：hydrate < 1500ms、滚动 longtask ≤ 3；本机 perf-lite 实测 hydrate 34ms / 1 longtask | 04 §4.5、§5.1 |
| 标签页切换 | < 100ms | 人工 | §4.3 |
| 泄漏 | 30 分钟持续流式，WebView RSS 增幅 < 5% | perf S6：20s 空闲 JS heap 漂移 < 5%（浏览器可测子集） | §3.3 字符串策略、§5.2 |

`perf-run.mjs` 的预算断言只覆盖浏览器可测子集（S1–S6，见 §6.2/§6.3），超线 `exit 1`。RSS/CPU/冷启动/键入延迟/标签切换仍是设计验收线，靠人工测量，不是自动门禁；worker RSS 线在重新校准前不应视为“已达标”。

## 3. CPU：事件路径削减

### 3.1 零轮询架构

- 一切状态由事件驱动（pi 事件 / fs watcher / 状态机迁移）；**前端禁止任何 `setInterval` 轮询**（eslint 同时禁裸调用与 `window.setInterval`，08 §4）；
- 全应用唯一的全局周期任务：空闲回收计时器（每 60s 一 tick，O(worker 数)）；另有每个流式 worker 的 16ms 合帧 tick，仅在流式期间存在。

### 3.2 Rust 合帧器（第一道削峰）

见 03 §2.6。关键决策与理由：

- **delta 合并、非 delta 直通**：`text`/`thinking`/`toolcall` 类 delta 是高频小载荷，合并无信息损失（顺序保持）；生命周期类事件低频且驱动状态迁移，合并反而增加延迟与语义风险；
- **16ms 窗口**：对齐显示帧率；窗口内多个 delta 拼接为单帧字符串（一次 IPC 序列化）；`usage` 取最新值搭车；
- **块边界立即冲刷**：`text_end`/`toolcall_end` 等边界事件触发冲刷，避免“块已结束但文本还压在帧里”的视觉滞后；
- **效果**：IPC 消息量从 token 速率（N 千/s）降到 ≤60/s；JSON 序列化次数同比例下降；前端事件循环压力与输出速率解耦。

### 3.3 前端瞬态通道（第二道）

04 §4：帧 → `applyFrame` → 写进**流式那一行**的 `live` 槽位。要点（CPU 视角）：

- 写入只碰 `pendingId` 那一行；行 id 与 `ids` 身份不变，转录本体与虚拟化器**不重渲染**；
- 槽位里是字符串追加，块边界（`*_start`）才建节点 → 没有 DOM 重建；
- 后台 tab 的帧也进 store（只累积字符串、不触发布局），切回来不丢字；
- 帧是宿主加工后的受信结构（Rust 合帧器 ↔ TS `Frame` 类型），帧路径上不做逐帧 zod 深校验。

### 3.4 React Compiler

- 全组件自动 memoization；配合 zustand selector 订阅，消息提交只渲染受影响行；
- 转录行组件保持“输入少而稳”（协议对象引用稳定 + UI 态分离）；render 中不读模块级可变状态（04 §3.3）。

### 3.5 Markdown 预算

- **流式**：增量解析，未冻结的尾部块固定为 2 个（`UNSTABLE_TAIL_BLOCKS = 2`），冻结块连 React 元素一起复用；**转正**时整段解析一次（04 §5.1）；
- 流式中的围栏代码块**不上色**、不自动折叠（`CodeBlock` 的 `streaming`），块结束后补高亮；
- Shiki 语言包 LRU ≤ 16、进入视口才高亮（IntersectionObserver；04 §5.2）；只动态 import 需要的语言，不打包全量。

## 4. 内存：worker 与数据治理

### 4.1 空闲回收（最有效的一条）

worker 处于 `Ready` 且 `last_activity` 超过 `idleTimeoutMin`（默认 10min，可配 0=永不）→ 优雅退出；tab 保留会话指针与游标。再次交互时透明唤醒：respawn + `switch_session` + 游标补齐 + 前端只重载尾页（02 §7.5、03 §2.19）。回收只看空闲时长、不区分前后台；Fleet lane 复用同一 registry worker 与上限（06 §3.4）。

### 4.2 并发上限

`maxWorkers` 默认 8（clamp 1–64）。存活 worker 数（`Spawning`/`Ready`/`Busy`）超限时，`tab_create` 报 `MAX_WORKERS`；前端提示并建议回收最闲 worker（一键执行 `tab_sleep_idlest`，成功后重试一次）。Fleet lane 同样计入上限；容量不足时 Fleet 进入容量等待与重试，而不是越过上限（06 §3.4）。

### 4.3 标签页内存策略

- 非活动 tab：dockview 把面板 DOM 从文档摘掉（`isConnected=false`，不参与布局/绘制），组件树与 store 数据保留；Monaco 实例由实例池按可见性与 LRU 回收（§5.5、10 §2.3）；
- 休眠：worker 被回收后 tab 保留会话指针与游标；发送或激活时 `wakeIfNeeded` 透明唤醒并只重载尾页（03 §2.19）。当前**没有手动休眠入口**：只有空闲回收，以及超上限时的一键回收最闲（`tab_sleep_idlest`）；`session.sleep` 死绑定已删除；
- 打开会话走分页读（至少 50 行且覆盖至少 5 轮，上限 300 行 / 1 MiB），store 只保留当前窗口与必要的索引（03 §2.19）。

### 4.4 数据结构纪律

- messagesStore normalized（`byId`/`ids`/`keys`/`toolCalls`/`toolResults`），共享引用而非拷贝；
- Rust 侧有界缓冲：stderr 环形缓冲（尾部 256 行）、stdin 通道（64）、合帧缓冲（16ms 冲刷）；pending 请求在响应/超时/进程退出时清理；
- 渲染上限：代码块默认折叠（>40 行）、最多渲染 4000 行；diff 最多渲染 5000 行（`MAX_RENDERED_LINES`）；写工具合成的 diff 最多 20,000 行；
- 行内展开态按 `tabId` 在 `lib/rowMemory` 做 LRU，标签关闭时清空；阅读位置按“会话文件 + 字节偏移”存 localStorage（最多 200 个会话，`lib/readingPosition`）。

### 4.5 大载荷

- bash 超长输出由 pi 截断（`truncated` / `fullOutputPath`，02 §3.2），GUI 在 bash 面板提示输出已截断；
- diff 与代码块按 §4.4 的行数预算截断/折叠，不把整段超大文本塞进 DOM；
- 图片不走协议内联 base64 大字符串进入 React state：`fs_image_data` 返回 data URL 后按对象缓存为 Blob URL（`WeakMap`，不重复解码；04 §5.3）；`assetProtocol` 已移除（08 §6）。

## 5. GPU 与渲染合成

### 5.1 合成器友好

- 动效与过渡以 `transform`/`opacity` 为主（折叠、滑入、shimmer、运行指示），不使用布局属性动画；
- 预览滚动条（TurnRail）自绘、`transform` 定位，不引入模拟滚动库；主转录用原生滚动 + 虚拟化；
- 运行指示与加载动画由 CSS 驱动，不用 JS 定时器；空闲态无持续 rAF。

### 5.2 绘制面积控制

- 转录行/轨迹行 `content-visibility: auto` + `contain-intrinsic-size`（展开的思考行临时改为 `visible`）；虚拟化 overscan：转录 6 行、TurnRail 8；
- 主题色一律 CSS 变量（换主题零重排）；antd 通过 ConfigProvider algorithm/token 跟随主题，不使用 antd `Splitter`（04 §6）；Modal/Drawer 的 mask blur 保持默认关闭（04 §6）。

### 5.3 WebView 配置

- 使用 Tauri 2 平台默认 WebView 配置：`tauri.conf.json` 未启用透明窗口、未覆盖标题栏样式；未注入 WebView2/WebKit 平台安全或 GPU 开关；
- CSP 见 08 §6：WebView 不需要外网，LLM 请求都发生在 pi 进程；
- Linux（webkitgtk）按 00 NG5 降为 P2 承诺，不在预算门禁内。

### 5.4 能耗

- 空闲态无持续 rAF/定时器、无动画时零重绘（前端零轮询；Rust 仅 60s 回收检查）；
- 空闲回收直接停掉 Node 进程空转（对笔记本电池友好；选 Tauri 的动因之一，01 §3.1）。

### 5.5 编辑器与重资产分块

- Monaco（core + 59 个编辑器贡献 + 两个 worker + 按需语言）为独立异步 chunk，首次打开文件预览或设置 JSON 编辑器才加载：当前构建产物 ≈1.1MB gzip（语言包按需另计），预算 ≤ 2MB gzip（10 §2.2）；未加载时 = 0；
- Monaco 模块单例（`monaco-setup` 只 import 一次）+ 实例池：**可见才创建、隐藏不销毁、LRU 保留水位 6**（`MAX_LIVE_EDITORS`，10 §2.3）。每实例约 0.5–1.5MB JS 堆 / ~70ms，真正要防的是“标签数量把实例数堆起来”；
- 聊天内嵌 diff 用自绘轻渲染，不实例化 Monaco（10 §2.1）；Shiki 语言包 LRU 策略同 §3.5；
- xterm 动态 import，底部面板打开才加载；终端与 bash 两个 pane 都保持挂载（切 pane 用 `hidden` 保活 shell），**关闭面板**才卸载并 `dispose` + `pty_close`；xterm scrollback 5000。

### 5.6 打开会话的时间构成

等待的大头是 pi 自己的启动与用户安装的扩展；Piggy 不替用户禁用扩展（那会让工具凭空消失），要快只有用户按需停用重扩展，或把等待遮住/挪走。打开路径上我们做了三件事：

1. **第一帧反馈（乐观 UI）**：点击后立刻画一个 `session:pending:*` 占位标签（“正在启动 pi…”），`tab_create` 返回后换真面板；占位不进布局持久化。用户立刻看到反馈，真机总时长不变；
2. **游标初始化挪到后台**：`get_entries(None)` 只为拿 `leafId`（崩溃恢复优化的游标），由 `spawn_cursor_init` 在后台补，不挡打开（03 §2.7）；
3. **握手不持 registry 锁**：`create_tab` 拆成“锁内 spawn → 锁外握手 → 锁内记账”，慢启动不再让别的标签命令一起卡住（契约 C15 量抢锁等待）。

为什么不再做进程预热：见 §5.7。

### 5.6b 当前基线（2026-12-15，macOS，pi 1.10.0，11.13MB 会话）

工具：`pnpm --filter @piggy/desktop pi:cost`（可复现；诊断工具，不是门禁）。

| 段 | 实测 | 谁的 |
|---|---|---|
| pi 裸启动（`-ne`，零扩展） | 236 ms | pi（地板） |
| + 用户已装扩展 | 445 ms（扩展贡献 209ms；pi-subagents +92 等） | 用户配置 |
| + piggy-bridge / 再加守卫（仍加载用户扩展） | 430 / 423 ms（与上一行同量级，说明我们注入的扩展没有可见增量） | 我们 |
| 起进程 + `get_state`（含 11.13MB 会话） | **484 ms** | pi（打开会话的主要等待） |
| 游标初始化 `get_entries(None)` | 45 ms（回包 10.90MB / 1069 条；已在后台） | 我们（不挡打开） |

脚本不覆盖尾页 `session_page` + 轮廓 `session_outline`（Rust 直读文件）与前端 store→首屏渲染两段，它们不在该基线内。每个会话是独立进程，首条命令承担启动成本；扩展是启动时间的大头，且来自用户配置。

### 5.7 已删除：预热 worker 与共享槽

预热 worker（空闲时预启 `--no-session` 进程、开 tab 时 `switch_session` 复用）与 `TabSlot` 共享槽已删除，**当前不存在进程池或跨会话复用**：一个 tab 一个独立进程，`tab_id` 在 spawn 时写死。删除依据：Windows 上实测复用确实更快，但收益落在已被乐观占位遮住的“打开会话”窗口、且启动后的第一个会话永远吃不到；代价是约 200MB 常驻与进程池/会话切换的复杂度。随能力一起删除的还有：`warm_worker`/`warmWorkerSupported` 配置与设置项、契约用例 C16、`TabSlot` 与 `frames_follow_a_rebind` 用例（03 §2.7、15 规矩 137）。

## 6. 测量与回归

### 6.1 工具链

| 目标 | 工具 / 命令 | 说明 |
|---|---|---|
| 性能场景与预算门禁 | `pnpm --filter @piggy/desktop perf:lite` / `perf`（`apps/desktop/scripts/perf-run.mjs`） | Playwright Chromium headless + mock IPC；断言失败 `exit 1`；结果写 `apps/desktop/perf-results/*.json` |
| 打开会话耗时 | `pnpm --filter @piggy/desktop pi:cost [会话文件]` | 分段计时；诊断不是门禁；基线见 §5.6b |
| 真布局/交互门禁 | `pnpm --filter @piggy/desktop ui:startup`、`ui:issues`、`ui:debug -- --strict` | 需 `pnpm dev` + 系统 Chrome；只在本地/发布前跑，不在 CI |
| 真机探针 | `cd apps/desktop/src-tauri && cargo test -- --ignored`、`node apps/desktop/scripts/pi-plugin-probe.mjs`、`pnpm --filter @piggy/desktop pi:guard-combo`、`bundle:check` | 真实环境/真实产物核对 |
| 手工 | Chrome/Playwright DevTools（Performance/Memory）、React DevTools Profiler | RSS、CPU、长帧的人工核对 |
| 缺口 | 无 worker RSS/CPU 采样面板、无 `cargo bench` 基线、无趋势入库/自动开 issue | 见 09 §7 |

### 6.2 场景库（perf-run 固定剧本）

- **S1 单会话长流式**：全量 20s / lite 8s 灌帧；rAF 计帧率 + longtask；断言 fps ≥ 45、longtask ≤ 3；
- **S2 8 tab 并发流式（`S2-8tab-stream`）**：5s 灌帧；longtask ≤ 3。注意当前 runner 只对默认 tab 灌帧，**没有真正创建 8 个 tab**；
- **S3 万条消息会话打开与滚动**：hydrate 10k + 10 次滚动；断言 hydrate < 1500ms、longtask ≤ 3；
- **S4 100 组工具执行事件**（start/end 成对）：settle < 500ms；
- **S5 崩溃恢复**：crashed → resync，渲染消息 ≥ 1；
- **S6 空载泄漏**：20s JS heap 漂移 < 5%（无 `performance.memory` 则跳过）。

场景跑在 mock IPC 底座上、时长按 CI 预算缩短（S6 只观察 20s），不等同于真机多标签/长时运行；这些仍需人工补测。

### 6.3 CI 冒烟

- `.github/workflows/ci.yml` 的 `perf-lite` 作业：PR 必跑 `node apps/desktop/scripts/perf-run.mjs --lite`（S1/S3 缩短版），上传 `perf-lite-results` 保留 7 天；
- `.github/workflows/perf-nightly.yml`：每日 UTC 20:00 + 手动 dispatch，跑全量 S1–S6，上传 `perf-results-<run_id>` 保留 30 天；
- 断言失败 `exit 1`；**当前没有**趋势库、没有“回归 >10% 自动开 issue”，产物仅留在 Actions artifacts。本机 2026-12-13 的 `perf:lite`：S1 57fps / 0 longtask；S3 hydrate 34ms / 1 longtask。

### 6.4 观测落盘（docs/21 §8 C1–C2 的落地）

三个落点，都不增加运行时耦合：

| 落点 | 内容 | 谁写 | 什么时候 |
|---|---|---|---|
| `pi:frame:<tab>` / `pi:commit:<tab>` 的 `seq` + `t` | 单调序号 + 墙钟毫秒 | `pi/coalesce.rs::stamp`（帧与提交共用一个计数器） | 每帧 / 每次提交 |
| `~/.piggy/traces/requests.jsonl` | 每轮一行：tab / 会话文件 / cwd / 权限档 / model / provider / thinkingLevel / 工具名 / `systemHash` | `pi_prompt` 命令（发消息前；额外一次 `get_state`，best-effort） | 每次发 prompt |
| `~/.piggy/traces/system/<hash>.json` | 会话文件开头 1MB 里第一条 `role:"system"` 的原文（内容寻址，同一份只写一次） | `sessions/reqlog.rs` | 同上（哈希未见过时） |

- 用途：排障时回答“这一轮模型到底看到了什么模型/工具/提示词”（pi 没有 `request/header` 事件，只能宿主补）；配合 `seq/t` 可算首字延迟与每步耗时；
- **写失败不影响发消息**：调用点均为 best-effort（`let _ = ...`）；这是诊断数据，不是业务状态；
- 清理：整个 `~/.piggy/traces/` 可随时删；不参与启动、不进 `config.json`；
- 会话统计缓存（`sessions/stats_cache.rs`）：`pi_get_session_stats` 是 pi 侧的全量重扫，按**会话文件大小**缓存（追加式文件，大小只增 → 没变就是没变），上限 32 份，超限整表清空，只缓存成功结果。它把“没新消息时的重复刷新”从 O(n) 降到 O(1)，但不能替代投影化（docs/21 §8 C3 仍未做）。

### 6.5 反模式黑名单（评审速查）

`setInterval` 轮询 / 每帧 setState / 完整 Markdown 每帧重解析 / antd 进转录子树 / 无界缓冲 / 动画 layout 属性 / 全量 Shiki 打包 / Monaco 全语言打包与无 dispose 挂载 / 大 base64 图片进 React state 或 DOM / 键盘事件里做重计算。
