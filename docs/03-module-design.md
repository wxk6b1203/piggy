# 03 · 模块划分与接口约定

> 上游：[01-architecture.md](01-architecture.md)、[02-pi-rpc-integration.md](02-pi-rpc-integration.md) · 下游：[08-project-structure.md](08-project-structure.md)

模块划分原则：

1. **单向依赖**：`commands →（pi | sessions | config | fleet | plugin | provider | open_in_app）→ 无横向环`；协议类型是唯一共享底层；
2. **IPC 层薄**：Tauri command 只做参数校验与转发，不含业务逻辑；
3. **进程边界清晰**：pi worker 只由 `pi/process.rs` spawn/kill；一次性 pi 进程由 `sessions/title.rs`（标题 / 列模型）与 `plugin/cli.rs`（包管理）窄口创建；外部应用与终端分别由 `open_in_app/host.rs`、`pty.rs` 负责。其余 `Command` 子进程统一用 `process_ext::NoConsoleWindow` 抑制 Windows 控制台窗口（需要显示 UI 的启动器除外，见 §2.11）。

## 1. 模块总图

```mermaid
flowchart LR
    subgraph IPC["IPC 薄层（commands.rs + 各模块命令）"]
        C1[会话 / pi 命令]
        C2[会话文件命令]
        C3[配置 / 提供商 / 插件]
        C4[Fleet / PTY / 打开方式]
    end
    subgraph Core["核心（Rust）"]
        PI[pi/<br/>discovery · codec · process · client<br/>protocol · coalesce · permission · plugins · resources]
        SE[sessions/<br/>registry · list · transcript · title<br/>reqlog · stats_cache]
        CF[config/<br/>paths · pi_files · app · shell_env]
        FL[fleet.rs]
        EXT[plugin/ · provider/ · open_in_app/]
        EV[events.rs]
    end
    C1 & C4 --> PI
    C2 --> SE
    C3 --> CF & EXT
    C4 --> FL
    PI <--> SE
    FL --> PI
    PI --> EV
    FL --> EV
    SE --> EV
```

## 2. Rust 侧模块（`src-tauri/src/`）

### 2.1 `pi/discovery.rs` — pi 定位与版本锚点

```rust
pub enum PiSource { System, Bundled, Custom }          // 持久化在 config.json
pub struct PiBinary { path, version, source, via, from_env }
pub fn discover(source: PiSource, custom: Option<&Path>, builtin: Option<&Path>)
    -> Result<PiBinary, DiscoveryError>;
pub(crate) fn pick_source(...) -> Result<(PathBuf, PiSource, String), DiscoveryError>;
```

- **来源与优先级**：`PI_BIN` 环境变量永远最高（生效时界面提示设置被覆盖）；否则按 `pi_source`：
  `system`（默认）→ `PATH` → 常见安装位置 → **回退捆绑**；`bundled`（full SKU 的 `resources/pi`）；
  `custom`（设置里的绝对路径）。`bundled` / `custom` 不静默回退到别的二进制；`system` 在系统没装时
  回退捆绑并如实把 `source` 报成 `bundled`。
- **Windows 候选**：按 `PATHEXT` 生成 `pi.<ext>` 候选，无扩展名的 `pi` 排最后且必须是 PE（`MZ` 头）才接受，
  避免把 npm/pnpm 给 Git Bash 的 POSIX 垫片交给 `CreateProcess`（`exec_names` / `first_pi_in`）。
- **常见安装位置**：Windows `%LOCALAPPDATA%\pnpm`、`%APPDATA%\npm`、`~/.local/bin`、`~/scoop/shims`；
  Unix `~/.local/bin`、`~/Library/pnpm/bin`、`~/.cargo/bin`、`/usr/local/bin`、`/opt/homebrew/bin`。
- **Windows `.cmd`/`.bat` 垫片**：`direct_command` 读出垫片里的「解释器 + 入口脚本」直接交给 `CreateProcess`，
  参数不再经 cmd 转义（多行 prompt 否则必然 `batch file arguments are invalid`）；解析不出来回退垫片本身。
  `worker_command` 把它用于 worker 与一次性 pi（标题 / 列模型）。
- **启动补齐 `PATH`（`config/shell_env.rs`）**：macOS 从 Finder/Dock 启动的 `.app` 只拿到 launchd 的极简
  `PATH`，`pi` 的 `#!/bin/sh` + `exec node` 垫片会报 `node: not found`。`lib.rs::run` 的第一件事是
  `$SHELL -ilc '<哨兵>; env'`，把登录 shell 的 `PATH` 并回进程环境（之后 pi worker、git、插件 CLI、pty 全继承）。
  护栏：必须 `-i`（`.zshrc` 只在交互 shell 生效）、只认哨兵之后的 `KEY=VALUE`、5s 超时、stdin=null、
  只改 `PATH`、启动日志必打一行；Windows 跳过。`PIGGY_NO_SHELL_ENV=1` 关闭，`PIGGY_SHELL` 换 shell。
  `tests` 里的 `login_shell_path_makes_a_node_shim_runnable` 造真垫片验证补齐前/后。
- **版本锚点**：pi 锚定 **1.10.0**。启动只读 `pi --version` 展示，不做硬性版本门禁；版本一致性由
  `node apps/desktop/scripts/check-pi-pin.mjs [--installed]` 对账六处（full SKU 下载版本、CI 契约作业、
  `catalog_generated.rs`、`builtins_generated.rs`、piggy-bridge 的 devDependency、`THIRD_PARTY_NOTICES.md`）。
  升级时另须 `gen-provider-catalog.mjs --check`、`gen-plugin-builtins.mjs --check`、bridge 类型检查、
  真机契约 C1–C15 与 `pi-plugin-probe` / `guard-combo-probe`。
- **随包资源**：`resources/piggy-guard.js`、`resources/piggy-bridge.js`（生成物）、
  `resources/piggy-subagent-policy.md`、`resources/pi-LICENSE.txt`、`resources/pi-plugins`（**目录条目**，
  必须覆盖插件子目录）在两份 conf 里登记；full SKU（`tauri.full.conf.json`）额外登记 `resources/pi/**/*`。
  `pi/resources.rs` 按「`resource_dir/resources/…` → `resource_dir/…` → 源码树」定位脚本与插件目录，
  `bundle:check`（`scripts/check-bundle-resources.mjs`）逐文件核对打包产物里的插件与入口。
- **设置页切来源**：`plan_source_change` 拦截自相矛盾组合（如 `custom` 未填路径）；`perf_config_save` 先按新来源跑一次 `discover` 验证，通过才落盘并刷新 registry 缓存。worker spawn 遇 `PI_BINARY_MISSING`（pi 升级/移动窗口）会重新发现并重试一次。
- 守卫 / 桥接 / 策略 / 插件脚本的定位与缺失语义统一收在 `pi/resources.rs`（缺失由调用方决定 fail-closed 还是降级）。
- 测试：`pick_source` 的来源矩阵（`system_wins_over_bundled_when_both_exist`、`system_falls_back_to_bundled_when_absent`、
  `bundled_does_not_silently_fall_back_to_system`、`custom_never_falls_back`）、`exec_names_*`、
  `windows_prefers_the_cmd_shim_*`、`windows_ignores_a_lone_posix_shim`、`windows_well_known_dirs_*`、
  `shim_*`、`direct_command_*`。

### 2.2 `pi/codec.rs` — JSONL 分帧器

```rust
pub struct JsonlDecoder { buf: Vec<u8> }
impl JsonlDecoder {
    pub fn feed(&mut self, chunk: &[u8], out: &mut Vec<String>);  // 字节扫描 b'\n'，剥尾部 \r
    pub fn finish(&mut self, out: &mut Vec<String>);              // EOF 冲刷半行
}
```

- 独立纯函数模块（无 IO）；按字节扫描 `\n` 对 UTF-8 安全（续字节不可能等于 `0x0A`），跨 chunk 拼回半行与多字节字符，`\r\n`、空行跳过、>1MB 长行、EOF 无换行均覆盖（`basic_lines`、`half_line_across_chunks`、`multibyte_char_split_across_chunks`、`one_mb_single_line`、`eof_without_trailing_newline`、`empty_lines_skipped`）。
- 非法 JSON 行由 `process.rs::handle_line` 跳过并上报 `pi:log:{tab}`（`parse_error`），不中断读取。

### 2.3 `pi/process.rs` — 进程监督器与启动参数

```rust
pub struct SpawnArgs {
    pub cwd: PathBuf, pub pi_bin: PathBuf, pub session: SessionTarget, pub name: Option<String>,
    pub permission: PermissionMode, pub permission_file: Option<PathBuf>,
    pub guard_script: Option<PathBuf>, pub bridge_script: Option<PathBuf>,
    pub envs: Vec<(String, String)>, pub subagent_policy: Option<PathBuf>,
    pub bundled_extensions: Vec<PathBuf>,
}
pub async fn spawn_worker(tab_id: &str, args: SpawnArgs, sink: Arc<dyn EventSink>) -> Result<Worker, String>;
pub fn cli_args(args: &SpawnArgs) -> Result<Vec<OsString>, String>;   // 纯函数，单测覆盖
```

