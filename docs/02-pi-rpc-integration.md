# 02 · pi RPC 集成规格

> 上游：[01-architecture.md](01-architecture.md) · 下游：[03-module-design.md](03-module-design.md)、[04-frontend-design.md](04-frontend-design.md)
> 事实来源：pi 官方 `docs/rpc.md`（命令/事件/类型）、`docs/session-format.md`、`docs/sessions.md`、`docs/settings.md`、`docs/models.md`、`docs/providers.md`。本文所有引号内语义均出自上述文档。

本文是 Rust 侧 `pi/` 模块与前端协议层的实现规格。规则：**本文没写的 pi 行为不得被代码假设**；标记 `【契约验证】` 的条目进入 09 M0 契约测试。

## 1. 协议总则与分帧（Framing）

RPC mode 是 stdio 上的 JSONL 协议：

- 命令：JSON 对象写入 stdin，**每行一条**；
- 响应：`type:"response"`，含命令回执（可携带请求 `id` 用于关联）；
- 事件：agent 事件以 JSON 行流式写往 stdout，无 `id`（`bash_execution_update` 例外，携带来源 `bash` 命令的 `id`）。

**分帧规则（协议文档原文要求）**：

1. **只以 LF（`\n`）切分记录**；接受可选的尾部 `\r`（剥离之）；
2. **不得**使用会把 Unicode 行分隔符（U+2028/U+2029）当作换行的通用行读取器——它们是 JSON 字符串的合法字符（Node `readline` 因此不合格）。

Piggy 实现约定：

- **Rust codec（03 §2.2）按字节扫描 `b'\n'` 分帧**：Rust 字符串以 UTF-8 编码，`0x0A` 字节只会作为换行符出现（多字节 UTF-8 序列的续字节最高位恒为 1，不可能等于 `0x0A`），天然规避 U+2028/2029 问题；跨 chunk 的半行必须缓冲；对 stdout 的**最后一行无换行结尾**的情况按 `end` 信号冲刷（进程退出前）。
- **写侧同理**：每条命令必须以 LF 结尾——`serde_json::to_string` 不自带换行，stdin 单写者统一补齐（M0 实测教训：漏 LF 会让 pi 永远等不到完整行，全部命令超时）。
- 前端永远不直接接触原始流（只见 Rust 合帧后的结构化事件），因此 TS 侧不存在分帧风险。

## 2. pi 二进制定位与启动

### 2.1 发现顺序

1. Piggy 设置中的显式路径（`piPath`）；
2. 环境变量 `PI_BIN`；
3. **应用内置 pi（捆绑官方 standalone，M2 起默认存在，08 §7.1）**；
4. `PATH` 上的 `pi`（Windows 为 `pi.exe` / `pi.cmd`）。

内置优先于 PATH 的理由：**发布确定性**——每个 Piggy 版本与契约矩阵验证过的 pi 版本成对发布；追求最新版的用户可在设置开启"优先使用系统 pi"。捆绑使最终用户**零前置安装**（无需 Node/npm/pi）。

启动时执行 `pi --version` 并**显示**它（设置页「运行」页签的"当前生效"那一行），
但**没有**"低于锚点就阻止建会话"这道门禁 —— 2026-10-09 复查：全仓没有任何 semver 比较，
`--version` 只被存进 `PiBinary.version` 供显示。这是刻意保留的状态：
0.87.1 → 1.1.0 → 1.2.0 → 1.4.0 → 1.5.0 → 1.10.0 的 RPC/事件/会话条目面实测无破坏（1.2.0 的 `modes/rpc/` 与 1.1.0 **零 diff**；1.4.0 的 `modes/rpc/` 与扩展 `types.ts` 相对 1.2.0 同样**零 diff**；1.10.0 的 `modes/rpc/rpc-types.ts` 相对 1.5.0 **零 diff**，扩展 `types.ts` 只增不删；docs/15 规矩 132/156/171），
而版本门禁会在"用户自己装了更新的 pi"时挡住一个其实能用的组合。
未找到二进制时进入引导页（含 `curl -fsSL https://pi.dev/install.sh | sh` 与
`npm install -g --ignore-scripts @earendil-works/pi-coding-agent` 两种安装指引）。

### 2.2 spawn 参数

```
pi --mode rpc
   [--provider <p>] [--model <pattern>]        # 仅当 tab 显式指定启动模型
   [--name <显示名>]                            # 新会话且用户已命名
   [--no-session]                              # 临时草稿
   [--session-dir <path>]                      # 用户覆盖了会话目录时
   [--session <path|id>]                       # 打开既有会话【契约验证 C1：rpc.md "Common options" 未列 --session，但 sessions.md 表明其为全局 CLI 参数；M0 实测，若不支持则改用 spawn 后首条 switch_session】
```

**环境与 cwd**：

- `cwd` = tab 绑定的项目目录（决定 pi 的项目资源发现与会话目录命名，01 §2.2）；
- 环境**继承宿主**，另注入 `PI_OFFLINE=0` 缺省与用户在设置中配置的代理变量；不清洗用户环境（pi 需要读取 `ANTHROPIC_API_KEY` 等既有变量，见 pi `docs/providers.md` 的解析顺序：runtime override → auth.json → 环境变量 → fallback）；
- Windows 上 `pi.cmd` 需经 `cmd /C` 包装 spawn【契约验证 C2】。

