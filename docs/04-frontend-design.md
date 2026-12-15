# 04 · 前端架构与渲染分帧设计

> 上游：[01-architecture.md](01-architecture.md)、[03-module-design.md](03-module-design.md) · 下游：[05-performance.md](05-performance.md)、[07-keybindings-and-commands.md](07-keybindings-and-commands.md)

"分帧"在前端有两层含义，本文统一定义并给出机制：

1. **协议分帧**：Rust 合帧器把 token 级 delta 合并为 ≤60Hz 的帧（02 §5、05 §3.2）——控制事件到达率；
2. **渲染分帧**：帧只写 `messagesStore` 里**流式那一行**的 `live` 槽位（不触碰 React state），由 `pi:commit` 负责边界与结构提交；任何一帧的工作量都有上界，与会话长度、输出速率解耦。

## 1. 工作区（Workspace）与布局设计

布局采用"双视图轨 + 主编辑区 + 底部面板"的心智模型，但编辑区放的是**会话**而不是文件；窗口没有自绘标题栏，也没有横贯底部的状态栏（窗口级状态行在 Composer 下方的 dock，§1.2）。

### 1.1 布局骨架

```
┌──────────┬──────────────────────────────────────────────┬──────────┐
│ 左侧栏    │ 编辑区（dockview）                             │ 右侧栏    │
│ 品牌行    │ ┌ Tab: 会话A ● │ 会话B │ 设置 │ ✦ 预览 ┐       │ 内容      │
│ 新会话    │ ├──────────────────────────────────────────────┤ │ 文件/统计 │
│ 搜索      │ │ SessionWorkspace                             │ │ 通知      │
│ 工作区分组 │ │  SessionHead · 对话|轨迹                      │ │（折叠时   │
│ 会话列表  │ │  Transcript + RunningStatus + TurnRail        │ │ 只剩 40px │
│          │ │  TodoPanel / QueueDock + Composer + 状态行 dock │ │ 图标轨）   │
│ 设置      │ ├──────────────────────────────────────────────┤ │          │
│          │ │ BottomPanel：终端 | bash（默认收起）           │ │          │
└──────────┴──────────────────────────────────────────────┴──────────┘
折叠左侧栏时保留 56px SidebarRail（品牌标 / 新建 / 设置）；右侧 40px 图标轨常驻。
```

### 1.2 区域定义

| 区域 | 默认与几何 | 内容 | 折叠语义与入口 |
|---|---|---|---|
| 左视图轨（`SidebarRail`） | **仅在左侧栏折叠态出现**；宽 **56px**（24px 图标列 + 左右各 16px） | 品牌标（点击展开，hover 换成面板图标）+ 新建会话 + 底部设置 | 左侧栏折叠态唯一的展开出口；没有常驻左轨（左栏只有会话视图，轨道上没有可切换的东西） |
| 左侧栏 | **展开**；Panel `defaultSize=20%` / `min=13%` / `max=38%` | 见 §1.5 | `Cmd+B`、品牌行「收起侧栏」；折叠 = 整条 Panel 卸载、`SidebarRail` 出现 |
| 主工作区 | dockview（tab 组 / split / 拖拽）；Panel `minSize=40%` | tab 面（§1.3）与 tab 内容；**零面板时**显示 `<EmptyEditor/>`（水印 + 基础快捷键 + 中央入口，动作与键位来自命令注册表） | 不可折叠 |
| 底部面板 | 默认**收起**；打开时 `defaultSize=35%` / `min=12%` / `max=75%` | `BottomPanel` 两个 pane：**终端**（默认，xterm.js + PTY）/ **bash**（pi 的 bash 工具） | `Ctrl+\``（终端）、`Cmd+J`（bash）、会话头部终端图标；关闭 = 面板卸载并回收 PTY（§1.7） |
| 右视图轨（`.pg-rightrail`） | **常驻**（展开与折叠都在）；宽 **40px** | 开合开关、文件、统计、通知（未读圆点 `--pg-accent`）；Fleet 入口由 `SHOW_FLEET_ENTRY=false` 隐藏 | 右栏折叠态唯一的出口；与左轨不同，右轨两侧都在 |
| 右侧栏 | **展开**；Panel `defaultSize=18%` / `min=13%` / `max=34%`；`collapsible`，`collapsedSize = collapsedThreshold = 40` | 见 §1.6 | `Cmd+\`、轨顶开关、命令面板；折叠 = **内容卸载**、只留 40px 轨；拖 sash 越过阈值同样能收/展，`onResize` 回写 `stores/ui.ts` 的 `rightpanelOpen` |
| 状态行 | 无横贯底部状态栏 | `SessionStatusLine`（轮/步、tok/s、总 tok、缓存命中、成本）+ `ContextMeter`（上下文环）在 Composer 卡**下方** dock | 不可折叠 |
| 应用级 banner | 顶部一条 | 只给应用级事件（启动失败可点重试、worker 反复崩溃） | 会话级状态不进 banner（§2.1.2） |

主题：`useUi.theme`（`pg.theme` 持久化）驱动根元素 `data-theme`、antd algorithm 与 `--pg-*` 变量，详见 §6。启动时 `boot_reset` 先收割上一 JS 上下文的孤儿 worker，再按 `layout_load` 恢复会话面板；没有会话面板时创建首屏会话，布局损坏/缺失时开 `welcome`。

worker 状态不单独占一条状态栏：忙碌体现在标签徽标 `●` 与转录末尾的 `RunningStatus`；崩溃/休眠的收尾走 `interruptTurn`（§2.1.5）；启动失败与反复崩溃落到应用级 banner 与会话内的扩展报错行。

### 1.3 Tab 模型（主工作区的组织单元）

| 类型 | 标记 | 生命周期 | 示例 |
|---|---|---|---|
| 会话 tab | — | 显式关闭；关闭 = 面板移除 → worker 优雅回收、监听器与 store 清理，会话文件保留 | 对话 |
| 工具 tab | — | 单实例（`id=settings`，已开则聚焦）；无 worker | 设置 |
| 预览 tab | `✦` | 面板 id `preview:<path>`：同一路径再次打开会关旧面板再开；不同路径可并存；**没有**"双击固定 / 编辑 / dirty"语义 | 文件预览 |
| 改动 tab | `±` | 面板 id `diff:<tabId>:<toolCallId>`：同一调用聚焦并更新参数，不同调用/轮次可并存 | diff 预览 |
| 特殊面板 | — | `welcome`（空布局）、`missing`（会话文件不存在）、`SessionOpening`（`pending` 乐观占位，不进布局持久化） | — |

**徽标**：`●` 流式中（`workerState === 'busy'`）；`•` 后台 tab 收到 `agent_settled` 且非活动时的未读（`data-busy` / `data-unread` 由 CSS 伪元素画出，标签复用 dockview 的 `DockviewDefaultTab`）。`PgTab` 订阅 `tabs[sessionName]`，改名时 `api.setTitle`；标签标题不写死在打开那一刻。

**tab 操作**：dockview 原生拖拽/分组；右键菜单 = 关闭 / 关闭其他 / 关闭右侧 / 关闭全部；标签栏右端在 >1 个标签时出现「关闭全部」按钮（3 秒内二次确认，关闭会停 worker）。标签不提供 fork / clone / 固定 / 手动休眠等其它操作。`Cmd+N` 新建会话、`Cmd+,` 打开设置。

### 1.4 上下文跟随规则（工作区的核心语义）

1. **上下文跟随活动会话 tab**：右栏（文件树 root / 统计）、底栏、会话头部的终端按钮都按活动 tab 的 `cwd` / tabId 取数；
2. 预览 / 改动 / 设置等非会话面板激活时**不切换活动会话**（`onDidActivePanelChange` 只认带 `tabId` 的会话面板），最后一个会话 tab 的只读上下文保留；
3. 后台 tab 的事件只进 store、轨迹缓冲与徽标，绝不触碰当前上下文的 UI；
4. 左侧栏的会话视图不随 tab 切换重置（它是导航面，不是上下文面）。

### 1.5 左侧栏视图

左侧栏只有**会话视图**（`SessionsSidebar`），没有视图切换器；Fleet 视图在右栏（入口默认隐藏，§1.6），资源浏览器与跨会话内容搜索不在当前实现中。

- **品牌行**：logo、`Piggy`、版本号按钮（打开「关于 Piggy 与许可」§2.5）、主题切换、收起侧栏。
- **新会话**：侧栏按钮打开新建对话框（路径输入框、系统目录选择、最近工作区）；`Cmd+N`/命令面板直接按默认 cwd 建会话，不弹窗（`lib/appCommands.ts::newSessionTab`）。
- **搜索**：按会话标题或 `session_id` 过滤（`Cmd+Shift+F` 聚焦）。
- **工作区分组**：按会话文件的 `cwd` 分组（multi-root）；组内会话与组之间都按**创建时间**降序（最后活动时间放 tooltip）；每组默认显示前 3 条 +「展开其余 N 个会话」，组头有「在该目录新建会话」。
- **已删除的项目目录**：组内全部会话的 `cwd_missing` 为真时，合并成一个「已删除的项目目录」汇总组，沉到最后、**默认收起**、组头显示条数；展开后提示"目录已不存在，打开可能失败"，**不提供新建会话**。判据直接用后端 `SessionMeta.cwd_missing`，前端不额外查文件系统。**不过滤**——会话文件都还在，pi 的 `--resume` 仍能看到。
- **批量清理**：汇总组提供「全部移到回收站（N 个）」，与单条删除走**同一条** `session_delete` → 系统回收站的路（不是 `rm` 快捷方式）；逐条发送、逐条从 store 移除，中途失败保住已删部分，最后一起报告成功/失败条数。
- **单条操作**：打开、生成标题、看看会拿什么去生成、重命名、导出 HTML、删除（`session_delete`）；右键菜单是完整入口（§2.4）。
- **行内信息**：相对创建时间（`title` 里给创建/最后活动的完整时间）；已打开但非当前会话的行前加 `•`；`cwd_missing` 的行带 `⚠`；标题过长由 `title` 属性给全文。

### 1.6 右侧栏视图（辅助）

右栏有四个视图；`文件`为默认：

| 视图 | 内容 | 备注 |
|---|---|---|
| 文件 | 活动 tab 项目的**只读**目录树（懒加载展开）+ Seti 文件类型图标（10 §4）；点击开预览 tab；`fs_list_dir` 每次带 `{tabId, path}`，root 由 Rust 按 `tabId` 的 cwd 得出并限制 `path` 在其子树内 | 预览默认限工作区，工作区外需原生确认（03 §2.18）；当前没有快捷编辑 |
| 统计 | `pi_get_session_stats`：总/输入/输出/cacheRead tokens、缓存命中、成本、上下文占用与用量条、消息/工具调用计数；`refresh-stats` 事件触发刷新 | 默认视图是文件，统计是次级入口（避免与 Composer dock 的状态行重复展示） |
| 通知 | 扩展 `notify` 的历史：新的在前，级别色条（info/warning/error/success）、来源 tab + 时间；同 id 去重，最多 100 条 | 打开视图即全部已读；未读数只体现在图标轨圆点；不弹右下角 toast（02 §8） |
| 子代理（Fleet） | 06 §5：A 层宿主编排 runs（模板/任务启动、中止、lane 状态与结果预览、steer、提升为标签页）+ B 层活动会话的子代理 lane（刷新走 `/piggy:status`，缺 pi-subagents 时显式降级） | 入口按钮当前隐藏（`RightBar.tsx` 的 `SHOW_FLEET_ENTRY = false`）；视图与 `fleet:*` 通道仍在，可由 `rightbar-view` 事件打开；无可见按钮 |

**变更不是右栏视图**：会话级 changeset 由转录回合尾的 `ChangedFiles` 卡片和差异标签承载（§2.1.3）。**Widgets 也不是右栏视图**：`SessionWorkspace` 内预留了扩展 Widgets 槽位（`uiStore.widgets[tabId]`，二级页签与转录之间）；当前 `setWidget` 请求尚未接入前端分发（`handleFireAndForget` 只处理 `notify` 与 `set_editor_text`），槽位为空时不渲染。

**折叠机制**：图标轨顶上那颗开关、`Cmd+\`（命令 `rightpanel.toggle`，07 §2.1）、命令面板写同一个状态；几何由 `AppFrame` 的 `collapsible` Panel 执行；`RightBar` 只按 `open` 决定画不画内容（折叠时卸载，不是 CSS 隐藏）。**视图状态（文件/统计/通知/Fleet）在 `RightBar` 组件内**，不进 store：折叠只卸载内容层、组件本身不重建，所以折来折去不会丢当前视图（由 `src/test/right-rail.test.tsx` 钉住；`ui:startup` 右栏折叠段量折叠宽 === `.pg-rightrail` 宽）。

### 1.7 底部面板（终端 / bash）

两个 pane 共用一条标题条（`BottomPanel`），开合与当前 pane 都在 `stores/ui.ts`；**两个 pane 都保持挂载**（非活动的那个 `hidden`），切 pane 不卸载，终端进程与现场不丢。

| pane | 谁在执行 | 起始目录 | 组件 |
|---|---|---|---|
| **终端**（默认） | **你自己**敲命令，真 shell（`pty.rs` + xterm.js） | **当前会话的工作目录** | `TerminalPane` |
| **bash** | 交给 pi 的 `bash` 工具跑（输出随下一条消息注入上下文，02 §3.3） | pi 侧的会话 cwd | `BashPanel` |

口径：

1. **快捷键**：`Ctrl+\``（`panel.terminal`）已开在终端上 = 收起；已开在 bash 上 = 切回终端；`Cmd+J`（`bash.toggle`）开/bash pane 或收起。会话头部另有终端图标按钮（`data-open-terminal`）——终端 cwd 属于**这个会话**，标题栏是窗口级语义，放在头部才对应。焦点在终端里时 `Ctrl+\`` 仍生效（xterm 的 textarea 只 `preventDefault`、不 `stopPropagation`，全局 keymap 用修饰键白名单）。
2. **起始目录 = 当前会话 cwd**：`pty_open { cwd }` 取 `tabs[tabId].cwd`；Rust 只在 cwd 拿不到/不是目录时退主目录。cwd 只在终端创建那一刻读一次，切换会话标签不会搬走已打开的终端。
3. **生命周期**：面板打开 → 起 PTY + 挂 xterm；**关面板 = 结束这个终端**（卸载即 `pty_close`），重新打开按当前 cwd 新起一个。shell 自己 `exit` / Ctrl-D 同样收掉 PTY 并关闭面板，不留「已退出 + 重启」墓碑。右下角「重启」按当前 cwd 重开。打开面板时焦点给终端。
4. **跟随底部**由 xterm 自己负责（视口在底部自动跟随）；**不要**在外面再写 `scrollToBottom`。内边距必须放在 `.pg-terminal` 而不是宿主 `.pg-terminal-host`，否则 FitAddon 多算一行导致底部溢出、多一条滚动条。xterm 与 CSS 通过动态 `import()` 按需加载（首次打开终端才加载），配色在挂载与主题变化时从 `--pg-*` 计算值读取（xterm theme 读不到 CSS 变量），字体用 `--pg-mono`。
5. **bash pane**：输入命令 → `pi_bash`；`bash_execution_update` 逐段追加输出；显示 `[exit N]`、截断提示与 interrupt/clear 按钮；输出由 pi 注入下一轮上下文。
6. **没有「输出」pane**：通道级日志/事件采样不在底部面板；扩展 `notify` 历史在右栏通知视图（§1.6）。

