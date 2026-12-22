/**
 * `design-rules.test.ts` / `design-rules-themes.test.ts` 的共用辅助（#1397，docs/design/iris/M4-spec/SPEC.md 的 8.7）。
 * 颜色计算（sRGB、WCAG 对比度、OKLab ΔE、CIEDE2000 + Machado 色盲模拟）、主题样式解析与违规判定。
 * 全部是纯函数：输入字符串 / JSON，反例夹具直接喂进来就能证明规则会拦。
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** 颜色：rgb 三个通道 0..1，alpha 0..1。 */
export type Rgba = { rgb: [number, number, number]; alpha: number };

export function parseColor(value: string): Rgba {
	const text = value.trim();
	const rgba = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/i.exec(text);
	if (rgba) {
		return {
			rgb: [Number(rgba[1]) / 255, Number(rgba[2]) / 255, Number(rgba[3]) / 255],
			alpha: rgba[4] === undefined ? 1 : Number(rgba[4]),
		};
	}
	const hex = /^#([0-9a-f]{6})$/i.exec(text);
	if (!hex) throw new Error(`无法解析的颜色：${value}`);
	const h = hex[1] as string;
	const channel = (i: number) => Number.parseInt(h.slice(i, i + 2), 16) / 255;
	return { rgb: [channel(0), channel(2), channel(4)], alpha: 1 };
}