- **argv 组成**（`cli_args`）：`--mode rpc`；`--session <p>` 或 `--no-session`；`--name <n>`；
  **任何档位都不传 `--tools`**。守卫扩展在所有档位注入（限制档缺失 → `GUARD_SCRIPT_MISSING` 拒绝启动；
  Full 缺失只警告，该进程内的运行期收窄不可用）；桥接扩展有则注入；捆绑插件按 `--extension <目录>` 注入
  （目录经 `plain_path` 去 Windows `\\?\` 前缀，缺失/未启用不注入）；限制档显式 `--no-mcp`
  （不拉起本地 MCP 进程/网络出口）；委派开启时 `--append-system-prompt <策略文件>`（缺失 → `SUBAGENT_POLICY_MISSING`；
  限制档且 bridge 缺失 → `SUBAGENT_BRIDGE_MISSING`）。
- **权限档位**（`pi/permission.rs`）：`read-only`（仅可查看）/ `workspace`（工作区内修改，默认）/ `full`（完全权限）。
  工具白名单只作为限制档基础集合；运行期实际工具集由 `active_tools_for(mode, plugin_dirs, delegation_tools)` 计算
  = 基础集合 ∪ 插件清单申报的工具（`allowlist:false` 的覆盖型插件除外）∪ 委派工具 `subagent,subagents_enable`，
  Full 为 `None`（不限制）。`spawn` 时按档位写运行期档位文件 `~/.piggy/permission/<tab>.json`
  （`{mode, all, activeTools}`，原子写），守卫每轮 `before_agent_start` 调 `pi.setActiveTools()` 收窄并在
  `tool_call` 兜底拦截；文件缺失时退回 `PIGGY_PERMISSION_TOOLS`，再缺则 fail-closed。
- **环境变量**（`spawn_envs`）：`PIGGY_HOST=piggy`、`PIGGY_PERMISSION_MODE`、`PIGGY_PERMISSION_FILE`、
  `PIGGY_PERMISSION_TOOLS`（限制档兜底名单）、`PIGGY_GUARD_SCRIPT`（限制档）、`PIGGY_SUBAGENT_DELEGATION=1`、
  `PIGGY_SUBAGENT_ALLOWED_TOOLS`（子代理 capability ceiling，不含委派工具本身）；宿主另传
  `PIGGY_GUARD_ROOTS=<cwd>`（写侧白名单根，Full 也传，供运行期切回）与 `NO_COLOR=1`。
- **进程监督**：`spawn_worker` 校验 cwd/二进制存在 → `worker_command`（Windows 剥垫片）→ stdout reader（`JsonlDecoder` + `FrameCoalescer`，每 16ms 冲刷一帧）→ stderr 环形缓冲（尾部 256 行）→ stdin 单写者任务。状态机 `Spawning → Ready ⇄ Busy → Crashed | Stopped`；`agent_settled` 回 Ready，`agent_start` 进 Busy。reader 退出时**先**置终态（已 `Stopped` 否则 `Crashed`）、再收 pending、最后 `wait()` 收尸，并 emit `pi:state:{tab}`（含 `exitCode`、`stderrTail` 末行）。
- **主动终止**（`pi/client.rs::shutdown`）：置 `Stopped` → 试 `abort`（2s 宽限）→ `kill_process_tree`（Windows `taskkill /PID <pid> /T /F` 连根杀，避免 `cmd.exe` 垫片下的孤儿 node）→ `kill` + `wait` 收尸。spawn 之后的失败由 registry 的 `bind_or_kill` 收树（§2.7）。
- 测试：`no_permission_mode_passes_a_tools_flag`、`active_tools_matrix_covers_plugins_and_delegation`、
  `plugin_tools_are_merged_into_the_runtime_tool_set`、`full_mode_injects_the_guard_when_present`、
  `restricted_modes_without_the_guard_refuse_to_start`、`bridge_is_injected_in_every_permission_mode`、
  `bundled_plugin_dirs_are_injected_and_missing_ones_are_skipped`、`override_type_plugin_does_not_widen_a_restricted_allowlist`、
  `restricted_modes_disable_mcp_explicitly`、`delegation_*`、`worker_command_prefers_the_real_node_over_the_cmd_shim`。

### 2.4 `pi/client.rs` — 命令客户端

- 一条 JSONL 请求一条响应：`next_id` 自增、`pending: HashMap<u64, oneshot::Sender<Value>>`、stdin 单写者。
- 超时预算：默认 30s、冷启动首条命令 40s（`COLD_START_TIMEOUT`）、长读 120s（`get_entries`/`get_messages`/`get_tree`）、`bash` 兜底 600s、`compact` 兜底 300s。`wait_for_response` 同时等三件事：应答、worker 终止（`Crashed`/`Stopped` 立即结束等待）、时长预算；超时与终态错误都写明命令名与实际等待时间。
- 类型化方法：`prompt` / `steer` / `follow_up` / `abort` / `clear_queue` / `get_state` / `get_messages` / `get_entries` / `new_session` / `switch_session` / `set_model` / `get_available_models` / `get_session_stats` / `set_session_name` / `bash` / `export_html` / `get_tree` / `fork` / `clone_session` / `get_fork_messages` / `set_thinking_level` / `get_available_thinking_levels` / `cycle_thinking_level` / `get_commands` / `compact` / `abort_bash` / `ui_response` / `raw_request`（完整映射见 02 §3.2）。
- 测试：`kill_process_tree_takes_the_grandchildren_too`（Windows）、等待期终态/超时语义（`client.rs` 单测）。

### 2.5 `pi/protocol.rs` — 协议类型与事件分类

- 事件按 `type` 字符串由手写 `classify` 分派（`Ame`、`PiEvent::*`、`DELTA_KINDS`）；未知事件降级为 `PiEvent::Other { kind }`，**原始 JSON 不丢**；未消费字段保留原始 `Value` 透传（02 §5.1）。
- 命令方向由 `client.rs` 的 typed 方法组 `json!` 载荷，不维护 Rust 命令枚举；跨语言形状以 `packages/pi-protocol` 的 zod schema（全部 `passthrough`）为准。
- 对拍：`packages/pi-protocol/fixtures/*.json` 同一组数据由 Rust `tests/fixtures_parse.rs` 与 TS `src/__tests__/fixtures.test.ts` 双向解析；IPC 返回形状由 `tests/ipc_contract.rs` 锁。

### 2.6 `pi/coalesce.rs` — 合帧器与事件信封（详见 05 §3.2）

```rust
pub struct FrameCoalescer {
    tab: String, sink: Arc<dyn EventSink>, seq: u64,
    text: Vec<(i64, String)>, thinking: Vec<(i64, String)>, tool_args: Vec<(i64, String)>,
    signals: Vec<Value>, usage: Option<Value>,
}
```

- 规则：`text_delta` / `thinking_delta` / `toolcall_delta` 按 `contentIndex` 累积进帧；`usage` 直接换最新值；块边界信号（`*_start` / `*_end`）入帧后立即冲刷；16ms 到期由 reader 的 tick 冲刷；空帧不发、不占序号；进程退出前 `finish` 冲刷半行与末帧。
- **信封**：`stamp(v)` 给每条 `pi:frame` / `pi:commit` 盖 `seq`（该 tab 单调递增，帧与提交共用计数器，从 1 起）与 `t`（墙钟毫秒）。前端据此重建时序（首字延迟、每步耗时、轨迹时间线），不靠到达时刻。mock 后端在 `emit()` 同一处补信封。
- 测试：`merges_deltas_into_one_frame`、`envelope_seq_is_monotonic_across_frames_and_commits`、`empty_flush_is_noop`、`signal_causes_pending_deltas_to_flush`。

### 2.7 `sessions/registry.rs` — 标签页注册表

```rust
pub struct Tab {
    pub tab_id: String, pub cwd: PathBuf,
    pub session_file: Option<String>, pub session_id: Option<String>,
    pub session_name: Option<String>, pub last_cursor: Option<String>,
    pub worker: Option<Worker>, pub restarts: u32, pub deliberate: bool,
    pub permission: PermissionMode, pub spawn_permission: PermissionMode,
    pub last_activity: Instant, pub worker_since: Option<Instant>,
}
#[derive(Serialize)]  // 线格式为 snake_case
pub struct TabSnapshot { tab_id, cwd, session_id, session_file, session_name, worker_state, permission, state }
```

- 职责：tab ↔ worker ↔ 会话文件三方绑定；**一个 tab 一个 worker**，事件通道名在 spawn 时定死（不重绑 tab）；会话文件（规范化路径）互斥（`open_files`），重复打开同一文件直接拒绝并收掉新 worker。
- **三段式**：`create_tab_unlocked`（锁内检查 `max_workers` + spawn → 锁外握手 40s → 锁内互斥与记账）；`revive_unlocked` 同构（claim → spawn/握手/`switch_session`/`get_entries` → commit）。`max_workers` 来自 `PerfConfig`（默认 8，超限报 `MAX_WORKERS`）。
- **空闲回收 / 休眠**：`lib.rs` 唯一 60s tick 调 `reap_idle(idle_timeout_min)`（默认 10 分钟，0 = 永不）；`tab_sleep` / `tab_sleep_idlest` 主动摘 worker，保留 tab、会话指针与游标，`deliberate=true` 阻止 watcher 复活；`last_activity` 由 `ready_worker` 触碰。
- **崩溃 watcher**（`spawn_tab_watcher`）：随 tab 存活而不随 worker；通道关闭就重订**当前** worker，休眠中（无 worker）以 250ms 轮询等待，tab 关闭才退场。非 `deliberate` 的 `Crashed` 经退避（`1s << attempt`，封顶 8s）调 `revive_unlocked`；退避睡醒后重新判 `deliberate`。
- **复活预算**：`claim_revive` 按「集」计数，连续 >3 次报「重启次数超限」并 `gaveUp`（watcher 不预检、不退出，等手动复活/换通道重订）；上一个 worker 存活 ≥10 分钟（`STABLE_WORKER`）后的崩溃算新事件，预算重置一次（`worker_since` 消费制）；`reviving` 占位防止并发复活出两个 pi；`commit_revive` 显式接收刚 spawn 的 worker 并装入 tab，失败/关 tab 时收掉新 worker；复活成功 emit `piggy:resync`（经 `pi:commit:{tab}`）+ `pi:state`。
- **运行期切档**（`set_permission_unlocked` → `plan_set_permission`）：流式中（`Busy`）拒绝；其余就地生效——原子重写档位文件并 emit `pi:state:{tab}`（含 `permission`、`runtimeSwitch:true`），返回 `{tabId, permission, workerState, sessionFile, tools, pathGuard, restarted:false}`。唯一重启条件 `needs_restart`：目标 Full、当前 worker 由限制档 spawn（带过 `--no-mcp`）、且本机/本项目有 MCP 配置（`mcp_configured`）；此时换档不占崩溃预算，走 `revive_unlocked` 并在返回里 `restarted:true`。
- `pi_set_permission_mode` 切某 tab 后同时把该档写为新标签页默认（`config.json` 的 `permission_mode`）；`pi_set_default_permission` 只改默认值、不动已运行 worker。`permission_modes` 返回三档能力矩阵（`{id, label, tools, unrestricted, pathGuard}`）供选择器渲染。
- **游标**：打开/复活不在关键路径上拉全量 entries；`spawn_cursor_init` 后台取 `leafId`，`fill_cursor_if_empty` 只在空时写入（迟到的叶子不覆盖更新值）。
- **会话名**：`session_name_of` 优先 `tab.session_name`（建 tab 临时名 / 改名写回），否则 `get_state.sessionName`（pi 从会话文件读到的最新 `session_info`）；空白名视为缺省。
- 事件：`tabs:changed`、`pi:state:{tabId}`。
- 测试：`restart_is_only_needed_when_widening_from_an_mcp_less_worker`、`runtime_switch_updates_the_tab_without_taking_the_worker`、`revive_claim_gives_up_after_three_attempts`、`revive_budget_resets_once_after_a_stable_worker`、`young_worker_does_not_reset_the_budget`、`commit_revive_installs_the_new_worker_not_the_old_one`、`commit_revive_refuses_a_closed_tab`、`revive_reaps_the_worker_on_every_post_spawn_failure`、`background_cursor_fills_only_when_empty`、`a_second_revive_claim_is_told_to_wait_instead_of_spawning_a_twin`。

### 2.8 `sessions/list.rs` — 会话列表

- 扫描生效会话根：默认布局 `<root>/--<cwd 编码>--/<文件>.jsonl`；自定义 `sessionDir` 平铺在根下（pi 把自定义值当叶子目录，见 `sessions_root_spec`）。两种布局都只认 `.jsonl`。
- `SessionMeta`（线格式 snake_case）：`path / file_name / session_id / cwd / name / first_message / mtime_ms / created_ms / size / cwd_missing`。列表按 `created_ms` 降序（不用会随写入变化的 mtime）；`created_ms` 来源 = 会话头 `timestamp` → 文件名时间戳 → mtime。
- 解析**顺序扫全文件**，只对带 marker 的行做 JSON 解析：会话头、首条用户消息、**最后一条** `session_info.name`（改名后还会继续追加对话，最新名字可能在文件中间）。无会话头/坏文件跳过；每条解析结果按 `(len, mtime_ms)` 进程内缓存，只有正在写的文件被重扫。
- 新会话预落盘 `precreate_session_file`：按生效根与布局（`precreate_dir`）以 `--session <空文件>` 打开 pi，促使 pi 立即写 header（绕过懒落盘）；O_EXCL 创建，文件名 `<ISO 时间戳>_<uuid>.jsonl`；失败时 `tab_create` 回退懒落盘。
- 删除走系统回收站（`trash_session`）；`session_list` 只读扫描，不起 pi 进程。
- watcher：`spawn_sessions_watcher` 递归监听「agent 目录 + 生效会话根（在 agent 目录外时）」，notify 事件按 300ms 合并后 emit `sessions:changed`；`settings_write` 改 `sessionDir` 后重启 watcher。
- 测试：`tail_session_info_wins_as_name`、`session_info_buried_in_the_middle_still_wins`、`scan_dir_sees_a_rename_appended_after_a_cached_scan`、`scan_sorts_by_created_not_mtime`、`precreate_follows_pi_dir_and_file_naming`、`precreate_is_flat_for_custom_session_dir`、`scan_accepts_flat_custom_session_dir`。

### 2.9 会话树（已移除）— `get_tree` 透传保留

会话树视图已移除（只读树没有可用动作，RPC 也没有就地切分支入口，见 02 §9 C11）；`pi_get_tree` 只是 `get_tree` RPC 的透传（`pi/client.rs::get_tree`，120s 超时），与 `pi_fork` / `pi_clone` / `pi_get_fork_messages` 一样注册在 IPC 层，但**前端没有入口**（`mockBackend` 只有 `pi_get_tree` / `pi_get_fork_messages` 的 handler）。轨迹视图的历史考古数据走 `get_entries`（§3.0f）。

### 2.10 `config/` — pi 配置、Piggy 自有配置与启动环境

| 子模块 | 文件 | 提供能力 |
|---|---|---|
| `paths.rs` | —（只算路径） | 主目录 / agent 目录唯一口径（§2.18）：`home_dir` / `agent_dir` / `expand_home` / `is_under` / `sensitive_under` / `same_path` |
| `pi_files.rs` | `~/.pi/agent/auth.json` · `models.json` · `settings.json` | 读写三份 pi 配置与会话根解析；`auth_list` 掩码返回凭据（`key`/`access`，仅前 6 后 4），`auth_set_key` 写 `{type:"api_key", key}`；`models_read` 由命令层脱敏内联密钥、`models_write` 还原；`settings_write` 保护 `sessionDir`（见 §2.18）；`sessions_root_spec` / `session_dir_effective` |
| `app.rs` | `~/.piggy/layout.json` · `config.json` · `permission/<tab>.json` · `traces/` | 工作区布局；`PerfConfig`（`max_workers`、`idle_timeout_min`、`permission_mode`、`pi_source`、`pi_path`、`subagent_delegation`、`title_max_chars`、`title_source`、`title_model`、`title_thinking`、`auto_title`、`transcript_rail`、`transcript_detail`、`bundled_plugins`）；权限档位文件与 trace 目录；**绝不存密钥** |
| `shell_env.rs` | —（只改 `PATH`） | 启动时从登录 shell 补 `PATH`，见 §2.1 |

- **原子写**：`write_json_atomic` 用同目录 tmp + rename，写前备份 `.bak`；JSON 解析失败不当成空对象覆盖（`read_json` 报文件与解析错）；`PerfConfig` 忽略未知字段、由 `clamp()` 夹取上限（`max_workers` 1–64、`idle_timeout_min` ≤24h、标题字数 1–205、`title_model` 必须是 `provider/model`、非法 `title_thinking` 丢弃）。
- **OAuth 登录**走 pi 自己的 `/login` 流程：GUI 的 `/login` 内建命令打开设置页；需要交互式登录时用底部面板终端（`pty_*`，见 §3.8）运行 pi 的 `/login`。Piggy 只读写 pi 的三份配置（另只读 `trust.json` 判断项目信任，见 §2.15），不做凭据刷新。
- 会话根优先级（`pi_files::effective_sessions_root`）：`PI_CODING_AGENT_SESSION_DIR` → `settings.json` 的 `sessionDir` → 默认 `<agent>/sessions`；只认展开后为绝对路径的值，相对值回退默认；`session_dir_effective` 返回 `{dir, isCustom, raw, source}`（`source` = `default|settings|env`）。
- 测试：`pi_files` 的 `api_key_credential_exposes_the_key_field`、`sessions_root_*`、`effective_sessions_root` 分支；`app.rs` 的 `an_unknown_legacy_field_does_not_break_the_whole_config`、`clamp` 用例；`tests/ipc_contract.rs` 的 provider / plugin / title 形状。

### 2.11 `open_in_app/` — 「打开方式」（外部应用）

两个档共享宿主半边：会话头部打开**工作区目录**（移植 DSH `dsh-host-open-in-app`）与预览头部打开**这个文件**（移植 DSH `native-command/path-opener.ts` + `file-applications.ts`）。七个文件：

| 文件 | 职责 |
|---|---|
| `catalog.rs` | **编译期白名单（34 条）**：文件管理器 → 编辑器/IDE → Git GUI → 终端；每条按平台声明解析链与图标路径；`ids_are_unique_and_ordered` 等结构性测试锁顺序 |
| `spec.rs` | `LaunchSpec` / `Resolved` / `LaunchOutcome` 等启动规格与结果类型 |
| `resolver.rs` | 定位链 → 本机**验过的**启动器（`app` / `xcode` / `cli` / `file` / `app-paths` / `install-record` / `scan` / `github-desktop` / `desktop` / `fixed`），含 `reg.exe` 输出与 `.desktop` 解析 |
| `icons.rs` | 图标提取：macOS `plutil` + `sips` 出 128px PNG；Linux hicolor/pixmaps；Windows 生成 PowerShell 脚本调 `ExtractAssociatedIcon` 存 32px PNG（`-File` + 位置参数）。硬约束：脚本**纯 ASCII**（PS 5.1 按 ANSI 读无 BOM `.ps1`）、产物**走文件不走 stdout**（`run_script`）；按 exe 路径进程内缓存（含 `None`）；后台预热（Windows 每个应用约 250–350ms，超时 40s） |
| `paths.rs` | 文件级 OS 关联：查处理器 + 默认项 + 32px 图标；`open`/`reveal`/指定应用三动作。macOS `osascript -l JavaScript` + AppKit `NSWorkspace`；Linux `gio info` + `gio mime` + desktop entry；Windows 只做 open/reveal |
| `host.rs` | 宿主事实（platform/home/app_roots/env/ssh）+ `Host` trait（可注入）+ 有超时的宿主命令 + 写临时 `.ps1` 的 `run_script` + 脱离父进程组、**洗掉凭据环境**的启动器（`scrubbed_env`）+ `shell_launcher(is_url)` 判据 |
| `mod.rs` | 七个 Tauri 命令与进程内缓存 / 校验 / 预热 |

命令（7 个）：`open_in_app_list` / `open_in_app_icon` / `open_in_app_open`（目录）；
`open_path_available` / `open_path_applications` / `open_path_open`（文件，`action = open | reveal`）；
`open_external_url`（URL，scheme 白名单 `http/https/mailto`，`validate_external_url` 拒绝空/无 scheme/控制字符/裸 `"` 与 `^`）。

四条不变量（都有测试）：

1. **只报验过的启动器**——光有安装记录/注册表项不算，必须落到磁盘上真实存在的文件；
2. **一台机器只解析一次**（进程内缓存），只有「启动时发现可执行文件没了」才重解析那一条；
3. **`open_in_app_open` 只认已解析的启动器 + 已存在的绝对目录**；
4. **`open_path_open` 只认已存在的绝对路径**，带 `application` 时先查系统注册列表再启动（前端传什么字符串都进不了执行面）。

平台判据（`host::shell_launcher(is_url)`，纯函数、可跨平台断言）：

| 平台 | 目录 | URL |
|---|---|---|
| macOS | `open` | `open` |
| Linux | `xdg-open` | `xdg-open` |
| Windows | `explorer.exe <dir>`（成功退出码也是 1，只看起没起来） | `ShellExecuteW("open", <url>)`（不经任何 shell） |

- **为什么 URL 必须走 `ShellExecuteW`**：`explorer.exe` 的位置参数不认 URL（静默什么都不做）；`cmd /c start "" <url>` 会把 URL 里的 `&` 当命令分隔符（URL 来自模型输出，可注入任意命令）。`validate_external_url` 的字符检查只是「畸形 URL 不打开」，不是注入防线。
- **为什么不用 `tauri-plugin-opener`**：其权限面是「任意路径/任意 URL」，而这里只需要「用白名单应用打开已存在目录/文件」；自建窄命令权限面更小（08 §6）。
- 前端载体 `lib/openInApp.ts`：可用列表每页只读一次（失败当空表 → 不渲染按钮）；上次选择存 `localStorage` 的 `piggy.open-in-app.choice`（跨会话、跨重启记住，并用 `windowEvents` 同步各会话头部）；图标按需拉取并进程内缓存；打开失败经 `OpenTargetButton` 统一 toast 报原因。
- 测试：`shell_launcher_dispatches_by_platform_and_purpose`、`windows_url_open_uses_shell_execute`、`windows_shell_open_launches_explorer_for_a_directory`、`shell_open_still_uses_open_or_xdg_open_off_windows`、`scrub_keeps_runtime_vars_and_drops_credentials`、`watch_window_counts_a_still_running_child_as_launched`、`early_nonzero_exit_is_a_failure`、`early_zero_exit_is_a_success`、`missing_executable_is_classified_as_missing`、`real_macos_bundle_icon_is_a_128px_png`、`extract_executable_icon` 脚本 ASCII 约束。

### 2.12 `provider/` — 提供商与模型配置（配置页的宿主半边）

配置页「模型」一节的后端（前端见 04 §2.2）。**不新增配置存储**：读写的都是 `~/.pi/agent/auth.json` / `models.json`（+ 只读 `models-store.json`），写进 pi 的文件，终端里的 `pi` 立刻能用。

| 文件 | 职责 |
|---|---|
| `catalog_generated.rs` | **生成物**：pi **1.10.0** 的提供商目录（**44 条**：id / 展示名 / 默认 baseUrl / 默认协议 / 协议全集 / 密钥环境变量；含 `google-ai-ultra`、`qwen-token-plan-individual-cn` 等）。由 `apps/desktop/scripts/gen-provider-catalog.mjs` 从 pi 源码生成（`types.ts` 的 `KnownProvider`、`providers/all.ts` 顺序、`providers/*.ts` 的 `createProvider`、`env-api-keys.ts` 的 envMap——值可为字符串或字符串数组），`--check` 可复核 |
| `catalog.rs` | 目录查询 + 列举端点规则（Anthropic 系 `{root}/v1/models?limit=1000`，其余 `{base}/models`）+ 结构性测试 |
| `overview.rs` | **总览合成**：`内置目录 ∪ auth.json ∪ models.json ∪ 环境变量` → 一行一个提供商，每个值带来源。密钥来源顺序 = pi 的解析顺序（凭据 > models.json 的 apiKey > 环境变量）；`keySource` 字段供界面显示，`hasInlineKey` 提示「models.json 里的密钥当前不生效」 |
| `edit.rs` | 写 `models.json` 的 `providers.<id>`：只动界面拥有的字段（name/baseUrl/api/apiKey/models），**未知字段原样保留**；模型行按 id 字段级合并；空串 = 删键（pi schema 对这些键有 `minLength: 1`） |
| `discover.rs` | 「获取可用模型 / 检测」：**本地目录优先**（`models-store.json`，不联网），否则真发一次 HTTP 问端点（`reqwest`，15s 超时，4MB 响应上限，`data[]` / `models{}` 两种形状，单行坏数据跳过，`models` 也认数组）；Azure/Codex 等非标准鉴权不猜，报「不支持列举」 |
| `mod.rs` | 六个 Tauri 命令：`provider_overview` / `provider_save` / `provider_set_key` / `provider_remove_key` / `provider_remove` / `provider_discover` |

设计要点：

1. **目录编译期固化**：pi 的 RPC 没有「列出所有提供商」（`getAvailableSnapshot()` 只返回已配置可用模型），配置页要展示「还没配置的那些」，目录必须自带且来自 pi 源码。
2. **密钥来源必须可见**：同一提供商可同时存在三处密钥，只有一处生效；`keySource` 回答「哪把在赢」。
3. **TLS crypto provider 自己装**：`reqwest` 用 rustls no-provider 变体，不先 `install_default()` 会让 `Client::builder().build()` 直接 panic；`discover.rs::ensure_crypto_provider` 按 tauri 做法装一次。
4. **改 baseUrl 是密钥外发语义**：`provider_discover` 只把已存密钥发往已配置地址（`stored_key_allowed` 归一化比较），否则匿名探测；webview 若先改配置再探测，`provider_save` / `models_write` 在「新地址非空、与旧地址不同、该 provider 有已存密钥」时弹原生确认（`ui_confirm`）。`models_read` 把内联 `apiKey` 脱敏成 `__PIGGY_REDACTED__`、`models_write` 原样还原，raw 编辑器看不到明文也不会误删。
- 测试：`key_resolution_follows_pi_precedence`、`stored_key_only_goes_to_the_configured_base`；`commands.rs` 的 `models_redaction_round_trips_inline_keys`、`models_base_changes_only_when_a_stored_key_is_redirected`；`edit` 的 `preserves_unknown_fields` / `writes_are_atomic_with_backup`、`discover` 的端点/解析/错误用例、`tests/ipc_contract.rs` 的 provider 行形状。

### 2.13 子代理双层：`fleet/`（A 层）与 `piggy-bridge`（B 层）

「子代理」有两个真实所指，数据源与控制通道不同，共用 Fleet 面板；详设见 06 §3–§6。

| 层 | 监督者 | 机制 |
|---|---|---|
| **A. 宿主 Fleet**（`fleet.rs` + `commands.rs::fleet_*`） | Piggy | 纯 RPC 编排多个 pi worker |
| **B. pi-subagents 桥接**（`packages/piggy-bridge`） | pi 进程内扩展 | `piggy-bridge` 接 pi-subagents 的 in-process event-bus RPC v1 |

**A 层（`fleet.rs`）**：

- 模板纯数据：`scout-review-build`（scout → review + build，build 可起 worktree）、`parallel-review`、`research`、`custom`；lane 定义 `{key, role, prompt, depends_on[], worktree}`，`{task}` / `{upstream}` 运行时注入；`build_run` 环检测 + 未知依赖 fail-fast。
- 状态机：`RunStatus = Running | Done | Aborted`；`LaneStatus = Pending | Running | Settled | Failed`；`ready_lanes` 纯函数 DAG 调度；`lane_step` / `should_keep_waiting`（容量排队）/ `last_assistant_text` 结果收集。
- lane 就是 registry 里的 worker/tab（标签 `fleet:<run 前 8 位>/<lane>`、`--no-session` 不污染项目会话列表），复用 worker 生命周期与 `max_workers` 资源约束；额度不足时 500ms 轮询、最多等 30 分钟；`worktree:true` 的 lane 由 `create_worktree` 建 git worktree（名字净化防逃逸、存在即复用，失败回退主 cwd）；启动时用当前默认权限档位。
- 命令：`fleet_templates` / `fleet_list` / `fleet_start(templateId, task, cwd)` / `fleet_abort(runId)` / `fleet_steer(runId, laneKey, message)` / `fleet_open_lane`（把 lane 提升为标签页）；状态经 `fleet:changed` 全量快照推送。
- 测试：`fleet` 模块单测（环检测、DAG、`render_prompt`、worktree 选择、`last_assistant_text` 等）+ 契约 C14（真 pi 两 lane DAG）。

**B 层（`packages/piggy-bridge`）**：

- workspace 包（TS，pi 扩展规范），产物 `resources/piggy-bridge.js`（`pnpm build:bridge`，测试守卫新鲜度）；所有权限档位都经 `--extension` 注入（缺 bridge 只降级 Fleet 数据面，限制档开启委派时除外——`SUBAGENT_BRIDGE_MISSING`）。
- 通道：GUI → bridge 用 `prompt` 发 `/piggy:<verb>`（扩展命令流式中立即执行、不耗 token）；bridge → GUI 用 `setEditorText("PIGGY:1:"+json)` 数据面、`setWidget('piggy-fleet', lines)` 状态行、`notify` 人读摘要、`subagent:async-complete` 主动推快照；能力协商监听 `subagents:rpc:v1:ready`，请求/回执走 `subagents:rpc:v1:request` 与 `subagents:rpc:v1:reply:<id>`（先订阅再发）。`setWidget` 目前只由 bridge 发出，前端尚未接线（§2.14）。
- 动词：`/piggy:status`、`spawn`（固定 `async:true`）、`steer`、`interrupt`、`stop`、`resume`、`cost`（按 `ping.capabilities.cost` 门控）、`fleet-refresh`；未装 pi-subagents 时明确回 `{ok:false,error}`，不静默。
- 委派开关（`PerfConfig.subagent_delegation`，默认关）：开启时所有档位注入 `--append-system-prompt resources/piggy-subagent-policy.md`（授权 + 边界 + 花名册）与 `PIGGY_SUBAGENT_DELEGATION=1`；bridge 在 `before_agent_start` 自动激活 `subagent`（首轮仍由 `subagents_enable` 兜底，因系统提示词快照早于 handler）。
- **子代理继承父会话权限**：bridge 通过公开的 capability-ceiling v1 注册表把 `allowedTools` 设为父会话运行期工具集、通过 required-child-extensions v1 强制子会话加载 `piggy-guard.js`；禁止嵌套（ceiling 不含委派工具）；限制档位在 `tool_call` 拒绝带 `workflow`/`script` 的 `subagent` 调用；bridge 缺失、pi-subagents 过旧、守卫无效时**不激活** `subagent` 并拦截 → fail-closed。
- 测试：bridge 单测（载荷编解码、动词转发、能力门控、降级、子策略）+ 契约 C12（数据面）、C13（降级）；`src/test/fleet.test.ts`、`fleet-view.test.tsx`。

### 2.14 `events.rs` — 前端事件总线

`EventSink` 抽象（`TauriSink` / `CollectorSink` / `NullSink`）让核心逻辑可脱离 Tauri 测试；前端统一经 `lib/ipc.ts::on` 订阅。通道：

| 通道 | 方向 | 载荷 |
|---|---|---|
| `pi:frame:{tabId}` | → 前端 | 合帧增量 `{text[], thinking[], toolArgs[], signals[], usage}` + `seq`/`t` 信封 |
| `pi:commit:{tabId}` | → 前端 | 权威事件（`message_end`、`tool_execution_end`、`agent_settled`、`entry_appended`、`queue_update`…及 `piggy:resync`）+ `seq`/`t` |
| `pi:state:{tabId}` | → 前端 | worker 状态迁移 `{state, exitCode?, stderrTail?, permission?, runtimeSwitch?, revived?, gaveUp?}`；`sleeping` 为休眠 |
| `pi:ui-req:{tabId}` | → 前端 | Extension UI 请求（`select`/`confirm`/`input`/`editor`/`notify`/`setWidget`/`set_editor_text`…，02 §8）。当前接线：dialog 四类 + `notify` + `set_editor_text`；`setStatus` / `setWidget` / `setTitle` 等其余 fire-and-forget 只记 `console.debug`（`uiStore` 有 `widgets` / `statusSlots` 槽位但尚无事件写入）。回执走 IPC 命令 `ui_reply`（`extension_ui_response`），不是事件通道 |
| `pi:log:{tabId}` | → 前端 | 诊断（如非法 JSON 行 `{kind:"parse_error", line}`） |
| `tabs:changed` | → 前端 | `{tabIds}` |
| `sessions:changed` | → 前端 | `{at}` 或 `{reason:"settings"}` |
| `fleet:changed` | → 前端 | `FleetManager::snapshot()`（A 层全量 runs） |
| `plugin:start:{jobId}` / `plugin:log:{jobId}` / `plugin:done:{jobId}` | → 前端 | 插件任务起跑 / 逐行输出 / 收尾（§2.15） |
| `pty:out:{id}` | → 前端 | 内嵌终端输出 `{data}` 或 `{exited:true}`（§3.8） |
| `app:open-about` | → 前端 | 系统菜单「关于」/ 许可入口打开 AboutDialog（§2.17） |

- 拆 `frame`（高频、可并）与 `commit`（低频、必达）是分帧渲染（04 §4）与背压策略（05 §3.3）的基础；`frame` 订阅者**不按活动 tab 过滤**（后台 tab 也进 store，否则切走再切回会缺一段）。
- 信封（§2.6）让 `pi:frame` 与 `pi:commit` 共用单调序号；前端 `lib/tabEvents.ts` 是 per-tab 唯一接线点（幂等挂载、tab 关闭拆除），把帧/提交/状态/UI 请求分发给对应 store，并在崩溃、休眠、`agent_settled` 时收尾未落定的流式行（§3.2）。

### 2.15 `plugin/` — 插件管理（配置页的宿主半边）

pi 没有扩展管理 RPC（`rpc-types.ts` 的 33 条命令里一条都不沾，`pi list` 只列 settings 里的包且没有 `--json`），所以「pi 实际会加载哪些插件」由 `inventory.rs` 读文件还原；能做的操作分两条路：

| 操作 | 走哪条路 | 理由 |
|---|---|---|
| 盘点 | 读文件（`inventory.rs`） | 无命令可用；`pi list` 不含 `extensions[]` 与发现目录 |
| 安装 / 删除 / 升级 | `pi install` / `remove` / `update`（`cli.rs`） | 涉及 npm/git 落盘，自己实现必然与 pi 分叉 |
| 启用 / 停用 | 改 `settings.json`（`mod.rs`） | pi 没有非交互命令，唯一入口是 `pi config` TUI |
| 登记 / 移除本地扩展路径 | 改 `settings.json` 的 `extensions[]` | 同上 |
| 删除发现目录里的条目 | 移到回收站 | pi 对它们没有卸载命令 |

**来源与加载优先级**（`resourcePrecedenceRank`）：项目 `settings.json` 的 `extensions[]`（0）→ 项目 `.pi/extensions/`（1）→ 全局 `settings.json` 的 `extensions[]`（2）→ 全局 `~/.pi/agent/extensions/`（3）→ 包（`packages[]`，npm/git/本地，4）；同路径命中保留 rank 最小的一条。`-e` 的 CLI 路径排在全部之前；`builtInExtensions` 的名字随 pi 发布（由生成器锁定，不可增删），但可以在 settings 的 `extensions[]` 里用 `-builtin:<name>`/`!builtin:<name>` 单独停用。

**发现规则**（`loader.ts`，只扫一层）：直接文件 `.ts`/`.js`；子目录有 `package.json` 的 `pi.extensions[]` 按它加载；否则取 `index.ts`/`index.js`；都不满足跳过。

**启停是资源通配符而非布尔开关**（`isEnabledByOverrides`，判定顺序 `!` → `+` → `-`）：

| 写法 | 含义 | 匹配 |
|---|---|---|
| `path` | 声明一个资源 | 路径 |
| `!glob` | 排除 | minimatch（相对路径/文件名/绝对路径取或） |
| `+path` | 强制包含（压过 `!`） | **精确**相等 |
| `-path` | 强制排除（压过 `+`） | **精确**相等 |

每个来源只受自己作用域的通配符影响；包的启停另走 `PackageSource` 对象形式（`autoload:false` + 清掉 `+` 规则 = 不加载）。界面上的「停用」就是往对应作用域写 `-<相对路径>`，保证终端 pi 与 Piggy 状态一致。

命令（12 个）：

| 命令 | 作用 |
|---|---|
| `plugin_overview` | 分组盘点「哪一层哪条规则定的状态」+ 路径 / 入口 / 类型 / 状态依据 |
| `plugin_capability` | 能力探测（todo 用，§2.20a） |
| `plugin_bundled` | 随包分发插件的清单、来源（`originKind`）、`enabled`（配置开关）与 `inject`（是否真的注入）/ `skipped` 原因 |
| `plugin_run` | 起 `pi install/remove/update` 任务，返回 `jobId`（输出走 `plugin:log:<id>`，15 分钟上限，尾部 2000 行） |
| `plugin_jobs` / `plugin_job_cancel` | 任务列表 / 取消（杀子进程） |
| `plugin_set_enabled` | 启用停用（写通配符或 `autoload`） |
| `plugin_add_path` / `plugin_remove_path` | 登记/移除 `extensions[]` 条目 |
| `plugin_delete_discovered` | 发现目录条目移到回收站 |
| `plugin_check_source` | 安装前校验（裸包名会被 pi 当本地路径） |
| `plugin_project_trust` | 项目是否被 pi 信任（未信任时 `.pi/settings.json` 整份被忽略）。Piggy 侧只按项目目录**精确匹配** `trust.json` 的 `true`，不沿最近祖先查找、也不看「无信任资源 / `defaultProjectTrust`」两条规则，仅作提示近似；真正生效以 pi 为准（16 §6、15 §4.1） |

- **捆绑插件**（`pi/plugins.rs` + `resources/pi-plugins/`）：`pi-ask`（结构化提问 / `/plan`）、`pi-todo`、`pi-guardrails`（覆盖型，`allowlist:false`，工具名不进限制档工具集）；默认全开（`default_bundled_plugins`），由 `PerfConfig.bundled_plugins` 控制；spawn 时按 cwd 过滤并 `--extension <目录>` 注入。**同名扩展冲突会炸掉 pi**：用户已装同名扩展（含项目级 `<cwd>/.pi/extensions`）时跳过注入并在界面说明；插件目录缺清单/入口/缺失时不注入（否则 pi 加载失败直接 exit(1)）。`plugin_bundled` 同时显示「这一份从哪儿找到的」（`ResourceDir` / `SourceTree`），打包漏登记在开发态会暴露。
- **生效时机**：已跑起来的 worker 持有旧扩展列表；RPC 没有 `/reload`，所以改动对**新开的会话**生效，界面明示。
- `builtins_generated.rs` 由 `scripts/gen-plugin-builtins.mjs` 从 pi 源码的 `builtInExtensions` 生成（`--check` 核对）；`vendor-plugin.mjs --check` 锁第三方插件目录 sha256。
- 测试：`inventory` 的通配符/作用域/来源用例、`mod.rs` 的 `disabling_a_discovered_extension_writes_a_minus_rule` / `package_toggle_uses_autoload_and_drops_conflicting_rules` / `malformed_settings_are_refused_not_guessed` / `bare_package_names_are_flagged_with_the_right_fix`；`src/test/plugin-contract.test.ts`、`plugins-mock-shape.test.ts`、`plugins-section.test.tsx`；`pi-plugin-probe.mjs`。

### 2.16 `sessions/title.rs` — 会话标题生成

pi **没有**标题生成：`set_session_name` 只把名字写进会话文件（`session_info`），谁决定名字是客户端的事。侧栏标题回落链是 `name` → `first_message` → 文件名，长会话的首条消息在 220px 侧栏里没法看，所以 Piggy 负责生成。

**为什么另起一次性 pi 进程而不是直接发 HTTP**：标题要用哪个 provider/model、哪把密钥、代理、`compat`、OAuth 刷新，pi 已处理；自实现必然分叉。

```text
pi -p --no-session -nt -nc [--provider P --model M] [--thinking LEVEL] --system-prompt SYS -- USER
```

| 参数 | 作用 |
|---|---|
| `-p` | 打印模式：模型正文直接进 stdout |
| `--no-session` | 不写会话文件（标题不进被命名会话的转录/模型输入） |
| `-nt` | 不带工具 |
| `-nc` | 不读 AGENTS.md/CLAUDE.md |
| `--thinking` | 可选，由 `is_valid_thinking` 校验（pi 对非法档位只警告并静默用默认档） |
| `--` | 之后一律当消息（提示词可能以 `-` 开头） |

- **取材**（`title_source`）：`first` / `recent`（最近 3 条，`RECENT_LIMIT`）/ `both`（默认）；只取人类用户消息的文本块，纯图片/工具结果不算，收拾后为空的跳过。
- **字数上限按字符**（`title_max_chars`，默认 25、硬顶 205，`DEFAULT_MAX_CHARS`/`HARD_MAX_CHARS`）：与 DSH 的 UTF-8 字节口径有意不同；截断用 `chars()`。
- **提示词**：逐句对齐 DSH `session-title-llm`（纯文本/无 Markdown/XML/终端控制符、使用消息语言、字数目标）；素材装成 JSON 数组，降低「忽略上面的指示」越界。
- 命令：`session_title_source`（列出会拿什么去生成，不调模型）、`session_title_generate`（生成并默认写回；返回 `title`/`raw`/`usable`/`applied`/`modelUsed`/`thinkingUsed`/`source` 等 camelCase 字段）、`title_model_options`（跑 `pi --list-models` 返回可用模型）。
- **失败不覆盖旧名字**：`usable == false` 返回错误并保留原名；失败原因取 pi stderr 最后一行；`set_session_name` 经只读临时 worker（与手工改名同一条路，带守卫脚本）。
- **首轮结束后自动生成**（`auto_title`，默认开）：`lib/autoTitle.ts` 只登记**新建**会话（`openSessionTabOptimistic` 无 `sessionPath` 的分支）；触发是 `stores/messages` 的 `streaming → false` 状态翻转（不在 `pi:frame` 路径做副作用）；要求这一轮正常完成（有用户消息、最后一条助手行非 aborted/error/中断）；`sessionName` 不是占位名 `新会话` 才生成；发起过（成功或失败）记入 `attempted`；自动路径不弹 toast，成功走 `applySessionName` + `useSessions.load()`。设置项在「通用设置 › 自动生成标题」，关掉只关闭自动路径。
- **模型选择**（`pick_model`）：设置覆盖 > 会话最后一次 `model_change` > 都不给。**成对生效**——只给一半会退化成错配（pi 对「只有 provider、没有 model」不报错而是静默退回默认模型）；`modelSource = override | session | default | invalid`，覆盖写半截时 `invalid` 并带 `modelError`。
- **思考强度**（`title_thinking`）：`--thinking <level>`；档位清单 `THINKING_LEVELS` = `off/minimal/low/medium/high/xhigh/max`（7 个），Rust `sessions/title.rs::THINKING_LEVELS` ↔ 前端 `lib/thinking.ts::THINKING_LEVELS` 互为金标（`thinking_levels_match_pi_cli`、`session-title-shape.test.ts`）。`clamp()` 读配置丢非法值、`perf_config_save` 写配置直接报错。
- **pi 还会按模型能力收敛档位**（`clampThinkingLevel` / `mapThinkingLevelToEffort`），客户端拿不到收敛后的实际值（`thinkingUsed` 报请求值）：

  | 模型声明 | 请求档位 | 实际发出的 effort |
  |---|---|---|
  | 无 `thinkingLevelMap`（普通推理模型） | 不传 | `medium`（默认档） |
  | 同上 | `high` | `high` |
  | 同上 | `xhigh` / `max` | `high`（未声明 → 降到支持的最高档） |
  | `{xhigh:"xhigh", low:null}` | `xhigh` | `xhigh` |
  | 同上 | `low` | `medium`（声明不支持 → 往上找） |
  | `reasoning:false` | `max` | 无 reasoning effort（降到 `off`，不报错） |

  界面据此在选了不支持推理的模型时禁用档位并写明原因，并提示「pi 还会按模型能力收敛一次」。
- **模型列表**：`get_available_models` 是会话级（必须带 `tabId`），而「标题模型」是全局设置，所以走 `pi --list-models`（同一份 `ModelRuntime.getAvailable()`）。解析给人看的表（`provider / model / context / max-out / thinking / images`，列间两个及以上空格）：表头按首两列字面量识别、认不出跳过、`thinking` 非 `yes`/`no` 整行丢、全空时把 pi 原话放 `note`；`parses_the_real_list_models_table` 锁黄金输出，`real_machine_lists_models_from_pi`（`--ignored`）真跑本机 pi。
- 测试：`read_source_extracts_everything_the_prompt_needs`、`only_text_blocks_are_eligible`、`sanitize_enforces_the_cap`、`prompt_keeps_dsh_wording_and_frames_material_as_json`、`generate_args_carry_every_switch`、`generated_result_keys_are_camel_case`、`model_selection_prefers_the_override_then_the_session`。

### 2.17 `legal.rs` — 许可与第三方声明

GPLv3 §0 要求交互界面显示版权、无担保、可再分发、如何查看许可全文（§5(d) 要求有交互界面的作品都显示）；只放一份 `LICENSE` 不够，用户拿到的是安装包。

| 出口 | 平台 | 内容 |
|---|---|---|
| 系统菜单「许可与第三方声明」 | macOS 在 App 菜单「关于」正下方；其它平台在 Help | 亮出窗口 + 发 `app:open-about` |
| 「关于 Piggy 与许可」对话框（`AboutDialog`） | 全平台（另有命令面板、侧栏版本号两个入口） | 版权 / 无担保 / 许可名 + **GPLv3 全文** + 第三方组件表 |

- 系统「关于」面板只放得下版权行与一小段 credits，所以全文落在应用内对话框；`bundle.copyright`（`tauri.conf.json`）让原生面板显示版权。
- 菜单从 `Menu::default` 出发只插一条（`legal::build_app_menu`）：自己从零搭会让 Edit 子菜单消失、⌘C/⌘V/⌘A 全应用失效。`tests/menu_smoke.rs`（`harness = false`）锁：菜单可建、许可条目在「关于」正下方、Edit 子菜单仍 7 项。
- GPL 原文用 `include_str!("../../../../LICENSE")` 编译期嵌入；`src/test/license.test.ts` 锁行数（674）与 sha256（与 gnu.org 逐字节一致）。`THIRD_PARTY` 与 `THIRD_PARTY_NOTICES.md` 双向对拍（`third_party_matches_the_notices_file`、`gpl_text_is_the_verbatim_upstream_file`）。
- 命令：`legal_notices` 返回 `{name, version, copyright, spdx, licenseName, warranty, licenseUrl, gplText, thirdParty[]}`（camelCase）；`version` 取自 `package_info()`（Cargo.toml），不是前端写死。

### 2.18 `config/paths.rs` — 主目录 / pi 目录的唯一口径

**它为什么存在**：Windows 默认不设 `HOME`；各处各自解析 `HOME` 会出现空路径退化成相对路径、`starts_with("")` 让预览沙箱失效等问题。规则全部对齐 pi 自己（Node `os.homedir()` / `getAgentDir()`）：

- **主目录**（`home_from`）：Windows `USERPROFILE` → `HOMEDRIVE`+`HOMEPATH` → `HOME`（Git Bash 兜底）；其它平台 `HOME` → `USERPROFILE` → `HOMEDRIVE`+`HOMEPATH`。空串/纯空白一律当未设置。
- **agent 目录**（`agent_dir`）：`PI_CODING_AGENT_DIR` 优先（支持 `~`），否则 `<home>/.pi/agent`；主目录未知时给相对 `.pi/agent` 并打警告。
- **`~` 展开**（`expand_home`）：只认 `~` 与 `~/…`，Windows 多认 `~\…`；主目录未知时原样返回。
- **分隔符纪律**：跨平台路径只用 `Path::join`；`tests/path_separators.rs` 扫描 `src/**/*.rs` 静态守护（注释、归一化、显示分隔符、`#[cfg(test)]` 夹具豁免）。
- **界面侧路径**：`lib/paths.ts` 的 `resolveAgainst` / `normalizeSeparators` / `splitPath` 负责补绝对路径、统一分隔符与展示（§3.0）。
- **主目录未知 = 拒绝服务**：`fs_preview_read` 直接报错；`agent_dir` 回退相对路径并打警告。
- **敏感目录清单**：`SENSITIVE_HOME_SUBDIRS = [".pi", ".ssh", ".aws", ".gnupg"]`，与守卫扩展 `SENSITIVE_HOME_DIRS` 镜像维护；`sensitive_under` 判定前先 canonicalize。

