# 核心流程页面规格 · pages-core.md（M4 评审冻结）

> 范围：夜航玻璃舱 Iris Night Deck「01 场景编排画布 / 02 运行监控 / 03 工作台」共 9 块画板（01-A…01-D、02-A…02-C、03-A…03-B），是 M5 落地的唯一页面级依据；主题与 token 总则见 `SPEC.md`（iris-refine）、列表与管理 12 块见 `pages-admin.md`（iris-pages）。
> 依据：Figma 文件 `GId40lD0IdWwc8PcZyYXxV`（`sfly M3 · 夜航玻璃舱 · 核心流程`，M4 开始时只读重读核对，node id 全部以本次重读为准）· 设计契约 `iris-refine/REFINED.md`（refined-1.0）· 主题包 `M3-palettes/themes/THEMES.md`（默认 = 极简白 Zinc Minimal）· `iris-core/REPORT.md` 与 `M3-palettes/themes/build/figma-fx/core/` 审计脚本 · `sfly` 仓库 `origin/dev` @ `16cf3a176`（2026-12-19）。
> 约定：文中「→」表示「当前状态 / 落地后状态」；Figma 变量名与 CSS 变量名一一对应（`--<name>`）；所有颜色数值写的是**默认模式「极简白 · 默认」**（modeId `1:0`）下的值，其余 4 个 mode 见 THEMES.md §2、§4。**演示数据（混合压测 v12 样本）不是规格**：数字、姓名、运行号只用于画板与视觉回归样本。

---

## 0. 速查

| 项 | 值 |
|---|---|
| Figma 文件 | `GId40lD0IdWwc8PcZyYXxV`，4 页：`0:1` 00 设计系统与规范 · `1:64` 01 场景编排画布 · `1:65` 02 运行监控 · `1:66` 03 工作台 |
| 变量集合 | `Iris Night Deck · Tokens`（`VariableCollectionId:1:2`）：**65 个变量 = 50 COLOR（46 配色 + 4 效果色）+ 15 FLOAT**；5 个 modes：`1:0` 极简白 · 默认（**默认**）· `21:0` 鸢尾紫 · `21:1` 极光青 · `21:2` 余烬琥珀 · `21:3` 石墨青柠 |
| effects | 342 条 = 159 条已绑 COLOR 变量（hairline / sel-glow / sel-glow-strong / run-glow / run-glow-strong 等）+ 144 条黑阴影字面量 + 39 条 BACKGROUND_BLUR（Figma 无 backdrop saturate，不伪造） |
| 画板封装 | 每块 = wrap **1864×956**（`0X-X · screen` 1440×900 @(0,56) + `0X-X · notes` 400×900 @(1464,56)），wrap x=0、y = 180 + 序号×1120；每页另有页眉板 1864×128 @(0,0) |
| 基准视口 | 1440×900；壳层（Iris 定稿）：侧栏 **248×876** @(12,12) · 顶栏 **1156×60** @(272,12) · 画布凹槽 **1156×804** @(272,84) · 检查器 **400×780** @(1016,96) · minimap **160×104** @(284,772) |
| 现状 apps/web 壳层（对照） | `--sidebar-width: 208px`、`--sidebar-width-collapsed: 56px`、`--topbar-height: 48px`（`apps/web/src/styles/tokens.css:157–159`）。**208/48 是现状值，不是 Iris 规格**；Iris 规格为 248/60 悬浮玻璃壳，迁移见 §1.3 与各块「迁移注意」 |
| 字体 | Geist（拉丁/数字，Regular/Medium/SemiBold）+ Noto Sans SC（中文，Regular/Medium/Bold）+ Geist Mono（等宽）；中文不加负字距；最小 12px |
| 主题切换 | CSS：页面加载 `iris-themes.css`，`:root` 即极简白；`<html data-theme="iris|aurora|ember|lime">` 切其它 4 套（`zinc` 或无属性 = 默认）。Figma：切变量集合 mode。切换只换颜色，不改结构 / 密度 / 字体 |

### 0.1 画板索引（node id 已对照 Figma 重读）

| 代号 | 名称 | 页面 (page id) | wrap | screen | notes | 路由（origin/dev） |
|---|---|---|---|---|---|---|
| 01-A | 场景编排画布 · 默认态 | 01 · 场景编排画布 `1:64` | `3:1644` | `3:1647` | `3:1648` | `/p/$project/orchestrations/$id` |
| 01-B | 场景编排画布 · ⌘K 命令面板 | `1:64` | `4:2` | `4:5` | `4:6` | 同上 + 全局 ⌘K（任意页） |
| 01-C | 场景编排画布 · 只读模式 | `1:64` | `13:2` | `13:5` | `13:6` | 同上（只读视图） |
| 01-D | 场景编排画布 · 保存冲突 Modal | `1:64` | `7:2` | `7:5` | `7:6` | 同上 + 版本保存冲突 |
| 02-A | 运行监控 · 运行中 | 02 · 运行监控 `1:65` | `7:482` | `7:485` | `7:486` | `/p/$project/runs/$id` |
| 02-B | 运行监控 · 失败定位 | `1:65` | `7:886` | `7:889` | `7:890` | `/p/$project/runs/$id` |
| 02-C | 运行监控 · 等待 Agent 槽位 | `1:65` | `7:1294` | `7:1297` | `7:1298` | `/p/$project/runs/$id` |
| 03-A | 工作台 · 运行概览 | 03 · 工作台 `1:66` | `7:1693` | `7:1696` | `7:1697` | `/p/$project` |
| 03-B | 工作台 · 首次使用空态 | `1:66` | `9:2` | `9:5` | `9:6` | `/p/$project` |

页眉板（1864×128 @0,0）：01 `4:1440` · 02 `5:1218` · 03 `6:313`；00 规范板 `14:2`（1440×8024 @(0,180)）+ notes `14:1252`、页眉 `14:1242`。

### 0.2 apps/web 真实路由（origin/dev，用于「对应路由」一列）

| 路由 | 文件 | 页面 / 外壳 |
|---|---|---|
| `/` | `routes/index.tsx` | `beforeLoad: movedToProject("/p/$project/")` → 跳上次项目的 `/p/$project`（不是独立页面） |
| `/p/$project` | `routes/p/$project/_shell/index.tsx` → `dashboard/Dashboard.tsx` | **工作台**（`AppShell`，面包屑「工作台」）；`/p/$project/dashboard` 重定向到这里 |
| `/p/$project/orchestrations` | `_shell/orchestrations/index.tsx` | 场景列表（AppShell） |
| `/p/$project/orchestrations/$id` | `routes/p/$project/orchestrations/$id.tsx` → `editor/ScenarioEditor.tsx` | **场景编排**（全屏，**不带 AppShell**）；search：`?run=<运行ID>`（运行状态模式）· `?node=<节点ID>`（选中节点）· `?settings=focus`（场景设置停在关注项） |
| `/p/$project/orchestrations/$id/versions` | `_shell/orchestrations/$id_.versions.tsx` | 版本历史（AppShell） |
| `/p/$project/runs` | `_shell/runs/index.tsx` | 运行记录（AppShell） |
| `/p/$project/runs/$id` | `routes/p/$project/runs/$id.tsx` → `monitor/MonitorPage.tsx` | **运行监控**（全屏，**不带 AppShell**）；search：`view`（概览/详情）· `node` · `tab`（`logs|actions|attempts|io|artifacts`）· `at`（日志定位时刻） |
| 旧地址 | `routes/orchestrations/$id.tsx` · `routes/runs/$id.tsx` · `routes/runs/index.tsx` · `routes/orchestrations/index.tsx` | 全部 `movedByIdToProject` / `movedToProject` 重定向到带项目的 `/p/$project/…`，不是页面 |
| 其它（pages-admin 范围） | `/p/$project/agents` · `/packages` · `/feishu-bots` · `/secrets` · `/settings` · `/tokens`；`/admin/users` · `/account/tokens` · `/docs`、`/docs/$page` | 见 `pages-admin.md` |

> 说明：REFINED §12 写的是不带项目的旧路径（`/scenes/:id`、`/runs/:runId`、`/settings/keys` 等）；**真实路由以 origin/dev 为准**（`#499` 之后全部在 `/p/<项目>/…` 下），例如 01 场景编排 = `/p/$project/orchestrations/$id`、02 运行监控 = `/p/$project/runs/$id`、03 工作台 = `/p/$project`、项目密钥 = `/p/$project/secrets`、用户管理 = `/admin/users`、开发文档 = `/docs`。

---

## 1. 核心流程共通的组件契约

9 块画板共用同一套壳层与组件。M5 落地时**先实现本节**，再按页铺开；任何一块的例外都在对应块里单独写明。

### 1.1 Token 读取规则（硬约束）

1. **颜色、圆角、描边宽度只读 CSS 变量，不写 JS 字面量。** 变量名 = Figma 变量名 = CSS 自定义属性（`--accent`、`--running`、`--wire`、`--r-lg`、`--sw-select` …）。原型（`iris-theme-switcher.html`，THEMES.md §11.2）里 `renderMinimap()` 曾把 `#3E3E5A` / `#8F80FF` / `rgba(143,128,255,.08)` 写死在 JS 再靠 5 条覆盖规则改色——**正式落地必须改成 `var(--border-strong)` / `var(--accent)` / `var(--mini-view-fill)` 并删掉覆盖规则**。节点卡状态色（ok/warn/danger/running/queued/skipped）、连线、minimap 缩略块、状态胶囊、焦点环同理。
2. **Alpha 写在变量自身**（`glass-72 = #18181B @0.72` 等），不叠加 paint/el opacity；禁用态不用整块 `opacity:.45`，用 `disabled-bg / disabled-fg / disabled-border` 三件套。
3. **状态 = 形 + 色 + 字**：6 组状态 token 各有形状（实心点 / 静止时钟环 / 斜杠环 / 胶囊图标）+ 中文短名；accent 不是状态色（accent = 选择、主操作、焦点；running = 正在发生）。
4. **仅运行中有运动**：running 蓝/白点呼吸 + 进入运行中节点的流动虚线；其余状态静止；`prefers-reduced-motion` 全停。
5. **玻璃只给三类面**：侧栏 / 顶栏 · 检查器 · 浮层（命令面板 / Modal / Toast / 菜单 / 日志抽屉 / minimap / 停读胶囊）。节点卡、表格、卡片、子流程一律实色（`surface` / `raised-2`）。

### 1.2 默认主题（极简白 Zinc Minimal）核心色值——迁移时写进 `iris-themes.css` 的 `:root`

| 组 | 变量 → 值（默认 mode `1:0`） |
|---|---|
| 表面 | `bg #09090B` · `surface #111113` · `raised #18181B` · `raised-2 #1E1E22` · `sunk #050506` · `glass #18181B` |
| 线条 | `border #27272A` · `border-strong #3F3F46` · `border-field #71717A` |
| 文字 | `fg-1 #FAFAFA` · `fg-2 #D4D4D8` · `fg-3 #A1A1AA` |
| 强调 | `accent #FAFAFA` · `accent-hover #E4E4E7` · `accent-fg #09090B` · `selection #27272A` · `hover #212124` · `focus #FAFAFA` |
| 状态 | `ok #3ED68A / ok-bg #0E2619` · `warn #FFDF3A / warn-bg #2B2410` · `danger #FF453A / danger-bg #2E1211` · `running #0A84FF / running-bg #0B1D33` · `queued #A1A1AA / queued-bg #1C1C1F` · `skipped #8B8B94 / skipped-bg #151517` |
| 派生 | `wire #71717A` · `glass-72 #18181B@.72` · `glass-60 #18181B@.6` · `glass-border #FFFFFF@.1` · `glass-line #FFFFFF@.06` · `hairline #FFFFFF@.05` · `dot-grid #FFFFFF@.07` · `glow #FAFAFA@.08` · `sel-glow #FAFAFA@.18` · `run-glow #0A84FF@.24` · `scrim #050506@.58` · `focus-halo #FAFAFA@.22` · `disabled-bg #1C1C1F` · `disabled-fg #8B8B94` · `disabled-border #2E2E33` · `hover-glass #FFFFFF@.07` |
| 效果色（只给 Figma effects / 可选 CSS） | `sel-glow-strong #FAFAFA@.55` · `run-glow-strong #0A84FF@.8` · `danger-glow #FF453A@.16` · `danger-glow-strong #FF453A@.45` |

