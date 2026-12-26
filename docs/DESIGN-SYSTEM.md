# 前端设计规范

前端（`apps/web`）的设计体系：主题与 token、降级规则、排版、间距与圆角、CSS layer、组件位置、各状态的样式，以及写页面时要遵守的约定（HTTP 契约、query key、快捷键、文案）。实现与评审都以本文为准；信息架构、布局与交互也以本文为准。相关决定：ADR 0005（E2E 优先）、0006（SPA）、0007（HTTP 契约用 zod）、0008（shadcn/ui + Base UI）。

**视觉真源**是 `apps/web/src/styles/tokens.css`（单一深色主题的 token 唯一真源）和由守卫测试实测的对比度矩阵（`design-rules-themes.test.ts`、`design-rules-rules.test.ts`）。旧版冻结真源 `docs/design/iris/**`（夜航玻璃舱 Iris，五套主题 + 毛玻璃）是 #1392 之前的历史冻结件，保留原文不再作为实现依据；本文与 `tokens.css` 冲突时以本文为准。

## 1. 代码布局

| 位置 | 内容 | 规则 |
|---|---|---|
| `src/styles/tokens.css` | 设计 token 唯一真源：shadcn/ui 原生变量 + 领域增量、6 个状态、同心圆角 5 档、动效、层级、壳层尺寸、阴影、批注框 oklch | 全仓只有这里和 `tokens.css` 末尾的批注框计算写色值；其他文件写硬编码色值即被 `design-rules.test.ts` 拦下 |
| `src/styles/app.css` | 样式入口：CSS layer 顺序、`@theme inline` 映射、`@utility`（`pulse-ring`、`selected-row`、`focus-glow`、`edge-top`、`edge-pressed`、`vt-run-state`）、base 元素样式（滚动条、选区、连续曲率）、强制颜色模式、View Transition | 新样式不要加在这里，写在组件的 Tailwind 类里 |
| `src/styles/degrade.css` | 无障碍降级：减少动效、更高对比度（`@media prefers-contrast: more`）；强制颜色模式在 `app.css` 的 components 层 | 见 6.2 |
| `src/styles/shadcn-variants.css` | shadcn 变体扩展（`data-active` 等） | — |
| `src/styles/fonts.css` | 字体导入（`@fontsource`） | 见 3.1 |
| `src/components/ui/*` | shadcn/ui（base-nova，Base UI 原语）拉取后按本规范改写的基础组件，以及 `separator`、`scroll-area`、`hover-card`、`row-button` 等统一原语 | 归我们维护，不跟随上游；引用它一律用 `@/`，见下面「别名」 |
| `src/components/*` | 应用级组件：外壳、状态、页面版式、反馈、快捷键 | 应用代码；引用它一律用 `#/`，见下面「别名」 |
| `src/routes/p/$project/_shell/*` | 项目下带外壳（侧边栏 + 主画板）的页面（地址 `/p/<项目>/…`，#499） | 全屏页（编排画布、运行监控）放在 `src/routes/p/$project/` 下、不进 `_shell`；不属于项目的页面（文档、个人令牌）在 `src/routes/_shell/*`；`src/routes/` 下其余的是不带项目的旧地址，只做跳转 |
| `src/lib/api.ts` | 契约调用 `callApi` / `apiQuery` | 见 §8 |
| `src/lib/shortcuts.ts` | 快捷键注册表（纯逻辑，有单测） | 见 §7 |

**别名**只有一条规则：引用 `src/components/ui/*` 用 `@/`，引用其他任何模块用 `#/`。看的是被引用的东西，不是写 import 的文件在哪里——`components/ui/*` 里引别的 ui 组件用 `@/`、引 `src/lib/*`、`src/components/*` 的模块用 `#/`；`src/lib/*`、`src/routes/*` 引 ui 组件同样用 `@/`。`components.json` 配的别名是 `@/`，重新拉 shadcn 组件时按它生成，ui 这一侧不改；`#/*` 同时在 `apps/web/package.json` 的 `imports` 里声明，`@/` 只在 `apps/web/tsconfig.json` 的 `paths` 里，所以新代码优先用 `#/`。`pnpm lint:ts` 用 biome 的 `noRestrictedImports` 同时拦着两种写错的方式；它只盖 `apps/web/src/**`——`apps/web/e2e` 与 vite 配置不用别名，哪天开始用了再放宽。

### 1.1 拉取新的 shadcn 组件

在 `apps/web` 下运行 `pnpm dlx shadcn@4.23.0 add <组件>`（配置在 `components.json`），然后**立刻按本规范改写**（见 1.2）：去掉 `"use client"`，关闭按钮的 `sr-only` 文案改成 `aria-label="关闭"`，跑 `pnpm format`。缺的组件（数字输入等）按同样风格自己写在 `components/ui/`。

### 1.2 改写 shadcn 组件：原生 token 工具类与 4px 刻度

shadcn 原生变量名就是我们的工具类名（`bg-popover`、`bg-background`、`text-foreground`、`border-input`、`ring-ring`、`rounded-md`、`rounded-lg` 等），拉下来的组件不需要翻译颜色名；要改的是尺寸、状态与交互：

- 字号用 §3 的 10 级（`text-body` / `text-caption` …），shadcn 的 `text-sm` / `text-base` / `text-xs` 不生成样式。
- 圆角只用 `rounded-sm` / `md` / `lg` / `xl` / `2xl` / `full`（及 `rounded-[inherit]`、`rounded-[var(--radius-*)]`），没有 `rounded-xs`、`rounded-pill`、`rounded-3xl`、`rounded-[Npx]`。
- 阴影只用 `shadow-card` / `menu` / `modal` / `sel` / `run`（另有 `shadow-none`）；`shadow-xs`、`shadow-md`、`shadow-lg` 等默认档不生成样式。
- 间距与高度只用 4px 倍数（§3.4）：`gap-1.5`、`px-2.5`、`h-7`、`h-11.5` 等会被 `design-rules-spacing.test.ts` 拦下；控件高度只取 24 / 28 / 32 / 36 / 40 / 48 / 56 / 64。
- 禁用态用 `disabled-bg` / `disabled-fg`，不降整块不透明度；焦点环沿用全局 `:focus-visible`（输入类控件改为 `border-ring` 描边加 `focus-glow`）。
- 浮层表面用 `overlay.ts` 的 `MENU_SURFACE` / `POPUP_MOTION`（实体 `bg-popover` + `border` + 同心圆角 + `shadow-menu`，从触发器原点展开），不再做毛玻璃。

## 2. 主题与设计 token

### 2.1 真源与文件

- 唯一 token 文件：`apps/web/src/styles/tokens.css` 的 `:root`（`color-scheme: dark`）。基础语义变量用 shadcn/ui 原生名，`app.css` 的 `@theme inline` 原样映射为 Tailwind 工具类；只给 shadcn 没有的领域能力加精简增量。
- `app.css` 的 `@theme inline` 把 Tailwind 默认色板、字号、圆角、阴影、字体全部清空（`--color-*: initial` 等），只留本文列出的值：写 `bg-red-500`、`text-xl`、`rounded-3xl` 不会生成样式。
- 除 `tokens.css` 外全仓 0 硬编码色值（`design-rules.test.ts` 扫描源码与 `app.css`，白名单只有 `@theme inline` 里的 `var(--*)` 映射）；组件里要透明叠色用 token 的 `/NN` 修饰或 `color-mix(in srgb, var(--token) …)`。
- 硬门槛（`design-rules-themes.test.ts` 与 `design-rules-rules.test.ts` 实测，没有豁免）：正文 / 辅助 / 次正文 / 禁用文字 / 状态文字 / 主按钮文字 `--primary-foreground` on `--primary` 全部 ≥ 4.5:1；输入框边框 `--input`、焦点环 `--ring`、状态形状与色块、图表线色 ≥ 3:1；状态色两两在色盲模拟下 ΔE2000 ≥ 10。

### 2.2 单一深色主题（删掉五套主题与毛玻璃）

- 只有一套极致深色主题，没有浅色主题、不跟随系统 `prefers-color-scheme`，也没有主题切换：`iris-themes.css`、`theme-swatch.css`、`ThemeMenu.tsx`、账号菜单的「主题 ▸」、`index.html` 的内联主题脚本、`data-theme` 都已删除；`data-theme` 不再被任何样式使用（`design-rules.test.ts`、`design-rules-themes.test.ts` 检查它们不再出现）。
- 玻璃配方删除：没有 `.glass-surface`、没有 `backdrop-filter`、没有 `prefers-reduced-transparency` 与 `data-deco="low"` 降级、没有 `.glow-top` 顶部柔光。浮层与面板是实体表面（`bg-popover` / `bg-card` + 1px `border` + 阴影）。
- `degrade.css` 只保留无障碍降级：`prefers-reduced-motion: reduce` 与 `prefers-contrast: more`（见 6.2）；强制颜色模式在 `app.css` 的 components 层。`data-motion="paused"`（暂停动效开关，见 §11）保留。
- 登录 / 初始化页（`account/AuthPage.tsx`）同样只用单一深色主题的卡片，无柔光装饰。

### 2.3 颜色、圆角、描边、阴影

- **shadcn/ui 原生变量**（`tokens.css`）：`background` `#08090b`、`foreground` `#f4f5f7`、`card` `#0e1116`、`card-foreground` `#f4f5f7`、`popover` `#1a1c21`、`popover-foreground` `#f4f5f7`、`primary` `#7c8cff`、`primary-foreground` `#08090b`、`secondary` `#14171d`、`secondary-foreground` `#f4f5f7`、`muted` `#1f2126`、`muted-foreground` `#8f949e`、`accent` `#1f2126`、`accent-foreground` `#f4f5f7`、`destructive` `#ff7a78`、`destructive-foreground` `#08090b`、`border` `#26282e`、`input` `#6b6f7a`、`ring` `#9aa7ff`、`radius` `0.5rem`。`primary` 是主操作、选中、链接与光标焦点的颜色；`accent` 是悬停底色（与 `muted` 同值），不是主色。
- **领域增量**：表面微阶 `surface-inset` `#0a0c10`（代码块、日志、输入槽、画布内凹）、`surface-raised` `#14171d`、`surface-raised-2` `#1f2126`；交互 `selection` `#24263a`；描边 `border-strong` `#3a3d45`；次正文 `ink-subtle` `#c2c6ce`；禁用 `disabled-bg` `#14171d`、`disabled-fg` `#8b909b`。
- **6 个运行状态**（形状 + 颜色 + 中文三重编码，`--<kind>` 与 `--<kind>-bg`）：`ok` `#4ed9a4` / `#0e2620`、`warn` `#f5bc5a` / `#2e2410`、`danger` `#ff7a78` / `#331417`、`running` `#7fa8ff` / `#14213c`、`queued` `#8f949e` / `#1b1d22`、`skipped` `#b4b8c0` / `#15171b`。
- **效果与图形**：`focus-halo` `rgb(154 167 255 / 22%)`、`edge-highlight` / `edge-shade`（实心按钮的 1px 顶边内高光与按压内阴影，工具类 `edge-top` / `edge-pressed`）、`run-glow`、`scrim`、`dot-grid`、`board-inset`、`white`、`black`。
- **图表与画布**：图表 3 条线 `chart-1` `#7c8cff`、`chart-2` `#4ed9a4`、`chart-3` `#f5bc5a`、`chart-grid`（对 `background` / `card` / `surface-inset` 均 ≥ 3:1，两两 CVD ΔE ≥ 10）；`canvas-edge-travelled`、`canvas-edge-ahead`、`canvas-run-done-bg`、`canvas-run-done-border`、`mini-view-fill`。
- **批注框**（ADR 0025）：`[data-annotation-color]` 与 `[data-ground]` 上的 `canvas-annotation-panel` / `-panel-drop` / `-line` / `-chip` / `-chip-hover` / `-chip-fg` / `-note` / `-note-line` / `-note-fg` / `-fg-2` / `-swatch`，按六种颜色（灰、蓝、绿、黄、橙、粉）的 `--annotation-hue` / `--annotation-chroma` 在 OKLCH 里算，`[data-ground="canvas"]` 的 `--node-ground` 是 `surface-inset`、`[data-ground-subflow]` 是 `card`（与子流程区域的 `bg-card` 同色）。`design-rules.test.ts` 检查文字对比度和三层明暗。
- **圆角 5 档 + 胶囊**（`--radius-*`，直接映射 Tailwind 原生类名）：`rounded-sm` 4、`rounded-md` 8、`rounded-lg` 16、`rounded-xl` 20、`rounded-2xl` 24、`rounded-full` 9999。`--radius` 是 `0.5rem`（= `radius-md`）。用法：`sm` 按键、徽标、chip、侧栏行；`md` 按钮、输入、下拉、卡片内层；`lg` 壳层主画板、面板、菜单、节点卡；`xl` 弹窗、检查器；`2xl` 命令面板；`full` 胶囊、头像、开关、状态点、滚动条拇指。
- **描边宽度**（`--sw-*`）：`sw-hair` 1、`sw-select` 1.5、`sw-wire` 1.5、`sw-flow` 2、`sw-focus` 2、`sw-icon` 1.5、`sw-dot` 2。
- **阴影 5 档**（`tokens.css`；`design-rules.test.ts` 只允许这些）：`shadow-card`（节点卡、子流程、卡片）、`shadow-menu`（菜单 / 弹层 / Toast / 抽屉）、`shadow-modal`（Modal）、`shadow-sel`（选中节点：`focus-halo` 外圈 + `primary` 光晕）、`shadow-run`（运行中状态点 / 节点外环）。不写任意值阴影（存量登记在 `SHADOW_ARBITRARY_DEBT`，只减不增）；`shadow-[0_0_0_…]` 这类零偏移外圈只留 3 处。阴影带偏移和模糊，彩色光晕只用 `shadow-sel` / `shadow-run` / `focus-halo`。
- **删掉的旧 token 名**：Iris 的 `--bg`、`--surface`、`--raised`、`--raised-2`、`--sunk`、`--fg-1..3`、`--ui-accent*`、`--border-field`、`--focus`、`--accent-fg`、`--accent-hover`、`--wire`、`--r-1/2/3/pill`、`--glass-*`、`--hairline`、`--glow`、`--sel-glow`、`--hover-glass`、`--disabled-border`、`--ease-pop`、`--dur-fast`、`--dur-base`、`--canvas-bg`、`--canvas-grid`、`--canvas-subflow*`、`--base-*`、`--signal*`、`--motion-*` 等；对应的工具类（`bg-raised`、`text-fg-1`、`border-border-field`、`rounded-pill`、`rounded-xs`、`rounded-3xl`、`ease-pop`、`duration-(--dur-fast)` 等）也不再用。`design-rules.test.ts` 与 `design-rules-rules.test.ts` 逐类扫描并检查 `tokens.css` 不再定义这些名字。

