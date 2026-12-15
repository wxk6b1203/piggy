# 02 · pi RPC 集成规格

> 上游：[01-architecture.md](01-architecture.md) · 下游：[03-module-design.md](03-module-design.md)、[04-frontend-design.md](04-frontend-design.md)
> 事实来源：pi 1.10.0 的 `docs/rpc.md`、`rpc-commands.md`、`json.md`、`rpc-extension-ui.md`、`message-types.md`、`session-format.md`、`compaction.md`；实现见 `apps/desktop/src-tauri/src/pi/`、`sessions/` 与 `apps/desktop/src/lib/`。

本文是 Rust 侧 `pi/` 模块与前端协议层的实现规格。规则：**本文没写的 pi 行为不得被代码假设**；标记 `【契约验证】` 的条目归入 §9，结论以基线 pi 1.10.0 的实测为准。

## 1. 协议总则与分帧（Framing）

RPC mode 是 stdio 上的 JSONL 协议，四类记录：**命令**（stdin，一行一条，`id` 可选，Piggy 恒带字符串 id）、**响应**（`{type:"response", id?, command, success, data|error}`；成功只代表受理/执行，不代表模型完成）、**会话事件**（stdout，通常无 `id`；`bash_execution_update` 携带来源 `bash` 命令的 `id`）、**Extension UI 记录**（`extension_ui_request`/`extension_ui_response`，§8）。

**分帧规则**：只以 LF（`\n`）切分记录，接受并剥离可选尾部 `\r`；**不得**使用会把 U+2028/U+2029 当作换行的通用行读取器（它们是 JSON 字符串的合法字符，Node `readline` 因此不合格）。Piggy 实现：`pi/codec.rs` 按字节扫描 `b'\n'`（UTF-8 续字节最高位恒为 1，不可能等于 `0x0A`），跨 chunk 缓冲半行，EOF 冲刷无换行结尾的最后一行，跳过空行；写侧由 stdin 单写者补 LF；前端不接触原始流，只消费 Rust 合帧后的结构化事件。

## 2. pi 二进制定位与启动

### 2.1 发现顺序

`pi/discovery.rs` 的优先级：

1. **`PI_BIN` 环境变量**：显式覆盖，永远优先于设置；值不是现存文件时**直接报错**，不回退；
2. 否则按 `~/.piggy/config.json` 的 `pi_source`：

| 来源 | 解析 | 缺失行为 |
|---|---|---|
| `system`（默认） | `PATH`（Windows 按 `PATHEXT` 生成 `pi.exe`/`pi.cmd`/…；无扩展名 `pi` 只在是真 PE 时接受）→ 常见安装位置 → 捆绑 pi | 系统没有且包内也没有 → `NotFound`；包内有捆绑则回退 `bundled` 并如实报告来源 |
| `bundled` | `resource_dir/resources/pi/pi`（Windows 为 `pi.exe`） | 报「应用未捆绑 pi（lite SKU）」，不退回系统 pi |
| `custom` | 设置里的 `pi_path` 绝对路径 | 报路径不存在/未填写，不退回其他来源 |

启动时执行 `pi --version`（退出码必须 0）并记录 `PiBinary { path, version, source, via, fromEnv }`；**没有最低版本/semver 门禁**（用户自己装更新的 pi 不应被挡住）。设置页显示当前实际生效的路径、版本、来源与发现方式；`PI_BIN` 生效时明确提示设置被覆盖。启动时找不到 pi 不阻断应用：首次建 tab 失败显示错误横幅，设置页显示「当前没有可用的 pi 二进制」；之后每次建 tab 按发现链重试，spawn 遇 `PI_BINARY_MISSING` 会重新发现并重试一次。打包后的 `.app` 启动第一步补齐登录 shell 的 `PATH`（17 §2.1b）。

### 2.2 spawn 参数

`pi/process.rs::cli_args` 当前实际传入（**不传 `--provider`/`--model`/`--session-dir`/`--tools`**；模型与思考级别走 RPC，`--tools` 会破坏运行期升档）：

```
pi --mode rpc [--session <path>] | [--no-session] [--name <显示名>]
   --extension <piggy-guard.js>          # 所有档位（文件存在时）；限制档缺失则拒绝启动
   [--extension <piggy-bridge.js>] [--extension <resources/pi-plugins/<name>> ...]  # 桥接用于 Fleet/委派数据面
   [--no-mcp]                            # 仅限制档（read-only / workspace）
   [--append-system-prompt <piggy-subagent-policy.md>]  # 开启子代理委派时
```

新会话预建空文件后也用 `--session`；`--no-session` 用于 Fleet lane 与契约测试；`--extension` 目录按 `bundled_plugins` 配置注入。