其它 4 套（`data-theme="iris" | "aurora" | "ember" | "lime"`）只覆盖 46 配色 + 4 效果色 + 5 个主题字面量（`--glow-0`、`--shadow-glass-fallback`、`--logo-hi`、`--board-inset`、`--mini-view-fill`）与 4 个阴影墨色；圆角 / 描边 / 字体 / 动效变量只在 `:root` 写一次，五套共用。新代码不要写死阴影墨色或渐变终点（THEMES.md §11.3）。

### 1.3 壳层几何（9 块画板实测；1440×900 基准）

| 部件 | 位置·尺寸 | 填充 / 描边 / 圆角 / 效果 | 备注 |
|---|---|---|---|
| 根 screen | 0,0 1440×900 | fill `bg` | |
| 顶部柔光 | 288,-180 864×360（ELLIPSE） | fill `glow` | 唯一一层装饰；`data-deco="low"` 时去掉 |
| 玻璃侧栏 | 12,12 **248×876** | `glass-72` · 描边 `glass-border` 1 · `r-2xl` · 内高光 `hairline` + 外环 + 远影 + `BACKGROUND_BLUR 20` | 见 §1.4 侧栏内容 |
| 玻璃顶栏 | 272,12 **1156×60** | `glass-60` · `glass-border` 1 · `r-2xl` · 同上阴影 | 内容随页（§2/§3/§4） |
| 画布凹槽 | 272,84 **1156×804** | `sunk` · 描边 `border` 1 · `r-2xl` | 点阵 `dot-grid` 20px 节距 2px 圆点（子层 0,0,1156,804）；无阴影 |
| 检查器 Sheet | 1016,96 **400×780** | `glass-72` · `glass-border` 1 · `r-2xl` · 玻璃效果 | 浮于画布之上，不挤压画布 |
| minimap | 284,772 **160×104**（画布内 12,688） | `glass-72` · `glass-border` 1 · `r-xl` · 玻璃效果 | 收起态 44×40 `r-xl`（REFINED §8） |
| 遮罩 scrim | 0,0 1440×900 | fill `scrim`（#050506@.58） | 仅 01-B / 01-D |

- **内容页壳层（03-A/03-B）**：同 侧栏 248×876 + 顶栏 1156×60 + 柔光；无画布凹槽；内容从 x=304 起（272+32）、y=112 起；标题 24/32 `fg-1` @304,112 左右，主操作 36 高贴右（右缘 1396：如 `7:1802` 新建场景 105×36 @1291,112）；卡片 `surface` + 描边 `border` + `r-xl`；内容最大宽 1092（304…1396）。
- **现状差异**：apps/web `AppShell.tsx` 是「贴边侧栏 208px + 48px 顶栏 + `bg-surface` 侧栏 `border-r border-border-soft` 无圆角」；Iris 是「12px 外留白 + 248px 玻璃侧栏（收起 68，主体左界 92）+ 60px 玻璃顶栏 + 16px 圆角」。落地要改 `tokens.css` 的 `--sidebar-width` / `--sidebar-width-collapsed` / `--topbar-height` 并在 `AppShell` 改成悬浮圆角玻璃（`r-2xl`，`glass-72`/`glass-60`，描边 `glass-border`，回退 `raised-2`）。**编辑页与监控页仍是全屏、不带壳**（现状如此，Iris 也如此：01/02 自带顶栏，03 用 AppShell 壳）。
- **响应断点**：REFINED §8「基准 1440×900；≥1280 可用；<1024 检查器改为 400 宽抽屉」。M3 只出了 1440 画板；1024–1279 与 <1024 的收窄规则属 M5 实施规格（见 §5 待拍板）：≥1280 保持 248/400 浮层；1024–1279 侧栏可收起 68、检查器保持 400 浮层并允许临时盖住画布右缘；<1024 检查器改 400 宽底部/右侧抽屉，⌘K 面板宽 `min(520, 100vw−32)`。

### 1.4 侧栏内容（01/02/03 九块画板 + 04 十二块一致；`sidebar` 共 57 子节点）

| 区块 | 几何 / 样式 |
|---|---|
| 项目切换 | `proj · 项目切换 44` @12,12 224×44 `r-lg`；logo 28×28 @20,20 fill `accent` `r-sm` + `ic/bolt`（描边 `accent-fg`）；项目名「交易系统测试」14/22 `fg-1` @58,23；`ic/chev` 14×14 @214,27（`fg-3`） |
| 主导航 ×6 | 行 224×36 @12, y=64/102/140/178/216/254 `r-md`；图标 16×16 @22；文字 14/22 @48。顺序：工作台 · 场景 · 运行 · Agent · 节点包 · 文档。激活行 fill `selection`、字 `fg-1`、图标描边 `accent-hover`；未激活字 `fg-2`、图标 `fg-3` |
| 收藏区 | 标题「收藏场景」12/16 `fg-3` @22,306，计数「5」@218,306；5 行 224×34 @12, y=328/362/396/430/464 `r-sm`；状态点 6×6 @22,y+14（running 带光晕 / ok / warn / skipped 斜杠环）；名 13/18 @38；版本 12/16 右对齐（选中行 `accent-hover`，其余 `fg-3`）；选中行 fill `selection` |
| 底部 1 | 分隔线 `glass-line` @12,690 224×1；`kbd ⌘K` 38×22 @188,704（`raised` + 描边 `border-strong` + `r-xs`）+「命令面板」13/18 `fg-3` @22,707；「用户管理」@46,742、「项目密钥」@46,778（13/18 `fg-2`，图标 16×16 @22，`fg-3`） |
| 底部 2 | 分隔线 `glass-line` @12,816 224×1；头像 28×28 @20,832 fill `selection` +「林」12/16 `accent-hover`；「林知远」13/18 `fg-1` @58,829；「平台工程师」12/16 `fg-3` @58,847 |

> 侧栏收起态 68×876（只留 36×36 图标居中，主体左界 92）见 REFINED §8，M3 画板未出收起态。侧栏是 `AppShell` 的共享部件：03 页与 04 十二块必须同构（交叉评审发现页脚顺序差异，见 `review-pages-by-core.md`）。

### 1.5 状态胶囊 / 状态点

**状态胶囊**：高 24 · `r-pill` · 12/16 500 · 左 8 右 10 · `-bg` 底 + 主色文字 + 11px 图标（running 为 6px 圆点带光晕，无图标）。实测示例：`running 66×24`（`5:155` / 核心 `3:1969` 70×24）· `失败 59×24` · `已跳过 71×24` · `重试 59×24` · `成功 59×24`。

| 语义 | 底 | 文字/图标 | 形状 | 默认主题值 |
|---|---|---|---|---|
| 成功 / 通过 / 就绪 | `ok-bg` | `ok` | ✓ check | #0E2619 / #3ED68A |
| 重试 / 告警 | `warn-bg` | `warn` | ⚠ alert | #2B2410 / #FFDF3A |
| 失败 | `danger-bg` | `danger` | ✕ x | #2E1211 / #FF453A |
| 运行中 | `running-bg` | `running` | 6px 实心圆点 + 3px 光晕（`run-glow`） | #0B1D33 / #0A84FF |
| 排队中 | `queued-bg` | `queued` | 静止时钟环 clock | #1C1C1F / #A1A1AA |
| 已跳过 / 已取消 | `skipped-bg` | `skipped` | 斜杠环 ban | #151517 / #8B8B94 |
| 中性（只读快照 / 离线 / 当前账号） | `raised` + 描边 `border` | `fg-2` | 无图标 | #18181B / #D4D4D8 |

**词表 7 标签 → 6 token**：成功→ok；失败→danger；运行中→running；排队中→queued；已跳过→skipped；已取消→skipped；重试/告警→warn。
**状态点**：8px 用于节点卡（节点名左）与表格行；6px 用于胶囊、侧栏收藏、保存态。ok/warn/danger/running = 实心圆（仅 running 有 2s 呼吸 + 外环扩散）；queued = 静止时钟环 1.5px（`stroke queued sw-select`）；skipped = 斜杠环 1.5px + 中横杠。终态一律静止。

### 1.6 按钮 / 输入 / 分段 / kbd / 头像 / 版本钮

| 组件 | 规格（实测 + REFINED §7） |
|---|---|
| 主按钮 Primary | 36 高 · `r-md` · padding 0 14 · 14/22 500 `accent-fg` on `accent`；hover 底 `accent-hover`；图标 15 + 间距 6（如 `btn/primary · 运行 36` 74×36 @1070,12；`btn/primary · 新建场景` 105×36；`发起运行` 176×36） |
| 次按钮 Secondary | 36 高 `r-md` · 底 `raised` · 描边 `border-strong` 1 · 字 `fg-1`（`校验 78×36`、`复制运行号 98×36`、`采用服务端 104×36`） |
| 危险按钮 Danger | **描边，不用实心红**：透明底 · 描边 `danger` 1 · 字 `danger`；hover 底 `danger-bg`（`取消运行` 176×36 `7:856`、`取消排队` 84×36 `7:1411`） |
| 幽灵 Ghost | 透明底 · 字 `fg-2`；hover `hover-glass` |
| 禁用 | `disabled-bg` 底 + `disabled-border` 描边 + `disabled-fg` 字/图标；无 opacity 叠加、不可聚焦（01-C 的 `13:107`、`13:344/349/352/355`、`13:375/377`） |
| 图标按钮 | 32×32 `r-sm`（返回 32 @12,14；关闭 28×28 `r-sm`），小号 28×28 |
| 输入 / 下拉 / 搜索 | 36 高 · `r-md` · 底 `raised` · 描边 `border-field` 1 · 内边距 12 · 14/22 `fg-1`，占位 `fg-3`；等宽值 Geist Mono 13/21；chev 14 `fg-3` 右 12；focus：描边 `focus` + 3px `focus-halo` 外晕（`ctl/input 36`、`ctl/select 36` 360×36 @20,146…） |
| 分段 Segmented | 30 高 · `r-sm` · 底 `raised` · 描边 `border`；激活块 `selection` 内缩 2 高 24 `r-xs` 字 `fg-1` 500；未激活 `fg-3`（`seg · 模式切换 92×30 @880,15`，激活块 44×24 @926,17） |
| Tabs | 高 42（分隔线在 y=105，即 400 宽检查器内 0..105）；激活 14/22 500 `fg-1` + 2px `accent` 下划线（`tab underline 2px accent` 32×2 `r-pill` @160,104）；未激活 400 `fg-3`；底部分隔线 `border` |
| kbd | 高 22 · `r-xs` · mono 12 · 底 `raised` · 描边 `border-strong`（顶栏内）或 `glass-border`（玻璃面板内，如命令面板 `kbd esc 34×22`）；字 `fg-2`；左右 6 |
| 头像叠组 | 26×26 圆 · 叠放步进 20 · 2px `raised` 环形描边；单字 12/16；色对 `selection/accent-hover`、`ok-bg/ok`、`warn-bg/warn`、计数 `raised-2/fg-2`（顶栏 784/804/824/844,17） |
| 版本钮 | 30 高 104×30 @293,15 `r-sm` 底 `raised` 描边 `border`：`v12` `fg-1` + 草稿 tag + chev；旁 6px 保存态点 + 「已保存 14:02」12/16 `fg-2` |
| 焦点环 | 2px `focus` 外环，offset 2（外扩 4px 处画 r+2 的环）；输入类同时 `border-color: focus` + 3px `focus-halo` 22%；0ms 无过渡；禁用元素不可聚焦。实测：`focus ring 2px · focus` 112×44 描边 `focus` 2 `r-xl` @372,368（01-D 默认焦点在次按钮） |

### 1.7 玻璃面板 recipe（Figma ↔ CSS）

```
/* CSS（落地） */
background: var(--glass-72);                         /* 侧栏/检查器/浮层：--glass-72 = #18181B·.72；顶栏 --glass-60 */
backdrop-filter: blur(20px) saturate(140%);          /* Figma 只有 BACKGROUND_BLUR 20，无 saturate，不伪造 */
border: 1px solid var(--glass-border);               /* #FFFFFF·.1，变量真 alpha */
box-shadow: inset 0 1px 0 rgba(255,255,255,.05),    /* hairline */
            0 0 0 1px rgba(0,0,0,.4), 0 16px 40px -12px rgba(0,0,0,.6);   /* 顶栏远影 .6；modal 用 shadow-modal 0 24px 64px -16px .7 */
/* 玻璃内分隔线 --glass-line；玻璃面行 hover --hover-glass */
```
**回退**：`prefers-reduced-transparency: reduce` 或 `@supports not (backdrop-filter: blur(1px))` → 底改 `raised-2` 实色、去 blur、描边改 `border`、阴影降 `shadow-card`、内高光保留。`data-deco="low"` → 去 `glow` / `dot-grid` / `sel-glow` / `run-glow` / 呼吸，选中只留 `accent` 1.5px 描边 + 内高光。`prefers-reduced-motion: reduce` → 全部 0ms，状态点静止，运行中连线改静态 running 实线 2px（`sw-flow`）。