### 1.8 布局引擎与持久化

- **引擎分工**：外框（左右栏/底面板）用 `react-resizable-panels`；编辑区用 **dockview**（tab 组、split、拖拽、面板生命周期、持久化 JSON）；没有另一层自研 LayoutManager 抽象，业务组件直接由 `EditorArea` 的 panel 组件注册表挂载（`session` / `settings` / `preview` / `diff` / `welcome` / `missing`）。
- **持久化**：`layout_save` / `layout_load` 把 dockview 布局写进 `~/.piggy/layout.json`（全局一份，800ms 防抖；`stripPendingPanels` 剔掉乐观占位面板）。恢复时按面板 `params` 重建 worker、把旧面板 id 对应的 `params.tabId` 映射成新 `tabId`；会话文件缺失/空白会话标成 `missing` 预览。`shouldApplyLayout` 保证布局只套到本轮开始时捕获的 dockview 实例；`shouldCloseTabOnPanelRemoved` 保证套布局引起的移除不当作"用户关标签"（`lib/layoutLifecycle.ts`，`layout-restore.test.ts` / `layout-lifecycle.test.ts`）。
- **不持久化**：左栏 `sidebarOpen`、右栏 `rightpanelOpen`、底部 `panelOpen` / 当前 pane、右栏当前视图、右栏宽度；重启回默认（左/右展开、面板收起、视图=文件）。主题单独存 `localStorage('pg.theme')`；应用设置存 `~/.piggy/config.json`（`PerfConfig`，03 §2.10）。
- **窄窗口**：纯百分比约束（左 20% / 13–38%，主区 ≥40%，右 18% / 13–34%，底 35% / 12–75%）；没有 `SIDEBAR_AUTO_COLLAPSE` / `SIDEBAR_MIN|MAX|DEFAULT`，也不自动折叠窄窗口；没有专注（zen）模式。折叠态的 `SidebarRail` 56px 与展开态 `RIGHT_RAIL_W = 40` 必须分别与 CSS 的 `.pg-rail-left` / `.pg-rightrail` 同值（`ui:startup` 量真实几何）。
- **接入约束**：`DockviewReact` 必须显式传 `theme`；`react-resizable-panels` 的 `defaultSize` 必须带单位；`collapsible` Panel 的折叠宽与右轨宽同值（改一处必须改另一处）。

### 1.9 多项目（multi-root）语义

- 单窗口多项目：左侧栏的分组就是"工作区根集合"，由会话文件的 `cwd` 归并得出；每个 tab 绑定一个项目 cwd（pi worker 的 cwd，01 §2.2）。
- 新建会话的目录入口：分组内「+」或顶部「新会话」对话框选目录（留空 = 用户主目录）；`Cmd+N`/命令面板按默认 cwd 直接建会话。
- 没有独立的"项目登记/移除"操作：删除会话只把文件移到回收站，不动目录；目录消失的会话在侧栏归入「已删除的项目目录」（§1.5）。

### 1.10 轨迹视图（Trajectory）

会话 tab 内二级页签 `对话 | 轨迹`（`SessionWorkspace` 的局部状态）。轨迹数据 = `pi_get_entries` 快照（首次打开轨迹页时读取）+ 实时 `pi:commit` 追加（后台 tab 同样写入 `stores/trajectory.ts`）；无需 pi 侧改动。

- **全事件流**：按轮次分组（每个 user 行开启一轮），角色芯片 7 种 DSH 账本类型（系统 / 用户 / 上下文 / 助手 / 工具 / 子工具 / 已压缩）+ Piggy 扩展「标记」；芯片几何 19px 高 / padding 0 5px / r4 / 10px 字号 / 650 字重。工具行是单行等宽摘要（`toolName` + 结果前 200 字，运行中带 `…`），可展开到等宽 `<pre>` 详情；助手长回复、system `sections`、压缩条目同样行内展开。只有文本搜索（空白切词 AND、大小写不敏感），**没有角色过滤器**；工具栏 32px，含「轮次」「调用」批量折叠开关与搜索框。
- **可展开内容**：长助手回复（超过约 160 字符给 `detail`）、system 消息的 `sections` 全文、压缩条目详情；失败/中止回合标红并给原因。压缩行必须带全细节：触发原因（manual / threshold / overflow）、压缩前 token、保留边界 `firstKeptEntryId`、涉及文件、摘要调用用量、摘要全文；一次压缩的 `compaction_start` → `entry_appended` → `compaction_end` 合到同一行，失败/中断如实显示，不写成"完成"。
- **三轨时间线**（`TrajectoryTimeline.tsx`，有可见行时渲染在表格上方）：输入 / 模型 / 工具三条泳道，44px 标签栏 + 整块 50px，轨道落在 7/21/35px，span 高 8px、最小宽 2px；`laneFor` / `buildSpans` 是纯函数（`timeline.test.ts`）；有 `timestamp` 时按时间差布宽，缺时间戳退化等宽 sequence 模式；点击/悬停高亮定位。
- **渲染纪律**：列表不做虚拟化，行用 `content-visibility: auto` 控制离屏绘制；详情用纯文本 `<pre>`（不走 Markdown 渲染器）；事件行组件 antd-free（`features/chat/**` 整体禁 antd）。
- 数据量增长与轮次、时间线口径由 `trajectory.test.ts` / `timeline.test.ts` / `ui:startup` 的轨迹段覆盖。

## 2. 组件树与渲染责任

全局错误边界与三类事件（运行时异常 / 资源加载失败 / 合成事件）的日志分流见 03 §2.18b；错误上报在应用模块求值前安装。

```
<ErrorBoundary>                          main.tsx 包裹 App；全局错误上报在模块加载前安装
 └─ <App>                                ConfigProvider + antdApp + FeedbackBridge（§6）
     ├─ <AppFrame>                        §1：布局骨架、启动 boot、命令注册、自动标题订阅
     │   ├─ 应用级 banner                 启动失败 / worker 反复崩溃
     │   ├─ <SidebarRail/>                仅左侧栏折叠时（56px）
     │   └─ react-resizable-panels Group
     │       ├─ <SessionsSidebar/>        左侧栏（§1.5）
     │       ├─ 主区 vertical Group
     │       │   ├─ <EditorArea/>         dockview；§1.3 的 tab 类型都在这里
     │       │   │   ├─ <PgTab/>          DockviewDefaultTab + ●/• 徽标
     │       │   │   ├─ <TabActions/>     关闭全部（二次确认）
     │       │   │   ├─ <EmptyEditor/>    0 面板时覆盖
     │       │   │   └─ 面板组件：<SessionWorkspace/> / <SettingsTab/> /
     │       │   │        <FilePreview/>（MonacoHost） / <DiffView/>（FileDiff） / welcome / missing
     │       │   └─ <BottomPanel/>        终端 TerminalPane / bash BashPanel（§1.7）
     │       └─ <RightBar/>               内容（open 时）+ 40px 图标轨（§1.6）
     ├─ <DialogRouter/>                   Extension UI 弹窗串行队列（antd，02 §8）；notify 转通知中心
     ├─ <CommandPalette/>                 Cmd+K，自研；命令 + 会话
     ├─ <HelpOverlay/>                    快捷键速查与改绑（antd Modal）
     ├─ <AboutDialog/>                    「关于 Piggy 与许可」（antd Modal，§2.5）
     └─ 会话 tab 内：<SessionWorkspace/>  §2.1（SessionHead / 对话|轨迹 / Transcript / Composer）
```

**antd 边界（01 §3.4、04 §2 铁律）**：`features/chat/**` **整个目录**禁止导入 `antd` / `@ant-design/*`（eslint `no-restricted-imports` 按目录规则）；`Transcript` 及所有转录行组件因而保持 antd-free。允许 antd 的区域：设置页、Extension UI 弹窗、`SessionsSidebar` 的弹窗、`BashPanel`、`HelpOverlay`、`AboutDialog`；`CommandPalette`、`SidebarRail`、`RightBar`、`EmptyEditor`、`SessionStatusLine` 按自研/无 antd 实现。

**全局键位与命令入口**：动作 id 的唯一来源是命令注册表（`lib/commands.ts` + `lib/appCommands.ts`）；`lib/keymap.ts` 用 `DEFAULT_KEYS` + `localStorage('pg.keymap')` 覆盖实现 chord 匹配与冲突检测，非 mac 平台把 Ctrl 归一到 `cmd` 主键，`useKeymap` 在 window 上分发（输入框内无修饰键组合不触发，带 Cmd/Ctrl 的仍生效）。`Cmd+K` 打开 `CommandPalette`（命令 + 前 20 条会话，前 12 条匹配，`↑↓/Enter/Esc`），`Cmd+/` 打开 `HelpOverlay`（列全部命令、改绑、冲突拒绝）。键位与面板细节以 [07-keybindings-and-commands.md](07-keybindings-and-commands.md) 为准。

### 2.2 设置页（SettingsTab）

版式对齐 DSH 设置弹窗：**左侧竖排导航 + 右侧内容列**；四节：

| 节 | 内容 | 组件 |
|---|---|---|
| **模型**（默认） | 提供商列表（名字 + 状态点 + 编辑/删除）→ 一比一对应的编辑卡片 → 添加流程（第三方目录 / 自定义模型 API）；卡片内：API 密钥（主字段）+「检测」+ 折叠的「自定义设置」（API 地址 / API 协议 / 模型目录 / 获取可用模型） | `ProvidersSection` + `ProviderEditor` + `ModelRows` + `FetchModelsDialog` |
| **插件** | pi 的扩展：按作用域分组列出四种来源 + pi 内置，逐行启停/升级/删除，安装对话框与任务输出 | `PluginsSection` + `InstallPluginDialog` |
| **通用设置** | 基础会话目录（显示当前生效目录与来源：默认 / settings / `PI_CODING_AGENT_SESSION_DIR`）；会话标题（字数上限默认 25、硬上限 205；取材「第一条 + 最近几条」/「只看第一条」/「只看最近几条」；标题模型 override；思考强度；自动生成标题开关）；pi 可执行文件（系统 / 捆绑 / 自定义 + 当前生效路径与来源、`PI_BIN` 覆盖警告）；新会话默认权限；并发会话上限 + 空闲回收；会话预览滚动条（关闭 / 左侧 / 右侧）；工作步骤展示四档；随包内置插件开关；子代理委派 | `GeneralSection` + `BundledPluginsRow` |
| **高级** | `models.json` / `settings.json` 的原始 JSON 编辑器（MonacoHost，保存前 `JSON.parse`）；`models.json` 的内联密钥显示为 `__PIGGY_REDACTED__`，保存时原样还原；**不显示 auth.json 明文**，密钥在「模型」页改 | `AdvancedSection` |

「模型」一节对齐 DSH `ui-settings-models`，并有三处有意的差异：

1. **密钥来源写在脸上**。pi 的密钥按 auth.json 凭据 > models.json 的 `apiKey` > 环境变量的优先级生效；列表行与编辑卡片都显示"当前生效的密钥来自：X"，两处都有时给出警告 + 一键"从 models.json 删掉它"。密钥存储位置（pi 凭据库 / models.json 明文）是用户可见的选择。
2. **状态点只有两种**（有密钥 / 没密钥）；一个提供商都没有时添加卡直接展开（首跑姿态）。
3. **检测 / 获取可用模型优先读 pi 的本地模型目录**（`models-store.json`），目录里没有才真发 HTTP；结果带 `source`/`url`，界面写明"来自目录"还是"问出来的"。

数据只有一份：`provider_overview`；任何写操作之后**重新拉取**，前端不做本地合并。校验：提供商 ID 不允许空白与 `/`、不能重复；API 地址必须以 `http(s)://` 开头；保存前先落配置、最后写密钥。相关测试：`providers-section.test.tsx`、`providers-ipc.test.ts`、`providers-mock-shape.test.ts`；`ui:startup` 的模型/配置/高级段。

生效时机：设置写的是 pi 的配置文件（原子写 + `.bak`）；已运行的 worker 持有旧配置，**新建 / 重启的会话**才生效——pi 可执行文件与默认权限两处明示这一点。自动标题、预览滚动条、工作步骤展示由前端 store 即时订阅，改动立即作用到当前界面；`sessionDir` 改动走原生确认（03 §2.10）。

写路径：`provider_save` 只动界面拥有的字段（name/baseUrl/api/apiKey/models），未知字段原样保留；模型行按 id 字段级合并；删除提供商同时移除 models.json 配置与凭据（模型目录缓存保留）；改 `baseUrl` 且该提供商已有密钥时由 Rust 弹原生确认（03 §2.12）。

子代理委派开关（`subagent_delegation`）开启后：新会话的系统提示词追加委派策略，并自动激活 `subagent` 工具；子代理**继承当前权限档位**（限制档下拿不到 shell，工具白名单与父会话一致，子会话加载同一份守卫；06 §6）。

### 2.1.4 任务清单（TodoRow / TodoPanel）

todo 是**插件提供**的能力（03 §2.20）：没有探测到已启用的 todo 插件时，两个组件都不出现，`todo_write` 退回通用工具行——界面与没有该功能时一致。

#### 转录里的清单行（`TodoRow`）

```text
▸ 更新任务清单 · 1/3 已完成 · 跑回归测试          +1   新增 1 · 更新 2 · 移除 1
  展开 ↓ 与上次清单相比 · 1 项未变化
         ✓ 写迁移脚本            已完成
         ◐ 跑回归测试            进行中
         ・更新文档（删除线）    已移除
```

* 行几何与工具窄行同一套（`DisclosureRow`：24px / 16px 前导框 / 13px 标题），展开态用 `rowMemory` 记忆；
* 摘要两半**故意分开**：`n/m 已完成 · <第一件进行中的事>` 可被省略号截断，`+N` 与差异摘要放在**不可省略**的一侧；
* 差异按**这一行之前**的清单比（`todoBaselines`，键是**调用 id**；`hasMore` 时旧清单在未载入历史里，标「旧清单不可用」而不是「首次记录」）；
* 被拒的调用走 `isError` 分支：显示拒绝原因（Markdown），不显示清单；
* 文案与 DSH 中文原文一致：`任务` / `更新任务清单` / `已完成` / `进行中` / `待处理` / `首次记录` / `与上次清单相比` / `旧清单不可用` / `清单没有变化`（`lib/todoModel.ts`）。

#### 输入卡正上方的计划面板（`TodoPanel`）

位置对齐 DSH `conversation.input.dock`：在 `.pg-composer-card` **之前**（`ui:startup` 的 todo 段按几何断言"面板底 ≤ 卡顶"，并检查宽度与卡一致）。几何：圆角 12px、`padding 6px 12px`、头部 `gap 10px`、标题 13px/24px + 500、进度 `flex:1` 省略号 13px/20px、来源徽标 11px、列表 `gap 8px` + `max-height 180px` 可滚、项内 `gap 10px` + 字形 16×16、内容 13px/20px 单行省略号。默认只露头部（进度可见），点开才展开列表。

