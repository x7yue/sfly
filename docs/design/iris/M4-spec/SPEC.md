# 夜航玻璃舱 Iris Night Deck · 冻结设计规格 SPEC.md

> **状态：已冻结（M4 评审冻结，2026-12-20）。** 本文是 M5 落地（`apps/web`）的唯一设计规格真源；页面级细节见同目录附录 `pages-core.md`（核心流程 9 块）与 `pages-admin.md`（列表与管理 12 块）。
> 配套：评审总集 `REVIEW.md`（问题清单、迁移缺口、待拍板项）· issue 拆解草案 `ISSUES-draft.md` · 本次只读审计证据 `audit/`。
> 约定：颜色一律写 **token 名**（Figma 变量名 = CSS 变量名 `--<name>`，无前缀）；数值写默认主题「极简白 · 默认」（zinc）下的值，其余 4 套见 §1 的表。**演示数据（混合压测 v12 样本）不是规格**：数字、姓名、运行号只用于画板与视觉回归样本。文中「→」表示「现状 / 落地后」。

---

## 0. 冻结信息与来源索引

### 0.1 冻结版本

| 项 | 冻结值 |
|---|---|
| 设计契约 | `REFINED.md` **refined-1.0**（2026-12-19 定稿） |
| 主题包 | `M3-palettes/themes/` **themes-1.1**（2026-12-20 生成，2026-12-24 按 #1425 调色；`iris-themes.json` / `iris-themes.css` / `iris-theme-switcher.html` / `audit.txt`） |
| 默认主题 | **极简白 Zinc Minimal**（`zinc`，方案 4） |
| 可切主题 | 鸢尾紫 `iris`（Iris Night Deck，原 refined-1.0 默认）· 极光青 `aurora` · 余烬琥珀 `ember` · 石墨青柠 `lime` |
| 变量集合 | `Iris Night Deck · Tokens`：**65 个变量 = 50 COLOR（46 配色 + 4 效果色）+ 15 FLOAT**；5 个 modes |
| 画板 | 3 个 Figma 文件共 **21 块产品画板**（核心流程 9 + 列表与管理 12）+ 规范板（refine C `27:7`、core 00-A `14:2`） |
| 代码基线 | `sfly` 仓库 `origin/dev` @ `16cf3a176`（2026-12-19；M4 基线 `3e1b9f531` 是其祖先） |
| 评审结论 | 0 blocker；冻结通过（见 `REVIEW.md` §7） |

### 0.2 来源索引（只读引用，未改动）

| 来源 | 位置 | 用途 |
|---|---|---|
| 设计契约 | `/Users/x7yue/Projects/sfly-m3-figma/iris-refine/REFINED.md`（431 行，§0–§15） | 规则、组件、动效、a11y 的唯一文字源 |
| 变量数据 | `iris-refine/tokens.json` · `M3-palettes/themes/iris-themes.json`（themes-1.1） | 46 色 × 5 套、15 float、4 效果色、constants |
| 主题 CSS | `M3-palettes/themes/iris-themes.css`（`:root` 4–99 行；`[data-theme="iris"]` 100 行、`aurora` 172 行、`ember` 244 行、`lime` 316 行） | 落地可直接引用；只含 token，不含降级规则（见 §2.4） |
| 主题说明 | `M3-palettes/themes/THEMES.md`（§1–§12） | 切换方式、对比度/ΔE 摘要、落地注意、取舍 |
| 切换原型 | `M3-palettes/themes/iris-theme-switcher.html` | 交互参考（含降级 CSS、切换控件）；**不是产品代码** |
| Figma · 精调 | 文件 `vtuykx2HCBO79MPq2SK4Xr`：`25:2` 画板 A（场景编排画布）· `26:2` 画板 B（⌘K 命令面板交互态）· `27:7` 规范板（1440×8024） | 壳层/组件/规范图形版 |
| Figma · 核心流程 | 文件 `GId40lD0IdWwc8PcZyYXxV`：页 `0:1` 00 规范（`14:2`）· `1:64` 01 场景编排画布 · `1:65` 02 运行监控 · `1:66` 03 工作台 | 9 块产品画板 → `pages-core.md` |
| Figma · 列表与管理 | 文件 `kIg18MmUhIeSDG8Z7XfBLc`：页 `0:1` 04 列表与管理（页眉 `2:2` + 12 wrap） | 12 块产品画板 → `pages-admin.md` |
| 页面附录 | 同目录 `pages-core.md`（83 KB）· `pages-admin.md`（20 KB） | 逐块规格、node id、迁移注意 |
| 本次审计证据 | 同目录 `audit/`（变量比对、样式直方图、离阶梯字号、壳层一致性、Modal 探针、节点树） | `REVIEW.md` 的证据；`audit/README.md` 说明复跑 |
| 代码现状 | `origin/dev`：`apps/web/src/styles/tokens.css`（338 行）· `app.css`（419 行）· `design-rules.test.ts`（751 行）· `components/app-shell/navigation.ts` · `components/status.tsx` · `docs/DESIGN-SYSTEM.md`（442 行） | §8 迁移映射 |

### 0.3 冻结件清单（改动需走 §0.4 流程）

1. 65 个变量名、顺序、分组、5 套取值（46 色 + 4 效果色 + 15 float）与 `constants`（字号 10 级、间距 14 档、壳层/密度尺寸、动效、断点、降级文案）。
2. 玻璃配方（§2）与降级出口（reduced-motion / reduced-transparency / 无 backdrop-filter / `data-deco="low"`）。
3. 排版阶梯、圆角 8 档、描边 7 档、阴影/光晕 6 档、间距刻度。
4. 壳层几何（248 / 60 / 12 悬浮玻璃、画布凹槽 1156×804、检查器 400×780、命令面板 520×712、minimap 160×104、节点卡 232×72、子流程 568×372、内容页 28×32 内边距 / max 1360）与 11 页 IA。
5. 组件规格（§5）与六状态语义 + 7 标签映射。
6. 五条交互签名与动效参数（§6）。
7. 可访问性底线（§7）。
8. 21 块画板所表达的状态与版式（页面级细节以 `pages-core.md` / `pages-admin.md` 为准）。

### 0.4 冻结后的变更流程

| 类型 | 例子 | 流程 |
|---|---|---|
| 笔误 / 文案口径（不改值、不改结构） | 注释文字、文档措辞 | 在 `M4-spec/` 提 PR，Lead 审阅后合入，版本号 +patch（如 `spec-1.0.1`） |
| 新增（只增不改） | 新画板、新 token（如图表色）、新页面 | 先记入 `REVIEW.md` 待拍板或新 issue → 用户拍板 → 设计侧 worker 改 Figma + 更新本文件，版本 +minor（`1.1`） |
| 改值 / 改名 / 删除 | 改色值、改 token 名、删 token、改壳层尺寸 | 必须用户明确批准；设计侧 worker 改 Figma 并同步 `iris-themes.json` / `iris-themes.css` / `THEMES.md` / 本文件，版本 +major（`2.0`），附变更说明 |
| 实现期发现规格缺口 | 画板未覆盖的状态、窄屏、动效细节 | 不得自行发明：提 issue 标 `needs-decision`，由 Lead / 用户拍板后按「新增」或「改值」流程处理；临时按 `REVIEW.md` 的建议方案并在 PR 里标注「沿用现状，待设计确认」 |

- 冻结件不得在实现 PR 中顺手修改（包括「顺手改个颜色更顺眼」）。
- Figma 侧的修改只能由设计侧 worker 执行；实现 worker 只读。
- 每次变更在 `M4-spec/CHANGE-LOG.md` 追加一行（日期 / 版本 / 变更 / 批准人）。

---

## 1. 主题与 Token

### 1.1 五套主题

| 顺序 | id | 中文名 | 英文名 | 来源 | 默认 |
|---|---|---|---|---|---|
| 1 | `zinc` | 极简白 | Zinc Minimal | scheme-4 | **是** |
| 2 | `iris` | 鸢尾紫 | Iris Night Deck | iris-refine 原版（refined-1.0） | 否 |
| 3 | `aurora` | 极光青 | Aurora Teal | scheme-1 | 否 |
| 4 | `ember` | 余烬琥珀 | Ember Amber | scheme-2 | 否 |
| 5 | `lime` | 石墨青柠 | Graphite Lime | scheme-3 | 否 |

- 五套共用同一套 46 个颜色 token 名、同一套 15 个 float、同一套排版 / 动效常量。**切换主题只改颜色（含主题字面量），不改结构、密度、字体。**
- `glow` 的 alpha 不跨主题复制：zinc 是 0.08，其余四套 0.10（各取自己源文件）。
- 五套都是深色主题（`color-scheme: dark`）；没有浅色主题，也不做自动 `prefers-color-scheme` 切换。

### 1.2 切换规则（`data-theme`）

1. **CSS（落地首选）**：页面加载 `iris-themes.css`（或把等价变量写进 `tokens.css`）；不设属性 = 极简白（`:root`）。
   - 切到其它主题：`<html data-theme="iris">`（合法值 `iris` / `aurora` / `ember` / `lime`）。回到默认：移除属性，或写 `data-theme="zinc"`（zinc 没有单独覆盖块，`zinc` 与无属性同样解析到 `:root`）。
   - 选择器优先级：`[data-theme="x"]` 与 `:root` 同权重，覆盖块写在后面，故生效。
2. **非法值回落**：任何不在 `{zinc, iris, aurora, ember, lime}` 内的值 → 当作默认（zinc）。CSS 侧因为没有任何覆盖块匹配，自动落到 `:root`；JS 侧写入前用白名单校验，非法值不写属性。原型 `#theme=nope` 同样回落到极简白（THEMES §3）。
3. **原型 hash（仅参考）**：`iris-theme-switcher.html#theme=iris`，可与 `#cmd=1` / `#mode=readonly` / `#tab=config|io|run` / `#node=<id>` / `#checks=0` / `#deco=low` 用 `&` 任意组合。
4. **Figma**：切变量集合 `Iris Night Deck · Tokens` 的 mode。三个文件的 mode id 不同（同一集合名）：

| 文件 | 集合 id | 默认 mode | iris | aurora | ember | lime |
|---|---|---|---|---|---|---|
| refine `vtuykx2HCBO79MPq2SK4Xr` | `VariableCollectionId:2:2` | `2:0` 极简白 · 默认 | `55:0` 鸢尾紫 | `55:1` 极光青 | `55:2` 余烬琥珀 | `55:3` 石墨青柠 |
| core `GId40lD0IdWwc8PcZyYXxV` | `VariableCollectionId:1:2` | `1:0` | `21:0` | `21:1` | `21:2` | `21:3` |
| pages `kIg18MmUhIeSDG8Z7XfBLc` | `VariableCollectionId:1:2` | `1:0` | `25:0` | `25:1` | `25:2` | `25:3` |

5. **产品入口（待拍板）**：设计稿没有任何主题切换入口（切换控件只在原型画布底部）。见 `REVIEW.md` 待拍板 D-01；落地前不把入口写进规格。

### 1.3 真 alpha 约定

- 颜色变量必须存**真 alpha**（Figma `color.a = alpha`，paint opacity 恒为 1）；CSS 写成 `rgba(r,g,b,a)`（如 `--glass-72: rgba(24,24,27,.72)`）。
- 禁止用整块 `opacity` 表达 10% / 6% 这类透明度，也禁止用 `color-mix()` 现算——直接用带 alpha 的 token（`glass-border`、`glass-line`、`hairline`、`dot-grid`、`glow`、`sel-glow`、`run-glow`、`scrim`、`focus-halo`、`hover-glass`、`glass-72`、`glass-60`）。
- 禁用态不用整块 `opacity: .45`，用 `disabled-bg` / `disabled-fg` / `disabled-border` 三个 token。
- 唯一允许写 `opacity` 的地方：图标 / 图形本身的不透明度（如 minimap 子流程框 `border-strong` @0.8），且不得用于文字。

### 1.4 46 个配色 token（5 套取值）

> 下表的「用途」列取自 `iris-themes.json` 的 `palettes.zinc.tokens.color[*].use`（zinc 是默认主题）。alpha < 1 的 token 写 `hex @alpha`；完整 `rgba()` 见 `iris-themes.css` 或 `iris-themes.json` 的 `rgba` 字段。

