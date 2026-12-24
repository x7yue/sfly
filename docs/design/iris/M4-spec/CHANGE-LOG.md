# 变更记录（CHANGE-LOG.md）

> 规格版本：**spec-1.2**（2026-12-24，themes-1.1：清零对比度缺口与色盲 ΔE 白名单；2026-12-20 冻结为 spec-1.0 = refined-1.0 + themes-1.0 + 默认极简白）。变更流程见 `SPEC.md` §0.4 / `REVIEW.md` §7.3。
> 每次变更追加一行：日期 / 版本 / 变更 / 批准人。实现 PR 不得改冻结件；Figma 只由设计侧 worker 改。

| 日期 | 版本 | 变更 | 依据 | 批准人 |
|---|---|---|---|---|
| 2026-12-20 | spec-1.0 | 冻结：REVIEW.md（0 blocker · 12 major · 25 minor · 15 待拍板）+ SPEC.md + pages-core.md / pages-admin.md；issue 24 条建到 x7yue/sfly（#1392 epic + #1393 … #1415） | 用户「开团队，进入M4」 | 用户 x7yue |
| 2026-12-24 | spec-1.2 / themes-1.1 | #1425：微调 5 套主题共 19 个色值（zinc 4 · iris 7 · aurora 3 · ember 4 · lime 1），同步派生色（glow / sel-glow / run-glow / danger-glow / 4 个效果色）；`KNOWN_CONTRAST_GAPS`（22 条）与 `CVD_WHITELIST`（4 项）清零，`SPEC.md` §1.4、§1.5、§7.1、§7.2、§8.7、§10.4 同步；完整旧→新值与实测见下表 | issue #1425（epic #1392）；设计批复 #1425 评论 | Lead / 用户 |

## 待拍板记录（D-01 … D-15，结论落定后填）

| ID | 结论 | 日期 | 影响的 issue | 是否改 SPEC（patch / minor / major） |
|---|---|---|---|---|

## #1425 调色明细（themes-1.0 → themes-1.1，2026-12-24）

真源：`docs/design/iris/M3-palettes/themes/iris-themes.json`（`"version": "themes-1.1"`，`"generated": "2026-12-24"`）与同目录 `iris-themes.css`（与 `apps/web/src/styles/iris-themes.css` 逐字节一致）。只改下列 19 个色值及其派生（`glow`/`sel-glow` = accent、`run-glow` = running、`focus-halo` = focus、4 个效果色 = accent/running/danger @ 固定 alpha）；其余 46 色中的 27 色、全部 float 与结构未动。

| 主题.token | 旧 hex（themes-1.0） | 新 hex（themes-1.1） | 清零的缺口 / 实测 |
|---|---|---|---|
| zinc.danger | `#FF453A` | `#FF4F40` | on selection 4.37 → **4.57**；on danger-bg 5.09 → 5.32 |
| zinc.running | `#0A84FF` | `#1E8FFF` | on selection 4.08 → **4.56**；on hover 4.40 → 4.92；on glass-60/selection 4.56 → 5.09；on running-bg 4.65 → 5.19 |
| zinc.skipped | `#8B8B94` | `#8D8D96` | on selection 4.41 → **4.53** |
| zinc.disabled-fg | `#8B8B94` | `#8D8D96` | on selection 4.41 → **4.53**；on disabled-bg 5.03 → 5.17 |
| iris.accent | `#8F80FF` | `#887BFF` | 色盲 ΔE：accent vs running deutan 6.93 / protan 8.49 → **10.32 / 11.19**；accent-fg on accent 6.26 → 5.91（仍 ≥ 4.5）；accent on selection 4.61 → 4.35（accent 不在文字对比度检查的前景列表内；作选中描边等非文本用仍 ≥ 3:1） |
| iris.running | `#7FA6FF` | `#87AAFF` | 同上（accent vs running）；on running-bg 6.59 → 6.91；on bg 8.23 → 8.62 |
| iris.ok | `#5FD98F` | `#51D9A2` | 色盲 ΔE：ok vs danger deutan 4.13 → **10.37**；ok vs warn protan 8.16 → 12.47 |
| iris.danger | `#FF7A8A` | `#FF7677` | 同上（ok vs danger）；on danger-bg 6.39 → 6.16；on selection 5.78 → 5.57 |
| iris.skipped | `#8A8AA6` | `#8E8EAB` | on selection 4.31 → **4.54** |
| iris.border-field | `#6A6A94` | `#706F99` | on selection 2.82 → **3.04**；on raised 3.33 → 3.59；on raised-2 3.02 → 3.25 |
| iris.wire | `#666694` | `#6B709C` | on selection 2.68 → **3.04**；on raised-2 2.86 → 3.25；on hover 2.90 → 3.29；on glass-60/selection 2.98 → 3.04；on sunk 3.73 → 4.24 |
| aurora.danger | `#F26A6E` | `#FA7575` | on raised-2 4.31 → **4.80**；on selection 4.08 → 4.54；on hover 4.58 → 5.11；on danger-bg 5.30 → 5.91 |
| aurora.running | `#6692FF` | `#6E9CFF` | on raised-2 4.34 → 4.79；on selection 4.11 → **4.54**；on running-bg 5.21 → 5.75 |
| aurora.skipped | `#8299A3` | `#87A3AC` | on raised-2 4.29 → 4.79；on selection 4.06 → **4.54** |
| ember.disabled-fg | `#9C8C79` | `#A1937E` | on selection 4.19 → **4.54**；on disabled-bg 5.43 → 5.89；on raised-2 4.74 → 5.14；on hover 4.72 → 5.13 |
| ember.skipped | `#9C8F80` | `#A09384` | on selection 4.32 → **4.55**；on raised-2 4.90 → 5.15 |
| ember.border-field | `#846F5B` | `#89735F` | on selection 2.86 → **3.04**；on raised 3.57 → 3.79；on raised-2 3.24 → 3.44 |
| ember.wire | `#86725E` | `#87745F` | on selection 2.98 → **3.05**；on raised-2 3.37 → 3.45；on raised 3.71 → 3.80；on sunk 4.36 → 4.46 |
| lime.wire | `#6A7282` | `#6D7786` | on selection 2.85 → **3.04**；on raised-2 3.06 → 3.26；on raised 3.42 → 3.65；on sunk 4.12 → 4.39 |

- 门槛：文字 / 状态文字 / 禁用文字 ≥ 4.5，非文本 ≥ 3（全部底，含 selection / hover / 玻璃最坏合成），色盲 8 对 × protan / deutan ≥ 10。
- themes-1.1 实测每个「底 × 前景」组合全部达标（`design-rules-themes.test.ts` 加③「全部底逐条达标」observed = 空；加④ 80 项最低值：zinc 13.83 / iris 10.32 / aurora 14.37 / ember 12.88 / lime 10.72）。各套必需项最低：zinc 4.88、iris 4.86、aurora 4.90、ember 4.88、lime 4.96；非文本最低：zinc 3.08、iris 3.04、aurora 3.14、ember 3.04、lime 3.01。
- 详情与变异证明（把旧值放回去会红）见 PR 与提交说明；`SPEC.md` 的 §7.1、§7.2 已按实测重写。
