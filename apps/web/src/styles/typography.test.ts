import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { hasCjk, titleTracking } from "#/lib/typography";

/**
 * 字体与字号阶梯的静态检查（#1396，docs/design/iris/M4-spec/SPEC.md 的 3.1 / 3.2 / 8.4 / 8.7）：
 *   1. 字体栈与规格逐字一致（tokens.css），只打包 Geist / Geist Mono / Noto Sans SC，旧字体 IBM Plex Sans / JetBrains Mono 不再出现；
 *   2. app.css 的 @theme inline 只有 10 级字号（字号 / 行高 / 字重逐值；行高全部落在 4px 网格 12/16、13/20、14/20、16/24、20/28、24/32、32/40），没有 11px 的 --text-2xs，字距只有 --tracking-title: -0.04em；
 *   3. 源码不用旧字号名（text-2xs / text-xs / text-sm … 已从主题清空，写了也不会生成样式），字重不叠在自带字重的级别上；
 *   4. 任何文字 ≥ 12px：不写小于 12px 的字号（Tailwind 任意值、行内 style、CSS 声明），画布只有 zoom-text.ts 的 max(…≥0.75rem) 例外；
 *   5. 字距只有 title 的 tracking-title，由 titleTracking() 按标题文字决定（纯拉丁 / 数字才加，含 CJK 不加）。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const srcDir = join(webRoot, "src");
const stylesDir = join(srcDir, "styles");

const read = (path: string) => readFileSync(path, "utf8");
const stripComments = (text: string) =>
	text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function sources(dir: string, extensions: RegExp): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path, extensions);
		return extensions.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

const srcFiles = sources(srcDir, /\.tsx?$/);
const styleFiles = readdirSync(stylesDir)
	.filter((f) => f.endsWith(".css"))
	.map((f) => join(stylesDir, f));

/** 相对 `src` 的路径：`file:line`，给失败信息用。 */
function hits(dir: string, files: string[], pattern: RegExp): string[] {
	return files.flatMap((file) =>
		read(file)
			.split("\n")
			.flatMap((line, i) =>
				pattern.test(line) ? [`${relative(dir, file)}:${i + 1}: ${line.trim().slice(0, 140)}`] : [],
			),
	);
}

