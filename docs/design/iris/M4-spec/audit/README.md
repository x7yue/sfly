# M4 评审只读审计证据（audit/）

> 生成时间：2026-12-20（CST）。全部为**只读**探针：只调用 Figma 读取（`use_figma` 只读代码 / variables / 节点树），**未改动任何 Figma 文件**。
> 复核对象：3 个 Figma 文件 × 5 个主题 mode × 主题包 `M3-palettes/themes/iris-themes.json`（themes-1.0）。结论汇总见 `../REVIEW.md` §2.5 / §2.6 / §3；规格引用见 `../SPEC.md` §1.4–§1.9 / §10.2。

## 1. 文件清单

| 文件 | 内容 | 关键数字 |
|---|---|---|
| `variables-vs-iris-themes.json` | 3 个文件的变量集合（`Iris Night Deck · Tokens`，65 个 = 50 COLOR + 15 FLOAT）逐变量 × 5 个 mode 与 `iris-themes.json` 的比对；含 `files`（集合 id、modes、变量名、类型）与 `summary` | color 690 次比较 / 0 不一致；float 225 / 0；effect 60 / 0；最大误差 `maxErr` = 5.19e-7（refine；core / pages 2.92e-8）；3 文件均 65 变量、默认 zinc |
| `styles-refine.json` · `styles-core.json` · `styles-pages.json` | 每文件所有画板的样式汇总：`texts.sizeLh`（字号/行高分布）、`texts.families`、`radius`、`strokeW`、`fills`、`strokes`、`effects`、`fontByStyle` | refine 991 文本（含规范板）/ core 1878 / pages 1437；用于 §2.4 字号与圆角抽查 |
| `offscale-text-refine.json` · `-core.json` · `-pages.json` | 不在 10 级阶梯（`12/16` `13/18` `13/21` `14/22` `16/24` `20/28` `24/32` `28/34`）的文本：按 `字号/行高` 分组，含 `count`、`samples`、`ids` | refine 127（全在 `27:7`）/ core 253（非产品 225 + 产品 28）/ pages 66（非产品 64 + 产品 2）→ REVIEW C-04 / C-05 |
| `shell-consistency.json` | 23 块 screen 的壳层几何：`sidebar` / `topbar` 的 x y w h 与图层名、`navNames`（导航项文本）、`sidebarTexts`、`topbarTexts`、`topLevel` | refine 2 + core 9 + pages 12 = 23；侧栏 248×876、顶栏 1156×60 在 23/23 一致（坐标是 screen 内局部坐标：refine y=12，core / pages 因 screen 在 wrap 内 @(0,56) 故 y=68）；导航项 refine 5 / core 6 / pages 6 → REVIEW C-01、C-02、C-06 |
| `modal-core.json` · `modal-pages.json` | Modal 圆角与效果探针（core `7:391`、pages `13:539` 等） | core 01-D `7:391` 628×428 **r=18**（`r-3xl`）vs pages 04-J `13:539` 640×344 **r=16**（`r-2xl`）→ REVIEW C-03 / D-04 |
| `tree-refine.json` · `tree-core.json` · `tree-pages.json` | 画板节点树转储（每个画板 wrap 下的节点：id、name、type、bbox、文本、填充/描边/效果绑定等；按深度 + parentId） | refine 3 画板 / core 15 顶层节点（含页眉、规范板 `14:2`、9 块 screen 的 wrap 与 notes）/ pages 13 顶层节点（页眉 `2:2` + 12 块 wrap）；用于 C-01 / C-02 / C-06 / C-09 / C-10 / C-15 等定位 |
| `peer-check.json` | 交叉评审复核探针（只读）：① 场景名 / 运行号 / 耗时节点字体（`3:1647` `7:485` `7:889` `7:1297` 4 块 screen）② kbd 节点尺寸与描边变量（`4:398` `4:496` `4:500` `4:504` `14:640` `14:643` `14:646` `7:443`）③ `14:2` 规范板 y=4700–7100 的直接子节点（验证 07 / 08 两节缺失，M-11）④ 图层 `14:49` 名称 vs 文本（C-13） | 场景名 = Noto Sans SC **Bold**（wght 700）16/24；run-id = Geist Mono Medium 13/20；`4:398` / `4:496` / `4:500` / `4:504` stroke = `glass-border`（VariableID:1:36）h=20 / 22，`14:640` / `7:443` stroke = `border-strong`（1:10）h=22；`14:889` y=4738 h=312 → 下一个子节点 `14:1103`「eyebrow/09」y=6984（空白 ≈1934px）；`14:49` name「section/色彩 · 46 个 COLOR 变量」 |
| `refine-name-font.json` | refine `25:2` / `26:2` 的 `scene-name` / `proj-name` 字体探针 | `25:80` / `26:80` scene-name 16/24 Noto Sans SC Bold；`25:9` / `26:9` proj-name 14/22 Noto Sans SC Bold |
| `scripts/` | 生成以上数据的只读探针与比对脚本（见 §3） | 10 个文件 |

