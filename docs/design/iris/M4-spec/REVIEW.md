# M4 评审总集 REVIEW.md（夜航玻璃舱 Iris Night Deck · 评审冻结）

> 评审日期 2026-12-20 · 只读评审（**未改 Figma、未 commit、未建 issue**）· 范围：三个 Figma 文件全部 21 块产品画板 + 2 块规范板 + 主题包 `M3-palettes/themes/` + `iris-refine/REFINED.md` + `sfly` 仓库 `origin/dev` @ `16cf3a176`。
> 配套：冻结规格 `SPEC.md` · 页面附录 `pages-core.md` / `pages-admin.md` · issue 草案 `ISSUES-draft.md` · 证据 `audit/`（说明见 `audit/README.md`）。
> 结论：**0 blocker，冻结通过**（`refined-1.0` + 5 主题 + 默认 极简白）。问题分级计数：**blocker 0 · major 12 · minor 25 · 待拍板 15**（见 §5、§6；含两份交叉评审 `review-core-by-pages.md` / `review-pages-by-core.md` 的发现，汇总见 §2.7）。

---

## 0. 评审范围与方法

| 对象 | 怎么评的 |
|---|---|
| 三个 Figma 文件 | MCP 桥 `use_figma` 只读会话：`get_comments` ×3；`getLocalVariableCollectionsAsync` / `getLocalVariablesAsync`（变量导出 → `audit/variables-vs-iris-themes.json`）；逐节点结构导出（`audit/tree-{refine,core,pages}.json`：id / name / type / x / y / w / h / text / depth / parentId）；全文件样式扫描（`audit/styles-*.json`：字号行高、字族、圆角变量、描边宽度变量、填充 / 描边 / 效果绑定直方图）；离阶梯字号探针（`audit/offscale-text-*.json`）；壳层一致性探针（`audit/shell-consistency.json`，23 块 screen 的侧栏 / 顶栏 / 导航 / 文本）；Modal 探针（`audit/modal-*.json`） |
| 主题包 | `iris-themes.json` / `iris-themes.css` / `THEMES.md` / `iris-theme-switcher.html` / `audit.txt` 全文；`iris-themes.css` 与 JSON 的 grep 核对（降级规则是否存在） |
| 设计契约 | `iris-refine/REFINED.md` 431 行全文（§0–§15）、`tokens.json`、`REPORT.md`；`iris-core/REPORT.md`、`iris-pages/REPORT.md` |
| 代码现状 | `git show origin/dev:<path>`（未切分支）：`apps/web/src/styles/tokens.css`（338 行）、`app.css`（419 行）、`design-rules.test.ts`（751 行）、`components/status.tsx`、`components/app-shell/navigation.ts`、路由表、`docs/DESIGN-SYSTEM.md`（442 行）、`docs/agents/branching-and-release.md`、`docs/agents/issue-tracker.md`、`package.json`、`gh label list`、`gh issue view 499` |

- 复跑：见 `audit/README.md`（脚本副本在 `audit/scripts/`）。
- 术语：**偏差** = 画板与契约 / 主题包不一致；**缺口** = 规格没写或代码现状没有对应；**待拍板** = 需要用户 / Lead 决策才能写进实现的事。

---

## 1. 评论评审

对三个文件分别调用 `get_comments`（`fileKey` = 三个文件，未加过滤）：

| 文件 | fileKey | 评论数（顶层 + 回复） | 未解决 |
|---|---|---|---|
| 精调（refine） | `vtuykx2HCBO79MPq2SK4Xr` | **0** | 0 |
| 核心流程（core） | `GId40lD0IdWwc8PcZyYXxV` | **0** | 0 |
| 列表与管理（pages） | `kIg18MmUhIeSDG8Z7XfBLc` | **0** | 0 |

- 返回体均为 `{"users":{},"comments":[]}` → 三个文件没有任何 Figma 评论，无评论遗留项。
- 说明：Figma 评论只存在于 Figma 文件；本轮的「评审意见」即本文 §5 / §6，不写回 Figma。

---

## 2. 一致性评审（画板 / 主题包 vs REFINED §5–§9）

### 2.1 壳层几何（实测 23 块 screen）

`audit/shell-consistency.json` 对 23 块 screen 逐个量了 `sidebar` 与 `topbar` 节点（name 以 `sidebar · 悬浮玻璃侧栏 248×876` / `topbar · 玻璃顶栏 60×1156` 开头）：

| 文件 | screen 数 | 侧栏（相对 screen） | 顶栏（相对 screen） | 结论 |
|---|---|---|---|---|
| refine | 2（`25:2` `26:2`） | 12,12 · 248×876 | 272,12 · 1156×60 | 一致 |
| core | 9（01-A…03-B） | 12,12 · 248×876（wrap 坐标 12,68；screen 在 wrap 内 @(0,56)） | 272,12 · 1156×60 | 一致 |
| pages | 12（04-A…04-L） | 12,12 · 248×876 | 272,12 · 1156×60 | 一致 |

- **23/23 一致**：侧栏 248×876、顶栏 1156×60、12px 外留白；与 `constants.shell`（sidebar 248 / topbar 60 / gutter 12）和 REFINED §8 相同。**208/48 是 `apps/web` 现状（tokens.css:157–159），不是规格**（待拍板 D-03）。

### 2.2 导航 / 侧栏 / 顶栏

| 项 | 实测 | 结论 |
|---|---|---|
| 主导航项数 | core 9 屏 + pages 12 屏 = 21 屏：6 项 `工作台 / 场景 / 运行 / Agent / 节点包 / 文档`；**refine 2 屏（`25:2` `26:2`）：5 项，缺「文档」** | **C-01 偏差（minor）** |
| 激活项 | 01/04-A/B/G 激活「场景」；02/04-C/D 激活「运行」；04-E 激活「Agent」；04-F 激活「节点包」；04-L 激活「文档」；03-A/B 激活「工作台」；04-H/I/J/K 无激活 | 一致 |
| 侧栏底部 | core 屏：命令面板 y=775 → 用户管理 y=810 → 项目密钥 y=846 → 用户区 y=897；pages 屏：用户管理 y=783 → 项目密钥 y=815 → 命令面板 y=863 → 用户区 y=895；refine 屏：命令面板 y=802 → 用户区 y=839，**无用户管理 / 项目密钥** | **C-01、C-02 偏差（minor）** |
| 04-K 无权限态 | 侧栏不渲染用户管理 / 项目密钥；用户区为「周予 / 开发者」（`pages 14:8`） | 有意差异，非缺陷（记录） |
| 顶栏（画布壳层） | 01-A/B/C/D 与 refine `25:2`/`26:2`：面包屑 `交易系统测试 / 场景编排` · 场景名 `混合压测` · v12 草稿 · 已保存 14:02（01-C 为「只读快照 · v12」）· 只读/编辑 · 校验 · 运行 · 头像 林 周 陈 +2；02-A/B/C：`交易系统测试 / 运行监控` · `#4821` 2 分 14 秒 运行中 只读快照 · 复制运行号 · 打开场景（02-B 重新运行；02-C 取消排队） | 一致 |
| 顶栏（内容页） | core 03-A/03-B：面包屑 + 右侧头像 林 周 陈 +2（x1330–1390）；pages 04-* 12 屏：只有面包屑（`交易系统测试 / 页面名`），无头像无操作区；REFINED §8 未定义内容页顶栏 | **C-06 偏差 / 规格缺口（minor）** |
| 页面名 | 04-A/B 场景列表 · 04-C/D 运行记录 · 04-E Agent 管理 · 04-F 节点包管理 · 04-G 版本历史 · 04-H 用户管理 · 04-I/J/K 项目密钥 · 04-L 开发文档；03 工作台 | 一致（侧栏短名 vs 页面标题的长短名差异见 D-08） |

### 2.3 状态胶囊与状态词表

- 抽到的胶囊：core 01/02 运行中（`7:485` 等）、`7:482` 运行中、`7:886` 失败、`7:1294` 排队中、`7:1693` 运行中 / 成功 / 失败 / 已跳过 / 重试；pages `5:2` 运行中 / 成功 / 失败 / 已跳过 / 重试 / 已取消；pages `9:2` 在线 / 离线（中性胶囊 + skipped 点）；`12:2` 当前账号（中性）；04-H 角色胶囊（管理员 / 开发者 / 只读，非状态胶囊）。全部落在 REFINED §9 的 7 标签 → 6 token 映射内（已取消 → skipped，重试 → warn）。**一致。**
- 但现状代码 `status.tsx` 的 `StatusKind` 有 9 种（多出 `pending` / `stopped`，且无 `skipped-bg` 之外的区域色）→ 见 M-03。

### 2.4 组件与样式抽查