### 1.8 节点卡 / 连线 / 子流程框 / minimap（画布三件套）

| 组件 | 规格（Figma 实测） |
|---|---|
| 节点卡 | **232×72** · `raised-2` · `r-lg` 12 · 描边 `border` 1 · 内阴影 `hairline` + 卡片阴影；首行：8px 状态点 @14,23 + 节点名 14/22 `fg-1` + 右上 kind chip（高 20 `r-xs`：未选 `raised` + `border` + 字 `fg-2`；选中 `selection` + 描边 `selection` + 字 `accent-hover`，宽 36）；次行 mono 12/16 `fg-2`（耗时 · 尝试，如「42.6s · 尝试 2/3」；queued「排队中 · 尝试 0/3」；skipped「已跳过 · 尝试 0/1」） |
| 节点卡状态 | 默认：描边 `border`；**选中**：描边 `accent` `sw-select` 1.5 + `sel-glow`（`shadow-sel`）；**运行中**：状态点 `running` + 光晕（DS `run-glow` 系）+ 呼吸；**失败高亮**（02-B `load`）：描边 `danger` 1.5（`7:1136`）+ danger 光晕；**skipped**：字降 `fg-3`、点变斜杠环；**queued**：字保持 `fg-1`/`fg-2`，点变时钟环；槽位入口 `port · 子流程入口圆点` 6×6 fill `wire` |
| 连线 | 基线 `wire` 1.5px（zinc `#71717A`），圆角正交（弯角 r=10），端口圆点 6px；运行中连线：`running` 2px 虚线（dash 6 6，900ms linear infinite，`--dur-flow`），只画「进入运行中节点」的边（01-A/02-A `wires · running 流动虚线`）；静态页（02-B/02-C）无 running 边 |
| 子流程框 | 01 页 **568×372** @88,310（`3:1873`）· 02 页紧凑重排 **568×308** @88,200（`7:699`/`7:1101`/`7:1513`）；`surface` · `r-3xl` 18 · 描边 `border` 1 · 内高光 + 卡片阴影；标题栏 44：`ic/flow` 16 `accent-hover` + 「子流程 · 采集」14/22 `fg-1` +「5 节点」12/16 `fg-3` + 右侧 `subflow-mode`「异步调度」chip（raised + border + `r-xs`，490,11 64×22） |
| minimap | `minimap · 玻璃概览 160×104`（`3:2016`）玻璃；头「概览」12/16 `fg-3` @10,? + `ic/chev` 12×12 @139,10；缩略图 140×68 @10,30：子流程框 `border-strong` 0.8 描边（`sw-hair`）、9 个节点块 24×8（普通 fill `border-strong`，选中 fill `accent`），视口框 61×69 fill `glow` + 描边 `accent` 1（`3:2031`）。**颜色全部读 CSS 变量**（`--border-strong` / `--accent` / `--mini-view-fill` / `--glow`） |

### 1.9 字体与字号阶梯（10 级；实测 9 块 screen 最小 12px，无 11px）

| 名称 | 字号/行高 | 字重 | 字体 | 核心流程用法 |
|---|---|---|---|---|
| hero | 28/34 | 600 | Geist SemiBold / Noto Bold | 03-A KPI 主数字（tabular-nums） |
| title | 24/32 | 600 | Geist SemiBold / Noto Bold | 03-A/03-B 页标题「工作台」（中文，字距 0） |
| section | 20/28 | 600 | Geist SemiBold / Noto Bold | 03-B「还没有运行记录」 |
| lead | 16/24 | 500 | Geist Medium / Noto Medium | 顶栏场景名 16/24、03-A 区块标题「最近运行」「收藏场景」、01-D Modal 标题 16/24、检查器节点名 16/24 |
| body-strong | 14/22 | 500 | Medium | 按钮、节点名、选中行、菜单行标题、标签 |
| body | 14/22 | 400 | Regular | 正文、表格、输入框 |
| meta | 13/18 | 400 | Regular | 侧栏收藏名、表头、字段 label、说明、卡片副文 |
| caption | 12/16 | 400 | Regular | 胶囊文字、kbd、图注、时间戳辅助、版本号、节点次行（mono-sm） |
| mono | 13/21 | 400 | Geist Mono（+Noto 回退） | 日志、代码块、运行号 `#4821` 13/20、耗时列 13/20、输入值 |
| mono-sm | 12/16 | 400 | Geist Mono + Noto | 节点次行、时间、键名 |

### 1.10 动效参数与降级

`--dur-fast:150ms`（hover 底、chevron ±90°、focus halo、离场）· `--dur-base:200ms`（菜单/命令面板进入、Toast、检查器开合、Tab 指示条）· `--ease-pop:cubic-bezier(.175,.885,.32,1.1)`（仅 scale/translate 进入）· `--dur-flow:900ms linear infinite`（流动虚线）· `--dur-breathe:2000ms ease-in-out infinite`（running 点外环 `run-glow` 24% spread 0→3→0）· `--dur-ring:2000ms ease-out infinite`（选中且运行中的外环）· Toast 停留 2200ms、离场 150ms、hover 暂停、同屏 1 条；命令面板 `-6px + scale .98→1`（200ms）；焦点 0ms。三类降级同上 §1.7。

---

## 2. 01 场景编排画布（`/p/$project/orchestrations/$id`）

> 页面 `1:64`「01 · 场景编排画布」；4 块：01-A 默认 `3:1644` · 01-B ⌘K `4:2` · 01-C 只读 `13:2` · 01-D 保存冲突 `7:2`；页眉 `4:1440`。
> 对应现状：`routes/p/$project/orchestrations/$id.tsx` → `editor/ScenarioEditor.tsx`（全屏，无 AppShell）。组件：`EditorChrome.tsx`（`EditorTopLeft`/`EditorTopRight`）、`FlowCanvas.tsx`、`NodeCard.tsx`、`SubflowRegions.tsx`、`FlowEdge.tsx`、`AnnotationBoxes.tsx`、`CanvasDock.tsx`/`CanvasToolbar.tsx`/`CanvasMenu.tsx`/`AddNodeMenu.tsx`/`EdgeMenu.tsx`/`NodeMenu.tsx`/`PaneMenu.tsx`/`EditorMenu.tsx`、`OutlinePanel.tsx`、`editor/inspector/Inspector.tsx`（`SCENARIO_TABS`）、`run-drawer/RunDrawer.tsx` + `run-drawer/checks.ts`（触发前检查）、`versions/ConflictDialog.tsx`、`versions/useVersionedDraft.ts`、`app-shell/CommandPalette.tsx`。

### 2.1 01-A 场景编排画布 · 默认态（wrap `3:1644` · screen `3:1647` · notes `3:1648`）

**目的与用户任务**：在画布上读懂「这一次压测由哪些节点、按什么顺序、在哪个子流程里执行」，选中一个节点后在右侧玻璃检查器里配置并核对「触发前检查」，然后从顶栏「运行」或检查器「发起运行」发起运行；顶栏同时承担版本（v12 草稿）、保存态（已保存 14:02）、模式（编辑/只读）、协作头像。

**布局几何**
- 壳层：柔光 `3:1649` · 侧栏 `3:1650` · 顶栏 `3:1733` · 画布凹槽 `3:1773` @272,84 1156×804 · 检查器 `3:1961` @1016,96 400×780 · minimap `3:2016` @284,772 160×104（§1.3/§1.4）。
- 顶栏 `3:1733`（1156×60，30 子）：返回 `btn/icon · 返回 32` @12,14；面包屑 13/18 `fg-3`「交易系统测试 / 场景编排」；场景名「混合压测」16/24 `fg-1`；版本钮 `ver-btn · v12 草稿` @293,15 104×30（`v12` + 草稿 tag + chev）；保存态 `dot/ok` 6px @409,27 +「已保存 14:02」12/16 `fg-2`；右侧头像叠组（林/周/陈/+2，26×26 @784/804/824/844,17）；`seg · 模式切换 92×30` @880,15（激活块 44×24 @926,17，编辑/只读）；`btn/secondary · 校验 36` 78×36 @982,12（ic/shield 15）；`btn/primary · 运行 36` 74×36 @1070,12（ic/play 12，唯一 accent）。
- 画布 `3:1773`：点阵 `3:1774`（98 个 2px 圆点）；子流程框 `3:1873` @88,310 568×372（标题「子流程 · 采集」+「5 节点」+ chip「异步调度」@490,11）；连线层 `3:1883`「wires · 8 条圆角正交连线」+ `3:1893`「wires · running 流动虚线 2px（仅进入运行中节点）」；端口 `3:1895` @225,307 6×6 `wire`；9 张节点卡 232×72：`entry 入口` `3:1896` @112,66 ok（0.2s · 尝试 1/1，chip 入口）· `dispatch 启动采集` `3:1903` @400,66 ok（1.4s · 尝试 1/1）· `load 持续施压` `3:1910` @112,188 **selected · running**（accent 1.5 描边 + sel-glow；42.6s · 尝试 2/3；chip 负载选中态）· `snapshot 采集快照` `3:1917` @400,188 queued（排队中 · 尝试 0/3）· 子流程内 5 张：`collect 采集入口` `3:1924` @112,362 ok（0.4s · 尝试 1/1）· `metrics 采集指标` `3:1931` @400,362 ok（6.8s · 尝试 1/1）· `archive 归档样本` `3:1938` @112,478 warn（3.2s · 尝试 2/3）· `report 写入报告` `3:1945` @400,478 danger（1.8s · 尝试 3/3，描边 danger 1）· `sync 回传结果` `3:1952` @112,594 skipped（已跳过 · 尝试 0/1）。
- 检查器 `3:1961`（400×780）：头 105 高：`insp-ico 36` @20,16（raised-2，r-md，ic/pkg 18 `accent-hover`）+ 节点名「持续施压」16/24 + 副行「load · loadkit v1.8.0」mono 12 `fg-3` + 状态胶囊 `capsule · 运行中` @282,22 70×24（running-bg，6px 点带光晕）+ 关闭 28×28 @358,20；tabs：配置 / 输入输出 / **运行**（active，下划线 32×2 @160,104），分隔线 `border` y=105；字段（label 13/18 `fg-2` + 控件 360×36 @20）：执行 Agent → `ctl/select 36` @20,146（`raised`、描边 `border-field`、r-md、chev 14 @354,157；值「linx-sh-01 · 槽位 3/8」14/22 `fg-1`）；目标地址 target → `ctl/input 36` @20,218（值 `https://api.example.com/orders` Geist Mono 13/21 `fg-1`）；并发数 concurrency → `ctl/input 36` @20,290（`48`）；持续时长 duration (s) → `ctl/input 36` @20,362（`240`）；`checkcard · 触发前检查（展开）` `3:1994` @20,412 360×126（`raised` + `border` `r-lg`：标题 14/22 `fg-1` + chev 14 + 右侧胶囊「3 项通过」83×24 ok-bg @265,10；三行 13/18 `fg-2`：节点包 loadkit@1.8.0 已授权 / Agent 槽位可用（3/8）/ 参数类型与上游输出匹配，各带 ic/check 13×13 `ok`）；底部两枚 176×36 @y728：`btn/secondary · 取消` @20,728 · `btn/primary · 发起运行` @204,728。
- minimap：见 §1.8（选中块 = 持续施压对应 `accent` 块 `3:2024`，视口框 `3:2031`）。

**区域与组件清单**：玻璃侧栏 · 玻璃顶栏（编辑器型）· 画布凹槽（点阵 / 子流程框 / 连线 / 节点卡 / 端口）· 玻璃检查器（头 + tabs + 字段 + 触发前检查卡 + 底按钮）· 玻璃 minimap · 顶部柔光。

**状态与变体**：默认（本块）；选中（accent 1.5 + sel-glow）；运行中（running 点 + 光晕 + 流动虚线进入）；queued / ok / warn / danger / skipped 节点；检查器 tab 运行（其余两 tab 配置、输入输出在 REFINED 画板 B/C 与 §7.2 有规格，本文件只出「运行」态）。保存态：`dot/ok` +「已保存 14:02」；保存中为 6px 光点 +「保存中…」（REFINED §10.1 签名 5）；冲突 → 01-D。

