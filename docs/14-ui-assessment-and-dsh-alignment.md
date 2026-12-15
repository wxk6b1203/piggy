# 14 · UI 对齐现状与已知差距

> 本文只记当前事实：Piggy UI 与 DSH 的对齐现状、有意偏离、未完成项与发布门禁。
> DSH 形态基准与实现级规格见 [12-dsh-ui-spec.md](12-dsh-ui-spec.md)（冲突时以 12 为准）；
> 组件规格与实现细节见 [04-frontend-design.md](04-frontend-design.md)；
> 完整缺口清单见 [15-handoff.md](15-handoff.md) §4。

## 1. 当前对齐现状

**布局与外壳**（对齐 DSH「会话即主体」拓扑）：
- 无自绘标题栏（品牌行在侧栏顶部）；无横贯底部状态栏（状态行在 Composer dock）。
- 左栏会话列表（折叠后是 56px 图标轨）、右栏 40px 常驻图标轨 + 视图、主区 dockview（会话 tab + 预览/diff tab）、底部终端/bash 面板；布局持久化到 `~/.piggy/layout.json`。
- 右栏视图：文件树、统计、通知；Fleet（子代理）视图保留但入口默认隐藏（`SHOW_FLEET_ENTRY = false`），变更不占右栏视图，走 ChangedFiles 卡片与 diff 标签页。
- 视觉：`--pg-*` 令牌取自 DSH 调色板（亮/暗两套）；图标统一 `@vscode/codicons`（编译期字面量守卫），文件类型图标走 Seti；Monaco 语法色复用 VS Code Dark/Light Modern 的 `tokenColors`，其余外壳色走 DSH 令牌。

**会话与转录**：
- 用户右对齐气泡（r22、无角色芯片）；助手整宽 + hover 操作行（复制、时间戳）；Markdown（GFM）在流式与落定两阶段都渲染；Shiki 代码卡片；工具 24px 窄行 + 展开，折叠 = 正文不挂载；运行中用 `TextShimmer`；`edit`/`write` 行内 diff 块；回合尾「已编辑 N 个文件」卡片。
- 回合过程折叠 + 四档密度（`compact` / `standard` / `detailed` / `verbose`）；跨重启阅读位置；分页（打开载入尾页，向上「加载更早」、向下「继续往下」）与贴底跟随；预览滚动条（刻度梯 + 预览框，左/右/关三态）。
- 轨迹视图：三轨时间线（输入/模型/工具）、DSH 的 7 种角色芯片（另有内部「标记」兜底 pi 的 `label`/`other`）、搜索、无角色过滤；压缩记录行内展开；todo（插件门控）；提问卡与 `/plan` 计划模式；运行中指示；重试/扩展错误/压缩摘要等特殊行。

**输入与队列**：Composer r22 卡 + `+` 菜单 + 权限胶囊 + 模型胶囊 + 上下文环 + 34px 圆形发送/停止/入队；`/` 是键入触发符（提供斜杠补全；当前没有 `@` 提及/按钮）；等待队列 dock（编辑/取回/插话）；输入框拖拽高度（36–336px，自动增高上限 8 行）。

**右栏与预览**：文件树懒加载 → 预览 tab；Monaco 只读预览与 JSON 原始编辑器（聊天内 diff 用自研 `FileDiff`，不用 Monaco DiffEditor）；二进制占位、图片灯箱、文件级「打开方式」；会话头部有终端与目录级「打开方式」。

**设置**：提供商页、插件页（五类来源盘点、装/删/升级/启停、状态依据）、通用/高级设置、keymap 改绑、命令面板、深浅主题与 zh-CN/en-US、关于与许可。

**会话头部**：标题 + 终端 + 「打开方式」+ 更多（占位）；**没有模式胶囊**——三档权限只在 Composer 选择（17 §1）。

## 2. 与 DSH 的有意偏离

行为层已按 DSH 对齐（滚动跟随时序、折叠卸载、`TextShimmer`、思考摘要、刻度梯跟随等，见 04 §2.1.1、§2.6）；下表只列产品/环境层面的差异。

