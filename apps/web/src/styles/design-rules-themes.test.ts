import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STATUS, type StatusKind } from "#/components/status";
import {
	contrast,
	countByFile,
	cssBlock,
	degradeViolations,
	deltaE2000,
	detailOf,
	focusRingViolations,
	focusTransitionClassViolations,
	literalInkViolations,
	parseColor,
	type Rgba,
	ratchetViolations,
	readSources,
	simulateCvd,
} from "./design-rules-support";

/**
 * 设计 token 的自动守卫（docs/DESIGN-SYSTEM.md §2.1、§2.2、§3.5）：
 *   1. 单套深色主题：tokens.css 的 :root 含全部 shadcn 原生变量 + 领域增量，无 [data-theme] 覆盖块、无主题切换文件；
 *   2. WCAG 2.2 对比度硬门槛（文字 ≥ 4.5、非文本 ≥ 3.0）实测，不允许降级或豁免；
 *   3. 状态色两两色盲模拟 ΔE2000 ≥ 10（queued / skipped 同为中性灰，由形状 + 文字区分并在此登记）；
 *   4. degrade.css：只保留 reduced-motion / prefers-contrast 降级，不得再出现毛玻璃；
 *   5. 焦点环、禁用态、阴影档位、字面墨色。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const srcDir = join(webRoot, "src");
const stylesDir = join(srcDir, "styles");
const read = (path: string) => readFileSync(path, "utf8");
const tokensCss = read(join(stylesDir, "tokens.css"));
const appCss = read(join(stylesDir, "app.css"));
const degradeCss = read(join(stylesDir, "degrade.css"));
const sources = readSources(srcDir);
const tokens = cssBlock(tokensCss, ":root");

/** tokens.css 的 :root 声明（去注释、压空白）。 */
function tokenDecl(name: string): string | undefined {
	const clean = tokens.replace(/\/\*[\s\S]*?\*\//g, "");
	return new RegExp(`(?:^|[\\s;])${name}\\s*:\\s*([^;]+);`).exec(clean)?.[1]?.trim();
}

/** 解析 token 颜色（hex 或 rgb(... / %)），返回 Rgba。 */
function color(name: string): Rgba {
	const value = tokenDecl(`--${name}`);
	if (!value) throw new Error(`tokens.css 缺 --${name}`);
	return parseColor(value);
}

const TEXT = ["foreground", "ink-subtle", "muted-foreground"];
const SURFACES = [
	"background",
	"card",
	"popover",
	"secondary",
	"muted",
	"surface-inset",
	"selection",
	"accent",
];
const STATUSES: StatusKind[] = ["ok", "warn", "danger", "running", "queued", "skipped"];
const MIN_TEXT = 4.5;
const MIN_NON_TEXT = 3;

/** 文字对比度组合：返回低于 4.5 的说明（空数组 = 全部达标）。 */
function textContrastFailures(): string[] {
	const out: string[] = [];
	for (const tx of [...TEXT, "primary"]) {
		for (const s of SURFACES) {
			const r = contrast(color(tx), color(s));
			if (r < MIN_TEXT) out.push(`${tx} on ${s}: ${r.toFixed(2)} < ${MIN_TEXT}`);
		}
	}
	for (const s of ["card", "popover", "secondary", "accent"]) {
		const fg = `${s}-foreground`;
		const r = contrast(color(fg), color(s));
		if (r < MIN_TEXT) out.push(`${fg} on ${s}: ${r.toFixed(2)} < ${MIN_TEXT}`);
	}
	const onPrimary = contrast(color("primary-foreground"), color("primary"));
	if (onPrimary < MIN_TEXT)
		out.push(`primary-foreground on primary: ${onPrimary.toFixed(2)} < ${MIN_TEXT}`);
	const onDestructive = contrast(color("destructive-foreground"), color("destructive"));
	if (onDestructive < MIN_TEXT)
		out.push(`destructive-foreground on destructive: ${onDestructive.toFixed(2)} < ${MIN_TEXT}`);
	for (const st of STATUSES) {
		const onOwn = contrast(color(st), color(`${st}-bg`));
		if (onOwn < MIN_TEXT) out.push(`${st} on ${st}-bg: ${onOwn.toFixed(2)} < ${MIN_TEXT}`);
		for (const s of ["background", "card", "popover", "surface-inset"]) {
			const r = contrast(color(st), color(s));
			if (r < MIN_TEXT) out.push(`${st} on ${s}: ${r.toFixed(2)} < ${MIN_TEXT}`);
		}
	}
	const disabled = contrast(color("disabled-fg"), color("disabled-bg"));
	if (disabled < MIN_TEXT)
		out.push(`disabled-fg on disabled-bg: ${disabled.toFixed(2)} < ${MIN_TEXT}`);
	return out;
}

/** 非文本对比度（≥ 3.0）：输入框边框、焦点环、主色描边。 */
function nonTextContrastFailures(): string[] {
	const out: string[] = [];
	for (const s of ["surface-inset", "secondary", "card", "background"]) {
		const r = contrast(color("input"), color(s));
		if (r < MIN_NON_TEXT) out.push(`input on ${s}: ${r.toFixed(2)} < ${MIN_NON_TEXT}`);
	}
	for (const s of ["background", "card", "popover", "surface-inset", "secondary"]) {
		const r = contrast(color("ring"), color(s));
		if (r < MIN_NON_TEXT) out.push(`ring on ${s}: ${r.toFixed(2)} < ${MIN_NON_TEXT}`);
	}
	return out;
}

/** 状态色两两色盲模拟 ΔE2000：中性灰对（queued / skipped）由形状 + 文字区分，登记豁免。 */
const NEUTRAL_PAIR: [StatusKind, StatusKind] = ["queued", "skipped"];

function cvdFailures(): string[] {
	const out: string[] = [];
	for (let i = 0; i < STATUSES.length; i++) {
		for (let j = i + 1; j < STATUSES.length; j++) {
			const a = STATUSES[i] as StatusKind;
			const b = STATUSES[j] as StatusKind;
			if (
				(a === NEUTRAL_PAIR[0] && b === NEUTRAL_PAIR[1]) ||
				(a === NEUTRAL_PAIR[1] && b === NEUTRAL_PAIR[0])
			)
				continue;
			const ha = `#${color(a)
				.rgb.map((c) =>
					Math.round(Math.min(1, Math.max(0, c)) * 255)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("")}`;
			const hb = `#${color(b)
				.rgb.map((c) =>
					Math.round(Math.min(1, Math.max(0, c)) * 255)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("")}`;
			for (const kind of ["protan", "deutan"] as const) {
				const d = deltaE2000(simulateCvd(ha, kind), simulateCvd(hb, kind));
				if (d < 10) out.push(`${a}/${b} ${kind}: ΔE ${d.toFixed(1)} < 10`);
			}
		}
	}
	return out;
}

describe("单一深色主题（docs/DESIGN-SYSTEM.md §2.1、§2.2）", () => {
	it("tokens.css 的 :root 是 color-scheme: dark，含全部 shadcn 原生变量与领域增量", () => {
		expect(tokens).toMatch(/color-scheme:\s*dark;/);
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
			expect(tokenDecl(`--${name}`), `--${name}`).toBeTruthy();
		}
		for (const name of [
			"surface-inset",
			"selection",
			"border-strong",
			"ink-subtle",
			"disabled-bg",
			"disabled-fg",
			"ok",
			"ok-bg",
			"warn",
			"warn-bg",
			"danger",
			"danger-bg",
			"running",
			"running-bg",
			"queued",
			"queued-bg",
			"skipped",
			"skipped-bg",
		]) {
			expect(tokenDecl(`--${name}`), `--${name}`).toBeTruthy();
		}
		// 原生圆角 5 档 + full
		expect(tokenDecl("--radius")).toBe("0.5rem");
		for (const [name, px] of [
			["--radius-sm", "4px"],
			["--radius-md", "8px"],
			["--radius-lg", "16px"],
			["--radius-xl", "20px"],
			["--radius-2xl", "24px"],
			["--radius-full", "9999px"],
		] as const) {
			expect(tokenDecl(name), name).toBe(px);
		}
	});

	it("五套主题的文件与切换逻辑已删除，tokens.css 里没有 [data-theme] 覆盖块", () => {
		for (const gone of [
			"styles/iris-themes.css",
			"styles/theme-swatch.css",
			"components/account/ThemeMenu.tsx",
			"lib/theme.ts",
			"lib/theme-account.ts",
			"lib/theme-switch.test.ts",
			"lib/theme-account.test.ts",
		]) {
			expect(existsSync(join(srcDir, gone)), gone).toBe(false);
		}
		expect(existsSync(join(webRoot, "e2e/theme-switch.spec.ts"))).toBe(false);
		expect(tokensCss).not.toMatch(/\[data-theme=/);
	});

	it("app.css 用 @theme inline 原样映射 shadcn 原生变量与领域增量", () => {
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
		]) {
			expect(appCss, `--color-${name}`).toContain(`--color-${name}: var(--${name});`);
		}
		for (const name of [
			"surface-inset",
			"selection",
			"border-strong",
			"ink-subtle",
			"disabled-bg",
			"disabled-fg",
		]) {
			expect(appCss, `--color-${name}`).toContain(`--color-${name}: var(--${name});`);
		}
		expect(appCss).toMatch(/--radius-\*:\s*initial;/);
		expect(appCss).toContain("--radius-sm: var(--radius-sm);");
		expect(appCss).toContain("--radius-full: var(--radius-full);");
		expect(appCss).toMatch(/--shadow-\*:\s*initial;/);
	});
});