### 2.4 配色规则

- **`primary` 是主操作、选中、链接与光标焦点的颜色**，不是状态色。每屏的主操作只有一个：`<Button variant="primary">` 每屏最多一个（如「新建场景」）；其余按钮用默认（`secondary` 底 + `border-strong`）或 `ghost`。Logo 与头像不是操作。全新环境的控制台（「开始使用」）里，主按钮跟着第一个没完成的步骤走。
- **`running`（蓝）只用于正在发生的事**：执行中、运行中的状态点 / 描边 / 连线。不要用它表示选中、链接或强调；键盘焦点用 `ring`。
- **行内链接**（夹在一句话里的链接）：文字用 `text-foreground`（比周围的 `text-ink-subtle`、`text-muted-foreground` 亮），一条 `decoration-muted-foreground` 的下划线，悬停时下划线变亮；样式只写一处，`lib/inline-link.ts` 的 `INLINE_LINK`（容器里直接的 `<a>` 子元素用同一套的 `INLINE_LINK_CHILDREN`，`DialogDescription` 用它），不靠继承周围的文字色：周围是红字（出错说明）、灰字（辅助说明）时链接照样认得出来。按钮样子的链接（`Button`、`DocPageLink look="button"`）、表格里主链接的悬停下划线不是行内链接，不用它。**例外**：`monitor/QueueWaitNote` 里等宽字体的 Agent 名称和运行编号下划线用 `border-strong`、悬停 `ink-subtle`，不用 `INLINE_LINK`（标识符靠等宽字体和周围文字区分）。
- **执行中的区段是淡底加描边，不是实心色**：时间线段、链路进度段、场景缩略图节点、平台图表里的节点耗时条按状态表画（`STATUS.running.area`：`running-bg` 底加 1px `running` 描边），与成功、失败等色块同一量级。实心 `running` 只给状态形状、时间线段尾的脉冲头和运行标记。
- **选中是中性或 `primary` 高亮**：列表 / 表格 / 时间线选中的行用工具类 `selected-row`（`selection` 底 + 左侧 2px `primary` 条）；画布上节点选中是 `shadow-sel`（`focus-halo` 外圈 + `primary` 描边），键盘焦点环在更外面一圈；注释框选中是 `primary` 描边加 `primary` 光晕；框选矩形、注释框成员描边用 `selection` / `primary`；相关连线虚线流动。文字选区是 `selection` + `foreground`（对比度守住）。日志按时刻定位到的那一行同样用 `selected-row`，没有正好对应的行时插入的「这一刻」是一行文字加一条中性细线（`border-strong`）。从控制台点读数进入概览时，属于被定位的节点的关注项同样高亮（读数用 `selected-row`，图表卡片的描边换成 `selection`），都带 `aria-current="location"`。
- **六个状态 token**（`ok` / `warn` / `danger` / `running` / `queued` / `skipped`）：`warn`（琥珀）只有三个意思：等待中（停止子流程节点等被停止的子流程结束）、警告、安装中；`danger` 是失败；`ok` 是成功；`queued` 是排队中（在等 Agent 的槽位）与等待，中性灰；`skipped` 是已跳过、已取消、已停止（斜杠环）。关注项的异常（「需要注意」，两种原因里也包括来源节点失败）和来源节点的 WARN / ERROR、重试算警告，用琥珀三角加原因；来源节点本身的状态形状不变，失败仍是红色菱形。
- 状态文字与图标只用 `STATUS[kind].tone` / `STATUS[kind].text`（`components/status.tsx`）；`text-ok` / `text-warn` / `text-danger` / `text-running` / `text-queued` / `text-skipped` 只在状态表里用，别处取 `STATUS`（`design-rules.test.ts` 与 `design-rules-rules.test.ts` 检查，存量登记在 `STATUS_TEXT_DEBT`，只减不增）。
- **没有信号就不着色**：数值为 0 的计数、全零的趋势线用中性色。必填的星号（`*`）用中性 `ink-subtle`，红色只给错误。保存状态里只有需要处理的才带点， 「已保存」是纯文字。
- **已停止**归 `skipped`（中性灰斜杠环，画布卡片灰色描边），与已取消、已跳过区分；停止是场景的正常流程，不用警示色。
- **注释框的颜色是唯一不表示状态的彩色**（ADR 0025）：场景作者选的分类色，只画成注释框的底板、描边、标题胶囊和备注卡片，不用在节点卡片、连线和状态标记上。色板是灰（默认）、蓝、绿、黄、橙、粉，没有青、红、紫；六种颜色亮度相同、色度比状态色低，`design-rules.test.ts` 检查文字对比度和三层明暗。
- **日志 INFO 不上色**（正文色），只有 WARN / ERROR 着色，DEBUG 用辅助文字色。
- **按钮的按压与禁用**：`primary` / `secondary` 带 1px 顶边内高光（`edge-top`），按下换成内阴影（`edge-pressed`）并下沉 1px（`active:not-disabled:translate-y-px`）；`danger` 是描边变体（不用实心红）；禁用用 `disabled-bg` / `disabled-fg`，不用整块 `opacity-*`（存量登记在 `DISABLED_OPACITY_DEBT`）。

## 3. 字体、字号、圆角、尺寸

### 3.1 字体

- 字体随前端打包（`@fontsource`，`src/styles/fonts.css`，`vite.config.ts` 的 `fontsWoff2Only` 只留 woff2 子集）：**Geist**（400/500/600）拉丁界面文字、**Geist Mono**（400/500/600）数值、ID、版本号、命令（`font-mono`）、**Noto Sans SC**（400/500/700；600 落到 700 Bold）中文。不依赖外网；截图用的 Playwright 镜像不需要另装字体（`shell.spec.ts` 检查字体加载）。字体栈写在 `tokens.css` 的 `--font-sans` / `--font-mono`（`typography.test.ts` 逐字核对）。
- 等宽字关掉编程连字（`--font-mono--font-feature-settings` 与 base 层的 `code, kbd, pre, samp`）：文档里的 `>=`、`!=`、`->` 和日志照原样显示，看到的就是复制出来的。
- 中文的层级不靠 500（Noto Sans SC 的 600 落到 700）：要比旁边醒目，用颜色台阶或 600。
- 数字一律等宽：`body` 设了 `tabular-nums`。中文标题、正文不加负字距；`-0.04em`（`--tracking-title`，`lib/typography.ts` 的 `titleTracking`）只给纯拉丁 / 数字的 `title`。标题 `text-wrap: balance`（base 层的 `:where(h1…h6)`）。

### 3.2 字号（10 级）

`app.css` 的 `@theme inline` 的 `--text-*`，最小 12px，行高全部落在 4px 网格：

| 类 | 字号 / 行高 | 字重 | 字体 | 用途 |
|---|---|---|---|---|
| `text-caption` | 12 / 16 | 400 | Geist / Noto Sans SC | 徽标、图注、时间戳辅助、胶囊文字、kbd |
| `text-meta` | 13 / 20 | 400 | Geist / Noto Sans SC | 侧栏次级、表头、字段名、说明 |
| `text-mono` | 13 / 20 | 400 | Geist Mono（中文回落 Noto Sans SC） | 日志、代码块、运行号 |
| `text-mono-sm` | 12 / 16 | 400 | Geist Mono（中文回落 Noto Sans SC） | 节点次行、版本号、键名、时间 |
| `text-body` | 14 / 20 | 400 | Geist / Noto Sans SC | 正文（body 默认）、表格、输入框、按钮 |
| `text-body-strong` | 14 / 20 | 500 | Geist Medium / Noto Sans SC Medium | 按钮文字、选中行、节点名、检查卡标题 |
| `text-lead` | 16 / 24 | 500 | Geist Medium / Noto Sans SC Medium | 检查器节点名、卡片标题、区块标题 |
| `text-section` | 20 / 28 | 600 | Geist SemiBold / Noto Sans SC Bold | 面板标题、运行名 |
| `text-title` | 24 / 32 | 600 | Geist SemiBold / Noto Sans SC Bold | 页面标题；字距 -0.04em 只给纯拉丁 / 数字 |
| `text-hero` | 32 / 40 | 600 | Geist SemiBold / Noto Sans SC Bold | KPI 主数字（tabular-nums） |

带字重的级别（`body-strong` / `lead` / `section` / `title` / `hero`）由工具类一并给出字重，不再叠 `font-medium` / `font-semibold`。字号 token 用 rem（默认根字号 16px 下就是上表的像素值）：用户调大浏览器默认字号时文字与间距一起放大。不在 `html` 上设字号。不得出现小于 12px 的字号（`typography.test.ts` 检查）。

### 3.3 同心圆角阶梯与连续曲率

- **数学闭合**：嵌套圆角 `r_inner = max(4px, R_outer − padding)`。外层 `R` 属于 `16 / 20 / 24` 阶梯、内边距取 4px 倍数时，内层必落在 `4 / 8 / 16 / 20` 里；同层同圆角；胶囊 / 圆形 / 头像 / 开关 / 状态点保持 `9999px`（`rounded-full`）。
- **典型链**（`e2e/radius-concentric.spec.ts` 逐条用运行时 `getComputedStyle` 算 `max(4, R_outer − padding)` 校验）：
  - 壳层主画板 `rounded-lg`（16，内边距 0）→ 侧栏行 `rounded-sm`（4 = 16 − 12）；
  - 面板 `rounded-lg`（16，内边距 8）→ 内层卡片 `rounded-md`（8 = 16 − 8）；
  - 弹窗 `rounded-xl`（20）→ 内部输入 / 按钮 `rounded-md`（8）；
  - 菜单 `rounded-lg`（16）→ 菜单行 / 分组块；
  - 命令面板 `rounded-2xl`（24）→ 结果行；
  - 节点卡片 `rounded-lg`（16，内边距 12）→ kind chip `rounded-sm`（4 = 16 − 12，`components/canvas/geometry.ts` 的 `NODE_RADIUS`）；
  - 检查器 `rounded-xl`（20，内边距 16）→ 内部字段 / 按钮 `rounded-md`（8）；
  - 表格容器 `rounded-lg`（16）→ 行内控件 `rounded-sm`（4）。
- **源码约束**（`design-rules.test.ts` 检查）：组件里圆角只用 `rounded-sm / md / lg / xl / 2xl / full`，任意值只允许 `rounded-[inherit]` 与 `rounded-[var(--radius-*)]`，行内 `borderRadius` 只允许 `var(--radius-*)` 常量与 `NODE_RADIUS`，存量 0 处。
- **连续曲率渐进增强**（`app.css` base 层）：`@supports (corner-shape: superellipse(1.25))` 下 `:where(.rounded-md, .rounded-lg, .rounded-xl, .rounded-2xl)` 用 `corner-shape: superellipse(1.25)`，胶囊保持 `round`；不支持的浏览器整块跳过，不影响几何。

### 3.4 间距、控件高度、图标、阴影与壳层

- **4px 间距刻度**：`0, 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64 …`（Tailwind 的 `1/2/3/4/5/6/7/8/10/12/14/16`）。**2px 半步（`0.5`）只允许用于定位微调**（`inset-*`、`top`、`left`、`right`、`bottom`、`start`、`end`、`translate-x/y`），严禁出现在 `gap` / `padding` / `margin` / `space` / 尺寸类上；任意值 `[…px]` 只允许 4 的倍数（图形细节 `min-w-[1.5px]` 例外）。存量登记在 `design-rules-spacing.test.ts` 的 `SPACING_DEBT`（只减不增；`components/ui` 与 `components/app-shell` 必须为 0）。
- **控件高度只留 4px 倍数**：`24`（kbd、badge、胶囊、chip）、`28`（图标按钮 `icon-sm`）、`32`（`sm` 按钮、分段、分页、紧凑行）、`36`（标准按钮、输入、下拉、侧栏行、表头、菜单行）、`40`（`lg` 按钮、页签）、`48`（舒适表行、折叠卡头）、`56`（顶栏）。`22/26/30/38/42/46` 清零；`h-*` 整数 ≤ 20 只算图形细节，不计入。存量登记在 `CONTROL_HEIGHT_DEBT`（3 个文件、4 行）。
- **图标**：Kubai 线稿，一律从 `@/components/ui/icon` 导入具名导出（如 `SearchIcon`），`kubai-icons-react` 只在 `components/ui/icon.tsx` 里出现（Biome 与 `design-rules-rules.test.ts` 都拦）。
  - 尺寸 4 档：`16`（默认，`size-4`）、`20`（`size-5`）、`24`（`size-6`）、`12`（`size-3`，只给状态胶囊和 kbd）；画布里的图标按 em（`size-[1em]`）随语义缩放，布局用 `size-full` / `size-auto` 不算尺寸档。同一个图标元素不叠两档（如 `size-4` 与 `[&_svg]:size-3` 不能同时挂在同一元素上）。
  - 线宽固定为屏幕上的 2px（`--sw-icon`）：`app.css` 给 `svg.kubai-line path` 加了 `non-scaling-stroke`，不随尺寸变。
  - 图标默认是装饰，对读屏隐藏；要读出来写 `label`。
  - 动效默认关（`trigger="none"`），交互控件里的图标需要时才写 `trigger="auto"`；`LOOPING_ICON_NAMES` 里的循环图标不许开。全站暂停动效或系统「减少动效」时，图标一律静止。