两处与 DSH 有意的差异：

| 项 | DSH | Piggy | 为什么 |
|---|---|---|---|
| 状态标记 | `StateDot` 三态圆点 | codicon 字形（✓ / ◐ / ○）+ `title` | 本仓图标体系是 codicon（10 §4） |
| 来源标注 | 无 | 头部右侧小徽标（`条目` / `调用` / `实时`，链走断时带 `?`） | 排障时"这份清单从哪读出来"必须一眼看得出 |

空清单行为与 DSH 一致：0 条 = 没有计划 → 面板不渲染；清空发生在下一轮开始（`turn/start`），已完成的清单在轮末保留。来源判定：`todo/write` 会话条目优先；没有条目时用 `todo_write` 调用参数；实时事件走 `call`/`realtime` 路径（`stores/todo.ts`）。守卫：`src/test/todo-model.test.ts`、`todo-row.test.tsx`、`todo-panel.test.tsx`、`todo-transcript.test.tsx`、`todo-store.test.ts`；`ui:startup` 量 todo 行/面板真实几何与能力闸门。

### 2.3 插件页（PluginsSection）

版式对齐 DSH `ui-plugin-manager`：**分组 → 卡片行 → 行内开关**，点名字展开详情。三处有意差异：

1. **按作用域分组**（本项目 / 全局 / pi 内置），分组顺序 = pi 的加载优先级；pi 的插件没有"官方/已安装"这一层，真正决定行为的是**哪份 settings.json**。
2. **每一行展开后显示"状态是谁定的"**（`enabledBy`）：pi 的启停是 settings.json 中的 `-`/`+`/`!` 通配符或包的 `autoload`，不是布尔开关；同时显示路径、入口、加载顺序与替换关系。
3. **不提供"打开 pi config TUI"**：pi 只有交互式 TUI 的 `/reload`，RPC 无对应命令；页头明说改动对**新开的会话**生效。若本项目 `.pi` 尚未被 pi 信任，页头警告并说明「本项目」组不会加载。

**五类徽标**（决定能否启停/升级/如何删除）：

| 徽标 | kind | 能否启停 | 能否升级 | 怎么删 |
|---|---|---|---|---|
| 插件包 | `package` | 是（写 `autoload`） | 是（npm/git 的 `updatable` 行给「升级」） | `pi remove` |
| 发现目录 | `discovered` | 是（写 `-路径`） | 否 | 移到回收站 |
| 登记路径 | `path` | 是（写 `-路径`） | 否 | 取消登记（不删文件） |
| 命令行加载 | `cli` | 否（本次运行由命令行 `-e` 加载） | 否 | 不能删 |
| pi 内置 | `builtin` | 是（写全局 settings 的 `-builtin:…`） | 否 | 不能卸载（可停用；可被自装扩展顶替） |

**安装对话框**：来源输入即校验（`plugin_check_source`）——pi 的 `isLocalPath` 只看前缀，`@scope/pkg` 会被误当本地路径，界面在输入时指出并给出 `npm:` 写法；含 1-2-3 引导、可点示例、作用域选择。安装/升级/删除是分钟级任务：`plugin_run` 立刻返回 `jobId`，输出经 `plugin:log:<jobId>` 推流、`plugin:done:<jobId>` 结束；任务面板显示最后 12 行原始输出，可取消、可关闭；失败原因必须从原始输出看。守卫：`plugins-section.test.tsx`、`plugins-mock-shape.test.ts`、`plugin-contract.test.ts`、`settings-bundled-plugins.test.tsx`；`ui:startup` 的插件段。

### 2.4 会话标题生成与右键菜单

**三个显式入口，一个动作**（都走 `session_title_generate`）：侧栏会话行右键菜单、行上的 ✎ 图标、命令面板的「生成会话标题」/「重新生成会话标题」（作用于当前会话）。菜单文案随状态变（有名字 =「重新生成标题」，没有 =「生成标题」）；生成中图标转圈并禁用（生成是一次模型调用，不并发）。

**第四个入口是自动的（默认开）**：新建的**空白会话**在第一轮**正常完成**后的第一次 `streaming → false` 上，由 `lib/autoTitle.ts` 发起一次 `session_title_generate`（成功走 `applySessionName` + `load()`，失败只 `console.warn`，不弹 toast）。候选只有新建会话；跳过历史会话、已改名、失败/中止的回合、已发起过的标签；开关在「通用设置 › 自动生成标题」（`auto_title`，默认 true），关掉只关闭自动，三个显式入口照旧。

生成标题会起一个一次性 pi 进程（`--no-session`，不写会话文件）；命令内部经只读临时 worker 调 `set_session_name` 把名字写回 `session_info`（与手工改名同一条路），前端拿返回的 `title`/`applied` 走 `applySessionName` + 列表刷新。标题模型/思考强度/字数上限都参与参数组装；失败不覆盖旧名，失败原因经 toast/日志暴露（自动路径不弹 toast）。

**改名之后三处必须一致**：

| 显示点 | 读的是 | 谁负责 |
|---|---|---|
| 侧栏那一行 | `session_list` 的 `name`（Rust 读会话文件） | 生成/改名后 `load()` 重新拉列表 |
| 会话头部 | tabs store 的 `sessionName` | `applySessionName(path, name)`（`stores/tabs.ts`） |
| 标签页标题 | dockview 面板自己的 `title` | `PgTab` 订阅 `sessionName` 后 `api.setTitle` |

要点：生成标题（侧栏入口 + 命令面板）与重命名都调 `applySessionName` 这一个漏斗；`/name` 走 `pi_set_session_name` + `patch(tab, sessionName)` + `load()`，同样把三处一起更新；标签页标题在 `PgTab` 一处订阅，名字被清空时保留原标题；打开已命名会话时 `tab_create` 可省略名字，此时名字从 pi 的 `get_state.sessionName` 取（Rust `session_name_of` 读会话文件最新 `session_info`），拿不到就按"第一条用户消息"回落，与侧栏一致。

**右键菜单（`ContextMenu`）**：portal 到 `document.body`；先按原坐标渲染再量尺寸、贴边内收（右下角右键向左上翻）；焦点等测尺寸那一帧之后（首帧 `visibility: hidden`，隐藏元素 `focus()` 会静默失败）；打开即聚焦，↑↓ 跳过禁用项，Enter 选中，Home/End 到两端，Escape 关闭；点外部 / 滚动 / 改窗口大小关闭。菜单项：打开会话、生成/重新生成标题、看看会拿什么去生成、重命名、导出 HTML、删除会话。

**「标题素材预览」**不调用模型，列出取材方式、会用哪个模型（真正会被调用的那个：设置覆盖 > 会话最后一次模型）、思考强度、会送出去的消息；显示模型来源是"设置里指定的"还是"会话自己最后一次用过的"；没有用户文字消息时明说"生成出来会是瞎编的"。

**标题设置**（「通用设置 › 会话标题」）：字数上限（默认 25，硬上限 205）、取材方式、标题模型下拉（按 provider 分组，首项空值 =「跟会话自己的模型」= 清掉覆盖）、思考强度下拉。选了不支持推理的模型时思考强度禁用并写明原因；选了档位时说明 pi 还会按模型能力再收敛一次。模型列表拉不到时自动退回手动输入（`provider/modelId`），把原因与原话显示出来（不能只剩一个空下拉）。这一行用弹性宽度：模型/手动输入 `flex: 1 1 180px; min-width: 168px; max-width: 260px`，思考 `flex: 0 1 140px; min-width: 116px; max-width: 150px`，标签与链接按钮 `flex: none`；窄时整体换行，任何宽度都不横向溢出、不压扁（`ui:startup` 在 1280 / 1180 / 900 三个宽度量）。守卫：`session-title.test.tsx`、`session-title-shape.test.ts`、`settings-title-picker.test.tsx`、`auto-title.test.ts`、`session-name-sync.test.tsx`。

### 2.5 「关于 Piggy 与许可」（`AboutDialog`）

**三个入口，一个状态**（都只把 `uiStore.aboutOpen` 置真，界面只有一处）：系统菜单（macOS App 菜单「关于」正下方，其它平台 Help；Rust 发 `app:open-about` 并先亮窗口）、命令面板「关于 Piggy 与许可」（分类「应用」）、侧栏品牌行的版本号按钮。

内容对着 GPL 要求逐条来：版权行、无担保声明（警告色）、许可名与 `GPL-3.0-or-later`、指向 gnu.org 的链接、第三方组件表（组件/许可/版权人/用在哪）、以及 **GPLv3 全文**；数据经 `legal_notices` 按需拉取（版本/全文/第三方表来自 Rust，不前端写死）。底部「复制全部」把这一整套（含全文）写进剪贴板，复制失败明确报错。

两条几何约束：全文区**自己不限高**，滚动交给对话框正文（`Modal.styles.body.maxHeight = 60vh`、`overflow:auto`），避免两层滚动条，也避免 674 行全文把底部按钮顶出视口；`destroyOnHidden` 让关闭的 Modal 不留在 DOM（否则插件页安装对话框按 `[role="dialog"]` 找元素会先选中它，且 35KB 全文白挂 DOM）。守卫：`about-dialog.test.tsx`、`license.test.ts`；`ui:startup` 关于段。

### 2.5b 转录的垂直节奏

转录的间距统一挂在**容器**上（`gap` / 行容器的 `margin-block`），不要挂在子元素的兄弟选择器上——窄行自己有 `margin: 0`，兄弟选择器写出的间距会被顶掉；同一种行只允许一处写间距。

| 边界 | 间距 | 实现 |
|---|---|---|
| 相邻转录行 | 12px | `.pg-vrow > * { margin-block: 6px }` |
| 助手正文 ↔ 正文/窄行 | 12px | `.pg-assistant-body { gap: 6px }` + `.pg-assistant-body > .pg-md { margin-block: 6px }` |
| 窄行 ↔ 窄行 | 6px | 同上 `gap`（DSH process flow gap） |
| 消息操作行 | 16px | `.pg-actions { margin-top: 16px }` |
| 改动文件卡片 | 8px | `.pg-changedfiles { margin-top: 8px }`（DSH r18 / 60px 头部 / 40px 图标砖） |

### 2.6 会话预览滚动条（`TurnRail`）

主会话区一侧的**固定间距刻度梯**：一条刻度 = 一轮对话，**覆盖整段会话**。`mergeRailItems(outline, rows)` 把 `session_outline` 给出的整段轮廓与已载入的转录行合并：已载入行覆盖对应轮次（带行下标），未载入的刻度保留锚点与预览文字，轮次号是全会话绝对编号；没有轮廓时退化为只画已载入部分。刻度少于 2 条时不渲染。

参数与状态对齐 DSH `TurnNavigator`（docs/12 §3）：

| 状态 | 形状 | 颜色 |
|---|---|---|
| 静息 | 20×2px，`scaleX(0.6)` | `--pg-border-l4` |
| 悬停 / 聚焦 | `scaleX(0.9)` | `--pg-fg-caption` |
| **当前读到的这一轮** | `scaleX(1)`（满宽） | `--pg-fg` |
| 键盘焦点 | `scaleX(1)` + 品牌色 + 细环 | `--pg-brand` |
| 未载入（分页） | `scaleX(0.4)` + `opacity 0.6` | `--pg-border-l4`；悬停转 `--pg-fg-caption` + `scaleX(0.9)` |

- **几何**：刻度间距固定 10px（不按轮次长度比例）；上/下各 6px inset；梯子宽度 28px、贴边 12px；高度 = 转录可视带高度 − 64、上限 420px；两端 24px 渐隐；内部可滚并隐藏滚动条；用 `@tanstack/react-virtual` 只渲染可视刻度。量的是 `.pg-transcript-wrap`（转录带），**不能量 `.pg-rail` 自己**（梯子高度由这次测量决定，会自触发循环）；观察者走 `lib/resizeWatch` 共享实例，且只在新值不同时 setState。
- **跟随**：照 DSH `scrollToIndex(activeIndex, 'if-needed')`——只在当前刻度跑出渐隐带（上下各 24px）时把它**居中**（平滑滚动，尊重 `prefers-reduced-motion`），在带子里不动；首次拿到非零高度时无条件居中一次。指针停在梯子上时不抢滚动。
- **预览框**：悬停/聚焦刻度弹出（标题=用户消息，正文=回答摘要），固定 300×100（窄窗口宽取 `min(300px, 34vw)`），排版用 DSH 两个 font 令牌：标题 `500 13px/20px`、正文 `12px/18px`（`--pg-fs-13/--pg-lh-13`、`--pg-fs-12/--pg-lh-12`）；标题 clamp 1 行、正文 clamp 3 行；算式 `10 + 20 + 4 + 3×18 + 10 = 98 ≤ 100` 自洽。指针离开整条梯子时清空预览（`onPointerLeave`）。
- **预览文本**：`turnRailItems.ts` 从 user 行取提问、从其后 assistant 文本取回答，压成一行并截断（`PROMPT_MAX = 80`、`RESPONSE_MAX = 160` 字符；空回答不占正文位）。
- **交互**：点击已载入刻度 → 滚到那一轮；点击未载入刻度 → 标记 busy（脉冲）→ `loadWindowAt` **换窗**到目标页并落位（随后出现「回到最新」，§2.1.1）；当前刻度跟着滚动走。
- **两档布局**：`data-rail-side`（`left` / `right` / `off`，来自 `PerfConfig.transcript_rail`，默认 `right`）同时作用于 `.pg-workspace` 下的转录与输入卡。开启时**两侧同时**加 44px 留白（`--pg-rail-clearance`），刻度梯落在留白内、正文列仍居中；`ui:startup` 量右置/左置下 `|正文列中心 − 转录中心|` 与不重叠。类名是 **`pg-rail-at-left/right`**，**不是** `pg-rail-left`——后者是折叠侧栏轨（`SidebarRail` 的 56px 列），同名会让刻度梯继承错误宽度与 flex 布局。
- **当前轮次**：`activeTurnOf` 取**阅读线**（视口顶部往下 `min(120, height/4)`）所在那一轮；贴底时取**已载入窗口**的最后一条已载入刻度（换窗到中间时下面还有未载入的更新轮次，不能取整个列表最后一条）。跟随意图而非瞬时几何决定，避免流式时在"最新"与"阅读线"之间逐帧翻转。
- 守卫：`src/test/turn-rail.test.tsx`（CSS 行高/预览算式）、`transcript-rail.test.tsx`；`ui:startup` 的刻度梯段（含左置、未载入跳转、分段锚点）。

### 2.1 SessionWorkspace（会话 tab 内部）

