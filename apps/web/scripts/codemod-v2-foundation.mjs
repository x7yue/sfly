#!/usr/bin/env node
/**
 * Wave 2A 机械迁移 codemod（可重复执行，幂等）：把 apps/web/src/** 里旧 Iris 机械类名与旧 CSS 变量
 * 全量迁移到 shadcn/ui 原生变量 + 精简领域增量的新名字（docs/DESIGN-SYSTEM.md §2.1、§2.2、§5）。
 *
 * 用法：node apps/web/scripts/codemod-v2-foundation.mjs [--check]
 *   --check  只报告还会改动的文件，不写盘（用于验证已迁移干净）。
 *
 * 不做的事：不碰 styles/（样式层手写维护）、不碰 *.test.*（测试按新规则重写）、不碰 e2e/。
 * 迁移完成后本脚本仍然保留：`--check` 输出为空即「全仓没有遗留旧机械类名」。
 *
 * 单趟替换（一次正则、最长优先），所以 `rounded-xs → rounded-sm` 与 `rounded-sm → rounded-md`
 * 不会连锁，`bg-raised-2` 不会被 `bg-raised` 截胡。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const srcDir = join(repoRoot, "apps/web/src");
const checkOnly = process.argv.includes("--check");

/** 旧类名 → 新类名（整 token 匹配；变体前缀如 hover:/data-[x]: 原样保留）。 */
const CLASS_TOKENS = [
	// 表面 / 卡片 / 浮层
	["bg-bg", "bg-background"],
	["bg-surface", "bg-card"],
	["bg-raised-2", "bg-muted"],
	["bg-raised", "bg-secondary"],
	["bg-sunk", "bg-surface-inset"],
	["bg-glass-72", "bg-popover"],
	["bg-glass-60", "bg-popover"],
	["bg-glass", "bg-popover"],
	["border-glass-border", "border-border"],
	["border-glass-line", "border-border"],
	["bg-glass-line", "bg-border"],
	["border-hairline", "border-border"],
	["border-border-field", "border-input"],
	["border-focus", "border-ring"],
	["outline-focus", "outline-ring"],
	["text-focus", "text-ring"],
	// 文字
	["text-fg-1", "text-foreground"],
	["text-fg-2", "text-ink-subtle"],
	["text-fg-3", "text-muted-foreground"],
	["decoration-fg-1", "decoration-foreground"],
	["decoration-fg-2", "decoration-ink-subtle"],
	["decoration-fg-3", "decoration-muted-foreground"],
	["fill-fg-1", "fill-foreground"],
	["fill-fg-2", "fill-ink-subtle"],
	["fill-fg-3", "fill-muted-foreground"],
	["bg-fg-1", "bg-foreground"],
	["bg-fg-2", "bg-ink-subtle"],
	["bg-fg-3", "bg-muted-foreground"],
	["border-fg-1", "border-foreground"],
	// 主操作色
	["hover:bg-accent-hover", "hover:bg-primary/85"],
	["bg-accent-hover", "bg-primary/85"],
	["text-accent-hover", "text-primary"],
	["text-accent-fg", "text-primary-foreground"],
	["bg-accent-fg", "bg-primary-foreground"],
	["border-accent-fg", "border-primary-foreground"],
	["text-accent", "text-primary"],
	["bg-accent", "bg-primary"],
	["border-accent", "border-primary"],
	["ring-accent", "ring-primary"],
	["stroke-accent", "stroke-primary"],
	["outline-accent", "outline-primary"],
	["divide-accent", "divide-primary"],
	// 悬停 / 选中
	["bg-hover-glass", "bg-accent"],
	["bg-hover", "bg-accent"],
	// 禁用边框：领域增量只有 disabled-bg / disabled-fg，边框回退到默认 border
	["border-disabled-border", "border-border"],
	// 画布连线
	["border-wire", "border-input"],
	["stroke-wire", "stroke-input"],
	["bg-wire", "bg-input"],
	// 阴影
	["shadow-glass", "shadow-menu"],
	// 玻璃表面（.glass-surface 已删除）：退化为实心浮层底 + 描边
	["glass-surface--topbar", "bg-popover"],
	["glass-surface", "border border-border bg-popover"],
	// 圆角：旧 8 档 → 新同心 5 档（4 / 8 / 16 / 20 / 24）+ full
	["rounded-xs", "rounded-sm"],
	["rounded-sm", "rounded-md"],
	["rounded-md", "rounded-md"],
	["rounded-lg", "rounded-lg"],
	["rounded-xl", "rounded-lg"],
	["rounded-2xl", "rounded-xl"],
	["rounded-3xl", "rounded-2xl"],
	["rounded-pill", "rounded-full"],
	["rounded-[2px]", "rounded-sm"],
	["rounded-[var(--r-3xl)]", "rounded-2xl"],
	// 动效 token
	["duration-(--dur-fast)", "duration-(--dur-1)"],
	["duration-(--dur-base)", "duration-(--dur-3)"],
	["ease-pop", "ease-out-strong"],
];