| 项 | 实测 | 结论 |
|---|---|---|
| 圆角变量使用 | refine：8 档全用（r-xs 76 · r-sm 76 · r-md 65 · r-lg 84 · r-xl 53 · r-2xl 10 · r-3xl 3 · r-pill 65）；core：8 档全用（r-xs 130 · r-sm 132 · r-md 155 · r-lg 144 · r-xl 81 · r-2xl 33 · r-3xl 9 · r-pill 120）；pages：7 档（无 r-3xl；r-xs 166 · r-sm 155 · r-md 114 · r-lg 28 · r-xl 60 · r-2xl 25 · r-pill 48） | 一致（只用 `r-*` 8 档） |
| 描边宽度变量使用 | refine / core：7 档全用（含 sw-wire / sw-flow / sw-dot）；pages：4 档（sw-hair 336 · sw-icon 425 · sw-select 18 · sw-focus 1；无 wire / flow / dot——列表页没有画布） | 一致 |
| 填充 / 描边绑定 | 三个文件 **unbound fill / stroke = 0**；无非实色填充 / 描边（无渐变 / 图片） | 一致 |
| 字体 | 只用 Geist（Regular / Medium / SemiBold）+ Geist Mono（Regular / Medium / SemiBold）+ Noto Sans SC（Regular / Medium / Bold）；无其他字族 | 一致（与 §5.1 同） |
| 字号阶梯 | 阶梯内（12/16 · 13/18 · 13/21 · 14/22 · 16/24 · 20/28 · 24/32 · 28/34）：refine 864 / core 1625 / pages 1371 个文本。**离阶梯**：refine 127（全在规范板 `27:7`：12/18 ×96 · 14/18 ×12 · 13/22 ×10 · 12/17 ×9）；core 253 = 非产品 225（`14:2` 规范板 12/18 ×103 · 14/18 ×12 · 13/22 ×10；`14:2` notes 12/17 ×100）+ **产品 28**（13/20 ×26：02-A 3 · 02-B 3 · 02-C 2 · 03-A 18，其中 mono 13/20 ×17；12/17 ×2：01-D ×1、02-B mono ×1）；pages 66 = 非产品 64（notes 13/20 ×52 · wrap 编号 13/16 ×12）+ **产品 2**（04-A 15/22：`3:279`、`3:152`） | **C-04 / C-05 偏差（minor）** |
| 焦点环样例 | core `7:446`「focus ring 2px · focus」（01-D）；pages `13:578`「focus-ring 2px focus · offset 2」（04-J）；refine `35:123` sw-focus 样例、`27:142`/`27:262` 色样 | 一致（2px focus，offset 2） |
| Modal | core `7:391`「modal · 保存冲突 628×428 · glass-72 · r-3xl」r=18 `r-3xl`；pages `13:539`「modal · 吊销密钥确认」640×344 r=16 `r-2xl`；两者 effects 均为 INNER_SHADOW + DROP_SHADOW + DROP r=64 + BACKGROUND_BLUR r=20 | **C-03 偏差（minor）→ D-04** |
| 玻璃 effects | refine：117 条 effects / 48 节点，带色 103 → 已绑 54（hairline 36 · run-glow 11 · sel-glow 3 · sel-glow-strong 3 · run-glow-strong 1），未绑 49 全黑（@.4 ×34、@.6 ×13、@.7 ×2）；core：342 条 = 159 绑定 + 144 黑阴影 + 39 blur（hairline 111 · run-glow 31 · sel-glow 7 · sel-glow-strong 7 · run-glow-strong 1 · danger-glow 1 · danger-glow-strong 1 · 黑 @.4 104 / @.6 38 / @.7 2）；pages：116 条 / 41 节点，带色 91 → 已绑 41（hairline 25 · run-glow 16），未绑 50 全黑（@.4 ×25、@.6 ×24、@.7 ×1） | 一致：彩色光晕全绑变量、黑阴影为字面量（设计如此）；Figma 无 backdrop saturate（记录） |
| 04-H / 04-I 文案 | 角色 管理员 / 开发者 / 只读；成员 林知远 / 周予 / 陈默 / 苏晚 / 何川；密钥 sk_live / sk_ci / sk_ro / sk_test，scope 读写 / 触发 / 读取 | 与现状模型不一致 → M-09 / M-10 |

### 2.5 主题数值一致性（5 套 × 3 文件 vs `iris-themes.json`）

`audit/variables-vs-iris-themes.json`（读 Figma 变量 `valuesByMode` → 与 JSON 的 `tokens.color` / `tokens.float` / `effect` 逐项比 hex、alpha、float 值）：

| 文件 | 集合 | 变量数 | modes | 颜色比较 | float 比较 | 效果色比较 | 最大误差 |
|---|---|---|---|---|---|---|---|
| refine `vtuykx2HCBO79MPq2SK4Xr` | `Iris Night Deck · Tokens`（`VariableCollectionId:2:2`） | 65 = 50 COLOR + 15 FLOAT | `2:0` 极简白 · 默认（default）· `55:0` 鸢尾紫 · `55:1` 极光青 · `55:2` 余烬琥珀 · `55:3` 石墨青柠 | 46×5 = 230，0 不一致 | 75，0 不一致 | 20，0 不一致 | 5.19e-7 |
| core `GId40lD0IdWwc8PcZyYXxV` | 同名（`VariableCollectionId:1:2`） | 65 | `1:0`（default）· `21:0`–`21:3` | 230，0 | 75，0 | 20，0 | 2.92e-8 |
| pages `kIg18MmUhIeSDG8Z7XfBLc` | 同名（`VariableCollectionId:1:2`） | 65 | `1:0`（default）· `25:0`–`25:3` | 230，0 | 75，0 | 20，0 | 2.92e-8 |
| **合计** | | 3 × 65 | 3 × 5 | **690，0 不一致** | **225，0** | **60，0** | |

- 三个文件都是 1 个集合、默认 mode = 极简白（zinc）、5 个 mode 同名同序、46 色名与顺序一致、15 float 名一致、4 效果色名一致且 `scopes = EFFECT_COLOR`（`sel-glow-strong` / `run-glow-strong` / `danger-glow` / `danger-glow-strong`）。
- 比对口径：`color.a = alpha` 真 alpha（非 paint opacity）；float 按 float32 容差 1e-4 判定。
- 主题包自身：`M3-palettes/themes/audit.txt` 60 项 PASS / 0 FAIL（静态 230+230 值 + 效果色 20 值 + 浏览器探针 322 + hash parity 15 组 + 点击 / 键盘 + 遮挡 + 结构证明）。
- 画板文字：refine `27:7` 已按 zinc 默认口径改写（Task A/B 收尾：旧 iris hex 0 处；`27:54` / `45:241` 已写「65 个变量（50 COLOR + 15 FLOAT）」；新增注释 `64:2`）；core `00-A` `14:2` 已用 65 变量口径；pages 页眉 kicker `2:4` 与 12 个 notes 页脚仍是「refined-1.0 · iris-pages · 04-X …」→ **C-07（minor，文字）**。
- 规范板 hex 标签是静态文字（切 mode 不跟随）→ **C-08（minor，记录）**。

### 2.6 小结

| 维度 | 结论 |
|---|---|
| 壳层几何（23 screen） | 一致 |
| 导航 6 项（core/pages 21 screen） | 一致；refine 2 屏缺「文档」+ 底部两行（C-01） |
| 侧栏底部顺序 | core 与 pages 不一致（C-02） |
| 状态胶囊 / 词表 | 画板一致；代码词表 9 种需映射（M-03） |
| 圆角 / 描边 / 绑定 / 字体 | 一致（unbound 0） |
| 字号阶梯 | 产品画板 2 处离阶梯（C-05）；规范板 / notes 离阶梯不计（C-04） |
| Modal 圆角 | core 18 vs pages 16（C-03） |
| 主题数值 | 690 / 225 / 60 次比较 0 不一致 |


### 2.7 交叉评审汇总（同行评审，全文见同目录两份文件）

两位页面规格作者互评：`review-core-by-pages.md`（iris-pages 评 iris-core 9 块）与 `review-pages-by-core.md`（iris-core 评 iris-pages 12 块）。两份结论均为「无 blocker，通过 / 冻结无阻塞项」，发现已并入本文 §5 的问题清单（ID 对照如下）：

| 交叉评审发现 | 原分级 | 本文 ID | 备注 |
|---|---|---|---|
| core `00-A` 规范板 `14:2` 宣称「九节」，但 07 壳层几何、08 动效与降级两节缺失（y≈5050–6984 空白约 1934px；`14:889` 止于 5050，下一个子节点 `14:1103`「eyebrow/09」y=6984） | major | **M-11** | 已复核（只读探针 `audit/peer-check.json`）：确无 07 / 08 标题与内容；9 块 screen 本身几何正确，规范值以 SPEC §4 / §6 为准 |
| core 01-D Modal `7:391` 圆角 18 vs REFINED §7.7 / pages `13:539` 16 | minor | C-03 → D-04 | 两文件同屏对照肉眼可辨 |
| 侧栏页脚顺序 / 结构 core vs pages 不一致（顺序、行框、图标 16 vs 15、分隔线、y 差 2px、01-A 收藏 active） | major（pages 评 core 侧）/ minor（core 评 pages 侧） | C-02 | 合并为一条；需拍板以哪边为准 |
| 内容页顶栏：core 03-A / 03-B 有头像叠组（`7:1786` 等 7 个子节点），pages 04-* 12 屏无（crumbs x=24 vs 20） | major（core 评 pages 侧）/ minor（pages 评 core 侧） | C-06 → D-08 | 合并为一条；REFINED §8 未定义内容页顶栏 |
| 01-B 命令面板底部 kbd 用 `glass-border` 且高 20（`4:496` / `4:500` / `4:504`），00-A 规格为 `border-strong` 高 22（`14:640` 等） | minor | C-09 | 已复核：`4:398` esc 34×22 stroke=`glass-border`（VariableID:1:36）；`14:640` / `7:443` stroke=`border-strong`（1:10） |
| 焦点环外环圆角：pages `13:578` r-lg 12 vs core `7:446` r-xl 14（10 + 2 = 12 更合逻辑） | minor（提示性） | C-10 | |
| pages 04-L notes 正文 `14:440` 残留旧 iris `sunk` hex `#07070B`（zinc 为 `#050506`） | minor | C-11 | 仅 notes 文字；screen 代码块已绑 token |
| 产物过期：iris-core shots 仍旧鸢尾紫、core / pages 的 `REPORT.md` 与 `audit-output.txt` 仍 61 变量口径；pages REPORT 04-J 标题与 Figma `13:544` 不一致、04-K 路由写 `/settings/keys` | minor | C-12 | 设计侧产物，不影响 Figma 线上值（已重读确认为 65 变量 / zinc） |
| core 图层名 `14:49` 残留「46 个 COLOR 变量」（可见文本已是 65 变量） | minor | C-13 | 仅图层名 |
| 03-B 空态主按钮在面板内（`9:119`），03-A 在标题行（`7:1802`），04-B 固定页头 | 观察项 | C-14 | 建议 SPEC 写明「空态主按钮可在面板内」 |
| 01 页一屏两个 accent 主按钮（顶栏 `3:1749` + 检查器 `3:2014`；01-D 另有 Modal 主按钮 `7:450`） | 观察项 | D-05 | 待拍板 |
| core 顶栏场景名 16/24 为 Noto Sans SC **Bold**（`3:1740`、`7:579`、`7:983`、`7:1391`；refine `25:80` / `26:80` 同），REFINED §8 写 16/24 **500** | 本次复核新增 | C-15 | 已复核（`audit/peer-check.json`）：族 = Noto Sans SC，style = Bold，wght 700 |
| 覆盖缺口：错误态 / 加载骨架、列表空态（除 03-B / 04-B / 04-K）、长内容截断、键盘（Tab 顺序 / focus trap / Esc / 焦点回收）、窄屏、无「排队中」胶囊样例（pages） | 覆盖缺口 | M-12 / M-15 | 并入「画板未出的状态与变体」；键盘规则补入 SPEC §7.6 |