**文件访问闸门（Rust 侧，webview 不可绕过）**：

- **预览**（`fs_preview_read` / `fs_image_data`）：`preview_access_gate` —— 敏感目录/实际 agent 目录**硬拒绝**（确认框也不给）；**可信工作区**（原生 picker 选过的目录、已有会话文件头里的 cwd、首次预览确认过的根）直接放行；新工作区第一次预览时确认一次；home/temp 内、工作区外的文件逐文件原生确认（`ui_confirm`）；其它位置直接拒。判定前 canonicalize。文本读到内容前过 `binary_reason`（NUL / 控制字符 > 10% / 非 UTF-8），二进制返回 `binary:true` + 原因、不回内容；文本上限 5MB；图片走 `image_mime` 魔数（PNG/JPEG/GIF/WebP，SVG 不支持），上限 20MB，返回 data URL（`assetProtocol` 已从配置删除，CSP 的 `img-src` 不含 `asset:`）。
- `fs_preview_read` 返回 `{path, size, lines, content, binary, binaryReason?, mtimeMs}`（二进制时 `content:""`、`lines:0`、`binaryReason` 为 `nul|control|non-utf8`）；`fs_image_data` 返回 `{mimeType, dataUrl}`；`fs_list_dir` 返回 `{entries:[{name,isDir,size}]}`（目录在前、按名排序，`OsString` 经 lossy 转字符串）。
- **目录**（`fs_list_dir`）：参数是 `tab_id` + 路径，root 由 Rust 从 registry 取；`ensure_within_resolved` 穿透符号链接/junction。
- **会话文件闸门**（`session_file_gate`）：`session_delete` / `session_page` / `session_outline` / `session_todo` / `session_title_source` / `session_rename` / `session_title_generate` 与 `tab_create` 的 `session_path` 只接受**生效会话根下的 `.jsonl`**（绝对、无 `..`、canonicalize 后仍在根内）；已有会话的 cwd 以会话文件头为准。`settings_write` 把 `sessionDir` 改成新的非空目录时弹原生确认；`tab_create` 新 cwd 静默，切「完全权限」不做额外确认。
- **没有任意文件写原语**：预览只读；写文件由 pi 的工具（及守卫边界）完成；`models_write` 的原始 JSON 编辑器有密钥脱敏与 baseUrl 确认（§2.12）。
- 测试：`home_from` 平台顺序、`agent_dir` 环境覆盖、`~` 展开、`is_under` 空 home/相对路径/`..` 拒绝、`resolve_sessions_root` 分支、`fs_guard` 的越界/符号链接用例；`commands.rs` 的 `preview_gate_blocks_sensitive_dirs`、`binary_reason_rejects_only_non_text`、`image_mime_requires_real_magic_bytes`、`trusted_roots_cover_subtrees_and_session_dir_confirmation`、`session_file_gate_only_accepts_jsonl_under_the_root`、`list_dir_under_stays_inside_the_tab_cwd`；`tests/path_separators.rs`。

