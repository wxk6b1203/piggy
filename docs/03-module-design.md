# 03 · 模块划分与接口约定

> 上游：[01-architecture.md](01-architecture.md)、[02-pi-rpc-integration.md](02-pi-rpc-integration.md) · 下游：[08-project-structure.md](08-project-structure.md)

模块划分原则：

1. **单向依赖**：`commands →（pi | sessions | config | fleet）→ 无横向环`；协议类型是唯一共享底层；
2. **IPC 层薄**：Tauri command 只做参数校验与转发，不含业务逻辑；
3. **进程边界清晰**：只有 `pi/process.rs` 允许 spawn/kill；只有 `pi/client.rs` 允许写 stdin。

## 1. 模块总图

```mermaid
flowchart LR
    subgraph IPC["commands/（Tauri IPC 薄层）"]
        direction TB
        C1[pi_*.md 会话命令]
        C2[session_*.md 列表/元数据]
        C3[config_*.md 配置读写]
        C4[fleet_*.md 舰队]
        C5[app_*.md 窗口/托盘/快捷键]
    end
    subgraph Core["核心（Rust）"]
        PI[pi/<br/>discovery · process · codec<br/>client · protocol · coalesce]
        SE[sessions/<br/>registry · list · tree]
        CF[config/<br/>auth · models · settings · app]
        FL[fleet/]
        EV[events.rs]
    end
    C1 & C4 --> PI
    C2 --> SE
    C3 --> CF
    PI <--> SE
    FL --> PI
    PI --> EV
    FL --> EV
    SE --> EV
```

## 2. Rust 侧模块（`src-tauri/src/`）

### 2.1 `pi/discovery.rs` — pi 定位与门禁

```rust
pub struct PiBinary { pub path: PathBuf, pub version: Version }
pub fn discover(override: Option<&Path>) -> Result<PiBinary, DiscoveryError>;
pub fn check_compat(v: &Version) -> Compatibility;   // Ok / Warn / Block
```

- 顺序：设置 → `PI_BIN` → **内置 resources**（M2 起，08 §7.1）→ PATH（02 §2.1）；缓存结果，设置变更时重验。

**PATH 里"有 pi"≠"能执行 pi"（Windows 上真机踩到）**：npm/pnpm 在 Windows 的 bin 目录里
**同时**放 `pi`（给 Git Bash 的 POSIX shell 脚本）与 `pi.cmd`（cmd/PowerShell 的垫片）。
老代码先试无扩展名的 `pi` 并把它当结果返回，而**绝对路径 Rust 不会再补 `.exe`**
（见 `std::process::Command` 的平台说明），于是 `CreateProcess` 报
`os error 193（不是有效的 Win32 应用程序）`，界面上就是"pi 未找到——可 pi 明明在 PATH 里"。
现在的规则（`exec_names` / `first_pi_in`）：

- Unix：候选就是 `pi`；
- Windows：按 **`PATHEXT`** 生成候选（默认 `.COM;.EXE;.BAT;.CMD` → `pi.com/pi.exe/pi.bat/pi.cmd`），
  **无扩展名的 `pi` 排最后**，且只在它真的是 PE（`MZ` 头）时才接受——这样 shell 垫片
  永远不会被交给 `CreateProcess`，而"有人把 `pi.exe` 改名成 `pi`"的极端情况仍可用；
- 兜底目录分平台：Windows 是 `%LOCALAPPDATA%\pnpm` / `%APPDATA%\npm` / `~/.local/bin` /
  `~/scoop/shims`，Unix 是原来那五个（老代码只列了 Unix 路径，Windows 上等于没兜底）；
  home 在 Windows 上取 `USERPROFILE`（那里一般不设 `HOME`）。

五条纯函数/夹具测试覆盖这些规则（`exec_names_*`、`windows_prefers_the_cmd_shim_*`、
`windows_ignores_a_lone_posix_shim`、`windows_well_known_dirs_*`），在 macOS 上就能跑。

**启动时先补 `PATH`（`config/shell_env.rs`，2026-10-14）**：macOS 上从 Finder 启动的 `.app`
拿到的是 launchd 那套环境（`PATH=/usr/bin:/bin:/usr/sbin:/sbin`），而 pnpm/npm 装的 `pi`
是 `#!/bin/sh` + `exec node …` 的垫片 —— 上面的「常见安装位置」兜底**找得到**它，
却跑不起来（`line 48: exec: node: not found`）。所以 `lib.rs::run` 的**第一件事**是问一次
登录 shell（`$SHELL -ilc '<哨兵>; env'`）把 `PATH` 并回进程环境，之后所有子进程继承。
细节、护栏与门禁见 docs/17 §2.1b。

### 2.2 `pi/codec.rs` — JSONL 分帧器

```rust
pub struct JsonlDecoder { buf: Vec<u8> }
impl JsonlDecoder {
    pub fn feed(&mut self, chunk: &[u8], out: &mut Vec<serde_json::Value>); // 字节扫描 b'\n'，剥尾部 \r
    pub fn finish(&mut self, out: &mut Vec<serde_json::Value>);             // EOF 冲刷半行
}
```

- 独立纯函数模块（无 IO），单测覆盖：跨 chunk 半行、`\r\n`、空行【pi 不应输出空行，防御跳过】、>1MB 长行（C7）、非法 JSON 行（计数上报）。
- **选择手写字节扫描而非逐行 BufReader**：`BufRead::read_line` 按字节找 `\n`，语义等同；自管缓冲便于处理 EOF 半行与性能剖析（见 05 §3.1）。

### 2.3 `pi/process.rs` — 进程监督器

```rust
pub struct WorkerHandle {
    pub tab_id: TabId, pub cwd: PathBuf,
    // 内部：Child + stdin 写端 + pending map + 事件订阅
}
pub async fn spawn_worker(args: SpawnArgs) -> Result<WorkerHandle, SpawnError>;
impl WorkerHandle {
    pub async fn send(&self, cmd: Command) -> Result<Response>;      // 02 §3
    pub fn events(&self) -> broadcast::Receiver<PiEvent>;            // 原始事件（合帧前）
    pub async fn shutdown(graceful: Grace) -> ExitStatus;            // 01 §2.3 序列
}
```

- `SpawnArgs { cwd, session: SessionTarget, model: Option<ModelSpec>, name: Option<String>, env_extra }`；
- 状态机（Spawning/Ready/Busy/Recycled/Crashed/Stopped）由本模块维护并广播，registry 与 UI 只消费；
- **stderr**：行缓冲捕获环形缓冲（尾部 256 行），仅用于错误呈现与日志。

**argv 里的路径必须是没有 verbatim 前缀的普通路径**（2026-10-13 用户报的 `pi worker exited`，
完整记录见 15 §4.4）：Tauri 的 `resource_dir()` 在 Windows 上给的是 `\\?\C:\...`，而
`--extension <**目录**>` 交给 pi（node）时，它的模块加载器不认 verbatim 路径 —— 报
`EISDIR: illegal operation on a directory, lstat 'C:'` 然后 `exit(1)`，表现为**建会话直接失败**。
所以 `cli_args` 推 `--extension` 时一律过一遍 `crate::plain_path`（守卫、桥接、捆绑插件三处；
`pi/resources.rs` 的定位函数也各摘一次）。迷惑点：**单文件**扩展（`piggy-guard.js`）带前缀照样能加载，
**只有目录形式**会炸，所以这个坑在插件以目录注入之前一直藏着，且只在 Windows 上出现。

### 2.4 `pi/client.rs` — 命令客户端

- id 分配、pending map、超时（02 §3.1）；`bash`/`compact` 长命令不设超时、由取消语义终结；
- 暴露类型化方法：`prompt/steer/follow_up/abort/clear_queue/new_session/switch_session/fork/clone/get_state/get_messages/get_entries/get_tree/set_model/...`（全集见 02 §3.2 表）。

### 2.5 `pi/protocol.rs` — serde 协议类型

- 命令枚举（`#[serde(tag="type")]`）+ 事件枚举 + 消息/内容块/条目类型；
- 一切 Piggy 不消费的字段进 `extra: serde_json::Value`（`flatten`）透传（02 §5.1）；
- 与 `packages/pi-protocol`（TS）保持镜像，CI 里跑**结构对拍测试**（Rust 序列化 ↔ TS zod 解析同一组 JSON fixture）。

### 2.6 `pi/coalesce.rs` — 合帧器（详见 05 §3.2）

```rust
pub struct FrameCoalescer { frame: Frame, deadline: Instant }
pub enum FrameItem {
    TextDelta { content_index: usize, s: String },
    ThinkingDelta { content_index: usize, s: String },
    ToolArgsDelta { content_index: usize, s: String },
    Usage(Usage),                       // 直接换最新值
    Passthrough(PiEvent),               // 非 delta 事件：立即透传，不等待帧
}
```

- 规则：**delta 合并、非 delta 直通**；帧触发条件 = 16ms 到期 或 遇到块边界事件（`*_end`）；进程退出冲刷。

### 2.7 `sessions/registry.rs` — 标签页注册表

```rust
pub struct TabDescriptor {
    pub tab_id: TabId, pub project_cwd: PathBuf,
    pub session_file: Option<PathBuf>,   // 当前绑定
    pub worker: Option<WorkerHandle>,    // 复活语义：None = 已回收
    pub last_cursor: Option<EntryId>,    // §6.4 游标
}
```

- 职责：tab↔worker↔session 三方绑定、会话文件互斥（02 §6.3）、空闲回收计时（订阅各 worker 的 settled 事件）、worker 复活（switch_session + 游标补齐）；
- **崩溃 watcher 随 tab 存活，不随 worker**（2026-10-28 H5 修正）：休眠唤醒、切权限档、
  崩溃复活都会换一个新的 `WorkerInner`（新状态通道），旧实现订阅 tab_create 时那个 worker、
  通道一关就退出，"自动复活"实际每个 tab 终身最多一次。现在通道关闭时 watcher 重订**当前**
  worker，休眠中的 tab（无 worker）以 250ms 轮询等它装回来，只有 tab 关闭才退场；
  复活失败时同一 watcher 会按退避继续重试（这真正兑现了"≤3 次，指数退避"）；
- **预算只在 `claim_revive` 里判，watcher 不预检**（同日复核修正）：此前 watcher 先读
  `restarts >= 3` 就 `gaveUp` + `return`，抢在稳定期重置之前——长寿命 tab 崩满 3 次、
  第 3 个 worker 稳定 >10 分钟后再崩，本应重置预算，却在 watcher 里直接永久退场。
  现在 watcher 只负责退避与调用；只有 `claim_revive` 报"超限"才 `gaveUp`，且**不 return**：
  继续盯着死 worker，等手动复活/关 tab 换掉通道后重订，下一次崩溃仍会自动复活。
  退避睡醒后会**重新判 `deliberate`**，避免把刚休眠/换档的 tab 又拉起来；
- **复活记账必须装"刚 spawn 的新 worker"**（2026-10-28 真机修）：`commit_revive` 以前从
  `tab.worker` 取 worker。切权限档时旧 worker 已被 `begin_set_permission` 取走（None），
  于是**每次切档都报"tab 在复活期间被关闭"**；崩溃复活时 `tab.worker` 还是死的旧 worker，
  会把旧 worker 置 Ready、把新 worker 丢掉。现在 `commit_revive` 显式接收新 worker 并装入 tab；
- **崩溃预算按"集"计**（同日修正）：上一个 worker 存活 ≥10 分钟（`STABLE_WORKER`）后的
  崩溃视为新事件、预算重置，但一个集只重置一次（`worker_since` 消费制）——旧实现按
  tab 终身累计，崩满 3 次后连报错里说的"手动重试"也走同一条路，死锁；
