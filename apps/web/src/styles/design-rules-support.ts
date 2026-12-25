/**
 * `design-rules.test.ts` / `design-rules-themes.test.ts` 的共用辅助（#1397，docs/design/iris/M4-spec/SPEC.md 的 8.7）。
 * 颜色计算（sRGB、WCAG 对比度、CIEDE2000 + Machado 色盲模拟）、CSS 块读取与规则判定。
 * 全部是纯函数：输入字符串 / JSON，反例夹具直接喂进来就能证明规则会拦。
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ICON_SIZES as ICON_TIERS, LOOPING_ICON_NAMES } from "@/components/ui/icon";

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

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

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
 * 降级规则（docs/DESIGN-SYSTEM.md §2.2）：单套深色、实体表面，不再有毛玻璃。
 * degrade.css 必须含 prefers-reduced-motion（animation / transition 压到 0.01ms、脉冲与连线停下、浮层不缩放）
 * 与 prefers-contrast: more（把描边、辅助文字、连线提亮一档，焦点环加粗）；不得再出现 .glass-surface / backdrop-filter / data-deco。
 */
export function degradeViolations(css: string): string[] {
	const clean = stripComments(css);
	const out: string[] = [];
	for (const header of [
		"@media (prefers-reduced-motion: reduce)",
		"@media (prefers-contrast: more)",
	]) {
		if (!clean.includes(header)) out.push(`缺选择器 ${header}`);
	}
	for (const banned of [
		"glass-surface",
		"backdrop-filter",
		"prefers-reduced-transparency",
		"data-deco",
	])
		if (clean.includes(banned))
			out.push(`不应再有 ${banned}（平面玻璃已删除，docs/DESIGN-SYSTEM.md §2.2）`);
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
		if (!/translate:\s*none/.test(motion) || !/scale:\s*none/.test(motion))
			out.push("prefers-reduced-motion: 浮层进出场应清掉 translate / scale");
	} else if (clean.includes("@media (prefers-reduced-motion: reduce)")) {
		out.push("prefers-reduced-motion 块无法解析");
	}
	let more = "";
	try {
		more = cssBlock(clean, "@media (prefers-contrast: more)");
	} catch {
		out.push("无法解析 @media (prefers-contrast: more)");
	}
	if (more) {
		// 用字面量正则一次扫出声明、按名字查表（不以字符串拼 RegExp：reference-tree-check 的规则 C 要求能静态确定）。
		const declarations = new Map<string, string>();
		for (const m of more.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
			declarations.set(m[1] as string, (m[2] as string).trim().replace(/\s+/g, " "));
		for (const [name, value] of [
			["--border", "var(--border-strong)"],
			["--input", "var(--ink-subtle)"],
			["--muted-foreground", "var(--ink-subtle)"],
		] as const) {
			if (declarations.get(name) !== value) out.push(`prefers-contrast: more 缺 ${name}: ${value}`);
		}
		if (declarations.get("--sw-focus") !== "3px")
			out.push("prefers-contrast: more 缺 --sw-focus: 3px");
	}
	return out;
}

/**
 * 全局焦点环：`app.css` 的 `:focus-visible { outline: var(--sw-focus) solid var(--ring); outline-offset: 2px; }`
 * （tokens.css 的 --sw-focus = 2px），且任何 `:focus-visible` 规则里都不写 transition / duration / ease / animation（立即出现）。
 */
export function focusRingViolations(appCss: string, tokensCss = ""): string[] {
	const clean = stripComments(appCss);
	const out: string[] = [];
	const rule = /:focus-visible\s*\{([^}]*)\}/.exec(clean);
	if (!rule) {
		out.push("app.css 里找不到全局 :focus-visible 规则");
	} else {
		const body = rule[1] as string;
		if (!/outline:\s*var\(--sw-focus\)\s+solid\s+var\(--ring\)\s*;/.test(body))
			out.push(":focus-visible 的 outline 不是 var(--sw-focus) solid var(--ring)");
		if (!/outline-offset:\s*2px\s*;/.test(body)) out.push(":focus-visible 缺 outline-offset: 2px");
	}
	if (tokensCss && !/--sw-focus:\s*2px\s*;/.test(tokensCss))
		out.push("tokens.css 的 --sw-focus 不是 2px");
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