### 2.18b `features/common/ErrorBoundary.tsx` — 全局错误日志要分清三类事件

`window.onerror` 会收到三种形状不同的事件，按形状分流：有 `e.error` → 运行时异常（带栈）；`e.target` 是元素 → 资源加载失败（带 tagName 与 src/href）；两者都没有 → **合成事件**（ResizeObserver 循环警告、跨域脚本错误等）原样打出，并对 `ResizeObserver loop` 附「查观察的元素是否由自己的输出决定大小」。

- **连发折叠**：同文本在 `REPEAT_WINDOW_MS`（3s，从第一条算起、不顺延）内再次到达就折叠，窗口过后若还在发生补一条「同类已折叠 N 条」；表上限 64 条并整体清空，防止把唯一 id 拼进消息撑爆。
- **循环警告现场报告**（`lib/resizeProbe.ts`，仅 DEV）：包装 `ResizeObserver` 记创建点与最近回调来源，警告到达时一并打出；生产不装探针。
- **WKWebView 比 Chromium 更吵是规范差异**：按规范逻辑，循环结束仍有未投递通知就报错，而「下一帧再投递」本来允许；它只说明这一帧没收敛完，不等于死循环。判据是**有没有可见副作用**：抖动/跳动 → 按纪律改（04 §2.1.1 第 6/7 条）；只是控制台多一行 → 折叠后留档。
- 测试：`src/test/error-report.test.ts`（分类、折叠、探针）。