```
<SessionWorkspace>                  每 tab 一个；dockview 非活动面板保留 React 树、DOM 摘出
 ├─ <SessionHead/>                  标题（sessionName → 首条用户消息 → cwd 基名·新会话）
 │                                  + 终端按钮 + <OpenInApp/> + 更多（暂禁用）
 │   └─ <OpenInApp/>                「打开方式」分裂胶囊：主按钮=上次用过的应用→打开当前 cwd；
 │                                  箭头=本机可用应用（真实图标）。数据=宿主白名单目录；
 │                                  无应用或无 cwd 时返回 null；选择跨重启记住（03 §2.11）
 ├─ 二级页签：对话 | 轨迹            局部 state；轨迹见 §1.10
 ├─ 扩展 Widgets 槽位                uiStore.widgets[tabId]（当前没有写入者，空则不渲染）
 ├─ <Transcript/>                   虚拟化 + 分页 + 贴底跟随（§2.1.1）
 │   ├─ 「加载更早」/「载入历史…」       hasMore 时贴在内容流顶端
 │   ├─ 虚拟行 → <MessageView/>       文本/思考/工具/图片/压缩/提示/清单/提问
 │   ├─ <RunningStatus/>              streaming 时在内容流末尾（§2.1.9）
 │   ├─ <ChangedFiles/>               回合尾（closed 的回合）改动卡片（§2.1.3）
 │   ├─ 「回到底部」/「继续往下」「回到最新」 底部动作（§2.1.1）
 │   └─ <TurnRail/>                  刻度梯（§2.6）
 └─ <Composer/>                      输入卡 + dock（§7）
     ├─ <TodoPanel/> <QueueDock/>    输入卡上方（§2.1.4、§7.3）
     ├─ 卡内：textarea、斜杠补全、+ / PermissionPicker / ModelPicker / 主键
     └─ 卡下 dock：<SessionStatusLine/> + <ContextMeter/>（§1.2）
```

- **会话级状态不设全局横幅**：正在重试/正在压缩是转录里的行（§2.1.2），应用顶部 banner 只留给应用级的事。
- **语言判定只有一处**：预览与语法高亮走 `features/common/monaco-langs.ts::langForPath`（扩展名 + 整文件名 → Monaco 语言 id，逐门懒加载）；加语言 = 改这一处。`FilePreview` 的头部、语言条、二进制占位都从这里取。
- **打开会话标签是幂等的**：`openSessionTab` 先按 **`params.tabId`** 找面板（不能拼 `session:<tabId>`——布局恢复后面板 id 与 tabId 会分叉），已有则聚焦；`ensureTab` 对已登记的 tab 不重跑 `loadTail`（否则 `hydratePage` 会把已渲染转录洗掉）。快速连点两次走同一个 `tabId` 时，`addPanel` 的重复 id 由这层挡住。
- **`SessionHead` 不放模式胶囊**：权限档位在 Composer 工具行（§7）；头部只有标题、终端按钮、「打开方式」与暂禁用的「更多」。标题回落顺序：`sessionName` → 首条用户消息（截 60 字符）→ `cwd 基名 · 新会话` → `新会话`。扩展 Widgets 仅当 `uiStore.widgets[tabId]` 非空时渲染在二级页签与转录之间，支持多行纯文本（当前尚无写入者，见 §1.6）。
- **antd 边界**：`features/chat/**` 整体禁 antd，见 §2。

### 2.1.0 转录的代码分工

| 文件 | 职责 |
|---|---|
| `features/chat/Transcript.tsx` | **薄视图**：行源（store 的 `ids`）→ TanStack Virtual → `Row`/`MessageView`；回合折叠计划与 `ChangedFiles` 聚合；`RunningStatus` 与刻度梯挂载；内容层 `ResizeObserver` 绑定；折叠变化后的行高/`top` 同步 |
| `features/chat/useTranscriptScroll.ts` | **决策**：`TranscriptReading` 类 + hook——跟不跟、采样、读者锚点、翻页/跳轮、reconcile；不直接写 `scrollTop` |
| `features/chat/transcriptViewport.ts` | **DOM 属主**：滚动监听、几何读写、落点记忆 `observation`、读者锚点还原、翻页补偿、内容层 ResizeObserver、`RowGeometry` 适配 |
| `features/chat/scrollFollow.ts` | **跟随控制器**：`ScrollFollow` 类（`following` / 阈值 / 未落地平滑滚动 / `movedByReader` 采样） |
| `features/chat/transcriptScroll.ts` | **纯几何**：`FOLLOW_THRESHOLD_PX = 25`、`scrollTopAfterPrepend`、读者锚点口径与钳制 |
| `features/chat/turnRailItems.ts` | **刻度数据**：`buildRailItems` / `mergeRailItems` / `activeTurnOf` / `findRowIndexByOffset` |
| `lib/rowMemory.ts`、`stores/turnFold.ts`、`lib/readingPosition.ts` | 行展开态记忆（跨虚拟化卸载）、折叠开合记忆（按文件偏移）、跨重启阅读位置（§2.1.7） |

两条不变量：**决策层不写 `scrollTop`**（只有 `TranscriptViewport` 写），**视图层不认识"跟随"**（只有一个 `following` 布尔与几个回调）。行源只有一份 `ids`；折叠与分页都不改行下标。守卫：`transcript-live.test.tsx`、`transcript-page.test.tsx`、`transcript-scroll.test.ts`、`row-disclosure.test.tsx`、`row-memory.test.ts`、`resize-watch.test.tsx`。

### 2.1.2 会话内提示行（`NoticeRow`）

会话级提示是**转录里的行**（`role: 'notice'`，进 `ids`/`byId`），不是应用顶部横幅：位置在会话里、只属于该会话。

| 状态 | 形状 | 来源 |
|---|---|---|
| 正在重试模型请求 | `<details>`：扫光的一行状态（`正在重试模型请求（2/3） · 4s`）+ 展开看「重试延迟 / 失败原因」 | `auto_retry_start/end` |
| 正在压缩上下文 | 与工具行同一套窄行（`DisclosureRow` + `running` 扫光），摘要 `正在压缩…` | `compaction_start/end` |
| 扩展报错 | 错误色 `<details>`：`扩展报错` + 来源扩展名 + 首行摘要 + 完整错误；同源多次只累计 `×N`；不自动消失 | `extension_error`、启动失败 stderr |

三条纪律：

1. **每类提示只占一行**（行 id `notice:retry` / `notice:compaction` / `notice:extension:<source>`）：重复事件更新同一行，不堆化石；扩展错误按来源去重并累计次数。
2. **位置就是它在会话里的位置**：行进 `ids`，重试后新起的流式行自然排在它**后面**，读起来是"先重试、后回答"。
3. **结束即撤**：`auto_retry_end` / `compaction_end` 撤对应行；`agent_settled` 兜底撤 retry/compaction（pi 在 worker 崩/被毙时给不出 end 事件）；扩展报错不在 `agent_settled` 撤。retry/compaction 是"正在进行"的状态，扩展报错是一次事故、留作记录。

倒计时以**这一行第一次渲染**为零点（宿主事件时间与本地时钟可能不同源），1 秒一跳、向上取整、最小 1 秒，走到 1 秒即停表（递归 `setTimeout`，不用 `setInterval`）。字段从 pi 事件带过来（`attempt` / `maxAttempts` / `delayMs` / `errorMessage`），界面不编文案。守卫：`src/test/notice-row.test.tsx`；`ui:startup` 断言会话内提示不以全局横幅出现。

### 2.1.3 DIFF 展示

**数据来自 pi，不是自己算的**：`edit` 工具结果的 `details` 是 `EditToolDetails = { diff, patch, firstChangedLine }`，`patch` 是标准统一 patch，已经包含实际落盘的结果（模糊匹配、行尾归一化、`replace_all`）。从调用参数（`edits[].oldText/newText`）推"预期 diff"是猜测，Piggy 不做：工具没返回就不显示 diff。

**`write` 没有 `details`**：pi 的 write 结果不提供旧内容，宿主也没有工作区快照。`lib/diff.ts::writePatchOfCall` 从**调用参数** `{path, content}` 合成一份"全部新增"的 patch：新建文件准确；覆写文件只少删除行（不把删除冒充成新增）。`write` 结果落地且未失败时，工具行摘要、`ChangedFiles` 卡片与 `DiffView` 都用这份合成 diff；`DiffView` 顶部明示"pi 不提供改动前的版本，下面按全部新增显示"，卡片 tooltip 标 `write 写入`。

展示面（全部从同一份 patch 解析，`lib/diff.ts`，行型/行号/并排配对对齐 DSH `FileDiff.tsx` / `DiffBlock.tsx`）：

| 位置 | 内容 | 代码 |
|---|---|---|
| 工具行摘要 | `+3 -1`（真实 patch 或 `write` 合成 patch 才有；不臆造 `+0 -0`） | `ToolRow.tsx` |
| 工具行正文（展开） | 行内 diff 块：路径行 + 逐 hunk 的增删/上下文行 + 中间 `⋯`；**超过 9 行折成头 5 尾 4**（`CHAT_DIFF_MAX_LINES = 9`），可展开/收起、可复制整份 diff | `features/chat/DiffBlock.tsx` |
| 回合尾「已编辑 N 个文件」卡片 | r18 / 60px 头部 / 40px 图标砖，超过 4 行折叠；总计与**每行** `+N -M`；同路径累加；`write` 合成行数带标记。**头部 → 打开文件标签；行 → 打开 diff 标签**（没有任何行数时退回文件预览） | `features/chat/ChangedFiles.tsx` |
| 改动标签页 | 统一/并排两种版式 + 折行 + 「打开文件」；逐 hunk 画 `@@ … @@` 头与两侧行号；超大 diff 截断并说明（`MAX_RENDERED_LINES`）；只有一侧有改动时不切并排 | `features/preview/{DiffView,FileDiff}.tsx` |

- **改动卡片属于回合**：只对 `fold.closed` 的回合画（正在跑的那一轮不画，否则卡片会钉在当前最后一行、回答继续往下长；失败/中止回合仍按 closed 处理）；挂在该段最后一行槽位上，**不进折叠过程**，折起过程后卡片仍在。分页窗口从半途开始（没有 user 行）时，前置段同样有卡片。
- **计算时机**：加删行数在索引工具结果时算一次（`indexToolResult` → `changed`），不在渲染时解析；派生值同时依赖 `commitSeq` 与 `ids`（`hydratePage`/`prependPage` 不涨 `commitSeq`，只订阅它会永久记住空表）。`changedStatsOf` 对没有 patch 的成功 `write` 合成行数；同一路径先 write 后 edit 时按路径累加，打开 diff 优先真实 patch。
- **标签参数**只放 `{tabId, toolCallId, title}`，patch 不抄进布局 JSON；内容从 `messagesStore` 的 `toolResults` 索引取；应用重启后找不到内容时显示一句实话而不是空白页。
- **diff 标签头部**：38px 一行（复用 `FilePreview` 的 `pg-preview-*` 几何），显示路径与 `+N -M` 总计，右侧「统一/并排」「折行」「打开文件」三颗 28px 工具钮；`DiffBlock` 顶部是路径行 + 复制整份 patch（折叠掉的行也包含在复制文本里）；`FileDiff` 按 `MAX_RENDERED_LINES` 截断并明说截了多少。
- **有意差异**：用新标签页而不是 DSH 的右栏 review（Piggy 没有右栏 review 面板）；diff 视图**不做语法高亮**（DSH 用 shiki 给两侧上色；Piggy 的 shiki 管线在整块文本的 `CodeBlock` 上）。
- 守卫：`diff-view.test.tsx`、`changed-files-timing.test.tsx`、`tool-row.test.tsx`；`ui:issues` 断言 `write` 的合成 diff 与多行命令展示。

### 2.1.8 提问卡与计划模式

能力在插件里、呈现与通道在宿主里。**通道不扩协议**：pi 在 RPC 模式下只把 `select/confirm/input/notify/...` 发给宿主（`custom()` 直接返回 undefined），所以"一张卡问多个问题"靠宿主认信封：

```
插件 → 宿主：{ method: 'select', title: 'piggy:ask:v1:<toolCallId>', options: ['提交'] }
宿主 → 插件：{ type:'extension_ui_response', value: '{"answers":[{id,selected,custom}]}' }
```

`lib/questionChannel.ts::parseAskTitle` 认前缀；`lib/tabEvents.ts` 见到前缀就登记到 `stores/questions.ts`，**不弹**普通选择框；`features/chat/QuestionCard.tsx` 在**工具行的位置**上画卡片（问题、选项、多选、自由文本、提交）。别的宿主不认前缀 → 插件降级成逐个问题弹原生对话框（只用 pi 公开能力）。

卡片长在工具行里：提问参数就是问题、工具结果就是用户回答，这一问一答本来就在转录里；再弹 modal 会把内容从会话里撕出去。答完变只读记录。四种状态：① 未答可交互；② 答完只读（显示回答）；③ 请求没了（中断/超时/一轮落定）→ 退回只读并写明"回答无处可去"，不留点了没反应的提交按钮；④ `exit_plan_mode`（计划审批）= 同一张卡 + 方案全文（纯文本 `<pre>`，不引 Markdown 渲染器）。可选「跳过」发 cancelled 响应。

**计划模式**（`/plan`）由 pi-ask 插件提供：只读（`tool_call` 事件拦下 `edit`/`write`）、每条用户输入前注入计划说明（`input` 事件的 `transform`）、激活 `exit_plan_mode`；模型提交方案 → 同一张卡问"批准 / 继续规划" → 批准则关模式并把方案交回执行。`/plan` 是 pi 的斜杠命令，自动出现在 Composer 补全里。守卫：`question-card.test.tsx`、`plugin-contract.test.ts`。

### 2.1.7 跨重启记住阅读位置

`lib/readingPosition.ts` 存 `{ following, offset, delta }`：`following` 为真 = 当时贴着底 → 重开继续贴底；否则记**锚点行在会话文件里的字节偏移**（`MessageView.offset`）+ `delta`（视口顶端在这行内部往下多少像素）。键是**会话文件路径**：行 id 每次载入现生成、重启后全变；会话文件路径与行字节偏移稳定，哪怕中间 pi 又追加了几轮，"读到哪一行"仍对得上。

- **什么时候存**：采样落地（`flushSample`）与主动贴底（`followTail`）；`followTail` **只在 `initialized` 之后才写**（打开会话头几帧的 `ResizeObserver` 会先走到这里，写 `null` 会当场抹掉"上次读到中间"）。实时追加的行没有偏移时这一格不记，下次采样再试。
- **存在哪**：`localStorage('piggy:reading-position')`，一个键装全部会话，按 `at` 保留最近 `MAX_ENTRIES = 200` 个；不写 `~/.piggy/config.json`（高频小状态不应塞进共享配置）。形状校验从严，读不出/坏 JSON 一律当作第一次打开。
- **还到哪**：`reconcile()` 打开会话那一次——`restoreSavedPosition()` 先把偏移翻回当前窗口的行键（翻不到就贴底），失败才 `followTail()`；`acceptNavigation` 后跟随意图由落点决定。
- 守卫：`reading-position.test.tsx`、`transcript-page.test.tsx`；`ui:startup` 的分页/重载段。

### 2.1.6 回合级过程折叠 + 「工作步骤展示」四档

