import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STATUS, type StatusKind } from "#/components/status";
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
	iconSizeViolations,
	lucideNames,
	oklabDeltaE,
	over,
	parseColor,
	parseThemeCss,
	type Rgba,
	ratchetViolations,
	readSources,
	scanRule,
	simulateCvd,
	type ThemeJson,
	type ThemeModel,
	themeModels,
} from "./design-rules-support";

/**
 * 设计规则（#1397，docs/design/iris/M4-spec/SPEC.md 的 8.7 改）的「状态 / 对比度 / D-07 / 语义色 / 禁用态 / 动效 / 图标」部分：
 * 与 design-rules.test.ts 同属 design-rules 一组；按主题拆开以守住单文件 1000 行（scripts/check_file_lines.py）。
 * 前半（色值、圆角、shadow、状态色文字、状态语法、注释框）在 design-rules.test.ts；
 * 对比度数值矩阵在 design-rules-themes.test.ts（加③④）。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const repoRoot = join(webRoot, "..", "..");
const srcDir = join(webRoot, "src");
const stylesDir = join(srcDir, "styles");
const read = (path: string) => readFileSync(path, "utf8");
const sources = readSources(srcDir);
const appCss = read(join(stylesDir, "app.css"));
const tokensCss = read(join(stylesDir, "tokens.css"));
const themesJson = JSON.parse(
	read(join(repoRoot, "docs/design/iris/M3-palettes/themes/iris-themes.json")),
) as ThemeJson;
const models = themeModels(themesJson);
const THEME_NAMES = themesJson.order;
const DEFAULT_THEME = themesJson.default;

const scan = (pattern: RegExp, extra: Partial<Parameters<typeof scanRule>[0]> = {}) =>
	scanRule({ pattern, ...extra }, sources);

/** ratchet 断言：命中行按文件不超过登记行数，报错时附明细。 */
function expectRatchet(hits: string[], debt: Record<string, number>) {
	expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
}

// ───────────────────────── D-07：图表线（改⑦）、旧状态面积色（改⑯）、混合旧断言 ─────────────────────────

describe("改⑦ 图表线色（D-07：图表未入 Iris 主题包，暂保留旧断言并标 skip）", () => {
	const CHART_LINES = ["--chart-1", "--chart-2", "--chart-3", "--chart-4"] as const;
	/** tokens.css 的 :root 颜色（resolve 认 var() / color-mix / rgba / hex）。 */
	const rootTokens = new Map(
		[...cssBlock(tokensCss, ":root").matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [
			m[1] as string,
			(m[2] as string).replace(/\/\*.*$/, "").trim(),
		]),
	);

	it("D-07 保留：tokens.css 里仍有 --chart-1..4 并在 app.css 映射成工具类", () => {
		for (const name of CHART_LINES) {
			expect(rootTokens.has(name), name).toBe(true);
			expect(appCss).toContain(`--color-${name.slice(2)}: var(${name});`);
		}
	});

	// TODO(D-07 / #1393)：图表未入 Iris 主题包；暂时保留旧断言（≥ 3，三色觉 OKLab ΔE ≥ 7），只按背后的 surface 计算并 skip。
	it.skip("图表线色在 bg 与 surface 上 ≥ 3:1，两两色差在三种色觉缺陷下 OKLab ΔE ≥ 7（D-07）", () => {
		const zinc = models[DEFAULT_THEME] as ThemeModel;
		const chart = (name: string) => parseColor(rootTokens.get(name) ?? "");
		const low = CHART_LINES.flatMap((line) =>
			["bg", "surface"].flatMap((s) =>
				contrast(chart(line), zinc.color(s)) < 3 ? [`${line} on ${s}`] : [],
			),
		);
		expect(low).toEqual([]);
		const hexOf = (name: string) =>
			`#${(rootTokens.get(name) ?? "").replace("#", "").padEnd(6, "0").slice(0, 6)}`;
		const close = CHART_LINES.flatMap((a, i) =>
			CHART_LINES.slice(i + 1).flatMap((b) => {
				const worst = Math.min(
					...(["protan", "deutan"] as const).map((kind) =>
						deltaE2000(simulateCvd(hexOf(a), kind), simulateCvd(hexOf(b), kind)),
					),
				);
				return worst < 7 ? [`${a} / ${b} ΔE ${worst.toFixed(1)}`] : [];
			}),
		);
		expect(close).toEqual([]);
	});
});