/** top 叠在 under 上（alpha 合成），结果不透明。 */
export const over = (top: Rgba, under: Rgba): Rgba => ({
	rgb: top.rgb.map((c, i) => c * top.alpha + (under.rgb[i] ?? 0) * (1 - top.alpha)) as [
		number,
		number,
		number,
	],
	alpha: 1,
});

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export const luminance = ({ rgb }: Rgba) => {
	const [r, g, b] = rgb.map(linear) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG 2.2 对比度。 */
export const contrast = (a: Rgba, b: Rgba) => {
	const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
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

/** OKLab 欧氏距离 ×100（D-07 延用的图表线 / 状态形状色差，阈值 ≥ 7 / ≥ 10）。 */
export const oklabDeltaE = (a: Rgba, b: Rgba) => {
	const [x, y] = [oklab(a), oklab(b)];
	return Math.hypot(...x.map((v, i) => v - (y[i] ?? 0))) * 100;
};

type Srgb255 = [number, number, number];
type Lab = [number, number, number];

const hexTo255 = (hex: string): Srgb255 => {
	const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
	if (!m) throw new Error(`不是 6 位十六进制颜色：${hex}`);
	const h = m[1] as string;
	return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as Srgb255;
};
const toLinear255 = (c: number) => {
	const v = c / 255;
	return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const fromLinear255 = (v: number) => {
	const c = Math.min(1, Math.max(0, v));
	return (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255;
};
const toHex = (rgb: Srgb255) =>
	`#${rgb
		.map((c) =>
			Math.round(Math.min(255, Math.max(0, c)))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;

const rgbToLab = (rgb: Srgb255): Lab => {
	const [r, g, b] = rgb.map(toLinear255) as Srgb255;
	const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
	const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
	const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
	const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
	const [fx, fy, fz] = [f(x), f(y), f(z)] as Lab;
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

/** CIEDE2000（Sharma 2005），kL = kC = kH = 1。 */
function ciede2000([l1, a1, b1]: Lab, [l2, a2, b2]: Lab): number {
	const rad = Math.PI / 180;
	const c1 = Math.hypot(a1, b1);
	const c2 = Math.hypot(a2, b2);
	const cBar = (c1 + c2) / 2;
	const cBar7 = cBar ** 7;
	const g = 0.5 * (1 - Math.sqrt(cBar7 / (cBar7 + 25 ** 7)));
	const a1p = (1 + g) * a1;
	const a2p = (1 + g) * a2;
	const c1p = Math.hypot(a1p, b1);
	const c2p = Math.hypot(a2p, b2);
	const hue = (b: number, a: number) =>
		a === 0 && b === 0 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
	const h1p = c1p === 0 ? 0 : hue(b1, a1p);
	const h2p = c2p === 0 ? 0 : hue(b2, a2p);
	const dLp = l2 - l1;
	const dCp = c2p - c1p;
	let dhp = 0;
	if (c1p * c2p !== 0) {
		dhp = h2p - h1p;
		if (dhp > 180) dhp -= 360;
		else if (dhp < -180) dhp += 360;
	}
	const dHp = 2 * Math.sqrt(c1p * c2p) * Math.sin((dhp / 2) * rad);
	const lBarP = (l1 + l2) / 2;
	const cBarP = (c1p + c2p) / 2;
	let hBarP = h1p + h2p;
	if (c1p * c2p !== 0) {
		if (Math.abs(h1p - h2p) <= 180) hBarP = (h1p + h2p) / 2;
		else if (h1p + h2p < 360) hBarP = (h1p + h2p + 360) / 2;
		else hBarP = (h1p + h2p - 360) / 2;
	}
	const t =
		1 -
		0.17 * Math.cos((hBarP - 30) * rad) +
		0.24 * Math.cos(2 * hBarP * rad) +
		0.32 * Math.cos((3 * hBarP + 6) * rad) -
		0.2 * Math.cos((4 * hBarP - 63) * rad);
	const dTheta = 30 * Math.exp(-(((hBarP - 275) / 25) ** 2));
	const cBarP7 = cBarP ** 7;
	const rc = 2 * Math.sqrt(cBarP7 / (cBarP7 + 25 ** 7));
	const sl = 1 + (0.015 * (lBarP - 50) ** 2) / Math.sqrt(20 + (lBarP - 50) ** 2);
	const sc = 1 + 0.045 * cBarP;
	const sh = 1 + 0.015 * cBarP * t;
	const rt = -Math.sin(2 * dTheta * rad) * rc;
	return Math.sqrt(
		(dLp / sl) ** 2 + (dCp / sc) ** 2 + (dHp / sh) ** 2 + rt * (dCp / sc) * (dHp / sh),
	);
}

/** 两个十六进制颜色的 CIEDE2000 色差（D65）。色盲模拟后取整回 8 位十六进制再算（与主题包实测同法）。 */
export const deltaE2000 = (a: string, b: string) =>
	ciede2000(rgbToLab(hexTo255(a)), rgbToLab(hexTo255(b)));

export type CvdKind = "protan" | "deutan";

// Machado 2009 色觉缺陷模拟矩阵，严重度 1.0（sRGB 线性空间）。
const MACHADO: Record<CvdKind, Srgb255[]> = {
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
};

/** 色觉缺陷模拟：返回模拟后色（6 位十六进制，小写）。 */
export function simulateCvd(hex: string, kind: CvdKind): string {
	const lin = hexTo255(hex).map(toLinear255) as Srgb255;
	const matrix = MACHADO[kind];
	const out = matrix.map((row) =>
		fromLinear255(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]),
	) as Srgb255;
	return toHex(out);
}

/** docs/design/iris/M3-palettes/themes/iris-themes.json 的结构（只列测试用到的字段）。 */
type TokenRecord = { hex: string; alpha: number; rgba: string };
export type ThemeJson = {
	order: string[];
	default: string;
	palettes: Record<
		string,
		{
			tokens: {
				color: Record<string, TokenRecord>;
				float: Record<string, { value: number }>;
			};
			effect: Record<string, TokenRecord>;
		}
	>;
};

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const norm = (value: string) => value.replace(/\s+/g, "").toLowerCase();

type CssBlock = { selector: string; decls: Map<string, string> };
export type ThemeCss = { root: CssBlock; overrides: Map<string, CssBlock> };

function parseBlock(selector: string, body: string): CssBlock {
	const decls = new Map<string, string>();
	for (const m of stripComments(body).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
		decls.set(m[1] as string, norm(m[2] as string));
	}
	return { selector, decls };
}

/** 解析 iris-themes.css：`:root`（zinc）+ 各 `[data-theme="…"]` 覆盖块。 */
export function parseThemeCss(css: string): ThemeCss {
	const clean = stripComments(css);
	const rootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(clean);
	if (!rootMatch) throw new Error("iris-themes.css 里找不到 :root 块");
	const overrides = new Map<string, CssBlock>();
	for (const m of clean.matchAll(/\[data-theme="([\w-]+)"\]\s*\{([\s\S]*?)\n\}/g)) {
		overrides.set(m[1] as string, parseBlock(m[1] as string, m[2] as string));
	}
	return { root: parseBlock(":root", rootMatch[1] as string), overrides };
}

/** 取 css 文本里 `header` 对应的 at-rule / 规则块的大括号内容（按括号配对，先去注释）。 */
export function cssBlock(rawCss: string, header: string): string {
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

/**
 * 加①「主题完整性」：iris-themes.json 的 5 套 × 46 色 + 4 效果色 + 15 float 与 iris-themes.css 的
 * `:root` / `[data-theme]` 块逐值一致。float（圆角、描边宽）只在 `:root`，覆盖块不得重写。
 */
export function themeCompletenessViolations(css: string, json: ThemeJson): string[] {
	const parsed = parseThemeCss(css);
	const out: string[] = [];
	const expected = json.order;
	for (const theme of expected) {
		const palette = json.palettes[theme];
		if (!palette) {
			out.push(`${theme}: json 里没有这套主题`);
			continue;
		}
		const block = theme === json.default ? parsed.root : parsed.overrides.get(theme);
		if (!block) {
			out.push(`${theme}: iris-themes.css 里没有对应的块`);
			continue;
		}
		for (const [name, token] of Object.entries(palette.tokens.color)) {
			const got = block.decls.get(`--${name}`);
			if (got !== norm(token.rgba))
				out.push(`${theme} --${name}: 期望 ${token.rgba}，实际 ${got ?? "缺失"}`);
		}
		for (const [name, effect] of Object.entries(palette.effect)) {
			const got = block.decls.get(`--${name}`);
			if (got !== norm(effect.rgba))
				out.push(`${theme} 效果 --${name}: 期望 ${effect.rgba}，实际 ${got ?? "缺失"}`);
		}
		for (const [name, effect] of Object.entries(json.palettes[json.default]?.effect ?? {})) {
			if (!(name in palette.effect)) out.push(`${theme}: 缺效果色 ${name}（${effect.rgba}）`);
		}
		for (const [name, float] of Object.entries(palette.tokens.float)) {
			const got = parsed.root.decls.get(`--${name}`);
			if (got !== `${float.value}px`)
				out.push(`:root --${name}: 期望 ${float.value}px，实际 ${got ?? "缺失"}`);
			if (theme !== json.default && block.decls.has(`--${name}`))
				out.push(`${theme} 覆盖块重写了 float --${name}`);
		}
	}
	// 覆盖块里不该有多余的颜色变量（名字对不上 json）；每套主题都必须有全部颜色与效果色
	const defaultColors = new Set(Object.keys(json.palettes[json.default]?.tokens.color ?? {}));
	const defaultEffects = new Set(Object.keys(json.palettes[json.default]?.effect ?? {}));
	const allColors = new Set(defaultColors);
	const allEffects = new Set(defaultEffects);
	for (const theme of expected) {
		const palette = json.palettes[theme];
		if (!palette) continue;
		for (const key of Object.keys(palette.tokens.color)) allColors.add(key);
		for (const key of Object.keys(palette.effect)) allEffects.add(key);
	}
	for (const theme of expected) {
		const palette = json.palettes[theme];
		if (!palette) continue;
		for (const key of allColors)
			if (!(key in palette.tokens.color)) out.push(`${theme}: 缺颜色 ${key}`);
		for (const key of allEffects)
			if (!(key in palette.effect)) out.push(`${theme}: 缺效果色 ${key}`);
	}
	return out;
}

/**
 * 加②「主题切换」：`data-theme` 只改颜色。覆盖块不得出现 `--r-*` / `--sw-*` / 字体 / 动效 / 壳层尺寸等非颜色变量，
 * 也不得有 `[data-theme="zinc"]`（无属性即 zinc）。
 */
export function themeSwitchViolations(css: string): string[] {
	const clean = stripComments(css);
	const out: string[] = [];
	if (/\[data-theme="zinc"\]/.test(clean))
		out.push('[data-theme="zinc"]: zinc 应为无属性，不写覆盖块');
	const nonColor =
		/^--(r-|sw-|font-|dur-|ease-|shell-|text-selection|slide-|menu-shift|palette-scale)/;
	const parsed = parseThemeCss(css);
	for (const [theme, block] of parsed.overrides) {
		for (const name of block.decls.keys())
			if (nonColor.test(name)) out.push(`${theme}: 覆盖块改了非颜色变量 ${name}`);
	}
	// 主题切换块（覆盖块）里的值只应是颜色 / 效果色 / 主题字面量：值里不该出现 px 以外的长度（圆角、描边宽）
	for (const [theme, block] of parsed.overrides) {
		for (const [name, value] of block.decls)
			if (/^--(r|sw)-/.test(name) || /^--dur-/.test(name)) out.push(`${theme}: ${name} = ${value}`);
	}
	return out;
}

/** 加⑤「真 alpha」：带 alpha（alpha < 1）的 token 必须写成 `rgba()` 且 alpha < 1；不透明的必须是 6 位十六进制。 */
export function alphaViolations(json: ThemeJson): string[] {
	const out: string[] = [];
	for (const theme of json.order) {
		const palette = json.palettes[theme];
		if (!palette) {
			out.push(`${theme}: json 里没有这套主题`);
			continue;
		}
		const entries: [string, TokenRecord][] = [
			...Object.entries(palette.tokens.color),
			...Object.entries(palette.effect),
		];
		for (const [name, token] of entries) {
			const rgba = token.rgba.trim();
			if (token.alpha < 1) {
				const m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(rgba);
				if (!m) {
					out.push(`${theme} ${name}: alpha ${token.alpha} < 1，但值是 ${rgba}（应为 rgba()）`);
				} else if (!(Number(m[4]) < 1 && Number(m[4]) > 0)) {
					out.push(`${theme} ${name}: rgba 的 alpha ${m[4]} 不在 (0, 1)`);
				}
			} else if (!/^#[0-9a-f]{6}$/i.test(rgba)) {
				out.push(`${theme} ${name}: 不透明 token 应为 6 位十六进制，实际 ${rgba}`);
			}
		}
	}
	return out;
}

/**
 * 加⑥「降级规则存在」：app.css（或 degrade.css）必须含四个选择器（reduced-motion / reduced-transparency /
 * 无 backdrop-filter 的 @supports not / data-deco="low"），reduced-motion 下 animation / transition 压到 0ms，
 * 减少透明与无 backdrop-filter 两种回退都是 raised-2 实底 + 无 blur。
 */
export function degradeViolations(css: string): string[] {
	const clean = stripComments(css);
	const out: string[] = [];
	const headers = [
		"@media (prefers-reduced-motion: reduce)",
		"@media (prefers-reduced-transparency: reduce)",
		'[data-deco="low"]',
	];
	for (const header of headers) if (!clean.includes(header)) out.push(`缺选择器 ${header}`);
	if (!/@supports\s+not\s*\([^{]*backdrop-filter/.test(clean))
		out.push("缺 @supports not (… backdrop-filter …) 选择器");
	let motion = "";
	try {
		motion = cssBlock(clean, "@media (prefers-reduced-motion: reduce)");
	} catch {
		// 上面已经记过缺选择器
	}
	if (motion) {
		// 字面正则（不以字符串拼 RegExp：reference-tree-check 的规则 C 要求能静态确定）
		if (!/animation-duration:\s*0(?:\.0+1)?m?s\s*!important/.test(motion))
			out.push("prefers-reduced-motion: 缺 animation-duration: 0.01ms !important");
		if (!/transition-duration:\s*0(?:\.0+1)?m?s\s*!important/.test(motion))
			out.push("prefers-reduced-motion: 缺 transition-duration: 0.01ms !important");
		if (!/animation:\s*none/.test(motion))
			out.push("prefers-reduced-motion: 缺 animation: none 停掉脉冲 / 连线");
	} else if (clean.includes("@media (prefers-reduced-motion: reduce)")) {
		out.push("prefers-reduced-motion 块无法解析");
	}
	for (const header of [
		"@media (prefers-reduced-transparency: reduce)",
		"@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))",
	]) {
		let block = "";
		try {
			block = cssBlock(clean, header);
		} catch {
			out.push(`无法解析 ${header}`);
			continue;
		}
		if (!/background:\s*var\(--raised-2\)/.test(block))
			out.push(`${header}: 回退不是 raised-2 实底`);
		if (!/backdrop-filter:\s*none/.test(block)) out.push(`${header}: 回退没有去掉 backdrop-filter`);
	}
	// 低装饰：去掉外发光（--glow 透明）与呼吸 / 流动光晕，保留状态色
	let low = "";
	try {
		low = cssBlock(clean, ':root[data-deco="low"]');
	} catch {
		out.push('无法解析 :root[data-deco="low"]');
	}
	if (low) {
		if (!/--glow:\s*transparent/.test(low)) out.push('data-deco="low": 没有去掉 --glow');
		if (!/--shadow-run:\s*none/.test(low)) out.push('data-deco="low": 没有去掉 --shadow-run');
	}
	return out;
}

/**
 * 加⑦「焦点」：全局 `:focus-visible { outline: var(--sw-focus) solid var(--focus); outline-offset: 2px; }`
 * （--sw-focus = 2px），且任何 `:focus-visible` 规则里都不写 transition / duration / ease / animation（0ms 立即出现）。
 */
export function focusRingViolations(appCss: string, themesCss = ""): string[] {
	const clean = stripComments(appCss);
	const out: string[] = [];
	const rule = /:focus-visible\s*\{([^}]*)\}/.exec(clean);
	if (!rule) {
		out.push("app.css 里找不到全局 :focus-visible 规则");
	} else {
		const body = rule[1] as string;
		if (!/outline:\s*var\(--sw-focus\)\s+solid\s+var\(--focus\)\s*;/.test(body))
			out.push(":focus-visible 的 outline 不是 var(--sw-focus) solid var(--focus)");
		if (!/outline-offset:\s*2px\s*;/.test(body)) out.push(":focus-visible 缺 outline-offset: 2px");
	}
	if (themesCss && !/--sw-focus:\s*2px\s*;/.test(themesCss))
		out.push("iris-themes.css 的 --sw-focus 不是 2px");
	for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const selector = m[1] as string;
		const body = m[2] as string;
		if (!selector.includes(":focus-visible")) continue;
		if (
			/\b(?:transition|transition-duration|transition-property|animation|animation-duration|ease|easing)\b/.test(
				body,
			)
		)
			out.push(`:focus-visible 规则里写了过渡：${selector.trim().replace(/\s+/g, " ")}`);
	}
	return out;
}

/** 加⑦（源码侧）：Tailwind 类里不得对 `focus-visible:` 写 transition / duration / ease / animate。 */
export function focusTransitionClassViolations(line: string): string[] {
	const found: string[] = [];
	for (const m of line.matchAll(
		/\bfocus-visible:(?:[\w-]+:)*(?:transition|duration|ease|animate)(?:-[\w[\].()%]+)?!?/g,
	))
		found.push(m[0]);
	return found;
}

/** 加⑪「主题字面量」：源码 / 非主题样式里不得出现 `rgba(0,0,0…)` / `rgb(0,0,0)` 字面阴影墨色，应引用 `--shadow-*`。 */
export function literalInkViolations(text: string): string[] {
	return [...text.matchAll(/(?<![a-zA-Z])rgba?\(\s*0\s*,\s*0\s*,\s*0\b/g)].map((m) => m[0]);
}

/** 加⑤（源码侧）：不得用 `color-mix()` 现算 token。 */
export function colorMixViolations(text: string): string[] {
	return [...text.matchAll(/\bcolor-mix\(/g)].map((m) => m[0]);
}

export type ThemeModel = {
	theme: string;
	color: (name: string) => Rgba;
	/** top 叠在 under 上（如 glass-72 叠在 selection 上）。 */
	over: (top: string, under: string) => Rgba;
};

/** 按主题取颜色的查询器：直接读 iris-themes.json 的 rgba（`#RRGGBB` 或 `rgba(…)`）。 */
export function themeModels(json: ThemeJson): Record<string, ThemeModel> {
	const out: Record<string, ThemeModel> = {};
	for (const theme of json.order) {
		const palette = json.palettes[theme];
		if (!palette) continue;
		const color = (name: string): Rgba => {
			const token = palette.tokens.color[name] ?? palette.effect[name];
			if (!token) throw new Error(`${theme}: 没有 token ${name}`);
			return parseColor(token.rgba);
		};
		out[theme] = { theme, color, over: (top, under) => over(color(top), color(under)) };
	}
	return out;
}

export type Sample = { at: string; line: string };
export type SourceFile = { at: string; lines: string[] };

/** `apps/web/src` 下的组件源码（.ts / .tsx，不含测试；跳过 styles/：样式层与测试辅助不是组件源码）。 */
export function readSources(srcDir: string): SourceFile[] {
	const out: SourceFile[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (dir === srcDir && entry.name === "styles") continue;
				walk(path);
			} else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
				out.push({
					at: relative(srcDir, path).replaceAll("\\", "/"),
					lines: readFileSync(path, "utf8").split("\n"),
				});
			}
		}
	};
	walk(srcDir);
	return out;
}

export type ScanRule = {
	pattern: RegExp;
	scope?: string;
	allow?: string[];
};

export const hitsLine = (rule: ScanRule, { at, line }: Sample) =>
	(!rule.scope || at.startsWith(rule.scope)) &&
	!(rule.allow ?? []).some((allowed) => at.startsWith(allowed)) &&
	rule.pattern.test(line);

/** 规则在源码里命中的行：`路径:行号：原文`（报错里能直接看到位置）。 */
export const scanRule = (rule: ScanRule, files: SourceFile[]) =>
	files.flatMap(({ at, lines }) =>
		lines.flatMap((line, i) =>
			hitsLine(rule, { at, line }) ? [`${at}:${i + 1}：${line.trim()}`] : [],
		),
	);

/** 命中行按文件计数（文件名取 `路径:行号：` 的前半段）。 */
export function countByFile(hits: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const hit of hits) {
		const file = /^(.*):\d+：/.exec(hit)?.[1] ?? hit;
		counts.set(file, (counts.get(file) ?? 0) + 1);
	}
	return counts;
}

