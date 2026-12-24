# 夜航玻璃舱 Iris · 冻结设计规格（spec-1.2）

> 状态：**已冻结**（M4 评审冻结，2026-12-20）。本目录是 sfly 前端重设计「夜航玻璃舱 Iris Night Deck」的冻结设计规格在仓库里的只读镜像，是 M5 落地（epic #1392）的设计真源；实现 PR 以这里为准。

## 这是什么

- **冻结版本**：`spec-1.0` = `refined-1.0`（设计契约 REFINED）+ `themes-1.0`（五套配色主题包）+ 默认主题 **极简白**（`zinc`）；2026-12-24 按 #1425 升为 **`spec-1.2` / `themes-1.1`**（清零对比度缺口与色盲 ΔE 白名单，变更见 `M4-spec/CHANGE-LOG.md`）。
- **范围**：5 套主题（极简白 `zinc` 默认 · 鸢尾紫 `iris` · 极光青 `aurora` · 余烬琥珀 `ember` · 石墨青柠 `lime`）；65 个变量（46 配色 + 4 效果色 + 15 FLOAT）；3 个 Figma 文件共 21 块产品画板（核心流程 9 块 + 列表与管理 12 块）与 2 块规范板；11 个页面。
- **评审结论**：`M4-spec/REVIEW.md` —— blocker 0 · major 12 · minor 25 · 待拍板 15，冻结通过。
- **落地 issue**：1 epic（#1392）+ 23 子 issue（#1393 … #1415）；编号对照、标签、阻塞关系与执行波次见 `M4-spec/ISSUES.md`。每条的正文仍是建到 GitHub 上的那份；本目录只镜像冻结件。

## 文件索引

### 顶层

| 文件 | 一句话 |
|---|---|
| `REFINED.md` | 设计契约 refined-1.0：方向 5「夜航玻璃舱」精调定稿的视觉与交互真源（字号 / 圆角 / 阴影 / 玻璃配方 / 组件 / 壳层几何 / 五条签名 / 11 页 IA）。 |
| `M4-spec/SPEC.md` | **冻结设计规格 spec-1.2**：主题与 token、玻璃配方与降级、排版 / 圆角 / 描边 / 阴影、壳层几何与导航 IA、组件、动效、可访问性、`apps/web` 实现映射、页面索引与验收门槛（共 11 章，从冻结信息到验收）。 |
| `M4-spec/REVIEW.md` | M4 评审总集：评论评审、一致性评审、可访问性评审、迁移缺口、问题清单（blocker / major / minor / 待拍板）与冻结结论。 |
| `M4-spec/pages-core.md` | 核心流程 9 块画板（01 场景编排画布 4 块 · 02 运行监控 3 块 · 03 工作台 2 块）的逐块页面规格。 |
| `M4-spec/pages-admin.md` | 列表与管理 12 块画板（04-A … 04-L）的逐块页面规格与组件契约。 |
| `M4-spec/review-core-by-pages.md` | 交叉评审：iris-pages 评 core 文件 9 块画板。 |
| `M4-spec/review-pages-by-core.md` | 交叉评审：iris-core 评 pages 文件 12 块画板。 |
| `M4-spec/ISSUES.md` | M5 落地 issue 索引：草稿 ID（E / X / T / S / P / W）→ GitHub 实际编号、标签、分支前缀、阻塞关系、执行波次。 |
| `M4-spec/CHANGE-LOG.md` | 变更记录：冻结版本与每次变更（日期 / 版本 / 变更 / 依据 / 批准人），以及 D-01 … D-15 待拍板结论的登记表。 |
| `M4-spec/audit/README.md` | 只读审计证据说明：每份 JSON 的内容、口径与复跑命令。 |
| `M4-spec/audit/*.json` | 15 份只读审计证据（变量比对、样式与离阶梯文本、壳层一致性、Modal 圆角、节点树、交叉评审复核）。 |
| `M4-spec/audit/scripts/` | 11 个只读探针与比对脚本（生成上面证据用）。 |
| `M3-palettes/themes/iris-themes.json` | 主题包真源（themes-1.1）：5 套主题 × 46 配色 + 4 效果色 + 15 FLOAT + 常量（字号 / 间距 / 壳层 / 密度 / 动效 / 断点 / 降级文字）。 |
| `M3-palettes/themes/iris-themes.css` | 主题包的 CSS 变量：`:root` 为 zinc 默认，另有 4 个 `[data-theme="…"]` 块。 |
| `M3-palettes/themes/THEMES.md` | 五套配色主题包方案说明：选色、切换、对比度与色盲 ΔE、Figma modes、落地注意。 |
| `M3-palettes/themes/audit.txt` | 主题包生成时的校验输出（数字与对比度审计）。 |

