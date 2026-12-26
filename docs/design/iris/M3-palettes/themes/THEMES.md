# 夜航玻璃舱 Iris Night Deck · 五套配色主题包（默认 = 方案 4 · 极简白 Zinc Minimal）

> 决策（用户最终选定）：**默认配色 =「方案 4 · 极简白 Zinc Minimal」**；「鸢尾紫 Iris Night Deck（refined-1.0）」「极光青 Aurora Teal」「余烬琥珀 Ember Amber」「石墨青柠 Graphite Lime」保留为可切换主题。
> 本目录（`M3-palettes/themes/`）是唯一新增落点：主题包 + 切换原型 + 截图 + 校验。`scheme-1/2/3/4/` 与 `iris-refine/` 只读引用，未改其中任何既有文件。
> **2026-12-24 · themes-1.1（#1425）**：本目录的 `iris-themes.json` / `iris-themes.css` 已微调 19 个色值（清零对比度缺口与色盲 ΔE 白名单），下面的总览 / 效果色 / 第 5 节摘要已按 themes-1.1 更新；第 6 节起的 Figma 落地记录与旧标签清单是 themes-1.0 时的历史记录，未改。完整旧→新值与实测见 `../../M4-spec/CHANGE-LOG.md`。

## 1. 交付文件

| 文件 | 说明 |
|---|---|
| `iris-themes.css` | 主题包 CSS：`:root`（无 `data-theme`）= 极简白 zinc 全量 token；`[data-theme="iris"丨"aurora"丨"ember"丨"lime"]` 四个覆盖块，各含 46 个颜色 token + 4 个效果色 token + 9 个主题字面量（阴影墨色 / logo 高光 / 板内阴影 / 玻璃回退 / minimap 视口填充）；圆角 / 描边 / 字体 / 动效等非颜色变量只在 `:root` 写一次，与 `iris-refine/refined-tokens.css` 逐值相同。自包含，无外链。 |
| `iris-themes.json` | 数据版主题包：`{ default:"zinc", order:[...], labels:{...}, palettes:{ zinc丨iris丨aurora丨ember丨lime: { name, zh, en, source, isDefault, tokens:{ color(46), float(15), constants }, effect(4) } } }`。五套的 46 个颜色值与各自源文件逐字段一致（hex / alpha / rgba / group / use）。 |
| `iris-theme-switcher.html` | 自包含切换原型（基于 `scheme-4/iris-scheme-4.html`）：无 hash → 极简白；底部画布空白区有一枚中性「配色」胶囊（极简白 / 鸢尾紫 / 极光青 / 余烬琥珀 / 石墨青柠），点击或 ←/→ 即刻切换根元素 `data-theme` 并更新 `aria-pressed`；支持 `#theme=zinc丨iris丨aurora丨ember丨lime`，可与 `#cmd=1` / `#mode=readonly` / `#tab=config丨io丨run` / `#node=<id>` / `#checks=0` / `#deco=low` 任意组合（如 `#theme=aurora&cmd=1`）。 |
| `themes-zinc.png` `themes-iris.png` `themes-aurora.png` `themes-ember.png` `themes-lime.png` | 1440×900 截图：无 hash（zinc）与 `#theme=X` 直开，各一张。 |
| `figma-default-zinc.png` | Figma 文件 `vtuykx2HCBO79MPq2SK4Xr` 画板 `25:2` 在默认 mode「极简白 · 默认」下的 1440×900 截图（白/灰节点 + 状态点，无紫晕残留）。 |
| `audit.txt` | 主题包校验原始输出（`build/verify-themes.mjs`，60 项全过）。 |
| `build/` | 生成与校验脚本（见 §9、§10）；`build/figma-fx/refine/` 是本 refine 文件（`vtuykx2HCBO79MPq2SK4Xr`）的 Figma 脚本、快照与 `verify-report.txt`。 |

## 2. 五套配色总览

