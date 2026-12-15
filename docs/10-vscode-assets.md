# 10 · VS Code 资产复用与编辑器基座（Monaco）

> 上游：[04-frontend-design.md](04-frontend-design.md)、[05-performance.md](05-performance.md) · 关联：[08-project-structure.md](08-project-structure.md) §3

VS Code 是同类产品里被验证最充分的"代码工作台"设计。本文记录 Piggy 当前的资产取舍与 Monaco 接入形态；依赖版本以 `apps/desktop/package.json` 为准。

| 资产 | 决策 | 当前形态 |
|---|---|---|
| **Monaco Editor** | ✅ 编辑基座 | 文件预览（只读）与高级设置 JSON 编辑器；Diff 未用 Monaco（§2.1） |
| **xterm.js** | ✅ 内嵌终端 | `@xterm/xterm` + `@xterm/addon-fit`；底部面板 PTY |
| **@vscode/codicons** | ✅ 图标 | `Icon` 组件使用 codicon 字体；合法图标名由 `icons:gen` 生成 |
| **Seti 文件图标** | ✅ 字体 + 映射 | `src/assets/seti.woff` + `seti-icons.ts`（`icons:seti` 生成） |
| **VS Code 主题 tokenColors** | ✅ 部分采纳 | Dark/Light Modern 的 tokenColors → Monaco 语法规则；外壳色与 Shiki 主题另有来源（§2.4） |
| **dockview** | ✅ 编辑区 | tab 组、拖拽、布局持久化；Fleet lane 提升后也挂在 dockview |
| **react-resizable-panels** | ✅ 外框 | 左右栏 / 底部面板的伸缩外框 |
| **布局形态 / 键位 DSL** | ◐ 概念复用 | 布局见 04 §1；键位采用平台主键归一与组合键字符串，当前无 `when`、无序列键（07 §1） |
| **@vscode/webview-ui-toolkit** | ❌ 弃用 | 已被官方标记为 deprecated，不引入 |
| **Theia / OpenSumi / fork VS Code / CodeMirror** | ❌ 否决 / 不采用 | 整栈 IDE 框架与 Tauri+React 壳冲突；编辑场景统一收敛到 Monaco，避免双编辑器栈 |

## 1. 复用三原则

1. **组件级复用**只认可独立升级、许可清晰可署名的库（monaco / xterm / dockview 为 MIT，dockview 经 `dockview-react` 接入；codicons 字体为 CC-BY-4.0、CSS 为 MIT；Seti 为 MIT，署名见 `THIRD_PARTY_NOTICES.md`）；
2. **概念级复用**优先于代码级：布局心智、when-clause 键位、preview tab 是长期打磨的交互资产，抄概念比抄代码便宜且无升级负担；
3. **进入 `apps/desktop` 运行时依赖的资产必须过 05 预算**（08 §3 白名单制）——Monaco 靠"懒加载 + 实例纪律"过线（§2.3）。

## 2. Monaco 落地方案

### 2.1 场景映射（Monaco 管什么、不管什么）

| 场景 | 用 Monaco？ | 当前做法 |
|---|---|---|
| 高级设置 JSON 编辑（models.json / settings.json） | ✅ | `MonacoHost` + `language="json"`，原样读写；保存前 `JSON.parse`；**未接 JSON Schema 补全/校验** |
| 文件预览 tab（04 §1.3） | ✅ | 只读实例 + 按需语言；`>5MB` 由 Rust 拒绝；二进制文件显示占位、不创建实例 |
| Diff 预览 / 改动标签 | ❌ | 自研 `FileDiff`（统一/并排、截断提示、无语法高亮），不实例化 Monaco |
| Extension UI `editor` 弹窗（02 §8） | ❌ | antd `Input.TextArea` |
| **Composer（消息输入）** | ❌ | 受控 textarea + 自动增高 + IME 保护；聊天框不是代码编辑器，也不应为每个 tab 常驻实例 |
| **聊天内嵌 diff 卡片 / 工具结果** | ❌ | 轻量行级渲染，不为每张卡片实例化 Monaco |
| 聊天代码块高亮 | ❌ | Shiki 按需加载（§4） |

