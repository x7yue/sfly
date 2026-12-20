# 夜航玻璃舱 · 精调定稿设计契约（REFINED · refined-1.0）

> 方向 5「夜航玻璃舱 Iris Night Deck」经设计审查与精调后的**唯一真源**。后续 M3 写手按本文件重建新文件即可得到与定稿画板一致的视觉与交互，无需再读旧 brief。
> 生成日期：2026-12-19 · 配套文件：`tokens.json`（变量 → 值/alpha，含 constants）、`refined-tokens.css`（CSS 自定义属性）、`CHANGES.md`（旧→新变更清单与审查问题清单）、`REPORT.md`（node id / 截图 / 审计数字）、`audit/audit-output.txt`（验收输出）、`prototype.html` + `shots/`（自包含高保真原型与截图）。

## 0. 速查

| 项 | 定稿值 |
|---|---|
| Figma 文件 | `vtuykx2HCBO79MPq2SK4Xr`，单页 `0:1` |
| 画板 A · 场景编排画布 | node **`25:2`**，1440×900，x=100 y=100 |
| 画板 B · ⌘K 命令面板交互态 | node **`26:2`**，1440×900，x=1740 y=100 |
| 画板 C · 规范与组件（本契约的图形版） | node **`27:7`**，1440×8024，x=3380 y=100 |
| 变量集合 | 「Iris Night Deck · Tokens」61 个变量 = 46 COLOR + 15 FLOAT |
| 气质 | 深靛紫灰底（#0B0B10 / #13131B）、磨砂玻璃浮层、鸢尾紫 accent #8F80FF、舒适密度（行高 22、行 46、控件 36） |
| 字体 | Geist（拉丁）+ Noto Sans SC Regular/Medium/Bold（中文）+ Geist Mono（等宽）；中文不加负字距；任何文字 ≥ 12px |
| 验收 | 三画板审计全 0：unbound fill/stroke/radius/strokeWeight = 0，monoCjk = 0，outside / overflowTag / overlaps = 0，tinyText = 0，lowContrast = 0；VERDICT **PASS** |

## 1. 设计原则（六条硬约束，精调定稿）

1. **玻璃只给三类面**：侧栏 / 顶栏 · 检查器 · 浮层（菜单 / 命令面板 / Modal / Toast）。节点卡、表格、卡片一律实色——文字对比度才稳定。
2. **仅运行中有运动**：running 蓝点呼吸 + 进入运行中节点的流动虚线（running #7FA6FF）；queued 静止时钟环，终态（成功 / 失败 / 跳过）静止；`prefers-reduced-motion` 全停。
3. **accent = 选择/主操作，running = 正在发生**：紫（accent #8F80FF）用于实底主按钮、选中 1.5px 环、2px 下划线、2px 左条、选中行 selection；蓝（running #7FA6FF）只用于圆点、流动虚线、呼吸与运行中胶囊。二者形状不重叠（紫=块/线，蓝=圆点/流动），不靠颜色单独传意。
4. **状态 = 形 + 色 + 字**：6 组状态 token 各有独立形状（实心点 / 静止时钟环 / 斜杠环 / 胶囊图标）+ 中文短名，不只靠颜色。
5. **Alpha 写成变量**：glass-border 10% / glass-line 6% / hairline 5% / dot-grid 7% / glow 10% / sel-glow 18% / run-glow 24% / scrim 58% / focus-halo 22% / hover-glass 7% / glass-72 / glass-60 都是**变量自身 alpha**，paint opacity 恒为 1。
6. **降级有出口**：`prefers-reduced-transparency` 或禁用 `backdrop-filter` → 玻璃底改 raised-2 实底、去 blur、描边改 border；`prefers-reduced-motion` → 全静止；`data-deco="low"` → 去柔光 / 点阵 / 外发光 / 呼吸（保留全部状态色与层级）。

## 2. 与 brief 的关系

- 沿用 brief 的 29 个基色、字号阶梯精神、壳层（侧栏 248 / 顶栏 60 / 检查器 400 / 命令面板 520）与五条交互签名，**未改方向**。
- 精调只做四件事：①把 alpha / 描边 / 发光 / 禁用 / 焦点等 17 个派生值显式成变量并统一表达；②补足对比度（wire、输入边框、禁用态、玻璃最坏合成）；③把规范板补成可照做的组件与壳层规格（含表格、分页、菜单、Toast、Modal、折叠卡、代码块、空态、降级、动效、数据口径、11 页 IA）；④把原型与三张画板同步到定稿。
- 已知偏差（如实记录）：Figma 无 `backdrop-filter: saturate()`，只用 `BACKGROUND_BLUR 20`，不伪造、不写近似色；连线在原型 / 画板为圆角正交 Q 曲线（非 brief 的 bezier）——精调保留正交走线（端口对接清晰），弯角 r=10。

## 3. 设计 Token

### 3.1 命名与图例

- 颜色变量名即 CSS 变量名（`--<name>`），无前缀；分组：surface / line / text / accent / status / derived。
- 数值型变量：`r-*` 圆角（8 档）、`sw-*` 描边宽度（7 档）。
- Figma 变量集合名：`Iris Night Deck · Tokens`，模式仅默认 1 个。**颜色变量必须存真 alpha**（`color.a = alpha`，paint opacity 不参与）；绑定用 `figma.variables.setBoundVariableForPaint(paint, 'color', variable)`。
- 阴影不在变量里（Figma effect 不能绑变量），按 §5.4 字面值写，颜色取自 token 或 rgba(0,0,0,·)。
- 所有填充 / 描边 / 非零圆角 / 描边宽度都必须绑定变量（unbound = 0）；图标（SVG VECTOR/ELLIPSE）的描边同样绑色 + 绑 `sw-icon`；画布点阵绑 `dot-grid` + `sw-dot`；minimap 缩略线绑 `sw-hair`。

### 3.2 色板总览（与画板 C §02 一致）

- 表面 6：bg / surface / raised / raised-2 / sunk / glass
- 线条 3：border / border-strong / **border-field（新）**
- 文字 3：fg-1 / fg-2 / fg-3
- 强调 6：accent / accent-hover / accent-fg / selection / hover / focus
- 状态 12：ok / warn / danger / running / queued / skipped 各带 -bg
- 派生 16：wire（提亮）/ glass-72 / glass-60 / glass-border / glass-line / hairline / dot-grid / glow / sel-glow / run-glow / scrim / focus-halo / disabled-bg / disabled-fg / disabled-border / hover-glass

# 3.3 COLOR 变量（46）

