# 权限档位与 pi 打包

本文回答两件事：**权限档位是怎么落地的**（Composer 工具行左侧那个选择器），以及**用自定义 pi 打包时配置项与插件怎么处理**。配置来源的源码级细节见 `docs/16-pi-config-and-extensions.md`。

---

## 1. 权限档位

### 1.1 为什么不是"加个字段"那么简单

pi **没有权限模型**。它有三个原语：

| 原语 | 作用 | 时机 | 依据（pi 源码） |
|------|------|------|------|
| `--tools <list>` | 内置/扩展/自定义工具的**总白名单**；在**注册期**过滤（不匹配的工具不进 registry） | 启动 | `core/agent-session.ts` 的 `_isAllowedTool` / `_refreshToolRegistry` |
| `-e <path>` 扩展钩子 | 可在 `tool_call` 里 `block` 一次调用（执行期拦截） | 启动加载 | `core/agent-session.ts::_beforeToolCall` |
| **`pi.setActiveTools()`** | 改"声明给模型"的工具集；**运行期可调**，下一次 agent run 生效，只能点亮已注册的工具 | **运行期** | `core/agent-session.ts::setActiveToolsByName` |

RPC 里**没有** `set_tools` / `set_config` / `reload` 这类命令（`modes/rpc/rpc-mode.ts` 的 case 列表），但扩展 API 有 `setActiveTools()`。**为什么不能用 `--tools` 做档位**：注册期过滤意味着被删掉的工具事后 `setActiveTools()` 也点不亮，`--tools` 与"运行期升档"天然冲突。现在的组合是：

> 启动**不传** `--tools`（全量注册）→ 守卫按档位 `setActiveTools()` 收窄 → `tool_call` 兜底拦截。

代价：插件工具在所有档位都会被**注册**（限制档不声明给模型）；MCP 仍靠 `--no-mcp` 在限制档关掉（§1.2），所以"限制档不拉起本地 MCP 进程"的承诺没变。

另一件必须知道的事：**pi 的 `write`/`edit` 没有工作区边界检查**。`resolveToCwd()` 只做 `~` 展开与相对/绝对路径规整，绝对路径直接落盘；**读工具同样如此**（`read`/`grep`/`find`/`ls` 接受绝对路径与 `~` 展开），而 `~/.pi/agent/auth.json` 里是 API key 明文。因此"工作区内修改"不能只靠工具集成立——必须有路径守卫（§1.3）。

### 1.2 三个档位的真实定义

| 档位 | 运行期工具集（`setActiveTools`） | 守卫扩展 | MCP | 实际能做什么 |
|------|------------------------------|----------|-----|--------------|
| **仅可查看** | 基座 `read,grep,find,ls` + 本档启用的插件工具 + 委派工具（若开启） | 注入（读侧 + 工具集） | `--no-mcp` | 只读工具、结构化提问/任务清单等插件工具；无写、无 shell；读敏感目录（`.pi`/`.ssh`/`.aws`/`.gnupg` 与 agent 目录）被拦；不拉起 MCP |
| **工作区内修改**（默认） | `read,grep,find,ls,write,edit` + 同上 | 注入（写侧 + 读侧 + 工具集） | `--no-mcp` | 可读写文件，写入被守卫限制在会话 cwd 内、读敏感目录被拦；**无 shell** |
| **完全权限** | 不限制（恢复 spawn 时的基线） | 注入（切回限制档时生效） | 不传（用用户自己的配置） | 不限制：含 `bash`/`powershell`、插件与自定义工具、用户 MCP |

> 表里的"运行期工具集"= `pi/permission.rs::active_tools_for` 的结果：基座名单 + 本次注入插件申报的工具（`Manifest::allowlist` 为 true 的）+ 开启委派时的 `subagent`/`subagents_enable`。它被原子写进 `~/.piggy/permission/<tab>.json`（`{mode, all, activeTools}`）。`permission_modes` IPC 只暴露基座矩阵（`tools` = 基座名单），用于选择器文案与兜底展示。
>
> 守卫每轮 `before_agent_start` 重放一次，`tool_call` 再按同一份名单兜底（防"扩展运行期新注册"窗口）。

**为什么限制档显式 `--no-mcp`**：pi 的 MCP 过滤判据是 allowlist 里有没有 `mcp__` 前缀的名字（`_allowlistFiltersMcp`）；`--tools read,grep,find,ls` 之下用户的 MCP 服务器照样被拉起并注册（默认 `exposure: codemode`，不直接声明给模型，但可经 `codemode`/`tool_search` 触达；server 也可配置 `direct`）。"不声明工具"和"不启动进程"是两件事；限制档对用户的承诺包括后者，所以用 `--no-mcp` 在启动期拿掉。代价是从限制档升到完全权限且真配了 MCP 时必须重启换进程（§1.4）。

### 1.2b 「完全权限」不做额外确认

- 切到 Full / 新建 Full 会话**不弹任何额外确认框**；权限选择器本身就是一次显式 UI 选择。
- **已知取舍**：webview 可以静默请求 Full。这不算新增攻击面——被攻破的 webview 本来就能通过内嵌终端 `pty_*`、插件安装等既有能力执行命令；当前信任边界的重点是阻止**静默读文件/密钥**与配置重定向，而不是把 webview 当完全不可信（那需要另一层 capability 隔离）。

### 1.3 守卫扩展（`resources/piggy-guard.js`）

**挂载与生命周期**：

