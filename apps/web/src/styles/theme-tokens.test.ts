import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initMotionPause, toggleMotionPaused } from "#/lib/motion-pause";
import {
	applyTheme,
	DEFAULT_THEME,
	initTheme,
	isTheme,
	storedTheme,
	THEME_STORAGE_KEY,
	THEMES,
} from "#/lib/theme";

/**
 * Iris 主题 token 层的检查（issue #1395，docs/design/iris/M4-spec/SPEC.md 的 8.7「主题完整性 / 主题切换 / 降级规则」）：
 *   1. iris-themes.css 与冻结的 M3 主题包、iris-themes.json 逐值一致（防漂移）；
 *   2. data-theme 只改颜色，非颜色变量只在 :root；非法值回落 zinc、zinc ≡ 无属性；
 *   3. 降级规则（减少动效 / 减少透明 / 无 backdrop-filter / data-deco="low"）与 D-06 对比度偏好存在且内容正确；
 *   4. 组件源码里旧 token 名已清掉、--accent 不再被 shadcn 语义占用；app.css 的 @theme inline 映射覆盖 46 色 + 圆角 + 阴影。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const repoRoot = join(webRoot, "..", "..");
const stylesDir = join(webRoot, "src", "styles");
const srcDir = join(webRoot, "src");

const read = (path: string) => readFileSync(path, "utf8");
const themesCss = read(join(stylesDir, "iris-themes.css"));
const tokensCss = read(join(stylesDir, "tokens.css"));
const appCss = read(join(stylesDir, "app.css"));
const degradeCss = read(join(stylesDir, "degrade.css"));
const indexHtml = read(join(webRoot, "index.html"));
const frozenThemesCss = read(join(repoRoot, "docs/design/iris/M3-palettes/themes/iris-themes.css"));
const themesJson = JSON.parse(
	read(join(repoRoot, "docs/design/iris/M3-palettes/themes/iris-themes.json")),
) as {
	order: string[];
	default: string;
	palettes: Record<
		string,
		{
			tokens: {
				color: Record<string, { hex: string; alpha: number; rgba: string }>;
				float: Record<string, { value: number; scopes: string[] }>;
			};
			effect: Record<string, { hex: string; alpha: number; rgba: string }>;
		}
	>;
};

const norm = (value: string) => value.replace(/\s+/g, "").toLowerCase();

/** 去掉 CSS 注释，避免注释里的值参与解析。 */
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

type Block = { selector: string; body: string; decls: Map<string, string> };

function parseBlock(selector: string, body: string): Block {
	const decls = new Map<string, string>();
	for (const m of stripComments(body).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
		decls.set(m[1] as string, norm(m[2] as string));
	}
	return { selector, body: stripComments(body), decls };
}

const rootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(stripComments(themesCss));
if (!rootMatch) throw new Error("iris-themes.css 里找不到 :root 块");
const rootBlock = parseBlock(":root", rootMatch[1] as string);

const themeBlocks = new Map<string, Block>();
for (const m of stripComments(themesCss).matchAll(
	/\[data-theme="([\w-]+)"\]\s*\{([\s\S]*?)\n\}/g,
)) {
	themeBlocks.set(m[1] as string, parseBlock(m[1] as string, m[2] as string));
}

const blockOf = (theme: string): Block =>
	theme === "zinc" ? rootBlock : (themeBlocks.get(theme) as Block);