| 变量名 | 值 | 类别 | 用途 |
|---|---|---|---|
| `bg` | #0B0B10 | 表面 | 页面底色、根画板填充 |
| `surface` | #13131B | 表面 | 卡片/面板/表格容器、子流程容器 |
| `raised` | #1B1B27 | 表面 | 浮层内块、输入槽、次按钮、检查卡底 |
| `raised-2` | #232333 | 表面 | 节点卡底、图标底、玻璃实色回退 |
| `sunk` | #07070B | 表面 | 画布凹槽、代码块、scrim 基色 |
| `glass` | #1B1B27 | 表面 | 玻璃底色（回退实色 / 文档用） |
| `border` | #262638 | 线条 | 默认 1px 线、节点/面板/芯片边、表格行线 |
| `border-strong` | #3E3E5A | 线条 | 次按钮边、kbd 边、强调分隔 |
| `border-field` | #6A6A94 | 线条 | 输入/下拉/搜索控件边（new：对 raised 3.33:1，满足非文本 3:1） |
| `fg-1` | #F2F2F8 | 文字 | 标题、节点名、正文、数值 |
| `fg-2` | #BFBFD6 | 文字 | 次要文字、表头、字段名、chip 文字 |
| `fg-3` | #9797B3 | 文字 | 占位符、元信息、时间戳、不活跃 tab |
| `accent` | #8F80FF | 强调 | 主按钮底、选中描边/左条、tabs 下划线、链接、minimap 视口 |
| `accent-hover` | #A79CFF | 强调 | 主按钮 hover、选中 chip 文字、玻璃行选中图标 |
| `accent-fg` | #0B0B10 | 强调 | accent 实底上的文字与图标 |
| `selection` | #2A2350 | 强调 | 选中行/选中节点 chip/活跃导航/草稿 tag |
| `hover` | #222232 | 强调 | 实色面行/按钮 hover 底 |
| `focus` | #A79CFF | 强调 | 焦点环 2px、聚焦控件描边 |
| `ok` | #5FD98F | 状态 | 成功：文字/图标/条 |
| `ok-bg` | #11291D | 状态 | 成功：胶囊底/软填充 |
| `warn` | #F5BC5A | 状态 | 重试/警告：文字/图标/高亮下划线 |
| `warn-bg` | #33260F | 状态 | 重试/警告：胶囊底/高亮底 |
| `danger` | #FF7A8A | 状态 | 失败：文字/图标/危险描边 |
| `danger-bg` | #3A1620 | 状态 | 失败：胶囊底/危险 hover |
| `running` | #7FA6FF | 状态 | 运行中：点/胶囊文字/流动虚线/时间条（只表示“正在发生”） |
| `running-bg` | #16223F | 状态 | 运行中：胶囊底 |
| `queued` | #9C9CB8 | 状态 | 排队中：静止时钟环/文字 |
| `queued-bg` | #1E1E2C | 状态 | 排队中：胶囊底 |
| `skipped` | #8A8AA6 | 状态 | 已跳过：斜杠环/文字 |
| `skipped-bg` | #191924 | 状态 | 已跳过：胶囊底 |
| `wire` | #666694 | 派生 | 连线基线 1.5px（精调：对 sunk 3.73 / surface 3.43，≥3:1） |
| `glass-72` | #1B1B27 · α 0.72 | 派生 | 玻璃底：侧栏、检查器、命令面板、菜单、Toast |
| `glass-60` | #1B1B27 · α 0.6 | 派生 | 玻璃底：顶栏 |
| `glass-border` | #FFFFFF · α 0.1 | 派生 | 玻璃 1px 外描边（真 alpha，paint opacity=1） |
| `glass-line` | #FFFFFF · α 0.06 | 派生 | 玻璃内分隔线（顶栏底边、面板分区） |
| `hairline` | #FFFFFF · α 0.05 | 派生 | 实色面顶部内高光 inset 0 1px 0 |
| `dot-grid` | #FFFFFF · α 0.07 | 派生 | 画布点阵 20px 节距 2px 点（精调：.05→.07） |
| `glow` | #8F80FF · α 0.1 | 派生 | 顶部柔光唯一一层 radial |
| `sel-glow` | #8F80FF · α 0.18 | 派生 | 选中节点 4px 外发光 |
| `run-glow` | #7FA6FF · α 0.24 | 派生 | 运行中点 3px 光晕 |
| `scrim` | #07070B · α 0.58 | 派生 | 命令面板/Modal 遮罩 |
| `focus-halo` | #A79CFF · α 0.22 | 派生 | 控件聚焦 3px 柔光环 |
| `disabled-bg` | #181824 | 派生 | 禁用底（替代整块 opacity .45） |
| `disabled-fg` | #8E8EAB | 派生 | 禁用文字/图标（对 disabled-bg 5.53，对 raised-2 4.86） |
| `disabled-border` | #2A2A3C | 派生 | 禁用描边 |
| `hover-glass` | #FFFFFF · α 0.07 | 派生 | 玻璃面行 hover 底（叠加在玻璃上，不遮玻璃） |

# 3.4 FLOAT 变量（15）

| 变量名 | 值 (px) | 用途 |
|---|---|---|
| `r-xs` | 6 | chip、kind chip、kbd、菜单行、tag |
| `r-sm` | 8 | 图标按钮、收藏行、版本钮、分段控件 |
| `r-md` | 10 | 按钮、输入/下拉、代码块、图标底 |
| `r-lg` | 12 | 节点卡、检查卡、键值卡、菜单、Toast（新增：原散落 12） |
| `r-xl` | 14 | 检查器、命令面板、minimap、表格容器（原 lg 14 归并） |
| `r-2xl` | 16 | 壳层：侧栏、顶栏、画布凹槽、项目钮（原散落 16） |
| `r-3xl` | 18 | 子流程容器（原 xl 18 归并） |
| `r-pill` | 999 | 状态胶囊、头像、开关 |
| `sw-hair` | 1 | 默认描边 1px |
| `sw-select` | 1.5 | 选中节点描边 1.5px |
| `sw-wire` | 1.5 | 连线基线 1.5px |
| `sw-flow` | 2 | 运行中流动虚线 2px |
| `sw-focus` | 2 | 焦点环 2px |
| `sw-icon` | 1.5 | 图标线性描边 1.5px |
| `sw-dot` | 2 | 画布点阵圆点直径 2px |

### 3.5 Figma 变量重建步骤（M3 新文件）

1. `const coll = figma.variables.createVariableCollection('Iris Night Deck · Tokens'); const mode = coll.modes[0].modeId;`
2. 对 `tokens.json.color` 每项：`const v = figma.variables.createVariable(name, coll, 'COLOR'); v.setValueForMode(mode, { r, g, b, a });`（`tokens.json` 已给出 `rgba:{r,g,b,a}`，r/g/b 为 0–1 线性同 sRGB 值，a 为 alpha）。`v.scopes` 按类别：surface → `['FRAME_FILL','SHAPE_FILL']`；derived → 再加 `['STROKE_COLOR']`；line → `['STROKE_COLOR']`；text → `['TEXT_FILL']`；accent / status → 四类全给。
3. 对 `tokens.json.float` 每项：`figma.variables.createVariable(name, coll, 'FLOAT')`，值取 `value`，`scopes:['CORNER_RADIUS']` 或 `['STROKE_FLOAT']`。
4. 绑定：填充 / 描边 `setBoundVariableForPaint(paint, 'color', v)`；圆角 `node.setBoundVariable('topLeftRadius' | 'topRightRadius' | 'bottomLeftRadius' | 'bottomRightRadius', v)`（四角都绑，等于 `cornerRadius`）；描边宽度 `node.setBoundVariable('strokeWeight', v)`（读回时 Figma 呈现为 `strokeTopWeight/strokeBottomWeight/strokeLeftWeight/strokeRightWeight` 四边别名，属正常）。注意：**不要**用 paint opacity 表达 10%/6%——直接使用 `glass-border` / `glass-line` 等带 alpha 的变量。
5. 若需 SVG 图标：`figma.createNodeFromSvg(svg)` 返回的 wrapper FRAME 必须 `fills=[]; strokes=[]`，只给 VECTOR / ELLIPSE 绑 `fill` 或 `stroke` 变量与 `sw-icon`。