---

## 3. 可访问性评审

### 3.1 对比度底线（5 套主题，实测；逐套引用各自方案，未重算）

| 主题 | 文字最低（必需项） | 非文本最低 | accent-fg on accent | 色盲 ΔE2000 最低（8 对 × protan / deutan） |
|---|---|---|---|---|
| **zinc**（默认） | `running` on `raised-2` = **4.55**:1（全页必需项最低）；正文 `fg-3` on `raised-2` 6.48；玻璃最坏 `fg-3` on glass-60/selection 6.49 | `border-field` / `wire` on `raised-2` = **3.44** | 19.06 | **14.7**（ok vs warn · protan）；无 <10 对 |
| iris | 正文 `fg-3` on `raised-2` 5.44；状态色在其 `-bg` 上最低 skipped 5.20；accent-hover on selection 6.08 | `wire` on `raised-2` = 2.86（参考）；`border-field` on `raised-2` = 3.02 | 6.26 | **4.1**（ok vs danger · deutan）；另有 3 对 <10 |
| aurora | 所有 ≥4.5 项里最低 **4.70**（skipped on glass-60 最坏合成）；状态色 on 自己 `-bg` 最低 running 5.21、danger 5.30 | `wire` on `raised-2` = **3.31** | 10.72 | **15.7**（accent vs ok）；无 <10 对 |
| ember | 文字必检项最低 **4.88**（`fg-3` on selection）；其次 skipped on raised-2 4.90、disabled-fg on raised-2 4.74 | `border-field` on `raised-2` = **3.24** | 8.50 | **12.9**（accent vs warn / accent vs danger · deutan）；无 <10 对 |
| lime | 文字类最低 **4.83**（skipped on raised-2 回退底）；fg-3 on raised-2 5.74；禁用文字最低 4.96 | `wire` on `raised-2` = **3.06** | 13.38 | **10.7**（accent vs warn · deutan）；无 <10 对 |

- 来源：`THEMES.md` §5（逐套引用 `scheme-1/2/3/4` 与 `iris-refine` 的实测：zinc 对比度 133 条 PASS；ember 132 PASS；lime 71 项 0 失败；iris 见 REFINED §4）。门槛：文字 ≥ 4.5:1、非文本 ≥ 3:1、禁用 ≥ 4.5:1、色盲 8 对 ΔE ≥ 10（iris 例外）。
- 玻璃按最坏合成 / 回退实底验证（REFINED §4）：glass-72 over `raised-2` / `selection`；回退 = `raised-2` 实底；玻璃下禁止 accent / 状态实底大色块（iris：fg-3 on glass-72 over accent 3.85 ✗、over running 3.48 ✗）。
- 结论：**5 套全部达到各自门槛**；iris 的 3 对 ΔE <10 是唯一例外，靠形状 + 文字冗余（3.2）。薄余量对（zinc 4.55、aurora 4.70、ember 4.74/4.88、lime 4.83）记 A-04。

### 3.2 色盲 ΔE 与 iris 的 3 对例外

- 8 对状态色 / 强调色两两在 protan / deutan 模拟下算 OKLab ΔE2000：zinc 14.7、aurora 15.7、ember 12.9、lime 10.7 全部 ≥ 10。
- **iris 3 对 < 10**（`scheme-2/iris-scheme-2.md` §4 基线引用）：`ok` vs `danger` · deutan **4.1**；`accent` vs `running` · deutan **6.9** / protan **8.5**；`ok` vs `warn` · protan **8.2**。
- **非颜色冗余（iris 可用的依据）**：
  - 胶囊三重编码：前导图标（✓ / ⚠ / ✕ / 圆点 / 时钟 / 斜杠）+ 颜色 + 中文短名（成功 / 重试 / 失败 / 运行中 / 排队中 / 已跳过）；「已取消」归 skipped 胶囊。
  - `accent` 与 `running` 形状不重叠：accent = 块与线（实底主按钮、选中 1.5px 环、2px 下划线、2px 左条、`selection` 底）；running = 圆点、流动虚线、呼吸、运行中胶囊。
  - 状态点形状：`queued` 静止时钟环、`skipped` 斜杠环、`running` 呼吸外环；`ok` / `warn` / `danger` 同为实心圆（仅颜色不同）→ 在节点卡上不可靠，记 **A-02**（缓解：节点卡可访问名称含状态文字；表格状态列只用胶囊）。
- 结论：iris 的 3 对 <10 **有记录且冗余成立**；建议在 `design-rules.test.ts` 里把 3 对写成白名单并附冗余说明（SPEC §8.7-4）。

### 3.3 焦点可见

- 规范：`:focus-visible` → 2px `focus` 外环 offset 2（向外 4px），0ms 无过渡；输入类同时 `border-color: focus` + 3px `focus-halo` 22%；玻璃面内 2px 内描边；禁用元素不可聚焦；Modal 默认焦点在次按钮。
- 画板样例：core `7:446`、pages `13:578`、refine `35:123`（sw-focus 2px）与 `27:142` / `27:262`（focus / focus-halo 色样）。
- 焦点色对比：iris focus on bg 8.27；zinc focus（= `#FAFAFA`）on bg 19.06；≥ 3:1。**焦点可见要求满足**（A-05 记录两套写法的落地统一）。

### 3.4 状态不只靠颜色

- 状态胶囊 = 形状 + 颜色 + 文字（REFINED §7.4、§9）；表格状态列只用胶囊；「离线」用中性胶囊 + skipped 点（不借 danger）；危险操作只用 `danger` 描边 + 文字，绝不用实心红；running 是唯一有动画的状态。
- 词表 7 标签 → 6 token 见 SPEC §4.5。**满足**；节点卡状态点边界见 A-02 / D-09。

### 3.5 降级定义：契约 vs 主题包 vs 原型

| 规则 | REFINED（契约） | 原型 `iris-theme-switcher.html` | `iris-themes.json` `constants.reduced` | `iris-themes.css`（主题包 CSS） |
|---|---|---|---|---|
| `prefers-reduced-motion: reduce` | 有（§6、§10.3） | 有（716 行） | 有（文字） | **无** |
| `prefers-reduced-transparency: reduce` | 有（§6） | 有（428、528 行） | 有（文字） | **无** |
| `@supports not (backdrop-filter…)` | 有（§6） | 有（425、527 行） | 有（文字） | **无** |
| `data-deco="low"` | 有（§6、§10.3） | 有（709–716 行） | 有（文字） | **无** |
| `prefers-contrast: more` | 无 | 无 | 无 | **无**（旧 `tokens.css` 315–336 行有） |
| `forced-colors: active` | 无 | 无 | 无 | **无**（旧 `app.css` 有） |
| 最小字号 12px | 有（§0、§5.2） | 有 | — | — |
| 玻璃下禁止大色块 | 有（§4） | 有 | — | — |

- **M-01（major）**：降级规则在契约与原型里有、在主题包 CSS 里没有——`iris-themes.css` 只带 token。落地必须把四组规则写进产品样式并加测试。
- **A-01（major）**：`prefers-contrast: more` 与 `forced-colors` 在 Iris 体系里完全缺失（旧代码有），需拍板 D-06。

---

## 4. 迁移缺口（旧体系 / 现有代码 ↔ Iris）

### 4.1 Token 映射：旧三层（`tokens.css`）↔ Iris

> 行号 = `origin/dev` 的 `apps/web/src/styles/tokens.css`（338 行）。**类型**：`一对一` = 同名或近义直接替换（值随主题变）；`改名` = 换名 + 换值；`拆分` = 一个旧 token 拆到多个新 token；`无对应` = 新体系没有（删除 / 待拍板 D-07）；`改名（冲突）` = 同名不同义。统计：一对一 11 · 改名 30 · 拆分 3 · 无对应 16 · 改名（冲突）1（共 61 行映射）。

