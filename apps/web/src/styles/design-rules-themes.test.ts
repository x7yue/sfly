import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runNotificationView, runStatusView, STATUS, type StatusKind } from "#/components/status";
import { ACTION } from "#/lib/copy";
import { NODE_STATUS } from "#/lib/node-status";
import { applyTheme, DEFAULT_THEME, THEMES } from "#/lib/theme";
import {
	alphaViolations,
	type CvdKind,
	colorMixViolations,
	contrast,
	countByFile,
	cssBlock,
	degradeViolations,
	deltaE2000,
	detailOf,
	focusRingViolations,
	focusTransitionClassViolations,
	literalInkViolations,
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
	themeCompletenessViolations,
	themeModels,
	themeSwitchViolations,
} from "./design-rules-support";

/**
 * Iris 主题的规则（#1397，docs/design/iris/M4-spec/SPEC.md 的 8.7「加」）：
 *   1. 主题完整性、2. 主题切换只改颜色、3. 5 套主题的对比度（玻璃最坏合成 / 回退实底）、
 *   4. 色盲 ΔE（iris 白名单）、5. 真 alpha、6. 降级规则存在、7. 焦点环。
 * 正例跑仓库真实文件；每条都带反例夹具，证明改坏时规则会报红。
 * 样式层的逐字节冻结、旧 token 清理在 theme-tokens.test.ts，字号在 typography.test.ts，这里不重复。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const repoRoot = join(webRoot, "..", "..");
const srcDir = join(webRoot, "src");
const stylesDir = join(srcDir, "styles");
const read = (path: string) => readFileSync(path, "utf8");

const themesCss = read(join(stylesDir, "iris-themes.css"));
const appCss = read(join(stylesDir, "app.css"));
const degradeCss = read(join(stylesDir, "degrade.css"));
const themesJson = JSON.parse(
	read(join(repoRoot, "docs/design/iris/M3-palettes/themes/iris-themes.json")),
) as ThemeJson;
const THEME_NAMES = themesJson.order;

// ───────────────────────── 加① 主题完整性 ─────────────────────────

describe("加① 主题完整性：iris-themes.json 的 5 套 × 46 色 + 4 效果色 + 15 float 与 iris-themes.css 逐值一致", () => {
	it("仓库里的 iris-themes.css 与 json 逐值一致，float 只在 :root", () => {
		expect(themeCompletenessViolations(themesCss, themesJson)).toEqual([]);
	});

	it("json 确实是 5 套 × 46 色 + 4 效果色 + 15 float", () => {
		expect(THEME_NAMES).toEqual([...THEMES]);
		expect(themesJson.default).toBe(DEFAULT_THEME);
		for (const theme of THEME_NAMES) {
			const palette = themesJson.palettes[theme];
			expect(Object.keys(palette?.tokens.color ?? {})).toHaveLength(46);
			expect(Object.keys(palette?.effect ?? {})).toHaveLength(4);
			expect(Object.keys(palette?.tokens.float ?? {})).toHaveLength(15);
		}
		const parsed = parseThemeCss(themesCss);
		expect([...parsed.overrides.keys()]).toEqual(
			THEME_NAMES.filter((t) => t !== themesJson.default),
		);
		expect(parsed.root.decls.size).toBeGreaterThan(0);
	});

	it("反例：css 里改坏一个颜色值 / 漏一个 float / 覆盖块重写 float 都会报出来", () => {
		const zincAccent = themesJson.palettes[themesJson.default]?.tokens.color.accent?.rgba as string;
		const broken = themesCss.replace(`--accent:${zincAccent}`, "--accent:#010203");
		expect(broken).not.toBe(themesCss);
		expect(themeCompletenessViolations(broken, themesJson).join("\n")).toContain("--accent");

		const noRadius = themesCss.replace("--r-md:10px;", "");
		expect(noRadius).not.toBe(themesCss);
		expect(themeCompletenessViolations(noRadius, themesJson).join("\n")).toContain("--r-md");

		const overrideFloat = themesCss.replace(
			'[data-theme="iris"]{',
			'[data-theme="iris"]{\n  --r-md:99px;',
		);
		expect(themeCompletenessViolations(overrideFloat, themesJson).join("\n")).toContain("--r-md");
	});

	it("反例：json 缺一套主题、缺一个效果色都会报出来", () => {
		const noLime: ThemeJson = {
			...themesJson,
			palettes: Object.fromEntries(
				Object.entries(themesJson.palettes).filter(([k]) => k !== "lime"),
			),
		};
		expect(themeCompletenessViolations(themesCss, noLime).join("\n")).toContain("lime");
		const zinc = themesJson.palettes[themesJson.default];
		if (!zinc) throw new Error("zinc 不存在");
		const effects = { ...zinc.effect };
		delete effects["danger-glow"];
		const noEffect: ThemeJson = {
			...themesJson,
			palettes: { ...themesJson.palettes, [themesJson.default]: { ...zinc, effect: effects } },
		};
		expect(themeCompletenessViolations(themesCss, noEffect).join("\n")).toContain(
			"缺效果色 danger-glow",
		);
	});
});

// ───────────────────────── 加② 主题切换 ─────────────────────────

describe("加② 主题切换：data-theme 只改颜色，非法值回落 zinc，zinc ≡ 无属性", () => {
	it("覆盖块不写 --r-* / --sw-* / 字体 / 动效变量，也没有 [data-theme=zinc] 块", () => {
		expect(themeSwitchViolations(themesCss)).toEqual([]);
		const parsed = parseThemeCss(themesCss);
		const nonColor = /^--(?:r-|sw-|font-|dur-|ease-)/;
		for (const [theme, block] of parsed.overrides) {
			const bad = [...block.decls.keys()].filter((k) => nonColor.test(k));
			expect(bad, `${theme} 改写了非颜色变量`).toEqual([]);
		}
		// 非颜色变量都在 :root 里：圆角 8 档 + 描边宽 7 个 + 字体 + 动效时长 / 缓动
		for (const key of ["--r-md", "--sw-focus", "--font-sans", "--dur-base", "--ease-pop"]) {
			expect(parsed.root.decls.has(key), `:root 缺 ${key}`).toBe(true);
		}
	});

	it("反例：覆盖块写 --r-md / 字体 / 动效，或出现 zinc 覆盖块，都会报出来", () => {
		const radius = themesCss.replace(
			'[data-theme="iris"]{',
			'[data-theme="iris"]{\n  --r-md:99px;',
		);
		expect(themeSwitchViolations(radius)).toContain("iris: 覆盖块改了非颜色变量 --r-md");
		const font = themesCss.replace(
			'[data-theme="iris"]{',
			'[data-theme="iris"]{\n  --font-sans:Comic Sans;',
		);
		expect(themeSwitchViolations(font).join("\n")).toContain("--font-sans");
		const motion = themesCss.replace(
			'[data-theme="iris"]{',
			'[data-theme="iris"]{\n  --dur-base:0s;',
		);
		expect(themeSwitchViolations(motion).join("\n")).toContain("--dur-base");
		const zincBlock = `${themesCss}\n[data-theme="zinc"]{\n  --bg:#000000;\n}\n`;
		expect(themeSwitchViolations(zincBlock).join("\n")).toContain('[data-theme="zinc"]');
	});

	it("applyTheme：合法值写 data-theme，zinc 与非法值都不写属性（= 无属性即 zinc）", () => {
		const root = () => {
			const el = {
				dataset: {} as Record<string, string>,
				removeAttribute(name: string) {
					if (name === "data-theme") delete el.dataset.theme;
				},
			} as unknown as HTMLElement;
			return el;
		};
		const el = root();
		expect(applyTheme("iris", el)).toBe("iris");
		expect(el.dataset.theme).toBe("iris");
		expect(applyTheme("zinc", el)).toBe("zinc");
		expect(el.dataset.theme).toBeUndefined();
		expect(applyTheme("nonsense", el)).toBe("zinc");
		expect(el.dataset.theme).toBeUndefined();
		// 无属性即默认主题：zinc 块里的值与 json 的 default 一致（由 加① 逐值保证）
		expect(themesJson.default).toBe("zinc");
		expect(themesCss).not.toContain('[data-theme="zinc"]');
	});
});
// ───────────────────────── 5 套对比度（加③，改④⑤⑥⑧⑨⑫ 的数值底座） ─────────────────────────

const models = themeModels(themesJson);
const STATUS_TOKENS = ["ok", "warn", "danger", "running", "queued", "skipped"] as const;
/** 普通底：SPEC 里的允许表面（bg / surface / raised / raised-2 / sunk + 交互态 selection / hover）。 */
const PLAIN_GROUNDS = ["bg", "surface", "raised", "raised-2", "sunk", "hover", "selection"];
/** 玻璃最坏合成：glass-72 / glass-60 叠在每个允许的底上（回退实底 raised-2 已含在普通底里）。 */
const GLASS_GROUNDS: [string, string][] = [
	"bg",
	"surface",
	"raised-2",
	"sunk",
	"selection",
	"hover",
].flatMap((under) => [
	["glass-72", under] as [string, string],
	["glass-60", under] as [string, string],
]);
type Ground = { name: string; bg: Rgba };
const groundsOf = (m: ThemeModel): Ground[] => [
	...PLAIN_GROUNDS.map((name) => ({ name, bg: m.color(name) })),
	...GLASS_GROUNDS.map(([glass, under]) => ({
		name: `${glass}/${under}`,
		bg: m.over(glass, under),
	})),
];
const isGlass = (name: string) => name.startsWith("glass-");