| id | 名称 | 一句话气质 | 底色 / 面 | accent / accent-fg | selection | ok · warn · danger · running |
|---|---|---|---|---|---|---|
| `zinc` **默认** | 极简白 Zinc Minimal（方案 4） | 纯中性 zinc 黑 + 近白单色主操作；全屏只有状态点带颜色，Apple 深色系统色 | `#09090B` / `#111113` · `#18181B` | `#FAFAFA` / `#09090B` | `#27272A` | `#3ED68A` · `#FFDF3A` · `#FF4F40` · `#1E8FFF` |
| `iris` | 鸢尾紫 Iris Night Deck（refined-1.0，原默认） | 深靛夜色、磨砂玻璃、鸢尾紫指示的运行指挥舱 | `#0B0B10` / `#13131B` · `#1B1B27` | `#887BFF` / `#0B0B10` | `#2A2350` | `#51D9A2` · `#F5BC5A` · `#FF7677` · `#87AAFF` |
| `aurora` | 极光青 Aurora Teal（方案 1） | 冷极光深青底 + 冰青主色 | `#07151B` / `#0B1E26` · `#102833` | `#5FD7D3` / `#03161A` | `#0C3C3E` | `#8DECB9` · `#FBC041` · `#FA7575` · `#6E9CFF` |
| `ember` | 余烬琥珀 Ember Amber（方案 2） | 暖褐墨底 + 琥珀金主色 | `#120E0A` / `#1A1410` · `#221B15` | `#F29C36` / `#1A1107` | `#3D2A13` | `#63D8B2` · `#F7EA86` · `#E97A72` · `#5FB0FF` |
| `lime` | 石墨青柠 Graphite Lime（方案 3） | 中性石墨底 + 高饱和青柠主色 | `#0C0D10` / `#14161A` · `#1C1F24` | `#BCE955` / `#0B1403` | `#283014` | `#35D0B5` · `#F58A2E` · `#FF6B7A` · `#6EA8FF` |

（表中 bg / surface / raised 均取自各自 tokens 源文件：iris = `iris-refine/tokens.json`，其余 = `scheme-N/tokens-scheme-N.json`；状态色按 themes-1.1 更新。）

- 五套共用同一套 46 个 token 名、同一套 15 个 float（圆角 / 描边）与同一套排版 / 动效常量；切换主题只改颜色（含主题字面量），不改结构、密度、字体。
- glow 的 alpha 不跨主题复制：zinc `rgba(250,250,250,0.08)`，其余四套 `@0.10`（各取自己源文件）。

## 3. 切换方式

1. **CSS（落地首选）**：页面加载 `iris-themes.css`；默认（不设属性）= 极简白。
   - 切到其它主题：`<html data-theme="iris">`（可取值 `iris` / `aurora` / `ember` / `lime`）；回到默认可移除属性或写 `data-theme="zinc"`（zinc 没有单独覆盖块，`zinc` 与无属性同样解析到 `:root`）。
   - 选择器优先级：`[data-theme="x"]` 与 `:root` 同权重，覆盖块写在后面，故生效。
2. **原型 hash**：`iris-theme-switcher.html#theme=iris`；与既有 hash 用 `&` 连接、顺序任意：`#theme=aurora&cmd=1`、`#cmd=1&theme=ember`、`#theme=iris&mode=readonly`、`#theme=ember&tab=config&node=report`、`#theme=aurora&checks=0&deco=low`。非法值（如 `#theme=nope`）回落到极简白。
3. **原型控件**：底部画布中的「配色」胶囊（原生 `<button type="button">` × 5，`role="group"`，`aria-pressed` 标当前项；Tab 可达，←/→ 移动并即时应用）。只使用中性表面 token（surface / border / fg-2 / fg-3 / raised / raised-2 / border-strong / focus），不取 accent，不在五套里显示为彩色。
4. **Figma**：变量集合 `Iris Night Deck · Tokens` 的 5 个 mode（见 §6）。切换 mode = 切换整套 46 色 + 15 float + 4 效果色变量；effects 里绑定到变量的彩色光晕随 mode 变，黑色阴影保持字面量。

## 4. 副加色 token：4 个 Figma 效果色（组 `derived`）

三个 Figma 文件的 effects 里有 4 个「base 色 @ 固定 alpha」字面量，不随 mode 变。本主题包把它们补成 token（**不加入 46 个 color**，`color` 仍为 46 个；放在 `iris-themes.json` 的 `palettes[*].effect` 与 `iris-themes.css` 对应调色板块的 `--sel-glow-strong` 等 4 个自定义属性里）。

- 用途（Figma 效果）：`sel-glow-strong` = accent @ 0.55，选中节点的强调外发光；`run-glow-strong` = running @ 0.80，运行中强光晕；`danger-glow` = danger @ 0.16，失败态弱光晕；`danger-glow-strong` = danger @ 0.45，失败态选中强光晕。
- 对应关系：近似 CSS 的 `--shadow-sel`（`0 0 0 4px var(--sel-glow), 0 0 24px -6px var(--accent)`）、`--shadow-run`（`0 0 0 3px var(--run-glow), 0 0 8px 1px var(--running)`）与 danger 选中光晕。**CSS 原型不直接引用这 4 个变量**（只定义在 CSS 里供后续对齐 / 导出使用）。
- 字段：`{ hex, alpha, rgba, group:"derived", use }`，`hex` 取该套的 `accent` / `running` / `danger`，`alpha` 为 0.55 / 0.80 / 0.16 / 0.45。