边界一句话：**"打开文件 / 编辑配置 JSON"= Monaco；"聊天与 diff"= 自研轻渲染或 Shiki。**

### 2.2 打包与加载

1. **ESM 按需 + 语言逐门懒加载**：入口是 `monaco-editor/editor/editor.api`（**一门语言都不带**）。语言表在 `features/common/monaco-langs.ts`，每门写成 `import('monaco-editor/languages/definitions/<dir>/register')` 的**字符串字面量**，Vite 才能切独立 chunk。当前 **55 门**；未收录的扩展名落到 `plaintext`。`EXT_LANG` 中少数近似（如 `toml`→`ini`）在 `preview-lang.test.ts` 里有理由与断言；该测试还核每个 id 在 node_modules 里的定义目录与注册结果。
2. **禁止全语言注册**：`basic-languages/monaco.contribution`、`languages/register.all` 由 ESLint 规则（`apps/desktop/eslint.config.js`）和 `preview-lang.test.ts` 的源码门双重拦截；`pnpm lint` 是生效的门禁。
3. **编辑器贡献必须显式加载**：`editor.api` 不带 59 个编辑器贡献（find / folding / bracketMatching / contextmenu / hover / suggest / comment / multicursor…），不加载时预览没有查找框、折叠与右键菜单。`monaco-setup.ts` 引入 `monaco-editor/internal/common/workers.js`（与 `editor.main` 的贡献逐条相同），并补注册该清单里 5 个无人注册单例所需的服务模块（`actionWidget`、`treeViewsDndService`、`codeLensCache`、`inlayHintsController`、`suggestMemory`）；不补时创建 JSON 编辑器会因 `UNKNOWN service` 抛错（开发模式）或静默缺功能（生产模式）。不走 `editor.main`，避免把全部 90 多门语言带进来。
4. **Workers 与 React 封装**：只用 editor / json 两个 worker，经 Vite `?worker` 打成独立 chunk，`MonacoEnvironment.getWorker` 手动映射；CSP 已含 `worker-src 'self' blob:`（`tauri.conf.json`）。`MonacoHost` 直接持有 `monaco-editor` 实例，不依赖 `@monaco-editor/react`。
5. **懒加载**：Monaco 全家（core + 贡献 + workers + 语言）是独立异步 chunk，首次打开预览或高级设置才加载；空载会话零成本（05 §5.5）。
6. **创建顺序**：语言定义必须在 `editor.create({ language })` **之前** await 完。未注册的 language id 会被 `LanguageService` 静默降级成 `plaintext`（无报错，界面只表现为"语言条写着 `go`、正文不上色"）。调用点见 `monaco-setup.ensureLanguage` + `MonacoHost`；加载失败时 `ensureLanguage` 留 `console.warn` 并由调用方退回纯文本。

### 2.3 实例纪律（过预算的关键）

- **可见才创建 + LRU 回收**：所有挂载点经 `MonacoHost`（`features/common/MonacoHost.tsx`）与 `monaco-pool.ts`。不可见 = 不创建编辑器；保留水位 `MAX_LIVE_EDITORS = 6`，超出时回收最久没显示过的隐藏实例；没有"实例已满，请关闭标签"的拒绝路径——全部可见时允许临时超水位。
- **外部值必须同步进活着的编辑器**：初值只在 `create()` 那一刻取一次，而值常是 IPC 异步返回的；第二次打开时 chunk 已在内存，编辑器先建好、值后到，必须由同步 effect `setValue` 补写。`MonacoHost` 用 `valueRef` 区分程序化写入与用户输入，避免载入被当成编辑而误亮"保存"。
- **dispose 纪律**：卸载或被池子回收时依次 dispose 监听、编辑器、模型并释放池位；隐藏本身不销毁（留给 LRU 决定）。
- **预算线**（05 §2/§5.5）：Monaco 异步 chunk ≤ 2MB gzip（core + 59 个贡献 + 两个 worker + 按需语言）；当前构建产物 ≈1.1MB gzip（语言包按需另计）。加载后 RSS 增量 ≤ 60MB；未加载时为 0。
- **只读预设**：文件预览统一 `readOnly`、`minimap: false`、`wordWrap: 'on'`、`scrollBeyondLastLine: false`、`automaticLayout: true`；`visible` 由 dockview 面板透传。