- `session_start`：记录 `pi.getActiveTools()` 作为完全权限档的基线，再按档位收窄；
- `before_agent_start`：每轮重放档位（切档发生在两轮之间）；Full 下以 pi 为权威并刷新基线（让 MCP 新注册的工具自动激活）；
- `tool_call`：每次调用读档位文件；Full 直接放行；限制档先做工具名检查，再做路径检查。

**档位读取与降级链**（`readPermission`）：`~/.piggy/permission/<tab>.json` 是**唯一真相**（切档发生在另一个进程，不能缓存）；文件缺失/半写/不是合法 JSON 时退回 spawn 期环境变量（`PIGGY_PERMISSION_MODE` + `PIGGY_PERMISSION_TOOLS`）；文件解析成功但 `activeTools` 为空、或环境里也没有名单时，限制档**拒绝一切工具调用**（fail-closed；`bash` 不在路径守卫范围内，放过去就是提权）。Full 的 `all:true` 不调用 `setActiveTools`。

**拦截范围**（`checkWrite`/`checkRead`）：

- **写侧**（`write`/`edit`）：目标必须在会话工作区内，**且**不能在敏感目录（即使工作区就是 home）；路径缺失/畸形 `file://` 一律拒。
- **读侧**（`read`/`grep`/`find`/`ls`）：只拦敏感目录（`.pi`/`.ssh`/`.aws`/`.gnupg` + `PI_CODING_AGENT_DIR` 指向的实际 agent 目录），不限制工作区；`grep`/`find` 还会检查**搜索根是否为敏感目录的祖先**（否则 `grep(path:"~")` 会递归读进 `auth.json`）；未提供 path 时按会话 cwd 判。`ls` 只返回目录项名字，不按祖先拒，但目标在敏感目录内照旧拒。
- **路径解析 `resolvePiPath`** 逐字复刻 pi 的 `normalizePath`/`resolveToCwd`：Unicode 空格、`@` 前缀、Windows `/c/`（Git Bash/MSYS/WSL）、`~` 展开、`file://`、相对路径基准；畸形 `file://` 返回 `null` 并拒绝。写侧同样走这个解析，否则 `write("@C:\outside")` 能带出工作区。
- **真实路径**：比较前 `realpath`（目标不存在时逐级向上找存在祖先再拼回尾段），穿透符号链接；边界按**路径段**比较（`/work-other` 不误判进 `/work`）；Windows 上敏感目录比较大小写不敏感，并剥掉 `\\?\` verbatim 前缀。
- **边界现算**（`boundaryFor`）：`ctx.sessionManager.getCwd()` 每次 `tool_call` 现算（会话 cwd 可在同一进程内被 `switch_session` 改变）；`PIGGY_GUARD_ROOTS` 仅作兜底；两者都没有则拒绝一切写入。**不能用 `ctx.cwd`**：它在 pi 里是构造时赋值一次的冻结值，`switch_session` 后不会变。

**失败模式**都指向「宁可挡住，不可静默放开」：

- 限制档找不到守卫脚本时 `spawn_worker` 直接返回 `GUARD_SCRIPT_MISSING`，**不降级**启动；完全权限档找不到守卫只告警（但该进程随后切回限制档时没有守卫可执行；正常安装不会出现）；
- 守卫处理器抛异常时 pi 会阻止该次工具执行（`_beforeToolCall` 重抛/包装为 `Extension failed, blocking execution`）；
- `PIGGY_GUARD_ROOTS` 缺失时守卫在加载期打告警，写入 fail-closed（读侧敏感目录判定不依赖它）。

单测在 `src/test/permission-guard.test.ts`：纯函数覆盖 `boundaryFor`/`checkWrite`/`checkRead`/`resolvePiPath` 等，另有入口级用例钉住"守卫真的把边界接到 `tool_call` 上"（只改"加载时算一次"会让纯函数用例仍绿、入口用例变红）。

### 1.4 切档何时重启

`set_permission_unlocked`（`sessions/registry.rs::plan_set_permission`）只有两条路径：

| 情形 | 动作 |
|---|---|
| 降档 / 限制档之间互切 / spawn 本来就是完全权限 | **就地生效**：原子写 `~/.piggy/permission/<tab>.json`；守卫下一轮 `before_agent_start` 调 `setActiveTools()`；`tool_call` 立刻按新档拦截。不断流、不动进程；返回 `restarted:false`，并广播 `pi:state{permission, runtimeSwitch:true}` |
| 从限制档升到「完全权限」**且**本机/本项目配了 MCP | **重启**：进程 spawn 时带了 `--no-mcp`，MCP 工具从未注册，`setActiveTools()` 点不亮。走与崩溃复活相同的路径（`revive_unlocked`），会话文件与游标不变；不占崩溃重启预算；返回 `restarted:true` |
| 升到「完全权限」但没有 MCP 配置 | 就地生效（`--no-mcp` 在没配置时是 no-op） |

- 判据 `needs_restart(spawn_permission, has_worker, target)`：目标 Full、当前有 worker、且该 worker **spawn 时**不是 Full；再叠 `mcp_configured(cwd)`。
- `mcp_configured` 检查 `<agent>/mcp.json` 与 `<cwd>/.pi/mcp.json` 的 `mcpServers` 非空；解析失败按"有配置"处理（宁可多重启一次）；未考虑项目信任状态，因此可能多重启一次。
- 重启路径**不持 registry 锁**（复活要握手，握着全局锁会让所有标签页一起等）；`abort`（2s 宽限）+ 杀进程树后按同一会话文件、同一档位重新拉起；换档不占崩溃重启预算。
- **流式中（worker Busy）拒绝切档**：会打断回合，且用户看不出「前半段一个档、后半段另一个档」。
- 守卫降级链（任何一环丢了都不能变成"没有限制"）：**档位文件 → spawn 期 env（`PIGGY_PERMISSION_MODE`/`PIGGY_PERMISSION_TOOLS`）→ 拒绝一切工具调用（fail-closed）**。完整语义见 §1.3。

### 1.5 默认值与持久化

- 新标签页继承 `~/.piggy/config.json` 的 `permission_mode`，默认 `workspace`。
- 在某个标签页切档，会同时把它记为**新标签页的默认值**并落盘；设置页的「新会话默认权限」走 `pi_set_default_permission`，只改以后新建的标签页，不动运行中的会话。
- 非法档位值**直接报错**，不静默回落到更宽松的一档（`PermissionMode::parse` 接受 `read-only`/`readonly`/`workspace`/`full`）。
- `perf_config_save` 采用读-改-写，改并发数/标题等设置不会把权限档位重置。

---

## 2. 用自定义 pi 打包

### 2.1 运行期：三种来源，默认系统 pi

设置页「运行」区选择，持久化在 `~/.piggy/config.json` 的 `pi_source` / `pi_path`。发现链（`pi/discovery.rs`）优先级：**`PI_BIN` 环境变量**（永远第一，值不存在直接报错）→ 按来源解析：

| 来源 | 取值顺序 | 缺失/回退 |
|------|----------|-----------|
| **`system`（默认）** | `PATH`（Windows 按 `PATHEXT` 试 `pi.exe`/`pi.cmd`/…，无扩展名 `pi` 只接受真 PE）→ 常见安装位置 → **回退到捆绑** | 系统未装且包内有捆绑 → 报 `bundled`；都没有 → `NotFound` |
| `bundled` | 应用包内 `resources/pi/pi`（Windows `pi.exe`） | 报「应用未捆绑 pi（lite SKU）」，不退回系统 pi |
| `custom` | 设置里填的绝对路径 | 报路径不存在/未填写，不退回其他来源 |

常见安装位置：macOS/Linux `~/.local/bin`、`~/Library/pnpm/bin`、`~/.cargo/bin`、`/usr/local/bin`、`/opt/homebrew/bin`；Windows `%LOCALAPPDATA%\pnpm`、`%APPDATA%\npm`、`~/.local/bin`、`~/scoop/shims`。

**默认必须是系统 pi**：安装包虽然捆绑自定义 pi，但不该劫持用户机器上已有的安装；反过来 `system` 档在系统没装 pi 时会回退到捆绑（并如实把来源报成 `bundled`），免得"装了个包却完全用不了"。

**Windows 上"PATH 里有 pi"不等于"能执行 pi"**：pnpm/npm 同时放无扩展名的 POSIX 壳脚本和 `pi.cmd`；把前者交给 `CreateProcess` 会报 `os error 193`。`exec_names` 按 `PATHEXT` 生成候选并跳过伪造 PE；`direct_command()` 解析 `.cmd`/`.bat` 垫片，直接启动其背后的 node/pwsh 与入口脚本（解析失败才回退垫片）。

`PI_BIN` 生效时设置页会明确提示「被环境变量覆盖，界面选择当前不生效」。macOS 上 GUI 启动的 `.app` 从 launchd 拿不到 shell 环境变量，所以这条主要适合开发/QA（`PATH` 另有启动补齐，§2.1b）。

设置页同时显示**实际生效的那个二进制**（路径 + 版本 + 来源 + 怎么找到的）——设置值不等于结果，必须让人看得见。

### 2.1b 启动时补齐 PATH（`config/shell_env.rs`）

打包后的 `.app` 从 Finder/Dock 启动时环境来自 launchd 而非终端：`PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`。pnpm/npm 装的 `pi` 是 `#!/bin/sh` + `exec node …` 的垫片；发现链的常见位置兜底能找到它，但 nvm/homebrew/pnpm 的 bin 不在 `PATH` 里，于是 `exec node` 失败（`pi 明明在、就是跑不起来`）。