| # | token | 组 | 用途 | zinc（默认） | iris | aurora | ember | lime |
|---|---|---|---|---|---|---|---|---|
| 1 | `bg` | surface | 页面底色、根画板填充 | `#09090B` | `#0B0B10` | `#07151B` | `#120E0A` | `#0C0D10` |
| 2 | `surface` | surface | 卡片/面板/表格容器、子流程容器 | `#111113` | `#13131B` | `#0B1E26` | `#1A1410` | `#14161A` |
| 3 | `raised` | surface | 浮层内块、输入槽、次按钮、检查卡底 | `#18181B` | `#1B1B27` | `#102833` | `#221B15` | `#1C1F24` |
| 4 | `raised-2` | surface | 节点卡底、图标底、玻璃实色回退 | `#1E1E22` | `#232333` | `#163642` | `#2B231B` | `#24282F` |
| 5 | `sunk` | surface | 画布凹槽、代码块、scrim 基色 | `#050506` | `#07070B` | `#040C10` | `#0B0806` | `#08090B` |
| 6 | `glass` | surface | 玻璃底色（回退实色 / 文档用） | `#18181B` | `#1B1B27` | `#102833` | `#221B15` | `#1C1F24` |
| 7 | `border` | line | 默认 1px 线、节点/面板/芯片边、表格行线 | `#27272A` | `#262638` | `#1C3642` | `#382D22` | `#2B3038` |
| 8 | `border-strong` | line | 次按钮边、kbd 边、强调分隔 | `#3F3F46` | `#3E3E5A` | `#2E5263` | `#574636` | `#414852` |
| 9 | `border-field` | line | 输入/下拉/搜索控件边（方案 4：对 raised 3.67:1，对 raised-2 3.44:1；iris 对 raised 3.59 / raised-2 3.25 / selection 3.04，ember 对 raised 3.79 / raised-2 3.44 / selection 3.04，满足非文本 3:1） | `#71717A` | `#706F99` | `#5E8D9E` | `#89735F` | `#6E7684` |
| 10 | `fg-1` | text | 标题、节点名、正文、数值 | `#FAFAFA` | `#F2F2F8` | `#EAF6F7` | `#F8F1E6` | `#F3F5F7` |
| 11 | `fg-2` | text | 次要文字、表头、字段名、chip 文字 | `#D4D4D8` | `#BFBFD6` | `#B6D2D9` | `#D6C7B3` | `#C3C9D1` |
| 12 | `fg-3` | text | 占位符、元信息、时间戳、不活跃 tab | `#A1A1AA` | `#9797B3` | `#8DABB5` | `#A99883` | `#9AA2AD` |
| 13 | `accent` | accent | 主按钮底（近白 #FAFAFA + 近黑 accent-fg 字）、选中描边/左条、tabs 下划线、链接、minimap 视口（方案 4：极简白；iris 为 #887BFF，与 running 在色盲模拟下 ΔE ≥ 10） | `#FAFAFA` | `#887BFF` | `#5FD7D3` | `#F29C36` | `#BCE955` |
| 14 | `accent-hover` | accent | 主按钮 hover（略暗的 #E4E4E7）、选中 chip 文字、玻璃行选中图标（方案 4） | `#E4E4E7` | `#A79CFF` | `#8BE9E5` | `#FFC06A` | `#CFF472` |
| 15 | `accent-fg` | accent | accent 实底上的文字与图标 | `#09090B` | `#0B0B10` | `#03161A` | `#1A1107` | `#0B1403` |
| 16 | `selection` | accent | 选中行/选中节点 chip/活跃导航/草稿 tag | `#27272A` | `#2A2350` | `#0C3C3E` | `#3D2A13` | `#283014` |
| 17 | `hover` | accent | 实色面行/按钮 hover 底 | `#212124` | `#222232` | `#16313D` | `#2C231B` | `#23272D` |
| 18 | `focus` | accent | 焦点环 2px、聚焦控件描边（方案 4：近白 #FAFAFA；蓝 #1E8FFF 留给 running） | `#FAFAFA` | `#A79CFF` | `#8BE9E5` | `#FFC06A` | `#CFF472` |
| 19 | `ok` | status | 成功：文字/图标/条（方案 4：Apple 系统绿微调偏薄荷 #3ED68A，与 warn 在 protan 下 ΔE 14.7；iris 为 #51D9A2） | `#3ED68A` | `#51D9A2` | `#8DECB9` | `#63D8B2` | `#35D0B5` |
| 20 | `ok-bg` | status | 成功：胶囊底/软填充 | `#0E2619` | `#11291D` | `#0B2A1F` | `#12291F` | `#0C2A26` |
| 21 | `warn` | status | 重试/警告：文字/图标/高亮下划线（方案 4：Apple 系统黄提亮 #FFDF3A，与 ok 拉开） | `#FFDF3A` | `#F5BC5A` | `#FBC041` | `#F7EA86` | `#F58A2E` |
| 22 | `warn-bg` | status | 重试/警告：胶囊底/高亮底 | `#2B2410` | `#33260F` | `#33260E` | `#302B0F` | `#32210D` |
| 23 | `danger` | status | 失败：文字/图标/危险描边（方案 4：近 Apple 系统红 #FF4F40，对 selection 4.57:1；iris #FF7677、aurora #FA7575） | `#FF4F40` | `#FF7677` | `#FA7575` | `#E97A72` | `#FF6B7A` |
| 24 | `danger-bg` | status | 失败：胶囊底/危险 hover | `#2E1211` | `#3A1620` | `#3A1917` | `#3B1614` | `#3A1619` |
| 25 | `running` | status | 运行中：点/胶囊文字/流动虚线/时间条（方案 4：近 Apple 系统蓝 #1E8FFF，只表示“正在发生”；iris #87AAFF、aurora #6E9CFF） | `#1E8FFF` | `#87AAFF` | `#6E9CFF` | `#5FB0FF` | `#6EA8FF` |
| 26 | `running-bg` | status | 运行中：胶囊底 | `#0B1D33` | `#16223F` | `#13234A` | `#122039` | `#13233F` |
| 27 | `queued` | status | 排队中：静止时钟环/文字（方案 4：中性灰 #A1A1AA） | `#A1A1AA` | `#9C9CB8` | `#9DB4BD` | `#BAAE9F` | `#A1A9B5` |
| 28 | `queued-bg` | status | 排队中：胶囊底 | `#1C1C1F` | `#1E1E2C` | `#17272E` | `#2A221B` | `#1F2329` |
| 29 | `skipped` | status | 已跳过：斜杠环/文字（方案 4：中性灰 #8D8D96，对 selection 4.53:1；iris #8E8EAB、aurora #87A3AC、ember #A09384） | `#8D8D96` | `#8E8EAB` | `#87A3AC` | `#A09384` | `#8C94A0` |
| 30 | `skipped-bg` | status | 已跳过：胶囊底 | `#151517` | `#191924` | `#121F26` | `#211A14` | `#1A1D22` |
| 31 | `wire` | derived | 连线基线 1.5px（方案 4：对 sunk 4.22 / surface 3.90；iris #6B709C 对 sunk 4.24 / surface 3.89 / selection 3.04，ember #87745F 对 sunk 4.46 / surface 4.08 / selection 3.05，lime #6D7786 对 sunk 4.39 / surface 4.00 / selection 3.04，≥3:1） | `#71717A` | `#6B709C` | `#55899A` | `#87745F` | `#6D7786` |
| 32 | `glass-72` | derived | 玻璃底：侧栏、检查器、命令面板、菜单、Toast | `#18181B` @.72 | `#1B1B27` @.72 | `#102833` @.72 | `#221B15` @.72 | `#1C1F24` @.72 |
| 33 | `glass-60` | derived | 玻璃底：顶栏 | `#18181B` @.6 | `#1B1B27` @.6 | `#102833` @.6 | `#221B15` @.6 | `#1C1F24` @.6 |
| 34 | `glass-border` | derived | 玻璃 1px 外描边（真 alpha，paint opacity=1） | `#FFFFFF` @.1 | `#FFFFFF` @.1 | `#BEF0F5` @.1 | `#FFF1DF` @.1 | `#FFFFFF` @.1 |
| 35 | `glass-line` | derived | 玻璃内分隔线（顶栏底边、面板分区） | `#FFFFFF` @.06 | `#FFFFFF` @.06 | `#BEF0F5` @.06 | `#FFF1DF` @.06 | `#FFFFFF` @.06 |
| 36 | `hairline` | derived | 实色面顶部内高光 inset 0 1px 0 | `#FFFFFF` @.05 | `#FFFFFF` @.05 | `#D2F6FA` @.05 | `#FFF1DF` @.05 | `#FFFFFF` @.05 |
| 37 | `dot-grid` | derived | 画布点阵 20px 节距 2px 点（方案 4：同精调 .07） | `#FFFFFF` @.07 | `#FFFFFF` @.07 | `#A0E8EE` @.07 | `#FFF1DF` @.07 | `#FFFFFF` @.07 |
| 38 | `glow` | derived | 顶部柔光唯一一层 radial（方案 4：近白中性柔光 α .08） | `#FAFAFA` @.08 | `#887BFF` @.1 | `#5FD7D3` @.1 | `#F29C36` @.1 | `#BCE955` @.1 |
| 39 | `sel-glow` | derived | 选中节点 4px 外发光（方案 4：近白 α .18） | `#FAFAFA` @.18 | `#887BFF` @.18 | `#5FD7D3` @.18 | `#F29C36` @.18 | `#BCE955` @.18 |
| 40 | `run-glow` | derived | 运行中点 3px 光晕 | `#1E8FFF` @.24 | `#87AAFF` @.24 | `#6E9CFF` @.24 | `#5FB0FF` @.24 | `#6EA8FF` @.24 |
| 41 | `scrim` | derived | 命令面板/Modal 遮罩 | `#050506` @.58 | `#07070B` @.58 | `#040C10` @.58 | `#0B0806` @.58 | `#08090B` @.58 |
| 42 | `focus-halo` | derived | 控件聚焦 3px 柔光环（方案 4：近白 α .22） | `#FAFAFA` @.22 | `#A79CFF` @.22 | `#8BE9E5` @.22 | `#FFC06A` @.22 | `#CFF472` @.22 |
| 43 | `disabled-bg` | derived | 禁用底（替代整块 opacity .45） | `#1C1C1F` | `#181824` | `#102028` | `#1E1712` | `#191C21` |
| 44 | `disabled-fg` | derived | 禁用文字/图标（方案 4：对 disabled-bg 5.17，对 raised-2 5.05，对 selection 4.53；ember 对 disabled-bg 5.89 / raised-2 5.14 / selection 4.54） | `#8D8D96` | `#8E8EAB` | `#87A5AF` | `#A1937E` | `#8E96A3` |
| 45 | `disabled-border` | derived | 禁用描边 | `#2E2E33` | `#2A2A3C` | `#1F3A46` | `#3C3126` | `#2C3138` |
| 46 | `hover-glass` | derived | 玻璃面行 hover 底（叠加在玻璃上，不遮玻璃） | `#FFFFFF` @.07 | `#FFFFFF` @.07 | `#BEF0F5` @.07 | `#FFF1DF` @.07 | `#FFFFFF` @.07 |

### 1.5 4 个效果色 token（仅 Figma 效果绑定用）

- 4 个「base 色 @ 固定 alpha」：`sel-glow-strong` = accent @ 0.55，`run-glow-strong` = running @ 0.80，`danger-glow` = danger @ 0.16，`danger-glow-strong` = danger @ 0.45。
- **不计入 46 个 color**（`color` 仍为 46）；在 `iris-themes.json` 里放在 `palettes[*].effect`，在 `iris-themes.css` 里是额外 4 个自定义属性（各主题覆盖块里带值）。
- `scopes = ["EFFECT_COLOR"]`。CSS 原型不直接引用它们；若未来 CSS 需要更亮的选中环 / danger 光晕，可直接 `var(--sel-glow-strong)` 等（各主题已带值）。

| 变量 | 语义（Figma 效果） | zinc | iris | aurora | ember | lime |
|---|---|---|---|---|---|---|
| `sel-glow-strong` | Figma 效果：选中节点强调外发光（≈ CSS --shadow-sel 的 accent 光晕端） | `#FAFAFA` @0.55 | `#887BFF` @0.55 | `#5FD7D3` @0.55 | `#F29C36` @0.55 | `#BCE955` @0.55 |
| `run-glow-strong` | Figma 效果：运行中强光晕（≈ CSS --shadow-run 的 running 光晕） | `#1E8FFF` @0.8 | `#87AAFF` @0.8 | `#6E9CFF` @0.8 | `#5FB0FF` @0.8 | `#6EA8FF` @0.8 |
| `danger-glow` | Figma 效果：失败态弱光晕（danger 选中/提示的柔光） | `#FF4F40` @0.16 | `#FF7677` @0.16 | `#FA7575` @0.16 | `#E97A72` @0.16 | `#FF6B7A` @0.16 |
| `danger-glow-strong` | Figma 效果：失败态选中强光晕（danger 卡片描光） | `#FF4F40` @0.45 | `#FF7677` @0.45 | `#FA7575` @0.45 | `#E97A72` @0.45 | `#FF6B7A` @0.45 |

### 1.6 15 个 FLOAT 变量（圆角 8 + 描边 7）

> 非颜色变量只在 `:root` 写一次（不随主题变）。Figma 中 `r-*` 的 scope 是 `CORNER_RADIUS`，`sw-*` 是 `STROKE_FLOAT`。

| # | 变量 | 值 | Figma scope | 用途 |
|---|---|---|---|---|
| 1 | `r-xs` | 6 | CORNER_RADIUS | chip、kind chip、kbd、菜单行、tag |
| 2 | `r-sm` | 8 | CORNER_RADIUS | 图标按钮、收藏行、版本钮、分段控件 |
| 3 | `r-md` | 10 | CORNER_RADIUS | 按钮、输入/下拉、代码块、图标底 |
| 4 | `r-lg` | 12 | CORNER_RADIUS | 节点卡、检查卡、键值卡、菜单、Toast（新增：原散落 12） |
| 5 | `r-xl` | 14 | CORNER_RADIUS | 检查器、命令面板、minimap、表格容器（原 lg 14 归并） |
| 6 | `r-2xl` | 16 | CORNER_RADIUS | 壳层：侧栏、顶栏、画布凹槽、项目钮（原散落 16） |
| 7 | `r-3xl` | 18 | CORNER_RADIUS | 子流程容器（原 xl 18 归并） |
| 8 | `r-pill` | 999 | CORNER_RADIUS | 状态胶囊、头像、开关 |
| 9 | `sw-hair` | 1 | STROKE_FLOAT | 默认描边 1px |
| 10 | `sw-select` | 1.5 | STROKE_FLOAT | 选中节点描边 1.5px |
| 11 | `sw-wire` | 1.5 | STROKE_FLOAT | 连线基线 1.5px |
| 12 | `sw-flow` | 2 | STROKE_FLOAT | 运行中流动虚线 2px |
| 13 | `sw-focus` | 2 | STROKE_FLOAT | 焦点环 2px |
| 14 | `sw-icon` | 1.5 | STROKE_FLOAT | 图标线性描边 1.5px |
| 15 | `sw-dot` | 2 | STROKE_FLOAT | 画布点阵圆点直径 2px |

### 1.7 常量（`constants`）

#### 字号阶梯（10 级，`constants.type`）

| 名称 | 字号/行高 | 字重 | 字距 | 字体 | 用途 |
|---|---|---|---|---|---|
| `caption` | 12/16 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 徽标、图注、时间戳辅助、胶囊文字、kbd |
| `meta` | 13/18 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 侧栏次级、表头、字段名、说明 |
| `mono` | 13/21 | 400 | 0 | Geist Mono（中文回落 Noto Sans SC） | 日志、代码块、运行号 |
| `mono-sm` | 12/16 | 400 | 0 | Geist Mono（中文回落 Noto Sans SC） | 节点次行、版本号、键名、时间 |
| `body` | 14/22 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 正文、表格、输入框、按钮 |
| `body-strong` | 14/22 | 500 | 0 | Geist Medium / Noto Sans SC Medium | 按钮文字、选中行、节点名、检查卡标题 |
| `lead` | 16/24 | 500 | 0 | Geist Medium / Noto Sans SC Medium | 检查器节点名、卡片标题、区块标题 |
| `section` | 20/28 | 600 | 0 | Geist SemiBold / Noto Sans SC Bold | 面板标题、运行名（中文用 Bold） |
| `title` | 24/32 | 600 | -0.04em（仅纯拉丁/数字；中文 0） | Geist SemiBold / Noto Sans SC Bold | 页面标题 |
| `hero` | 28/34 | 600 | 0 | Geist SemiBold / Noto Sans SC Bold | KPI 主数字（tabular-nums） |

#### 间距刻度（`constants.spacing`，px）

`2 · 4 · 6 · 8 · 10 · 12 · 14 · 16 · 20 · 24 · 28 · 32 · 40 · 48`（4px 网格 + 2px 半步）

#### 壳层与密度（`constants.shell` / `constants.density`，px）

| 键 | 值 | 键 | 值 |
|---|---|---|---|
| `shell.sidebar` | 248 | `density.controlMd` | 36 |
| `shell.sidebarRail` | 68 | `density.controlSm` | 30 |
| `shell.topbar` | 60 | `density.controlLg` | 40 |
| `shell.gutter` | 12 | `density.tableHeader` | 36 |
| `shell.inspectorW` | 400 | `density.tableRow` | 46 |
| `shell.inspectorH` | 780 | `density.tableRowCompact` | 38 |
| `shell.paletteW` | 520 | `density.nodeCardW` | 232 |
| `shell.minimapW` | 160 | `density.nodeCardH` | 72 |
| `shell.minimapH` | 104 | `density.subflowW` | 568 |
| `shell.minimapMinW` | 44 | `density.subflowH` | 372 |
| `shell.minimapMinH` | 40 | `density.subflowHead` | 44 |
| `shell.boardW` | 1156 | `density.menuRow` | 36 |
| `shell.boardH` | 804 | `density.menuPad` | 6 |
| `shell.contentPadX` | 32 | `density.tabsH` | 42 |
| `shell.contentPadY` | 28 | `density.capsuleH` | 24 |
| `shell.contentMaxW` | 1360 | `density.chipH` | 20 |
|  |  | `density.focusRing` | 2 |
|  |  | `density.focusOffset` | 2 |

#### 动效（`constants.motion`）与断点（`constants.breakpoints`）

| 键 | 值 | 键 | 值 |
|---|---|---|---|
| `fast` | `150ms` | `canvasMinW` | 1280 |
| `base` | `200ms` | `sideCollapseBelow` | 1180 |
| `easePop` | `cubic-bezier(.175,.885,.32,1.1)` |  |  |
| `easeStand` | `linear` |  |  |
| `slideIn` | `8px` |  |  |
| `slideInOut` | `12px` |  |  |
| `menuShift` | `-6px` |  |  |
| `paletteScale` | `0.98` |  |  |
| `flow` | `900ms linear infinite` |  |  |
| `breathe` | `2000ms ease-in-out infinite` |  |  |
| `ring` | `2000ms ease-out infinite` |  |  |
| `toastHold` | `2200ms` |  |  |

#### 降级（`constants.reduced`，原文）

- **`motion`**：prefers-reduced-motion: reduce → 所有 animation/transition 0ms，状态点静止实心，连线无流动虚线
- **`transparency`**：prefers-reduced-transparency: reduce 或 @supports not (backdrop-filter) → 玻璃底改 raised-2 实底，无 blur，描边改 border
- **`deco`**：data-deco="low" → 去顶部柔光、点阵、外发光、呼吸光晕（保留状态色）

### 1.8 主题字面量（非 token 颜色，按主题给值）

