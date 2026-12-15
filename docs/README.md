# Piggy 设计文档

Piggy 是一个以 [pi](https://github.com/earendil-works/pi) 为引擎、**Tauri 2** 为壳、**pi RPC mode** 为集成协议的桌面 GUI Agent 服务。本文档集是项目的唯一设计事实来源（Single Source of Truth），覆盖架构、模块、协议对接、前端、性能、子代理、快捷键、工程结构与路线图。

## 文档地图与阅读顺序

| # | 文档 | 内容 | 适合谁 |
|---|------|------|--------|
| 00 | [overview.md](00-overview.md) | 愿景、目标/非目标、用户故事、术语、技术栈总览 | 所有人，先读 |
| 01 | [architecture.md](01-architecture.md) | 整体架构、进程模型、数据流、关键技术选型与理由 | 所有人 |
| 02 | [pi-rpc-integration.md](02-pi-rpc-integration.md) | pi RPC 协议对接：命令/事件映射、生命周期、容错、Extension UI 子协议 | 后端/协议开发 |
| 03 | [module-design.md](03-module-design.md) | Rust 侧与前端侧的模块划分、职责边界、接口约定 | 全体开发 |
| 04 | [frontend-design.md](04-frontend-design.md) | 前端架构：布局、状态管理、流式渲染分帧管线、antd 使用边界 | 前端开发 |
| 05 | [performance.md](05-performance.md) | 内存/CPU/GPU 优化专章、性能预算表、测量方法 | 全体开发 |
| 06 | [subagents.md](06-subagents.md) | 子代理双层设计：宿主侧 Fleet 编排 + pi-subagents 桥接 | 后端/前端 |
| 07 | [keybindings-and-commands.md](07-keybindings-and-commands.md) | 快捷键体系、命令面板、默认键位表、可配置方案 | 前端开发 |
| 08 | [project-structure.md](08-project-structure.md) | 仓库结构、monorepo 布局、构建链、测试与质量策略 | 全体开发 |
| 09 | [roadmap.md](09-roadmap.md) | 里程碑现状（M0–M4）、未完成项、风险登记与重评触发条件 | 所有人 |
| 10 | [vscode-assets.md](10-vscode-assets.md) | VS Code 资产复用清单、Monaco 基座落地方案、源码参考点 | 前端开发 |
| 11 | [dsh-reference.md](11-dsh-reference.md) | **已归档**：旧的 DSH 截图推断；现行规格看 12，前端设计看 04 | 无需阅读 |
| 12 | [dsh-ui-spec.md](12-dsh-ui-spec.md) | **DSH 客户端 UI 实现级规格**（源码逐条 `file:line`）：布局/令牌/对话/轨迹/侧栏/右栏 + 复用结论 | 前端开发，**UI 对齐以本篇为准** |
| 13 | [vscode-asset-inventory.md](13-vscode-asset-inventory.md) | VS Code 资产清点与许可核查（研究快照；现行落地以 10/04 为准） | 前端开发 |
| 14 | [14-ui-assessment-and-dsh-alignment.md](14-ui-assessment-and-dsh-alignment.md) | 当前 UI 对齐现状：已对齐要点、与 DSH 的有意偏离、已知差距与发布门禁 | 全体开发 |
| 15 | [handoff.md](15-handoff.md) | 一页交接：当前状态、常用命令、仍有效的硬规矩、当前缺口（`规矩 N` 编号稳定） | **接手的 agent 先读** |
| 16 | [pi-config-and-extensions.md](16-pi-config-and-extensions.md) | pi 1.10.0 的配置来源与扩展机制（auth/models/settings 真实 schema、扩展来源与停用/冲突/安全模型） | 后端 |
| 17 | [pi-permissions-and-packaging.md](17-pi-permissions-and-packaging.md) | 权限档位（运行期切换）、守卫扩展、随包插件、full/lite 打包 | 后端 |
| 18 | [18-pi-subagents-pnpm-realpath.md](18-pi-subagents-pnpm-realpath.md) | **已归档**：pi-subagents × pnpm 软链问题（上游 0.71.0 已修；当前 0.90.0 无需补丁） | 环境排查 |
| 19 | [19-builtin-browser.md](19-builtin-browser.md) | **内置浏览器方案（未实现，方案待拍板）**：CDP over pipe 驱动独立 Chrome + 一会话一标签 + 右栏控制台；含实测数字、能力矩阵、安全边界、门禁与分期 | 后端 + 前端，动手前先读 |
| 20 | [20-pi-durable-evaluation.md](20-pi-durable-evaluation.md) | **pi-durable 评估（决策：不采用）**：它是另一套 agent harness，不是 pi 的持久化插件；保留观察与重评触发条件 | 架构/产品决策，排期前先读 |
| 21 | [21-dsh-baseline-evaluation.md](21-dsh-baseline-evaluation.md) | **dsh 基座评估（决策：不换基座）**：可观测性/性能/执行能力三维实测与源码核对；抄设计 + 设触发条件 | 架构/产品决策，排期前先读 |

推荐阅读路径：

- **快速理解项目**：00 → 01 → 09
- **开始写 Rust 侧代码**：01 → 02 → 03 → 08
- **开始写前端代码**：01 → 04 → **12** → 13 → 07 → 05
- **做子代理功能**：01 → 06 → 02（环境排查看 18）
- **评审性能**：05 → 04 §4 → 02 §5
- **排查 UI 问题**：先跑 `pnpm --filter @piggy/desktop ui:debug`，再读 14
- **评估换/加基座**：00（边界）→ 20（durable）→ 21（dsh），先看触发条件再谈排期

## 闭环承诺

本文档集自成闭环，规则如下：

1. **文档只写当前状态**：当前生效的设计、契约、门禁、已知缺口。历史变更、已解决事故的排查过程以 `git log` 与提交信息为准，不写进文档（不保留「此前/后来改成」「2026-xx 用户报」的流水账；必要的"为什么"压成一句）。
2. **任何进入代码的决策必须能溯源到某篇文档**；无法溯源时，先补文档（或 ADR）再写代码。
3. **每个模块**（03）都能在架构图（01）中找到位置；**每条 UI 操作**都能在协议映射表（02）中找到对应的 RPC 命令；**每个性能预算**（05）都对应 04/02 中的具体机制。
4. 协议对接以**当前锚点版本**的 pi 官方文档为准（1.10.0 的 `docs/rpc.md` / `docs/sdk.md` / `docs/session-format.md`）；契约结论见 02 §9。
5. 文档随代码演进：行为变更 PR 必须附带对应文档修改；docs 评审是代码评审的一部分。易变数字（测试数、行数、性能实测）以门禁输出为准，或标明实测版本/日期；不要写进正文当常量。
6. **稳定编号**：代码与其他文档引用 `docs/15 规矩 N`；修改 15 时保留这些编号（可改措辞、合并旧条目，但不要让编号指向无关规矩）。

## 顶层技术栈（详见 01 选型论证）

| 层 | 选择 |
|----|------|
| 桌面壳 | Tauri 2（Rust 核心） |
| 引擎集成 | pi RPC mode（每会话一个 `pi --mode rpc` 子进程，JSONL over stdio） |
| 前端构建 | Vite + React 19 + React Compiler（babel-plugin-react-compiler） |
| UI 组件 | antd 6（≥6.6；应用壳/设置/表单，VS Code 主题覆写）+ 自研轻量渲染器（会话转录流） |
| 编辑器/终端 | Monaco Editor（编辑基座，懒加载）+ xterm.js（终端）+ dockview（编辑区布局）（见 10） |
| 状态管理 | zustand（细粒度订阅 + 瞬态更新双通道） |
| 子代理 | 宿主侧 Fleet 编排 + piggy-bridge 扩展桥接 pi-subagents |

## 约定

- 文档语言：中文，技术名词保留英文。
- 交叉引用格式：`NN §x.y` 指向第 NN 篇文档的章节；改章节号前先 `grep` 全仓引用。
- 标注 `（已归档）` 的文档只作历史索引，不描述当前实现；不要往里面补新内容。
- 标记 `【契约验证】`：该行为来自 pi 文档/源码推断，结论归入 02 §9 的契约测试。
- 图表：Mermaid（GitHub 原生渲染）。