type Row = { key: string; theme: string; fg: string; ground: string; value: number };
const rows = (theme: string, fg: string, filter: (ground: string) => boolean): Row[] =>
	groundsOf(models[theme] as ThemeModel)
		.filter((g) => filter(g.name))
		.map((g) => ({
			key: `${theme}|${fg}|${g.name}`,
			theme,
			fg,
			ground: g.name,
			value: contrast((models[theme] as ThemeModel).color(fg), g.bg),
		}));
const below = (list: Row[], min: number) => list.filter((r) => r.value < min);
const fmt = (r: Row) => `${r.key}=${r.value.toFixed(2)}`;

/**
 * 已知缺口（ratchet，只许减少）：真实主题数据在个别「底 × 前景」组合上低于门槛。docs/design/iris/M4-spec/SPEC.md 的 7.1 声称 5 套都 ≥ 4.5
 * （aurora 最小 4.70），与 M3 主题包 JSON 实测不符（见各条注释）。M3 主题包是只读来源，不在本 PR 改色值；
 * 这里逐条登记实测值：值跌破登记值、或出现没登记的组合 → 红；主题包修好后登记条目不再低于门槛 → 也红，提醒删掉登记。
 * 门槛本身不放宽（仍是 4.5 / 3）。
 */
const KNOWN_CONTRAST_GAPS: Record<string, number> = {
	// 禁用文字：disabled-fg 在 selection（选中行高亮）上 —— zinc 4.41、ember 4.19
	"zinc|disabled-fg|selection": 4.41,
	"ember|disabled-fg|selection": 4.19,
	// 状态文字（改⑫ 要求 ≥ 4.5）：
	//   aurora 在 raised-2 上 danger 4.31 / running 4.34 / skipped 4.29（比 docs/design/iris/M4-spec/SPEC.md 的 7.1 的 4.70 低）；
	//   selection 上 zinc 的 danger / running / skipped，iris 的 skipped，aurora 的 danger / running / skipped，ember 的 skipped；
	//   hover 上 zinc 的 running 4.40。
	"aurora|danger|raised-2": 4.31,
	"aurora|running|raised-2": 4.34,
	"aurora|skipped|raised-2": 4.29,
	"zinc|danger|selection": 4.37,
	"zinc|running|hover": 4.4,
	"zinc|running|selection": 4.08,
	"zinc|skipped|selection": 4.41,
	"iris|skipped|selection": 4.31,
	"aurora|danger|selection": 4.08,
	"aurora|running|selection": 4.11,
	"aurora|skipped|selection": 4.06,
	"ember|skipped|selection": 4.32,
	// 描边 / 连线（改⑤ 要求 ≥ 3）：selection 上 iris border-field 2.82、ember border-field 2.86；
	//   wire 在 iris 的 raised-2（whitelist 值 2.86，SPEC 只要求画布底 ≥ 3）、hover 2.90、selection 2.68、
	//   glass-60/selection 2.98，以及 ember / lime 的 selection。
	"iris|border-field|selection": 2.82,
	"ember|border-field|selection": 2.86,
	"iris|wire|raised-2": 2.86,
	"iris|wire|hover": 2.9,
	"iris|wire|selection": 2.68,
	"iris|wire|glass-60/selection": 2.98,
	"ember|wire|selection": 2.98,
	"lime|wire|selection": 2.85,
};