| 变量 | zinc | iris | aurora | ember | lime |
|---|---|---|---|---|---|
| `--sel-glow-strong`（accent @ .55） | `#FAFAFA`@.55 | `#887BFF`@.55 | `#5FD7D3`@.55 | `#F29C36`@.55 | `#BCE955`@.55 |
| `--run-glow-strong`（running @ .80） | `#1E8FFF`@.80 | `#87AAFF`@.80 | `#6E9CFF`@.80 | `#5FB0FF`@.80 | `#6EA8FF`@.80 |
| `--danger-glow`（danger @ .16） | `#FF4F40`@.16 | `#FF7677`@.16 | `#FA7575`@.16 | `#E97A72`@.16 | `#FF6B7A`@.16 |
| `--danger-glow-strong`（danger @ .45） | `#FF4F40`@.45 | `#FF7677`@.45 | `#FA7575`@.45 | `#E97A72`@.45 | `#FF6B7A`@.45 |

`audit.txt` 含 5×4 = 20 个值核对（CSS 声明 + JSON `effect` 对象，hex 取该套 accent/running/danger，alpha 为 .55/.8/.16/.45）。

## 5. 对比度与色盲 ΔE 摘要（themes-1.1，按 `design-rules-themes.test.ts` 加③④ 实测复算）

| 主题 | 文字最低（必需项） | 非文本最低 | accent-fg on accent | 色盲模拟 ΔE2000 最低（8 对 × protan/deutan） | 来源 |
|---|---|---|---|---|---|
| **zinc**（默认） | `disabled-fg` on `hover` = **4.88**；`danger` on `hover` 4.93；正文 `fg-3` on `selection` 5.81；玻璃最坏 `fg-3` on glass-60/selection 6.49；状态文字最坏 `skipped` on glass-60/selection 5.05 | `border-field` / `wire` on `selection` = **3.08**（`raised` 3.67、`raised-2` 3.44） | 19.06 | **13.83**（ok vs danger · deutan）；全部 ≥ 10 | themes-1.1 实测 |
| iris | `disabled-fg` on `raised-2` = **4.86**；`skipped` on glass-60/selection 5.05；正文 `fg-3` on `selection` 5.08；`danger` on `hover` 6.04 | `border-field` on `selection` **3.04** / `raised-2` 3.25；`wire` on `selection` **3.04** / `raised-2` 3.25 / `raised` 3.59 | 5.91 | **10.32**（accent vs running · deutan；protan 11.19）；全部 ≥ 10 | themes-1.1 实测（themes-1.0 的 3 对 <10 已清零） |
| aurora | `disabled-fg` on `raised-2` = **4.90**；正文 `fg-3` on `selection` 4.98；`danger` on `hover` 5.11；状态文字最坏 `running` on glass-60/selection 5.25 | `border-field` on `selection` 3.34 / `raised-2` 3.52；`wire` on `selection` **3.14** / `raised-2` 3.31 | 10.72 | **14.37**（ok vs danger · deutan）；全部 ≥ 10 | themes-1.1 实测 |
| ember | 文字必检项最低 **4.88**（`fg-3` on `selection`）；`disabled-fg` on `hover` 5.13 / `raised-2` 5.14；状态文字最坏 `skipped` on glass-60/selection 5.23 | `border-field` on `selection` 3.04 / `raised-2` 3.44；`wire` on `selection` **3.05** / `raised-2` 3.45 | 8.50 | **12.88**（accent vs danger · deutan）；全部 ≥ 10 | themes-1.1 实测 |
| lime | `disabled-fg` on `raised-2` = **4.96**；状态文字最坏 `skipped` on glass-60/selection 5.05；正文 `fg-3` on `selection` 5.35 | `border-field` on `selection` 3.01 / `raised-2` 3.23；`wire` on `selection` **3.04** / `raised-2` 3.26 | 13.38 | **10.72**（accent vs warn · deutan）；全部 ≥ 10 | themes-1.1 实测 |

- 各套均按门槛（正文/状态文字 ≥ 4.5、非文本 ≥ 3、禁用 ≥ 4.5、色盲 8 对 ≥ 10）实测通过，**5 套全部达标、无例外无白名单**（#1425 清零了 themes-1.0 的 22 条对比度缺口与 iris 3 对色盲例外）。
- 状态永远「形状 + 颜色 + 文字」三重编码，不单靠颜色。

## 6. Figma 落地记录（文件 `vtuykx2HCBO79MPq2SK4Xr`）

变量集合 `Iris Night Deck · Tokens`（`VariableCollectionId:2:2`，集合名未改）由 1 个 mode 扩为 5 个 mode；`VariableCollectionId` / 变量名 / 变量顺序 / scopes / description / 节点绑定全部未动，没有修改任何节点。

| 顺序 | mode 名 | modeId | 值来源 |
|---|---|---|---|
| 1（默认） | 极简白 · 默认 | `2:0`（原 `Mode 1` 重命名，`defaultModeId` 不变） | scheme-4 zinc |
| 2 | 鸢尾紫 | `55:0` | `iris-refine/tokens.json`（= 改前默认 mode 的全部 61 值，逐值相同） |
| 3 | 极光青 | `55:1` | scheme-1 |
| 4 | 余烬琥珀 | `55:2` | scheme-2 |
| 5 | 石墨青柠 | `55:3` | scheme-3 |

