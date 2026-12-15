# Piggy 🐷

**pi 的图形驾驶舱** —— 以 [pi](https://github.com/earendil-works/pi) 为引擎、**Tauri 2** 为壳、
**pi RPC mode** 为集成协议的桌面 GUI Agent。

Piggy 不复制 pi 的大脑，只做它的宿主：为每个会话管理一个真实的 `pi --mode rpc` 子进程，
监督、转发、呈现它的全部事件。因此**与 pi CLI 完全同构**——同一个会话文件、同一份
`~/.pi/agent` 配置：GUI 里开的会话可以随时 `pi -c` 在终端续跑，反之亦然。

![对话视图：转录 + 变更文件卡 + 预览滚动条 + Composer dock](docs/screenshots/chat.png)

![任务清单：转录里的清单行（含与上次清单的差异）+ 输入框上方的计划面板](docs/screenshots/todo.png)

<p align="center">
  <img src="docs/screenshots/trajectory.png" width="49%" alt="轨迹视图：事件流 + 三轨时间线（含可展开的压缩行）" />
  <img src="docs/screenshots/settings-providers.png" width="49%" alt="提供商配置页" />
</p>

> 配图由 `pnpm --filter @piggy/desktop ui:shot` 在 **mock IPC** 下生成（浏览器 + 假后端，
> 不需要 pi、不碰真实会话），可原样重跑——见 [§ 重新生成配图](#重新生成配图)。

---

## 为什么不是"再写一个 agent"

终端形态对四件事不友好，这也正是 Piggy 存在的理由（docs/00 §2）：

1. **并行多会话**——多个项目、多个任务同时在跑，TUI 得开一堆终端窗格；
2. **结构化数据**——会话列表、token/成本统计、工具调用 diff、子代理舰队状态，纯文本信息密度太低；
3. **配置管理**——`auth.json` / `models.json` / `settings.json` 都是手编 JSON；
4. **桌面级体验**——全局唤起、托盘、通知、剪贴板与拖拽图片、可改绑的快捷键体系。

## 现在能做什么

| 域 | 能力 |
|---|---|
| **会话** | 侧栏按工作区分组 + 搜索 + 相对时间；新建 / 恢复 / 重命名 / 删除 / 导出 HTML / 自动标题；缺失 cwd 的会话收进底部折叠桶并可批量清理 |
| **转录** | 虚拟化渲染；**分页读会话文件**（一页 = 50 行且 5 轮，上限 300 行 / 1 MiB）；打开即落在结尾；向上「加载更早」、向下自动续页；点刻度梯**换窗**跳转任意一轮（一次跳转只读一页）；「回到最新」/「继续往下」 |
| **预览滚动条** | DSH `TurnNavigator` 同款刻度梯：吃**整段会话的轮次轮廓**（一次扫描，只解析约 17% 字节），未载入的刻度暗显、点了先翻页；三态开关（左/右/关） |
| **流式** | 合帧 ≤60Hz；流式行与落定行是同一个 React 行（内容在 store，`message_end` 只替换权威内容）；贴底跟随（`>25px` 才算读者接管）；`Esc` 只中断当前回合（队列留在 dock）；队列 chips（steer / follow-up） |
| **上下文压缩** | 手动 `/compact` 与阈值自动压缩；压缩行带摘要、压缩前 token、**保留边界**、涉及文件、摘要调用用量；轨迹里的压缩细节可展开；失败/中断如实标注（不说成"完成"） |
| **Markdown** | 助手正文与思考正文按 **Markdown** 渲染（标题/粗斜体/删除线/行内代码/列表与任务列表/引用/分隔线/表格/围栏→代码卡片）；**原始 HTML 只当纯文本**、URL 走 `http/https/mailto` 白名单、链接点击交系统浏览器（`open_external_url`）——渲染层不产生 HTML 串，全仓无 `innerHTML` |
| **工具与产物** | 工具调用是**一行 24px 的窄行**（`运行命令 · pnpm test`，摘要取自调用参数；DSH `DisclosureRow`/`ToolRow` 同款几何），展开才是代码卡片：diff 逐行底色、按需语法高亮（shiki，语言 LRU ≤ 16）、行数/复制/超高展开；另有本轮变更文件卡 |
| **窄行折叠** | 工具行与思考行默认折成 24px 一行；折叠 = 正文不挂载（展开才渲染代码卡片/高亮）；展开态**记得住**：滚出窗口被虚拟化卸载再滚回来，还是展开的（`lib/rowMemory`） |
| **模型 / Provider** | 提供商配置页（列表 / 编辑 / 检测连通性 / 获取可用模型）；模型与 thinking 级别切换；`models.json` / `settings.json` 表单 + 原始 JSON 编辑器；`auth.json` 由密钥表单管理（明文不进渲染进程） |
| **插件** | 按 pi 的加载优先级分五类来源盘点；装 / 删 / 升级 / 启停；每行写明状态依据与路径 |
| **任务清单** | **随包分发**（`pi-todo`，收录自 `../pi-todo`）：转录里 `todo_write` 是**清单行**（24px，`n/m 已完成 · 当前任务` + 并行 `+N` + 与上次清单的差异），输入框上方是**计划面板**（默认折叠、点开看三态清单）。你自己装过同名扩展时用你的那份（设置 › 通用 › 内置插件会说明跳过了谁）；把它关掉时界面退化成没有 todo 的样子（docs/15 规矩 95 有正反两条闸门） |
| **结构化提问 / 计划模式** | **随包分发**（`pi-ask`）：模型用一张卡问 1–6 个问题（选项 / 多选 / 自由文本），`/plan` 进计划模式、`exit_plan_mode` 出 |
| **写前校验护栏** | **随包分发**（`pi-guardrails`，收录自 `../pi-guardrails`）：拦「改已存在但没读过的文件」、锁内 CAS、原子发布、空响应兜底、bash 证据化、重复调用提醒。它是**覆盖型**插件（顶替 pi 内置 `write`/`edit`），但不进限制档位的白名单 —— 「仅可查看」档仍然是只读的（真机探针有组合断言） |
| **子代理** | 宿主侧 Fleet 编排（4 个内置模板、DAG 调度、lane 状态机、提升为标签页、steer；右栏 Fleet 入口当前默认隐藏）+ `piggy-bridge` 桥接 pi-subagents（`PIGGY:1:` 数据面 + 未安装时降级说明） |
| **轨迹** | 全事件流（按轮次分组、角色芯片、工具行可展开、搜索）+ 三轨时间线（输入 / 模型 / 工具） |
| **工作区** | dockview 编辑区（预览 / 固定 / 徽标）、Monaco 实例池（水位 6）、右栏文件树 / 统计 / 通知（**可折叠**：折叠后留一条 40px 图标轨，`Cmd/Ctrl+\` 或轨上开关开合；Fleet 视图入口默认隐藏）、布局持久化跨重启 |
| **桌面** | 托盘、全局唤起（`Cmd/Ctrl+Shift+P`）、崩溃安全（panic 转储）、空闲回收/自动休眠（默认 10min 可配，唤醒走 `switch_session` 保游标）、worker 上限（默认 8，超限回收最闲） |
| **外观 / 输入** | VS Code 主题（tokenColors 同步）、codicons + Seti 图标、暗/亮；命令面板（`Cmd+K`）、快捷键可改绑 + 冲突检测、内建斜杠命令 |
| **权限** | 三档：仅可查看 / 工作区内修改（含守卫扩展 `piggy-guard.js`）/ 完全权限；**运行期切档即时生效**（守卫按档位 `setActiveTools()`；限制档 `--no-mcp`，仅“限制档→完全权限且配了 MCP”需要重启） |

**随包分发的三个 pi 插件**（`pi-ask` / `pi-todo` / `pi-guardrails`）**开箱即用**，
不需要 `npm install`、也不需要往 `~/.pi/agent/extensions` 里软链 ——
Piggy 把 `resources/pi-plugins/<name>/` 以 `pi --extension <dir>` 注入
（目标机器上很可能没有 node/npm，而 pi 自己的包管理器是 spawn 系统 `npm` 装的）。
开关在「设置 › 通用 › 内置插件」，每一行都会说清**这次注入了吗 / 没注入是为什么**
（设置里关了 / 你自己装过同名扩展 / 这一份安装里没有这个目录）。
往里加一个插件的纪律见 [docs/17 §2.2b/§2.2c](docs/17-pi-permissions-and-packaging.md)
（许可证、`allowlist:false`、sha256 漂移检测都由脚本与闸门盯着）。

细节与设计理由见 [docs/](docs/README.md)；当前状态、硬规矩与已知缺口见 [docs/15](docs/15-handoff.md)，里程碑与风险见 [docs/09](docs/09-roadmap.md)。

## 环境要求

| | 要求 |
|---|---|
| Node | 24（本仓 dev + CI；Node 26 下 jsdom 测试不兼容，见 docs/15 §4.3b） |
| pnpm | ≥ 10（`packageManager` 锁 11.24.0） |
| Rust | stable（Tauri 2 工具链） |
| **pi** | **契约锚定 1.10.0**（六处锚点由 `apps/desktop/scripts/check-pi-pin.mjs` 对账）。发现：`PI_BIN` 永远优先；否则按设置里的 `pi_source` 选 `system`（默认：`PATH` → 常见位置 → 捆绑兜底）/ `bundled`（full SKU 官方 standalone）/ `custom`（指定路径）。启动时跑 `pi --version` **只显示、不阻断**（没有 semver 门禁） |
| 可选 | 浏览器（只跑前端门禁/截图时需要）：`ui:debug` / `ui:startup` / `ui:shot` 用系统 **Chrome**（`channel:'chrome'`），`perf` 用 Playwright 自带的 **chromium**（`pnpm exec playwright install chromium`）。**不需要**为了跑前端而装 pi——浏览器里跑的是 mock IPC |

## 快速开始

```bash
pnpm install

pnpm tauri dev            # 桌面应用（会自己拉起 Vite）
# 或者只跑前端：pnpm dev  → http://localhost:5195（mock IPC，无需 pi，可完整点界面）
```

打包（默认 lite SKU，不捆绑 pi）：

```bash
pnpm tauri build
```

full SKU（捆绑官方 standalone pi，最终用户零前置安装）：

```bash
pnpm --filter @piggy/desktop exec node scripts/fetch-pi-standalone.mjs   # 下载 + SHA256 校验 → resources/pi/
pnpm tauri build --config src-tauri/tauri.full.conf.json
```

> 捆绑 pi 是**再分发**别人的作品：MIT 声明必须随包走（`src-tauri/resources/pi-LICENSE.txt`），
> 一致性由 `src/test/license.test.ts` 锁住。详见 [docs/17](docs/17-pi-permissions-and-packaging.md) §2.7。

## 常用命令

```bash
pnpm dev                                          # Vite :5195（mock IPC）
pnpm test                                         # vitest：前端 + 协议包 + 桥接扩展
pnpm test:rust                                    # Rust 单元 + fixtures 对拍 + IPC 契约
pnpm test:contract                                # 对**真实 pi** 的契约测试（C1–C10 + C12–C15 + E2E；消耗少量 token）
pnpm typecheck                                    # tsc（apps/desktop + packages/piggy-bridge）
pnpm build:bridge                                 # 桥接扩展源码 → resources/piggy-bridge.js（改扩展后必跑）

pnpm --filter @piggy/desktop ui:debug             # 截图 + console 错误 + 布局体检（--strict 给发布前/本地用）
pnpm --filter @piggy/desktop ui:debug -- --strict
pnpm --filter @piggy/desktop ui:startup           # 真浏览器布局/交互门禁
pnpm --filter @piggy/desktop ui:issues            # 问题场景门禁（末尾思考折叠、write diff、命令全文等）
pnpm --filter @piggy/desktop perf:lite            # 性能冒烟 S1/S3（预算不过 exit 1）
pnpm --filter @piggy/desktop perf                 # 全场景 S1–S6
```

## 质量门禁

每个门禁都**先证明它抓得住 bug**（把实现改坏，确认断言变红），再谈通过。

| 门禁 | 覆盖 | 最近一次实测 |
|---|---|---|
| `pnpm typecheck` | apps/desktop + packages/piggy-bridge（后者对着真实 pi 类型） | ✅ |
| `pnpm test` | 前端 **826（82 文件）** + 桥接 46 + 协议 30 | ✅ **902 passed**（2026-12-15 实测，Node 24；计数会随迭代变化，以 `pnpm -r test` 的输出为准）。⚠️ Node 26 下 jsdom `localStorage` 未定义会大面积红，见 docs/15 §4.3b |
| `pnpm test:rust` | Rust 单元 434 + fixtures 3 + IPC 契约 21 + 路径纪律 2；另 9 条 `#[ignore]` 真机核对 | ✅ **460 passed / 9 ignored**（2026-12-15 实测） |
| `pnpm test:contract` | 对真实 pi **1.10.0** 跑 C1–C10 + C12–C15 + 2 条 E2E（含桥接数据面、降级、两 lane DAG；C11 未实现、C16 已删） | ✅ **16 passed**（2026-12-15 实测） |
| `cargo clippy --all-targets -- -D warnings` | 含 test 目标 | ✅ |
| `pnpm build` | tsc + vite 产物 | ✅ |
| `ui:startup` | 真浏览器 + mock：布局恢复、折叠侧栏/右栏、空编辑区、斜杠补全滚动、代码块高亮、预览语言包、打开方式、Monaco 池、提供商页、会话标题三处一致、分页与贴底几何、数字/压缩口径、展开态记忆、实时块对账、流式滚动 | ✅ 全部通过（2026-12-13） |
| `ui:issues` | 末尾思考折叠、展开无重叠、write diff、命令全文可复制 | ✅ 连跑 3 轮全绿（2026-12-13） |
| `ui:debug --strict` | 零 pageerror / 零 console error / 零布局问题 | ✅ |
| `pi:cost`（诊断，不是门禁） | 打开会话耗时构成：pi 裸启动 236ms、+ 用户扩展 445ms、+ bridge/守卫 ≈430ms、起进程 + `get_state`（11.13MB 会话）484ms、后台游标初始化 45ms | docs/05 §5.6b |
| `pi:guard-combo`（诊断，不是门禁） | 两个护栏同时装：越界写被路径守卫拒、未读就改被 `pi-guardrails` 拒、新建文件放行（三次极小模型调用；断言"那次调用被拒及理由"） | ✅ 3/3（2026-12-15） |
| `perf:lite` | S1 流式帧率与长任务、S3 万条消息打开与滚动（预算见 docs/05 §2） | ✅ S1 57fps / 0 longtask；S3 hydrate 34ms / 1 longtask（2026-12-13） |

**UI 门禁只在本机跑**：`ui:startup` / `ui:issues` / `ui:debug --strict` 需要 Chrome 与 `:5195` 的 dev server，不进 CI。CI 作业：frontend、rust、contract、perf-lite；另 nightly 跑全场景性能。

### 重新生成配图

```bash
pnpm dev   # 另开一个终端，保持运行
cd apps/desktop
node scripts/shot.mjs ../../docs/screenshots/chat.png       --fresh --wait 2500 \
  --click .pg-session-row --eval "document.querySelector('.pg-transcript').scrollTop = 0"
node scripts/shot.mjs ../../docs/screenshots/trajectory.png --fresh --wait 2500 \
  --click .pg-session-row --click ".pg-ws-tab:nth-of-type(2)" --wait 1200
node scripts/shot.mjs ../../docs/screenshots/settings-providers.png --fresh --wait 2500 \
  --click .pg-sidebar-settings --wait 1500
```

任务清单那张的完整复现脚本（要现造一段带 `todo_write` 的会话）在
`apps/desktop/docs/screenshots/README.md`。

`--fresh` 会清掉 localStorage + sessionStorage——截图必须是**冷启动**的样子，
否则上一轮门禁留下的标签会跟着进画面。

## 仓库结构

```
apps/desktop/            Tauri 2 应用
  src/                   前端（React 19 + Vite 7 + zustand/immer + antd 6 + dockview + Monaco）
    features/chat/       转录、Composer、预览滚动条、轨迹（本仓 UI 的核心）
    features/workspace/  布局、侧栏、右栏、编辑区
    features/settings/   提供商 / 通用 / 高级 / 插件
    stores/              tabs / messages / queue / trajectory / fleet / todo / stats / dialogs / ui
    lib/                 ipc、paging、tokenFormat、resizeWatch、slashCommands、mock 后端…
  src-tauri/             Rust 核心
    src/pi/              discovery、codec、process（状态机）、protocol（透传）、合帧器
    src/sessions/        registry（多 worker / 回收 / 休眠）、list、transcript（分页读）
    src/fleet.rs         子代理 A 层（DAG 调度、lane 状态机、worktree）
    src/fs_guard.rs      文件列表/预览的子树校验（不提供任意文件写入）
    resources/           守卫扩展、桥接扩展产物、捆绑的 pi
  scripts/               ui:startup / ui:debug / ui:shot / perf-run / 资源同步脚本
packages/pi-protocol/    pi RPC 协议的 TS 类型 + Rust↔TS 对拍 fixtures
packages/piggy-bridge/   pi 扩展：把 pi-subagents 桥到 GUI（`PIGGY:1:` 数据面）
docs/                    设计文档（SSOT）+ screenshots/
.github/workflows/       ci（frontend / rust / contract / perf-lite 四个作业）+ perf-nightly（全场景 S1–S6）
```

## 文档

[docs/README.md](docs/README.md) 是完整地图（00–21，含推荐阅读路径）。几条最常用的：

| 想了解 | 看 |
|---|---|
| 愿景、目标/非目标、用户故事 | [docs/00](docs/00-overview.md) |
| 进程模型与数据流 | [docs/01](docs/01-architecture.md) |
| pi RPC 对接（命令/事件/容错） | [docs/02](docs/02-pi-rpc-integration.md) |
| 模块划分与接口约定 | [docs/03](docs/03-module-design.md) |
| 前端架构与流式渲染管线 | [docs/04](docs/04-frontend-design.md) |
| DSH UI 的逐条源码规格（`file:line`） | [docs/12](docs/12-dsh-ui-spec.md) |
| 一页交接：状态 / 踩过的规矩 / 未完成项 | [docs/15](docs/15-handoff.md) |
| 权限档位与自定义打包 | [docs/17](docs/17-pi-permissions-and-packaging.md) |

**文档纪律**：文档只描述**当前**有效的设计、契约、门禁与已知缺口；历史变更和已解决事故看 `git log`，
不在文档里追加"以前→后来"的流水账；行为变更必须同时更新对应文档。详见 [AGENTS.md](AGENTS.md) 第 14 条。

## 已知限制

诚实清单——这些**没有**验证过或**没有**做完，别按"已支持"理解：

- **Windows / Linux 未逐一真机验证**：系统菜单、`C:\…` 路径渲染、`pi.cmd` 发现、提供商检测、插件页、todo 能力探测都只有静态断言与模拟证据；Linux 的「打开方式」处理器枚举只有夹具单测；
- **自动更新未接**：`tauri-plugin-updater` 已注册，但 `tauri.conf.json` 仍指向占位域名与空 pubkey（需更新源 + 签名密钥的产品决策）；
- **打包签名未配**：macOS notarization / Windows signing 需要证书；full SKU 的下载与校验脚本已就绪；
- **登录引导**：底部终端与 `pty_*` 通路已实测，但设置里没有一键 `pi /login` 的 OAuth 引导入口；
- **没有 tauri-driver 实机 E2E**：当前是 Playwright + mock 前端门禁 + Rust 真进程测试的组合；
- **性能预算待校准**：pi 1.10.0 下 worker RSS 实测 133–193MB，已超 130MB/worker 设计线；RSS/CPU 无自动门禁（docs/05 §1/§2、docs/09 §7）；
- **Linux webkitgtk** 的性能预算未锁（平台降级为 P2）；
- **i18n 仅覆盖应用壳**：zh-CN / en-US 词典在，会话内容不翻译；部分文案仍为中文；
- **预览滚动条只在 Chrome / Chromium（Playwright）里量过**：WebKit 的 `mask-image` 差异未验证；
- **浏览器门禁（`ui:*`）不在 CI**：需要本机 Chrome 与 `pnpm dev`，发布前本地跑；
- **测试用 Node 24**：Node 26 下 jsdom 的 `localStorage` 未定义会成批失败（环境不兼容，见 docs/15 §4.3b）。

## 隐私

**Piggy 自身零遥测**——不引入任何分析 SDK，不上报任何东西（docs/08 §4）。
API Key 默认存于 pi 自己的 `~/.pi/agent/auth.json`；配置页只显示"已配置"与密钥来源，
`models.json` 的内联密钥在 raw 编辑器里显示为 `__PIGGY_REDACTED__`（保存时还原），
不把明文回传给前端。本机落盘只有：性能配置 `~/.piggy/config.json`、
布局与偏好（localStorage）、以及崩溃时的 panic 转储 `~/.piggy/logs/`。

> pi 1.7.0 起已移除安装遥测（`PI_TELEMETRY` / `enableInstallTelemetry` 不再存在）；
> Piggy 不代为改写 pi 的配置，也不隐藏 pi 自己显示的状态。

## 授权

Piggy 是自由软件，按 **GNU 通用公共许可证第 3 版（或任何更新版本）** 发布：
SPDX 标识 `GPL-3.0-or-later`。完整条款见 [LICENSE](LICENSE)（GPLv3 原文，逐字节取自
<https://www.gnu.org/licenses/gpl-3.0.txt>，未做任何改动）。

```
Piggy —— pi 的图形驾驶舱
Copyright (C) 2026 wxk6b1203

本程序是自由软件：你可以按自由软件基金会发布的 GNU 通用公共许可证条款
（第 3 版，或你选择的任何更新版本）重新分发和/或修改它。

本程序的分发是希望它有用，但**没有任何担保**，甚至没有适销性或特定用途适用性的
默示担保。详见 GNU 通用公共许可证。

你应该已经随本程序收到一份 GNU 通用公共许可证的副本；如果没有，见
<https://www.gnu.org/licenses/>。
```

**第三方组件**：Piggy 复用/分发了若干上游资产（VS Code codicons 与主题 tokenColors、
seti-ui 图标、Monaco，以及 full SKU 捆绑的 **pi** 本体），各自的许可与署名义务登记在
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。这些组件的许可（MIT / CC-BY-4.0）
都与 GPLv3 兼容，但**署名必须保留**——新增可复用资产时按该文件的约定登记。
GPL §5(d) 要求的交互界面声明在应用内：「关于 Piggy 与许可」对话框（macOS 在 App 菜单、
其它平台在 Help，也可从命令面板或侧栏版本号打开），内含第三方组件表与 GPLv3 全文；
`src/test/license.test.ts` 锁住这几处的一致性。

> 注意：GPL 是**传染性**许可。分发修改版（含打包好的安装包）时，必须一并提供
> 对应的完整源码；同时不得给下游附加更严格的条款。