/**
 * 已知违例表（ratchet）：`debt` 是「文件 → 登记的行数」，来自后续迁移 PR 的 issue（见各表注释）。
 * 只许减少不许增加：没登记的文件出现一行、或登记的文件超过登记行数，都报错。清零后删掉那一行。
 */
export function ratchetViolations(hits: string[], debt: Record<string, number>): string[] {
	const out: string[] = [];
	for (const [file, count] of countByFile(hits)) {
		const allowed = debt[file] ?? 0;
		if (count > allowed)
			out.push(`${file}: ${count} 行，登记 ${allowed} 行（新增违例；清零后删掉登记）`);
	}
	return out;
}

/** 把命中明细附在 ratchet 报错后面，方便定位（不参与通过 / 失败判断）。 */
export const detailOf = (hits: string[], debt: Record<string, number>) =>
	hits.filter((hit) => {
		const file = /^(.*):\d+：/.exec(hit)?.[1] ?? hit;
		return (countByFile(hits).get(file) ?? 0) > (debt[file] ?? 0);
	});

/** 逐行函数型规则的仓库扫描：`fn(行)` 返回问题描述，返回的每条都带 `路径:行号：原文`。 */
export const scanLines = (
	files: SourceFile[],
	fn: (line: string, at: string) => string[],
	only?: (at: string) => boolean,
) =>
	files
		.filter(({ at }) => !only || only(at))
		.flatMap(({ at, lines }) =>
			lines.flatMap((line, i) => {
				const found = fn(line, at);
				return found.length ? [`${at}:${i + 1}：${line.trim()}（${found.join("、")}）`] : [];
			}),
		);