**折叠边界**：一轮 = 一条 user 行 + 到**下一条 user 行之前**的所有行。段内分三类：

| 类别 | 判据 | 处理 |
|---|---|---|
| 打开输入 | 第一条 user 行 | 永不折 |
| **过程** | 思考行 / 工具行 / 中间助手消息（带工具调用、或不是最后一条回答的助手行） | 折进那一行 |
| **最终回答** | 段内**最后一条**有可见正文、且不带工具调用的助手行 | 行不折；行内思考算过程 |

最终回答经常是 `[思考, 正文]` 一条消息：正文必须留着，思考属于过程。DSH 口径是 `inlineReasoning`——折叠时**只藏最终回答里的思考块**（`AssistantNodeView` 的 `reasoningHidden`）。Piggy 同样：`FoldRowInput.hasThinking` 让"只有一问一答、但回答带思考"的一轮也可折；`Transcript` 只在折叠态给回答行传 `hideReasoning`，展开回合后思考行回来。

折叠行（`features/chat/TurnFoldRow.tsx`）：**33px**、标题 13px/500（`已完成工作` / `已停止` / `处理失败`）、右侧耗时等宽数字（`12s` / `1m 05s` / `1h 02m`）；同时是"这一轮到此结束"的分隔线——横线用 `flex:1` 的元素画在标题右侧，**不画 border-bottom**（否则标题底下多一条重复线）。中止/失败的回合标题仍画，但不给折叠。

用时 = 段内最后一行时间戳 − user 行时间戳；缺任一端（或时间倒挂）就是 `null`，不编数字；`compact` 档不显示耗时。

**五种不折的情况**：① 正在跑的那一轮（用户正看着它长）；② 挂着还没回答的提问卡的那一轮（pi 阻塞在工具里、没有流式行，按 ① 判会误当成已结束；`FoldRowInput.pendingQuestion`）；③ 中止/失败的回合（过程是排查现场）；④ 段内没有过程（一问一答、且回答里没有思考：标题仍画，没有折叠动作）；⑤ 分页窗口从半途开始的那一段（不知道从哪儿开始）。

**四档**（`PerfConfig.transcript_detail`，对应 DSH `ui-chat.transcriptView`）：

| 档 | 历史回合 | 折叠行 | 思考摘要 |
|---|---|---|---|
| `compact` 简洁 | 折 | 只有状态，**不带耗时** | 隐藏（落定后） |
| `standard` 标准（默认） | 折 | 状态 + 耗时 | 首行 |
| `detailed` 详细 | **不折**（摊开） | 状态 + 耗时，可手动折 | 首行 |
| `verbose` 完全展开 | 不折 | **不出现** | 首行 |

**有意映射差异**：DSH 四档的很大一部分差异落在"回合内部的二级分组"上，Piggy 没有那一层——照字面搬会让 `detailed` 与 `standard` 完全一样。因此按"可见度单调递增"重排：两端（最省版面 ↔ 全可见）与 DSH 一致，中间两档各有着落。档位只改**默认开合**与**折叠行长什么样**，不改成员、也不清用户手动开过的选择。

**实现纪律**：

1. **不动行数组**：折起来的行仍占一个下标，只是不渲染（虚拟化器量到 0 高）。刻度梯的 `rowIndex`、虚拟化器测量、阅读锚点全按下标对齐。
2. **折叠记忆的键是会话文件偏移**（`stores/turnFold.ts`），不是行 id；`open` 写入必须换引用（zustand 同引用不通知，点击会"没反应"）；档位变化不重置手动选择；关闭 tab 时 `forget`。
3. **展开折叠时同步推开后续行**：折叠行在虚拟化器缓存的是 **0 高**；展开的那次 commit 一组行从 0 变成几十像素，而 React 仍按旧尺寸给同一个 `top`。`Transcript` 在 `useLayoutEffect`（依赖 `[plans, tailChanged, virtualizer]`）里量已挂载 `.pg-vrow[data-index]` 的真实高度、`resizeItem` 写回虚拟化器，并按测量值自己累加 `top` 直接写 DOM——不能用 `getVirtualItems().start`（还是旧尺寸算的）。`ui:issues` 用 MutationObserver 锁住"展开同帧不重叠"。虚拟行用绝对定位 `top` 而不是 `transform: translateY`（带 transform 的祖先会让子元素 `position: sticky` 不跟滚动，也干扰浏览器滚动锚定）。
4. **最终回答的思考**只在折叠态隐藏；展开后必须回来（`ui:issues` 的末尾思考段）。

守卫：`turn-fold.test.tsx`、`ui:issues`、`ui:startup` 四档设置路径。

### 2.1.5 一轮什么时候算结束（崩 / 休眠 / 没有 `message_end`）

转录里"这一轮还在跑"只有一个判据：`useMessages.tabs[id].streaming`（实时行、状态行、`Esc`/停止按钮的可用态都从它派生；由 `agent_start` 置真、`agent_settled` / `interruptTurn` 置假）。worker 崩溃、空闲回收休眠、pi 收尾却没发最终消息时，`message_end` 永远不会来；界面的唯一落地入口是 `stores/messages.ts::interruptTurn(tabId, reason, opts)`：

```
实时块（live 槽位）→ 转正成一条助手消息（stopReason: 'aborted' | 'error' + errorMessage: 原因）
                  → 行打 interrupted 标记 → streaming = false，turnStartedAt 清空
```

**触发**（`lib/tabEvents.ts`）：`pi:state` 报 `crashed` / `sleeping`；以及 `agent_settled` 时**还挂着流式行**（用 pi 的 `aborted` 字段区分用户中止与出错；`agent_settled` 还会清掉待答提问）。三条口径：

1. **部分输出算一条消息**：已流出的内容不丢；失败回合复用 `lib/turnFailure.ts` 的判读，直接画「已中止 + 原因」/「本轮失败 + 可能原因」；一个字都没流出来就不留空行。
2. **与 `piggy:resync` 去重靠标记**：`interrupted` 行不在会话文件里（pi 只在 `message_end` 落盘），所以 resync 前先 `dropInterrupted`，文件里那一轮的真身回来时不会变成两行。
3. 待答提问在 worker 崩/休眠与 `agent_settled` 时一起清掉（请求已无处可去）。守卫：`turn-interrupt.test.tsx`、`turn-failure.test.tsx`、`composer-primary-button.test.tsx`。

### 2.1.9 运行中指示（`RunningStatus`）

```
─────────────────────────────────  ← 0.5px 分隔线（最后一行有输出时才画）
 🐷  运行中，用时 12秒 ···          ← 12px / deep-diving 蓝 / 文字扫光 / 等宽数字
```

挂在转录**内容流的最末尾**、滚动容器**里面**（不是浮在输入框上的状态条）；对齐 DSH `RunningStatus` / `.running` 样式。

| 维度 | 口径 |
|---|---|
| 何时挂 | `streaming` 为真（`agent_start` → `agent_settled`），不只是"正在出字"；工具在跑、模型没出字时同样在。与 `TurnFoldRow` 互斥：落定后才有折叠标题 |
| 与滚动的关系 | 它在虚拟列表之外：出现/消失本身就是一次高度变化。贴底由**内容层 `ResizeObserver`**（`TranscriptViewport.attachContent`）统一上报——任何长高（这一行、分隔线、行测量、图片、markdown 重排）都算数；漏了这条，跟底读者会在"用户消息落地 → 模型开吐"之间被留在离底 34px |
| 时钟起点 | `TabMessages.turnStartedAt` = `agent_start` 到达时的本机时间（`agent_settled` / `interruptTurn` 清掉）；不能用最后一条用户消息的时间戳倒推（流式中用户还能入队） |
| 跳动 | 每秒一次（DSH `LIVE_RUN_CLOCK_INTERVAL_MS = 1000`），**时钟只住这一行**；本仓禁 `setInterval`，用可 cleanup 的递归 `setTimeout` |
| 格式 | `1秒` / `1分5秒` / `1小时2分5秒`（秒必显、满分钟才出"分"、不补前导零）；与折叠行的 `12s`/`1m 05s` 故意两套 |
| 不足 1 秒 | 按 1 秒显示（`Math.max(1000, …)`），不闪 "0 秒" |
| 没有起点 | 只写「运行中」，不编数字 |
| 分隔线 | 最后一行**有输出**才画：用户气泡、空助手行都不算；刚发出去那一瞬间状态行直接贴在气泡下面 |
| 读屏 | 隐藏的 `role="status" aria-live="polite"` 只念「运行中」；每秒变的数字不进无障碍树 |
| 图标 | **猪头线稿**（内联 SVG，16×16、1px 描边、`currentColor`，深浅主题共用）；不用位图/动图，14px 上的"活"由文字扫光负责 |

**文案用「运行中」**，不是 DSH 的「深度求索中」——那句是 DeepSeek 的品牌说法，这一行只表达"这一轮还在跑"；用时算法仍照 DSH。守卫：`running-status.test.tsx`、`ui:startup` 流式段。

样式值：12px/22px（不是 12px 常规的 18px 行高）、`margin-top: 12px`、颜色 `--pg-deep-diving`、图标 footprint 14×14、分隔线 0.5px + `margin: 8px 0 10px`；等宽数字 `font-variant-numeric: tabular-nums`，扫光取 `--pg-deep-diving-shimmer`。

### 2.1.1 转录的分页与滚动

**分页**：打开会话只读**尾部一页**（`session_page`），省的是客户端 IPC 载荷、JSON 解析、store 内存与刻度梯重建；会话文件仍是 pi 的 append-only JSONL，Piggy 只读不写，磁盘占用不变。一页 = 默认 50 行且至少覆盖 5 轮，上限 300 行 / 1 MiB（03 §2.19）。`loadTail` 成功后并行拉 `session_outline`（整段轮次轮廓，供刻度梯）与 todo 投影；没有会话文件或读失败时退回 `pi_get_messages`（`hasMore=false`，不显示「加载更早」）。首屏 `hydrated=false` 时显示「载入历史…」，`loadTail` 结束即撤；分页读失败在控制台留证据并回落，界面不留白。

分页返回的行带 `{role, message, offset}`（文件字节偏移），页元信息是 `{startOffset, endOffset, hasMore, hasNewer, branchy}`；偏移同时是刻度梯锚点与跨重启阅读位置的键（行 id 每次载入都会重生成）。`branchy` 标记这页走了整文件追分支的慢路径（出现 fork 或 `parentId` 链不连续时；Rust 沿 `parentId` 追叶子，03 §2.19），前端只按返回行渲染，不自行重排。

1. **向上**：`hasMore` 时内容流顶端显示「加载更早」/「载入历史…」（`data-load-older`）；`loadOlder` 向上接一页并返回新增行数。翻页**不许跳**：`TranscriptViewport.preserve()` 先按行锚点还位置（找不到锚点才退回 `scrollTopAfterPrepend` 的高度差兜底）；`pauseFollowing` 交还意图。
2. **换窗与向下**：跳到未载入轮次用 `loadWindowAt(before)`，只读目标页、丢掉旧窗口（`hasNewer=true`，`windowEnd` 记录窗口读完位置）。换窗期间实时消息不追加进窗口（`message_end` / `message_start` 在 `hasNewer` 时跳过）。窗口不在尾部时右下角并排「继续往下」（`data-load-newer`，逐页读完）与「回到最新」（`data-to-latest`，重载尾页并恢复贴底）；两颗带文字按钮 `width:auto; height:30px; nowrap`，各自有独立盒子（不塞进 34px 圆钮）；「继续往下」把新进来的第一行对齐到视口顶部，滚轮续页不替读者滚动。续到尾部 `hasNewer=false` 后实时追加恢复。
3. **滚轮到底自动续一页**：判定挂在 `wheel` 上而不是 `scroll` 上（挂 scroll 会自我级联；隐藏面板 `clientHeight=0` 距离恒 0 同样级联）；一次手势最多续一页，距底 ≤240px 或内容还不够滚时触发；程序化滚动不触发。
4. **默认跟随尾部**（容差 25px）：第一页灌进来贴底，之后新内容继续贴底，直到**读者自己往上滚**才交还控制权。归因看"位置相对上一次被认可的位置有没有变"（`TranscriptViewport.observation` / `movedByReader`）；意图只在采样（`scrollend` 或 500ms）时按"离底 ≤25px"重判（`ScrollFollow.sample`）。**采样窗口内谁都不许贴底**（`reconcile` / `onResize` 见到 pending 直接返回），所以内容长高不会把读者拽回去；程序化贴底不改变意图；读者滚回底部时跟随自动恢复。
5. **只有一条贴底路径**：跟随意图由 `TranscriptReading` 独占；`following` 为假时不会有人偷偷调用 `toBottom`。`following=false` 且没有 `hasNewer` 时右下角出现 34px 圆形「回到底部」（`data-to-bottom`）；`following=true` 时隐藏。
6. **内容层统一上报高度**：`TranscriptViewport.attachContent` 在内容层 `.pg-transcript-content` 上挂一个 `ResizeObserver`，任何长高（行测量、运行中行、分隔线、图片、markdown 重排）都报 `resize`，由阅读层按意图决定贴不贴底。**布局恢复**：dockview 把非活动面板的内容摘出 DOM（组件不卸载，`clientHeight = 0`）；`layoutHeight` 取自虚拟化器的 `scrollRect.height`，摘出时所有读写路径因 `readMetrics() === null` 变成空操作，避免写位置/采样把跟随判死。重新有布局时 `settleAfterLayout()` 按意图二选一（跟随 → 贴底；读者接管过 → 还原行锚点），并补一帧（行高从估计值变实测值可能残留几十像素）。
7. **ResizeObserver 纪律**：尺寸订阅统一走 `lib/resizeWatch` 共享实例（`watchSize`），回调里只读布局 + setState，不写几何；**被观察元素不能由这次回调的输出决定大小**（刻度梯量转录带、不量 `.pg-rail`；`Transcript` 量内容层、不量自身）；贴底幂等。`ResizeObserver loop` 警告只说明当帧未收敛，判据是有无可见跳动；`lib/resizeProbe`（仅 DEV）点名来源。转录内容层观察者归 `TranscriptViewport`，不通过共享实例。
8. **虚拟化**：行用 TanStack Virtual 绝对定位；每行带 `data-index` 并挂 `measureElement`（缺 `data-index` 测量会被静默丢弃，行高停在估计值导致重叠）；行高变化由虚拟化器自己量。`ids` 身份稳定，结构变化才变。折叠计划不改行数组（§2.1.6）。展开态/`CodeBlock` 用户选择存在 `lib/rowMemory`（键含 `tabId`、行键、插槽、开关名），熬过滚动卸载；关闭 tab 时 `forgetRowTab`（`EditorArea`）；休眠唤醒后行 id 会重新生成，旧键自然不再命中。虚拟化只卸载 DOM，不丢 store 与阅读锚点。
9. **阅读锚点**：`ReaderAnchor = { key, delta, top }`——`readerAnchorOf` 取视口顶端那一行并记行顶到视口顶的偏差；`readerTopFrom` 还原时按当前行起始像素重新求位置并钳制；锚点行不在窗口时退裸 `top`（换窗/被截断）。
10. **当前轮次与刻度梯**：`activeTurnOf` 用阅读线 `min(120, height/4)` 所在行（§2.6）；贴底时取最后一条已载入刻度。流式时跟随意图（非瞬时几何）决定当前轮，避免刻度在"最新"与"阅读线"之间逐帧翻。
- **守卫**：`transcript-page.test.tsx`、`transcript-scroll.test.ts`、`transcript-rail.test.tsx`、`turn-rail.test.tsx`、`reading-position.test.tsx`；`ui:startup` 的打开即贴底/翻页不跳/向下续页/滚轮段（真滚轮、按帧采样、当前刻度倒退次数、跟随丢失次数、贴底差）与分页几何段。