| 旧 token（行号） | Iris token | 类型 | 说明 |
|---|---|---|---|
| `--base-*` 全部（16–51） | — | 无对应 | 删除；色值只在 `iris-themes.css` |
| `--sunk`（57） | `sunk` | 一对一 | #161616 → #050506（zinc） |
| `--inset`（58） | `sunk` | 无对应 | 删除，用 `sunk` |
| `--bg`（59） · `--surface`（60） · `--raised`（61） · `--raised-2`（62） | 同名 | 一对一 | |
| `--track`（63） | — | 无对应 | 用 `border` / `border-strong` |
| `--scrim`（64） | `scrim` | 一对一 | 55% → 58% 真 alpha |
| `--border`（68） · `--border-strong`（70） | 同名 | 一对一 | |
| `--border-soft`（69） | — | 无对应 | 用 `border` / `glass-line` |
| `--border-control`（71） | `border-field` | 改名 | 控件边 ≥ 3:1（#71717A） |
| `--fg-1`（74） · `--fg-2`（75） · `--fg-3`（76） | 同名 | 一对一 | |
| `--primary`（79） · `--primary-hover`（80） · `--primary-foreground`（81） | `accent` · `accent-hover` · `accent-fg` | 改名 | 主按钮 |
| `--signal`（84） | `running` / `focus` / `accent` | 拆分 | 运行态 → `running`；焦点 → `focus`；链接 / 选中 → `accent` / `accent-hover` |
| `--signal-fg`（85） | `accent-hover` / `running` | 拆分 | |
| `--signal-line`（87） · `--signal-soft`（88） | — | 无对应 | 删除；柔光用 `focus-halo` / `run-glow` |
| `--selected`（91） | `accent` | 改名 | |
| `--selected-bg`（92） | `selection` | 改名 | |
| `--selected-ring`（93） | `focus-halo` / `sel-glow` | 拆分 | 控件聚焦 → `focus-halo`；节点选中 → `sel-glow` |
| `--selection-bg`（95） | `selection` | 改名 | 由白 18% 透明改为实色 `selection` |
| `--ok`（99） · `--warn`（102） · `--danger`（106） | 同名 | 一对一 | |
| `--ok-soft`（100） · `--warn-soft`（104） · `--danger-soft`（108） | `ok-bg` · `warn-bg` · `danger-bg` | 改名 | 胶囊 / 软填充底 |
| `--ok-line`（101） · `--warn-line`（105） · `--danger-line`（109） | `ok` · `warn` · `danger` | 无对应 | 删除；描边用主色 token 或 `-bg` |
| `--warn-fg`（103） · `--danger-fg`（107） | `warn` · `danger` | 改名 | 文字直接用主色（已 ≥ 4.5） |
| `--pending`（110） | `queued` | 改名 | 排队中 |
| `--skipped`（111） | `skipped` | 一对一 | |
| `--cancelled`（112） | `skipped` | 改名 | 「已取消」归 skipped |
| `--stopped`（113） | — | 无对应 | 待拍板 D-07（建议并入 `skipped` 或中性胶囊） |
| `--ok-fill` · `--warn-fill` · `--danger-fill` · `--signal-fill` · `--stopped-fill` · `--pending-fill`（117–122） | — | 无对应 | 状态区域填充（画布区域底色）；Iris 46 色里只有 `-bg` 胶囊底；待拍板 D-07 |
| `--log-debug` · `--log-info` · `--log-warn` · `--log-error`（125–128） | `fg-3` · `fg-1` · `warn` · `danger` | 改名 | 日志级别色直接用文字 / 状态 token |
| `--chart-1..4` · `--chart-grid`（132–136） | — | 无对应 | 设计稿没有图表；待拍板 D-07（暂保留旧值或补设计） |
| `--elevation-float`（139） · `--elevation-pop`（140） · `--elevation-inset-top`（142） | `--shadow-glass` · `--shadow-menu` · `hairline` | 改名 | |
| `--motion-fast` 100ms（144） · `--motion-base` 150ms（145） | `--dur-fast` 150ms · `--dur-base` 200ms | 改名 | 时长变了 |
| `--motion-slow` 200ms（146） | — | 无对应 | 用 `--dur-base` |
| `--motion-progress` 700ms（147） | `--dur-flow` 900ms | 改名 | 仅连线流动 |
| `--motion-ease-out`（148） · `--motion-ease-in`（149） | — | 无对应 | 默认 ease-out（CSS 关键字）；进入用 `--ease-pop`；退出用 ease-out |
| `--pulse-period` 1.6s（150） | `--dur-breathe` 2000ms | 改名 | |
| `--scrollbar-thumb`（153） · `--scrollbar-track`（154） | `raised-2` · 透明 | 改名 | hover `border-strong` |
| `--sidebar-width` 208（157） · `--sidebar-width-collapsed` 56（158） · `--topbar-height` 48（159） | `shell.sidebar` 248 · `shell.sidebarRail` 68 · `shell.topbar` 60 | 改名 | **208/48 是现状，不是规格**；落地取 248/68/60（D-03） |
| shadcn `--background`（162） · `--foreground`（163） | `bg` · `fg-1` | 一对一 | |
| `--card`（164） · `--card-foreground`（165） · `--popover`（166） · `--popover-foreground`（167） | `surface` · `fg-1` · `raised` · `fg-1` | 一对一 | |
| `--secondary`（168） · `--secondary-foreground`（169） · `--muted`（170） · `--muted-foreground`（171） | `raised` · `fg-1` · `raised-2` · `fg-3` | 一对一 | |
| shadcn `--accent`（172） · `--accent-foreground`（173） | `raised-2` / `selection` · `fg-1` | 改名（冲突） | 与 Iris `--accent` / `--accent-fg` 同名冲突 → 先改名 `--ui-accent` / `--ui-accent-foreground` |
| `--destructive`（174） | `danger` | 一对一 | |
| `--input`（175） | `border-field` | 改名 | 控件边 |
| `--ring`（176） | `focus` | 改名 | |
| `--radius` 8px（177） | `--r-sm` 8（其余按档取 `--r-*`） | 改名 | 不再有单一 `--radius` |
| `--canvas-bg`（180） | `sunk` | 改名 | 画布凹槽 |
| `--canvas-grid`（181） | `dot-grid` | 改名 | 点阵 7% |
| `--canvas-node-bg`（184） · `--canvas-node-border`（185） | `raised-2` · `border` | 改名 | 节点卡实色 |
| `--canvas-node-hover`（187） | `border-field`（建议） | 无对应 | 设计未定义 hover 边；建议 `border-field` |
| `--canvas-node-selected`（188） | `accent` | 改名 | 选中描边 `sw-select` 1.5 |
| `--canvas-node-selected-ring`（189） | `sel-glow` / `--shadow-sel` | 改名 | |
| `--canvas-port`（190） | `wire` | 改名 | 端口 `fill` wire；选中 / 运行中 `accent` / `running` |
| `--canvas-edge`（191） | `wire` | 改名 | 基线 1.5px |
| `--canvas-edge-selected`（192） | `accent` | 改名 | |
| `--canvas-edge-travelled`（194） · `--canvas-edge-ahead`（195） | — | 无对应 | 设计只定义基线 + running 流动；建议 travelled → `ok`、ahead → `border-strong`（待设计确认） |
| `--canvas-edge-dispatch`（196） | `running` | 改名 | 调度连线 = 运行中虚线 |
| `--canvas-subflow`（197） · `--canvas-subflow-fg`（198） · `--canvas-subflow-line`（199） · `--canvas-subflow-soft`（200） | `surface` · `fg-1` · `border` · — | 改名 | Iris 子流程框是 `surface` 实色，不再用紫色 |
| `--canvas-run-done-bg` · `--canvas-run-done-border`（203–204、303–304） | — | 无对应 | 待拍板 D-07 |
| `--canvas-minimap-mask`（205） | `scrim` | 改名 | |
| `--canvas-annotation-*` 12 个（222–258）+ 6 组 `[data-annotation-color]`（264–290） | — | 无对应 | 设计稿没有批注 / 贴纸；待拍板 D-07（e2e 钩子 `data-node-id` 的批注 spec 依赖它） |
| `@media (prefers-contrast: more)` 块（315–336） | — | 无对应 | 见 G-02 / D-06 |

**Iris 新增（旧体系没有）**：`glass` · `border-field` · `focus` · `accent-hover` · `accent-fg` · `selection` · `hover` · `running` / `running-bg` · `queued` / `queued-bg` · `skipped-bg` · `wire` · `glass-72` · `glass-60` · `glass-border` · `glass-line` · `hairline` · `dot-grid` · `glow` · `sel-glow` · `run-glow` · `focus-halo` · `disabled-bg` · `disabled-fg` · `disabled-border` · `hover-glass` · `sel-glow-strong` · `run-glow-strong` · `danger-glow` · `danger-glow-strong` · `r-xs…r-pill`（8）· `sw-hair…sw-dot`（7）· `--shadow-card/menu/glass/modal/sel/run` · `--dur-fast/base/flow/breathe` · `--ease-pop` · 主题字面量 9 个（`--glow-0`、`--logo-hi`、`--board-inset`、`--shadow-glass-fallback`、`--mini-view-fill`、`--shadow-card/menu/glass/modal`）。

**建议落地命名**：CSS 变量 = `--<Figma 变量名>`（`--bg`、`--raised-2`、`--glass-72`、`--r-md`、`--sw-focus`）；Tailwind 工具类 = token 名（`bg-surface`、`text-fg-1`、`border-border`、`rounded-md` 映射 `--r-md`）；不再造第二套语义名；shadcn 的 `--accent` / `--accent-foreground` 先改名 `--ui-accent` / `--ui-accent-foreground` 再迁移。

**删除 / 保留清单**：
- 删除（迁移完成后）：`--base-*`、`--inset`、`--track`、`--border-soft`、`--signal*`、`--selected*`、`--selection-bg`、`--*-line`、`--warn-fg`、`--danger-fg`、`--cancelled`、`--stopped`、`--*-fill`、`--log-*`、`--elevation-*`、`--motion-*`、`--pulse-period`、`--scrollbar-*`、`--sidebar-width*`、`--topbar-height`、`--canvas-*`（除保留项）、`--annotation-*`。
- 保留（待 D-07 决定去留；保留期间不随主题切换，仍是旧值）：`--chart-1..4` / `--chart-grid`（图表）；`--*-fill`（状态区域）；`--canvas-annotation-*` 与 `[data-annotation-color]`（批注）；`--canvas-edge-travelled` / `--canvas-edge-ahead` / `--canvas-run-done-*`（连线与运行完成区）。

### 4.2 现有路由 vs 11 页 IA（覆盖缺口 + 建议）