## 4. 对比度（WCAG 2.2，实测值）

> 「玻璃按最坏合成 / 回退实底验证」：glass-72 = #1B1B27 @ .72 叠在允许的底层上；回退 = raised-2 #232333 实底。全部文字 ≥ 4.5:1。

| 表面 | fg-1 | fg-2 | fg-3 | 说明 |
|---|---|---|---|---|
| bg #0B0B10 | 17.61 | 10.88 | 6.91 | 页面底 |
| surface #13131B | 16.02* | 9.90* | 6.29* | *glass72 over bg 同量级；surface 上 fg 类同 bg 量级 |
| raised-2 #232333（回退实底） | 13.85 | 8.56 | 5.44 | 玻璃回退 / 节点卡底 |
| selection #2A2350 | 12.95 | 8.00 | 5.08 | 选中行 / 选中项 |
| hover #222232 | 14.02 | 8.67 | 5.51 | 行 hover |
| glass-72 over bg #171721 | 16.02 | 9.90 | 6.29 | |
| glass-72 over surface #191924 | 15.66 | 9.68 | 6.15 | |
| glass-72 over raised-2 #1D1D2A（最坏允许） | 14.89 | 9.20 | 5.84 | 节点卡从玻璃下经过 |
| glass-72 over selection #1F1D32（最坏允许） | 14.67 | 9.07 | 5.76 | 选中行从玻璃下经过 |
| glass-60 over bg #15151E | 16.32 | 10.09 | 6.41 | 顶栏 |
| glass-60 over raised-2 #1E1E2C | 14.72 | 9.10 | 5.78 | |
| **禁止** glass-72 over accent #3B3763 | 12.03 | 7.44 | **3.85 ✗** | 禁止 accent 实底大色块从玻璃下经过 |
| **禁止** glass-72 over running #31395A | 10.89 | 6.73 | **3.48 ✗** | 同上，状态实底同禁 |

- 状态色在自身 -bg 上：ok 8.69 · warn 8.58 · danger 6.39 · running 6.59 · queued 6.15 · skipped 5.20。
- 状态色在 glass-72 over raised-2 / selection 上均 ≥ 4.88（skipped 4.95/4.88，queued 6.21/6.12，running 6.96/6.85，danger 6.64/6.54，warn 9.66/9.52，ok 9.33/9.20）。
- accent-fg on accent 6.26；on accent-hover 8.27；accent-hover on selection 6.08；focus #A79CFF on bg 8.27（焦点环 / 控件边 ≥ 3:1）。
- 禁用：disabled-fg #8E8EAB on disabled-bg #181824 5.53；on raised-2 4.86；on glass-72-r2 5.36；focus on disabled-bg 7.40。
- 非文本：wire #666694 on sunk 3.73 / surface 3.43 / raised 3.16 / raised-2 2.86（连线基线 ≥ 3:1 只需在画布底上成立；节点卡上的线被节点遮住）；border-field #6A6A94 on raised 3.33 / raised-2 3.02（输入控件边 ≥ 3:1）。旧 wire #4A4A66（sunk 2.36 / surface 2.17）不达标已替换。

**玻璃下可读性规则**：玻璃下只允许 bg / sunk / 点阵 / 节点卡 raised-2 / selection / 连线；禁止 accent 或状态实底大色块经过玻璃下；文字最小 12px，fg-3 只用于元信息不用于正文。

## 5. 字体、字号、圆角、描边、阴影、间距

### 5.1 字体（Figma 实际可用）

- 拉丁 / 数字：**Geist**（Regular 400 / Medium 500 / SemiBold 600）。
- 中文：**Noto Sans SC**（只有 Regular / Medium / Bold / Black / DemiLight / Light / Thin，**无 SemiBold**）→ 600 映射为 Bold；500 → Medium；400 → Regular。
- 等宽：**Geist Mono**（Regular / Medium / SemiBold）；CSS `--font-mono` 栈为 `"Geist Mono","Noto Sans SC",ui-monospace,SFMono-Regular,Menlo,monospace`，中文段回落 Noto。
- 混排规则：同一字符串按字符段切字体——含 CJK 的文本基字体用 Noto Sans SC，其中拉丁/数字段 `setRangeFontName` 换 Geist（或 Geist Mono）；纯拉丁文本基字体 Geist / Geist Mono，其中 CJK 段与全角标点（、。「」…）换 Noto Sans SC。CJK 判定：`[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\u3400-\u4DBF]`（U+00B7 间隔号算拉丁标点，留在 Geist Mono 中作分隔符）。
- 中文标题、正文**一律不加负字距**；`-0.04em`（24px = -0.96px）只用于纯拉丁 / 数字的 title。KPI 与耗时用 `font-variant-numeric: tabular-nums`。

### 5.2 字号阶梯（10 级）

| 名称 | 字号 / 行高 | 字重 | 字距 | 字体 | 用途 |
|---|---|---|---|---|---|
| hero | 28 / 34 | 600 | 0 | Geist SemiBold / Noto Bold | KPI 主数字（tabular-nums） |
| title | 24 / 32 | 600 | -0.04em（仅纯拉丁/数字；中文 0） | Geist SemiBold / Noto Bold | 页面标题 |
| section | 20 / 28 | 600 | 0 | Geist SemiBold / Noto Bold | 面板标题、运行名 |
| lead | 16 / 24 | 500 | 0 | Geist Medium / Noto Medium | 检查器节点名、卡片标题、区块标题 |
| body-strong | 14 / 22 | 500 | 0 | Medium | 按钮文字、选中行、节点名、检查卡标题 |
| body | 14 / 22 | 400 | 0 | Regular | 正文、表格、输入框 |
| meta | 13 / 18 | 400 | 0 | Regular | 侧栏次级、表头、字段名、说明 |
| caption | 12 / 16 | 400 | 0 | Regular | 徽标、图注、时间戳辅助、胶囊文字、kbd |
| mono | 13 / 21 | 400 | 0 | Geist Mono（+ Noto 回退） | 日志、代码块、运行号 |
| mono-sm | 12 / 16 | 400 | 0 | Geist Mono + Noto SC | 节点次行、版本号、键名、时间 |

### 5.3 圆角 / 描边

