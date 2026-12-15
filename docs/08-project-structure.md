# 08 · 工程结构、构建链与质量策略

> 上游：[03-module-design.md](03-module-design.md) · 下游：[09-roadmap.md](09-roadmap.md)

## 1. 仓库布局（pnpm monorepo + Tauri）

```
piggy/
├─ docs/                          # 设计 SSOT（00–21 + README）
├─ apps/desktop/                  # Tauri 2 应用
│  ├─ src/                        # React 19 前端
│  │  ├─ features/{chat,workspace,settings,preview,palette,dialogs,common}/
│  │  ├─ stores/                  # zustand：tabs/messages/trajectory/fleet/todo/stats/ui/queue/…
│  │  ├─ lib/ styles/ test/ types/ assets/  App.tsx  main.tsx  styles.css
│  ├─ src-tauri/                  # Rust 主进程（package `piggy-desktop`，lib `piggy_lib`）
│  │  ├─ src/{lib,main,commands,events,fleet,fs_guard,legal,pty,ui_confirm,process_ext}.rs
│  │  ├─ src/pi/                  # discovery process codec client protocol coalesce permission plugins resources
│  │  ├─ src/sessions/            # registry list transcript reqlog stats_cache title
│  │  ├─ src/config/              # paths pi_files app shell_env
│  │  ├─ src/provider/            # catalog discover edit overview（含 catalog_generated.rs）
│  │  ├─ src/plugin/              # inventory cli capabilities（含 builtins_generated.rs）
│  │  ├─ src/open_in_app/         # 自建窄命令「打开方式」
│  │  ├─ resources/               # piggy-guard.js、piggy-bridge.js（生成物）、pi-plugins/、pi/（full SKU，gitignored）
│  │  ├─ tests/                   # contract ipc_contract fixtures_parse path_separators menu_smoke
│  │  ├─ capabilities/default.json、tauri.conf.json、tauri.full.conf.json、Cargo.toml、rustfmt.toml
│  ├─ scripts/                    # ui:*、perf-run、pi:cost、fetch-pi-standalone、vendor-plugin、check-pi-pin、bundle:check、资源生成器
│  ├─ vite.config.ts  package.json  index.html
├─ packages/
│  ├─ pi-protocol/                # TS 类型 + zod schema + fixtures（与 Rust 对拍）
│  └─ piggy-bridge/               # pi 扩展：桥接 pi-subagents（06 §4），产物为 resources/piggy-bridge.js
├─ .github/workflows/             # ci.yml（frontend / rust / perf-lite / contract）· perf-nightly.yml
├─ pnpm-workspace.yaml  package.json（workspace 脚本）  tsconfig.base.json
├─ LICENSE  THIRD_PARTY_NOTICES.md  README.md  AGENTS.md
```

- **为什么 monorepo**：piggy-bridge 与主应用共享私有协议语义（`PIGGY:1:` 载荷、命令集），同仓演进、原子 PR；pi-protocol 与 Rust 类型对拍依赖同一 fixture 集。
- **许可事实源**：`LICENSE`（GPLv3 原文，哈希锁定）、每个 workspace `package.json` / `Cargo.toml` 的 `GPL-3.0-or-later`、README「授权」一节；`src/test/license.test.ts` 锁三处一致。第三方署名见 `THIRD_PARTY_NOTICES.md`；full SKU 随包分发 pi 的 MIT 声明副本 `resources/pi-LICENSE.txt` 登记在两个 SKU 的 `bundle.resources` 中。

## 2. 构建链

| 环节 | 工具 | 要点 |
|---|---|---|
| 运行环境 | Node 24（开发 + CI）、pnpm 11.24.0、Rust stable | Node 26 下 jsdom 的 `localStorage` 未定义会成批失败（15 §4.3b），不要用 26 跑测试 |
| 前端 | Vite 7（`@vitejs/plugin-react` + `babel-plugin-react-compiler`） | `pnpm build` = `tsc --noEmit && vite build`；`build.target = esnext` + terser（避免 esbuild 临时文件在 Windows 被 Defender 占用导致构建失败）；TS 5.9 |
| 类型 | `tsc --noEmit` | 覆盖 apps/desktop、pi-protocol、piggy-bridge；包间引用走 workspace/`exports` |
| Rust | cargo（单 crate） | `cargo clippy --all-targets -- -D warnings`、`cargo fmt --check`；rustfmt `max_width = 120`；仓库未声明 MSRV |
| 桌面打包 | `tauri build`（`targets: all`）+ `tauri-plugin-updater` | 默认 lite（不捆绑 pi）；full 用 `tauri.full.conf.json`；签名与更新源尚未配置（09 §7） |
| 格式化 | **只有 rustfmt**（+ eslint 作为 JS/TS 唯一格式邻近门禁） | 本仓没有 prettier、没有配置文件 |
| Lint | eslint（`--max-warnings 0`，自定义规则 §4）+ clippy | 根 `pnpm lint` 走 `pnpm -r --if-present lint`，`apps/desktop` 的 `lint` 扫 `src scripts` |