原型里有 5 处写死的颜色被收进每主题变量；阴影墨色也是每主题一份（aurora 用 `rgb(1,8,11)` 墨色，其余用 `#000`）。落地新代码**不得写死**这些值，引用变量即可。

| 变量 | 用途 | zinc（= `:root`） | iris | aurora | ember | lime |
|---|---|---|---|---|---|---|
| `--glow-0` | 顶部柔光渐变终点 | `rgba(250,250,250,0)` | `rgba(143,128,255,0)` | `rgba(95,215,211,0)` | `rgba(242,156,54,0)` | `rgba(188,233,85,0)` |
| `--logo-hi` | logo 内高光 | `rgba(255,255,255,.25)` | `rgba(255,255,255,.25)` | `rgba(230,255,253,.3)` | `rgba(255,236,214,.28)` | `rgba(255,255,255,.25)` |
| `--board-inset` | 画布凹槽内阴影 | `rgba(0,0,0,.5)` | `rgba(0,0,0,.5)` | `rgba(1,8,11,.55)` | `rgba(0,0,0,.5)` | `rgba(0,0,0,.5)` |
| `--shadow-glass-fallback` | 玻璃回退阴影 | `0 0 0 1px rgba(0,0,0,.4), 0 12px 32px -12px rgba(0,0,0,.5)` | 同 zinc | `rgba(1,8,11,.45)` / `rgba(1,8,11,.55)` | 同 zinc | 同 zinc |
| `--mini-view-fill` | minimap 视口填充 | `var(--glow)` | `rgba(143,128,255,.08)` | `var(--sel-glow)` | `rgba(242,156,54,.08)` | `var(--sel-glow)` |
| `--shadow-card` | 节点卡/子流程/卡片 | `0 1px 2px rgba(0,0,0,.4)` | 同 zinc | `rgba(1,8,11,.45)` | 同 zinc | 同 zinc |
| `--shadow-menu` | 下拉菜单 | `0 0 0 1px rgba(0,0,0,.4), 0 12px 32px -8px rgba(0,0,0,.6)` | 同 zinc | `rgba(1,8,11,.45)` / `rgba(1,8,11,.62)` | 同 zinc | 同 zinc |
| `--shadow-glass` | 玻璃面统一外影 | `0 0 0 1px rgba(0,0,0,.4), 0 16px 40px -12px rgba(0,0,0,.6)` | 同 zinc | `rgba(1,8,11,.45)` / `rgba(1,8,11,.62)` | 同 zinc | 同 zinc |
| `--shadow-modal` | Modal | `0 0 0 1px rgba(0,0,0,.4), 0 24px 64px -16px rgba(0,0,0,.7)` | 同 zinc | `rgba(1,8,11,.45)` / `rgba(1,8,11,.72)` | 同 zinc | 同 zinc |

- `--shadow-sel: 0 0 0 4px var(--sel-glow), 0 0 24px -6px var(--accent)` 与 `--shadow-run: 0 0 0 3px var(--run-glow), 0 0 8px 1px var(--running)` 只在 `:root` 写一次，内部引用随主题解析。
- 字面值的逐主题完整原文见 `iris-themes.css` 各覆盖块（iris 100 行起、aurora 172 行起、ember 244 行起、lime 316 行起）。

### 1.9 变量落地状态（M4 只读核对）

- 三个 Figma 文件均为 **65 变量（50 COLOR + 15 FLOAT）**、集合名 `Iris Night Deck · Tokens`、5 modes 同名同序、默认 mode = 极简白。
- 与 `iris-themes.json` 逐值比对：颜色 5 套 × 46 × 3 文件 = **690 次比较，0 不一致**；float 225 次 0 不一致；效果色 60 次 0 不一致；最大浮点误差 refine 5.19e-7、core/pages 2.92e-8（float32 存储）。证据 `audit/variables-vs-iris-themes.json`。
- 4 个效果色变量的 scope 均为 `EFFECT_COLOR`。

---

## 2. 玻璃配方与降级

### 2.1 适用面（只给三类面）

| 面 | 底色 token | 圆角 | 备注 |
|---|---|---|---|
| 侧栏 | `glass-72` | `r-2xl` 16 | 悬浮于 bg 上，12px 外留白 |
| 顶栏 | `glass-60` | `r-2xl` 16 | 唯一用 glass-60 的面 |
| 检查器 Sheet | `glass-72` | `r-2xl` 16 | 400×780，浮于画布上，不挤压画布 |
| 命令面板 | `glass-72` | `r-xl` 14 | 520×712 |
| 菜单 / Toast | `glass-72` | `r-lg` 12 | Toast 300×46 |
| Modal | `glass-72` | `r-2xl` 16（`pages-admin.md` 04-J 640×344 为 16；core 01-D `7:391` 628×428 为 18，见 REVIEW C-03 / 待拍板 D-04） | 遮罩 `scrim` |
| minimap | `glass-72` | `r-xl` 14 | 160×104，收起 44×40 |

**节点卡、表格、卡片一律实色**（`raised-2` / `surface` / `raised`）——文字对比度才稳定。玻璃下只允许 `bg` / `sunk` / 点阵 / 节点卡 `raised-2` / `selection` / 连线；**禁止** accent 或状态实底大色块从玻璃下经过（iris 下 fg-3 on glass-72 over accent = 3.85 ✗、running = 3.48 ✗）。

### 2.2 CSS 配方

```css
/* 侧栏 / 检查器 / 浮层：glass-72 */
background: var(--glass-72);
backdrop-filter: blur(20px) saturate(140%);
-webkit-backdrop-filter: blur(20px) saturate(140%);
border: 1px solid var(--glass-border);          /* 白 10%，真 alpha */
box-shadow: inset 0 1px 0 var(--hairline),      /* 白 5% 内高光 */
            0 0 0 1px rgba(0,0,0,.4),           /* 外环（= --shadow-glass 前两段） */
            0 16px 40px -12px rgba(0,0,0,.6);   /* 直接用 var(--shadow-glass) + inset */
/* 顶栏：background: var(--glass-60) */
/* 玻璃内部分隔线：border-color: var(--glass-line)   白 6% */
/* 玻璃面行 hover：background: var(--hover-glass)   白 7% */
/* 焦点环在玻璃面内不做 offset 时用 2px 内描边 var(--focus) */
```

### 2.3 Figma 配方

- 填充绑定 `glass-72`（或顶栏 `glass-60`），变量自身 alpha，paint opacity = 1。
- `BACKGROUND_BLUR 20`（**Figma 无 backdrop saturate，不伪造、不写近似色**）。
- 描边 `glass-border` 1px（真 α .10）+ `INNER_SHADOW 0 1px 0 白 5%`（`hairline`）；外环 `0 0 0 1px rgba(0,0,0,.4)` + 远影 `0 16px 40px -12px rgba(0,0,0,.6)`。
- effects 顺序：`INNER_SHADOW hairline` → `DROP_SHADOW 0 0 0 1px rgba(0,0,0,.4)` → 远影 → `BACKGROUND_BLUR 20`（玻璃；位置在最后）。
- 黑阴影是字面量（Figma effect 不能绑变量）；彩色光晕已绑变量：`hairline`（#FFFFFF@.05）、`sel-glow`、`sel-glow-strong`、`run-glow`、`run-glow-strong`、`danger-glow`、`danger-glow-strong`。

### 2.4 降级出口

| 条件 | 行为 | 出处 |
|---|---|---|
| `prefers-reduced-transparency: reduce` | 玻璃底 → `raised-2` 实底；去 blur；描边 → `border`；阴影降为 `--shadow-card`；内高光保留 | REFINED §6；原型 `iris-theme-switcher.html` 428、528 行 |
| `@supports not (backdrop-filter: blur(1px))`（原型写法 `@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px)))`） | 同上实底回退 | REFINED §6；原型 425、527 行 |
| `prefers-reduced-motion: reduce` | 所有 animation / transition 0ms；状态点静止为实心圆；连线无流动虚线（运行中连线改静态 running 实线 `sw-flow` 2px）；关呼吸 / 外环 / 菜单位移 / 面板 scale；Toast 立即出现、停留 4s | REFINED §6、§10.3；原型 716 行 |
| `data-deco="low"`（显式开关，原型 `#deco=low`） | 去顶部柔光 `glow`、点阵 `dot-grid`、外发光 `sel-glow` / `run-glow` 与呼吸；选中只留 `accent` 1.5px 描边 + 内高光；运行中连线改静止实线；状态色、语义与信息层级不变 | REFINED §6、§10.3；原型 709–716 行 |
| 回退实底对比度 | zinc 下 raised-2 上 fg-1 15.92 · fg-2 11.24 · fg-3 6.48（iris 下 13.85 / 8.56 / 5.44、skipped 4.61），全部 ≥ 4.5 | scheme-4 §3；REFINED §6 |

- **落地注意（已记入 REVIEW M-01）**：`iris-themes.css` 只带 token，不含以上任何 `@media` / `@supports` / `[data-deco]` 规则；规则原文只在契约与原型里。M5 必须把它们写进产品样式（`app.css` 或单独 `degrade.css`），并纳入 `design-rules.test.ts`。
- 降级规则在 `iris-themes.json` 的 `constants.reduced` 里有文字版（`motion` / `transparency` / `deco` 三条），供测试断言文案用。

---

## 3. 排版 / 圆角 / 描边 / 阴影 / 间距

### 3.1 字体

| 用途 | 字体 | 字重 |
|---|---|---|
| 拉丁 / 数字 | **Geist** | Regular 400 / Medium 500 / SemiBold 600 |
| 中文 | **Noto Sans SC** | Regular 400 / Medium 500 / Bold 600（Noto Sans SC 无 SemiBold → 600 映射 Bold） |
| 等宽 | **Geist Mono** | Regular / Medium / SemiBold；中文段回落 Noto Sans SC |

- CSS 栈（`iris-themes.css` 的 `:root`）：
  - `--font-sans: "Geist","Noto Sans SC",ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif;`
  - `--font-mono: "Geist Mono","Noto Sans SC",ui-monospace,SFMono-Regular,Menlo,monospace;`
- 混排规则：同一字符串按字符段切字体——含 CJK 的文本基字体用 Noto Sans SC，其中拉丁/数字段换 Geist（或 Geist Mono）；纯拉丁文本基字体 Geist / Geist Mono，其中 CJK 段与全角标点（、。「」…）换 Noto Sans SC。CJK 判定：`[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\u3400-\u4DBF]`（U+00B7 间隔号算拉丁标点，留在 Geist Mono 中作分隔符）。
- 中文标题、正文**一律不加负字距**；`-0.04em`（24px = −0.96px）只用于纯拉丁 / 数字的 `title`。KPI 与耗时用 `font-variant-numeric: tabular-nums`。
- **任何文字 ≥ 12px**（最小字号 `caption` / `mono-sm` 12px；没有 11px）。`fg-3` 只用于元信息，不用于正文。

### 3.2 字号阶梯（10 级，`constants.type`）

| 名称 | 字号/行高 | 字重 | 字距 | 字体 | 用途 |
|---|---|---|---|---|---|
| `caption` | 12/16 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 徽标、图注、时间戳辅助、胶囊文字、kbd |
| `meta` | 13/18 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 侧栏次级、表头、字段名、说明 |
| `mono` | 13/21 | 400 | 0 | Geist Mono（中文回落 Noto Sans SC） | 日志、代码块、运行号 |
| `mono-sm` | 12/16 | 400 | 0 | Geist Mono（中文回落 Noto Sans SC） | 节点次行、版本号、键名、时间 |
| `body` | 14/22 | 400 | 0 | Geist Regular / Noto Sans SC Regular | 正文、表格、输入框、按钮 |
| `body-strong` | 14/22 | 500 | 0 | Geist Medium / Noto Sans SC Medium | 按钮文字、选中行、节点名、检查卡标题 |
| `lead` | 16/24 | 500 | 0 | Geist Medium / Noto Sans SC Medium | 检查器节点名、卡片标题、区块标题 |
| `section` | 20/28 | 600 | 0 | Geist SemiBold / Noto Sans SC Bold | 面板标题、运行名（中文用 Bold） |
| `title` | 24/32 | 600 | -0.04em（仅纯拉丁/数字；中文 0） | Geist SemiBold / Noto Sans SC Bold | 页面标题 |
| `hero` | 28/34 | 600 | 0 | Geist SemiBold / Noto Sans SC Bold | KPI 主数字（tabular-nums） |

> 现状 `apps/web` 用的是 IBM Plex Sans + JetBrains Mono、字号 11/12/13/14/16/22；迁移到本阶梯的映射与影响见 §8.3。

### 3.3 圆角 8 档、描边 7 档

见 §1.6 表。使用约定：`r-xs` 6（chip / kbd / 菜单行 / tag）· `r-sm` 8（图标按钮 / 分段 / 版本钮）· `r-md` 10（按钮 / 输入 / 下拉 / 代码块 / 图标底）· `r-lg` 12（节点卡 / 检查卡 / 菜单 / Toast）· `r-xl` 14（检查器 / 命令面板 / minimap / 表格容器）· `r-2xl` 16（壳层：侧栏 / 顶栏 / 画布凹槽 / 项目钮 / 玻璃 Modal）· `r-3xl` 18（子流程容器；core 01-D Modal 也用了 18，见 C-03）· `r-pill` 999（状态胶囊 / 头像 / 开关 / 进度条）。

### 3.4 阴影与光晕（6 档，字面值；`iris-themes.css` 里是变量）

| 名称 | 值 | 用途 |
|---|---|---|
| `--shadow-card` | `0 1px 2px rgba(0,0,0,.4)` | 节点卡、子流程、卡片 |
| `--shadow-menu` | `0 0 0 1px rgba(0,0,0,.4), 0 12px 32px -8px rgba(0,0,0,.6)` | 下拉菜单 / 浮层菜单 |
| `--shadow-glass` | `0 0 0 1px rgba(0,0,0,.4), 0 16px 40px -12px rgba(0,0,0,.6)` | 玻璃面统一外影（侧栏 / 顶栏 / 检查器 / 命令面板 / Toast / minimap）＋ 内高光 `inset 0 1px 0 rgba(255,255,255,.05)`（`hairline`） |
| `--shadow-modal` | `0 0 0 1px rgba(0,0,0,.4), 0 24px 64px -16px rgba(0,0,0,.7)` | Modal |
| `--shadow-sel` | `0 0 0 4px var(--sel-glow), 0 0 24px -6px var(--accent)` | 选中节点（+ 内高光；描边 accent 1.5px `sw-select`） |
| `--shadow-run` | `0 0 0 3px var(--run-glow), 0 0 8px 1px var(--running)` | 运行中状态点 / 节点外环；卡内运行中胶囊 6px 点带 `0 0 0 3px run-glow` |

- 卡片内高光：`INNER_SHADOW 0 1px 0 rgba(255,255,255,.05)`（`hairline`）。
- 上表是 zinc 值；aurora 用 `rgb(1,8,11)` 墨色，其余主题同 zinc（见 §1.8 与 `iris-themes.css`）。
- **只允许这 6 档**；禁止零偏移彩色 glow（旧 `design-rules.test.ts` 的 LINE_RULES 已禁 `shadow-[0_0_0…var(--signal|ok|…)]`，新体系只允许 `--shadow-sel` / `--shadow-run` / `focus-halo` / `glow`）。

### 3.5 间距（4px 网格 + 2px 半步）

刻度：`2 · 4 · 6 · 8 · 10 · 12 · 14 · 16 · 20 · 24 · 28 · 32 · 40 · 48`。常用：卡片内边距 16；检查器内边距 20；区块间距 28–40；表单 label→控件 4、字段间 20；表格单元左右 16；菜单内边距 6；胶囊左右 8–12。

### 3.6 控件高度与密度

主按钮 36 · 小按钮 / 选择器 30 · 大按钮 40 · 输入 36 · 图标按钮 32（小 28）· 搜索 36 · 表头 36 · 行 46 舒适 / 38 紧凑 · 菜单行 36（两行项 50）· 胶囊 24 · chip 20 · tabs 42 · 焦点环 2 + offset 2。完整 `density` 值见 §1.7。