**交互与键盘**
- 点节点卡选中 → 检查器内容即时切换（不挤压画布）；`Tab`/`Shift+Tab` 在画布节点（`data-node-id` 卡片可聚焦）、检查器控件、顶栏按钮之间按 DOM 顺序移动；方向键在画布节点间浏览（现状 `use-canvas-keyboard.ts`）；`Delete` 删除选中节点（多选整组）；节点/连线/面板各有右键菜单（`EditorMenu` / `NodeMenu` / `EdgeMenu` / `PaneMenu`）。
- 检查器：`tabs` 三枚可点（激活下划线 2px accent 滑到激活项）；Esc 收起检查器并把焦点还给选中节点；字段 focus 描边 `focus` + 3px `focus-halo`；输入失焦/回车提交；错误字段不保存。
- 顶栏：`校验` → 检查结果（`EditorTopLeft` 的 warnings/fieldErrors 计数）；`运行` → 触发前检查 → 发起运行（现状 `RunDrawer`：右侧抽屉，含预检清单，预检有阻断项则不能触发）；`⌘K` 打开命令面板（01-B）；`⌘S` 保存；`⌘↵` 运行（现状快捷键）。
- 只读禁用逻辑：见 01-C。
- focus 环：2px `focus` 外环 offset 2；输入类 `focus` 描边 + `focus-halo`；0ms。

**数据口径与文案要点**（混合压测 v12 样本；演示数据不是规格）：项目「交易系统测试」；场景「混合压测 · v12 草稿 · 9 节点（4 主画布 + 子流程「采集」5）」；节点名/耗时/尝试次数见上；检查器值 `linx-sh-01 · 槽位 3/8`、`https://api.example.com/orders`、`48`、`240`；触发前检查 3 项通过。文案规则：耗时中文单位（「2 分 14 秒」「42.6s」）、版本「v12 草稿」、运行号 `#4821` mono、字段标签「中文名 英文键」（目标地址 target / 并发数 concurrency / 持续时长 duration (s)）。

**e2e / DOM 钩子保留点**
- 必须保留：画布节点卡 `data-node-id`（`NodeCard.tsx:136`；`FlowCanvas.tsx:627`、`ScenarioEditor.tsx:186`、`use-canvas-keyboard.ts:44,66`、`WARNING` 徽标 `WarningBadge` 依赖）；画布区域 `data-canvas-region`（`ScenarioEditor` 快捷键与焦点恢复）；注释框 `data-annotation-band` / `data-annotation-band-lift` / `data-annotation-color`（`AnnotationBoxes.tsx:279,295`；`annotations.spec.ts:488`）；节点 `data-status` / `data-state`；画布缩放 `data-testid="zoom-range"`；`data-lod`（缩放细节）；`data-testid="canvas-run"`（运行状态叠加）。
- 角色/语义：`role="tablist"` + `role="tab"` + `role="tabpanel"`（现状 Radix Tabs，`focusInspector` 依赖 `[role="tabpanel"]`）；`aria-current="page"`（侧栏）；`aria-label="返回场景编排"`、`aria-label="模式"`。
- 建议保留：`node-total`、`node-summary`、`node-activity`、`run-inspector-body`、`node-error-location`、`run-error-location`。

**与现状 apps/web 的差异 / 迁移注意**
1. **壳层**：现状编辑页全屏（无 AppShell），顶栏是绝对定位的 `EditorTopLeft`/`EditorTopRight` 胶囊按钮（`rounded-md px-1.5`、`Segmented` 高 30）；Iris 改为「悬浮玻璃顶栏 1156×60 @272,12 `glass-60` `r-2xl` + 玻璃侧栏 248×876 @12,12」——即编辑页也带侧栏（只读导航，可收起），左侧留 248+12。落地：把侧栏做成共享 `AppShell` 的同一组件（可传 `variant="canvas"`），画布区缩进 272、顶 84、右 12 底 12。
2. **顶栏按钮**：现状 `mode` 分段「编辑/运行」在左、保存态仅「已保存」文字；Iris 分段在右（880,15）、保存态加 6px 点、`校验` 带 shield 图标、`运行` 带 play 图标。无顶部「返回场景编排」文字链接 → 圆形图标按钮 32。
3. **检查器**：现状 `Inspector.tsx` 是 Radix Tabs + 右贴边面板；Iris 为玻璃 Sheet 400×780 @1016,96（距顶 12、距右 12、圆角 16），头含 icon 36 + 状态胶囊 + 关闭 28；字段 360 宽、控件 36 高；「触发前检查」折叠卡在检查器内（现状在 `RunDrawer` 抽屉里）——迁移时两处复用同一个 `checks.ts` 结果组件：检查器内只展示（标题 + 胶囊 + 3 行），`RunDrawer` 里可交互（「前往」定位）。
4. **画布**：现状基于 `@xyflow/react`，节点卡样式在 `NodeCard.tsx` + `tokens.css` 的 `--canvas-*`；Iris 节点卡 232×72 `raised-2` `r-lg`，状态点 8px 在左，kind chip 在右上，次行 mono。连线：现状 `FlowEdge.tsx`（`edge-path.ts` 正交）→ 保留算法，颜色改 `--wire` / `--running`，线宽 `--sw-wire` 1.5 / `--sw-flow` 2，流动虚线用 `--dur-flow`。
5. **要删的旧样式/旧值**：`tokens.css` 第 3 层 `--canvas-*` 里的旧色（`--canvas-node-bg: var(--raised)`、`--canvas-edge`、`--canvas-subflow: var(--base-violet-400)` 等）改为指向新语义 token；`--canvas-subflow` 在整个 Iris 体系里不再用紫（子流程框 = `surface`，标题图标 `accent-hover`）。`design-rules.test.ts` 的「组件里不写色值」「圆角只 4/6/8/12」两条与新体系冲突——见 §5 待拍板（新体系 8 档圆角 6/8/10/12/14/16/18/999；色值全部走 CSS 变量，规则应改为「组件不写十六进制/rgb/hsl，用 `var(--…)`」）。
6. **侧栏**：现状 208 宽贴边、7 项主导航（含飞书机器人）；Iris 侧栏 6 项（工作台 · 场景 · 运行 · Agent · 节点包 · 文档）+ 收藏 5 + 底部 命令面板/用户管理/项目密钥/用户。**飞书机器人（`/p/$project/feishu-bots`）在 Iris 侧栏没有入口**——见 §5。
7. **主操作**：每块恰好 1 个 accent 主按钮。01-A 是顶栏「运行 36」（`3:1749`），检查器内「发起运行」同名 accent（同为 `accent` 填充）——落地时同一时刻只允许一个 accent 主操作可见：检查器打开时顶栏「运行」改次按钮或隐藏（见 §5 待拍板）。

### 2.2 01-B 场景编排画布 · ⌘K 命令面板（wrap `4:2` · screen `4:5` · notes `4:6`）

**目的与用户任务**：任意页面 ⌘K 呼出同一块玻璃命令面板（交互签名 1）；在编排画布上它浮在原位不动的 01-A 之上（scrim 压暗），用于快速跳到场景 / 运行 / Agent / 执行动作（重跑、切换项目、切只读）。

**布局几何**：底图 = 01-A 全量（柔光 `4:7`、侧栏 `4:8`、顶栏 `4:91`、画布 `4:131`、检查器 `4:319`、minimap `4:374`，位置尺寸与 01-A 相同）；`scrim · 命令面板遮罩` `4:390` 0,0 1440×900 fill `scrim`；`command palette · ⌘K 520×712 · glass-72` `4:391` @**460,94** 520×712 `r-xl` 14 · `glass-72` · `glass-border` 1 · 玻璃效果。
- 顶栏 52 高：`ic/search` 16 @16,18（`fg-3`）；输入行 16/24 `fg-3` 占位「搜索场景、运行、Agent 或输入命令…」（有输入时 16/22 `fg-1`）；`kbd esc` 34×22 @472,15（`raised` + `glass-border`）；分隔线 `glass-line` `4:399` 0,51 520×1。
- 列表：5 组 13 行，行高 36（x=6，宽 508，`r-xs`），组标 12/16 `fg-3`，行内：图标 16 `fg-3` @12,10 → 标题 14/22 `fg-1` + 副文 12/16 `fg-3` + 快捷键 mono 12 `fg-3` 右对齐。实测行 y：86 混合压测（选中，含 `sel bar 2px accent` `4:402` 0,8 2×20 `r-pill`）· 122 #4821 混合压测 · 158 linx-sh-01（以上「最近」组，带 ⌘1/⌘2/⌘3）；「运行」组 222 #4821 混合压测（运行中 · 持续施压 42.6s）· 258 #4820 混合压测（成功 · 4 分 02 秒）；「场景」组 322 混合压测（v12 草稿 · 9 节点）· 358 冒烟回归（v12 已发布 · 6 节点）· 394 订单链路巡检（v9 已发布 · 7 节点）；「Agent」组 458 linx-sh-01（在线 · 槽位 3/8 · 延迟 12ms）· 494 linx-sh-02（在线 · 槽位 1/8 · 延迟 18ms）；「动作」组 558 重跑最近一次（#4820 混合压测 · ⌘↵）· 594 切换项目（交易系统测试）· 630 切换为只读模式（当前：编辑模式）。
- 底栏 40 高：分隔线 `glass-line` `4:493` 0,671 520×1；`kbd ↵` 22×20 @14,682 · `kbd ⌘↵` 26×20 @82,682 · `kbd ⌘K` 26×20 @154,682 及其标签 12/16 `fg-2`（打开 / 重跑 / 更多动作）；右侧「13 项结果」12/16 `fg-3`。

**状态与变体**：默认（13 项结果，首项选中）；输入过滤后（REPORT 记录：输入「混」→ 13 项）；无结果 → 空态 52px 图标泡 +「没有匹配的结果」+ 下一步「试试「运行」「场景」或「Agent」」+ 幽灵按钮「清空搜索」（REFINED §7.6）；同一面板也在 04 页/03 页呼出（全局）。

**交互与键盘**：`⌘K` 开/关；输入即时过滤；`↑↓` 选择（选中行 `selection` + 2px accent 左条）；`↵` 打开；`⌘↵` 重跑；`⌘K`（面板内）更多动作；`Esc` 关闭并还原焦点到触发元素；`⌘1/2/3` 最近项直达；点 scrim 关闭；打开时 `aria-modal` 焦点陷阱在面板内；背景 `aria-hidden`/`inert`。焦点环按 §1.6。

**数据口径**：首行「混合压测」副文「场景 · v12 草稿 · 9 节点」；运行行副文「状态 · 耗时」；Agent 行「Agent · 在线 · 槽位 x/8」；动作行两行（标题 + 副文）。

**e2e/DOM 钩子**：`data-testid` 对应现状命令面板的可测点（`command-palette-scroll.spec.ts` 依赖列表滚动容器）；输入 `aria-label="命令"`；保留 `role="combobox"`/`listbox`（现状 `components/ui/command.tsx` 基于 cmdk）语义与 `data-slot="command-*"` 若沿用 Radix/cmdk。

**与现状差异 / 迁移注意**：现状 `CommandPalette.tsx` 占位「搜索页面、场景，或输入命令…」（运行选择模式为「搜索要运行的场景…」），分组/命令来自 `usePaletteCommands`/`shortcuts.tsx` 注册表；Iris 版把占位改为「搜索场景、运行、Agent 或输入命令…」，面板 520×712 玻璃 `glass-72` + scrim，行高 36、选中行左侧 2px accent 条、底部按键提示条 + 「N 项结果」。落地：保留 cmdk 的过滤/键盘逻辑，只换外层容器样式（Dialog 内容 → 玻璃面板）与行布局（图标 + 标题 + 副文 + 快捷键）。

### 2.3 01-C 场景编排画布 · 只读模式（wrap `13:2` · screen `13:5` · notes `13:6`）

**目的与用户任务**：无权编辑（或用户切到只读）时仍可浏览场景、查看节点配置与触发前检查；所有可改配置的控件置灰但文字保持可读（不降对比），明确告诉用户「切换到编辑后可修改」。