| 项 | DSH | Piggy | 依据/原因 |
|---|---|---|---|
| 数字精度 | ≥100K/M 取整、<100K/M 一位小数；百分比 0/1 位 | 统一 3 位小数（`lib/tokenFormat.ts` 的 `DECIMALS = 3`）；上下文环标签仍整数 | 上下文长度与命中率要能横向比较（03 §3.0b） |
| Markdown 解析 | micromark + mdast（含 KaTeX 数学） | `marked.lexer()` + 自研 `IncrementalMarkdownParser`；不产 HTML 字符串；无 TeX 数学 | 解析快、栈小；两边都未启用脚注 |
| 输入框 | Lexical contenteditable，引用/指令做 chip 节点 | 受控 textarea + `/` 斜杠补全（无 `@` 提及） | IME、自动增高与聊天输入优先（10 §2.2） |
| 分页 | 宿主 `loadOlder`/`loadThrough` 驱动 | 客户端游标：`session_page` 取尾页，上下续页；刻度梯覆盖全会话，未载入刻度换窗 | 会话文件由 Rust 直接读，没有 DSH 宿主服务（04 §2.1.1） |
| 预览滚动条 | 仅右侧；容器 <900px 自动隐藏 | 左/右/关三态（默认右）；窄窗口不自动隐藏，由用户开关控制 | 转录带通常 530–700px，照抄会隐藏常用功能 |
| 状态行 | 简洁/详细两模式，点击开统计弹窗 | 常驻两枚详细 pill + 成本 pill（cost 来自 pi）；统计在右栏 | 04 §1.2、12 §3.9 |
| ChangedFiles | 右栏 review 面板 + HoverCard | 头部开文件标签页、行开 diff 标签页；diff 不做语法高亮；`write` 无 patch 时按调用参数合成「全部新增」并标注 | Piggy 没有右栏 review 面板（04 §2.1.3） |
| 工具 diff | 运行中先按调用参数给 intended diff | 只用 pi 返回的实际 patch；结果未到不显示 | 不猜（04 §2.1.3） |
| 任务清单 | 内置 `todo_write` 专属行 + 计划面板 | 界面挂在「已启用 todo 插件」能力探测后；状态标记用 codicon；空清单不渲染面板；头部带来源徽标；复杂度闸门默认关闭 | todo 由插件提供（03 §2.20、04 §2.1.4） |
| 压缩记录 | 轨迹详情面板（概述/原始输出） | 行内展开，并显示 pi 的保留边界/涉及文件/摘要用量/`fromHook`；pi 不记录的 `items` 数不显示 | 没有详情面板，也不编数字（03 §3.0f） |
| 权限与模式 | 权限预设胶囊在 Composer；沙箱/审批由 DSH 原生提供 | 三档权限胶囊在 Composer，执行层是 pi 运行期工具集 + `piggy-guard.js`（无沙箱/原生审批） | 17 §1 |
| 右侧栏 | dockview tab 条 | 40px 常驻图标轨 + 视图内容 | 右栏承载多视图（04 §1.2） |
| 运行中指示 | 品牌鲸尾动画 +「深度求索中」 | 「运行中」+ 自绘猪头线稿，递归 `setTimeout` | 品牌与禁 `setInterval`（04 §2.1.9） |
| 回合折叠 `detailed` 档 | 有二级分组 | 按「可见度单调递增」重排中间两档 | 没有二级分组（04 §2.1.6） |
| 图标 | DSH icon 包 | codicon | 全仓一致（13） |

## 3. 尚未实现（DSH 有、Piggy 未做或明确不做）

- 预览滚动条在窄容器的自动隐藏（`@container`）；是否做需产品决策（15 §4.2）。
- `SIDEBAR_AUTO_COLLAPSE = 1024` 与主区最小宽度未接；当前是纯百分比布局（04 §1.8）。
- 左侧常驻图标轨：已决定不做（左栏只有一个视图）；右侧 40px 轨道保留。
- 会话分支树：视图已移除；`pi_fork` / `pi_clone` / `pi_get_tree` 仅在命令层保留，无前端入口。
- 回复操作行的分支按钮与用量胶囊未移植（用量在状态行与右栏统计里看）。
- 文件级「打开方式」的 Windows 处理器枚举未实现；指定应用打开在 Windows 明确报错（15 §4.1）。
- Markdown 的 TeX/KaTeX 数学未支持；脚注无独立渲染。
- 消息 👍/👎 反馈不做（无训练回路；DSH 侧也由外部插件提供）。
- 会话头部「更多」按钮当前是占位（`disabled`）。

## 4. 已知缺口与风险