---

## 4. 壳层几何与导航 IA

### 4.1 基准视口与语义层级

- **基准视口 1440×900**；≥1280 可用；<1024 检查器改为 400 宽抽屉（REFINED §8）。`constants.breakpoints`：`canvasMinW: 1280`、`sideCollapseBelow: 1180`。设计稿只画 1440×900；768–1280 的落地约定见 `pages-admin.md` §1.3（非冻结设计，需实现评审确认）。
- **语义层级**：根 `bg` 承托玻璃浮层（侧栏 / 顶栏 / 检查器 / 概览 / 命令面板）与画布凹槽 `sunk`；凹槽内是子流程 `surface` → 节点卡 `raised-2`；页面顶部一层柔光 `glow`（ellipse 864×360，x288 y−180，唯一一层，仅装饰）。玻璃检查器与命令面板**浮于画布之上**，不改变画布布局；⌘K 时加 `scrim` 58% 压暗。

### 4.2 画布壳层（01 场景编排画布 · 02 运行监控）

| 部件 | 几何（1440×900） | 规格 |
|---|---|---|
| 玻璃侧栏 | x12 y12 · **248×876** | `glass-72` · `r-2xl` 16 · blur 20 · `--shadow-glass` + 内高光 `hairline`；收起 **68×876**（只留 36×36 图标居中，主体区左界 92） |
| 玻璃顶栏 | x272 y12 · **1156×60** | `glass-60` · `r-2xl` 16 · blur 20 · 内边距 12 |
| 画布凹槽 | x272 y84 · **1156×804** | `sunk` · `r-2xl` 16 · 点阵 20px 节距 2px 点（`dot-grid` 7% · `sw-dot` 2）· 外沿 `border` 1px |
| 检查器 Sheet | x1016 y96 · **400×780** | `glass-72` · `r-2xl` 16 · 距画布右 12 上 12（画布内 (1016,96) 即凹槽内右 12 上 12） |
| 命令面板 | **520×712** · 窗内位置 (460, 94) | `glass-72` · `r-xl` 14 · blur 20 · 顶栏 52 · 底栏 40 · 上方 `scrim` 58% |
| 概览 minimap | 画布内 (12, 688) · **160×104** | `glass-72` · `r-xl` 14；头「概览」12/16 fg-3 + chev 12；缩略 140×68；收起 **44×40** |
| 画布节点卡 | **232×72** | `raised-2` · `r-lg` 12 · 边 `border` 1px（选中 `accent` `sw-select` 1.5 + `--shadow-sel`）· 内边距 12 · 首行 8px 状态点 + 节点名 14/22 500 + 右 kind chip 20；次行 mono 12 fg-2 + 右节点包 mono 12 fg-3 · 阴影 `--shadow-card` + 内高光 |
| 子流程框 | **568×372** | `surface` · `r-3xl` 18 · 标题栏 44（flow 图标 16 `accent-hover` + 名称 14/22 500 + 节点数 12 fg-3 + 右 kind tag「异步调度」raised/border `r-xs`）· 内边距 12 · `--shadow-card` + 内高光 |
| 连线 | 基线 `wire` 1.5px（`sw-wire`） | 运行中连线 `running` 2px 虚线流动（dash 6 6，900ms linear infinite）；圆角正交 Q 曲线弯角 r=10；端口圆点 6px；选中/运行中节点端口点亮 |

**侧栏内容（从上到下）**：项目切换 224×44 `r-lg`（logo 28 `accent` `r-sm` + 项目名 14/22 600 fg-1 + chev 14）· 主导航 6 项（行 36 `r-md`，图标 16 + 14/22；激活 `selection` 底 + 图标 `accent-hover` + 文字 500 fg-1；未激活图标 fg-3、文字 400 fg-2）· 收藏场景 5 行（行 34 `r-sm`，6px 状态点 + 名称 13/18 fg-2 + 版本 mono 12 fg-3；标题 12/16 fg-3 + 计数 mono 12）· 底部（顺序以 core 文件为准，见 REVIEW C-02）：命令面板 ⌘K 行（13/18 fg-3 + kbd 38×22）· 用户管理 / 项目密钥两行（224×32 `r-sm` + `raised` 行框，图标 15 + 13/18，仅管理员渲染；04-K 无权限态隐藏；core 文件为裸图标 16 无行框、用户区前另有第二条分隔线，pages 12 屏为带行框版——M5 按 pages 行框 + core 顺序）· 用户区（头像 28 + 姓名 13/18 500 fg-1 + 角色 12/16 fg-3）。

**画布壳层顶栏内容**：
- 左侧：返回钮 32 · 面包屑 13/18 fg-3（`交易系统测试` / `场景编排` 或 `运行监控`，`/` 分隔）· 场景名 16/24 500（01：`混合压测`；02：运行号 `#4821` mono + 耗时「2 分 14 秒」/「已等待 12 秒」+ 状态胶囊 + 中性 tag「只读快照」）。
- 01 右侧：头像叠组 26（+2）· 只读 / 编辑 Segmented 92×30 · 校验 36 次按钮 · 运行 36 主按钮（▶）；场景名后：版本钮 30 高（mono v12 + 草稿 tag + chev）+ 保存态（6px ok 点 + 「已保存 14:02」12/16 fg-3；01-C 只读为「只读快照 · v12」）。
- 02 右侧：复制运行号 36 次按钮 · 打开场景 36 主按钮（02-B 失败态：重新运行；02-C 等待 Agent 槽位：取消排队 + 打开场景）· 只读快照 tag。

### 4.3 内容页壳层（03 工作台 + 04 列表与管理 12 块）

- 几何：侧栏 / 顶栏同 4.2（同一块玻璃侧栏 + 60 高玻璃顶栏）；内容区从 x272 起、顶 84，内边距 **28px 32px**，最大宽 **1360**，12 栏栅格；1440 宽下内容宽 **1092**（x304→1396）。
- 顶栏：`glass-60` + `glass-border` + `r-2xl` 16；面包屑 13/18 fg-3：`交易系统测试` / 页面名；**设计稿没有全局搜索框**；03 页顶栏右侧有头像叠组（林 周 陈 +2），04 页 12 块顶栏只有面包屑（两文件不一致，REVIEW C-06 / 待拍板 D-08；推荐取「纯面包屑」）。
- 页头：标题 24/32 600 fg-1 · 副标题 13/18 fg-3 · 唯一 accent 主按钮右对齐（h36 `r-md`，icon 15 + gap 6，14/22 500）；每块**恰好 1 个** accent 主按钮。
- 卡片：`surface` + `border` + `r-xl` 14；卡片内边距 16–20；表格容器 `surface` + `r-xl` 14 + 1px `border` + clip。

### 4.4 导航 IA（11 页）与真实路由

> REFINED §12 写的是不带项目的概念路径（`/scenes`、`/runs/:runId`、`/settings/keys` 等）；**真实路由以 `origin/dev` 为准**（`#499` 之后全部在 `/p/<项目>/…` 下）。两列对照如下，落地一律用「真实路由」列。

| # | 页面 | REFINED 概念路径 | 真实路由（origin/dev） | 壳层 | 画板 | 页面组件（现状） |
|---|---|---|---|---|---|---|
| 1 | 工作台 | `/` | `/p/$project`（`/p/$project/dashboard` 重定向到此） | 内容页 | 03-A · 03-B | `dashboard/Dashboard.tsx`（AppShell） |
| 2 | 场景列表 | `/scenes` | `/p/$project/orchestrations` | 内容页 | 04-A · 04-B | `_shell/orchestrations/index.tsx` |
| 3 | 场景编排 | `/scenes/:id` | `/p/$project/orchestrations/$id`（`?run=` `?node=` `?settings=focus`） | 画布壳层 | 01-A · 01-B · 01-C · 01-D | `editor/ScenarioEditor.tsx`（现状全屏、不带 AppShell） |
| 4 | 运行记录 | `/runs` | `/p/$project/runs` | 内容页 | 04-C · 04-D | `_shell/runs/index.tsx` |
| 5 | 运行监控 | `/runs/:runId` | `/p/$project/runs/$id`（`?view=` `?node=` `?tab=` `?at=`） | 画布壳层 | 02-A · 02-B · 02-C | `monitor/MonitorPage.tsx`（现状全屏、不带 AppShell） |
| 6 | Agent 管理 | `/agents` | `/p/$project/agents` | 内容页 | 04-E | `_shell/agents.tsx` |
| 7 | 节点包管理 | `/packages` | `/p/$project/packages` | 内容页 | 04-F | `_shell/packages.tsx` |
| 8 | 版本历史 | `/scenes/:id/versions` | `/p/$project/orchestrations/$id/versions` | 内容页 | 04-G | `_shell/orchestrations/$id_.versions.tsx` |
| 9 | 用户管理 | `/admin/users` | `/admin/users` | 内容页 | 04-H | `_shell/admin/users.tsx` |
| 10 | 项目密钥 | `/settings/keys` | `/p/$project/secrets` | 内容页 | 04-I · 04-J · 04-K | `_shell/secrets.tsx` |
| 11 | 开发文档 | `/docs` | `/docs`、`/docs/$page` | 内容页 | 04-L | `_shell/docs/{index,$page}.tsx` |

- **侧栏主导航 6 项 → 路由**：工作台 → `/p/$project` · 场景 → `/p/$project/orchestrations` · 运行 → `/p/$project/runs` · Agent → `/p/$project/agents` · 节点包 → `/p/$project/packages` · 文档 → `/docs`。
- **现状有、设计 11 页 IA 里没有的入口**（迁移缺口，见 REVIEW M-04）：飞书机器人 `/p/$project/feishu-bots`（现状 `navigation.ts` 第 6 项）、项目设置 `/p/$project/settings`、项目令牌 `/p/$project/tokens`、个人令牌 `/account/tokens`、系统状态 `/system`、登录 `/login`、初始化 `/setup`；以及旧地址重定向（`/`、`/agents`、`/feishu-bots`、`/packages`、`/runs`、`/runs/$id`、`/orchestrations/*`、`/projects/$project/secrets`、`/projects/$project/tokens`）——重定向保持，不是页面。
- **`/p/$project/…` 与顶层路由**：`/p/$project/…` 是唯一真页面；顶层旧地址只做重定向（`movedToProject` / `movedByIdToProject`），落地不得恢复成页面。项目无关的页面（`/docs`、`/system`、`/account/tokens`、`/admin/users`、`/login`、`/setup`）保持在顶层。
- **主题切换入口**：设计稿未定义（待拍板 D-01）。
- **导航文案**：REFINED §12 用「场景 / 运行 / Agent / 节点包 / 文档」；现状 `NAV_ITEMS` 用「场景编排 / 运行记录 / Agent 管理 / 节点包管理 / 开发文档」；页面内标题用「场景列表 / 运行记录 / Agent 管理 / 节点包管理 / 版本历史 / 用户管理 / 项目密钥 / 开发文档」（04 页画板标题）。侧栏短名以 REFINED §12 为准（待拍板 D-08）。

### 4.5 六状态语义与 7 标签映射

| token | 语义 | 形状 | 允许出现处 |
|---|---|---|---|
| `ok` | 成功 / 通过 / 已授权 | 实心圆点 8/6 · 胶囊 ✓ | 节点卡、胶囊、表格、检查项、保存态 6px 点 |
| `warn` | 重试 / 告警 / 高亮 | 实心圆点 · 胶囊 ⚠ | 节点卡、胶囊、表格、告警条 |
| `danger` | 失败 / 危险 / 销毁 | 实心圆点 · 胶囊 ✕ · 危险描边按钮 | 节点卡、胶囊、表格、危险按钮 / 危险确认 |
| `running` | 正在发生（运行中） | 实心圆点 + 光晕 + 2s 呼吸 · 胶囊圆点 · 流动虚线 2px · 呼吸外环 | 节点卡、胶囊、表格、运行中连线、运行监控 |
| `queued` | 排队中 / 等待 | 静止时钟环 1.5px · 胶囊 clock | 节点卡、胶囊、表格 |
| `skipped` | 已跳过 / 已取消 | 斜杠环 1.5px + 横杠 · 胶囊 ban | 节点卡、胶囊、表格 |

**词表 7 标签 → 6 token**：成功 → `ok`；失败 → `danger`；运行中 → `running`；排队中 → `queued`；已跳过 → `skipped`；已取消 → `skipped`；重试 / 告警 → `warn`。**`accent` 不是状态色**：它表示选择、主操作、链接与光标焦点。running 胶囊内 6px 点带光晕；running 节点选中时：`accent` 1.5px 描边（选择）+ running 点呼吸（运行），两者分工明确。

---

## 5. 组件规格

> 本节是文字版总则；每块的落位、尺寸与 node id 见 `pages-core.md` §1 / `pages-admin.md` §2 与各块正文。

### 5.1 焦点环（全站统一）

- 可聚焦元素 `:focus-visible` → 2px `focus` 外环，offset 2px（在元素外扩 4px 处画 r + 2 的环）；**0ms 立即出现 / 消失，不做过渡**。
- 输入类控件同时 `border-color: focus` + 3px `focus-halo`（22%）柔光环。
- 玻璃面内不做 offset 的用 2px 内描边。
- 禁用元素不可聚焦（无 tabindex / `aria-disabled`），不显示焦点环。
- 画板证据：core `7:446`「focus ring 2px · focus」（01-D）；pages `13:578`「focus-ring 2px focus · offset 2」（04-J）；refine 规范板 `35:123`（`sw-focus` 2px 样例）、`27:142` / `27:262`（focus / focus-halo 色样）。

### 5.2 按钮（高 36 · `r-md` 10 · padding 0 14 · 14/22 500 · 图标 15 + 6 间距）

| 类型 | 默认 | 悬浮 hover | 焦点 focus-visible | 禁用 disabled |
|---|---|---|---|---|
| 主按钮 Primary | 底 `accent` · 字 `accent-fg` | 底 `accent-hover` · 字 `accent-fg` | 同默认 + 2px `focus` 外环 | 底 `disabled-bg` · 边 `disabled-border` · 字 `disabled-fg` |
| 次按钮 Secondary | 底 `raised` · 边 `border-strong` · 字 `fg-1` | 底 `raised-2` · 边 `border-strong` · 字 `fg-1` | 同默认 + 焦点环 | `disabled-bg` / `disabled-border` / `disabled-fg` |
| 危险按钮 Danger（**描边，不用实心红**） | 透明底 · 边 `danger` · 字 `danger` | 底 `danger-bg` · 边 `danger` · 字 `danger` | 同默认 + 焦点环 | 透明底 · 边 `disabled-border` · 字 `disabled-fg` |
| 幽灵按钮 Ghost | 透明底 · 字 `fg-2` | 底 `hover-glass` · 字 `fg-1` | 同默认 + 焦点环 | 字 `disabled-fg` |

- 尺寸：小号高 30（`r-sm` 或 `r-md`，12/16 500）· 默认 36 · 大号 40（`r-lg`）。
- 图标按钮 32×32 `r-sm`（图标 16）· 工具条小图标钮 28×28 `r-sm`（关闭钮 28×28，icon 15 fg-2）。
- 禁用**不用整块 opacity .45**，改用 `disabled-bg` / `disabled-fg` / `disabled-border` 三 token。
- 每屏 / 每块恰好 1 个 accent 主按钮（01-A 顶栏「运行」与检查器「发起运行」同为 accent 的边界见待拍板 D-05）。

### 5.3 输入 / 下拉 / 搜索（高 36 · `r-md` 10 · 边 1px `border-field` · 内边距 12）