### 2.3 就绪握手

spawn 后依次：`get_state` →（若返回 `sessionFile`）绑定 tab↔session。`get_state` 5s 超时视为 spawn 失败（进入 01 §2.3 的 Failed 分支，展示 stderr 尾部）。

## 3. 命令层（Rust `pi/client.rs`）

### 3.1 关联与超时

- 每条命令分配**进程内单调递增 `id`**（u64→字符串），写入 pending map（`id → oneshot sender + 截止时间`）；
- 响应到达：按 `id` 路由到 oneshot；无 `id` 的响应按 `command` 字段与最近同类型未决请求关联（协议允许省略 id）【契约验证 C3：观察实际实现是否总是回显 id；Piggy 默认总是携带 id，规避该歧义】；
- 超时**分四档**（2026-10-09 复查统一，此前只有 `get_state` 一个拿到了冷启动预算，
  同一条链上 `set_session_name` 还是 30s —— 同一个冷进程两套判据，报错会自相矛盾）：
  | 档 | 值 | 谁用 | 理由 |
  |---|---|---|---|
  | 冷启动 `COLD_START_TIMEOUT` | **40s** | `get_state`、`switch_session`、`new_session`、`set_session_name`、`get_available_models` | 同一个 pi 进程里只有**第一条**命令要付"起 node + 读配置 + 加载扩展 + 读会话"的钱；凡是**可能成为第一条**的都用它（一次性标题生成就是 spawn 完不握手直接发 `set_session_name`） |
  | 默认 | 30s | 其余有界命令 | — |
  | 长命令 `LONG_TIMEOUT` | **120s** | `get_entries`、`get_messages`、`get_tree` | 要读很久但**一定有尽头**。此前传 `None`＝永不超时，而一个卡住的 pi 会把调用方永久挂住 —— `revive` 就是在 registry 锁里调 `get_entries` 的 |
  | 兜底 `BASH_FALLBACK_TIMEOUT` / `COMPACT_FALLBACK_TIMEOUT` | **600s / 300s** | `bash`、`compact` | 真的可能跑几分钟（用户命令 / LLM 压缩），2026-10-28 前是 `None`＝永不超时；超时只表示"不再等最终回执"，进程侧可 `abort`/`abort_bash` 中止。兜底数值不是期望等待 |
- **等待期同时盯住 worker 终态**（2026-10-28 H4）：`fail_all_pending` 是 pending 的唯一批量清理点、
  只在 run_reader 退出时跑一次——落在它之后插入的请求，进程死透也无人收槽，调用方（Tauri 命令）
  会**永久挂死**。现在 `request` 在订阅终态通道后**先看一次当前值**，再 select `state_rx.changed()`：
  状态已经是 Crashed/Stopped（例如 `ready_worker` 返回后、订阅前刚好死掉）时立即以
  `pi worker exited before responding…` 了结，而不是白等 600s 兜底；`run_reader` 也改为
  **先定终态、再收 pending、最后收尸**，让 `ready_worker` 尽早停止发放死 worker。
- **握手不持 registry 锁**（2026-10-09）：`create_tab` 拆成「锁内 spawn → **锁外握手** → 锁内记账」
  （`sessions/registry.rs::create_tab_unlocked`），复活同理（`revive_unlocked`，带"正在复活"占位）。
  此前握手在锁里，一次慢启动会让所有标签页的命令一起等（契约用例 C15 量这条：最久一次抢锁 < 300ms，红检 480ms）；
- **stdin 单写者**：所有命令经 mpsc 通道串行写入并 flush，避免交错写坏 JSONL。

### 3.2 命令 → UI 能力映射总表

Piggy 前端能力到 RPC 命令的完整映射（实现闭环校验：G2 的每项操作都在此表）：

| UI 能力 | RPC 命令 | 备注 |
|---|---|---|
| 发送消息（含图片） | `prompt` + `streamingBehavior` | 流式中发送必须带 `steer`/`followUp`，否则协议报错（见 §7.2）；`images: [{type:"image",data,mimeType}]` |
| 打断执行 | `abort` | 等 idle 后才回响应 |
| 清空排队并还原输入 | `clear_queue` → `abort` | 实现"Esc 还原编辑器文本"（协议文档明示此流程），返回的 steering/followUp 文本回填 composer |
| 排队转向消息 | `steer` / `follow_up` | 与 prompt+streamingBehavior 等价的两条直达命令 |
| 队列模式 | `set_steering_mode` / `set_follow_up_mode` | `all` / `one-at-a-time` |
| 新建会话 | `new_session`（可带 `parentSession`） | 注意 `data.cancelled`（扩展可取消） |
| 恢复/切换会话 | `switch_session(sessionPath)` | 注意 `cancelled` |
| 分支 | `fork(entryId)` / `clone` / `get_fork_messages` | fork 返回被 fork 的原文，回填 composer |
| 会话树 | `get_tree` / `get_entries(since)` | 游标增量同步见 §6.4 |
| 全量消息 | `get_messages` | 消息为 `AgentMessage`（§5.2） |
| 重命名会话 | `set_session_name` | `get_state.sessionName` 回读 |
| 切模型 | `set_model(provider, modelId)` / `get_available_models` / `cycle_model` | 模型选择器数据源 |
| Thinking | `set_thinking_level` / `get_available_thinking_levels` / `cycle_thinking_level` | 级别：off/minimal/low/medium/high/xhigh/max |
| 压缩 | `compact(customInstructions?)` / `set_auto_compaction` | 结果含 summary/usage |
| 自动重试 | `set_auto_retry` / `abort_retry` | |
| 直执行 bash | `bash(command)` + `id` | 流式 `bash_execution_update` 按 id 关联；结果可能 `truncated:true` + `fullOutputPath`（GUI 提供"打开完整日志"） |
| 取消 bash | `abort_bash` | |
| 统计 | `get_session_stats` | tokens/cost/contextUsage（上下水位条） |
| 导出 HTML | `export_html(outputPath?)` | Piggy 的 IPC **忽略前端传的 outputPath**（前端 `/export` 只发 tabId）；否则被攻破的 webview 能让 pi 往任意路径写 HTML。要"另存为"必须走原生保存对话框 + 可信路径 |
| 命令面板数据 | `get_commands` | 扩展命令/技能/提示模板 → `/name` 经 `prompt` 调用；注意协议注明：TUI 内建命令（/settings 等）不在此列、经 prompt 发送不会执行，GUI 需过滤或映射为本地功能 |