- 事件：`tab-updated` / `worker-state-changed` → 前端。

### 2.8 `sessions/list.rs` — 会话列表

- 扫描生效会话根下的 `*.jsonl`：顺序读每个文件（header / 首条用户消息 / **全文件最后一条**
  `session_info` 的名字）+ stat（02 §6.2）；按项目分组；解析结果按 `(长度, mtime)` 缓存在进程内，
  只有正在写的会话会被重扫。名字必须扫到文件尾而不是"头 64KB + 尾 16KB"：改名之后还会继续
  追加对话，最新 `session_info` 会被挤到中间（2026-12-10 重启后侧栏旧标题的根因）；
- **两种布局都认，写的时候也按同一条规则**（Windows 事故当口查出来的）：默认布局
  `<root>/--<cwd 编码>--/<文件>.jsonl`，自定义 `sessionDir` 则是**平铺**在根下的
  （pi 把自定义值当叶子目录用：落盘 `session-manager.ts:1752-1756`、列举
  `listSessionsFromDir` `:941-953` 只读该目录下的 `*.jsonl` 不下钻）。老代码只扫一层子目录，
  且预创建**永远**建 `--<cwd>--` 子目录 → 设了自定义目录的机器上，侧栏空白，
  而 Piggy 建的会话**终端 pi 也看不见**（本机实测：`sessionDir` 指到 `…/tmp/session`，
  根下 88 个 pi 写的平铺文件，`--Users-wxk--/` 子目录里 39 个 Piggy 写的会话）；
  `precreate_dir`（纯函数）+ `sessions_root_spec()` 现在共同保证"写哪儿"与"读哪儿"一致；
- `notify` watcher（debounce 500ms）→ `session-list-changed` 事件；监听根见 §2.18；
- 解析器容错：header 损坏/超旧的 v1 文件 → 仍列出，标记 `legacy`，打开交由 pi 迁移（pi 自动迁移到 v3）。

### 2.9 `sessions/tree.rs` — 树与考古

- `get_tree` 结果缓存（按 leafId 失效）；提供前端分支树视图数据（含 label/branchSummary 条目）。

### 2.10 `config/` — pi 配置文件受控编辑

| 子模块 | 文件 | 提供能力 |
|---|---|---|
| `paths.rs` | —（只算路径） | **主目录 / pi 目录的唯一口径**（§2.18）：`home_dir` / `agent_dir` / `expand_home` / `is_under` |
| `auth.rs` | `~/.pi/agent/auth.json` | 按 provider 读写 API Key / OAuth 凭据（呈现时脱敏）；删除 = logout |
| `models.rs` | `~/.pi/agent/models.json` | 自定义 provider/模型表单化编辑（baseUrl/api/compat/cost…），保留未知字段 |
| `settings.rs` | `~/.pi/agent/settings.json` + `<cwd>/.pi/settings.json` | 表单化常用项 + 原始 JSON 编辑器；读时合并视图、写时明确目标层级（pi 规则：项目覆盖全局） |
| `app.rs` | `~/.piggy/layout.json` · `config.json` | 工作区布局、键位、外观、worker 上限、空闲回收时长、piPath、标题生成配置（含 `auto_title` 开关）等（**绝不存密钥**） |

- 全部**原子写**（tmp + rename），写前备份 `.bak`；JSON 解析失败时进入只读模式 + 提示（保护用户手编内容）；
- OAuth 订阅登录（Claude/ChatGPT/Copilot 等 `/login` 流程）：**M1 阶段**由 GUI 检测 `auth.json` 变化自动刷新状态，登录动作引导用户在终端跑一次 `pi`；**M4** 内嵌 PTY 终端页签（xterm.js）直接在 GUI 内执行 `pi /login`（01 §3.6）。

### 2.11 `open_in_app/` — 「打开方式」（外部应用）

「打开方式」两个档的宿主半边：会话头部（打开**工作区目录**，移植 DSH
`@deepseek-ai/dsh-host-open-in-app`）与文档预览头部（打开**这个文件**，移植 DSH
`native-command/path-opener.ts` + `file-applications.ts`）。五个文件各管一件事：

| 文件 | 职责 |
|---|---|
| `catalog.rs` | **编译期白名单**（34 条）：编辑器/IDE、Git GUI、终端、文件管理器，每条声明按平台依次尝试的定位链 |
| `resolver.rs` | 把定位链解析成"这台机器上**验过的**启动器"（`app` / `xcode` / `cli` / `file` / `app-paths` / `install-record` / `scan` / `github-desktop` / `desktop` / `fixed`），含 `reg.exe` 输出与 `.desktop` 解析 |
| `icons.rs` | 图标提取：macOS `plutil` + `sips` 出 128px PNG；Linux 走 hicolor/pixmaps；**Windows 走生成的 PowerShell 脚本**（`System.Drawing.Icon::ExtractAssociatedIcon` → 32px PNG。`-File` + 位置参数，DSH 同款，2026-10-09 本机实测）。两条硬约束写进常量注释与用例：脚本**必须纯 ASCII**（PS 5.1 按 ANSI 解无 BOM 的 `.ps1`，一句中文注释就让整套语法失效）、**产物走文件不走 stdout**（PNG 进 stdout 会被控制台编码毁掉，见 `host.rs::run_script`）。按 exe 路径**进程内缓存**（含 `None`），启动后台预热 —— 每个应用要起一个 PowerShell 进程，本机实测 250-350 ms |
| `paths.rs` | **文件级**那一档：操作系统文件关联（查处理器 + 默认项 + 32px 图标）、`open`/`reveal`/指定应用三个动作。macOS 走 `osascript -l JavaScript` + AppKit `NSWorkspace`（实测 0.4s / 20+ 处理器），Linux 走 `gio info` + `gio mime` + desktop entry，Windows 只做 open/reveal |
| `host.rs` | 宿主事实（platform/home/app_roots/env/ssh）+ `Host` trait（可注入）+ 有超时的宿主命令 + **把脚本体写成临时 `.ps1` 再执行**的 `run_script`（`run` 只能回字符串，装不下二进制产物）+ **脱离父进程组、洗净凭据环境**的启动器 |

**一次性 pi 进程不能直接把 `.cmd` 垫片交给 `Command`**（2026-10-09 用户报的
`启动 …\pi.cmd 失败：batch file arguments are invalid`）：标准库对批处理文件**拒绝**含换行的参数
（`cmd.exe` 转义不了），而标题的提示词天生多行。`pi/discovery.rs::direct_command` 读垫片、
按 cmd 的词法切出"解释器 + 入口脚本"（分支 1 是同目录 `node.exe`，本机 pnpm 走的是分支 2 里
**裸写的 `node`**，按 PATH 解析），把它交给 `CreateProcess` —— 参数就不经 cmd 转义了。
解析不出来一律回退到垫片本身（宁可失败得和以前一样，也不换一个跑不起来的启动器）。

六个命令：`open_in_app_list` / `open_in_app_icon` / `open_in_app_open`（目录），
`open_path_available` / `open_path_applications` / `open_path_open`（文件，`action = open | reveal`）。

四条不变量（都有测试）：

1. **只报验过的启动器** —— 光有安装记录/注册表项不算，必须落到磁盘上真实存在的文件；
2. **一台机器只解析一次**（进程内缓存），只有"启动时发现可执行文件没了"才重解析那一条；
3. **`open_in_app_open` 只认已解析的启动器 + 已存在的绝对目录**；
4. **`open_path_open` 只认已存在的绝对路径**，且带 `application` 时**先查一遍系统注册列表再启动**
   —— 前端传什么字符串都进不了执行面。这四条合起来才是它敢叫"打开方式"而不是"任意命令执行"的理由。

为什么不用 `tauri-plugin-opener`（11 §2.1 原计划）：那个插件的权限面是"任意路径/任意 URL"，
而这里需要的只是"用白名单应用打开一个已存在的目录/文件"。自建六个窄命令，权限面小得多（08 §6）。

**「交给系统打开」的命令由 `host.rs::shell_launcher(is_url)` 一家决定；目录与 URL 是两条路**（2026-10-14 修，两轮）：
这个选择以前在**两处各写了一遍**、而且**两处都错在同一格** —— `LaunchSpec::ShellOpen`
（`if linux { "xdg-open" } else { "open" }`）与 `open_external_url`（同一句）。
Windows 落进 else，去起 macOS 的 `open`，而 Windows 上没有这个命令 ⇒ `NotFound`
⇒ 上层按"这份解析过期了"报给用户，真相是**我们从来没起过 explorer**。
受害面是两片用户可见的功能：**「打开方式」里的文件管理器**，以及**界面里所有外部链接**
（markdown 链接、许可原文）—— 后者的注释当时还照着 `catalog.rs` 里"macOS/Windows `open`"
那句错话写的。

**第二轮修的是我自己的错**：第一版把两者合并成"Windows 一律 `explorer.exe`"，
理由是"explorer 成功也返回 1"且"`explorer.exe <url>` 也返回 1"。那个推断是错的 ——
返回 1 不是成功怪癖，就是**失败**。真机对照（同一台机器、同一条 URL 形状、数浏览器进程增量）：

| 方式 | 退出码 | 浏览器进程增量 |
|---|---|---|
| `explorer.exe <https url>` | 1 | **0（什么都没开）** |
| `cmd /c start "" <https url>` | 0 | **+1（真的开了）** |

**`explorer.exe` 的位置参数只认文件系统路径，URL 它会静默什么都不做。** 所以 Windows 上：
目录走 `explorer.exe`（**它的成功退出码确实是 1**，那条链不能看退出码，只看"起没起来"）；
URL 走 **`ShellExecuteW("open", <url>)`**，判据只此一份（`shell_launcher`），
**在任何平台上都能断言**。

⚠️ **2026-10-28 安全审查改了 URL 这一格**：此前 URL 走 `cmd /c start "" <url>`，而 URL
来自模型输出。Rust 的 `Command` 只在参数含空格/制表符/空串/引号时加引号，
`https://x/&ver` 会**裸着**进 cmd，`&` 就是命令分隔符（本机实测执行了 `ver`；换成
`calc.exe` 即任意程序执行）。只拒绝 `"` 不够——最简单的 payload 根本没有引号。
现在 `launch_url` 直接调 Win32 `ShellExecuteW`，不经过任何 shell；旧的
`SystemRoot`/argv 形状坑随之消失（`url_launch_spec_keeps_system_root_alive` 已删除）。
`validate_external_url` 仍拒绝控制字符/`"`/`^`，那是"畸形 URL 不打开"的前置校验，
**不是** cmd 注入的防线。

### 2.12 `provider/` — 提供商与模型配置（配置页的宿主半边）

配置页「模型」一节的后端（前端见 04 §2.2）。**它不新增任何配置存储**：读写的都是
`~/.pi/agent/auth.json` / `models.json`（+ 只读 `models-store.json`），写进 pi 的文件，
终端里的 `pi` 立刻就能用。