- 默认：底 `raised`（玻璃面板内亦同）· 字 `fg-1` 14/22 · 占位符 `fg-3` · 下拉 chev 14 `fg-3` 右侧 12。
- hover：底 `raised-2`。focus-visible：边 `focus` + 3px `focus-halo` 外晕。禁用：底 `disabled-bg` · 边 `disabled-border` · 字/图标 `disabled-fg` · 不响应指针。
- 等宽输入（URL / 数字 / 表达式）：Geist Mono 13/21，字色 `fg-1`；只读态「只读快照」用中性胶囊。
- 搜索框：左侧 search 图标 15 `fg-3` + 间距 8；占位符「搜索场景、运行、Agent…」；⌘K 命令面板输入行高 52，右侧 esc kbd。
- select（selectBox）：h36 `r-md` raised + `border-field`；内嵌标签 13/18 fg-3 + 值 14/22 500 fg-1；chev 14 fg-3；紧凑变体 label/value 13/18。
- 下拉菜单：玻璃（`glass-72` + blur 20）`r-lg` 12 · 内边距 6 · 菜单行 36（两行项 50）· 选中项 `selection` 底 + 右侧 ✓ `accent` · 分隔线 `glass-line` · 展开原点在触发器，−6px + scale .98→1（200ms ease-pop）。

### 5.4 Tabs / Segmented / chips / kbd / 头像 / 版本 tag

- **Tabs**：高 42；激活 14/22 500 `fg-1` + 2px `accent` 下划线（`r-pill` 端点，覆盖文字宽 + 4）；未激活 400 `fg-3`；底部分隔线 `border`；相邻 tab 间距 26；计数 mono 12/16 fg-3 +6。
- **Segmented**：高 30 · `r-sm` 8 · 底 `raised` · 边 `border` · 激活块 `selection`（内缩 2，高 24，`r-xs` 6）字 `fg-1` 500；未激活字 `fg-3` 400；项宽 54（112 宽两段：只读 / 编辑）。
- **Kind chip / tag**：高 20 · `r-xs` 6 · padding 0 6 · 12/16 400；未选 `raised` + `border` + `fg-2`；选中 `selection` + `accent-hover`。
- **筛选 chip（filterChip）**：高 32 `r-sm`；开：`selection` + 边 `accent` + 13/18 500 `accent-hover` + 计数 mono 12/16 `accent-hover`；关：`raised` + `border` + `fg-2` 400 + 计数 `fg-3`；padding 12；单选。
- **kbd**：高 22 · `r-xs` 6 · mono 12 · 底 `raised` · 边 `border-strong` · 字 `fg-2` · 左右 6；宽 = max(22, 文本 + 12)；侧栏 ⌘K 38×22。
- **头像**：26×26 圆（`r-pill`）· 叠放步进 20（叠 −6）· 2px `raised` 描边 · 单字 12/16 600；色对：`selection`/`accent-hover` · `ok-bg`/`ok` · `warn-bg`/`warn` · 计数 +2 用 `raised-2`/`fg-2`；侧栏用户头像 28。
- **版本 tag**：高 20 · `r-xs` 6 · 12/16 500 ·「草稿」`selection` + `accent-hover` ·「已发布」`raised` + `border` + `fg-2`。

### 5.5 状态胶囊与状态点

**胶囊（高 24 · `r-pill` · 12/16 500 · `-bg` 底 + 主色文字 + 11px 图标 · 左 8 右 10）**

| 胶囊 | 底 | 文字 / 图标 | 形状（前导） |
|---|---|---|---|
| 成功 | `ok-bg` | `ok` | ✓ check 11 |
| 重试（告警） | `warn-bg` | `warn` | ⚠ alert 11 |
| 失败 | `danger-bg` | `danger` | ✕ x 11 |
| 运行中 | `running-bg` | `running` | 6px 实心圆点带 `run-glow` 光晕（无图标） |
| 排队中 | `queued-bg` | `queued` | 静止时钟环 clock 11 |
| 已跳过（含「已取消」） | `skipped-bg` | `skipped` | 斜杠环 ban 11 |
| 中性：只读快照 / 当前账号 / 离线 | `raised` + `border` | `fg-2` | 无 / skipped 点（「离线」用中性胶囊 + skipped 点，不借 danger） |

- 角色胶囊（04-H）不属于状态胶囊：管理员 = `selection` + `accent-hover`；开发者 = `raised-2` + `fg-1`；只读 = `raised` + `border` + `fg-2`；均 h24 `r-pill` 12/16 500 padding 10。
- **状态点**：8px 用于节点卡（位于节点名左）与表格行；6px 用于胶囊、侧栏列表、保存态。形状：`ok` / `warn` / `danger` / `running` = 实心圆（仅 running 有 2s 呼吸 + 外环扩散，终态静止）；`queued` = 静止时钟环（1.5px 描边）；`skipped` = 斜杠环（1.5px 描边 + 中横杠）。终态一律静止。
- 词表 7 标签 → 6 token 见 §4.5；「已取消」归入 skipped 胶囊；「重试」归入 warn。

### 5.6 表格与分页

- 容器 `surface` · `r-xl` 14 · 1px `border` · clip；表头 36（meta 13/18 `fg-2`，无 500）；行 46 舒适 / 38 紧凑（body 14/22 `fg-1`）；行线 1px `border`，**末行不画**；悬浮行 `hover`，选中行 `selection` + 左侧 2px `accent` 竖条；单元左右内边距 16；行线 1px `border`。
- 运行号列 `accent-hover` mono 13/21 500（可点）；耗时 mono 13 `fg-1`；时间 mono 13 `fg-3`；状态列只用状态胶囊（高 24，表格中 y=11）；操作列链接 `accent-hover` 14/22。
- 分页：独立底卡 56 高（`surface` + `border` + `r-xl`），与表格间距 16；左「共 128 条运行 · 每页 20 条」meta `fg-3`（04 页画板用「每页 10 条 · 第 1–10 条」）；右按钮 30 高 `r-sm` 8：上一页 / 下一页 72×30（`raised` + `border`，字 `fg-2` 12）；页码 34×30（同底，mono 12 `fg-2`）；当前页 `accent` 实底 + `accent-fg` 500；省略号 `fg-3`；禁用页用 `disabled-bg` / `disabled-border` / `disabled-fg`。

### 5.7 菜单 / Toast / 折叠卡 / 代码块 / 空态 / 提示条

- **菜单**：`glass-72` + blur 20 + `glass-border` + 内高光 + `r-lg` 12 · 内边距 6 · min-width 264 · 行 min-height 36 padding 6 10 `r-xs` 6 · 两行项（标题 14/22 `fg-1` + 副文 12/16 `fg-3`）自然高 50 · hover `hover-glass` · 选中 `selection` + ✓ `accent` · 分组标签 12/16 `fg-3` 左 10 · 分隔线 `glass-line` 上下 5。
- **Toast**：玻璃胶囊卡片 300×46 `r-lg` 12 · `glass-72` + blur 20 + `glass-border` · 距底 28 居中 · 左侧 14 图标 `accent-hover` + 13/18 `fg-1` · 出现 200ms + translateY 8px→0，停留 2200ms，离场 150ms；hover 暂停计时；同屏 1 条（新条替换旧条）；`role="status" aria-live="polite"`。
- **折叠卡**：收起 44 高 `r-lg` 12 · `raised` + `border` · 头 14/22 500 `fg-1` · 左 chev 14（旋转 150ms）· 右侧计数胶囊 24；展开：头 44 + body（3×18 行，行距 8，底部内边距 12），切换只切 body 不重排面板。
- **代码块**：底 `sunk` · `r-md` 10 · 边 `border` · 内边距 12 · mono 13/21 · 不自动换行横向裁切（高 = 行数×21 + 24）；语法着色复用状态 token：键 `running` · 字符串 `ok` · 数字 `warn` · 注释 `fg-3` · 标点 `fg-2`（全部 ≥ 4.5 on sunk）；04-L 另有 cmd `fg-1`。
- **空态**：52px 图标气泡（`raised-2` + `border`，图标 20 `fg-3`）+ 标题 14/22 500 `fg-1`（04-B 为 16/24 500）「没有匹配的结果」+ 下一步 13/18 `fg-3` + 幽灵 / accent 文字按钮 30 高。不画插画；**不写「暂无数据」**，写「还没有运行记录」「还没有场景」+ 一句下一步。
- **提示条 notice**（04-H / 04-I）：1092×44 `r-lg` `raised` + `border`；icon 16 `accent-hover`；文本 13/18 `fg-2`。

### 5.8 Modal 与危险确认

- 遮罩 `scrim`（58%）；Modal 玻璃 `glass-72` + blur 20 + `glass-border` + **`r-2xl` 16**（pages 04-J `13:539` 640×344 为 16；core 01-D `7:391` 628×428 用了 `r-3xl` 18，见待拍板 D-04）+ `--shadow-modal`；内边距 20 / 24。
- 标题 16/24 500 `fg-1`；正文 13/18 `fg-2`；并排 diff 两列（本地 / 服务端）各 284 宽 `r-md` 10 `raised` + `border`；列头 12/16 500 `fg-3`；变更行 `selection` 底 + `accent-hover` mono 12；未变行 `fg-2`；行高 26。
- 主按钮 `accent` 实心（「保留我的更改」/「保存」）；次按钮 `raised` + `border-strong`（「采用服务端」/「取消」），**默认焦点在次按钮**；Esc 关闭；影响计数写正文第一行。
- 危险确认（吊销密钥 / 取消运行 / 删除节点）：`danger` 1px 描边 + `danger` 文字，hover `danger-bg`，**绝不用实心红**。
- 04-J 结构：icon bubble 36（`r-md` 10）+ 标题 + 说明 + 次按钮「取消」+ danger 描边「吊销密钥」；右上关闭钮 28×28。

### 5.9 滚动条

宽 10 · 拇指 `raised-2` · `r-pill` 999 · 轨道透明 · hover `border-strong`。

### 5.10 画布专用件

- **节点卡**：见 §4.2 表。首行 8px 状态点 + 节点名 14/22 500 + 右 kind chip 20；次行 mono 12 `fg-2`（耗时 · 尝试）+ 右节点包 mono 12 `fg-3`。
- **子流程框**：见 §4.2 表；容器 `surface`（实色，不是玻璃）。
- **连线与端口**：基线 `wire` 1.5px；运行中连线 `running` 2px 虚线流动（dash 6 6，900ms linear infinite）；圆角正交 Q 曲线弯角 r=10；端口圆点 6px（`fill` wire；选中 / 运行中 `accent` 或 `running`）；选中节点 `accent` 1.5px 描边 + `--shadow-sel`。
- **minimap**：160×104 `glass-72` `r-xl` 14；缩略 140×68：子流程框 `border-strong` @0.8、节点块 `border-strong` / `accent`、视口 `--mini-view-fill` 填充 + `accent` 描边；收起 44×40 `r-xl`。落地时 `renderMinimap()` 的 JS 字面量改 `var(--border-strong)` / `var(--accent)` / `var(--mini-view-fill)` / `var(--sel-glow)` / `var(--glow)`，删除原型里的 5 条覆盖规则（THEMES §11.2）。
- **检查器 Sheet**：400×780 `glass-72` `r-2xl` 16；头：icon 36 · 名称 16/24 500 · 副行 mono 12 `fg-3` · 状态胶囊 · ✕ 28 · tabs 三枚（配置 / 输入输出 / 运行，高 42，2px `accent` 下划线）· 字段 label 13/18 `fg-2` + 控件 36 宽 360 · 检查卡 360×126 `r-lg` 12 `raised` + `border` · 底部按钮 176×36 两枚（取消次 / 发起运行主）。非阻塞：可继续拖拽 / 点选其它节点，Esc 或 ✕ 收起。
- **命令面板**：520×712 `glass-72` `r-xl` 14；顶栏 52（search 18 `fg-3` + 输入 16/22 + esc kbd）· 列表 5 组 13 行（行高 36、组标 28 12/16 `fg-3`）· 选中行 `selection` + 2px `accent` 左条 · 行内图标 15 `fg-3` → 标题 14/22 `fg-1` + 副文 mono 12 `fg-3` + 快捷键 mono 12 `fg-3` 右对齐 · 底栏 40（↵ 打开 / ⌘↵ 重跑 / ⌘K 更多动作 / 右侧 13 项结果）· 上方分隔 `glass-line`。
- **日志抽屉与停读胶囊**（02）：日志区 `sunk` mono 13/21；实时日志默认跟随尾部；用户上滚即停读，底部浮出玻璃胶囊「↓ 回到最新」，点击恢复跟随；胶囊出现不遮挡最后一行（日志区底部留 44）；三态：跟随 / 停读 / 回到最新。日志抽屉 **720×280 `glass-72` `r-xl` 14**（core `7:785` / `7:1197` / `7:1597`，贴画布左下，距画布左 12 下 12）；「停读」胶囊 `r-pill`（`7:800`）。

### 5.11 图标

- 线性 1.5 描边（`sw-icon`）；尺寸 11 / 13 / 14 / 15 / 16 / 18 / 20（11 只用于状态胶囊前导图标）。按钮图标 15、导航图标 16、图标按钮 16、空态气泡图标 20、关闭钮 15。

---

## 6. 交互签名与动效

### 6.1 五条签名

1. **玻璃命令面板 ⌘K**：任意页面 ⌘K 呼出同一块玻璃面板（520×712，`scrim` 58% 压暗背景，blur 20 + 内高光）。搜索页面 / 场景 / 运行 / 动作；↑↓ 选择，↵ 打开，⌘↵ 重跑，⌘K 更多动作；Esc 关闭；无结果 → 空态。
2. **非阻塞玻璃检查器 Sheet**：画布选中节点时右侧浮出 400 宽玻璃 Sheet，不挤压画布；可继续拖拽、滚动、点选其它节点，Sheet 内容随选中即时切换（配置 / 输入输出 / 运行三 tab）；Esc 或 ✕ 收起。
3. **仅运行中有运动**：静止界面零装饰动画。只有 `running` 会动：状态点呼吸外环 + 进入运行中节点的连线流动虚线（`running`）。成功 / 失败 / 跳过 / 排队静止。
4. **停读日志 + 玻璃胶囊**：实时日志默认跟随尾部滚动；用户上滚即停读，底部浮出玻璃胶囊「↓ 回到最新」，点击恢复跟随；胶囊出现不遮挡最后一行（日志区底部留 44）。三态：跟随 / 停读 / 回到最新。
5. **保存态光点 + 并排 diff**：保存中版本按钮旁 6px 光点；完成变「已保存 14:02」。版本冲突 → Modal：本地 / 服务端并排 diff，变更行 `selection` 底 `accent-hover` 字，主按钮「保留我的更改」。

### 6.2 动效参数

| 参数 | 值 | 用途 |
|---|---|---|
| `--dur-fast` | 150ms | hover 底色、chevron 旋转 ±90°、focus halo 出现、菜单 / Toast 离场 |
| `--dur-base` | 200ms | 菜单与命令面板进入、Toast 上移进入、检查器开合、Tab 指示条滑动 |
| `--ease-pop` | `cubic-bezier(.175,.885,.32,1.1)` | 仅 scale / translate 进入：面板 .98→1、菜单 −6px→0（无反弹） |
| `--dur-flow` | 900ms linear infinite | 运行中连线的流动虚线（stroke-dashoffset）；静止连线无动画 |
| `--dur-breathe` | 2000ms ease-in-out infinite | 运行中状态点外环呼吸：`run-glow` 24% spread 0→3px→0 |
| `--dur-ring` | 2000ms ease-out infinite | 选中且运行中的节点外环：`sel-glow` 18% → 0（1.5px 描边起） |
| slide / enter | 8px · 12px | Toast translateY 8px→0；检查器 translateX 12px→0（opacity 0→1） |
| menu shift | −6px + scale .98→1 | 下拉菜单以触发器为原点展开；关闭 150ms 无位移 |
| toast hold | 2200ms + 离场 150ms | 自动消失；hover 暂停计时；同屏最多 1 条 |
| focus | 0ms（立即） | 键盘焦点环不做过渡 |

- 默认缓动 ease-out；只有 scale / translate 进入用 `--ease-pop`。
- 常量 `constants.motion` 里另有 `easeStand: "linear"`、`slideInOut: "12px"`、`paletteScale: "0.98"`、`ring: "2000ms ease-out infinite"`、`breathe: "2000ms ease-in-out infinite"`、`flow: "900ms linear infinite"`。
- `iris-themes.css` 的 `:root` 只定义了 `--dur-fast`、`--dur-base`、`--ease-pop`、`--dur-flow`、`--dur-breathe` 五个；`--dur-ring`、`--dur-breathe` 之外的 slide / shift / hold 需在实现里按上表补齐（见 REVIEW M-01）。