type Check = {
	name: string;
	fgs: readonly string[];
	min: number;
	/** 这条检查要求的底（SPEC 的「允许表面」）；不在其中的底只进缺口表，不算通过。 */
	required: (ground: string, theme: string) => boolean;
};
const isCanvasGround = (g: string) => ["bg", "surface", "raised", "sunk"].includes(g);
const glassOver = (g: string, under: string[]) =>
	isGlass(g) && under.some((u) => g.endsWith(`/${u}`));
const CHECKS: Check[] = [
	{
		name: "文字 fg-1 / fg-2 / fg-3 ≥ 4.5（5 套 × 全部底，含玻璃最坏合成与回退 raised-2）",
		fgs: ["fg-1", "fg-2", "fg-3"],
		min: 4.5,
		required: () => true,
	},
	{
		name: "禁用文字 disabled-fg ≥ 4.5（disabled-bg 与其下的普通底、玻璃）",
		fgs: ["disabled-fg"],
		min: 4.5,
		required: (g) => g !== "selection",
	},
	{
		name: "状态色 ≥ 4.5（bg / surface / raised / sunk 与玻璃最坏合成）",
		fgs: STATUS_TOKENS,
		min: 4.5,
		required: (g) => ["bg", "surface", "raised", "sunk"].includes(g) || isGlass(g),
	},
	{
		name: "danger ≥ 4.5（bg / surface / raised / sunk / hover 与玻璃）",
		fgs: ["danger"],
		min: 4.5,
		required: (g) => ["bg", "surface", "raised", "sunk", "hover"].includes(g) || isGlass(g),
	},
	{
		name: "状态标记色（tone）≥ 3（全部底）",
		fgs: STATUS_TOKENS,
		min: 3,
		required: () => true,
	},
	{
		name: "border-field ≥ 3（bg / surface / raised / raised-2 / sunk / hover 与玻璃）",
		fgs: ["border-field"],
		min: 3,
		required: (g) => g !== "selection",
	},
	{
		name: "wire ≥ 3（画布底 bg / surface / raised / sunk 与叠在它们上的玻璃）",
		fgs: ["wire"],
		min: 3,
		required: (g) => isCanvasGround(g) || glassOver(g, ["bg", "surface", "sunk"]),
	},
	{ name: "focus ≥ 3（全部底）", fgs: ["focus"], min: 3, required: () => true },
];

describe("加③ 5 套对比度：文字 ≥ 4.5（含玻璃最坏合成 / 回退实底）、非文本 ≥ 3、禁用文字 ≥ 4.5", () => {
	for (const check of CHECKS) {
		it(`${check.name}`, () => {
			const fails = THEME_NAMES.flatMap((theme) =>
				check.fgs.flatMap((fg) =>
					below(
						rows(theme, fg, (g) => check.required(g, theme)),
						check.min,
					),
				),
			);
			expect(fails.map(fmt)).toEqual([]);
		});
	}

	it("状态色 on 自己的 -bg ≥ 4.5（6 token × 5 套）", () => {
		const fails = THEME_NAMES.flatMap((theme) => {
			const m = models[theme] as ThemeModel;
			return STATUS_TOKENS.flatMap((s) => {
				const v = contrast(m.color(s), m.color(`${s}-bg`));
				return v < 4.5 ? [`${theme} ${s} on ${s}-bg = ${v.toFixed(2)}`] : [];
			});
		});
		expect(fails).toEqual([]);
	});

	it("主按钮 accent-fg on accent / accent-hover ≥ 4.5（5 套）；选区 selection 上 fg-1 ≥ 4.5（5 套）", () => {
		const fails = THEME_NAMES.flatMap((theme) => {
			const m = models[theme] as ThemeModel;
			return (["accent", "accent-hover"] as const).flatMap((bg) => {
				const v = contrast(m.color("accent-fg"), m.color(bg));
				return v < 4.5 ? [`${theme} accent-fg on ${bg} = ${v.toFixed(2)}`] : [];
			});
		});
		expect(fails).toEqual([]);
		const selectionLow = THEME_NAMES.flatMap((theme) => {
			const m = models[theme] as ThemeModel;
			const v = contrast(m.color("fg-1"), m.color("selection"));
			return v < 4.5 ? [`${theme} fg-1 on selection = ${v.toFixed(2)}`] : [];
		});
		expect(selectionLow).toEqual([]);
	});

	it("危险按钮描边：danger on danger-bg ≥ 4.5（5 套）", () => {
		const fails = THEME_NAMES.flatMap((theme) => {
			const m = models[theme] as ThemeModel;
			const v = contrast(m.color("danger"), m.color("danger-bg"));
			return v < 4.5 ? [`${theme} danger on danger-bg = ${v.toFixed(2)}`] : [];
		});
		expect(fails).toEqual([]);
	});

	it("已知缺口逐条登记：低于门槛的每个组合都在表里、与实测一致；表里没有已达标的多余条目", () => {
		const observed = new Map<string, number>();
		for (const check of CHECKS) {
			for (const theme of THEME_NAMES) {
				for (const fg of check.fgs) {
					for (const r of below(
						rows(theme, fg, () => true),
						check.min,
					))
						observed.set(r.key, r.value);
				}
			}
		}
		const unregistered = [...observed.entries()]
			.filter(([key, v]) => {
				const recorded = KNOWN_CONTRAST_GAPS[key];
				return recorded === undefined || Math.abs(recorded - v) > 0.011;
			})
			.map(([key, v]) => `${key}=${v.toFixed(2)}`);
		expect(unregistered, "实测低于门槛：要么修主题包，要么登记实测值").toEqual([]);
		const stale = Object.keys(KNOWN_CONTRAST_GAPS).filter((key) => !observed.has(key));
		expect(stale, "已达标或不再出现，删掉缺口登记").toEqual([]);
	});

	it("反例：把一个主题的颜色改坏（zinc 的 fg-3 改成和 bg 一样）对比度检查会报出来", () => {
		const zinc = themesJson.palettes[DEFAULT_THEME];
		if (!zinc) throw new Error("zinc 不存在");
		const broken = {
			...themesJson,
			palettes: {
				...themesJson.palettes,
				[DEFAULT_THEME]: {
					...zinc,
					tokens: {
						...zinc.tokens,
						color: {
							...zinc.tokens.color,
							"fg-3": { ...zinc.tokens.color["fg-3"], rgba: "#09090b", hex: "#09090B" },
						},
					},
				},
			},
		} as ThemeJson;
		const m = themeModels(broken)[DEFAULT_THEME] as ThemeModel;
		expect(contrast(m.color("fg-3"), m.color("bg"))).toBeLessThan(4.5);
		// 自检：真实主题里 zinc 的 fg-3 在 bg 上达标，rgba() 带 alpha 的玻璃合成结果不透明
		const real = models[DEFAULT_THEME] as ThemeModel;
		expect(contrast(real.color("fg-3"), real.color("bg"))).toBeGreaterThanOrEqual(4.5);
		expect(parseColor("rgba(255,255,255,0.5)").alpha).toBe(0.5);
		expect(over(real.color("glass-60"), real.color("bg")).alpha).toBe(1);
	});
});