/** 从 `@/components/ui/icon` 导入的名字：本地名 → 导出名（`X as Y` 是 Y → X）。 */
export function iconNames(text: string): Map<string, string> {
	const names = new Map<string, string>();
	for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"@\/components\/ui\/icon"/g))
		for (const part of (m[1] ?? "").split(",")) {
			const [exported = "", local = exported] = part.trim().split(/\s+as\s+/);
			if (exported && !exported.startsWith("type ")) names.set(local, exported);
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

/** 允许的图标尺寸（px）：和 components/ui/icon.tsx 同一份。 */
export const ICON_PX: ReadonlySet<number> = new Set(ICON_TIERS);
/** 对应的 Tailwind size-* 名字（单位 0.25rem = 4px）：3 / 4 / 5 / 6。 */
export const ICON_SIZES: ReadonlySet<string> = new Set(ICON_TIERS.map((px) => String(px / 4)));
const CANVAS_ICON_SIZE = /^\[\d*\.?\d+em\]$/;
/** 12px 只给状态胶囊和 kbd。 */
const SMALL_ICON_FILES = new Set(["components/status.tsx", "components/ui/kbd.tsx"]);
const ICON_RULE =
	"docs/DESIGN-SYSTEM.md §3.4：图标只用 12（仅状态胶囊与 kbd）/ 16 / 20 / 24，即 size-3 / 4 / 5 / 6";
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** 文件里每个图标的开标签：导出名、标签原文、位置说明。 */
function iconTags(at: string, text: string) {
	const names = iconNames(text);
	return [...text.matchAll(/<([A-Z]\w*)\b/g)].flatMap((m) => {
		const exported = names.get(m[1] ?? "");
		if (!exported) return [];
		const open = text.slice(m.index, tagEnd(text, m.index + m[0].length));
		return [{ exported, open, where: `${at}:${lineAt(text, m.index)} 的 <${m[1]}>` }];
	});
}

/** 改㉓：图标上自己写了的尺寸只许 4 档（12 只在 SMALL_ICON_FILES 里）；画布里的图标按 em 随缩放文字一起变。 */
export function iconSizeViolations(at: string, text: string): string[] {
	const canvas = at.startsWith("components/canvas/");
	const tierOk = (px: number) => ICON_PX.has(px) && (px !== 12 || SMALL_ICON_FILES.has(at));
	const found: string[] = [];
	for (const { open, where } of iconTags(at, text)) {
		for (const size of open.matchAll(/\bsize-(\[[^\]]*\]|[^\s"'`}]+)/g)) {
			const value = size[1] ?? "";
			// size-full / size-auto 是布局尺寸（图标填满外层），不是图标档位
			if (value === "full" || value === "auto") continue;
			if (ICON_SIZES.has(value) && tierOk(Number(value) * 4)) continue;
			if (canvas && CANVAS_ICON_SIZE.test(value)) continue;
			found.push(`${where} 用了 ${size[0]}（${ICON_RULE}${canvas ? "，画布里按 em 写" : ""}）`);
		}
		for (const dim of open.matchAll(/\b(?:width|height|size)=\{?(\d+(?:\.\d+)?)\}?(?=[\s/>]|$)/g)) {
			const px = Number(dim[1]);
			if (!tierOk(px) && !(canvas && px >= 8 && px <= 32))
				found.push(`${where} 用了 ${dim[0]}（${ICON_RULE}）`);
		}
	}
	return found;
}

/** 图标库只有一个入口：lucide-react 哪里都不许导入，kubai-icons-react 只许 components/ui/icon.tsx 导入（biome.json 也拦）。 */
export function iconImportViolations(at: string, text: string): string[] {
	return [
		...text.matchAll(
			/\b(?:from|import)\s*\(?\s*["'](lucide-react|kubai-icons-react)(?:\/[^"']*)?["']/g,
		),
	]
		.filter((m) => m[1] === "lucide-react" || at !== "components/ui/icon.tsx")
		.map(
			(m) =>
				`${at}:${lineAt(text, m.index)} 导入了 ${m[1]}（图标一律从 @/components/ui/icon 导入）`,
		);
}

/** 循环图标的导出名：slug 转大驼峰加 Icon（more-horizontal → MoreHorizontalIcon）。 */
const LOOPING_EXPORTS = new Set(
	[...LOOPING_ICON_NAMES].map(
		(slug) => `${slug.replace(/(?:^|-)(\w)/g, (_, c: string) => c.toUpperCase())}Icon`,
	),
);

/** 循环图标不许开动效：悬停或聚焦期间会一直转，所以 trigger 只能不写或写 "none"。 */
export function loopingIconMotionViolations(at: string, text: string): string[] {
	return iconTags(at, text).flatMap(({ exported, open, where }) => {
		if (!LOOPING_EXPORTS.has(exported)) return [];
		const trigger = /\btrigger=(?!\{?["']none["'])\S+/.exec(open);
		return trigger ? [`${where} 是循环图标，不能写 ${trigger[0]}`] : [];
	});
}