## 3. 状态管理细则

### 3.1 结构态：messagesStore（normalized）

每个 tab 一份 `TabMessages`（zustand + immer，结构共享）：

```ts
interface TabMessages {
  byId: Record<MessageId, MessageView>;
  ids: MessageId[];                 // 稳定行源（虚拟化/折叠/阅读锚点都按下标对齐）
  keys: Set<string>;                // role:timestamp 去重
  streaming: boolean; turnStartedAt: number | null;
  pendingId: string | null;         // 正在流式的那一行
  commitSeq: number;                // 只在 pi:commit +1（帧不动它）
  toolCalls: Record<string, { name: string; args?: Record<string, unknown> }>;
  toolResults: Record<string, ToolResultView>;
  hydrated: boolean;
  // 分页（03 §2.19）
  pageCursor: number | null;        // 已载入第一行的文件字节偏移
  windowEnd: number | null;         // 已载入窗口的读完偏移（向下续页游标）
  hasMore: boolean; loadingOlder: boolean;
  hasNewer: boolean; loadingNewer: boolean;
  outline: OutlineTurn[] | null;    // 整段轮次轮廓（刻度梯）
}
```

- **写入路径**：`applyFrame` 只改 `pendingId` 那一行的 `live` 槽位（§3.2）；`applyCommit` 处理 `message_start` / `message_end` / `agent_start` / `agent_settled` / `compaction_*` / `auto_retry_*` / `extension_error` / `piggy:resync` 等结构事件；`hydratePage` / `prependPage` / `appendPage` 管分页（`prependPage` 返回新增行数，供调用方修正位置；`appendPage` / 换窗更新 `hasNewer`）；`setOutline` 存整段轮廓。
- **行登记**：所有行（hydrate / 分页 / 实时）都经同一个 `register`/`pushMessage` 入口：过滤 `system` 行、按去重键判重、给行 id（`role-时间戳-序号`）、建 `toolCalls`/`toolResults` 索引、索引工具结果时算改动行数、识别 `compaction` 行。`toolCalls` 索引让工具结果行找回调用参数摘要；`toolResults` 让助手消息里的 `toolCall` 块就地接上结果。
- **派生值**：`changedStatsOf`、`todoBaselines` 等从 store 现算，依赖 `commitSeq` + `ids`，不订阅每帧换引用的 `byId`/`toolResults`。`Row` 用行切片选择器只订阅自己一行（§3.2）。
- **`hydratePage` 会重置该 tab 的行**（`byId`/`ids`/分页字段），所以打开/换窗才调用；已装过的 tab 不重跑 `loadTail`（§2.1）。
- **动作面**：`hydrate`（整段消息，回落路径）、`hydratePage` / `prependPage` / `appendPage`、`setOutline`、`setLoadingOlder` / `setLoadingNewer`、`interruptTurn`、`extensionError`、`remove`；`applyFrame` / `applyCommit` 由 `tabEvents` 驱动，`applyCommit` 内部经 `beginPending` / `finishPending` 维护流式行的生死。
- 操作与刷新口径：任何写操作后重新拉取列表/概览，不做前端本地合并；状态「当前生效」以 Rust/pi 返回为准。

### 3.2 流式的这一行**就是**转录里的那一行

`message_start`（助手）时 `messagesStore` 就建出这一行并进 `ids`，行里带一个 `live` 槽位（`contentIndex → { kind, text, toolName?, toolCallId?, args? }`）；帧只往槽位里累加；`message_end` 把权威内容填进**同一行**、清掉 `live`。**行的 id 与下标都不变**，React 不重挂、不重排、不重复；`MessageView` 对 `view.live` 与权威 `message` 用同一个渲染器（流式与落定是同一个 node，只是数据源变）。

- **内容在 store，DOM 只是视图**：帧写 `byId[pendingId].live[contentIndex]`，节点被虚拟化卸载 / 面板被摘出 DOM 都无所谓，重新渲染按槽位重建；不需要 `attach`/`detach`/回调 ref 那套 DOM 引擎。
- **槽位编号是消息内的 `contentIndex`**：与 pi 的 `AssistantMessage.content` 下标一一对应，转正前后 React key 不变；`live` 块按 `kind`（text/thinking/tool）渲染，文本流式走 `StreamingMarkdown`（§5.1）。
- **一轮的边界由事件层认**：`message_start` 建行（若上一轮还遗留未转正的 pending 行，先就地落定、内容不丢）、`message_end` 就地转正、`agent_start` 置 `streaming` 与时钟起点、`agent_settled` 结束本轮并兜底落地掉队行（`tabEvents` 按到达顺序处理，同一 IPC 通道保证顺序）。`piggy:resync` 前先丢掉 `interrupted` 行与 pending 行，再灌 entries。
- **工具行是一行、不是两行**：助手消息里的 `toolCall` 块从 `toolcall_start` 就渲染成 `ToolRow`（`data-state="running"`），结果到达时按 `toolCallId` 并进同一行（`toolResults` 索引），React key 不变。结果**不在当前窗口**时（分页从半途开始）才退化成单独一行。
- **单帧代价**：一次 store 写入 + 一次字符串拼接；订阅面只有那一行（行组件只选自己行的切片，immer 让其余行引用不变）。转录本体与虚拟化器**不会**因为一个 token 重渲染：`ids` 身份只在结构变化时变。
- 守卫：`transcript-live.test.tsx`（两条助手消息不串块、工具行不被吞、转正不重挂、流式文本在 store）、`ui:startup` 流式段。

### 3.3 store 之外的规则

- 输入框草稿、面板开合、调色板/帮助/关于、主题、扩展 Widgets、待答提问、队列影子、todo、轨迹、Fleet 各归自己的 store/组件局部 state；`messagesStore` 只放转录结构与流式槽位。
- React Compiler 负责组件级 memoization；**禁止**手写 `useMemo` 包 store 派生（除非 profiling 证明必要），保持代码可被编译器分析；`Row` 的切片选择器是刻意保留的订阅边界。
- **外部可变状态红线**：render 中读取模块级可变状态（registry/Map/数组缓存）会被编译器当纯函数缓存首帧结果——此类读取必须走 store 订阅，或在文件顶部声明 `"use no memo"`（`CommandPalette` / `HelpOverlay` 即此例；见 09 §3.2）。
- 前端红线（eslint）：`pi:frame` 处理路径（`lib/ipc.ts` / `lib/tabEvents.ts` / `stores/messages.ts` / `lib/coalesce.ts`）禁止 React 导入与 `useState`/`useReducer`/`setState`；禁止 `setInterval`；`features/chat/**` 禁 antd；`dangerouslySetInnerHTML` 仅 `CodeBlock` 的 Shiki 输出（§5.2/§9）。
- IPC 封装在 `lib/ipc.ts`（Tauri 直通；浏览器模式切 `lib/mockBackend.ts`）；`ipc-names.test.ts` / `ipc-mock-coverage.test.ts` 静态核对命令名、mock 覆盖与 `TAB_SCOPED`，mock 不得比真实后端宽松。

## 4. 流式渲染管线（渲染分帧核心）

### 4.1 帧的旅程

```
pi:frame:{tabId}（≤60Hz）
  → lib/ipc 订阅；帧对象原样交 tabEvents（前端不做逐帧 zod 解析）
  → messagesStore.applyFrame(tabId, frame)      // 只写 pending 行的 live 槽位
      signals        → 建槽位（text / thinking / tool），定块的形状
      text/thinking  → live[contentIndex].text += delta
      toolArgs       → 同上（原始 JSON）；够完整时解析一次供摘要用（toolRowModel）
      usage          → 不消费（状态行走 pi_get_session_stats）
  → Row 切片订阅：只有那一行重渲染
  → TranscriptViewport 内容层 ResizeObserver / reconcile：跟随态贴底，读者接管不动
```

- **后台 tab 的帧照收**（`tabEvents` 不按活动 tab 过滤）：没有可见节点时只是往 store 累加字符串，不触发布局；切回来不会缺一段。
- **`hasNewer` 换窗期间**：不建流式行、不追加实时提交（窗口不在尾部）；回最新时整页重载。
- 帧与 commit 走不同的 Rust 通道；`agent_start` 与紧随其后的帧走同一 IPC 通道，到达顺序即发送顺序（事件层据此认轮次边界，§2.1.5/§3.2）。

### 4.2 帧内工作量上界

单帧工作 = 1 次 store 写入（N 个槽位的字符串追加，N ≤ 该 16ms 内到达的帧合并后的项数，由 Rust 合帧器保证 ≤60 帧/秒）+ 那一行的重渲染。**与历史消息数无关**（`ids` 身份不动，虚拟化器不重算）、**与输出 token 速率近似无关**（合帧器削峰）。这就是"任何一帧的工作量有上界"的准确含义：流式文本、工具行、思考行都只改自己那一行；markdown 增量解析只重解析尾部（§5.1）；内容长高最多触发一次内容层 resize 与跟随判定。

### 4.3 流式行转正（commit）

`message_end` 到达（`pi:commit` 通道）：

1. 权威消息填进**流式那一行**（`finishPending`）：`message = m`、清 `live`、补 `toolCalls` 索引与去重键（`toolResults` 随 `toolResult` 行登记）。**行的 id 与下标都不变**——没有"撤下来再放上去"，没有闪烁与重复。
2. React 只把同一行的 props 换掉：流式文本 `StreamingMarkdown` → 落定 `Markdown`；思考/工具行从流式形态换到落定形态（同一套组件、同一 key）。`message_end` 的 `stopReason`/`errorMessage` 触发失败卡片；操作行（复制/时间）只在落定后出现。
3. `agent_settled` 结束本轮（`streaming=false`、`turnStartedAt=null`），并兜底落地"还挂着流式行"的轮次（§2.1.5）、撤掉 retry/compaction 提示行、清待答提问。
4. 滚动由**跟随意图**决定：内容长高时 `following` 为真才贴底；读者接管过就不动他的位置，右下角给「回到底部」（§2.1.1）。

### 4.4 工具执行增量

工具行的生命周期（`ToolCallRow` / `ToolRow`）：

1. 助手消息的 `toolcall_start` 信号建 live 工具槽位，`ToolRow` 立刻出现（`data-state="running"`，标题 + 参数摘要；参数 JSON 逐步解析，够完整时给摘要）；
2. 结果到达（`message_end` 的 `toolResult` 或窗口外兜底的 `toolResult` 行）→ `toolResults` 索引按 `toolCallId` 接上 → 同一行 `data-state` 变 `ok`/`error`，展开才渲染代码卡片/diff；`toolCallId` 不变、React key 不变；
3. `bash` 行在结果到达前也可展开查看**完整命令**（`CommandBlock` + 独立复制，§5.2）；`tool_execution_start` 目前只被轨迹消费。

**当前缺口**：`tool_execution_update.partialResult` 已在协议与 Rust 分派里存在，但转录尚未渲染累积中的工具输出——执行中只显示运行态（与完整命令，若是 bash），输出在结果落地时一次出现。不要按"工具卡片会逐段刷新输出"理解当前页面。

### 4.5 长会话与考古

- 转录**按页装载**（§2.1.1、03 §2.19）：打开只读尾部一页，往上的历史点「加载更早」再读；压缩在历史里是一行可见的「上下文已压缩」，带全细节（此前 token、保留边界 `firstKeptEntryId`、涉及文件、摘要调用用量、可展开的摘要全文，03 §2.19/§3.0f）。数字口径：对话里的压缩行是账本行（精确到个位），轨迹摘要行用 K 缩写；**`system` 消息永不进转录**。
- 读到哪记到哪：会话内切换面板按行锚点还位置；跨重启按"会话文件 + 行字节偏移"恢复（§2.1.7）。跳到很久以前的某一轮走刻度梯换窗（§2.6）。
- 没有独立的"考古模式"（`get_entries` 游标分页视图）；`get_entries` 只用于轨迹快照（§1.10）。
- 没有分支树视图：pi RPC 没有"就地切换分支"的入口（02 §9 C11），只读树没有可操作项；要做得先有该协议入口。

### 4.6 流式的内容活在 store 里

结构性的约束：流式文本只存在 `messagesStore` 的 `live` 槽位里（§3.2），DOM 是它的视图；节点卸不卸载、换不换都不影响内容。以下纪律与实现无关：

1. **没有布局就没有"底部"**：`clientHeight === 0` 时不写 `scrollTop`、不采样（`TranscriptViewport.readMetrics()` 返回 `null`，所有读写路径变成空操作）；否则 0/0/0 会被读成"已经贴着底"，对后台 tab 是白做功，对可见性切换是假基线。
2. **一轮的边界由事件层认**（`message_start` / `message_end` / `agent_start`），渲染侧不能"下一帧再清"来替代——清晚了会把新一轮开头已经收到的帧抹掉。
3. **后台 tab 的帧照收**（§4.1）；切走再切回不丢内容。

守卫：`src/test/transcript-live.test.tsx`；`ui:startup` 的流式段按"通道发出的字数 − 可见字数"对账，并要求这一轮结束时 `data-streaming` 撤掉、文本在转录里**只出现一次**（"实时一份 + 提交一份"就是重复打印）。

## 5. Markdown 与富内容渲染

### 5.1 流式**也**渲染 Markdown（增量解析）

两段都渲染 Markdown，走不同解析路径：

- **流式阶段（`live` 槽位）** → `StreamingMarkdown`：`IncrementalMarkdownParser` 冻结前缀 + 只重解析尾部（DSH `ui-primitives/src/markdown/incremental.ts` 同构）。`UNSTABLE_TAIL_BLOCKS = 2`：至少留最后 2 个块继续重解析；切点必须落在**空行之后**（或文末），否则跨块的块会变义（`标题\n---` 被切成段落+分隔线、缩进代码丢缩进、列表惰性续行被切断）。已冻结的块连 **React 元素**一起复用（引用不变 → React 跳过子树），不是只缓存解析结果。非追加输入、换了行身份（`memoryKey` 变）或文本缩短时整段重置；畸形 markdown 退回纯文本，不白屏。
- **转正阶段** → `Markdown`：`marked.lexer()` 整段 → token 树 → React 元素，`memo` 住（文本不变不重解析）。引用式链接 / 脚注在流式期间是字面，靠这次全量解析自愈；流式中折叠过的代码块用同一 `memoryKey` 在转正后仍记得。

三条实现约束：