### 2.19 `sessions/transcript.rs` — 转录分页读

打开会话只读**尾部一页**，往上按需读；从文件尾反向扫描，不把整段历史搬过 IPC。会话文件始终是 pi 的 append-only JSONL，Piggy 只读不写（02 §6.1）。

- **行 = pi 的 durable 条目**（`SessionEntry`），不是消息——否则分页边界会落在一次工具调用中间。**活动分支 = 文件最后一条条目沿 `parentId` 往根走的那条链**（与 pi `_buildIndex` 定 `leafId` 一致）；线性文件走快路径（反向 64 KiB 分块扫描 + 字节游标），窗口内发现链断（fork 留下的分支）退回慢路径（整文件扫一遍追叶子），绝不把别的分支混进转录。
- **投影规则**：`user` / `assistant` / `toolResult` / `bashExecution` + `compaction`；`system` 不进（前端本来跳过），`custom` / `context_edit` / 模型变更只在轨迹视图。**一页 = 一页看得见的行**，否则「加载更早」可能翻出一页渲染不出来的空页。
- **压缩行**：`compaction_row` 转出 `summary` / `tokensBefore` / `firstKeptEntryId` / `details` / `usage` / `fromHook` / `timestamp`；**绝不带 `systemMessage`**（压缩后的整份新系统提示词，动辄 10KB+）——`compaction_row_carries_details_but_never_the_system_message` 用假系统提示词钉住。
- **一页 = 50 行且 5 轮，最多 300 行 / 1 MiB**（`DEFAULT_LIMIT=50`、`MIN_TURNS=5`、`MAX_ROWS=300`、`MAX_BYTES=1MiB`、`MAX_LIMIT=500`）：用户读的是「轮」，只按行数会在工具密集会话里只装一轮；字节闸门挡住单行 3MB 的工具输出。`has_more` 为精确判定（`pos > 0`）。
- **轮次轮廓（`outline`）**：单独命令 `session_outline` 顺序扫整个文件，产出每轮 `{turn, start, end, prompt, response}`（正文按 `EXCERPT_CAP=400` 截断，前端压到 80/160）；刻度梯画全部轮次、已载入行再覆盖（`mergeRailItems`，04 §2.6）。扫描只解析带正文的行：行首 `ROLE_HEAD=256` 字节内可见 `"role"` 且不是 user/assistant（`toolResult`/`system`…）就整行跳过（性能筛，不是正确性筛）；读不到 role 时照常整行解析。`end` = 下一轮用户行起点，作为跳转游标。
- **双向分页**：`read_after(path, after, limit)` 用上一页 `end_offset` 继续往下；收页规则与反向一致并在轮边界收尾（最后一条不是 user 行）；跨分支链检查方向相反（这一条的 `parentId` 应等于上一条的 `id`）。
- **换窗（repage）而非累加**：跳到很久以前的轮次时只取「以该轮锚点为右界的一页」，丢掉旧窗口；页带 `hasNewer`（右边界没到文件尾），界面给「回到最新」/「继续往下」。换窗期间实时消息不追加进窗口；回到最新时整页重载。跳转落位不做高度差补偿。
- **游标是字节偏移**（`startOffset` / `endOffset`）：行号/条目 id 都要全文件扫描，会把「打开只读一页」变成「打开读整个文件」。
- 分页 API：`session_page(path, before?, after?, limit?)` 走 `session_file_gate`；`after` 优先于 `before`（`session_page_routed`）。
- 返回形状：`session_page` → `{rows:[{role, message, offset}], startOffset, endOffset, hasMore, hasNewer, branchy}`；`session_outline` → `{turns:[{turn, start, end, prompt, response}], totalBytes}`。
- 测试：`a_line_larger_than_the_chunk_is_read_whole`、`a_fork_follows_the_active_branch_not_the_file_order`、`truncated_tail_line_is_skipped_not_fatal`、`empty_file_gives_an_empty_page`、`limit_is_clamped`、`crlf_lines_are_parsed_too`、`a_page_covers_at_least_min_turns_even_for_tool_heavy_sessions`、`a_page_stops_at_the_row_cap_when_one_turn_is_enormous`、`a_page_stops_at_the_byte_cap`、`forward_paging_continues_exactly_where_the_window_ended`、`forward_paging_respects_the_byte_cap`、`session_page_command_routes_after_to_forward_paging`、`outline_*`、`tail_page_has_no_newer_but_a_repage_window_does`、`real_machine_page`（`--ignored`）。

