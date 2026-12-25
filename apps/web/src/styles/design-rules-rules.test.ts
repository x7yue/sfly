import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";
import {
	contrast,
	countByFile,
	cssBlock,
	deltaE2000,
	detailOf,
	hitsLine,
	ICON_PX,
	ICON_SIZES,
	iconImportViolations,
	iconNames,
	iconSizeViolations,
	loopingIconMotionViolations,
	parseColor,
	type Rgba,
	ratchetViolations,
	readSources,
	scanRule,
	simulateCvd,
} from "./design-rules-support";

/**
 * 设计规则（docs/DESIGN-SYSTEM.md §1、§2、§3 的）「状态 / 对比度 / 语义色 / 禁用态 / 动效 / 图标」部分：
 * 与 design-rules.test.ts 同属 design-rules 一组；拆开以守住单文件 1000 行。
 * 对比度数值矩阵（WCAG 2.2 文本 / 非文本、CVD 色差）在 design-rules-themes.test.ts（单一深色主题，直接从 tokens.css 解析）。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const srcDir = join(webRoot, "src");
const stylesDir = join(srcDir, "styles");
const read = (path: string) => readFileSync(path, "utf8");
const sources = readSources(srcDir);
const appCss = read(join(stylesDir, "app.css"));
const tokensCss = read(join(stylesDir, "tokens.css"));
const tokens = cssBlock(tokensCss, ":root");

const scan = (pattern: RegExp, extra: Partial<Parameters<typeof scanRule>[0]> = {}) =>
	scanRule({ pattern, ...extra }, sources);

/** ratchet 断言：命中行按文件不超过登记行数，报错时附明细。 */
function expectRatchet(hits: string[], debt: Record<string, number>) {
	expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
}