**布局几何**：底图同 01-A（`13:7` 柔光 · `13:8` 侧栏 · `13:91` 顶栏 · `13:131` 画布 · `13:319` 检查器 · `13:379` minimap）；节点卡位置同 01-A（`load` 仍为 selected · running）。
- 顶栏 `13:91` 差异：`seg active` @882,17（只读激活，换到左半）；保存态 `dot/queued` 6px @409,27（时钟环描边 `queued` `sw-select`）+「只读快照 · v12」12/16 `fg-3`；`btn/primary · 运行 36 · disabled` `13:107` 74×36 @1070,12（`disabled-bg` + `disabled-border`，字/图标 `disabled-fg`）；`btn/secondary · 校验 36` `13:111` 仍可用（raised + `border-strong`）。
- 检查器 `13:319` 差异：头下加 `ro-banner · 只读模式说明` `13:338` @20,122 360×36（`raised` + `border` `r-md`，`ic/eye` 14 +「只读模式 — 切换到「编辑」后可修改运行配置」13/18 `fg-2`）；字段下移：`ctl/select 36 · disabled` `13:344` @20,194、`ctl/input 36 · disabled` `13:349` @20,266、`13:352` @20,338、`13:355` @20,410（`disabled-bg` 底 + `disabled-border` 1 + `disabled-fg` 字/chev，`r-md`）；`checkcard · 触发前检查（展开）` `13:357` @20,460 360×126（与 01-A 同构，仍显示 3 项通过）；底部两枚 176×36 均 disabled：`13:375`（取消）@20,728、`13:377`（发起运行）@204,728（`disabled-bg` + `disabled-border`）。
- 顶栏头像、版本钮、tabs 不变（tabs 仍可切：配置/输入输出/运行只读浏览）。

**状态与变体**：只读（本块）；只读快照胶囊（`raised` + `border`、字 `fg-2`，用于 02 页顶栏）。

**交互与键盘**：只读时所有输入/下拉/按钮 `disabled` + `aria-disabled="true"`、无可聚焦（不进入 Tab 顺序）、不响应指针；`校验` 仍可点；tabs、minimap、节点选中、滚动可操作；`Esc` 收起；命令面板里的「切换为只读模式 / 切换为编辑模式」动作可切换；切到「编辑」前若无权 → 禁用并提示原因（tooltip）。禁用色全部是变量（无 opacity）。

**数据口径**：与 01-A 同（值不变，只置灰）；保存态文案「只读快照 · v12」。

**e2e/DOM 钩子**：`aria-disabled="true"` 与原生 `disabled` 并存，供 `toBeDisabled()` 断言；保留 `data-testid="node-summary"` 等只读检查器钩子；禁止用 CSS `pointer-events:none` 代替 `disabled`。

**与现状差异 / 迁移注意**：现状 `mode` 分段只有「编辑 / 运行」两态（`EditorChrome.tsx:92` `aria-label="模式"`，`value === "run"`）；Iris 的只读是第三种视图（`#mode=readonly` 原型）：顶栏模式分段改为「编辑 / 只读」（运行查看走 `?run=` 或切到运行监控页 02），或在「编辑 / 只读」分段旁保留「运行」入口——见 §5 待拍板（与现状「运行状态模式」的关系）。现状无只读检查器横幅与禁用字段；`Inspector.tsx` 的字段组件需支持 `disabled` 三件套。无权的判定沿用现状（后端 403 / 角色只读）。

### 2.4 01-D 场景编排画布 · 保存冲突 Modal（wrap `7:2` · screen `7:5` · notes `7:6`）

**目的与用户任务**：保存 v12 草稿时服务端已有他人的更新（周予 14:06）→ 用并排 diff 让用户看清本地与服务端的差异，做出「保留我的更改（覆盖服务端）」或「采用服务端（丢弃本地 3 处修改）」的决定（交互签名 5）。

**布局几何**：底图 = 01-A 全量（`7:7` 柔光 · `7:8` 侧栏 · `7:91` 顶栏 · `7:131` 画布 · `7:319` 检查器 · `7:374` minimap）+ `scrim · 保存冲突遮罩` `7:390` 0,0 1440×900 `scrim`；`modal · 保存冲突 628×428 · glass-72 · r-3xl` `7:391` @**406,236** 628×428 `r-3xl` 18 · `glass-72` · `glass-border` 1 · 内高光 + 外环 + 远影 + `BACKGROUND_BLUR 20`（`shadow-modal` 外影）。r-3xl = 18 是交互签名 5 对 Modal 的指定（REFINED §7.7 的通用 Modal 样例写 16；本文件按 18 冻结，见 §5）。
- 头：标题「保存冲突」16/24 `fg-1` @24,20；`btn/icon · 关闭 28` `7:393` @576,18（ic/x 15 `fg-2`）；说明 13/18 `fg-2`「检测到 3 处不同：本地草稿与周予在 14:06 保存的服务端版本冲突。」；元信息行 12/16 `fg-3`：「节点 · 持续施压（load）· 运行配置」左 ·「7 行 · 3 处变更」右。
- 并排 diff：两列各 **284×210** `r-md` 10 `raised` + `border` 1：左 `diff col · 本地 · 林知远` `7:399` @24,108（列头「本地 · 林知远」+「14:08」12/16 `fg-3`，分隔线 `border` @0,27）；右 `diff col · 服务端 · 周予` `7:420` @320,108（「服务端 · 周予」+「14:06」）。7 行 × 26 高：`concurrency 48 ↔ 32`（变更行 `selection` 底 + 值 `accent-hover` mono 12）、`duration_s 240`（未变 `fg-2`）、`retries 2 ↔ 3`（变更）、`interval_ms 250 ↔ 500`（变更）、`timeout_s 90`、`batch_size 240`、`ramp_up_s 10`。变更行矩形 `7:403/408/411`（本地）与 `7:424/429/432`（服务端）`selection`。
- 后果说明 12/17 `fg-3`（HEIGHT）：「保留我的更改：以本地草稿覆盖服务端 v12（周予下次打开会看到新版本）。采用服务端：丢弃本地 3 处修改。」
- 底部：`kbd esc` 36×22 @24,379（raised + `border-strong` + `r-xs`）+「关闭」12/16 `fg-3`；右侧次按钮 `btn/secondary · 采用服务端` `7:447` 104×36 @376,372，**默认焦点**：`focus ring 2px · focus` `7:446` 112×44 @372,368（描边 `focus` 2、`r-xl`）；主按钮 `btn/primary · 保留我的更改` `7:450` 112×36 @492,372（`accent`，字 `accent-fg`）。

**状态与变体**：保存冲突（本块）；无冲突保存路径 = 顶栏保存态（01-A）；加载/对比失败（diff 读不到）→ 对应按钮禁用并显示错误行（REFINED §7.7 的通用规则）。

**交互与键盘**：打开时焦点落在**次按钮「采用服务端」**（安全默认）；`Tab` 在 关闭 → 采用服务端 → 保留我的更改 间循环（焦点陷阱）；`Esc` 关闭（= 取消，不保存）；点 scrim 关闭；`↵` 触发当前焦点按钮；主按钮在右（`accent`），次按钮在左。危险语义：覆盖服务端会写明后果（「周予下次打开会看到新版本」）。

**数据口径**：本地 · 林知远 14:08 / 服务端 · 周予 14:06；7 行 3 处变更（concurrency 48↔32、retries 2↔3、interval_ms 250↔500）；节点「持续施压（load）· 运行配置」。

**e2e/DOM 钩子**：`role="dialog"` + `aria-modal="true"` + `aria-labelledby`（标题）；现状 `versions/ConflictDialog.tsx` 用 Radix Dialog；保留「焦点默认在次按钮」与 Esc 关闭的断言。

**与现状差异 / 迁移注意**：现状 `ConflictDialog.tsx` 是「另存为（输入新名字提交）」+「丢弃本地」+ 关闭（`Button variant="danger"` 销毁本地）——与 Iris「并排 diff + 保留我的更改（accent 主）/ 采用服务端（次，默认焦点）」不同：Iris 把「保留我的更改」作为主操作、危险样式只用于销毁，不再用实心红主按钮。落地：替换对话框内容为两列 diff（复用 `@sfly/orchestration` 的 `diffDocuments`），保留 `useVersionedDraft` 的冲突检测；「另存为」入口移到版本历史页（如产品仍需要）。Modal 圆角 18（`r-3xl`）与 REFINED §7.7 的 16 之差见 §5。

---

## 3. 02 运行监控（`/p/$project/runs/$id`）

> 页面 `1:65`「02 · 运行监控」；3 块：02-A 运行中 `7:482` · 02-B 失败定位 `7:886` · 02-C 等待 Agent 槽位 `7:1294`；页眉 `5:1218`。
> 对应现状：`routes/p/$project/runs/$id.tsx` → `monitor/MonitorPage.tsx`（全屏，无 AppShell）；组件：`MonitorTopBar.tsx`、`Timeline.tsx`/`TimelineRows.tsx`、`BottomPanel.tsx`（页签 `logs` 日志 / `actions` 动作 / `attempts` 尝试 / `io` 输入输出 / `artifacts` 产物，`BottomPanel.tsx:56–60`）、`LogList.tsx` + `log-follow.ts`（停读跟随）、`Overview.tsx`、`FailureArea.tsx`、`Attention.tsx`、`NodeSummary.tsx`、`QueueWaitNote.tsx`/`queue-wait.ts`、`monitor-state.tsx`、`run-link.ts`（`view/node/tab/at`）、`live-run.ts`。
> **结构说明（如实）**：Iris 02 页沿用 01 页的画布凹槽 1156×804 @272,84 与 232×72 节点卡，但为在 804 高内放下 9 节点 + 子流程并留出底部日志抽屉，重排为**紧凑双列 + 子流程 6 节点**（2 列 × 5 行；入口/启动采集 → 持续施压/采集快照 → 子流程「采集」内 5 张），连线为 SVG 圆角正交折线；日志抽屉是画布内左下自绘玻璃面板（720×280 @12,516），**不是**检查器内嵌；检查器仍为 400×780 @1016,96。这与现状 apps/web 的「时间线 + 底部五页签面板」布局不同，见各块「迁移注意」。

### 3.1 02-A 运行监控 · 运行中（wrap `7:482` · screen `7:485` · notes `7:486`）

**目的与用户任务**：实时看一次正在跑的运行现在跑到哪、哪个节点在跑（持续施压 42.6s）、进度与最近尝试；看实时日志（默认跟随尾部，上滚即停读 → 玻璃胶囊「↑ 新增 24 行 · 回到最新」）；对运行做「取消运行」（danger 描边）或「查看节点日志」。

**布局几何**
- 壳层：柔光 `7:487` · 侧栏 `7:488`（与 01 同构，激活项「运行」）· 顶栏 `7:571` · 画布凹槽 `7:599`「· 只读」· 检查器 `7:804`「· running」。**无 minimap**（02 页三块都没有 minimap）。
- 顶栏 `7:571`（12 子）：返回 32 @12,14；面包屑 13/18 `fg-3`「交易系统测试 / 运行监控」+ `#4821` 13/20 `accent-hover` mono +「混合压测」16/24 `fg-1` + 耗时「2 分 14 秒」13/20 `fg-1`；`capsule · 运行中` @336,18 66×24（running-bg，6px 点 + 光晕）；`ro-tag 只读快照` `7:587` @479,18 68×24（`raised` + `border` `r-pill`，字 12/16 `fg-2`）；`btn/secondary · 复制运行号` `7:597` 98×36 @931,12；`btn/primary · 打开场景` `7:591` 105×36 @1039,12（唯一 accent，▶ 语义）。
- 画布 `7:599`：点阵 `7:600`（98 点）；子流程 `7:699` @88,200 568×308；`wires` `7:709`（8 条圆角正交静态线）+ `wires · running 流动虚线` `7:719`；端口 `7:721` @225,197；9 张节点卡 232×72（x=112 / 400）：`entry 入口` `7:722` @112,24 ok（0.2s · 尝试 1/1）· `dispatch 启动采集` `7:729` @400,24 ok（1.4s · 尝试 1/1）· `load 持续施压` `7:736` @112,112 **selected · running**（accent 1.5；42.6s · 尝试 2/3）· `snapshot 采集快照` `7:743` @400,112 queued（排队中 · 尝试 0/3）· 子流程内 `collect 采集入口` `7:750` @112,244 queued · `metrics 采集指标` `7:757` @400,244 queued · `archive 归档样本` `7:764` @112,332 queued · `report 写入报告` `7:771` @400,332 queued · `sync 回传结果` `7:778` @112,420 queued。
- 日志抽屉 `7:785` @**12,516 720×280** `r-xl` 14 `glass-72` + `glass-border` 1 + 玻璃效果：头 40：标题「运行日志」13/18 `fg-1` @? + 副文「#4821 · 持续施压」12/16 `fg-3`；右侧「已停读 · 新增 24 行」12/16 `fg-3`；分隔线 `glass-line` `7:789` 0,40 720×1；9 行日志 mono 13/21：`14:02:18.204  INFO  持续施压  attempt 2/3  RPS 12,480  p95 84ms  err 0.0%` … 第 4 行 `WARN … PUSH_TIMEOUT 1804ms  retry 1/2` 用 `warn` 色；末行 `14:02:19.974  INFO  持续施压  attempt 3/5  concurrency 48  →  PUSH_TIMEOUT 1804ms`。停读胶囊 `glass capsule · 停读 · 新增 24 行 · 回到最新` `7:800` @279,234 162×34 `r-pill` `glass-72` + `glass-border` + 玻璃效果，字 12/16 `fg-1`（含 ↑ 图标）。
- 检查器 `7:804`（19 子）：头 = insp-ico 36（ic/pkg）+「持续施压」16/24 +「load · loadkit v1.8.0」mono 12 `fg-3` + `capsule · 运行中` 70×24 @282,22 + 关闭 28 @358,20；tabs（运行 active，下划线 @160,104）；`status card · 节点运行状态` `7:823` @20,122 360×84（`raised` + `border` `r-lg`）：`dot/running` 8px @16,19 +「运行中」14/22 `fg-1` +「42.6s」13/20 `fg-1` +「尝试 2/3」12/16 `fg-3` +「目标 240s · 并发 48」12/16 `fg-3`；进度条 `progress track` @16,46 328×6 `raised-2` `r-pill` + `progress fill · running 17.8%` @16,46 58×6 `running` `r-pill`；`kv-card · 节点详情` `7:832` @20,244 360×142（`raised` + `border` `r-lg`，行间 `glass-line` 328×1 @16,39/69/99）：执行 Agent → `linx-sh-01 · 槽位 3/8`；节点包 → `loadkit v1.8.0`；并发数 concurrency → `48`；目标地址 target → `api.example.com/orders`（label 13/18 `fg-2`，值 mono 12/16 `fg-1`）；`attempts card · 最近尝试` `7:845` @20,436 360×82（`raised` + `border` `r-lg`）：`dot/running` 6px @16,24 +「尝试 2/3 · 运行中」13/18 `fg-1` +「42.6s」12/16 `fg-3`；`dot/warn` 6px @16,54 +「尝试 1/3 · 重试」13/18 `fg-1` +「PUSH_TIMEOUT 1804ms」12/16 `warn`；底部 176×36 @y728：`btn/secondary · 查看节点日志` `7:853` @20,728 · `btn/danger · 取消运行` `7:856` @204,728（透明底 + 描边 `danger` 1 + 字 `danger`）。

