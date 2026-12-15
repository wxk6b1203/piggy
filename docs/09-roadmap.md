# 09 · 路线图、里程碑现状与风险

> 上游：全部文档 · 基准：[00-overview.md](00-overview.md) 目标 G1–G7
> 本文只记录**当前**的里程碑状态、未完成项与风险；变更过程见 git 记录。

## 1. 里程碑总览

```mermaid
flowchart LR
    M0[M0 地基<br/>协议契约+最小对话] --> M1[M1 全功能<br/>会话/设置/快捷键]
    M1 --> M2[M2 性能与独立发布<br/>预算门禁+full SKU]
    M2 --> M3[M3 子代理<br/>Fleet+bridge]
    M3 --> M4[M4 打磨发布<br/>登录/更新/打包]
```

| 里程碑 | 范围 | 状态 | 当前结论 |
|---|---|---|---|
| M0 地基 | 工程骨架、协议层、对话管道 | ✅ 已完成 | C1–C10 有结论、流式管道与崩溃恢复落地（§2） |
| M1 全功能 GUI | G2：会话/设置/模型/快捷键/布局/轨迹 | ✅ 已完成 | 五条 DoD 主体达成（实机 E2E 未接入）；fork/clone 无前端入口、会话树已移除（§3） |
| M2 性能与独立发布 | 05 预算、场景库、full SKU | 🟡 主体完成 | 浏览器可测预算进门禁；RSS/CPU 等人工；worker RSS 超线待校准（§4） |
| M3 子代理 | 06 双层：Fleet + piggy-bridge | 🟡 主体完成 | A/B 两层与 C12–C14 通过；剩 1 项人工验收与 2 项增强（§5） |
| M4 打磨与发布 | 终端/登录/更新/打包/文档终审 | 🔧 进行中 | 终端、右栏文件树、i18n 骨架、打包脚本就绪；发布链路未完成（§6） |

## 2. M0 · 地基（✅ 已完成）

- **范围**：仓库/CI/质量门骨架；Rust discovery、codec、process 状态机、client、protocol 透传、合帧器；前端 ipc / stores / Transcript v1 / Composer v1；单 tab 单会话与恢复。
- **验收现状**：
  - 02 §9 契约 C1–C10 已实测并回填；C11（就地分支导航）未实现，C16 已随预热池删除（05 §5.7）；
  - 端到端：prompt → 合帧帧 + `text_delta` 流式渲染 → `agent_settled` 解锁输入（真 pi 的 `e2e_streaming_pipeline`）；
  - Rust↔TS fixture 对拍与 codec 边界单测（跨 chunk 半行、`\r\n`、1MB 长行、EOF 半行、多字节、U+2028/2029）全绿；
  - 崩溃注入（kill worker）→ Crashed 检出 → 复活 + 游标补齐，无重复/丢失（`e2e_crash_recovery`）。
- **仍有效的事实**：`--session <path>` 启动参数生效（C1，02 §2.2）；会话文件懒落盘（02 §6.1）；pi 1.10 的 stdin EOF/SIGTERM/SIGHUP 会触发有序关闭，Piggy 仍显式 `shutdown` 控时序（02 §7.5）；`boot_reset` 收割 webview 重载后的孤儿 worker。

## 3. M1 · 全功能 GUI（✅ 已完成）

### 3.1 范围与工作包现状

| 工作包 | 当前状态 |
|---|---|
| 工作区布局 | ✅ dockview 编辑区 + 左右视图轨 + 底部面板 + tab 模型（预览/固定/徽标）+ 布局持久化（04 §1） |
| 会话管理 | ✅ 列表/搜索/分组、新建/恢复/重命名/删除/导出 HTML、标题生成（自动+手动）；**fork/clone 只有 Rust 命令、无前端入口**，会话树已移除，斜杠命令里明确标为不支持 |
| 模型 / Thinking / Composer | ✅ 模型与 thinking 选择器、图片粘贴/拖拽、斜杠补全、队列 chips、steer/follow-up、Esc 中断 |
| 设置中心 | ✅ 提供商配置页（列表/编辑/检测/获取可用模型/密钥来源）、插件页（五类来源/装删升级/启停/路径）、通用与高级（models.json、settings.json 原始编辑）；设置 JSON **没有** Monaco schema 校验（10 §3.3） |
| Monaco 基座 | ✅ 懒加载 + 本地 worker + 主题注册 + 实例池（10 §2）；聊天内嵌 diff 用自绘渲染，不实例化 Monaco |
| 快捷键与命令面板 | ✅ 默认键位、改绑 UI、冲突检测、命令面板（07）；非 macOS 的 Ctrl 归一到平台主键 |
| 轨迹视图 | ✅ 全事件流（轮次分组、角色芯片、工具行展开、搜索）+ 三轨时间线（04 §1.10） |
| 验收收尾 | ✅ 五条 DoD 的界面/映射/回归项已通过（mock Playwright 冒烟、02 §3.2 映射、Extension UI 四类 dialog + notify/set_editor_text、三文件回归、工作区语义与布局持久化）；`setStatus`/`setWidget`/`setTitle` 尚未接线；实机 E2E 未接入（§7） |