- 每个 mode 写入 46 COLOR + 15 FLOAT（5×61 = 305 次 `setValueForMode`）；回读对比：46 色 × 5 = **230 值 0 差异**（最大误差 2.9e-8，float32 存储）、15 float × 5 = 75 值全等。
- 追加 B：新增 4 个 COLOR 变量 `sel-glow-strong`（`VariableID:55:2`）· `run-glow-strong`（`55:3`）· `danger-glow`（`55:4`）· `danger-glow-strong`（`55:5`），追加在 61 个之后 → 共 **65** 个变量；`scopes = ["EFFECT_COLOR"]` 设置成功（未报错）；description 前缀「Figma 效果用：」；4×5 = 20 个值 0 差异（见 §4 表）。
- effects 绑定（`figma.variables.setBoundVariableForEffect(effect,'color',variable)`；幂等）：全文件 1 页 3 个顶层画板，48 个节点含 effects，共 117 条（INNER_SHADOW 36 · DROP_SHADOW 67 · BACKGROUND_BLUR 14），带 color 的 103 条 → **已绑 54 条，未绑 49 条且全部是 #000000 黑阴影**（@.4 ×34、@.6 ×13、@.7 ×2），未匹配 0 条。
  - 绑定明细：`#FFFFFF@.05` → `hairline` ×36；`#8F80FF@.18` → `sel-glow` ×3；`#8F80FF@.55` → `sel-glow-strong` ×3；`#7FA6FF@.24` → `run-glow` ×11；`#7FA6FF@.80` → `run-glow-strong` ×1。
  - 本文件的 effects 里没有 `#FF7A8A@.16/.45`（`danger-glow` / `danger-glow-strong` 在本文件 0 处使用，变量仍已建好并带 5 个 mode 的值）。
  - 重跑 `03-bind-effects.js`：newlyBound 0、alreadyBound 54、nodesChanged 0（幂等）。
  - 绑定后效果色随默认 mode 解析为 zinc 值（`#FAFAFA` / `#0A84FF`）；`themes/figma-default-zinc.png` 目检：白/灰节点、白选中环、蓝 running 点与虚线、无紫晕。
- 完整校验原文：`build/figma-fx/refine/verify-report.txt`（24 项全过）。

### 过时文字清单与 zinc 文本修正（收尾：A/B/C + 18 处数字已全部改写，只改文本）

扫描所有页 990 个 TEXT 节点；`#xxxxxx` 出现在文本里的共 51 个节点（全部是旧鸢尾紫 hex 或含它的派生色，zinc 下均已过时），另有 6 个描述旧默认气质的文案。格式：`node id`｜前 60 字｜（非 zinc hex）。

**A. 规格板 `27:*` 的旧色值标签（45 个：41 个 hex 标签 + 4 个合成/实色）**
`27:60`｜#0B0B10｜`27:65`｜#13131B｜`27:70`｜#1B1B27｜`27:75`｜#232333｜`27:80`｜#07070B｜`27:85`｜#1B1B27｜`27:90`｜#262638｜`27:95`｜#3E3E5A｜`27:100`｜#6A6A94｜`27:105`｜#F2F2F8｜`27:110`｜#BFBFD6｜`27:115`｜#9797B3｜`27:120`｜#8F80FF｜`27:125`｜#A79CFF｜`27:130`｜#0B0B10｜`27:135`｜#2A2350｜`27:140`｜#222232｜`27:145`｜#A79CFF｜`27:150`｜#5FD98F｜`27:155`｜#11291D｜`27:160`｜#F5BC5A｜`27:165`｜#33260F｜`27:170`｜#FF7A8A｜`27:175`｜#3A1620｜`27:180`｜#7FA6FF｜`27:185`｜#16223F｜`27:190`｜#9C9CB8｜`27:195`｜#1E1E2C｜`27:200`｜#8A8AA6｜`27:205`｜#191924｜`27:210`｜#666694｜`27:215`｜#1B1B27 · α0.72｜`27:220`｜#1B1B27 · α0.6｜`27:245`｜#8F80FF · α0.1｜`27:250`｜#8F80FF · α0.18｜`27:255`｜#7FA6FF · α0.24｜`27:260`｜#07070B · α0.58｜`27:265`｜#A79CFF · α0.22｜`27:270`｜#181824｜`27:275`｜#8E8EAB｜`27:280`｜#2A2A3C｜`27:292`｜合成 #1D1D2A｜`27:299`｜合成 #1F1D32｜`27:305`｜实色 #232333｜`27:312`｜合成 #15151E