/** 圆角的方向变体（rounded-t-sm 等）沿用同一张圆角映射。 */
const ROUNDED_DIRECTIONAL = [
	["xs", "sm"],
	["sm", "md"],
	["md", "md"],
	["lg", "lg"],
	["xl", "lg"],
	["2xl", "xl"],
	["3xl", "2xl"],
	["pill", "full"],
];
for (const dir of ["t", "b", "l", "r", "tl", "tr", "bl", "br", "s", "e"]) {
	for (const [from, to] of ROUNDED_DIRECTIONAL) {
		CLASS_TOKENS.push([`rounded-${dir}-${from}`, `rounded-${dir}-${to}`]);
	}
}

/** CSS 变量（内联 style / 任意值类 / TSX 里的 var(--x)）里的旧名 → 新名。 */
const VAR_RENAMES = [
	["--r-xs", "--radius-sm"],
	["--r-sm", "--radius-md"],
	["--r-md", "--radius-md"],
	["--r-lg", "--radius-lg"],
	["--r-xl", "--radius-lg"],
	["--r-2xl", "--radius-xl"],
	["--r-3xl", "--radius-2xl"],
	["--r-pill", "--radius-full"],
	["--wire", "--input"],
	["--raised-2", "--muted"],
	["--raised", "--secondary"],
	["--surface", "--card"],
	["--sunk", "--surface-inset"],
	["--fg-1", "--foreground"],
	["--fg-2", "--ink-subtle"],
	["--fg-3", "--muted-foreground"],
	["--accent-hover", "--primary"],
	["--accent-fg", "--primary-foreground"],
	["--accent", "--primary"],
	["--border-field", "--input"],
	["--focus", "--ring"],
	["--dur-fast", "--dur-1"],
	["--dur-base", "--dur-3"],
	["--ease-pop", "--ease-out-strong"],
	["--sel-glow", "--focus-halo"],
	["--shell-sidebar-rail", "--shell-rail"],
	["--bg", "--background"],
];

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 单趟替换：所有 token 按长度降序排进一个交替正则（同长时特例在前），左位置优先。
// 类名 token 走 `(?<![\w-])token(?![\w-])` 边界；变量名以 `--` 开头同理，但类名 token 里可能含 `--`（如 rounded-[var(--r-3xl)]），
// 因此整体用同一套边界即可：`rounded-[var(--r-3xl)]` 左边界是 `[` 后的 `r`，右边界是 `]` 后的非 \w。
const ALL = [...CLASS_TOKENS, ...VAR_RENAMES].sort((a, b) => b[0].length - a[0].length);
const MAP = new Map(ALL);
const TOKEN_RE = new RegExp(
	`(?<![\\w-])(?:${ALL.map(([from]) => escapeRegExp(from)).join("|")})(?![\\w-])`,
	"g",
);

// 幂等护栏：旧名与新名有重叠（如旧 `bg-accent` 是主色、新 `bg-accent` 是菜单高亮；
// 旧 `rounded-2xl` 是 16px、新 `rounded-2xl` 是 24px）。所以「文件里有任何旧系统独有的 token」
// 才执行整份迁移；迁移完成后文件里只剩新名，再跑一次不再改动任何东西。
// 旧系统独有 = 源 token 中不出现在任何映射结果里的那些。
const PRODUCED = new Set([...CLASS_TOKENS.map(([, to]) => to), ...VAR_RENAMES.map(([, to]) => to)]);
const SENTINELS = [...MAP.keys()].filter((token) => !PRODUCED.has(token));
const SENTINEL_RE = new RegExp(
	`(?<![\\w-])(?:${SENTINELS.map(escapeRegExp).join("|")})(?![\\w-])`,
	"g",
);

function transform(source) {
	SENTINEL_RE.lastIndex = 0;
	if (!SENTINEL_RE.test(source)) return source;
	return source.replace(TOKEN_RE, (match) => MAP.get(match) ?? match);
}

function walk(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (dir === srcDir && entry.name === "styles") continue;
			out.push(...walk(path));
		} else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
			out.push(path);
		}
	}
	return out;
}

export { transform, TOKEN_RE, SENTINEL_RE, walk, MAP };

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
	let changed = 0;
	for (const file of walk(srcDir)) {
		const before = readFileSync(file, "utf8");
		const after = transform(before);
		if (after === before) continue;
		changed += 1;
		const rel = relative(repoRoot, file);
		if (checkOnly) console.log(`would change: ${rel}`);
		else {
			writeFileSync(file, after);
			console.log(`changed: ${rel}`);
		}
	}
	console.log(`${checkOnly ? "pending" : "changed"} files: ${changed}`);
	process.exitCode = checkOnly && changed > 0 ? 1 : 0;
}