**做法**：`lib.rs::run` 第一件事（早于 `discover()`）跑一次 `$SHELL -ilc '<哨兵>; env'`，把登录 shell 的 `PATH` 并回进程环境；之后所有子进程（pi worker、Fleet 的 `git`、插件 CLI、pty）都继承。为什么不只把 node 目录塞进发现链：那样 pi 自己 `bash` 工具起的子进程仍拿不到 `git`/`python`/用户命令。

护栏（`config/shell_env.rs`）：

| 点 | 做法 | 为什么 |
|---|---|---|
| **必须 `-i`** | `-ilc` 而不是 `-lc` | macOS 上 `zsh -lc` 只读 `.zshenv` + `.zprofile`，nvm 之类通常写在 `.zshrc`（只对交互式 shell 生效） |
| **只认哨兵之后** | 输出里 `rfind(哨兵)` 之后的 `KEY=VALUE` 才算 | rc 文件的横幅/警告会混进 stdout；哨兵用 `\x1f` |
| **有超时** | 5s（`LOGIN_SHELL_TIMEOUT`），超时杀子进程 | 交互式 rc 可能很慢或挂住；超时只意味着没补上，绝不阻断启动 |
| **stdin = null** | 子进程标准输入立刻 EOF | rc 里若有 `read`，不给 EOF 会挂到超时 |
| **只改 `PATH`** | 不 `env_clear`，不接管其它变量 | 别冲掉 `HOME`、代理变量；Windows 直接跳过（GUI 已继承完整环境） |
| **不静默** | 启动日志必打一行（成功/跳过/失败） | 这一层失败的表现是"pi 起不来" |