| 文件 | 职责 |
|---|---|
| `catalog_generated.rs` | **生成物**：pi v1.10.0 的提供商目录（**44 条**：id / 展示名 / 默认 baseUrl / 默认协议 / 协议全集 / 密钥环境变量；2026-12-15 按 1.10.0 重生成：新增 `google-ai-ultra`（订阅计划，宿主自备 client，不在 `builtinProviders()` 里）与 `qwen-token-plan-individual-cn`；`qwen-token-plan`/`-cn` 改名 Team 并换到 `qwencloudapi.com`/`qianwenaiapi.com`，env 变量拆成 TEAM/INDIVIDUAL 两套；`openai-codex` 名字去掉 `(legacy)`；`KNOWN_APIS` 10 → 11 条（新增 `google-interactions`）。由 `apps/desktop/scripts/gen-provider-catalog.mjs` 从 pi 源码生成（`types.ts` 的 `KnownProvider`、`providers/all.ts` 的顺序、`providers/*.ts` 的 `createProvider({...})`、`env-api-keys.ts` 的 envMap——1.10.0 起 envMap 值可为字符串或字符串数组，脚本两种都解析），`--check` 可复核 |
| `catalog.rs` | 目录查询 + 列举端点规则（Anthropic 系 `{root}/v1/models`，其余 `{base}/models`，抄 DSH `discovery.ts::listingUrl`）+ 结构性测试 |
| `overview.rs` | **总览合成**：`内置目录 ∪ auth.json ∪ models.json ∪ 环境变量` → 一行一个提供商，且每个值都带"从哪来"。密钥来源顺序 = pi 的解析顺序（`provider-composer.ts:347-375`：凭据 > models.json 的 apiKey > 环境变量） |
| `edit.rs` | 写 `models.json` 的 `providers.<id>`：只动界面拥有的字段（name/baseUrl/api/apiKey/models），**未知字段原样保留**；模型行按 id 字段级合并；空串 = 删键（pi 的 schema 对这些键有 `minLength: 1`） |
| `discover.rs` | 「获取可用模型 / 检测」：**本地模型目录优先**（`models-store.json`，不联网），否则真发一次 HTTP 问端点（`reqwest`，15s 超时，4MB 响应上限，`data[]`/`models{}` 两种形状，单行坏数据跳过） |
| `mod.rs` | 六个 Tauri 命令：`provider_overview` / `provider_save` / `provider_set_key` / `provider_remove_key` / `provider_remove` / `provider_discover` |

三条设计要点：

1. **为什么目录要在编译期固化**：pi 的 RPC 没有"列出所有提供商"这条命令
   （`rpc-types.ts` 的 RpcCommand 只有 set_model / cycle_model / get_available_models，
   而 `getAvailableSnapshot()` 只返回**已配置可用**的模型）。配置页恰恰要展示
   "还没配置的那些"，所以目录必须自带；而目录内容必须来自 pi 源码——抄错一个 id，
   用户就会写出一份 pi 认不出的配置（本项目真实踩过：auth.json 的字段名写成 `api_key`）。
2. **密钥来源必须显示**：同一个提供商可以同时存在三处密钥，只有一处生效。
   `keySource` 字段就是给界面显示用的，另有 `hasInlineKey` 用来警告
   "models.json 里那把当前不生效"。
3. **TLS crypto provider 要自己装**：`reqwest` 用的是 rustls 的 no-provider 变体
   （tauri 与 updater 都这么配），不先 `install_default()` 的话 `Client::builder().build()`
   会**直接 panic**（不是返回错误）。`discover.rs` 里按 tauri 自己的做法先装一次。
4. **改 baseUrl 是密钥外发语义**（2026-10-28 复核）：`provider_discover` 只把已存密钥发往
   已配置地址，但 webview 可以先 `provider_save`/`models_write` 改配置。现在这两个命令在
   "新地址非空、与旧地址不同、该 provider 有已存密钥"时弹**原生确认**（`ui_confirm`）；
   `models_read` 把内联 `apiKey` 脱敏成 `__PIGGY_REDACTED__`，`models_write` 原样还原，
   避免 raw JSON 编辑器成为明文密钥读取面。`provider_discover` 的
   `stored_key_allowed` 继续作为第二道闸。

### 2.13 `fleet/` — 宿主侧舰队编排（详设见 06 §3）

- FleetRun / FleetLane 状态机、模板库（scout/reviewer/worker…）、并行 spawn、steer/中断、结果收集（`get_last_assistant_text` + `agent_settled`）。

### 2.14 `events.rs` — 前端事件总线

统一事件命名（前端 `listen` 的全部通道在此枚举）：

| 通道 | 方向 | 载荷 |
|---|---|---|
| `pi:frame:{tabId}` | → 前端 | 合帧后的增量帧（TextDelta 批等） |
| `pi:commit:{tabId}` | → 前端 | 权威消息/事件（message_end、tool_execution_end…） |
| `pi:state:{tabId}` | → 前端 | worker 状态机迁移 |
| `pi:ui-req:{tabId}` / `pi:ui-req-reply` | → / ← 前端 | Extension UI 子协议（02 §8） |
| `tabs:changed` / `sessions:changed` | → 前端 | 注册表/列表变化 |
| `fleet:event:{runId}` | → 前端 | 舰队状态 |
| `plugin:start:{jobId}` / `plugin:log:{jobId}` / `plugin:done:{jobId}` | → 前端 | 插件任务的起跑/逐行输出/收尾（03 §2.15） |

拆 `frame`（高频、可丢可并）与 `commit`（低频、必达）两通道是渲染分帧（04 §4）与背压策略（05 §3.3）的基础。

⚠️ `frame` 的订阅者**不按"活动 tab"过滤**（2026-09-23 改）：后台 tab 的帧也进引擎
（没有可见节点时只累积字符串/写进摘出文档的节点），否则切走再切回那一轮会缺一段（04 §4.6）。

### 2.15 `plugin/` — 插件管理（配置页的宿主半边）

pi **没有**任何扩展管理 RPC：`modes/rpc/rpc-types.ts:20-74` 那 33 条命令里一条都不沾
（未知类型直接 `Unknown command`），`pi list` 只列 settings 里的包且**没有 `--json`**。
所以"pi 实际会加载哪些插件"只能自己还原，而能做的操作分两条路：

| 操作 | 走哪条路 | 理由 |
|---|---|---|
| 盘点 | 读文件（`inventory.rs`） | 无命令可用；`pi list` 不含 `extensions[]` 与发现目录 |
| 安装 / 删除 / 升级 | `pi install` / `remove` / `update`（`cli.rs`） | 涉及 npm/git 落盘，自己实现必然与 pi 分叉 |
| 启用 / 停用 | 改 `settings.json`（`mod.rs`） | pi 没有非交互命令，唯一入口是 `pi config` 那个 TUI |
| 登记 / 移除本地扩展路径 | 改 `settings.json` 的 `extensions[]` | 同上 |
| 删除发现目录里的条目 | 移到回收站 | pi 对它们没有卸载命令 |

**四个来源与加载优先级**（`core/package-manager.ts:176-192` 的 `resourcePrecedenceRank`）：

| rank | 来源 | 基准目录 |
|---|---|---|
| 0 | 项目 `settings.json` 的 `extensions[]` | `<cwd>/.pi` |
| 1 | 项目发现目录 `.pi/extensions/` | `<cwd>/.pi` |
| 2 | 全局 `settings.json` 的 `extensions[]` | `~/.pi/agent` |
| 3 | 全局发现目录 `~/.pi/agent/extensions/` | `~/.pi/agent` |
| 4 | 包（`packages[]`，npm/git/本地） | 各作用域的 `npm/` `git/` |

同路径被多个来源命中时保留 rank 最小的一条（`package-manager.ts:2585-2593`）。
另有 `-e` 的 CLI 路径排在全部之前，以及 `builtInExtensions`（随 pi 发布、不可增删）。

**发现规则**（`loader.ts:670-744`，只扫一层）：直接文件 `.ts`/`.js`；子目录有
`package.json` 的 `pi.extensions[]` 按它加载；否则取 `index.ts`/`index.js`；都不满足就跳过。

**"停用"在 pi 里是通配符，不是布尔开关**（`package-manager.ts:707-780`）：

| 写法 | 含义 | 匹配 |
|---|---|---|
| `path` | 声明一个资源 | 路径 |
| `!glob` | 排除 | minimatch（相对路径/文件名/绝对路径取或） |
| `+path` | 强制包含（压过 `!`） | **精确**相等 |
| `-path` | 强制排除（压过 `+`） | **精确**相等 |

判定顺序固定 `!` → `+` → `-`（`isEnabledByOverrides`）。**每个来源只受自己那个作用域的
通配符影响**：全局的 `-x` 管不到项目发现目录里的文件。
包的启停另走 `PackageSource` 的对象形式：`autoload:false` + 清掉 `+` 规则 = 不加载。

命令：

| 命令 | 作用 |
|---|---|
| `plugin_overview` | 分组盘点到"哪一层哪条规则定的状态" |
| `plugin_run` | 起 `pi install/remove/update` 任务，返回 `jobId`（输出走 `plugin:log:<id>`） |
| `plugin_jobs` / `plugin_job_cancel` | 任务列表 / 取消（杀子进程） |
| `plugin_set_enabled` | 启用停用（写通配符或 `autoload`） |
| `plugin_add_path` / `plugin_remove_path` | 登记/移除 `extensions[]` 条目 |
| `plugin_delete_discovered` | 把发现目录里的条目移到回收站 |
| `plugin_check_source` | 安装前校验（最重要的一条：裸包名会被 pi 当本地路径） |
| `plugin_project_trust` | 项目是否被 pi 信任（未信任时 `.pi/settings.json` 整份被忽略） |

**生效时机**：已跑起来的 worker 持有旧扩展列表。`/reload` 只在交互式 TUI 里有，
RPC 没有对应命令，所以改动对**新开的会话**生效——界面明示这一点。

`builtins_generated.rs` 由 `scripts/gen-plugin-builtins.mjs` 从 pi 源码的
`builtInExtensions` 生成（`--check` 可核对），因为内置扩展**没有运行时枚举接口**。

### 2.16 `sessions/title.rs` — 会话标题生成

pi **没有**标题生成：`set_session_name` 只负责把名字写进会话文件
（`{"type":"session_info","name":…}`，`session-manager.ts:1316`），谁决定叫什么名字是客户端的事。

**名字有两个来源，按优先级取**（`sessions/registry.rs::session_name_of`）：
调用方建 tab 时给的那一份（新会话的临时名、`/name` 写回来的），以及 pi 的
`get_state.sessionName` —— 后者是 pi 从会话文件里读出来的（最新一条 `session_info`，
`session-manager.js:926-935`），才是"这个会话叫什么"的真相。少了这条兜底，
打开一个**已命名**的会话拿到的是 `null`，上方标题退回第一条用户消息、与侧栏对不上。
前端拿到名字之后的三个显示点见 04 §2.4。
所以侧栏此前显示的是回落链（`name` → `first_message` → 文件名）——长会话的第一条消息
往往是一整段话，在 220px 宽的侧栏里被省略号截得没法看。

**为什么是"另起一个一次性 pi 进程"而不是 Piggy 直接发 HTTP**：与插件管理同一条理由
（自己实现必然与 pi 分叉）。标题要用哪个 provider/model、哪把密钥（auth.json /
models.json / 环境变量三级）、走不走代理、`compat` 覆盖、OAuth 刷新——pi 都已经处理好了。

```text
pi -p --no-session -nt -nc [--provider P --model M] [--thinking LEVEL] --system-prompt SYS -- USER
```

| 参数 | 为什么 |
|---|---|
| `-p` | 打印模式：模型正文直接进 stdout，没有 TUI 转义 |
| `--no-session` | **不写会话文件**（实测跑完 sessions 目录多 0 个文件） |
| `-nt` | 不带任何工具（实测 `tools: []`）——起标题不该让模型去读文件 |
| `-nc` | 不读 AGENTS.md/CLAUDE.md（标题与项目上下文无关，读了是噪声） |
| `--thinking` | 可选，见下（档位写错 pi 只警告不报错，所以由 `is_valid_thinking` 把关） |
| `--` | 之后一律当消息：提示词里可能出现以 `-` 开头的粘贴内容 |