/** tokens.css 的 :root 声明（去注释、压空白）。 */
function tokenDecl(name: string): string | undefined {
	const clean = tokens.replace(/\/\*[\s\S]*?\*\//g, "");
	return new RegExp(`(?:^|[\\s;])${name}\\s*:\\s*([^;]+);`).exec(clean)?.[1]?.trim();
}
function color(name: string): Rgba {
	const value = tokenDecl(`--${name}`);
	if (!value) throw new Error(`tokens.css 缺 --${name}`);
	return parseColor(value);
}
const hexOf = (name: string) =>
	`#${color(name)
		.rgb.map((c) =>
			Math.round(Math.min(1, Math.max(0, c)) * 255)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;

// ───────────────────────── 图表线（改⑦） ─────────────────────────

describe("改⑦ 图表线色：3 序列 --chart-1..3（docs/DESIGN-SYSTEM.md §2.1）", () => {
	const CHART_LINES = ["--chart-1", "--chart-2", "--chart-3"] as const;

	it("tokens.css 有 --chart-1..3（没有第 4 条）并在 app.css 映射成工具类", () => {
		for (const name of CHART_LINES) {
			expect(tokenDecl(name), name).toBeDefined();
			expect(appCss).toContain(`--color-${name.slice(2)}: var(${name});`);
		}
		expect(tokenDecl("--chart-4")).toBeUndefined();
		expect(appCss).not.toContain("--color-chart-4:");
	});

	it("图表线色在 background / card / surface-inset 上 ≥ 3:1，两两在 protan / deutan 下 ΔE2000 ≥ 10", () => {
		const low = CHART_LINES.flatMap((line) =>
			["background", "card", "surface-inset"].flatMap((s) =>
				contrast(color(line.slice(2)), color(s)) < 3 ? [`${line} on ${s}`] : [],
			),
		);
		expect(low).toEqual([]);
		const close = CHART_LINES.flatMap((a, i) =>
			CHART_LINES.slice(i + 1).flatMap((b) => {
				const worst = Math.min(
					...(["protan", "deutan"] as const).map((kind) =>
						deltaE2000(simulateCvd(hexOf(a.slice(2)), kind), simulateCvd(hexOf(b.slice(2)), kind)),
					),
				);
				return worst < 10 ? [`${a} / ${b} ΔE ${worst.toFixed(1)}`] : [];
			}),
		);
		expect(close).toEqual([]);
	});
});

// ───────────────────────── 对比度与按钮变体（改④⑤⑧⑨） ─────────────────────────

describe("改④⑤⑧⑨ 对比度规则的指针与按钮变体（数值矩阵在 design-rules-themes.test.ts）", () => {
	it("单一深色主题：tokens.css :root 有全部 shadcn 原生变量（含配对的前景色）", () => {
		for (const name of [
			"background",
			"foreground",
			"card",
			"card-foreground",
			"popover",
			"popover-foreground",
			"primary",
			"primary-foreground",
			"secondary",
			"secondary-foreground",
			"muted",
			"muted-foreground",
			"accent",
			"accent-foreground",
			"destructive",
			"destructive-foreground",
			"border",
			"input",
			"ring",
			"radius",
		]) {
			expect(tokenDecl(`--${name}`), `--${name}`).toBeDefined();
		}
		expect(tokensCss).toContain("color-scheme: dark");
		expect(tokensCss).not.toMatch(/\[data-theme=/);
	});

	it("改⑨ 危险操作用描边危险按钮（danger = border-danger bg-transparent text-danger，hover:bg-danger-bg），不是实心红", () => {
		const classes = buttonVariants({ variant: "danger" }).split(/\s+/);
		expect(classes).toContain("border-danger");
		expect(classes).toContain("bg-transparent");
		expect(classes).toContain("text-danger");
		expect(classes).toContain("hover:bg-danger-bg");
		// 危险文字在 background / card / popover 上 ≥ 4.5
		for (const s of ["background", "card", "popover"]) {
			expect(contrast(color("danger"), color(s)), `danger on ${s}`).toBeGreaterThanOrEqual(4.5);
		}
		// 反例夹具：实心危险主按钮（bg-danger 常驻）不算 outline danger
		expect(classes.some((c) => /^bg-danger$/.test(c))).toBe(false);
	});

	it("改⑨ 主按钮：bg-primary + text-primary-foreground，悬停 bg-primary/85，带顶边高光与按压回馈（vibedesign 001）", () => {
		const primary = buttonVariants({ variant: "primary" }).split(/\s+/);
		expect(primary).toContain("bg-primary");
		expect(primary).toContain("text-primary-foreground");
		expect(primary).toContain("hover:bg-primary/85");
		expect(primary).toContain("edge-top");
		expect(primary).toContain("active:not-disabled:translate-y-px");
		expect(primary).toContain("active:not-disabled:edge-pressed");
		// primary-foreground 在 primary 上 ≥ 4.5；悬停 primary/85 叠在 card 上 ≥ 4.5
		expect(contrast(color("primary-foreground"), color("primary"))).toBeGreaterThanOrEqual(4.5);
		const hoverBg: Rgba = { ...color("primary"), alpha: 0.85 };
		const card = color("card");
		const blended: Rgba = {
			rgb: hoverBg.rgb.map(
				(c, i) => c * hoverBg.alpha + (card.rgb[i] ?? 0) * (1 - hoverBg.alpha),
			) as [number, number, number],
			alpha: 1,
		};
		expect(contrast(color("primary-foreground"), blended)).toBeGreaterThanOrEqual(4.5);
		// 次按钮（默认变体）同样有顶边高光与按压回馈
		const secondary = buttonVariants({}).split(/\s+/);
		expect(secondary).toContain("edge-top");
		expect(secondary).toContain("border-border-strong");
		expect(secondary).toContain("bg-secondary");
		expect(secondary).toContain("hover:bg-muted");
	});

	it("改⑧ 文字选区是中性高亮（--selection），选中的正文 --foreground 在其上 ≥ 4.5（各表面叠色）", () => {
		for (const under of ["background", "card", "popover", "secondary", "muted", "surface-inset"]) {
			const selection: Rgba = { ...color("selection"), alpha: 1 };
			const merged = {
				rgb: selection.rgb.map((c, i) => c * 0.5 + (color(under).rgb[i] ?? 0) * 0.5) as [
					number,
					number,
					number,
				],
				alpha: 1,
			};
			expect(
				contrast(color("foreground"), merged),
				`foreground on selection/${under}`,
			).toBeGreaterThanOrEqual(4.5);
			expect(
				contrast(color("foreground"), color("selection")),
				`foreground on selection`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});
});

// ───────────────────────── 状态面积色（改⑯） ─────────────────────────

describe("改⑯ 状态面积色只用 -bg 胶囊底（旧 -fill / -soft / -line / -fg 已删除）", () => {
	const oldArea =
		/\b(?:bg|border|ring|text|fill|stroke|from|via|to|shadow|outline|divide|caret|accent|decoration)-(?:ok|warn|danger|signal|pending|skipped|stopped|cancelled)-(?:fill|soft|line|fg)\b/;

	it("源码里没有旧的状态 -fill / -soft / -line / -fg 工具类", () => {
		expect(scan(oldArea)).toEqual([]);
		// 反例夹具：状态面积色现在只用 -bg
		expect(oldArea.test('<div className="bg-ok-fill" />')).toBe(true);
		expect(oldArea.test('<div className="bg-ok-bg" />')).toBe(false);
		expect(oldArea.test('<div className="border-ok-line" />')).toBe(true);
		expect(oldArea.test('<div className="border-danger bg-danger-bg text-danger" />')).toBe(false);
	});
});

// ───────────────────────── 改⑭ shadcn 原生语义色 ─────────────────────────

describe("改⑭ 反转（docs/DESIGN-SYSTEM.md §2.1）：shadcn 原生变量是唯一真源；旧 Iris 名（--ui-accent 等）已删除", () => {
	it("tokens.css 定义原生 --background…--ring；--accent 是 shadcn 的中性悬停色（#1f2126），主操作色叫 --primary", () => {
		expect(tokenDecl("--accent")).toBe("#1f2126");
		expect(tokenDecl("--primary")).toMatch(/^#[0-9a-f]{6}$/i);
		// 旧 Iris 别名退役
		for (const retired of [
			"--bg",
			"--surface",
			"--raised",
			"--raised-2",
			"--sunk",
			"--fg-1",
			"--fg-2",
			"--fg-3",
			"--ui-accent",
			"--ui-accent-foreground",
			"--border-field",
			"--focus",
			"--accent-fg",
			"--accent-hover",
			"--wire",
			"--r-1",
			"--r-pill",
			"--ease-pop",
			"--dur-fast",
			"--dur-base",
		]) {
			expect(tokenDecl(retired), `tokens.css 仍含旧名 ${retired}`).toBeUndefined();
			expect(appCss, `app.css 仍映射 --color-${retired.slice(2)}`).not.toContain(
				`--color-${retired.slice(2)}:`,
			);
		}
		// app.css 的映射一一指向原生变量
		expect(appCss).toMatch(/--color-accent:\s*var\(--accent\);/);
		expect(appCss).toMatch(/--color-accent-foreground:\s*var\(--accent-foreground\);/);
		expect(appCss).toMatch(/--color-primary:\s*var\(--primary\);/);
		expect(appCss).not.toMatch(/--color-primary-fg:|--color-accent-fg:/);
		expect(appCss).not.toMatch(/--color-ui-accent:/);
	});

	it("源码里没有旧的 accent-fg / ui-accent 工具类；bg-accent 是 shadcn 中性悬停，bg-primary 是主操作色", () => {
		expect(
			scan(
				/\b(?:bg|text|border|ring|from|via|to|fill|stroke|divide|decoration|placeholder|caret|accent)-(?:accent-fg|ui-accent|ui-accent-foreground)(?![-\w])/,
			),
		).toEqual([]);
		expect(scan(/\btext-accent-foreground\b|\bbg-ui-accent\b/)).toEqual([]);
		// 反例夹具
		const old = /\b(?:bg|text|border|ring)-(?:accent-fg|ui-accent)(?![-\w])/;
		expect(old.test('<div className="text-accent-fg" />')).toBe(true);
		expect(old.test('<div className="bg-accent text-primary-foreground" />')).toBe(false);
	});
});

// ───────────────────────── 改⑲ 禁用态 ─────────────────────────

describe("改⑲ 禁用态不用 opacity-*：用 disabled-bg / disabled-fg 两个 token（disabled-border 已删除）", () => {
	const DISABLED_OPACITY = /disabled.*opacity-(?!0\b|100\b)\d+|opacity-(?!0\b|100\b)\d+.*disabled/;
	/** 已知违例：disabled:opacity-40 / aria-disabled:opacity-40 等 7 行（6 文件）→ Wave 3 迁到 disabled-* token。 */
	const DISABLED_OPACITY_DEBT: Record<string, number> = {
		"components/canvas/CanvasDock.tsx": 1,
		"focus/FocusList.tsx": 1,
		"monitor/AttemptTabs.tsx": 1,
		"monitor/BottomPanel.tsx": 2,
		"monitor/PanelTabTrigger.tsx": 1,
		"scenarios/ScenarioList.tsx": 1,
	};

	it("两个禁用态 token 在 tokens.css，app.css 映射成工具类；不再有 disabled-border", () => {
		for (const name of ["disabled-bg", "disabled-fg"]) {
			expect(tokenDecl(`--${name}`), name).toMatch(/^#[0-9a-f]{6}$/i);
			expect(appCss).toContain(`--color-${name}: var(--${name});`);
		}
		expect(tokenDecl("--disabled-border")).toBeUndefined();
		expect(appCss).not.toContain("--color-disabled-border:");
		expect(appDecl("--color-red-500")).toBeUndefined();
	});

	it("禁用文字 disabled-fg 在 disabled-bg 上 ≥ 4.5", () => {
		expect(contrast(color("disabled-fg"), color("disabled-bg"))).toBeGreaterThanOrEqual(4.5);
	});

	it("源码里不再新增 disabled + opacity-*（7 行已登记；新代码用 disabled-bg / disabled-fg）", () => {
		const hits = scan(DISABLED_OPACITY);
		expectRatchet(hits, DISABLED_OPACITY_DEBT);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(DISABLED_OPACITY_DEBT).sort());
		// 反例夹具
		expect(DISABLED_OPACITY.test('<Button className="disabled:opacity-40" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<Button className="disabled:opacity-0" />')).toBe(false);
		expect(
			DISABLED_OPACITY.test(
				'<Button className="disabled:bg-disabled-bg disabled:text-disabled-fg" />',
			),
		).toBe(false);
		expect(
			ratchetViolations(
				['monitor/New.tsx:1：<button className="disabled:opacity-40" />'],
				DISABLED_OPACITY_DEBT,
			),
		).toHaveLength(1);
	});
});

/** app.css 的 @theme inline 里某个 `--name: value;` 的值。 */
function appDecl(name: string): string | undefined {
	return new RegExp(`(?:^|[\\s;])${name}\\s*:\\s*([^;]+);`).exec(appCss)?.[1]?.trim();
}

// ───────────────────────── 修改：动效（改㉑㉒） ─────────────────────────

describe("改㉑ 动画：只允许 animate-pulse / spin / flow / breathe / ring / none；flow / breathe / ring 只给 running 元素", () => {
	const OTHER = /\banimate-(?!pulse\b|spin\b|flow\b|breathe\b|ring\b|none\b)/;
	const TOKEN_ANIM = /\banimate-(?:flow|breathe|ring)\b/;

	it("源码里没有其他 animate-*，也没有把 pulse-ring（状态脉冲）写在状态组件以外的新地方", () => {
		expect(scan(OTHER)).toEqual([]);
		const pulse = scan(/\bpulse-ring\b/);
		expect(pulse.filter((hit) => !hit.startsWith("components/status.tsx:"))).toHaveLength(1);
		expectRatchet(pulse, { "components/status.tsx": 1, "monitor/TimelineRows.tsx": 1 });
		expect(read(join(srcDir, "components", "status.tsx"))).toContain("pulse-ring");
	});

	it("flow / breathe / ring 只出现在 running 态元素上", () => {
		const tagLines = scan(TOKEN_ANIM);
		expect(tagLines).toEqual([]);
		expect(scan(TOKEN_ANIM).filter((hit) => !/\brunning\b/.test(hit))).toEqual([]);
		// 反例夹具
		expect(
			hitsLine(
				{ pattern: TOKEN_ANIM },
				{ at: "components/x.tsx", line: '<div className="animate-flow" />' },
			),
		).toBe(true);
	});

	it("任意 [animation:…] 只在 FlowEdge 的运行中连线流动（1 行，running 态）", () => {
		const arb = scan(/\[animation:/);
		expectRatchet(arb, { "components/canvas/FlowEdge.tsx": 1 });
		expect(arb.filter((hit) => /edge-flow/.test(hit) && !/\brunning\b/.test(hit))).toEqual([]);
		const flow = arb.find((hit) => /edge-flow/.test(hit));
		expect(flow).toContain("[animation:edge-flow_var(--dur-flow)_linear_infinite]");
		expect(flow).toContain("motion-safe:");
		expect(flow).toContain("edge-anim");
		// 反例夹具：用 fake 行测 ratchet（不碰 readSources 的真实数据）
		const line = (n: number) =>
			`components/canvas/FlowEdge.tsx:${n}：<div className="[animation:x]" />`;
		expect(ratchetViolations([line(1)], { "components/canvas/FlowEdge.tsx": 1 })).toEqual([]);
		expect(
			ratchetViolations([line(1), line(2)], { "components/canvas/FlowEdge.tsx": 1 }),
		).toHaveLength(1);
	});

	it("app.css 定义 keyframes（edge-flow / status-pulse）与 prefers-reduced-motion: no-preference 下的 pulse-ring", () => {
		expect(appCss).toContain("@keyframes edge-flow");
		expect(appCss).toContain("@keyframes status-pulse");
		expect(appCss).toMatch(/@keyframes edge-flow\s*\{\s*to\s*\{\s*stroke-dashoffset:\s*-12;/);
		expect(cssBlock(appCss, "@utility pulse-ring")).toContain(
			"prefers-reduced-motion: no-preference",
		);
	});
});

describe("改㉒ 动效时长与缓动：duration 只用 --dur-1..5 / flow / breathe；ease 只用 out / out-strong / in / in-out / overshoot；linear 只给 flow", () => {
	const DURATION_OK = /^(?:\(--dur-(?:1|2|3|4|5|flow|breathe)\)|(?:1|2|3|4|5|flow|breathe))!?$/;
	const EASE_OK = /^(?:out|out-strong|in|in-out|overshoot|linear)!?$/;

	it("tokens.css 有 --dur-1..5 / flow / breathe 与 --ease-*；app.css 默认时长 --dur-3、默认缓动 ease-out", () => {
		const durations: [string, string][] = [
			["--dur-1", "120ms"],
			["--dur-2", "160ms"],
			["--dur-3", "200ms"],
			["--dur-4", "240ms"],
			["--dur-5", "320ms"],
			["--dur-flow", "900ms"],
			["--dur-breathe", "2000ms"],
		];
		for (const [name, value] of durations) {
			expect(tokenDecl(name), name).toBe(value);
		}
		for (const name of [
			"--ease-out",
			"--ease-out-strong",
			"--ease-in",
			"--ease-in-out",
			"--ease-overshoot",
		]) {
			expect(tokenDecl(name), name).toMatch(/^cubic-bezier\(/);
		}
		expect(appDecl("--default-transition-duration")).toBe("var(--dur-3)");
		expect(appDecl("--default-transition-timing-function")).toBe("var(--ease-out)");
		for (const e of ["out", "out-strong", "in", "in-out", "overshoot"])
			expect(appDecl(`--ease-${e}`)).toBe(`var(--ease-${e})`);
	});

	it("源码里的 duration-* 都是允许的 token 名（没有数字时长、任意值或旧名）", () => {
		const bad = scan(/\bduration-([^\s"'`]+)/).filter((hit) => {
			const m = /\bduration-([^\s"'`]+)/.exec(hit);
			return !DURATION_OK.test(m?.[1] ?? "");
		});
		expect(bad).toEqual([]);
		const used = new Set(
			sources.flatMap(({ lines }) =>
				lines.flatMap((line) =>
					[...line.matchAll(/\bduration-([^\s"'`]+)/g)].map((m) => m[1] ?? ""),
				),
			),
		);
		expect([...used].sort()).toEqual([
			"(--dur-1)",
			"(--dur-2)",
			"(--dur-3)",
			"(--dur-3)!",
			"(--dur-flow)",
		]);
		// 反例夹具
		expect(DURATION_OK.test("150")).toBe(false);
		expect(DURATION_OK.test("[2s]")).toBe(false);
		expect(DURATION_OK.test("(--dur-fast)")).toBe(false);
		expect(DURATION_OK.test("(--dur-base)")).toBe(false);
		expect(DURATION_OK.test("(--dur-1)")).toBe(true);
		expect(DURATION_OK.test("(--dur-3)!")).toBe(true);
	});

	it("ease 只允许 out / out-strong / in / in-out / overshoot；ease-in 只用于退场（data-ending-style），ease-linear 只给 flow", () => {
		const odd =
			/(?:^|[\s"':])ease-(?!out\b|out-strong\b|in(?!-)\b|in-out\b|overshoot\b|linear\b)[^\s"'`]+/;
		expect(scan(odd)).toEqual([]);
		// ease-in 只出现在 overlay.ts 的 PMOTION 退场（120ms ease-in，vibedesign popover-origin）
		const easeIn = scan(/\bease-in\b/).filter((hit) => !/^[^：]+：\s*(?:\*|\/\/|\/\*)/.test(hit));
		expectRatchet(easeIn, { "components/ui/overlay.ts": 3 });
		for (const hit of easeIn) expect(hit).toContain("data-ending-style:ease-in");
		// 夹具
		expect(odd.test('<div className="ease-in-out" />')).toBe(false);
		expect(odd.test('<div className="ease-out" />')).toBe(false);
		expect(odd.test('<div className="ease-out-strong" />')).toBe(false);
		expect(odd.test('<div className="ease-[cubic-bezier(0.2,0,0,1)]" />')).toBe(true);
		expect(odd.test('<div className="ease-pop" />')).toBe(true);
		expect(scan(/\bease-linear\b/)).toEqual([]);
		expect(EASE_OK.test("pop")).toBe(false);
		expect(EASE_OK.test("out")).toBe(true);
		expect(EASE_OK.test("out-strong")).toBe(true);
		expect(EASE_OK.test("in")).toBe(true);
		expect(EASE_OK.test("out!")).toBe(true);
		// 唯一允许的 linear 是 flow 动画的 [animation:…_linear_…]，在 FlowEdge 的 1 行任意值里
		expect(scan(/\[animation:[^\]]*_linear_/).length).toBe(1);
	});
});

// ───────────────────────── 改㉓ 图标 ─────────────────────────

describe("改㉓ 图标只用 12（仅状态胶囊与 kbd）/ 16 / 20 / 24（size-3 / 4 / 5 / 6）；画布按 em；只有一个入口", () => {
	const withImport = (body: string) =>
		`import { FlagIcon, X as CrossIcon, WorkflowIcon as Flow } from "@/components/ui/icon";\n${body}`;
	const all = (check: (at: string, text: string) => string[]) =>
		sources.flatMap(({ at, lines }) => check(at, lines.join("\n")));

	it("允许的尺寸集合：4 个像素数对应 4 个 size-* 名字", () => {
		expect([...ICON_PX]).toEqual([12, 16, 20, 24]);
		expect([...ICON_SIZES]).toEqual(["3", "4", "5", "6"]);
	});

	it("尺寸检查按 JSX 解析图标标签：该拦的拦、该放的放", () => {
		const mock = (at: string, body: string) => iconSizeViolations(at, withImport(body));
		for (const ok of [
			"<FlagIcon />",
			'<CrossIcon className="size-4" />',
			'<FlagIcon className="size-5" />',
			'<FlagIcon className="size-6" />',
			'<FlagIcon className="size-full" />',
			"<FlagIcon width={16} height={16} />",
			"<FlagIcon size={24} />",
			// 不是图标入口导出的组件不管
			'<MyThing className="size-3.5" />',
		])
			expect(mock("monitor/A.tsx", ok), ok).toEqual([]);
		for (const bad of [
			'<FlagIcon className="size-3" />',
			'<CrossIcon className="size-3.5" />',
			'<FlagIcon className="size-2.75" />',
			'<FlagIcon className="size-4.5" />',
			'<FlagIcon className="size-7" />',
			'<FlagIcon className="size-[1.15em]" />',
			"<FlagIcon width={18} />",
			"<FlagIcon size={12} />",
		])
			expect(mock("monitor/A.tsx", bad), bad).toHaveLength(1);
		// 12px 只给状态胶囊和 kbd；画布里的图标按 em 写
		expect(mock("components/status.tsx", '<FlagIcon className="size-3" />')).toEqual([]);
		expect(mock("components/ui/kbd.tsx", '<FlagIcon className="size-3" />')).toEqual([]);
		expect(mock("components/canvas/A.tsx", '<FlagIcon className="size-[1.15em]" />')).toEqual([]);
	});

	it("iconNames：从图标入口的 import 里取本地名与导出名（支持 as 改名，不算类型）", () => {
		const names = iconNames(
			'import { CheckIcon, type IconComponent, XIcon as CloseIcon } from "@/components/ui/icon";',
		);
		expect([...names]).toEqual([
			["CheckIcon", "CheckIcon"],
			["CloseIcon", "XIcon"],
		]);
	});

	it("入口检查：lucide-react 哪里都拦，kubai-icons-react 只放行 components/ui/icon.tsx", () => {
		const lucide = 'import { Search } from "lucide-react";';
		const kubai = 'import { Search } from "kubai-icons-react/line";';
		expect(iconImportViolations("monitor/A.tsx", lucide)).toHaveLength(1);
		expect(iconImportViolations("components/ui/icon.tsx", lucide)).toHaveLength(1);
		expect(iconImportViolations("monitor/A.tsx", kubai)).toHaveLength(1);
		expect(iconImportViolations("monitor/A.tsx", 'import("kubai-icons-react")')).toHaveLength(1);
		expect(iconImportViolations("components/ui/icon.tsx", kubai)).toEqual([]);
	});

	it("循环图标不许开动效（改名导入也认得），别的图标可以", () => {
		const mock = (body: string) => loopingIconMotionViolations("monitor/A.tsx", withImport(body));
		expect(mock('<Flow trigger="auto" />')).toHaveLength(1);
		expect(mock('<Flow className="size-4" trigger={on ? "parent" : "none"} />')).toHaveLength(1);
		expect(mock('<Flow trigger="none" />')).toEqual([]);
		expect(mock("<Flow />")).toEqual([]);
		expect(mock('<FlagIcon trigger="auto" />')).toEqual([]);
	});

	it("仓库扫描：尺寸、入口、循环动效都没有违规", () => {
		expect(all(iconSizeViolations)).toEqual([]);
		expect(all(iconImportViolations)).toEqual([]);
		expect(all(loopingIconMotionViolations)).toEqual([]);
		// 自检：扫描确实认得图标（不是空跑）
		expect(scan(/from "@\/components\/ui\/icon"/).length).toBeGreaterThan(50);
	});
});