- **阴影**见 2.3：只允许 `shadow-card` / `menu` / `modal` / `sel` / `run` 与 `shadow-none`，存量登记在 `SHADOW_ARBITRARY_DEBT`（只减不增）。
- **壳层与页面几何**（1920×1080 基准，兜底 1280×800）：
  - 壳层（`components/app-shell/AppShell.tsx`，方向 A · Inset Recessed Workspace）：`background` 沉底；左侧 240 宽侧栏（`--shell-sidebar`，无边框无投影），窗口窄于 1320px（`max-width: 1319px`）自动收成 64 宽图标轨（`--shell-rail`）；8px 外留白（`--shell-inset`）里是一张 `bg-card` 主画板 `rounded-lg` + 1px `border`；顶部 56 高单行融合顶栏（`--shell-topbar`，面包屑 + 页级状态 + 页头主操作）；画布变体（编排画布、运行监控）的顶栏中段是画布控件插槽，内容区是不滚动的画布凹槽（`data-canvas-well`，`bg-surface-inset`）。
  - 页面满宽：`page.tsx` 的 `Page` 不再限 `max-w-[1360px]`，列表 / 表格 / 工作台 / 画布 / 监控铺满主画板的宽度；只有开发文档限可读行宽：三栏 Wiki（`docs-model.ts` 的 `DOCS_TOC_WIDTH = 240`、`DOCS_ARTICLE_WIDTH = 920`、`DOCS_OUTLINE_WIDTH = 220`、间距 16；2xl 宽屏才显示右侧 220 宽的本页目录，正文列在目录右侧与本页目录左侧之间居中），段落与列表项最宽 42em（14px 下 588px）、行高 22px（`Markdown.tsx` 的 `PROSE`）。「内容满宽」= 去掉旧的 `max-w-[1360px]` 容器。
  - 右侧面板（检查器、运行抽屉）：宽度拖动调整并存 `localStorage`（`sfly.panel.width`），上限为视口宽度的 50%（`MAX_VIEWPORT_RATIO = 0.5`）并给画布左侧留 `reserve`；检查器默认 400（`INSPECTOR_SIZE.width`，`--inspector-w`）、下限 360（`INSPECTOR_MIN_WIDTH`）、距凹槽边 12（`INSPECTOR_MARGIN`）、高度跟随凹槽（`components/canvas/geometry.ts`）；运行抽屉默认与上限见 `lib/panel-width.ts`。`components/canvas/chrome-geometry.test.ts` 钉住这些数值与钳制结果。
  - 浮层宽度：运行抽屉 480（`--drawer-w`）、详情面板 520（`--detail-w`）、弹窗 560（`--dialog-w`）、命令面板 640（`--command-w`）。
  - 层级（`--z-*`）：画布内凹 0、吸顶 10、画布浮动 20、抽屉 40、浮层 50、Toast 60、提示 70。

## 3.5 自动守卫

| 守卫 | 文件 | 守的是什么 |
|---|---|---|
| 主题与对比度 | `src/styles/design-rules-themes.test.ts` | token 齐全、删掉的文件不再回来、WCAG 文字 / 非文字对比度硬门槛、状态色 CVD ΔE、降级规则、焦点环、禁用不透明度存量、阴影白名单、硬编码色值 |
| 组件层规则 | `src/styles/design-rules.test.ts` | 不用 `"use client"`、旧 Iris token 名、默认阴影档、旧圆角、画布字号、弹窗 / 浮层原语、`break-all`、query key、轮询常量、滚动条对比度、圆角 5 档与连续曲率、状态文字存量、批注框明暗 |
| 组件与动效规则 | `src/styles/design-rules-rules.test.ts` | 图表线色对比度与 CVD、主 / 次 / 危险按钮、选中文字、禁用态、动效时长只取 token 值、缓动、图标尺寸与入口 |
| 间距与控件 | `src/styles/design-rules-spacing.test.ts` | S1 4px 间距（半步只给定位微调）、S2 控件高度、C1 裸 `<button>/<input>/<select>/<textarea>`（`ui` 与 `app-shell` 为 0）、C2 手写分隔线、C3 `CodeBlock` 唯一实现 |
| 字号与字体 | `src/styles/typography.test.ts` | 字体栈、10 级字号与行高、不用旧字号名、不小于 12px、字距只给 title |
| 同心圆角运行时 | `e2e/radius-concentric.spec.ts` | 真实页面上的 `getComputedStyle`：内层圆角 = `max(4, R_outer − padding)` |

## 4. CSS layer

`app.css` 声明 `@layer theme, base, vendor, components, utilities;`，所有样式都在这些层里，后面的层优先，与选择器权重无关：

- `theme`：Tailwind 主题变量、`tokens.css`、`shadcn-variants.css`；`base`：preflight、字体、元素基础样式（`body`、选区、滚动条、等宽字、连续曲率 `@supports`）；
- `vendor`：第三方样式（xyflow；sonner 运行时注入的样式由 `vite.config.ts` 的插件包进这一层）；
- `components`：全局焦点环（第三方样式会写 `outline: none`，焦点环要压过 vendor 层）、降级规则（`degrade.css`）、强制颜色模式的降级（见 6.2），以及确实需要的组件级 CSS（尽量不用）；`utilities`：Tailwind 工具类——组件样式都在这里，所以低层的全局规则覆盖不了组件。

端到端测试会检查页面上没有未分层的样式规则（`e2e/shell.spec.ts`）。例外：CodeMirror（`ReferenceEditor`）在运行时注入自己的样式表，不在任何层里；它只作用于编辑器内部的 `.cm-*` 元素，编辑器内部的样式写在组件的 `EditorView.theme` 里（只引用 token），外框照常用 Tailwind 类。不写按页面的全局样式文件（MVP 时期的 `.sf-*` 样式与 `legacy` 层已在 #44 删除）。

## 5. 组件清单

组件分两层：`components/ui/*` 是基础组件（shadcn/ui 拉取后按本规范改写，Base UI 原语），`components/*` 是应用组件。每块的视觉规格（尺寸、状态、间距）以本文 §2、§3 与组件源码为准；这里只列位置与职责。

### 基础组件 `components/ui`

| 组件 | 位置 | 职责 |
|---|---|---|
| 按钮与链接 | `button.tsx`、`row-button.tsx` | `Button`：`variant` 为 `primary`（`primary` 底 + `primary-foreground` 字 + `edge-top`）/ `default`（`secondary` 底 + `border-strong` 边）/ `ghost` / `danger`（描边，不用实心红）/ `link`；`size` `sm` 32 / `default` 36 / `lg` 40 / `icon` / `icon-sm` 28（图标按钮必须有 `aria-label`）；按下 `edge-pressed` + 下沉 1px；禁用用 `disabled-bg` / `disabled-fg`，不用整块不透明度。`RowButton` 是整行可点列表行的极薄封装（`compact` 32 / `default` 36 / `comfortable` 48，选中走 `selected-row`），收口业务里的裸 `<button>`（C1） |
| 表单控件 | `input.tsx`、`textarea.tsx`、`native-select.tsx`、`checkbox.tsx`、`switch.tsx`、`form-field.tsx`、`segmented.tsx`、`tabs.tsx` | 输入框 `secondary` 底、`border-input` 描边、高 36（`h-9`）、`rounded-md`，悬停 `bg-muted`，聚焦 `border-ring` + `focus-glow`（3px `focus-halo`）并 `focus:outline-hidden` 给强制颜色模式留轮廓；`FormField` / `FormAlert` 见 6.4；`Tabs` 高 40、激活 `text-foreground` + 2px `primary` 下划线；`Segmented` 高 32、激活块高 24 `rounded-sm`；开关 36 × 20；复选框 `size-4` |
| 浮层 | `dialog.tsx`、`sheet.tsx`、`popover.tsx`、`dropdown-menu.tsx`、`context-menu.tsx`、`tooltip.tsx`、`command.tsx`、`overlay.ts`、`menu-item.tsx`、`hover-card.tsx` | 实体表面（`bg-popover` + 1px `border` + 同心圆角 + `shadow-menu` / `shadow-modal`，不做模糊）；`POPUP_MOTION` 从触发器原点缩放展开（进出 160 / 120ms）；`Dialog`（`rounded-xl` 20、宽 `--dialog-w` 560）分 `DialogHeader` / `DialogBody` / `DialogFooter`，点遮罩关闭由 `pointerDismiss` 决定（默认 `"pristine"`，命令面板 `"always"`，`"never"` 只能按钮或 Esc）；`HoverCard` 基于 `@base-ui/react/preview-card`；菜单项、提示、命令面板见 6.6 |
| 数据展示 | `table.tsx`、`badge.tsx`、`kbd.tsx`、`skeleton.tsx`、`small-parts.tsx`、`separator.tsx`、`scroll-area.tsx`、`collapsible-card.tsx`、`code-block.tsx`、`pagination.tsx`、`truncate.tsx` | 表头吸顶、行高 48（`h-12`）、行悬停与选中；`Separator` 基于 `@base-ui/react/separator`（全仓不再手写水平细线或原生 `<hr>`，C2）；`ScrollArea` 基于 `@base-ui/react/scroll-area`（细拇指 `rounded-full`，原生滚动条 `scrollbar-gutter: stable`）；`CodeBlock` 全仓唯一实现（`bg-surface-inset`、`rounded-md`、`px-3 py-2`、行高 20）；`Kbd` 高 24 `rounded-sm`；`Badge` 高 24 `rounded-sm`；`CollapsibleCard` 头 48 高 `rounded-lg`；`Truncate` 单行截断（别人写的文字传 `untrusted`，见 6.8）；手写 `<table>` 由 lint 拦下（`biome-plugins/no-raw-table.grit`，只有 `components/ui` 例外） |
| 画布外壳 | `base-node.tsx`、`base-handle.tsx` | 节点卡片与端口圆点（React Flow UI 拉取后改写）；`BaseHandle` 的 `data-state` 与 `variant="dispatch"` 见 2.4、6.1 |
| 测试 | `iris-components.test.ts` | 基础组件的约定（尺寸、禁用态、token 用法） |

### 应用组件 `components/`

| 位置 | 职责 |
|---|---|
| `app-shell/AppShell`、`app-shell/overlays`、`app-shell/CommandPalette` | 外壳（侧栏 `navigation.ts`、56 高单行融合顶栏的面包屑 / 搜索入口 / 账号菜单；方向 A 壳层几何见 3.4）；全局浮层与项目浮层；命令面板（宽 `--command-w` 640、`rounded-2xl`，「当前页面」「跳转」「场景」「运行」「运行场景」「命令」六组） |
| `page.tsx`（`Page`、`PageHeader`、`Panel`、`SectionHeading`、`Keys`）、`doc-page-link.tsx` | 页面版式与开发文档链接（行内链接用 `lib/inline-link.ts` 的 `INLINE_LINK`） |
| `status.tsx`（`STATUS`、`StatusPill`、`StatusDot`、`runStatusView`、`nodeStatusView`、`alignPulses`） | 状态语法，唯一的状态颜色 / 形状 / 动效表，见 6.1；`lib/node-status.ts` 的 `NODE_STATUS` 是节点状态表 |
| `feedback/states`、`feedback/notify`、`feedback/banner`、`feedback/clipboard` | 空 / 加载 / 错误（`EmptyState`、`TableSkeleton`、`RackSkeleton`、`ErrorState`、`QueryView`）；`notify`；`Banner`；`writeClipboard`；见 6.3 |
| `untrusted-text.tsx` | `UntrustedText`、`untrustedPlain`，见 6.8 |
| `chain-progress.tsx`、`run-lines.tsx`、`elapsed.tsx`、`sparkline.tsx`、`note-icon.tsx`、`node-name.tsx`、`via-tag.tsx`、`slot-cell.tsx`、`active-node.ts`、`data-table.tsx`、`list-navigation.tsx` | 各链进度、线路、已持续多久、迷你趋势、备注图标、节点名、触发人、槽位格、进行中节点、数据表格、列表行导航 |
| `canvas/*`、`editor/*` | 画布节点卡片 `NodeCard`、连线 `FlowEdge`、工具条 `CanvasDock`、注释框与颜色选择器、大纲 `OutlinePanel`、小地图、检查器（`ReferenceEditor`、`ReferencePicker`、`ZoomEditor`、`InspectorActions`） |
| `monitor/*` | 运行监控：`ViewTabs`、`FailureArea`、`QueueWaitNote`、`ActionTracks`、`StatusLegend`、`Overview`、`Timeline`、`ChartWorkspace`、`Attention` 等；竖直分配见 6.7 |
| `focus/*` | 关注项读数 `FocusReadout` / `FocusReadoutStrip`、`FocusTally`、`FocusSettingsLink`、`FocusChart`、`FocusPlot`、`AnomalyNote`、`useRunFocus` |
| `dashboard/*` | 控制台实况墙：`GettingStarted`、`RunningRuns`、`RunBlock`、`CompactRunRow`、`EndedPanel`、`AgentsPanel`、`ScenariosPanel`、`wall-rules`、`DashboardPanel` |
| `agents/*` | Agent 管理：`AgentRack`、`TaskSlot`、`PreparingBadge`、`agent-status`、`AgentAdminActions`、`credentials/CredentialsDialog` 等 |
| `actions/*`、`shortcuts.tsx`、`focus-recovery.ts`、`ResizeHandle`、`PanelWidthHandle`、`projects/*` | 动作表 / 工具条、快捷键面板、焦点恢复、拖动条、项目相关组件 |

## 6. 各状态的样式

### 6.1 状态语法（`components/status.tsx` 的 `STATUS`）