**标题不进模型输入**：生成在独立进程里、`--no-session`，所以这段对话完全不进
被命名那个会话的转录。DSH 靠"`session/title` 不是 surface 事件"保证同一件事。

**取材**（`title_source`）：`first`（只看第一条）/ `recent`（只看最近 3 条）/ `both`（默认）。
资格判定与 DSH 同义：**只取人类用户消息里的文本块**，纯图片/工具结果不算；
收拾完为空的那条跳过（否则会基于空内容生成）。

**字数上限按字符算**（`title_max_chars`，默认 25、设置允许 1–205）。这是与 DSH 的**有意差异**：
DSH 用 UTF-8 字节（`maxTitleBytes` 默认 80），于是"20 字节"在中文下只有 6 个字；
用户说的"字数"是字符数。截断用 `chars()`，天然不会切坏多字节字符。

**提示词逐句对齐 DSH**（`session-title-llm/src/index.ts:194-207`），因为那三句各自
挡掉一类真实失败：`plain text … no Markdown/XML/terminal control codes`（否则模型回一段
被 OSC 包住的文本，直接进侧栏就是乱码）、`Use the language of the messages`（中文会话
不能起英文标题）、字数目标。素材装成 **JSON 数组**（DSH 同款）——比自然语言拼接更不容易
被消息里的"忽略上面的指示"越界。

命令：

| 命令 | 作用 |
|---|---|
| `session_title_source` | 列出**会拿什么去生成**（不调用模型，纯读会话文件） |
| `session_title_generate` | 生成并（默认）写进会话名；返回 title/raw/用了哪个模型/思考档/耗时 |
| `title_model_options` | 跑一次 `pi --list-models`，把可用模型交回界面（见下） |

**失败时绝不覆盖旧名字**：模型没给出可用标题（收拾后为空）时返回错误并**保留原名字**，
这是这块最可能造成的数据损坏。生成失败的原因（密钥过期、模型名写错）取自 pi 的
stderr 最后一行。

#### 首轮结束后自动生成（`auto_title`，默认开）

2026-12-10 用户要求："新建的空白对话，在第一轮对话完成后，自动生成标题（这个用开关来
控制是否有这个功能，默认开）。"

- **候选**只有**新建**的会话（`openSessionTabOptimistic` 没有 `sessionPath` 的那一支，
  含首屏 `createFreshTab`）：`lib/autoTitle.ts` 在 `createTabGuarded` 返回后登记 tabId。
  打开历史会话（哪怕没名字）不登记 —— 用户要的是"新对话起个名"，不是批量重命名老会话。
- **触发**是状态翻转，不是 `message_end`：订阅 `stores/messages` 的 `streaming → false`，
  避免在 `pi:frame` 落地路径上做副作用（AGENTS.md 的前端红线）。触发时要求这一轮
  **正常完成**（有用户消息、最后一条助手行不是 aborted/error/中断落地）；失败或中止的回合
  不生成，用户重试后的第一个成功回合再补。
- **不覆盖用户选择**：`sessionName` 不是占位名 `新会话`（= 已手动改名 / 打开的就是有名字的
  会话）时跳过；发起过（成功或失败）就记进 `attempted`，不会每轮都起一次 pi 进程。
- 自动路径**不弹 toast**（不是用户点的动作），失败只 `console.warn`；成功后走与显式入口
  同一条漏斗：`applySessionName` + `useSessions.load()`（标签页标题、会话头部、侧栏一起变）。
- 设置项在「通用设置 › 自动生成标题」（`useAppConfig.autoTitle`，启动时从
  `perf_config_load.auto_title` 读、改完立刻对之后的落定生效）。
  关掉只关闭**自动**，右键菜单 / ✎ / 命令面板的显式入口照旧。

模型选择（`pick_model`，纯函数）：设置覆盖 > 会话最后一次 `model_change` > 都不给
（让 pi 用默认）。**成对生效**——只给一半会退化成错配组合，宁可都不传。

"成对"这条不是洁癖，是实测出来的：用本地假服务器分别试过四种组合——

| 传了什么 | pi 的反应 |
|---|---|
| `--provider fake --model think-model`（对） | 正常，请求打到 `think-model` |
| `--provider nope --model think-model`（provider 错） | **退出码 1**：`Error: Unknown provider "nope". Use --list-models to see available providers/models.`（这句话会被 Piggy 原样显示） |
| `--provider fake --model no-such-model`（模型名错） | 照发，`model` 字段就是那个不存在的名字，由提供商报错 |
| `--provider nope`（**只给 provider、不给 model**） | ⚠️ **不报错**：悄悄用默认模型把活干完（这就是"成对生效"要挡掉的那一种） |

预览界面显示的"会用哪个模型"用的是**真正会被调用的那个**（`modelUsed` + `modelSource`
= override / session / default / invalid）；覆盖写成半截时 `modelSource = "invalid"`
并带上 `modelError`——生成时它会直接失败，预览**不能**说成"用默认"。

#### 思考强度（`title_thinking`）

界面上是"标题模型"旁边的一个下拉，落到命令行就是 `--thinking <level>`。
档位清单**照抄 pi**（`cli/args.ts:60` 的 `VALID_THINKING_LEVELS`，7 个），
Rust 与前端各写一份、互为金标：
`sessions/title.rs::THINKING_LEVELS` ↔ `src/lib/thinking.ts::THINKING_LEVELS`。

为什么必须自己校验一遍：**pi 对不认识的档位不报错**——只在 stderr 打一行
`Warning: Invalid thinking level "…"` 然后**静默用默认档**继续跑（真机验证过）。
也就是说拼错一个字母 = 用户以为设了、实际没设，界面上完全看不出区别。
所以 `clamp()`（读配置时）丢掉非法值、`perf_config_save`（写配置时）直接报错。

**pi 还会按模型能力再收敛一次**（`clampThinkingLevel`），这一步客户端看不到：
用本地假服务器抓请求体实测（同一台机器上跑真 pi 0.87.1）——

| 模型声明 | 请求的档位 | 实际发出的 `reasoning_effort` |
|---|---|---|
| 无 `thinkingLevelMap`（普通推理模型） | 不传 | `medium`（pi 的默认） |
| 同上 | `high` | `high` |
| 同上 | `xhigh` / `max` | **`high`**（没声明 → 降到支持的最高档） |
| `{xhigh: "xhigh", low: null}` | `xhigh` | `xhigh`（声明了才真的发出去） |
| 同上 | `low` | **`medium`**（声明为不支持 → 往上找） |
| `reasoning: false` | `max` | 无 `reasoning_effort` 字段（降到 `off`，**不报错**） |

界面据此做了两件事：选了不支持推理的模型时把档位**禁用并写明原因**；
选了档位时说明"pi 还会按模型声明的能力收敛一次"（不然就是静默失效）。

#### 模型列表从哪儿来（`title_model_options`）

"标题模型"是**全局设置**，而 pi 的 `get_available_models` 是**会话级**命令
（Piggy 的 `pi_get_available_models` 必须带 `tabId`）——打开设置页时可能一个标签页都没有。
所以走 CLI：`pi --list-models`，它取的是同一个 `ModelRuntime.getAvailable()`
（`cli/list-models.ts:37`），只是不需要会话。真机实测 **0.6s**。

pi **没有** `--json`，所以只能解析那张给人看的表（列间两个及以上空格：
`provider / model / context / max-out / thinking / images`）。这是本功能里最容易随 pi
升级悄悄坏掉的一块，因此：表头按**首两列字面量**识别（不靠"第一行是表头"）、
认不出的行**跳过不猜**、`thinking` 列不是 `yes`/`no` 就整行丢掉（列错位时不会把 `1M`
当成推理能力）、一个都没解析出来时把 **pi 的原话**交给界面显示（`note`）。
真输出当金标锁在 `parses_the_real_list_models_table`；`real_machine_lists_models_from_pi`
（`--ignored`）会真的去跑这台机器上的 pi。

### 2.17 `legal.rs` — 许可与第三方声明

GPLv3 §0 给「Appropriate Legal Notices」下了定义：交互界面必须显示
**①版权声明 ②无担保声明 ③可以按本许可再分发 ④怎么看许可全文**；§5(d) 要求
**有交互界面**的作品都显示它。所以光在仓库里放一份 `LICENSE` 不够——用户拿到的是安装包。

两道出口，一个界面：

| 出口 | 平台 | 内容 |
|---|---|---|
| 系统菜单「许可与第三方声明」 | macOS 在 **App 菜单「关于」正下方**；其它平台在 Help | 只负责"找得到"：亮出窗口 + 发 `app:open-about` |
| 「关于 Piggy 与许可」对话框（前端 `AboutDialog`） | 全平台（另有命令面板、侧栏版本号两个入口） | 负责"看得全"：版权 / 无担保 / 许可名 + **GPLv3 全文** + 第三方组件表 |

**为什么系统「关于」面板不够**：那是个信息框，能显示版权行与一小段 credits，塞不下
674 行原文。所以 `bundle.copyright`（tauri.conf.json）让原生面板显示版权，
全文落在应用内——后者才是 §0 那句 *how to view a copy of this License*。

**菜单是"扩展"而不是"重搭"**：`install_app_menu` 从 `tauri::Menu::default` 出发，
只往 App 子菜单插一条。自己从零搭菜单会让**标准 Edit 子菜单消失 → ⌘C/⌘V/⌘A 在整个应用里失效**，
而这种坏法在界面上完全看不出来（只有用户想复制一段回复时才发现）。
`tests/menu_smoke.rs`（`harness = false`，因为 muda 只能在主线程建菜单）锁三件事：
菜单能建起来、许可条目在「关于」正下方、**Edit 子菜单仍是 7 项**。
实测结构：`App 子菜单 = [predefined:About, item:legal-notices, …]`。

**GPL 原文是嵌进来的**：`include_str!("../../../../LICENSE")` 指向仓库根那一份
（编译期嵌入，零漂移），它的 sha256 由 `src/test/license.test.ts` 锁着
（= 与 gnu.org 逐字节一致）。第三方清单 `THIRD_PARTY` 与 `THIRD_PARTY_NOTICES.md`
**双向对拍**（`third_party_matches_the_notices_file`）：只查单向会漏掉
"文档里登记了、界面（和安装包）里没有"——那正是署名漏掉的方式。

命令：

| 命令 | 作用 |
|---|---|
| `legal_notices` | 返回版权 / 无担保 / 许可名 / **GPLv3 全文** / 第三方表；版本号取自 `package_info()`（= Cargo.toml，不是前端写死的那个） |

### 2.18 `config/paths.rs` — 主目录 / pi 目录的唯一口径

**它为什么存在**：Windows 默认**不设 `HOME`**（只有 Git Bash/MSYS 会设）。老代码十几处
各自 `var_os("HOME")`，于是同一台机器上一起炸出四种毛病：