- 扩展注入顺序固定：**守卫 → 桥接 → 捆绑插件**；守卫必须先于覆盖型插件注册（17 §2.2c）。限制档守卫缺失报 `GUARD_SCRIPT_MISSING`；开启委派时策略缺失报 `SUBAGENT_POLICY_MISSING`、限制档桥接缺失报 `SUBAGENT_BRIDGE_MISSING`；捆绑插件缺失/未启用只是不注入（17 §2.2b）。
- **环境与 cwd**：`cwd` = 标签页项目目录（决定项目资源发现、会话目录命名与写入边界）。环境继承宿主，并注入 `NO_COLOR=1`、`PIGGY_HOST=piggy`、`PIGGY_GUARD_ROOTS=<cwd>`、`PIGGY_PERMISSION_MODE`、`PIGGY_PERMISSION_FILE=<~/.piggy/permission/<tab>.json>`、限制档的 `PIGGY_PERMISSION_TOOLS`/`PIGGY_GUARD_SCRIPT`，以及开启委派时的 `PIGGY_SUBAGENT_DELEGATION=1`/`PIGGY_SUBAGENT_ALLOWED_TOOLS`。`SpawnArgs.envs` 只用于测试隔离（如 `PI_CODING_AGENT_DIR`）的显式追加，不覆盖同名注入项。
- 子进程 `kill_on_drop(true)`；Windows 追加 `CREATE_NO_WINDOW`（17 §2.8b）；权限档位文件在 spawn 前原子写入，失败报 `PERMISSION_FILE_WRITE_FAILED`。

### 2.3 就绪握手

spawn 后 `get_state`（冷启动预算 **40s**）→ 若返回 `sessionFile` 则绑定 tab↔session。超时/失败视为 spawn 失败：收掉进程树并把 stderr 尾部交回界面。握手不持 registry 锁（§3.1）。初始游标由后台 `spawn_cursor_init` 补齐，不占打开路径（§6.3）。

## 3. 命令层（Rust `pi/client.rs`）

### 3.1 关联、超时与生命周期

- 每条命令分配**进程内单调递增 `id`**（u64→字符串），写入 pending map（`id → oneshot sender`）；等待方同时盯住响应、deadline 与 worker 终态。响应**只按 `id` 路由**；无 `id` 响应（如 malformed JSON 的 `parse`）不匹配任何 pending，被忽略（§10）。【契约验证 C3：pi 原样回显字符串 id】
- 超时分档：

  | 档 | 值 | 谁用 | 理由 |
  |---|---|---|---|
  | `COLD_START_TIMEOUT` | **40s** | `get_state`、`switch_session`、`new_session`、`set_session_name`、`get_available_models` | 只有进程的第一条命令付「起 node + 读配置 + 加载扩展 + 读会话」的成本；一次性标题/改名 worker 会 spawn 后直接发 `set_session_name` |
  | 默认 | 30s | 其余有界命令 | — |
  | `LONG_TIMEOUT` | **120s** | `get_messages`、`get_entries`、`get_tree` | 读很久但一定有尽头；卡死时不能永久挂住调用方 |
  | `BASH_FALLBACK_TIMEOUT` | **600s** | `bash` | 用户命令可能跑几分钟；超时只是不再等最终回执，可 `abort_bash` |
  | `COMPACT_FALLBACK_TIMEOUT` | **300s** | `compact` | 一次 LLM 总结可能很慢 |
  | `abort` | **60s** | `abort` | 等 pi 回到 idle 才回；`shutdown` 内主动中止只用 2s 宽限 |

  超时移除 pending 槽并在错误里写出真实等待秒数；迟到响应因无 pending 被丢弃。
- **等待期盯住 worker 终态**：订阅状态通道后先看当前值，已是 `Crashed`/`Stopped` 则立刻以 `pi worker exited before responding…` 失败，不白等长超时。`run_reader` 退出时**先定终态、再 `fail_all_pending`、最后 `wait` 收尸**。
- **握手/复活不持 registry 锁**：`create_tab_unlocked` / `revive_unlocked` 都是「锁内 spawn → **锁外握手** → 锁内记账」，复活另有 `reviving` 占位防并发双起；spawn 后任何失败都经 `bind_or_kill` 收掉进程树（C15 断言建 tab 期间别的命令抢锁最久 < 300ms）。**stdin 单写者**：命令经容量 64 的 mpsc 串行写入、补 LF 并 flush；通道满时写侧等待。

### 3.2 命令 → UI 能力映射总表

