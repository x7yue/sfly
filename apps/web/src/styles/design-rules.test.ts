import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANNOTATION_COLORS } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { STATUS, type StatusKind } from "#/components/status";
import {
	contrast,
	countByFile,
	cssBlock,
	detailOf,
	hitsLine,
	luminance,
	over,
	parseColor,
	parseThemeCss,
	type Rgba,
	ratchetViolations,
	readSources,
	type ScanRule,
	scanLines,
	scanRule,
	type ThemeJson,
	type ThemeModel,
	themeModels,
} from "./design-rules-support";

/**
 * 组件层设计规则（#1397，docs/design/iris/M4-spec/SPEC.md 的 8.7「改」24 条 + 「加」里扫源码的几条）。
 * 对比度数值（改④⑤⑥⑧⑨⑫、加③④）与主题完整性/切换/降级/焦点环/真 alpha/禁用态/阴影档位/字面量在
 * design-rules-themes.test.ts；字号阶梯在 typography.test.ts；旧 token 清理在 theme-tokens.test.ts。
 * 每条规则：拦该拦的夹具 + 扫仓库；产品代码还没迁完的写成 ratchet（文件 → 行数，只许减少，归后续迁移 issue）。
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
const STATUS_TOKENS = ["ok", "warn", "danger", "running", "queued", "skipped"] as const;

const scan = (pattern: RegExp, extra: Partial<ScanRule> = {}) =>
	scanRule({ pattern, ...extra }, sources);

/** ratchet 断言：命中行按文件不超过登记行数，报错时附明细。 */
function expectRatchet(hits: string[], debt: Record<string, number>) {
	expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
}

// ───────────────────────── LINE_RULES（按行检查，零违规才保留） ─────────────────────────