### 2.19b `sessions/reqlog.rs` + `sessions/stats_cache.rs` — 可观测性落盘（详见 05 §6.4）

三件事都不增加运行时耦合：

| 落点 | 内容 | 谁写 | 时机 |
|---|---|---|---|
| `pi:frame:<tab>` / `pi:commit:<tab>` 的 `seq` + `t` | 单调序号 + 墙钟毫秒（同一计数器） | `pi/coalesce.rs::stamp` | 每帧 / 每次提交（§2.6、§2.14） |
| `~/.piggy/traces/requests.jsonl` | 每轮一行：tab / 会话文件 / cwd / 权限档 / model / provider / thinking / 工具名 / `systemHash` | `pi_prompt` 发消息前（best-effort） | 每次发 prompt |
| `~/.piggy/traces/system/<hash>.json` | 会话文件开头 1MB 里第一条 `role:"system"` 原文（按内容哈希去重，同一份只写一次） | `sessions/reqlog.rs` | 哈希未见过时 |

- 用途：回答「这一轮模型到底看到什么模型/工具/提示词」（对应 DSH `request/header`，pi 没有此事件）；配 `(seq, t)` 可算首字延迟与每步耗时。
- 边界：只记头、不记消息体、不落 API key；写失败不影响发消息（调用点 `let _ = ...`）；`~/.piggy/traces/` 可随时删，不参与启动、不进 config.json。
- `stats_cache.rs`：`pi_get_session_stats` 在 pi 侧是全量重扫会话文件，按**会话文件大小**缓存结果（追加式文件大小只增 → 没变就是没变），只缓存成功结果，上限 32 份、超限整表清空；拿不到会话文件时照旧问 pi。
- 测试：`reqlog` 的 `finds_the_first_system_message_and_ignores_header_and_truncation`、`hash_is_stable_and_content_addressed`、`record_appends_one_header_line_and_dedupes_the_system_file`；`stats_cache` 的 `hits_only_while_the_file_size_is_unchanged`、`keys_are_per_file`、`stamp_reflects_file_growth`、`table_is_bounded`。

### 2.20 任务清单（todo）：能力探测 + 会话投影 + 界面

清单由 **pi 扩展**提供（当前随包分发的是 `pi-todo`，见 §2.15）。Piggy 只做三件事：探测、读出来、显示。`supported === false` 时整个 todo 界面不出现（与没这功能时一致）。Piggy 不传任何 pi-todo 配置；插件侧「清单太短就拒」的复杂度闸门默认关闭，要拦需用户在插件配置里显式打开（docs/15 §4.1 已知缺口）。

#### 2.20a 能力探测（`plugin/capabilities.rs`）

pi 的 RPC 没有任何「列出已装扩展」的命令，只能读文件。两件事：

1. **哪些插件真的会加载**：直接复用 `plugin/inventory.rs` 的盘点（四种来源 + `!`/`+`/`-` 规则），不重复实现；
2. **哪个插件提供这个能力**：两级证据——`package.json` 的 `pi.piggy.capabilities[]`（声明式，优先）与扩展入口文件里出现标记串（todo 为 `todo_write`，兜底，覆盖发现目录里裸放 `index.js` 的装法）。

内容探测边界：每个入口最多读 `MAX_PROBE_BYTES = 512 KiB`，超限只读前一段并标 `truncated`；目录入口按 pi 约定下探一层（`index.{ts,js,mjs,cjs}`）；读不到文件进 `problems`，不等同「没命中」。停用的命中项也返回（`disabled` 字段），界面可区分「装了没启用」与「没装」。

`plugin_capability(id, projectDir?)` 返回 `{capability, label, markers, detected, supported, enabled, plugin, disabled, considered, problems}`；`supported` 是界面开关的唯一判据，`plugin.evidence` / `probes` 回答「凭什么认定」，`problems` 不静默。

#### 2.20b 会话投影（`sessions/transcript.rs::todo_projection`）

界面要的是「这个会话的**当前**任务清单」。两条来路：`custom` 条目 `customType:"todo/write"`（`data.todos`，source=`event`）与助手消息里 `todo_write` 的调用参数（source=`call`）；**文件序决定先后**，折叠规则与 DSH `todos` 投影一致：**last-write-wins**，`turn/start`（用户发新消息）清空 → `todos=null`（清空与「从来没写过」在数据上同一结论，不额外转 `clearedByTurn`/`writes`）。

- 返回 `{todos, source: "event"|"call"|null, offset, branchy, chainBroken, scannedBytes, parsedLines}`；`offset` 是写入在文件里的字节偏移。
- **一趟扫、只解析候选行**：无 `todo` 字样且非用户消息的行不解析；`fast_role` 直接跳过 `toolResult`/`bashExecution` 大行。
- **分支**：从叶子沿 `parentId` 到根，只有活动分支上的候选参与折叠；链条走断或候选无 id 时退回按文件序折叠并报 `chainBroken`。
- 结构字段识别：只认条目**结构头部**（到第一个载荷键为止）；头部没有时看**尾部 512 字节**且 `id`/`parentId` 必须成对出现、取最后一次出现；`"parentId":null`（根）与「没有这个键」分开。这避免了载荷里的 `data.id` 把线性文件误判成有分支。
- 只在探测到 todo 能力时调用（`loadTodosForSession` 先看 `supported`）；`session_todo` 走 `session_file_gate`。

#### 2.20c 前端（`lib/todo.ts` / `lib/todoModel.ts` / `stores/todo.ts` / `features/chat/TodoRow|TodoPanel.tsx`）

- `lib/todo.ts`：`plugin_capability` 与 `session_todo` 两条 IPC 与形状归一化（docs/15 规矩 28：IPC 边界补默认值）；`todos:null` 与「形状坏了」分开处理——后者也当 `null`，不编造空清单。
- `lib/todoModel.ts`：纯函数模型（摘要、进度标签、差异、中文文案，逐条对齐 DSH）；差异按 `content` 配对（整表替换没有 id），状态变化与顺序调整都算「更新」。
- `stores/todo.ts`：能力状态（机器级一份）+ 每 tab 清单；三条来路：`loadCapability()`（启动/切项目）、`seed()`（打开会话整文件投影铺底）、`noteCommit()`（实时：新写入替换、新消息清空）；项目级插件按需补探（`probedProjects`，同项目只探一次）。
- 界面：`TodoRow`（转录里 24px 清单行，展开看与上次清单的差异）与 `TodoPanel`（输入卡正上方计划面板，默认折叠）；几何与文案见 04 §2.1.4。清空后界面不渲染面板，不留常驻提示。
- 测试：Rust `todo_projection_*`（`reads_the_last_write`、`falls_back_to_the_tool_call_arguments`、`clears_when_a_new_turn_starts`、`follows_the_active_branch_only`、`payload_first_entries_do_not_make_a_linear_file_look_branched`、`a_broken_chain_falls_back_to_file_order_and_says_so`、`real_machine_todo` 等）+ `capabilities` 的 `probe_finds_the_marker_in_a_naked_extension_file` / `declared_capabilities_reads_the_piggy_block` / `unknown_capability_is_an_error_not_a_silent_empty`；`tests/ipc_contract.rs` 的 `plugin_capability_shape_and_detection` / `session_todo_projection_shape`；前端 `todo-model.test.ts`、`todo-row.test.tsx`、`todo-panel.test.tsx`、`todo-store.test.ts`、`todo-transcript.test.tsx`。

## 3. 前端侧模块（`src/`）

### 3.0 `lib/paths.ts` — 路径字符串（前端半边）