- 圆角 8 变量：`r-xs` 6（chip / kind chip / kbd / 菜单行 / tag）· `r-sm` 8（图标按钮 / 收藏行 / 版本钮 / 分段控件）· `r-md` 10（按钮 / 输入 / 下拉 / 代码块 / 图标底）· `r-lg` 12（节点卡 / 检查卡 / 键值卡 / 菜单 / Toast）· `r-xl` 14（检查器 / 命令面板 / minimap / 表格容器）· `r-2xl` 16（壳层：侧栏 / 顶栏 / 画布凹槽 / 项目钮 / 玻璃 Modal）· `r-3xl` 18（子流程容器）· `r-pill` 999（状态胶囊 / 头像 / 开关 / 进度条）。
- 描边 7 变量：`sw-hair` 1（默认 / 玻璃描边 / 表格线 / 行线 / 分隔）· `sw-select` 1.5（选中节点边 / 单选点）· `sw-wire` 1.5（连线基线）· `sw-flow` 2（运行中流动虚线）· `sw-focus` 2（焦点环 / 头像描边）· `sw-icon` 1.5（线性图标）· `sw-dot` 2（画布点阵圆点）。

### 5.4 阴影与光晕（6 档，字面值；画板 C §04 有示例）

| 名称 | 值 | 用途 |
|---|---|---|
| shadow-card | `0 1px 2px rgba(0,0,0,.4)` | 节点卡、子流程、卡片 |
| shadow-menu | `0 0 0 1px rgba(0,0,0,.4), 0 12px 32px -8px rgba(0,0,0,.6)` | 下拉菜单 / 浮层菜单 |
| shadow-glass | `0 0 0 1px rgba(0,0,0,.4), 0 16px 40px -12px rgba(0,0,0,.6)` | 玻璃面统一外影（侧栏 / 顶栏 / 检查器 / 命令面板 / Toast / minimap）＋ 内高光 `inset 0 1px 0 rgba(255,255,255,.05)`（hairline） |
| shadow-modal | `0 0 0 1px rgba(0,0,0,.4), 0 24px 64px -16px rgba(0,0,0,.7)` | Modal |
| shadow-sel | `0 0 0 4px var(--sel-glow), 0 0 24px -6px var(--accent)` | 选中节点（+ 内高光；描边 accent 1.5px） |
| shadow-run | `0 0 0 3px var(--run-glow), 0 0 8px 1px var(--running)` | 运行中状态点 / 节点外环；卡内运行中胶囊 6px 点带 `0 0 0 3px run-glow` |

Figma effects 顺序：`INNER_SHADOW hairline` → `DROP_SHADOW 0 0 0 1px rgba(0,0,0,.4)` → 远影 → `BACKGROUND_BLUR 20`（玻璃；位置在最后）。卡片内高光：`INNER_SHADOW 0 1px 0 rgba(255,255,255,.05)`。

### 5.5 间距（4px 网格 + 2px 半步）

`2 · 4 · 6 · 8 · 10 · 12 · 14 · 16 · 20 · 24 · 28 · 32 · 40 · 48`。常用：卡片内边距 16；检查器内边距 20；区块间距 28–40；表单字段 label→控件 4、字段间 20；表格单元左右 16；菜单内边距 6；胶囊左右 8–12。

## 6. 玻璃配方与回退

**适用面**：侧栏（glass-72）· 顶栏（glass-60）· 检查器（glass-72）· 命令面板（glass-72）· 菜单 / Toast（glass-72）· Modal（glass-72）· minimap（glass-72）。节点卡、表格、卡片一律实色。

**CSS 配方**
```css
/* 侧栏 / 检查器 / 浮层：glass-72 */
background: rgba(27,27,39,.72);
backdrop-filter: blur(20px) saturate(140%);
-webkit-backdrop-filter: blur(20px) saturate(140%);
border: 1px solid rgba(255,255,255,.10);      /* glass-border */
box-shadow: inset 0 1px 0 rgba(255,255,255,.05), /* hairline */
  0 0 0 1px rgba(0,0,0,.4),
  0 16px 40px -12px rgba(0,0,0,.6);
/* 顶栏：background: rgba(27,27,39,.60)  (glass-60) */
/* 玻璃内部分隔线：border-color: rgba(255,255,255,.06) (glass-line) */
/* 玻璃面行 hover：background: rgba(255,255,255,.07) (hover-glass) */
```

**Figma 配方**：填充绑定 `glass-72`（或顶栏 `glass-60`），变量自身 alpha，paint opacity = 1；`BACKGROUND_BLUR 20`（**Figma 无 backdrop saturate，不伪造、不写近似色**）；描边 `glass-border` 1px（真 α .10）+ `INNER_SHADOW 0 1px 0 白 5%`（hairline）；外环 `0 0 0 1px rgba(0,0,0,.4)` + 远影 `0 16px 40px -12px rgba(0,0,0,.6)`；圆角按面：侧栏 / 顶栏 / 检查器 r-2xl，命令面板 r-xl，菜单 / Toast r-lg，Modal r-2xl，minimap r-xl。

**回退与降级**

| 条件 | 行为 |
|---|---|
| `prefers-reduced-transparency: reduce` | 玻璃底 → `raised-2` #232333 实底；去 blur；描边 → `border` #262638；阴影降为 shadow-card；内高光保留 |
| `@supports not (backdrop-filter: blur(1px))` | 同上实底回退（原型用 `@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px)))`） |
| `prefers-reduced-motion: reduce` | 所有 animation / transition 0ms；状态点静止为实心圆；连线无流动虚线（运行中连线改静态 running 实线 2px sw-flow）；关呼吸 / 外环 / 菜单位移 / 面板 scale；Toast 立即出现停留 4s |
| `data-deco="low"`（显式开关，原型 `#deco=low`） | 去顶部柔光 glow、点阵 dot-grid、外发光 sel-glow / run-glow 与呼吸；选中只留 accent 1.5px 描边 + 内高光；wire-run 改静止实线；状态色、语义与信息层级不变 |
| 回退实底对比度 | fg-1 13.85 · fg-2 8.56 · fg-3 5.44 · skipped 4.61（raised-2 实测，全部 ≥ 4.5） |

## 7. 组件规格与状态（画板 C §06 为图形版）

**焦点环（全站统一）**：可聚焦元素 `:focus-visible` → 2px `focus` #A79CFF 外环，offset 2px（在元素外扩 4px 处画 r + 2 的环）；输入类控件同时 `border-color: focus` + 3px `focus-halo` 22% 柔光环；玻璃面内不做 offset 的用 2px 内描边。焦点环不做过渡（0ms）。禁用元素不可聚焦（无 tabindex / aria-disabled）。

### 7.1 按钮（高 36 · r-md 10 · padding 0 14 · 14/22 500 · 图标 15 + 6 间距）

| 类型 | 默认 | 悬浮 hover | 焦点 focus-visible | 禁用 disabled |
|---|---|---|---|---|
| 主按钮 Primary | 底 accent · 字 accent-fg | 底 accent-hover · 字 accent-fg | accent + 2px focus 外环 | 底 disabled-bg · 边 disabled-border · 字 disabled-fg |
| 次按钮 Secondary | 底 raised · 边 border-strong · 字 fg-1 | 底 raised-2 · 边 border-strong · 字 fg-1 | 同默认 + 焦点环 | disabled-bg / disabled-border / disabled-fg |
| 危险按钮 Danger（**描边，不用实心红**） | 透明底 · 边 danger · 字 danger | 底 danger-bg · 边 danger · 字 danger | 同默认 + 焦点环 | 透明底 · 边 disabled-border · 字 disabled-fg |
| 幽灵按钮 Ghost | 透明底 · 字 fg-2 | 底 hover-glass · 字 fg-1 | 同默认 + 焦点环 | 字 disabled-fg |