| 症状 | 机制 |
|---|---|
| 默认会话目录变成 `.pi/agent\sessions`（用户报的） | `HOME` 缺失 → `unwrap_or_default()` 得到**空路径** → `join(".pi/agent")` 退化成**相对路径**，且字面量里的 `/` 与 `join` 补的 `\` 混在一起 |
| 新建会话报「无法确定 cwd」 | `tab_create` 的 cwd 回退只看 `HOME` → 拿不到目录 → 直接报错 |
| 设置/布局存不下来 | `~/.piggy` 同样退化成**相对路径**，落到进程 cwd（装在 Program Files 下还没写权限） |
| 文件预览**沙箱失效** | `starts_with("")` **恒为真**（实测 `Path::new("/etc/passwd").starts_with("") == true`）→ 任意文件可读 |

现在的规则（全部对齐 pi 自己：`getAgentDir()` 走 Node `os.homedir()`）：

- **主目录**：Windows `USERPROFILE` → `HOMEDRIVE`+`HOMEPATH` → `HOME`（Git Bash 兜底）；
  其它平台 `HOME` → `USERPROFILE` → `HOMEDRIVE`+`HOMEPATH`。空串/纯空白一律当**未设置**
  （`set USERPROFILE=` 这类残留必须与"没设"同义）；
- **agent 目录**：`PI_CODING_AGENT_DIR` 优先（`config.ts:528-534`，支持 `~`），否则 `<home>/.pi/agent`；
- **`~` 展开**：只认 `~` 与 `~/…`，Windows 上多认 `~\…`（`utils/paths.ts:88-95`）；
  主目录未知时**原样返回**（宁可让 `is_dir()` 报错，也不要展开成空路径=当前目录）；
- **分隔符纪律**：跨平台路径**只准用 `Path::join` 拼**，字面量里不许写分隔符。
  这条在 macOS/Linux 上**测不出来**（`join(".pi/agent")` 与 `join(".pi").join("agent")`
  在 Unix 上产生完全相同的字符串），所以由 `tests/path_separators.rs` 静态守：
  扫 `src/**/*.rs`，注释、`join("/")` 归一化、含空格的显示分隔符、`#[cfg(test)]` 之后的
  夹具都豁免；
- **界面侧拼路径同样只走一个出口**（2026-12-10 用户报「Windows 下会出现混合目录分隔符」）：
  Rust 传来的 cwd 是平台原生的（Windows 反斜杠），工具参数里的相对路径却常是正斜杠，
  直接拼就得到 `C:\proj/src/A.java`。`lib/paths.ts` 的 `resolveAgainst` 负责"补绝对路径 +
  统一分隔符"，右栏文件树的 `resolveAgainst(dir, entry.name)` 就是它的调用点（旧代码是
  `` `${dir}/${name}` ``）；`splitPath` 在**展示前**也过 `normalizeSeparators`，面包屑不会
  露出两种斜杠。判定规则：盘符 / UNC → `\`；以 `/` 开头 → `/`；否则出现过 `\` 就当 Windows。
  `test/paths.test.ts` 覆盖 Windows cwd + 正斜杠相对路径、混合绝对路径与无 cwd 三组；
- **主目录未知 = 拒绝服务而不是降级**：`fs_preview_read` 直接报错（沙箱不能"看不见就当没限制"），
  `agent_dir` 给相对 `.pi/agent` 并打一行警告。

**2026-10-28 审查收敛（webview 文件/密钥原语）**，闸门都在 Rust 侧；同日复核又补了一轮
"检查所信任的状态本身可被 webview 改掉"的洞：

- `fs_preview_read`（文本）：**可信工作区**（原生 picker 选过的目录、已有会话文件头里的
  cwd、用户第一次预览时确认过的根）直接放行；新工作区第一次预览时确认一次；主目录或
  系统临时目录内、工作区外的文件逐文件**原生确认**（`ui_confirm`）；其它位置直接拒。
  `.pi`/`.ssh`/`.aws`/`.gnupg` 与实际 `PI_CODING_AGENT_DIR` 是**硬拒绝**，确认框也不给。
  判定前把 home、temp 与目标都 canonicalize。**确认发生在首次预览**，不是建 tab 时——
  用户不再为每个新会话弹框。读到内容前先过 `binary_reason`（NUL / 控制字符 > 10% /
  非 UTF-8）：二进制返回 `binary:true` + 原因、**不回内容**，前端画占位而不是把乱码塞进
  Monaco（2026-12-10 用户要求，见 12 §6.5）。
- `fs_list_dir`：参数是 **`tab_id`**，root 由 Rust 从 registry 取（不再接受前端传的
  `root`）；边界判定为 `ensure_within_resolved`（穿透符号链接/junction）。
- `fs_image_data`：替代 `assetProtocol` 的图片读取——同一套工作区/确认/敏感目录闸门，
  外加 PNG/JPEG/GIF/WebP **魔数**校验（文本/JSON 改后缀读不出来；SVG 不支持）。
  `assetProtocol` 已从 `tauri.conf.json` 删除，CSP 的 `img-src` 不再含 `asset:`。
- `fs_write_edit`：**删除**。它前端从未接线（docs/09 早已记录），却是一个可被 IPC 调用的
  任意文件写原语；没有调用方就没有保留它的理由。
- `session_delete` / `session_page` / `session_outline` / `session_todo` / `session_title_source` /
  `session_rename` / `session_title_generate`：路径必须是**生效会话根下的 `.jsonl` 文件**
  （`session_file_gate`）。`settings_write` 改 `sessionDir` 要原生确认；`tab_create` 的
  `session_path` 也必须过同一道闸门，已有会话的 cwd 以**会话文件头**为准。
- `provider_discover`：**已存**密钥只发往该提供商已配置的地址；同日复核补上"先改配置"：
  `provider_save` / `models_write` 改 `baseUrl` 且该 provider 有已存密钥时，必须原生确认。
  `models_read` 把内联 `apiKey` 脱敏成 `__PIGGY_REDACTED__`，`models_write` 原样还原，
  raw JSON 编辑器看不到明文也不会误删。
- `tab_create`：**新 cwd 静默**（不再弹框）；可信工作区只影响预览——原生 picker / 已有会话
  文件头自动进入可信根，新 cwd 第一次预览时确认一次。**切到「完全权限」不做额外原生确认**
  （2026-10-28 晚按用户要求彻底静默：此前的 Full 确认框在会话还没打开成功时就弹出，太突兀；
  权限选择器本身已经是用户的显式选择）。预览/提供商/temp 的敏感确认框仍由 Rust 调
  `tauri-plugin-dialog`，webview 改不了文案与结果。

**会话根的优先级**（`pi_files::resolve_sessions_root`，逐条照 `main.ts:675-679`）：
`--session-dir` 旗标（Piggy 不用，它总是显式 `--session <文件>`）→
`PI_CODING_AGENT_SESSION_DIR` → `settings.json` 的 `sessionDir` → 默认 `<agent>/sessions`。
**只认绝对路径**：相对值在 pi 那边随项目 cwd，扫描器枚举不了，于是回退默认并在 UI 标成默认。
设置页「当前生效」现在同时给出 `source`（`default` / `settings` / `env`）——
这次事故里光看 `dir` 分不清"默认值坏了"还是"自定义值被吞了"。

守卫清单（都能在 macOS 上跑）：`home_from` 的四条环境形状、`agent_dir` 的环境覆盖、
`~` 展开的六种输入、`is_under` 的空 home 拒绝、`resolve_sessions_root` 的四条分支、
以及一个**端到端探针**——起子进程抹掉 `HOME` 只留 `USERPROFILE`，跑真正的
`agent_dir()` / `sessions_root()`，断言默认目录仍是绝对路径（红检时它如实打印出
`probe sessions=.pi/agent/sessions`，就是用户看到的那一幕）。

### 2.18b `features/common/ErrorBoundary.tsx` — 全局错误日志要分清三类事件

`window.onerror` 会收到三种形状完全不同的事件，第一版把它们混成一句：

```text
资源加载失败: ? ResizeObserver loop completed with undelivered notifications.
```

（用户 2026-09-23 贴的日志就是这种）—— 明明不是资源加载，却被打成"资源加载失败"，
排查时白绕一圈。现在按形状分流：有 `e.error` → 运行时异常（带栈）；
`e.target` 是元素 → 真的是资源加载失败（带 tagName 与 src/href）；
两者都没有 → 浏览器**合成事件**（ResizeObserver 循环警告、跨域脚本错误等）原样打出，
并对 `ResizeObserver loop` 附一句"查观察的元素是否由自己的输出决定大小"。

**两件配套**（用户同一轮反馈："出现了一些奇怪的日志不知道有没有影响"）：

1. **连发的同一条折叠**。浏览器把同一条合成事件警告连着报三遍，终端里像出了三个问题。
   同文本在 `REPEAT_WINDOW_MS`（3s，从**第一条**算起，不顺延）内再次到达就折叠，
   窗口过后若还在发生，补打一条 `（同类已折叠 N 条）`。折叠表上限 64 条并整体清空，
   防"有人把唯一 id 拼进消息里"把它撑爆。
2. **循环警告附现场报告**（`lib/resizeProbe.ts`，仅 DEV）。这条警告在 `window.onerror` 里
   **既没有 error、也没有栈**，前后让我们猜了三轮。探针包装 `ResizeObserver` 构造器，
   记下"谁 new 的"（第三方库也会经过）与"最近一次真的被调用的回调来自哪个创建点"，
   警告到达时一并打出。生产构建不装探针、也不多打一行。

**这条警告在 macOS 上更吵，是规范差异而不是我们的 bug**：门禁（Chromium/Playwright）
里从来复现不出来，真机（Tauri = WKWebView）里偶发。按规范逻辑实现会发出**远多于**
Chrome 的循环错误通知（csswg-drafts #6610：*Following spec logic results in many more
"resize loop error notifications" than are sent by Chrome*），规范原文是"循环结束仍有未投递的
通知"就报错，而"下一帧再投递"本来就是允许的——即它只说明**这一帧**没收敛完，不等于死循环。
判据因此是**有没有可见副作用**：抖动/跳动/位置乱走 → 按纪律改（见 04 §2.1.1 第 6/7 条）；
只是控制台多一行 → 折叠后留档，不影响功能。

### 2.19 `sessions/transcript.rs` — 转录分页读（打开不再吞整段历史）

**它为什么存在**：打开会话原先调 `get_messages`（pi 进程内存里的当前上下文）一次性 hydrate
整段历史。真机实测（2026-09-23，本机最大的会话）：

| 文件 | 大小 | 行数 | 最后 10 行 | 最后 50 行 |
|---|---|---|---|---|
| `2026-09-21T14-18-43-680Z_01a0c455…jsonl` | 11.7 MB | 1070 | 17 KB | 269 KB |

11.7 MB 里有 **6.96 MB 集中在 3 行**超长 `toolResult`（3.35 / 2.05 / 1.56 MB）——
要看的最后 50 行只占 **2.3%**。同一台机器上 `cargo test --lib -- --ignored real_machine_page`
量到的对照（debug 构建）：

| 文件 | 尾部一页（读+解析 50 行） | 整文件读+解析 |
|---|---|---|
| 11.7 MB / 1070 行 | **5.1 ms** | 93 ms（1059 个可显示行） |
| 4.9 MB / 2129 行 | 3.7 ms | 70 ms |
| 3.9 MB / 1128 行 | 2.5 ms | 41 ms |

**行 = pi 的 durable 条目**（`SessionEntry`），不是消息——否则分页边界会落在一次工具调用的中间。
**活动分支 = 文件最后一条条目沿 `parentId` 往根走的那条链**（与 pi 的 `_buildIndex` 定 `leafId`
的规则一致：逐条覆盖成最后一个条目）。线性文件走快路径（反向 64 KiB 分块扫描 + 字节游标）；
窗口内一旦发现 `parentId` 链断裂（`/fork` 之类留下的分支）就退回慢路径（整文件扫一遍追叶子），
**绝不把别的分支混进转录**。本机 28 个真实会话、5299 个 `parentId` 链接实测 **0 处断裂**。

**投影规则**（哪些条目进转录）与前端渲染器一一对应：`user` / `assistant` / `toolResult` /
`bashExecution`（`MessageView.tsx` 的四种）+ `compaction`（压缩行）。`system` 不进（前端本来就跳过），
`custom` / `context_edit` / 模型变更只在轨迹视图里。**一页 = 一页看得见的行**：否则「加载更早」
可能翻出一页全是渲染不出来的条目，用户点了却什么也没发生。

**压缩行要带全细节，但绝不带 `systemMessage`**（2026-09-23 用户："上下文压缩的轨迹无法看到细节"）。
`compaction_row` 转出 `summary` / `tokensBefore` / `firstKeptEntryId` / `details` / `usage` /
`fromHook` / `timestamp` —— 前四个能回答"这次压缩做了什么"（保留边界、涉及文件、摘要调用用量、
是否扩展提供），此前只转了 3 个，其余全被丢在半路。`systemMessage` 是压缩后的**整份新系统提示词**
（真机一条 10 KB+），带上它等于把刚省下的载荷又还回去，测试
（`compaction_row_carries_details_but_never_the_system_message`）用一条 2 万字的假系统提示词钉住它。
数字口径：对话里的这一行是"账本"（精确到个位，`formatExactTokens`），轨迹表格那一行才用
K 缩写（`formatTokens`），两者都出自 `lib/tokenFormat`（§3.0b）。

**一页 = "50 行 且 5 轮"，最多 300 行 / 1 MiB**（2026-09-23 用户实测后改）。
用户那场会话是 **30 轮 / 1028 步**（平均一轮 34 行），"一页 50 行"于是只装了 1 轮多：
界面上是"打开会话只看得到一轮"，刻度梯上 28/30 条是"未载入"。
用户读的是**轮**，所以页的粒度也按轮兜底：`MIN_ROWS = 50`、`MIN_TURNS = 5`，
另加 `MAX_ROWS = 300` 与 `MAX_BYTES = 1 MiB` 两道闸门（真机上有的一行就有 3.35 MB）。
`has_more` 因此变成**精确**判定（`pos > 0`）：以前"装满一页就说还有"的乐观口径，
在按轮兜底之后没必要了——循环会一路读到文件头才停。

**轮次轮廓（`outline`）——刻度梯要"预览全部、载入部分"**（2026-09-23 用户反馈
"预览滚动条好像不是全部的预览"）：单独一条命令 `session_outline`，一次顺序扫描整个会话文件，
产出每一轮的**锚点 + 预览文字**（`{turn, start, end, prompt, response}`，正文按 400 字截断，
前端再压到 80/160）。它与 DSH `TurnNavigator` 的 `turnOutline` 投影同构：
刻度梯画**全部**轮次，已载入的那些再被真实行覆盖（`mergeRailItems`，04 §2.6）。
扫描只解析**带正文的行**：行首 256 字节里若能看到 `"role"` 且不是 user/assistant
（`toolResult` / `system` …）就整行跳过——**这是性能筛不是正确性筛**，因为 JSON 字符串里的
引号必然转义，未转义的 `"role":"` 只可能来自结构本身；读不到 role 时照常整行解析。
真机 11.7 MB / 1070 行的会话：user+assistant 行只占 **17%**，轮廓扫描 **26.9 ms**
（整文件逐行 JSON 解析 68 ms），且是在 `spawn_blocking` 里、每个标签打开只做一次。