### 3.3 bash 语义（易错点）

协议明确：`bash` 结果在**下一次 `prompt` 时**才进入 LLM 上下文（转为 `Ran \`cmd\`\n输出` 格式的 UserMessage）；多次 bash 可先于一次 prompt 累积。GUI 的"终端页签"必须按此语义呈现（显示"将随下一条消息注入上下文"提示），不得假装即时对话可见。

## 4. 事件层（Rust 路由 → 前端）

### 4.1 事件 → UI 映射总表

| 事件 | 前端呈现 |
|---|---|
| `agent_start` | 输入区锁定为"运行中"状态 |
| `agent_end(messages, willRetry)` | 运行指示器过渡；`willRetry` 时保留 |
| `agent_settled` | 终态：输入区解锁、队列清空确认 |
| `turn_start` / `turn_end(message, toolResults)` | 转录"回合"分隔；回合折叠分组 |
| `message_start(message)` | 开启实时块（§5.1） |
| `message_update(usage, assistantMessageEvent)` | 瞬态通道直写 DOM（§4.2） |
| `message_end(message)` | 权威快照入 store，实时块转正 |
| `tool_execution_start/update/end` | 工具卡片：args 摘要 → 累积输出（update 的 `partialResult` 是**累积量非增量**，直接替换显示）→ 终态 + isError |
| `bash_execution_update(id, delta)` | 终端页签按 id 追加 |
| `queue_update(steering, followUp)` | composer 上方队列 chips（可逐条撤回 = `clear_queue` 后重排队） |
| `compaction_start(reason)` | 顶部横幅 + 进度；`reason: manual/threshold/overflow` |
| `compaction_end(reason, result, aborted, willRetry, errorMessage?)` | `result` 的字段见下；**失败/中断时 pi 不落盘条目**，所以界面必须改口（不许说"完成"）；`willRetry` 时保留指示器 |
| `entry_appended(entry)` | **durable 条目落盘的唯一通知**（`agent-session.js:487/680/2419`，rpc-mode 原样转发）。`entry.type === "compaction"` 时它就是压缩的权威形状——`summary` / `firstKeptEntryId` / `tokensBefore` / `usage` / `details` / `fromHook` 都在里面（轨迹行据此构造，见 03 §3.0f） |
| `auto_retry_start/end` | toast 显示 attempt/maxAttempts/delayMs 倒计时，`abort_retry` 可取消 |
| `summarization_retry_*` | 状态条轻提示 |
| `extension_error` | 开发者日志 + 可选 toast |
| `extension_ui_request` | 弹窗/通知路由（§8） |

**压缩的载荷形状**（pi `dist/core/agent-session.d.ts:54-71` + `dist/core/compaction/compaction.d.ts:18-27`，
落盘条目见 pi `docs/compaction.md` §CompactionEntry Structure）：

```ts
// compaction_end.result
{ summary: string; firstKeptEntryId: string; tokensBefore: number;
  estimatedTokensAfter?: number;            // ⚠️ 只在事件里，不落盘
  usage?: Usage; details?: unknown }        // 默认实现：{ readFiles, modifiedFiles }
// entry（会话文件 / get_entries 里的那条）
{ type: "compaction"; id; parentId; timestamp; summary; firstKeptEntryId;
  tokensBefore; usage?; fromHook?; details? }   // 另有 systemMessage（压缩后的整份系统提示词）
```

**`systemMessage` 永远不进转录**：它是压缩后的整份新系统提示词（真机一条 10 KB+），
带上它等于把刚省下的载荷又还回去。Rust 侧 `compaction_row` 只转上表那些字段，
并有测试钉住（03 §2.19）。

### 4.2 `message_update` 的组装规则（协议重点）

协议已移除累计快照，客户端必须**自行组装**：

- 按 `contentIndex` 定位块；
- `toolcall_start` 给出 `id`+`toolName`，`toolcall_delta.delta` 是参数分片（**缓冲拼接，不渲染**），`toolcall_end.toolCall` 才是完整调用；
- `text_delta`/`thinking_delta` 即时可渲染；
- 顶层 `usage` 是累计用量（流式期间可能为 0）。