状态的颜色、形状、动效都在 `STATUS: Record<StatusKind, StatusLook>` 一张表里：`tone`（状态形状、描边、色块的颜色）、`text`（状态文字的颜色）、`mark`（8px 的状态形状）、`area`（有面积的色块：`tall` 满高还是矮一档、HTML 的 `box` 类、SVG 的 `svg` 类）、`pulse`（能否脉冲）、`canvas`（画布上的样子：站点灯的 `lamp` 是要盯的 `watch`、走完了的 `passed` 还是还没轮到的 `ahead`，要盯的状态另有灯圈和进度线用的 `line`、卡片描边和进入它的连线用的 `stroke`；`watch` 和 `area.tall` 是同一组，`design-rules.test.ts` 检查）。`StatusDot`、`StatusPill`、`ChainBar`、`RunLines`、`ScenarioThumbnail`、`SlotCell`、画布的 `NodeCard` 和 `FlowEdge` 只读这张表；其他要画状态的地方（时间线区段、小地图、趋势柱）也从这里取，不另写颜色。

**六个状态 token，七个标签词表**：成功 → `ok`；失败 → `danger`；运行中 → `running`；排队中 → `queued`；已跳过 → `skipped`；已取消 → `skipped`；重试 / 告警 → `warn`。`primary` / `accent` 都不是状态色。

| kind | 用于 | 状态形状（8px） | 文字 | 面积色块 |
|---|---|---|---|---|
| `ok` | 成功、在线 | 绿色实心圆点 | `ok` | 矮；`ok-bg` |
| `running` | 执行中、准备中、发送中 | 青色圆点加外圈（呼吸） | `running` | **满高**；`running-bg` 底 + `running` 描边 |
| `danger` | 失败 | 红色实心菱形 | `danger` | **满高**；`danger-bg` |
| `warn` | 等待中（停止子流程节点等被停止的子流程结束）、警告（含关注项的异常）、安装中 | 琥珀实心三角 | `warn` | **满高**；`warn-bg` 底 + `warn` 描边 |
| `queued` | 排队中（在等 Agent 的槽位）、等待 | 灰色时钟环（半实心圈） | `text-muted-foreground` | 矮；`queued-bg` 加灰色斜纹（SVG 里是空槽加灰色描边） |
| `skipped` | 已跳过、已取消、已停止 | 灰色斜杠环 | `text-muted-foreground` | 矮；空心，`border-strong` 描边 |

规则：

- **形状**：每种状态一个形状，用 currentColor 画在 8 × 8 的 SVG 里。红绿色觉缺陷时靠形状分辨；强制颜色模式下颜色换成系统文字色，形状照样在；「减少动效」时执行中没有脉冲，靠外圈与成功区分。
- **面积色块**：需要处理或正在发生的状态（执行中、失败、等待）满高，其余矮一档。红色盲看来失败的红和成功的绿几乎同色，靠高度分开；状态色对各自的 `-bg` 和表面达到 4.5:1、形状与色块 3:1 的对比度，`design-rules-themes.test.ts` 与 `design-rules-rules.test.ts` 检查；`queued` 与 `skipped` 的文字用 `text-muted-foreground`。
- **面积色只用 `-bg` 一档**（加状态色描边 / 斜纹）：同一个状态在进度条、缩略图、时间线、趋势柱、小地图里深浅一样，不写 `/50` 这类透明度。
- **脉冲**：状态点默认静止。一屏内每个执行中的对象只在一处脉冲，取它的前沿：运行监控的详情视图是时间线上执行中区段的段尾脉冲头（每个执行中节点一个），外加顶栏的运行状态标签作为页面级的一处，概览视图没有时间线，执行中的节点（链路下面一行、读数、图表卡片）都不脉冲，只有顶栏的运行状态标签；列表页是每个执行中运行的状态标签；控制台是每个运行块（或紧凑行）的状态标签，线路的站、进行中的节点、Agent 列与场景列的状态点都不脉冲；时间线行标签、链路标签、切换运行按钮、图表分组头、「实时跟随」都不脉冲（「实时跟随」是视图状态，不是执行状态）。调用方用 `<StatusDot pulse>` / `<StatusPill pulse>` 打开（只对执行中生效）；不是状态点的元素（时间线段尾的脉冲头）加工具类 `pulse-ring`，它在元素自己的 `::after` 上画一圈当前色的光环，所以脉冲头要是真实元素，不能是伪元素。脉冲只动 `scale` 与 `opacity`，周期 `--dur-breathe`（2000ms），入口调用的 `alignPulses` 让新出现的脉冲对齐到同一相位。
- 状态文字的颜色在所有表面上 ≥ 4.5:1，状态形状与色块的颜色 ≥ 3:1（`design-rules.test.ts` 检查）。

**时间线区段**（`monitor/Timeline`）按同一套规则画，段的种类对应状态：完成 → `ok`、执行中 → `running`、失败的尝试 → `danger`、停止子流程节点的等待 → `warn`、排队等待 Agent → `queued`、已取消与已停止 → `skipped`，用 `STATUS[kind].area.box` 与 `tall`：

- 节点行里的区段 12px 高；矮段在其中垂直居中 6px（用 `clip-path: inset()` 或内层元素只改可见高度，点击与悬停的热区保持满高）。
- 完成是矮的 `ok-bg`；失败的尝试是满高 `danger-bg`；两者相邻时在任何色觉下都靠高度分开。
- 执行中满高，段尾加一个真实元素的脉冲头（实心 `running`，`pulse-ring`），是监控页唯一按节点脉冲的地方。
- 已取消与已停止是矮的空心虚线框或斜杠环（不再是斜纹）；排队是矮的灰色斜纹；等待是满高的琥珀底加描边，三者形状互不相同。
- 图例按同样的形状画。时间线上画区段和动作的区域与图例色块加 `data-viz`（见 6.2）。

**动作轨道**（`monitor/ActionTracks`，排版在 `monitor/action-tracks.ts`）：有动作的节点下面一行「动作」（最外层），节点有嵌套的动作时再一行「└ 子动作」（只有一层动作的节点不留空的子动作轨道，#809），行高和节点行一样，标签 12px 三级文字，随链收起。轨道是一张图：`role="img"`，可访问名称概括画了什么（正在做的、从几点起只计数、几个失败的、少见的子动作、几个标记、有没有只读到个数的时段），以「逐个查看见下方动作表」结尾；悬停提示写名称、开始、耗时和结果。

- 够长、一条条画出来的动作：进行中的按 `STATUS.running.area`（`running-bg` 底加 `running` 描边，和执行中的区段一样，不脉冲：段尾的脉冲头仍是每个执行中节点唯一的一处），失败的按 `STATUS.danger.area`，已结束的中性 `border-strong`。动作条都是 14px 高（描边里面放得下 12px 的名称），不按状态分高低：状态色块靠高低分开的是失败的红和成功的绿，这里已结束的是暗灰不是绿，失败的红比它亮得多，各种色觉下都分得开；够宽时在条里写名称（12px）。
- 分不开的画成密度带：中性 `border-strong` 分三档不透明度，越密越实，不用状态色。只有个数、没有明细的时段（时间线只读最新的一页，放大后按窗口读；更早的只知道个数）也按个数平均画进带里，但画成点状（`border-strong` 的 0.9px 点，4px 一格）加虚线边，和实心的三档、45° 的只计数都分得开；悬停写明「实际分布不知道」，不说成一直在做（#379）。读到的和平均出来的混在同一段（失败、少见名称的那几页可以读到更早的）时照样按三档实心，再叠一层底色挖出来的点（`bg` 的 0.9px 点，4px 一格）、不带虚线边：看着和完整读到的实心不一样；悬停写明「有一部分只读到了个数……实际分布不知道」，读屏名称在当前范围画出了这种段时多说一句（#1295）。
- 只计数的段是浅斜纹（和「动作」页签里只计数的那一行是同一个意思）：`border-strong` 的 1px 45° 细线加 `border` 描边，和排队段 135° 的灰色斜纹方向相反，也不在同一种行上（排队段在节点行里）；`FocusChart` 里没有新数据的斜线只在图表的绘图区里。
- 密度带上要认出来的：失败的动作是比带高的红色竖线（取 `STATUS.danger.tone`），少见的子动作是白色竖线（`fg-1`），标记是小旗（`FlagIcon`，`fg-1`，和「动作」页签里标记的小旗一样）。白色竖线和小旗用的是文字色 `fg-1`，只表示「少见」和「标记」，不是选中（节点行左侧的白色短条）也不是主操作。
- 图例：有动作的节点时在区段的图例后面加「动作」「只计数」「失败的动作」「少见的动作」「标记」，有的时段只读到个数、没有明细时再加「实际分布不知道」；窗口窄于 2xl（1536px）时一行放不下两套，只留动作轨道的这几项。
- 范围里的节点（选中的）是 `selected-row`。打开页面、换范围时时间线滚到它，版面变高以后再对准一次，用户自己滚动时间线以后不再跟着跳。

**节点的用时只有一个口径**（`monitor/timeline-model.ts` 的 `timingOf`，文字在 `monitor/node-timing.ts`）：「总耗时」是节点各次尝试从排队到结束的合计，含排队等待 Agent 和停止子流程节点的等待，**不含两次尝试之间的间隔**；还没结束的尝试算到「现在」。和控制面「节点耗时 Top 10」（平台指标的 `duration_ms`，按尝试的 `end − queued_at` 合计）是同一个数。时间线的节点行、运行监控详情选中节点的摘要（「总耗时」，拆分写在悬停提示里：只有一次尝试时「排队 2.0s · 执行 4.0s」，有重试时「共 2 次尝试 · 排队合计 0.5s · 最近一次执行 5.0s」，没有排队的单次尝试不写；摘要不多占一行，不把下面的图表推下去）和「节点耗时 Top 10」都取它，不再各算各的（原来时间线行是第一段到最后一段的跨度，摘要是最近一次尝试的执行时长，同一个节点两处差几秒）。**底部「尝试」页签的卡片写的是那一次尝试自己的执行时长**，是另一个东西，卡片上不写「总耗时」。时间线行的数加悬停提示和读屏描述（`timingTitle`：「总耗时 6.0s（排队 2.0s · 执行 4.0s）：各次尝试从排队到结束的合计，含排队和等待，不含尝试之间的间隔」）。

**时间轴的跨度**（`monitor/timeline-model.ts`）：运行中的轴不随「现在」每秒伸缩。跨度只取一级一级的固定值（10 秒起，到一天，相邻两级相差 25% 到 50%），取已用时长加 20% 余量后向上的那一级；「现在」线越过轴的 1 / 1.2 才扩到下一级，两次扩轴之间区段与刻度纹丝不动，只有「现在」线向右推进，扩轴时一次到位。已结束的运行按实际时长定轴，末端留 8% 的空白，短运行也铺满轨道。

### 6.2 降级、强制颜色与高对比度

降级规则都在 `src/styles/degrade.css`（`design-rules-themes.test.ts` 检查它们存在），只有无障碍降级，没有毛玻璃或低装饰开关：

- **减少动效**（`@media (prefers-reduced-motion: reduce)`）：所有 `animation` / `transition` 压到 0.01ms；执行中的脉冲（`.pulse-ring::after`）停掉并隐藏，连线流动（`.edge-anim`）停掉；浮层进出场不做位移与缩放（`[data-starting-style]` / `[data-ending-style]` 的 `translate` / `scale` 归零）。状态信息不能只靠动画表达。详见 §11。
- **更高对比度**（`@media (prefers-contrast: more)`）：`border` 换 `border-strong`、`input` 换 `ink-subtle`、`muted-foreground` 换 `ink-subtle`、`ink-subtle` 换 `foreground`、`dot-grid` 换 `border-strong`、`--sw-focus` 加粗到 3px，滚动条滑块提亮，批注框的线提亮一档。组件不用改。
- **强制颜色模式**（Windows 高对比度）：浏览器换掉作者的颜色、去掉 `box-shadow` 与渐变。状态形状是 currentColor 画的 SVG，不用处理。`app.css` 的 components 层集中补其余的：`aria-current="page"`、`aria-current="location"`（被定位的关注项）、`aria-pressed="true"`、`aria-selected="true"`、`data-state="selected"`、`selected-row` 换成 2px `Highlight` 内描边（画布节点卡片是例外：选中靠外圈的 box-shadow，强制颜色下换成隔开 3px 的 3px `Highlight` 外轮廓，见 2.4）；数据图形（链路进度、线路、缩略图、时间线的区段与动作轨道、图例）加 `data-viz`，保留作者颜色并垫一块 `background` 底（`forced-color-adjust: none` 只给这些颜色本身就是信息的地方）。开关用系统颜色画（`switch.tsx`）；输入框的焦点由 `focus:outline-hidden` 的透明轮廓在强制颜色下显示出来。新组件不要只靠底色或阴影表达状态。

### 6.3 空、加载、错误、禁用

- **空**：`EmptyState`——图标方块、14px 标题、说明（最宽 40em，居中）、下一步操作（按钮或 `CodeBlock` 命令示例），放在 `Panel` 里。
- **加载**：`TableSkeleton`（按表格列数画骨架，`role=status` 名称「加载中」）；不是表格的页面用与内容同形的骨架，Agent 管理页是 `RackSkeleton`（每台 Agent 一个面板：头部一行加一排槽位格）；首次加载才显示，后台刷新不闪；出现前先等 200ms，加载在 200ms 内完成时不闪骨架。
- **错误**：`ErrorState`——红色描边块，标题「无法加载 …」、原因、一行错误详情（`GET /api/agents → 503 code`）、「重试」与「复制错误详情」（含 details）。已有数据时后台刷新失败不替换页面。查询默认失败后再重试 2 次（间隔 1 秒），4xx 不重试（`src/router.tsx`）。
- **禁用**：用 `disabled-bg` / `disabled-fg` 两个 token（边退到 `border`），`cursor-not-allowed`；不降整块不透明度，也不换别的颜色（`design-rules-rules.test.ts` 检查源码里不用 `opacity-*` 表达禁用，存量登记在 `DISABLED_OPACITY_DEBT`，只减不增）。
- **没有内容可画就不画空框**：运行已经结束、场景没设关注项时，运行监控概览里原来的「执行中节点的主指标」一栏没有读数了（主指标是执行中节点的）：标题改成「关注项」，下面一句说明（`FOCUS.endedNoneSet`：为什么没有、设置关注项之后这里会显示最终值），「设置关注项」入口还在；不画写着「没有执行中的节点」的虚线空框。
- **通知**：见下面的「通知与横幅」。