尺寸：小号高 30（r-sm 或 r-md，12/16 500）/ 默认 36 / 大号 40（r-lg）。图标按钮 32×32 r-sm（图标 16）· 工具条小图标钮 28×28 r-sm。禁用**不用整块 opacity .45**，改用 disabled-bg / disabled-fg / disabled-border 三 token。

### 7.2 输入 / 下拉 / 搜索（高 36 · r-md 10 · 边 1px border-field #6A6A94 · 内边距 12）

- 默认：底 raised（玻璃面板内亦同）· 字 fg-1 14/22 · 占位符 fg-3 · 下拉 chev 14 fg-3 右侧 12。
- hover：底 raised-2。
- focus-visible：边 focus + 3px focus-halo 外晕（3px 扩）。
- 禁用：底 disabled-bg · 边 disabled-border · 字/图标 disabled-fg · 不响应指针。
- 等宽输入（URL / 数字 / 表达式）：Geist Mono 13/21，字色 fg-1；只读态“只读快照”用中性胶囊。
- 搜索框：左侧 search 图标 15 fg-3 + 间距 8；占位符「搜索场景、运行、Agent…」；⌘K 命令面板输入行高 52，右侧 esc kbd。
- 下拉菜单：玻璃（glass-72 + blur 20）r-lg 12 · 内边距 6 · 菜单行 36（带副标题两行项 50）· 选中项 selection 底 + 右侧 ✓ accent · 分隔线 glass-line · 展开原点在触发器，-6px + scale .98→1（200ms ease-pop）。

### 7.3 Tabs / Segmented / chips / kbd / 头像 / 版本 tag

- **Tabs**：高 42；激活 14/22 500 fg-1 + 2px accent 下划线（r-pill 端点，覆盖文字宽 + 4）；未激活 400 fg-3；底部分隔线 border。
- **Segmented**：高 30 · r-sm 8 · 底 raised · 边 border · 激活块 selection（内缩 2，高 24，r-xs 6）字 fg-1 500；未激活字 fg-3 400。
- **Kind chip**：高 20 · r-xs 6 · padding 0 6 · 12/16 400；未选 raised + border + fg-2；选中 selection + accent-hover。
- **kbd**：高 22 · r-xs 6 · mono 12 · 底 raised · 边 border-strong · 字 fg-2 · 左右 6。
- **头像**：26×26 圆（r-pill）· 叠放步进 20（叠 -6）· 2px raised 描边 · 单字 12/16 600；色对：selection/accent-hover · ok-bg/ok · warn-bg/warn · 计数 +2 用 raised-2/fg-2。
- **版本 tag**：高 20 · r-xs 6 · 12/16 500 · 「草稿」selection + accent-hover · 「已发布」raised + border + fg-2。

### 7.4 状态胶囊（高 24 · r-pill · 12/16 500 · -bg 底 + 主色文字 + 11px 图标 · 左 8 右 10）

| 胶囊 | 底 | 文字/图标 | 形状 |
|---|---|---|---|
| 成功 | ok-bg | ok | ✓ check |
| 重试（告警） | warn-bg | warn | ⚠ alert |
| 失败 | danger-bg | danger | ✕ x |
| 运行中 | running-bg | running | 6px 实心圆点带 3px 光晕（无图标） |
| 排队中 | queued-bg | queued | 静止时钟环 clock |
| 已跳过 | skipped-bg | skipped | 斜杠环 ban |
| （中性）只读快照 | raised + border | fg-2 | 无图标 |

**状态点**：8px 用于节点卡（位于节点名左）与表格行；6px 用于胶囊、侧栏列表、保存态。形状：ok / warn / danger / running = 实心圆（仅 running 有 2s 呼吸 + 外环扩散，终态静止）；queued = 静止时钟环（1.5px 描边）；skipped = 斜杠环（1.5px 描边 + 中横杠）。终态一律静止。

### 7.5 表格与分页

- 容器 surface · r-xl 14 · 1px border · clip；表头 36（meta 13/18 fg-2，无 500）；行 46 舒适 / 38 紧凑（body 14/22 fg-1）；行线 1px border，末行不画；悬浮行 hover #222232，选中行 selection；单元左右内边距 16。
- 运行号列 accent-hover mono 13 500（可点）；耗时 mono 13 fg-1；时间 mono 13 fg-3；状态列只用状态胶囊（高 24）；操作列链接 accent-hover 14/22。
- 分页：底卡 56 高（surface + border + r-xl）左「共 128 条运行 · 每页 20 条」meta fg-3；右按钮 30 高 r-sm 8：上一页 / 下一页 72×30（raised + border，字 fg-2 12）；页码 34×30（同底，mono 12 fg-2）；当前页 accent 实底 + accent-fg 500；省略号 fg-3。

### 7.6 菜单 / Toast / 折叠卡 / 代码块 / 空态

- **菜单**：玻璃 glass-72 + blur 20 + glass-border 10% + 内高光 + r-lg 12 · 内边距 6 · min-width 264 · 行 min-height 36 padding 6 10 r-xs 6 · 两行项（标题 14/22 fg-1 + 副文 12/16 fg-3）自然高 50 · hover hover-glass · 选中 selection + ✓ accent · 分组标签 12/16 fg-3 左 10 · 分隔线 glass-line 上下 5。
- **Toast**：玻璃胶囊式卡片 300×46 r-lg 12 · glass-72 + blur 20 + glass-border · 距底 28 居中 · 左侧 14 图标 accent-hover + 13/18 fg-1 · 出现 200ms + translateY 8px→0，停留 2200ms，离场 150ms；hover 暂停计时；同屏 1 条；`role="status" aria-live="polite"`。
- **折叠卡**：收起 44 高 r-lg 12 · raised + border · 头 14/22 500 fg-1 · 左 chev 14（收起朝右，展开朝下，旋转 150ms）· 右侧计数胶囊 24；展开：头 44 + body（3×18 行，行距 8，底部内边距 12），切换只切 body 不重排面板。
- **代码块**：底 sunk #07070B · r-md 10 · 边 border · 内边距 12 · mono 13/21 · 不自动换行横向裁切；语法着色复用状态 token：键 running · 字符串 ok · 数字 warn · 注释 fg-3 · 标点 fg-2（全部 ≥ 4.5 on sunk）。
- **空态**：52px 图标气泡（raised-2 + border，图标 20 fg-3）+ 标题 14/22 500 fg-1「没有匹配的结果」+ 下一步 13/18 fg-3「试试「运行」「场景」或「Agent」」+ 幽灵/ accent 文字按钮 30 高（如「清空搜索」accent-hover 12/16 500）。不画插画；列表空态文案「还没有运行记录」+ 一句下一步。

### 7.7 Modal 与危险确认