type Sample = { at: string; line: string };
type LineRule = {
	name: string;
	pattern: RegExp;
	fix: string;
	scope?: string;
	allow?: string[];
	blocked: Sample;
	allowed: Sample[];
};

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
		name: "shadcn 默认色名换成 Iris token（改⑭）",
		pattern:
			/\b(?:bg|text|border|ring|ring-offset|outline|from|via|to|fill|stroke|divide|decoration|placeholder|caret|accent)-(?:background|foreground|card|card-foreground|popover|popover-foreground|secondary|secondary-foreground|muted|muted-foreground|destructive|destructive-foreground|input|ring)(?![-\w])/,
		fix: "换成 Iris token（docs/design/iris/M4-spec/SPEC.md 的 2 / 8.7 改⑭）：bg-background → bg、text-foreground → text-fg-1、bg-card → bg-surface、bg-popover → bg-raised、bg-muted → bg-raised-2、text-muted-foreground → text-fg-3、bg-destructive → bg-danger、border-input → border-field、ring-ring → ring-focus、outline-ring → outline-focus。accent / accent-fg 是 Iris 主操作色，不再是 shadcn 的悬停色（shadcn 的中性悬停色改名 --ui-accent / --ui-accent-foreground）。",
		blocked: {
			at: "components/ui/popover.tsx",
			line: '<div className="bg-popover text-foreground ring-foreground/10" />',
		},
		allowed: [
			{
				at: "components/panel.tsx",
				line: '<div className="bg-bg text-fg-1 bg-surface border-border-field" />',
			},
			{
				at: "components/panel.tsx",
				line: '<div className="bg-raised text-accent bg-accent text-accent-fg" />',
			},
			{
				at: "components/canvas/FlowCanvas.tsx",
				line: '<div className="focus-visible:after:outline-2 focus-visible:after:outline-focus" />',
			},
		],
	},
	{
		name: "shadcn 的默认阴影档换成 6 档 token（改⑮）",
		pattern: /\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b/,
		fix: "阴影只用 6 档（docs/design/iris/M4-spec/SPEC.md 的 3.4 / 8.7 改⑮）：shadow-card / shadow-menu / shadow-glass / shadow-modal / shadow-sel / shadow-run（另有 shadow-none）；shadcn 带的默认档不在设计系统里。",
		blocked: { at: "components/ui/popover.tsx", line: '<div className="shadow-md" />' },
		allowed: [
			{ at: "components/ui/popover.tsx", line: '<div className="shadow-menu" />' },
			{ at: "components/canvas/NodeCard.tsx", line: '<div className="shadow-sel" />' },
			{ at: "components/panel.tsx", line: '<div className="shadow-none" />' },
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
		name: "长文本用 wrap-anywhere，不用 break-all（改⑳）",
		pattern: /\bbreak-all\b/,
		fix: "用 wrap-anywhere（overflow-wrap: anywhere，docs/DESIGN-SYSTEM.md §6.5）：break-all 会把普通单词也从中间切开。",
		blocked: { at: "components/feedback/states.tsx", line: '<code className="break-all" />' },
		allowed: [{ at: "components/feedback/states.tsx", line: '<code className="wrap-anywhere" />' }],
	},
	{
		name: "进出场不用其他关键帧动画（改㉑：只允许 pulse / spin / flow / breathe / ring / none）",
		pattern: /\banimate-(?!pulse\b|spin\b|flow\b|breathe\b|ring\b|none\b)/,
		fix: "只允许 animate-pulse / animate-spin / animate-flow / animate-breathe / animate-ring / none（docs/design/iris/M4-spec/SPEC.md 的 8.7 改㉑）；flow / breathe / ring 只给 running 态元素。",
		blocked: { at: "components/ui/popover.tsx", line: '<div className="animate-in fade-in" />' },
		allowed: [
			{ at: "components/ui/skeleton.tsx", line: '<div className="animate-pulse" />' },
			{ at: "components/ui/sonner.tsx", line: '<Loader2Icon className="animate-spin" />' },
			{ at: "components/status.tsx", line: '<span className="animate-ring" data-running />' },
		],
	},
	{
		name: "query key 只由 queryKey() 生成（改㉔）",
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
		name: "轮询间隔只用命名常量（改㉔）",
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

describe("设计规则（docs/design/iris/M4-spec/SPEC.md 的 8.7 改：按行检查的规则，每条有该拦的和不该拦的样例）", () => {
	for (const rule of LINE_RULES) {
		it(`${rule.name}：拦该拦的、放过不该拦的`, () => {
			expect(hitsLine(rule, rule.blocked), `该拦的样例没拦（${rule.blocked.at}）`).toBe(true);
			for (const sample of rule.allowed)
				expect(hitsLine(rule, sample), `不该拦的样例被拦了（${sample.at}）`).toBe(false);
		});

		it(`${rule.name}：仓库里零违规`, () => {
			expect(
				scan(rule.pattern, { scope: rule.scope, allow: rule.allow }),
				`改法：${rule.fix}`,
			).toEqual([]);
		});
	}

	it("改⑭ 覆盖 outline- / ring-offset- 前缀（已退役的 --ring 等别名不得作为工具类出现）", () => {
		const rule = LINE_RULES.find((r) => r.name.includes("改⑭"));
		expect(rule).toBeDefined();
		for (const line of [
			'<div className="focus-visible:after:outline-ring" />',
			'<div className="outline-background" />',
			'<div className="ring-offset-ring" />',
			'<div className="outline-2 outline-offset-2" />',
		]) {
			const hit = hitsLine(rule!, { at: "sample.tsx", line });
			expect(hit, line).toBe(line.includes("outline-2 outline-offset-2") ? false : true);
		}
	});
});
// ───────────────────────── 设计规范 ─────────────────────────

describe("设计规范（docs/design/iris/M4-spec/SPEC.md 的 8.7 改①②③⑩⑪⑰⑱⑳ 与保留项）", () => {
	it("改① 组件里不写色值（rgb / hsl / oklch / 十六进制），用 token；白名单是 var(--<iris-token>) 与 Tailwind token 工具类", () => {
		expect(scan(/rgba?\(|hsla?\(|oklch\(|["'[]#[0-9a-fA-F]{3,8}["'\]]|_rgb\(|rgb_\(/)).toEqual([]);
		// 反例夹具
		const literal = /rgba?\(|hsla?\(|oklch\(|["'[]#[0-9a-fA-F]{3,8}["'\]]|_rgb\(|rgb_\(/;
		expect(literal.test('style={{ color: "rgba(255, 0, 0, 0.5)" }}')).toBe(true);
		expect(literal.test('<div className="bg-[#ff0000]" />')).toBe(true);
		expect(literal.test('<div className="bg-ok text-running border-border-field" />')).toBe(false);
		// 白名单：token 工具类都在 @theme inline 里映射到 var(--<iris-token>)
		for (const name of [
			...STATUS_TOKENS,
			"bg",
			"surface",
			"raised-2",
			"fg-1",
			"border-field",
			"focus",
			"accent-fg",
		]) {
			expect(appCss, `--color-${name}`).toContain(`--color-${name}: var(--${name});`);
		}
		const used = new Set(
			scan(/\b(?:bg|text|border|ring|fill|stroke|from|via|to)-([a-z][a-z0-9-]*)/).flatMap((hit) => {
				const name =
					/\b(?:bg|text|border|ring|fill|stroke|from|via|to)-([a-z][a-z0-9-]*)/.exec(hit)?.[1] ??
					"";
				return /^(?:ok|warn|danger|running|queued|skipped)(?:-bg)?$/.test(name) ? [name] : [];
			}),
		);
		expect(used.size).toBeGreaterThan(0);
	});

	it("改⑥ 滚动条滑块 = raised-2 on surface ≥ 3 在当前 5 套主题里达不到（实测 1.14–1.34）——绑定断言 + 已知缺口 skip", () => {
		expect(appCss).toContain("scrollbar-color: var(--raised-2) transparent;");
		const ratios = THEME_NAMES.map((theme) => {
			const m = models[theme] as ThemeModel;
			return contrast(m.color("raised-2"), m.color("surface"));
		});
		// 现状记录（不是门槛）：5 套都低于 3，等主题包补 --scrollbar-thumb
		expect(Math.min(...ratios)).toBeGreaterThan(1);
		expect(Math.max(...ratios)).toBeLessThan(3);
	});

	// TODO(D-07 / #1393)：scrollbar-thumb ≥ 3 待主题包补槽位色（或设计确认滑块可低于 3:1）。
	it.skip("改⑥ 滚动条滑块 raised-2 on surface ≥ 3（D-07：主题包没有 scrollbar-thumb 槽位色，实测 zinc 1.14 / iris 1.20 / aurora 1.34 / ember 1.18 / lime 1.22）", () => {
		const low = THEME_NAMES.filter((theme) => {
			const m = models[theme] as ThemeModel;
			return contrast(m.color("raised-2"), m.color("surface")) < 3;
		});
		expect(low).toEqual([]);
	});

	it("改⑩ 不得出现 < 12px 的字号：删掉 text-2xs（任意值与行内字号在 typography.test.ts）", () => {
		expect(scan(/\btext-2xs\b/)).toEqual([]);
		expect(/\btext-2xs\b/.test('<span className="text-2xs" />')).toBe(true);
		expect(appCss).not.toMatch(/--text-2xs\s*:/);
	});

	it("改⑪ 圆角只用 --r-* 工具类（xs / sm / md / lg / xl / 2xl / 3xl / pill + Tailwind 自带 rounded / rounded-full / rounded-none）；任意值只允许 var(--r-*)", () => {
		const RADIUS = "(?:none|xs|sm|md|lg|xl|2xl|3xl|pill|full)";
		const SIDES = "(?:-(?:t|r|b|l|s|e|tl|tr|bl|br|ss|se|ee|es))?";
		const utility = new RegExp(`^rounded(?:${SIDES}-${RADIUS})?$`);
		const arbitrary = /^rounded(?:-[a-z]+)?-\[(.*)\]$/;
		const bad = scan(/\brounded(?:-[a-z0-9]+)*/).filter((hit) => {
			const tokens = hit.split(/[:\s"']+/).filter((t) => t.startsWith("rounded"));
			return tokens.some((t) => {
				const arb = arbitrary.exec(t);
				if (arb) return !/^var\(--r-[\w-]+\)$/.test(arb[1] ?? "");
				return !utility.test(t);
			});
		});
		// 已知违例：rounded-[2px] 字面值 19 行（新体系不再允许字面 2px，改用 rounded-xs = 6px 或 rounded-pill）→ #1399 / #1400 / #1403 / #1406
		const debt = ROUNDED_LITERAL_DEBT;
		expectRatchet(bad, debt);
		expect(debt["monitor/ActionTracks.tsx"]).toBe(6);
		// 反例夹具
		expect(utility.test("rounded-md")).toBe(true);
		expect(utility.test("rounded-pill")).toBe(true);
		expect(utility.test("rounded-b-xl")).toBe(true);
		expect(utility.test("rounded-full")).toBe(true);
		expect(utility.test("rounded-4xl")).toBe(false);
		expect(arbitrary.exec("rounded-[2px]")?.[1]).toBe("2px");
		expect(arbitrary.exec("rounded-lg-[var(--r-md)]")?.[1]).toBe("var(--r-md)");
		expect(appCss).toMatch(/--radius-pill:\s*var\(--r-pill\)/);
		// 行内 borderRadius 只许 var(--r-*)（NodeCard 的 NODE_RADIUS 是数据常量，已登记）
		const inline = scanLines(sources, (line) => {
			const m = /borderRadius:\s*([^,}]+)/.exec(line);
			if (!m) return [];
			const v = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
			return /^var\(--r-[\w-]+\)$/.test(v) || v === "NODE_RADIUS" ? [] : [`borderRadius: ${v}`];
		});
		expect(inline).toEqual([]);
	});
});

/** 改⑪ 的已知违例：字面 rounded-[2px] 的 19 行（迁到 rounded-xs / rounded-pill，归各页面迁移 PR）。 */
const ROUNDED_LITERAL_DEBT: Record<string, number> = {
	"components/ResizeHandle.tsx": 1,
	"components/chain-progress.tsx": 1,
	"components/ui/base-handle.tsx": 1,
	"components/ui/tooltip.tsx": 1,
	"components/untrusted-text.tsx": 1,
	"monitor/ActionTracks.tsx": 6,
	"monitor/PlatformGroup.tsx": 3,
	"monitor/Timeline.tsx": 1,
	"monitor/TimelineRows.tsx": 2,
	"run-drawer/RunSummary.tsx": 2,
};

describe("改⑰ 已删除的 canvas-subflow：源码里禁止出现（子流程区域改用 surface 实色）", () => {
	it("源码 0 处颜色类 / token；只剩 lib/shortcuts.ts 的快捷键 id 字符串（不是颜色，1 行登记）", () => {
		expect(scan(/\bcanvas-subflow\b/, { allow: ["lib/shortcuts.ts"] })).toEqual([]);
		// 快捷键 id 只是字符串，跟颜色类无关；单独登记，防止别处再冒出 canvas-subflow
		expectRatchet(scan(/\bcanvas-subflow\b/), { "lib/shortcuts.ts": 1 });
		expect(
			scan(
				/\b(?:bg|text|border|ring|fill|stroke|shadow|outline|from|via|to)-canvas-subflow\b|--color-canvas-subflow\b|--canvas-subflow\b/,
			),
		).toEqual([]);
		expect(/\bcanvas-subflow\b/.test('<div className="bg-canvas-subflow-soft" />')).toBe(true);
		expect(/\bcanvas-subflow\b/.test('<div className="bg-surface" />')).toBe(false);
	});
});

describe("改⑱ 禁止任意 shadow-[0_0_0…]；彩色光晕只允许 shadow-sel / shadow-run / focus-halo / glow 变量", () => {
	const COLOR_GLOW =
		/--(?:signal|ok|warn|danger|pending|skipped|stopped|cancelled|running|queued)[\w-]*\)/;
	it("源码里没有 shadow-[…var(--<状态色>)] 的零偏移发光", () => {
		const hits = scan(/\bshadow-\[0_0_0[^\]]*\]/).filter((hit) => {
			const classes = hit.slice(hit.indexOf("：") + 1);
			return COLOR_GLOW.test(classes);
		});
		expect(hits).toEqual([]);
		// 现在只剩内描边 / 选中光环用的 --sel-glow / --border-strong 等，不是状态色发光
		expect(scan(/\bshadow-\[0_0_0/).length).toBe(3);
		expect(COLOR_GLOW.test("shadow-[0_0_0_3px_var(--signal-soft)]")).toBe(true);
		expect(COLOR_GLOW.test("shadow-[0_0_0_2px_var(--sel-glow)]")).toBe(false);
	});

	it("app.css 的 focus-glow 用 --focus-halo；iris-themes.css 的 --shadow-sel / --shadow-run 只用 --sel-glow / --accent / --run-glow / --running", () => {
		expect(cssBlock(appCss, "@utility focus-glow")).toMatch(
			/box-shadow:\s*0 0 0 3px var\(--focus-halo\)/,
		);
		expect(appCss).toMatch(
			/@utility selected-row\s*\{[^}]*box-shadow:\s*inset 2px 0 0 var\(--accent\)/,
		);
		const themes = parseThemeCss(read(join(stylesDir, "iris-themes.css"))).root.decls;
		// parseThemeCss 的 decls 已去掉空白（norm）：比对时同样去掉空白
		expect(themes.get("--shadow-sel")).toBe(
			"0 0 0 4px var(--sel-glow), 0 0 24px -6px var(--accent)".replace(/\s+/g, ""),
		);
		expect(themes.get("--shadow-run")).toBe(
			"0 0 0 3px var(--run-glow), 0 0 8px 1px var(--running)".replace(/\s+/g, ""),
		);
		expect(themes.get("--shadow-card")).toContain("rgba(0,0,0,.4)");
	});

	it("源码里不再新增任意 shadow-[…]（14 行已登记）与行内 boxShadow（1 行已登记）", () => {
		const hits = scan(/(?:\b[\w-]+:)*shadow-\[/);
		expectRatchet(hits, SHADOW_ARBITRARY_DEBT);
		expectRatchet(scan(/\bboxShadow\s*:/), { "editor/inspector/ReferenceEditor.tsx": 1 });
		// 反例：没登记的文件加一行 shadow-[…] 立刻报
		expect(
			ratchetViolations(
				['monitor/New.tsx:1：<div className="shadow-[0_0_0_1px_var(--accent)]" />'],
				SHADOW_ARBITRARY_DEBT,
			),
		).toHaveLength(1);
	});
});

/** 改⑱ / 加⑩ 的已知违例：任意 shadow-[…] 的 14 行（内描边、选中光环、顶部渐隐，迁到 shadow-sel / shadow-run / focus-glow / border）。 */
const SHADOW_ARBITRARY_DEBT: Record<string, number> = {
	"actions/ActionToolbar.tsx": 1,
	"components/canvas/AnnotationBoxes.tsx": 2,
	"components/canvas/NodeCard.tsx": 5,
	"components/ui/segmented.tsx": 1,
	"components/ui/table.tsx": 1,
	"focus/FocusToggle.tsx": 1,
	"monitor/BottomPanel.tsx": 1,
	"monitor/ViewTabs.tsx": 1,
};
// ───────────────────────── 状态色文字（改②③） ─────────────────────────

describe("改②③ 状态色文字 text-(ok|warn|danger|running|queued|skipped) 只允许在 components/status.tsx；signal 等旧名已删除", () => {
	const RULE = /\btext-(ok|warn|danger|running|queued|skipped)(?![\w-])/;
	const hits = scan(RULE, { allow: ["components/status.tsx"] });

	it("旧名（signal / signal-fg / ok-line / warn-fg / danger-fg / log-*）0 处", () => {
		expect(
			scan(
				/\btext-(signal|signal-fg|ok-line|warn-fg|danger-fg|log-(debug|info|warn|error))(?![\w-])/,
			),
		).toEqual([]);
	});

	it("components/status.tsx 之外只出现在已登记的文件里（改用 StatusPill / StatusDot；只许减少）", () => {
		expectRatchet(hits, STATUS_TEXT_DEBT);
		// 登记的 57 个文件数与命中文件数一致（没有多余登记）
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(STATUS_TEXT_DEBT).sort());
	});

	it("status.tsx 自己用了这 6 个状态色文字；反例夹具：其他文件写 text-ok 会被拦，写 text-ok-bg / text-okay 不拦", () => {
		const statusSrc = read(join(srcDir, "components", "status.tsx"));
		for (const s of STATUS_TOKENS)
			expect(statusSrc, `status.tsx 缺 text-${s}`).toContain(`text-${s}`);
		const rule = { pattern: RULE, allow: ["components/status.tsx"] };
		expect(
			hitsLine(rule, { at: "monitor/Timeline.tsx", line: '<span className="text-ok" />' }),
		).toBe(true);
		expect(hitsLine(rule, { at: "components/status.tsx", line: '"text-ok"' })).toBe(false);
		expect(
			hitsLine(rule, { at: "monitor/Timeline.tsx", line: '<span className="text-ok-bg" />' }),
		).toBe(false);
		expect(
			hitsLine(rule, { at: "monitor/Timeline.tsx", line: '<span className="text-okay" />' }),
		).toBe(false);
	});
});

/** 改②③ 的已知违例：还在自己拼状态色文字的文件（改用 StatusPill / StatusDot；迁移归 #1399 / #1400 / #1403 …）。 */
const STATUS_TEXT_DEBT: Record<string, number> = {
	"actions/ActionToolbar.tsx": 1,
	"actions/InspectorActions.tsx": 2,
	"agents/AgentAdminActions.tsx": 2,
	"agents/AgentRack.tsx": 5,
	"agents/HostReadings.tsx": 2,
	"agents/credentials/CredentialsDialog.tsx": 1,
	"components/account/OriginNotice.tsx": 1,
	// 顶栏成员头像的字色按 Iris SPEC 的头像色对（ok-bg/ok、warn-bg/warn）：是头像着色、不是状态文字，不用 StatusPill / StatusDot（#1398）。
	// 旧 AppShell 里的 1 行状态色文字随 #1398 重做壳层一并清掉了，登记已删。
	"components/app-shell/MutedAvatarStack.tsx": 2,
	"components/canvas/FlowEdge.tsx": 1,
	"components/feedback/banner.tsx": 2,
	"components/feedback/states.tsx": 1,
	"components/run-lines.tsx": 1,
	"components/ui/badge.tsx": 3,
	"components/ui/button.tsx": 1,
	"components/ui/form-field.tsx": 2,
	"components/ui/menu-item.tsx": 1,
	"components/ui/sonner.tsx": 3,
	"editor/inspector/Inspector.tsx": 4,
	"editor/inspector/ParamsEditor.tsx": 3,
	"editor/inspector/ZoomEditor.tsx": 1,
	"editor/inspector/fields.tsx": 1,
	"editor/inspector/node-forms.tsx": 3,
	"editor/run-state/RunState.tsx": 5,
	"editor/subflow-forms.tsx": 1,
	"feishu-bots/dialogs.tsx": 1,
	"focus/AnomalyNote.tsx": 1,
	"focus/FocusPlot.tsx": 1,
	"monitor/ActionsTab.tsx": 1,
	"monitor/AttemptTabs.tsx": 3,
	"monitor/Attention.tsx": 1,
	"monitor/BottomPanel.tsx": 3,
	"monitor/CancelRunDialog.tsx": 1,
	"monitor/ChartWorkspace.tsx": 1,
	"monitor/FailureArea.tsx": 1,
	"monitor/LogList.tsx": 2,
	"monitor/MonitorTopBar.tsx": 2,
	"monitor/NodeSummary.tsx": 1,
	"monitor/Timeline.tsx": 1,
	"presets/CopyPresetForm.tsx": 1,
	"presets/GoneParams.tsx": 2,
	"presets/RunPresetsDialog.tsx": 6,
	"projects/admin-actions.tsx": 1,
	"run-drawer/ParamField.tsx": 1,
	"run-drawer/RunSummary.tsx": 3,
	"run-drawer/TriggerForm.tsx": 5,
	"scenarios/RunNotificationDialog.tsx": 1,
	"scenarios/ScenarioList.tsx": 1,
	"secrets/dialogs.tsx": 2,
	"tokens/dialogs.tsx": 1,
	"versions/ConflictDialog.tsx": 2,
	"versions/DocumentDiffView.tsx": 4,
	"versions/DraftBanner.tsx": 1,
	"versions/VersionHistory.tsx": 2,
};

// ───────────────────────── 状态语法（改⑫） ─────────────────────────

describe("改⑫ STATUS：6 token × 5 主题；每种状态一个标记形状；只有 running 有动画；queued / skipped 静止", () => {
	const kinds = Object.keys(STATUS) as StatusKind[];
	/** 6 个状态 token（#1399 M-03 收窄后）：tone / text 用 text-<状态色>，已跳过是中性灰用 text-fg-3。 */
	const TOKEN_OF: Record<StatusKind, string> = {
		ok: "ok",
		running: "running",
		danger: "danger",
		warn: "warn",
		queued: "queued",
		skipped: "skipped",
	};

	it("6 种状态 token，tone / text 只用 text-<状态色> 或辅助文字色 text-fg-3", () => {
		expect(kinds.sort()).toEqual(["danger", "ok", "queued", "running", "skipped", "warn"]);
		for (const k of kinds) {
			const c = `text-${TOKEN_OF[k]}`;
			expect(STATUS[k].tone, `${k}.tone`).toBe(c);
			expect(["text-fg-3", c]).toContain(STATUS[k].text);
		}
	});

	it("每种状态一个标记形状；只有 running 能脉冲", () => {
		expect(new Set(kinds.map((k) => STATUS[k].mark)).size).toBe(kinds.length);
		expect(kinds.filter((k) => STATUS[k].pulse)).toEqual(["running"]);
		// queued / skipped 静止，其余终态也不脉冲
		expect(STATUS.queued.pulse).toBe(false);
		expect(STATUS.skipped.pulse).toBe(false);
		expect(STATUS.ok.pulse).toBe(false);
		expect(STATUS.warn.pulse).toBe(false);
		expect(STATUS.danger.pulse).toBe(false);
	});

	it("画布上要盯的状态（站点灯放大、描边着色）就是满高的那几种", () => {
		expect(kinds.filter((k) => STATUS[k].canvas.lamp === "watch")).toEqual(
			kinds.filter((k) => STATUS[k].area.tall),
		);
	});

	it("状态文字与标记颜色在 5 套主题里 ≥ 4.5 / ≥ 3（数值矩阵见 design-rules-themes.test.ts 加③）", () => {
		// 状态组件用到的 token 一定在 6 个状态色 + fg-3 里（不会出现未定义的颜色工具类）
		const used = new Set(kinds.flatMap((k) => [STATUS[k].tone, STATUS[k].text]));
		for (const cls of used)
			expect(cls).toMatch(/^text-(?:ok|warn|danger|running|queued|skipped|fg-3)$/);
		// 抽样自检：zinc 的 ok / danger / running 在 bg 上 ≥ 4.5，标记 ≥ 3
		const m = models[DEFAULT_THEME] as ThemeModel;
		for (const s of ["ok", "danger", "running", "warn"]) {
			expect(contrast(m.color(s), m.color("bg")), `${s} on bg`).toBeGreaterThanOrEqual(3);
		}
		expect(contrast(m.color("ok"), m.color("bg"))).toBeGreaterThanOrEqual(4.5);
	});

	it("面积色只用 -bg 胶囊底（不再有 -fill / -soft / -line）", () => {
		for (const k of kinds) {
			const area = `${STATUS[k].area.box} ${STATUS[k].area.svg}`;
			expect(area, `${k} 还在用旧 -fill / -soft / -line`).not.toMatch(/-(?:fill|soft|line)\b/);
		}
		expect(STATUS.ok.area.box).toBe("bg-ok-bg");
	});
});

// ───────────────────────── D-07：注释框（改⑬） ─────────────────────────

describe("改⑬ 注释框的六种颜色（ADR 0025；D-07 待设计补，暂保留旧断言并标注）", () => {
	const irisThemesCss = read(join(stylesDir, "iris-themes.css"));
	/** 注释框颜色的公式写在 `[data-annotation-color], [data-ground]` 上：节点卡片的 data-ground 也要算出所在底板的颜色。 */
	const ANNOTATION_RULE = "[data-annotation-color],\n[data-ground] {";
	const rootBlock =
		irisThemesCss.slice(
			irisThemesCss.indexOf(":root{"),
			irisThemesCss.indexOf('\n[data-theme="iris"]{'),
		) + tokensCss.slice(tokensCss.indexOf(":root {"), tokensCss.indexOf(ANNOTATION_RULE));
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
		return parseColor(value);
	}

	/** 注释框各部分的颜色（tokens.css 的 [data-annotation-color]）：oklch(L calc(C * var(--annotation-chroma)) var(--annotation-hue))。 */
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
	const rgbOf = (name: string) => over(resolve(name), resolve("--surface"));

	it("注释框六色与公式仍在（D-07：Iris 没有独立批注色，公式保留在 tokens.css）", () => {
		expect([...ANNOTATION_COLORS]).toEqual(["gray", "blue", "green", "yellow", "orange", "pink"]);
		expect(annotationBlock).toContain("--canvas-annotation-panel");
	});

	it("胶囊和注释框的备注上的文字 ≥ 4.5:1，色块 ≥ 3:1；框里三层明暗是注释框的备注 > 底板 > 节点卡片", () => {
		const problems = ANNOTATION_COLORS.flatMap((color) => {
			const c = (role: string) => annotationRgb(color, role);
			const card = rgbOf("--raised-2");
			const panel = c("panel");
			const note = c("note");
			const checks: [string, number, number][] = [
				["chip-fg on chip", contrast(c("chip-fg"), c("chip")), 4.5],
				["chip-fg on chip-hover", contrast(c("chip-fg"), c("chip-hover")), 4.5],
				["note-fg on note", contrast(c("note-fg"), note), 4.5],
				["swatch on surface", contrast(c("swatch"), rgbOf("--surface")), 3],
				["swatch on raised", contrast(c("swatch"), rgbOf("--raised")), 3],
				[
					"note brighter than panel",
					luminance(note) > luminance(panel) ? contrast(note, panel) : 0,
					1.15,
				],
				[
					"panel brighter than card",
					luminance(panel) > luminance(card) ? contrast(panel, card) : 0,
					1.15,
				],
				["card brighter than canvas", contrast(card, rgbOf("--sunk")), 1.1],
				["fg-2 on panel", contrast(c("fg-2"), panel), 4.5],
			];
			return checks.flatMap(([what, got, min]) =>
				got < min ? [`${color} ${what}: ${got.toFixed(2)} < ${min}`] : [],
			);
		});
		expect(problems).toEqual([]);
	});

	// TODO(D-07)：批注未入 Iris 主题包，D-07 拍板后改用主题 token 的多主题断言；这里保留旧断言作回归。
	it.skip("D-07：批注 6 色 × 5 套主题对比度（等设计把批注色并入 iris-themes.json）", () => {
		expect(THEME_NAMES).toHaveLength(5);
	});
});
