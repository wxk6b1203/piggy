# 11 · DSH 界面参考（归档）

> **归档说明**：本文原是基于截图的 DSH 界面观察与逐项裁决（素材 `docs/example_snapshot/`），
> 截图描述含推断与近似，已由基于 DSH 源码的实现级规格 [12-dsh-ui-spec.md](12-dsh-ui-spec.md) 取代。
> 现行 UI 设计与组件规格见 [04-frontend-design.md](04-frontend-design.md)；
> 对齐现状与有意偏离见 [14-ui-assessment-and-dsh-alignment.md](14-ui-assessment-and-dsh-alignment.md)。

- 本文的旧裁决**一律作废**，不得再作为现行依据；其中被源码核对推翻的结论包括：
  本轮文件改动是一行 chips（实为 `ChangedFiles` 卡片）；轨迹有 `label`/分支芯片与角色过滤器
  （实为 7 种角色芯片、无角色过滤）；状态行在底部状态栏（实为 Composer dock）；
  Composer 有 `@` 按钮（实为只有 `+`，`@` 是键入触发符）；DSH 自绘标题栏与侧栏选中强调条（均无）；
  消息操作行含反馈按钮（内置只有 copy + branch，反馈来自外部插件）。
- 原截图与《DSH 截图结构说明》留在 `docs/example_snapshot/`，仅作素材档案。
- 现行规则：DSH 的布局、令牌、组件规格与 11 条更正查 [12](12-dsh-ui-spec.md)（附录 B）；
  Piggy 的落地形态查 [04](04-frontend-design.md)。