**通知与横幅**。两者分工按信息要不要留在原处、要不要立刻注意：

| | 通知（`notify`） | 页内横幅（`Banner`） | 弹窗里的错误（`FormAlert`） |
|---|---|---|---|
| 用于 | 刚做完的操作的回执：已保存、已复制、已归档（带「撤销」） | 页面状态里需要立刻注意的事：运行失败、连接断开、数据可能过期 | 弹窗里的提交被服务端拒绝（重名、地址无效） |
| 位置 | 右下角（不盖住全屏页顶栏中间的运行状态与失败摘要） | 它影响的区域顶部，跟着页面滚动 | 弹窗里、提交按钮上方 |
| 消失 | 成功 / 信息 2.6 秒，警告 5.2 秒；失败的、带操作的（「撤销」）不自动消失，有关闭按钮 | 状态解除时由页面移除，不自己计时；`onDismiss` 只是收起 | 下次提交时清掉 |
| 读屏 | 通知区域「通知（Alt+T 跳到这里）」；Alt+T 把焦点移进去，焦点所在的通知消失（点了「撤销」、到时间）时焦点立刻回到按 Alt+T 之前的元素，不会几秒后被抢回（`Toaster` 的 `useReleaseFocusWithToast`，sonner 自己只在通知区域整个卸载时才还） | `announce` 时读一次（失败用 alert）；页面已有状态播报（运行监控的 `<output>`）时不要再开 | `role="alert"` |

- 通知里的信息在别处也要看得到：「撤销」在「已归档」里也能做，运行结果在监控页顶栏一直显示。列表里的移除是例外：就地移除的列表（可排序的列表，§7）把「撤销」放在列表上方原处，不进通知，因为键盘用户要能直接回到它。
- **secret 参数的值太多的运行**（`RunView.secrets_oversize`，#657）：这次运行里日志、动作、输入输出、错误信息整段显示为掩码，所以原因要在看得到这些内容的地方写明：运行抽屉的摘要里是运行通知下面的一句话（`role="note"`），运行监控页是顶栏下面一条 `warn` 横幅（概览和详情都有，在 `<main>` 外面，不占详情里时间线、图表工作区的高度计算；这是整个运行的状态，不能收起）；两处同一句话（`MESSAGE.secretsOversize`），用词是 secret 参数（和日志里的那行说明、用户文档一致）。
- **运行失败不发通知**：运行监控页的详情视图在时间线上方显示页内横幅「运行失败」（一行高：`Banner` 的 `inline`，标题和失败摘要排在一行，摘要放不下时截断，悬停看全文；带「查看失败节点」，可以收起，收起后失败摘要回到顶栏）；概览视图没有横幅，首屏最上面是失败区域（`#/monitor/FailureArea`，见组件清单：运行失败，或者运行还在进行但已有节点失败时都有），顶栏这时不写失败摘要（同一屏上同一件事只说一次）；顶栏的失败摘要只出现在看不到失败区域和横幅的地方：详情里没有横幅时（运行还没结束、已有节点最终失败，或者收起了横幅），点它打开失败节点的「尝试」页签；成功与取消才在页面上看着结束时发一次回执通知。
- 弹窗打开时不发通知（会被遮罩挡住、读屏也读不到），错误写在弹窗里。
- 横幅颜色之外靠图标形状区分：失败八边形、警告三角、信息圆形。

### 6.4 表单与校验

- 提交按钮只在提交进行中禁用，不用禁用来拦校验：禁用的按钮不能聚焦，键盘和读屏用户不知道为什么点不了。
- 第一次提交之前不显示错误；提交时校验，失败就在字段下写明原因（`FormField` 的 `error`），焦点放到第一个出错的字段；之后随输入更新错误。必填字段标签后加中性的 `*`，控件带 `aria-required`。
- 服务端拒绝时用 `FormAlert` 写在弹窗里、提交按钮上方，弹窗不关闭，不发通知。
- 表单弹窗输入过内容后点遮罩不关闭（`Dialog` 默认如此），Esc 与「取消」照常关闭。
- 编排画布检查器里的字段没有「提交」：输入到一半不报错，字段第一次失焦（交互过）才显示错误，之后随输入更新；错误文字与控件用 `aria-describedby` 关联，读屏能读到。保存被字段错误拦下时把焦点放到最先出错的字段。
- 运行抽屉的入口参数表单（`run-drawer/TriggerForm`）是参照实现。

### 6.5 长文本、截断与列宽

- **标题不截成一行**：面板里的标题（卡片、检查器）最多两行，`line-clamp-2`；放不下的部分在详情页或悬停里看。
- **工具条里的标题、表格与列表里的名称**：用 `Truncate` 单行截断。真的被截断时，悬停或键盘聚焦都会用提示显示全文（只有 `title` 不行：键盘和触屏拿不到）；截断的是链接、按钮本身时传 `render={<Link …/>}`，提示跟着它的聚焦出现；普通文字被截断时自己可以 Tab 到。按钮里还有图标、徽标等别的内容、或者好几段文字都可能被截断时，传 `render` 和 `label`（提示里的全文）：按钮本身是触发器，里面的 `Truncate` 只截断，不再多一个可聚焦的元素和第二个提示，按钮上不再写 `title`。全文始终在 DOM 里，读屏、页内查找、复制拿到的都是全文，不在脚本里截字符串。
- **标识符保留结尾**：包名@版本、文件名这类最有区分度的在末尾，`Truncate keepEnd={n}` 让结尾 n 个字符始终可见、省略号落在中间。
- **标识符不折行**：等宽的标识符（包名@版本、地址、运行编号）不在连字符处折成两行，宁可截断；整段的路径、堆栈要换行时用 `overflow-wrap: anywhere`（`wrap-anywhere`），不用 `break-all`（它把普通单词也从中间切开）。
- **窄的名称列里显示名称优先**：运行监控时间线的名称列只有一二百像素，`NodeName` 传 `priority="name"`：名称和「（节点 ID）」一行放得下才一起显示，放不下时「（节点 ID）」整个收起（不留半截 ID、不留空括号），名称占满整行、还放不下才截断在末尾（带 `always` 标签、右边多占一块的行在 1280 宽的窗口里就是这样）；节点类型也是整个显示或整个收起（放得下才显示，不留半个字、几像素的残片），只用名称之后剩下的宽度。实现是一行高、裁掉溢出的 `flex-wrap`：放不下的 ID 换到看不见的第二行；元素标 `data-truncate-wrap`，`Truncate` 的提示也把它算作被截断，悬停整行时给出全文。默认（`priority="id"`）相反，节点 ID 总是完整的，截断显示名称。两种写法的全文都在悬停提示和读屏名称里。
- **线路的站名各取自己的宽度**（`run-lines.tsx`）：站名那几列是 `minmax(0, auto)`，每站最宽 18rem（`max-w-72`），放不下时先均分、短站名让出的宽度给长站名；长节点 ID 的站名（常常正好是失败的那个节点）不再和短站名平分同样的宽度。真的比 18rem 还长、或者窗口窄到各站加起来放不下时才截断在末尾，悬停看全名。**站少、放得下时站的格子有上限**：容器宽度够「每一站 12rem（`LINE_CELL`）加上链名和计数」时，每一站的格子最宽 12rem（站名更长的列取站名的宽度），线路只占它要的宽度，多出来的宽度留在行尾（两三站不平分成几百像素一格，也不挤在左边）；放不下时按上面的规则平分整行。「放不放得下」由外层的 `@container` 和站格里的垫片判断（垫片宽度是个台阶：容器宽出 `--line-room` 1px 以上取满 12rem，不足为 0），不用 JS。
- **底部「尝试」卡片的名称也是显示名称优先**：卡片只有 380px 起，头部一行放着名称、尝试号、状态和 Agent · 时间 · 耗时，`NodeName priority="name"`，放不下时先收起节点 ID。
- **图表卡片头部右侧的尝试选择器**宽 168px（`w-42`），放得下「第 2 次尝试（最新）」整句；各组右侧两栏的位置固定，所以所有组都是这个宽度。
- **运行监控概览的「其他警告与错误」**：一条都没有时不画框，在链路下面写一行 `text-caption`、`text-muted-foreground` 的「没有其他警告与错误。」（`NoOtherWarnings`，#811）；节点名那一列取这些行里最长的节点名的宽度（最宽 20rem，一个 `grid` 加 `grid-cols-subgrid`，各行对齐），失败区域已经写了的那条错误（失败的那次尝试自己的 ERROR 日志）不再列一遍：正文是失败原因全文里的一段的，和执行器在堆栈之前写的一行「出错位置：<位置>」（它不在失败原因的全文里，失败区域把同一个位置写在失败原因下面；`monitor/Attention.tsx` 的 `inFailureArea`）。
- **时间线名称列**（`--label-w`）：`clamp(260px, 22cqi, 440px)`，1280 宽时 282px：带 `always` 标签、重试次数、耗时的清理行也放得下 4～5 个字的显示名称。
- **虚拟滚动的表格**（动作表）列宽固定（`table-fixed` 加 `<colgroup>`）：只渲染视口附近的行时，自动列宽会随滚动跳动。
- **列表表格的列宽**（`TableHead` / `TableCell` 的 `width`，DataTable 写在列的 `meta.width`）：编号、状态、进度、版本、触发人、时间、耗时、操作这类列用 `"fit"`（按内容收紧、不折行）；场景名、说明、错误信息这类列用 `"grow"`（吃掉剩下的宽度，里面用 `Truncate`），每张表只有一列 `"grow"`。宽屏上余量都给 `"grow"` 列，数值列聚在一起，不平摊到每一列。

### 6.6 浮层体系

浮层继续用 Base UI（Dialog、Popover、Menu、Tooltip）、cmdk、sonner，不迁移到原生 `<dialog>`、`popover`、CSS anchor positioning、`interestfor`（2026-11 设计评审的评估结论）：

- Base UI 已经做到原生 `<dialog>` 给的东西：页面其余部分对读屏不可见、焦点锁定、Esc 关闭、焦点归还（还能用 `finalFocus` 指定菜单项已经不在时的去处），菜单靠近视口边缘会翻转；`popover` 的声明式开关用不上（开关状态在 React 里）；anchor positioning 达不到碰撞翻转；`interestfor`、`closedby`、`focusgroup` 的浏览器支持还不够。改用原生要重写受控打开、`finalFocus`、退场动画，收益小于成本。
- 原生的几条行为在组件层吸收：表单弹窗输入过后不能点外面关闭（对应 `closedby="none"`，见 `Dialog` 的 `pointerDismiss`）；带操作的通知不自动消失；通知区域与命令列表用中文名称；进出场用 Base UI 的 `data-starting-style` / `data-ending-style` 加 CSS 过渡（作用同 `@starting-style`，退场等过渡结束再卸载，可以中途反向），不用关键帧。
- 浮层外观是实体表面（`bg-popover` + 1px `border` + 同心圆角 + `shadow-menu` / `shadow-modal`，不做模糊；见 `overlay.ts` 的 `MENU_SURFACE`）：菜单 / 弹出层 / Toast `rounded-lg`（16），弹窗 `rounded-xl`（20、宽 560），命令面板 `rounded-2xl`（24、宽 640），检查器 `rounded-xl`（20、宽 400）。`POPUP_MOTION` 从触发器原点展开（`origin-(--transform-origin)`，`scale .96 → 1`，160ms `ease-out-strong` 进、120ms `ease-in` 出，减少动效时不缩放）。`Dialog` 分三段（`DialogHeader`、`DialogBody`、`DialogFooter`），内容变高时只有 `DialogBody` 滚动；`Sheet` 在右侧，默认宽 `--drawer-w` 480；命令面板结果列表的无障碍名称是「结果」，下面还有内容时底边渐隐（`lib/scroll-more`）。
- 以后真的改用原生 `<dialog>` / `popover` 的组件，再按原生方案加 `overlay` 与 `transition-behavior: allow-discrete`。

### 6.7 运行监控详情的竖直分配

详情从上到下是：顶栏（52px）、失败横幅（只有失败的运行，一行高，43px）、时间线、图表工作区、底部面板。各区域按下面的规则分高度（#809），不是谁都要最大，也不留没有内容的空白：

- **底部面板按内容定高度，有上限**：内容排开要多高就多高（日志几行就几行高，动作表、尝试、输入输出、产物同理），最高是（窗口减顶栏）的 28%，限制在 190–320px（`monitor/detail-layout.ts` 的 `panelCap`，下限 `PANEL_FLOOR`：1280×800 下「动作」页签的表头和第一行要在面板里露出来），内容更多时停在上限、在里面滚动。面板最高还是容器的高度减去图表预留的高度，所以窗口很矮时它一直让到标签行（37px）。日志是空的时自动收起成标签行（原来就这样）。用户自己拖动时用拖到的高度，最高只留图表工具栏的高度（48px）：拖是明确的选择，按内容定高度只管默认的版面。内容高度由面板量（`monitor/panel-height.ts` 的 `contentHeight`：面板的高度减去主滚动区的可视高度，加上它的内容排到哪里，撑满面板的包装不算，所以和面板现在多高无关，不会来回跳，换页签时也不停在上一个页签的高度），报告给 `DetailView`。
- **图表工作区预留 300px**（`CHARTS_RESERVED_HEIGHT`）：够放下工具栏、第一个图表组的标题和节点摘要，再加一张 136px 高的图表的 120px 以上，能看清曲线。内容不够 300px 时只留内容的高度（`ChartWorkspace` 量内容的高度，报告给 `DetailView`）。窗口矮到连 300px 也放不下时，图表最后让到 48px（工具栏），滚动查看。
- **剩下的给时间线**：主体最高是详情的可用高度（窗口减顶栏、失败横幅）减去时间线的标题行（40px）、图表预留的高度和底部面板要的高度之后剩下的（`timelineBodyMax`，最少 120px、最多 420px）；面板要的高度只算到 190px：内容少时让出来的给时间线，内容多时时间线先拿，面板在剩下的里面（不低于 190px）滚动，所以日志多的运行里时间线和改之前一样高，日志少的失败的运行里时间线的行全部露出，不用在时间线里再滚；行不多时按内容的高度，行多了在里面滚动，选中和执行中的节点自动滚进可视范围。用户拖动调高时最高到 420px 或视口的 62%（取小的）。时间线和面板都按内容排完还有剩的，先给图表工作区（内容比剩下的多时）；图表工作区也按内容排完了（例如没有节点上报指标，工作区只有一行说明）还有剩的，归底部面板，不在中间留一段空白。
- **失败横幅一行高**（`Banner` 的 `inline`）：标题和失败摘要排在一行，摘要放不下时截断在末尾、悬停看全文，省出 16px 给图表。