describe("WCAG 2.2 对比度硬门槛（无豁免）", () => {
	it("文字（正文 / 次正文 / 辅助 / 主色字 / 主按钮字 / 状态字 / 禁用字 / 各前景）全部 ≥ 4.5:1", () => {
		expect(textContrastFailures()).toEqual([]);
	});

	it("非文本（输入框边框 on 各底、焦点环 on 各底）全部 ≥ 3.0:1", () => {
		expect(nonTextContrastFailures()).toEqual([]);
	});

	it("反例：把 --primary 调成 #5b6be0 时 primary-foreground 在其上低于 4.5，守卫会报出来", () => {
		const bright = parseColor("#5b6be0");
		expect(contrast(color("primary-foreground"), bright)).toBeLessThan(MIN_TEXT);
		// 夹具：同一套判定公式在调亮后的主色上报出 primary-foreground 不达标
		expect(contrast(color("primary-foreground"), bright).toFixed(2)).toBe("4.39");
	});

	it("反例：--ring 压暗到 #2a2f4a 时焦点环在 background 上 < 3.0", () => {
		expect(contrast(parseColor("#2a2f4a"), color("background"))).toBeLessThan(MIN_NON_TEXT);
	});
});

describe("状态色两两色盲 ΔE2000 ≥ 10（queued / skipped 同为中性灰，由形状 + 文字区分）", () => {
	it("6 个状态色在 protan / deutan 下两两 ΔE ≥ 10（豁免 queued / skipped）", () => {
		expect(cvdFailures()).toEqual([]);
	});

	it("queued / skipped 同为中性灰（色差最小的一对，ΔE ≈ 10.8），必须靠形状区分：STATUS 的 mark 两两不同", () => {
		const kinds = Object.keys(STATUS) as StatusKind[];
		expect(new Set(kinds.map((k) => STATUS[k].mark)).size).toBe(kinds.length);
		expect(
			deltaE2000(simulateCvd("#8f949e", "protan"), simulateCvd("#b4b8c0", "protan")),
		).toBeLessThan(12);
	});
});

