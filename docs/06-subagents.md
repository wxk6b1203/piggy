# 06 · 子代理设计（Fleet 编排与 pi-subagents 桥接）

> 上游：[01-architecture.md](01-architecture.md)、[02-pi-rpc-integration.md](02-pi-rpc-integration.md) · 下游：[03-module-design.md](03-module-design.md) §2.11

## 0. 设计立场

"子代理"在 Piggy 中有**两个不同的真实所指**，必须分开设计、分开呈现，不能混为一谈：

| 层 | 定义 | 谁是监督者 | 机制 |
|---|---|---|---|
| **A. 宿主 Fleet** | Piggy 自己编排的多个 pi 会话工作进程（并行任务、角色模板） | Piggy（Rust `fleet/`） | 纯 RPC：spawn 多 worker + `prompt`/`steer`/`abort`/结果收集 |
| **B. pi-subagents 桥接** | 用户会话**内部**由 [pi-subagents](https://github.com/nicobailon/pi-subagents) 扩展派生的子代理（模型调用 `subagent` 工具） | pi 进程内的扩展 | piggy-bridge 扩展 + pi-subagents 的 in-process event-bus RPC v1 |

用户价值互补：A 层给用户**直接驱动**的并行编排（不经模型决策）；B 层让**模型自主委派**的子代理在 GUI 中可见、可控。两者共用同一个 Fleet 面板 UI，但数据源与控制通道不同。

## 1. 为什么 A 层不基于 pi-subagents 实现

1. pi-subagents 的 `subagent` 工具是**模型工具**：由模型决定是否/如何调用；Piggy 需要**用户直接驱动**的并行（用户点按钮就开三条 lane），绕过模型决策没有协议通道；
2. A 层只需要 RPC 已有能力（prompt/steer/abort/get_last_assistant_text/agent_settled），零扩展依赖，零版本耦合；
3. 失败域隔离：A 层编排崩溃不影响用户会话内已安装的任何扩展。

## 2. 为什么 B 层不重造子代理运行时

pi-subagents 已解决：子代理定义（agents/*.md）、worktree 隔离、workflows、async runner、watchdog、mission、steer/interrupt/resume 语义。重造 = 与生态为敌。它的官方集成缝（`docs/extension-api.md`）提供了恰好够用的桥面：**in-process event-bus RPC v1**——任何 pi 扩展都可以监听 `subagents:rpc:v1:ready`、经 `subagents:rpc:v1:request/reply:<id>` 调用 `ping/status/manage/spawn/steer/interrupt/stop/resume`。piggy-bridge 就是一个使用该缝的普通扩展。

## 3. A 层：宿主 Fleet 编排

### 3.1 概念模型

```
FleetRun（一次编排任务）
 ├─ template: 模板（内置/用户自定义）
 ├─ lanes[]:  Lane = { key, role, prompt, model?, thinking?, worktree? }
 │    每个 lane 绑定一个 worker（复用 01 §2.3 全套生命周期）
 └─ 状态机: Draft → Running → Settled(collect) → Done | Aborted
```

### 3.2 内置模板（首发）

| 模板 | lanes | 用途 |
|---|---|---|
| `scout-review-build` | scout(只读工具) → review(只读) + build(读写) → review 验证 | 常规特性开发 |
| `parallel-review` | N × reviewer（不同关注点：正确性/测试/复杂度） | 代码评审 |
| `research` | N × researcher（web 工具） + 1 × synthesizer | 调研汇总 |
| `custom` | 用户自由编排 | — |

角色 = 初始 prompt 模板（含工具限制说明）+ 建议 `--provider/--model`（如 scout 走快模型）+ thinking 建议。模板是纯数据（JSON，放 Piggy 配置），用户可编辑。

### 3.3 控制流（全部映射到 02 §3.2 命令）

| 操作 | 实现 |
|---|---|
| 启动 lane | `registry` 申请 worker（spawn cwd=项目；`--no-session` 或独立会话目录 `fleet/` 前缀【`--session-dir` 指向 `~/.pi/agent/sessions` 子目录，避免污染项目会话列表】）→ `prompt(role+task)` |
| 追加指令 | `steer`（或流式外 `follow_up`） |
| 中断 | `clear_queue` + `abort` |
| 进度 | 订阅该 worker 全套事件（与普通 tab 同管线，Fleet 面板呈现摘要视图） |
| 结果 | `agent_settled` 后 `get_last_assistant_text`（+ 最终 `get_session_stats` 成本） |
| 顺序依赖 | 模板声明 lane 依赖边（DAG）；Rust 侧调度（lane settle 后触发下游） |
| 汇总 | 可选开一条 synthesizer lane，输入 = 各 lane 结果文本（用户确认后发送） |

### 3.4 资源与安全

- lane worker 计入 `maxWorkers`（05 §4.2）；DAG 调度器在资源不足时排队而非溢出；
- **写冲突防护**：模板中允许多 lane 声明写权限时，Piggy 强制提示"同 cwd 多写者风险"，建议每条 mutation lane 独立 git worktree（与 pi-subagents 的 lane 实践一致：一个 cwd 一个写者）。M3 提供"创建 worktree"辅助（Rust 调 git），lane prompt 注入 worktree 路径；
- lane 的 bash/审批类弹窗（若装了相关扩展）正常经 Extension UI 通道弹出（02 §8），Fleet 运行时无人值守可开启"Fleet 弹窗自动转交主会话确认"选项。

### 3.5 与普通标签页的关系

lane worker 可以"提升为标签页"（在主窗口获得完整转录视图）——registry 中 tab 与 lane 共用 WorkerHandle 抽象，只是 UI 挂载不同。反向：任何 tab 也能"收编进 Fleet 视图"。

## 4. B 层：piggy-bridge 扩展桥接 pi-subagents

> **实现状态（2026-09-23 实测）**：源码在 `packages/piggy-bridge/`（TS，类型对着真实 pi API 校验），
> 产物 `apps/desktop/src-tauri/resources/piggy-bridge.js`（`pnpm build:bridge`，由测试守卫新鲜度），
> 由 Rust 在所有档位以 `pi --extension` 注入（`pi/resources.rs::bridge_script_path`）。
> 真机证据见 02 §9 C12/C13；UI 侧见 09 §5.2。
>
> ⚠️ **本条曾长期是"纸面 ✅"**：v1 实现把三处 API 都写错了
> （`registerCommand(name, fn)` 而非 `(name, {handler})`、`pi.ui.*` 而非 `ctx.ui.*`、
> `pi.on('subagents:rpc:v1:ready')` 而非 `pi.events`），而且从未被加载过。
> 用真 pi 一加载就报 `command.handler is not a function` —— 但 `prompt` 仍回 `success:true`，
> 所以只有"看载荷有没有回来"才能发现。这就是 C12 存在的理由。

### 4.1 形态

- workspace 包 `packages/piggy-bridge`（TS，pi 扩展规范），同时可作为 npm/git 包分发
  （用户也可以 `pi install ./packages/piggy-bridge`）；
- 加载即注册 `/piggy:*` 扩展命令并接上 pi-subagents 的 RPC v1 事件缝。

### 4.2 通道设计（只用文档化能力，02 §8 约束内）

**关键约束**：RPC 模式的 extension 能力 = Extension UI 子协议（dialog + fire-and-forget）+ 扩展命令（经 `prompt` 即时执行）。**RPC stdout 不转发任意自定义扩展事件**（02 §4.1 事件表是封闭集合）。因此桥接通道如下：

| 方向 | 机制 | 说明 |
|---|---|---|
| GUI → bridge（请求） | `prompt` 发送 `/piggy:<verb> [args]` | 协议保证扩展命令**流式中也立即执行**（02 §7.2），完美匹配"运行中查询舰队状态"；实测**不消耗 token** |
| bridge → GUI（应答/数据） | `ctx.ui.setEditorText("PIGGY:1:"+json)` + `ctx.ui.notify`（人读摘要） | fire-and-forget；前端把该载荷劫持为数据面，不落到真实草稿 |
| bridge → GUI（持续状态） | `ctx.ui.setWidget('piggy-fleet', lines)` | 落右栏 Widget 区（02 §8），人读。注意 pi 的签名是 `setWidget(key, content, options)` |
| bridge → GUI（主动推送） | 订阅 `subagent:async-complete` → 自己发一次 `status` 载荷 | 子代理完成时主动刷新，不必让前端轮询（docs/06 原 §4.3 的设想，现已落地并实测到 `trigger:"async-complete"`） |
| bridge → GUI（需确认） | `ctx.ui.confirm/select` | 正常弹窗 |

> 为什么不用 `pi.sendMessage`（把数据写进会话）？会污染对话上下文、计费 token。`set_editor_text` 劫持是显式声明的数据面，双向都有版本前缀，易演化。该选择属于 Piggy 与自家扩展的私有约定（两端同仓发布，无第三方兼容负担）。

**载荷形状（实测为准，前端按此解析）**：

```json
{"kind":"status","ok":true,
 "status": { …pi-subagents 的 status 应答原样… },   // fleet / asyncSnapshot / text
 "lanes":  [{"agent":"scout","status":"failed","elapsed":5024}]}  // bridge 归一化后的行，**在顶层**
```

`lanes` 在顶层是刻意的：它是 bridge 自己的归一化产物（`statusToLanes`），
不在 pi-subagents 的应答里。前端 `stores/fleet.ts` 顶层优先、`status.lanes` 兜底——
两边曾经对这个字段的理解不一致，结果真机上"载荷到了、面板空白"。

### 4.3 桥接动词（`/piggy:` 命令集）

| 命令 | 转发到 subagents RPC v1 | 说明 |
|---|---|---|
| `/piggy:status` | `status` | 全舰队快照（fleet DTO + asyncSnapshot）→ JSON 载荷回传；同时刷新状态行 |
| `/piggy:spawn <agent> <任务>` | `spawn` | **用户直接派发子代理**（不必等模型决定调用 `subagent` 工具）。RPC spawn 只支持 detached async，故固定带 `async:true`；回执里的 `details.asyncId` 就是后续 steer/stop 的目标 |
| `/piggy:steer <runId> [index] <消息>` | `steer` | 转向；回执 `details.steering.deliveryStatus`（delivered/queued/scheduled/recovered）原样回传 |
| `/piggy:interrupt <runId>` | `interrupt` | 中断当前回合 |
| `/piggy:stop <runId>` | `stop` | 停止后台 async run（需存活 run 目录） |
| `/piggy:resume <runId> <消息>` | `resume` | 续跑 |
| `/piggy:cost` | `cost` | 成本/用量报告；**按能力位 `ping.capabilities.cost` 门控**（0.71 才有），缺能力时明确报错而不是假装成功 |
| `/piggy:fleet-refresh` | `status` | status 的别名（面板刷新按钮用同一个契约） |

能力协商：监听 `subagents:rpc:v1:ready` 的载荷即为 `ping` 结果（`methods` / `capabilities` / `session`），
请求走 `subagents:rpc:v1:request`，回执走 `subagents:rpc:v1:reply:<requestId>`
（**必须先订阅回执频道再发请求**，否则丢回执）。未收到 ready 时每个动词都回
`{ok:false,error:"pi-subagents 未安装"}`——不允许静默无声。

### 4.4 B 层在 UI 的呈现

- 会话内模型调用 `subagent` 工具 → 转录里就是普通 ToolCard（参数含 agent/task，执行期长，卡片显示运行中，结果落地 `tool_execution_end`）——**无需 bridge 也可用**；
- 装入 bridge 后：右栏 Widget 区出现舰队状态行（`setWidget`）、Fleet 面板的"会话内子代理"分组显示 lane 行（agent · 状态 · 耗时 · tokens · cost），
  面板右上角的刷新按钮发 `/piggy:status`（扩展命令，**不经过模型**，所以随时可点）；
- 子代理完成时 bridge 主动推一次快照（`trigger:"async-complete"`），前端无需轮询；
- 缺 pi-subagents 时面板显示"未安装"降级提示，而不是永远转圈。

### 4.5 安全与尊重边界

- bridge 不代用户批准任何 `confirm`；Fleet 面板的操作按钮仅覆盖文档化动词；
- 不抓取/解析 pi-subagents 内部模块（官方缝之外的一切视为私有 API，禁用——升级兼容性的前提）。
  两个包各自安装、运行时互相不可解析，这是硬约束而非偏好。

## 5. 呈现统一：Fleet 面板

```
Fleet 面板
 ├─ [宿主编排] Runs（A 层）：模板卡片、lane 进度、每条 lane 的结果预览
 │    └─ 每条 lane：· steer 输入框（Enter 发送；已 settle 的不再显示）  · [↗] 提升为标签页
 └─ [会话内] ×N 会话（B 层）：每会话的子代理快照（来自 /piggy:status）
      └─ lane 行：agent · 状态 · elapsed · tokens/cost
```

两层数据源不同（A：Rust 事件流 `fleet:changed`；B：bridge 查询/推送），但视图模型统一（`fleetStore`），
交互动词语义对齐（steer 在两层都是"给这条 lane 追加指令"）。
GUI 驻留位置：右栏 "Fleet（子代理）" 视图（04 §1.4）+ lane 提升后在 dockview 里获得完整转录（04 §1.6）。

A 层每条 lane 的"提升为标签页"走 `fleet_open_lane` → `openSessionTab`：
lane 本来就是 registry 里的一个 worker/tab（06 §3.5），提升只是把它挂进主窗口的 dockview。

## 6. 主动委派开关（设置 → 运行 → 子代理委派）

### 6.1 为什么需要它：pi 默认**几乎不会**用子代理

这不是模型能力问题，是 pi-subagents 刻意的三层劝退。2026-09-23 dump 真机系统提示词 + 工具表核实：

| 层 | 机制 | 原文 |
|---|---|---|
| ① 工具门控 | `subagent` **默认不在激活工具表里**，只有一个空参数的 `subagents_enable`；模型得先主动调它，`subagent` 下一次请求才出现 | `tool-activation.js`（需 pi ≥ 0.86.1；本机 1.10.0 满足） |
| ② loader 描述 | 调不调它本身就是一次"要不要委派"的决策 | *"Direct execution is the default; **complexity alone never authorizes delegation**."* |
| ③ 启用后的 guidelines | 进系统提示词 rules 段 | *"**Do not invoke subagents unless the operator requested delegation directly or through applicable instructions.**"* |

对照 DSH：`subagent` 常驻工具表、提示词写 *"Use subagent in the background by default"* —— 方向正好相反。
真机 `getAllTools()` 实证（`--mode rpc`，全档位）：

```
激活前: [read, bash, edit, write, bg_wait, subagents_enable, web_search, …, subagent_supervisor]
        ↑ 没有 subagent
全部注册: [… , 'subagent', …]        ← 注册了，但没激活
```

另外随包的 13 个 agent **没有一个**写 `advertise: true`，所以 `<advertised_subagents>` 目录也不注入。

### 6.2 实现

```
设置开关（~/.piggy/config.json: subagent_delegation）
   │  所有权限档位
   ├─→ pi --append-system-prompt resources/piggy-subagent-policy.md   ← 授权 + 边界 + 花名册
   ├─→ 限制档位额外把 subagent,subagents_enable 加进 --tools 白名单
   └─→ env PIGGY_SUBAGENT_DELEGATION=1
          ├─→ piggy-bridge before_agent_start: setActiveTools([...,'subagent'])
          └─→ bridge 注册子代理边界：
                capability ceiling.allowedTools = 父会话的 --tools
                required child extension = resources/piggy-guard.js
```

- **策略文件** `resources/piggy-subagent-policy.md`：自称"这就是 pi-subagents 要的那个授权"，
  并给出**有界**的委派规则（该委派 / 不该委派 / 纪律）。落在系统提示词的 `<addendum>` 段，
  位置在所有其它段落之后 —— 正面对冲 rules 段里那条 "Do not invoke..."。
- **自动激活**：`planSubagentActivation()`（纯函数）决定要不要 `setActiveTools`。
  ⚠️ **生效时机**：`before_agent_start` 的 `systemPromptOptions.selectedTools` 在 handler 之前
  就已取好快照，所以**本次请求不带、从第二轮起才有 `subagent`**（真机实测）。第一轮由策略里
  写明的 `subagents_enable` 兜底。扩展工厂体（`Extension runtime not initialized`）与
  `session_start`（同样早于快照）都试过，都不能让第一轮就带上。

### 6.3 所有档位都可委派，但子代理**继承**父会话权限（2026-10-30 改）

旧约束（2026-09-23）是"只在完全权限档生效"：`--tools read,grep,find,ls` 之下
`getAllTools()` 只剩这 4 个，扩展工具进不了进程，`setActiveTools` 静默无效。
但用户明确要求：**委派不该被权限档位一刀切，子代理继承权限即可**。现在的做法：

1. **父会话**：限制档位的 `--tools` 显式补上 `subagent,subagents_enable`（扩展工具名同样受
   `--tools` 总白名单控制；不补就真的没有这两个工具）。真机探针（2026-10-30）：
   `pi --mode rpc --no-session --tools read,grep,find,ls,subagent,subagents_enable -e <probe>`
   → `getAllTools()` = `["read","grep","find","ls","subagent","subagents_enable"]`。
2. **子代理边界**：`piggy-bridge` 用 pi-subagents 的公开 `capability-ceiling` 注册表，把
   `allowedTools` 设成父会话同一份名单。子代理自己声明的 `bash` 会被交集去掉；
   `write/edit` 只有在父档位本来就有时才保留。
3. **守卫**：bridge 用公开的 `required-child-extensions` 注册表，把 `piggy-guard.js` 强制
   加载进每个子会话。这样「工作区内修改」档的子代理即使拿到 `write/edit`，仍只能写父会话
   cwd，且读不到 `~/.pi` 等敏感目录。
4. **fail-closed**：pi-subagents 过旧、注册表不存在、或守卫路径无效时，bridge **不激活**
   `subagent`，并在 `tool_call` 上拦截 `subagent` / `subagents_enable`；宁可不委派，
   也不让子代理以高于父会话的权限启动。日志会说明具体原因。
5. **禁止嵌套**：传给子代理的 ceiling 不包含 `subagent`，子代理不能再派生孙代理。
6. **限制档位拒绝 workflow 脚本**：workflow 的 `runs.host` 能起宿主命令，无法被
   子代理的 capability ceiling / 路径守卫覆盖；bridge 在 `tool_call` 直接拒绝带
   `workflow`/`script` 的 `subagent` 调用，只放行普通 agent 委派。完全权限档不受限。

设置页不再按档位禁用开关；开启后说明"子代理继承当前权限档位"。

> 这套机制依赖 pi-subagents 的公开注册表（capability-ceiling v1、
> required-child-extensions v1）。它们是**进程内**注册表，不是 RPC 私有接口；
> bridge 直接用 `Symbol.for(...)` 访问，因此不把 pi-subagents 变成 bridge 的构建依赖。

### 6.4 失败语义

- 开关打开但策略文件缺失 → `cli_args` 返回 `SUBAGENT_POLICY_MISSING`，**拒绝启动**。
  开关开着却没注入 = 用户以为委派已启用、实际什么都没发生，这是本项目最不能接受的失败方式；
- bridge 装不上子代理 ceiling / required guard（pi-subagents 过旧或路径无效）→ **不激活**
  `subagent`，并在 `tool_call` 拦截 `subagent` / `subagents_enable`，日志说明原因；
  不会静默降级成"无边界委派"；
- 限制档位开启委派但 bridge 文件缺失 → `cli_args` 返回 `SUBAGENT_BRIDGE_MISSING`，**拒绝启动**；
  Full 档不需要 bridge（不受此限制）；
- 打开开关时先校验策略文件存在，避免把"每次建会话都失败"的配置写进磁盘；
- `subagent_delegation` 进 `~/.piggy/config.json`，因此必须同时出现在 `PerfConfig`
  （`perf_config_save` 是整体重写，漏了就静默抹掉）。

### 6.5 与项目级 `AGENTS.md` 的关系

两者可并存、不冲突，都只是"授权来源"的一种。`AGENTS.md` 是**按仓库**配、写进项目
（pi 从 cwd 逐级向上找 `AGENTS.md`，**不读 `.pi/AGENTS.md`**）；开关是**全局**的。
若某仓库已有自己的委派策略，开关打开会得到两段措辞不同但方向一致的授权 —— 无害。

## 7. 演进

- M3 后评估：pi-subagents 若官方暴露 stdout 事件或 RPC 命令直连（如 fleet 查询命令），piggy-bridge 的数据面可整体替换为官方通道，UI 不变；
- A 层模板市场：模板即 JSON，社区分发（pi packages 或 Piggy 自有格式）；
- 若 pi-subagents 后续把 `subagent` 常驻工具表（取消动态激活），`PIGGY_SUBAGENT_DELEGATION`
  的自动激活部分可整体删除，策略注入保持不变。