**B. 其它画板里正文夹带的旧 hex（6 个）**
`35:82`｜•  accent-fg on accent 6.26；accent-hover on selection 6.08；f…｜`36:97`｜•  行线 1px border，末行不画；悬浮行 hover #222232，选中行 selection…｜`36:143`｜代码块 · sunk #07070B · radius 10 · mono 13/21｜`38:72`｜2px focus #A79CFF 外环，向外 4px（offset 2）；输入用 focus-halo 22% 3px｜`45:23`｜静止界面零装饰动画。只有 running 状态会动：状态点呼吸外环 + 该运行经过的连线流动虚线（running #7F…｜`45:92`｜•  玻璃底换 raised-2 #232333 实底，去掉 blur 与内透明；描边改 border #262638。

**C. 旧默认气质 / 配色命名的文案（6 个）**
`27:10`｜Iris Night Deck｜`27:11`｜深靛夜色、磨砂玻璃、鸢尾紫指示：一块通透的运行指挥舱。｜`27:27`｜精调不改气质：深靛紫灰底 / 磨砂玻璃 / 鸢尾紫 accent / 舒适密度｜`27:40`｜紫：实底按钮、选中 1.5px 环、2px 下划线、2px 左条；蓝：圆点、流动虚线、呼吸。灰度下靠…｜`35:20`｜Iris Night Deck｜`45:241`｜Iris Night Deck · 夜航玻璃舱 · 精调定稿 refined-1.0 · 2026-12-19 · Fi…

**非过时（未列入）**：「默认」作为 UI 状态词的 11 处（如 `35:217`「默认」按钮态、`35:294`「默认态 · 占位符」、`45:30`「实时日志默认跟随尾部滚动…」等）与 27:16「暗色主题」、27:91「默认 1px 线…」。

**收尾（2026-12-20）：清单 A/B/C 与额外发现的 18 处数字过时文本已按 zinc 默认口径改写；只改 `characters`，字号 / 位置 / 尺寸 / 填充与变量绑定未动（`refine/gen-edit.mjs` → `11-edit-texts.js`，结果 `11-result.json`）。**

- **A（45 个）**：41 个 hex 标签由 `iris-themes.json` → `palettes.zinc.tokens.color` 取值（如 `27:120` `#8F80FF` → `#FAFAFA`、`27:215` `#1B1B27 · α0.72` → `#18181B · α0.72`、`27:245` `#8F80FF · α0.1` → `#FAFAFA · α0.08`、`27:140` `#222232` → `#212124`）。4 个合成/实色标签按公式 **`out = round(a·glassRGB + (1−a)·underRGB)`**（逐 sRGB 通道，alpha 取自 `rgba()`）用 zinc token 重算，且与 `scheme-4/iris-scheme-4.md` 合成表一致：
  - `27:292` 合成 `glass-72` over `raised-2` → **#1A1A1D**（raw 25.68, 25.68, 28.96；旧 `#1D1D2A` 用 iris token 同公式复算一致）
  - `27:299` 合成 `glass-72` over `selection` → **#1C1C1F**（raw 28.20, 28.20, 31.20；旧 `#1F1D32` ✓）
  - `27:305` 实色 回退 `raised-2` → **#1E1E22**（旧 `#232333` ✓）
  - `27:312` 合成 `glass-60` over `bg` → **#121215**（raw 18.00, 18.00, 20.60；旧 `#15151E` ✓）