1. **键 = 块的绝对源偏移**（`marked` token 的 `raw` 累加严格等于源串长度）。用下标不行：前面的块一合并/拆分，后面所有下标都变 → 全部重挂。
2. **冻结段与尾部拼成同一个数组**再交给 React。写成 `{frozen}{tail}` 两个兄弟数组时，React 会按"第几个数组"给隐式键加前缀，同一个块从尾部挪进冻结区就变成换键 → 卸载重建。
3. **流式中的围栏代码块不上色**，也不做"长输出默认折叠"的自动判定（等这块长完再判）——见 `CodeBlock` 的 `streaming`。

代价（固有，不是 bug）：尾部 1~2 块会看到"字面符号 → 成形"的跳变（半截 `**加粗`、未闭合表格先按字面显示，补齐后成形）；DSH 同样，只是不稳定区压到 2 块。

**为什么是 marked，且只当 parser 用**：`marked.parse()` 出 HTML 串 → `dangerouslySetInnerHTML` 要额外引 sanitizer，还挂不上自有组件（围栏没法直接换成 `CodeBlock`、链接只能事件委托）。本仓用 `marked.lexer()` → token 树逐节点出 React：不产生 HTML 字符串、原始 HTML 只当文本、围栏直接进 `CodeBlock`、外链走宿主命令。语法覆盖 = marked 的 **GFM**（表格 / 任务列表 / 删除线 / autolink 全开），`breaks: false`、同步解析。选择 marked 的理由是 GFM 覆盖、解析速度与产物体积都满足预算，且少一层依赖；代价是 KaTeX / 脚注不支持（Piggy 当前不用）。

四条硬规则：

1. **原始 HTML 不进 DOM**：`html` token 按纯文本渲染（`<script>`、`<img onerror>` 都只是字面量）；Markdown 路径不产生 HTML 字符串。
2. **URL 白名单**：链接只认 `http:` / `https:` / `mailto:`，图片只认 `http:` / `https:`；其余（`javascript:` / `data:` / `file:` / 锚点 / 相对路径）降级成纯文本并显示原地址（图片显示替代文本）。
3. **链接点击不导航 webview**：`preventDefault()` → 宿主命令 `open_external_url`（Rust 侧 `validate_external_url` 再校验 scheme）。
4. 围栏 → 我们自己的代码卡片（§5.2：shiki 按需高亮 / 折叠 / 复制 / 行数）；转义与高亮 HTML 是唯一允许进入 DOM 的 HTML 路径（`CodeBlock` 的 Shiki 输出）。

守卫：`markdown.test.tsx`（含冻结区 DOM 节点身份不变、setext / 未闭合围栏 / 引用定义在后 / 惰性续行 / 缩进代码 / 表格六种构造的流式逐字符用例）、`codeblock.test.tsx`。

### 5.2 代码块

**高亮（`highlight.ts` + `CodeBlock.tsx`）**

- Shiki **按需**：core + oniguruma 引擎 + 语言包全部动态 import，初始包不含语法；语言表是**静态字面量** `import('shiki/langs/x.mjs')`（`highlight.ts` 的 `LOADERS`，当前 86 门），**不许写成模板变量**：Vite 的 dynamic-import-vars 不分析裸说明符，产物原样保留 → 浏览器抛 `Failed to resolve module specifier`，代码块落到「未能高亮」而不是正常高亮。新增语言 = 往表里加一行。
- 别名归一（`bash→shellscript`、`ts→typescript`、`c++→cpp`、`text→不高亮`…）；不认识的标签**界面明说"未收录此语言"**，加载失败**明说"未能高亮"** + `console.warn`，不静默降级。
- 全局 LRU 上限 16 语言（shiki 不能卸载语言，超限整体重建 highlighter）；进入视口才高亮（IntersectionObserver；无 IO 环境立即高亮）；双主题 `github-light` / `github-dark` 走 CSS 变量，换主题零重解析。
- **diff 的部分高亮**：`diffLineKind()` 逐行判 `add / del / hunk / meta / ctx`，经 shiki `transformers[].line` 打在 `<span class="line">` 上（不切 HTML 字符串）；判定顺序先 `+++`/`---` 再 `+`/`-`（文件头不是增删行）；底色取 VS Code Dark+/Light+ 的增删背景（`--pg-diff-*-bg`，透明度约 0.13–0.15）+ 左侧 3px 色条（`--pg-diff-*-gutter`）。

**折叠（长内容必须够得到）**

- 标题栏常驻折叠开关：`collapsible` 或 ≥6 行时出现；标题栏左侧语言/标题 + 行数 + 高亮状态，右侧折叠 + 复制（24×24）。
- `> AUTO_COLLAPSE_LINES (40)` 行**默认折叠**（只判定一次；流式中不判；用户已展开过则不再自动折；选择由 `rowMemory` 跨卸载记住）。折叠只改显示（`display:none`），全部行仍在 DOM（`ui:startup` 核对折叠后 DOM 行数不丢）；展开后全部可见可选。
- 正文 `max-height: 420px`，实际超高时压底给「显示更多/收起」。**量的是 `<pre>` 不是外层 body**（限高长在 `pre` 上，量外层恒得"没超高"）。超过 420px 只压可视高度、不截断内容，展开后可 Ctrl+F / 选中 / 复制。
- 病态超长（`> MAX_RENDER_LINES (4000)`）**显式截断并说清截了多少** + 「仍要全部显示」。

**工具结果是"窄行 + 展开"**：

```text
▸ 读取     · src/module1.ts                    ← 折叠：24px 一行
▸ 运行命令 · pnpm test -- --grep boundary-1
▸ 搜索     · boundary1\(
   展开 ↓ 运行命令先给「命令」块（完整多行脚本 + 独立复制），再给输出卡片；
           其它行是完整结果（代码卡片：高亮 / 行数 / 复制 / 超高展开）
```

- 几何对齐 DSH：`DisclosureRow` 的 **24px 行高 / 16px 前导框（字形 14）/ 标题 13px/24px `flex:none`**，`ToolRow` 的 **2×2 圆点 `margin: 0 8px` + 摘要 `flex:1` 单行省略号**；折叠时前导框显示图标、hover/聚焦换下箭头（`DisclosureRow` 的 `.pg-drow-icon` / `.pg-drow-chevron`）。
- 标题与摘要表在 `features/chat/toolRowModel.ts`，逐条对应 DSH `tool-call-model.ts` 的 `TOOL_VARIANTS` / `VARIANT_TITLE_KEYS` / `SUMMARY_KEYS`；参数键按 pi 的 schema 写（`bash.command` / `read.path` / `grep.pattern`…）。
- **摘要要的是调用参数**（toolResult 只有 `toolCallId/toolName/content/isError`）→ `stores/messages.ts` 的 `register()` 建 `toolCalls` 索引（hydrate / 分页 / 实时都经过）；索引断掉时**退到结果首行**并标 `data-summary-source="result"`，绝不编命令；失败行取结果首行并标红。
- **bash 展开正文先显示完整命令**（`CommandBlock`）：折叠摘要只取首行；命令原文 `pre-wrap` 全显，复制按钮在命令块自己头部（复制命令，不是输出；输出卡片保留自己的复制）；命令还没结束时也允许展开。
- **折叠 = 正文不挂载**（与 DSH 的 `{open && children}` 一致）：折叠时那块代码卡片根本不存在，`IntersectionObserver`/shiki 也不跑；因此 Ctrl+F 搜不到折叠的工具结果，与 DSH 一致。
- 几何由 `ui:startup` 的 compact 段断言：工具窄行高 ≤26px、连续三行 ≤88px（DSH 节奏 24×3 + 6×2）、折叠时正文不在 DOM、点开出现代码卡片。`inferToolLang()` 按内容认 diff、按 toolName 认 shell，其余纯文本；pi 的 toolResult 不含路径，`read`/`write` 结果无法按扩展名选语言，保持纯文本。

### 5.3 特化内容

| 内容 | 渲染 |
|---|---|
| edit / write diff | 工具行内 `DiffBlock`（不实例化 Monaco）；改动标签页 `DiffView` + 自研 `FileDiff`（统一/并排、折行、无语法高亮）；数据与交互见 §2.1.3 |
| 图片（ImageContent / 附件） | 协议内联 base64 按对象缓存转 Blob URL；带本地 `path` 的块走 `fs_image_data`（Rust 工作区/敏感目录闸门 + 魔数校验）→ 转 Blob URL；**不使用 Tauri asset 协议**；点击灯箱（`ImageLightbox`） |
| 文件预览 | `fs_preview_read`（Rust 侧 5MB 上限与二进制判定：NUL / 控制字符 / 非 UTF-8 给占位与原因）；文本进 `MonacoHost` 只读实例；语言由 `langForPath` 判定；预览默认限工作区，工作区外需原生确认（03 §2.18） |
| bash 输出 | `CodeBlock`（按 shell 语法静态高亮）+ `[exit N]`；不是完整终端仿真/ANSI 转义渲染 |
| Markdown 内图片 | 仅 `http/https`（URL 白名单），渲染为普通 `<img>`，无灯箱 |

**Monaco 挂载纪律**（细节见 10 §2）：Monaco 只服务**文件预览（只读）**与**高级设置 JSON 编辑器**；聊天/工具/diff 不实例化 Monaco。所有挂载点经 `features/common/MonacoHost`（`monaco-pool.ts`）：懒加载独立 chunk；**可见才创建**（dockview 不活动面板不建编辑器，切回来再建）；保留水位 `MAX_LIVE_EDITORS = 6`，超出回收最久没显示过的隐藏实例（全部可见时允许临时超水位，没有"已达上限"拒绝路径）；卸载即 dispose；语言定义 `ensureLanguage` 必须在 `editor.create` 之前 await（未注册语言会被静默降级为 plaintext）；导入必须用 `monaco-editor/editor/editor.api` / `editor.worker?worker` 规范说明符（深路径 `esm/vs/**` 在 0.56 的 exports 下会解析失败）；编辑器外壳颜色手工镜像 `tokens.css`，语法着色来自 `themes:sync` 生成的 `vscode-theme-tokens.ts`。守卫：`monaco-pool.test.ts`、`preview-lang.test.ts`、`preview-binary.test.tsx`；`ui:startup` 的 Monaco/预览段。

文件预览头部：38px 一行（底 `0.5px` 发丝线），面包屑路径（目录灰、文件名亮）溢出用 `mask-image` 淡出（由测量加 `data-clipped`，不用省略号）；同一行显示语言；工具按钮 28px 圆钮、hover 才出底；「打开方式」`OpenPathAction` 用宿主文件关联/处理器列表（03 §2.11）。

## 6. antd 使用规范与主题（v6）

- **版本**：antd **6.x** + `@ant-design/icons` **6 配套**（成对升级）；React 19 原生支持，不再需要 `@ant-design/v5-patch-for-react-19`。
- **接入**：`App.tsx` 用 `ConfigProvider` 传 `theme={{ algorithm: dark/default, token: { borderRadius: 4, fontFamily: 'inherit', fontSize: 13 } }}`，外层 `antdApp` 提供 AppContext，`FeedbackBridge` 把 `message`/`modal` 静态调用桥到上下文实例（否则 toast 无主题/报错）。**没有**"一份 VS Code 主题 JSON 喂 antd/自研/Shiki/Monaco 全部消费方"的管线：外壳色与 `--pg-*` 来自 DSH 令牌（`styles/tokens.css`），Monaco 语法规则来自生成文件，Shiki 用 github-light/dark。
- **主题切换**：`useUi.theme`（默认 dark，持久化 `localStorage('pg.theme')`）→ 根元素 `data-theme` 切换整套 `--pg-*` CSS 变量 + antd algorithm；`MonacoHost` 调 `monaco.editor.setTheme`（`piggy-dark`/`piggy-light`，`monaco-setup.ts` 手工镜像令牌）；`TerminalPane` 在主题变化时重读计算后的 CSS 变量重设 xterm theme；Shiki 双主题由 CSS 变量切换，不重解析；组件不重挂载。
- **边界**：`features/chat/**` 禁止 antd（lint）；可在设置页、DialogRouter、`SessionsSidebar` 弹窗、`BashPanel`、`HelpOverlay`、`AboutDialog` 用 antd；`CommandPalette` / `SidebarRail` / `RightBar` / `EmptyEditor` / `SessionStatusLine` 自研或 antd-free。
- **GPU / 交互纪律**：不用 antd `Splitter`（布局统一 dockview + react-resizable-panels）；Modal/Drawer mask blur 保持关闭（不在 CSS 里开启）；禁止 layout 属性动画与大面积 `backdrop-filter`（`TodoPanel`/`QueueDock` 的小面积 `--pg-menu` blur 属于面板底色）；动画只用 `transform`/`opacity`。不引 pro-components；ESM tree-shaking 按需引入。
- **v6 API 注意**：部分组件 `size="middle"` 改为 `"medium"`；`List` 已弃用（新包名为 Listy，本仓按需自绘列表）；antd 的静态 `message`/`Modal` 必须走上文的上下文桥，不能直接调用。
- 守卫：`feedback.test.tsx`、`codeblock.test.tsx`；`ui:startup` 的预览/设置/关于段在真布局与真实主题下量。

## 7. 输入区（Composer）

布局：输入卡上方依次是 `TodoPanel` 与 `QueueDock`（同一 dock 槽，§2.1.4/§7.3）；卡内顶部是拖拽把手、textarea、斜杠补全；工具行左侧 `+`（只插入 `/` 触发补全；**没有 `@` 按钮，也没有 @ 提及补全**；默认占位文案中的「@ 文件或对话」尚未对应实现）+ 权限胶囊 `PermissionPicker`；右侧模型/思考胶囊 `ModelPicker` + 主键；卡下方 dock 是 `SessionStatusLine` + `ContextMeter`。