时间线上的动作轨道和图例也只画有内容的：「子动作」轨道只在节点有嵌套的动作时出现（`action-tracks.ts` 的 `shownTracks`），图例只列这次运行里出现了的区段状态和动作轨道的种类。

实测（`e2e/monitor-narrow.spec.ts`，失败的运行、两个节点上报了指标、失败节点两行日志）：

| 视口 | 顶栏 | 横幅 | 时间线 | 图表区 | 底部面板 | 第一张图表露出 |
|---|---|---|---|---|---|---|
| 1440×900 | 52 | 43 | 282 | 434 | 89 | 136 / 136 |
| 1280×800 | 52 | 43 | 282 | 334 | 89 | 136 / 136 |

改之前，底部面板默认占满图表工作区下面的全部高度（不低于 190–320px），时间线最高占视口的 30%：两行日志的面板下面空着一大截，1280×800 里时间线只有 215px，8 行放不下要滚动。日志多、面板停在上限时和原来差不多（1280×800 的「动作」页签：面板 205px、图表区 300px、时间线 243px，`e2e/monitor-layout-polish.spec.ts`）。

### 6.8 不可信的文字（`UntrustedText`，#699）

控制台里显示「别人写的、平台不保证内容」的文字时，页面按文字渲染，终端的转义序列不起作用，但**改变文字方向的控制字符和看不见的字符照样有效**：一个名字可以倒着显示、把旁边的文字也带着乱序，或者藏着看不见的内容。写入时的校验（令牌名称、显示名、昵称的 `nameProblem`、请求头里自报的名称）管不到库里的旧值，也管不到按规定不过表的正文（日志、节点的输出、失败原因），所以显示时再处理一遍。

- **什么算**：Agent 报的名称、版本、系统、架构、地址、更新和安装的原因；节点（SDK）写的进度说明、输出、动作的名称、字段和失败原因、日志、失败原因和出错位置、产物的名称、指标和图表的名称、单位和说明；节点包的元信息（节点的标题和说明、输入输出的名称和说明；开发模式的包是 Agent 报的，没有校验过）；**接口的错误信息**（控制面拼出来的句子里常嵌着上面这些，比如 Agent 名和 Agent 报的原因；不逐条判断哪一条里有别人的文字，页面上一律经组件显示）。**不算**：控制台自己的文案（`lib/copy.ts`）；ID、数字、时间、枚举；登录的人在控制台里自己写的名字（场景名、节点显示名称、子流程名、运行预设、飞书机器人名、便签、注释框标题）：这一类该在写入时拦（和 #606 对令牌名称、显示名的做法一样），不在这一条里，另见 #714。
- **只经这几个入口显示**：JSX 里 `<UntrustedText text={…} />`（`mode="text"` 给可以多行的正文：`<pre>`、`whitespace-pre-wrap`、`whitespace-pre-line` 里的；**没有方向的参数**，见下）；单行截断的 `<Truncate untrusted>`（提示里的全文也处理）；放不了组件的纯文字出口（`title`、`aria-label`、`<option>` 的文字、提示里的全文）用 `untrustedPlain(…)`；接口的错误信息写在页面上用 `<ErrorMessage error={…} />`，弹窗里的 `FormAlert` 和通知 `notify` 里直接放的字符串**自动经过组件**（不用再包）。**只处理别人写的那几段**，控制台自己的文案原样：一句话里拼着别人写的名字时拆开写；整句是函数拼好的字符串（编辑器的检查警告里拼着输入键、Agent 名、包名）拆不开时，整句当别人写的文字。页头要显示别人写的名字时（版本历史里的场景名）传 `PageHeader` 的 `untrustedTitle`。
- **字符表和位置规则只有一份**：`@sfly/schema` 的 `text-safety.ts`（表是 `REJECTED_NAME_CHARACTER`；位置规则是 `scanCharacters`：零宽连接符、零宽不连字符、变体选择符只能紧跟在一个看得见的字符后面）。令牌名称、显示名、昵称的校验（`nameProblem`）和控制台显示时哪些字符要写出来，都是同一个函数在判断，**控制台这边不另抄一份**（`lib/untrusted-text.ts` 只负责怎么写出来）。命令行一侧（#691）用的是同一张表，写法不同：写成 `\uXXXX`；控制台写成一小块，属性里写成 `⟨U+202E⟩`。表里的字符、位置不对的例外，写成 `U+202E`（一小块，悬停和读屏有一句说明，**选中复制出去是带尖括号的 `⟨U+202E⟩`**：和原文里本来就写着的「U+202E」分得开，也和属性里的写法一致；括号只给复制用，显示不变）；波斯文、带零宽连接符的表情、表情的呈现方式这些正常的用法原样显示。`mode="text"` 里换行、制表符、换行前的回车是排版，照常显示；转义字符、单独的回车、垂直制表符仍写出来。
- **方向隔离：基准方向一律是从左到右**：别人写的文字放在 `<bdi dir="ltr">` 里；`Truncate untrusted` 的截断层自己就是 `dir="ltr"` 加 `unicode-bidi: isolate` 的隔离元素，里面不再包 `<bdi>`（`UntrustedText` 的 `isolated`），文字直接放在截断层里，和不经过组件时的 DOM 只差这两个属性。整个控制台就是从左到右的基准方向，所以任何文字的显示都和不经过组件时一样，只是它影响不到旁边的文字了：从右到左书写的文字自己成一段，写出来的那一小块自己是从左到右的。**不用 `dir="auto"`**：按第一个强方向的字母定整行的方向，进度说明以希伯来文开头、后面是中文和表情时整行会翻过来（结尾的表情跑到最前面），违反「从右到左书写的文字显示不变」。
- **普通的文字不包一层**：没有要写出来的字符（表里的字符、位置不对的例外字符）、也没有从右到左书写的字母时（`isPlainText`），它既没有要写出来的东西，也影响不了旁边文字的方向，直接渲染成文字节点，页面上的节点数和原来一样。有的才包 `<bdi dir="ltr">`。从右到左的字母按 Unicode 的块取（希伯来文、阿拉伯文、叙利亚文、塔纳文、恩科文、撒玛利亚文、曼达文、阿拉伯文的补充和表现形式、U+10800 起的古文字、U+1E800 起的阿德拉姆文等），宁可多包不可漏。
- **只在显示时处理**：判断、比较、`id`、`href`、`value`、`data-*`、复制到剪贴板的内容（「复制」按钮写进剪贴板的）都用原文（不改数据）；`Truncate` 带 `keepEnd` 时放不了组件，写出来的字符是 `⟨U+202E⟩` 这样的一小段字。
- **量大的地方**：日志（虚拟列表，最多 5000 行）、动作表、输出面板每行、每个字符串过一遍：先一次正则匹配（表里的字符和三种例外）加一次从右到左字母的匹配，都没有就是普通文字，原样返回。量过的数见 #707 的说明。
- **检查**：`lib/untrusted-sites.test.ts` 是「哪些地方显示这类文字」的记录：**它只保证已经包了的地方不会被退回去**（清单里的表达式都还在、用了这套办法的文件都登记了），**不是保证没有漏**：清单里删一项而代码不改它发现不了，新文件里原样显示别人写的文字它也发现不了；新加显示这类文字的地方要自己包、并把它记进去。`lib/untrusted-text.test.ts` 检查规则本身（和 `nameProblem` 对着 4000 个随机字符串逐个比，位置规则本来就是同一个函数）；`e2e/untrusted-text.spec.ts` 用带方向控制字符、零宽字符、转义字符的值走一遍每个区域（页面、提示、下拉、弹窗、通知各打开一次），整页的文字节点和显示给人看的属性（`title`、`aria-label`、`placeholder`……）里不能有一个原样留下，并且正常的中文、表情、从右到左的文字显示和不经过组件时逐像素一样。

## 7. 键盘、焦点与快捷键

- 焦点环统一是 2px `focus` 外框（`:focus-visible`，`outline-offset` 2px，0ms 立即出现、不做过渡；在 `components` 层，第三方库的样式去不掉它），应用组件不要用 `outline-none` / `outline-hidden` 去掉它；`components/ui` 是例外，两种情形：输入类控件（`Input`、`Textarea`、`NativeSelect`）改用 `focus` 描边 + 3px `focus-halo` 光晕，并用 `focus:outline-hidden` 给强制颜色模式留轮廓；浮层容器（`Dialog`、`Sheet`、菜单与命令面板的定位层和弹层）去掉自己那一圈，焦点由浮层自己锁定、归还（见 6.6）。`design-rules.test.ts` 按这个范围豁免 `components/ui`。所有元素平时的 `outline-color` 就是焦点色（base 层），所以带 `transition-colors` 的元素聚焦时焦点环也是即时出现、不会先灰后青。玻璃面内不做 offset 时用 2px 内描边。
- 画布节点卡片的焦点环 `outline-offset` 是 9px：在选中描边（3px 画布底色加 2px `selection` 描边）的外面，读作「框在卡片外面」，与执行中节点的 `running` 描边、选中描边都区分开。
- 编排画布只有一个 Tab 停靠点：画布区域。进入后方向键沿链选中节点，焦点跟着移到节点卡片上；Esc 取消选中、焦点回到画布区域。节点卡片与连线都不进 Tab 顺序（React Flow 的 `nodesFocusable` / `edgesFocusable` 关闭）。顶栏控件在 DOM 里排在画布之前，工具条与检查器在画布之后。底部的画布工具条同样只有一个 Tab 停靠点：← → 在按钮之间移动，禁用的按钮不参与。选中注释框或几个节点时出现的浮动工具条也各是一个 Tab 停靠点（在画布区域和节点卡片之后、底部工具条之前），← → 在按钮之间移动；注释框的标题胶囊不进 Tab 顺序：键盘在大纲（O）里聚焦注释框的标题按 Enter 选中它，Tab 往后走到检查器，标题、颜色在检查器里改；选中注释框时焦点在画布区域上按 Enter 同样直接到标题输入框。注释框没有快捷键（#818），键盘这样走：方向键选中一个节点，按住 Shift 再按方向键把走到的节点加进选中的一组（`selection.ts` 的 `extendNodes`，只在可编辑的画布上；只加不减，要重选就松开 Shift 再按方向键），焦点在节点卡片上按 Tab 到多选的浮动工具条，Enter 新建，焦点直接进检查器的标题输入框（默认标题整段选中）；删除在检查器里：从标题输入框 Shift+Tab 经过「收起检查器」到「删除注释框」。节点的显示名称也只在检查器里改：方向键选中节点、Enter 把焦点移到检查器（当前页签的第一个控件），Shift+Tab 往回经过页签和「备注」到「显示名称」。
- 弹窗与抽屉用 `Dialog` / `Sheet`：锁定焦点、Esc 关闭、关闭后焦点回到原处；自己写的浮层也必须满足，并加端到端测试。
- **可排序的列表**（场景设置的「关注项」页是参照实现）：拖动手柄只服务鼠标（`aria-hidden`，不进 Tab 顺序）；键盘和读屏靠每行的「上移」「下移」按钮，到头的按钮用 `aria-disabled` 而不是 `disabled`（禁用的按钮不能聚焦，连按到头时焦点会掉出列表），焦点跟着被移动的那一项走，实时区域（`<output class="sr-only">`）播报「X 移到第 N 位，共 M 项」。移除后在列表上方原处给「撤销」，焦点移到它上面；撤销只管刚做的那一次移除。
- **焦点所在的元素被移走时**（归档、恢复、删除了它所在的列表项，空状态被列表替换），焦点不留在 body 上（`useFocusRecovery`，根路由挂载，不用逐页接）：它自己带着 `data-focus-successor`（CSS 选择器）就交给选中的元素（**必须是能获得焦点的元素**：输入框、按钮、链接，或带 `tabindex` 的；选不到、或聚焦不上，退回下面的规则）；它在列表项（`data-list-item`）里就交给下一项的主链接，没有下一项交给上一项；列表空了、或它不在列表项里，交给页面标题（`PageHeader` 的 h1）。弹窗、菜单关闭时焦点先回到打开它的元素，那个元素随后被移走也照这个规则处理。只管外壳页的主区域，全屏页（画布、运行监控）自己管焦点；用户自己点空白处让焦点离开时不处理。新增内容（登记了第一个机器人）后要把焦点放到新的那一项时，页面自己聚焦它。
- **快捷键注册表** `src/lib/shortcuts.ts` 的 `SHORTCUTS` 是唯一来源：快捷键面板（?）从它生成，页面用 `useShortcut(id, handler, enabled)` 绑定（`enabled` 为 false 时不绑定，键不被拦截）。新增快捷键先登记（分组「全局 / 编排画布 / 运行监控 / 列表页」、名称、按键、是否允许在输入框或弹窗中触发），再绑定；没有绑定的不要登记。**只在某个控件里生效的键登记成只展示**（`displayOnly`，弹窗里的 Esc、画布上的方向键）：快捷键面板照常列出，但不进全局匹配、不用 `useShortcut` 绑定，由控件自己的 `onKeyDown` 用 `isShortcut(id, event)` 判断（输入法选字时的按键不算：`isComposing || keyCode === 229`，Safari 在组字结束的那次按键上 `isComposing` 已经是 false）；焦点在页面别处时它什么也不做。写法：`Ctrl+K`（同时按）、`G D`（1 秒内依次按）；Ctrl 同时匹配 ⌘；默认焦点在输入框里或有弹窗打开时不触发。**删东西的键登记 `canvasOnly`**（删除节点和连线的 Delete、Backspace；注释框没有删除键，只在检查器里删，#818）：焦点在检查器、大纲这类面板（`aside`）里、页头、弹出的菜单里也不触发，只在焦点在画布区域里（节点卡片、画布空白处、画布工具条）或页面上没有焦点时才生效，判断是 `lib/focus` 的 `inCanvasArea`（点完画布工具条的按钮接着按 Delete 照常删除选中的节点）；不要用 React Flow 的 `deleteKeyCode`，它挂在 window 上，不看焦点（在检查器里点一下不是输入框的地方再按 Backspace，节点就被删了，#461）。撤销、重做等不丢东西、本来就能撤销的键不限焦点。
- **快捷键面板里名称相同的登记合成一行**（`shortcutRows`）：一个键一条登记（删除节点的 Delete 和 Backspace），面板里名称写一次，按键用「或」连起来；同一个分组里不会有两行同名。合成的行比别的行宽出一截（名称加两个键），**占两列**（`col-span-2`，表格 `grid-flow-dense` 让后面的行补上放不下时留出的空位）：占一列的话每一列都要按它的宽度排，面板在 1440×900 里撑到铺满窗口（1400px，原来跟着内容是 1274px）、1280×800 里也一样（`shortcuts-panel-rows.spec.ts`）。
- 不同页面分组（编排画布、运行监控、列表页）可以登记同一个键（画布与监控页的 `E`、`R`，画布与列表页的 `/`），因为它们属于互斥的路由：按键只匹配当前已绑定处理函数的那一个。「全局」的键不能与任何分组重复，同一分组内也不能重复（`shortcuts.test.ts` 检查）。
- **列表页行导航**（分组「列表页」）：场景列表（卡片与表格视图）、运行记录（进行中的卡片与历史表格）、节点包列表是「列表页」。`J` / `K` 把真实的键盘焦点移到下一项 / 上一项的主链接上（Enter 走链接本来的行为，不循环；焦点不在任何一项里时 J 去第一项、K 去最后一项），`/` 聚焦并选中搜索框的文字，搜索框里按 ↓ 进入第一项。实现基于 DOM、不保存状态：每项容器写 `data-list-item`、主链接写 `data-list-primary`，页面调用一次 `useListNavigation()`；搜索框用 `useSearchInput`（返回 `ref` 与 `onKeyDown`，`/` 与 ↓ 在里面接好）。焦点环就是全局的键盘焦点环；所在的行或卡片另加与悬停相同的中性强调（表格行 `has-[:focus-visible]:bg-fg-1/3`，卡片 `has-[:focus-visible]:border-border-strong`），只写在带 `data-list-item` 的行上，`selected` 样式留给真正的选中。Agent 页与飞书机器人页没有可打开的目标，不接入；导航键不是命令，不进命令面板。
- **快捷键面板的版面**：名称不折行（`whitespace-nowrap`，最宽的一行放得下），宽度跟着内容走（至少 740px）；窗口宽到 1100px 起排四列、1300px 起排五列：1440×900 里五列整个面板放得下、不用滚（四列还差 43px），1280×800 排四列、还要滚 119px，更窄的窗口排三列、面板里的内容自己滚。**滚动区下面还有内容时底边渐隐**（`lib/scroll-more` 的 `trackMoreBelow` 随滚动加减 `data-more-below`，`MORE_BELOW_FADE` 是配套的样式）：刚打开时就看得出还能往下滚，一行不会被底边从文字中间生硬地切开；滚到底、或放得下时没有。
- 登记时带 `palette: true`，这个快捷键在页面绑定期间同时是命令面板「当前页面」分组里的一条命令（名称、按键取自注册表，`PAGE_COMMAND_ICON` 给每个配图标，少一个编译不过）；`useShortcut` 的 `enabled` 同时决定键是否拦截、命令是否出现。`canvas-save` 一直绑定（无改动时 Ctrl S 说明「没有未保存的修改」，不让浏览器弹出另存为）。
- 界面上显示的按键也从注册表取，不写死：按钮提示用 `ToolButton shortcut="<id>"`、菜单项用 `ContextMenuItem shortcut="<id>"`、单独显示用 `<Keys shortcut="<id>" />`，写在文字里用 `shortcutText(id)`。`Kbd` 只接受注册表给出的按键文字（`KeyLabel`），写死的按键过不了类型检查。只说明怎么操作眼前控件、不算快捷键的按键（命令面板底部的「↑ ↓ 选择」）用 `KeyHint`，可用的键限定在 `OperationKey` 里。