| UI 能力 | RPC 命令（参数） | Piggy IPC / 备注 |
|---|---|---|
| 发送消息（含图片、流式排队） | `prompt{message, images?, streamingBehavior?}` | `pi_prompt`；`data.disposition` 为 `started`/`queued`/`handled`；流式中必须带 `steer`/`followUp`（§7.2） |
| 打断执行 | `abort` | `pi_abort`；60s 预算，等 idle 才回；不清队列（§7.3） |
| 队列取回 / 清空 | `clear_queue` | `pi_clear_queue`；返回 `{steering, followUp}` 并清空；队列视图权威内容来自 `queue_update` |
| 会话创建 / 打开 / 切换 | 新会话与打开既有会话走 `--session` 启动参数；`switch_session{sessionPath}` | `tab_create`；协议 `new_session` 已封装为 `pi_new_session`，当前 UI 无调用；`switch_session` 仅复活路径内部调用（不检查 `cancelled`，以随后 `get_state` 为准） |
| 分支 / 会话树 | `fork{entryId}` / `clone` / `get_fork_messages` / `get_tree` | `pi_fork`/`pi_clone`/`pi_get_fork_messages`/`pi_get_tree` 已注册；前端无入口，`/fork` `/clone` 标为不支持 |
| 转录全量兜底 | `get_messages` | `pi_get_messages`；`data` 为 `{"messages":[…]}`（不是裸数组）；仅在无会话文件或分页读失败时使用（§6.1） |
| 轨迹 / 条目 | `get_entries{since?}` | `pi_get_entries`；`data` 为 `{entries, leafId}`；非法 `since` 返回 `success:false` |
| 重命名 | `set_session_name{name}` | `pi_set_session_name`；`session_rename` 与自动标题走一次性只读临时 worker（带守卫，不握手直接发） |
| 模型 / Thinking | `get_available_models`、`set_model`、`set_thinking_level`、`get_available_thinking_levels`、`cycle_thinking_level` | `pi_get_available_models`、`pi_set_model`、`pi_set_thinking_level`、`pi_get_available_thinking_levels`、`pi_cycle_thinking`；`cycle_model` 未使用；级别 `off/minimal/low/medium/high/xhigh/max` |
| 压缩 / 自动重试 | `compact{customInstructions?}`；`set_auto_compaction`/`set_auto_retry`/`abort_retry` 未暴露 | `pi_compact`；压缩与重试默认由 pi 开启，事件仍消费（§4.1） |
| 直执行 bash | `bash{command}` + 请求 `id`；`abort_bash` | `pi_bash` / `pi_abort_bash`；流式 `bash_execution_update` 按 `id` 关联；`data` 可含 `truncated`/`fullOutputPath`/`fullOutputError`；`excludeFromContext` 未使用 |
| 统计 / 导出 | `get_session_stats`、`export_html` | `pi_get_session_stats`（按会话文件大小缓存）；`pi_export_html` **忽略前端 `outputPath`**，用 pi 默认落点（cwd 相对 `pi-session-<…>.html`），UI 原样显示返回的 `path` |
| 命令面板 | `get_commands` | `pi_get_commands`；只含扩展命令、prompt 模板、skill；pi 内建斜杠命令由 `lib/slashCommands.ts` 补表（§6.2） |

`get_state` 由 `pi_get_state` 供握手、模型选择器与 `agent_settled` 后刷新（含 `sessionFile`/`sessionId`/`sessionName`/`model`/`thinkingLevel`/`pendingMessageCount` 等）；`set_steering_mode` / `set_follow_up_mode` 未暴露（用 pi 默认 `one-at-a-time`）；`permission_*` 不是 RPC 命令，走守卫与运行期档位文件（17 §1）。

### 3.3 bash 语义（易错点）

`bash` 结果在**下一次 `prompt` 时**才进入 LLM 上下文（`BashExecutionMessage` 转为 `Ran \`cmd\`\n输出` 的 UserMessage；`excludeFromContext:true` 时只落会话、不进上下文）；多次 bash 可先于一次 prompt 累积。GUI bash 面板必须提示「将随下一条消息注入上下文」，不得假装即时对话可见；`bash_execution_update` 只是实时输出流。

## 4. 事件层（Rust 路由 → 前端）

### 4.1 事件 → UI 映射总表

路由（`pi/process.rs::handle_line`）：`message_update` 的 delta 进 `FrameCoalescer`，块边界信号立即冲刷，产出 `pi:frame:{tab}`；`agent_start`/`agent_settled`/其他事件先冲刷待发帧，再以 `pi:commit:{tab}` 发出（带 `seq`/`t`，§5.3）；`extension_ui_request` 走 `pi:ui-req:{tab}`；`response` 只按 `id` 交回 pending，不进事件通道。

| 事件 | 前端呈现 / 当前消费方 |
|---|---|
| `agent_start` | `messages` 置 `streaming=true` 并记本轮时钟起点 |
| `agent_settled(aborted)` | 一轮落定：`messages` 清 `streaming`、撤 retry/compaction 提示、落地未收到 `message_end` 的流式行（`aborted:true` 标「已中止」，否则标失败）；`queue` 收尾、`questions` 清空；后台标签记未读；刷新统计并回读 `get_state` |
| `message_start(message)` | 助手消息建流式占位行（其他角色不建行） |
| `message_update(usage, assistantMessageEvent)` | 合帧为 `pi:frame` 驱动实时块（§4.2） |
| `message_end(message)` | 权威快照：助手消息替换同一行；`user`/`toolResult` 追加（`toolResult` 并进工具行）；`system` 跳过；`queue` 摘除已落地用户消息；`trajectory` 追加行 |
| `tool_execution_start` / `tool_execution_update` / `tool_execution_end` | `start` 在轨迹视图建「运行中…」工具行；转录里的工具行已由助手消息的 `toolCall` 块即时出现；`update`/`end` 当前不消费（结果经 `toolResult` 的 `message_end` 进入转录） |
| `bash_execution_update(id, delta)` | bash 面板按 tab 追加输出；`id` 对应发起它的 `bash` 请求 |
| `queue_update(steering, followUp)` | 队列 dock：与 pi 的全量快照对账（§7.2b） |
| `compaction_start(reason)` / `compaction_end(...)` | `messages` 插/收「压缩中」提示行；轨迹按 `result`/`aborted`/`errorMessage` 写终态（失败/中断不得显示「完成」）；`reason: manual/threshold/overflow`；`willRetry` 时保留后续指示 |
| `entry_appended(entry)` | 扩展 `appendEntry`、缓存预热或边界草稿追加条目时发出，**不是所有持久条目的通配通知**；当前轨迹只处理 `type==="compaction"` 的条目，其余持久内容以 `get_entries`/分页读为准 |
| `auto_retry_start/end` / `summarization_retry_*` | 前者进 `messages` 的「重试中」提示行（attempt/maxAttempts/delayMs/errorMessage）；后者透传不消费 |
| `extension_error` | `messages` 插/累计「扩展报错」行（按来源分行、不随 `agent_settled` 撤销）；pi 启动期失败另由 `pi:state.stderrTail` 翻译成提示 |
| `extension_ui_request` | 弹窗/通知/提问卡/Fleet 数据面路由（§8） |
| `agent_end` / `turn_start` / `turn_end` / `session_info_changed` / `thinking_level_changed` | 透传，当前 UI 不消费（终态以 `agent_settled` 为准；回合折叠由转录行推导） |