### 6.3 降级（与 §2.4 同一口径）

- `prefers-reduced-motion: reduce`：所有 animation / transition 0ms；状态点静止实心；连线无流动虚线（运行中连线改静态 running 实线 2px `sw-flow`）；关闭呼吸、外环、菜单位移、面板 scale；Toast 立即出现停留 4s。
- `prefers-reduced-transparency: reduce` / 无 backdrop-filter：玻璃底换 `raised-2` 实底，去 blur 与内透明；描边改 `border`；阴影降 `--shadow-card`；内高光保留；文字对比按实底复核 ≥ 4.5。
- `data-deco="low"`：去柔光、点阵、外发光、呼吸；选中只留内高光 + `accent` 描边；运行中连线静止实线；状态色与层级不变。

---

## 7. 可访问性

### 7.1 对比度底线（WCAG 2.2，实测；按 themes-1.1 由 `design-rules-themes.test.ts` 加③④ 逐值复算）

| 主题 | 文字最低（必需项） | 非文本最低 | accent-fg on accent | 色盲模拟 ΔE2000 最低（8 对 × protan / deutan） |
|---|---|---|---|---|
| **zinc**（默认） | `disabled-fg` on `hover` = **4.88**:1（全页必需项最低）；`danger` on `hover` 4.93；正文 `fg-3` on `selection` 5.81；玻璃最坏 `fg-3` on glass-60/selection 6.49；状态文字最坏 `skipped` on glass-60/selection 5.05 | `border-field` on `raised` 3.67 / `hover` 3.32（全底最低 `selection` 3.08）；`wire` on `selection` 3.08、on `raised` 3.67 | 19.06 | **13.83**（ok vs danger · deutan；全部 ≥ 10） |
| iris | `disabled-fg` on `raised-2` = **4.86**:1（全页必需项最低）；状态文字最坏 `skipped` on glass-60/selection 5.05；正文 `fg-3` on `selection` 5.08；`danger` on `hover` 6.04 | `border-field` on `raised-2` 3.25 / `selection` 3.04；`wire` on `raised-2` 3.25 / `selection` 3.04（`raised` 3.59、`sunk` 4.24） | 5.91 | **10.32**（accent vs running · deutan；protan 11.19，ok vs danger deutan 10.37；全部 ≥ 10，见 7.2） |
| aurora | `disabled-fg` on `raised-2` = **4.90**:1；正文 `fg-3` on `selection` 4.98（全页必需项最低）；`danger` on `hover` 5.11；状态文字最坏 `running` on glass-60/selection 5.25 | `border-field` on `raised-2` 3.52 / `selection` 3.34；`wire` on `selection` 3.14、on `raised-2` 3.31 | 10.72 | **14.37**（ok vs danger · deutan；全部 ≥ 10） |
| ember | 文字必检项最低 **4.88**（`fg-3` on `selection`）；`disabled-fg` on `hover` 5.13 / on `raised-2` 5.14；状态文字最坏 `skipped` on glass-60/selection 5.23 | `border-field` on `raised-2` 3.44 / `hover` 3.43 / `selection` 3.04；`wire` on `selection` 3.05、on `raised-2` 3.45（`raised` 3.80） | 8.50 | **12.88**（accent vs danger · deutan；全部 ≥ 10） |
| lime | `disabled-fg` on `raised-2` = **4.96**:1；状态文字最坏 `skipped` on glass-60/selection 5.05；正文 `fg-3` on `selection` 5.35 | `border-field` on `raised-2` 3.23 / `selection` 3.01；`wire` on `selection` 3.04、on `raised-2` 3.26（`raised` 3.65） | 13.38 | **10.72**（accent vs warn · deutan；全部 ≥ 10） |

- 门槛：正文 / 状态文字 ≥ 4.5:1；非文本（控件边、连线、图表线、焦点环）≥ 3:1；禁用文字 ≥ 4.5:1；色盲模拟 8 对 ΔE2000 ≥ 10（5 套主题全部达标，无例外 / 无白名单，见 7.2）。
- 玻璃按**最坏合成 / 回退实底**验证：glass-72 over `raised-2` / `selection`；回退 = `raised-2` 实底。
- 全部底逐条达标（#1425 清零）：`design-rules-themes.test.ts` 加③ 的「全部底逐条达标」对 5 套主题 × 每条检查 × 每个底（含 `selection` / `hover` / 玻璃）都要求 ≥ 门槛，低于门槛的组合为空——原 `KNOWN_CONTRAST_GAPS` 登记表已删除。
- zinc 关键值（默认主题，`scheme-4/iris-scheme-4.md` §3 的 themes-1.1 复算）：raised-2 上 `fg-1` 15.92 / `fg-2` 11.24 / `fg-3` 6.48；accent-fg on accent 19.06、on accent-hover 15.68；accent-hover on selection 11.74；状态 on 自己 `-bg`：ok 8.54 · warn 11.65 · danger 5.32 · running 5.19 · queued 6.63 · skipped 5.54；`fg-3` on selection 5.81、on glass-60/selection 6.49；`border-field` on raised 3.67 / raised-2 3.44 / selection 3.08；`wire` on sunk 4.22 / surface 3.90 / selection 3.08；selection 上 `fg-1` 14.27、`disabled-fg` 4.53、`skipped` 4.53、`danger` 4.57；`disabled-fg` on disabled-bg 5.17 / on raised-2 5.05。
- iris 关键值：bg 上 fg-1 17.61 / fg-2 10.88 / fg-3 6.91；raised-2 13.85 / 8.56 / 5.44；selection 12.95 / 8.00 / 5.08；glass-72 over raised-2 14.89 / 9.20 / 5.84；glass-60 over bg 16.32 / 10.09 / 6.41；状态 on `-bg`：ok 8.68 · warn 8.58 · danger 6.16 · running 6.91 · queued 6.15 · skipped 5.48；accent-fg on accent 5.91 / on accent-hover 8.27；accent-hover on selection 6.08；focus on bg 8.27；disabled-fg on disabled-bg 5.53 / on raised-2 4.86 / on selection 4.54；wire on sunk 4.24 / surface 3.89 / raised 3.59 / raised-2 3.25 / selection 3.04；border-field on raised 3.59 / raised-2 3.25 / selection 3.04；回退 raised-2：fg 13.85 / 8.56 / 5.44、skipped 4.86。
- **禁止**：iris 下 `fg-3` on glass-72 over accent = 3.85 ✗、over running = 3.48 ✗ → 玻璃下禁止 accent / 状态实底大色块经过（zinc 同规则，其数值见 scheme-4 §3）。

### 7.2 色盲 ΔE（5 套全部 ≥ 10，无白名单）

- 8 对状态色 / 强调色两两在 protan / deutan 模拟下算 OKLab ΔE2000（先按 Machado 2009 模拟色盲，再算 CIEDE2000）：**5 套主题 × 8 对 × 2 种模拟共 80 项全部 ≥ 10**，`CVD_WHITELIST` 已删除（#1425，themes-1.1）。
- 贴线的几项（仍在门槛之上）：iris `accent` vs `running` deutan **10.32** / protan 11.19、`ok` vs `danger` deutan 10.37、`ok` vs `warn` protan 12.47；lime `accent` vs `warn` deutan 10.72；ember `accent` vs `danger` deutan 12.88；zinc `ok` vs `danger` deutan 13.83；aurora `ok` vs `danger` deutan 14.37。
- themes-1.0 的 iris 旧值曾低于 10（`ok` vs `danger` deutan 4.13、`accent` vs `running` deutan 6.93 / protan 8.49、`ok` vs `warn` protan 8.16）；themes-1.1 微调 iris 的 `accent` / `running` / `ok` / `danger` 后全部过线，测试保留这组旧色值作为反例（证明旧值会被拦）。
- **非颜色冗余**（即使 ΔE 已过线仍保留）：
  - 状态永远「形状 + 颜色 + 文字」三重编码：胶囊 = 前导图标（✓ / ⚠ / ✕ / 圆点 / 时钟 / 斜杠）+ 中文短名（成功 / 重试 / 失败 / 运行中 / 排队中 / 已跳过）；状态点 = 形状（实心圆 / 静止时钟环 / 斜杠环）+ 仅 running 有呼吸动画。
  - `accent` 与 `running` 分工不靠色相区分：accent = 块与线（实底主按钮、选中 1.5px 环、2px 下划线、2px 左条、选中行 `selection`）；running = 圆点、流动虚线、呼吸与运行中胶囊。
  - 表格状态列只用状态胶囊（图标 + 文字），不单独用色点。
- **节点卡状态点**（REVIEW A-05 / 待拍板 D-09）：节点卡上的 8px 状态点对 `ok` / `warn` / `danger` 同为实心圆，只靠颜色区分；themes-1.1 下三者两两 ΔE 已 ≥ 10，但节点卡仍须带可访问名称（含状态文字，如 `aria-label="写入报告 · 失败"`），检查器 / 表格 / 日志里状态以胶囊（图标 + 文字）出现。是否给节点卡状态点加形状区分列入待拍板 D-09。

### 7.3 焦点可见

- 键盘 `:focus-visible` 才显示：2px `focus` 外环，offset 2（向外 4px），0ms 无过渡；输入类同时 `border-color: focus` + 3px `focus-halo` 22% 柔光环；玻璃面内 2px 内描边。
- 焦点色对各主题背景 ≥ 3:1（iris：focus on bg 8.27；zinc：focus on bg 19.06；其余见各方案文档）。
- 禁用元素不可聚焦；Modal 默认焦点在次按钮（危险确认不默认聚焦危险按钮）；Esc 关闭。

### 7.4 状态不只靠颜色

- 见 §4.5 与 §7.2：7 标签 → 6 token；胶囊三重编码；「离线」用中性胶囊 + skipped 点（不借 danger）；「已取消」归 skipped；危险操作只用 danger 描边 + 文字，不用实心红。

### 7.5 降级与偏好（已定义 / 缺口）

- **已定义**：`prefers-reduced-motion: reduce`、`prefers-reduced-transparency: reduce`、`@supports not (backdrop-filter)`、`data-deco="low"` —— 契约 REFINED §6 / §10.3 与原型 `iris-theme-switcher.html` 有完整规则；`iris-themes.json` 的 `constants.reduced` 有文字版；`iris-themes.css` **没有**这些规则（M-01，M5 必须补进产品样式）。
- **缺口**：`prefers-contrast: more` 与 `forced-colors: active` 在 Iris 契约、主题包、原型里都没有定义；现状 `apps/web` 的 `tokens.css`（`@media (prefers-contrast: more)` 块）与 `app.css`（`forced-colors` 块）有旧体系的实现。落地前需拍板：沿用现状思路映射到 Iris token（建议：提高 `border` / `border-strong` / `border-field`、`fg-3` → `fg-2`、连线与端口提亮），或明确不支持（REVIEW A-01 / 待拍板 D-06）。
- 最小字号 12px；`fg-3` 只用于元信息，不用于正文。


### 7.6 键盘与焦点顺序（评审补充规则；画板未出，按 REFINED 交互稿归纳）

- **Tab 顺序**：侧栏（项目切换 → 主导航 → 收藏 → 底部 ⌘K / 管理入口 → 用户区）→ 顶栏（返回 → 场景名 / 版本钮 → Segmented → 校验 → 运行）→ 主内容（页头主按钮 → 筛选 → 表格 / 画布节点按阅读顺序）→ 检查器 → minimap。收起态只保留可见控件在顺序内。
- **画布**：节点卡可聚焦（`tabindex=0`，`:focus-visible` 焦点环同 §7.3）；Enter 打开检查器；Esc 关闭检查器 / 命令面板 / 菜单并把焦点还给触发元素；minimap 收起钮可键控。
- **浮层**：Modal 打开时焦点移入并 **focus trap**（Tab 在浮层内循环），关闭后焦点回到触发按钮；命令面板 `⌘K` / `Ctrl+K` 打开，`↑↓` 移动选中行，`↵` 打开，`⌘↵` 重跑，`Esc` 关闭；菜单 `↑↓` + `Esc`；Toast 不抢焦点（`aria-live="polite"`）。
- **可见性**：`:focus-visible` 才显示焦点环（§7.3）；禁用元素不可聚焦（`disabled` 而非仅 `aria-disabled`）；跳转链接「跳到主内容」为首个可聚焦元素。
- **状态**：`aria-current="page"` 用于侧栏当前项；状态胶囊 / 状态点有 `aria-label`（非颜色单通道，见 §7.4）。

---

## 8. 实现映射（`apps/web`）

> 目标仓库 `sfly`，基线 `origin/dev` @ `16cf3a176`。本节是「设计规格 → 代码」的落地约定；完整迁移缺口与问题见 `REVIEW.md` §4–§6。

### 8.1 现状与目标（一页对照）

| 维度 | 现状（origin/dev） | 目标（本规格） |
|---|---|---|
| Token 体系 | 三层：`--base-*`（16–51 行）→ 语义层（57–113 行）→ 画布层（180–310 行）+ shadcn 映射（162–177 行） | 单层：`iris-themes.css` 的 65 个变量（46 色 + 4 效果色 + 15 float）+ 主题字面量；`--<token>` 与 Figma 变量同名 |
| 主题 | 仅一套暗色；`@media (prefers-contrast: more)` 块（315–336 行） | 5 套主题（`<html data-theme>`），默认 zinc；对比度偏好见 A-01 |
| 字体 | IBM Plex Sans（`@fontsource/ibm-plex-sans`）+ JetBrains Mono（`@fontsource/jetbrains-mono`），`apps/web/src/styles/fonts.css` | Geist + Noto Sans SC + Geist Mono（需新引入字体包，见 M-07 / D-10） |
| 字号 | `--text-2xs` 11/16 · xs 12/18 · sm 13/20 · base 14/20 · lg 16/24 · 2xl 22/28 | 10 级 12/16 … 28/34（§3.2）；最小 12px |
| 圆角 | `--radius-sm` 4 · md 6 · lg 8 · xl 12 · 2xl 20（仅批注） | `--r-xs` 6 · sm 8 · md 10 · lg 12 · xl 14 · 2xl 16 · 3xl 18 · pill 999 |
| 壳层 | 侧栏 208（折叠 56）+ 顶栏 48，贴边 `bg-surface` + 右边框 | 悬浮玻璃侧栏 248（收起 68）+ 顶栏 60，12px 外留白，`glass-72` / `glass-60` |
| 导航 | `navigation.ts` 7 项（含飞书机器人）；无侧栏底部入口 | 6 项（工作台 / 场景 / 运行 / Agent / 节点包 / 文档）+ 底部命令面板 / 用户管理 / 项目密钥 / 用户区 |
| 状态 | `StatusKind` 9 种：ok / running / failed / warn / pending / queued / skipped / cancelled / stopped | 6 个状态 token（ok / warn / danger / running / queued / skipped）+ 7 标签映射（§4.5） |
| 规则测试 | `design-rules.test.ts` 751 行，守护旧 token 名 / 旧圆角 / 旧状态 | 改写守护新 token、5 套对比度、主题切换、降级规则（§8.7） |
| 截图基线 | `apps/web/e2e/__screenshots__` 131 个文件 | 分批更新（§8.8） |

### 8.2 落地文件与命名