- **主题外壳色**：只复用了 VS Code 的 `tokenColors`；整套主题的外壳色还需要先做「注册表默认值层」（13 E4）。
- **codicon 双份**：构建产物里有两份 `codicon.ttf`（Piggy 一份 + Monaco 自带一份），约 150 KB 冗余。
- **自定义 pi 配置目录**：运行时可读 `PI_CODING_AGENT_DIR`，但没有设置项，spawn 也不显式注入；`pi_files.rs` 默认 `$HOME/.pi/agent`（17 §2.4、15 §4.1）。
- **UI 门禁不进 CI**：`ui:startup` / `ui:issues` / `ui:debug --strict` 需要 Chrome 与运行中的 `pnpm dev`，只在本地执行（见 §6）。
- **mock 与真机形状**：浏览器门禁跑 `mockBackend`；真机 IPC 形状由 Rust 测试、契约测试与真机探针兜底。mock 不得比真机宽松。
- **发布工程**：没有 tag → 三平台签名/上传的发布工作流（15 §4.1）；见 §7。
- 其余非 UI 缺口（插件联网安装、提供商非标准鉴权检测、标题生成、跨平台真机项等）见 15 §4.1。

## 5. 验证边界

- **WebKit 未逐像素验证**：Playwright WebKit 本机挂死；Tauri 真机只验证过启动路径。`mask-image` 渐隐、sticky、滚动条在 WebKit 的差异未核对。
- **滚动条几何只在 Chromium 量过**：刻度几何、跟随、预览框、居中都在 Playwright/Chromium 下测；Windows/Linux 未跑 UI 门禁。
- **真窗口观感需人工确认**：agent 侧没有原生窗口截图能力（缺屏幕录制权限）；自动门禁全绿不等于逐像素复核（15 §5）。
- **打包版验证范围**：CSP 下的 boot、IPC、`tab_create ok` 与懒加载路径（Monaco worker、Shiki WASM、图片）没有逐项验证记录，发布前需在打包版复核（§7 G2）。

## 6. 本地 UI 门禁

```bash
pnpm dev                                                   # 终端 A
pnpm --filter @piggy/desktop ui:startup
pnpm --filter @piggy/desktop ui:issues
pnpm --filter @piggy/desktop ui:debug -- --strict
pnpm --filter @piggy/desktop perf:lite
```

- `ui:*` 与 `perf:lite` 需要 Chrome + 运行中的 `:5195`；不进 CI，发布前手动跑（AGENTS 命令表）。
- `ui:debug --strict`：零 pageerror / console error / 布局问题；`ui:issues` 跑问题场景；`ui:startup` 量启动与紧凑几何；`perf:lite` 断言 S1/S3 预算。
- UI 改动至少同时过 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build`，再补真浏览器门禁。
- 新门禁要先在错误实现下确认会红（AGENTS 约定 2）。

## 7. 发布门禁

### 发布门禁 G1 · updater 仍指向占位域名

> 这里的 G1 是**发布门禁**编号，与 [00-overview.md](00-overview.md) 目标表的 G1（完整对话体验）无关。

`apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater`：

```json
"endpoints": ["https://updates.piggy.invalid/{{target}}/{{current_version}}"],
"pubkey": ""
```

`updates.piggy.invalid` 是 RFC 2606 保留域名，`pubkey` 为空；检查更新必然失败（失败安全，不会装未签名包）。`tauri_plugin_updater` 已在 `src-tauri/src/lib.rs` 注册，**不能只删配置块**：否则启动时会在插件初始化阶段因 `plugins.updater` 反序列化失败而退出。

发版前二选一：① 配置真实更新源与签名公钥；② 连同 Rust 侧的 `.plugin(...)` 一起摘掉。两条路都需要产品决策（更新源、签名密钥）与真实打包验证。

### 发布门禁 G2 · CSP 与打包复核

`tauri.conf.json` 当前 CSP：

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost
```

- 无 `asset:` / `http://asset.localhost`：图片经 `fs_image_data` 返回 data URL，`assetProtocol` 已删（08 §6）。
- `worker-src blob:` 给 Monaco worker；`'wasm-unsafe-eval'` 给 Shiki oniguruma；`style-src 'unsafe-inline'` 给 Monaco/antd 运行时样式。
- 发布前在打包版复核：CSP 下 boot 与懒加载路径（Monaco worker、Shiki WASM、图片）都正常；当前文档未保留逐项验证记录。
- 打包必须过 `pnpm --filter @piggy/desktop bundle:check`（full SKU 的 `pi-plugins` 完整性）与双 SKU 启动检查；发布工作流（tag → 三平台签名/上传）尚未建立。