**双向分页**：`read_after(path, after, limit)` 是向下那一半（用户 2026-09-23 第四轮：
"点了很高的位置再往下滚就卡住，只能点按钮到最低位"）。游标用上一页的 `end_offset`
（**读完位置**），所以相邻两页既不重也不漏；收页规则与反向一致（行数下限 + 轮数下限 +
两道闸门），并且在**轮边界收尾**（最后一条不是 user 行）—— 否则读者往下滚会看到
"一个问题没有回答"，回答要再滚一页才有。跨分支同样有链检查（这里的方向与反向相反：
**这一条的 parentId 应当等于上一条的 id**），断了就退回整文件追分支。

**换窗（repage）而不是累加**（同一条反馈追问"会不会其实已经加载了整个文本"）：
跳到很久以前的某一轮时，只取"以那一轮的锚点为右界的一页"（`before = 该轮用户消息的结束偏移`），
**丢掉旧窗口**，于是跳一次 = 一页，与距离无关。页里带 `hasNewer`（右边界没到文件尾），
界面据此给「回到最新」——点了重新装载尾部那一页。换窗期间实时消息**不**追加进窗口
（会插在错误的上下文里），回到最新时整页重载自然带上。
跳转的锚点是**这一轮的结束**（`outline` 里每轮的 `end` = 下一轮用户行的起点），
所以落地那一页正好以这一轮的回答收尾，而不是停在"刚问完、还没回答"的地方。
跳转的落位不再做"高度差补偿"：那是给"往上加页"用的，换窗后整段内容都换了，
补偿反而会把落点推走（实测：目标第 52 轮，补偿后停在 73 轮）。

**游标是字节偏移**（`startOffset`）：行号要全文件数一遍、条目 id 要全文件找一遍，都会把
"打开只读一页"变成"打开读整个文件"。`hasMore` = 本页左边还有字节（精确）。

守卫（`cargo test --lib sessions::transcript`，15 条）：尾页/上一页/文件头三段的游标衔接、
非消息条目不占额度、压缩行、**3 MB 单行跨块拼回**、CRLF、截断尾行跳过、空文件、分支文件追活动分支、
`limit` 夹取；轮廓的锚点精确落在用户消息上、工具输出里引用的 role 字样不能凭空造轮、
20 轮会话只读 3 行也能给出全部 20 轮、正文截断；尾页 `hasNewer=false` 而换窗页 `hasNewer=true`。另有一条 `--ignored` 真机用例打印真实文件的页数与耗时（上表就是它输出的）。

### 2.20 任务清单（todo）：能力探测 + 会话投影 + 界面

**它为什么在这里，而不是"Piggy 自己实现一个 todo"**：清单是 **pi 扩展**提供的
（本机是 `pi-todo`，见 `/Users/wxk/Documents/Project/pi-todo`），Piggy 只做三件事：
探测、读出来、显示。所以用户的要求"如果探测到 todo 插件并已经启用，Piggy 就自动支持"
在实现上就是一句判断：**`supported === false` 时整个 todo 界面不出现**（与没这功能时一模一样）。

插件侧还有一条**默认关闭**的复杂度闸门（"清单太短就拒"）：Piggy **不传任何 pi-todo 配置**，
所以这里的默认体验是"不被拦"；要拦得用户在插件配置里显式打开（见 docs/15 规矩 95b）。

#### 2.20a 能力探测（`plugin/capabilities.rs`）

为什么需要它：pi 的 RPC **没有**任何"列出已装扩展"的命令（`rpc-types.ts` 里 33 条命令
一条都不沾，与插件页同理），所以只能读文件。两件事必须做对：

1. **哪些插件真的会加载** —— 直接复用 `plugin/inventory.rs` 的盘点（它已经把四种来源
   与 pi 的 `!`/`+`/`-` 通配符规则实现了一遍）。**不重复实现**：两份判定必然分叉，
   而分叉的表现是"插件页说已启用、todo 界面却不出现"。
2. **哪个插件提供这个能力** —— 两级证据，谁能说清楚就听谁的：

| 级别 | 依据 | 适用 |
|---|---|---|
| 1. 声明 | `package.json` 的 `pi.piggy.capabilities[]` | 有清单的正规装法（npm 包 / 本地包 / 发现目录里的目录） |
| 2. 内容探测 | 扩展入口文件里出现标记串（todo 是 `todo_write`） | 兜底：发现目录里直接放一个 `index.ts`（pi-guardrails 就是这么装的） |

真机结果（`cargo test --lib real_machine_todo_capability -- --ignored --nocapture`）：
`considered: 6`，命中 `pi-todo`（声明式，`evidence: package.json 声明 …`），
`problems` 里只有一条**如实**的提示 —— `pi-web-access/dist/index.js` 超过 512 KiB，
只探测了前一段（"未命中不代表没有"），不是噪音而是事实。

内容探测的边界（写清楚）：
* 每个入口最多读 512 KiB，超限只读前一段并把 `truncated` 标出来；
* 目录入口按 **pi 自己的约定**下探一层（`index.{ts,js,mjs,cjs}`，`loader.ts:702-744`）——
  真机上 `pi-web-access` 的 `pi.extensions` 就是一个目录 `["./dist"]`，
  把它当"探测失败"报出来是噪音（这条是被真机数据逼出来的）；
* 读不到文件进 `problems`，不当作"没命中"。

#### 2.20b 会话投影（`sessions/transcript.rs::todo_projection`）

界面要的是"这个会话的**当前**任务清单"。两条来路，按优先级：

1. `todo/write` —— 插件写的 **custom 会话条目**（与 DSH 的事件同名同形，
   `dsh-tool-todo/src/types.ts:26-31`）；
2. `todo_write` 的**工具调用参数** —— 兜底，兼容"只注册了工具、没写条目"的实现。

折叠规则与 DSH 的 `todos` 投影单元逐条一致（`tool-todo/src/index.ts:134-145`）：
**last-write-wins**，且 `turn/start`（用户发新消息）把它清空 —— 清空后 `todos=null`
（`source` / `offset` 照样给出：那是"这份清单写在哪一轮"的答案）。
清空与"从来没写过"在数据上是同一个结论，早先还多转一个 `clearedByTurn` 供界面显示
"上一轮的任务清单已归档"，那条弱提示与 `writes` 计数在 2026-09-25 一起删了 ——
没有读者的字段就是纯粹的扫描与 IPC 负载。

**一趟扫、只解析候选行**：既没有 `todo` 字样、又不是用户消息的行完全不解析。
真机上最贵的是三行 3.35 MB 的工具输出 —— 它们连"读个 id"都不做：
`fast_role` 一眼看出是 `toolResult`，而工具结果**不可能**是候选（清单只出现在
custom 条目 / 用户消息 / 助手消息里），于是直接跳过。

**分支怎么处理**（这块最容易做错）：会话文件可以有分支（fork / 回退），
**被放弃的分支上可能有一份清单**。做法是从叶子沿 `parentId` 走到根，只有落在活动分支上的
候选参与折叠；链条走断（父条目找不到）或候选自己没有 id 时，退回"按文件序"折叠并把
`chainBroken` 报出来（宁可给出最新一次写入，也不要给出半个历史）。

真机实测（release，`cargo test --release --lib real_machine_todo -- --ignored --nocapture`）：

| 会话 | 大小 | todo 投影 | 对照：轮次轮廓（同一份文件、同一次运行） |
|---|---|---|---|
| `01a0c455…jsonl` | 11.7 MB | **15.5 ms**（解析 30 行） | 8.8 ms |
| `01a0438c…jsonl` | 4.9 MB | **10.0 ms**（解析 88 行） | 10.1 ms |
| `01a0679f…jsonl` | 3.9 MB | **6.1 ms**（解析 16 行） | 5.2 ms |

即：与"打开会话本来就要付的轮廓扫描"同量级。而且**只在探测到 todo 能力时才会发生**
（`loadTodosForSession` 先看 `supported`，没装插件连扫描都不发）。

> 踩坑记录（值得留着）：第一版按"行首前缀里找 `"id":"`"判断线性，结果把 11.7 MB 那场
> 会话判成**有分支**，走整文件解析的慢路径 —— 真机 400 ms。根因是
> `web-search-results` 这类条目把载荷写在前面、结构字段写在**最后 80 字节**，
> 而载荷里的 `data.id` 与要找的 `"id":"` 长得一模一样。三条修正：
> ① 只认**结构头部**（到第一个载荷键为止）；② 头部没有时看**尾部窗口**（最后 512 字节），
> 且 `id`/`parentId` 必须**成对**出现；③ 取窗口里**最后一次**出现（结构字段在载荷之后）。
> 另外 `"parentId":null`（根条目）与"没有这个键"必须分开 —— 早先都 flatten 成 `None`，
> 于是根条目被踢出链条，整份文件被误判成"走断"。这四条各有一条测试钉着。