- 遮罩 scrim #07070B@58%；Modal 玻璃 glass-72 + blur 20 + glass-border 10% + r-2xl 16 + shadow-modal；内边距 20 / 24。
- 标题 16/24 500 fg-1；正文 13/18 fg-2；并排 diff 两列（本地 / 服务端）各 284 宽 r-md 10 raised + border；列头 12/16 500 fg-3；变更行 selection 底 + accent-hover mono 12；未变行 fg-2；行高 26。
- 主按钮 accent 实心（「保留我的更改」/「保存」）；次按钮 raised + border-strong（「采用服务端」/「取消」），默认焦点在次按钮；Esc 关闭；影响计数写正文第一行。
- 危险确认（吊销密钥 / 取消运行 / 删除节点）：danger 1px 描边 + danger 文字，hover danger-bg，绝不用实心红。

### 7.8 滚动条

宽 10 · 拇指 raised-2 · r-pill 999 · 轨道透明 · hover border-strong。

## 8. 壳层几何（1440×900 基准；画板 C §07 为线框示意 + 尺寸表）

| 项 | 定稿尺寸 |
|---|---|
| 基准视口 | 1440×900；≥1280 可用；<1024 检查器改为 400 宽抽屉 |
| 玻璃侧栏 | x12 y12 · **248×876** · glass-72 · r-2xl 16 · blur 20 · 项目切换 44（x12 y12 224×44）· logo 28 accent r-sm · 导航行 36 r-md（图标 16 + 14/22）+ 右计数/版本 mono 12 fg-3 · 收藏行 34 r-sm（8px 状态点 + 13/18）· 底部 ⌘K 行 + 头像 28 + 姓名/角色 |
| 侧栏收起 | **68×876** · 只留 36×36 图标居中；主体区左界 92 |
| 玻璃顶栏 | x272 y12 · **1156×60** · glass-60 · r-2xl 16 · 内边距 12 · 返回钮 32 · 面包屑 13/18 fg-3（/ 分隔）· 场景名 16/24 500 · 版本钮 30 高（mono v12 + 草稿 tag + chev）· 保存态（6px ok 点 +「已保存 14:02」12/16 fg-3）· 右侧：头像叠组 26 + 只读/编辑 Segmented 92×30 + 校验 36 次按钮 + 运行 36 主按钮（▶ 图标） |
| 画布凹槽 | x272 y84 · **1156×804** · sunk #07070B · r-2xl 16 · 点阵 20px 节距 2px 点（dot-grid 7%）· 外沿 border 1px |
| 检查器 Sheet | x1016 y96 · **400×780** · glass-72 · r-2xl 16 · 距画布右 12 上 12 · 头：icon 36 · 名称 16/24 500 · 副行 mono 12 fg-3 · 状态胶囊运行中 70×24 · ✕ 28 · tabs 三枚（配置 / 输入输出 / 运行，高 42，2px accent 下划线）· 字段 label 13/18 fg-2 + 控件 36 宽 360 · 检查卡 360×126 r-lg 12 raised + border · 底部按钮 176×36 两枚（取消次 / 发起运行主）y=728 |
| 命令面板 | **520×712** · 窗内位置 (460, 94) 居中偏上 · glass-72 · r-xl 14 · blur 20 · 顶栏 52（search 18 fg-3 + 输入 16/22 + esc kbd）· 列表 5 组 13 行，行高 36、组标 28（12/16 fg-3，大写英文可 ls 0.6）· 选中行 selection + 2px accent 左条（x0）· 行内：图标 15 fg-3 → 标题 14/22 fg-1 + 副文 mono 12 fg-3（行内偏离）+ 快捷键 mono 12 fg-3 右对齐 · 底栏 40（↵ 打开 / ⌘↵ 重跑 / ⌘K 更多动作 / 右侧 13 项结果）· 上方分隔 glass-line |
| 概览 minimap | 画布内 (12, 688) · **160×104** · glass-72 · r-xl 12 · 头「概览」12/16 fg-3 + chev 12 · 缩略 140×68（子流程框 border-strong 0.8 + 9 节点块 border-strong/accent + 视口 glow fill + accent 描边）· 收起 **44×40** r-xl（glyph 居中） |
| 画布节点卡 | **232×72** · raised-2 · r-lg 12 · 边 border 1px（选中 accent sw-select 1.5 + shadow-sel）· 内边距 12：首行 8px 状态点 + 节点名 14/22 500 + 右 kind chip 20；次行 mono 12 fg-2（耗时 · 尝试）+ 右节点包 mono 12 fg-3 · 悬浮端口 6px 圆（fill wire，选中/运行中 accent 或 running）· 阴影 shadow-card + 内高光 |
| 子流程框 | **568×372** · surface · r-3xl 18 · 标题栏 44（flow 图标 16 accent-hover + 名称 14/22 500 + 节点数 12 fg-3 + 右 kind tag「异步调度」raised/border r-xs）· 内边距 12 · 阴影 shadow-card + 内高光 |
| 连线 | 基线 wire #666694 1.5px；运行中连线 running 2px 虚线流动（dash 6 6，900ms linear infinite）；圆角正交 Q 曲线弯角 r=10；端口圆点 6px；选中/运行中节点端口点亮 |
| 内容页（其余 9 页） | x272 起 · 顶 84 · 内边距 28px 32px · 最大宽 1360 · 12 栏栅格 · 标题 24/32 + 操作按钮；卡片 surface + border + r-xl 14；卡片内边距 16–20 |
| 控件高度 | 主按钮 36 · 小按钮 / 选择器 30 · 大按钮 40 · 输入 36 · 图标按钮 32（小 28）· 搜索 36 |
| 表格密度 | 表头 36 · 行 46 舒适 / 38 紧凑 · 单元左右 16 · 行线 1px border |
| 浮层与菜单 | 菜单行 36 / 两行 50 · 内边距 6 · 胶囊 24 · chip 20 · tabs 42 · 控件圆角 r-md 10 · 胶囊 r-pill |
| 焦点环 | 2px focus #A79CFF 外环，向外 4px（offset 2）；输入用 focus-halo 22% 3px 晕 |
| 滚动条 | 宽 10 · 拇指 raised-2 · r-pill · 轨道透明 · hover border-strong |

**语义层级**：根 bg（#0B0B10）承托玻璃浮层（侧栏 / 顶栏 / 检查器 / 概览 / 命令面板）与画布凹槽 sunk；画布凹槽内是子流程 surface → 节点卡 raised-2；页面上浮柔光 glow（ellipse 864×360 于顶部，唯一一层，x288 y-180，仅装饰）。玻璃检查器与命令面板**浮于画布之上**，不改变画布布局；⌘K 时加 scrim 58% 压暗。

## 9. 六种状态语义（+ 标签映射）

| token | 语义 | 色值（fg / bg） | 形状 | 允许出现处 |
|---|---|---|---|---|
| ok | 成功 / 通过 / 已授权 | #5FD98F / #11291D | 实心圆点 8/6 · 胶囊 ✓ | 节点卡、胶囊、表格、检查项、保存态 6px 点 |
| warn | 重试 / 告警 / 高亮 | #F5BC5A / #33260F | 实心圆点 · 胶囊 ⚠ | 节点卡、胶囊、表格、告警条 |
| danger | 失败 / 危险 / 销毁 | #FF7A8A / #3A1620 | 实心圆点 · 胶囊 ✕ · 危险描边按钮 | 节点卡、胶囊、表格、危险按钮 / 危险确认 |
| running | 正在发生（运行中） | #7FA6FF / #16223F | 实心圆点 + 光晕 + 2s 呼吸 · 胶囊圆点 · 流动虚线 2px · 呼吸外环 | 节点卡、胶囊、表格、运行中连线、运行监控 |
| queued | 排队中 / 等待 | #9C9CB8 / #1E1E2C | 静止时钟环 1.5px · 胶囊 clock | 节点卡、胶囊、表格 |
| skipped | 已跳过 / 已取消 | #8A8AA6 / #191924 | 斜杠环 1.5px + 横杠 · 胶囊 ban | 节点卡、胶囊、表格 |