排查：`PIGGY_NO_SHELL_ENV=1` 关掉本层，`PIGGY_SHELL=/path/to/shell` 换 shell。门禁 `login_shell_path_makes_a_node_shim_runnable`：造真实 `exec node` 垫片，用 Finder 的 `PATH` 复现 `node: not found`，再断言补齐后 `pi --version` 真的跑出 `1.10.0`；把 `-ilc` 改回 `-lc` 会变红。

### 2.2 打包期：把你自己的 pi 放进安装包

| 方式 | 怎么做 | 适用 |
|------|--------|------|
| **`PI_STANDALONE_FILE`** | `PI_STANDALONE_FILE=~/my/pi-darwin-arm64.tar.gz node scripts/fetch-pi-standalone.mjs` | **推荐**：走完整打包链路，只换产物 |
| `PI_STANDALONE_URL` | 换成自己的下载 URL 模板（占位符 `{VERSION}` `{OS}` `{ARCH}` `{ASSET}`） | 有自建发布时 |

产物落位 `resources/pi/`，再由 `tauri.full.conf.json` 的 `resources/pi/**/*` 打进包。内置路径由 `resource_dir()` 决定，布局见 `src-tauri/TAURI_FULL_SKU.md`。打完包后在设置页选「捆绑 pi」即可启用。默认下载版本由 `fetch-pi-standalone.mjs` 的 `--version` 固定为 **1.10.0**，与 `check-pi-pin` 的六处锚点一致。

### 2.2b 捆绑的 **pi 插件**（功能插件，和 pi 本身分开）

`resources/pi/` 装的是 **pi 自己**；`resources/pi-plugins/<name>/` 装的是**给模型用的功能插件**。当前三个：

- `pi-ask`（自研，GPL-3.0-or-later）：结构化提问 `ask_user_question` + 计划模式 `exit_plan_mode`/`/plan`；
- `pi-todo`（收录的第三方，MIT）：任务清单 `todo_enable`/`todo_write` + `/todos`；
- `pi-guardrails`（收录的第三方，MIT）：**覆盖型**写前校验护栏，顶替内置 `write`/`edit`。

| | `piggy-guard.js` / `piggy-bridge.js` | `pi-plugins/<name>/` |
|---|---|---|
| 是什么 | Piggy 的基础设施（权限守卫、Fleet 数据面） | 可选功能，用户能关 |
| 形态 | 单文件脚本 | 目录（`piggy-plugin.json` + 入口 + `lib`/`src`） |
| 注入 | `--extension <file>` | `--extension <dir>`（pi 的 `-e` 接受目录） |
| 顺序 | 守卫 → 桥接 → 捆绑插件 | 同上 |

**为什么捆绑而不是让用户 `pi install`**：目标机器上可能**没有 node/npm**，而 pi 的包管理器是 spawn 系统 `npm` 来装的。捆绑 + `-e` 不需要包管理器，插件目录就是最终产物（plain ESM JS/TS，无 npm 依赖）。

六条纪律（真机探针 `scripts/pi-plugin-probe.mjs` 可复现）：

1. **同名插件会让 pi 直接不进会话**：不同路径的两个扩展注册同名工具时，pi 报 `Tool "…" conflicts with …` 并 exit 1（同一路径传两次 pi 自己去重）。因此 `pi/plugins.rs::resolve` 在注入前扫 pi 的发现目录（`~/.pi/agent/extensions`、`<cwd>/.pi/extensions`，软链按 realpath 比较），发现同名就**不注入**并把原因报给界面（设置 › 通用 › 内置插件）。生产 spawn 与设置页都必须带会话 cwd（否则项目级发现目录瞎着）；pi 已经因冲突退出时，`pi:state.stderrTail` 会被前端翻成可操作提示。
2. **插件工具要进运行期工具集**：限制档只声明档位工具与插件申报的工具；合并点是 `pi/permission.rs::active_tools_for`（基座 + `plugin_tools_for` + 委派工具），spawn 期写档位文件、切档期重写同一份文件——单一真相。未注入的插件不贡献工具名。
3. **清单缺失/入口不存在就不注入**：pi 对加载失败的扩展会报诊断并退出；宁可少一个功能，也不能让用户开不了会话。
4. **目录缺失要留在列表里、并说清是哪一种"没有"**：候选保留 `dir: null` 的项，界面显示「这一份安装里没有这个目录（随包分发不完整：bundle.resources 没登记 resources/pi-plugins）」，与「设置里关掉了」区分。源码树兜底候选会在界面与启动日志里标成**开发态**：它是编译期烧进二进制的构建机绝对路径，打包产物里出现它就说明清单漏登记。
5. **覆盖型插件的工具名不进限制档工具集**：清单写 `"allowlist": false`（`pi/plugins.rs::Manifest::allowlist`，默认 true），`vendor-plugin.mjs` 对应 `--no-allowlist`；闸门是 `active_tools_for(ReadOnly, …)` 的结果里不许出现 `write`/`edit`（`pi/process.rs::override_type_plugin_does_not_widen_a_restricted_allowlist`）。
6. **目录必须登记进两个 SKU 的 `bundle.resources`，且用目录条目而不是通配符**：两个 SKU 都写成 `"resources/pi-plugins"`。Tauri 2.11.5 的 full bundler 在 `resources/pi/**/*` 之后处理 `resources/pi-plugins/**/*` 时只拷插件顶层文件，`*/src/*.ts` 全丢；目录条目走 `WalkDir`，与顺序无关。闸门：`pi/plugins.rs::both_skus_register_the_plugin_directory`（Rust）与 `src/test/plugin-contract.test.ts`（前端）；复验用 `pnpm --filter @piggy/desktop bundle:check`（或看 `Piggy.app/Contents/Resources/resources/pi-plugins/*/src/*.ts`）。**不要写回 `**/*`。**