Rust 合帧器（§5）负责把这些 delta 按 16ms 窗口合并后再过 IPC，前端只在块边界做状态提交。

## 5. 类型与数据模型

### 5.1 内容块与消息（serde 透传原则）

`AgentMessage` = `UserMessage | AssistantMessage | ToolResultMessage | BashExecutionMessage | CustomMessage`（role 判别）。Assistant 内容块：`text` / `thinking` / `toolCall`；UserMessage.content 可为字符串或 `TextContent|ImageContent` 块数组，带 `attachments`。

**Rust `protocol.rs` 只强类型化 Piggy 需要读写的字段，其余以 `serde_json::Value` 透传**（`#[serde(flatten)] extra`）。理由：pi 协议向前演进（新增块类型/字段）时 Piggy 不崩、不丢数据——未知块在 UI 显示为"未知块（原始 JSON 可查看）"。前端 `packages/pi-protocol` 同样以 zod schema `passthrough` 校验。

### 5.2 会话条目（entries vs messages）

- `get_messages`：**当前上下文视图**（压缩后历史不在内）；
- `get_entries`：**append-only 全量树**（含压缩前历史与废弃分支），条目含 message/modelChange/thinkingLevelChange/usage/compaction/branchSummary/custom/label/sessionInfo 等（`docs/session-format.md`）。

Piggy 的转录视图默认走 messages；"历史考古"视图与分支树走 entries/tree。

### 5.3 事件信封（`seq` + `t`，2026-11-07 补）

pi 的事件本身**没有**时间戳/序号（只有 `message.timestamp` 与 `tool_execution_end.durationMs`），
所以时序由**宿主**在发出时补齐：`pi:frame:<tab>` 与 `pi:commit:<tab>` 共用 `FrameCoalescer`
的一个计数器（`pi/coalesce.rs::stamp`）：

| 字段 | 语义 |
|---|---|
| `seq` | 该 tab 的单调递增序号（从 1 起；帧与提交共用，空帧不占号） |
| `t` | 墙钟毫秒（`SystemTime::UNIX_EPOCH`） |

用途：轨迹时间线、首字延迟、每步耗时、`stats` 的 tok/s 都能用 `(seq, t)` 算，
不必靠前端"收到时刻"（那只反映 IPC 排队，不反映 pi 何时产出）。回放历史会话时
这两项**不可重建**（当时没记），前端必须容忍缺失——`Frame` 的 zod schema 里两者是必填，
但只约束**实时帧**；历史回放走 entries，不经过这个 schema。

mock 后端（`lib/mockBackend.ts`）在 `emit()` 一处补同样的信封，避免"真实后端有时间、
mock 没有"的偏差（AGENTS.md 规矩 4 的同一类）。

## 6. 会话文件管理（Rust `sessions/`）

### 6.1 存储（事实）

会话文件位于 `~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl`（`<path>` 为 cwd 路径分隔符替换为 `-`；版本 v3 树结构；首行 SessionHeader）。删除 = 删文件（pi 有 trash 机制，Piggy 优先移入系统回收站/`.trash` 兜底）。

**根目录可以被改**（`main.ts:675-679`）：`--session-dir` > `PI_CODING_AGENT_SESSION_DIR` > `settings.json` 的 `sessionDir` > 默认 `<agent>/sessions`；agent 目录本身又被 `PI_CODING_AGENT_DIR` 覆盖。注意自定义 `sessionDir` 在 pi 那边是**叶子**目录——所有项目的会话平铺在里面，不再有 `--<path>--` 那一层。Piggy 侧解析口径与两种布局的扫描见 03 §2.18 / §2.8。

**懒落盘【M0 契约实测】**：`get_state.sessionFile` 在 spawn 后即分配路径，但文件**首个 LLM 回合完成才写盘**；bash 直执行等仅追加内存条目的操作不触发落盘。依赖文件存在性的功能（列表扫描 §6.2、互斥 §6.3、崩溃恢复 §7.5）必须容忍"已分配未落盘"中间态。

**新会话预落盘【M1 实测】**：pi 对 `--session <空文件>` 会立即写入 SessionHeader 并置 flushed（`_setSessionFile` 的空文件分支），此后所有条目直接追加。Piggy 新建会话（`tab_create` 无 session_path）据此先按 pi 命名约定预创建空文件再打开，空白会话从创建起即持久化、重启可见；预创建失败时回退懒落盘。终端 pi 自建的会话仍是懒落盘，扫描器保留对"已分配未落盘"的容忍。

**转录的显示真相是文件，不是 `get_messages`【2026-09-23 改】**：打开会话时前端调
`session_page`（Rust 直接读文件尾部一页，03 §2.19），不再用 `get_messages` 一次性搬整段上下文。
理由有三条，都是实测的：

1. **`get_messages` 给的是"当前上下文"**（`agent-session.ts:1303` = `agent.state.messages`）：
   压缩过的会话里，压缩之前的历史已经被摘要取代——而文件里那些条目**还在**，
   它们才是"这个会话发生过什么"。分页读文件顺带把压缩行、`bashExecution` 一起带回来；
2. **代价**：真机 11.7 MB 的会话，`get_messages` 要等 pi 载入并把整段上下文序列化过 IPC，
   而尾部一页只要读 269 KB（最后 50 行）；同一台机器上 Rust 侧量到 5.1 ms vs 93 ms；