#### 2.20c 前端（`lib/todo.ts` / `lib/todoModel.ts` / `stores/todo.ts` / `features/chat/TodoRow|TodoPanel.tsx`）

* `lib/todo.ts`：两条 IPC（`plugin_capability`、`session_todo`）与形状归一化
  （docs/15 规矩 28：IPC 边界必须补默认值）；`todos: null` 与"形状坏了"分开处理 ——
  后者也当 `null`（少显示比显示错的强），但**不编造**一份空清单。
* `lib/todoModel.ts`：纯函数模型，逐条对齐 DSH（`plan-summary.ts` 的摘要、
  `TodoPanel` 的进度标签、`todo-diff-model.ts` 的差异算法、`locales.ts:77-107` 的中文文案）。
  差异**按 `content` 配对**（整表替换下没有 id），状态变化与顺序调整都算"更新"。
* `stores/todo.ts`：能力状态（机器级一份）+ 每个 tab 的清单。三条来路职责分明 ——
  `loadCapability()`（启动探测）、`seed()`（打开会话时后端整文件投影铺底）、
  `noteCommit()`（实时增量：新写入替换、用户发言清空）。
  项目级插件按需补探一次（`probedProjects`），同一个项目不重复探。
* 界面：`TodoRow`（转录里 24px 的清单行）与 `TodoPanel`（输入卡正上方的计划面板），
  几何与文案的 DSH 出处见 docs/04 §2.1.4。

守卫：Rust 12 条（折叠、清空、坏形状、预筛、分支、断链、载荷在前、半行、真机）
+ `tests/ipc_contract.rs` 2 条（两个命令的返回形状）+ 前端 56 条（模型 21、行 8、
面板 9、store 16、转录接线 2）+ 浏览器门禁（真几何 12 项断言 + 能力闸门 4 项）。

## 3. 前端侧模块（`src/`）

### 3.0 `lib/paths.ts` — 路径字符串（前端半边）

Rust 侧给界面的路径是**平台原生**的（`to_string_lossy()`，Windows 上就是 `C:\Users\x\proj`），
而界面过去到处 `split('/')`，于是 Windows 上项目分组标题、标签页标题、右栏根名一律显示
**整条路径**，Monaco 也认不出 `Makefile`（`lastIndexOf('/')` 返回 -1）。现在统一走
`baseName` / `splitPath` / `lastSeparator`（`/` 与 `\` 都算分隔符）；
`src/test/paths.test.ts` 用 Windows、POSIX、混合分隔符、UNC、末尾分隔符五组输入锁住。

### 3.0b `lib/tokenFormat.ts` — 数字口径（3 位小数 + 命中率的诚实规则）

同一组数字出现在三处（Composer dock 的状态行、上下文环的 title、右栏「统计」），
各算一遍就会出现"同一个 15400 在一处是 15.4K、另一处是 15K"。对应 DSH 的
`client/chat/token-format.ts`（`formatTokens` / `formatExactTokens` / `formatCacheHitPercent`）。

**精度（2026-09-23 用户要求）**：上下文长度与缓存命中率统一保留 **3 位小数**
（`15400 → 15.400K`、`1_000_000 → 1.000M`、命中率 `42.857%`），小数位常量 `DECIMALS` 只此一处。
环上的**百分数**仍是 DSH 的整数口径（它表达"还剩多少余量"），只有 title 里的长度用 3 位。

**上下文占用百分比必须过 `formatPercent`**（2026-09-23 用户第二轮反馈：
"底下的上下文占用出现了 `20.316000000000003%` 这样的奇怪字样"）。这个数来自 pi 的
`contextUsage.percent`，是 `tokens / contextWindow × 100` 的 **f64**——值没错，
错的是直接拼进模板串（`${pct}%`）。现在同一个格式化函数管三处：环的短标签
（`formatPercent(pct, 0)` → `20%`，DSH 整数口径）、环的 title（3 位小数 → `20.317%`）、
右栏「上下文」行（3 位小数）。`clampPercent` 另管"要拿去做几何"的场合
（环的 `strokeDasharray`、用量条 `width`、`data-level` 分档），免得 `NaN` / `140` / `-3` 污染几何。
夹具纪律：mock 与门禁**故意**用带尾巴的原始值（`15400 / 75800 × 100 = 20.316622691292878`），
并且断言这个原始值本身超过 3 位小数——否则"格式化"那条断言是空转（改回整数就没复现能力了）。

**命中率的诚实规则**（照抄 DSH）：只要有 1 个 token 没命中就**绝不显示 `100%`**——
四舍五入到 100 时自动加小数位把它区分出来（`99.9999%`）。这个数就是用来判断缓存有没有生效的，
"99.6% 显示成 100%"会直接误导。整数运算（`percentUnits` 用 half-up 除法而不是浮点 `toFixed`），
避免 `0.1+0.2` 那类表示误差在百分数上放大。

### 3.0c `lib/slashCommands.ts` — 内建斜杠指令（pi 的 `get_commands` 不返回它们）

pi 的 `get_commands` RPC **只返回扩展 / prompt / skill 注册的命令**
（`rpc-mode.ts:682-712`）；pi 自己那 24 条**内建**命令（`core/slash-commands.ts` 的
`BUILTIN_SLASH_COMMANDS`）不在协议里——它们是交互模式在本地解析的。于是 Piggy 里
`/compact` 既不在补全列表里，敲下去还会被当成普通消息**发给模型**（用户报的就是这个）。

这一层只收"Piggy 真的做得到"的命令（`compact` / `new` / `model` / `thinking` / `name` /
`session` / `tree` / `export` / `copy` / `resume` / `settings` / `login` / `logout` / `hotkeys`），
动作全部走 Piggy 已有路径（`pi_compact`、新建标签、打开设置、右栏视图事件…）；
pi 有、Piggy 暂无入口的（`/fork` `/clone` `/reload` `/import` `/share` …）仍然**可见**，
选中给一句"为什么没有 + 去哪儿做"——**绝不静默**（静默正是这个 bug 的形态）。

三条纪律：**提交时先按指令拦一道**（`isKnownSlashCommand` → `dispatchSlashInput`），
否则模型会收到字符串 `/compact`；**扩展/prompt/skill 命令照旧发给 pi**（那是 pi 的解析范围，
Piggy 不重复实现）；**只有认得的才拦**（用户真的可能发一条以 `/` 开头的路径）。

### 3.0d `lib/transcriptPage.ts` + `features/chat/transcriptScroll.ts` — 分页装载与滚动策略

`loadTail` / `loadOlder` 是分页的唯一入口：有会话文件走 `session_page` 尾页，
文件读不出来或没有文件时退回 `get_messages`（此时 `hasMore=false`，不显示「加载更早」）——
**别把"文件读不到"变成"会话空白"**。

`transcriptScroll.ts` 是纯函数（`distanceFromBottom` / `isAtTail` / `nextFollowing` /
`nextFollowingFromSample` / `scrollTopAfterPrepend` / `readerAnchorOf` / `readerTopFrom`），
阈值 25px 取自 DSH 的 `useScrollFollow(state.followingTail, 25)`。
"打开即贴底""往上滚才停止跟随""翻页不跳""读者读到哪"四条都是几何判断，而 jsdom 里
`clientHeight` 恒为 0 —— 所以判断留在纯函数里单测，真几何交给浏览器门禁量。

`readerAnchorOf` / `readerTopFrom` 是**读者位置的锚点**（口径照抄 DSH 的 `ChatScrollPosition`：
行键 + 行顶到视口顶的距离，裸像素只作兜底）。它存在的前提是一条浏览器事实：
dockview 把非活动面板的内容**摘出文档**（不是 `display:none`），而被摘出的元素
**不保留滚动位置** —— 实测 Chrome `removeChild` → `appendChild` 之后 `scrollTop`
从 300 掉到 0（只有 `display:none` 才保留 250）。所以"切到别的标签再切回来"
必须由我们自己把位置记回来，而且记**行**不记像素：隐藏期间上面的行完全可能变高。

### 3.0d2 `lib/rowMemory.ts` — 行内展开态的记忆（虚拟化会卸载行）

转录是虚拟化的：滚出窗口（视口 + overscan）的行会被**卸载**，行里的 `useState` 跟着丢。
"展开的长思考/工具行看完，往上滚一点再滚回来又折上了"（用户 2026-09-23 报）就是它。
所以"用户开过没开过"活在行组件**外面**：键 = `tabId \0 行键 \0 插槽 \0 开关名`。

四条边界：只记**布尔意图**（不记测量结果，那随布局变）；只写用户真的切过的键
（条目数 = 手动展开过的行数，仍然设 LRU 上限兜底）；**不落盘**（视图状态，重启后行键
本来就是新的）；没有行身份时（轨迹视图那种孤立渲染）退化为组件内 `state`。
关标签（`EditorArea`）与休眠（`lib/sleep.ts`）时 `forgetRowTab(tabId)` —— 休眠后唤醒
是**新的行 id**，旧记忆再也对不上，留着就是垃圾。

### 3.0e `lib/resizeWatch.ts` + `lib/resizeProbe.ts` — 全应用一个尺寸订阅（+ 谁建的它）

**为什么要收成一个**：转录区里每个代码块各建 1~2 个观察者（一次会话几百个），梯子再建一个。
观察者多不只是开销——每个都是"回调 → setState → 布局变 → 再通知"这条链上独立的一环，
浏览器判定"循环没收敛"（`ResizeObserver loop completed with undelivered notifications`）
的机会随之变多，而这条警告在 WKWebView 上比 Chromium 上吵得多（§2.18b）。
`watchSize(el, cb)` 用**一个** `ResizeObserver` 扇出（`WeakMap<Element, Set<Watcher>>`），
一次投递跑完全部回调、React 合成一次渲染，链只有一圈。无 `ResizeObserver` 的环境
（jsdom、老 WebKit）退化成空操作，初次测量仍由各处的 `useLayoutEffect` 负责。

三条纪律写在模块头：**回调里只准读布局 + setState**（要写几何就在 `useLayoutEffect` 里写）；
**被观察的元素不能由这次回调的输出决定大小**（梯子量转录带，不量 `.pg-rail` 自己）；
**不用了就退订**（最后一个回调退掉才 `unobserve`）。`resizeWatchStats()` 报"实例数 / 元素数"，
`instances > 1` 就说明有人绕开它自己 `new` 了——门禁与单测据此钉住。

`resizeProbe.ts`（仅 DEV）包装全局 `ResizeObserver` 记创建点与最后回调来源，
给 §2.18b 的循环警告当现场证人。

### 3.0f `stores/trajectory.ts` — 压缩行的细节（三条路径共用同一个构造器）

用户 2026-09-23："上下文压缩的轨迹是无法看到细节的？"。核实：`entryToRow` 对
`type === "compaction"` 只产出 `{kind:'compaction', text:'上下文压缩'}` —— **没有 `detail`、
没有 `expandable`**，而 `TrajectoryView` 的折叠分支条件是 `row.expandable && row.detail`，
所以轨迹里那一行**连点都点不开**（字面意义上的"看不到细节"）。
同时实时路径每个事件各推一行：一次压缩在轨迹里留下三行（「正在压缩…」/「上下文压缩完成」…），
而中间那个**带着真实字段**的 `entry_appended` 根本没被读。

现在三条路径（`load()` 的快照、`entry_appended`、`compaction_end.result`）**共用
`compactionRow()` / `compactionDetail()`**，避免"实时与重载后长得不一样"：

- 摘要行：`上下文已压缩 · 此前 561.660K tok · → 约 18.204K tok`（`estimatedTokensAfter` 只在事件里，
  有就显示）；进行中：`正在压缩上下文…（超出阈值自动压缩）`；
- 展开正文（**全部是条目里原样的事实，没有一项靠推算**）：触发原因 / 摘要来源（`fromHook`）/
  压缩前后 token / `保留边界：从 <firstKeptEntryId> 起原样保留` / 摘要调用用量与花费 /
  `details.readFiles` + `modifiedFiles` 计数与清单 / 摘要全文；
- **一次压缩只留一行**：`compaction_start` 建占位行并记下 id（`pendingCompaction[tabId]`），
  `entry_appended` 与 `compaction_end` 复用那一行（`findIndex` 命中就替换，保持列表位置）；
- **失败与中断必须改口**：`errorMessage` → `上下文压缩失败：<msg>`（`failed: true`，表格标红）、
  `aborted` → `上下文压缩在完成前被中断`，并说明"pi 失败时不落盘条目，所以没有摘要与计数"。
  旧实现无条件写「上下文压缩完成」——**一次失败的压缩在轨迹里看起来像成功了**。

守卫：`src/test/trajectory.test.ts` 五条（快照细节、实时三事件合成一行、失败不说完成、中断改口、
没有 start 也自洽）+ 门禁 `compactionProbe`（真 DOM：轨迹行可展开、展开有正文、
实时三事件只多一行、失败/中断文案）。

### 3.0g `features/chat/toolRowModel.ts` + `stores/messages.ts` 的工具调用索引

工具结果在转录里是**一行 24px 的窄行**（`读取 · src/module1.ts`、`运行命令 · pnpm test`），
展开才是那块代码卡片（04 §5.2）。这带来一个**跨行的数据依赖**：
`toolResult` 消息只有 `toolCallId` / `toolName` / `content` / `isError`，
**调用参数在上一条助手消息的 `toolCall` 块里**（params 决定摘要显示什么）。

做法：`stores/messages.ts` 的 `register()` —— 所有行的唯一入口（hydrate / prependPage /
appendPage / 实时 `message_end` 都经过它）—— 在注册助手消息时顺手把
`toolCallId → { name, args }` 写进 `tab.toolCalls`。放在渲染层每次重算也能work，但
（a）每次渲染都是 O(已载入行数)、（b）分页/换窗的路径容易漏。

`toolRowModel.ts` 是纯函数：工具名 → 变体（7 种）→ 中文标题 → 摘要键，
逐条对齐 DSH `ui-tool/.../models/tool-call-model.ts`；参数键按 pi 的 schema
（`bash.command`、`read.path`、`grep.pattern`、`ls.path`…）。取不到参数时退到结果首行，
并把来源标进 DOM（`data-summary-source="result"`）——**宁可显示"结果首行"，也不编一个命令**。

### 3.0h `features/chat/markdown.tsx` + `lib/externalLink.ts` — 助手正文的 Markdown 渲染

用户报"输出好像没有渲染成 markdown"：`MessageView` 的 text 分支此前只做 `splitFences()`
（围栏 → 代码卡片），`## 标题`、`**粗体**`、`---` 全是原样文本 —— docs/04 §5 写着
"Markdown 只在转正时解析一次"，那个 parser 一直没落地。