- **B（6 个）**：`35:82`（19.06 / 11.74 / focus #FAFAFA on bg 19.06）、`36:97`（hover #212124）、`36:143`（sunk #050506）、`38:72`（focus #FAFAFA）、`45:23`（running #0A84FF）、`45:92`（raised-2 #1E1E22 / border #27272A）。
- **C（4 改写 + 2 保留）**：`27:11` →「默认配色 = 极简白 Zinc Minimal：中性锌黑底、磨砂玻璃、近白 accent——一块通透的运行指挥舱。另有 4 套可切配色（modes）：鸢尾紫 / 极光青 / 余烬琥珀 / 石墨青柠。」；`27:27` →「默认 极简白：锌黑底 / 磨砂玻璃 / 近白 accent · 另有 4 套可切」；`27:40` →「accent：实底按钮、选中 1.5px 环、下划线、左条；running：圆点、流动虚线、呼吸。灰度下靠形状与位置区分；另有 4 套可切配色。」；`45:241` 页脚 →「Iris Night Deck · 定稿 refined-1.0 · 默认配色 极简白 · 2026-12-19 · 65 个变量（50 COLOR + 15 FLOAT）· 5 modes：极简白（默认）/ 鸢尾紫 / 极光青 / 余烬琥珀 / 石墨青柠」。产品名 `27:10` / `35:20`「Iris Night Deck」保留。
- **D（额外 18 个只含旧对比度数字的文本，同一轮改 zinc 实测）**：`27:101` 3.67:1 · `27:211` 4.22 / 3.90 · `27:276` 5.03 / 4.92 · `27:293` 16.69 / 11.78 · `27:294` 6.80 / 5.16 · `27:300` 16.25 / 11.48 · `27:301` 6.62 / 5.02 · `27:306` 15.92 / 11.24 · `27:307` 6.48 / 4.92 · `27:313` 17.92 / 12.65 · `27:314` 7.30 / 5.54 · `27:315` 2.80:1 · `35:80` 19.06 / 13.46 / 7.76，raised-2 15.92 / 11.24 / 6.48 · `35:81` ok 8.54 · warn 11.65 · danger 5.09 · running 4.65 · queued 6.63 · skipped 5.40 · `35:199` 15.92 / 11.24 / 6.48 / 4.92 · `35:203` 2.80:1 · `35:204` raised-2 → fg-3 6.80、selection → fg-3 6.62、全部状态 ≥ 4.56（全部玻璃合成最低值 running on glass-60/selection；旧 4.88 只统计 glass-72）· `35:310` 3.67:1。（旧 `5.33` 按同公式实为 5.43，本轮按 zinc 实算 5.54。）
- **追加（数量口径：65 变量 = 50 COLOR + 15 FLOAT）**：`27:54` →「色彩 · 50 个 COLOR 变量 = 46 配色 + 4 效果色」；`45:241` 含「65 个变量（50 COLOR + 15 FLOAT）」；新建注释 **`64:2`**（层名 `note/默认配色 · 5 modes`，`27:7` 子节点，Noto Sans SC Regular 12/16，填充绑定 fg-3 `VariableID:2:13`，HEIGHT 宽 1150 × 高 32 两行，rel x=242 y=442 → 右缘 1392、距 eyebrow 62px、距标题行 8px）含「集合 65 个变量（50 COLOR + 15 FLOAT）· 5 个 modes：极简白（默认）/ 鸢尾紫 / 极光青 / 余烬琥珀 / 石墨青柠。」及「COLOR 50 = 46 配色 token + 4 效果色 token（sel-glow-strong / run-glow-strong / danger-glow / danger-glow-strong，仅 Figma 效果绑定用）」。
- **终检（`refine/23-final.json`）**：74 个既有文本节点（73 + `27:54`）文本 / 样式 / 位置全部符合，0 溢出、0 重叠；全文件 991 个 TEXT 重扫（`22-scan-hex.json`）：非 zinc hex 只剩 2 个 zinc 合成值 `#1A1A1D` / `#121215`，旧 iris hex **0 处**（`#FFFFFF` 5 处是 5 个纯白 alpha token，iris/zinc 相同）；规范板旧对比度数字 0 处（`22-scan-nums.json` 余 5 处 `1.5` 为像素几何）；`verify-fx.mjs` 仍 **24/24 PASS**（变量 / 绑定未动）。截图：`themes/figma-spec-default-zinc.png`（`27:7` 全板 1440×8024）与 `refine/shots/crop-*.png`。

## 7. 结构证明（切换原型 = 方案 4 原型 + 仅主题层）

- `<style>`：去掉生成头注释、5 主题块（`:root` + 4 覆盖块）、控件 CSS 附录、5 处字面量→变量替换，逐字节等于 `scheme-4/iris-scheme-4.html` 的 `<style>`。
- `<script>`：去掉 `[theme-switcher]` 标记的两段（`#theme=` 解析、控件接线），逐字节等于 scheme-4 的 `<script>` → 既有 hash 路由与交互未改。
- 机身：去掉插入的 1 个控件块与 style/script 后，逐字节等于 scheme-4 HTML。
- 主题化替换的 5 处原字面量（zinc 值）都收进每主题 `:root`/覆盖块的变量：`.glow` 渐变终点（`--glow-0`）、`.glass` 回退阴影（`--shadow-glass-fallback`）、logo 内高光（`--logo-hi`）、`.board::after` 板内阴影（`--board-inset`）、minimap 视口填充规则（`--mini-view-fill`）；4 个阴影变量 `--shadow-card/menu/glass/modal` 也是每主题一份（aurora 墨色 `rgb(1,8,11)` 与其余 `#000` 不同）。
- minimap：JS 渲染出的字面量（`#3E3E5A`、`#8F80FF`、`rgba(143,128,255,.08)`）由 5 条覆盖规则统一指向 `--border-strong` / `--accent` / `--sel-glow` / `--mini-view-fill` / `--glow`。浏览器实测五套下 minimap 选中块 = accent、普通块与子流程描边 = border-strong、视口描边 = accent、视口填充：zinc `var(--glow)`（0.08）、iris `rgba(143,128,255,.08)`、aurora `var(--sel-glow)`（0.18）、ember `rgba(242,156,54,.08)`、lime `var(--sel-glow)`（0.18），与各源文件语义相同。

## 8. 切换控件的位置与遮挡校验（1440×900）