## 3. 依赖纪律

- **前端运行时依赖**（`apps/desktop/package.json`）：`react`/`react-dom` 19、`antd` 6 + `@ant-design/icons` 6、`zustand` 5、`immer`、`@tanstack/react-virtual`、`@tauri-apps/api`、`dockview`/`dockview-react`、`react-resizable-panels`、`marked`（Markdown 解析器）、`shiki`、`monaco-editor`、`@vscode/codicons`、`@xterm/xterm` + `addon-fit`、`@piggy/pi-protocol`（zod 在协议包内）。没有 `@monaco-editor/react`（预览直接持有 `monaco-editor`），没有 unified/remark 系，也没有前端 `@tauri-apps/plugin-*` 包。新增依赖 = PR 说明 + 体积/性能影响评估。
- **前端红线**：antd 严格按 04 §6 使用（VS Code 形态覆写、mask blur 关闭、不用 Splitter）；Monaco 禁全语言打包（lint 强制，10 §2.2）；CodeMirror 不在白名单。
- **Rust 依赖**：tauri（`tray-icon`）+ tauri-plugin-{dialog,global-shortcut,updater}、tokio、serde/serde_json、notify、portable-pty、reqwest + rustls、trash、uuid、thiserror。不引重型框架，无 sysinfo / 遥测 SDK。
- **reqwest + rustls**：features 与 updater 保持一致（`default-features = false, features = ["json","stream"]` + `rustls/ring`），否则会把 aws-lc-rs 供应商拽进镜像；reqwest 走 rustls 的 no-provider 变体，建 Client 前必须 `install_default()`（03 §2.12）。
- **零遥测 / 零分析 SDK**（00 隐私立场）；崩溃转储只落 `~/.piggy/logs/panic-*.log`。pnpm `allowBuilds` 只放行 esbuild，拒绝 `@google/genai`、`protobufjs` 的安装脚本。
- **第三方资产**：新增资产必须登记 `THIRD_PARTY_NOTICES.md`；codicons 许可为 CC-BY-4.0；收录插件在 `vendor.json` 里锁 sha256（17 §2.2b/2.2c）。

## 4. 代码规范与质量门（PR 阻断项）

1. `pnpm typecheck`、`pnpm lint`、`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings` 通过；CI 的 `frontend` 作业另跑 `vendor-plugin --check`、`check-pi-pin`、`pnpm test`、`pnpm --filter @piggy/desktop build`；`rust` 作业跑 fmt、clippy、`cargo test --lib --tests`；另有 `contract`、`perf-lite` 作业（§5、05 §6.3）。
2. **eslint 自定义规则**（`apps/desktop/eslint.config.js`）：
   - `src/features/chat/**` 按目录禁 `antd` / `@ant-design/*`（04 §2）；
   - `pi:frame` 处理路径（`lib/tabEvents.ts`、`lib/ipc.ts`、`stores/messages.ts`、`lib/coalesce.ts`）禁 React 导入与 `useState`/`useReducer`/`setState`（04 §4.1）；
   - 禁 `setInterval`（裸调用与 `window.` 两条都禁，05 §3.1）与 `dangerouslySetInnerHTML`（例外：`features/chat/CodeBlock.tsx` 的 Shiki 输出，04 §5.2/§9）；
   - 禁 Monaco 全语言打包：只允许 `features/common/monaco-langs.ts` 里逐语言字面量 import；
   - `react-hooks/rules-of-hooks`（error）、`exhaustive-deps`（warn）；刻意留的口子必须带理由注释。
3. 协议类型改动必须同步 `packages/pi-protocol` 与 Rust `protocol.rs`（fixtures 对拍强制，§5）。
4. 行为变更必须附 docs/ 修改（AGENTS 第 14 条：文档只写当前状态）；新增 IPC 命令按 AGENTS 第 4 条补齐四处并过静态检查。
5. 性能红线（04 §9）勾选确认。