const themeBlock = (css: string, selector: string): string => {
	const m = new RegExp(`${selector}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(stripComments(css));
	if (!m) throw new Error(`找不到 ${selector} 块`);
	return m[1] as string;
};
const declsOf = (block: string): Map<string, string> => {
	const decls = new Map<string, string>();
	for (const m of block.matchAll(/(--[\w*-]+)\s*:\s*([^;]+);/g)) {
		decls.set(m[1] as string, (m[2] as string).trim());
	}
	return decls;
};

const themesCss = read(join(stylesDir, "tokens.css"));
const appCss = read(join(stylesDir, "app.css"));
const fontsCss = read(join(stylesDir, "fonts.css"));
const rootDecls = declsOf(themeBlock(themesCss, ":root"));
const themeDecls = declsOf(themeBlock(appCss, "@theme inline"));

describe("字体栈与字体包（SPEC 的 3.1）", () => {
	it("--font-sans / --font-mono 与规格逐字一致", () => {
		const compact = (value: string | undefined) => (value ?? "").replace(/,\s*/g, ",");
		expect(compact(rootDecls.get("--font-sans"))).toBe(
			'"Geist","Noto Sans SC",ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif',
		);
		expect(compact(rootDecls.get("--font-mono"))).toBe(
			'"Geist Mono","Noto Sans SC",ui-monospace,SFMono-Regular,Menlo,monospace',
		);
	});

	it("@theme inline 把 --font-sans / --font-mono 映射成 Tailwind 工具类，等宽关掉连字", () => {
		expect(themeDecls.get("--font-sans")).toBe("var(--font-sans)");
		expect(themeDecls.get("--font-mono")).toBe("var(--font-mono)");
		expect(themeDecls.get("--font-mono--font-feature-settings")).toBe('"liga" 0, "calt" 0');
	});

	it("fonts.css 只引入 Geist / Geist Mono（400 / 500 / 600）与 Noto Sans SC（400 / 500 / 700，600 由浏览器按字重匹配落到 Bold）", () => {
		const imports = [...stripComments(fontsCss).matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
		expect(imports.sort()).toEqual(
			[
				"@fontsource/geist/400.css",
				"@fontsource/geist/500.css",
				"@fontsource/geist/600.css",
				"@fontsource/geist-mono/400.css",
				"@fontsource/geist-mono/500.css",
				"@fontsource/geist-mono/600.css",
				"@fontsource/noto-sans-sc/400.css",
				"@fontsource/noto-sans-sc/500.css",
				"@fontsource/noto-sans-sc/700.css",
			].sort(),
		);
		// Noto Sans SC 没有 SemiBold：不引入 600.css，600 才会落到 700（Bold）。
		expect(imports).not.toContain("@fontsource/noto-sans-sc/600.css");
	});

	it("package.json 与样式文件里不再有 IBM Plex Sans / JetBrains Mono", () => {
		const webPkg = read(join(webRoot, "package.json"));
		expect(webPkg).not.toMatch(/ibm-plex|jetbrains-mono|IBM Plex|JetBrains/);
		expect(webPkg).toMatch(/"@fontsource\/geist":/);
		expect(webPkg).toMatch(/"@fontsource\/geist-mono":/);
		expect(webPkg).toMatch(/"@fontsource\/noto-sans-sc":/);
		expect(hits(stylesDir, styleFiles, /ibm[- ]?plex|jetbrains/i)).toEqual([]);
		expect(hits(srcDir, srcFiles, /ibm[- ]?plex|jetbrains/i)).toEqual([]);
	});
});

describe("字号阶梯（SPEC 的 3.2：10 级，最小 12px）", () => {
	// 规格表：名称 → [字号, 行高, 字重]。字重为 400 的级别不写 --font-weight（继承默认 400）。
	const SCALE: [string, string, string, string | null][] = [
		["caption", "0.75rem", "1rem", null],
		["meta", "0.8125rem", "1.25rem", null],
		["mono", "0.8125rem", "1.25rem", null],
		["mono-sm", "0.75rem", "1rem", null],
		["body", "0.875rem", "1.25rem", null],
		["body-strong", "0.875rem", "1.25rem", "500"],
		["lead", "1rem", "1.5rem", "500"],
		["section", "1.25rem", "1.75rem", "600"],
		["title", "1.5rem", "2rem", "600"],
		["hero", "2rem", "2.5rem", "600"],
	];

	it("清空默认字号名，只有这 10 级（--text-* 恰好 10 个，没有 11px 的 --text-2xs）", () => {
		expect(themeDecls.has("--text-*")).toBe(true);
		const names = [...themeDecls.keys()].filter(
			(k) => /^--text-[a-z]/.test(k) && !k.includes("--line") && !k.endsWith("--font-weight"),
		);
		expect(names.sort()).toEqual(SCALE.map(([name]) => `--text-${name}`).sort());
		expect(themeDecls.has("--text-2xs")).toBe(false);
		expect(appCss).not.toMatch(/--text-2xs\b/);
		expect(appCss).not.toMatch(/\btext-2xs\b/);
	});

	it.each(SCALE)("%s：字号 / 行高 / 字重与规格逐值一致", (name, size, lineHeight, weight) => {
		expect(themeDecls.get(`--text-${name}`)).toBe(size);
		expect(themeDecls.get(`--text-${name}--line-height`)).toBe(lineHeight);
		expect(themeDecls.get(`--text-${name}--font-weight`)).toBe(weight ?? undefined);
	});

	it("每级的字号都不小于 12px（0.75rem）", () => {
		const px = (rem: string) => Number.parseFloat(rem) * 16;
		for (const [name, size] of SCALE) expect(px(size), name).toBeGreaterThanOrEqual(12);
	});

	it("字距只有 --tracking-title: -0.04em（其余级别 0）", () => {
		const tracking = [...themeDecls.keys()].filter((k) => k.startsWith("--tracking-"));
		expect(tracking).toEqual(["--tracking-title"]);
		expect(themeDecls.get("--tracking-title")).toBe("-0.04em");
		for (const [name] of SCALE)
			expect(themeDecls.get(`--text-${name}--letter-spacing`)).toBeUndefined();
	});

	it("body 基准：正文字体 + body 字号 + 20/14 行高 + 等宽数字", () => {
		const body = /body\s*\{([\s\S]*?)\n\t\}/.exec(stripComments(appCss))?.[1] ?? "";
		expect(body).toContain("font-family: var(--font-sans);");
		expect(body).toContain("font-size: var(--text-body);");
		expect(body).toContain("line-height: calc(20 / 14);");
		expect(body).toContain("font-variant-numeric: tabular-nums;");
	});

	it("源码不用已清空的旧字号名（text-2xs / xs / sm / base / lg / xl / 2xl / 3xl）", () => {
		// 排除颜色名、其他工具名的误报：text-* 后面紧跟的不是这些旧名。仅检查 Tailwind 类名里出现的旧字号。
		const old = /\btext-(?:2xs|xs|sm|base|lg|xl|2xl|3xl)\b(?![-/])/;
		expect(hits(srcDir, srcFiles, old)).toEqual([]);
	});

	it("自带字重的级别（body-strong / lead / section / title / hero）上不叠 font-medium / font-semibold / font-normal", () => {
		const stacked =
			/\btext-(?:body-strong|lead|section|title|hero)\b[^"'`]*\bfont-(?:thin|light|normal|medium|semibold|bold)\b|\bfont-(?:thin|light|normal|medium|semibold|bold)\b[^"'`]*\btext-(?:body-strong|lead|section|title|hero)\b/;
		expect(hits(srcDir, srcFiles, stacked)).toEqual([]);
	});
});