### 3.2 验收与仍有效的实现约束

- **React Compiler 不缓存模块级可变状态**：render 中读 registry/Map/数组缓存会被当纯函数缓存首帧结果（案例：CommandRegistry 面板空列表）→ 该类文件加 `"use no memo"` 或改为 store 订阅（04 §3.3）；
- **webview 重载可能留下孤儿 worker**（崩溃/强杀路径）→ 新 JS 上下文首先调用 `boot_reset` 收割；
- **Monaco / 布局接入**：走 canonical specifier + 本地 worker；`DockviewReact` 必须显式传 `theme`；`react-resizable-panels` 的 `defaultSize` 必须带单位（10 §2.2、04 §1.8）。

## 4. M2 · 性能达标与独立发布（🟡 主体完成）

### 4.1 当前落地状态

| 项 | 当前状态 |
|---|---|
| 空闲回收 | `Ready` 且空闲 ≥ `idleTimeoutMin`（默认 10min，可配 0=永不）→ 优雅退出；tab 保留；60s 全局 tick（05 §4.1） |
| 并发上限 | `maxWorkers` 默认 8（clamp 1–64）；超限报 `MAX_WORKERS`，前端弹窗一键回收最闲（`tab_sleep_idlest`）；Fleet lane 计入（06 §3.4） |
| 休眠 | 空闲回收或超限回收后进入 `sleeping`，发送/激活即透明唤醒并重载尾页；**无手动休眠入口**（05 §4.3） |
| 重资产与渲染 | `content-visibility`；Shiki 按需 + 语言 LRU 16；Monaco 实例池水位 6；聊天图片走 `fs_image_data`，`assetProtocol` 已移除（05 §5、08 §6） |
| 性能场景与 CI | `perf-run.mjs` S1–S6 + 预算断言；`ci.yml` 的 `perf-lite`（S1/S3 缩短版）PR 必跑；`perf-nightly.yml` 全场景（05 §6） |
| 独立发布 | `fetch-pi-standalone.mjs`（默认 1.10.0，SHA256 + 代理）+ `tauri.full.conf.json`；`bundle:check` 核对 31 个插件文件；默认 lite、full 可选（08 §7.1） |

预算验收现状：浏览器可测子集（S1–S6）有自动断言；RSS、CPU、冷启动、键入延迟、标签切换仍是人工验收线。pi 1.10.0 下 worker RSS 实测 133–193MB，已超 05 §2 的 130MB/worker 设计线，需重新校准。xterm 与三轨时间线均已落地（§3、§6）；仍未落地的是进程资源采样、`cargo bench` 基线与实机 E2E（§7）。

## 5. M3 · 子代理（🟡 主体完成）

### 5.1 当前能力与工作包状态

| 工作包 | 当前状态 |
|---|---|
| A 层 Fleet 模块 | `src-tauri/src/fleet.rs`：FleetRun/Lane 状态机、`build_run`（环检测 fail-fast）、`ready_lanes` DAG 调度、`render_prompt`（`{task}`/`{upstream}`）、worktree 辅助、`last_assistant_text`、容量等待 `should_keep_waiting`；内置模板 ×4（scout-review-build / parallel-review / research / custom） |
| lane = registry tab | lane 复用 `registry.create_tab`（NoSession，不污染会话列表；计入 `maxWorkers`）；“提升为标签页”走 `fleet_open_lane` → 前端打开会话标签（06 §3.5） |
| 调度胶水 | `commands.rs`：`schedule_run` / `start_ready_lanes` / `watch_lane` 订阅 worker 状态、判 settle、取最后 assistant 文本、驱动下游；Crashed/Stopped 计 Failed；容量不足时等待重试；`fleet:*` 命令与 `fleet:changed` 快照事件 |
| B 层 piggy-bridge | `/piggy:*` 命令集（status / spawn / steer / interrupt / stop / resume / cost / fleet-refresh）；`pi.events` 上的 RPC v1（ready/request/reply + 超时 + 退订）；`PIGGY:1:` 数据面；未装 pi-subagents 时明确降级；子代理完成时主动推快照（06 §4） |
| Fleet 面板 | 右栏「Fleet（子代理）」：A 层 runs（模板/任务/启动/中止、lane 状态与结果预览、steer、提升为标签页）+ B 层（活动 tab 快照、刷新、未安装降级）；**入口按钮当前默认隐藏**（`SHOW_FLEET_ENTRY=false`），视图与通道保留，门禁通过 `rightbar-view` 事件打开 |
| 委派开关 | 设置 › 通用 › 子代理委派；开启时注入 `--append-system-prompt` 策略并由 bridge 自动激活 `subagent`；三个权限档位都可委派，子代理继承父会话权限（06 §6） |