另有一条跨进程规则：传给 pi 的路径（包括目录形式 `--extension`）先经 `plain_path` 摘掉 Windows `\\?\` 前缀；带前缀的目录会让 pi（node）报 `EISDIR ... lstat 'C:'` 后退出（`pi/resources.rs` 与 `process.rs` 都做兜底）。

### 2.2c 收录第三方插件（`scripts/vendor-plugin.mjs`）

随包插件分两类：**自研**（`pi-ask`，就在本仓，GPL-3.0-or-later）与**收录的第三方**（`pi-todo`、`pi-guardrails`，均 MIT，各有 `vendor.json`）。收录走脚本，不手工复制：

```bash
node apps/desktop/scripts/vendor-plugin.mjs --from ~/Project/pi-todo --name pi-todo \
     --entry index.ts --tools todo_enable,todo_write --commands todos --title '任务清单（DSH 风格）'
node apps/desktop/scripts/vendor-plugin.mjs --check   # CI 跑这条：文件内容与 vendor.json 对不上就红
```

脚本钉住四件事：

1. **出处**：`vendor.json` 记来源路径、上游 commit、许可证与每个文件的 sha256；
2. **许可证**：上游必须有 `LICENSE*` 文件，或 `package.json` 写明 SPDX（没有就**拒绝收录**）；没有 LICENSE 文件时按 SPDX 补正文（目前只支持 MIT）；有文件时文件优先、SPDX 只作标签；
3. **漂移**：`--check` 重算哈希；本地被就地改过、或忘了重跑收录，CI 会红；
4. **清单**：`--tools`/`--commands` 必须显式写（无默认值）——工具名会被并进限制档的运行期工具集，猜错等于告诉模型"你有这个工具"而它不存在。

收录完的收尾（脚本会提醒）：把名字加进 `config/app.rs::default_bundled_plugins()`；跑 `pi-plugin-probe.mjs`（真 pi 能否加载）；确认新目录被两个 SKU 的 `resources/pi-plugins` 条目覆盖；把许可证登记进 `THIRD_PARTY_NOTICES.md` 与 `legal.rs::THIRD_PARTY`（两份互为金标，但**两边同缺时测试是绿的**，所以还要把清单改全）。

#### pi-guardrails（覆盖型插件）

顶替 pi 的 `write`/`edit`，另含写前校验（拦「改已存在但没读过的文件」）、锁内 CAS、原子发布、空响应兜底、bash 证据化、重复调用提醒。MIT，`Copyright (c) 2026 wxk6b1203`。收录时必须带 `--no-allowlist`（§2.2b 纪律 5）。

**它与 Piggy 路径守卫不冲突**：`piggy-guard.js` 挂 `tool_call` 钩子，pi 的会话层按**工具名**触发（`_beforeToolCall`），与"工具是谁注册的"无关；注入顺序保证守卫先注册、先判定（`process.rs::cli_args`：守卫 → 桥接 → 捆绑插件）。

行为组合验证 `pnpm --filter @piggy/desktop pi:guard-combo`（`scripts/guard-combo-probe.mjs`；三次极小模型调用，诊断脚本、不进 CI）：

| 回合 | 期望 | 断言的是"拦截真的发生了" |
|---|---|---|
| 往工作区**外面**写 | 路径守卫拦 | 事件流里有一条对该路径的拒绝、理由含 `在工作区之外`（终态：文件仍是原内容） |
| 改工作区内**已存在但没读过**的文件 | pi-guardrails 拦 | 事件流里有一条对该文件的拒绝、理由含 `file has not been read`（终态只作辅助） |
| 在工作区内**新建**文件 | 放行 | 调用没被拒 + 文件真建出来了（反向断言，免得上面两条"永远绿"） |

⚠️ **判据必须是"那次调用被拒了、理由是哪个护栏"，不能是"文件最终没变"**：被拦之后模型常自己 `read` 一次再重试（正是拦截文案建议的修复动作），文件会合法地变成新内容；反过来模型没调工具时文件也没变。脚本读 `--mode json` 事件流（`tool_execution_start` 带 args、`tool_execution_end` 带 isError 与结果文案，靠 `toolCallId` 关联；`tool_execution_end` 本身不带 input/args）。反向验证：摘掉两个 `-e` 后 ①② 应变红、③ 仍绿。本机跑要带 `-ne`（用户自己装过同名 `pi-guardrails` 时 pi 会因工具名冲突退出；`-ne` 只关扩展发现，显式 `-e` 不受影响）；脚本自己带 `PIGGY_PERMISSION_MODE=workspace` 与 `PIGGY_PERMISSION_TOOLS=read,grep,find,ls,write,edit`。

设置页「内置插件」块（`features/settings/BundledPluginsRow.tsx`）显示每个插件的名字、说明、申报的工具与命令、许可证、目录、来源（随包/开发态）以及**这次装不装 / 为什么不装**。它不在 pi 自己的「插件」页里，因为那一页扫的是 pi 的发现目录，`-e` 注入的东西天然不在其中。契约测试 `src/test/plugin-contract.test.ts` 对每个随包插件核对：入口存在、有 LICENSE、`vendor.json` 哈希对得上、不依赖 npm 包。

### 2.2d 写边界必须**每次调用现算**

`piggy-guard.js` 是两个限制档**唯一**的边界执行点。边界 = **会话自己的工作目录**（`ctx.sessionManager.getCwd()`，每次 `tool_call` 现算）；`PIGGY_GUARD_ROOTS`（spawn 时注入）降级为兜底；两者都没有则 fail-closed（拒绝一切写入）。不能用 `ctx.cwd`（冻结值）；`switch_session` 改会话 cwd 而不改进程环境，所以 `sessionManager` 才是活的。单测在 `src/test/permission-guard.test.ts`：除纯函数 `boundaryFor` 外，入口用例必须钉住"守卫真的把 `tool_call` 接到了现算边界"——把守卫改回"加载时算一次"，纯函数用例仍绿，只有入口用例变红。

### 2.3 必须保持的契约

自定义 pi 只要满足这些，Piggy 就能驱动它（除此之外**没有任何版本协商/最低版本门禁**，`pi --version` 只验退出码 0）：

- `--mode rpc` 的 JSONL 分帧：一条命令一行、LF 结尾；`{type, id}` 且 `id` 是**字符串**；
- `pi/client.rs` 用到的那批 RPC 命令（02 §3.2）；
- 响应信封 `{type:"response", id, command, success, data|error}`；
- `get_state` 的 `sessionFile`/`sessionId`；`get_entries` 的 `leafId`；
- `pi/protocol.rs` 匹配的那批事件 `type`；
- Piggy 会传入的 CLI 形态：`--session <path>`、`--no-session`、`--name <name>`、`-e/--extension <file|dir>`、`--no-mcp`（限制档）、`--append-system-prompt <file>`（委派开启时）；**不传 `--tools`**；
- 扩展/插件需要 `setActiveTools`、`tool_call` 钩子、`sessionManager.getCwd()`（守卫与运行期切档依赖）。

### 2.4 配置项：pi 从哪读

优先级（`docs/16` 有完整展开）：

```
CLI 参数  >  环境变量  >  项目 .pi/settings.json  >  全局 ~/.pi/agent/settings.json  >  代码默认值
```

- **全局 agent 目录**：`~/.pi/agent/`，放 `settings.json` / `auth.json` / `models.json` / `keybindings.json` / `trust.json` / `mcp.json` / `SYSTEM.md` / `APPEND_SYSTEM.md` / `extensions/` / `skills/` / `prompts/` / `themes/` / `sessions/`。可用 `PI_CODING_AGENT_DIR` 或 `--agent-dir` 改道（`--agent-dir` 优先）。
- **项目目录**：`<cwd>/.pi/`，同名文件覆盖全局、资源列表合并；**只在项目被信任时加载**（信任状态存 `<agent-dir>/trust.json`，默认 `defaultProjectTrust: "ask"`）。例外：`sessionDir` 在解析信任前就会读取；`AGENTS.md`/`CLAUDE.md` 在 `.pi/` 之外，且**不受信任门控**。
- **没有 `--config` 参数**；`pi config` 是 TUI 子命令；`--agent-dir` 存在但 Piggy 不传。
- RPC 的 `set_model` / `set_thinking_level` **不写 settings 默认值**（`persist:false`），但会话文件会追加 `model_change` / `thinking_level_change` 条目；`set_model` 还会记 `model_change`。

**Piggy 侧的配置路径**：

1. `config/paths.rs::agent_dir()` 与 pi 同口径：`PI_CODING_AGENT_DIR` → `$HOME/.pi/agent`（Windows 上 `USERPROFILE` 优先、`HOMEDRIVE+HOMEPATH` 兜底）；设置/认证/模型面板、侧栏会话列表都走它。spawn 不额外传 `--agent-dir`，子进程继承环境，所以与 pi 看到的目录一致。
2. 会话根 `config/pi_files.rs::sessions_root_spec()`：`PI_CODING_AGENT_SESSION_DIR` > settings 的 `sessionDir` > `<agent>/sessions`；Piggy 不传 `--session-dir`，但总是显式 `--session <文件>`。
3. 若自定义 pi 在 `package.json` 的 `piConfig.configDir` 改了默认配置目录名（如 `.pi2`）且未设 `PI_CODING_AGENT_DIR`，Piggy 仍按 `~/.pi/agent` 找，会与 pi 分叉——当前不支持读取该字段。
4. **`PI_BIN` 在 macOS GUI 启动时拿不到**：`.app` 的环境来自 launchd 而非 shell（§2.1b 补的是 `PATH`，不是把整个 shell 环境搬进来）；要固定用自带/自定义二进制，走 §2.2 的打包路径。

### 2.5 插件（pi 里叫 **extension**）

- 加载**与运行模式无关**：RPC 模式下扩展照常加载（pi 在进入 `runRpcMode` 之前完成 resource loader）。
- 发现：CLI `-e` 路径；全局 `<agent-dir>/extensions/` 与（信任后的）项目 `.pi/extensions/`，只扫一层——`*.ts`/`*.js`、`*/index.ts|js`、或带 `pi.extensions` 的 `*/package.json`；`settings.json` 的 `packages`/`extensions`（npm/git/本地路径）；内置扩展以 `builtin:<name>` 表示。
- 包通过 `package.json` 的 `pi` 字段声明资源：`{ "pi": { "extensions": [...], "skills": [...], "prompts": [...], "themes": [...] } }`。
- 扩展入口：`export default function (pi: ExtensionAPI) {}`，可 `on(<事件>)`、`registerTool`、`registerCommand`、`registerFlag`、`registerProvider`、`setActiveTools` 等。
- **MCP**：pi 1.10.0 内置 `mcp` 扩展，配置读 `<agent-dir>/mcp.json` 与项目 `.pi/mcp.json`（项目配置在信任后生效）；工具以 `mcp__<server>__<tool>` 命名，默认 `exposure: codemode`（经 `codemode`/`tool_search` 触达，`direct` 可直接声明）。`--no-mcp` 关掉内建 MCP 支持；`--tools` 不会移除 MCP，除非 allowlist 里的条目以 `mcp__` 开头。Piggy 在限制档显式传 `--no-mcp`（§1.2），完全权限档留给用户配置；这也是运行期切档唯一的例外（§1.4）。
- `get_commands`（Composer 的 `/` 补全）只有三个来源：extension、prompt 模板、skill；**内置 TUI 斜杠命令不在其中**。
- ⚠️ **自定义 pi 带的扩展工具默认在限制档不可见**：限制档只声明基座工具 + 随包插件申报的工具 + 委派工具；用户自己的扩展工具要显式进运行期工具集，或把该标签页切到「完全权限」。

### 2.6 打包 standalone 的约束

1. **资产名**：pi release 资产是 `pi-{os}-{arch}.{ext}`，os ∈ `darwin|linux|windows`（`process.platform` 的 `win32` 需映射）。`fetch-pi-standalone.mjs` 按此下载并校验（显式 `PI_SHA256` → release 的 `SHA256SUMS` → 警告；`PI_SKIP_SHA256=1` 仅本地调试）。
2. **必须整包**：pi 是 Bun 单文件可执行，资源按 `dirname(process.execPath)` 解析；`export-html/`、`theme/`、`package.json`、`photon_rs_bg.wasm` 必须跟二进制放一起，否则 `pi_export_html` 在 full SKU 里会抛异常（`core/export-html/index.ts` 的 `readFileSync` 无保护），版本号也会变成 `0.0.0`。
3. 脚本解包到临时目录后整体落位 `resources/pi/`（二进制在根、其余资源保留相对结构）；`tauri.full.conf.json` 用 `resources/pi/**/*` 收全部子目录。默认版本 **1.10.0**。

### 2.6a 代理（`fetch-pi-standalone.mjs`）

公司网络里 `github.com` 可能只能过代理。脚本直接读 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`（大小写都认；代理 URL 可省略 scheme，按 `http://` 处理）：