**压缩的载荷形状**（pi `compaction.md` + `core/compaction/compaction.ts`）：

```ts
// compaction_end.result（成功时有；aborted 缺省；失败时有 errorMessage 且无 result）
{ summary; firstKeptEntryId; tokensBefore; estimatedTokensAfter?; usage?; details? }
// 会话文件 / get_entries 的条目（type:"compaction"）
{ type:"compaction"; id; parentId; timestamp; summary; firstKeptEntryId; tokensBefore; usage?; fromHook?; details?; systemMessage? }
```

**`systemMessage` 永远不进转录**：它是压缩后的整份新系统提示词，带上它等于把刚省下的载荷又还回去。Rust `sessions/transcript.rs::compaction_row` 只投影 `summary/tokensBefore/firstKeptEntryId/details/usage/fromHook/timestamp` 并排除 `systemMessage`，有单测钉住（03 §2.19）。实时轨迹由 `trajectory` 合并 `compaction_start` →（条目落盘）→ `compaction_end` 为一行；手动/自动压缩的权威结果来自 `compaction_end.result`。

### 4.2 `message_update` 的组装规则（协议重点）

RPC 的 `message_update` **仅增量**：`assistantMessageEvent` 不带累计 `partial` 快照，客户端自行组装：按 `contentIndex` 定位块（每条助手消息从 0 重新开始）；`text_start`/`thinking_start` 定块类型，`text_delta`/`thinking_delta` 即时追加；`toolcall_start` 给 `id`+`toolName`，`toolcall_delta.delta` 是参数 JSON 分片（缓冲拼接，半截不解析），`toolcall_end.toolCall` 才是完整调用；`text_end`/`thinking_end` 给块权威内容；`message_end.message` 是整条消息的最终权威值；顶层 `usage` 是累计用量（流式期间可能为 0）。

Rust 合帧器按 16ms 窗口合并 delta 再发 IPC；块边界信号（`*_start`/`*_end`/`toolcall_start`/`toolcall_end`）入帧后立即冲刷；前端只在块边界与 `message_end` 做结构提交。

## 5. 类型与数据模型

### 5.1 内容块与消息（serde 透传原则）

`AgentMessage` 按 `role` 判别，pi 1.10.0 的角色集合为：`system`、`user`、`assistant`、`toolResult`、`bashExecution`、`custom`、`branchSummary`、`compactionSummary`（未知角色也必须容忍）。助手内容块：`text`/`thinking`/`toolCall`；用户内容为字符串或 `TextContent|ImageContent` 数组；`toolResult` 带 `toolCallId`/`toolName`/`content`/`details`/`isError`。**Rust `protocol.rs` 只强类型化 Piggy 要读写的字段，其余以 `serde_json::Value` 透传**（未知块/字段不丢），使协议演进时 Piggy 不崩、不丢数据；前端 `packages/pi-protocol` 以 zod `passthrough` 校验，并保留 `z.string()` 兜底角色。

### 5.2 会话条目（entries vs messages）

- `get_messages`：**当前上下文视图**（压缩后历史不在内）；来自 agent 内存态；
- `get_entries`：**append-only 全量树**（含压缩前历史与废弃分支），条目类型：`message`、`thinking_level_change`、`model_change`、`usage`、`compaction`、`branch_summary`、`custom`、`custom_message`、`context_edit`、`label`、`session_info`（`docs/session-format.md`）；
- `get_tree`：树视图数据（`{tree, leafId}`）；当前前端无入口。

Piggy 转录默认走会话文件分页（§6.1）；轨迹视图与历史考古走 `get_entries`；`get_messages` 只做兜底。

### 5.3 事件信封（`seq` + `t`）

pi 事件本身**没有**时间戳/序号（只有 `message.timestamp`、`tool_execution_end.durationMs` 等），时序由宿主补齐：`pi:frame:{tab}` 与 `pi:commit:{tab}` 共用 `FrameCoalescer` 的一个计数器（`pi/coalesce.rs::stamp`），`seq` 为该 tab 从 1 起的单调序号（帧与提交共用，空帧不发送也不占号），`t` 为墙钟毫秒（`SystemTime::UNIX_EPOCH`）。

`pi:ui-req`/`pi:state` 不是事件提交，不带信封。用途：轨迹时间线、首字延迟、每步耗时、`stats` 的 tok/s 可用 `(seq, t)` 计算，不依赖前端「收到时刻」。历史回放没有这两项，前端必须容忍缺失——`Frame` 的 zod schema 只约束实时帧；回放走 entries/分页。`lib/mockBackend.ts` 在 `emit()` 一处补同样信封。