**词表 7 标签 → 6 token**：成功→ok；失败→danger；运行中→running；排队中→queued；已跳过→skipped；已取消→skipped；重试 / 告警→warn。**accent（紫）不是状态色**：它表示选择、主操作、链接与光标焦点。running 胶囊内 6px 点带光晕；running 节点选中时：accent 1.5px 描边（选择）+ 蓝点呼吸（运行），两者分工明确。

## 10. 交互签名与动效

### 10.1 五条签名（各对应 sfly 真实任务）

1. **玻璃命令面板 ⌘K**：任意页面 ⌘K 呼出同一块玻璃面板（520×712，scrim 58% 压暗背景，blur 20 + 内高光）。搜索页面 / 场景 / 运行 / 动作；↑↓ 选择，↵ 打开，⌘↵ 重跑，⌘K 更多动作；Esc 关闭；无结果 → 空态。对应：全局壳层 · 画板 B。
2. **非阻塞玻璃检查器 Sheet**：画布选中节点时右侧浮出 400 宽玻璃 Sheet，不挤压画布；可继续拖拽、滚动、点选其它节点，Sheet 内容随选中即时切换（配置 / 输入输出 / 运行三 tab）；Esc 或 ✕ 收起。对应：场景编排 · 画板 A。
3. **仅运行中有运动**：静止界面零装饰动画。只有 running 会动：状态点呼吸外环 + 进入运行中节点的连线流动虚线（running #7FA6FF）。成功 / 失败 / 跳过 / 排队静止。对应：运行监控 · 场景编排画布 · 运行记录。
4. **停读日志 + 玻璃胶囊**：实时日志默认跟随尾部滚动；用户上滚即停读，底部浮出玻璃胶囊「↓ 回到最新」，点击恢复跟随；胶囊出现不遮挡最后一行（日志区底部留 44）。三态：跟随 / 停读 / 回到最新。对应：运行监控 · 日志面板。
5. **保存态光点 + 并排 diff**：保存中版本按钮旁 6px 光点；完成变「已保存 14:02」。版本冲突 → Modal：本地 / 服务端并排 diff，变更行 selection 底 accent-hover 字，主按钮「保留我的更改」。对应：场景编排顶栏 · 版本历史 · 版本冲突 Modal。

### 10.2 动效参数（CSS 变量）

| 变量 / 参数 | 值 | 用途 |
|---|---|---|
| `--dur-fast` | 150ms | hover 底色、chevron 旋转 ±90°、focus halo 出现、菜单 / Toast 离场 |
| `--dur-base` | 200ms | 菜单与命令面板进入、Toast 上移进入、检查器开合、Tab 指示条滑动 |
| `--ease-pop` | `cubic-bezier(.175,.885,.32,1.1)` | 仅 scale / translate 进入：面板 .98→1、菜单 -6px→0（无反弹） |
| `--dur-flow` | 900ms linear infinite | 运行中连线的流动虚线（stroke-dashoffset）；静止连线无动画 |
| `--dur-breathe` | 2000ms ease-in-out infinite | 运行中状态点外环呼吸：run-glow 24% spread 0→3px→0 |
| `--dur-ring` | 2000ms ease-out infinite | 选中且运行中的节点外环：sel-glow 18% → 0（1.5px 描边起） |
| slide / enter | 8px · 12px | Toast translateY 8px→0；检查器 translateX 12px→0（opacity 0→1） |
| menu shift | -6px + scale .98→1 | 下拉菜单以触发器为原点展开；关闭 150ms 无位移 |
| toast hold | 2200ms + 离场 150ms | 自动消失；hover 暂停计时；同屏最多 1 条，新条替换旧条 |
| focus | 0ms（立即） | 键盘焦点环不做过渡：2px focus 外环立即出现 / 消失 |

默认缓动 ease-out；只有 scale / translate 进入用 `--ease-pop`。

### 10.3 降级

- `prefers-reduced-motion: reduce`：所有 animation / transition 0ms；状态点静止实心；连线无流动虚线（运行中连线改静态 running 实线 2px sw-flow）；关闭呼吸、外环、菜单位移、面板 scale；Toast 立即出现停留 4s。
- `prefers-reduced-transparency: reduce` / 无 backdrop-filter：玻璃底换 raised-2 实底，去 blur 与内透明；描边改 border；阴影降 shadow-card；内高光保留；文字对比按实底复核 ≥ 4.5。
- `data-deco="low"`：去柔光、点阵、外发光、呼吸；选中只留内高光 + accent 描边；wire-run 静止实线；状态色与层级不变。

## 11. 数据口径（沿用混合压测 v12 样本；画板 A/B/C 与原型逐字一致）

- **项目**：交易系统测试（项目切换器；另有 支付网关沙箱 / 网关压测集群 仅作菜单项）。
- **场景**：混合压测 · **v12 草稿** · 9 节点 / 1 子流程（采集，5 节点）· 收藏场景 5 个（混合压测 v12、冒烟回归 v12、订单链路巡检 v9、采集批次回放 v3、结算对账回放 v7）。
- **节点**（主画布 4 + 子流程 5 = 9）：入口（ok 0.2s 尝试 1/1）· 启动采集（ok 1.4s 1/1，异步）· 持续施压（running 42.6s 尝试 2/3，负载）· 采集快照（queued 0s 尝试 0/3，快照）· 子流程「采集」内：采集入口（ok 0.4s 1/1）· 采集指标（ok 6.8s 1/1）· 归档样本（warn 3.2s 2/3）· 写入报告（danger 1.8s 3/3）· 回传结果（skipped 尝试 0/1）。
- **运行**：#4821 运行中 · 2 分 14 秒 · 当前节点「持续施压」42.6s；#4820 成功 4 分 02 秒；#4822 已发起（Toast）；#4819 失败 1 分 36 秒；#4818 已跳过 0.9 秒；#4817 重试 3.2 秒。
- **人员**：林知远（当前用户 · 平台工程师）· 周予 · 陈默。
- **Agent**：linx-sh-01 槽位 3/8 · 延迟 12ms · 在线；linx-sh-02 槽位 1/8 · 延迟 18ms。
- **节点包**：flow-core v1.2.0 · loadkit v1.8.0 · snapkit v2.1.0 · sfly-std v2.1.0。
- **日志行**：`14:02:18.204  INFO  持续施压  attempt 3/5  concurrency 48  →  PUSH_TIMEOUT 1804ms`（代码块样本：`{"error":"PUSH_TIMEOUT","attempt":3,"elapsed_ms":1804}`）。
- **口径规则**：对象标识唯一写法 `项目 › 场景(vN) › 运行(#128) › 子流程 › 节点 › 尝试号`（面包屑用 › 分隔，运行号 # 开头 mono）；时间 24 小时制 HH:mm 或 MM-DD HH:mm；耗时中文单位「4 分 02 秒」「42.6s」「0.9 秒」，表格右列等宽；状态只用 §9 的 7 标签；版本写作「v12 草稿」「v11 已发布」，节点包「name vX.Y.Z」mono；KPI 28/34 600 tabular-nums；空态不写「暂无数据」，写「还没有运行记录」+ 一句下一步。