| 现有路由（origin/dev） | 类型 | 11 页 IA / 画板 | 缺口与建议 |
|---|---|---|---|
| `/` | 重定向 → `/p/$project` | — | 保持重定向 |
| `/p/$project`（`dashboard.tsx` 重定向；`_shell/index.tsx` → `Dashboard`） | 页面 | 1 工作台 · 03-A / 03-B | 已覆盖 |
| `/p/$project/orchestrations` | 页面 | 2 场景列表 · 04-A / 04-B | 已覆盖 |
| `/p/$project/orchestrations/$id`（`ScenarioEditor`，现状全屏） | 页面 | 3 场景编排 · 01-A…D | 壳层不一致：设计带玻璃侧栏 + 顶栏 → **M-05**；`?run=` 运行状态模式与 01-C 只读关系 → D-14 |
| `/p/$project/orchestrations/$id/versions` | 页面 | 8 版本历史 · 04-G | 已覆盖 |
| `/p/$project/runs` | 页面 | 4 运行记录 · 04-C / 04-D | 已覆盖 |
| `/p/$project/runs/$id`（`MonitorPage`，现状全屏） | 页面 | 5 运行监控 · 02-A…C | 壳层 → M-05；范式（只读画布 + 日志抽屉 vs 时间线 + 5 页签）→ **M-06 / D-13** |
| `/p/$project/agents` | 页面 | 6 Agent 管理 · 04-E | 已覆盖 |
| `/p/$project/packages` | 页面 | 7 节点包管理 · 04-F | 已覆盖 |
| `/admin/users`（`_shell/admin/users.tsx`：平台管理员建用户 / 停用恢复 / 重置密码） | 页面 | 9 用户管理 · 04-H | 语义冲突：画板是项目成员 + 角色卡（管理员 / 开发者 / 只读）→ **M-09 / D-12** |
| `/p/$project/secrets`（`_shell/secrets.tsx`） | 页面 | 10 项目密钥 · 04-I / 04-J / 04-K | 命名与范围：画板「项目密钥」含 sk_live / sk_ci / sk_ro / sk_test 与 scope → **M-10 / D-12** |
| `/p/$project/tokens`（`_shell/tokens.tsx` 项目令牌） | 页面 | 无画板 | 缺口：并入 04-I 还是保留独立页 → D-12 |
| `/p/$project/feishu-bots`（`_shell/feishu-bots.tsx`） | 页面 | **无画板、无侧栏入口**（现状 `NAV_ITEMS` 第 6 项） | 缺口 → **M-04 / D-11** |
| `/p/$project/settings`（`_shell/settings.tsx`：显示名 / 成员 / 平台管理员操作记录） | 页面 | 无画板 | 缺口 → M-04 / D-11 |
| `/account/tokens`（`_shell/account/tokens.tsx` 个人令牌） | 页面 | 无画板 | 缺口 → M-04 / D-11 |
| `/system`（`_shell/system.tsx` 系统状态） | 页面 | 无画板 | 缺口 → M-04 / D-11 |
| `/docs`、`/docs/$page` | 页面 | 11 开发文档 · 04-L | 已覆盖 |
| `/login`、`/setup` | 页面 | 无画板 | 缺口 → M-04 / D-11 |
| `/agents`、`/feishu-bots`、`/packages`、`/runs`、`/runs/$id`、`/orchestrations/*`、`/projects/$project/secrets`、`/projects/$project/tokens`、`/p/$project/dashboard` | 重定向 | — | 保持重定向（不是页面） |

- 结论：**11 页 IA 中 10 页有画板对应**（用户管理 / 项目密钥语义待拍板）；**7 个现有页面 / 路由不在 IA 内**（飞书机器人、项目设置、项目令牌、个人令牌、系统状态、登录、初始化）→ 建议 M5 先沿用现状旧皮肤，M5 后补设计（D-11）。
- 侧栏导航：现状 7 项（含飞书机器人）→ 设计 6 项；`feishu-bots` 需决定去向（并入 Agent / 设置，或侧栏补第 7 项）→ D-11。
- 画布壳层：现状 01/02 两个全屏页面不带 AppShell，设计 21 屏全部有侧栏 + 顶栏 → M-05。

### 4.3 `/p/$project/...` vs 顶层路由：谁赢

- **`/p/$project/...` 是唯一真页面**（项目作用域）；顶层旧地址（`/agents`、`/packages`、`/runs`、`/runs/$id`、`/orchestrations/*`、`/feishu-bots`、`/projects/$project/{secrets,tokens}`、`/`）全部是 `movedToProject` / `movedByIdToProject` 重定向 → 保留重定向，不得恢复为页面。
- 项目无关页面留在顶层：`/docs`、`/docs/$page`、`/system`、`/account/tokens`、`/admin/users`、`/login`、`/setup`。
- REFINED §12 的概念路径（`/scenes`、`/runs/:runId`、`/settings/keys` 等）只作画板标注，**不实现**；落地路由表以 SPEC §4.4 为准（C-10 记录：画板 wrap 上的路由标注仍是概念路径，实现按真实路由）。

### 4.4 主题切换产品入口（待拍板，建议）

- 现状：设计稿 21 屏没有任何主题切换入口；只有原型 `iris-theme-switcher.html` 在画布空白区放了一枚「配色」胶囊（360×32，5 个 `aria-pressed` 按钮，中性表面色）。
- 建议：**入口放侧栏用户区 / 用户菜单**（点用户区弹出菜单：主题 ▸ 5 套 + 退出登录），或在「系统设置」加「外观 · 配色」；不放进画布（会挤压既有布局）。持久化建议：登录用户存账号偏好，未登录存 `localStorage`（键 `sfly.theme`）→ D-01 / D-02。
- 落地约束（无论入口在哪）：`data-theme` 挂 `<html>`；合法值白名单；非法值回落 zinc；切换只改颜色不改结构 / 密度 / 字体；启动脚本防闪烁（SPEC §8.5）。

### 4.5 `design-rules.test.ts` 要改 / 要加的检查（摘要）

> 完整清单（逐条：现规则 → 问题 → 新规则）见 `SPEC.md` §8.7；这里只列要点。

**要改（旧规则守护旧体系，直接用会与 Iris 冲突）**：
1. 圆角只 4/6/8/12 → 新 8 档 6/8/10/12/14/16/18/999（`r-*`）。
2. 禁用一律 `opacity-40` → 新体系禁用用 `disabled-bg` / `disabled-fg` / `disabled-border`（禁止 opacity 表达禁用）。
3. 禁止零偏移彩色 glow（`shadow-[0_0_0…var(--signal|ok|…)]`）→ 允许 `--shadow-sel` / `--shadow-run` / `focus-halo` / `glow` 变量，仍禁任意值。
4. `animate-*` 只允许 pulse / spin / none → 增加 flow / breathe / ring（仅 running 态）。
5. 图标只 3 / 3.5 / 4（12/14/16）→ 11/13/14/15/16/18/20。
6. `text-2xs`（11px）不与汉字同用 → 删除 11px，最小 12px。
7. `text-(warn|signal|danger)` / `text-skipped` 只在 `status.tsx` → 6 个状态色文字 `text-(ok|warn|danger|running|queued|skipped)` 只在胶囊组件；`signal` 删除。
8. 对比度检查只算旧 token 一套 → 读 `iris-themes.json` 算 5 套（含玻璃最坏合成 / 回退实底）。
9. `border-control` / `canvas-port` / `scrollbar-thumb` ≥ 3 → `border-field` / `wire` / `raised-2` 新名；iris `wire on raised-2` 2.86 记为画布底白名单。
10. `selection-bg` 上 fg-1 ≥ 4.5 → `selection`；实底按钮 primary / danger-solid → `accent-fg on accent`（危险按钮改描边）。
11. 状态 9 种 → 6 token × 5 主题；仅 running 有动画。
12. shadcn 色名 → token 的映射更新；新增禁止 shadcn `--accent` 占用 Iris `--accent`。
13. `--canvas-subflow` 规则删除（子流程改 `surface`）。
14. 批注 / 图表 / `-fill` 规则：待 D-07，暂保留并标 `skip` 原因。

**要加（新体系）**：主题完整性（JSON ↔ CSS 5 套逐值）；主题切换只改颜色 + 非法值回落 + `zinc` ≡ 无属性；5 套对比度（文字 ≥4.5、非文本 ≥3、禁用 ≥4.5）；色盲 ΔE 8 对 ≥10（iris 3 对白名单 + 冗余注释）；真 alpha（`rgba` 且 alpha<1，禁 opacity / color-mix）；降级规则四选择器存在 + reduced-motion 0ms；全局 `:focus-visible` 2px focus offset 2（0ms 过渡）；状态词表 7 标签（`accent` 不作状态色）；阴影只 6 档；禁止字面阴影墨色 `rgba(0,0,0`。

---


---

## 5. 问题清单（分级）

> 计数：**blocker 0 · major 12 · minor 25 · 待拍板 15**。「谁修」：`实现` = M5 代码 PR；`设计侧` = 设计侧 worker 在 M5 后补 Figma（**本轮只记录，不改 Figma**）；`待拍板` = 用户 / Lead 先决策。

### 5.1 Blocker（0）

无。三个文件变量 / 绑定 / 主题数值 / 壳层几何 / 可访问性底线均通过；无阻塞冻结的问题。

### 5.2 Major（11）