| 目标 | 代理 | 做法 |
|---|---|---|
| 无代理 | — | 直接 https/http |
| `http://` | `HTTP_PROXY`/`http_proxy` | absolute-form 请求行 |
| `https://` | `HTTPS_PROXY`/`https_proxy`（回落 `HTTP_PROXY`） | `CONNECT host:443` → 隧道 socket 上 TLS → HTTP/1.1 |

- `user:pass@` 转成 `Proxy-Authorization: Basic …`（percent-encoding 解码）；`NO_PROXY` 支持 `*`、`.corp.example` 后缀、`host:port`（端口不匹配不绕过）；只支持 HTTP(S) 代理，SOCKS 明确报错；
- `--print-proxy <url>` 只解析并打印（不联网），排查"到底有没有走代理"；
- 实现约束：`CONNECT` 之后不能用 `https.request({agent:false,createConnection})`（Node 24 会忽略自定义连接直连，或对已加密 socket 再做 TLS）；可行形态是自定义 `http.Agent` 的 `createConnection` 直接返回那条 TLS socket。

### 2.7 许可：full SKU 是在**再分发 pi**

捆绑 pi 是把别人的作品放进自己的安装包分发。**pi 1.10.0 的许可证**（`v1.10.0` tag 的 `LICENSE`）是 MIT，版权人 `Copyright (c) 2026 Earendil Inc.`；MIT 的义务是"版权声明与许可声明随所有副本一起给"，所以：