- **自动增高**：按 `scrollHeight` 量真实内容高度（长段落折行也算），最少 36px（1 行）、**最多 8 行**（`COMPOSER_INPUT_AUTO_MAX_H = 8×24 + 4 = 196px`），超过才出滚动条；输入卡/工具行/dock 的宽度与转录正文列同宽：`--pg-composer-max-w` 引用 `--pg-transcript-content-w`（920px），横向留白也一致（`24px + 预览滚动条让位 44px`）；`SessionWorkspace` 把 `data-rail-side` 挂在 `.pg-workspace` 上，转录与输入卡共用同一个 `--pg-rail-clearance`，开/关滚动条时同步收放。
- **高度拖拽**：输入卡**顶边**是一条 8px 命中区（`role="separator"`、`tabIndex=0`、`aria-orientation`），向上拖变大、向下拖变小，双击恢复自动；上下限 36 / 336px，与 CSS `min-height`/`max-height` 同值；`lib/composerSize.ts` 是唯一算术出口（`autoComposerInputHeight` / `clampComposerInputHeight` / `resizeComposerInputHeight`）；键盘 `↑`/`↓` 每次 ±16px；指针捕获后移出把手/卡片仍继续跟随；面板宽度变化时按新换行重算高度（只认宽度变化，避免自触发）。
- **手动高度是下限**：`max(手动高度, 自动高度)`，内容超过手动高度时仍自动长到最多 8 行；内容缩回后回到手动高度；双击把手回到纯自动档。
- **手势**：`Enter` 空闲发送 / 流式中入队（`followUp`）；`Shift+Enter` 换行；`Cmd/Ctrl+Enter` 流式中立刻插话（`steer`）；`Cmd/Ctrl+Shift+Enter` 流式中显式追加（`followUp`）；空草稿 + 流式中 + 队列非空时 `Cmd/Ctrl+Enter` = 把队列全部插话（`steerAll`，按 FIFO 逐条下发）；`Esc` 只 `abort` 不动队列，斜杠列表展开时先关列表；输入法合成期一律不触发发送/补全（`lib/keyboardComposition.ts`，`isComposing` 单独用不够，macOS 确认候选的 keydown 在 `compositionend` 后到达）。投递语义与"发送后是否回底"都在 `await` 之前按当前状态定下。
- **主键三态**（`data-send-mode`）：停止（`streaming` 且草稿为空；圆形实心方块；永远可点；点 `pi_abort`，队列不动）/ 入队（`streaming` + 有草稿；`followUp`）/ 发送（空闲；空草稿 `disabled`）。`aria-label` 与 `title` 按同一判据写（`停止` / `排队发送` / `发送`）；"还在跑"由 `agent_start → agent_settled` 划定，工具执行期间同样是停止态；没有「转向 / 追加」两粒按钮。
- **权限选择器**（`PermissionPicker`，工具行左侧）：三档（仅可查看 / 工作区内修改 / 完全权限）的名称、工具清单、是否有路径守卫全部来自后端 `permission_modes`，前端不硬编码；切换调 `pi_set_permission_mode`，成功后胶囊选中态即刻反馈（不弹全局 toast），失败 `toast.error`；运行期即时生效，唯一例外是从限制档升「完全权限」且配置了 MCP 时后端重启 worker（细节 03 §2.3、17 §1.2–1.4）。选项的说明来自 `describe`，选择器 footer 不写切档说明。
- **模型/思考选择器**（`ModelPicker`，工具行右侧）：模型来自 `pi_get_available_models` 按 provider 分组；thinking 档来自 `pi_get_available_thinking_levels`（由当前模型决定，不支持推理的模型只给 `off`；切模型后重新拉）；`Cmd+L` 发 `open-model-picker` 信号展开模型菜单，`Cmd+E` 循环 thinking。
- **斜杠命令**：`/` 触发补全（`get_commands` 的扩展/prompt/skill + Piggy 内建命令表混排，来源标扩展/prompt/skill/内建/pi 内建）。pi 的 `get_commands` 不返回 pi 自己的 24 条内建命令，`lib/slashCommands.ts` 补齐"Piggy 真做得到"的部分（`/compact`、`/new`、`/model`、`/help` 等，动作走已有路径），pi 有、Piggy 暂无入口的（`/fork` `/clone` `/reload` 等）仍可见并说明原因，绝不静默。选中内建且无须参数 → 立即执行；需要参数/暂无入口/pi 命令 → 插入 `/name `。提交时先按 `isKnownSlashCommand` 拦一道并 `dispatchSlashInput`（只拦认得的，避免误吞 `/` 开头的路径）；流式中内建指令仍可用。补全列表**全部渲染进 DOM**（上限 `MAX_SLASH_ITEMS = 200`），容器 `max-height: 260px; overflow-y: auto`，不在数据层用 `slice(0,8)` 硬截断；`↑`/`↓` 环绕移动并自动滚进视野、`Enter`/`Tab` 应用、`Esc` 关闭、悬停即选中；`pi_get_commands` 异步到达后按当前输入重算。
- **图片**：粘贴/拖拽/文件选择 → `PendingImage`（base64，无 `data:` 前缀；最多 6 张；`fileToPendingImage` 在 `File.prototype.arrayBuffer` 缺失时退回 `FileReader`）→ `prompt.images`。待发图片条**最左起排、一行、超宽横向滚动**（不换行把卡顶高）；每张 28px 缩略图（`<button>`、Tab 可达、`aria-label="查看图片 <文件名>"`）。**悬停预览**（`ImageHoverPreview`）：`fixed + portal`，长边按原图比例夹在 128–200px、上限在视口高度一半内，跟随光标右上、四向翻转与夹取，`pointer-events: none`（否则盖住光标会抖）；必须用真实元素而不是伪元素（伪元素跟随不了鼠标，且会被底部滚动容器裁掉）。**点开大图**走 `ImageLightbox`（portal 到 `document.body`；`Esc` 只关图且 `stopPropagation`，不能顺手中断本轮）；转录里的图片同样走灯箱。打开灯箱/预览时 `lockPage()` 冻结页面：根元素 `user-select: none`（选区跨元素，只给浮层设挡不住拖到转录）+ 锁 `body` 滚动；用**引用计数**，灯箱与悬停预览同时开着时最后一个关掉才恢复。`pendingImage` 与队列行也携带图片，取回/放回不丢。
- **发送之后的滚动**：判据在 `Composer.send()` 里按发送前状态定一次——`空闲 + 队列（含暂存）为空` = 这一条会起一轮，发完 `emit('transcript-follow-tail')`，`Transcript` 收到后 `returnToBottom()`（读者滚上去看历史也会被带回来）；流式中/队列里已有行的只是入队，内容没变，不拽读者。判据必须在 `await` 之前算（等 IPC 回来再读状态，中间的 `agent_start` 会把"起一轮"判成"入队"）。
- **占位文案**按优先级：① 空草稿 + 队列非空 + 运行中 → `⌘/Ctrl+Enter 插话发送全部排队消息`（有暂停项时带条数）；② 运行中 → 说明回车入队 / ⌘回车插话 / Esc 中断；③ 空闲 → 默认文案。
- 守卫：`composer-resize.test.tsx`、`composer-slash.test.tsx`、`composer-primary-button.test.tsx`、`image-preview.test.tsx`、`keyboard-composition.test.ts`；`ui:startup` 的斜杠补全滚动段与标题行几何段。

### 7.3 等待队列（QueueDock）

对齐 DSH `QueueDock`，但形态由 pi 的能力边界决定：pi 的队列是两个 `string[]`（`_steeringMessages` / `_followUpMessages`），**没有 id、没有图片、没有任何按条操作**，唯一内容读取口 `clear_queue` 还是破坏性的。因此分工是：

```
pi 的队列（权威：投递时机、顺序、FIFO）
   ↑ queue_update（全量快照，只有文本）
Piggy 的影子 stores/queue.ts（补 pi 给不了的：稳定 id / 图片 / 归属本地还是插件）
   ↓ pi_prompt{streamingBehavior}
QueueDock（输入卡正上方；特征钩子 data-queue-dock）
```

**流式手势**（对齐 DSH `submission-policy`，默认 `busyEnter='queue'`）：

| 手势 | 行为 | 备注 |
|---|---|---|
| `⏎` | **入队**（`streamingBehavior: 'followUp'`） | 空闲时直发 |
| `⌘/Ctrl+⏎` | 立刻插话（`'steer'`） | 下一个步进边界进当前回合；空闲时发送 |
| `⌘/Ctrl+⇧⏎` | 显式追加（`'followUp'`） | 与 `⏎` 同义，保留为显式手势（07 键位表） |
| 空草稿 `⌘/Ctrl+⏎` | **全部插话**（按 FIFO 逐条下发） | DSH 的 `steerQueue`；只在空草稿且队列非空时 |
| `Esc` | 只 `abort`，**不动队列** | 取回与中断解绑；工具行不放「转向/追加」按钮 |

空闲时 `⏎`/`⌘⏎` 都是直发（不带 `streamingBehavior`）；`streamingBehavior` 只在流式中发出。

**取回模型**（`clear_queue` 是整清，这是唯一诚实的形态）：

| 动作 | 行为 |
|---|---|
| 行内「编辑」/「取回」 | `clear_queue` 把**这一条及其后面所有条目**取出，缓存在本地（暂停态），pi 队列相应清空；暂停行原地保留、带「已暂停」徽标；确认条写明还带走几条 |
| 「继续发送」 | 按原序逐条重新下发（`followUp`），逐条确认；中途失败停在那里（已下发的不重发） |
| 「删除」（暂停行） | 只从暂存里去掉，不再下发 |
| 「插话」（队列中的行） | `clear_queue` → 把这一条从暂存摘出 → 尾巴按原序放回 → 这一条按 `'steer'` 发**一次**；不能直接再发一条 steer |
| 行内「编辑」 | 取回该条及尾巴 → 保存后自动按原序放回（Enter 到底）；`Esc` 取消则原样放回 |
| 「清空」/ 取回等破坏性动作 | 走**行内二次确认条**（chat 子树禁 antd，不能用 `Modal.confirm`），确认条写明代价 |

**事务口径**：

- `take` 清完立刻把**保留的前缀**按原序重新下发（同内容、同位置，用户看不到变化），`putBack` 靠 `alreadySent` 注册表跳过它们，不重复投递；`clear_queue` 返回值里没有的行（清空前已被 pi 吃掉）不重建，只提示"有 N 条已经开始发送"。
- `steer` 必须走"清空 → 摘下 → 尾巴放回 → 单发 steer"这条事务；直接把目标再 `enqueue(...,'steer')` 会留下原 followUp，下一轮对账又造出第二行（"插话变 2 条"）。事务期间（`taking`）`reconcile` 不接受 `queue_update`，结束时用 `clear_queue` 的返回值重建影子；已在 steering 队列里的行不再给插话按钮。
- **对账**：`queue_update` 是快照，"从快照消失"可能是被消费（已进转录）或被我们取回；用 `consumed` 记忆（`tabEvents` 把落地的用户消息文本一起交给对账）避免把已消费行重造成外来行；`agent_settled` 把 steering 行降级、清掉已消费的 steering。
- **三个边界**：① 外来行（插件 `pi.sendMessage({deliverAs})` 注入）不在 `queue_update` 里但会被 `clear_queue` 一起清，影子里标「插件」并给说明；② 取回窗口内、`clear_queue` 之前已进 pi 内部队列的消息拿不回来，对账对不上的行不重建，只提示"有 N 条已经开始发送"；③ 队列**不落盘**（pi 与 DSH 都不落盘），应用退出即丢。
- **暂停期间新入队**：不往 pi 里塞，直接进暂存堆（顺序仍是用户看到的顺序），避免破坏"按原序放回"。
- 实现：`stores/queue.ts`（影子 + 取回/放回/steer 事务）、`features/chat/QueueDock.tsx`（行/折叠头/确认条）、`lib/tabEvents.ts`（`queue_update` 对账、用户消息落地摘行、`agent_settled` 降级）。守卫：`queue-dock.test.tsx`、`composer-primary-button.test.tsx`（当前没有队列的真浏览器门禁段）。

界面：折叠头显示 `N 条排队消息`（有暂存时追加 `· M 条已暂停`），>1 行才折叠；头部在暂存非空时给「继续发送」，每行显示文本/图片缩略图与动作（编辑、取回、插话；已暂停行给编辑/删除）；`foreign` 行带「插件」标记，暂停行带「已暂停」徽标；空队列整个隐藏。`QueueDock` 与 `TodoPanel` 同用输入卡宽度与圆角，底部与输入卡相接（`margin-bottom: -6px`）。

## 8. 可访问性与国际化

- **键盘可达**：全部交互有键盘路径（07）；焦点环可见（`:focus-visible`）；`ContextMenu`、`QuestionCard`、队列行编辑、`BashPanel`、Fleet lane 输入框、图片缩略图与灯箱都支持 Enter/Esc/Tab；灯箱 `Esc` 的 `stopPropagation` 与队列确认条的行内形式是两条硬约束。
- **读屏**：`aria-live="polite"` 用于流式状态摘要（`RunningStatus` 只播「运行中」，每秒数字不进无障碍树）；重试提示行用 `role="status"`；插件任务面板 `role="status" aria-live="polite"`；非逐 token 播报。`EmptyEditor` 的快捷键表、设置页按钮、`ContextMenu` 与 `QuestionCard` 的展开/选中态都有 `aria-*`。
- **命令面板与快捷键**：`Cmd+K` 命令面板、`Cmd+/` 快捷键速查/改绑（冲突拒绝、localStorage 覆盖）；keymap 与输入法合成守卫见 §2 与 07。命令面板/HelpOverlay 是 `"use no memo"` 的显式例子（§3.3）。
- **i18n**：轻量词典 `lib/i18n.ts`（`zh-CN` 默认 + `en-US`，两套键集合一致；非懒加载）；`t(key)` 缺 key 回落 `zh-CN` 再回 key 本身，`tf` 处理 `{n}` 变量；`setLang` 持久化 `localStorage('pg.lang')` 并广播 `lang-changed`。当前接入范围是 welcome 空态、Fleet、CodeBlock 与打开方式相关组件；设置、命令面板、侧栏等仍为中文硬编码，没有语言切换 UI；会话内容永远是模型原文，不翻译。守卫：`i18n.test.ts`。

## 9. 前端性能红线（评审清单）

1. 消息子树无 antd、无未虚拟化的长列表；转录必须虚拟化，轨迹长列表用 `content-visibility: auto` 控制绘制；
2. 任何 `pi:frame` 处理路径无 React setState/useState/useReducer（eslint 按文件路径禁止），帧只写 `messagesStore` 的流式槽位；
3. 动画只允许 `transform`/`opacity`；禁止 layout 属性动画与大面积 `backdrop-filter`；Modal/Drawer mask blur 关闭；不用 antd `Splitter`；
4. Markdown 流式走增量解析（冻结前缀 + 只重解析尾部 1–2 块），转正时才整段解析一次；禁止每帧对流式全文跑完整 parser；
5. 历史/协议图片走 `fs_image_data`（Rust 闸门 + 魔数）或内联 base64 → Blob URL，**不得把 `data:`/base64 直接作为 `src` 写进 DOM**；大载荷不进 React 展示状态。待发图片按 `prompt.images` 线上形状短暂保留 base64（最多 6 张，见 §7），不使用 asset 协议；
6. `dangerouslySetInnerHTML` 仅允许 `CodeBlock` 的 Shiki 输出（转义后的高亮 HTML）；Markdown 管线不产生 HTML 字符串；原始 HTML 只当文本；
7. 禁止 `setInterval`（lint 强制，含裸调用与 `window.`）；新全局监听必须有卸载清理；尺寸观察走共享 `watchSize`/内容层专用观察者，不观察由自身回调决定大小的元素；
8. 折叠/分页不改行数组身份；`ids` 稳定是虚拟化、刻度梯、阅读锚点与 React 不重挂的共同前提；
9. 新 IPC 命令必须同步 mock 与 `TAB_SCOPED`，`ipc-names.test.ts` / `ipc-mock-coverage.test.ts` 静态核对（mock 不得比真实后端宽松）；
10. 性能红线由 `pnpm lint`、`pnpm test`、`perf:lite`/`perf`（S1/S3 预算断言）与真浏览器 `ui:startup` / `ui:debug --strict` 共同把关；违反任一条 = PR 阻断（08 §4 质量门）。