## 6. 会话文件管理（Rust `sessions/`）

### 6.1 存储

默认会话文件：`~/.pi/agent/sessions/--<cwd 编码>--/<时间戳>_<session-id>.jsonl`（`<cwd>` 去掉一个前导分隔符，再把 `/`、`\`、`:` 替换为 `-`；版本 v3 树结构；首行 SessionHeader）。会话根优先级（pi 口径，Piggy 不传 `--session-dir`）：`PI_CODING_AGENT_SESSION_DIR` > `settings.json` 的 `sessionDir` > `<agent>/sessions`；**自定义 `sessionDir` 是叶子目录**，所有项目会话平铺其中，不再有 `--<cwd>--` 层（03 §2.18）。

**懒落盘**：pi spawn 后即分配 `sessionFile`，但**首个 LLM 回合完成才写盘**；bash 直执行等仅追加内存条目的操作不触发落盘（C5 确认）。列表扫描、互斥、崩溃恢复都必须容忍「已分配未落盘」中间态。

**新会话预落盘**：pi 对 `--session <空文件>` 立即写入 SessionHeader 并置 flushed（`_setSessionFile` 空文件分支），此后直接追加。Piggy 新建会话（`tab_create` 无 `session_path`）先按 pi 约定预创建空文件再以 `--session` 打开；预创建失败回退 `SessionTarget::New`（懒落盘）。终端 pi 自建的会话仍是懒落盘。

**删除** = `trash::delete` 移入系统回收站（失败直接报错，不硬删）；按路径操作会话的 IPC 先过 `session_file_gate`（绝对路径、`.jsonl`、无 `..`、canonicalize 后位于生效会话根内）。**Piggy 只读会话文件，绝不改写 pi 的 JSONL。**

**转录的显示真相是文件，不是 `get_messages`**：打开会话时前端调 `session_page` 直接读文件尾部一页（默认至少 50 行、至少覆盖 5 轮，上限 300 行/1 MB，见 03 §2.19）；`session_outline`/`session_todo` 另做整段扫描。理由：`get_messages` 是「当前上下文」，压缩前历史已被摘要取代而文件条目仍在；长会话一次性搬整段历史会产生大量 IPC 载荷与解析开销；文件是 append-only 权威序列，实时 `pi:commit` 继续追加时前端按 `role:timestamp` 去重。兜底：无会话文件或读失败 → 退回 `get_messages`（此时 `hasMore=false`，不显示「加载更早」）。

### 6.2 列表扫描（零进程成本）

`sessions/list.rs` 直接扫描目录，顺序读每个文件：SessionHeader（id/cwd/创建时间）、首条用户消息、全文件**最后一条** `session_info` 的名字（改名后仍会继续追加对话，名字可能落在文件中间），再 stat（size/mtime）→ 会话侧栏数据；不 spawn 任何 pi 进程。解析结果按 `(文件长度, mtime)` 进程内缓存；带 300ms 合并的 notify fs watcher 刷新列表，终端 pi 产生的会话也会出现。**pi 的内建斜杠命令不在 RPC 协议里**：`get_commands` 只返回扩展命令、prompt 模板与 skills；pi 内建命令（`core/slash-commands.ts` 的 `BUILTIN_SLASH_COMMANDS`：`compact`/`new`/`model`/`thinking`/`name`/`export`/`copy`/`resume`/`tree`/`fork`/`clone`/`reload`/`quit` 等）由交互模式本地解析。Piggy 在 `lib/slashCommands.ts` 自己补表：能做的映射到既有 IPC（`/compact` → `pi_compact`、`/name` → `pi_set_session_name`、`/export` → `pi_export_html`…），暂做不到的（`/fork` `/clone` `/reload`…）明确标「暂无入口」——**绝不能把 `/compact` 当普通消息发给模型**。

### 6.3 打开互斥

registry 保证一个会话文件同时只被一个 worker 打开（01 §2.2）。C4 实测：**pi 自身不互斥**——同一文件第二个进程 `switch_session` 成功且双方都能写；Piggy 只做 GUI 内互斥，不检测终端 pi 是否正在使用同一文件。三层共同守：**Rust**（`registry.open_files`）在同一把 registry 锁里查表 + 登记，拒绝前 `worker.shutdown()`，否则两个 worker 同时写一个 jsonl；**前端去重**（`lib/tabCreate.ts::createTabGuarded`）让同一会话文件的并发创建复用同一 promise/快照（`MAX_WORKERS` 触顶先询问并回收最闲会话），否则第二次请求被 Rust 挡下成红色 toast；**前端开面板**（`EditorArea.openSessionTab`/`ensureTab`）已有同 `tabId` 面板就聚焦返回，已装过的标签不再 `loadTail`（`hydratePage` 会重置该 tab 的消息），否则 `addPanel` 同一 id 两次或双击把转录洗一遍。

**游标（「已见」边界）在后台补**：`get_entries` 不带 `since` 会把整段会话发回来；`create_tab` 直接返回，`spawn_cursor_init` 在后台取 `leafId` 写入。它只影响崩溃恢复的增量范围（§6.4）；补上之前崩了就是全量 resync（前端按 `role:timestamp` 去重）。写入判据 `fill_cursor_if_empty` 有单测：**迟到的叶子不许覆盖更新的值**——游标比前端已看到的更新会让 resync 跳过条目，属于静默丢消息。

### 6.4 游标增量同步（恢复与复活）

`get_entries` 支持 `since=<entryId>` 且响应带 `leafId`：worker 复活/崩溃重启后 `revive_unlocked` 调 `get_entries(since=last_cursor)` 一步补齐；`since` 不匹配（文件被外部 fork/裁剪等）返回 `success:false` → 降级全量 `get_entries`。结果以 `pi:commit` 的 `piggy:resync`（`{type:"piggy:resync", entries, leafId}`）发给前端；前端先撤掉流式/已中断的临时行，再灌 entries。`leafId` 随事件传递，当前前端不据此判断活动分支是否移动。

## 7. 生命周期与容错语义

### 7.1 受理 ≠ 完成

`prompt` 响应 `success:true` 仅表示命令已被受理/排队/即时处理，**不**表示模型工作完成；`data.disposition` 为 `started`/`queued`/`handled`（`handled` 表示被扩展命令或 input handler 消费，不会再起 run）。受理后的失败走事件与消息流，**不会**对同一 id 再发第二条 response。前端不得把 invoke resolve 当作「发送成功且模型已回复」。

### 7.2 流式中发送的规则

- agent 已在流式中：`prompt` **必须**带 `streamingBehavior`（`steer`/`followUp`），否则协议报错；扩展命令（`/xxx`）例外，流式中也立即执行；`steer`/`follow_up` 命令不能用于扩展命令（协议禁止），Piggy 统一经 `prompt{streamingBehavior}` 发送排队消息。
- 两种投递时机：`steer`（界面「转向」）在当前助手回合的工具调用跑完、**下一次 LLM 调用之前**投递——agent 不停下来，下一个 thought 就看到你的话；`followUp`（界面「追加」）只在 agent **彻底没活**（无更多工具调用、无待投递 steer）时投递——「这一轮干完之后再说的事」。

**都不是 abort**，真正停下 agent 的是 `abort`（`Esc`）；排队条数与投递粒度由 `steeringMode`/`followUpMode`（`all`/`one-at-a-time`，默认均为后者）控制，Piggy 目前不暴露，沿用 pi 设置/默认值。

界面手势（Composer）：空闲 `⏎`/`⌘/Ctrl+⏎` 发送；流式中 `⏎`=入队（followUp）、`⌘/Ctrl+⏎`=转向（steer）、`⌘⇧⏎`=追加（followUp）；空草稿 `⌘/Ctrl+⏎`=把队列全部插话；`Esc`=只中断（不动队列）。文案与优先级见 04 §7.3。

### 7.2b 队列的能力边界

| 事实 | 后果 |
|---|---|
| 队列镜像只有文本：**两个 `string[]`**（`_steeringMessages`/`_followUpMessages`），`queue_update` 是**全量快照** | 没有 id，也**没有图片**（图片只活在 agent 内部队列的 `AgentMessage.content`，排队图片只能由 Piggy 自己捧着）；pi 自己消费时按**文本相等** `indexOf` |
| **没有任何按条操作**；`clear_queue` 是**破坏性读** | 与队列有关的 RPC 只有 `prompt{streamingBehavior}`/`steer`/`follow_up`/`clear_queue`；改/删/插第 N 条都不存在，而 `clear_queue` 清空并返回被清掉的那批，是「读出队列内容/取回」唯一手法 |
| `abort` **不清队列**；队列**不落盘** | `abort` 只中止当前运行（并中止重试/压缩/分支摘要），剩余队列在下次 run 开头投递（pi TUI 的「Esc 后回填编辑器」是客户端行为）；`session-manager` 条目类型里没有队列，`pi -c` 恢复出来必然是空的 |
| 插件注入的行**看不见但清得掉** | `pi.sendMessage({deliverAs})` 走 agent 队列、不碰镜像 → `queue_update` 与 `pendingMessageCount` 都不含它们，而 `clear_queue` 会把 agent 队列一起清 |
**由此推出的设计**：pi 队列当权威、Piggy 侧维护影子（补稳定 id/图片/归属），「取回」=把这一条和它后面的尾巴一起 `clear_queue` 出来、缓存在本地，改完再按原序放回（04 §7.3）。

### 7.3 Esc 中断流

`abort`（响应到达 = 已 idle）**不清队列**：队列有自己的一行行 UI（编辑/取回/插话），中断就只是中断。两个入口是同一动作：`Esc`（Composer 内）与输入卡主键（运行中 + 草稿为空时变成停止键，`data-send-mode="stop"`，04 §7.3）。`abort` 后 pi 推 `agent_settled{aborted:true}`，前端据此把 `streaming` 归假、把未落地的流式行标「已中止」并恢复主键；不要在前端提前改状态。

### 7.4 新会话/切换/分叉可被扩展取消

`new_session`/`switch_session`/`fork`/`clone` 的成功响应仍可能带 `data.cancelled:true`（扩展在 `session_before_switch`/`session_before_fork` 处理器中否决）。Piggy 当前只有 `switch_session` 被复活路径调用，且不检查 `cancelled`（随后以 `get_state` 的实际会话为准）；新建/打开会话走 `--session` 启动参数；`fork`/`clone` 没有 UI 入口。

### 7.5 崩溃、退出与恢复

- 会话文件由 pi 写盘（时机见 §6.1）；worker 崩溃不损坏文件；恢复 = respawn +（必要时）`switch_session` + 游标补齐（§6.4）；正在流式中的生成会丢失（预期行为，UI 明示）。
- **崩溃 watcher**：worker 进入 `Crashed` 且非主动关闭 → 按 `1s << attempt` 退避（封顶 8s）自动 `revive_unlocked`，**每集最多 3 次**；同一 worker 存活超过 10 分钟视为稳定、预算重置；超限发 `pi:state{gaveUp:true}`，界面显示「worker 反复崩溃，已停止自动重启」，watcher 继续守着该 tab，等手动复活/关闭后重新订阅。休眠、切档、关闭属于 `deliberate`，不触发自动复活。
- **复活路径**：锁外 spawn → 握手 → 若 `get_state.sessionFile` 与目标不一致则 `switch_session` → `get_entries(since=last_cursor)`（失败降级全量）→ 锁内记账，发 `piggy:resync` 与 `pi:state{revived:true, attempt}`；任一步失败都收掉新进程树。
- **worker 退出通知**：`run_reader` 发 `pi:state:{tab}`，含 `state: crashed|stopped`、`exitCode`、`stderrTail`（最后一行）；前端落地挂起流式行、清空待答提问、把 stderrTail 翻成扩展错误提示（含工具名冲突的处理建议）。`pi_stderr_tail` 可读完整尾部（256 行环形缓冲）。
- **关闭语义**：pi 1.10.0 中 stdin EOF、SIGTERM、SIGHUP 都会触发**有序关闭**（dispose 并等待挂起工作收尾；已开始的关闭不被一次 EOF/信号打断，第二个信号立即退出）。Piggy 仍走显式 shutdown 控制时序：置 `Stopped` → `abort`（2s 宽限）→ 杀进程树（Windows `taskkill /PID <pid> /T /F`）→ `child.kill()` → `wait`；窗口销毁时 `lib.rs` 的 `on_window_event` 对所有 tab 调 `close_tab` 完成同一流程。

### 7.6 背压

- pi 要求客户端**持续读 stdout**：停止读取会写满管道并反压 pi。Rust reader 在独立 task 中按 64 KiB 块持续读取，单行多大都完整处理（JSONL 分帧器无行长上限），**不丢事件**；
- stdin 写侧有界（容量 64 的 mpsc + 单写者），满时写侧等待；
- 合帧器把 token 级 delta 合并到 ≤60Hz（16ms 窗口）再发给 webview，是主要削峰层；`pi:commit` 逐条直发。

## 8. Extension UI 子协议（弹窗路由）

两类方法（pi `rpc-extension-ui.md`）：**Dialog**（`select`/`confirm`/`input`/`editor`）阻塞等待 `extension_ui_response`，带 `timeout` 的由 pi 侧自动超时，GUI 不必自己计时；**Fire-and-forget**（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`）无需响应。