## 2. 口径与已知局限

- **坐标**：`shell-consistency.json` 的 `sidebar` / `topbar` 是 screen 局部坐标；screen 在 wrap 内位于 `@(0,56)`（wrap = 1864×956 = screen 1440×900 + notes 400×900）。所以 core / pages 的 y=68 即 REFINED 的 12（+56）。refine 画板是同类 wrap 结构，y=12。
- **theme mode**：Figma 变量集合的 5 个 mode（默认 `极简白 · 默认` = zinc，另 4 个）与 `iris-themes.json` 的 `order` 一一对应；比对时按 mode 名映射到 palette id。
- **effect 比较**：4 个效果色（`sel-glow-strong` `run-glow-strong` `danger-glow` `danger-glow-strong`）只存在于 Figma 效果绑定（`EFFECT_COLOR`），`iris-themes.json` 的 `effect` 字段是唯一真源；60 次 = 3 文件 × 5 mode × 4 效果色。
- **ff**：`compare-vars.mjs` 输出里的 `scopesDiffer` 是错误预期留下的字段（Figma 只读 API 不返回变量 scope 的完整信息），**不是**不一致；看 `colorBad` / `floatBad` / `effBad` 与 `maxErr`。
- **交叉评审原文**：`../review-core-by-pages.md`（iris-pages 评 iris-core）与 `../review-pages-by-core.md`（iris-core 评 iris-pages）是同行评审文件，不是本目录探针的产物；其中可由只读探针复核的项已收入 `peer-check.json` / `refine-name-font.json`。
- **未覆盖**：对比度 / 色盲 ΔE 数值来自各方案文档与 `THEMES.md` §5 / `iris-themes.json` 的审计结果（`M3-palettes/themes/audit.txt`），本轮未重算；`iris-themes.css` 的降级规则缺口（M-01）来自对 CSS 文本的静态检查（不含 `prefers-reduced-*` / `data-deco` / `@supports` / `prefers-contrast` / `forced-colors` 选择器）。

## 3. 复跑方法（只读）

依赖：Node 18+；Figma 桥 `node /Users/x7yue/Projects/figma-mcp-bridge/figma-mcp.mjs --timeout-ms <ms> call <tool> '<json>'`；`scripts/run-any.mjs <fileKey> <sessionId> <code.js> "<desc>" > out.json` 是通用只读执行器（把 `code.js` 作为 `use_figma` 的 `code` 传过去）。

| 证据 | 怎么生成 |
|---|---|
| `variables-vs-iris-themes.json` | 对 3 个文件各跑 `scripts/dump-chunked.mjs` + `scripts/dump-vars.js`（读集合、变量、每 mode 的值，分块避免 64 KB 返回上限），再用 `scripts/compare-vars.mjs` 与 `iris-themes.json` 比对（`node scripts/compare-vars.mjs`） |
| `tree-*.json` | 对 3 个文件跑节点树转储（`scripts/lib.cjs` 公共函数；按 wrap 分块，带 depth / parentId） |
| `styles-*.json` · `offscale-text-*.json` | `scripts/scan-styles.js`（样式汇总）；`scripts/probe-offscale.js`（离阶梯文本，三个文件各跑一次） |
| `shell-consistency.json` | `scripts/analyze-shell.cjs` 读取 tree 转储后汇总 23 块 screen 的壳层几何 |
| `modal-core.json` · `modal-pages.json` | `scripts/probe-modal-all.js`（Modal 节点圆角 / 效果） |
| `peer-check.json` | `scripts/run-any.mjs GId40lD0IdWwc8PcZyYXxV <coreSession> scripts/probe-peer.js "M4 read-only peer check" > peer-check.json` |
| `refine-name-font.json` | `scripts/run-any.mjs vtuykx2HCBO79MPq2SK4Xr <refineSession> scripts/probe-refine-name.js "M4 read-only name font check" > refine-name-font.json` |

> sessionId 是 Figma MCP 的 `create_session` 返回值（只读会话，一次性）；复跑时需先新建会话并把 id 传给 `run-any.mjs`。文件 key：refine `vtuykx2HCBO79MPq2SK4Xr`、core `GId40lD0IdWwc8PcZyYXxV`、pages `kIg18MmUhIeSDG8Z7XfBLc`。
> 本目录所有数据是 **2026-12-20 的只读快照**；设计侧按 X-02 修正 Figma 后应重跑本节命令覆盖。