- 位置：`#board` 内 `position:absolute; left:458px; bottom:56px; transform:translateX(-50%); z-index:18`，包围盒 **[551, 799, 911, 831]**（360×32）。落在画布空白区：minimap 右缘 x=445 之右、子流程底 y=767 之下、inspector 左缘 x=1017 之左、board 底 y=888 之上；toast（默认态 [703,858,737,880]）不相交。
- 默认态：与既有控件 / 文字 / 节点的包围盒相交数 **0**（逐元素 `getBoundingClientRect` 相交，含叶子文本、可交互元素、node/capsule/subflow/minimap/inspector/topbar/sidebar/menu/toast）。
- `#cmd=1`（⌘K 面板打开）：切换控件不遮挡任何既有元素；反过来 ⌘K 面板（`.palette` [460,93,980,807]，z-index 50）与 scrim（z-index 40）压在切换控件之上，仅在面板底边与控件顶边重叠 8px（[551..911]×[799..807]，2884px²），`elementFromPoint` 命中 `#palette` → 控件在模态层之后，属预期模态遮挡。
- 5 张截图均为 `agent-browser` 1440×900 捕获并逐张目检：无 hash = 极简白；`#theme=iris/aurora/ember/lime` 各自对应；五套下切换控件均为中性表面色，选中项 = 当前主题。

## 9. 复跑命令

```zsh
THEMES="/Users/x7yue/Library/Application Support/Cindy/owners/fb7870d9494f6e90ee2d/bots/bot_1797305383369_etrhbp/workspace/design/sfly-redesign/M3-palettes/themes"
cd "$THEMES/build"

# 重新生成 iris-themes.css / iris-themes.json / iris-theme-switcher.html（只读引用 scheme-1..4 与 iris-refine 源）
node gen-themes.mjs

# 重截 5 张 1440×900 截图（需要 agent-browser）
sh shoot-themes.sh

# 全套校验 → ../audit.txt（静态 230+230 值 + 效果色 20 值 + 浏览器 computed style 322 探针 + 既有 hash 15 组 parity + 点击/键盘 + 遮挡 + 结构证明）
sh run-audit.sh
```

## 10. `build/` 目录与 `figma-fx/` 三个子目录

| 路径 | 归属 | 内容 |
|---|---|---|
| `build/gen-themes.mjs` · `verify-themes.mjs` · `shoot-themes.sh` · `run-audit.sh` | 本主题包（refine 下的通用主题包部分） | 生成 / 校验 / 截图 / 一键审计 |
| `build/figma-fx/`（根目录） | **iris-pages** | 该 worker 在自己 Figma 文件（`kIg18MmUhIeSDG8Z7XfBLc`）上的效果变量脚本与结果；本任务未写入 |
| `build/figma-fx/core/` | **iris-core** | 该 worker 在自己 Figma 文件（`GId40lD0IdWwc8PcZyYXxV`）上的效果变量与 effects 绑定脚本、快照；本任务未写入 |
| `build/figma-fx/refine/` | **本 refine worker（iris-refine）** | `run.mjs`（bridge 运行器，fileKey `vtuykx2HCBO79MPq2SK4Xr`）· `gen-scripts.mjs`（从只读源生成 `expected.json` 与 01/02 脚本）· `00-snap.js/.json`（改前快照）· `01-modes.js` + `01-result.json`（重命名默认 mode + 加 4 mode + 写值）· `02-add-effect-vars.js` + `02-result.json`（4 个效果变量）· `03-bind-effects.js` + `03-result.json` / `03-rerun-result.json`（绑定与幂等复跑）· `04-verify.js` + `04-verify.json` · `verify-fx.mjs` + `verify-report.txt`（24 项校验）· `05-screenshot.txt` · `06-scan-stale.js` / `.built.js` / `06-scan.json`（过时文字扫描）· **文本修正（收尾）**：`calc-zinc.mjs`（zinc 对比度 / 合成计算）· `gen-edit.mjs` → `11-edit-texts.js` + `11-result.json`（73 处只改文本）· `12-add-note.js` + `12-result.json`（新建注释 `64:2`）· `16-fix.mjs` / `16-fix.js`（`35:82`、`45:241` 缩到不溢出）· `19-addendum.mjs` + `19-result.json`（65 变量数量口径）· `gen-final.mjs` → `23-final-verify.js` + `23-final.json`（74 节点终检）· `22-scan-*.json`（终扫）· `shots/`（规范板截图与裁切） |

### Figma 复跑（`build/figma-fx/refine/`）