Rust 把 `extension_ui_request` 原样走 `pi:ui-req:{tab}`；前端 `features/dialogs/DialogRouter.tsx` 路由：

| method | 当前 UI / 处理 |
|---|---|
| `select` / `confirm` / `input` / `editor` | 四类 antd Modal：select 选项按钮（`pi-ask` 提问卡先被 `questions` store 截获）、confirm 确认、input 单行、editor 多行（带 `prefill`）；响应分别为 `value` 或 `confirmed:true`/`confirmed:false`，取消一律 `cancelled:true` |
| `notify` | 右栏「通知」视图（历史 + 未读点；打开视图即全部已读）；`notifyType` 映射 `info/warning/error`（另兼容 `success`） |
| `set_editor_text` | 带 `PIGGY:1:` 前缀的载荷被 Fleet 桥接截获为数据面（06 §4.2）；其余文本当前只记 debug 日志 |
| `setStatus` / `setWidget` / `setTitle` | 透传到前端后当前只记 debug 日志；`stores/ui` 预留 `statusSlots`/`widgets` 槽位，尚未接线 |

- Dialog 经 `stores/dialogs` 的全局串行队列一次只渲染一个 Modal；**响应写回**必须经 `ui_reply` → Rust 写入对应 worker 的 stdin（同一单写者）。当前 `DialogRouter` 用活动 tab 发 `ui_reply`，后台 tab 的弹窗存在回错 worker 的风险（15 §4.1）。`ui_reply` **只认活着的 worker**，不按需复活：回答已不存在的提问会报「会话已经不在了」，避免新进程静默忽略。协议还列出 RPC 模式下退化/不支持的 UI 方法（`custom()` 恒 `undefined`、`onTerminalInput()` no-op、`setTheme()` 失败等）；piggy-bridge 与捆绑插件（06 §4）必须遵守 `ctx.mode === "rpc"`、`ctx.hasUI === true`，只用上表能力。

