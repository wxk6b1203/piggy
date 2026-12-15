# 06 · 子代理设计（Fleet 编排与 pi-subagents 桥接）

> 上游：[01-architecture.md](01-architecture.md)、[02-pi-rpc-integration.md](02-pi-rpc-integration.md) · 下游：[03-module-design.md](03-module-design.md) §2.13

## 0. 设计立场

"子代理"在 Piggy 中有**两个不同的真实所指**，必须分开设计、分开呈现，不能混为一谈：

| 层 | 定义 | 谁是监督者 | 机制 |
|---|---|---|---|
| **A. 宿主 Fleet** | Piggy 自己编排的多个 pi 会话工作进程（并行任务、角色模板） | Piggy（Rust `fleet/`） | 纯 RPC：spawn 多 worker + `prompt`/`steer`/`abort`/结果收集 |
| **B. pi-subagents 桥接** | 用户会话**内部**由 [pi-subagents](https://github.com/nicobailon/pi-subagents) 扩展派生的子代理（模型调用 `subagent` 工具） | pi 进程内的扩展 | piggy-bridge 扩展 + pi-subagents 的 in-process event-bus RPC v1 |

## 1. 为什么 A 层不基于 pi-subagents 实现

1. pi-subagents 的 `subagent` 工具是**模型工具**：由模型决定是否/如何调用；Piggy 需要**用户直接驱动**的并行（用户点按钮就开三条 lane），绕过模型决策没有协议通道；
2. A 层只需要 RPC 已有能力（prompt/steer/abort/get_last_assistant_text），零扩展依赖、零版本耦合；且失败域隔离——A 层编排崩溃不影响用户会话内已安装的任何扩展。

## 2. 为什么 B 层不重造子代理运行时

pi-subagents（当前 `0.90.0`）已解决：子代理定义（agents/*.md）、worktree 隔离、workflows、async runner、watchdog、mission、steer/interrupt/resume 语义。重造 = 与生态为敌。它的官方集成缝（`docs/extension-api.md`）提供了够用的桥面：**in-process event-bus RPC v1**——任何 pi 扩展都可以监听 `subagents:rpc:v1:ready`、经 `subagents:rpc:v1:request/reply:<id>` 调用 `ping/status/manage/spawn/steer/interrupt/stop/resume/cost`。piggy-bridge 就是一个使用该缝的普通扩展。
当前 Pi 锚点为 `1.10.0`；RPC 方法、能力位与事件名都以 pi-subagents 的 `ping` 能力协商为准，不硬编码版本号。用户价值上，A 层给用户**直接驱动**的并行编排（不经模型决策），B 层让**模型自主委派**的子代理在 GUI 中可见、可控；两者共用 Fleet 面板 UI，但数据源与控制通道不同。

## 3. A 层：宿主 Fleet 编排

### 3.1 概念模型

```
FleetRun（templateId / task / cwd）
 ├─ lanes[]: { key, role, prompt, dependsOn[], worktree, status, tabId?, resultText? }
 │    每个 lane 绑定一个 worker（复用 01 §2.3 全套生命周期）
 └─ Run: Running → Done | Aborted；Lane: Pending → Running → Settled | Failed
```

### 3.2 内置模板

| 模板 | lanes | 用途 |
|---|---|---|
| `scout-review-build` | scout(只读) → review(只读) + build(读写，独立 worktree) | 常规特性开发 |
| `parallel-review` | N × reviewer（正确性 / 测试 / 复杂度） | 代码评审 |
| `research` | res-1 / res-2（调研）→ synth（汇总） | 调研汇总 |

模板是 Rust `fleet.rs` 里的纯数据（`label` / lanes 的 `key` / `role` / `prompt` / `depends_on` / `worktree`）；`build_run` 在启动前拒绝空模板与依赖环，`ready_lanes()` 只返回 Pending 且依赖全 Settled 的 lane。提示词中的 `{task}` 注入任务、`{upstream}` 注入依赖 lane 的结果；角色 = 初始 prompt 模板（含工具限制说明），无独立的 `--provider/--model` 或 thinking 配置。`custom` 是空 lane 占位：当前没有模板编辑 UI，空模板无法启动。

### 3.3 控制流

| 操作 | 实现 |
|---|---|
| 启动 lane | 调度器 `start_ready_lanes` 经 `registry::create_tab_unlocked` 建 tab（`NoSession`，标签 `fleet:<run>/<lane>`；cwd = 项目目录或该 lane 的 worktree；权限档 = 当前默认档）→ `prompt(role + task，含 {upstream})` |
| 追加指令 | `fleet_steer`：lane worker 处于 Busy 时以 `steer` 发送，空闲时作为普通 prompt 补发 |
| 中断 | `fleet_abort`：对存活 lane 依次 `clear_queue` + `abort`，run 置 Aborted |
| 进度 | `fleet:changed` 全量快照（run / lane 状态 + 160 字结果预览）；lane worker 的事件仍走普通 tab 同一条管线 |
| 结果 | `lane_step`：Busy 后回到 Ready = Settled，取 `get_messages` 的最后一条 assistant 文本；Crashed/Stopped = Failed |
| 顺序依赖 | `ready_lanes()` 构成 DAG；lane settle 后触发 `schedule_run` 拉下一批就绪 lane；`{upstream}` 在 `render_prompt` 注入。模板可声明汇总 lane（如 `research` 的 `synth`）读取上游结果；当前没有额外人工确认步骤 |

### 3.4 资源与安全

- lane worker 计入 `maxWorkers`（05 §4.2）；额度不足时调度器每 500ms 重试、最多等 30 分钟，run 不会因全部 lane 同时撞上限而永久停在 Pending；lane 继承创建时的默认权限档（不偷偷提权）；
- **写冲突防护**：模板以 `worktree: true` 标记可写 lane；调度器在 `git worktree add` 到 `<repo>/.piggy-worktrees/<run 前 8 位>-<lane>`（存在则复用），失败时回退主 cwd 并记日志。其余 lane 共享 cwd；

### 3.5 与普通标签页的关系

lane 本身就是 registry 里的一个 tab（`NoSession` worker），只是 UI 挂在 Fleet 摘要视图里。`fleet_open_lane` 返回该 tab 的 `TabSnapshot`，前端 `openSessionTab` 把它挂进主窗口 dockview，获得完整转录视图（会话 tab，04 §1.3）。反向"把普通 tab 收编进 Fleet"当前没有入口。

## 4. B 层：piggy-bridge 扩展桥接 pi-subagents

实现：`packages/piggy-bridge/`（TS，类型对着 pi 1.10.0 的 `ExtensionAPI` 校验）；构建产物 `apps/desktop/src-tauri/resources/piggy-bridge.js` 由 `pnpm build:bridge` 生成，并由测试守卫新鲜度；Rust 在所有档位以 `pi --extension` 注入（`pi/resources.rs::bridge_script_path`）。真机数据面与降级路径见 02 §9 C12/C13；UI 侧见 09 §5.2。

### 4.1 形态

- workspace 包 `packages/piggy-bridge`（TS，pi 扩展规范，`main` 指向 `src/index.ts`，也可作为普通 pi 扩展单独加载）；加载即注册 `/piggy:*` 扩展命令并接上 pi-subagents 的 RPC v1 事件缝；未安装 pi-subagents 时不报错退出，每个动词明确回 `{ok:false,error:"pi-subagents 未安装"}`，Fleet 面板切到降级提示。

### 4.2 通道设计（只用文档化能力，02 §8 约束内）

**关键约束**：RPC 模式的 extension 能力 = Extension UI 子协议（dialog + fire-and-forget）+ 扩展命令（经 `prompt` 即时执行）。**RPC stdout 不转发任意自定义扩展事件**（02 §4.1 事件表是封闭集合）。因此桥接通道如下（不用 `pi.sendMessage` 回传数据：会写进会话、污染上下文并按 token 计费；`set_editor_text` 劫持是显式数据面，双向带版本前缀，属于两端同仓的私有约定）：

| 方向 | 机制 | 说明 |
|---|---|---|
| GUI → bridge（请求） | `prompt` 发送 `/piggy:<verb> [args]` | 协议保证扩展命令**流式中也立即执行**（02 §7.2），匹配"运行中查询舰队状态"；不消耗模型 token |
| bridge → GUI（应答/数据） | `ctx.ui.setEditorText("PIGGY:1:"+json)` + `ctx.ui.notify`（人读摘要） | fire-and-forget；前端把 `PIGGY:1:` 载荷劫持为数据面，不落到真实草稿 |
| bridge → GUI（持续状态） | `ctx.ui.setWidget('piggy-fleet', lines)` | bridge 发出舰队状态行（pi 的签名是 `setWidget(key, content, options)`）；前端当前未消费该请求——`handleFireAndForget` 只派发 `notify`/`set_editor_text`，`uiStore.widgets` 与 `SessionWorkspace` 的渲染槽位已在位 |
| bridge → GUI（主动推送） | 订阅 `subagent:async-complete` → 自己发一次 `status` 载荷 | 子代理完成时主动刷新，不必让前端轮询；载荷带 `trigger:"async-complete"`；需此前至少调用过一次 `/piggy:*` 命令记下 ui 上下文 |

**载荷形状**：

```json
{"kind":"status","ok":true,
 "status":{…status 应答原样（fleet/asyncSnapshot/text）…},
 "lanes":[{"agent":"scout","status":"failed","elapsed":5024}]}
```

`lanes` 在顶层是刻意的：它是 bridge 自己的归一化产物（`statusToLanes`），不在 pi-subagents 的应答里。前端 `stores/fleet.ts` 顶层优先、`status.lanes` 兜底。

### 4.3 桥接动词（`/piggy:` 命令集）

| 命令 | 转发到 subagents RPC v1 | 说明 |
|---|---|---|
| `/piggy:status` / `/piggy:fleet-refresh` | `status` | 全舰队快照（fleet DTO + asyncSnapshot）→ JSON 载荷回传并刷新状态行；`fleet-refresh` 是 status 的别名（面板刷新按钮用同一个契约） |
| `/piggy:spawn <agent> <任务>` | `spawn` | **用户直接派发子代理**（不必等模型调用 `subagent` 工具）。RPC spawn 只支持 async，固定带 `async:true`；回执 `details.asyncId` 是后续 steer/stop 的目标 |
| `/piggy:steer <runId> [index] <消息>` | `steer` | 转向；回执 `details.steering.deliveryStatus` 原样回传 |
| `/piggy:interrupt <runId>` | `interrupt` | 中断当前回合 |
| `/piggy:stop <runId>` | `stop` | 停止后台 async run（需存活 run 目录） |
| `/piggy:resume <runId> <消息>` | `resume` | 续跑 |
| `/piggy:cost` | `cost` | 成本/用量报告；**按能力位 `ping.capabilities.cost` 门控**（当前 0.90.0 已声明），缺能力时明确报错而不是假装成功 |

能力协商：监听 `subagents:rpc:v1:ready` 的载荷即为 `ping` 结果（`methods` / `capabilities` / `session`），请求走 `subagents:rpc:v1:request`，回执走 `subagents:rpc:v1:reply:<requestId>`（**必须先订阅回执频道再发请求**，否则丢回执；默认 15s 超时）。未收到 ready 时每个动词都回 `{ok:false,error:"pi-subagents 未安装"}`——不允许静默无声。bridge 只暴露上表动词，不提供 `manage`、workflow/script 参数或自定义参数拼装。

### 4.4 B 层在 UI 的呈现

- 会话内模型调用 `subagent` 工具 → 转录里就是普通工具行（助手消息的 `toolCall` 块带 agent/task，执行期长，结果随 `toolResult` 的 `message_end` 落地）——**无需 bridge 也可用**；
- 装入 bridge 后：查询或子代理完成推送时，Fleet 面板的"会话内子代理（B 层）"分组显示 lane 行（agent · 状态 · 耗时 · tokens · cost）；刷新按钮发 `/piggy:status`（扩展命令，**不经过模型**，随时可点）；子代理完成时 bridge 主动推一次快照，前端无需轮询；缺 pi-subagents 时显示"未安装"降级提示而不是永远转圈。

### 4.5 安全与尊重边界

- bridge 不代用户批准任何 `confirm`（需要确认时走 `ctx.ui.confirm/select` 正常弹窗）；Fleet 面板的操作按钮仅覆盖文档化动词；不抓取/解析 pi-subagents 内部模块（官方缝之外的一切视为私有 API，禁用——升级兼容性的前提）。两个包各自安装、运行时互相不可解析，这是硬约束而非偏好；子代理权限继承所需的两个注册表是公开的进程内契约（见 §6.3），bridge 用 `Symbol.for(...)` 访问，不把 pi-subagents 变成构建依赖。

## 5. 呈现统一：Fleet 面板

```
Fleet 面板 = [宿主编排] Runs（A 层：模板选择 / 任务 / 启动、runs 与 lane 状态、结果预览、[↗] 提升、steer 输入）
           + [会话内] 当前活动会话（B 层：刷新、同步时间/未安装提示、lane 行 agent · 状态 · elapsed · tokens · cost）
```

两层数据源不同（A：Rust 事件流 `fleet:changed`；B：bridge 查询/推送 → `set_editor_text` 载荷），但视图模型统一（`fleetStore`），交互动词语义对齐（steer 在两层都是"给这条 lane 追加指令"）。

GUI 驻留位置：右栏 "Fleet（子代理）" 视图（04 §1.6）。**入口按钮当前隐藏**（`RightBar.tsx` 的 `SHOW_FLEET_ENTRY = false`）；视图与 `fleet:*` 通道仍在，可由 `rightbar-view` 事件打开。lane 提升为标签页走 `fleet_open_lane` → `openSessionTab`（§3.5）。

## 6. 主动委派开关（设置 › 通用 › 子代理委派）

### 6.1 为什么需要它：pi 默认偏保守

pi-subagents 对"模型主动委派"刻意设了多层约束（当前 0.90.0）：

| 层 | 机制 | 原文 / 行为 |
|---|---|---|
| ① 工具门控 | `toolActivation` 默认 `"auto"`：模型支持会话中新增工具时，新会话只激活 `subagents_enable`，`subagent` / `bg_wait` / `subagent_supervisor` 已注册但未激活；不支持中途加工具的模型直接以 `subagent` 开头（避免 prompt cache 失效）。调一次 `subagents_enable({})` 后，`subagent` 在下一个模型请求出现 | `docs/configuration.md#toolactivation`、`docs/tool-reference.md` |
| ② loader 描述 + prompt 提示词 | 调不调 loader 本身就是授权判断；载荷与 skill 都要求授权来自当前请求或适用指令 | *"Direct execution is the default; **complexity alone never authorizes delegation**."*；*"Authorization must come from the current request or applicable instructions; complexity alone is not authorization."*；skill：*"the parent works directly unless the operator requests delegation in the current request or through applicable user/project instructions."* |

对照 DSH：`subagent` 常驻工具表、提示词写 *"Use subagent in the background by default"* —— 方向正好相反。另外，pi-subagents 随包的 13 个 agent 均未设置 `advertise: true`，因此 `<advertised_subagents>` 目录默认不注入；Piggy 的策略文件自带花名册。

### 6.2 实现

```
设置开关（~/.piggy/config.json: subagent_delegation，所有档位）
 ├─→ pi --append-system-prompt resources/piggy-subagent-policy.md   ← 授权 + 边界 + 花名册
 ├─→ 限制档运行期工具集追加 subagent,subagents_enable（完全权限不限制）
 └─→ env PIGGY_SUBAGENT_DELEGATION=1
       └─→ bridge before_agent_start: setActiveTools([...,'subagent'])
             + 注册边界：capability ceiling（父会话工具名单）+ required child extension（piggy-guard.js）
```

- **策略文件** `resources/piggy-subagent-policy.md`：自称"这就是 pi-subagents 要的那个授权"，并给出**有界**的委派规则（该委派 / 不该委派 / 纪律 / 花名册）。它落在系统提示词的 `<addendum>` 段，排在 `rules` 之后（后续还有 `project_context` / `skills` / `cwd` / `model`），正面对冲 pi-subagents 的谨慎默认；`subagents_enable` 仍保留在策略里作为兜底（模型/provider 无法中途加入工具，或绕过自动激活路径时，仍可让 `subagent` 在下一个请求出现）；
- **自动激活**：`planSubagentActivation()`（纯函数）在开关打开、`subagent` 可用且尚未激活时，把 `subagent` 追加进当前工具集（保留原有工具），避免模型先调一次 `subagents_enable`。在 Pi 1.10 中，`before_agent_start` 里调 `setActiveTools` 会更新 live loadout，**当前这一轮**的请求即使用新工具集；若工具不可用（pi-subagents 未装/未注册）只 warn 一次，不拖垮会话。策略注入与激活逻辑都只在开关打开时生效，关闭时保持 pi-subagents 的默认行为。

### 6.3 所有档位都可委派，但子代理**继承**父会话权限

1. **父会话**：三个权限档位都允许委派。Piggy 启动 pi 时**不传 `--tools`**（全量注册，见 17 §1.1）；限制档由守卫按档位在运行期 `setActiveTools()` 收窄，并在工具集里补上 `subagent,subagents_enable`。完全权限档不限制工具集；
2. **子代理边界**：限制档下 `piggy-bridge` 用 pi-subagents 的公开 `capability-ceiling` 注册表，把子代理的 `allowedTools` 设成父会话权限档位的工具名单（仅可查看：`read,grep,find,ls`；工作区内修改：再加 `write,edit`）。子代理自己声明的 `bash` 被交集去掉；`write/edit` 只有在父档位本来就有时才保留；ceiling 的 `allowedTools` 不含 `subagent` / `subagents_enable`，子代理不能再派生。完全权限档不注册 ceiling，嵌套由 pi-subagents 的默认 `maxDepth=2`（可配 `PI_SUBAGENT_MAX_DEPTH` / settings）与 agent 自身的工具声明约束；
3. **守卫**：bridge 用公开的 `required-child-extensions` 注册表，把 `piggy-guard.js` 强制加载进每个受限档子会话。子代理即使拿到 `write/edit`，仍只能写父会话 cwd，且读不到 `~/.pi` 等敏感目录；
4. **fail-closed**：pi-subagents 过旧（`supportsChildPolicy` 要求 ≥0.78）、注册表不存在、或守卫路径无效时，bridge **不激活** `subagent`，并在 `tool_call` 上拦截 `subagent` / `subagents_enable`；宁可不委派，也不让子代理以高于父会话的权限启动。日志会说明具体原因。注册表本身是公开的**进程内**契约（capability-ceiling v1、required-child-extensions v1），不是 RPC 私有接口；bridge 用 `Symbol.for(...)` 访问，因此不把 pi-subagents 变成构建依赖；
5. **限制档拒绝 workflow 脚本**：workflow 的 `runs.host` 能起宿主命令，无法被 capability ceiling / 路径守卫覆盖；bridge 在 `tool_call` 直接拒绝带 `workflow` / `script` 的 `subagent` 调用，只放行普通 agent 委派。完全权限档不受限。
6. **external CLI agent 只做了提示词约束**：策略文件要求限制档不要使用 `claude-code` / `codex-exec` / `cursor-agent` / `grok-build` 等 external CLI agent（无法加载 Piggy 的路径守卫），但 bridge 的 `tool_call` 目前只硬拦 `workflow`/`script`，没有按 `agent` 名硬拦；pi-subagents 自身是否拒绝这类启动未实测，这是已知缺口（15 §4.1）。

设置页不按档位禁用开关；开启后说明"子代理继承当前权限档位"。

### 6.4 失败语义

- 策略文件缺失：打开开关时直接拒绝保存（`SUBAGENT_POLICY_MISSING`，不把坏配置写进磁盘）；若配置已开启但启动时找不到策略文件，`subagent_policy` 为空、委派不激活；若登记的路径在会话创建前失效，`cli_args` 返回 `SUBAGENT_POLICY_MISSING`，**拒绝启动**。开关开着却没注入 = 用户以为委派已启用、实际什么都没发生，这是本项目最不能接受的失败方式；
- 限制档开启委派但 bridge 文件缺失 → `cli_args` 返回 `SUBAGENT_BRIDGE_MISSING`，**拒绝启动**；完全权限档不需要 bridge（不受此限制，缺 bridge 只是少自动激活与 B 层数据面）；
- 限制档缺守卫脚本 → `GUARD_SCRIPT_MISSING`，**拒绝启动**（与是否开启委派无关）；
- bridge 装不上子代理 ceiling / required guard（pi-subagents 过旧或路径无效）→ **不激活** `subagent`，并在 `tool_call` 拦截 `subagent` / `subagents_enable`，日志说明原因；不会静默降级成"无边界委派"；
- `subagent_delegation` 进 `~/.piggy/config.json`，因此必须同时出现在 `PerfConfig`（`perf_config_save` 是整体重写，漏了就静默抹掉）。

### 6.5 与项目级 `AGENTS.md` 的关系

两者可并存、不冲突，都只是"授权来源"的一种。`AGENTS.md` 是**按仓库 / 用户**配的：pi 从 agent 目录与 cwd 逐级向上读取 `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md`（不读 `.pi/AGENTS.md`，项目 `.pi` 里没有这个文件）；开关是**全局**的。若某仓库已有自己的委派策略，开关打开会得到两段措辞不同但方向一致的授权——无害。

## 7. 演进

- pi-subagents 若官方暴露 stdout 事件或 RPC 命令直连（如 fleet 查询命令、`ping.events` 里的完成/状态事件），piggy-bridge 的数据面可替换为官方通道，UI 不变；当前 bridge 用 `subagent:async-complete` 做完成推送；
- A 层模板市场 / 用户自定义模板：模板即 JSON，当前是 Rust 内置数据；可扩展为 Piggy 配置或 pi packages 分发。若 pi-subagents 后续把 `subagent` 常驻工具表（`toolActivation: "eager"` 或取消动态激活），`PIGGY_SUBAGENT_DELEGATION` 的自动激活部分可整体删除，策略注入保持不变。