| ID | 问题 | 证据 | 建议 | 谁修 |
|---|---|---|---|---|
| M-01 | 降级规则不在主题包 CSS：`iris-themes.css` 只带 token，`prefers-reduced-motion` / `prefers-reduced-transparency` / `data-deco="low"` / `@supports not (backdrop-filter)` 四组规则只在契约与原型里 | `iris-themes.css` grep 0 命中；`iris-theme-switcher.html` 425 / 428 / 527 / 528 / 709–716 行有；`iris-themes.json` `constants.reduced` 仅文字；REFINED §6 / §10.3 | 写进 `app.css` 或 `degrade.css`（SPEC §2.4 / §6.3）；`design-rules.test.ts` 断言四选择器存在 + reduced-motion 0ms | 实现（M5 token/theme issue） |
| M-02 | 旧 token 三层 ↔ Iris 映射 + **`--accent` 同名冲突**（shadcn `--accent: var(--raised-2)` vs Iris `--accent` 主操作色）；`--ring: var(--signal)`、`--input`、`--border-control`、`--primary*`、`--signal*` 均需改名 / 拆分 | `tokens.css:172`、`:173`、`:176`、`:175`、`:71`、`:79–81`、`:84–88`；全表见 §4.1 | 按 §4.1 全表迁移；先把 shadcn `--accent` / `--accent-foreground` 改名 `--ui-accent*`；删除 `--base-*` | 实现（token base issue） |
| M-03 | 状态体系 9 → 6 与无对应 token：`status.tsx` 有 9 种 `StatusKind`（多 `pending` / `stopped`）+ 9 种 mark；Iris 只有 6 token；`stopped`、6 个 `-fill` 区域色、`chart-1..4` / `chart-grid`、annotation 12+6 无对应 | `components/status.tsx`；`tokens.css:113`、`:117–122`、`:132–136`、`:222–258`；SPEC §4.5 映射 | `failed`→`danger`、`pending`→`queued`、`cancelled`→`skipped`；`stopped` / `-fill` / chart / annotation → D-07；状态形状按 SPEC §5.5 | 实现 + 待拍板 D-07 |
| M-04 | 11 页 IA 未覆盖的现有页面与入口：飞书机器人 `/p/$project/feishu-bots`（现状 `NAV_ITEMS` 第 6 项）、项目设置 `/p/$project/settings`、项目令牌 `/p/$project/tokens`、个人令牌 `/account/tokens`、系统状态 `/system`、登录 `/login`、初始化 `/setup` | `components/app-shell/navigation.ts`（7 项）；origin/dev 路由表；REFINED §12（11 页） | D-11：M5 先沿用现状旧皮肤，M5 后补设计；飞书机器人入口去向单列 | 待拍板 D-11 |
| M-05 | 画布壳层与现状全屏编辑器不一致：现状 `ScenarioEditor` / `MonitorPage` 全屏不带 AppShell；设计 01 / 02 全部带 248 悬浮玻璃侧栏 + 60 玻璃顶栏 | `routes/p/$project/orchestrations/$id.tsx`、`routes/p/$project/runs/$id.tsx`（pages-core §0.2）；`audit/shell-consistency.json` 23/23 屏有侧栏 + 顶栏 | 01 / 02 纳入统一 AppShell（画布壳层变体）；保留 `?run=` `?node=` `?tab=` `?view=` `?at=` query 与 `data-node-id` 钩子 | 实现（shell issue） |
| M-06 | 02 运行监控范式差异：设计 = 只读画布 + 左下玻璃日志抽屉 + 检查器；现状 = 时间线 + 底部 5 页签（日志 / 动作 / 尝试 / 输入输出 / 产物） | REFINED §12；pages-core §3；`routes/p/$project/runs/$id.tsx` `?tab=logs\|actions\|attempts\|io\|artifacts` | D-13：按画板重排（功能 5 项不得丢，收进抽屉切换或检查器 tab），或保留 5 页签仅换皮 | 待拍板 D-13 |
| M-07 | 字体 / 字号迁移：IBM Plex Sans + JetBrains Mono → Geist + Noto Sans SC + Geist Mono；字号 11 / 12 / 13 / 14 / 16 / 22 → 10 级 12–28；`text-2xs`（11px）删除；`@fontsource` 包替换；docker 截图需 Noto Sans SC | `package.json`（`@fontsource/ibm-plex-sans`、`@fontsource/jetbrains-mono`）；`styles/fonts.css`；`app.css` `--text-2xs…--text-2xl` | 引入 Geist / Geist Mono（`@fontsource` 或等价）+ Noto Sans SC；Tailwind `--text-*` 按 SPEC §3.2 重建；D-10 决定 Noto 是否随包 | 实现 + 待拍板 D-10 |
| M-08 | `design-rules.test.ts` 需重写：旧规则守护旧 token（圆角 4/6/8/12、禁用 opacity-40、禁零偏移彩色 glow、animate 仅 pulse/spin、图标仅 12/14/16、text-2xs 11px、`signal` 色名…），约 14 条要改 + 11 条要加 | `styles/design-rules.test.ts`（751 行）LINE_RULES 等；SPEC §8.7 | 按 SPEC §8.7 逐条改 / 加；与 token base 同批 PR | 实现（token base issue） |
| M-09 | 角色 / 用户管理语义冲突：04-H 画板角色 = 管理员 / 开发者 / 只读，成员 = 林知远 / 周予 / 陈默 / 苏晚 / 何川（项目成员表 + 角色卡）；现状 `/admin/users` 是平台管理员建用户 / 停用恢复 / 重置密码；ADR 0029 角色为 只读 / 编辑者 / 项目管理员 | pages `12:2`（04-H）；`_shell/admin/users.tsx`；`docs/adr/0029-users-projects-and-tokens.md` | D-12：先定「04-H 是项目成员管理还是平台用户管理」「角色词表以哪套为准」 | 待拍板 D-12 |
| M-10 | 项目密钥语义与路由：04-I 密钥 `sk_live` / `sk_ci` / `sk_ro` / `sk_test`，scope 读写 / 触发 / 读取；现状 `/p/$project/secrets` 与 `/p/$project/tokens` 两个页面；REFINED §12 写 `/settings/keys` | pages `13:2` / `13:8`（04-I）；`_shell/secrets.tsx`、`_shell/tokens.tsx`；REFINED §12 | D-12：定「项目密钥」是否合并 secrets + tokens；路由取 `/p/$project/secrets`（真实路由） | 待拍板 D-12 |
| A-01 | `prefers-contrast: more` 与 `forced-colors: active` 无定义：Iris 契约 / 主题包 / 原型 / JSON 均无；旧 `tokens.css`（315–336 行）与 `app.css`（forced-colors 块）有 | §3.5 表；`tokens.css:315–336`；`app.css` forced-colors 块 | D-06：沿用现状思路映射到 Iris token（提亮 `border` / `border-strong` / `border-field`、`fg-3`→`fg-2`、`wire` / 端口提亮、焦点环加粗），或明确不支持 | 实现 + 待拍板 D-06 |
| M-11 | core `00-A` 规范板 `14:2` 宣称「九节」，但 **07 壳层几何、08 动效与降级两节缺失**（y≈5050–6984 空白约 1934px）；板内无「07 ·」「08 ·」标题文本 | 只读探针 `audit/peer-check.json`：`14:889`「empty state specimen」y=4738 h=312（止于 5050），下一个子节点 `14:1103`「eyebrow/09」y=6984；`14:2` 图层名、页眉 `14:1245`、notes `14:1254/1255/1260/1273/1277`、REPORT.md 均写「九节」；review-core-by-pages.md M1 | ① 设计侧在 `14:2` 的 y≈5050–6984 补齐 07/08 两节（可从 `27:7` 或 REFINED §8/§10 移植并重绑变量）；或 ② 把「九节」口径改为「七节 + 07/08 见 REFINED §8/§10 未入板」。**规范值以 SPEC §4 / §6 为准**（9 块 screen 几何本身正确），不阻塞冻结 | 设计侧（iris-core） |

### 5.3 Minor（18）