describe("任何文字 ≥ 12px（SPEC 的 3.2：最小 caption / mono-sm 12px）", () => {
	/** 把 Tailwind 任意值 / 行内样式 / CSS 声明里的字号换算成 px，找小于 12px 的。 */
	const SMALL: [string, RegExp][] = [
		["text-[<数值>]", /\btext-\[(\d*\.?\d+)(px|rem|em)\]/],
		["font-size 字面量", /font-size\s*:\s*(\d*\.?\d+)(px|rem|em)\b/],
		// 行内 style 的 fontSize：React 里不带单位的数字按 px 算（fontSize: 11 就是 11px）。
		["fontSize 字面量", /fontSize\s*:\s*["'`]?(\d*\.?\d+)(px|rem|em)?\b/],
	];
	const toPx = (value: string, unit: string) =>
		unit === "px" ? Number(value) : Number(value) * 16;

	it("Tailwind 任意字号、行内 style、CSS font-size 都不小于 12px", () => {
		const small: string[] = [];
		for (const file of [...srcFiles, ...styleFiles]) {
			const rel = relative(srcDir, file);
			const lines = stripComments(read(file)).split("\n");
			lines.forEach((line, i) => {
				for (const [what, pattern] of SMALL) {
					for (const m of line.matchAll(new RegExp(pattern.source, "g"))) {
						const unit = m[2] ?? "px";
						const px = toPx(m[1] as string, unit);
						// em 是相对字号（可能比 16px 小），一律算小。
						if (unit === "em" || px < 12) small.push(`${rel}:${i + 1}: ${what} ${m[0]}`);
					}
				}
			});
		}
		expect(small).toEqual([]);
	});

	it("画布语义缩放的任意字号只写在 zoom-text.ts，且下界（max 的第一个参数）不小于 0.75rem（12px）", () => {
		const zoomFile = "components/canvas/zoom-text.ts";
		const zoom = sources(join(srcDir, "components/canvas"), /\.tsx?$/).filter(
			(f) => !relative(srcDir, f).endsWith("zoom-text.ts"),
		);
		expect(hits(srcDir, zoom, /\btext-\[/)).toEqual([]);
		const text = read(join(srcDir, zoomFile));
		const bounds = [...text.matchAll(/text-\[length:max\((\d*\.?\d+)rem,/g)].map((m) =>
			Number(m[1]),
		);
		expect(bounds.length).toBeGreaterThan(0);
		for (const b of bounds) expect(b).toBeGreaterThanOrEqual(0.75);
	});

	it("主题里任何字号值（--text-* 本身，不含行高与字重）都不小于 0.75rem（12px）", () => {
		const sizes = [...themeDecls.entries()].filter(
			([k]) => /^--text-[a-z]/.test(k) && !k.includes("--line") && !k.endsWith("--font-weight"),
		);
		expect(sizes.length).toBeGreaterThanOrEqual(10);
		for (const [key, value] of sizes) {
			const m = /^(\d*\.?\d+)rem$/.exec(value);
			expect(m, `${key}: ${value}`).not.toBeNull();
			expect(Number(m?.[1] ?? 0) * 16, key).toBeGreaterThanOrEqual(12);
		}
	});
});

describe("标题字距（SPEC 的 3.1 / 3.2：-0.04em 只给纯拉丁 / 数字的 title）", () => {
	it("tracking-title 只出现在 title 的工具类里，且由 titleTracking 按文字决定", () => {
		// 源码里文字类只有 titleTracking 可能产出 tracking-title；没有手写的其他 tracking-* 工具类。
		expect(hits(srcDir, srcFiles, /\btracking-(?:normal|wide|wider|tight|tighter|\[)/)).toEqual([]);
		const uses = hits(srcDir, srcFiles, /\btracking-title\b/).filter(
			(h) => !h.startsWith("lib/typography.ts"),
		);
		expect(uses).toEqual([]);
	});

	it("24/32 的页面标题（PageHeader / AuthPage）都调用 titleTracking：含汉字不加，纯拉丁 / 数字加", () => {
		const titles = srcFiles.filter((f) => /\btext-title\b/.test(read(f)));
		expect(titles.length).toBeGreaterThanOrEqual(2);
		for (const file of titles) {
			const text = read(file);
			expect(text, relative(srcDir, file)).toMatch(/titleTracking\(/);
		}
		// 判定本身：汉字 / 假名 / 全角标点不加；纯拉丁、数字加。
		expect(hasCjk("工作台")).toBe(true);
		expect(hasCjk("Agent 管理")).toBe(true);
		expect(hasCjk("ログ")).toBe(true);
		expect(hasCjk("标题。")).toBe(true);
		expect(hasCjk("ＡＢＣ")).toBe(true);
		expect(hasCjk("Dashboard")).toBe(false);
		expect(hasCjk("4821")).toBe(false);
		expect(hasCjk("v2 · API-Reference")).toBe(false);
		expect(titleTracking("工作台")).toBeUndefined();
		expect(titleTracking("Agent 管理")).toBeUndefined();
		expect(titleTracking("Dashboard")).toBe("tracking-title");
		expect(titleTracking("4821")).toBe("tracking-title");
		expect(titleTracking("")).toBeUndefined();
	});
});