3. **顺序与去重**：文件是 append-only 的权威序列，用 `role:timestamp` 去重后，
   实时 `pi:commit` 继续往里追加，两条来源不会打架。

兜底：没有会话文件（尚未落盘）或文件读不出来 → 退回 `get_messages`，此时不显示「加载更早」。
**磁盘一个字节都不省**——Piggy 只读会话文件，绝不改写 pi 的 JSONL。

### 6.2 列表扫描（零进程成本）

`sessions/list.rs` 直接扫描目录：顺序读每个文件——SessionHeader（id/cwd/创建时间）、首条用户消息、
以及**全文件最后一条** `session_info` 的名字（`set_session_name` 之后还会继续追加对话条目，
最新名字可能被挤到文件中间；2026-12-10 修）——再 stat（size/mtime）→ 会话侧栏数据。
不 spawn 任何 pi 进程。解析结果按 `(文件长度, mtime)` 做进程内缓存，聊天的写入不会触发全量重扫。
带 debounce 的 fs watcher（notify crate）保持列表新鲜（pi CLI 在终端产生的会话也实时出现）。

**pi 的内建斜杠命令不在 RPC 协议里【2026-09-23 核实】**：`get_commands` 只返回
扩展命令（`extensionRunner.getRegisteredCommands()`）、prompt 模板与 skills
（`rpc-mode.ts:682-712`）；pi 自己那 24 条内建命令（`core/slash-commands.ts` 的
`BUILTIN_SLASH_COMMANDS`：`compact` / `new` / `model` / `thinking` / `name` / `export` /
`copy` / `resume` / `tree` / `fork` / `clone` / `reload` / `quit` …）是**交互模式本地解析**的，
协议里一个字都没有。所以界面必须自己补一张表（03 §3.0c）：能做的映射到已有 RPC
（`compact` → `pi_compact`、`name` → `set_session_name`、`export` → `export_html`…），
做不到的明确标"暂无入口"——**绝不能把 `/compact` 当普通消息发给模型**。

### 6.3 打开互斥

registry 保证一个会话文件同时只被一个 worker 打开（01 §2.2）。若文件正被终端里的 `pi` 使用：pi 侧自身行为未文档化【契约验证 C4：双开同文件的实测行为；Piggy 保守策略 = GUI 打开前检测 mtime 活跃度并警示，不强制锁】。

**这个不变量由三层共同守，缺一层都会漏**（2026-09-23 两次实测）：

| 层 | 职责 | 漏掉会怎样 |
|---|---|---|
| Rust（`registry.open_files`） | 真互斥：在同一把 registry 锁里查表 + 登记，并发调用被串行化 | 两个 worker 同时写一个 jsonl |
| 前端去重（`lib/tabCreate.ts` 的 `createTabGuarded`） | **幂等**：同一会话文件的并发创建复用同一个 promise / 同一份快照 | 第二次请求被 Rust 挡下 → 用户看到红色 toast「会话文件已被标签页 X 打开」 |
| 前端开面板（`EditorArea.openSessionTab`） | **幂等**：已有 `params.tabId` 相同的面板就聚焦返回 | 两个调用拿到**同一个快照**，于是 `addPanel` 同一个 id 两次 → `dockview: panel with id session:<uuid> already exists` |

前端的坑在于**时序**：`openSession` 的"已经开着就聚焦"查的是 zustand store，
而 store 要到 `openSessionTab → ensureTab → addTab` 才更新 —— 也就是
**整个 `tab_create` IPC 往返期间 store 里都还没有这个标签**。
两次点击落进同一个窗口就都会去建 worker（双击是最常见的触发方式）。
所以"查 store 再 await"这种写法**只在 await 之前有效**，跨越 await 的检查必须有 in-flight 表兜。
第三层是第二次才补上的：去重让两次点击拿到同一个 `tab_id`，而两次都会走到 `addPanel`
—— 去重只解决了"建两个 worker"，没解决"加两个面板"。同一副作用的后半段还有
`ensureTab` 里的 `loadTail`（`hydratePage` 会**重置**该标签的消息，双击的第二次会把刚
渲染的转录白洗一遍），所以那一层也按"装过就不再装"守卫。

Rust 侧拒绝前会 `worker.shutdown()`（`child.kill()`），所以被挡下的那次没有进程泄漏。

**游标（"已见"边界）在后台补**：`get_entries` 不带 `since` 会把整段会话发回来，我们只要
里面的 `leafId` —— 11 MB 会话实测 74 ms，正好压在"点一下打开会话"那一下上（05 §5.6）。
现在 `create_tab` 直接返回、`spawn_cursor_init` 在后台补；它只是崩溃恢复的优化
（`revive_tab` 用它做增量 resync），补上之前崩了就是全量 resync（罕见，且前端按
`role:timestamp` 去重）。写入判据 `fill_cursor_if_empty` 有单测：**迟到的叶子不许覆盖
更新的值** —— 游标比"前端已看到的"更新，会让 resync 跳过条目，那是静默丢消息。

### 6.4 游标增量同步（恢复与复活）

`get_entries` 支持 `since=<entryId>` 且响应带 `leafId`：