## 5. 测试策略

| 层 | 范围 | 入口 |
|---|---|---|
| Rust 单元 + 集成 | codec、coalesce、config 原子写、registry 生命周期、fleet、pty、open_in_app、plugin、provider 等 | `pnpm test:rust`（= `cargo test --lib --tests`） |
| 协议对拍 | Rust 序列化 ↔ TS zod 对同一 fixture 集双向解析 | `tests/fixtures_parse.rs` + `packages/pi-protocol` 单测 |
| IPC 形状契约 | 返回 JSON 形状逐个锁死 | `tests/ipc_contract.rs`（21 条） |
| 真 pi 契约 | C1–C10、C12–C15 + 2 条 e2e = 16 条，对真实 pi；C11 未实现、C16 随预热池删除 | `pnpm test:contract`（需 PATH 上有 pi + 已配置 provider，消耗少量 token） |
| 静态纪律 | `join` 字面量不许带路径分隔符 | `tests/path_separators.rs` |
| 系统菜单 | 真实菜单结构（harness=false，主线程） | `tests/menu_smoke.rs` |
| 前端单测 / 组件 | store、视图模型、键位、虚拟化、Composer、Markdown 安全等（mock IPC） | `pnpm test`（vitest，82 文件 / 826） |
| 桥接扩展 | 桥接命令/数据面 + 产物新鲜度 | `pnpm --filter piggy-bridge test`（46） |
| 真布局 / 交互门禁 | 真浏览器检查（分页几何、数字口径、压缩细节、实时行、Monaco 池、右栏折叠等）与问题场景回归 | `ui:startup`、`ui:issues`、`ui:debug --strict`（需 `pnpm dev` + Chrome；**不在 CI**） |
| 真机探针 | `#[ignore]` 9 条（`real_home` / `real_network` / 真实会话）及插件/护栏/产物探针 | `cd apps/desktop/src-tauri && cargo test -- --ignored`、`pi-plugin-probe`、`guard-combo-probe`、`bundle:check` |
| 性能 | S1–S6（05 §6.2）；PR 跑 S1/S3 缩短版 | `perf:lite` / `perf`（CI 的 `perf-lite` 与 `perf-nightly` 作业） |
| E2E | 关键旅程（00 §4） | **未落地**：tauri-driver/WebdriverIO 未接入；当前由 Playwright + mock 门禁与真 pi 契约测试共同覆盖 |

测试数据：录制脱敏的 pi 会话 JSONL 作为 fixture（多分支、压缩、工具调用、图片块等形态）。

**当前基线（2026-12-15，macOS，Node 24）**：`pnpm test` 902 passed（前端 826 + bridge 46 + pi-protocol 30）；`pnpm test:rust` 460 passed / 9 ignored（lib 434 + fixtures 3 + ipc_contract 21 + path_separators 2）；`pnpm test:contract` 16 passed（pi 1.10.0）。计数随迭代变化，以命令输出为准。

## 6. Tauri 权限与能力清单（最小化）

- `capabilities/default.json` 当前只有 `core:default` + `core:window:allow-set-title`：窗口/事件基础 + 改标题。
- 特权操作全部走自建窄命令，由 Rust 校验参数，不依赖前端插件 ACL：`pick_directory`（原生目录选择）、`open_in_app_{list,icon,open}` 与 `open_path_{available,applications,open}`（只启动宿主解析过的白名单应用、只打开已存在的绝对路径；无 URL、无任意命令、无前端可控 argv；03 §2.11）、`fs_list_dir`（root 由 Rust 从 registry 取 + fs_guard 子树校验）、`fs_image_data`（工作区/原生确认/敏感目录闸门 + PNG/JPEG/GIF/WebP 魔数校验，SVG 不返回）、`open_external_url`（仅 http/https/mailto）。dialog、global-shortcut、updater 插件在 Rust 侧注册；不启用自由 shell，也不启用 fs/opener/clipboard 等前端插件。
- CSP（`tauri.conf.json`）：`default-src 'self'`；`img-src 'self' data: blob:`；`connect-src 'self' ipc: http://ipc.localhost`——WebView 不需要外网（LLM 请求在 pi 进程）；`script-src` 含 `'wasm-unsafe-eval'`（Shiki oniguruma wasm）。
- `assetProtocol` 已移除：`tauri.conf.json` 无该配置、Cargo 无 `protocol-asset` feature；聊天与预览图片改走 `fs_image_data`，不开放 `$HOME/**` 的 asset scope。

