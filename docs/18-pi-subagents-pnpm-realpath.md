# 18 · 归档：pi-subagents async runner 与 pnpm 软链布局（已结案）

> **状态：已结案。** 上游报告 [#2409](https://github.com/nicobailon/pi-subagents/pull/2409)、修复 [#2413](https://github.com/nicobailon/pi-subagents/pull/2413)（`fix: resolve host peer aliases through symlinks`），修复随 pi-subagents **0.71.0** 发布；本机现为 **0.90.0**（pi 1.10.0），**不需要任何本地补丁**。
> 现行桥接设计与职责见 [06-subagents.md](06-subagents.md) §4；本文只留结论与复验入口。

## 1. 问题

pnpm 全局安装的 pi 在 `node_modules` 里是软链布局；pi-subagents 旧版把宿主 peer 包的**软链路径**写进 `JITI_ALIAS`，async runner 从该路径解析自己的依赖时找不到 `marked` / `pi-telemetry` 等兄弟包，子代理在 1–3 秒内被标成 `failed`（`runner.stderr.log` 报 `ERR_MODULE_NOT_FOUND`）。纯 pi 也能复现，与 Piggy / piggy-bridge 无关。

## 2. 现行结论

- 官方修复把别名目标改取 `realpathSync`，保留真实包目录的依赖作用域；npm/hoisted 布局下等同原行为。升级 pi-subagents 到 ≥0.71.0 即可，**不要**再手工改 `runner-aliases.js`、补软链或重装 pi。
- 长复现、A/B 实验与旧临时补丁不再留在文档里，需要时查 git 历史；上游 issue 正文已无需提交。

## 3. 判定与回退排查

判断已装版本是否带修复：`grep -n "realpathSync(target)" ~/.pi/agent/npm/node_modules/pi-subagents/src/runs/background/runner-aliases.js`。
async runner 再次「启动即失败」时，先看 `<os tmp>/pi-subagents-*/async-subagent-runs/<runId>/runner.stderr.log` 是否报 `ERR_MODULE_NOT_FOUND`，再用上面的 grep 确认修复是否还在。

## 4. 复验

- 真机契约 C12–C15 在 pi 1.10.0 + pi-subagents 0.90.0 上全绿（`pnpm test:contract` 16/16）：C12 桥接加载与 `/piggy:status` 数据面、C13 无 pi-subagents 时明确降级、C14 A 层两 lane DAG 真实跑通、C15 建 tab 不持 registry 锁握手。
- 带真实模型的 B 层往返（`/piggy:spawn` → `complete`、`/piggy:steer` → `delivered`）按 [09-roadmap.md](09-roadmap.md) §5.2 的验收记录复跑；`/piggy:cost` 由 piggy-bridge 单测覆盖（无能力位时按 fail-closed 报 `ok:false`）。