## 9. 契约测试清单

实现：`apps/desktop/src-tauri/tests/contract.rs`（`pnpm test:contract`，对 PATH 上的真实 pi 跑；需已配置 provider）。当前基线 **pi 1.10.0，16/16 全绿**；16 条 = C1–C10 + C12–C15 + 2 条 E2E（`e2e_streaming_pipeline`：真实 prompt → 合帧 → `message_end` → `agent_settled`；`e2e_crash_recovery`：强杀 worker → Crashed → respawn + `switch_session` + 游标增量）。C2 在非 Windows 跳过；C11 未实现；C16 已随预热 worker 删除，不存在该用例。

| # | 验证项 | 结论 |
|---|---|---|
| C1 | `--session <path\|id>` 启动参数 | ✅ 生效：`get_state.sessionFile` 与传入 path 一致，无需 spawn 后 `switch_session` |
| C2 | Windows spawn 方式 | ⏸ 非 Windows 跳过 |
| C3 | response 是否回显请求 id | ✅ 字符串 id 原样回显；无 id 响应不进事件通道，Piggy 恒带 id |
| C4 | 同一会话文件双开 | pi 不互斥：第二进程 `switch_session` 成功且双方均可写；Piggy 只做自身 registry 互斥（§6.3） |
| C5 | `get_entries.since` 游标 | ✅ 跨客户端重启（文件重读）增量可见；**非**跨进程实时可见；非法 `since` 返回 `success:false` |
| C6 | `--no-session` 的 get_state | ✅ `sessionFile: null`，`sessionId` 仍存在（UUID） |
| C7 | >1MB 单事件管道 | ✅ 正常：`bash_execution_update` 分片流式，响应可带 `truncated:true` + `fullOutputPath` |
| C8 | `export_html` 默认路径 | ✅ 返回 cwd 相对的 `pi-session-<ts>_<id>.html` 文件名；Piggy 不传 `outputPath` |
| C9 | `prompt.images` | ✅ 受理成功（随后 abort，最小消耗） |
| C10 | idle 状态 abort | ✅ 立即 success（`data` 为空） |
| C11 | 就地分支导航 RPC 入口 | 未实现：协议没有就地切分支入口 |
| C12 | `-e piggy-bridge.js` + `/piggy:status` 数据面 | ✅ 载荷经 `extension_ui_request{method:set_editor_text, text:"PIGGY:1:{…}"}` 回传；`setWidget`/`notify` 同时到达；扩展命令不消耗 token。pi-subagents 在线时 `ok:true` + 舰队数据，未装时 `ok:false` + `error` 含「未安装」 |
| C13 | 无 pi-subagents 时 bridge 降级 | ✅ `PI_CODING_AGENT_DIR` 指向空目录 → `{kind:"status",ok:false,error:"pi-subagents 未安装"}`；同时证明 pi 在**无凭据的空配置**下仍能启动 RPC 并执行扩展命令 |
| C14 | A 层 lane 机制（DAG/settle/结果收集） | ✅ 两 lane DAG：a settle 后 b 才就绪 → `{upstream}` 注入 a 的真实输出 → b 回复 BRAVO-OK → run 转 Done；`get_messages` 的 `{"messages":[…]}` 形状也被锁住 |
| C15 | 建 tab 不持 registry 锁握手 | ✅ 建 tab 期间反复抢锁，最久一次等待断言 < 300ms |