### 三份 Figma 文件

| 文件 | key | 内容 |
|---|---|---|
| refine | `vtuykx2HCBO79MPq2SK4Xr` | 3 块定稿画板：A 场景编排画布 · 定稿 `25:2` · B ⌘K 命令面板交互态 `26:2` · C 规范与组件 `27:7` |
| core | `GId40lD0IdWwc8PcZyYXxV` | 00-A 规范板 `14:2` + 01 场景编排画布（01-A … 01-D）+ 02 运行监控（02-A … 02-C）+ 03 工作台（03-A / 03-B），共 9 块产品画板 |
| pages | `kIg18MmUhIeSDG8Z7XfBLc` | 04 列表与管理 12 块（04-A … 04-L）；页眉 `2:2` |

> 注意：node id `14:2` 在 pages 文件是 04-K（项目密钥无权限态）的 wrap，在 core 文件是 00-A 规范板——引用 node id 必须带文件。

## issue 正文里的相对路径以本目录为基准

24 条 issue（#1392 … #1415）的正文写的是 `M4-spec/SPEC.md`、`M4-spec/pages-core.md`、`M4-spec/REVIEW.md`、`M3-palettes/themes/iris-themes.json`、`REFINED.md`、`REFINED §x` 这类路径，**一律以本目录（`docs/design/iris/`）为基准**解析：

| issue 正文里写的 | 对应仓库位置 |
|---|---|
| `M4-spec/SPEC.md` · `M4-spec/REVIEW.md` · `M4-spec/pages-core.md` · `M4-spec/pages-admin.md` | `docs/design/iris/M4-spec/…` |
| `M4-spec/audit/…` | `docs/design/iris/M4-spec/audit/…` |
| `M3-palettes/themes/iris-themes.json` · `iris-themes.css` · `THEMES.md` | `docs/design/iris/M3-palettes/themes/…` |
| `REFINED.md`、`REFINED §x` | `docs/design/iris/REFINED.md` 及其章节 |

本目录**不含**（未镜像）：issue 拆解草稿 `ISSUES-draft.md`（已建为 GitHub issue，编号对照见 `M4-spec/ISSUES.md`）、构建产物 `M4-spec/build/` 与 `M3-palettes/themes/build/`、PNG 截图、原型 `iris-theme-switcher.html` 及其他原型文件。需要看原型或截图时找设计侧（`M3-palettes/themes/` 的设计工作区）。

## 冻结件规则

- 本目录是**冻结件**：实现 PR（M5 的 `impl/*`、`chore/*` 分支）**不得**顺手修改这里的任何文件；发现规格缺口时提 issue 并标 `needs-decision`，不要自行发明取值。
- 变更只能走 `M4-spec/SPEC.md` 的「0.4 冻结后的变更流程」（笔误 / 文案 +patch；只增不改 +minor；改值 / 改名 / 删除须用户明确批准 +major），并在 `M4-spec/CHANGE-LOG.md` 追加一行（日期 / 版本 / 变更 / 依据 / 批准人）。
- Figma 只由设计侧 worker 修改；本目录的 Figma 相关数字是 2026-12-20 的只读快照。
- 实现落地的命名、文件位置、测试与验收以 `M4-spec/SPEC.md` 第 8–10 章为准；待拍板项（`M4-spec/REVIEW.md` 第 6 章的 D-01 … D-15）按 `M4-spec/SPEC.md`「0.4 冻结后的变更流程」的约定处理，结论记入 `M4-spec/CHANGE-LOG.md`。