- **token 文件**：以 `iris-themes.css` 为唯一来源，落到 `apps/web/src/styles/iris-themes.css`（原样拷贝；`:root` + 4 个 `[data-theme]` 覆盖块）；`tokens.css` 里旧的 token 定义全部移除，只保留（临时）未迁移的旧别名并加 `/* TODO(M5): 迁移 */` 注释，禁止长期共存。
- **命名**：CSS 变量 = `--<Figma 变量名>`（`--bg`、`--raised-2`、`--glass-72`、`--r-md`、`--sw-focus` …）；Tailwind 工具类用 `@theme inline` 映射（§8.4）。不得另起别名（如 `--color-surface-1`）。
- **主题字面量**：`--glow-0`、`--logo-hi`、`--board-inset`、`--shadow-glass-fallback`、`--mini-view-fill`、`--shadow-card/menu/glass/modal/sel/run` 全部来自 `iris-themes.css`，新代码不写死阴影墨色或渐变终点。
- **降级规则**：`iris-themes.css` 不含降级规则；在 `apps/web/src/styles/app.css`（或新建 `degrade.css`）按 §2.4 / §6.3 写 `@media (prefers-reduced-motion: reduce)`、`@media (prefers-reduced-transparency: reduce)`、`@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))`、`[data-deco="low"]` 四组规则（M-01）。
- **冲突提醒**：旧 `tokens.css` 第 172 行 shadcn 映射 `--accent: var(--raised-2)` 与 Iris 的 `--accent`（主操作色）**同名冲突**；旧 `--accent-foreground` 与 Iris `--accent-fg` 语义也不同。迁移时必须先处理（shadcn 的 `--accent` 改名 `--ui-accent` 或直接映射到 `--selection` / `--raised-2`），否则 `bg-accent`、`text-accent-foreground` 会全站串色。

### 8.3 旧 token → Iris token 映射（`apps/web/src/styles/tokens.css`，行号 = origin/dev 文件）


本节把 `origin/dev` 的 `apps/web/src/styles/tokens.css`（338 行）旧三层 token 映射到 Iris。**完整逐行映射表（含旧文件行号）在 `REVIEW.md` §4.1（权威，与本规格同一份）**；这里只给结论。

| 类型 | 条数 | 含义 | 例子 |
|---|---|---|---|
| 一对一 | 11 | 同名或近义直接替换（值随主题变） | `bg`→`bg`、`raised-2`→`raised-2`、`fg-1..3`→同名、`border`→`border` |
| 改名 | 30 | 换名 + 换值 | `--primary*`→`accent`/`accent-hover`/`accent-fg`；`--border-control`→`border-field`；`--ok-soft`→`ok-bg`；`--pending`→`queued`；`--cancelled`→`skipped`；`--selected-bg`→`selection`；`--ring`→`focus`；`--input`→`border-field`；`--canvas-port`/`--canvas-edge`→`wire`；`--sidebar-width` 208→248、`--sidebar-width-collapsed` 56→68、`--topbar-height` 48→60 |
| 拆分 | 3 | 一个旧 token 拆到多个新 token | `--signal`→`running` / `focus` / `accent`；`--signal-fg`→`accent-hover` / `running`；`--selected-ring`→`focus-halo` / `sel-glow` |
| 无对应 | 16 | 新体系没有：删除，或待拍板 D-07 | `--base-*`、`--track`、`--border-soft`、`--*-line`、`--stopped`、`--*-fill`、`--log-*`、`--chart-*`、`--canvas-annotation-*`、`--elevation-*`、`--motion-*`、`prefers-contrast` 块 |
| 改名（冲突） | 1 | 同名不同义，必须先改名 | shadcn `--accent`（= `raised-2`）与 Iris `--accent` 冲突 → 改 `--ui-accent`；`--accent-foreground` → `--ui-accent-foreground` |

**最关键的 6 条**：① `--accent` 同名冲突（tokens.css:172）；② `--ring: var(--signal)` → `focus`（:176）；③ `--input` → `border-field`（:175）；④ 状态 9 种 → 6 token（`failed`→`danger`、`pending`→`queued`、`cancelled`→`skipped`、`stopped` 待 D-07）；⑤ 壳层 208/56/48 → 248/68/60（:157–159）；⑥ 字体 IBM Plex Sans / JetBrains Mono → Geist / Noto Sans SC / Geist Mono（§3.1）。

**Iris 新增（旧体系没有）**：`glass` · `border-field` · `focus` · `accent-hover` · `accent-fg` · `selection` · `hover` · `running` / `running-bg` · `queued` / `queued-bg` · `skipped-bg` · `wire` · `glass-72` · `glass-60` · `glass-border` · `glass-line` · `hairline` · `dot-grid` · `glow` · `sel-glow` · `run-glow` · `focus-halo` · `disabled-bg` · `disabled-fg` · `disabled-border` · `hover-glass` · `sel-glow-strong` · `run-glow-strong` · `danger-glow` · `danger-glow-strong` · `r-xs…r-pill`（8）· `sw-hair…sw-dot`（7）· `--shadow-*` · `--dur-*` · `--ease-pop` · 主题字面量 9 个。

**删除 / 保留清单**：
- 删除（迁移完成后）：`--base-*`、`--inset`、`--track`、`--border-soft`、`--signal*`、`--selected*`、`--selection-bg`、`--*-line`、`--warn-fg`、`--danger-fg`、`--cancelled`、`--stopped`、`--*-fill`、`--log-*`、`--elevation-*`、`--motion-*`、`--pulse-period`、`--scrollbar-*`、`--sidebar-width*`、`--topbar-height`、`--canvas-*`（除保留项）、`--annotation-*`。
- 保留（待拍板 D-07 决定去留）：`--chart-1..4` / `--chart-grid`（图表）；`--*-fill`（状态区域）；`--canvas-annotation-*` 与 `[data-annotation-color]`（批注）；`--canvas-edge-travelled` / `--canvas-edge-ahead` / `--canvas-run-done-*`（连线与运行完成区）。保留期间这些 token 不随主题切换（仍是旧值），需在 issue 里明确「暂时保持现状」。

### 8.4 Tailwind v4 映射（`apps/web/src/styles/app.css` 的 `@theme inline`）

```css
@theme inline {
  /* 颜色：token 名 → 工具类（bg-bg / bg-surface / text-fg-1 / border-border …） */
  --color-bg: var(--bg);
  --color-surface: var(--surface);
  --color-raised: var(--raised);
  --color-raised-2: var(--raised-2);
  --color-sunk: var(--sunk);
  --color-glass: var(--glass);
  --color-border: var(--border);
  --color-border-strong: var(--border-strong);
  --color-border-field: var(--border-field);
  --color-fg-1: var(--fg-1);
  --color-fg-2: var(--fg-2);
  --color-fg-3: var(--fg-3);
  --color-accent: var(--accent);
  --color-accent-hover: var(--accent-hover);
  --color-accent-fg: var(--accent-fg);
  --color-selection: var(--selection);
  --color-hover: var(--hover);
  --color-focus: var(--focus);
  --color-ok: var(--ok); --color-ok-bg: var(--ok-bg);
  --color-warn: var(--warn); --color-warn-bg: var(--warn-bg);
  --color-danger: var(--danger); --color-danger-bg: var(--danger-bg);
  --color-running: var(--running); --color-running-bg: var(--running-bg);
  --color-queued: var(--queued); --color-queued-bg: var(--queued-bg);
  --color-skipped: var(--skipped); --color-skipped-bg: var(--skipped-bg);
  --color-wire: var(--wire);
  --color-glass-72: var(--glass-72); --color-glass-60: var(--glass-60);
  --color-glass-border: var(--glass-border); --color-glass-line: var(--glass-line);
  --color-hairline: var(--hairline); --color-dot-grid: var(--dot-grid);
  --color-glow: var(--glow); --color-sel-glow: var(--sel-glow); --color-run-glow: var(--run-glow);
  --color-scrim: var(--scrim); --color-focus-halo: var(--focus-halo);
  --color-disabled-bg: var(--disabled-bg); --color-disabled-fg: var(--disabled-fg); --color-disabled-border: var(--disabled-border);
  --color-hover-glass: var(--hover-glass);
  /* 圆角：rounded-xs … rounded-pill */
  --radius-xs: var(--r-xs); --radius-sm: var(--r-sm); --radius-md: var(--r-md); --radius-lg: var(--r-lg);
  --radius-xl: var(--r-xl); --radius-2xl: var(--r-2xl); --radius-3xl: var(--r-3xl); --radius-pill: var(--r-pill);
  /* 阴影 */
  --shadow-card: var(--shadow-card); --shadow-menu: var(--shadow-menu); --shadow-glass: var(--shadow-glass);
  --shadow-modal: var(--shadow-modal); --shadow-sel: var(--shadow-sel); --shadow-run: var(--shadow-run);
  /* 字体与动效 */
  --font-sans: var(--font-sans); --font-mono: var(--font-mono);
  --ease-pop: var(--ease-pop);
}
```

- 颜色工具类直接用 token 名（`bg-surface`、`text-fg-1`、`border-border`）；**不要**再建第二套语义名。
- `--color-white`（旧映射 `var(--primary)`）：改为 `var(--accent-fg)`（主按钮文字）或直接删掉、按用途写 `text-accent-fg` / `text-fg-1`。
- 字号：`--text-caption: 0.75rem; --text-caption--line-height: 1rem;` … 按 §3.2 的 10 级建 `text-caption` / `text-meta` / `text-mono` / `text-mono-sm` / `text-body` / `text-body-strong` / `text-lead` / `text-section` / `text-title` / `text-hero`（字重与字距按表；`tracking-title` 只用于纯拉丁）。旧的 `text-2xs`（11px）删除。
- 禁用：不要用 `opacity-40`；用 `bg-disabled-bg` / `text-disabled-fg` / `border-disabled-border`。

### 8.5 `data-theme` 挂载与持久化

- 属性挂在 `<html>`（`document.documentElement.dataset.theme`），合法值 `zinc`（或删除属性）/ `iris` / `aurora` / `ember` / `lime`；非法值不写。
- 防闪烁：在 `index.html` `<head>` 内联一小段启动脚本（在任何样式生效前）读取持久化值并写 `data-theme`；无持久化值时保持无属性（zinc）。
- `:root { color-scheme: dark; }`（五套都是深色）。
- 持久化：待拍板 D-02（建议：登录用户存账号偏好、未登录存 `localStorage`；键名 `sfly.theme`）。无论哪种，切换即时生效、不需要重载样式表。
- 切换只改颜色：`data-theme` 变化不得影响 `--r-*` / `--sw-*` / 字体 / 动效（这些只在 `:root` 定义）。

### 8.6 JS / 组件里的字面量

| 位置（origin/dev） | 现状 | 目标 |
|---|---|---|
| `renderMinimap()`（原型 `iris-theme-switcher.html`；产品对应 minimap 组件） | JS 写死 `#3E3E5A`、`#8F80FF`、`rgba(143,128,255,.08)`，靠 5 条 CSS 覆盖规则改色 | 改成 `var(--border-strong)` / `var(--accent)` / `var(--mini-view-fill)` / `var(--sel-glow)` / `var(--glow)`；删除覆盖规则（THEMES §11.2） |
| `components/status.tsx` `StatusKind` | 9 种：ok / running / failed / warn / pending / queued / skipped / cancelled / stopped；marks disc / ring-dot / diamond / triangle / ring / half / slashed / dashed / square | 6 个状态 token：ok / warn / danger / running / queued / skipped；形状按 §5.5（running 圆点 + 呼吸、queued 时钟环、skipped 斜杠环、ok/warn/danger 胶囊图标 ✓/⚠/✕）；`failed` → danger；`pending` → queued；`cancelled` → skipped；`stopped` → 待拍板 D-07 |
| `components/status.tsx` 文案 | `RUN_STATUS_LABEL` / `NODE_STATUS` 来自 `#/lib/copy` | 词表 7 标签（§4.5）；「已取消」显示 skipped 胶囊 |
| 图表（若有 canvas 绘制） | 读取 `--chart-*` | 待拍板 D-07；未拍板前保持旧值、不随主题变 |
| 批注（annotation） | `[data-annotation-color]` + 12 个 oklch 变量 | 待拍板 D-07 |

### 8.7 `design-rules.test.ts` 要改 / 要加的检查

**改（旧规则守护旧体系，需重写）**

| 现规则（751 行版） | 问题 | 新规则 |
|---|---|---|
| 组件里不写色值 | 仍需要，但 token 名变了 | 保留；白名单改为 `var(--<iris-token>)` 与 Tailwind token 工具类 |
| `text-skipped` 只允许在 `status.tsx` | 新体系状态色有 6 个 | 状态色文字 `text-(ok|warn|danger|running|queued|skipped)` 只允许在 `components/status.tsx`（胶囊组件） |
| `text-(warn|signal|danger)` 只允许在 `status.tsx` | `signal` 不存在了 | 并入上一条；删除 `signal` |
| `fg-1..3` on `bg..raised-2` ≥ 4.5 | 只算了一套 | 改为读 `iris-themes.json`，5 套 × 全部允许表面（含 `selection` / `hover` / 玻璃最坏合成 / 回退 `raised-2`）≥ 4.5 |
| 状态线 ≥ 3:1、软底 1.1–1.2 | 旧 `-line` / `-soft` 没了 | 改为：状态色 on 自己 `-bg` ≥ 4.5；`border-field` / `wire` on 全部底 ≥ 3（themes-1.1 起 `wire` 在 raised-2 / selection 上也 ≥ 3，不再有白名单） |
| `border-control` / `canvas-port` / `scrollbar-thumb` ≥ 3 | 改名 | `border-field` on `raised` / `raised-2` ≥ 3；`scrollbar-thumb` = `raised-2` on `surface` ≥ 3；`focus` on 各底 ≥ 3 |
| 图表线 ≥ 3 & ΔE ≥ 7 | 图表未入 Iris | 待 D-07；暂时保留旧断言并标 `skip` 原因 |
| `selection-bg` 上 `fg-1` ≥ 4.5 | 改名 | `selection` 上 `fg-1` ≥ 4.5（5 套） |
| 实底按钮文字 ≥ 4.5（primary、danger-solid） | 危险按钮不再实心红 | 主按钮 `accent-fg` on `accent` ≥ 4.5（5 套）；危险按钮为描边，检查 `danger` on 底 ≥ 4.5 |
| `text-2xs` 不与汉字同用（11px） | 最小 12px | 删除 `text-2xs`；新规则：不得出现 < 12px 的字号 |
| 圆角任意值只允许 2px | 新 8 档 | `rounded-*` 只用 `--r-*` 工具类；任意值 `rounded-[…]` 只允许 `var(--r-*)`（不再允许字面 2px） |
| `STATUS`：唯一 mark、仅 running pulse、watch == area.tall、状态文字 ≥ 4.5 且 tone ≥ 3 | 9 种 → 6 种 | 改为 6 token × 5 主题；仅 `running` 有动画；`queued` / `skipped` 静止 |
| 批注 6 色对比度与 3 层亮度 | 批注未入 Iris | 待 D-07；暂保留并标注 |
| LINE_RULES：禁用默认色名、shadcn 色名 → token | 需要新 token 名 | 保留并更新映射；新增禁止 `--accent` 被 shadcn 占用 |
| LINE_RULES：shadcn shadow tiers | 新 6 档阴影 | 改为只允许 `shadow-card/menu/glass/modal/sel/run` |
| LINE_RULES：状态区域色用 `-fill` 不用 `/opacity` | `-fill` 未入 Iris | 待 D-07 |
| LINE_RULES：`canvas-subflow` 只在 subflow 用 | 子流程改用 `surface` | 删除（或改为禁止 `canvas-subflow`） |
| LINE_RULES：禁止零偏移彩色 glow `shadow-[0_0_0…var(--signal|ok|…)]` | 新体系允许 `--shadow-sel` / `--shadow-run` | 改为：禁止任意 `shadow-[0_0_0…]`；彩色光晕只允许 `shadow-sel` / `shadow-run` / `focus-halo` / `glow` 变量 |
| LINE_RULES：**禁用一律 opacity-40** | 新体系禁用用三 token | 改为：禁止用 `opacity-*` 表达禁用；必须 `disabled-bg` / `disabled-fg` / `disabled-border` |
| LINE_RULES：`wrap-anywhere` 不 `break-all` | 保留 | 保留 |
| LINE_RULES：`animate-*` 只允许 pulse / spin / none | 新动画 flow / breathe / ring | 改为只允许 `animate-pulse` / `animate-spin` / `animate-flow` / `animate-breathe` / `animate-ring` / `none`；且 `flow` / `breathe` / `ring` 只用于 `running` 态元素 |
| LINE_RULES：duration 数字禁止、`ease-(linear|in-out|[)` 禁止 | 新动效有 `linear`（flow） | 改为只允许 `duration-fast` / `duration-base` / `duration-flow` / `duration-breathe` / `duration-ring` 与 `ease-pop` / 默认 ease-out；`ease-linear` 只允许 flow |
| LINE_RULES：lucide 图标只 3 / 3.5 / 4（12/14/16） | 新图标尺寸 11/13/14/15/16/18/20 | 改为允许 11/13/14/15/16/18/20（`size-*` 或 `width/height`），画布 em 例外保留 |
| LINE_RULES：queryKey 只能经 `queryKey()`；`refetchInterval` 只能命名常量 | 与视觉无关 | 保留 |