/** 46 色 + 4 效果色 + 15 float 的名字。 */
const colorNames = Object.keys(themesJson.palettes.zinc?.tokens.color ?? {});
const effectNames = Object.keys(themesJson.palettes.zinc?.effect ?? {});
const floatNames = Object.keys(themesJson.palettes.zinc?.tokens.float ?? {});
/** 主题字面量（不是 token 颜色，但各主题可以覆盖）。 */
const literalNames = [
	"--glow-0",
	"--logo-hi",
	"--board-inset",
	"--shadow-glass-fallback",
	"--mini-view-fill",
	"--shadow-card",
	"--shadow-menu",
	"--shadow-glass",
	"--shadow-modal",
	"--shadow-sel",
	"--shadow-run",
];
const colorVarNames = new Set([...colorNames, ...effectNames].map((n) => `--${n}`));
const floatVarNames = new Set(floatNames.map((n) => `--${n}`));

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("主题完整性：iris-themes.css 与冻结的 iris-themes.json 逐值一致", () => {
	it("styles/iris-themes.css 与 docs/design/iris 冻结件字节一致", () => {
		expect(themesCss).toBe(frozenThemesCss);
	});

	it("json 有 5 套主题（zinc 为默认）", () => {
		expect(themesJson.order).toEqual([...THEMES]);
		expect(themesJson.default).toBe(DEFAULT_THEME);
		expect(colorNames).toHaveLength(46);
		expect(effectNames).toHaveLength(4);
		expect(floatNames).toHaveLength(15);
	});

	for (const theme of themesJson.order) {
		it(`${theme}：46 色 + 4 效果色 + 15 float 逐值一致`, () => {
			const palette = themesJson.palettes[theme];
			const block = blockOf(theme);
			expect(block, `${theme} 没有对应的 CSS 块`).toBeDefined();

			for (const [name, token] of Object.entries(palette?.tokens.color ?? {})) {
				expect(block.decls.get(`--${name}`), `${theme} --${name}`).toBe(norm(token.rgba));
			}
			for (const [name, effect] of Object.entries(palette?.effect ?? {})) {
				expect(block.decls.get(`--${name}`), `${theme} effect --${name}`).toBe(norm(effect.rgba));
			}
			// 非颜色 float 只在 :root：各主题的 float 值相同，用 :root 的值核对，且覆盖块里不得出现
			for (const [name, float] of Object.entries(palette?.tokens.float ?? {})) {
				expect(rootBlock.decls.get(`--${name}`), `:root float --${name}`).toBe(`${float.value}px`);
				if (theme !== "zinc")
					expect(block.decls.has(`--${name}`), `${theme} 覆盖了 float --${name}`).toBe(false);
			}
		});

		it(`${theme}：覆盖块只含颜色、效果色与主题字面量，没有多余变量`, () => {
			const palette = themesJson.palettes[theme];
			const allowed = new Set([
				...Object.keys(palette?.tokens.color ?? {}).map((n) => `--${n}`),
				...Object.keys(palette?.effect ?? {}).map((n) => `--${n}`),
				...literalNames,
				// :root（zinc）另有非颜色变量：圆角、描边宽、字体、动效
				...(theme === "zinc" ? [...floatVarNames] : []),
				...(theme === "zinc"
					? [
							"--font-sans",
							"--font-mono",
							"--dur-fast",
							"--dur-base",
							"--ease-pop",
							"--dur-flow",
							"--dur-breathe",
						]
					: []),
			]);
			const block = blockOf(theme);
			const extra = [...block.decls.keys()].filter((name) => !allowed.has(name));
			expect(extra).toEqual([]);
			// 每个主题都覆盖全部 46 色 + 4 效果色，缺一项都会让主题串色
			const missingColor = [...colorVarNames].filter((name) => !block.decls.has(name));
			expect(missingColor).toEqual([]);
			const missingEffect = effectNames
				.map((n) => `--${n}`)
				.filter((name) => !block.decls.has(name));
			expect(missingEffect).toEqual([]);
		});
	}

	it("只给 iris / aurora / ember / lime 写覆盖块；zinc 没有覆盖块（无属性即 zinc）", () => {
		expect([...themeBlocks.keys()].sort()).toEqual(["aurora", "ember", "iris", "lime"]);
	});

	it(":root 定义了全部 46 色、4 效果色、15 float 与主题字面量，没有多出来的颜色变量", () => {
		for (const name of colorVarNames) expect(rootBlock.decls.has(name), `:root ${name}`).toBe(true);
		for (const name of floatVarNames) expect(rootBlock.decls.has(name), `:root ${name}`).toBe(true);
		for (const name of literalNames) expect(rootBlock.decls.has(name), `:root ${name}`).toBe(true);
		const knownNonColors = new Set([
			"--r-xs",
			"--r-sm",
			"--r-md",
			"--r-lg",
			"--r-xl",
			"--r-2xl",
			"--r-3xl",
			"--r-pill",
			"--sw-hair",
			"--sw-select",
			"--sw-wire",
			"--sw-flow",
			"--sw-focus",
			"--sw-icon",
			"--sw-dot",
			"--font-sans",
			"--font-mono",
			"--dur-fast",
			"--dur-base",
			"--ease-pop",
			"--dur-flow",
			"--dur-breathe",
		]);
		const extraVars = [...rootBlock.decls.keys()].filter(
			(n) =>
				!knownNonColors.has(n) &&
				!literalNames.includes(n) &&
				!colorVarNames.has(n) &&
				!floatVarNames.has(n),
		);
		expect(extraVars).toEqual([]);
	});
});