## 12. 导航信息架构（11 个页面）

侧栏主导航 6 项：工作台 · 场景 · 运行 · Agent · 节点包 · 文档；收藏区列 5 个收藏场景；底部：命令面板 ⌘K、用户头像、用户管理 / 项目密钥 / 开发文档入口。

| 页面 | 路由 | 壳层 | 主组件 | 说明 |
|---|---|---|---|---|
| 工作台 | `/` | 内容页 | KPI 4 卡 · 最近运行表 · 收藏场景 | 落地首屏：现在在跑什么、哪里失败 |
| 场景列表 | `/scenes` | 内容页 | 搜索 · 筛选 chips · 场景卡网格 · 新建按钮 | 进入编排的主入口；按项目分组 |
| 场景编排 | `/scenes/:id` | 画布壳层 | 画板 A：顶栏 · 画布凹槽 · 检查器 Sheet · 概览 · ⌘K | 编辑 / 校验 / 发起运行 / 版本切换 |
| 运行记录 | `/runs` | 内容页 | 表格（头 36 / 行 46）· 状态胶囊 · 筛选 · 分页 | 全量历史；点行进入运行监控 |
| 运行监控 | `/runs/:runId` | 画布壳层 | 只读画布（running 流动虚线）· 日志 · 停读玻璃胶囊 · 检查器 | 实时观察 / 重跑 / 取消 / 查看产物 |
| Agent 管理 | `/agents` | 内容页 | Agent 表：linx-sh-01 槽位 3/8 延迟 12ms · 心跳点 | 槽位占用、延迟、注册状态 |
| 节点包管理 | `/packages` | 内容页 | 包表：包名 vX.Y.Z · kind chip · 来源 / 引用数 | flow-core v1.2.0 · loadkit v1.8.0 · snapkit v2.1.0 · sfly-std v2.1.0 |
| 版本历史 | `/scenes/:id/versions` | 内容页 | 版本时间线 · 并排 diff · 发布 / 回滚 | 草稿 → 发布 → 回滚；冲突入口 |
| 用户管理 | `/admin/users` | 内容页 | 用户表 · 角色胶囊 · danger 描边操作 | 项目成员与权限；仅管理员可见 |
| 项目密钥 | `/settings/keys` | 内容页 | 密钥表（前缀掩码）· 复制 · 吊销（危险确认 Modal） | API Key 与访问令牌 |
| 开发文档 | `/docs` | 内容页 | 左侧目录 240 · 正文 · 代码块 sunk mono 13/21 | 接入指南 · 节点 SDK · CLI 参考 |

## 13. 原型与画板说明

- `prototype.html`（自包含、无外链）与 `proto-5/prototype.html` 同内容：1440×900 场景编排画布高保真原型，含玻璃侧栏 / 顶栏 / 画布 / 检查器 / 概览 / 命令面板 / 版本菜单 / 项目菜单 / Toast。
- hash 直达（加载时生效）：`#cmd=1` 打开命令面板 · `#mode=readonly` 只读模式（控件禁用，不降文字对比）· `#tab=config|io|run` 检查器 tab · `#node=<id>` 选中节点（entry / dispatch / load / snapshot / collect / metrics / archive / report / sync）· `#checks=0` 收起触发前检查 · `#deco=low` 低装饰模式。
- 交互点：节点点击选中；检查器 tabs；版本按钮菜单（两行项 50 高）；项目切换菜单；概览收起/展开；命令面板（⌘K、输入过滤、↑↓、↵ 打开、⌘↵ 重跑、Esc）；运行按钮触发 Toast「已发起运行 · 混合压测 #4822」；只读模式禁用输入/按钮（`disabled` + `aria-disabled`，无可聚焦）；Toast `role="status" aria-live="polite"`。
- 画板图层：A/B 子层顺序 glow → sidebar → topbar → board（dot-grid → subflow → wires → node/* → inspector → minimap…实际 inspector 与 minimap 为 root 级）→ inspector → minimap；B 追加 scrim → command palette。C 为单层顺序排布的 00–09 九节 + footer（高度 8024）。
- 截图：`shots/fig-a-canvas-default.png` 1440×900 · `shots/fig-b-command-palette.png` 1440×900 · `shots/fig-c-spec-components.png` 1440×8024；`shots/proto-01..09-*.png` 1440×900（默认态、命令面板、只读、写入报告配置、输入输出、版本菜单、概览收起、低装饰、空态）。

## 14. 验收与审计

- 运行：`node audit/run.mjs`（内部调用本地桥 `figma-mcp.mjs call use_figma` 执行 `audit/audit.js`），输出写入 `audit/audit-output.txt`。
- 审计口径：遍历三张画板所有节点；检查 unbound fill / stroke / radius / strokeWeight（含向量与图标、含四边描边宽度别名）；monoCjk（任何 CJK 字符若其 `getRangeFontName` 不是 Noto Sans SC 即计）；文字对比度按「候选底层（bg/surface/raised/raised-2/selection/sunk）→ 祖先填充 → 覆盖文字的更早同级填充」合成取最坏，并对 glass-72/60 追加「回退 raised-2 实底」复核，阈值 4.5:1；outside（文字超出其父框）；overflowTag（`textAutoResize=NONE` 且所需高度 > 框高，或名称含 `[overflow]`）；overlaps（同一顶层图层内文字框相交 ix>3 且 iy>4；堆叠头像单字 `avatar-initial/*` 按设计叠 -6px，按名称排除）；tinyText（<12px）。
- 定稿数字：nodes 2014（A 355 / B 468 / C 1191）· texts 990（90 / 134 / 766）· 各项违规均为 **0** · VERDICT **PASS**。
- 截图命令：`node build/run.mjs` 见 `build/`；Figma 截图用 `figma-mcp.mjs call get_screenshot`（A/B maxDimension 2000；C maxDimension 9000）。

## 15. 落地清单（M3 写手照做即可）

1. 新文件 → 建变量集合 `Iris Night Deck · Tokens`（`tokens.json`，61 个）→ 单页放三张画板：A 1440×900、B 1440×900、C 1440×8024（x 间距 1640）。
2. 或直接复用本文件三个画板 `25:2` / `26:2` / `27:7`：复制前先 `duplicate()`，保留变量集合引用；其他方向的页面在本契约壳层（§8）上扩展，不改 token 名。
3. 页面清单与每页主组件见 §12；数据一律用 §11 样本；状态一律用 §9；动效与降级见 §10；组件与尺寸见 §7–§8。
4. 自检：复制 `audit/audit.js` 改 board id 后运行，目标全 0 / VERDICT PASS；再对照 §4 的「禁止」条目人工复核玻璃下层。