**状态与变体**：运行中（本块）；顶部胶囊 running；节点 ok / running / queued；日志跟随三态：**跟随**（默认跟随尾部，无胶囊）→ **停读**（用户上滚，胶囊「↑ 新增 24 行 · 回到最新」浮出，日志区底部留 44 不遮最后一行）→ 点胶囊**回到最新**（恢复跟随，胶囊消失）；「已停读 · 新增 24 行」在抽屉头右侧。静态化：几秒无新日志时运行中动效只保留状态点呼吸与流动虚线。

**交互与键盘**：点节点卡 → 检查器切换该节点；tabs 可切；日志区可滚动（自绘滚动条 宽 10 `raised-2` `r-pill`）；`Esc` 关检查器；`取消运行` → 危险确认（REFINED §7.7：danger 描边确认，不用实心红）；`查看节点日志` → 聚焦日志抽屉到该节点行；`复制运行号` → Toast「已复制」；`打开场景` → `/p/$project/orchestrations/$id?run=<id>`；⌘K 可用；`prefers-reduced-motion` 下 running 点静止、流动虚线改静态 running 实线 2px。

**数据口径**：运行 `#4821` · 运行中 · 2 分 14 秒；当前节点「持续施压」42.6s · 尝试 2/3 · 目标 240s · 并发 48；Agent `linx-sh-01 · 槽位 3/8`；日志行格式 `HH:mm:ss.SSS  LEVEL  节点  attempt x/y  消息`（等宽、两空格分隔）；级别着色 INFO `fg-2` / WARN `warn` / ERROR `danger`；样本行 `14:02:18.204  INFO  持续施压  attempt 3/5  concurrency 48  →  PUSH_TIMEOUT 1804ms`（REFINED §11）。

**e2e/DOM 钩子保留点**：现状 `MonitorTopBar` 的 `data-testid="run-status"`、`run-elapsed`、`run-failure`；`BottomPanel` 的 `data-testid="log-search-count"`、`data-log-time`、`data-log-origin`、`data-moment`、`data-latest`（日志跟随/停读断言）；`data-testid="status-legend"`、`summary-status`、`node-summary`、`node-activity`、`run-summary`、`run-progress`、`run-attempts`、`focus-freshness`、`queue-wait`、`queue-wait-holders`、`waiting-nodes`；`data-testid="action-table"`、`action-name`、`action-reason`、`action-cap-note`。迁移到新布局时这些 testid 必须仍挂在对应语义元素上（运行状态胶囊、耗时、日志行、停读控制、节点摘要）。

**与现状差异 / 迁移注意**
1. **布局范式不同**：现状监控页 = `MonitorTopBar` + `Timeline`（时间条）+ `Overview`/`FailureArea` + `BottomPanel`（日志/动作/尝试/输入输出/产物 5 页签，可拖高）；Iris 02 = 只读画布（节点卡状态）+ 左下玻璃日志抽屉（单一日志，不再有 5 页签）+ 检查器（运行 tab）。M5 落地需拍板：**是保留现状五页签折叠进 Iris 皮肤，还是按 Iris 画板把监控改成「画布 + 日志抽屉 + 检查器」并把 动作/尝试/输入输出/产物 收进检查器 tabs 或抽屉切换**（见 §5 待拍板）。本规格冻结的是 Iris 画板的视觉与信息层级；功能（5 种底部内容）不得丢。
2. **顶部**：现状有「返回运行记录」、`run-elapsed`、`run-status`、暂停动效、再次运行、切换运行；Iris 顶栏为 返回 32 + 面包屑 + `#4821` + 场景名 + 耗时 + 状态胶囊 + 只读快照 + 复制运行号 + 打开场景（accent）。「再次运行」「取消运行」在 Iris 位于检查器底部（取消运行）或 02-B 顶栏（重新运行，次按钮）；暂停动效保留为图标按钮（REFINED §10 没有它的画板位，可放顶栏右侧或日志抽屉头）。
3. **停读胶囊**：现状 `log-follow.ts` 已有跟随/暂停逻辑；Iris 文案为「↑ 新增 24 行 · 回到最新」（玻璃胶囊居中悬浮在抽屉底部，距底 12，宽随内容 162×34）；抽屉头右侧「已停读 · 新增 24 行」。
4. **要删的旧样式**：`tokens.css` 中监控旧 `--canvas-run-*` 色；时间条相关组件（`Timeline.tsx`、`TimelineRows.tsx`、`timeline-model.ts`）若按新范式保留为「概览视图」则改色，不保留则删（待拍板）。

### 3.2 02-B 运行监控 · 失败定位（wrap `7:886` · screen `7:889` · notes `7:890`）

**目的与用户任务**：运行失败后快速定位「失败在哪个节点、什么错误、第几次尝试、耗时多久、影响了哪些下游、谁触发的」，并一键「重试此节点」或「复制错误」。

**布局几何**：底图同 02-A（`7:891` 柔光 · `7:892` 侧栏 · `7:975` 顶栏 · `7:1001` 画布 · `7:1211` 检查器）。
- 顶栏 `7:975`（12 子）：面包屑「交易系统测试 / 运行监控」`#4819` 13/20 `accent-hover` +「混合压测」16/24 +「1 分 36 秒」13/20 `fg-1`；`capsule · 失败` `7:986` @336,18 59×24（`danger-bg` 底 + `danger` 字 + ✕ 11px）；`ro-tag 只读快照` `7:992` @473,18 68×24；`btn/secondary · 复制运行号` `7:999` 98×36 @952,12；`btn/secondary · 重新运行` `7:996` 84×36 @1060,12（次按钮，非 accent）。**本块顶栏无 accent 主按钮**（唯一 accent 在检查器「重试此节点」）。
- 画布 `7:1001`（14 子）：点阵 `7:1002`；子流程 `7:1101` @88,200 568×308；`wires` `7:1111`（8 条静态线，**无 running 边**）；端口 `7:1121`；9 张节点卡：`entry 入口` `7:1122` @112,24 ok（0.2s · 尝试 1/1）· `dispatch 启动采集` `7:1129` @400,24 ok（1.4s · 尝试 1/1）· `load 持续施压` `7:1136` @112,112 **selected · danger-highlight**（描边 `danger` 1.5 + danger 光晕；「1.8s · 尝试 3/3」）· `snapshot 采集快照` `7:1143` @400,112 skipped（已跳过 · 尝试 0/3）· 子流程内 `collect 采集入口` `7:1152` @112,244 · `metrics 采集指标` `7:1161` @400,244 · `archive 归档样本` `7:1170` @112,332 · `report 写入报告` `7:1179` @400,332 · `sync 回传结果` `7:1188` @112,420，全部 skipped（斜杠环，字 `fg-3`）。
- 日志抽屉 `7:1197` @12,516 720×280 玻璃（同 02-A）：头「运行日志」+「#4819 · 持续施压」+ 右侧「停在第 7 行 · ERROR」；**9 行**日志：`14:01:26.412 WARN … PUSH_TIMEOUT 1804ms retry in 2s`（`warn`）· `14:01:28.420 INFO … concurrency 48 target /orders`、`14:01:42.318 INFO … RPS 12,480 p95 84ms err 0.0%`（`fg-2`）· `14:01:56.004 WARN … p95 312ms timeout rate 4.2%`（`warn`）· 第 7 行 `14:02:05.632  ERROR 持续施压  attempt 3/3  PUSH_TIMEOUT 1804ms  retries exhausted`（`danger`）· `14:02:05.640  ERROR 解析  {"error":"PUSH_TIMEOUT","attempt":3,"elapsed_ms":1804}`（`danger`）· `14:02:05.901  ERROR 运行 #4819  failed · 1 分 36 秒 · 终止于节点「持续施压」`（`danger`）· 末 2 行 `14:02:05.905 INFO 调度器 release 槽位 linx-sh-01 3/8 → 2/8`、`14:02:05.912 INFO 下游节点 采集快照、子流程 采集 标记为 已跳过`（`fg-2`）。无停读胶囊（运行已结束，日志停在 ERROR 行）。
- 检查器 `7:1211`（18 子）：头 = insp-ico 36（ic/pkg）+「持续施压」+「load · loadkit v1.8.0」+ `capsule · 失败` @282,22 70×24（`danger-bg` + `danger`）+ 关闭；tabs 运行 active；`error summary · 错误摘要（danger 描边）` `7:1231` @20,122 360×160（`raised` + 描边 `danger` 1 + `r-lg`）：标题「错误摘要」13/18 `fg-1` + 时间「14:02:05.632」12/16 `fg-3` + 错误码「PUSH_TIMEOUT」13/20 `danger`（mono）+ 说明 13/18 `fg-2`（HEIGHT）「第 3 次尝试超时 1804ms，重试已用尽（3/3）：持续施压 未在 1800ms 内收齐响应。」+ 代码块（sunk + mono，`{"error":"PUSH_TIMEOUT","attempt":3,"elapsed_ms":1804}` 样本）；`kv-card · 运行信息` `7:1242` @20,320 360×142（`raised` + `border` `r-lg`）：失败节点 → `持续施压 · 尝试 3/3`；耗时 → `1 分 36 秒`；执行 Agent → `linx-sh-01 · 槽位 3/8`；触发人 → `陈默`；`impact card · 下游影响` `7:1254` @20,486 360×56（`raised` + `border` `r-lg`）：「下游 4 个节点已跳过 · 子流程「采集」未调度」12/16 `fg-2`；底部 176×36 @y728：`btn/secondary · 复制错误` `7:1260` @20,728 · `btn/primary · 重试此节点` `7:1263` @204,728（accent）。

**状态与变体**：失败（本块）；失败节点 danger 描边高亮，下游 skipped；顶栏「失败」胶囊；检查器错误摘要卡 danger 描边；`重试此节点` → 触发后在 02-A 样式运行中显示。

**交互与键盘**：点 skipped 节点可查看（检查器显示对应运行信息，按钮变为只读/不可重试）；「重试此节点」→ 发起重试（Toast「已重试 …」或跳到新运行）；「复制错误」→ 复制错误码 + 摘要；日志可滚动、可选中文本（不自动换行）；Esc 关检查器；Tab 顺序同 02-A。

**数据口径**：运行 `#4819` · 失败 · 1 分 36 秒；失败节点「持续施压」1.8s · 尝试 3/3；错误 `PUSH_TIMEOUT` `1804ms` 重试已用尽（3/3），预算 1800ms；触发人「陈默」；日志样例行见上；下游影响「下游 4 个节点已跳过 · 子流程「采集」未调度」。