- worker 复活/崩溃重启后：`get_entries(since=lastSeenEntryId)` 一步补齐，并比对 `leafId` 判断活动分支是否移动（协议原文：entry id 是持久游标，跨客户端重启有效）；
- `since` 不匹配（如文件被外部 fork/裁剪）返回 `success:false` → 降级为全量 `get_entries`。

## 7. 生命周期与容错语义

### 7.1 受理 ≠ 完成

`prompt` 响应 `success:true` 仅表示"已受理/已排队/已即时处理"；受理后的失败走事件与消息流，**不会**对同一 id 再发第二条 response（协议原文）。前端不得把 invoke resolve 当作"发送成功且模型已回复"。

### 7.2 流式中发送的规则

- agent 已在流式中：`prompt` **必须**带 `streamingBehavior`（`steer`/`followUp`），否则协议报错；
- 扩展命令（`/xxx`）例外：流式中也立即执行（扩展自管 LLM 交互）；
- `steer`/`follow_up` 命令不能用于扩展命令（协议禁止）。

**两者到底差在哪（2026-09-23 从 pi 自己的类型注释核对，不是推测）**

pi `AgentSession` 的原文：

| | 投递时机 | 一句话 |
|---|---|---|
| `steer`（界面：「转向」） | **"Delivered after the current assistant turn finishes executing its tool calls, before the next LLM call."** | 当前这批工具调用跑完、**下一次 LLM 调用之前**就插进去 → agent 不用停下来，但下一个 thought 就会看到你的话 |
| `followUp`（界面：「追加」） | **"Delivered only when agent has no more tool calls or steering messages."** | 一直排到 agent **彻底没活**（没有更多工具调用、也没有待投递的 steer）才投递 → 相当于"这一轮干完之后再说的事" |

两点容易误解：
- **都不是 abort**。两条都只是排队；真正停下 agent 的是 `abort`（界面 `Esc`）。
  pi 在 `PromptOptions` 上把 steer 注成 `"steer" (interrupt)`，那个 interrupt 指的是
  "打断流程、插队"，不是"中断会话"——别和 `Esc` 混为一谈；
- 排队条数与投递粒度另有 `steeringMode` / `followUpMode`（`all` / `one-at-a-time`）控制，
  Piggy 目前不暴露（用 pi 默认值）。

界面：Composer 的手势表 —— 流式中 `⏎`=**入队**（followUp，DSH 默认口径）、`⌘/Ctrl+⏎`=转向（steer）、
`⌘⇧⏎`=追加（followUp，显式）、空草稿 `⌘/Ctrl+⏎`=把队列全部插话、`Esc`=只中断（**不动队列**）。
文案与优先级见 04 §7.3。

### 7.2b 队列的**能力边界**（2026-10-15 从 pi 源码逐条核实）

这一节的结论直接决定了队列 UI 能长什么样，别再重复试探：

| 事实 | 出处 / 后果 |
|---|---|
| 队列是**两个 `string[]`**（`_steeringMessages` / `_followUpMessages`），`queue_update` 是它们的**全量快照** | `agent-session.ts:394-396`、`:1045-1051`。**没有 id**，pi 自己消费时也按**文本相等** `indexOf`（`:1127/:1133`） |
| 事件里**没有图片** | 图片只活在 agent 内部队列的 `AgentMessage.content`（`:2266-2274`）。所以"排队中的图片"只能由 Piggy 自己捧着 |
| **没有任何按条操作** | 33 条 RPC 里跟队列有关的只有 `prompt{streamingBehavior}` / `steer` / `follow_up` / `clear_queue`。改第 N 条 / 删第 N 条 / 插话第 N 条**都不存在** |
| `clear_queue` 是**破坏性读** | 清空并**返回被清掉的那批**（`:2427-2435`）——pi 唯一能"读出队列内容"的接口，也是"取回"唯一的手法 |
| `abort` **不清队列** | `rpc-mode.ts:426-429` 只调 `session.abort()`；剩下的会在下一次 run 开头被投递。pi 的 TUI"Esc 后回填编辑器"是**客户端行为**（`interactive-mode.ts:4754-4780`） |
| 队列**不落盘** | `session-manager.ts` 的条目类型里没有队列；`pi -c` 恢复出来必然是空的 |
| 插件注入的行**看不见但清得掉** | `pi.sendMessage({deliverAs})` 走 agent 队列、不碰镜像（`:2331-2338`）→ `queue_update` 与 `pendingMessageCount` 都不含它们，而 `clear_queue` 会把它们一起清 |
| `steeringMode` / `followUpMode` 默认 `one-at-a-time` | 一个步进边界只 drain 一条（`agent.ts:143-174`） |

**由此推出的唯一可行设计**（Piggy 的落地见 04 §7.3）：pi 的队列当权威、Piggy 侧维护影子
（补 id / 图片 / 归属），"取回"落成"把这一条和它后面的尾巴一起 `clear_queue` 出来、
缓存在本地，改完再按原序放回"。

### 7.3 Esc 中断流

`abort`（响应到达 = 已 idle）。**不要**再顺手 `clear_queue`：队列有自己的一行行 UI
（可编辑/取回/插话），中断就只是中断。pi 的 `abort` 本来也不清队列，二者绑死会让
"我只是想让它停下来"变成"我的排队消息没了"（老实现就这么干的，04 §7.3 记了原因）。

