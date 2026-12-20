# 夜航玻璃舱 Iris · M5 落地 issue 索引（ISSUES.md）

> 由 `ISSUES-draft.md` 于 2026-12-20 建到 `x7yue/sfly`：1 epic + 23 子 issue = 24 条（映月建，脚本 `build/create-issues.py`，草稿 ID → 实际编号记在 `build/issues-created.json`）。草稿全文仍是正文真源；本文件只做编号对照。

> 冻结规格 `SPEC.md`（spec-1.0）· 评审总集 `REVIEW.md`（blocker 0 · major 12 · minor 25 · 待拍板 15）· 页面规格 `pages-core.md` / `pages-admin.md` · 决策记录 `CHANGE-LOG.md`。


## 编号对照

| 草稿 ID | Issue | 标题 | 标签 | 分支 → PR base | 阻塞于 | 决策 |
|---|---|---|---|---|---|---|
| E-01 | #1392 | 落地夜航玻璃舱 Iris 视觉体系：5 套主题 + 玻璃壳层 + 21 块画板 | roadmap, enhancement | —（epic） | — | — |
| X-01 | #1393 | 拍板 M4 冻结遗留的 15 项待拍板（D-01 … D-15） | roadmap, needs-decision | 无（决策记录） | — | 全部 |
| X-02 | #1394 | 设计侧补图与修正：core 规范板 07/08 两节与交叉评审 minor 项 | roadmap, later | `design/iris-followups`（不派实现 agent） | — | — |
| T-01 | #1395 | 落地 Iris 主题 token：5 套主题的 CSS 变量、`data-theme` 切换与降级规则 | enhancement, ready-for-agent | `impl/iris-theme-tokens` → `dev` | #1393 | D-06, D-07 |
| T-02 | #1396 | 迁移字体与字号阶梯到 Geist / Noto Sans SC / Geist Mono 与 10 级阶梯 | enhancement, ready-for-agent | `impl/iris-typography` → `dev` | #1395, #1393 | D-10 |
| T-03 | #1397 | 重写 `design-rules.test.ts`：按 SPEC §8.7 改 24 条旧规则、加 11 条新检查 | enhancement, ready-for-agent | `impl/iris-design-rules` → `dev` | #1395, #1396 | — |
| S-01 | #1398 | 重做 AppShell 玻璃壳层：248 侧栏（可收 68）+ 60 顶栏 + 12 留白 | enhancement, ready-for-agent, accessibility | `impl/iris-shell` → `dev` | #1395, #1396, #1393 | D-03, D-08, D-11 |
| S-02 | #1399 | 落地通用组件基础件：按钮 / 输入 / Tabs / 状态胶囊 / 表格 / 菜单 / Toast / Modal 等 | enhancement, ready-for-agent, accessibility | `impl/iris-ui-components` → `dev` | #1395, #1396, #1397, #1393 | D-04, D-07 |
| S-03 | #1400 | 落地画布专用件：节点卡 / 子流程 / 连线 / minimap 变量化 / 检查器 / 命令面板 / 日志抽屉 | enhancement, ready-for-agent | `impl/iris-canvas-components` → `dev` | #1399 | D-09 |
| S-04 | #1401 | 主题切换入口与持久化：5 套主题可选、刷新不闪 | enhancement, ready-for-agent, accessibility | `impl/iris-theme-switcher` → `dev` | #1395, #1398, #1393 | D-01, D-02 |
| P-01 | #1402 | 试点：按冻结规格重做 01 场景编排画布（01-A / 01-B / 01-C / 01-D） | enhancement, ready-for-agent, accessibility | `impl/iris-pilot-scenario-canvas` → `dev` | #1398, #1399, #1400, #1397, #1393 | D-05, D-14 |
| P-02 | #1403 | 02 运行监控：只读画布 + 日志抽屉 + 检查器（02-A / 02-B / 02-C） | enhancement, ready-for-agent, accessibility | `impl/iris-page-monitor` → `dev` | #1402, #1400, #1393 | D-13 |
| P-03 | #1404 | 03 工作台：页头 + 数据概览 + 最近场景 + 空态（03-A / 03-B） | enhancement, ready-for-agent | `impl/iris-page-dashboard` → `dev` | #1398, #1399, #1397, #1393 | D-15 |
| P-04 | #1405 | 04-A/B 场景列表：筛选 + 卡片网格 + 空态 | enhancement, ready-for-agent | `impl/iris-page-scenarios` → `dev` | #1398, #1399, #1397 | — |
| P-05 | #1406 | 04-C/D 运行记录：表格 + 筛选 + 分页 + 失败运行详情面板 | enhancement, ready-for-agent | `impl/iris-page-runs` → `dev` | #1398, #1399, #1397 | — |
| P-06 | #1407 | 04-E Agent 管理：KPI + 槽位表 + 空机位 + 接入面板 | enhancement, ready-for-agent | `impl/iris-page-agents` → `dev` | #1398, #1399, #1397 | — |
| P-07 | #1408 | 04-F 节点包管理：包表 + 详情面板（概览 / 版本 / 引用） | enhancement, ready-for-agent | `impl/iris-page-packages` → `dev` | #1398, #1399, #1397 | — |
| P-08 | #1409 | 04-G 版本历史：时间线 + 字段级 diff + 发布 / 回滚 | enhancement, ready-for-agent | `impl/iris-page-versions` → `dev` | #1398, #1399, #1397 | — |
| P-09 | #1410 | 04-H 用户管理：成员表 + 角色卡 | enhancement, needs-decision | `impl/iris-page-users` → `dev` | #1398, #1399, #1397, #1393 | D-12 |
| P-10 | #1411 | 04-I/J/K 项目密钥：密钥列表 + 吊销危险确认 + 无权限态 | enhancement, needs-decision | `impl/iris-page-project-keys` → `dev` | #1398, #1399, #1397, #1393 | D-12 |
| P-11 | #1412 | 04-L 开发文档：目录 240 + 正文 + 代码块 + OpenAPI 下载 | enhancement, ready-for-agent | `impl/iris-page-docs` → `dev` | #1398, #1399, #1397 | — |
| P-12 | #1413 | 未覆盖页面过渡：飞书机器人 / 项目设置 / 项目令牌 / 个人令牌 / 系统状态 / 登录 / 初始化 | enhancement, needs-decision, later | `impl/iris-legacy-pages-bridge` → `dev` | #1398, #1393 | D-11 |
| W-01 | #1414 | 更新 e2e 截图基线与无障碍回归：5 主题 × 降级 × 键盘 | enhancement, ready-for-agent, accessibility | `impl/iris-e2e-baseline` → `dev` | #1402 … #1412, #1401 | — |
| W-02 | #1415 | 重写 `DESIGN-SYSTEM.md` 并退役旧原型与旧 token | documentation, ready-for-agent | `chore/iris-docs-retire-legacy` → `dev` | #1414 | — |

## 执行波次（同草稿 §2.1）

- 波次 0 · 决策：#1393（D-01 … D-15；设计侧 #1394 随时）
- 波次 1 · 设计系统：#1395 → #1396、#1397（#1396 / #1397 在 #1395 之后可并行）
- 波次 2 · 壳层与组件：#1398 ∥ #1399 → #1400、#1401
- 波次 3 · 试点代表页：#1402（01 场景编排画布；排期紧可换 #1404 工作台）
- 波次 4 · 按页铺开：#1403（02 监控，依赖 #1402）+ #1405 … #1412 并行
- 波次 5 · 收尾：#1413、#1414、#1415

## 状态（建好时）

- 24 条均已建；父子：23 条挂在 #1392 下（sub-issues 23）；阻塞边按草稿「阻塞于」列用原生 blocked-by 建好。
- 标签只用现有项：roadmap · enhancement · accessibility · documentation · ready-for-agent · needs-decision · later。
- 结论（D-01 … D-15 拍板）记 `CHANGE-LOG.md`；未拍板前按 `SPEC.md` §0.4 按 REVIEW 建议落地并在 PR 标「沿用现状，待设计确认」。