**e2e/DOM 钩子**：`data-testid="failure-area"`、`failure-node`、`failure-reason`、`failure-full`、`failure-location`；`run-failure`（顶栏失败摘要）、`run-status`；`data-testid="node-error-location"`、`attempt-error-location`、`logs-file-problem`；`data-log-time` 等日志行属性。

**与现状差异 / 迁移注意**：现状失败摘要在 `MonitorTopBar`（`data-testid="run-failure"`）+ `FailureArea.tsx` + 底部面板「尝试」页签；Iris 把它收进检查器「错误摘要」卡 + 抽屉日志停在 ERROR 行 + 画布 danger 高亮。落地保留 `FailureArea` 的「节点 · 尝试 · 原因」字段结构，换容器；「重试此节点」对应现状的重试接口（如有）；顶栏无 accent（唯一 accent 在检查器）。

### 3.3 02-C 运行监控 · 等待 Agent 槽位（wrap `7:1294` · screen `7:1297` · notes `7:1298`）

**目的与用户任务**：运行已入队但 Agent 槽位不够（需要 8，空闲 2），告诉用户「在等什么、排第几、前方是谁占用、要等多久」；可「取消排队」或「查看 Agent」。

**布局几何**：底图同 02-A（`7:1299` 柔光 · `7:1300` 侧栏 · `7:1383` 顶栏 · `7:1413` 画布 · `7:1606` 检查器）。
- 顶栏 `7:1383`：面包屑「交易系统测试 / 运行监控」`#4822` 13/20 `accent-hover` +「混合压测」16/24 +「已等待 12 秒」13/20 `fg-1`；`capsule · 排队中` `7:1394` @336,18 66×24（`queued-bg` + `queued` + 时钟环 11px）；`ro-tag 只读快照` `7:1401` @494,18 68×24；`btn/danger · 取消排队` `7:1411` 84×36 @945,12（描边 danger）；`btn/primary · 打开场景` `7:1405` 105×36 @1039,12（accent）。
- 画布 `7:1413`（14 子）：点阵 `7:1414`；子流程 `7:1513` @88,200 568×308；`wires` `7:1523`（8 条静态线，**无 running 边**）；端口 `7:1533`；9 张节点卡**全部 queued**（静止时钟环，无流动虚线）：`entry 入口` `7:1534` @112,24（排队中 · 尝试 0/3）· `dispatch 启动采集` `7:1541` @400,24 **selected · queued**（描边 `accent` 1.5；排队中 · 尝试 0/3）· `load 持续施压` `7:1548` @112,112 · `snapshot 采集快照` `7:1555` @400,112 · `collect 采集入口` `7:1562` @112,244 · `metrics 采集指标` `7:1569` @400,244 · `archive 归档样本` `7:1576` @112,332 · `report 写入报告` `7:1583` @400,332 · `sync 回传结果` `7:1590` @112,420（排队中 · 尝试 0/1）。
- 日志抽屉 `7:1597` @12,516 720×280 玻璃：头「运行日志」+「#4822 · 排队中」+ 右侧「尚无新日志」（无停读胶囊）；2 行日志：`14:02:30.118  INFO  运行 #4822   已入队  等待 Agent 槽位（需要 8，空闲 2）` · `14:02:30.120  INFO  调度器  排队位置 2 · 前方 #4821 运行中（持续施压）`（`fg-2`）。
- 检查器 `7:1606`（19 子）：头 = insp-ico 36（ic/flow）+「启动采集」16/24 +「dispatch · flow-core v1.2.0」mono 12 `fg-3` + `capsule · 排队中` @282,22 70×24（`queued-bg`）+ 关闭；tabs 运行 active；`wait card · 等待 Agent 槽位` `7:1628` @20,122 360×104（`raised` + `border` `r-lg`）：标题「等待 Agent 槽位」14/22 `fg-1` + 说明 13/18 `fg-2`（HEIGHT）「场景需要 8 个并发槽位，当前空闲 2 个；前方 #4821 占用 linx-sh-01。释放后自动开始。」；`kv-card · 排队详情` `7:1633` @20,266 360×142（`raised` + `border` `r-lg`）：排队位置 → `第 2 位`；需要槽位 → `8 · 空闲 2`；队列中运行 → `#4822`；已等待 → `12 秒`；`agent card · 槽位占用` `7:1646` @20,458 360×124（`raised` + `border` `r-lg`）：linx-sh-01 →「槽位 3/8」+「12ms」；linx-sh-02 →「槽位 1/8」+「18ms」；底部 176×36 @y728：`btn/secondary · 查看 Agent` `7:1660` @20,728 · `btn/secondary · 复制运行号` `7:1663` @204,728（两枚均为次按钮；唯一 accent 在顶栏「打开场景」）。

**状态与变体**：排队中 / 等待 Agent 槽位（本块）；所有节点 queued 静止；日志仅 2 行 + 「尚无新日志」；顶栏 `取消排队`（danger 描边）与 `打开场景`（accent）。

**交互与键盘**：`取消排队` → 危险确认 Modal（REFINED §7.7）→ 取消后跳运行列表；`查看 Agent` → `/p/$project/agents`；`复制运行号`；`打开场景` → 编排画布（`?run=` 可看运行状态）；点节点卡切检查器；Esc 关检查器；无流动虚线、无呼吸（排队静止）。

**数据口径**：运行 `#4822` · 排队中 · 已等待 12 秒；需要 8 槽位 / 空闲 2 / 前方 #4821 占用 linx-sh-01；排队位置第 2 位；Agent `linx-sh-01 槽位 3/8 · 12ms`、`linx-sh-02 槽位 1/8 · 18ms`；日志样例行见上。

**e2e/DOM 钩子**：`data-testid="queue-wait"`、`queue-wait-holders`、`waiting-nodes`、`run-status`、`run-elapsed`；`data-state="queued"` 节点。

**与现状差异 / 迁移注意**：现状 `QueueWaitNote.tsx`/`queue-wait.ts` 已计算「等待槽位 / 前方持有者」；Iris 把它做成检查器「等待 Agent 槽位」卡 + 「排队详情」+ 「Agent 槽位」卡。保留 `queue-wait-holders` 文案结构（需要 N、空闲 M、前方 #… 占用 host）。顶栏「取消排队」对应现状 `CancelRunDialog.tsx`（取消运行确认）——复用同一确认对话框，改 danger 描边按钮。

---

## 4. 03 工作台（`/p/$project`）

> 页面 `1:66`「03 · 工作台」；2 块：03-A 运行概览 `7:1693` · 03-B 首次使用空态 `9:2`；页眉 `6:313`。
> 对应现状：`routes/p/$project/_shell/index.tsx` → `dashboard/Dashboard.tsx`（AppShell 内，面包屑「工作台」）；同目录 `RunningRuns.tsx`、`EndedPanel.tsx`、`ScenariosPanel.tsx`、`AgentsPanel.tsx`、`GettingStarted.tsx`、`DashboardPanel.tsx`、`RunBlock.tsx`。顶栏沿用共享壳层（无编辑器型按钮）；内容区从 x=304 起、宽 1092。

### 4.1 03-A 工作台 · 运行概览（wrap `7:1693` · screen `7:1696` · notes `7:1697`）

**目的与用户任务**：落地首屏回答「现在在跑什么、哪里失败、今天跑了多少」，并给出从收藏场景直接进入的入口；主操作「新建场景」。

**布局几何**（screen `7:1696`，22 顶层子）
- 柔光 `7:1698` · 侧栏 `7:1699`（工作台 active）· 玻璃顶栏 `7:1782` @272,12 1156×60：面包屑 13/18 `fg-3`「交易系统测试 / 工作台」+ 右侧头像叠组（林/周/陈/+2，26×26 @1058/1078/1098/1118,17）；
- 标题行：`工作台` 24/32 `fg-1` @304,112 左右；副题 13/18 `fg-3`「交易系统测试 · 最近更新 14:02」；`btn/primary · 新建场景` `7:1802` @1291,112 105×36（accent + plus 图标，唯一 accent）。
- KPI 4 卡 `surface` + `border` 1 + `r-xl` 14，**261×112** @ y=172，x=304 / 581 / 858 / 1135（间距 16）：`kpi/运行中` `7:1806`（label「运行中」13/18 `fg-2`；值「1」28/34 600 `fg-1`；副文 12/16 `fg-3`「#4821 · 持续施压 42.6s」；带状态点）；`kpi/今日运行` `7:1811`（「128」；「较昨日 +12 · 最近一次 14:00」）；`kpi/成功率` `7:1815`（「96.9%」；「最近 7 日 · 124 / 128 成功」）；`kpi/平均耗时` `7:1819`（「2 分 41 秒」；「最近 7 日 · 成功运行」）。
- 区块「最近运行」：标题 16/24 `fg-1` + 右侧链接「查看全部运行」13/18 `accent-hover` + `ic/chevR` 14；表格 `table · 最近运行 1092×312` `7:1828` @304,344（`surface` + `border` 1 + `r-xl` 14 + clip）：表头 36 高（13/18 `fg-2`：运行号 / 场景 / 状态 / 耗时 / 触发人 / 开始时间 / 操作）；**6 行 × 46**（`7:1838`…`7:1905`）：`#4821 混合压测 v12 运行中 2 分 14 秒 林知远 14:00:04 查看`；`#4820 混合压测 v12 成功 4 分 02 秒 周予 13:52:10 查看`；`#4819 混合压测 v12 失败 1 分 36 秒 陈默 13:47:30 查看 · 重试`（操作列两个链接）；`#4818 冒烟回归 v12 已跳过 0.9 秒 林知远 13:40:02 查看`；`#4817 订单链路巡检 v9 重试 3.2 秒 周予 13:31:48 查看`；`#4816 混合压测 v12 成功 4 分 08 秒 林知远 13:20:15 查看`。行号 `accent-hover` mono 13/20；耗时 mono 13/20 `fg-1`；时间 mono 13/20 `fg-3`；状态列只用状态胶囊（高 24）；行线 `border` 1（末行不画）。
- 区块「收藏场景」：标题 16/24 +「管理收藏」13/18 `accent-hover` + chevR；5 张卡片 208×112 @ y=720，x=304 / 525 / 746 / 967 / 1188（间距 13）：`fav-card/混合压测` `7:1922`（「混合压测」14/22 `fg-1`；「9 节点 · 最近 #4821」12/16 `fg-3`；「运行中 · 2 分 14 秒」12/16 `fg-2`）· `fav-card/冒烟回归` `7:1932` · `fav-card/订单链路巡检` `7:1946` · `fav-card/采集批次回放` `7:1956` · `fav-card/结算对账回放` `7:1966`；`surface` + `border` 1 + `r-xl` 14。

**状态与变体**：运行概览（本块）；首次使用空态 → 03-B；表格空态 / 加载骨架 / 错误态（REFINED §7.6 与 `components/feedback/states.tsx` 的 ErrorState/EmptyState 语义沿用，M3 未单独出画板）。行状态覆盖：运行中 / 成功 / 失败 / 已跳过 / 重试（6 行里含 5 种）。

**交互与键盘**：`新建场景` → 新建流程（现状 `overlays` 的新建场景对话框）；`查看全部运行` → `/p/$project/runs`；表格行号与「查看」→ `/p/$project/runs/$id`；失败行「重试」→ 重试运行；「管理收藏」→ 场景列表（收藏筛选）；收藏卡 → 场景（或最近运行）；行 hover `hover`，行焦点环按 §1.6；Tab 顺序：侧栏 → 顶栏 → 标题区 → New 按钮 → KPI（不可聚焦，只读）→ 表格链接 → 收藏卡。

**数据口径**：KPI：运行中 1（#4821 · 持续施压 42.6s）· 今日运行 128（较昨日 +12 · 最近一次 14:00）· 成功率 96.9%（最近 7 日 · 124 / 128 成功）· 平均耗时 2 分 41 秒（最近 7 日 · 成功运行）；最近运行 6 行（#4821…）；收藏 5 张（与侧栏一致）。数字用 `font-variant-numeric: tabular-nums`；KPI 28/34 600。

**e2e/DOM 钩子**：现状 dashboard 测试（`dashboard-header/readouts/runs/side/ended/queue-wait.spec.ts`）依赖的 `data-testid`（`summary-status`、`run-status`、`data-primary-metric`、`data-viz`、`data-testid="run-summary"` 等）与 `data-slot`（`table`/`badge`）——迁移时把同一 testid 挂到新 KPI 卡 / 表格行上；`nav-count-*`（侧栏计数）保留。

