# 07 · 快捷键体系与命令面板

> 上游：[04-frontend-design.md](04-frontend-design.md) · 关联：[03-module-design.md](03-module-design.md) §3.9

设计目标（00 G6）：**任何 GUI 操作都有键盘等价物**；键位可自定义、可冲突检测；与 pi TUI 的肌肉记忆尽量兼容。

## 1. 架构：命令注册表为中心

- **命令注册表**（`lib/commands.ts` + `lib/appCommands.ts`）是应用级动作的唯一 id 来源：`{ id, title, category, keys?, run }`；快捷键与命令面板都只是入口。
- **键位服务**（`lib/keymap.ts`）：`DEFAULT_KEYS` 给出默认绑定，用户覆盖保存在 localStorage 的 `pg.keymap`；`useKeymap()` 在 window 上监听 `keydown`，命中后 `preventDefault()` 并执行命令。
- **输入域手势**由控件自己处理：`Composer` 负责 Enter / Cmd/Ctrl+Enter / Esc，队列编辑、问题卡、bash 面板等各自处理局部 Enter/Esc，不经过命令注册表。
- **当前形态**：只支持单键组合（`cmd+alt+shift+key`）；没有 `when` 作用域模型，也不支持 `g g` 类序列键。`Command.keys` 仅作声明，实际分发只读 `DEFAULT_KEYS` 与用户覆盖。
- **系统级唤起**由 Rust `tauri-plugin-global-shortcut` 注册（`src-tauri/src/lib.rs`），不经过前端 keymap。

## 2. 默认键位表

### 2.1 全局（应用内任意处）

| 键 | 命令 | 说明 |
|---|---|---|
| `Cmd/Ctrl+K` | `palette.open` | 命令面板（万能入口） |
| `Cmd/Ctrl+,` | `settings.open` | 设置 |
| `Cmd/Ctrl+N` | `session.new` | 新会话 |
| `Cmd/Ctrl+W` | `tab.close` | 关闭当前标签（worker 优雅退出） |
| `Cmd/Ctrl+B` | `sidebar.toggle` | 切换侧栏 |
| `Cmd/Ctrl+\` | `rightpanel.toggle` | 切换右栏 |
| `Cmd/Ctrl+Shift+T` | `theme.toggle` | 切换深浅色主题（04 §6） |
| `Cmd/Ctrl+L` | `model.pick` | 模型选择器（对齐 pi TUI Ctrl+L 习惯） |
| `Cmd/Ctrl+E` | `thinking.cycle` | 循环 thinking 级别 |
| `Cmd/Ctrl+Shift+F` | `session.search` | 聚焦侧栏会话搜索 |
| `Cmd/Ctrl+Shift+K` | `session.compact` | 手动压缩上下文 |
| ``Ctrl+` `` | `panel.terminal` | 内嵌终端（VS Code 同键，04 §1.7）：开在 bash 上切回终端，开在终端上则收起 |
| `Cmd/Ctrl+J` | `bash.toggle` | bash pane：让 pi 执行命令（输出随下一条消息进上下文，02 §3.3） |
| `Cmd/Ctrl+/` | `help.shortcuts` | 快捷键速查与改绑 |
| `Cmd/Ctrl+Shift+P`（OS 全局） | `app.summon` | 系统级显示并聚焦主窗口；Rust 侧注册，当前无设置开关 |
| （未绑定） | `openin.pick` | 在外部应用中打开当前会话的工作目录；入口在命令面板与会话头部胶囊 |

命令面板还包含 `tab.closeOthers` / `tab.closeAll` / `app.about` / `session.title.generate` / `session.title.regenerate` 等命令；它们当前没有登记到 `DEFAULT_KEYS`，因此没有生效的默认键位。

### 2.2 会话视图

| 键 | 行为 | 说明 |
|---|---|---|
| `Enter` | 发送 / 入队 | 空闲时发送；斜杠补全展开时选中补全项；流式中入队（followUp，04 §7.3） |
| `Shift+Enter` | 换行 | 不发送 |
| `Cmd/Ctrl+Enter` | 插话（steer） | 空闲时发送；流式中立刻插话；**空草稿且队列非空** = 逐条把队列全部插话（04 §7.3） |
| `Cmd/Ctrl+Shift+Enter` | 追加（followUp） | 流式中显式排队等这一轮结束；空闲时与 Enter 同义 |
| `Esc` | 中断当前回合 | 只 `abort`，**队列留在 dock 里**；斜杠补全展开时先关闭补全（02 §7.3） |