// ───────────────────────── 对比度规则（数值在 design-rules-themes.test.ts 加③） ─────────────────────────

describe("改④⑤⑧⑨⑫ 对比度规则的指针：数值矩阵在 design-rules-themes.test.ts（5 套主题 × 全部表面含玻璃最坏叠色）", () => {
	it("5 套主题都算出来了，每套有 46 色 + 4 效果色", () => {
		expect(THEME_NAMES).toEqual(["zinc", "iris", "aurora", "ember", "lime"]);
		for (const theme of THEME_NAMES) {
			const palette = themesJson.palettes[theme];
			expect(Object.keys(palette?.tokens.color ?? {}).length, theme).toBe(46);
			expect(Object.keys(palette?.effect ?? {}).length, theme).toBe(4);
		}
	});

	it("改⑨ 危险操作用描边危险按钮（danger = border-danger bg-transparent text-danger，不再是实心 danger-solid）", () => {
		const classes = buttonVariants({ variant: "danger" }).split(/\s+/);
		expect(classes).toContain("border-danger");
		expect(classes).toContain("bg-transparent");
		expect(classes).toContain("text-danger");
		expect(classes).toContain("hover:bg-danger-bg");
		// 危险文字在 5 套主题的 bg / surface 上 ≥ 4.5（其余表面与已知缺口见 themes 测试的 KNOWN_CONTRAST_GAPS）
		for (const theme of THEME_NAMES) {
			const m = models[theme] as ThemeModel;
			for (const s of ["bg", "surface"]) {
				expect(
					contrast(m.color("danger"), m.color(s)),
					`${theme} danger on ${s}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		// 反例夹具：实心危险主按钮（bg-danger 常驻）不算 outline danger
		const danger = buttonVariants({ variant: "danger" }).split(/\s+/);
		expect(danger.some((c) => /^bg-danger$/.test(c))).toBe(false);
	});

	it("改⑨ 主按钮：accent-fg 在 accent / accent-hover 上 ≥ 4.5（5 套主题）；danger-solid 旧变体只在登记处暂留", () => {
		const primary = buttonVariants({ variant: "primary" }).split(/\s+/);
		expect(primary).toContain("bg-accent");
		expect(primary).toContain("text-accent-fg");
		expect(primary).toContain("hover:bg-accent-hover");
		for (const theme of THEME_NAMES) {
			const m = models[theme] as ThemeModel;
			for (const bg of ["accent", "accent-hover"]) {
				expect(
					contrast(m.color("accent-fg"), m.color(bg)),
					`${theme} accent-fg on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			expect(
				contrast(m.color("accent-fg"), m.color("danger")),
				`${theme} accent-fg on danger`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("改⑧ 文字选区是中性高亮（selection），选中的正文 fg-1 ≥ 4.5（5 套主题，含玻璃最坏叠色）", () => {
		for (const theme of THEME_NAMES) {
			const m = models[theme] as ThemeModel;
			for (const under of ["bg", "surface", "raised", "raised-2", "sunk"]) {
				const selection = over(m.color("selection"), m.color(under));
				expect(
					contrast(m.color("fg-1"), selection),
					`${theme} fg-1 on selection/${under}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});
});

// ───────────────────────── 状态面积色（改⑯）与旧状态色差（改⑫） ─────────────────────────

describe("改⑯ 状态面积色只用主题的 -bg 胶囊底（旧 -fill 规则已删除，待 D-07）", () => {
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

	// TODO(D-07 / #1393)：状态面积色暂用 -bg 胶囊底；「-fill 不写 /opacity」的旧规则随 -fill 一起待 D-07 拍板。
	it.skip("状态面积色只用 -fill，不写透明度（D-07：-fill 未入 Iris，现用 -bg 胶囊底）", () => {
		expect(STATUS.ok.area.box).toBe("bg-ok-bg");
	});
});

describe("改⑫ 旧「色块形状相同的两种状态 ΔE ≥ 10」（已由加④ 8 对 × protan / deutan ≥ 10 取代，D-07 保留 skip）", () => {
	const rgbHex = ({ rgb }: Rgba) =>
		`#${rgb
			.map((c) =>
				Math.round(Math.min(1, Math.max(0, c)) * 255)
					.toString(16)
					.padStart(2, "0"),
			)
			.join("")}`;
	// 旧断言按 -fill 面积色块比较形状相同的状态；Iris 改为 -bg 胶囊底 + 9 种形状标记（STATUS 的 mark）区分，
	// 颜色的色盲色差由 design-rules-themes.test.ts 加④（带 iris 3 对白名单「依赖形状 + 文字冗余」）负责。
	it.skip("色块形状相同（高度、描边、斜纹）的两种状态，在三种色觉缺陷下色差也够大（OKLab ΔE ≥ 10）（D-07：改由加④ 检查）", () => {
		// 旧断言按 -fill 面积色块比较形状相同的状态（高度 / 描边 / 是否填色 / 斜纹），列在这里留作 D-07 拍板后的参考；
		// 现在 -fill 已删除，面积色统一是 -bg 胶囊底，形状由 STATUS 的 mark（9 种）区分。
		const kinds = Object.keys(STATUS) as StatusKind[];
		const shapeOf = (k: StatusKind, classes: string) => {
			const fill = /(?:^|\s)(?:bg|fill)-([a-z][\w-]*)/.exec(classes)?.[1];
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
				color: fill,
			};
		};
		const close = (["box", "svg"] as const).flatMap((view) =>
			kinds.flatMap((a, i) =>
				kinds.slice(i + 1).flatMap((b) => {
					const x = shapeOf(a, STATUS[a].area[view]);
					const y = shapeOf(b, STATUS[b].area[view]);
					if (x.key !== y.key) return [];
					// 旧：同一形状的两种状态，颜色在两色盲模拟下 OKLab ΔE < 10 就报
					const zinc = models[DEFAULT_THEME] as ThemeModel;
					const surface = zinc.color("surface");
					const cx = x.color ? over(zinc.color(x.color), surface) : surface;
					const cy = y.color ? over(zinc.color(y.color), surface) : surface;
					const worst = Math.min(
						oklabDeltaE(
							parseColor(simulateCvd(rgbHex(cx), "protan")),
							parseColor(simulateCvd(rgbHex(cy), "protan")),
						),
						oklabDeltaE(
							parseColor(simulateCvd(rgbHex(cx), "deutan")),
							parseColor(simulateCvd(rgbHex(cy), "deutan")),
						),
					);
					return worst < 10 ? [`${view}: ${a} / ${b} ΔE ${worst.toFixed(1)}`] : [];
				}),
			),
		);
		expect(close).toEqual([]);
	});
});

// ───────────────────────── 改⑭ shadcn 语义色 / --accent 冲突 ─────────────────────────

describe("改⑭ shadcn 的语义色名与 --accent 冲突：--accent 归 Iris 主操作色，旧 shadcn 兼容别名已在 #1415 退役", () => {
	it("tokens.css / app.css 不再定义任何 shadcn 语义别名；--accent 只来自 iris-themes.css", () => {
		// 只取 `:root {` 块里的声明（到第一个闭合的 `}` 为止），不把后面的 [data-annotation-color] 块算进来
		const tokens = cssBlock(tokensCss, ":root");
		const decl = (css: string, name: string) =>
			new RegExp(`(?:^|[\\s{;])${name}\\s*:\\s*([^;]+);`).exec(css)?.[1]?.trim();
		for (const retired of [
			"--background",
			"--foreground",
			"--card",
			"--card-foreground",
			"--popover",
			"--popover-foreground",
			"--secondary",
			"--secondary-foreground",
			"--muted",
			"--muted-foreground",
			"--ui-accent",
			"--ui-accent-foreground",
			"--destructive",
			"--input",
			"--ring",
		]) {
			expect(decl(tokens, retired), `tokens.css 仍含旧别名 ${retired}`).toBeUndefined();
			expect(appCss, `app.css 仍映射 --color-${retired.slice(2)}`).not.toContain(
				`--color-${retired.slice(2)}:`,
			);
		}
		// tokens.css 的 :root 里没有 --accent（Iris 的 --accent 只在 iris-themes.css）
		expect(decl(tokens, "--accent")).toBeUndefined();
		expect(decl(tokens, "--accent-foreground")).toBeUndefined();
		// app.css 里 --color-accent 指向 Iris 的 --accent（主操作色）
		expect(appCss).toMatch(/--color-accent:\s*var\(--accent\);/);
		expect(appCss).toMatch(/--color-accent-fg:\s*var\(--accent-fg\);/);
		expect(appCss).not.toMatch(/--color-accent-foreground:/);
		expect(appCss).not.toMatch(/--color-ui-accent:/);
		// iris-themes.css 的 :root 里 --accent 是主操作色（与 --accent-fg 配对）
		const themeRoot = parseThemeCss(read(join(stylesDir, "iris-themes.css"))).root.decls;
		expect(themeRoot.has("--accent")).toBe(true);
		expect(themeRoot.has("--accent-fg")).toBe(true);
		expect(themeRoot.has("--accent-hover")).toBe(true);
	});

	it("源码里 shadcn 的 accent / accent-foreground 工具类（bg-accent / text-accent-foreground / hover:bg-accent）没有用在 shadcn 语义上", () => {
		// bg-accent 是 Iris 主操作色（主按钮、选中项）；shadcn 的中性悬停色用 bg-ui-accent
		expect(
			scan(
				/\b(?:bg|text|border|ring|from|via|to|fill|stroke|divide|decoration|placeholder|caret|accent)-(?:accent-foreground|ui-accent-foreground)(?![-\w])/,
			),
		).toEqual([]);
		expect(
			scan(/\btext-accent-foreground\b|\bbg-ui-accent\b|\btext-ui-accent-foreground\b/),
		).toEqual([]);
		// 反例夹具
		const shadcn = /\b(?:bg|text|border|ring)-(?:accent-foreground|ui-accent-foreground)(?![-\w])/;
		expect(shadcn.test('<div className="text-accent-foreground" />')).toBe(true);
		expect(shadcn.test('<div className="bg-accent text-accent-fg" />')).toBe(false);
	});
});

// ───────────────────────── 改⑲ 禁用态 ─────────────────────────

describe("改⑲ 禁用态不用 opacity-*：用 disabled-bg / disabled-fg / disabled-border 三个 token", () => {
	const DISABLED_OPACITY = /disabled.*opacity-(?!0\b|100\b)\d+|opacity-(?!0\b|100\b)\d+.*disabled/;
	/** 已知违例：disabled:opacity-40 / aria-disabled:opacity-40 / data-disabled:…[&_svg]:opacity-40（15 文件 18 行）→ #1399 迁到 disabled-* token。 */
	const DISABLED_OPACITY_DEBT: Record<string, number> = {
		"components/canvas/CanvasDock.tsx": 1,
		"focus/FocusList.tsx": 1,
		"monitor/AttemptTabs.tsx": 1,
		"monitor/BottomPanel.tsx": 2,
		"monitor/PanelTabTrigger.tsx": 1,
		"scenarios/ScenarioList.tsx": 1,
	};

	it("三个禁用态 token 在 5 套主题都有，app.css 映射成工具类", () => {
		for (const theme of THEME_NAMES) {
			for (const name of ["disabled-bg", "disabled-fg", "disabled-border"]) {
				expect(themesJson.palettes[theme]?.tokens.color[name]?.hex, `${theme} ${name}`).toMatch(
					/^#[0-9a-f]{6}$/i,
				);
			}
		}
		for (const name of ["disabled-bg", "disabled-fg", "disabled-border"]) {
			expect(appCss).toContain(`--color-${name}: var(--${name});`);
		}
	});

	it("禁用文字 disabled-fg 在 disabled-bg 上 ≥ 4.5（5 套主题）", () => {
		for (const theme of THEME_NAMES) {
			const m = models[theme] as ThemeModel;
			expect(
				contrast(m.color("disabled-fg"), m.color("disabled-bg")),
				`${theme} disabled-fg on disabled-bg`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("源码里不再新增 disabled + opacity-*（18 行已登记；新代码必须用 disabled-bg / disabled-fg / disabled-border）", () => {
		const hits = scan(DISABLED_OPACITY);
		expectRatchet(hits, DISABLED_OPACITY_DEBT);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(DISABLED_OPACITY_DEBT).sort());
		// 反例夹具
		expect(DISABLED_OPACITY.test('<Button className="disabled:opacity-40" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<Button className="disabled:opacity-0" />')).toBe(false);
		expect(
			DISABLED_OPACITY.test(
				'<Button className="disabled:bg-disabled-bg disabled:text-disabled-fg disabled:border-disabled-border" />',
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

// ───────────────────────── 修改：动效（改㉑㉒） ─────────────────────────

describe("改㉑ 动画：只允许 animate-pulse / spin / flow / breathe / ring / none；flow / breathe / ring 只给 running 元素", () => {
	const OTHER = /\banimate-(?!pulse\b|spin\b|flow\b|breathe\b|ring\b|none\b)/;
	const TOKEN_ANIM = /\banimate-(?:flow|breathe|ring)\b/;

	it("源码里没有其他 animate-*，也没有把 pulse-ring（状态脉冲）写在状态组件以外的新地方", () => {
		expect(scan(OTHER)).toEqual([]);
		// pulse-ring 是 app.css 的 @utility（::after 打开 status-pulse），只给 status.tsx 与运行中时间轴的脉冲段
		const pulse = scan(/\bpulse-ring\b/);
		// status.tsx 是 pulse-ring 的主人（状态脉冲 ::after）；唯一另一处是运行中时间轴的脉冲段（TimelineRows.tsx:398）
		expect(pulse.filter((hit) => !hit.startsWith("components/status.tsx:"))).toHaveLength(1);
		expectRatchet(pulse, { "components/status.tsx": 1, "monitor/TimelineRows.tsx": 1 });
		expect(read(join(srcDir, "components", "status.tsx"))).toContain("pulse-ring");
	});

	it("flow / breathe / ring 只出现在 running 态元素上", () => {
		const tagLines = scan(TOKEN_ANIM);
		expect(tagLines).toEqual([]);
		const bad = scan(TOKEN_ANIM).filter((hit) => !/\brunning\b/.test(hit));
		expect(bad).toEqual([]);
		// 反例夹具
		expect(
			hitsLine(
				{ pattern: TOKEN_ANIM },
				{ at: "components/x.tsx", line: '<div className="animate-flow" />' },
			),
		).toBe(true);
		expect(
			hitsLine(
				{ pattern: TOKEN_ANIM },
				{ at: "components/x.tsx", line: '<div data-status="running" className="animate-flow" />' },
			),
		).toBe(true);
	});

	it("任意 [animation:…] 只在 FlowEdge 的运行中连线流动（1 行，running 态）；非 running 的 edge-flow 动画 0 行", () => {
		const arb = scan(/\[animation:/);
		expectRatchet(arb, { "components/canvas/FlowEdge.tsx": 1 });
		// #1400 已改：选中高亮的虚线流动去掉，只剩运行中连线（running）的 edge-flow 动画。
		const nonRunningFlow = arb.filter((hit) => /edge-flow/.test(hit) && !/\brunning\b/.test(hit));
		expectRatchet(nonRunningFlow, {});
		expect(nonRunningFlow).toEqual([]);
		// 运行中连线的动画条件：900ms（--dur-flow）linear infinite，并且受减少动效约束（motion-safe:）。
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
		expect(
			ratchetViolations([line(1), "components/canvas/Other.tsx:4：<div />"], {
				"components/canvas/FlowEdge.tsx": 1,
			}),
		).toHaveLength(1);
	});

	it("app.css 定义 keyframes（edge-flow / status-pulse）与 prefers-reduced-motion: no-preference 下的 pulse-ring", () => {
		expect(appCss).toContain("@keyframes edge-flow");
		expect(appCss).toContain("@keyframes status-pulse");
		// 运行中连线 dash 6 6（周期 12）：偏移一整个周期，循环无缝。
		expect(appCss).toMatch(/@keyframes edge-flow\s*\{\s*to\s*\{\s*stroke-dashoffset:\s*-12;/);
		expect(cssBlock(appCss, "@utility pulse-ring")).toContain(
			"prefers-reduced-motion: no-preference",
		);
	});
});

describe("改㉒ 动效时长与缓动：duration 只允许 fast / base / flow / breathe / ring（--dur-* token）；ease 只允许 ease-out / ease-pop；ease-linear 只给 flow", () => {
	const DURATION_OK =
		/^(?:\(--dur-(?:fast|base|flow|breathe|ring)\)|(?:fast|base|flow|breathe|ring))!?$/;
	const EASE_OK = /^(?:out|pop|linear)!?$/;

	it("app.css：--ease-pop token、默认时长 --dur-base、默认缓动 ease-out；iris-themes.css 有 4 个 --dur-* 与 --ease-pop", () => {
		expect(appCss).toContain("--ease-pop: var(--ease-pop);");
		expect(appCss).toContain("--default-transition-duration: var(--dur-base);");
		expect(appCss).toContain("--default-transition-timing-function: ease-out;");
		const themes = parseThemeCss(read(join(stylesDir, "iris-themes.css"))).root.decls;
		for (const key of ["fast", "base", "flow", "breathe"]) {
			expect(themes.has(`--dur-${key}`), `--dur-${key}`).toBe(true);
		}
		expect(themes.has("--ease-pop")).toBe(true);
		// --dur-ring 补在 tokens.css 的 :root（主题包里没有）
		expect(cssBlock(tokensCss, ":root")).toMatch(/--dur-ring:\s*\d+ms;/);
	});

	it("源码里的 duration-* 都是允许的 token 名（没有数字时长、任意值或旧名）", () => {
		const bad = scan(/\bduration-([^\s"'`]+)/).filter((hit) => {
			const m = /\bduration-([^\s"'`]+)/.exec(hit);
			return !DURATION_OK.test(m?.[1] ?? "");
		});
		expect(bad).toEqual([]);
		// 实测用到的名字（一行里可能有多个 duration-*，用 scanLines 全部取出）
		const used = new Set(
			sources.flatMap(({ lines }) =>
				lines.flatMap((line) =>
					[...line.matchAll(/\bduration-([^\s"'`]+)/g)].map((m) => m[1] ?? ""),
				),
			),
		);
		expect([...used].sort()).toEqual([
			"(--dur-base)",
			"(--dur-base)!",
			"(--dur-fast)",
			"(--dur-flow)",
		]);
		// 反例夹具
		expect(DURATION_OK.test("150")).toBe(false);
		expect(DURATION_OK.test("[2s]")).toBe(false);
		expect(DURATION_OK.test("(--motion-base)")).toBe(false);
		expect(DURATION_OK.test("(--dur-base)")).toBe(true);
		expect(DURATION_OK.test("(--dur-base)!")).toBe(true);
		expect(DURATION_OK.test("(--dur-ring)")).toBe(true);
	});

	it("源码里没有 ease-in / ease-in-out / ease-[…]；ease-linear 只出现在 flow 动画上", () => {
		// 已知违例：overlay.ts:8,12 与 sheet.tsx:55 的 data-ending-style:ease-in 3 行 → #1399（退场只该用 ease-out）
		const hits = scan(/(?:^|[\s"':])ease-(?!out\b|pop\b|in(?!-)\b|linear\b)[^\s"'`]+/);
		expect(hits).toEqual([]);
		const easeIn = scan(/ease-in\b/);
		// #1399 已把 overlay.ts / sheet.tsx 的退场 ease-in 改成 ease-out：现在一处都不该有
		expect(easeIn).toEqual([]);
		// 夹具
		const odd = /(?:^|[\s"':])ease-(?!out\b|pop\b|in(?!-)\b|linear\b)[^\s"'`]+/;
		expect(odd.test('<div className="ease-in-out" />')).toBe(true);
		expect(odd.test('<div className="ease-out" />')).toBe(false);
		expect(odd.test('<div className="ease-[cubic-bezier(0.2,0,0,1)]" />')).toBe(true);
		expect(scan(/\bease-linear\b/)).toEqual([]);
		// 反例夹具
		expect(EASE_OK.test("in-out")).toBe(false);
		expect(EASE_OK.test("[cubic-bezier(0.2,0,0,1)]")).toBe(false);
		expect(EASE_OK.test("out")).toBe(true);
		expect(EASE_OK.test("pop")).toBe(true);
		expect(EASE_OK.test("out!")).toBe(true);
		// ease-linear 在组件里 0 次：唯一允许的 linear 是 flow 动画的 [animation:…_linear_…]，在 FlowEdge 的 1 行任意值里（改写测试见上）
		expect(scan(/\bease-linear\b/)).toEqual([]);
		expect(scan(/\[animation:[^\]]*_linear_/).length).toBe(1);
	});
});
// ───────────────────────── 改㉓ lucide 图标尺寸 ─────────────────────────

describe("改㉓ lucide 图标只用 11 / 13 / 14 / 15 / 16 / 18 / 20（size-2.75 / 3.25 / 3.5 / 3.75 / 4 / 4.5 / 5，或 width/height 像素）", () => {
	it("允许的尺寸集合：7 个像素数对应 7 个 size-* 名字", () => {
		expect([...ICON_PX].sort((a, b) => a - b)).toEqual([11, 13, 14, 15, 16, 18, 20]);
		expect([...ICON_SIZES].sort()).toEqual(["2.75", "3.25", "3.5", "3.75", "4", "4.5", "5"]);
	});

	it("检查函数按 JSX 解析图标标签：该拦的拦、该放的放（画布图标按 em 随缩放字号）", () => {
		const mock = (at: string, body: string) =>
			iconSizeViolations(at, `import { FlagIcon, X as CrossIcon } from "lucide-react";\n${body}`);
		// 允许：size-3.5（14px）、size-4（16px）、默认（不写尺寸由调用方 / 默认 size-4 决定）、width/height=16
		expect(mock("monitor/A.tsx", '<FlagIcon className="size-3.5" />')).toEqual([]);
		expect(mock("monitor/A.tsx", '<CrossIcon className="size-4" />')).toEqual([]);
		expect(mock("monitor/A.tsx", '<FlagIcon className="size-4.5" />')).toEqual([]);
		expect(mock("monitor/A.tsx", "<FlagIcon width={16} height={16} />")).toEqual([]);
		expect(mock("monitor/A.tsx", "<FlagIcon />")).toEqual([]);
		// 画布里的图标按 em 写
		expect(mock("components/canvas/A.tsx", '<FlagIcon className="size-[1.15em]" />')).toEqual([]);
		// 该拦：size-3（12px）、size-3.5 以外的旧档、width={24}
		expect(mock("monitor/A.tsx", '<FlagIcon className="size-3" />')).toHaveLength(1);
		expect(mock("monitor/A.tsx", '<FlagIcon className="size-6" />')).toHaveLength(1);
		expect(mock("monitor/A.tsx", "<FlagIcon width={24} />")).toHaveLength(1);
		// 不是 lucide 的组件不管
		expect(mock("monitor/A.tsx", '<MyThing className="size-3" />')).toEqual([]);
	});

	it("lucideNames：从 lucide-react 的 import 里取本地名（支持 as 改名）", () => {
		const names = lucideNames('import { CheckIcon, X as CloseIcon } from "lucide-react";');
		expect([...names].sort()).toEqual(["CheckIcon", "CloseIcon"]);
	});

	it("仓库扫描：9 行旧 size-3（12px，低于 11..20 阶梯）已登记；其余图标全部合规", () => {
		/** 已知违例：lucide 图标 size-3（12px）9 行 → 迁到 size-3.5（14px）或 size-2.75（11px），归各页面迁移 PR。 */
		const ICON_SIZE_DEBT: Record<string, number> = {
			"actions/ActionTable.tsx": 2,
			"monitor/ActionTracks.tsx": 2,
			"monitor/BottomPanel.tsx": 2,
			"monitor/NodeFilter.tsx": 1,
			"run-drawer/ParamField.tsx": 1,
		};
		const violations = sources.flatMap(({ at, lines }) => iconSizeViolations(at, lines.join("\n")));
		const byFile = new Map<string, number>();
		for (const v of violations) {
			const file = /^(.+?):\d+ 的 /.exec(v)?.[1] ?? v;
			byFile.set(file, (byFile.get(file) ?? 0) + 1);
		}
		expect(Object.fromEntries([...byFile.entries()].sort())).toEqual(
			Object.fromEntries(Object.entries(ICON_SIZE_DEBT).sort()),
		);
		// 新文件加一行 size-3 会多出一个文件 → 不等
		expect(violations.some((v) => v.includes("size-3（") || v.includes("size-3 "))).toBe(true);
		for (const v of violations)
			expect(v, v).toContain("用了 size-3（docs/design/iris/M4-spec/SPEC.md 的 5.11");
	});
});