Rust 给界面的路径是平台原生的（Windows 反斜杠）；前端统一经 `baseName` / `splitPath` / `lastSeparator` / `normalizeSeparators` / `isAbsolutePath` / `resolveAgainst` / `abbreviatePath` 处理，不在各处 `split('/')` 或拼 `${dir}/${name}`。`resolveAgainst` 补绝对路径并统一分隔符（盘符/UNC → `\`；以 `/` 开头 → `/`；否则出现过 `\` 就当 Windows）；`splitPath` 展示前过 `normalizeSeparators`。`src/test/paths.test.ts` 覆盖 Windows、POSIX、混合分隔符、UNC、末尾分隔符与无 cwd。

### 3.0b `lib/tokenFormat.ts` — 数字口径（3 位小数 + 命中率的诚实规则）

同一组数字出现在 Composer 状态行、上下文环 title、右栏「统计」，统一由 `formatTokens` / `formatExactTokens` / `formatPercent` / `formatCacheHitPercent` / `clampPercent` / `cacheHitPercentOf` 产出（对应 DSH `token-format.ts`）。

- **精度**：上下文长度与缓存命中率保留 `DECIMALS = 3` 位小数（`15400 → 15.400K`、`1_000_000 → 1.000M`、`42.857%`），不省略末尾 0；环上的短标签仍是整数百分数（表达「还剩多少余量」）。
- **百分比必须过 `formatPercent`**：`contextUsage.percent` 是 `tokens / contextWindow × 100` 的 f64，直接拼模板会露出 `20.316000000000003%`；环短标签 `formatPercent(pct, 0)`、环 title 与右栏「上下文」用 3 位。`clampPercent` 管要拿去做几何的场合（`strokeDasharray`、用量条 `width`、`data-level` 分档），防 `NaN`/`140`/`-3`。
- **命中率诚实规则**：只要有 1 个 token 没命中就不显示 `100%`（四舍五入到 100 时自动加小数位区分，如 `99.9999%`）；整数运算（`percentUnits` half-up 除法，不用浮点 `toFixed`）。
- 夹具纪律：mock 与门禁故意用带尾巴的原始值（`15400 / 75800 × 100 = 20.316622691292878`），并断言该值本身超过 3 位小数，避免格式化断言空转。
- 测试：`token-format.test.ts`、`context-percent.test.tsx`。

### 3.0c `lib/slashCommands.ts` — 内建斜杠指令（pi 的 `get_commands` 不返回它们）

pi 的 `get_commands` RPC 只返回扩展 / prompt / skill 注册的命令；pi 自己那 24 条**内建**命令（`core/slash-commands.ts::BUILTIN_SLASH_COMMANDS`）是交互模式在本地解析的。这一层把「GUI 里做得到」的那部分补上，命令名与 pi 内建同名同义，动作走 Piggy 已有路径（`pi_compact` / 新建标签 / 打开设置 / 右栏视图事件…）。

- 内建清单（`BUILTIN_SLASH_COMMANDS`）：`compact` / `new` / `model` / `thinking` / `name` / `session` / `export` / `copy` / `resume` / `settings` / `login` / `logout` / `hotkeys`——界面上标「内建」。
- 已知不支持清单 `UNSUPPORTED_PI_COMMANDS`（`/fork` `/clone` `/reload` `/import` `/scoped-models` `/share` `/bug` `/changelog` `/trust` `/quit`）仍在补全里**可见**，选中给一句「为什么没有 + 去哪儿做」，绝不静默。
- 三条纪律：提交时先按内建指令拦一道（`isKnownSlashCommand` → `dispatchSlashInput`），否则模型会收到字符串 `/compact`；扩展/prompt/skill 命令照旧发给 pi；只有认得的才拦（用户可能发以 `/` 开头的路径）。
- 测试：`composer-slash.test.tsx`。

### 3.0d `lib/transcriptPage.ts` + `features/chat/transcriptScroll.ts` + `readingPosition.ts` — 分页装载、滚动与阅读位置

- `loadTail` / `loadOlder` / `loadNewer` / `loadWindowAt` 是分页的唯一入口：有会话文件走 `session_page`（尾页 / before / after），文件读不出来或没有文件时退回 `get_messages`（`hasMore=false`，不显示「加载更早」）——不把「文件读不到」变成「会话空白」。
- `transcriptScroll.ts` 是纯函数层：`FOLLOW_THRESHOLD_PX = 25`（取自 DSH `useScrollFollow(state.followingTail, 25)`）、`distanceFromBottom`、`scrollTopAfterPrepend`、`readerAnchorOf`、`readerTopFrom`；判定留在纯函数里单测，真几何交给浏览器门禁量（jsdom 里 `clientHeight` 恒为 0）。
- **三个类各管一件事**：`TranscriptViewport`（`transcriptViewport.ts`：DOM 与几何、位置读写、翻页补偿 `preserve`、内容层 `ResizeObserver`）；`ScrollFollow`（`scrollFollow.ts`：跟随意图、采样判定、`toBottom`/`jump`/`interrupt`）；`TranscriptReading`（`useTranscriptScroll.ts`：阅读策略 + 历史导航，`followTail`/`loadEarlier`/`jumpToTurn`/`reconcile`，不直接写 `scrollTop`）。向下续页只认滚轮（`maybeLoadNewer`），不挂 `scroll`（避免级联与隐藏面板距离恒 0）。
- **读者位置锚点**：`readerAnchorOf` / `readerTopFrom` 用「行键 + 行顶到视口顶的距离」（裸像素只作兜底），口径照抄 DSH `ChatScrollPosition`。dockview 把非活动面板内容摘出文档（不是 `display:none`），摘出的元素不保留滚动位置，所以切标签回来必须由我们记回，且记行不记像素。
- **跨重启记住阅读位置**（`lib/readingPosition.ts`，04 §2.1.7）：`localStorage` 键 `piggy:reading-position`，按会话文件路径存 `{following, offset, delta, at}`（`MAX_ENTRIES=200`）；`following=true` 表示贴底，否则锚点行字节偏移 + 组内 delta；读不出/形状坏当作没存过（贴底）。`Transcript` 通过 `read` 取、采样/贴底时 `save`；`followTail` 只在 `initialized` 之后写，避免开场 `ResizeObserver` 把旧位置抹掉。翻不到锚点（换过页/被截断）老实贴底。
- 测试：`transcript-page.test.tsx`、`transcript-scroll.test.ts`、`reading-position.test.tsx`、`transcript-rail.test.tsx`。

### 3.0d2 `lib/rowMemory.ts` — 行内展开态的记忆（虚拟化会卸载行）

转录是虚拟化的：滚出视口 + overscan 的行会被卸载，行内 `useState` 跟着丢。所以「用户开过没开过」活在行组件**外面**：键 = `tabId \0 行键 \0 插槽 \0 开关名`（`slotKey`），读写 `useRowFlag` / `readRowFlag` / `rememberRowFlag`，上限 `ROW_MEMORY_MAX = 2000`（LRU）。

边界：只记**布尔意图**（不记测量结果）；只写用户真的切过的键；**不落盘**（视图状态，重启后行键本来就是新的）；没有行身份时（轨迹视图那种孤立渲染）退化为组件内 state。关标签时由 `EditorArea` 调 `forgetRowTab(tabId)`（休眠不调：唤醒后行 id 重新生成，旧键自然不再命中）。测试：`row-memory.test.ts`、`row-disclosure.test.tsx`。

### 3.0e `lib/resizeWatch.ts` + `lib/resizeProbe.ts` — 全应用一个尺寸订阅（+ 谁建的它）

**收成一个 `ResizeObserver`**：观察者多不仅开销大，每个都是「回调 → setState → 布局变 → 再通知」链上独立一环，更容易触发 `ResizeObserver loop completed with undelivered notifications`（WKWebView 上比 Chromium 更吵，§2.18b）。`watchSize(el, cb)` 用一个 `ResizeObserver` 扇出（`WeakMap<Element, Set<Watcher>>`），一次投递跑完全部回调；无 `ResizeObserver` 的环境（jsdom、老 WebKit）退化为空操作，初次测量仍由各处 `useLayoutEffect` 负责。

三条纪律：回调里只准读布局 + setState（写几何放在 `useLayoutEffect`）；被观察元素不能由这次回调的输出决定大小（梯子量转录带，不量 `.pg-rail` 自己）；不用了就退订（最后一个回调退掉才 `unobserve`）。`resizeWatchStats()` 报实例数/元素数，`instances > 1` 说明有人绕开它自己 `new`。`resizeProbe.ts`（仅 DEV）记录创建点与最后回调来源，给循环警告当现场证人。测试：`resize-watch.test.tsx`、`error-report.test.ts`。

### 3.0f `stores/trajectory.ts` + `TrajectoryView` / `TrajectoryTimeline` — 轨迹视图

轨迹数据 = `get_entries` 全量快照（`load`）+ 实时 commit 追加（`appendCommit`），per-tab 行缓冲；`TrajKind` 8 种（user / assistant / tool / system / context_edit / compaction / label / other），`TrajRow` 带 `text`、`detail`、`expandable`、`ts`、`running`、`failed`。视图（`TrajectoryView.tsx`，对齐 DSH 账本）只有文本搜索（空白切词 AND、大小写不敏感）、轮次/调用两个批量折叠开关与三轨时间线（`TrajectoryTimeline.tsx`：输入/模型/工具三泳道，`laneFor`/`buildSpans` 纯函数；有时间戳用时间差，缺时间戳退化为等宽 sequence）；工具行是单行等宽摘要（`toolName` + 结果摘要），展开为等宽 `<pre>` 详情；没有角色过滤器与时长开关。

**压缩行细节**：三条路径（`load()` 快照、`entry_appended`、`compaction_end.result`）共用 `compactionRow()` / `compactionDetail()`：

- 摘要行：`上下文已压缩 · 此前 561.660K tok · → 约 18.204K tok`（`estimatedTokensAfter` 只在事件里，有就显示）；进行中：`正在压缩上下文…（原因）`（reason 映射 `manual`/`threshold`/`overflow`）；
- 展开正文全是条目原样事实：触发原因 / `fromHook` / 压缩前后 token / `保留边界：从 <firstKeptEntryId> 起原样保留` / 摘要调用用量与花费 / `details.readFiles` + `modifiedFiles` 计数与清单 / 摘要全文；
- **一次压缩只留一行**：`compaction_start` 建占位行并记 `pendingCompaction[tabId]`，`entry_appended` 与 `compaction_end` 复用那一行（`findIndex` 命中就替换，保持位置）；`load()` 整表重载时作废占位；
- **失败与中断必须改口**：`errorMessage` → `上下文压缩失败：<msg>`（`failed:true`，表格标红，说明「pi 失败时不落盘条目，所以没有摘要与计数」）；`aborted` → `上下文压缩在完成前被中断`；`willRetry` 时加「随后重试」；`running=false` 显式收尾。
- 数字口径：对话里的压缩行是账本（`formatExactTokens`），轨迹摘要行用 K 缩写（`formatTokens`），都出自 `lib/tokenFormat`（§3.0b）。
- 测试：`trajectory.test.ts`（快照细节、实时三事件合成一行、失败不说完成、中断改口、没有 start 也自洽）、`compaction-row.test.tsx`、`timeline.test.ts`、浏览器门禁 `compactionProbe`。

### 3.0g `features/chat/toolRowModel.ts` + `stores/messages.ts` 的工具调用索引

工具结果在转录里是**一行 24px 的窄行**（`读取 · src/module1.ts`、`运行命令 · pnpm test`），展开才是代码卡片（04 §5.2）。跨行依赖：`toolResult` 只有 `toolCallId` / `toolName` / `content` / `isError`，**调用参数在上一条助手消息的 `toolCall` 块里**。

- `stores/messages.ts::register()` 是所有行的唯一入口（hydrate / prependPage / appendPage / 实时 `message_end` 都经过它）；注册助手消息时把 `toolCallId → {name, args}` 写进 `tab.toolCalls`，并维护对称的 `toolResults` 索引。放在渲染层重算会 O(已载入行数) 且分页/换窗路径容易漏。
- `toolRowModel.ts` 是纯函数：工具名 → 7 种行变体（`search`/`read`/`bash`/`write`/`edit`/`code`/`others`）→ 中文标题 `TOOL_TITLES` → 摘要 `toolSummary`，逐条对齐 DSH `tool-call-model.ts`；参数键按 pi 工具 schema（`bash.command`、`read.path`、`grep.pattern`、`ls.path`…）。取不到参数时退到结果首行（`fallbackSummary`），并把来源标进 DOM（`data-summary-source="result"`）——宁可显示结果首行，也不编命令。
- 测试：`tool-row.test.tsx`、`changed-files-timing.test.tsx`、`turn-failure.test.tsx`。

### 3.0h `features/chat/markdown.tsx` + `lib/externalLink.ts` — 助手正文的 Markdown 渲染

`marked.lexer()` 出 token 树，自己走一遍出 React 元素（不用 `marked.parse()` + `dangerouslySetInnerHTML`）；GFM（表格 / 任务列表 / 删除线 / autolink）开启；安全三条：原始 HTML 当纯文本、URL 白名单（链接 `http/https/mailto`，图片 `http/https`）、外链走宿主命令。流式阶段用 `IncrementalMarkdownParser`（冻结前缀 + 只重解析尾部，键 = 绝对源偏移），已画好的块元素复用；转正时整段 parse 并由 `memo` 住。选型与代价见 04 §5.1。

`lib/externalLink.ts` 是外链唯一出口：前端 `isExternalUrlAllowed` 先挡，宿主 `open_external_url`（`validate_external_url`）再挡；两侧白名单由 `src/test/markdown.test.tsx` 的「读 Rust 源码核对」用例钉住（改一处就红）。宿主侧 Windows URL 走 `ShellExecuteW` 不经 cmd（§2.11）。

### 3.1 `lib/ipc.ts`

- `cmd(name, args)`：Tauri 环境 `invoke`，浏览器环境（无 `__TAURI_INTERNALS__`）切 `lib/mockBackend.ts`；错误是 Rust 侧 `Result<T, String>` 的字符串，各调用方负责转成 toast/提示。
- `on(channel, handler)`：`listen` 包装，返回 unlisten；mock 环境走同一套通道名。mock 在 `emit()` 一处补 `seq`/`t` 信封。
- 新 IPC 的四件套与 `TAB_SCOPED` 规则见 AGENTS.md 规矩 4；`src/test/ipc-names.test.ts`、`ipc-mock-coverage.test.ts` 静态守。

### 3.1b `features/chat/turnRailItems.ts` + `TurnRail.tsx` — 预览滚动条（docs/04 §2.6）

- `buildRailItems`（纯函数）把转录行切成回合：每个 user 行开启一轮，其后到下一个 user 行之间的 assistant 文本归该轮；开头不是 user 的行（恢复出的半截会话）不造刻度（`turn` 从 1 起）。`mergeRailItems(outline, rows)` 合并整段轮廓与已载入行（未载入在前、实时新增接最后，轮次编号连续）；`findRowIndexByOffset` 供跳转落位；`activeTurnOf` 算「阅读线在哪一轮」（到底时取最后一条**已载入**刻度；否则取阅读线所在行的上一轮）。`PROMPT_MAX=80`、`RESPONSE_MAX=160`、`condense` 压成一行。
- `TurnRail.tsx` 用与转录同一虚拟化库只渲染可视刻度；刻度间距 10px、梯子最大 420px、两端渐隐 24px；跟随策略照抄 DSH（目标格居中、渐隐带内不动、平滑滚动尊重 `prefers-reduced-motion`）；左/右/关三态由 `PerfConfig.transcript_rail` 控制（默认右）。
- 配置 `transcript_rail` / `transcript_detail` / `auto_title` 由 `stores/appConfig.ts` 持有：转录与设置页都要读，改完必须让已打开会话立即生效（这是它们进 store 的理由）；只放界面真的读的字段，不复制整份 `PerfConfig`。
- 测试：`turn-rail.test.tsx`、`transcript-rail.test.tsx`、`sidebar-rail.test.tsx`。

### 3.2 `stores/`（zustand）

| store | 内容 | 更新源 |
|---|---|---|
| `tabsStore` | tab 列表、活动 tab、worker 状态、模型/思考档/权限档、未读徽标 | `tabs:changed`、`pi:state`、invoke |
| `messagesStore` | 每 tab 的消息（normalized：`byId` + `ids`）、**流式那一行的 `live` 槽位**、`toolCalls` / `toolResults` 索引、分页状态（`pageCursor`/`hasMore`/`hasNewer`/`windowEnd`/`outline`）、流式行收尾（`interruptTurn`/`dropInterrupted`） | `pi:frame` + `pi:commit` |
| `appConfigStore` | 界面要读的配置：`railPlacement`、`transcriptDetail`、`autoTitle` | `perf_config_load` / 设置页保存 |
| `sessionsStore` | 会话列表与分组（`buildSidebar`）、会话标题回落链 | `sessions:changed`、invoke |
| `fleetStore` | A 层 runs + B 层会话内子代理快照（`PIGGY:1:` 载荷） | `fleet:changed`、bridge 数据面 |
| `statsStore` | 每 tab 会话统计（`pi_get_session_stats` 唯一前端消费者，去重刷新） | `refresh-stats` 事件、挂载 |
| `queueStore` | pi 等待队列的影子（稳定 id / 图片 / 归属；`clear_queue` 对账与取回放回） | `queue_update`、`message_end`、`agent_settled` |
| `bashStore` | `bash` 工具输出缓冲 | `bash_execution_update` |
| `todoStore` | 能力状态 + 每 tab 清单（§2.20） | `plugin_capability`、`session_todo`、`pi:commit` |
| `trajectoryStore` | 每 tab 轨迹行缓冲 + `pendingCompaction`（§3.0f） | `get_entries`、`pi:commit` |
| `turnFoldStore` | 回合折叠的手动开合记忆（键 = 会话文件偏移或行 id） | 用户点击（04 §2.1.6） |
| `uiStore` | 主题、palette/help/about 开关、左右栏与底部面板开合（`panelPane`）、Extension `setStatus` / `setWidget` 槽位、composer 草稿 | 本地 + Extension UI |
| `dialogsStore` | Extension UI 请求队列（全局单队列，一次一个 Modal；回复按活动 tab 路由） | `pi:ui-req` |
| `questionsStore` | 提问卡的待答请求（键 = 工具调用 id；`pi-ask` 的 select 信封） | `pi:ui-req` |
| `notificationsStore` | 扩展 `notify` 历史（新的在前、上限 100 条、未读数派生；打开通知视图即全部已读） | `pi:ui-req` 的 `notify` |

跨组件 UI 事件（`refresh-stats`、`rightbar-view`、`focus-session-search` 等）不走 store，统一走 `lib/windowEvents.ts`。

原则：**store 存结构态、索引与「还没落定的内容」**（04 §3.2/§4）。

- **流式文本进 store**：`byId[pendingId].live` 按 `contentIndex` 分槽位；流式那一行**就是转录里的那一行**，`message_start` 入 `ids`，`message_end` 就地转正（id 与下标不变）。代价是每帧一次 store 写入，收益是订阅面只有那一行，转录本体与虚拟化器身份不动（单帧工作量有上界，04 §4.2）。
- **一轮的落地不只有 `message_end`**：`interruptTurn(tabId, reason, opts)` 把实时块转正成 `stopReason:'aborted'|'error'` 的消息（带 `interrupted` 标记）并置 `streaming=false`；由 `lib/tabEvents.ts` 在 `pi:state` 的 `crashed`/`sleeping`、`agent_settled` 时还挂着流式行（用 `aborted` 字段区分用户中止与出错）两处触发；`piggy:resync` 前先 `dropInterrupted`（那些行不在会话文件里）。`turnFailure.ts` 统一判定「这一轮以失败告终」；`turnFold.ts` 做回合级折叠与「工作步骤展示」计算（04 §2.1.5/§2.1.6）。
- 测试：`stores.test.ts`、`transcript-live.test.tsx`、`turn-interrupt.test.tsx`、`turn-fold.test.tsx`、`turn-failure.test.tsx`、`transcript-page.test.tsx`、`turn-rail.test.tsx`。

### 3.3 `features/chat/` — 转录与输入

- `Transcript`：TanStack Virtual 虚拟化容器；行源是 store 的 `ids`（含流式行）→ 虚拟化 → Row/MessageView；滚动策略在 `useTranscriptScroll`、位置读写与几何在 `TranscriptViewport`、刻度梯在 `TurnRail`；`Transcript` 本身不直接写 `scrollTop`。
- `MessageView`（自研，antd-free）：user / assistant（text + thinking + toolCall）/ toolResult / bashExecution / 未知块；`ToolCallRow` + `ToolRow`（窄行→展开卡片，参数来自 `toolCalls` 索引，`data-state="running"`，diff 统计/行内 diff、bash 命令全文可复制）；`CodeBlock`/`DiffBlock`；`ChangedFiles`（回合尾「已编辑 N 个文件」卡片，只在已折叠回合出现）；`TurnFoldRow`（折叠行）；`RunningStatus`（进行中指示）；`NoticeRow`（崩溃/扩展错误/启动失败等行内提示）。
- `QuestionCard`：提问卡（`pi-ask` 的 `ask_user_question` / `exit_plan_mode`）——未答可交互、答完只读（04 §2.1.8）。
- `Composer`：多行输入、图片拖拽/粘贴、斜杠自动补全（内建 + pi `get_commands`）、队列 chips（`QueueDock`）、steer/followUp 选择（流式中）、权限胶囊（`PermissionPicker`，从 `permission_modes` 读真实能力）、模型/思考档选择（`ModelPicker`，从 `get_available_models` / `get_available_thinking_levels` 读）、上下文环与状态行（`SessionStatusLine`）、`TodoPanel`；自动增高最多 8 行（`COMPOSER_INPUT_AUTO_MAX_H`）；顶边 8px 拖拽调高（`composerSize`，36–336px，双击复位，键盘可达）。
- `SessionWorkspace`：会话工作面「对话 / 轨迹」二级页签 + `SessionHead` + 扩展 Widget 区（读 `uiStore.widgets`；`setWidget` 事件尚未接线，见 §2.14）；预览滚动条留白同时作用于转录与输入卡。
- `OpenInApp`：会话头部「打开方式」分裂胶囊（上次用过的应用 + 本机可用应用菜单）。
- `TrajectoryView` / `TrajectoryTimeline`：见 §3.0f。

### 3.4 会话侧栏与操作（`features/workspace/SessionsSidebar.tsx`）

工作区分组列表 + 折叠 + 搜索（`focus-session-search` 聚焦搜索框）+ 新建会话/项目 + 右键菜单（打开、重命名、生成标题、查看标题素材、导出 HTML、删除）；删除走 `session_delete`（系统回收站），支持按项目批量删除缺失 cwd 的会话。标题显示走 `sessionTitle()` 回落链（`name` → `first_message` → 文件名），改名/生成标题后同步 tabs 与侧栏（`applySessionName` + `useSessions.load()`）。`pi_fork` / `pi_clone` / `pi_get_tree` 无前端入口（§2.9）。侧栏底部版本号是「关于与许可」的入口之一。

### 3.5 `features/settings/`

设置页四节（`SettingsTab` 左导航）：**模型**（`ProvidersSection` / `ProviderEditor` / `ModelRows` / `FetchModelsDialog`：provider 列表与来源、API Key、models.json 表单、检测与获取可用模型）、**插件**（`PluginsSection` / `InstallPluginDialog`：分组卡片、类型徽标、行内启停、安装向导与流式输出、状态依据）、**通用设置**（`GeneralSection`：会话目录与来源、pi 二进制与来源、权限档默认值、并发/空闲回收、子代理委派、标题素材/模型/思考强度/字数/自动生成、工作步骤展示、预览滚动条、内置插件开关）、**高级**（`AdvancedSection`：models.json / settings.json 原始 JSON 编辑器；不显示 auth.json 明文）。

### 3.6 `features/dialogs/` — Extension UI 路由

`pi:ui-req` → `DialogRouter`：`select` / `confirm` / `input` / `editor` 映射为 antd Modal（editor 为 720px 宽 + 等宽 TextArea）；`dialogsStore` 是**全局单队列**（一次只渲染一个 Modal），而 `DialogRouter` 用当前 `activeTabId` 发 `ui_reply` —— 后台 tab 的弹窗存在回错 worker 的风险（15 §4.1）；`notify` 进 `notificationsStore`（右栏通知视图），`set_editor_text` 以 `PIGGY:1:` 前缀劫持为 Fleet 数据面（§2.13）；其余 fire-and-forget 走 `handleFireAndForget`，当前其中只有 `notify` 与 `set_editor_text` 有实现，`setStatus` / `setWidget` / `setTitle` 记日志（§2.14）。`pi-ask` 的 `select` 信封由 `questionsStore` 接管、渲染在转录的 `QuestionCard` 而非弹窗。回执统一走 `ui_reply`。

### 3.7 舰队面板（`features/workspace/FleetView.tsx` + `stores/fleet.ts`，06）

右栏「Fleet（子代理）」视图（入口按钮由 `SHOW_FLEET_ENTRY` 控制，可用 `rightbar-view` 事件打开）：A 层 runs（模板选择、任务输入、lane 卡片状态、steer、结果预览、提升为标签页）；B 层按会话归组的子代理 lane 行（agent / 状态 / elapsed / tokens / cost）与刷新（`/piggy:status`）；缺 pi-subagents 时显式降级提示。数据源：A → `fleet:changed`；B → bridge `PIGGY:1:` 载荷（含 `subagent:async-complete` 主动推送）。UI 不直接调 pi-subagents 内部接口。

### 3.8 `features/workspace/` — 布局骨架

- `AppFrame`：外框用 `react-resizable-panels`（左 / 中 / 右 + 可折叠，折叠时保留图标轨），编辑区 `EditorArea` 用 dockview（session / settings / preview / welcome 面板，布局经 `layout_load`/`layout_save` 持久化到 `~/.piggy/layout.json`）；启动经 `bootGate`（`boot_reset` 先收割上一 JS 上下文的孤儿 worker，所有建 tab 先 await 它），没有会话面板时创建首屏会话。
- `EditorArea`：dockview 面板生命周期、标签拖动/定制、乐观占位（`pending` 面板不进持久化）、按 `layoutLifecycle` 规则处理恢复/关闭、打开预览/设置/会话标签。
- `SessionsSidebar` / `SidebarRail`、`RightBar`（文件 / 统计 / Fleet / 通知四视图 + 折叠轨）、`BottomPanel`（终端 / bash 两个 pane，关面板才卸载并回收 pty）、`TerminalPane`（xterm.js + `pty_open/write/resize/close`，`pty:out:<id>`；起始目录 = 当前工作区 cwd，拿不到才退主目录）、`BashPanel`（`pi_bash` 直执行输出）、`FleetView`、`EmptyEditor`。
- `features/preview/`：`FilePreview` / `DiffView` / `FileDiff` / `OpenPathAction`（文件 / diff 预览 tab；`MonacoHost` 实例池封装见 `features/common/monaco-pool.ts`，10 §2.3）；预览头部的「打开方式」调用 `open_path_*`。
- `features/common/`：`ErrorBoundary`、`Icon`、`FileIcon`、`MonacoHost`、`Picker`、`ContextMenu`、`DisclosureRow`、`ImageHoverPreview`、`ImageLightbox`、`OpenTargetButton`、`TextShimmer` 等。

### 3.9 `features/palette/` — 命令面板（07）

`lib/commands.ts` 是命令注册表（`registerCommand` / `getCommand` / `allCommands`；所有 UI 动作的唯一 id 来源，键位系统与面板共用）；`lib/keymap.ts` 负责 chord 匹配、用户覆盖（localStorage）与冲突检测（`conflictsFor`）；`CommandPalette` 展示命令 + 会话动态项，按标题/提示子串过滤（最多 12 项）、↑↓/Enter/Esc，`Cmd/Ctrl+K` 唤起；`HelpOverlay` 展示快捷键速查。

### 3.9 `packages/pi-protocol`（共享 TS 包）

- pi RPC 的 zod schema（消息块 / AgentMessage / 增量事件 / frame / getEntries / rpc response，全部 `passthrough`）+ 推导类型；与 Rust `pi/protocol.rs`、`pi/coalesce.rs` 的 fixture 对拍（`packages/pi-protocol/fixtures/`，`fixtures.test.ts` ↔ `src-tauri/tests/fixtures_parse.rs`，08 §5）。
- `frameSchema` 约束实时帧的 `seq`/`t` 为必填；历史回放走 entries，不经过该 schema。

### 3.10 `packages/piggy-bridge`（pi 扩展，06 §4）

workspace 包（TS），发布为独立 npm 包；`pnpm build:bridge` 生成 `src-tauri/resources/piggy-bridge.js` 并注入所有会话。职责：注册 `/piggy:*` 命令、接 pi-subagents 的 event-bus RPC v1、把结果经 `PIGGY:1:` 数据面 / widget / notify 交回 GUI；子代理权限继承与委派策略在 `subagent-policy.ts`（§2.13）。类型对着 pi 1.10.0 的 `ExtensionAPI` 校验（`pnpm --filter piggy-bridge typecheck`）；bridge 单测 + 契约 C12/C13。