## 8. HTTP 契约与数据获取

约定的完整说明在 `packages/schema/src/http/contract.ts` 顶部，要点：

- 每个接口在 `@sfly/schema` 的 `http/<领域>.ts` 中用 `endpoint({ method, path, summary, effect, resource, client, key, params?, query?, body?, response })` 定义；数据 schema 用名词（`AgentView`），接口表用 `<领域>Api`（`agentsApi.list`）。SSE 用 `stream({ path, summary, effect, resource, client, params?, query?, events })`，字节流下载用 `download({ path, summary, effect, resource, client, params?, contentType })`。
- `summary`（一句话说明）、`effect`（`read` 只读 / `write` 有副作用）、`resource`（`{ kind, target }`：作用在哪类资源上、用请求的哪个字段定位到具体的那一个）每个接口都必填，写法见 `contract.ts` 顶部的约定 10；新接口照同领域已有的接口写，`checkRouteDeclarations` 检查，`effect: "read"` 的接口要真的不写库（`read-only-routes.test.ts` 核对）。写接口再按需写两个可选的标记：`creates: <类别>`（新建的是哪类资源；有它时 `resource` 定位到的资源只被读，写落在新建出来的资源上）和 `removes: true`（让资源或它的一部分不再可用：删除、归档）。三种新建各一例：新建场景 `POST /projects/:project/orchestrations` 没有定位到已有资源，`resource: { kind: "scenario", target: "collection" }`，不写 `creates`；复制场景 `POST /orchestrations/:id/copy` 定位到来源场景后新建同类，`resource: { kind: "scenario", target: { params: "id" } }, creates: "scenario"`；触发运行 `POST /orchestrations/:id/runs` 定位到场景后新建别类，`… creates: "run"`。新建的东西只是上级资源的一部分（场景的新版本、运行预设，任务的产物）时不写 `creates`：改的是上级资源本身。GET 一定是只读，DELETE 一定写 `removes: true`，非 GET 的只读接口要登记在 `NON_GET_READS`；`{ params }` 用路径里的第一个参数；接口的路径前缀和 `resource.kind` 要对上 `http/declarations.ts` 的 `PATH_KINDS`（新接口的路径前缀不在表里就在表里加一项并写理由，写成 `system` 要说明为什么它是平台自身的）；这些都由 `checkRouteDeclarations` 检查。
- `client` 写明接口是否进入 API 客户端（`@sfly/client`，ADR 0022）：开放给自建页面的为 true，给 Agent、安装脚本、控制台自己用的和上传接口为 false。`pnpm gen` 从契约生成 API 客户端的类型和路由表。
- 控制面的**每个** HTTP 路由都在契约里：`httpApis`（`http/index.ts`）按领域列出全部接口表，`httpContract` 由它展开；控制面启动时 `guardHttpContract` 检查注册的路由与它一一对应，多一个少一个都启动失败。
- 响应 schema 用 `z.object`，不写 transform / default / coerce（生产环境前端不解析响应）；请求部分可以用。字段 snake_case，时间用 `Timestamp`。
- 控制面用 `contractRoute(app, agentsApi.list, handler)`（`apps/server/src/http/contract-route.ts`）注册，SSE 用 `contractStream`（只能发送契约里声明的事件），下载用 `contractDownload`：请求不符合契约返回 400 `invalid_request`（需要更具体的错误码时在契约里写 `requestError`，例如保存版本的 `base_version_required` / `invalid_document`），handler 的返回值受响应类型约束；控制面测试用 `xxxApi.yyy.response.parse(body)` 校验实际响应。
- 前端：`useQuery(apiQuery(agentsApi.list))`、`callApi(packagesApi.version, { params })`、`openEventSource(logsApi.runEvents, { params }, handlers)`（SSE，返回关闭函数；运行的实时状态用 `monitor/live-run.ts` 的共享连接，不要再开一条）、`apiUrl(logsApi.download, { params })`（下载链接）。没有手写的接口函数和类型。query key 一律由 `queryKey()` 生成（`[...key, { params?, query? }]`），失效按领域前缀：`invalidateQueries({ queryKey: domainKey(packagesApi.list) })`。开发环境下响应不符合契约时抛出 `contract_violation`，页面显示为错误状态。
- 定时重新查询的间隔与搜索防抖只用 `src/lib/polling.ts` 的命名常量（`LIVE_POLL_MS` 等），不在组件里写数字；列表页的搜索框用 `useSearchInput`（`src/lib/use-search-input.ts`：本地输入、防抖后写进地址，地址变化时同步回搜索框）。
- 浏览器经 `/api` 前缀访问（docs/ARCHITECTURE.md §7），契约里的 `path` 不含前缀。
- 指标接口在 `http/metrics.ts` 的 `metricsApi`（摘要、目录、序列、平台自带图表）；实时增量是运行事件流上的 `metrics` 事件（`MetricIncrement`）。
- 一次运行的关注项读数在 `http/run-focus.ts` 的 `runFocusApi.focus`（`GET /runs/:id/focus?points=N`）：最新值、最终值（`final`）都在控制面算好，页面只显示；异常的判断也只在控制面做（`anomaly` 字段由控制面按 `focus-anomaly.ts` 填，有异常的项排在最前），页面不自己判断。前端只用 `useRunFocus`（运行中每 `LIVE_POLL_MS` 读一次）：运行监控概览、页头的「数据更新于」和控制台的运行块读它；编排画布的运行状态和 Agent 管理页不读（#819）。Agent 列表（`running_tasks` 带 `current_action` 和 `progress`）没有推送，Agent 管理页每 `STATUS_POLL_MS` 重新读一次。
- 控制台的 `GET /projects/:project/dashboard` 里排队中的节点也带 `queue_wait`（`DashboardActiveNode`，`http/dashboard.ts`；同一份判断，`dashboard/queued-waits.ts` 的 `withQueueWaits` 用 `agentWaits` 读取这一刻的状态，没有排队中的节点时一条查询都不多），另带 `queued_at`；运行列表的 `active_nodes`（`RunListActiveNode`）不变。
- 排队中的尝试在运行视图里带 `queue_wait`（`http/runs.ts` 的 `QueueWaitView`）：等哪台 Agent、`state`（disabled、offline、preparing、version_mismatch、slots_full、dispatching）、停用 / 最后在线 / 开始准备的时间、排队超时的时间、占着槽位的任务（`SlotHolderView`，写明是哪次运行；Agent 按项目 + 名字认，它的任务都在这个项目里，#502）和读取这一刻的控制面时间 `now`；Agent 的状态在控制面内存里，运行读取本身不需要它，所以只有输出给客户端的路由才填（`getRunView` 的 `queueWaits` 参数），其余内部读取一律是 `null`。页面和命令行都不自己判断「为什么没派发」。
- 一个任务的动作摘要在 `http/actions.ts` 的 `actionsApi.summary`（`GET /tasks/:id/actions/summary`）：正在做的、每种名称的总数和失败数、最近的失败都在控制面准备好，页面只显示。前端只用 `use-task-actions.ts` 的 `useActionSummary`（缓存只有一份：「动作」页签连着推送时由推送更新；没连着、任务还在执行时按调用方给的间隔重新读，结束时再读一次——画布检查器每 `ACTIONS_POLL_MS`，不为它另开推送）。

## 9. 文案

界面只用中文（例外见文首），不引入 i18n 框架；多处共用的文字集中在 `src/lib/copy.ts`：