/** 从 `lucide-react` 导入的本地名（`X as Y` 取 Y）。 */
export function lucideNames(text: string): Set<string> {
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

/** 允许的图标尺寸（px）：docs/design/iris/M4-spec/SPEC.md 的 5.11 的 11 / 13 / 14 / 15 / 16 / 18 / 20。Tailwind 的 size-* 单位是 0.25rem = 4px。 */
export const ICON_PX = new Set([11, 13, 14, 15, 16, 18, 20]);
/** Tailwind size-* 名字：2.75=11px、3.25=13px、3.5=14px、3.75=15px、4=16px、4.5=18px、5=20px。 */
export const ICON_SIZES = new Set(["2.75", "3.25", "3.5", "3.75", "4", "4.5", "5"]);
const CANVAS_ICON_SIZE = /^\[\d*\.?\d+em\]$/;
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/**
 * 改㉓：lucide 图标上自己写了的尺寸只许 11 / 13 / 14 / 15 / 16 / 18 / 20（`size-*` 或 `width=` / `height=` 的像素数），
 * 画布里的图标按 em（`size-[1.25em]`）随缩放文字一起变。
 */
export function iconSizeViolations(at: string, text: string): string[] {
	const names = lucideNames(text);
	if (names.size === 0) return [];
	const canvas = at.startsWith("components/canvas/");
	const found: string[] = [];
	for (const m of text.matchAll(/<([A-Z][\w]*)\b/g)) {
		if (!names.has(m[1] ?? "")) continue;
		const start = m.index ?? 0;
		const open = text.slice(start, tagEnd(text, start + m[0].length));
		const where = `${at}:${lineAt(text, start)} 的 <${m[1]}>`;
		for (const size of open.matchAll(/\bsize-(\[[^\]]*\]|[^\s"'`}]+)/g)) {
			const value = size[1] ?? "";
			if (ICON_SIZES.has(value) || (canvas && CANVAS_ICON_SIZE.test(value))) continue;
			found.push(
				`${where} 用了 ${size[0]}（docs/design/iris/M4-spec/SPEC.md 的 5.11：图标只用 11 / 13 / 14 / 15 / 16 / 18 / 20，即 size-2.75 / 3.25 / 3.5 / 3.75 / 4 / 4.5 / 5${canvas ? "，画布里的图标按 em 写" : ""}）`,
			);
		}
		for (const dim of open.matchAll(/\b(?:width|height)=\{?(\d+(?:\.\d+)?)\}?(?=[\s/>])/g)) {
			const px = Number(dim[1]);
			if (!ICON_PX.has(px) && !(canvas && px >= 8 && px <= 32)) {
				found.push(
					`${where} 用了 ${dim[0]}（docs/design/iris/M4-spec/SPEC.md 的 5.11：图标只用 11 / 13 / 14 / 15 / 16 / 18 / 20）`,
				);
			}
		}
	}
	return found;
}