describe("降级规则（docs/DESIGN-SYSTEM.md §2.2：只保留无障碍降级，不再有毛玻璃）", () => {
	it("degrade.css 含 prefers-reduced-motion 与 prefers-contrast: more，不再有 glass-surface / backdrop-filter / data-deco", () => {
		expect(degradeViolations(degradeCss)).toEqual([]);
		expect(degradeCss).toContain("@media (prefers-reduced-motion: reduce)");
		expect(degradeCss).toContain("@media (prefers-contrast: more)");
	});

	it("全套样式里没有 .glass-surface / backdrop-filter / glow-top / data-deco", () => {
		for (const css of [tokensCss, appCss, degradeCss]) {
			expect(css).not.toMatch(/glass-surface|backdrop-filter|glow-top|data-deco/);
		}
		expect(
			readSources(srcDir)
				.flatMap((s) => s.lines)
				.join("\n"),
		).not.toMatch(/glass-surface|backdrop-filter|glow-top|data-deco/);
	});

	it("反例：删掉 prefers-contrast 块、写回 backdrop-filter、把 reduced-motion 的 0.01ms 改回 1s 都会报出来", () => {
		expect(
			degradeViolations(degradeCss.replaceAll("@media (prefers-contrast: more)", "@media (x)")),
		).toEqual(expect.arrayContaining([expect.stringContaining("prefers-contrast")]));
		expect(degradeViolations(`${degradeCss}\n.glass-surface { background: red; }`)).toEqual(
			expect.arrayContaining([expect.stringContaining("glass-surface")]),
		);
		expect(
			degradeViolations(
				degradeCss.replace(
					"transition-duration: 0.01ms !important",
					"transition-duration: 1s !important",
				),
			),
		).toEqual(expect.arrayContaining([expect.stringContaining("transition-duration")]));
	});
});