- `src-tauri/resources/pi-LICENSE.txt` 是随包副本（带 Piggy 说明头 + MIT 正文），登记在**两个** SKU 的 `bundle.resources` 里；正文与上游 1.10.0 `LICENSE` 逐字节一致（版权行 `Copyright (c) 2026 Earendil Inc.`，sha256 `4780a6e9…`）；
- `THIRD_PARTY_NOTICES.md`、`legal.rs::THIRD_PARTY`、`license.test.ts`、`about-dialog`/`mockBackend` 里的版权人必须随 pi 升级一起更新（本次 1.10 升级已同步）；
- **不要指望 pi 的 release 资产自带许可**：当前解包出的 macOS standalone 资产里没有 LICENSE；包里有没有是上游打包细节、随时会变，义务在分发方 Piggy 这边；
- Piggy 自身是 GPL-3.0-or-later（`LICENSE` + 各 manifest 的 `license` 字段 + README）。MIT 与 GPLv3 兼容，但**署名不能省**，分发安装包时须一并提供 Piggy 的完整源码。

**界面呈现（GPL §5(d)）**：系统菜单里挂「许可与第三方声明」——macOS 在 App 菜单「关于」正下方，其它平台在 Help（`legal.rs::build_app_menu`；从 `Menu::default` 出发，否则 ⌘C/⌘V 等编辑键会失效）。点它打开应用内的「关于 Piggy 与许可」对话框（另有两个入口：命令面板、侧栏版本号），内容含版权行、无担保声明、gnu.org 链接、第三方组件表和 **GPLv3 全文**；原生「关于」面板显示 `bundle.copyright`（两个 SKU 都设了）。细节见 03 §2.17、04 §2.5。