- `TERM`：术语（与 `GLOSSARY.md` 一致，「编排」只作动词；每个词都必须是 `GLOSSARY.md` 的词条名，`copy.test.ts` 检查；界面照契约原样用的短写登记在测试里的短写表，词条正文必须写明这个词；照契约原样写的英文词也在这里，如 `TERM.secret`：参数面板的开关、各处标出一个参数是 secret 的字都引用它，不再各写各的）；`chainLabel()`：链实例名称（主链 / 子流程 X），手上只有子流程名称（主链为 null）时用 `namedChainLabel()`。
- `PAGE`：导航与页面名（侧边栏、面包屑、页面标题、命令面板）；`FOCUS`：关注项共用的句子；`INSPECTOR_PAGE`：检查器的页名（页签、页面标题，以及「先在场景设置的「关注项」页移除一项」这类指路的提示：都引用它，改名不会漏）。
- `RUN_STATUS_LABEL`、`CANCELLING_LABEL`：运行状态文字（控制台页头的计数「运行中」「成功」「失败」也取自它，「取消」按规格写原文，不是状态词「已取消」）；节点状态文字在 `src/lib/node-status.ts` 的 `NODE_STATUS`（显示时都用 `components/status` 的 `runStatusView` / `nodeStatusView`）。
- `ACTION`：通用操作（运行、取消运行、强制终止、重试、清除筛选、展开、收起……）；`MESSAGE`：通用的加载 / 错误 / 空状态文字（含「加载中」（行内的加载提示也只写它，不写「正在加载…」）「无法加载X」（`loadFailed(X)`，X 以字母或数字开头时前面隔一个空格：「无法加载 Agent」）「还没有数据」「这次尝试没有上报数据」，`noMatch(X)`：筛选之后什么都没有的「没有符合条件的X」，日志、运行、动作共用）。
- 运行监控、运行抽屉与关注项读数用的：`MONITOR_VIEW_LABEL`（概览 / 详情两个视图的名称）、`FINAL_VALUE_LABEL`（最终值）、`FOCUS` 里异常的文字（`attention`「需要注意」，`attentionCount`「3 项需要注意」（控制台运行块读数区的标题旁），`moreItems`「还有 2 个关注项」（`moreLabel` 加上「关注项」，只放得下前几项时），`noneSet`「场景没有设置关注项」（概览和控制台运行块读数区的标题旁），`settingsLink()`「设置关注项」「调整关注项」（去场景设置「关注项」页的入口），`inMonitor`「在运行监控里看关注项」（画布运行状态检查器不选节点时去概览的链接），`staleFor`、`sourceFailed` 关注项两种异常原因的短句，`staleDetail`、`noDataDetail`、`failedDetail`「需要注意」里关注项的一行写清哪个节点、为什么，`nodeLogDetail`（「load 有 3 条 WARN / ERROR，最近一条在 10:58:41：…」：条数是这次尝试的 WARN / ERROR 合计，只有一条时才写它的级别）、`nodeRetryDetail`（「load 在重试（第 2 次尝试），上一次尝试失败：…」）「需要注意」里来源节点的一行，`dataUpdated`「数据更新于 HH:MM:SS」，`invalidNote`「（含 N 项已失效的）」：失效的关注项和「无新数据」（`stale`）是两回事，`viewLogLine`、`viewNodeLogs`、`viewNodeAttempts`「需要注意」每行右侧的直达按钮：「在详情里查看 WARN 那一行」「在详情里查看 probe 的日志」「在详情里查看 verify 的尝试」，`otherAlertsRest`「最近 20 条，其余在详情的日志里查看」）、`LOG_LEVEL_LABEL`（日志级别的写法 DEBUG / INFO / WARN / ERROR，日志列表、级别筛选、运行抽屉和异常原因共用）`MESSAGE.logsExpired`（日志已过保留期）、`chainCountLabel()`（「N 条链 · N 个节点」）、`LIST_LABEL`（列表的可访问名称：图例、各链进度、运行抽屉、控制台运行块和概览链路里进行中的节点）；`MESSAGE.noRunningNodes`（没有执行中的节点）、`MESSAGE.noActiveNodes`（没有进行中的节点）。运行抽屉、控制台的运行块和概览的链路都列排队中、准备中、执行中、等待中的节点，标题和列表名用 `ACTIVE_LABEL`（进行中），不用任何一个节点状态名；那一行的写法只有 `components/active-node` 的 `activeDetail`（还没开始执行的写状态；不在 Agent 上的停止子流程节点也只写状态）。「进行中」在运行记录页指运行（进行中的卡片），在运行抽屉和控制台指节点，在运行监控「动作」页签的结果里指还没结束的动作，几处不在同一屏。
- `NODE_ACTIONS`：动作与标记（GLOSSARY「动作」「标记」）共用的文字：`doing`（「正在做」：画布卡片和读屏的「正在做 X」、检查器的「正在做」、「动作」页签的第一组）；`runningIncomplete()`（「列满 N 个，可能还有没列出的」：正在做的动作列满了，检查器和「动作」页签共用）；`results`（动作的结果：进行中、成功、失败、未结束、标记），是动作自己的一组状态文字，不是运行状态，不引用 `RUN_STATUS_LABEL`，「进行中」引用 `ACTIVE_LABEL`；`countOnly`（「只计数」：「动作」页签只计数的那一行、时间线上动作轨道的浅斜纹和图例）；`countOnlyNoDetail`（「只计数、没有明细」：「动作」页签只计数那一行的主句和检查器的上限说明共用同一个标点）。`doingNow`（「正在」：可见处的短写，Agent 槽位格和运行监控概览执行中那一行写「正在 X」；读屏仍读 `doing` 的「正在做 X」；画布卡片用执行中的形状代替这两个字，不引用它）。「动作」页签的文字在 `ACTION_PAGE`（工具条、三组的名称、表头里的 Agent 时间、只计数的一行里的起止、原因和失败的个数、读屏播报、跳到日志），列名（耗时用 `DURATION_LABEL`）写在 `ActionTable` 里；时间切换的名称各管各的，日志页签写「日志时间」，「动作」页签写「表格里的时间」（`ACTION_PAGE.timeKind`），两份选择互不影响；检查器的计数表表头和上限说明写在 `InspectorActions` 里，只在那里出现。术语「动作」是 `TERM.action`；`attemptLabel()`（「第 2 次尝试」：尝试序号只有这一种写法，运行监控的尝试页签、范围、失败摘要、时间线，画布检查器，槽位格、控制台和概览里进行中的节点，关注项的重试原因都用它；日志合并视图的来源列只有 140px，写「名称 #N」，是唯一的例外）；`PROGRESS_LABEL`（节点上报的「进度」，图表工作区、时间线、运行抽屉、画布检查器共用；运行记录表里的「进度」是各链进度，不是它）；`DOC_PAGE["sdk-reference"]` 是开发文档「开发节点（SDK 参考）」的页名。和 `ACTION`（界面上的通用操作）不是一回事。
- 指向运行监控「详情」视图的写法：`MONITOR_DETAIL_LABEL`（「运行监控详情」：运行监控页之外的地方，如画布检查器，用它指路）、`openInLabel()`（「在运行监控详情里打开 fetch」：去另一个页面里看这个节点的按钮或链接）、`viewInLabel()`（「在详情里查看 fetch」「在日志里查看 10:00:01」：同一页里切到另一个视图或页签去看某样东西，概览的图表卡片、「需要注意」的按钮和「动作」页签里开始时间的按钮用它）、`hiddenSeriesLabel`（图例里放不下的序列，「还有 N 条序列」和 `moreLabel` 同一个说法：概览是页内切到详情，写「在详情里查看」；检查器要去另一个页面，写「打开运行监控详情」）与 `ZOOM_IN_DETAIL_LABEL`（「要缩放，打开运行监控详情」）。
- 「打开 X」是去另一个页面（「打开运行监控」「打开失败节点」：控制台的失败行进入运行监控并选中失败节点；「在画布中打开」「打开运行记录」），「查看 X」是在当前页面里展开或切换（运行监控页横幅的「查看失败节点」，概览里「在详情里查看…」）；同一个意思不换着说。
- 时长、数量与 Agent 状态：`ELAPSED_LABEL`（已运行）、`DURATION_LABEL`（耗时）、`LAST_EDITED_LABEL`（最后修改：不是术语，是「谁、什么时候改的」）、`moreLabel()`（「还有 N 个」：列表或线路只画出一部分时）、`AGENT_STATUS_LABEL`（在线、离线；Agent 的完整状态用 `#/agents/agent-status` 的 `agentStatusView`）、`slotUsageLabel()`、`queuedLabel()`（「2 / 8 占用」「排队 1」；`QUEUED_LABEL` 是「排队」这个词，控制台页头的计数和排队任务的一行时间说明也用它）、`RUNNING_PRIMARY_LABEL`（「执行中节点的主指标」）。
- `DOC_PAGE`：界面里引用的开发文档页，slug → 页名（与 `docs/guide/pages.json` 的标题一致，有单测检查）；链接用 `DocPageLink`。
- 只写一句错误的地方（运行监控的页头、「需要注意」和图表工作区的节点信息、关注项的失败原因、画布检查器、控制台「最近结束」里失败的运行、飞书运行通知的卡片）取失败原因的一行：`@sfly/schema` 的 `errorHeadline()`，之后的行是堆栈，不显示。它取错误信息里第一行有内容的文字，去掉行首的异常模块路径（`sfly_std.assert_.AssertionFailed: x` 取 `AssertionFailed: x`）；第一行以冒号结尾、下一行紧接着有内容时把下一行接上（断言失败的「1 条断言中 1 条不通过：」后面接「第 1 条：…」）。完整的错误信息原样保留，在尝试页签里显示。节点自己出错时，错误里的 `location`（节点代码里出错的那一行，「模块.函数 第 N 行」）写在失败原因下面一行，标签用 `@sfly/schema` 的 `ERROR_LOCATION_LABEL`（「出错位置」，`copy.ts` 重新导出）：只在看一个节点的详细处写——画布检查器的错误框、运行监控图表工作区的节点摘要和尝试页签、概览的失败区域（写在失败原因下面一行），以及飞书运行通知的卡片（它只写第一个失败的节点，失败原因下一行就是出错位置，docs/SEMANTICS.md §6 第 5 条）；上面其余只写一句的地方不写，没有位置时（`null`）不多出一行。命令行摘要有同样规则的一份实现（`sdk/python/src/sfly/cli/error_headline.py`），两边共用用例表 `testdata/error-headline-cases.json`：改规则要同时改两份实现和这份用例表。

规则：两处及以上用到的文字、状态与术语放在这里，新增时先加到这里再引用，不要在组件里另写一份；只在一个页面出现的说明文字（空状态说明、提示语）留在组件里。

## 10. 新页面检查清单

1. 项目下的页面放在 `routes/p/$project/_shell/`（全屏页放 `routes/p/$project/`），项目取 `useProject()`，范围取 `useProjectScopes()`（`lib/project.ts`：知道或不知道，判断用 `hasScope`，不知道按没有）；按 ID 打开资源的页面只经 `InProject`（`lib/in-project.tsx`）拿资源，查询参数带进来的第二个 ID 用同一个 `ownership` 对着路径里的资源核对；写 `staticData: { crumb }`；一级页面同时加到 `navigation.ts` 与快捷键注册表。
2. 端到端测试覆盖用户可见的行为，关键状态加视觉基线（`pnpm test:e2e:docker --update-snapshots`）。新页面只用 shadcn 原生 token 与 §3 的字号 / 圆角 / 4px 间距工具类，不写色值、不用旧 Iris token 名（`fg-1`、`raised`、`border-field` 等），圆角只用 `rounded-sm / md / lg / xl / 2xl / full`，间距只用 4px 倍数（半步只给定位微调）；检查跑 `design-rules*.test.ts`。

其余不在这里重复：契约与数据获取见 §8，版式与组件见 §5，token、字号、圆角与状态样式见 §2、§3、§6，共用文案见 §9。

## 11. 动效

- **token**（`tokens.css`，`design-rules-rules.test.ts` 检查时长只取下列 token 的值、缓动只取下列曲线）：`--dur-1` 120ms（退场、悬停、按下）、`--dur-2` 160ms（浮层与提示进退场、原点展开）、`--dur-3` 200ms（选中、颜色变化，也是 `--default-transition-duration`）、`--dur-4` 240ms、`--dur-5` 320ms；画布与运行态：`--dur-flow` 900ms linear（运行中连线的流动虚线，周期 12）、`--dur-breathe` 2000ms（执行中的脉冲）；缓动 `--ease-out`（默认 `--default-transition-timing-function`）、`--ease-out-strong`、`--ease-in`（只用于退场）、`--ease-in-out`、`--ease-overshoot`。`transition-*` 不写时长时默认是 `--dur-3` / `--ease-out`。不写任意时长与缓动字面量（`duration-[…]`、`ease-[…]`、`--dur-fast`、`--dur-base`、`ease-pop` 都不再用；`data-ending-style:ease-in` 只允许出现在 `components/ui/overlay.ts`）。JS 驱动的动效（画布视口、Toast 计时）用同样的数值。
- 只动 `transform`（`translate` / `scale`）与 `opacity`；图表数据刷新、日志跟随、列表焦点移动都是瞬时的。唯一的例外是 SVG 连线的虚线流动（`stroke-dashoffset`：选中的连线、刚变成执行中的连线），连线没有 `transform` 能表达的位移。
- **减少动效**（`prefers-reduced-motion: reduce`，规则在 `degrade.css`）：所有 `animation` / `transition` 压到 0.01ms；执行中的脉冲（`.pulse-ring::after`）和连线流动（`.edge-anim`）停掉；浮层进出场不做位移与缩放。状态信息不能只靠动画表达；静止时状态形状已经说明了状态。
  - 持续循环的动画只在 `prefers-reduced-motion: no-preference` 下启用：执行中的脉冲（`status-pulse`，`--dur-breathe`）、骨架屏的明暗呼吸（`animate-pulse`）。加载图标（`animate-spin`）在减少动效时放慢到 3 秒一圈，不停下来。
  - 浮层的进出场（`components/ui/overlay.ts` 的 `POPUP_MOTION`：Base UI 的 `data-starting-style` / `data-ending-style` 加过渡）只剩淡入淡出：缩放写在 `motion-safe:` 里，抽屉的位移由 `app.css` base 层清掉。
  - 颜色、底色、描边的过渡照常。
- **暂停动效**（全站一个开关）：没开系统「减少动效」的人也能停掉持续自动运动（一盯几个小时的运行监控、控制台的「正在运行」）。键名 `sfly.motion.paused`（localStorage，`lib/motion-pause.ts`），状态写在 `<html data-motion="paused">`，`app.css` 据此停掉所有持续循环：执行中的脉冲（`pulse-ring`）、骨架屏的呼吸，加载图标放慢到 3 秒一圈而不停；执行中的形状（带外圈的点、段尾的脉冲头）照旧。画布运行状态里一次性的动效不受它影响：刚变成执行中的连线流动 2 遍就停，跟随执行的镜头平移是执行前沿变化时才发生，想停掉后者就关「跟随执行」。入口两处：运行监控顶栏的「暂停动效」按钮（运行中，或已经暂停时显示），命令面板的全局命令「暂停动效 / 恢复动效」；两处是同一个开关。
- **页面过渡**：只有「编排画布的运行状态 ↔ 运行监控」这一对入口做 View Transition（`lib/view-transition.ts`；`runViewTransition("to-monitor" | "to-canvas")` 传给 `Link` 的 `viewTransition`）：整页淡入淡出并朝前进的方向平移 12px（`--dur-3` `--ease-out`），运行状态标签（工具类 `vt-run-state`）移动到另一页的位置。全局路由切换与列表重排不做过渡；系统开了「减少动效」时不发起，直接切换。过渡的样式写在 `app.css` 末尾，按 type 区分。