两个入口是**同一个动作**：`Esc` / `⌘.` 与输入卡那粒主键（运行中 + 草稿为空时它是停止键，
`data-send-mode="stop"`，见 04 §7.3）。`abort` 之后 pi 会推 `agent_settled{aborted:true}`，
`streaming` 随之归假、主键回到灰色发送键 —— 不要在前端自己提前改状态。

### 7.4 新会话/切换/分叉可被扩展取消

`new_session` / `switch_session` / `fork` / `clone` 响应带 `data.cancelled`：为 true 时 UI 回滚 tab 状态（扩展 `session_before_switch`/`session_before_fork` 处理器否决了操作）。

### 7.5 崩溃、退出与恢复

- 会话文件由 pi 写盘（时机见 §6.1 懒落盘）：worker 崩溃不损坏文件；恢复 = respawn + `switch_session` + 游标补齐（§6.4）；
- **stdin EOF、SIGTERM、SIGHUP 都会触发 pi 的有序关闭**（pi 1.5+ 的 `docs/rpc.md`；2026-12-15 在 pi 1.10.0 上实测：`stdin.end()` 后进程约 28ms 内 exit 0）。1.10.0 起关闭会**等挂起工作收尾**（dispose 完成前不退），已开始的关闭不被一次 EOF/信号打断，只有第二个信号强制退出。Piggy 仍走显式 shutdown（`abort` 2s 宽限 → kill）以控制时序；**M0（0.86.1）"pi 不随 EOF 退出"的记录已过期**；
- 正在流式中的生成会丢失（预期行为，UI 明示）；
- 应用退出走 01 §2.3 的优雅停机序列。

### 7.6 背压

- pi stdout 读取循环 → `codec` → `router` 全部有界通道（默认 1024 条）；满时**阻塞读**（让 OS 管道缓冲自然反压 pi），绝不丢事件；
- coalescer 合帧本身是削峰器：文本 delta 可从每秒数千条合并到 ≤60 帧（05 §3.2）。

## 8. Extension UI 子协议（弹窗路由）

两类方法（协议原文）：

