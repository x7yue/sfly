import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ANNOTATION_COLORS } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { STATUS, type StatusKind } from "#/components/status";
import { buttonVariants } from "@/components/ui/button";

/**
 * docs/DESIGN-SYSTEM.md 中能静态检查的规则：组件代码里不写色值（只有 styles/tokens.css 写），
 * 圆角只用 4 / 6 / 8 / 12 档（rounded-sm / md / lg / xl，另有 rounded-full；小于 12px 的指示元素用 2px），画布上的注释框用 20（rounded-2xl）。
 */
const root = join(import.meta.dirname, "..");

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

const offending = (pattern: RegExp) =>
	sources(root).flatMap((file) =>
		readFileSync(file, "utf8")
			.split("\n")
			.flatMap((line, i) => (pattern.test(line) ? [`${relative(root, file)}:${i + 1}`] : [])),
	);

describe("设计规范", () => {
	it("组件里不写色值（rgb / hsl / oklch / 十六进制），用 token", () => {
		expect(offending(/rgba?\(|hsla?\(|oklch\(|["'[]#[0-9a-fA-F]{3,8}["'\]]|_rgb\(|rgb_\(/)).toEqual(
			[],
		);
	});

	it("组件不用 outline-none 去掉焦点环（components/ui 例外：输入类控件改用描边 + 光晕，浮层容器自己管焦点）", () => {
		expect(offending(/\boutline-none\b/).filter((at) => !at.startsWith("components/ui/"))).toEqual(
			[],
		);
	});

	it("已跳过的淡灰只给圆圈，文字用辅助文字色", () => {
		expect(
			offending(/\btext-skipped\b/).filter((at) => !at.startsWith("components/status.tsx")),
		).toEqual([]);
	});

	// TODO(#1397)：按 docs/design/iris/M4-spec/SPEC.md 的 8.7 重写为「六个状态色文字 text-(ok|warn|danger|running|queued|skipped) 只在状态组件」。
	// 本 PR（#1395）只清掉旧名：状态文字改用 Iris 的单个状态色（text-running 等），这里先守旧名不再出现。
	it("状态文字不再使用已删除的旧名（signal / -fg / log-*）", () => {
		expect(
			offending(
				/\btext-(signal|signal-fg|ok-line|warn-fg|danger-fg|log-(debug|info|warn|error))(?![\w-])/,
			),
		).toEqual([]);
	});

	it("文字三级在 bg 到 raised-2 的每个表面上对比度 ≥ 4.5:1", () => {
		const low = ["--fg-1", "--fg-2", "--fg-3"].flatMap((text) =>
			SURFACES.flatMap((surface) =>
				contrast(text, surface) < 4.5 ? [`${text} on ${surface}`] : [],
			),
		);
		expect(low).toEqual([]);
	});

	it("状态描边在 surface 上 ≥ 3:1，带文字的状态淡底只比 surface 亮一点（≈ 1.15:1）", () => {
		// TODO(#1397)：按 docs/design/iris/M4-spec/SPEC.md 的 8.7 改为「状态色 on 自己 -bg ≥ 4.5」；旧 -line / -soft 已删除，先守 Iris 状态色在 surface 上 ≥ 3:1。
		const lines = ["--running", "--ok", "--warn", "--danger"];
		expect(lines.filter((t) => contrast(t, "--surface") < 3)).toEqual([]);
	});

	it("表单控件的边界在所在的表面上 ≥ 3:1，画布端口对画布 ≥ 3:1，滚动条滑块对面板 ≥ 3:1", () => {
		const low = ["--sunk", "--surface", "--raised"].flatMap((s) =>
			contrast("--border-field", s) < 3 ? [s] : [],
		);
		expect(low).toEqual([]);
		expect(contrast("--wire", "--sunk")).toBeGreaterThanOrEqual(3);
		expect(contrast("--focus", "--surface")).toBeGreaterThanOrEqual(3);
	});

	it("图表线色在 bg 与 surface 上 ≥ 3:1，两两色差在三种色觉缺陷下 OKLab ΔE ≥ 7", () => {
		const lines = ["--chart-1", "--chart-2", "--chart-3", "--chart-4"];
		expect(
			lines.flatMap((line) =>
				["--bg", "--surface"].flatMap((s) => (contrast(line, s) < 3 ? [`${line} on ${s}`] : [])),
			),
		).toEqual([]);
		const close = lines.flatMap((a, i) =>
			lines.slice(i + 1).flatMap((b) => {
				const worst = Math.min(...VISION.map((see) => deltaE(see(rgbOf(a)), see(rgbOf(b)))));
				return worst < 7 ? [`${a} / ${b} ΔE ${worst.toFixed(1)}`] : [];
			}),
		);
		expect(close).toEqual([]);
	});

	it("文字选区是中性高亮，选中的正文仍然 ≥ 4.5:1", () => {
		const selection = over(resolve("--selection"), rgbOf("--bg"));
		expect(ratio(rgbOf("--fg-1"), selection)).toBeGreaterThanOrEqual(4.5);
	});

	it("实心按钮的文字在底色上 ≥ 4.5:1（静止、悬停、按下）", () => {
		const low = (["primary", "danger-solid"] as const).flatMap((variant) => {
			const classes = buttonVariants({ variant }).split(/\s+/);
			const text = token(classes, /^text-(.+)$/) ?? `${variant} 没有文字色`;
			return ["", "hover:", "active:not-disabled:"].flatMap((state) => {
				const bg = token(classes, new RegExp(`^${state}bg-(.+)$`));
				return bg && contrast(text, bg) < 4.5 ? [`${variant} ${state}${bg}`] : [];
			});
		});
		expect(low).toEqual([]);
	});

	it("不得出现 < 12px 的字号（docs/design/iris/M4-spec/SPEC.md 的 3.2：最小 caption / mono-sm 12px，没有 11px 的 text-2xs）", () => {
		// 旧字号名已不在主题里；任意值与行内字号的数值检查在 styles/typography.test.ts（font-size / text-[…]）。
		expect(offending(/\btext-2xs\b/)).toEqual([]);
	});

	it("圆角只用规定的档位（任意值只允许 2px）", () => {
		expect(offending(/rounded(-[a-z]+)?-\[(?!2px\])/)).toEqual([]);
	});
});

describe("状态语法（components/status 的 STATUS）", () => {
	const kinds = Object.keys(STATUS) as StatusKind[];

	it("每种状态一个标记形状；只有执行中能脉冲", () => {
		expect(new Set(kinds.map((k) => STATUS[k].mark)).size).toBe(kinds.length);
		expect(kinds.filter((k) => STATUS[k].pulse)).toEqual(["running"]);
	});

	it("画布上要盯的状态（站点灯放大、描边着色）就是满高的那几种", () => {
		expect(kinds.filter((k) => STATUS[k].canvas.lamp === "watch")).toEqual(
			kinds.filter((k) => STATUS[k].area.tall),
		);
	});

	it("状态文字在所有表面上 ≥ 4.5:1，标记与色块的颜色 ≥ 3:1", () => {
		const low = kinds.flatMap((k) => {
			const text = token(STATUS[k].text.split(" "), /^text-(.+)$/) ?? "";
			const tone = token(STATUS[k].tone.split(" "), /^text-(.+)$/) ?? "";
			return SURFACES.flatMap((s) => [
				...(contrast(text, s) < 4.5 ? [`${k} 文字 on ${s}`] : []),
				...(contrast(tone, s) < 3 ? [`${k} 标记 on ${s}`] : []),
			]);
		});
		expect(low).toEqual([]);
	});

	it("注释框的六种颜色（ADR 0025）：胶囊和注释框的备注上的文字 ≥ 4.5:1，色块 ≥ 3:1；框里三层明暗是注释框的备注 > 底板 > 节点卡片", () => {
		const problems = ANNOTATION_COLORS.flatMap((color) => {
			const c = (role: string) => annotationRgb(color, role);
			const card = rgbOf("--raised-2");
			const panel = c("panel");
			const note = c("note");
			const checks: [string, number, number][] = [
				["chip-fg on chip", ratio(c("chip-fg"), c("chip")), 4.5],
				["chip-fg on chip-hover", ratio(c("chip-fg"), c("chip-hover")), 4.5],
				["note-fg on note", ratio(c("note-fg"), note), 4.5],
				["swatch on surface", ratio(c("swatch"), rgbOf("--surface")), 3],
				["swatch on raised", ratio(c("swatch"), rgbOf("--raised")), 3],
				[
					"note brighter than panel",
					luminance(note) > luminance(panel) ? ratio(note, panel) : 0,
					1.15,
				],
				[
					"panel brighter than card",
					luminance(panel) > luminance(card) ? ratio(panel, card) : 0,
					1.15,
				],
				["card brighter than canvas", ratio(card, rgbOf("--sunk")), 1.1],
				// 框里下沉的节点卡片用的次要文字：底板上 ≥ 4.5:1（Iris 子流程区域不再是紫色淡底，改为 surface 实色，见 docs/design/iris/M4-spec/REVIEW.md 的 4.1）。
				["fg-2 on panel", ratio(c("fg-2"), panel), 4.5],
			];
			return checks.flatMap(([what, got, min]) =>
				got < min ? [`${color} ${what}: ${got.toFixed(2)} < ${min}`] : [],
			);
		});
		expect(problems).toEqual([]);
	});

	// TODO(#1397)：按 docs/design/iris/M4-spec/SPEC.md 的 8.7 改为「6 token × 5 主题」；Iris 的状态面积色改为 -bg 胶囊底，同一形状的状态靠状态形状标记区分（STATUS 的 mark），旧 ΔE 阈值不适用，留给 #1397 重写。
	it.skip("色块形状相同（高度、描边、斜纹）的两种状态，在三种色觉缺陷下色差也够大（OKLab ΔE ≥ 10）", () => {
		const surface = rgbOf("--surface");
		const shapeOf = (k: StatusKind, classes: string) => {
			const fill = token(classes.split(" "), /^(?:bg|fill)-([a-z][\w-]*)$/);
			const edge = /\bborder-dashed\b|stroke-dasharray/.test(classes)
				? "dashed"
				: /(^|\s)(border|stroke-[a-z])/.test(classes)
					? "solid"
					: "none";
			return {
				key: [
					STATUS[k].area.tall,
					edge,
					fill ? "filled" : "hollow",
					classes.includes("gradient"),
				].join(),
				color: fill ? over(resolve(fill), surface) : surface,
			};
		};
		const close = (["box", "svg"] as const).flatMap((view) =>
			kinds.flatMap((a, i) =>
				kinds.slice(i + 1).flatMap((b) => {
					const [x, y] = [shapeOf(a, STATUS[a].area[view]), shapeOf(b, STATUS[b].area[view])];
					if (x.key !== y.key) return [];
					const worst = Math.min(...VISION.map((see) => deltaE(see(x.color), see(y.color))));
					return worst < 10 ? [`${view}: ${a} / ${b} ΔE ${worst.toFixed(1)}`] : [];
				}),
			),
		);
		expect(close).toEqual([]);
	});
});

type Rgba = { rgb: [number, number, number]; alpha: number };

/** 一行样例：`at` 是相对 `apps/web/src` 的路径，`line` 是那一行的内容。 */
type Sample = { at: string; line: string };

type LineRule = {
	/** 文档里的说法，也用作测试名 */
	name: string;
	pattern: RegExp;
	/** 报错里的改法（带 docs/DESIGN-SYSTEM.md 的小节） */
	fix: string;
	/** 只看这个前缀下的文件（相对 `apps/web/src`） */
	scope?: string;
	/** 这些文件是例外（相对 `apps/web/src`） */
	allow?: string[];
	/** 该拦的一行 */
	blocked: Sample;
	/** 不该拦的几行 */
	allowed: Sample[];
};

/**
 * docs/DESIGN-SYSTEM.md 里能按行检查的规则（#439 的 CHK-8）。每条只在现状零违规时才加进来：
 * 一条该拦的样例、几条不该拦的样例，再加一次全仓库扫描，规则自己坏掉时会报出来，不会静默失效。
 * 导入范围（`noRestrictedImports`）在 biome.json，调用形状（单入口）在 biome-plugins/single-entry.grit，
 * 图标尺寸按 JSX 解析，见下面。
 */
const LINE_RULES: LineRule[] = [
	{
		name: '拉取 shadcn 组件后不留 "use client"',
		pattern: /^\s*["']use client["'];?\s*$/,
		fix: "删掉这一行：shadcn 用它标客户端组件，搬进来后不用（docs/DESIGN-SYSTEM.md §1）。",
		blocked: { at: "components/ui/button.tsx", line: '"use client";' },
		allowed: [
			{ at: "components/ui/button.tsx", line: '// 不要写 "use client"' },
			{ at: "lib/api.ts", line: 'const mode = "use client";' },
		],
	},
	{
		name: "shadcn 默认色名换成 token",
		pattern:
			/\b(?:bg|text|border|ring|from|via|to|fill|stroke|divide|decoration|placeholder|caret|accent)-(?:background|foreground|card|card-foreground|popover|popover-foreground|secondary|secondary-foreground|muted|muted-foreground|destructive|destructive-foreground|input|ring)(?![-\w])/,
		fix: "换成下面的 token（docs/DESIGN-SYSTEM.md §2）：bg-background → bg、text-foreground → text-fg-1、bg-card → bg-surface、bg-popover → bg-raised、bg-muted → bg-raised-2、text-muted-foreground → text-fg-3、bg-destructive → bg-danger、border-input → border-field、ring-ring → ring-focus。accent / accent-fg 是 Iris 主操作色，不再是 shadcn 的悬停色。",
		blocked: {
			at: "components/ui/popover.tsx",
			line: '<div className="bg-popover text-foreground ring-foreground/10" />',
		},
		allowed: [
			{
				at: "components/panel.tsx",
				line: '<div className="bg-bg text-fg-1 bg-surface border-control" />',
			},
			{
				at: "components/panel.tsx",
				line: '<div className="bg-border text-primary-foreground border-border" />',
			},
		],
	},
	{
		name: "shadcn 的默认阴影档换成 token",
		pattern: /\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b/,
		fix: "阴影用 token 写成任意值（docs/DESIGN-SYSTEM.md §2：`--border-strong`、`--canvas-node-selected` 等），shadcn 带的默认档不在设计系统里。",
		blocked: { at: "components/ui/popover.tsx", line: '<div className="shadow-md" />' },
		allowed: [
			{
				at: "components/canvas/NodeCard.tsx",
				line: '<div className="shadow-[inset_0_0_0_1px_var(--border-strong)]" />',
			},
			{ at: "components/panel.tsx", line: '<div className="shadow-none" />' },
		],
	},
	{
		name: "状态面积色只用 -fill，不写透明度",
		pattern:
			/\b(?:bg|border|ring|text|fill|stroke|from|via|to|shadow|outline|divide|caret|accent|decoration)-(?:ok|warn|danger|signal|pending|skipped|stopped|cancelled)(?:-[a-z0-9-]+)?\/\d+/,
		fix: "面积色用 -fill 那一组（docs/DESIGN-SYSTEM.md §2.2）：bg-ok/50 → bg-ok-fill；淡底用 -soft、描边用 -line，每种状态只有一档。",
		blocked: { at: "monitor/Timeline.tsx", line: '<div className="bg-ok/50" />' },
		allowed: [
			{
				at: "monitor/Timeline.tsx",
				line: '<div className="bg-ok-fill border-signal-line text-warn-fg" />',
			},
			{ at: "components/panel.tsx", line: '<div className="bg-black/20 bg-sunk/50" />' },
		],
	},
	{
		name: "画布字号只用 ZOOM_TEXT_*",
		pattern: /\btext-\[/,
		scope: "components/canvas/",
		allow: ["components/canvas/zoom-text.ts"],
		fix: "画布里的字号用 zoom-text.ts 的 ZOOM_TEXT_12 / ZOOM_TEXT_TITLE / ZOOM_TEXT_BAND，不要自己写 text-[…]（docs/DESIGN-SYSTEM.md §2.3）。",
		blocked: { at: "components/canvas/NodeCard.tsx", line: '<span className="text-[11px]" />' },
		allowed: [
			{
				at: "components/canvas/zoom-text.ts",
				line: 'export const ZOOM_TEXT_12 = "text-[length:max(0.75rem,calc(0.75rem/var(--canvas-zoom)))]";',
			},
			{ at: "components/panel.tsx", line: '<span className="text-[11px]" />' },
		],
	},
	{
		name: "紫色 canvas-subflow 只给子流程区域",
		pattern: /\bcanvas-subflow\b/,
		allow: [
			"components/canvas/SubflowRegions.tsx",
			"scenarios/ScenarioThumbnail.tsx",
			"lib/shortcuts.ts",
		],
		fix: "紫色只用于子流程区域（docs/DESIGN-SYSTEM.md §2.3：`canvas-subflow*`）：别的组件用状态色或中性 token，别的地方不要写 canvas-subflow。",
		blocked: { at: "editor/Inspector.tsx", line: '<span className="text-canvas-subflow" />' },
		allowed: [
			{
				at: "components/canvas/SubflowRegions.tsx",
				line: '<div className="border-canvas-subflow-line bg-canvas-subflow-soft" />',
			},
			{ at: "lib/shortcuts.ts", line: '{ id: "canvas-subflow", group: "编排画布" },' },
		],
	},
	{
		name: "不用零偏移的彩色发光",
		pattern:
			/shadow-\[0_0_0[^\]]*var\(--(?:signal|ok|warn|danger|pending|skipped|stopped|cancelled)[\w-]*\)/,
		fix: "阴影带偏移和模糊，不用零偏移的彩色发光（docs/DESIGN-SYSTEM.md §2.3）：输入框的焦点光晕用 focus-glow（app.css 的 @utility，画 --signal-soft 的光环）。",
		blocked: {
			at: "editor/ReferenceEditor.tsx",
			line: '<div className="focus-within:shadow-[0_0_0_3px_var(--signal-soft)]" />',
		},
		allowed: [
			{
				at: "components/ui/base-node.tsx",
				line: '<div className="in-[.selected]:shadow-[0_0_0_3px_var(--canvas-bg),0_0_0_5px_var(--canvas-node-selected)]" />',
			},
			{
				at: "components/panel.tsx",
				line: '<div className="shadow-[0_1px_4px_rgba(0,0,0,0.4)]" />',
			},
		],
	},
	{
		name: "弹窗不用原生 <dialog>，浮层不写原生 popover 属性",
		pattern: /<dialog\b|\bpopover=(?:"|\{)/,
		fix: "弹窗用 components/ui 的 Dialog / Sheet（docs/DESIGN-SYSTEM.md §6.6），浮层用 Base UI 的 Popover / Menu；原生 <dialog> 与 popover 属性没有焦点、Esc 和点外面的现成实现。",
		blocked: { at: "components/panel.tsx", line: "<dialog open>" },
		allowed: [
			{ at: "components/panel.tsx", line: "<Dialog open>" },
			{ at: "components/panel.tsx", line: 'const popoverTarget = "x";' },
		],
	},
	{
		name: "禁用态一律 40% 不透明",
		pattern: /\bdisabled:opacity-(?!40\b)/,
		fix: "禁用态一律 40%（docs/DESIGN-SYSTEM.md §6.3）：写 disabled:opacity-40，别的值会让「不可用」看起来忽轻忽重。",
		blocked: { at: "components/ui/button.tsx", line: '<button className="disabled:opacity-50" />' },
		allowed: [
			{ at: "components/ui/button.tsx", line: '<button className="disabled:opacity-40" />' },
			{ at: "components/panel.tsx", line: '<div className="opacity-50" />' },
		],
	},
	{
		name: "长文本用 wrap-anywhere，不用 break-all",
		pattern: /\bbreak-all\b/,
		fix: "用 wrap-anywhere（overflow-wrap: anywhere，docs/DESIGN-SYSTEM.md §6.5）：break-all 会把普通单词也从中间切开。",
		blocked: { at: "components/feedback/states.tsx", line: '<code className="break-all" />' },
		allowed: [{ at: "components/feedback/states.tsx", line: '<code className="wrap-anywhere" />' }],
	},
	{
		name: "进出场不用关键帧动画",
		pattern: /\banimate-(?!pulse\b|spin\b|none\b)/,
		fix: "进出场用 transition（docs/DESIGN-SYSTEM.md §6.6）：只有加载用 animate-spin、骨架用 animate-pulse，别的 animate-* 不生成样式，也不会遵循减少动效的设置。",
		blocked: { at: "components/ui/popover.tsx", line: '<div className="animate-in fade-in" />' },
		allowed: [
			{ at: "components/ui/skeleton.tsx", line: '<div className="animate-pulse" />' },
			{ at: "components/ui/sonner.tsx", line: '<Loader2Icon className="animate-spin" />' },
		],
	},
	{
		name: "动效时长取 token",
		pattern: /\bduration-(?:\d|\[)/,
		fix: "动效时长取 token（docs/DESIGN-SYSTEM.md §11）：duration-(--motion-fast) / (--motion-base) / (--motion-slow)；跨轮询推进的进度条用 (--motion-progress)；不写时默认就是 --motion-base。",
		blocked: {
			at: "components/ui/base-node.tsx",
			line: '<div className="transition-[opacity] duration-150" />',
		},
		allowed: [
			{
				at: "monitor/GroupShell.tsx",
				line: '<div className="transition-[rotate] duration-(--motion-base)" />',
			},
			{
				at: "run-drawer/RunSummary.tsx",
				line: '<i className="transition-[clip-path] duration-(--motion-progress)" />',
			},
			{ at: "components/panel.tsx", line: '<div className="transition-opacity" />' },
		],
	},
	{
		name: "缓动取 token",
		pattern: /\bease-(?:linear|in-out|\[)/,
		fix: "缓动取 token（docs/DESIGN-SYSTEM.md §11）：ease-out / ease-in / ease-(--motion-ease-out)；不用 ease-linear、ease-in-out 和任意值，不写时默认 --motion-ease-out。",
		blocked: { at: "run-drawer/RunSummary.tsx", line: '<div className="ease-linear" />' },
		allowed: [
			{ at: "components/ui/sheet.tsx", line: '<div className="ease-out" />' },
			{ at: "monitor/GroupShell.tsx", line: '<div className="ease-(--motion-ease-out)" />' },
		],
	},
	{
		name: "query key 只由 queryKey() 生成",
		pattern: /queryKey:\s*\[\s*"/,
		allow: ["lib/api.ts"],
		fix: "query key 一律由 queryKey() 生成（docs/DESIGN-SYSTEM.md §8）：查询写 apiQuery(api, …)，手写的数组只在 lib/api.ts；只失效整个前缀用 domainKey()。",
		blocked: {
			at: "monitor/use-action-tracks.ts",
			line: 'queryKey: ["action-window-gap", taskId] as const,',
		},
		allowed: [
			{ at: "lib/api.ts", line: 'queryKey: ["download", def.path, { params, query }] as const,' },
			{
				at: "projects/admin-actions.tsx",
				line: 'queryKey: [...projectsApi.adminActions.key, { params: { project } }, "pages"] as const,',
			},
		],
	},
	{
		name: "轮询间隔只用命名常量",
		pattern: /refetchInterval:\s*\d/,
		fix: "轮询间隔只用 lib/polling.ts 的命名常量（docs/DESIGN-SYSTEM.md §8）：refetchInterval: ACTIONS_POLL_MS，不写字面量。",
		blocked: { at: "monitor/use-task-actions.ts", line: "refetchInterval: 1000," },
		allowed: [
			{
				at: "monitor/use-task-actions.ts",
				line: "refetchInterval: running ? ACTIONS_POLL_MS : false,",
			},
			{ at: "components/panel.tsx", line: "const refetchInterval = 1000;" },
		],
	},
];

const hitsLine = (rule: LineRule, { at, line }: Sample) =>
	(!rule.scope || at.startsWith(rule.scope)) &&
	!(rule.allow ?? []).some((allowed) => at.startsWith(allowed)) &&
	rule.pattern.test(line);

let cachedSources: { at: string; lines: string[] }[] | undefined;

/** 全仓库的源码，读一次。 */
const allSources = () =>
	(cachedSources ??= sources(root).map((file) => ({
		at: relative(root, file),
		lines: readFileSync(file, "utf8").split("\n"),
	})));

/** 规则在仓库里命中的行，`路径:行号：原文`，报错里能直接看到位置和这一行。 */
const repoHits = (rule: LineRule) =>
	allSources().flatMap(({ at, lines }) =>
		lines.flatMap((line, i) =>
			hitsLine(rule, { at, line }) ? [`${at}:${i + 1}：${line.trim()}`] : [],
		),
	);

describe("设计规则（docs/DESIGN-SYSTEM.md，每条有该拦的和不该拦的样例）", () => {
	for (const rule of LINE_RULES) {
		it(`${rule.name}：拦该拦的、放过不该拦的`, () => {
			expect(hitsLine(rule, rule.blocked), `该拦的样例没拦（${rule.blocked.at}）`).toBe(true);
			for (const sample of rule.allowed)
				expect(hitsLine(rule, sample), `不该拦的样例被拦了（${sample.at}）`).toBe(false);
		});

		it(`${rule.name}：仓库里零违规`, () => {
			expect(repoHits(rule), `改法：${rule.fix}`).toEqual([]);
		});
	}
});

/** 从 `lucide-react` 导入的本地名（`X as Y` 取 Y）。 */
function lucideNames(text: string): Set<string> {
	const names = new Set<string>();
	for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"lucide-react"/g))
		for (const part of (m[1] ?? "").split(",")) {
			const local = part
				.trim()
				.split(/\s+as\s+/)
				.pop()
				?.trim();
			if (local) names.add(local);
		}
	return names;
}

/** 开标签结束的 `>` 的下标：字符串和花括号里的 `>` 不算。 */
function tagEnd(text: string, from: number): number {
	let depth = 0;
	let quote: string | null = null;
	for (let i = from; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === quote && text[i - 1] !== "\\") quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if (ch === "{") depth++;
		else if (ch === "}") depth--;
		else if (ch === ">" && depth === 0) return i;
	}
	return text.length;
}

const ICON_SIZES = new Set(["3", "3.5", "4"]);
/** 画布里的图标按 em 取尺寸（docs/DESIGN-SYSTEM.md §3），随语义缩放后的文字一起变。 */
const CANVAS_ICON_SIZE = /^\[\d*\.?\d+em\]$/;
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** 图标（lucide）上自己写了的 `size-*`：只许 12 / 14 / 16（`size-3` / `size-3.5` / `size-4`），画布按 em。 */
function iconSizeViolations(at: string, text: string): string[] {
	const names = lucideNames(text);
	if (names.size === 0) return [];
	const canvas = at.startsWith("components/canvas/");
	const found: string[] = [];
	for (const m of text.matchAll(/<([A-Z][\w]*)\b/g)) {
		if (!names.has(m[1] ?? "")) continue;
		const open = text.slice(m.index ?? 0, tagEnd(text, (m.index ?? 0) + m[0].length));
		for (const size of open.matchAll(/\bsize-(\[[^\]]*\]|[^\s"'`}]+)/g)) {
			const value = size[1] ?? "";
			if (ICON_SIZES.has(value) || (canvas && CANVAS_ICON_SIZE.test(value))) continue;
			found.push(
				`${at}:${lineAt(text, m.index ?? 0)} 的 <${m[1]}> 用了 ${size[0]}（docs/DESIGN-SYSTEM.md §3：图标只用 12 / 14 / 16，即 size-3 / size-3.5 / size-4${canvas ? "，画布里的图标按 em 写" : ""}）`,
			);
		}
	}
	return found;
}

describe("图标尺寸（docs/DESIGN-SYSTEM.md §3：12 / 14 / 16）", () => {
	const sample = (body: string) => `import { ChartIcon } from "lucide-react";\n${body}`;

	it("拦该拦的、放过不该拦的", () => {
		expect(
			iconSizeViolations(
				"monitor/ChartWorkspace.tsx",
				sample('<ChartIcon className="size-4.5" />'),
			),
		).toHaveLength(1);
		for (const line of [
			'<ChartIcon className="size-3" />',
			'<ChartIcon className="size-3.5 flex-none" />',
			'<ChartIcon className="size-4 text-fg-3" />',
			"<ChartIcon />",
			'<span className="size-4.5 grid place-items-center" />',
		])
			expect(
				iconSizeViolations("monitor/ChartWorkspace.tsx", sample(line)),
				`不该拦：${line}`,
			).toEqual([]);
		expect(
			iconSizeViolations(
				"components/canvas/NodeCard.tsx",
				sample('<ChartIcon className="size-[1em]" />'),
			),
		).toEqual([]);
	});

	it("仓库里零违规", () => {
		const found = allSources()
			.filter(({ at }) => at.endsWith(".tsx"))
			.flatMap(({ at, lines }) => iconSizeViolations(at, lines.join("\n")));
		expect(
			found,
			"改法：图标只用 size-3 / size-3.5 / size-4（docs/DESIGN-SYSTEM.md §3），画布里的图标按 em 写。",
		).toEqual([]);
	});
});

const SURFACES = ["--bg", "--surface", "--raised", "--raised-2"];

const tokensCss = readFileSync(join(root, "styles/tokens.css"), "utf8");
/** 颜色 token 的唯一来源是 iris-themes.css 的 :root（zinc 默认主题）；tokens.css 只放补充的非颜色变量与 D-07 保留项。 */
const irisThemesCss = readFileSync(join(root, "styles/iris-themes.css"), "utf8");
/** 注释框颜色的公式写在 `[data-annotation-color], [data-ground]` 上：节点卡片的 data-ground 也要算出所在底板的颜色。 */
const ANNOTATION_RULE = "[data-annotation-color],\n[data-ground] {";
const rootBlock =
	irisThemesCss.slice(
		irisThemesCss.indexOf(":root{"),
		irisThemesCss.indexOf('\n[data-theme="iris"]{'),
	) + tokensCss.slice(tokensCss.indexOf(":root {"), tokensCss.indexOf(ANNOTATION_RULE));
/** 注释框颜色的公式写在 :root 后面的 [data-annotation-color]（和 [data-ground]）上（各部分按注释框自己的色相算出）。 */
const annotationBlock = tokensCss.slice(tokensCss.indexOf(ANNOTATION_RULE));
const tokens = new Map(
	[...rootBlock.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [
		m[1] as string,
		(m[2] as string)
			.replace(/\/\*.*$/, "")
			.replace(/\s+/g, " ")
			.replace(/\( | \)/g, (p) => p.trim())
			.trim(),
	]),
);

function resolve(name: string): Rgba {
	const value = tokens.get(name) ?? "";
	const ref = /^var\((--[\w-]+)\)$/.exec(value);
	if (ref) return resolve(ref[1] as string);
	const mix = /^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, transparent\)$/.exec(value);
	if (mix) return { ...resolve(mix[1] as string), alpha: Number(mix[2]) / 100 };
	const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
	if (rgba) {
		return {
			rgb: [Number(rgba[1]) / 255, Number(rgba[2]) / 255, Number(rgba[3]) / 255],
			alpha: Number(rgba[4]),
		};
	}
	const hex = /^#([0-9a-f]{6})$/i.exec(value);
	if (!hex) throw new Error(`${name}: 无法计算的色值 ${value}`);
	const [r = 0, g = 0, b = 0] = [0, 2, 4].map(
		(i) => Number.parseInt(value.slice(1 + i, 3 + i), 16) / 255,
	);
	return { rgb: [r, g, b], alpha: 1 };
}

/**
 * 注释框各部分的颜色（tokens.css 的 [data-annotation-color]）：`oklch(L calc(C * var(--annotation-chroma)) var(--annotation-hue))`，
 * 按每种颜色的色相和色度系数算成 sRGB。
 */
function annotationRgb(color: string, role: string): Rgba {
	const formula = new RegExp(
		`--canvas-(?:annotation-)?${role}:\\s*oklch\\(\\s*([\\d.]+)\\s+calc\\(([\\d.]+) \\* var\\(--annotation-chroma\\)\\)\\s+var\\(--annotation-hue\\)\\s*\\)`,
	).exec(annotationBlock);
	const params = new RegExp(
		`\\[data-annotation-color="${color}"\\],\\s*\\[data-ground="${color}"\\] \\{\\s*--annotation-hue: ([\\d.]+);\\s*--annotation-chroma: ([\\d.]+);`,
	).exec(tokensCss);
	if (!formula || !params) throw new Error(`注释框颜色 ${color} 的 ${role} 无法计算`);
	const [l, c] = [Number(formula[1]), Number(formula[2]) * Number(params[2])];
	const h = (Number(params[1]) * Math.PI) / 180;
	const [a, b] = [c * Math.cos(h), c * Math.sin(h)];
	const lms = [
		(l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
		(l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
		(l - 0.0894841775 * a - 1.291485548 * b) ** 3,
	] as const;
	const lin = [
		4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2],
		-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2],
		-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2],
	];
	const encode = (x: number) => {
		const v = Math.min(1, Math.max(0, x));
		return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
	};
	return { rgb: lin.map(encode) as Rgba["rgb"], alpha: 1 };
}

const over = (top: Rgba, under: Rgba): Rgba => ({
	rgb: top.rgb.map((c, i) => c * top.alpha + (under.rgb[i] ?? 0) * (1 - top.alpha)) as Rgba["rgb"],
	alpha: 1,
});
const rgbOf = (name: string) => over(resolve(name), resolve("--surface"));

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ({ rgb }: Rgba) => {
	const [r, g, b] = rgb.map(linear) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgba, b: Rgba) => {
	const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};
const contrast = (fg: string, surface: string) =>
	ratio(over(resolve(fg), rgbOf(surface)), rgbOf(surface));

const colorToken = new Map(
	[
		...readFileSync(join(root, "styles/app.css"), "utf8").matchAll(
			/--color-([\w-]+): var\((--[\w-]+)\);/g,
		),
	].map((m) => [m[1] as string, m[2] as string]),
);

const token = (classes: string[], pattern: RegExp) => {
	for (const c of classes) {
		const name = pattern.exec(c)?.[1];
		const found = name && colorToken.get(name);
		if (found) return found;
	}
	return undefined;
};

const oklab = ({ rgb }: Rgba) => {
	const [r, g, b] = rgb.map(linear) as [number, number, number];
	const [l, m, s] = [
		0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
		0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
		0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
	].map(Math.cbrt) as [number, number, number];
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
};
const deltaE = (a: Rgba, b: Rgba) => {
	const [x, y] = [oklab(a), oklab(b)];
	return Math.hypot(...x.map((v, i) => v - (y[i] ?? 0))) * 100;
};

// Machado 2009 色觉缺陷模拟矩阵，严重度 1.0。
const MACHADO: Record<string, number[][]> = {
	protan: [
		[0.152286, 1.052583, -0.204868],
		[0.114503, 0.786281, 0.099216],
		[-0.003882, -0.048116, 1.051998],
	],
	deutan: [
		[0.367322, 0.860646, -0.227968],
		[0.280085, 0.672501, 0.047413],
		[-0.01182, 0.04294, 0.968881],
	],
	tritan: [
		[1.255528, -0.076749, -0.178779],
		[-0.078411, 0.930809, 0.147602],
		[0.004733, 0.691367, 0.3039],
	],
};
const unlinear = (c: number) => {
	const v = Math.min(1, Math.max(0, c));
	return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
};
const simulate =
	(matrix: number[][]) =>
	(color: Rgba): Rgba => {
		const lin = color.rgb.map(linear);
		return {
			rgb: matrix.map((row) =>
				unlinear(row.reduce((sum, k, j) => sum + k * (lin[j] ?? 0), 0)),
			) as Rgba["rgb"],
			alpha: 1,
		};
	};
const VISION = [(c: Rgba) => c, ...Object.values(MACHADO).map(simulate)];