### 5.2 真机验收与当前证据

| 验收项（06） | 结论 | 证据 |
|---|---|---|
| 1. parallel-review 模板对真实代码跑通 | ✅ 等价验证：C14 用两 lane DAG 真跑（scout → 汇总，真实输出注入 `{upstream}` → 回 `BRAVO-OK` → Done）；**未做**：在 GUI 里对真实仓库点一次 `parallel-review` | `pnpm test:contract -- c14` |
| 2. 会话内子代理可见、可 steer | ✅ 真机完整往返：`/piggy:spawn scout …` → `running` → 产出真实结果文件 → `complete`；`/piggy:steer` 回执 `deliveryStatus:"queued"`，pi-subagents 记录 `delivered:1` | 02 §9 C12；18 §4 |
| 3. 未装 pi-subagents 时降级正确 | ✅ 空 `PI_CODING_AGENT_DIR` → `{ok:false,error:"pi-subagents 未安装"}` + 面板降级文案 | 02 §9 C13 |
| 4. Fleet 不影响 05 预算 | ✅ lane 计入 `maxWorkers`，容量不足排队并自愈重试 | `fleet::tests::capacity_wait_*`、`process::tests` |

**仍未做**：在 GUI 里对真实仓库手工跑一次 `parallel-review`；dockview lane 自动分列监控（当前靠“提升为标签页”手工排布）；模板自定义编辑（`custom` 模板为空 lane 集）。

## 6. M4 · 打磨与发布（🔧 进行中）

### 6.1 当前状态