describe("data-theme 只改颜色：非颜色变量只在 :root，非法值回落 zinc", () => {
	it("覆盖块不写 --r-* / --sw-* / 字体 / 动效 / 壳层尺寸变量", () => {
		const nonColor =
			/^--(r-|sw-|font-|dur-|ease-|shell-|text-selection|slide-|menu-shift|palette-scale)/;
		for (const [theme, block] of themeBlocks) {
			const leaked = [...block.decls.keys()].filter((name) => nonColor.test(name));
			expect(leaked, `${theme} 覆盖了非颜色变量`).toEqual([]);
		}
	});

	it("tokens.css 不重复定义任何主题颜色 token（唯一来源是 iris-themes.css）", () => {
		const tokensRoot = /:root\s*\{([\s\S]*?)\n\}/.exec(stripComments(tokensCss))?.[1] ?? "";
		const decls = new Set(
			[...stripComments(tokensRoot).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]),
		);
		const duplicates = [...decls].filter((name) => colorVarNames.has(name as string));
		expect(duplicates).toEqual([]);
	});

	it("themes.css 的覆盖块与 :root 之间，46 色不相同（五套主题确实是不同的配色）", () => {
		const zinc = themesJson.palettes.zinc?.tokens.color ?? {};
		for (const theme of ["iris", "aurora", "ember", "lime"]) {
			const other = themesJson.palettes[theme]?.tokens.color ?? {};
			const same = Object.keys(zinc).filter((k) => zinc[k]?.rgba === other[k]?.rgba);
			// 五种配色只有个别中性项会撞值，绝大概率大部分不同
			expect(same.length, `${theme} 与 zinc 几乎相同`).toBeLessThan(colorNames.length / 2);
		}
	});

	it("applyTheme：zinc 与非法值都移除 data-theme，合法主题写入 data-theme", () => {
		const root = fakeRoot();
		expect(applyTheme("iris", root.el)).toBe("iris");
		expect(root.el.dataset.theme).toBe("iris");
		expect(applyTheme("lime", root.el)).toBe("lime");
		expect(root.el.dataset.theme).toBe("lime");

		// 非法值回落 zinc（无属性）
		expect(applyTheme("solarized", root.el)).toBe("zinc");
		expect("theme" in root.el.dataset).toBe(false);
		expect(root.removed).toContain("data-theme");

		// zinc 显式传值也移除属性
		applyTheme("ember", root.el);
		expect(root.el.dataset.theme).toBe("ember");
		expect(applyTheme("zinc", root.el)).toBe("zinc");
		expect("theme" in root.el.dataset).toBe(false);
	});

	it("isTheme 只认 5 个白名单值", () => {
		for (const t of THEMES) expect(isTheme(t)).toBe(true);
		expect(isTheme("zinc")).toBe(true);
		expect(isTheme("ZINC")).toBe(false);
		expect(isTheme("")).toBe(false);
		expect(isTheme(null)).toBe(false);
		expect(isTheme(undefined)).toBe(false);
	});

	it("storedTheme 读 sfly.theme：缺失 / 非法 / 抛错都回落 zinc", () => {
		const storage = (value: string | null) => ({
			getItem: (key: string) => (key === THEME_STORAGE_KEY ? value : null),
		});
		expect(THEME_STORAGE_KEY).toBe("sfly.theme");
		expect(storedTheme(storage("iris"))).toBe("iris");
		expect(storedTheme(storage("aurora"))).toBe("aurora");
		expect(storedTheme(storage("zinc"))).toBe("zinc");
		expect(storedTheme(storage("nope"))).toBe("zinc");
		expect(storedTheme(storage(null))).toBe("zinc");
		expect(storedTheme(undefined)).toBe("zinc");
		expect(
			storedTheme({
				getItem() {
					throw new Error("storage blocked");
				},
			}),
		).toBe("zinc");
	});

	it("initTheme 把持久化的主题挂到根元素", () => {
		const root = fakeRoot();
		expect(initTheme(root.el, { getItem: () => "ember" })).toBe("ember");
		expect(root.el.dataset.theme).toBe("ember");
		const root2 = fakeRoot();
		expect(initTheme(root2.el, { getItem: () => "bogus" })).toBe("zinc");
		expect("theme" in root2.el.dataset).toBe(false);
	});

	it("没有 DOM 时直接调用 applyTheme / initTheme 不抛错：返回生效主题，不碰 document", () => {
		expect(typeof document).toBe("undefined");
		expect(applyTheme("iris")).toBe("iris");
		expect(applyTheme("lime")).toBe("lime");
		expect(applyTheme("zinc")).toBe("zinc");
		expect(applyTheme("bogus")).toBe("zinc");
		expect(initTheme(undefined, { getItem: () => "aurora" })).toBe("aurora");
		expect(initTheme(undefined, undefined)).toBe("zinc");
	});

	it("localStorage 整个被禁用（读写都抛错）时 initMotionPause / toggleMotionPaused / initTheme 不抛错", () => {
		const dataset: Record<string, string> = {};
		const doc = { documentElement: { dataset, removeAttribute() {} } };
		const blocked = {
			getItem() {
				throw new Error("storage disabled");
			},
			setItem() {
				throw new Error("storage disabled");
			},
		};
		vi.stubGlobal("document", doc);
		vi.stubGlobal("window", { localStorage: blocked, addEventListener() {} });
		expect(() => initMotionPause()).not.toThrow();
		expect("motion" in dataset).toBe(false);
		expect(() => toggleMotionPaused()).not.toThrow();
		// 主题初始化：getItem 抛错回落 zinc，写属性留在假根元素上
		expect(initTheme(doc.documentElement as unknown as HTMLElement, blocked)).toBe("zinc");
		expect(() => initTheme()).not.toThrow();
	});

	it("没有 DOM 时 initMotionPause / toggleMotionPaused 不抛错", () => {
		expect(() => initMotionPause()).not.toThrow();
		expect(() => toggleMotionPaused()).not.toThrow();
	});

	it("index.html 内联启动脚本与 theme.ts 同规则（防闪烁，在 module 脚本之前运行）", () => {
		const inline = /<script>([\s\S]*?)<\/script>\s*<\/head>/.exec(indexHtml)?.[1];
		expect(inline, "index.html 的 <head> 里应有内联主题脚本").toBeTruthy();
		expect(indexHtml.indexOf(inline as string)).toBeLessThan(indexHtml.indexOf('type="module"'));
		const run = new Function("localStorage", "document", inline as string) as (
			storage: { getItem(key: string): string | null },
			doc: { documentElement: { dataset: Record<string, string> } },
		) => void;
		const exec = (value: string | null | Error) => {
			const doc = { documentElement: { dataset: {} as Record<string, string> } };
			const storage = {
				getItem: () => {
					if (value instanceof Error) throw value;
					return value;
				},
			};
			run(storage, doc);
			return doc.documentElement.dataset.theme;
		};
		expect(exec("iris")).toBe("iris");
		expect(exec("aurora")).toBe("aurora");
		expect(exec("ember")).toBe("ember");
		expect(exec("lime")).toBe("lime");
		expect(exec("zinc")).toBeUndefined();
		expect(exec("solarized")).toBeUndefined();
		expect(exec(null)).toBeUndefined();
		expect(exec(new Error("blocked"))).toBeUndefined();
	});

	it("theme.ts 的 THEMES 与内联脚本的白名单一致（四个覆盖主题）", () => {
		const inline = /<script>([\s\S]*?)<\/script>\s*<\/head>/.exec(indexHtml)?.[1] ?? "";
		for (const theme of THEMES.filter((t) => t !== "zinc")) {
			expect(inline).toContain(`"${theme}"`);
		}
		expect(inline).toContain(`"${THEME_STORAGE_KEY}"`);
	});
});