describe("焦点环：全局 :focus-visible 2px solid var(--ring)，focus-visible 不写过渡", () => {
	it("app.css 的全局 :focus-visible 规则与 tokens.css 的 --sw-focus: 2px 正确", () => {
		expect(focusRingViolations(appCss, tokensCss)).toEqual([]);
		expect(appCss).toContain("outline: var(--sw-focus) solid var(--ring);");
	});

	it("反例：改 outline-offset、去掉 outline、在 :focus-visible 里加 transition 都会报出来", () => {
		expect(
			focusRingViolations(
				appCss.replace("outline-offset: 2px;", "outline-offset: 4px;"),
				tokensCss,
			),
		).not.toEqual([]);
		expect(
			focusRingViolations(`${appCss}\n:focus-visible { transition: none; }`, tokensCss),
		).not.toEqual([]);
		expect(
			focusRingViolations(appCss, tokensCss.replace("--sw-focus: 2px;", "--sw-focus: 3px;")),
		).not.toEqual([]);
	});

	it("源码里没有 focus-visible:transition / duration / ease / animate", () => {
		const bad = sources.flatMap(({ at, lines }) =>
			lines.flatMap((line, i) =>
				focusTransitionClassViolations(line).map((hit) => `${at}:${i + 1}：${hit}`),
			),
		);
		expect(bad).toEqual([]);
		expect(
			focusTransitionClassViolations("focus-visible:transition-none focus-visible:ring-2"),
		).toEqual(["focus-visible:transition-none"]);
	});
});

describe("禁用态：不用 opacity 表达禁用，用 disabled-bg / disabled-fg 两 token", () => {
	const DISABLED_OPACITY = /disabled.*opacity-(?!0\b|100\b)\d+|opacity-(?!0\b|100\b)\d+.*disabled/;
	const DISABLED_OPACITY_DEBT: Record<string, number> = {
		"components/canvas/CanvasDock.tsx": 1,
		"focus/FocusList.tsx": 1,
		"monitor/AttemptTabs.tsx": 1,
		"monitor/BottomPanel.tsx": 2,
		"monitor/PanelTabTrigger.tsx": 1,
		"scenarios/ScenarioList.tsx": 1,
	};

	it("源码里 disabled + opacity-* 只在登记表里（只许减少）", () => {
		const hits = sources.flatMap(({ at, lines }) =>
			lines.flatMap((line, i) =>
				DISABLED_OPACITY.test(line) ? [`${at}:${i + 1}：${line.trim()}`] : [],
			),
		);
		expect(
			ratchetViolations(hits, DISABLED_OPACITY_DEBT),
			detailOf(hits, DISABLED_OPACITY_DEBT).join("\n"),
		).toEqual([]);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(DISABLED_OPACITY_DEBT).sort());
	});
});

describe("阴影档位：只映射 card / menu / modal / sel / run 五档 + shadow-none", () => {
	it("app.css 清空 --shadow-* 后只映射这五档；tokens.css 定义这五档", () => {
		expect(appCss).toMatch(/--shadow-\*:\s*initial;/);
		for (const name of ["card", "menu", "modal", "sel", "run"]) {
			expect(appCss).toContain(`--shadow-${name}: var(--shadow-${name});`);
			expect(tokenDecl(`--shadow-${name}`), `--shadow-${name}`).toBeTruthy();
		}
		expect(appCss).not.toMatch(/--shadow-(?:2xs|xs|sm|md|lg|xl|2xl):/);
	});

	it("源码里没有 shadcn 默认阴影档", () => {
		const hits = sources.flatMap(({ at, lines }) =>
			lines.flatMap((line, i) =>
				/\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b/.test(line)
					? [`${at}:${i + 1}：${line.trim()}`]
					: [],
			),
		);
		expect(hits).toEqual([]);
	});
});

describe("字面墨色：tokens.css 之外没有 rgba(0,0,0…) 字面阴影", () => {
	it("组件源码里 0 处 rgba(0,0,0…)", () => {
		const hits = sources.flatMap(({ at, lines }) =>
			lines.flatMap((line, i) =>
				literalInkViolations(line).length ? [`${at}:${i + 1}：${line.trim()}`] : [],
			),
		);
		expect(hits).toEqual([]);
		expect(literalInkViolations("rgba(0,0,0,0.4)")).toEqual(["rgba(0,0,0"]);
		expect(literalInkViolations("rgb(1 8 11 / 50%)")).toEqual([]);
	});

	it("app.css / degrade.css / shadcn-variants.css / fonts.css 里 0 处；字面墨色只在 tokens.css 的 --shadow-* 里", () => {
		for (const file of ["app.css", "degrade.css", "shadcn-variants.css", "fonts.css"]) {
			expect(literalInkViolations(read(join(stylesDir, file))), file).toEqual([]);
		}
		expect(tokenDecl("--shadow-card")).toMatch(/rgb\(0 0 0/);
		expect(tokenDecl("--shadow-menu")).toMatch(/rgb\(0 0 0/);
	});
});