| ID | 问题 | 证据 | 建议 | 谁修 |
|---|---|---|---|---|
| C-01 | refine 画板 A `25:2` / B `26:2` 侧栏只有 5 项导航（缺「文档」），也无底部「用户管理 / 项目密钥」两行；core / pages 21 屏为 6 项 + 两行 | `shell-consistency.json` refine:25:2 / 26:2 `navNames` 5 项、无 side-link；core `3:1647` 6 项 + 两行 | 以 core / pages 为准（REFINED §12）；refine 两板由设计侧后补 | 设计侧（iris-refine），本轮不改 |
| C-02 | 侧栏页脚顺序与结构不一致：core（命令面板 y=775 → 用户管理 810 → 项目密钥 846 → 用户区 897；管理员入口是裸 icon 16 + 文字，无行框；用户区前有第二条分隔线）vs pages（用户管理 783 → 项目密钥 815 → 命令面板 863 → 用户区 895；管理员入口有 224×32 `r-sm` 行框、icon 15；无第二条分隔线）；头像 / 姓名 y 差 2px；01-A 收藏「混合压测」为 active（selection），04-A 无 active 收藏行 | `shell-consistency.json` 各屏 sidebarTexts y 值；review-pages-by-core.md M-02（`3:1650` vs `3:11` 子节点）；`3:1694` | 以 core 顺序为 canonical（命令面板最上，REFINED §8「底部 ⌘K 行 + 头像」）；管理员入口行框 / 图标尺寸取 pages 的 224×32 `r-sm` + icon 15；pages 12 屏设计侧调序；实现按 core 顺序 | 设计侧（iris-pages）+ 实现按 core |
| C-03 | Modal 圆角不一致：core 01-D `7:391` 628×428 r=18（`r-3xl`）vs REFINED §7.7 / §6 写 16（`r-2xl`）；pages 04-J `13:539` 640×344 r=16 | `audit/modal-core.json`、`audit/modal-pages.json` | D-04：统一 16（改 core 交互签名 5）或统一 18（改 REFINED §7.7） | 待拍板 D-04 |
| C-04 | 规范板 / notes 离阶梯字号：refine 127 个（全在 `27:7`：12/18 ×96 · 14/18 ×12 · 13/22 ×10 · 12/17 ×9）；core 225 个非产品（`14:2` 12/18 ×103 · 14/18 ×12 · 13/22 ×10；notes 12/17 ×100）；pages 64 个非产品（notes 13/20 ×52 · wrap 编号 13/16 ×12） | `audit/offscale-text-*.json`、`audit/styles-*.json` | 规范板 / notes 不是产品界面：不改；M5 不得照抄这些字号；或按交叉评审建议在 REFINED §5.2 增补 notes 行高（13/20、12/17）或声明豁免 | 记录（不改）/ 设计侧文档口径 |
| C-05 | 产品画板离阶梯字号：core 13/20 ×26（02-A 3：`7:578` `7:585` `7:826` · 02-B 3：`7:982` `7:990` `7:1237` · 02-C 2：`7:1390` `7:1399` · 03-A 18：`7:1840`…`7:1915`；其中 mono 13/20 ×17，如 run-id / 耗时 / 错误码）+ 12/17 ×2（01-D ×1、02-B mono ×1）；pages 04-A 15/22 ×2（`3:279`「支付网关沙箱」、`3:152`「交易系统测试」，Noto Sans SC Medium） | `audit/offscale-text-core.json`、`audit/offscale-text-pages.json`；review-core-by-pages.md m5；review-pages-by-core.md m-01 | 13/20 的 run-id / 耗时改 `mono` 13/21，其余改 `meta` 13/18 或 `body` 14/22；04-A 两处改 `body-strong` 14/22 或 `lead` 16/24；设计侧后补，实现按 10 级阶梯 | 设计侧（iris-core / iris-pages） |
| C-06 | 内容页顶栏未定规格 + 两文件不一致：REFINED §8 只定义画布壳层顶栏；core 03-A / 03-B 顶栏右侧有头像叠组（`7:1786` 林 / `7:1789` 周 / `7:1792` 陈 / `7:1795` +2，26×26 @x=1058/1078/1098/1118，y=17；shell-consistency 中 x1330–1390 为屏内相对），pages 04-* 12 屏只有面包屑（crumbs x=20；core 03 为 x=24） | `shell-consistency.json` core:7:1696 / 9:5 topbarTexts 含 avatar-initial；pages:3:8 等仅 crumbs；review-pages-by-core.md M-01 | D-08：定「内容页顶栏 = 面包屑 + 头像叠组」或「纯面包屑」并统一两文件（推荐纯面包屑：内容页无「正在协作编辑」语义） | 待拍板 D-08 |
| C-07 | pages 页眉 kicker `2:4` 与 12 个 notes 页脚（`3:372` 等）仍写「refined-1.0 · iris-pages · 04-X …」，未改极简白口径（pages-admin §0 已记） | pages-admin §0；pages 文件 `2:4` | 设计侧收口时统一改「refined-1.0 · 默认极简白」；不影响实现 | 设计侧（iris-pages） |
| C-08 | 规范板 hex 标签是静态文字，Figma 切 mode 时色块随变量变、标签文字不跟随（refine `27:7` 已改 zinc 口径；core `14:2` 同） | THEMES §6 收尾；Task A 记录 | 记录不改；M5 以 `iris-themes.json` 为准 | 记录（不改） |
| C-09 | 01-B 命令面板底部 kbd 用 `glass-border` 且高 20（`4:496` ↵ 22×20、`4:500` ⌘↵ 26×20、`4:504` ⌘K 26×20；`4:398` esc 34×22 也是 `glass-border`），00-A kbd 规格为 `border-strong` 高 22（`14:640` ⌘K 29×22、`14:643` esc 34×22、`14:646` ↵ 20×22；01-D `7:443` esc 36×22 同规格） | 只读探针 `audit/peer-check.json`：`4:398`/`4:496` stroke = `glass-border`（VariableID:1:36），`14:640`/`7:443` = `border-strong`（1:10）；review-core-by-pages.md m4 | 高度统一 22；「玻璃浮层上 kbd 用 `glass-border`」作为例外写进 00-A kbd 规格（或全部改回 `border-strong`） | 设计侧（iris-core） |
| C-10 | 焦点环外环圆角不一致：pages `13:578` r-lg 12（包 `13:576` 取消按钮 56×36 `r-md` 10）vs core `7:446` r-xl 14（包 `7:447` 104×36 `r-md` 10）；10 + 2 = 12 更合逻辑 | review-pages-by-core.md m-05；`audit/modal-*.json` 无此项，见交叉评审原文 | 统一 r-lg 12（改 core `7:446`），并在焦点环契约里固定 | 设计侧（iris-core） |
| C-11 | pages 04-L notes 正文 `14:440` 残留旧 iris `sunk` hex `#07070B`（zinc 的 `sunk` 是 `#050506`）；仅 notes 文字，screen 代码块已绑 token | review-pages-by-core.md m-02 | 改「sunk（#050506）」或删去 hex | 设计侧（iris-pages） |
| C-12 | 产物过期：`iris-core/shots/*.png` 仍是旧鸢尾紫（mtime 12-20 01:34–01:41，早于 zinc 切换 16:26–18:17）；`iris-core/REPORT.md` 与 `audit-output.txt`（generated 2026-12-19T17:44:17Z）、`iris-pages/audit-output.txt`（17:36:56Z）与 `REPORT.md` 仍是「61 变量 = 46 COLOR」口径；pages REPORT 04-J 标题写「吊销这把项目密钥？」而 Figma `13:544` 为「吊销密钥「生产 · 订单压测」？」；04-K 路由写 `/settings/keys`（真实 `/p/$project/secrets`） | review-core-by-pages.md m6；review-pages-by-core.md m-03 / m-04 / m-06 | 设计侧重跑 audit（数字改 65 / 50 COLOR / 15 FLOAT）、重拍 shots、同步 REPORT 文案；Figma 线上值已确认为 65 变量 / zinc（§2.5） | 设计侧（iris-core / iris-pages） |
| C-13 | core 图层名 `14:49` 残留「section/色彩 · 46 个 COLOR 变量」，可见文本已是「色彩 · 65 个变量（50 COLOR + 15 FLOAT）」 | 只读探针 `audit/peer-check.json`：`14:49` name vs characters；review-core-by-pages.md m7 | 改图层名；仅图层名不可见，不影响实现 | 设计侧（iris-core） |
| C-14 | 空态主按钮位置不统一：03-B 唯一 accent 在面板内 `9:119`「新建场景」（标题行无主按钮），03-A 在标题行 `7:1802`；pages 04-B 固定页头主按钮、卡内只放文字链 | review-core-by-pages.md O2；`shell-consistency.json` | 在 SPEC 写明「空态主按钮可在面板内 / 页头主按钮固定」的适用规则（03-B 避免同屏两个 accent 可接受） | 记录（SPEC 规则）/ 设计侧后续统一 |
| C-15 | 顶栏场景名 16/24 用 Noto Sans SC **Bold**（wght 700）：core `3:1740`（01-A）、`7:579`、`7:983`、`7:1391`，refine `25:80` / `26:80` 同；REFINED §8 写「场景名 16/24 **500**」 | 只读探针 `audit/peer-check.json`（fontName = Noto Sans SC Bold，wght 700）；REFINED §8 / §5.2 `lead` 16/24 500 | 统一为 500（Noto Medium）或把 REFINED §8 改为「16/24 600/Bold」（Noto 无 SemiBold）并同步 SPEC §4.2 | 设计侧（iris-refine / iris-core）+ SPEC 口径 |
| A-02 | 节点卡 8px 状态点对 `ok` / `warn` / `danger` 同为实心圆，仅颜色不同；iris ok vs danger deutan ΔE 4.1 | REFINED §7.4 / §9；`scheme-2/iris-scheme-2.md` §4 | D-09：加形状区分，或仅靠 `aria-label` 含状态文字 + 表格 / 检查器只用胶囊 | 待拍板 D-09 |
| A-03 | iris `wire` on `raised-2` = 2.86 < 3（契约标「参考」）；`border-field` on `raised-2` = 3.02 贴线 | REFINED §4；THEMES §5 | 测试白名单：连线只在画布底成立（sunk 3.73 / surface 3.43 / raised 3.16），不得画在 `raised-2` 上；`border-field` on raised-2 ≥ 3 必须保留 | 实现（测试规则） |
| A-04 | 薄余量对比度对：zinc running on raised-2 4.55；aurora skipped on glass-60 4.70；ember disabled-fg on raised-2 4.74、fg-3 on selection 4.88；lime skipped on raised-2 回退 4.83 | THEMES §5 | 回归测试从 `iris-themes.json` 实算并锁精确值；任何改色都会触发 | 实现（测试规则） |
| A-05 | 焦点环三套写法（外环 offset 2 / 玻璃面内 2px 内描边 / 输入 `focus-halo` 3px）；画板只有 2 处样例（core `7:446`、pages `13:578`） | REFINED §7 首段；SPEC §5.1 | 实现按 REFINED §7 统一为一个 focus 组件；`design-rules` 断言 `:focus-visible` 2px focus offset 2、0ms 过渡 | 实现 |
| A-06 | reduced-motion 下 Toast「立即出现停留 4s」与 `constants.motion.toastHold` 2200ms 不同 | REFINED §6 / §10.3；`iris-themes.json` `motion.toastHold` | 降级规则显式覆盖 toast 停留时长；测试断言 | 实现 |
| M-12 | 窄屏规则未画（1024–1279 / <1024 / 768–1023）；REFINED §8 只有「<1024 检查器改 400 宽抽屉、侧栏收起 68」；`pages-admin.md` §1.3 是落地建议非冻结 | REFINED §8；pages-admin §1.3；`constants.breakpoints`（canvasMinW 1280、sideCollapseBelow 1180） | 实现按 pages-admin §1.3 建议并在 PR 标注「待设计确认」；设计侧后续补画板 | 实现 + 设计侧后补 |
| M-13 | 主题切换入口与持久化未定义（设计稿 21 屏无入口；只有原型画布底部胶囊） | THEMES §3、§8；§4.4 | D-01 / D-02 | 待拍板 D-01 / D-02 |
| M-14 | 01-C 只读模式与现状 `?run=` 运行状态模式：设计分段只有「编辑 / 只读」，现状分段「编辑 / 运行」 | pages-core §5.3 第 3 条；`routes/p/$project/orchestrations/$id.tsx` `?run=` | D-14：分段改为「编辑 / 只读」，运行查看走 02 运行监控（「打开场景」带 `?run=`） | 待拍板 D-14 |
| M-15 | 画板未出的状态与变体：检查器「配置 / 输入输出」两个 tab、`?run=` 运行状态模式、错误 / 加载骨架态、列表空态（除 03-B / 04-B / 04-K 外）、长内容截断 / 列 min-width、日志长列表滚动 / 搜索 / 下载、侧栏收起 68、minimap 收起 44×40、Toast、右键菜单、⌘K 二级面板、版本菜单、项目切换菜单、pages 无「排队中」胶囊样例 | pages-core §5.2 汇总；REFINED §13（原型 `#tab=config\|io\|run` 有交互稿）；review-core-by-pages.md G1–G5；review-pages-by-core.md g-01…g-04 | 组件级规格按 REFINED §7.2 / §7.6；键盘规则按 SPEC §7.6；状态级由设计侧后续补画板；实现不自行发明新样式 | 设计侧后补 + 实现按组件规格 |
| M-16 | 工作台 KPI 口径 / 最近保存时间口径未定义（今日运行、成功率、平均耗时；「已保存 14:02」「最近更新 14:00」） | pages-core §5.2、§5.3 第 8 条；01-A / 03-A 画板文本 | D-15：产品确认定义与数据来源 | 待拍板 D-15 |