现在：`marked.lexer()` 出 token 树，**自己走一遍出 React 元素**（不用
`marked.parse()` + `dangerouslySetInnerHTML`）。安全三条：原始 HTML 当纯文本、
URL 白名单、外链走宿主命令。为什么这么选、代价多少（解析 12× 快、包小 10 KB gz）
写在 04 §5.1。

`lib/externalLink.ts` 是外链的唯一出口：前端 `isExternalUrlAllowed` 先挡一道，
宿主 `open_external_url`（Rust `validate_external_url`）再挡一道 —— 两侧白名单
由 `src/test/markdown.test.tsx` 的"读 Rust 源码核对"用例钉住（改一处就红）。
宿主那道 2026-10-28 分两层：**真正的修复是 Windows 改用 `ShellExecuteW`**（不经 cmd，
`&`/`|`/`>` 都只是普通 URL 字符）；`validate_external_url` 仍拒绝裸 `"` 与 `^`，那是
"畸形 URL 不打开"的前置校验。**不要再把"拒绝这两个字符"当成 cmd 注入的修复**——最简单的
payload（`https://x/&ver`）没有引号，旧实现照样执行第二条命令。
「关于 Piggy 与许可」里的许可原文链接也改走这条路（原先 `<a target="_blank">`
在 Tauri 里可能什么都不发生，或把应用界面导航走）。

### 3.1 `lib/ipc.ts`

- `invoke` 包装：统一错误形态（Rust 侧 `Result<T, AppError>` → TS discriminated union）；
- `listen` 包装：按通道订阅、组件卸载自动清理、`pi:frame:*` 支持 tab 级多播。

### 3.1b `features/chat/turnRailItems.ts` + `TurnRail.tsx` — 预览滚动条（docs/04 §2.6）

`buildRailItems`（纯函数）把转录的行切成**回合**：每个 user 行开启新的一轮，
其后到下一个 user 行之间的 assistant 文本都归这一轮；开头不是 user 的行
（恢复出来的半截会话）不造刻度。`activeTurnOf` 算"阅读线在哪一轮"。
组件侧用与转录同一个虚拟化库只渲染可视刻度（几千轮也不会重排）。

配置 `transcript_rail`（`off`/`left`/`right`，默认右）存在 `PerfConfig` 里，
前端由 `stores/appConfig.ts` 持有——转录要读它，而设置页改完必须让**已打开**的会话
立刻跟着变（这是它进 store 的唯一理由）。

### 3.2 `stores/`（zustand）

| store | 内容 | 更新源 |
|---|---|---|
| `tabsStore` | tab 列表、活动 tab、worker 状态 | `tabs:changed`、`pi:state` |
| `messagesStore` | 每 tab 的消息（normalized：`byId` + `ids`）、**流式那一行的 `live` 槽位**、`toolCalls`/`toolResults` 索引、分页状态 | `pi:commit` + `pi:frame` |
| `sessionsStore` | 会话列表、树缓存 | `sessions:changed`、invoke |
| `settingsStore` | pi 配置合并视图 + Piggy 自有配置 | invoke（写后回读） |
| `fleetStore` | 舰队 run/lane 状态 | `fleet:event` |
| `uiStore` | 弹窗队列、工作区布局（视图开合/尺寸/活动视图，04 §1.8）、视图注册表、键位注册表 | 本地 + Extension UI |
| `turnFoldStore` | 回合折叠的**手动开合记忆**（键 = 会话文件偏移，跨载入稳定） | 用户点击（04 §2.1.6） |
| `questionsStore` | 提问卡的**待答请求**（键 = 工具调用 id；请求来自 `pi:ui-req`） | pi 的 `ui.select` 信封（04 §2.1.8、17 §2.2b） |
| `notificationsStore` | 扩展 `notify` 的历史（新的在前、上限 100 条、未读数派生；打开通知视图即全部已读） | `pi:ui-req` 的 `notify`（02 §8） |

原则：**store 存结构态、索引与"还没落定的内容"**（04 §3.2/§4）。

2026-09-24 改口径：流式的文本**进 store**（`byId[pendingId].live`，按 `contentIndex` 分槽位）。
旧口径是"流式文本不进 React 状态、由 `lib/live` 直写 DOM"，那条路有三个结构性错误
（同一内容出现两遍 / 两条消息按 `contentIndex` 串块 / 工具行要等结果才出现），
实测复现与现在的模型见 04 §3.2。
代价是"每帧一次 store 写入"，收益是**订阅面只有那一行**（行组件选自己那一行的切片），
转录本体与虚拟化器的身份都不动 —— 单帧工作量仍有上界（04 §4.2）。

2026-09-25 补：**一轮的落地**不只有 `message_end` 一条路。`interruptTurn(tabId, reason)`
把实时块转正成一条 `stopReason:'aborted'` 的消息（带 `interrupted` 标记）并落地
`streaming=false`，由 `pi:state` 的 `crashed`/`sleeping` 与"`agent_settled` 时还挂着流式行"
两处触发；`piggy:resync` 前先 `dropInterrupted`（那些行不在会话文件里，留着会与真身重复）。
理由与三条口径见 04 §2.1.5。

### 3.3 `features/chat/` — 转录与输入

- `Transcript`：TanStack Virtual 虚拟化容器；行组件按消息类型分发；
- `MessageView`（自研，antd-free）：user / assistant(text+thinking+toolCall) / toolResult / bashExecution / 未知块；
- `TranscriptReading` / `TranscriptViewport` / `ScrollFollow`（`features/chat/` 的三个类）：
  阅读意图、DOM 与几何、跟随控制器，各管一件事（分工见 04 §2.1.0）；
- 流式的那一行**就是转录里的那一行**（`live` 槽位），没有单独的 `LiveBlock` 通道（04 §3.2）；
- `ToolCard`：工具调用卡片（参数摘要、累积输出、diff/图片/文件路径特化渲染）；
- `QuestionCard`：提问卡（`ask_user_question` / `exit_plan_mode`）—— 未答可交互、答完只读（04 §2.1.8）；
- `Composer`：多行输入、图片拖拽/粘贴、斜杠命令自动补全（数据 `get_commands`）、队列 chips、steer/followUp 选择（流式中）。

### 3.4 `features/sessions/`

侧栏（项目分组列表、搜索 `Cmd+Shift+F`）、fork/clone/重命名/导出/删除操作（映射 02 §3.2 表）。
⚠️ **会话树抽屉 2026-09-24 移除**（用户："好像没什么用"）：`sessions/tree.rs` 与 `get_tree` 通道留着，
前端不再有入口 —— 只读树没有动作可做，而"就地切分支"协议里没有（02 §5.2 C11）。

### 3.5 `features/settings/`

Provider 管理（API Key 表单 → `auth.rs`；自定义 provider 表单 → `models.rs`；状态检测 = 尝试 `get_available_models`）、模型与 thinking 默认值（→ `settings.rs` 的 defaultProvider/defaultModel/defaultThinkingLevel）、应用设置（外观/键位/资源上限）、原始 JSON 编辑器。

### 3.6 `features/dialogs/` — Extension UI 路由

`pi:ui-req` → dialog 方法按 method 映射 antd 弹窗（02 §8 表）；`notify` 进 `stores/notifications`（右栏通知视图）；**同一 tab 串行队列**；`editor` 用全屏 Drawer + 等宽编辑器。

### 3.7 `features/fleet/` — 舰队面板（06）

Run 列表、lane 卡片（状态/成本/elapsed）、steer 输入、结果收集视图。

### 3.8 `features/workspace/` — 布局骨架

AppFrame 与 LayoutManager 抽象（外框 `react-resizable-panels` + 编辑区 dockview，04 §1.8/10 §）、TabStrip 语义（预览/固定/徽标，dockview tab 定制）、ViewRail/SideBarHost/RightBarHost（viewType 注册制）、PanelHost（终端/输出）、StatusBar；以及 `features/preview/`（文件/diff 预览 tab，MonacoHost 实例池封装，10 §2.3）。

### 3.9 `features/palette/` — 命令面板（07）

命令注册表（所有 UI 动作的唯一 id 来源，键位系统与面板共用）、模糊搜索、chord 冲突提示。

### 3.9 `packages/pi-protocol`（共享 TS 包）

- RPC 命令/事件/消息类型的 zod schema（passthrough）+ 推导类型；
- 与 Rust `protocol.rs` 的 fixture 对拍（08 §5）。

### 3.10 `packages/piggy-bridge`（pi 扩展，06 §4）

发布为独立 npm 包；`pi install` 后为 RPC 会话注入 `/piggy:*` 命令与 widget 流。