```zsh
FX="/Users/x7yue/Library/Application Support/Cindy/owners/fb7870d9494f6e90ee2d/bots/bot_1797305383369_etrhbp/workspace/design/sfly-redesign/M3-palettes/themes/build/figma-fx/refine"
cd "$FX"
node gen-scripts.mjs                                   # 重新生成 expected.json + 01-modes.js + 02-add-effect-vars.js
node run.mjs 00-snap.js   "snapshot"   --out=00-snap.json     # 改前快照（当前已改，复跑会得到改后状态）
node run.mjs 01-modes.js  "5 modes"    --out=01-result.json   # 幂等：已存在 5 modes 时不再 rename/add，只重写值
node run.mjs 02-add-effect-vars.js "4 effect vars" --out=02-result.json   # 幂等：已存在则复用
node run.mjs 03-bind-effects.js "bind effects" --out=03-result.json        # 幂等：已绑跳过
node run.mjs 04-verify.js "verify" --out=04-verify.json        # 只读回读
node verify-fx.mjs                                     # → verify-report.txt（需要 00-snap.json 为改前快照）
# 截图（bridge get_screenshot，nodeId 25:2）
SID=$(cat .session); node /Users/x7yue/Projects/figma-mcp-bridge/figma-mcp.mjs --timeout-ms 120000 call get_screenshot "{\"fileKey\":\"vtuykx2HCBO79MPq2SK4Xr\",\"nodeId\":\"25:2\",\"sessionId\":\"$SID\",\"maxDimension\":2000}"
```

## 11. 落地注意（正式产品代码时）

1. App 默认加载 `iris-themes.css` 的 `:root` 即得到极简白 zinc；切换到其它主题只需在根元素设 `data-theme`（`iris` / `aurora` / `ember` / `lime`），移除或设 `zinc` 回到默认。设置项存用户偏好即可，不需要重新加载样式表。
2. 原型的 `renderMinimap()` 在 JS 里写死了 iris 字面量（`#3E3E5A`、`#8F80FF`、`rgba(143,128,255,.08)`），当前靠 `<style>` 末尾 5 条 `#mmSvg rect[...]` 覆盖规则改色。**正式落地时**：把 `renderMinimap()` 里的这些颜色改成 `var(--border-strong)` / `var(--accent)` / `var(--mini-view-fill)` 等 CSS 变量，然后删掉这 5 条覆盖规则（`audit` 中对 minimap 的浏览器断言届时改为直接检查元素 computed fill/stroke，期望值不变）。
3. 主题字面量（`--glow-0`、`--logo-hi`、`--board-inset`、`--shadow-glass-fallback`、`--mini-view-fill`、`--shadow-card/menu/glass/modal`）已在 CSS 中按主题给出；新代码不要再写死阴影墨色或渐变终点，引用这些变量即可。
4. 4 个效果色变量（`--sel-glow-strong` 等）目前只用于 Figma effects；若未来 CSS 需要「更亮的选中环 / danger 光晕」，直接引用即可，各主题已带值。
5. Figma 侧：用户在 Figma 里切某画板的 mode 即可预览五套；effects 的彩色光晕已绑到变量随 mode 走，黑阴影是字面量（设计如此）。规格板 `27:7` 上的旧 hex 标签与文字（§6 清单）已在收尾中按 zinc 默认口径重写（只改文本，A/B/C + 18 处数字 + 数量口径，新增注释 `64:2`；见 §6「收尾」）。

## 12. 取舍与偏差

- 主题包不新增/改名任何 token：46 个 color 名称与顺序不变；4 个效果色单列为 `effect`（CSS 里是额外自定义属性，不计入 46），因此既有 `color=46` 断言不受影响。
- 易错点：zinc 的 glow alpha 是 0.08，其余四套 0.10；生成器按各自源文件取值，未互相复制（audit 有专项断言）。
- 在 `iris-theme-switcher.html` 里，把 5 处写死的 zinc 字面量换成了每主题变量、把 minimap 覆盖规则从各方案各自的写法统一成 5 条指向 `--mini-view-fill`（各主题取值语义保持：aurora/lime 仍等价 `--sel-glow`，ember/iris 仍 0.08，zinc 仍 `--glow`）。结构证明证明除这些与控件外与 scheme-4 原型逐字节相同。
- 切换控件放在画布空白区而非顶栏 / 侧栏（避免挤压既有布局）；`#cmd=1` 打开 ⌘K 时被模态层遮住属预期。
- Figma 中 `01-modes.js` 先 `renameMode(2:0, '极简白 · 默认')` 再顺序 `addMode` 四个 mode（全部一次成功，无报错，无绕路）；`scopes: ['EFFECT_COLOR']` 设置成功。本文件 effects 没有 `#FF7A8A`（danger 光晕）字面量，所以 `danger-glow*` 两个变量在本文件 0 处绑定（变量本身 5 个 mode 都有值）。
- 校验脚本 `verify-themes.mjs` 的浏览器部分依赖 `agent-browser` 与 headless Chromium；静态部分纯 node。
- 本任务未写 git commit；未改 `scheme-1/2/3/4/`、`iris-refine/`、`figma-fx/` 根目录或 `figma-fx/core/` 中任何文件。