### 5.4 统计

| 级别 | 条数 | ID |
|---|---|---|
| blocker | **0** | — |
| major | **12** | M-01 … M-11（11）+ A-01（1） |
| minor | **25** | C-01 … C-15（15）+ A-02 … A-06（5）+ M-12 … M-16（5） |
| 待拍板 | **15** | D-01 … D-15（见 §6） |

- 来源：本文 §2 实测（C-01…C-08、M-01…M-10、A-01…A-06、M-12…M-16）+ 交叉评审两份（M-11、C-09…C-15，见 §2.7）。
- 设计侧修正（C-01 / C-02 / C-05 / C-07 / C-09 … C-15、M-11）本轮只记录，**不改 Figma**。

---

## 6. 待拍板项（D-01 … D-15，每条一句话）

| ID | 待拍板事项（一句话） | 建议 | 阻塞谁 |
|---|---|---|---|
| D-01 | 主题切换的产品入口放哪（设计稿未画，只有原型画布底部胶囊）。 | 放侧栏用户区 / 用户菜单「主题 ▸ 5 套」，或系统设置「外观 · 配色」；不放进画布。 | Shell issue |
| D-02 | 主题偏好怎么持久化。 | 登录用户存账号偏好、未登录存 `localStorage`（键 `sfly.theme`）；启动脚本防闪烁。 | Shell issue |
| D-03 | 壳层是否直接改成 248 侧栏 + 60 顶栏 + 12 留白的悬浮玻璃（现状 208 / 48 贴边）。 | 是：208 / 48 是现状不是规格，三份 Figma 与主题包一致为 248 / 60。 | Shell issue |
| D-04 | Modal 圆角统一 16 还是 18（core 01-D `7:391` 用 18，REFINED §7.7 与 pages 04-J `13:539` 用 16）。 | 统一 16（改 core 交互签名 5），或统一 18（改 REFINED §7.7 为「Modal 18 / 菜单 12 / Toast 12」）。 | Modal 组件 issue |
| D-05 | 01-A 顶栏「运行」与检查器「发起运行」同为 accent 主按钮，是否算违反「每屏唯一 accent 主操作」。 | 检查器打开时顶栏「运行」降为次按钮（或只保留检查器内主按钮）。 | 01 场景编排 issue |
| D-06 | 是否支持 `prefers-contrast: more` 与 `forced-colors`（Iris 契约 / 主题包没有，旧代码有）。 | 沿用现状思路映射到 Iris token（提亮边线、fg-3→fg-2、连线 / 端口提亮、焦点环加粗）。 | token/theme issue |
| D-07 | 旧体系无对应 token 的去向：`stopped`、6 个 `-fill` 区域色、`chart-1..4` / `chart-grid`、annotation 12 + 6 色、`edge-travelled` / `edge-ahead`、`run-done-*`。 | `stopped`→`skipped`（或中性胶囊）；区域填充用 `-bg`；chart / annotation 保留旧值待设计补，不随主题变。 | 状态组件 issue、画布 issue |
| D-08 | 内容页顶栏是否带头像叠组（core 03 有、pages 04 无）；侧栏短名（场景 / 运行 / Agent / 节点包 / 文档）还是现状长名（场景编排 / 运行记录 / …）。 | 顶栏 = 面包屑 + 头像叠组（与 03 一致）；侧栏用 REFINED §12 短名，页面标题用长名。 | Shell issue、04 页 issue |
| D-09 | 节点卡 8px 状态点是否加形状区分（ok 圆 / warn 三角 / danger 方），还是只靠 `aria-label` + 胶囊文字（iris ok vs danger deutan ΔE 4.1）。 | 先 `aria-label` 含状态文字 + 表格 / 检查器只用胶囊；若预算允许再加形状。 | 画布组件 issue |
| D-10 | 字体打包：Geist / Geist Mono 用 `@fontsource` 引入（替换 IBM Plex Sans / JetBrains Mono），Noto Sans SC 是否随包（体积）还是系统字体 + docker 安装。 | Geist / Geist Mono 走 `@fontsource`；Noto Sans SC 随包子集化（截图与跨平台一致）。 | token/theme issue、e2e issue |
| D-11 | 未覆盖页面策略：飞书机器人、项目设置、项目令牌、个人令牌、系统状态、登录、初始化——沿用现状（旧皮肤）还是补设计；飞书机器人入口去向。 | M5 先沿用现状旧皮肤（不进本轮视觉验收）；M5 后补设计；飞书机器人先保留在旧导航或暂挂「更多」。 | 未覆盖页 issue、Shell issue |
| D-12 | 角色与页面归属：04-H 用户管理做成项目成员管理（管理员 / 开发者 / 只读）还是保持 `/admin/users` 平台用户管理；04-I「项目密钥」是否合并现状 `secrets` + `tokens`。 | 先定角色词表（与 ADR 0029 对齐）；04-H 若按画板则需后端成员接口；04-I 合并两页到 `/p/$project/secrets`，令牌页去留随定。 | 04-H / 04-I issue |
| D-13 | 02 运行监控范式：按画板重排（只读画布 + 日志抽屉 + 检查器，功能 5 项收进抽屉 / 检查器 tab）还是保留现状时间线 + 5 页签仅换皮。 | 按画板重排，功能 5 项不得丢；先出 02-A 试点验证再铺 02-B / 02-C。 | 02 运行监控 issue |
| D-14 | 01-C 只读模式与现状 `?run=` 运行状态模式的关系（分段「编辑 / 只读」vs「编辑 / 运行」）。 | 分段改为「编辑 / 只读」，运行查看走 02 运行监控（「打开场景」带 `?run=`）。 | 01 场景编排 issue |
| D-15 | 工作台 KPI 口径（今日运行 / 成功率 / 平均耗时）与「最近保存 / 最近更新」时间口径。 | 产品定义口径后写入 pages-core / 实现；画板数字只是演示值。 | 03 工作台 issue |

---

## 7. 冻结结论

### 7.1 结论

- **冻结通过**：冻结版本 = **`refined-1.0`（设计契约）+ `themes-1.0`（5 套主题）+ 默认主题「极简白 Zinc Minimal」**，记为 **spec-1.0**（`SPEC.md`）。
- 理由：变量与主题数值 690 / 225 / 60 次比较 0 不一致；23 块 screen 壳层几何 23/23 一致；unbound 0；5 套对比度与 ΔE 达门槛（iris 3 对 <10 有记录且形状 + 文字冗余成立）；无 blocker；两份交叉评审（§2.7）结论同为「无 blocker、通过」。12 条 major 中 11 条为**实现侧迁移缺口**（token 映射、字体、规则测试、降级规则、未覆盖页面、壳层 / 监控范式），另 1 条 M-11 是 core 规范板 `14:2` 的板面缺口（缺 07 / 08 两节）——规范值已完整写在 SPEC §4 / §6，不改变设计本身的冻结值，列为冻结后第一项设计侧修正。15 条待拍板不阻塞冻结，按「沿用现状 / 按建议」落地并在拍板后更新规格。
- 本轮**未改 Figma、未 commit、未建 GitHub issue**；设计侧修正（C-01 / C-02 / C-05 / C-07 等）只记录，M5 后由设计侧 worker 处理。

### 7.2 冻结件清单（摘要，全文见 SPEC §0.3）

1. 65 个变量名 / 顺序 / 分组 / 5 套取值（46 色 + 4 效果色 + 15 float）与 `constants`。
2. 玻璃配方（§2）与降级出口（reduced-motion / reduced-transparency / 无 backdrop-filter / `data-deco="low"`）。
3. 排版阶梯（10 级）· 圆角 8 档 · 描边 7 档 · 阴影 / 光晕 6 档 · 间距 14 档。
4. 壳层几何（248 / 60 / 12；凹槽 1156×804；检查器 400×780；命令面板 520×712；minimap 160×104；节点卡 232×72；子流程 568×372；内容页 28×32 / max 1360）与 11 页 IA。
5. 组件规格（SPEC §5）与六状态语义 + 7 标签映射。
6. 五条交互签名与动效参数（SPEC §6）。
7. 可访问性底线（SPEC §7）。
8. 21 块画板所表达的状态与版式（页面级细节见 `pages-core.md` / `pages-admin.md`）。

### 7.3 冻结后的变更流程（摘要，全文见 SPEC §0.4）

| 类型 | 流程 | 版本号 |
|---|---|---|
| 笔误 / 文案口径（不改值、不改结构） | `M4-spec/` 提 PR，Lead 审阅后合入 | +patch（`1.0.1`） |
| 新增（只增不改：新画板、新 token、新页面） | 记入待拍板或新 issue → 用户拍板 → 设计侧 worker 改 Figma + 更新 SPEC | +minor（`1.1`） |
| 改值 / 改名 / 删除（色值、token 名、壳层尺寸） | 必须用户明确批准；设计侧 worker 改 Figma 并同步 JSON / CSS / THEMES / SPEC，附变更说明 | +major（`2.0`） |
| 实现期发现规格缺口 | 不得自行发明：提 issue 标 `needs-decision`，Lead / 用户拍板后按上两行处理；临时按 REVIEW 建议并在 PR 标注「沿用现状，待设计确认」 | — |

- 每次变更在 `M4-spec/CHANGE-LOG.md` 追加一行（日期 / 版本 / 变更 / 批准人）；冻结件不得在实现 PR 中顺手修改；Figma 只能由设计侧 worker 改。

### 7.4 下一步

- 映月按 `ISSUES-draft.md` 建 GitHub issue（1 epic + 子 issue，标签 / 依赖 / 分支前缀见草案）；用户先拍板 §6 中阻塞第一批的 D-01 / D-02 / D-03 / D-07（token 基础与 Shell 必须先定）。
- M5 试点切片：token / 主题基础 + 规则测试 → 玻璃 Shell → 基础组件 → 代表页 → 按页铺开（见 `ISSUES-draft.md`）。