### 2.4 主题：当前多源管线

- **外壳与组件**：`src/styles/tokens.css` 的 `--pg-*` 变量（数值取自 DSH 令牌）随 `data-theme` 切换；antd 用 `darkAlgorithm` / `defaultAlgorithm` 同步深浅色；`uiStore.theme` 存在 localStorage（`pg.theme`）。
- **Monaco**：`monaco-setup.ts` 注册 `piggy-dark` / `piggy-light`；编辑器外壳颜色（background/foreground/行号/选区/widget 等）是 `tokens.css` 的**手工镜像**，语法着色来自 `features/common/vscode-theme-tokens.ts`（由 `scripts/sync-vscode-themes.mjs` 从 VS Code `dark_modern.json` / `light_modern.json` 的 `tokenColors` 生成，`inherit: true` 保留未命中 scope 的兜底）。
- **Shiki**：代码块使用 `github-dark` / `github-light` 双主题输出，配色走 CSS 变量，切换主题不重新解析。
- **xterm / dockview**：xterm 的 `theme` 只吃字面色值，`TerminalPane.readTheme()` 手工镜像配色，切换主题只改 `options.theme`、不重建 PTY；dockview 按 `useUi.theme` 切换 `pg-dv-theme-dark/light` 类。
- 当前**不存在**"一份主题 JSON 喂全部消费方"的管线：外壳色、Monaco 语法规则、Shiki 主题各有来源，改动 `tokens.css` 时必须同步 `monaco-setup.ts`（以及 `TerminalPane.readTheme`）的镜像值。

## 3. 概念级复用明细

### 3.1 布局形态 → 04 §1 工作区设计

视图轨 / 主侧栏 / 编辑区 tab 组 / 辅助侧栏 / 底部面板 / 状态栏的分区与折叠语义映射见 04 §1.2–1.4；preview tab 与 tab 徽标的落点见 §3.4。

### 3.2 键位与命令

键位字符串使用 `cmd+alt+shift+key` 形态，`lib/keymap.ts` 做平台主键归一（非 mac 的 Ctrl → `cmd`）、覆盖读取与冲突检测。当前没有 when-clause 作用域求值与序列键：命令按 id + 当前键位全局匹配（07 §1、§3），输入域手势由控件本地处理。若未来引入 VS Code 式 `when` 或 `keybindings.json` 导入，参考 `src/vs/platform/keybinding` 与 `src/vs/platform/contextkey`。

### 3.3 高级 JSON 编辑器

高级设置页用 Monaco 编辑 `models.json` 与 `settings.json` 的原始 JSON（`features/settings/AdvancedSection.tsx`）；保存前在前端 `JSON.parse`，写盘走 `models_write` / `settings_write`。Piggy 当前没有 vendor `settings.schema.json`（pi 1.10.0 随包带 `schemas/settings.schema.json`），也没有 Monaco JSON Schema 注册或 Rust `jsonschema` 校验；字段级约束由 pi 加载时决定。写盘路径的安全处理（内联密钥脱敏/还原、API 地址与 `sessionDir` 的原生确认）见 03 §2.10 与 04 §2.2。

### 3.4 预览与改动标签

- 文件预览以 `preview:<path>` 为面板 id，标题带 `✦`；同一路径再次打开会关闭旧面板后重建，不同路径可同时存在；没有 VS Code 的"点击预览 / 双击固定 / dirty 编辑"语义。
- 改动标签以 `diff:<tabId>:<toolCallId>` 为 id，按会话与工具调用幂等；同一文件在不同轮次可并排查看两个版本（`openDiffTab`）。
- 会话 tab 的 `●`（流式中）与未读圆点来自 tabs store，是 VS Code dirty/通知心智的轻量复用。