契约测试顺带确认：RPC 模式在 `session_start` 处理器之前就订阅事件，扩展在 `session_start` 里 `appendEntry` 的条目也会送达，且 `new_session` 等命令内部不再二次 rebind；诊断走 stderr；一次工具回合的事件顺序为 `agent_start → (turn_start → message_start/end ×N → tool_execution_* → turn_end)×2 → agent_end → agent_settled`。

## 10. 错误处理矩阵

| 错误源 | 表现 | Piggy 行为 |
|---|---|---|
| 命令失败 / malformed JSON | `response.success:false` + `error`；或 pi 返回无 `id` 的 `command:"parse"` 响应 | `request_checked` 转 `Err`，IPC 透传给 UI，antd message 呈现；无 `id` 的 parse 响应因只按 `id` 路由而被忽略，出现即视为 bug |
| worker 崩溃 | 管道 EOF / 非零退出 | 置 `Crashed` → 发 `pi:state`（含 `exitCode`/`stderrTail`）→ 自动复活（≤3 次/集）；界面落地挂起流式行并展示 stderr 提示 |
| spawn 失败 | `PI_BINARY_MISSING` / `GUARD_SCRIPT_MISSING` / `SUBAGENT_*_MISSING` / `PERMISSION_FILE_WRITE_FAILED` 等 | 透传可操作错误；`PI_BINARY_MISSING` 先重走发现链重试一次；启动期无 pi 显示错误横幅 |
| 会话 cwd 不存在 | `SESSION_CWD_MISSING` | 拒绝建 tab，提示目录不存在（不静默回退主目录） |
| 事件解析失败 | 单行 JSON 非法 | 发 `pi:log:{tab}`（`kind:"parse_error"`，前 500 字符），不中断流；当前前端未订阅该通道，仅作诊断日志 |
| 打开/回答已失效的弹窗 | worker 已崩溃/休眠/关闭 | `ui_reply` 返回「这个提问所属的会话已经不在了」，不拉起新 worker；前端在 worker 崩溃/落定时清空待答卡片 |
| 版本/自定义 pi 不兼容 | 命令超时、spawn 失败或 pi 启动即退出 | 没有版本门禁（§2.1）；第一现场是 `pi:state.stderrTail` 与 `pi_stderr_tail`（会话内展示或开发者日志） |