describe("降级规则（degrade.css）与 D-06 对比度偏好", () => {
	it("四个降级选择器都在：reduced-motion / reduced-transparency / 无 backdrop-filter / data-deco=low", () => {
		expect(degradeCss).toContain("@media (prefers-reduced-motion: reduce)");
		expect(degradeCss).toContain("@media (prefers-reduced-transparency: reduce)");
		expect(degradeCss).toContain(
			"@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))",
		);
		expect(degradeCss).toContain('[data-deco="low"]');
	});

	it("减少动效：所有元素的 animation / transition 压到 0.01ms，脉冲、连线与浮层位移停掉", () => {
		const block = cssBlock(degradeCss, "@media (prefers-reduced-motion: reduce)");
		expect(block).toContain("animation-duration: 0.01ms !important");
		expect(block).toContain("transition-duration: 0.01ms !important");
		expect(block).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{/);
		expect(block).toContain(".pulse-ring::after");
		expect(block).toContain("animation: none");
		expect(block).toContain(".edge-anim");
	});

	it("玻璃面配方：glass-72 底、blur(20px) saturate(140%)、glass-border 描边；顶栏用 glass-60", () => {
		const glass = /\.glass-surface\s*\{([^}]*)\}/.exec(degradeCss)?.[1] ?? "";
		expect(glass).toContain("background: var(--glass-72)");
		expect(glass).toContain("backdrop-filter: blur(20px) saturate(140%)");
		expect(glass).toContain("-webkit-backdrop-filter: blur(20px) saturate(140%)");
		expect(glass).toContain("border: 1px solid var(--glass-border)");
		expect(glass).toContain("var(--shadow-glass)");
		const topbar = /\.glass-surface--topbar\s*\{([^}]*)\}/.exec(degradeCss)?.[1] ?? "";
		expect(topbar).toContain("background: var(--glass-60)");
	});

	for (const media of [
		"@media (prefers-reduced-transparency: reduce)",
		"@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))",
	]) {
		it(`${media}：玻璃面回退 raised-2 实底 + border + shadow-card，无 blur`, () => {
			const block = cssBlock(degradeCss, media);
			expect(block).toContain(".glass-surface");
			expect(block).toContain(".glass-surface--topbar");
			expect(block).toContain("background: var(--raised-2)");
			expect(block).toContain("backdrop-filter: none");
			expect(block).toContain("border-color: var(--border)");
			expect(block).toContain("var(--shadow-card)");
			expect(block).toContain("var(--hairline)");
		});
	}

	it('data-deco="low"：去顶部柔光、点阵、外发光、呼吸光晕，保留状态色', () => {
		const bare = /\[data-deco="low"\]\s*\{([^}]*)\}/.exec(degradeCss)?.[1] ?? "";
		expect(bare).toContain("--glow: transparent");
		expect(bare).toContain("--glow-0: transparent");
		expect(bare).toContain("--dot-grid: transparent");
		expect(bare).toContain("--sel-glow: transparent");
		expect(bare).toContain("--run-glow: transparent");
		expect(bare).toContain("--shadow-run: none");
		expect(bare).toContain("--shadow-sel: 0 0 0 var(--sw-select) var(--accent)");
		// 状态色一个都不动
		for (const status of ["ok", "warn", "danger", "running", "queued", "skipped"]) {
			expect(bare).not.toContain(`--${status}:`);
			expect(bare).not.toContain(`--${status}-bg:`);
		}
		expect(degradeCss).toContain('[data-deco="low"] .glow-top');
		expect(degradeCss).toContain('[data-deco="low"] .dot-grid');
		expect(degradeCss).toContain('[data-deco="low"] .pulse-ring::after');
		expect(degradeCss).toContain('[data-deco="low"] .edge-anim');
		// 画布点阵是 SVG（FlowCanvas 的 Background），不是 background-image：低装饰直接藏掉背景层
		const svgBg = /\[data-deco="low"\][^{]*\.react-flow__background\s*\{([^}]*)\}/.exec(
			stripComments(degradeCss),
		)?.[1];
		expect(svgBg).toContain("display: none");
		// 读点色的地方（画布 SVG；场景列表的卡片缩略图在 04-A 改版里去掉后只剩这一处）读 --dot-grid，透明后一起消失
		expect(read(join(srcDir, "components/canvas/FlowCanvas.tsx"))).toContain(
			'color="var(--dot-grid)"',
		);
	});

	it('低装饰与高对比度同时生效时低装饰赢：:root[data-deco="low"] 优先级高于高对比度的 :root，--dot-grid 保持 transparent', () => {
		const css = stripComments(degradeCss);
		const contrast = cssBlock(css, "@media (prefers-contrast: more)");
		expect(contrast).toContain("--dot-grid: var(--glass-border)");
		// 高对比度块写在 :root 上（0,1,0）
		expect(contrast).toMatch(/:root\s*\{[^}]*--dot-grid:\s*var\(--glass-border\)/);
		// 低装饰的变量块选择器里带 :root[data-deco="low"]（0,2,0），与高对比度的 :root 同时命中时后者赢不了
		const lowRule = /([^{}]+)\{([^}]*--dot-grid:\s*transparent;[^}]*)\}/.exec(css);
		expect(lowRule, "找不到低装饰的 --dot-grid: transparent 规则").toBeTruthy();
		const selectors = (lowRule?.[1] ?? "").split(",").map((s) => s.trim());
		expect(selectors).toContain(':root[data-deco="low"]');
		expect(selectors).toContain('[data-deco="low"]');
		// 低装饰规则里不再写下不影响 SVG 的 background-image: none 给画布背景
		const lowBody = lowRule?.[2] ?? "";
		expect(lowBody).toContain("--dot-grid: transparent");
		expect(lowBody).toContain("--glow: transparent");
		// 复现级联：两个候选声明都作用于根元素，优先级高者胜出，结果是透明
		const specificity = (sel: string) => {
			const attrs = (sel.match(/\[[^\]]+\]/g) ?? []).length;
			const pseudoClasses = (sel.match(/(?<!:):[\w-]+/g) ?? []).length;
			return attrs + pseudoClasses;
		};
		expect(specificity(':root[data-deco="low"]')).toBeGreaterThan(specificity(":root"));
	});

	it("D-06 prefers-contrast: more 映射到 Iris token（提亮描边与辅助文字、加粗焦点环）", () => {
		const block = cssBlock(degradeCss, "@media (prefers-contrast: more)");
		expect(block).toContain("--border: var(--border-strong)");
		expect(block).toContain("--border-strong: var(--fg-3)");
		expect(block).toContain("--border-field: var(--fg-2)");
		expect(block).toContain("--fg-3: var(--fg-2)");
		expect(block).toContain("--wire: var(--fg-3)");
		expect(block).toContain("--sw-focus: 3px");
	});

	it("D-06 forced-colors: active 仍保留在 app.css", () => {
		expect(appCss).toContain("@media (forced-colors: active)");
	});

	it("app.css 把 degrade.css 放进 components 层，主题 token 放进 theme 层", () => {
		expect(appCss).toMatch(/@import "\.\/iris-themes\.css" layer\(theme\)/);
		expect(appCss).toMatch(/@import "\.\/tokens\.css" layer\(theme\)/);
		expect(appCss).toMatch(/@import "\.\/degrade\.css" layer\(components\)/);
		expect(appCss).toMatch(/@layer theme, base, vendor, components, utilities;/);
	});

	it("焦点环：全局 :focus-visible 用 --focus 与 --sw-focus", () => {
		expect(appCss).toMatch(
			/:focus-visible\s*\{[^}]*outline:\s*var\(--sw-focus\)\s+solid\s+var\(--focus\)/,
		);
	});
});