## 7. 发布与版本

### 7.1 独立发布（full SKU）

目标：最终用户**零前置安装**（无需 Node/npm/pi）。默认构建仍是 lite（不捆绑）；full SKU 走 `tauri.full.conf.json`。

- **捆绑物**：pi 官方 standalone 二进制（自包含运行时，MIT，保留归属声明）。`scripts/fetch-pi-standalone.mjs` 按 target triple 从 pi GitHub Releases 下载，**默认版本 1.10.0**（与 `check-pi-pin` 六锚点一致）；优先校验 `PI_SHA256`，否则读取 release `SHA256SUMS`；两者都拿不到时只告警跳过（发布构建不要依赖这条退路）；`PI_SKIP_SHA256=1` 仅供本地调试；支持 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（17 §2.6a）。解包到 `src-tauri/resources/pi/`，full 配置以 `resources/pi/**/*` 随包分发。
- **发现顺序**：`PI_BIN` 最高优先；否则按 `pi_source` 选 `system`（默认 PATH → 常见位置 → 捆绑兜底）/ `bundled` / `custom`（02 §2.1、17 §2.1）；启动时 `pi --version` 只显示、不阻断。
- **双 SKU**：`lite`（默认 conf，不捆绑）/ `full`（`tauri.full.conf.json`），同一构建管线，`bundle.resources` 条件化。
- **插件资源**：两个 SKU 都用**目录条目** `resources/pi-plugins`（不要用通配符：Tauri 2.11.5 的 full bundler 会漏子目录；17 §2.2b）。打包后跑 `pnpm --filter @piggy/desktop bundle:check`：逐文件 sha256 核对当前 31 个插件文件，并检查每个 `piggy-plugin.json` 的入口存在。
- **认证不捆绑**：pi 仍读 `~/.pi/agent/`；登录引导未做（09 §6）。
- **未落地**：发布工作流（无 `release.yml`）、签名/公证、更新源与 pubkey、用捆绑产物跑契约测试（CI contract 作业目前用 npm 安装的 pi）；见 09 §7。

### 7.2 版本

- 语义版本：0.x 阶段 minor = 功能、patch = 修复；
- **pi 契约锚定**：当前 **1.10.0**（2026-12-15 在 pi 1.10.0 上真 pi 契约 16/16：C1–C10、C12–C15 + 2 条 e2e；C11 未实现、C16 已删）。六处锚点由 `check-pi-pin.mjs` 对账：full SKU 下载版本、CI contract 安装版本、provider 目录快照、插件内置表快照、piggy-bridge devDependency、`THIRD_PARTY_NOTICES.md`。升级 pi 时重生成两份快照、重跑 bridge typecheck、真 pi 契约与探针（AGENTS 第 12 条），并重取 `resources/pi-LICENSE.txt` 的版权人（`THIRD_PARTY_NOTICES.md`、`legal.rs`、`license.test.ts`、`mockBackend` 同步）；
- **更新通道**：`tauri-plugin-updater` 已注册，但 `tauri.conf.json` 的 endpoint 仍是占位域名 `updates.piggy.invalid`、pubkey 为空；stable/beta 未配置；
- **piggy-bridge**：随主应用节奏发布，允许独立小版本；只依赖文档化的扩展 API 与 pi-subagents RPC v1 能力协商（06 §4.3）。

## 8. 本地开发体验

- `pnpm dev`：只起 Vite dev server（`:5195`，mock IPC，无需 pi）；`pnpm tauri dev`：真实桌面应用（会自己拉起 Vite）。
- 浏览器门禁需另开 `pnpm dev` + 系统 Chrome：`pnpm --filter @piggy/desktop ui:startup`、`ui:issues`、`ui:debug -- --strict`、`ui:shot`（截图）。
- 性能：`pnpm --filter @piggy/desktop perf:lite` / `perf`（脚本自己拉起 dev server；Chromium 需 `pnpm --filter @piggy/desktop exec playwright install chromium`）。
- 契约：`pnpm test:contract`（pi 在 PATH 上 + provider 已配）；诊断：`pnpm --filter @piggy/desktop pi:cost [会话文件]`、`pi:guard-combo`；改动 `packages/piggy-bridge` 后跑 `pnpm build:bridge`。
- 生成物禁止手改（AGENTS 第 3 条）：`resources/piggy-bridge.js`、`*_generated.rs`、`codicon-names.ts`、`seti-icons.ts`、`vscode-theme-tokens.ts`。