| 工作包 | 当前状态 |
|---|---|
| 崩溃安全 | ✅ `install_panic_hook`：panic 转储 `~/.piggy/logs/panic-*.log` 后交回默认 hook |
| 托盘 / 全局唤起 | ✅ 托盘（显示/隐藏 + 退出）；`tauri-plugin-global-shortcut` 注册 `Cmd/Ctrl+Shift+P` 显示并聚焦主窗 |
| 内嵌终端 | ✅ `pty.rs`（portable-pty：登录 shell、TERM=xterm-256color、输出泵、resize/close 幂等）+ xterm；底部面板 ``Ctrl+` `` 与会话头部图标入口；起始目录 = 当前会话 cwd（04 §1.7） |
| OAuth 登录引导 | ❌ 未做：当前需在底部终端手动运行 `pi` 再 `/login`；设置页没有一键入口 |
| 右栏文件树 | ✅ `fs_list_dir`（root 由 Rust 从 registry 取 + fs_guard 子树校验）+ 右栏懒加载文件树 → 只读预览（左侧栏只有会话视图） |
| 快捷编辑（NG4） | 已移除：`fs_write_edit` 未接线，且是任意文件写原语；`fs_guard` 子树校验保留给只读 `fs_list_dir`。**不再作为待办**；若重做需按“工作区内 + 原生确认 + 冲突基线”重新设计 |
| i18n | 🔧 骨架：`lib/i18n.ts` 的 zh-CN/en-US 词典 + `t()` 回退链 + 持久化；已接入部分组件；语言切换 UI 与全量文案迁移未做 |
| 自动更新 | 🔧 `tauri-plugin-updater` 已注册，但 endpoint 仍为 `updates.piggy.invalid`、pubkey 为空；stable/beta、签名密钥与更新服务器未配置 |
| 打包签名 | 🔧 full SKU 脚本 + `bundle:check` 就绪；macOS notarization / Windows signing 需证书，无发布工作流（无 `release.yml`） |
| 文档终审 | 🔧 05/08/09 已收敛为当前状态；其余文档与实现的对齐见 §7 |

**验收现状**：00 §7 的三条产品级成功判据（5/10 分钟上手、与 pi 混用一周无冲突）与“三平台安装包在干净虚拟机安装即用”尚未验收，依赖发布与签名链路完成后再做。

## 7. 当前未完成项与风险

### 7.1 未完成项

> 本节只列影响里程碑与路线的项；更细的已知缺口见 15 §4.1，待产品决策见 15 §4.2。

| 项 | 当前状态 | 影响 / 下一步 |
|---|---|---|
| 发布与更新链路 | 无 `release.yml`；签名/公证证书未配；updater endpoint/pubkey 占位 | 无法产出可分发安装包、无法自动更新；M4 验收未达成（§6.1） |
| OAuth 登录引导 | 未做；只能手动在终端跑 `pi` + `/login` | 新用户首启引导不完整 |
| i18n 全量迁移 | 词典与 `t()` 骨架在，语言切换 UI 与多数文案未迁移 | 目前实际只有 zh-CN 可用（M4） |
| 实机 E2E | tauri-driver/WebdriverIO 未接入；UI 门禁为 Playwright + mock，真 pi 由契约测试覆盖 | 原生窗口交互、托盘、升级等无自动回归 |
| M3 收尾 | GUI 手工 `parallel-review`、lane 自动分列、模板自定义编辑未做；Fleet 右栏入口默认隐藏 | 功能可用但发现性有限（06 §3.2/§5） |
| 性能观测与预算校准 | 无 worker RSS/CPU 采样、无 `cargo bench`、nightly 只上传 artifact；pi 1.10.0 worker RSS 超 130MB 设计线 | 预算回归靠人工；需校准 05 §2 或做内存治理（05 §1/§6） |
| 会话统计投影化 | 仍走 pi 全量重扫 + 文件大小缓存；未做投影 fold 与回放测试（21 §8 C3） | 长会话统计刷新仍有 O(n) 成本（05 §6.4） |
| 内置浏览器 | 19 方案 v2 **未实现**；Q1–Q7 待拍板 | 不排期；动手前先按 19 §1/§18 决策 |
| 基座路线 | 保持 pi RPC 基座；pi-durable 不采用（20 §1/§4）；dsh 不换基座，按 21 §8 C 抄设计（C1/C2 已落地，C3 见上） | 重评触发条件见 20 §6、21 §9 |
| 跨平台真机核验 | Windows/Linux 的系统菜单、打开方式处理器、插件页、标题模型、todo 探测、`pi.cmd` 发现等只有静态/模拟证据；WebKit 渲染与预览滚动条未验证 | 不能声称这些平台可用；需真机验收 |
| UI 门禁进 CI | `ui:startup` / `ui:issues` / `ui:debug --strict` 需 Chrome + dev server，仅本地/发布前跑 | 最强布局门禁无 CI 保护 |
| 文档与实现对齐 | 现行文档已按当前实现收敛（含本文）；后续随行为变更同步（AGENTS 第 14 条） | 文档终审持续进行 |

### 7.2 风险登记

| # | 风险 | 影响 | 现状与缓解 |
|---|---|---|---|
| R1 | pi RPC / 扩展 API 演进破坏兼容 | 中/高 | 未知字段透传 + 16 条真 pi 契约 + `check-pi-pin` 六锚点固定 1.10.0；升级走快照重生成 + bridge typecheck + 契约/探针清单（02 §5.1、08 §7.2） |
| R2 | 同会话文件双开（GUI + 终端 pi） | 低/高 | GUI 内 registry 互斥 + 前端去重；跨进程无互斥或强制锁（C4：双方均可写），终端同时写仍可能冲突（02 §6.3） |
| R3 | 插件生态安全边界 | 中/高 | 扩展以用户权限运行，无沙箱/签名/审批；同名工具冲突会让 pi 启动失败；仅靠安装提示、审核与 `vendor.json` sha256，不是安全防线（15 §4） |
| R4 | Windows / Linux 平台差异 | 中/中 | 仅静态/模拟证据；真机验收清单待跑；Linux 性能按 00 NG5 降为 P2，不在预算门禁内 |
| R5 | pi-subagents RPC v1 或 bridge 通道语义变化 | 中/中 | 能力协商 + 最小动词集；`PIGGY:1:` 版本前缀 + 双端同仓演进（06 §4.2/§4.3） |
| R6 | 契约测试的 pi 版本漂移 | 高/低 | CI contract 作业固定 1.10.0 + 六锚点对账；升级清单；nightly 跑 latest 尚未落地 |
| R7 | 资源预算超线（长输出 / 多 worker / 用户扩展） | 中/中 | `maxWorkers` + 空闲回收；perf S2/S6 盯防（当前为 mock 简化剧本）；RSS 无自动断言，130MB/worker 线待重新校准（05 §1/§2） |

## 8. 里程碑外的持续事项

- **文档—实现对齐**：行为变更同 PR 更新对应文档（AGENTS 第 14 条）；每个里程碑末做一次审计，只保留当前状态与仍有效的为什么；
- **契约矩阵**：pi 每个 minor 版本跑真 pi 契约与探针（当前靠升级清单手动触发，nightly latest 未落地）；
- **性能趋势**：nightly 产物（30 天）已留存；趋势库与“回归 >10% 自动开 issue”未落地（05 §6.3）；
- **重评触发**：内置浏览器（19 §18）、pi-durable（20 §6）、dsh 换基座（21 §9）——出现触发条件再排期。