- **Dialog**（`select`/`confirm`/`input`/`editor`）：阻塞等待 GUI 回 `extension_ui_response`；带 `timeout` 的由 pi 侧自动超时默认值，**GUI 不必自己计时**；
- **Fire-and-forget**（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`）：无需响应。

Rust 把 `extension_ui_request` 原样转发前端；前端 `features/dialogs` 路由：

| method | UI | 响应 |
|---|---|---|
| `select` | antd Modal + 列表（键盘可选） | `value` / `cancelled:true` |
| `confirm` | antd Modal.confirm | `confirmed` / `cancelled:true` |
| `input` | Modal + Input | `value` / `cancelled` |
| `editor` | Modal + 多行编辑器 | `value` / `cancelled` |
| `notify` | 右栏「通知」视图（历史 + 未读点；打开视图即全部已读） | 无 |
| `setStatus` | 状态栏 key→text 槽位 | 无 |
| `setWidget` | composer 上/下小部件面板（`aboveEditor`/`belowEditor`，字符串行） | 无 |
| `setTitle` | 窗口标题 | 无 |
| `set_editor_text` | composer 预填 | 无 |

**响应写回**必须经 Rust 写入该 worker 的 stdin（同一单写者通道）。同一 worker 同时只按序处理弹窗（排队渲染，防 Modal 叠加）。

另注意协议列出 RPC 模式下退化/不支持的 UI 方法（`custom()` 恒 undefined 等）——piggy-bridge 扩展（06 §4）设计时必须遵守：`ctx.mode === "rpc"`、`ctx.hasUI === true`，仅使用上表能力。

## 9. 契约测试清单【M0 已实测 ✅ 2026-09-22，pi 0.86.1 / macOS；C12–C14 于 2026-09-23 补测，pi 0.87.1 + pi-subagents 0.70.1；**2026-10-22 在 pi 1.4.0 上重跑全绿 16/16**；**2026-11-07 在 pi 1.5.0 上重跑同样 16/16**；**2026-12-15 在 pi 1.10.0 上重跑同样 16/16**（本机 pi-subagents 0.90.0；与 1.2.0 时代的 16 条相同；C11 未实现，C16 预热 worker 复用已随该功能一起删除，见 docs/05 §5.7）】

实现：`src-tauri/tests/contract.rs`（`pnpm test:contract`）。结论已回填下表；C11 留待 M1。

| # | 验证项 | 结论 |
|---|---|---|
| C1 | `--session <path\|id>` 启动参数 | ✅ 生效：`get_state.sessionFile` 与传入 path 一致，无需 switch_session 兑底 |
| C2 | Windows spawn 方式 | ⏸ 非 Windows 跳过，留待 Windows CI |
| C3 | response 是否回显请求 id | ✅ 总是原样回显（发 string 回 string）；Piggy 恒带 id 规避歧义 |
| C4 | 同一会话文件双开 | ⚠️ 第二进程 `switch_session` 成功且双方均可写（pi 不互斥）——Piggy 维持自身 registry 互斥 + mtime 警示（02 §6.3） |
| C5 | `get_entries.since` 游标 | ✅ 跨客户端重启增量可见（文件重读语义）；**非**跨进程实时可见；非法 since 返回 `success:false`（"Entry not found"） |
| C6 | `--no-session` 的 get_state | ✅ `sessionFile: null`，但 `sessionId` 仍存在（用 UUID） |
| C7 | >1MB 单事件管道 | ✅ 正常：`bash_execution_update` 分片流式（23 片/1.5MB），响应 `truncated:true` + `fullOutputPath` |
| C8 | `export_html` 默认路径 | ✅ 返回**相对路径** `pi-session-<ts>_<id>.html`（cwd 相对）；GUI 需解析为绝对路径 |
| C9 | `prompt.images` | ✅ 受理成功（anthropic-messages 兼容 provider 实测） |
| C10 | idle 状态 abort | ✅ 立即 success（data=null） |
| C11 | 就地分支导航 RPC 入口 | ⏳ M1（04 §4.5） |
| C12 | `-e piggy-bridge.js` + `/piggy:status` 数据面 | ✅ 实测（0.70.1、**0.71.0**、**0.90.0** 各一轮）：载荷经 `extension_ui_request{method:set_editor_text, text:"PIGGY:1:{…}"}` 回传，`ok:true` + 真实 `fleet`/`asyncSnapshot`；`setWidget`(widgetKey=`piggy-fleet`) 与 `notify` 同时到达；**扩展命令不消耗 token**（无 message_start/agent_start） |
| C13 | 无 pi-subagents 时 bridge 降级 | ✅ 实测：`PI_CODING_AGENT_DIR` 指向空目录 → `{kind:"status",ok:false,error:"pi-subagents 未安装"}`；顺带证明 pi 在**无凭据的空配置**下仍能启动 RPC 并执行扩展命令 |
| C14 | A 层 lane 机制（DAG/settle/结果收集） | ✅ 实测两 lane DAG：a settle 后 b 才就绪 → `{upstream}` 注入 a 的真实输出 → b 回复 BRAVO-OK → run 转 Done。**顺带修掉一个真 bug**：`get_messages` 的 data 是 `{"messages":[…]}` 而非裸数组，旧的 `last_assistant_text` 只认裸数组 → 每条 lane 结果恒为空、下游永远"(无输出)"（docs/15 规矩 15） |

> M3 的 B 层另有两项真机往返（不在这份 M0 契约清单里，记在 docs/09 §5.2 与 docs/18 §4）：
> `/piggy:spawn` → 子代理真跑到 `complete`；`/piggy:steer` → 回执 `delivered`（pi-subagents 记录 `requested:1, delivered:1`）。

实测额外发现的协议事实（已回填正文）：

- **会话文件懒落盘**（§6.1）：session 文件路径在 spawn 后即分配，但**首个 LLM 回合完成才写盘**；bash-only 追加只进内存。依赖文件存在性的功能（列表扫描/互斥/恢复）必须容忍“已分配未落盘”状态；
- **stdin EOF / SIGTERM / SIGHUP 触发有序关闭**（§7.5；pi 1.10.0 实测；1.10 会等挂起的收尾再退）：宿主被强杀时管道 EOF 也会让 pi 自行退出，但 Piggy 仍显式 shutdown 全部 worker（lib.rs `on_window_event`）以保证顺序；
- **`new_session` / `switch_session` / `fork` / `clone` 的响应与事件顺序**（pi 1.6.0 起）：RPC 模式在 `session_start` 处理器之前就订阅了事件，所以扩展在 `session_start` 里 append 的条目（`entry_appended`）现在也会送到客户端；同时 `new_session` 等命令内部不再二次 `rebindSession`（由 runtimeHost 回调统一处理）。Piggy 的 `trajectory` 已忽略未知/重复条目，`messages` 忽略 `entry_appended`；
- **诊断信息走 stderr**：会话切换/新建时若 `models.json` 等有警告，pi 写到 stderr（不再混进 RPC 的 stdout）；Piggy 的 stderr 环形缓冲只用于崩溃诊断，不受影响；
- `message_end` 对 **system** 角色消息也会发出（前端跳过渲染）；
- 事件序列实测（一次工具回合）：`agent_start → (turn_start → message_start/end ×N → tool_execution_* → turn_end)×2 → agent_end → agent_settled`，user/toolResult/system 均走 message_start/end；
- **`get_messages` 的 data 是 `{"messages":[…]}`**（不是裸数组），`/piggy:*` 之外的所有消费方都要按这个形状读（C14 实测踩到）。

## 10. 错误处理矩阵

| 错误源 | 表现 | Piggy 行为 |
|---|---|---|
| 命令失败 | `response.success:false` + `error` | invoke 透传给 UI，antd message 呈现 |
| stdin 解析失败 | `command:"parse"` 响应 | 视为 bug：日志 + 遥测自留（不上报） |
| worker 崩溃 | 管道 EOF / 非零退出 | 01 §2.3 状态机；stderr 尾部展示 |
| spawn 失败 | 立即错误 | 引导页（§2.1） |
| 事件解析失败 | 单行 JSON 非法 | 计数 + 原始行留存日志，不中断流【pi 保证合法 JSONL，防御性处理】 |
| 契约版本不符 | `pi --version` 低于锚点 | **当前不阻断**（只显示版本；见 §2.1 的说明）。真出问题时的第一现场是 `pi:state` 事件里的 `stderrTail`，它会作为会话内一行显示出来 |