describe("旧 token 清理与 @theme inline 映射", () => {
	it("组件源码里没有旧 token 的 class 名或 CSS 变量", () => {
		const legacyClasses = [
			"signal",
			"signal-fg",
			"signal-line",
			"signal-soft",
			"signal-fill",
			"selected",
			"selected-bg",
			"selected-ring",
			"selection-bg",
			"ok-soft",
			"ok-line",
			"ok-fill",
			"warn-fg",
			"warn-soft",
			"warn-line",
			"warn-fill",
			"danger-fg",
			"danger-soft",
			"danger-line",
			"danger-fill",
			"pending",
			"pending-fill",
			"cancelled",
			"stopped",
			"stopped-fill",
			"log-debug",
			"log-info",
			"log-warn",
			"log-error",
			"border-soft",
			"border-control",
			"inset",
			"track",
			"primary",
			"primary-hover",
			"primary-foreground",
			"shadow-float",
			"shadow-pop",
			"shadow-inset-top",
			"canvas-bg",
			"canvas-grid",
			"canvas-node-bg",
			"canvas-node-border",
			"canvas-node-hover",
			"canvas-node-selected",
			"canvas-node-selected-ring",
			"canvas-port",
			"canvas-edge",
			"canvas-edge-selected",
			"canvas-edge-dispatch",
			"canvas-subflow",
			"canvas-subflow-fg",
			"canvas-subflow-line",
			"canvas-subflow-soft",
			"canvas-minimap-mask",
		];
		const classPattern = new RegExp(
			`\\b(?:bg|text|border|ring|outline|fill|stroke|divide|from|via|to)-(${legacyClasses.join("|")})(?![\\w-])`,
		);
		const legacyVars = [
			...legacyClasses.map((c) => `--${c}`),
			"--selection-bg",
			"--border-soft",
			"--border-control",
			"--sidebar-width",
			"--sidebar-width-collapsed",
			"--topbar-height",
			"--motion-fast",
			"--motion-base",
			"--motion-slow",
			"--motion-progress",
			"--motion-ease-out",
			"--pulse-period",
			"--scrollbar-thumb",
			"--scrollbar-track",
			"--elevation-float",
			"--elevation-pop",
			"--elevation-inset-top",
			"--radius",
			"--radius-sm",
		];
		const varPattern = new RegExp(`\\((${legacyVars.join("|")})(?![\\w-])\\)`);
		const hits: string[] = [];
		for (const file of sources(srcDir)) {
			const rel = relative(srcDir, file);
			if (rel.startsWith("styles/")) continue; // styles 层由上面的规则守
			const lines = read(file).split("\n");
			lines.forEach((line, i) => {
				for (const m of line.matchAll(new RegExp(classPattern.source, "g"))) {
					// 新 token 名里含旧名子串的（如 bg-border-strong 含 border）不误报：正则已用边界排除
					hits.push(`${rel}:${i + 1} class ${m[0]}`);
				}
				for (const m of line.matchAll(new RegExp(varPattern.source, "g"))) {
					hits.push(`${rel}:${i + 1} var ${m[0]}`);
				}
				for (const m of line.matchAll(/\bshadow-(float|pop|inset-top)\b/g)) {
					hits.push(`${rel}:${i + 1} ${m[0]}`);
				}
			});
		}
		// 注：字号阶梯（10 级 --text-*）由 styles/typography.test.ts 检查（#1396，docs/design/iris/M4-spec/SPEC.md 的 3.2）。
		expect(hits).toEqual([]);
	});

	it("全仓 var(--…) / Tailwind (--…) 引用的自定义属性都有定义（防再出现 --node-ground-tint 这类悬空引用）", () => {
		// CSS 里声明的（所有样式文件）
		const declared = new Set<string>();
		for (const name of readdirSync(stylesDir).filter((f) => f.endsWith(".css"))) {
			const css = stripComments(read(join(stylesDir, name)));
			for (const m of css.matchAll(/(--[\w-]+)\s*:/g)) declared.add(m[1] as string);
		}
		// TS / TSX 里运行时写入的（style 对象的键、setProperty、CSSProperties 字面量）
		const tsFiles = [...sources(srcDir), ...sources(join(webRoot, "e2e"))];
		for (const file of tsFiles) {
			const text = read(file);
			for (const m of text.matchAll(/["']?(--[\w-]+)["']?\s*:/g)) declared.add(m[1] as string);
			for (const m of text.matchAll(/setProperty\(\s*["'](--[\w-]+)["']/g))
				declared.add(m[1] as string);
		}
		// 运行时才由 Radix / floating-ui 写进 style 的属性（不写在源码里）
		const runtime = new Set(["--anchor-width", "--available-height", "--transform-origin"]);
		const missing = new Map<string, string[]>();
		for (const file of tsFiles) {
			const rel = relative(webRoot, file);
			for (const m of read(file).matchAll(/var\((--[\w-]+)/g)) {
				const name = m[1] as string;
				if (!declared.has(name) && !runtime.has(name))
					missing.set(name, [...(missing.get(name) ?? []), rel]);
			}
			// Tailwind v4 的简写：h-(--shell-topbar)、duration-(--dur-base) 等
			for (const m of read(file).matchAll(/\((--[\w-]+)\)/g)) {
				const name = m[1] as string;
				if (!declared.has(name) && !runtime.has(name))
					missing.set(name, [...(missing.get(name) ?? []), rel]);
			}
		}
		expect([...missing.entries()]).toEqual([]);
	});

	it("tokens.css 不再定义旧基础色与旧三层变量", () => {
		const decls = stripComments(tokensCss);
		for (const legacy of [
			"--base-",
			"--inset:",
			"--track:",
			"--border-soft:",
			"--border-control:",
			"--signal",
			"--selected",
			"--selection-bg",
			"--ok-soft",
			"--ok-line",
			"--ok-fill",
			"--warn-fg",
			"--warn-soft",
			"--warn-line",
			"--warn-fill",
			"--danger-fg",
			"--danger-soft",
			"--danger-line",
			"--danger-fill",
			"--pending",
			"--cancelled",
			"--stopped",
			"--log-",
			"--elevation-",
			"--motion-",
			"--pulse-period",
			"--scrollbar-",
			"--sidebar-width",
			"--topbar-height",
			"--radius:",
			"--radius-sm:",
			"--canvas-bg:",
			"--canvas-grid:",
			"--canvas-node-bg:",
			"--canvas-port:",
			"--canvas-subflow",
			"--canvas-minimap-mask:",
		]) {
			expect(decls, `tokens.css 仍含 ${legacy}`).not.toContain(legacy);
		}
	});

	it("--accent 不被 shadcn 语义占用，旧 shadcn 兼容别名已退役（#1415）", () => {
		expect(tokensCss).not.toMatch(/--accent\s*:\s*var\(--raised-2\)/);
		expect(tokensCss).not.toMatch(/--accent-foreground\s*:/);
		for (const retired of [
			"--background:",
			"--foreground:",
			"--card:",
			"--card-foreground:",
			"--popover:",
			"--popover-foreground:",
			"--secondary:",
			"--secondary-foreground:",
			"--muted:",
			"--muted-foreground:",
			"--ui-accent:",
			"--ui-accent-foreground:",
			"--destructive:",
			"--input:",
			"--ring:",
		]) {
			expect(tokensCss, `tokens.css 仍含旧别名 ${retired}`).not.toContain(retired);
			expect(appCss, `app.css 仍含旧别名 ${retired}`).not.toContain(`--color-${retired.slice(2)}`);
		}
		expect(appCss).toMatch(/--color-accent\s*:\s*var\(--accent\);/);
		expect(appCss).toMatch(/--color-accent-fg\s*:\s*var\(--accent-fg\);/);
	});

	it("app.css 的 @theme inline 把 46 色逐一映射为工具类（--color-<token>: var(--<token>)）", () => {
		const mapped = new Map(
			[...appCss.matchAll(/--color-([\w-]+)\s*:\s*var\((--[\w-]+)\);/g)].map((m) => [m[1], m[2]]),
		);
		const missing = colorNames.filter((name) => mapped.get(name) !== `--${name}`);
		expect(missing).toEqual([]);
		// 圆角 8 档、阴影 6 档
		for (const r of floatNames.filter((n) => n.startsWith("r-"))) {
			expect(appCss, `--radius-${r.slice(2)}`).toMatch(
				new RegExp(`--radius-${r.slice(2)}\\s*:\\s*var\\(--${r}\\);`),
			);
		}
		for (const s of ["card", "menu", "glass", "modal", "sel", "run"]) {
			expect(appCss).toMatch(new RegExp(`--shadow-${s}\\s*:\\s*var\\(--shadow-${s}\\);`));
		}
		expect(appCss).toMatch(/--color-\*:\s*initial;/);
		expect(appCss).toMatch(/--radius-\*:\s*initial;/);
		expect(appCss).toMatch(/--shadow-\*:\s*initial;/);
	});

	it("D-07 保留项仍是旧值、不随主题切换（chart / 批注 / 连接段 / 运行完成区）", () => {
		expect(tokensCss).toContain("--chart-1: #d4d4d4;");
		expect(tokensCss).toContain("--chart-2: #8aa4c0;");
		expect(tokensCss).toContain("--chart-3: #7a7a7a;");
		expect(tokensCss).toContain("--chart-4: #456e97;");
		expect(tokensCss).toContain("--chart-grid: rgba(255, 255, 255, 0.05);");
		expect(tokensCss).toContain("--canvas-edge-travelled: #a8a8a8;");
		expect(tokensCss).toContain("--canvas-edge-ahead: #5a5a5a;");
		// 旧 canvas-bg = 旧 bg = #1a1a1a；旧边色 = 旧 fg-3（#969696）40% 混在 #1a1a1a 上（≈ #4c4c4c）
		expect(tokensCss).toContain("--canvas-run-done-bg: #1a1a1a;");
		expect(tokensCss).toContain(
			"--canvas-run-done-border: color-mix(in srgb, #969696 40%, #1a1a1a);",
		);
		expect(tokensCss).toContain("--canvas-annotation-panel: oklch(");
		// 节点底色（data-ground）：批注框底板 / 画布旧底色 / 子流程区域实色 surface，子流程写在最后（区域叠在批注框上）
		const ground = stripComments(tokensCss);
		const panel = /\[data-ground\]\s*\{([^}]*--node-ground[^}]*)\}/.exec(ground)?.[1] ?? "";
		expect(panel).toContain("--node-ground: var(--canvas-annotation-panel)");
		expect(panel).toContain("--canvas-run-done-bg: var(--node-ground)");
		expect(panel).toContain(
			"--canvas-run-done-border: color-mix(in srgb, #969696 40%, var(--node-ground))",
		);
		const canvas = /\[data-ground="canvas"\]\s*\{([^}]*)\}/.exec(ground)?.[1] ?? "";
		expect(canvas).toContain("--node-ground: #1a1a1a");
		const subflow = /\[data-ground-subflow\]\s*\{([^}]*)\}/.exec(ground)?.[1] ?? "";
		expect(subflow).toContain("--node-ground: var(--surface)");
		expect(ground.indexOf("[data-ground-subflow]")).toBeGreaterThan(
			ground.indexOf('[data-ground="canvas"]'),
		);
		// 子流程区域画的是实色 bg-surface；下沉卡片不能引用已删除的 --node-ground-tint 渐变
		expect(read(join(srcDir, "components/canvas/SubflowRegions.tsx"))).toContain("bg-surface");
		expect(tokensCss).not.toContain("--node-ground-tint");
		for (const file of sources(srcDir)) {
			expect(read(file), relative(srcDir, file)).not.toContain("--node-ground-tint");
		}
		// 保留项不出现在任何 [data-theme] 覆盖块
		for (const [theme, block] of themeBlocks) {
			const legacy = [...block.decls.keys()].filter((n) => /^--(chart|canvas-)/.test(n));
			expect(legacy, `${theme} 覆盖了 D-07 保留项`).toEqual([]);
		}
		// @theme inline 仍暴露这些保留项
		for (const name of [
			"chart-1",
			"chart-2",
			"chart-3",
			"chart-4",
			"chart-grid",
			"canvas-edge-travelled",
			"canvas-edge-ahead",
			"canvas-run-done-bg",
			"canvas-run-done-border",
		]) {
			expect(appCss).toMatch(new RegExp(`--color-${name}\\s*:\\s*var\\(--${name}\\);`));
		}
	});
});

/** 从 css 文本里取一个 at-rule 块的大括号内容（按括号配对）。 */
function cssBlock(rawCss: string, header: string): string {
	// 先去掉注释：文件头的注释里也列了这几个选择器
	const css = stripComments(rawCss);
	const start = css.indexOf(header);
	if (start < 0) throw new Error(`找不到 ${header}`);
	const open = css.indexOf("{", start + header.length);
	let depth = 0;
	for (let i = open; i < css.length; i++) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}") {
			depth--;
			if (depth === 0) return css.slice(open + 1, i);
		}
	}
	throw new Error(`${header} 没有闭合`);
}

/** 假的根元素：dataset 与 removeAttribute 足够 applyTheme / initTheme 用。 */
function fakeRoot() {
	const removed: string[] = [];
	const el = {
		dataset: {} as Record<string, string>,
		removeAttribute(name: string) {
			removed.push(name);
			if (name === "data-theme") delete el.dataset.theme;
		},
	} as unknown as HTMLElement;
	return { el, removed };
}

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}