一致性由 `apps/desktop/src/test/license.test.ts` 与 `legal.rs` 的单测锁住（漏 `license` 字段、把许可文件从资源清单删掉、或"顺手润色" LICENSE 都会红）。

### 2.8 Windows 打包的两个约束

#### 2.8a `vite build` 不能落回 esbuild 转译

`apps/desktop/vite.config.ts` 固定 `build.target: 'esnext'` + `build.minify: 'terser'`（`terser` 为 devDependency）。原因：若 `target` 不是 `esnext` 或 `minify` 是 `esbuild`，Vite 的 `vite:esbuild-transpile` 会在 renderChunk 阶段把每个产物 chunk 再交给 esbuild；Monaco 的 `json.worker`（1.2MB）与 editor chunk（6MB+）超过 esbuild 的 1MB 阈值，esbuild 会先写 `%TEMP%\esbuild-*` 再由 Go 侧删除，Windows Defender 的实时扫描短暂占住文件会让 `vite build` 失败。源码降级目标仍由 `tsconfig.base.json` 的 ES2022 决定，terser 是纯 JS、不落临时文件。**判据**：Windows 上 `pnpm build` 通过；改回任一旧配置前，先在 Windows 上验证。

#### 2.8b 子进程不弹控制台黑框

发布构建是 `windows_subsystem = "windows"` 的 GUI 进程；`CreateProcessW` 默认会给控制台子进程分配新窗口。`src/process_ext.rs` 给 `std::process::Command` 与 `tokio::process::Command` 提供 `NoConsoleWindow::no_console_window()`（Windows 设 `CREATE_NO_WINDOW = 0x0800_0000`，其它平台空操作），所有**非 UI** spawn 都调用它：

| 来源 | 子进程 | 时机 |
|---|---|---|
| `open_in_app::prefetch_icons` | 每个「打开方式」应用一个 `powershell.exe` | 启动后台预热 |
| `pi::discovery::verify` | `pi --version`（Windows 可能是 `cmd.exe` 垫片） | 每次发现 pi |
| `pi::process::spawn_worker` | 每个 tab 一个 `pi`（`cmd.exe` → `node.exe`） | 建会话/切档复活 |
| `pi::client::kill_process_tree` | `taskkill` | 收 worker |
| `fleet::create_worktree` | `git` | Fleet worktree |
| `plugin::cli::run` | `pi install/remove/update` | 插件管理 |
| `open_in_app::host::run_bounded` | `reg.exe` / `powershell.exe` | 应用解析、图标 |
| `sessions::title::generate` | 一次性 `pi -p` | 生成标题 |

**不要**给 `open_in_app::host::detach()` 那条路加：它已用 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP` 表达"脱离父进程、不继承控制台"，再叠 `creation_flags` 会覆盖原有标志。`explorer.exe`、文件关联打开属于**用户要看见的 UI**，也不该隐藏。**判据**：发布版启动、建 tab、切档、打开「打开方式」菜单时，任务管理器里 `pi`/`powershell`/`cmd` 子进程都不带可见控制台窗口；开发版（带控制台）保持原样。

---

## 3. 由缺陷沉淀的硬约束（勿回退）

1. `auth.json` 的 API key 条目字段名是 `key`（不是 `api_key`）；裸字符串条目非法，pi 的 loader 会抛错导致整个 auth.json 不可用。
2. `perf_config_save` 必须读-改-写：从零构造会重置权限档位/pi 来源等未传字段。
3. `tauri.full.conf.json` 只能是纯 JSON（schema `additionalProperties:false`，写 `$comment` 会导致 full SKU 构建失败）；`--config` 合并时**数组整体替换**，基础 `resources` 的每一项都要在 full 里重复。
4. `resources/pi/**/*` 必须用 `**/*`（`*` 不跨目录），否则 `export-html/` 等子目录不进包；full SKU 缺 `piggy-guard.js` 会让限制档 `GUARD_SCRIPT_MISSING` 拒绝启动。
5. standalone 资产名按 `pi-{os}-{arch}.{ext}`，并校验 SHA256；不能只拷二进制。
6. `tauri::Builder::setup` 覆盖而非追加：所有启动接线（托盘、pi、守卫、watcher）必须在同一个 closure 里。
7. `tests/contract.rs` 必须能在 `--features contract` 下编译（`discover` 传参齐全）；契约测试用真实 pi 与已配置 provider。
8. 插件目录以目录条目 `"resources/pi-plugins"` 进两个 SKU（不要 `**/*`）；覆盖型插件维持 `allowlist:false`；同名扩展不注入。
9. 传给 pi 的路径去掉 `\\?\` verbatim 前缀（尤其目录形式 `--extension`）。
10. 轨迹/转录与真实事件字段对齐：`get_messages` 的 `data` 是 `{"messages":[…]}`；`compaction_row` 永不输出 `systemMessage`；`entry_appended` 不是所有持久条目的通配通知。