// ───────────────────────── 加④ 色盲 ΔE ─────────────────────────

/** docs/design/iris/M4-spec/SPEC.md 的 8.7 加④：8 对颜色（accent 与四种状态色、四种状态色两两）在 protan / deutan 下 CIEDE2000 ≥ 10。 */
const CVD_PAIRS: [string, string][] = [
	["accent", "running"],
	["accent", "ok"],
	["accent", "warn"],
	["accent", "danger"],
	["ok", "warn"],
	["ok", "danger"],
	["warn", "danger"],
	["running", "ok"],
];
const CVD_KINDS: CvdKind[] = ["protan", "deutan"];
const CVD_MIN = 10;

/**
 * iris 主题的白名单（3 对 4 项，docs/design/iris/M4-spec/SPEC.md 的 8.7 加④ 明确允许的只有这几项）：
 * iris 的紫 / 青 / 琥珀并存时，色盲模拟后的色差低于 10。
 * 这些状态**依赖形状 + 文字冗余**：状态标记形状各不相同（STATUS 的 mark：disc / ring-dot / diamond / triangle / ring / half / slashed / dashed / square），
 * 旁边还有状态文字，不单靠颜色区分。其余 4 套主题必须全部 ≥ 10，不放宽。
 */
const CVD_WHITELIST: Record<string, number> = {
	"iris|ok|danger|deutan": 4.1,
	"iris|accent|running|deutan": 6.9,
	"iris|accent|running|protan": 8.5,
	"iris|ok|warn|protan": 8.2,
};