- 斜杠补全：`↑` / `↓` 移动、`Tab` / `Enter` 选中、`Esc` 关闭；输入法合成期（`lib/keyboardComposition.ts`）不触发发送或补全。
- 同一中断动作的鼠标入口是输入卡主键：运行中且草稿为空时变成停止键（`data-send-mode="stop"`，04 §7.3）。

### 2.3 转录导航

转录没有专属全局键位：导航由滚动、回合/工具折叠控件和轨迹工具栏的搜索框完成。局部控件保留 Enter/Esc：队列行编辑（Enter 保存、Esc 取消）、问题卡输入（Enter 提交）、bash 面板（Enter 执行）、Fleet lane 输入框（Enter 发送）。

### 2.4 与 pi TUI 的兼容策略

pi TUI 的 Ctrl+X（复制）、Ctrl+D（删会话）等终端组合键不搬移；模型选择沿用 Ctrl+L 的语义并映射到平台主键；``Ctrl+` `` 是唯一保留 Control 的终端键（mac 上 `Ctrl` 与 `⌘` 独立）。`help.shortcuts` 只列 Piggy 注册命令与当前绑定，不并排展示 pi TUI 键位。

## 3. 键位冲突与裁决规则

1. **分发**：`chordOf(event)` 归一化后与每个命令的 `keysFor(id)` 比较，命中第一条即执行并 `preventDefault`；焦点在输入框/可编辑元素时，**无修饰键**的组合不触发全局命令，带 Cmd/Ctrl 的组合仍生效。
2. **改绑**：快捷键速查里点击某命令的键位后按下新组合；`Esc` 取消捕获。目标 chord 若已被其他命令占用，显示占用命令并**拒绝保存**（不提供抢占）；未占用则写入 `pg.keymap`。当前没有恢复默认、解绑或导入/导出入口。
3. **平台主键**：内部 chord 一律用 `cmd` 表示平台主键（macOS 的 `⌘` / Windows、Linux 的 `Ctrl`）。`normalizeChord` / `chordOf` 在非 mac 上把 Ctrl 归一到 `cmd+`，`keysFor` 读覆盖时也按同一口径归一；`displayChord` 负责显示成 `⌘` / `Ctrl`。mac 上 `Ctrl` 仍是独立修饰键，所以 ``Ctrl+` `` 不会变成 `⌘``。`src/test/keymap-platform.test.tsx` 钉住两种平台的字符串与真实 keydown 分发。
4. **无作用域**：命令不声明 `when`；打开命令面板时，↑↓/Enter/Esc 由面板输入框本地处理，其余带修饰键的全局组合仍按 §3 第 1 条分发。

## 4. 命令面板（palette）

- **入口**：`Cmd/Ctrl+K`，或空编辑区占位里的「命令面板」入口；打开后输入框立即聚焦。
- **数据源**：命令注册表全集 + 已加载会话（取前 20 条，执行即 `openSessionTabOptimistic`）；没有模型列表、扩展命令 `/xxx` 或 Fleet 模板项。
- **搜索与呈现**：不区分大小写按标题/提示做子串过滤，匹配前 12 条；不带查询时显示前 12 条。每项显示标题，右侧显示当前键位（`displayChord`）或提示（命令分类 / 会话工作目录）；无分组、无拼音、无 `>` 原始命令前缀。
- **交互**：`↑` / `↓` 移动、`Enter` 执行、`Esc` 或点击遮罩关闭；执行后关闭面板。组件 antd-free（`features/palette/CommandPalette.tsx`）。

## 5. 可达性要求

- **无键也可用**：每个注册命令都能从命令面板按名称执行；快捷键速查列出全部命令与当前绑定，并承担改绑入口。
- **空编辑区**：`EmptyEditor` 的基础快捷键表与中央入口全部从命令注册表读取（`getCommand` + `keysFor` + `displayChord`），不写死键位字符串。
- **局部可键盘操作**：上下文菜单、问题卡、队列编辑、bash 面板、Fleet lane 输入框等都有键盘路径；焦点环由主题变量控制。