**加（新体系需要的新检查）**

1. **主题完整性**：`iris-themes.json` 的 5 套 × 46 色 + 4 效果色 + 15 float 与 `iris-themes.css` 的 `:root` / 4 个 `[data-theme]` 块逐值一致（生成器 + 测试双重）。
2. **主题切换**：`data-theme` 只改颜色——`--r-*` / `--sw-*` / 字体 / 动效变量在各主题下相同；非法 `data-theme` 值解析为 zinc；`data-theme="zinc"` 与无属性等价。
3. **5 套对比度**：文字 ≥ 4.5（含玻璃最坏合成 / 回退实底）；非文本 ≥ 3；禁用文字 ≥ 4.5；`accent-fg` on `accent` / `accent-hover` ≥ 4.5。
4. **色盲 ΔE**：8 对 × protan / deutan × 5 套全部 ≥ 10（themes-1.1 起无白名单；#1425 清掉了 iris 的 3 对例外，测试保留旧色值反例，证明旧值会被拦）。
5. **真 alpha**：带 alpha 的 token 必须是 `rgba()` 且 alpha < 1；禁止在绑定 token 的元素上用 `opacity-*` 表达透明度；禁止 `color-mix` 现算 token。
6. **降级规则存在**：`app.css`（或 `degrade.css`）必须含 `prefers-reduced-motion: reduce`、`prefers-reduced-transparency: reduce`、`@supports not (… backdrop-filter …)`、`[data-deco="low"]` 四个选择器，并断言 reduced-motion 下 animation/transition 为 0ms。
7. **焦点**：全局 `:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }`；`outline-none` 只允许在 `components/ui`；禁止对 `:focus-visible` 写 transition。
8. **禁用态**：组件源码不得用 `opacity-40` / `disabled:opacity-*`；必须三 token。
9. **状态词表**：源码中状态文字只能是 7 标签（成功 / 失败 / 运行中 / 排队中 / 已跳过 / 已取消 / 重试）；`accent` 不得用作状态色（`text-accent` 只能出现在按钮 / 链接 / 选中）。
10. **阴影档位**：只允许 6 档 `--shadow-*`；禁止 `shadow-[…]` 任意值。
11. **主题字面量**：源码不得出现 `rgba(0,0,0` 字面阴影墨色（应引用 `--shadow-*`）。

### 8.8 e2e 钩子、截图基线与字体

- **不得破坏的钩子**：`data-node-id`（批注相关 spec：`annotation-bands`、`annotation-follow`、`annotation-from-selection`、`add-node-entries` 等大量使用）、既有 `data-testid` / `aria-label` / 角色名、路由路径与 query（`?run=`、`?node=`、`?tab=`、`?view=`、`?at=`、`?settings=focus`）、重定向（`/` → `/p/$project/…`）。组件重写时钩子原样保留，改由新组件透传。
- **截图基线**：`apps/web/e2e/__screenshots__` 131 个文件；按 issue 分批更新（token 基础不更新截图；壳层 PR 更新壳层相关；每页 PR 只更新该页的），命令 `pnpm test:e2e:docker --update-snapshots`（README：截图在 docker 里生成，含 Noto Sans SC 中文字体）。**禁止**一次性全量重录；每个 PR 的截图 diff 必须人工过目（旧基线 = 旧皮肤，变化是预期的）。
- **字体**：docker 与本地需装 Noto Sans SC（README 已注明）；拉丁 Geist / Geist Mono 通过 `@fontsource` 打包（对应现状的 `@fontsource/ibm-plex-sans`、`@fontsource/jetbrains-mono`）；字体文件体积与子集化见待拍板 D-10。
- **无障碍回归**：键盘走查（Tab 顺序：侧栏 → 顶栏 → 内容 → 检查器 → minimap）；5 套主题下焦点环可见；`prefers-reduced-motion` / `prefers-reduced-transparency` / `data-deco="low"` 三组截图或断言。

### 8.9 旧原型与 `docs/DESIGN-SYSTEM.md` 的退役时机

| 资产 | 处置 | 时机 |
|---|---|---|
| `M3-palettes/themes/iris-theme-switcher.html`（及 `scheme-1..4` 原型） | 只作参考，不再改；产品实现主题切换 + 降级后标「已归档」 | 试点切片（token + 壳层 + 代表页）合入 `dev` 后 |
| `apps/web/src/styles/tokens.css` 旧层 | 删除旧 token；迁移期临时别名加 TODO | token 基础 PR 合入时删 `--base-*` 等；最后一个旧页面迁完后清空别名 |
| `docs/DESIGN-SYSTEM.md`（442 行） | 重写：§2 token 三层 → Iris 单层 + 5 主题；§3 字体字号圆角尺寸 → §3.2 / §3.3；§6 状态样式（9 种）→ 6 token + 7 标签；§7 焦点 → §5.1；§11 动效 → §6.2 + 降级；保留并更新非视觉章节（HTTP 契约、文案、UntrustedText、新页面检查清单） | 与 token 基础 PR 同一批（或紧随其后的文档 PR），避免文档与代码不一致 |
| 旧截图 `themes/*.png`、`figma-*.png` | 保留为 M3 证据 | 不动 |

---

## 9. 页面规格索引（21 块画板）

> 逐块规格（版式、尺寸、文案、状态、迁移注意、node id）在 `pages-core.md` 与 `pages-admin.md`；本表只做索引。**演示数据不是规格。**

### 9.1 核心流程 9 块（文件 `GId40lD0IdWwc8PcZyYXxV` → `pages-core.md`）

| 代号 | 名称 | wrap | screen | 路由 | 附录 |
|---|---|---|---|---|---|
| 01-A | 场景编排画布 · 默认态 | `3:1644` | `3:1647` | `/p/$project/orchestrations/$id` | pages-core §2.1 |
| 01-B | 场景编排画布 · ⌘K 命令面板 | `4:2` | `4:5` | 同上 + 全局 ⌘K | pages-core §2.2 |
| 01-C | 场景编排画布 · 只读模式 | `13:2` | `13:5` | 同上（只读视图） | pages-core §2.3 |
| 01-D | 场景编排画布 · 保存冲突 Modal | `7:2` | `7:5`（modal `7:391`） | 同上 + 版本保存冲突 | pages-core §2.4 |
| 02-A | 运行监控 · 运行中 | `7:482` | `7:485` | `/p/$project/runs/$id` | pages-core §3.1 |
| 02-B | 运行监控 · 失败定位 | `7:886` | `7:889` | `/p/$project/runs/$id` | pages-core §3.2 |
| 02-C | 运行监控 · 等待 Agent 槽位 | `7:1294` | `7:1297` | `/p/$project/runs/$id` | pages-core §3.3 |
| 03-A | 工作台 · 运行概览 | `7:1693` | `7:1696` | `/p/$project` | pages-core §4.1 |
| 03-B | 工作台 · 首次使用空态 | `9:2` | `9:5` | `/p/$project` | pages-core §4.2 |

- 页眉板：01 `4:1440` · 02 `5:1218` · 03 `6:313`；规范板 `14:2`（1440×8024 @(0,180)）+ notes `14:1252`、页眉 `14:1242`。
- 每块 = wrap 1864×956（screen 1440×900 @(0,56) + notes 400×900 @(1464,56)）；wrap x=0、y = 180 + 序号×1120。

### 9.2 列表与管理 12 块（文件 `kIg18MmUhIeSDG8Z7XfBLc` → `pages-admin.md`）

| 代号 | 名称 | wrap | screen | 路由（真实） | 附录 |
|---|---|---|---|---|---|
| 04-A | 场景列表 · 默认态 | `3:2` | `3:8` | `/p/$project/orchestrations` | pages-admin §3 |
| 04-B | 场景列表 · 空态 | `4:2` | `4:8` | `/p/$project/orchestrations` | pages-admin §4 |
| 04-C | 运行记录 · 列表 | `5:2` | `5:8` | `/p/$project/runs` | pages-admin §5 |
| 04-D | 运行记录 · 失败运行详情 | `7:2` | `7:8` | `/p/$project/runs`（选中失败运行） | pages-admin §6 |
| 04-E | Agent 管理 | `9:2` | `9:8` | `/p/$project/agents` | pages-admin §7 |
| 04-F | 节点包管理 | `10:2` | `10:8` | `/p/$project/packages` | pages-admin §8 |
| 04-G | 版本历史 | `11:2` | `11:8` | `/p/$project/orchestrations/$id/versions` | pages-admin §9 |
| 04-H | 用户管理 | `12:2` | `12:8` | `/admin/users` | pages-admin §10 |
| 04-I | 项目密钥 · 列表 | `13:2` | `13:8` | `/p/$project/secrets` | pages-admin §11 |
| 04-J | 项目密钥 · 吊销确认 | `13:287` | `13:293`（modal `13:539`） | `/p/$project/secrets` + 吊销确认 | pages-admin §12 |
| 04-K | 项目密钥 · 无权限态 | `14:2` | `14:8` | `/p/$project/secrets`（非管理员） | pages-admin §13 |
| 04-L | 开发文档 | `14:173` | `14:179` | `/docs`、`/docs/$page` | pages-admin §14 |

- 页眉 `2:2`；wrap 1864×956，y 从 180 起每块 +1120（04-J 与 04-I 同组：10260；04-K 11380；04-L 12500）。
- 注意：`14:2` 在 pages 文件是 04-K wrap，在 core 文件是 00-A 规范板——引用 node id 必须带文件。

### 9.3 refine 文件 3 块（文件 `vtuykx2HCBO79MPq2SK4Xr`）

| 画板 | node | 尺寸 | 角色 |
|---|---|---|---|
| A · 场景编排画布 · 定稿 | `25:2` | 1440×900 | 与 core 01-A 同一屏；侧栏只有 5 项导航、无底部用户管理 / 项目密钥（见 C-01） |
| B · ⌘K 命令面板交互态 | `26:2` | 1440×900 | 与 core 01-B 同一屏 |
| C · 规范与组件 | `27:7` | 1440×8024 | 图形版规范（§00–§09 + footer），含注释 `64:2`「默认配色 · 5 modes」 |

---

## 10. 验收

### 10.1 自动化门槛（每个实现 PR）

| 检查 | 命令 | 通过标准 |
|---|---|---|
| 前端单测（含 design-rules） | `pnpm --filter @sfly/web test`（vitest run） | 全绿；§8.7 的新规则全部落地 |
| 类型检查 | `pnpm --filter @sfly/web typecheck` | 无错 |
| e2e（docker） | `pnpm test:e2e:docker` | 全绿；截图 diff 已按批次更新并人工过目 |
| 仅改动相关 e2e | `pnpm test:e2e:changed` | 同上（PR 级快速检查） |
| 仓库级 lint | `pnpm lint`（含 `lint:ts` biome、`lint:docs`、`lint:lines`） | 无错 |
| 性能（仅关键路径文件） | `pnpm perf` | 仅当 PR 触及 `docs/agents/perf-critical-paths.json` 里的文件时需要（ISSUES 里逐条标注） |

### 10.2 设计侧核对（Figma / 主题包，只读复跑）

| 对象 | 命令 | 通过标准 |
|---|---|---|
| refine 三画板审计 | `cd /Users/x7yue/Projects/sfly-m3-figma/iris-refine && node audit/run.mjs` | 2014 节点 / 990 文本，unbound / monoCjk / outside / overflowTag / overlaps / tinyText / lowContrast 全 0，VERDICT PASS |
| 主题包 | `cd <WORKSPACE>/design/sfly-redesign/M3-palettes/themes/build && node gen-themes.mjs && sh run-audit.sh` | `audit.txt` 60 项全过（静态 230+230 值 + 效果色 20 值 + 浏览器探针 322 + hash parity 15 + 点击键盘 + 遮挡 + 结构证明） |
| refine 变量 / 绑定 | `cd …/themes/build/figma-fx/refine && node verify-fx.mjs` | `verify-report.txt` 24/24 PASS（65 变量 / 54 绑定 / 幂等） |
| 三文件变量 vs 主题包 | `audit/` 脚本（见 `audit/README.md`） | 颜色 690 / float 225 / 效果色 60 次比较 0 不一致；每个文件 65 变量（50 COLOR + 15 FLOAT）、5 modes、默认 zinc |
| core / pages 审计 | 各自 `REPORT.md` 的脚本（`M3-palettes/themes/build/figma-fx/core/`、`figma-fx/` 根） | core：24 boards 4473 节点 / 1858 文本全 0；pages：13 boards 3058 节点 / 1437 文本全 0，主按钮 12/12 |
| 截图对照 | Figma `get_screenshot` 对 21 块 screen（maxDimension 2000）与实现页 1440×900 并排 | 几何（248/60/12、内容 1092）、颜色（5 套）、字号（10 级）逐项一致；允许差异仅限 `REVIEW.md` §6 已记录的偏差 |

### 10.3 实现验收（每个页面 / 壳层 PR）

- [ ] 5 套主题（zinc 默认 + iris / aurora / ember / lime）逐页截图无破版：颜色全部来自 token；`data-theme` 切换只改颜色。
- [ ] 降级三态：`prefers-reduced-motion: reduce`（无动画、状态点静止、连线静态）、`prefers-reduced-transparency: reduce`（玻璃回退 `raised-2` 实底）、`data-deco="low"`（无柔光 / 点阵 / 外发光）。
- [ ] 键盘：Tab 顺序可达全部交互元素；`:focus-visible` 2px `focus` 外环 offset 2 可见；输入控件有 `focus-halo`；禁用元素不可聚焦。
- [ ] 状态：只用 6 token / 7 标签；胶囊 = 图标 + 颜色 + 文字；running 是唯一有动画的状态。
- [ ] 尺寸：壳层 248 / 60 / 12；内容页 28×32 内边距、max 1360；控件高 36 / 30 / 40；表格 36 / 46（紧凑 38）；圆角只用 `r-*` 8 档；描边只用 `sw-*` 7 档；阴影只用 6 档。
- [ ] 字体：Geist / Noto Sans SC / Geist Mono；字号只用 10 级；无 < 12px；中文无负字距；数字 `tabular-nums`。
- [ ] 文案：空态写「还没有…」+ 下一步，不写「暂无数据」；对象标识 `项目 › 场景(vN) › 运行(#128)`；时间 24 小时制；耗时中文单位。
- [ ] 既有 e2e 钩子（`data-node-id`、`data-testid`、query 参数、重定向）未破坏。
- [ ] 截图基线已按批次更新（`pnpm test:e2e:docker --update-snapshots`），diff 人工过目。

### 10.4 冻结确认

- 本规格自 2026-12-20 起冻结为 **spec-1.0（refined-1.0 + themes-1.0 + 默认极简白）**；2026-12-24 按 #1425 升为 **spec-1.2（themes-1.1：清零对比度缺口与色盲 ΔE 白名单；§1.4、§1.5、§7.1、§7.2、§8.7 同步）**，变更见 `CHANGE-LOG.md`。
- 已知未决项 15 条（`REVIEW.md` §6 待拍板 D-01…D-15）不阻塞冻结：相关页面按「沿用现状 / 按 REVIEW 建议」落地，拍板后按 §0.4 流程更新本规格。