describe("加④ 色盲 ΔE：8 对 × protan / deutan ≥ 10（iris 仅有 3 对白名单，依赖形状 + 文字冗余）", () => {
	const measured = (theme: string, a: string, b: string, kind: CvdKind) => {
		const hex = (name: string) => themesJson.palettes[theme]?.tokens.color[name]?.hex as string;
		return deltaE2000(simulateCvd(hex(a), kind), simulateCvd(hex(b), kind));
	};

	it("zinc / aurora / ember / lime 全过，iris 非白名单也全过；白名单只含 iris 的 4 项", () => {
		const low: string[] = [];
		for (const theme of THEME_NAMES) {
			for (const [a, b] of CVD_PAIRS) {
				for (const kind of CVD_KINDS) {
					const key = `${theme}|${a}|${b}|${kind}`;
					const v = measured(theme, a, b, kind);
					if (v >= CVD_MIN) continue;
					if (key in CVD_WHITELIST) continue;
					low.push(`${key} = ${v.toFixed(2)}`);
				}
			}
		}
		expect(low).toEqual([]);
		expect(Object.keys(CVD_WHITELIST).sort()).toEqual([
			"iris|accent|running|deutan",
			"iris|accent|running|protan",
			"iris|ok|danger|deutan",
			"iris|ok|warn|protan",
		]);
		for (const key of Object.keys(CVD_WHITELIST)) expect(key.startsWith("iris|")).toBe(true);
	});

	it("白名单条目：实测值低于门槛 10、与登记的 4.1 / 6.9 / 8.5 / 8.2 一致，且有形状 + 文字冗余兜底", () => {
		for (const [key, recorded] of Object.entries(CVD_WHITELIST)) {
			const [theme, a, b, kind] = key.split("|") as [string, string, string, CvdKind];
			const v = measured(theme, a, b, kind);
			expect(v, `${key} 已 ≥ 10，从白名单删掉`).toBeLessThan(CVD_MIN);
			expect(Math.abs(v - recorded), `${key} 实测 ${v.toFixed(2)}`).toBeLessThan(0.05);
		}
		// 颜色本身之外还有两重冗余：形状不同（9 种 mark 各不相同），状态文字在 -bg 上 ≥ 4.5（上面已查）
		const kinds = Object.keys(STATUS) as StatusKind[];
		expect(new Set(kinds.map((k) => STATUS[k].mark)).size).toBe(kinds.length);
	});

	it("反例：把 iris 的 ok / warn 调成相近色，或把 aurora 的一对调成相近色，都会低于 10 被拦", () => {
		// 构造一个“假主题”：accent 与 running 相同 → ΔE = 0
		expect(deltaE2000("#8F80FF", "#8F80FF")).toBe(0);
		expect(simulateCvd("#8F80FF", "protan")).toMatch(/^#[0-9a-f]{6}$/);
		expect(measured("iris", "ok", "danger", "deutan")).toBeLessThan(CVD_MIN);
		// 把 ok 的绿改成接近 danger 的红（aurora 不在白名单）→ 必然低于 10
		const okHex = themesJson.palettes.aurora?.tokens.color.ok?.hex as string;
		const dangerHex = themesJson.palettes.aurora?.tokens.color.danger?.hex as string;
		const d0 = deltaE2000(simulateCvd(okHex, "deutan"), simulateCvd(dangerHex, "deutan"));
		const d1 = deltaE2000(simulateCvd(dangerHex, "deutan"), simulateCvd(dangerHex, "deutan"));
		expect(d0).toBeGreaterThanOrEqual(CVD_MIN);
		expect(d1).toBeLessThan(CVD_MIN);
	});
});
// ───────────────────────── 源码扫描（加⑤⑧⑨⑩⑪） ─────────────────────────

const sources = readSources(srcDir);
/** 禁用态 opacity 的匹配式（`disabled:` / `aria-disabled:` / `data-disabled:` / `peer-disabled:` / `has-[select:disabled]:` 等同一行里写了 opacity 非 0/100）。 */
const DISABLED_OPACITY = /disabled.*opacity-(?!0\b|100\b)\d+|opacity-(?!0\b|100\b)\d+.*disabled/;
const NON_100_OPACITY_RULE = /\b(?:[\w-]+:)*opacity-(?!0\b|100\b)\d+/;

describe("加⑤ 真 alpha：带 alpha 的 token 必须是 rgba() 且 alpha < 1；禁止 color-mix 现算 token；禁止用 opacity-* 表达 token 透明度", () => {
	it("iris-themes.json 的 12 个带 alpha 颜色 + 4 个效果色都是 rgba() 且 0 < alpha < 1；不透明的是 6 位十六进制", () => {
		expect(alphaViolations(themesJson)).toEqual([]);
		const alphaCount = (theme: string) =>
			Object.values(themesJson.palettes[theme]?.tokens.color ?? {}).filter((t) => t.alpha < 1)
				.length;
		expect(alphaCount(DEFAULT_THEME)).toBe(12);
		const effects = Object.values(themesJson.palettes[DEFAULT_THEME]?.effect ?? {});
		expect(effects).toHaveLength(4);
		expect(effects.every((e) => e.alpha < 1)).toBe(true);
	});

	it("反例：带 alpha 写成十六进制、不透明写成 rgba() 都会报出来", () => {
		const zinc = themesJson.palettes[DEFAULT_THEME];
		if (!zinc) throw new Error("zinc 不存在");
		const scrim = zinc.tokens.color.scrim;
		const bg = zinc.tokens.color.bg;
		const broken = {
			...themesJson,
			palettes: {
				...themesJson.palettes,
				[DEFAULT_THEME]: {
					...zinc,
					tokens: {
						...zinc.tokens,
						color: {
							...zinc.tokens.color,
							scrim: { ...scrim, rgba: "#000000" },
							bg: { ...bg, rgba: "rgba(9,9,11,1)" },
						},
					},
				},
			},
		} as ThemeJson;
		const problems = alphaViolations(broken).join("\n");
		expect(problems).toContain("scrim");
		expect(problems).toContain("bg");
	});

	it("源码里没有 color-mix() 现算 token（D-07 的 tokens.css 公式除外）", () => {
		const hits = scanRule({ pattern: /\bcolor-mix\(/ }, sources);
		// 已知违例：NodeCard.tsx:57 的站点灯 watch 淡底 color-mix(currentColor 15%, raised-2) → 迁到 token（#1400）
		const debt = { "components/canvas/NodeCard.tsx": 1 };
		expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
		expect(
			colorMixViolations("text-[color:color-mix(in_srgb,currentColor_15%,var(--raised-2))]"),
		).toHaveLength(1);
		expect(colorMixViolations("bg-raised-2")).toEqual([]);
	});

	it("源码里用 opacity-* 表达透明度的行都已登记（禁用态见加⑧；其余迁到 token 的 alpha）", () => {
		const hits = scanRule({ pattern: NON_100_OPACITY_RULE }, sources);
		const debt = NON_100_OPACITY;
		expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
	});

	it("列宽用 number 的色宽不混入：glass-72 / glass-60 / scrim / dot-grid / hover-glass 等在 json 里都有 alpha", () => {
		for (const name of [
			"glass-72",
			"glass-60",
			"scrim",
			"dot-grid",
			"hover-glass",
			"glow",
			"sel-glow",
			"run-glow",
		]) {
			const token = themesJson.palettes[DEFAULT_THEME]?.tokens.color[name];
			expect(token?.alpha, name).toBeLessThan(1);
		}
	});
});

// 加⑤ 的 opacity-* 登记（非禁用语义）：忙碌 60%、拖动 50%、按下态 45%、缩放手柄 55%、缩略图 60%
const NON_100_OPACITY: Record<string, number> = {
	"actions/ActionTable.tsx": 1,
	"components/ResizeHandle.tsx": 1,
	"components/canvas/CanvasDock.tsx": 1,
	"components/ui/button.tsx": 1,
	"components/ui/checkbox.tsx": 2,
	"components/ui/command.tsx": 2,
	"components/ui/input.tsx": 1,
	"components/ui/menu-item.tsx": 1,
	"components/ui/native-select.tsx": 1,
	"components/ui/switch.tsx": 1,
	"components/ui/tabs.tsx": 1,
	"components/ui/textarea.tsx": 1,
	"focus/FocusList.tsx": 2,
	"monitor/AttemptTabs.tsx": 1,
	"monitor/BottomPanel.tsx": 2,
	"monitor/MetricChart.tsx": 1,
	"monitor/PanelTabTrigger.tsx": 1,
	"scenarios/ScenarioList.tsx": 1,
	"scenarios/ScenarioThumbnail.tsx": 1,
};

describe("加⑥ 降级规则存在：四个选择器齐全，reduced-motion 下 animation / transition 为 0ms，回退 raised-2 实底", () => {
	it("degrade.css（以及 app.css）含 prefers-reduced-motion / prefers-reduced-transparency / @supports not backdrop-filter / data-deco=low", () => {
		expect(degradeViolations(degradeCss + appCss)).toEqual([]);
	});

	it("四个选择器在 degrade.css 里各自都有块（不靠 app.css 补）", () => {
		expect(degradeCss).toContain("@media (prefers-reduced-motion: reduce)");
		expect(degradeCss).toContain("@media (prefers-reduced-transparency: reduce)");
		expect(degradeCss).toContain("@supports not (");
		expect(degradeCss).toContain('[data-deco="low"]');
		const motion = cssBlock(degradeCss, "@media (prefers-reduced-motion: reduce)");
		expect(motion).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
		expect(motion).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
		expect(motion).toMatch(/animation:\s*none/);
	});

	it("反例：删掉一个选择器、把 0.01ms 改回 1s、回退不是 raised-2 实底都会报出来", () => {
		expect(
			degradeViolations(degradeCss.replaceAll('[data-deco="low"]', '[data-deco="off"]')).join("\n"),
		).toContain('[data-deco="low"]');
		const slow = degradeCss.replace(
			"animation-duration: 0.01ms !important",
			"animation-duration: 1s !important",
		);
		expect(slow).not.toBe(degradeCss);
		expect(degradeViolations(slow).join("\n")).toContain("animation-duration");
		const slowTransition = degradeCss.replace(
			"transition-duration: 0.01ms !important",
			"transition-duration: 0.2s !important",
		);
		expect(degradeViolations(slowTransition).join("\n")).toContain("transition-duration");
		const noSupports = degradeCss.replace(/@supports not \(\(backdrop-filter[\s\S]*?\n\}\n/, "");
		expect(degradeViolations(noSupports).join("\n")).toContain("backdrop-filter");
		const noFallback = degradeCss.replaceAll(
			"background: var(--raised-2);",
			"background: transparent;",
		);
		expect(degradeViolations(noFallback).join("\n")).toContain("raised-2");
	});
});

describe("加⑦ 焦点：全局 :focus-visible 2px solid var(--focus) + offset 2px；outline 只许在 components/ui 去掉；focus-visible 不写 transition", () => {
	it("app.css 的全局 :focus-visible 规则与 --sw-focus: 2px 逐字正确", () => {
		expect(focusRingViolations(appCss, themesCss)).toEqual([]);
		const rule = /:focus-visible\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? "";
		expect(rule).toMatch(/outline:\s*var\(--sw-focus\)\s+solid\s+var\(--focus\)/);
		expect(rule).toMatch(/outline-offset:\s*2px/);
		expect(themesCss).toMatch(/--sw-focus:2px;/);
	});

	it("反例：改 outline-offset、去掉 outline、在 :focus-visible 里加 transition 都会报出来", () => {
		expect(
			focusRingViolations(
				appCss.replace("outline-offset: 2px;", "outline-offset: 0;"),
				themesCss,
			).join("\n"),
		).toContain("outline-offset");
		expect(
			focusRingViolations(
				appCss.replace("outline: var(--sw-focus) solid var(--focus);", "outline: none;"),
				themesCss,
			).join("\n"),
		).toContain("outline");
		const withTransition = appCss.replace(
			"outline-offset: 2px;\n\t}",
			"outline-offset: 2px;\n\t\ttransition: outline-color var(--dur-fast) ease-out;\n\t}",
		);
		expect(withTransition).not.toBe(appCss);
		expect(focusRingViolations(withTransition, themesCss).join("\n")).toContain("过渡");
		expect(
			focusRingViolations(appCss, themesCss.replace("--sw-focus:2px;", "--sw-focus:3px;")).join(
				"\n",
			),
		).toContain("2px");
	});

	it("源码里 outline-none / outline-hidden 只允许在 components/ui（输入类控件改用描边 + 光晕，浮层容器自己管焦点）", () => {
		const all = scanRule({ pattern: /\boutline-(?:none|hidden)\b/ }, sources);
		const hits = all.filter((hit) => !hit.startsWith("components/ui/"));
		// 已知违例：run-drawer/RunDrawer.tsx:150 的 focus:outline-hidden → #1400
		const debt = { "run-drawer/RunDrawer.tsx": 1 };
		expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
		expect(all.length).toBeGreaterThan(hits.length);
	});

	it("源码里没有对 focus-visible 写 transition / duration / ease / animate", () => {
		const hits = scanRule(
			{ pattern: /\bfocus-visible:[^\s"']*(?:transition|duration|ease|animate)/ },
			sources,
		);
		expect(hits).toEqual([]);
		expect(focusTransitionClassViolations('className="focus-visible:transition-colors"')).toEqual([
			"focus-visible:transition-colors",
		]);
		expect(focusTransitionClassViolations('className="focus-visible:outline-offset-2"')).toEqual(
			[],
		);
		expect(
			focusTransitionClassViolations('className="transition-colors focus-visible:ring-2"'),
		).toEqual([]);
		// 每行函数型扫描与正则扫描互证
		expect(
			sources.flatMap(({ at, lines }) =>
				lines.flatMap((line, i) => {
					const found = focusTransitionClassViolations(line);
					return found.length ? [`${at}:${i + 1}：${line.trim()}（${found.join("、")}）`] : [];
				}),
			),
		).toEqual([]);
	});
});

describe("加⑧ 禁用态：组件源码不得用 opacity 表达禁用；必须用 disabled-bg / disabled-fg / disabled-border 三 token", () => {
	it("三 token 在 iris-themes 的 5 套里都有，app.css 映射成 --color-disabled-*", () => {
		for (const theme of THEME_NAMES) {
			const colors = themesJson.palettes[theme]?.tokens.color ?? {};
			for (const name of ["disabled-bg", "disabled-fg", "disabled-border"])
				expect(colors[name], `${theme} ${name}`).toBeDefined();
		}
		for (const name of ["disabled-bg", "disabled-fg", "disabled-border"]) {
			expect(appCss).toContain(`--color-${name}: var(--${name});`);
		}
		expect(
			contrast(
				models[DEFAULT_THEME]?.color("disabled-fg") as Rgba,
				models[DEFAULT_THEME]?.color("disabled-bg") as Rgba,
			),
		).toBeGreaterThanOrEqual(4.5);
	});

	it("源码里没有 disabled:opacity-* / opacity-40 表达禁用（已知违例已登记，只许减少）", () => {
		const disabledOpacity = scanRule({ pattern: DISABLED_OPACITY }, sources);
		const opaque40 = scanRule({ pattern: /\bopacity-40\b/ }, sources);
		const debt = DISABLED_OPACITY_DEBT;
		expect(
			ratchetViolations(disabledOpacity, debt),
			detailOf(disabledOpacity, debt).join("\n"),
		).toEqual([]);
		expect(ratchetViolations(opaque40, debt), detailOf(opaque40, debt).join("\n")).toEqual([]);
		// 反例夹具：这些写法都该被规则拦住
		expect(DISABLED_OPACITY.test('<button className="disabled:opacity-40" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<span className="peer-disabled:opacity-40" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<button className="disabled:opacity-50" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<button className="data-disabled:opacity-40" />')).toBe(true);
		expect(DISABLED_OPACITY.test('<button className="has-[select:disabled]:opacity-40" />')).toBe(
			true,
		);
		expect(DISABLED_OPACITY.test('<button className="disabled:cursor-not-allowed" />')).toBe(false);
		expect(DISABLED_OPACITY.test('<div className="opacity-0 peer-checked:opacity-100" />')).toBe(
			false,
		);
		// 登记过的文件数与命中文件数一致（表里没有多余的文件）
		expect([...countByFile(disabledOpacity).keys()].sort()).toEqual(Object.keys(debt).sort());
	});
});

/** 加⑧ 的已知违例：禁用态还在用 opacity-40 的组件（迁到 disabled-bg/fg/border）。 */
const DISABLED_OPACITY_DEBT: Record<string, number> = {
	"components/canvas/CanvasDock.tsx": 1,
	"components/ui/button.tsx": 1,
	"components/ui/checkbox.tsx": 2,
	"components/ui/command.tsx": 2,
	"components/ui/input.tsx": 1,
	"components/ui/menu-item.tsx": 1,
	"components/ui/native-select.tsx": 1,
	"components/ui/switch.tsx": 1,
	"components/ui/tabs.tsx": 1,
	"components/ui/textarea.tsx": 1,
	"focus/FocusList.tsx": 1,
	"monitor/AttemptTabs.tsx": 1,
	"monitor/BottomPanel.tsx": 2,
	"monitor/PanelTabTrigger.tsx": 1,
	"scenarios/ScenarioList.tsx": 1,
};

describe("加⑨ 状态词表：7 个标签（成功 / 失败 / 运行中 / 排队中 / 已跳过 / 已取消 / 重试）；accent 不得用作状态色", () => {
	const WORDS = ["成功", "失败", "运行中", "排队中", "已跳过", "已取消", "重试"];
	const copy = read(join(srcDir, "lib", "copy.ts"));
	const nodeStatus = read(join(srcDir, "lib", "node-status.ts"));

	it("词表定义的 7 个标签确实在 copy.ts / node-status.ts 里", () => {
		for (const word of WORDS) {
			expect(copy.includes(`"${word}"`) || nodeStatus.includes(`"${word}"`), word).toBe(true);
		}
		expect(ACTION.retry).toBe("重试");
	});

	it("状态视图：运行成功 / 失败 / 运行中 / 已取消走 6 个状态 token；排队已跳过走中性灰", () => {
		expect(runStatusView("success").kind).toBe("ok");
		expect(runStatusView("failed").kind).toBe("failed");
		expect(runStatusView("running").kind).toBe("running");
		expect(runStatusView("cancelled").kind).toBe("cancelled");
		// 取消中不显示成运行中
		const cancelling = runStatusView("running", { cancelling: true });
		expect(cancelling.kind).toBe("cancelled");
		expect(cancelling.label).not.toBe(runStatusView("running").label);
		expect(runNotificationView("queued").kind).toBe("queued");
		expect(runNotificationView("delivered").kind).toBe("ok");
		expect(runNotificationView("failed").kind).toBe("failed");
		expect(runNotificationView("discarded").kind).toBe("warn");
		// NODE_STATUS 的标签
		expect(NODE_STATUS.success.label).toBe("成功");
		expect(NODE_STATUS.failed.label).toBe("失败");
		expect(NODE_STATUS.running.label).toBe("执行中");
		expect(NODE_STATUS.skipped.label).toBe("已跳过");
		expect(NODE_STATUS.cancelled.label).toBe("已取消");
	});

	it("accent 不得用作状态色：没有 text-accent / text-accent-hover 当状态文字；text-accent-fg 只配 accent 底", () => {
		expect(scanRule({ pattern: /\btext-accent(?![\w-])/ }, sources)).toEqual([]);
		// 反例夹具
		expect(/\btext-accent(?![\w-])/.test('<span className="text-accent" />')).toBe(true);
		expect(
			/\btext-accent(?![\w-])/.test('className="border-accent bg-accent text-accent-fg"'),
		).toBe(false);
		// text-accent-fg 必须和 accent 底在同一行（按钮 / 链接 / 选中态），否则算 accent 被当文字色用
		const accentText = scanRule({ pattern: /\btext-accent-fg\b/ }, sources).filter((hit) => {
			const line = hit.slice(hit.indexOf("：") + 1);
			return (
				!/(?:^|[:\s"'])bg-accent(?:-hover)?(?![\w-])/.test(line) &&
				!/bg-accent-fg\//.test(line) &&
				!/bg-canvas-annotation-swatch/.test(line) &&
				!/(?:^|[:\s"'])bg-danger(?![\w-])/.test(line)
			);
		});
		// 已知：checkbox.tsx:24 的勾（父级 checked:bg-accent）→ #1399；EditorChrome.tsx:183 的 Kbd 是 accent-fg 的 10% 底（不是实底）→ #1398
		const debt = { "components/ui/checkbox.tsx": 1, "editor/EditorChrome.tsx": 1 };
		expect(ratchetViolations(accentText, debt), detailOf(accentText, debt).join("\n")).toEqual([]);
	});
});

describe("加⑩ 阴影档位：只允许 6 档 --shadow-*；禁止 shadow-[…] 任意值", () => {
	const SHADOW_TIERS = ["card", "menu", "glass", "modal", "sel", "run"];

	it("app.css：--shadow-*: initial 后只映射 6 档；iris-themes.css 的 :root 定义这 6 档（sel / run 引用主题光晕变量）", () => {
		expect(appCss).toContain("--shadow-*: initial;");
		const mapped = [...appCss.matchAll(/--shadow-([\w-]+):\s*var\(--shadow-([\w-]+)\);/g)].map(
			(m) => m[2],
		);
		expect(mapped.sort()).toEqual([...SHADOW_TIERS].sort());
		expect(themesCss).toMatch(
			/--shadow-sel:0 0 0 4px var\(--sel-glow\), 0 0 24px -6px var\(--accent\);/,
		);
		expect(themesCss).toMatch(
			/--shadow-run:0 0 0 3px var\(--run-glow\), 0 0 8px 1px var\(--running\);/,
		);
		// 彩色光晕只经 --shadow-sel / --shadow-run / --focus-halo / --glow：app.css 的 focus-glow 用 --focus-halo
		expect(cssBlock(appCss, "@utility focus-glow")).toMatch(
			/box-shadow:\s*0 0 0 3px var\(--focus-halo\)/,
		);
	});

	it("源码里只用 6 档阴影工具类与 shadow-none，没有 shadcn 默认档", () => {
		const badTier = scanRule({ pattern: /\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b/ }, sources);
		expect(badTier).toEqual([]);
		const all = scanRule({ pattern: /\bshadow-[a-z][\w-]*/ }, sources).flatMap((hit) => {
			const name = /\bshadow-([a-z][\w-]*)/.exec(hit)?.[1] ?? "";
			return SHADOW_TIERS.includes(name) || name === "none" ? [] : [hit];
		});
		expect(all).toEqual([]);
		// 反例夹具
		expect(/\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b/.test('<div className="shadow-md" />')).toBe(
			true,
		);
		expect(/\bshadow-([a-z][\w-]*)/.exec('<div className="shadow-card" />')?.[1]).toBe("card");
		expect(/\bshadow-([a-z][\w-]*)/.exec('<div className="shadow-menu!" />')?.[1]).toBe("menu");
	});

	it("禁止任意 shadow-[…]；现有 14 行已登记（含零偏移高亮 shadow-[0_0_0…] 4 行），只许减少", () => {
		const hits = scanRule({ pattern: /(?:\b[\w-]+:)*shadow-\[/ }, sources);
		const debt = SHADOW_ARBITRARY_DEBT;
		expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
		// 零偏移彩色发光：shadow-[0_0_0…] 不许再新增
		const zero = scanRule({ pattern: /shadow-\[0_0_0/ }, sources);
		const zeroDebt = {
			"components/canvas/AnnotationBoxes.tsx": 2,
			"components/canvas/NodeCard.tsx": 1,
			"components/ui/base-node.tsx": 1,
		};
		expect(ratchetViolations(zero, zeroDebt), detailOf(zero, zeroDebt).join("\n")).toEqual([]);
		// 行内 boxShadow 也不许新增（ReferenceEditor.tsx:409 的 0 0 0 1px 内描边已登记）
		const inline = scanRule({ pattern: /\bboxShadow\s*:/ }, sources);
		expect(ratchetViolations(inline, { "editor/inspector/ReferenceEditor.tsx": 1 })).toEqual([]);
		// 反例夹具
		expect(
			ratchetViolations(
				['monitor/New.tsx:1：<div className="shadow-[0_0_0_1px_var(--accent)]" />'],
				debt,
			).join("\n"),
		).toContain("monitor/New.tsx");
	});
});

/** 加⑩ 的已知违例：还在用任意 shadow-[…] 的组件（内描边 / 选中光环等，迁到 shadow-sel / shadow-run / focus-glow / border）。 */
const SHADOW_ARBITRARY_DEBT: Record<string, number> = {
	"actions/ActionToolbar.tsx": 1,
	"components/canvas/AnnotationBoxes.tsx": 2,
	"components/canvas/NodeCard.tsx": 5,
	"components/ui/base-node.tsx": 1,
	"components/ui/segmented.tsx": 1,
	"components/ui/table.tsx": 1,
	"focus/FocusToggle.tsx": 1,
	"monitor/BottomPanel.tsx": 1,
	"monitor/ViewTabs.tsx": 1,
};

describe("加⑪ 主题字面量：源码与非主题样式里没有 rgba(0,0,0…) 字面阴影墨色（应引用 --shadow-*）", () => {
	it("组件源码里 0 处 rgba(0,0,0…)", () => {
		expect(scanRule({ pattern: /\brgba?\(\s*0\s*,\s*0\s*,\s*0\b/ }, sources)).toEqual([]);
	});

	it("app.css / tokens.css / degrade.css / shadcn-variants.css / fonts.css 里 0 处（主题墨色只在 iris-themes.css 的 --shadow-* 里）", () => {
		for (const name of [
			"app.css",
			"tokens.css",
			"degrade.css",
			"shadcn-variants.css",
			"fonts.css",
		]) {
			expect(literalInkViolations(read(join(stylesDir, name))), name).toEqual([]);
		}
		expect(literalInkViolations(themesCss).length).toBeGreaterThan(0);
	});

	it("反例：rgba(0,0,0,0.4) / rgb(0, 0, 0) 会被拦，主题里允许的 rgba(1,8,11,…) 不算", () => {
		expect(
			literalInkViolations('<div className="shadow-[0_1px_4px_rgba(0,0,0,0.4)]" />'),
		).toHaveLength(1);
		expect(literalInkViolations("box-shadow: 0 1px 2px rgb(0, 0, 0);")).toHaveLength(1);
		expect(literalInkViolations("--shadow-card:0 1px 2px rgba(1,8,11,.45);")).toEqual([]);
		expect(literalInkViolations("var(--shadow-card)")).toEqual([]);
	});
});
