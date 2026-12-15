# 15 · 会话交接

> 给接手的 agent / 会话的第一页：**当前状态、怎么跑、必须守的规矩、当前缺口**。
> 本文只写**当前有效**的事实与约束；历史变更、已解决事故的排查过程以 `git log` 与提交信息为准，不再在文档里保留。
> 设计细节见 02（协议）/ 03（模块）/ 04（前端）/ 12（UI 规格）/ 17（权限与打包）。
> 代码和其他文档里的 `docs/15 规矩 N` 指向本文的稳定编号；旧编号若已合并或失效，以本文为准。

## 1. 当前状态（2026-12-15）

**一句话**：Piggy 是 [pi](https://github.com/earendil-works/pi) 的 Tauri 2 桌面驾驶舱。每个会话标签拥有一个真实的 `pi --mode rpc` 子进程（JSONL stdio）；Piggy 只做进程监督、事件转发、渲染与配置，不复制 agent 循环，也不 fork pi。当前 pi 锚点 **1.10.0**，与 pi CLI 共用 `~/.pi/agent` 下的配置和会话文件（`pi -c` 互通）。

| 检查 | 最近实测 |
|---|---|
| `pnpm typecheck` / `pnpm lint` / `pnpm build` | 通过（2026-12-15） |
| `pnpm test` | apps/desktop **82 文件 / 826 passed**；`piggy-bridge` 46；`pi-protocol` 30（Node 24.14.0，2026-12-15） |
| `cargo test` | lib **434 passed / 9 ignored** + fixtures 3 + ipc_contract 21 + path_separators 2（2026-12-15）；`cargo clippy --all-targets -- -D warnings`、`cargo fmt --check` 通过 |
| `pnpm test:contract` | **16/16**（真 pi 1.10.0 + pi-subagents 0.90.0，2026-12-15；需要已配置的 provider） |
| 静态门 | `check-pi-pin.mjs --installed` 7/7（1.10.0）；`vendor-plugin.mjs --check`；两个生成器 `--check` 通过 |
| 真机探针 | `pi-plugin-probe.mjs` 全绿；`guard-combo-probe.mjs` 3/3（2026-12-15，pi 1.10.0） |
| 浏览器门禁（本地） | `ui:startup` / `ui:issues` / `ui:debug --strict` 需要 `pnpm dev` + Chrome，**不进 CI**；最近实测 2026-12-13（`ui:issues` 连跑 3 轮全绿） |
| `perf:lite` | 通过（2026-12-13） |
| 打包 | full SKU 捆绑 pi 1.10.0；`pnpm --filter @piggy/desktop bundle:check` 核对 App 内 31 个插件文件齐全（2026-12-15） |

### 1.1 已实现范围

- **会话**：dockview 多标签布局、侧栏工作区分组、新建/恢复/切换/重命名/删除/导出 HTML、自动标题、空闲回收与崩溃复活、分页历史（向上加载 / 向下续页）与跨重启阅读位置；布局持久化。
- **对话**：虚拟化转录（绝对定位 `top`）；流式行与落定行同一组件；思考/工具/任务清单/提问卡/压缩/重试/扩展错误行；**回合级过程折叠 + 四档密度**（`compact` / `standard` / `detailed` / `verbose`）；运行中指示；预览滚动条（刻度梯 + 预览框）；回合尾「已编辑 N 个文件」卡片与差异标签页（`edit` 用实际 patch，`write` 用合成 patch 并标明口径）；Markdown 流式增量渲染；Shiki 代码块；图片灯箱；回复操作行（复制/时间戳/用量）。
- **输入与队列**：Composer 自动增高（≤8 行，手动拖拽高度为下限）、图片粘贴/拖拽/预览、斜杠补全、模型与 thinking 选择、权限胶囊、发送/停止/排队/插话（steer / followUp）、队列 dock、`Esc` 或主键停止键中断。
- **配置**：提供商配置页（列表/编辑/检测/获取可用模型/目录添加）、插件管理页（五类来源盘点、装/删/升级/启停、状态依据）、通用/高级设置（含原始 JSON 编辑器）、内置插件开关、keymap 改绑、命令面板、主题（深浅）与 zh-CN/en-US、关于与第三方许可。
- **子代理**：A 层 Fleet（宿主侧多 lane 编排、模板、steer/abort、lane 提升为标签页）+ B 层 `piggy-bridge`（桥接 pi-subagents 的会话内子代理；委派开关默认关）。
- **终端 / 外部工具**：底部面板内嵌终端（portable-pty + xterm）与 bash pane；「打开方式」（会话目录档 + 预览文件档；Windows 图标已实现）；Monaco 文件预览 / Diff / JSON 设置编辑与实例池。
- **打包**：lite（不捆绑 pi）与 full（捆绑官方 pi standalone）两个 SKU；随包插件 `pi-ask` / `pi-todo` / `pi-guardrails`；内置权限守卫 `piggy-guard.js`；桥接扩展 `piggy-bridge.js`。

### 1.2 权限档位（当前实现）

三档：**仅可查看** / **工作区内修改（默认）** / **完全权限**。UI 的档位名与工具清单来自 `permission_modes` 命令（不在前端写死）。

- pi 没有权限模型，只有启动期 `--tools`（会把工具从 registry 删掉，事后无法恢复）和扩展 `tool_call` 钩子。Piggy 因此**不再传 `--tools`**：工具全量注册，`resources/piggy-guard.js` 在会话开始与每次切档时调用 `pi.setActiveTools()` 按档位收窄；档位真相在 `~/.piggy/permission/<tab>.json`（Rust 原子写），文件缺失时退回 spawn 期环境变量 `PIGGY_PERMISSION_MODE` / `PIGGY_PERMISSION_TOOLS`，两者都没有时**拒绝一切工具调用**（fail-closed）。
- `write` / `edit` 的工作区边界由守卫的 `tool_call` 钩子拦（pi 自身不检查）；限制档还拦截对 `.pi` / `.ssh` / `.aws` / `.gnupg` 等敏感目录的读取。
- 切档即时生效（下一轮请求起）。唯一需要重启：**限制档 → 完全权限，且本机配置了 MCP** —— 限制档 spawn 时带 `--no-mcp`（不启动 MCP 进程/不开网络出口），MCP 工具未进 registry，`setActiveTools()` 点不亮。
- 覆盖型插件 `pi-guardrails` 注册的是内置同名 `write`/`edit`（写前校验），manifest 声明 `allowlist:false`，其工具名不进任何限制档白名单。

详见 [17](17-pi-permissions-and-packaging.md)。

### 1.3 打包与捆绑插件（当前实现）

- pi 二进制定位：`PI_BIN` 环境变量永远优先；否则按设置里的 `pi_source`（默认 `system`：PATH → 常见安装位置 → 捆绑兜底；`bundled`：full SKU 的 `resources/pi/pi`；`custom`：指定绝对路径）。启动只显示 `pi --version`，**不做版本门禁**。`apps/desktop/scripts/fetch-pi-standalone.mjs` 默认下载 1.10.0，`check-pi-pin.mjs` 对账六处版本锚点。
- 随包插件目录 `resources/pi-plugins/<name>/`（`piggy-plugin.json` + 入口 + 源码）以 `pi --extension <dir>` 注入：`pi-ask`（`ask_user_question` / `exit_plan_mode` / `/plan`）、`pi-todo`（`todo_enable` / `todo_write` / `/todos`）、`pi-guardrails`（写前校验）。默认全开；用户自己装过同名扩展时跳过自带那份并写明原因（同名工具会让 pi `exit(1)`）。
- 两个 SKU 的 `bundle.resources` 都用**目录条目** `"resources/pi-plugins"`（不要写 `**/*`，Tauri 2.11.5 的 full bundler 在 `resources/pi/**/*` 之后处理 glob 时会漏插件子目录）。插件清单与资源条目由 `src/test/plugin-contract.test.ts`、`pi/plugins.rs::both_skus_register_the_plugin_directory` 与 `bundle:check` 三重守着。
- 守卫/桥接/策略文件与插件是两类东西：前两者是 Piggy 运行前提（单文件脚本），插件是可选功能（目录）。

详见 [17](17-pi-permissions-and-packaging.md) §2.2b/§2.2c、[06](06-subagents.md) §4。

### 1.4 已定方向 / 非目标

- **不换基座**：`pi-durable` 不采用（[20](20-pi-durable-evaluation.md)）；dsh 评估结论为留在 pi、抄设计与观测口径（[21](21-dsh-baseline-evaluation.md)）。
- **内置浏览器尚未实现**：方案 v2 在 [19](19-builtin-browser.md) 待拍板，代码里没有入口。
- **不做 IDE**：右栏文件视图只读预览；不提供任意文件写入原语。
- **左侧不设常驻视图轨**；折叠后由侧栏图标轨重新展开，右侧保留 40px 图标轨。

## 2. 常用命令

```bash
pnpm dev                                            # 前端 mock 模式，Vite :5195
pnpm build                                          # tsc + vite 产物
pnpm test                                           # 全部 JS 测试（protocol + bridge + frontend）
pnpm typecheck && pnpm lint                         # 前端类型与 eslint（--max-warnings 0）
pnpm test:rust                                      # cargo test（等价：cd apps/desktop/src-tauri && cargo test）
pnpm test:contract                                  # 真实 pi 契约测试（C1–C10 + C12–C15 + E2E；消耗少量 token）
pnpm build:bridge                                   # piggy-bridge 源码 → resources/piggy-bridge.js（改扩展后必跑）
pnpm --filter @piggy/desktop tauri dev              # 真机开发（自己起 Vite）
pnpm --filter @piggy/desktop bundle:check           # 构建后检查 App 内 pi-plugins 完整性
pnpm --filter @piggy/desktop ui:startup             # 浏览器门禁：布局恢复 + Fleet + 代码块/预览等
pnpm --filter @piggy/desktop ui:issues              # 浏览器门禁：末尾思考折叠、展开无重叠、write diff、命令全文
pnpm --filter @piggy/desktop ui:debug -- --strict   # 截图 + pageerror/console + 布局体检
pnpm --filter @piggy/desktop perf:lite              # 性能冒烟 S1/S3（预算断言）
node apps/desktop/scripts/check-pi-pin.mjs --installed   # pi 六锚点对账（+ 本机版本）
node apps/desktop/scripts/gen-provider-catalog.mjs /tmp/pi-v1.10.0 --check
node apps/desktop/scripts/gen-plugin-builtins.mjs /tmp/pi-v1.10.0 --check
node apps/desktop/scripts/vendor-plugin.mjs --check
node apps/desktop/scripts/pi-plugin-probe.mjs       # 真机插件探针（PI=... 可指定 pi）
node apps/desktop/scripts/guard-combo-probe.mjs     # 真机守卫 + pi-guardrails 组合探针（3 次小模型调用）
node apps/desktop/scripts/fetch-pi-standalone.mjs   # 下载/落位 full SKU 的 pi standalone（默认 1.10.0）
```

- **测试用 Node 24**（本仓 dev/CI 约定）；Node 26 下 jsdom 的 `localStorage` 未定义会造成成批假红，见 §4.3b。
- 浏览器门禁只在本地跑：需要 Chrome 与 :5195 的 dev server；CI 不跑 `ui:*`。
- 修改 `packages/piggy-bridge` 后必须 `pnpm build:bridge`，否则产物新鲜度测试会红。

## 3. 仍有效的硬规矩

> 编号保留给代码/文档引用；只列当前仍约束实现的规矩。事故经过不再复述，只留结论与判据。

### 3.1 边界与模块

- **规矩 7 · `tauri::Builder::setup` 是覆盖不是追加**：启动接线全部写在同一个闭包，别新增第二个 `.setup()`（托盘、pi 接线、守卫、watcher 会被静默丢掉）。
- **规矩 1 · 手镜像的样式常量必须一起改**：`styles/tokens.css` 与 `monaco-setup.ts` 的色值、xterm 读到的计算样式都是手工镜像；改一处不改另一处不会报错，只会让某个组件不跟主题。
- **规矩 2 · Monaco 只用规范说明符**：`monaco-editor/editor/editor.api`；深路径 `esm/vs/...` 会破坏 Vite 优化与 worker 加载。
- **规矩 10 · dockview 主题缺变量比配色错更危险**：主题类下所有变量要自己补齐。判断"缺哪些"看**被 `var()` 引用且无 fallback** 的变量（如 `--dv-overlay-z-index`、`--dv-context-menu-background-color`），不要拿某个内置主题做差集。
- **规矩 11 · dockview 默认标签组件用 `defaultTabComponent`**；写成 `tabComponents={{ default: X }}` 不会生效。
- **规矩 13 · 布局恢复与 StrictMode/HMR 叠加会抢时序**：恢复只能套一次，且必须套在仍存活的 dockview 实例上（`lib/layoutLifecycle.ts` + `layout-restore.test.ts`）。
- **规矩 14 · 面板 id 与 `params.tabId` 会分叉**：面板 id 是上一进程留下的，`params.tabId` 才是当前 tab；所有按 tab 找面板/测活的路径都要按 `params.tabId` 解析。
- **规矩 36 · 多入口动作收敛到一个函数**：菜单、命令面板、快捷键、行上按钮只负责传参；行为写在一个函数里（标题生成、新建会话、关于对话框都如此）。
- **规矩 100 · 行内 UI 状态不住在行组件里**：转录会虚拟化卸载，展开态等用户意图用 `lib/rowMemory`（tab + 行 id 槽位 + LRU）存。
- **规矩 104 · 一个名字有多个显示点就有多条同步路径**：会话标题（侧栏 / 头部 / 标签页）、未读数、状态都要走同一处推送，只改一处就是"左边变了上面还是旧的"。
- **规矩 119 · 折叠记忆用跨载入稳定的键**（优先会话文件偏移，退回行 id）；zustand store 写入必须换引用，否则点击"没反应"。
- **规矩 123 · immer 生产者里不许再 `set`，闭包里的旧状态不许写回**：在 `applyCommit` 的 producer 里调 `set` 会被静默吞掉；用模块级纯函数改 draft。

### 3.2 Rust / IPC / 平台

- **规矩 3 · 进 JSON 的 `OsString`/`PathBuf` 一律 `to_string_lossy()`**；线格式用 `#[serde(rename_all = "camelCase")]`，数组包在具名对象里。
- **规矩 37 · camelCase 漂移不会编译报错，只会把 `NaN` 渲染给用户**：Rust struct 加 `rename_all`；`ipc_contract.rs` 逐个键名写死（看真正的序列化结果，不看字段名）；前端 IPC 边界做形状归一化。两侧各自对着自己的实现有测试，才是真金标。
- **规矩 28 · 跨进程载荷要校验形状**：`cmd<T>()` 的返回类型只是声明，运行期可能是 `{}`（旧后端、通配 mock）。每个页面级读取都要校验后降级，不许整棵树白屏；命令名字面量由 `ipc-names.test.ts` 对 `generate_handler!`。
- **规矩 4 · mock 必须与真后端同形**：加 IPC 命令要同步改 Rust + 前端 + `mockBackend`；tab 级命令必须进 `TAB_SCOPED`（mock 有 `liveTabs` 注册表，跨重载用 sessionStorage）。mock 比真机宽松会藏真机 bug。
- **规矩 15 · `get_messages` 的 data 是 `{"messages":[…]}`**，不是裸数组；`fleet::last_assistant_text` 两种形状都认，C14 锁住。
- **规矩 17 · `cmd()` 直传 camelCase**（Tauri 侧才转 snake_case）；mock 也读 camelCase。
- **规矩 8 · 声明与实际生效不能分叉**：档位文案来自 `permission_modes`；资源定位的两条分支（`resource_dir` 有无）用同一判据；注入给 pi 的扩展/argv 要能从日志与用例里核对；限制档工具集与界面显示的档位一致。凡是"两处各算各的"都会变成静默降级。
- **规矩 9 · 改 pi 配置文件形状先查当前 schema**：`auth.json` 的键是 `key`（不是 `api_key`），非法条目会让 pi 整个文件不可用；`models.json`/`settings.json` 的字段以 pi 1.10.0 源码与 [16](16-pi-config-and-extensions.md) 为准。
- **规矩 12 · pi 的失败回合是一条普通 assistant 消息**（`stopReason` / `errorMessage`），不是错误事件；不要给 `message_end` 之外造状态。
- **规矩 16 · 给 pi 写扩展先读它的类型**：以 devDependency 里 `@earendil-works/pi-coding-agent` 的 `ExtensionAPI` 为准；bridge 的 `tsc --noEmit` 是升级 pi 时唯一会静默失效的接缝。
- **规矩 52 · 跨平台路径只用 `Path::join`**；字面量里不写分隔符（`tests/path_separators.rs`）；前端不对 Rust 来的路径 `split('/')`，统一 `lib/paths.ts` 归一。
- **规矩 146 · `.app` 的环境来自 launchd**：从 Finder 启动时 PATH 可能没有 node/nvm。`config/shell_env.rs` 会问一次登录 shell 补 PATH（失败不阻断启动）；"找得到 pi"与"跑得动 pi"是两件事。
- **规矩 161 · Windows 发布版每个后台子进程都要 `CREATE_NO_WINDOW`**：否则每次 spawn 弹一个命令行黑框（`pi/process.rs` 与 `open_in_app` 的 PowerShell 图标提取都遵守）。
- **规矩 163 · 临时 worker 也要带权限守卫**：`Some(ReadOnly)` + `guard_script: None` 是必炸组合；只为改元数据起的 worker 也不例外。
- **规矩 30 · 多来源配置必须显示"哪一处生效"**：API key 优先级是 auth.json > models.json `apiKey` > 环境变量，`provider_overview` 每行带 `keySource`/`hasInlineKey`，两处都有时警告并可一键清理；pi 二进制来源、会话目录同理。
- **规矩 33 · 底层不是布尔时，开关旁边要写依据**：插件停用是各作用域 settings 的 `-`/`!` 通配符或 `autoload:false`；插件页每行给 `enabledBy`，让用户知道该改哪个文件。
- **规矩 38 · 给人看的 CLI 输出当接口用时，认不出就整行跳过**：`--list-models` 表格按表头/列校验，解析为空时把 pi 原话交给界面；用真输出当金标（`parses_the_real_list_models_table`），另有 `--ignored` 真机用例。
- **规矩 29 · 表写好不等于接上线**：一份被写出来却没人调用的表/函数就是静默降级；完成前用 `grep -rn 名字 apps/desktop/src` 找调用点（见规矩 154）。
- **规矩 128 · spawn 后的失败必须收树**：`create_tab`/`bind_new_tab` 先 spawn 后握手，任何失败都要 `worker.shutdown()`；收尸走唯一漏斗，避免孤儿握着会话文件。
- **规矩 49/50/51 · Windows 细节**：PATH 上有不等于能执行（pnpm 垫片是无扩展名脚本）；`#[cfg]` 分支里的 `use` 要条件导入；`HOME` 在 Windows 默认不存在，解析主目录要有兜底。
- **规矩 142 · 平台分支别把 Windows 当 macOS**：`if linux { A } else { B }` 这类写法会让 Windows 落进错误分支；三平台行为分别验证。

### 3.3 前端、滚动与转录

- **规矩 108 · 流式的这一行就是转录里的那一行**：`message_start` 建行进 `ids`（`live` 槽位），帧按**消息内** `contentIndex` 累加，`message_end` 只换权威内容、清槽位；行 id/下标不变，React 不重挂。工具行由助手消息里的 `toolCall` 块渲染，结果按 `toolCallId` 并进同一行。不要再引入第二套 DOM/实时引擎。
- **规矩 109 · 可见文本必须等于通道发出的字数且只出现一次**：流式转正、切 tab、滚出窗口再回来都对"通道字数"对账（`ui:startup` 的实时块段）。
- **规矩 110 · 跟随意图只看读者是否真的动了**：`TranscriptViewport` 归因（位置相对上次认可位置变了才算读者滚的），`ScrollFollow` 判意图（`nearBottom`，容差 25px）；**贴底只有一条路径**。不对 DSH 行为额外发明规则；采样 500ms 或 `scrollend` 落地。
- **规矩 101 · 三个几何读数一起归零 = 没有布局**：dockview 把非活动面板摘出 DOM 时 `scrollTop/scrollHeight/clientHeight` 全 0。`pinToBottom`/`recomputeActive` 见到 `clientHeight <= 0` 直接返回；"有布局了吗"读虚拟化器的 `scrollRect`，不另挂观察者。
- **规矩 56 · 打开会话要在结尾是几何问题**：首屏贴底 + `ResizeObserver` 盯**内容层**（`.pg-transcript-content`）再贴一次；不要盯"第一个孩子"（分页后那是「加载更早」按钮）。
- **规矩 155 · "内容长高了"不要枚举信号**：内容层一个 `ResizeObserver` 上报；`followTail()` 后一帧补偿，差没变小就停手，避免每帧写 `scrollTop` 空转。
- **规矩 47 · 悬停显示要成对实现**：条目自己的 `pointerenter` 只负责显示该条，整块的 `pointerleave` 才清空；单测派发带 `relatedTarget` 的 `pointerout`（React 的 `onPointerLeave` 由它推导），门禁用真鼠标移进移出。
- **规矩 32 · 几何问题 jsdom 一条都量不到**：按钮竖排/被挤、菜单出屏、胶囊 0 高、行重叠都只能在真浏览器量（`ui:startup`/`ui:issues`/`ui:debug` 的布局体检）。给按钮加 `white-space: nowrap` 应是默认，flex 行里被挤压的是输入框而非按钮。
- **规矩 21 · 列表类 UI 的"看得见条数"是 CSS 的事**：所有条目渲染进 DOM，容器 `max-height + overflow-y:auto + overscroll-behavior:contain`，↑↓ 环绕 + `scrollIntoView`；不要 `.slice(0,N)` 把后面的条目丢掉。异步数据到达后按当前输入重算。
- **规矩 26 · 折叠/关闭后必须留下可点的出口**：能收起的东西不能收成死胡同（侧栏/右栏折叠有图标轨、菜单有关闭路径、折叠正文有展开按钮）。
- **规矩 31 · 异步值要能写进已经建好的东西**：初值只在 `create()` 那一刻取一次是定时炸弹；Monaco 的 `value`、编辑器配置都要在 prop 变化时写进活着的实例。
- **规矩 59 · 同一组数字只允许一个格式化出口**（`lib/tokenFormat.ts`：3 位小数 / 命中率诚实规则）；不要在组件里各拼各的。
- **规矩 111 · 流式正文也要渲染 Markdown，但不许每帧全量 parse/重挂**：流式走增量解析，落定再权威解析一次；围栏代码块流式中不上色、不自动折叠。
- **规矩 112 · 不替 DSH 已有行为自造规则**：对齐点以 docs/12 源码规格与 docs/04 为准；有意偏离要写进文档并说明理由。
- **规矩 152 · 按钮的状态属性、`disabled`、`onClick` 必须描述同一个动作**：流式中 + 空草稿的主键就是停止键（真的发 `pi_abort`）；`data-*`/`title`/`aria-label` 是契约的投影，单测要点下去看发生了什么。`composer-primary-button.test.tsx` 钉三态。
- **规矩 167 · 虚拟化行的 `transform` 会让子元素 sticky 失效**：行定位用绝对定位 `top`；展开思考的长行关掉 `content-visibility`，sticky 标题行要铺不透明背景。
- **规矩 168 · 折叠展开那一帧要自己把 `top` 推开**：虚拟化器缓存折叠行 0 高，展开 commit 里 React 仍按旧尺寸给同一 `top`。`Transcript` 在 `useLayoutEffect([plans, tailChanged, virtualizer])` 里量已挂载行、写回 `resizeItem`，并**按测量值自己累加 `top`** 写 DOM（不能用 `getVirtualItems().start`）；`ui:issues` 用 MutationObserver 锁住 commit 后的那一帧。
- **规矩 169 · `write` 没有 `details.patch`，合成 diff 必须标明口径**：`writePatchOfCall` 从调用参数 `content` 合成"全部新增"；同路径多次调用累加行数，打开差异优先真实 `edit` patch；`DiffView` 顶部明写"pi 不提供改动前的版本"。
- **规矩 118 · 能拿实际结果就不要拿意图**：`edit` 的 `details.patch` 是实际落盘结果，不拿调用参数猜 diff；"结果还没到"不显示数字。派生表的重算依赖要数全（`commitSeq` + `ids`，`hydratePage` 不涨 `commitSeq`）；没有的数据不要编 `+0 -0`（`write` 的新增行是已说明口径的合成，不是猜测）。
- **规矩 158 · 扩展 `notify` 不弹 toast，统一进右栏「通知」**；打开通知视图即全部已读。
- **规矩 44 · antd 关闭的 Modal 默认仍留在 DOM**（现在多数已加 `destroyOnHidden`，但个别未加）：按 `[role="dialog"]` 找元素的测试会先命中它。
- **规矩 35 · 隐藏元素 `focus()` 静默失败**：菜单类组件第一帧不要依赖对隐藏节点 focus。
- **规矩 75 · 门禁段落之间有状态耦合时，顺序就是语义**：改脚本段落顺序前先看共享状态（localStorage/sessionStorage/mock 单例）。
- **规矩 121/122 · 落到 localStorage 的界面状态会让测试互相串**：门禁每次导航清 localStorage；跨重启场景要显式重播夹具。

### 3.4 pi 集成、权限、插件与升级

- **规矩 165 · `--tools` 是注册期过滤，`setActiveTools()` 才是运行期工具集**：想免重启切档就不能传 `--tools`；限制档用 `--no-mcp` 关 MCP，只有限制档→完全权限且配了 MCP 才需要重启。运行期工具集由 `pi/permission.rs::active_tools_for` 统一计算（含插件申报工具与委派工具）。
- **规矩 135 · 给模型看的工具名与给权限档位看的工具名不是同一张表**：覆盖型插件（如 `pi-guardrails` 注册 `write`/`edit`）必须显式 `allowlist:false`，不能把它的名字并进限制档；`plugin-contract.test.ts` 与 `process.rs` 的 argv/工具集用例各守一面。
- **规矩 134 · 两份互为金标的清单挡不住"两边都忘了"**：`legal.rs::THIRD_PARTY` 与 `THIRD_PARTY_NOTICES.md` 双向一致，但新增随包资产还要改"必须改的入口"（`vendor-plugin.mjs` 提示 + [17](17-pi-permissions-and-packaging.md) §2.2c 清单）；"一致"不等于"完整"。
- **规矩 20 · pi-subagents 的 pnpm 软链问题已在上游修复**：0.71.0 起自带（本机 0.90.0），**不要打本地补丁**；判断某版本有没有修复看 `grep -n "realpathSync(target)" ~/.pi/agent/npm/node_modules/pi-subagents/src/runs/background/runner-aliases.js`。排查日志在 `$TMPDIR/pi-subagents-uid-<uid>/async-subagent-runs/<runId>/runner.stderr.log`。
- **规矩 137 · 创建时捕获的标识若要复用对象，先改成可重绑**（事件通道的 `tab_id` 等）；最后一个复用方消失时，把可重绑机制一起删掉，只留原则。预热池已删，`client.rs` 的 `tab_id` 是裸 `String`。
- **规矩 170 · 随包插件目录登记成目录资源条目**：两个 SKU 都写 `"resources/pi-plugins"`，不要写 `**/*`（Tauri 2.11.5 的 bundler 在 `resources/pi/**/*` 之后会漏掉 `pi-todo/src/*.ts` 等子目录）；构建后用 `bundle:check` 逐文件核对。`resources/pi/` 是 pi 自己、`resources/pi-plugins/` 是功能插件（两个条目，只登记一个不会带上另一个）。
- **规矩 132 · 升 pi 要"六锚点 + 生成器 + 真机契约 + 许可"一起走**：锚点是 `fetch-pi-standalone` 默认版本、CI 契约作业安装版本、两份 `*_generated.rs`、bridge devDependency、`THIRD_PARTY_NOTICES.md`，由 `check-pi-pin.mjs` 对账；当前锚点 **1.10.0**。只改版本号不够：生成物、类型接缝、真机契约都要重跑。**还要重取 `resources/pi-LICENSE.txt` 并同步版权人**（1.10 从 `2025 Mario Zechner` 改为 `2026 Earendil Inc.`；`THIRD_PARTY_NOTICES.md`/`legal.rs`/`license.test.ts`/`mockBackend`/`about-dialog` 一并改）。
- **规矩 141 · 生成器读的是源码写法不是语义**：升级先 `--check` 再逐行读 diff，分清"pi 变了"还是"解析器漏了"（1.2 的 `baseUrl` 常量、1.10 的 `envMap` 数组值与新增 `google-ai-ultra` 都是解析器先漏）。修解析器，不手改生成物。
- **规矩 156 · `modes/rpc/` 零 diff 只说明协议面没动**：还要看生成物、会话语义（工具恢复/队列/事件订阅顺序）与默认行为；"没改代码"不等于"没有变化"。
- **规矩 164 · 升级 pi = 六锚点 + 两生成器 `--check` + bridge typecheck + 真机契约**；生成器全绿不能推出"什么都不用管"。
- **规矩 171 · 大版本升级要额外过生成器解析、RPC 行为变化与探针**：1.10 的 `rpc-types.ts` 零 diff，但 `envMap` 数组、事件在 `session_start` 前订阅、`new_session` 不再二次 `rebindSession`、diagnostics 走 stderr、EOF/SIGTERM/SIGHUP 有序关闭都变了；`guard-combo-probe` 因没带 `PIGGY_PERMISSION_*` 长期假红，升级时要把真机探针一起跑。`pi` 1.10 起 `write` 仍无 `details`，`edit` 的 `details` 仍是 `{diff, patch, firstChangedLine}`。
- **规矩 166 · pi 队列没有"删第 N 条"**：队列行「插话」用 `clear_queue` → 摘目标行 → 尾巴按原序放回 → 目标行按 `steer` 单发；事务期间 `reconcile` 拒绝所有快照，避免一行变两行。
- **规矩 138 · 收录第三方代码先弄清署名与许可**：插件目录带 LICENSE + `vendor.json`（文件 sha256 锁），并登记 `THIRD_PARTY_NOTICES.md` 与 `legal.rs`。

### 3.5 门禁与测试

- **规矩 25 · 声明与结果分开量**：配了语言条 ≠ 实际高亮；`ui:startup` 数真实 DOM 的 token 类/颜色与"声称有语言却无高亮"的计数。凡是"声明式配置 + 缺省回退"（语言/主题/字体/图标/权限档）都要有量结果的断言。
- **规矩 22 · 动态 import 不许"裸包名 + 变量"**：Vite 构建期不警告、运行期才炸，外面套 `catch` 会被吞成静默降级；每门语言一个真字面量，降级要留痕（标题栏"未能高亮" + `console.warn`），`codeblock.test.tsx` 有源码门。
- **规矩 27 · 反向核对需要独立于被测数据的金标**：别用被测对象判"应该存在什么"（打开方式目录拼写金标、图标两条渲染路径都要出现）。
- **规矩 154 · 文档里的 ✅ 要能指出调用点**：给功能打勾前 `grep -rn 名字 apps/desktop/src`；"组件在"不算完成，要么接上入口，要么删死代码并把状态改为 ❌ + 重做起点。
- **规矩 95 · "探测到插件才开功能"要双向验**：装了显示 + 关掉探测后一点都不出现；mock 能力开关要能跨重载（localStorage），否则反向永远测不到。
- **规矩 34 · 门禁选择器写错会静默空转**：空集上的"没打开"永远为真；每条门禁都要有"这一段真的量到了东西"的前置断言。
- **规矩 40 · 测量工具自己会说谎**：`page.evaluate` 返回的是"结束那一刻"的序列化结果，量真实 DOM/几何要在页面内取。
- **规矩 160 · 调试全局一个键只能有一个写者**：新增/改 `__piggy*` 钩子先 `grep -n "__piggy"`；现在只由 `main.tsx` 写 `__piggyStores`/`__piggyMock` 等。
- **本地门禁**：`ui:startup`/`ui:issues`/`ui:debug`/`perf:lite` 是真正的布局/交互门禁，但需要 Chrome + `pnpm dev`，只在本地与发布前跑；CI 跑 typecheck/lint/test/build/rust/contract/perf-lite。
- **规矩 69/105 · 夹具与 mock 不能比真机宽松**：夹具自造"被测代码能识别的形状"会制造假绿；mock 语义要照抄宿主。
- **规矩 32/155/168 · 几何与滚动类改动必须有真浏览器/单测双证据**：jsdom 没有布局，纯函数单测 + 浏览器门禁各管一半。

## 4. 未完成 / 待决策 / 已知缺口

### 4.1 当前已知缺口

| 领域 | 缺口 |
|---|---|
| 平台真机 | Windows/Linux 未逐一真机验证：系统菜单结构、Windows 路径/自定义 sessionDir 的平铺落点、`pi` 发现（`pi.cmd` 垫片）、提供商「检测」、插件页、todo 能力探测；Linux 的「打开方式」处理器枚举只有夹具单测 |
| 打开方式 | Windows 文件级处理器枚举未实现（无 COM，`SHAssocEnumHandlers`）；指定应用打开在 Windows 明确报错；`openin.pick` 信号不带 tabId，分屏后可能同时展开两个菜单；预览 tab 之外的文件级入口按现有设计不提供 |
| 渲染验证 | Playwright WebKit 本机挂死，Tauri 真机只验过启动路径；WebKit 下的 sticky/滚动条/`mask-image` 未逐像素验证；Monaco 右键菜单未在真窗口验证 |
| 弹窗路由 | `dialogsStore` 是全局单队列，而 `DialogRouter` 用当前 `activeTabId` 发 `ui_reply`：后台 tab 的 `select/confirm/input/editor` 可能回给活动 tab 的 worker（未实测；lane 弹窗同样受影响） |
| UI 门禁 | `ui:startup` / `ui:issues` / `ui:debug --strict` 不进 CI（需 Chrome + dev server） |
| 预设/主题 | 主题只复用 VS Code `tokenColors`，外壳色替换要先做注册表默认值层；构建产物有两份 codicon.ttf（约 150 KB 冗余） |
| 预览滚动条 | DSH 的窄容器自动隐藏未做（Piggy 由开关控制）；刻度几何/预览框只在 Chrome 量过 |
| 滚动时序 | 读者快速上滚与残留流式增量叠加时，跟随意图偶尔在 25px 容差内被拉回（两次采样逐帧相同，属时序；`ui:startup` 该段用干净标签规避，根因未查清） |
| 自定义 pi 配置目录 | 运行时可读 `PI_CODING_AGENT_DIR`，但设置里没有配置项；`pi_files.rs` 默认 `$HOME/.pi/agent`；spawn 不传该 env |
| 提供商 | 非标准鉴权（Azure `api-key`、Codex OAuth）不做「检测」；自定义 `headers` 不编辑；`auth.json` 无原始 JSON 编辑器（有意，明文不进渲染进程）；模型能力字段（`cost`/`compat`/`thinkingLevelMap`/`inputLimits`）未做表单，靠未知字段原样保留；`provider::resolve_key` 按字面读 key，不求值 `$ENV`/`!command`（检测可能误判；真正调用由 pi 求值） |
| 插件 | 安装/升级未在真机完整跑过一次联网流程；没有权限模型/沙箱；skills/prompts/themes 规则无界面；不显示"有新版"；工具名冲突只能在 pi 启动时暴露；`plugin_project_trust` 只按项目目录精确匹配 `trust.json`（不沿最近祖先、不看 `defaultProjectTrust`），未信任提示是近似判断（16 §6） |
| 标题生成 | 界面可选的 thinking 档位可能被 pi 按 `thinkingLevelMap` 静默收敛且拿不到实际值；「标题模型」只列全局配置；无输出 token 上限；没有来源字段（生成/用户改名不可区分）；多窗口可能并发起多个生成进程；`--list-models` 表格格式漂移只能靠界面原话兜底 |
| 会话/分支 | `pi_fork` / `pi_clone` / `pi_get_tree` / `pi_get_fork_messages` 已在 Rust 注册，但前端没有入口（会话树视图已删）；mock 只实现了 `pi_get_tree` / `pi_get_fork_messages` 的 handler。`auth_list` / `auth_set_key` / `auth_remove` 仅有 IPC，无渲染点（实际密钥走 `provider_set_key`） |
| 质量工程 | 无覆盖率配置；无发布工作流（tag → 三平台签名/上传）；`ui:startup` / `ui:issues` 不在 CI |
| todo | 复杂度闸门是启发式、默认关闭；"只显示已启用插件"依赖插件自报 `pi.piggy.capabilities`，不做代码审计；真 Tauri 窗口里未人工点过 |
| 权限边界 | 完全权限档缺 `piggy-guard.js` 时只告警启动；该进程随后切回限制档时没有守卫可执行（正常安装不会出现；见 17 §1.3）；受限档下自定义扩展的工具默认不可见（不在运行期工具集） |
| 委派边界 | 策略文件要求限制档不要使用 external CLI agent（`claude-code`/`codex-exec`/`cursor-agent`/`grok-build` 等），但 bridge 的 `tool_call` 只硬拦 `workflow`/`script`，未按 `agent` 名硬拦（pi-subagents 自身是否拒绝未实测；见 06 §6.3 第 6 条） |

### 4.2 待产品决策

- **发布门禁 G1（updater）**：`tauri.conf.json` 仍指向 `updates.piggy.invalid` + 空 pubkey。需要更新源与签名密钥；不能只删配置块（`tauri_plugin_updater` 已在 `lib.rs` 注册）。
- **内置浏览器**：[19](19-builtin-browser.md) 的方案 v2 是否实施（当前未实现、无入口）。
- **标题生成取材范围**：是否加入"全部消息"、以及超限时截断还是失败。
- **预览滚动条窄窗口行为**：是否改为按容器宽度自动隐藏。

### 4.3 测试环境的老坑

#### 4.3a React 19 `setImmediate` 残响

jsdom 测试里 React scheduler 用 `setImmediate`，`unmount()` 后回调可能落在环境拆除之后（`window is not defined`），让全绿用例以 exit 1 结束。`src/test/setup.ts` 已在 jsdom 环境下丢弃拆除后的回调；若再次出现，先确认是不是别的未处理错误。

#### 4.3b Node 26 + jsdom 27 的 `localStorage` 未定义

Node 26 下 `pnpm test` 会成批失败（`Cannot read properties of undefined (reading 'clear'|'removeItem')`，5 个文件 45 条），切回 **Node 24.14.0** 全绿。依赖未变，是环境不兼容；本仓 dev/CI 约定 Node 24。判据：先 `node -v`。

### 4.4 Windows `\\?\` verbatim 前缀

Tauri 的 `resource_dir()` 在 Windows 上返回 verbatim 路径（`\\?\C:\...`）。Rust 读写文件认它，但**把路径交给 node 当命令行参数时模块加载器不认**：目录形式的 `--extension` 会报 `EISDIR ... lstat 'C:'`，pi 直接退出（单文件扩展反而不受影响）。

处置：`lib.rs::plain_path` 摘掉 `\\?\` / `\\?\UNC\`；`resources.rs::plain_resource_dir` 在定位处摘一次；`process.rs::cli_args` 推 `--extension` 时兜底再摘一次。`argv` 里不许出现前缀的用例在 `pi/process.rs`（`OsString` 侧按字节比，不能用 `String::replace` 碰不到的那条路）。启动日志同时打原始值与摘后值。

## 5. 验收方式

- **自动**：`pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm test:rust`、`pnpm test:contract`、`check-pi-pin --installed`、两个生成器 `--check`、`vendor-plugin --check`、`bundle:check`，以及真机探针 `pi-plugin-probe` / `guard-combo-probe`。
- **真浏览器**（本地、发布前）：起 `pnpm dev` 后跑 `ui:startup`、`ui:issues`、`ui:debug --strict`、`perf:lite`。
- **真机/打包**：`pnpm --filter @piggy/desktop tauri dev` 人工看主流程；`fetch-pi-standalone.mjs` + `tauri build --config src-tauri/tauri.full.conf.json` 打 full 包，`bundle:check` 确认插件齐全；打包版启动日志应有 `[piggy] pi: ... 1.10.0` 与 `tab_create ok`，终端出现 `[piggy][webview][ERROR]` 即界面异常的第一现场。
- **人工/环境限制**：agent 侧没有原生窗口截图能力（缺屏幕录制权限），真窗口观感必须由人确认；"全绿"只代表自动门禁，不代表真机观感。