## 4. 其余资产的工程注意事项

| 项 | 说明 |
|---|---|
| xterm.js | 底部面板打开期间终端与 bash 两个 pane 保持挂载；关闭面板才 dispose 并 `pty_close`；主题用字面值，换主题只改 `options.theme` |
| dockview | 编辑区 tab 组 / split / 拖拽；布局经 `layout_load` / `layout_save` 持久化；Fleet lane 提升复用同一面板体系 |
| codicons | `Icon` 组件输出 `codicon codicon-<name>` 字体字形；名称联合类型由 `icons:gen` 从 `@vscode/codicons` metadata 生成，不手改 |
| 文件图标 | Seti 为 WOFF 字体，整体 vendor 到 `src/assets/seti.woff`；映射与颜色由 `icons:seti` 从 VS Code `extensions/theme-seti` 生成，识别不到时回退 codicon |
| 主题资产 | 无 `themes/*.json` 目录；语法规则由 `themes:sync` 生成到 `vscode-theme-tokens.ts`，外壳令牌由 `extract-dsh-tokens.mjs` 维护 `tokens.css` |

## 5. 依赖白名单（08 §3 同步）

当前 `apps/desktop` 中的 VS Code 系与编辑器依赖（版本见 `apps/desktop/package.json`）：`monaco-editor ^0.56.0`（ESM 按需 + 两个 worker）、`@vscode/codicons 0.0.46-24`、`@xterm/xterm ^6.0.0` + `@xterm/addon-fit ^0.11.0`、`dockview ^8.3.1` + `dockview-react 8.3.1`、`react-resizable-panels ^4.13.1`、`shiki ^1.29.2`（聊天代码块，不进入 Monaco）。

未引入：`@monaco-editor/react`、`@vscode/webview-ui-toolkit`、CodeMirror 全家（core/merge/language-data/codemirror-json-schema）。

## 6. VS Code 源码参考库

**定位：只读参考库 + 同步脚本的数据源，不进入本仓库、不 vendor 大段代码。**

- 建议路径：`~/Documents/Project/vscode`（浅克隆即可）；
- 当前脚本依赖：`sync-vscode-themes.mjs` 读 `extensions/theme-defaults`；`sync-seti-icons.mjs` 读 `extensions/theme-seti`；
- 参考点：

| 想要的能力 | 参考位置 | 用途 |
|---|---|---|
| 分割面板 / 网格（sash、grid） | `src/vs/base/browser/ui/grid`、`sash` | 对照 dockview 行为；外框 sash 的语义参考 |
| when-clause 求值 / 键位解析 | `src/vs/platform/contextkey/common`、`src/vs/platform/keybinding/common` | 未来作用域键位的语义参考 |
| 主题 / 文件图标资产 | `extensions/theme-defaults`、`extensions/theme-seti` | §2.4 / §4 的生成源 |

边界重申：Monaco / xterm / dockview / codicons 一律走 **npm 依赖**（可升级、有安全补丁）；源码只回答"它当年为什么这么设计"。

## 7. 演进策略

- **Monaco 升级**：当前依赖 `^0.56.0`；升级需检查 `internal/common/workers.js` 与 5 个服务模块路径（路径变动会在编译期报错），重跑 `preview-lang.test.ts`，并在真浏览器验证查找/折叠/右键/JSON 诊断与主题。ESM 按需形态不能回退到根导入或 `esm/vs/**` 深导入。
- **VS Code 资产升级**：主题与 Seti 规则由 `themes:sync` / `icons:seti` 重新生成，生成物不手改（AGENTS 规矩 3）。若 VS Code 官方拆出独立发布的 layout/keybinding 包，可在 `EditorArea`/`layoutLifecycle` 与 `KeymapService` 边界内替换自研对应件（04 §1.8、07 §1）。