**与现状差异 / 迁移注意**
1. 现状 `Dashboard.tsx` 由 `RunningRuns` / `EndedPanel` / `ScenariosPanel` / `AgentsPanel` / `GettingStarted` 多面板组成（控制台）；Iris 03-A 是「KPI 4 卡 + 最近运行表 + 收藏场景 5 卡」。迁移：KPI 卡数据来自运行列表聚合（进行中数、今日完成数、近 7 日成功率、平均耗时——口径需产品确认，见 §5）；`EndedPanel` 的「最近结束」并入最近运行表；`ScenariosPanel` → 收藏场景；`AgentsPanel` 移出工作台（Agent 管理页 `/agents` 已有），或作为 03-A 的第二屏（待拍板）；`GettingStarted` → 03-B 空态。
2. 「最近运行」表列：现状 `RunHistoryTable`/`RunCard` 的列与 Iris 列（运行号 / 场景 / 状态 / 耗时 / 触发人 / 开始时间 / 操作）对齐；`data-table` 语义保留。
3. 内容区左界：现状 `AppShell` 的 `main` 是 `pl/pr` 由页面自己给（`PageHeader` 等）；Iris 固定 x=304（272 + 32）、宽 1092、顶 112。

### 4.2 03-B 工作台 · 首次使用空态（wrap `9:2` · screen `9:5` · notes `9:6`）

**目的与用户任务**：项目还没有任何运行时，不写「暂无数据」：告诉用户「还没有运行记录」，给出唯一主操作「新建场景」，并列出三条准备项（连接 Agent 已就绪 / 准备节点包 已就绪 / 新建第一个场景 → 下一步）。

**布局几何**（screen `9:5`，6 顶层子）：柔光 `9:7` · 侧栏 `9:8`（工作台 active）· 玻璃顶栏 `9:91`（面包屑「交易系统测试 / 工作台」+ 头像叠组）；标题「工作台」24/32 `fg-1` + 副题 13/18 `fg-3`「交易系统测试 · 首次使用」；**无顶栏 accent 按钮**；`panel · 首次使用空态 1092×540` `9:109` @304,172（`surface` + `border` 1 + `r-xl` 14）：
- `empty icon bubble 52 · raised-2 + border` `9:110` @520,56 52×52 `r-pill`（`raised-2` + `border` 1，`ic/flow` 20×20 `fg-3` @16,16）；
- 标题「还没有运行记录」20/28 `fg-1`（HEIGHT，居中）；说明 14/22 `fg-2`「先把节点连成一个场景并运行一次：这里会出现 KPI、最近运行与收藏场景。」；
- `btn/primary · 新建场景` `9:119` @494,212 105×36（accent + ic/plus）——**唯一 accent**；
- 三条准备项 `prep/01 · 连接 Agent` `9:123`、`prep/02 · 准备节点包` `9:133`、`prep/03 · 新建第一个场景` `9:143`：各 **640×56** @ x=226，y=276 / 340 / 404（间距 8），`raised` + `border` 1 + `r-md` 10：左侧 `prep no 24` 圆形序号（24×24 `r-pill`，`raised-2` + `border`，12/16 `fg-2`「01/02/03」）@14,16；标题 14/22 `fg-1`（连接 Agent / 准备节点包 / 新建第一个场景）；副文 12/16 `fg-3`（`linx-sh-01 在线 · 槽位 3/8 · 延迟 12ms；linx-sh-02 1/8 · 18ms` / `flow-core v1.2.0 · loadkit v1.8.0 · snapkit v2.1.0 · sfly-std v2.1.0` / `从空白画布或模板开始，保存 v1 后即可发起运行`）；右侧：01、02 为 `capsule · 已就绪` 76×24 @550,16（`ok-bg` + `ok` + ✓）；03 为 `prep next pill` @568,16 58×24 `r-pill` `selection` 底 +「下一步」12/16 `accent-hover`。

**状态与变体**：首次使用空态（本块）；准备项未就绪变体：按 04-B notes 规则换 `danger` 胶囊 + 修复链接（本画板为全就绪态）；只有部分准备项就绪时保持同一版式，仅胶囊文案与色变。

**交互与键盘**：`新建场景` → 新建流程；准备项 01/02 可点 → 去 `/agents` / `/packages`；03「下一步」→ 新建场景；`Tab` 顺序：侧栏 → 顶栏 → 面板按钮 → 三条准备项链接；空态图标的 `aria-hidden`；面板 `role="region"` + 标题关联。

**数据口径**：文案「还没有运行记录」（不写「暂无数据」）；准备项取真实数据口径：`linx-sh-01 槽位 3/8 延迟 12ms`、`flow-core v1.2.0 / loadkit v1.8.0 / snapkit v2.1.0 / sfly-std v2.1.0`；「保存 v1 后即可发起运行」。

**e2e/DOM 钩子**：`data-testid="getting-started"` 若现状存在；保留 `EmptyState` 组件的 `role="status"`/标题语义（`components/feedback/states.tsx`）；`data-testid="node-total"` 无；保留 `data-slot` 表意。

**与现状差异 / 迁移注意**：现状 `GettingStarted.tsx`（288 行）+ `feedback/states.tsx` 的 `EmptyState`；Iris 空态是面板内 52px 图标泡 + 标题 20/28 + 一句解释 + accent 新建场景 + 三条 `prep` 卡（640×56）。落地把 `GettingStarted` 的三步改成 640 宽 `prep` 行，图标泡用 `raised-2` + `border`；`EmptyState` 组件换皮为 Iris 规格（图标 20 `fg-3`、标题 20/28 600、说明 14/22 `fg-2`）。

---

## 5. 核心流程覆盖矩阵、缺口与待拍板

### 5.1 路由 ↔ 画板 ↔ 状态覆盖

| apps/web 路由（origin/dev） | 页面组件 | 画板 | 覆盖状态 |
|---|---|---|---|
| `/p/$project/orchestrations/$id` | `ScenarioEditor` | 01-A / 01-B / 01-C / 01-D | 默认编辑 · ⌘K · 只读 · 保存冲突 |
| `/p/$project/runs/$id` | `MonitorPage` | 02-A / 02-B / 02-C | 运行中 · 失败定位 · 等待 Agent 槽位 |
| `/p/$project` | `Dashboard` | 03-A / 03-B | 运行概览 · 首次使用空态 |
| `/`、`/orchestrations/$id`、`/runs/$id`、`/runs/` | 重定向 | — | 旧地址，无画板 |

### 5.2 已识别缺口（画板未覆盖，M5 前需补设计或明确沿用）

- **检查器另外两个 tab**（配置 / 输入输出）与「运行状态模式（`?run=`）」画板未出（01 页只出「运行」tab）；REFINED §13 原型 `#tab=config|io|run` 有交互稿。
- **错误态 / 加载态**：01 页保存失败、02 页日志加载失败（现状 `logs-file-problem`）、03 页 KPI 拉取失败（现状 `ErrorState`）只有组件级规范（REFINED §7.6、`components/feedback/states.tsx`），未出画板。
- **长列表**：02 页日志抽屉 9 行 / 8 行 / 2 行样本；超过 9 行时的滚动条、搜索（`/` 日志搜索，现状 `log-search-count`）与「下载日志」未出画板。
- **窄屏**：1024–1279 与 <1024（检查器改抽屉、侧栏收起 68）无画板；仅 REFINED §8 一句规则。
- **侧栏收起态 68×876**、**minimap 收起态 44×40**、**Toast**、**右键菜单**（节点/连线/面板）无独立核心流程画板（在 04 页或 REFINED 有规范）。
- **⌘K 菜单的「更多动作」二级面板**、**版本按钮菜单**、**项目切换菜单** 未出画板（REFINED §7.2 有菜单规格）。
- **工作台 KPI 口径 / 数据来源**（今日运行、成功率、平均耗时）：画板数字是演示值，需要产品确认定义（比如「今日」按控制面时区、「成功率」分母是否含已取消）。

### 5.3 需要用户 / Lead 拍板的点

1. **壳层尺寸**：Iris 定稿为 248 侧栏 + 60 顶栏 + 12 外留白悬浮玻璃；现状 apps/web 是 208 / 48 贴边。M5 是否直接改成 248/60（推荐，与三份 Figma 与主题包一致），还是保留 208/48 只换皮？（三条规范均按 248/60 写。）
2. **02 运行监控范式**：Iris 画板是「只读画布 + 左下玻璃日志抽屉 + 检查器」；现状是「时间线 + 底部 5 页签面板（日志/动作/尝试/输入输出/产物）」。落地是 (a) 按画板重排，把动作/尝试/输入输出/产物 收进检查器 tabs 或抽屉切换；(b) 保留 5 页签结构，仅套 Iris 皮肤？—— 本规格按画板冻结视觉，功能 5 项不得丢。
3. **01-C 只读与现状 `?run=` 运行状态模式的关系**：Iris 模式分段只有「编辑 / 只读」；现状分段是「编辑 / 运行」。建议：分段改为「编辑 / 只读」（与画板一致），运行查看走 02 运行监控页（「打开场景」带 `?run=`）。
4. **01-D Modal 圆角**：画板 628×428 `r-3xl` 18（交互签名 5 指定 18px 玻璃 Modal）；REFINED §7.7 通用 Modal 写 16。建议保留 18（`r-3xl`），并把 REFINED §7.7 改成「Modal 18 / 菜单 12 / Toast 12」。
5. **每块唯一 accent 主操作的边界**：01-A 顶栏「运行 36」与检查器「发起运行」同为 accent；建议检查器打开时顶栏「运行」降为次按钮（或只保留检查器内的主按钮）。
6. **`design-rules.test.ts` 规则更新**：现行规则「组件里不写色值」「圆角只 4/6/8/12」是旧 token 体系的守护；Iris 有 8 档圆角（6/8/10/12/14/16/18/999）且 token 名不同（`--fg-1`、`--surface`、`--accent`…）。M5 第一批 PR 需要同步改测试规则（改为「只允许 `var(--…)` / 工具类；圆角只用 `r-*` 变量」）。
7. **飞书机器人页面**（`/p/$project/feishu-bots`，现状 NAV_ITEMS 第 6 项）在 Iris 侧栏 6 项里没有入口；需决定：并入「Agent」/「设置」，或侧栏补第 7 项（会改变 3 份 Figma 的侧栏）。
8. **01-A 与 03-A 是否显示「最近一次保存 / 最近更新」时间口径**（演示值 14:02 / 14:00）——产品确认。

---

## 6. 证据与复跑

- 本次 M4 只读核对（2026-12-20，Figma MCP 桥 `use_figma`，未写入）：
  - `m4-top.js` → 两文件顶层节点（core：4 页 / 15 顶层；pages：1 页 / 13 顶层）。
  - `m4-dump.tpl.js` + `m4-dump.mjs` → 9 块 screen 的全量结构（非文本行 + 文本行，含 box、填充/描边/圆角变量名、效果类型、字号行高字重），以及 9 个 wrap 的 screen/notes 子节点；输出 `/tmp/m4/01a…03b.json`、`wrap-*.json`（一次性；脚本在 `M3-palettes/themes/build/figma-fx/core/`）。
  - `m4-pages-vars.js` → 两文件变量集合：pages 与 core 均为 65 变量（50 COLOR + 15 FLOAT、4 个 EFFECT_COLOR），5 modes 同名同序；42 个关键 token 默认值逐一相等；核心文件 effects 342 = 159 bound + 144 黑阴影 + 39 blur。
  - `m4-pages-scan.js` → 全文件 TEXT 扫描（core 1878 个 TEXT 中 65 变量口径：`14:49` 等 5 处已改、新增 `42:2` / `50:2`；pages 1437 个 TEXT，见交叉评审）。
- 复跑命令（示例）：
  ```zsh
  cd "/Users/x7yue/Library/Application Support/Cindy/owners/fb7870d9494f6e90ee2d/bots/bot_1797305383369_etrhbp/workspace/design/sfly-redesign/M3-palettes/themes/build/figma-fx/core"
  export FIGMA_SESSION=<create_session 返回的 sessionId>
  node m4-dump.mjs 01a 3:1647        # → /tmp/m4/01a.json（只读）
  ```
- 相关已存审计：`text-audit.txt`（规范板文字口径，Task E/F）· `verify-fx.out`（65 变量 / 342 effects / 绑定）· `iris-core/REPORT.md` / `audit-output.txt`（24 boards 审计 PASS，M3 交付时）· `M3-palettes/themes/audit.txt`（主题包 60/60）· `iris-refine/REFINED.md` §4–§13。
- 本次未改 Figma、未 commit、未建 GitHub issue。
