// 安装命令的写法检查：取出文档代码块、脚本打印的文字、Python / TypeScript / Rust 源码里的字符串，逐个逻辑行判断写法。
// 允许表（文件 + 完整规整文本 + 次数）只收「无法证明」的命中，「形式」问题不进允许表。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import ts from "typescript";

export type Kind = "形式" | "无法证明";

export interface Finding {
	file: string;
	line: number;
	kind: Kind;
	variable?: string;
	text: string;
}

export interface AllowEntry {
	file: string;
	text: string;
	count: number;
}

interface Unit {
	line: number;
	text: string;
	logical?: boolean;
}

interface Problem {
	kind: Kind;
	variable?: string;
}

type Family = "md" | "sh" | "code";

const supportDir = import.meta.dirname;

// 不是字面量的位置（插值、变量、拼接里的非字面量）
const HOLE = "\uE000";
const HOLE_SHOWN = "‹?›";
const CRED = "SFLY_TOKEN|SFLY_API_TOKEN";
const BODY = (v: string): RegExp =>
	new RegExp(
		`^read\\b[^&;|()\\n]*\\b${v}\\b\\s*&&\\s*export\\s+${v}\\s*&&\\s*curl\\b[^|\\n]*\\|\\s*(?:sudo\\b[^|\\n]*?\\s)?sh\\b`,
	);

// 和安装、凭据有关的行
const RELEVANT: readonly ((line: string) => boolean)[] = [
	(l) => /\bread\b/.test(l) && /\bexport\b/.test(l),
	(l) => /\bread\s+-[A-Za-z]*s/.test(l),
	(l) => /\bcurl\b[^\n]*\|\s*(?:sudo\b[^|\n]*?\s)?(?:ba|da|z)?sh\b/.test(l),
	(l) => /\binstall\.sh\b/.test(l),
	(l) => /\bsfly\s+login\b/.test(l),
	(l) => /\bSFLY_(?:API_)?TOKEN\b/.test(l),
];

// 未知插值或变量：占位字符、shell 的 $名字 / ${…} / $(…) / 位置参数、反引号、文档的 {{…}}、format 的 {…}、% 格式
const HOLES: readonly (readonly [RegExp, "all" | Family])[] = [
	[new RegExp(HOLE), "all"],
	[/\$[A-Za-z_]/, "all"],
	[/\$\{/, "all"],
	[/\$\(/, "all"],
	[/\$[0-9@*#?!$-]/, "all"],
	[/`/, "all"],
	[/\{\{[^{}]*\}\}/, "md"],
	[/\{[A-Za-z_0-9.]*(?:\[[^\]]*\])?(?:![rsa])?(?::[^{}]*)?\}/, "code"],
	[/%(?:\([A-Za-z_]\w*\))?[#0\- +]*\d*(?:\.\d+)?[sdrfxXoeEgGcia]/, "code"],
];

/** 一个逻辑行的全部问题；空 = 合格。accepted 里记下认出的合格写法（变量名）。 */
function checkLine(line: string, family: Family, accepted?: string[]): Problem[] {
	const problems: Problem[] = [];
	const read = new RegExp(`\\bread\\b[^&;|()\\n]*?\\b(${CRED})\\b`, "g");
	for (const m of line.matchAll(read)) {
		const v = m[1] ?? "";
		if (okSubshell(line, m.index, v) || okSsh(line, m.index, v)) {
			accepted?.push(v);
			continue;
		}
		problems.push({ kind: "形式", variable: v });
	}
	if (
		RELEVANT.some((f) => f(line)) &&
		HOLES.some(([re, scope]) => (scope === "all" || scope === family) && re.test(line))
	) {
		problems.push({ kind: "无法证明" });
	}
	return problems;
}

// 子 shell 里的一行：read 前面紧挨着 `(`，`(` 前面是行首、空白或引号，不是 `$`；括号配对；里面是 read、export、curl 管道到 sh
function okSubshell(line: string, start: number, v: string): boolean {
	let i = start - 1;
	while (i >= 0 && /[ \t]/.test(line.charAt(i))) i--;
	if (i < 0 || line.charAt(i) !== "(") return false;
	if (i > 0 && !/[\s"'`]/.test(line.charAt(i - 1))) return false;
	let depth = 0;
	let end = -1;
	for (let k = i; k < line.length; k++) {
		if (line[k] === "(") depth++;
		else if (line[k] === ")") {
			depth--;
			if (depth === 0) {
				end = k;
				break;
			}
		}
	}
	if (end < 0) return false;
	return BODY(v).test(line.slice(i + 1, end).trim());
}

// 经 ssh 的单引号一行：read 前面紧挨着单引号，这个字符串是 ssh 命令的参数，里面是 read、export、curl 管道到 sh
function okSsh(line: string, start: number, v: string): boolean {
	if (line[start - 1] !== "'") return false;
	const close = line.indexOf("'", start);
	if (close < 0) return false;
	if (!BODY(v).test(line.slice(start, close))) return false;
	return /\bssh\b[^'\n]*$/.test(line.slice(0, start - 1));
}

// ---- 取文字 ----

const joinContinuations = (text: string): string => text.replace(/\\\n[ \t]*/g, " ");

function* unitsFromMarkdown(src: string): Generator<Unit> {
	const lines = src.split("\n");
	let fence: string | null = null;
	let buf: string[] = [];
	let startLine = 0;
	for (const [n, raw] of lines.entries()) {
		const f = /^\s*(```+|~~~+)/.exec(raw);
		const mark = f?.[1]?.[0];
		if (!fence && f && mark) {
			fence = mark;
			buf = [];
			startLine = n + 2;
			continue;
		}
		if (fence && f && mark === fence && /^\s*(```+|~~~+)\s*$/.test(raw)) {
			yield { line: startLine, text: buf.join("\n") };
			fence = null;
			continue;
		}
		if (fence) buf.push(raw);
	}
	if (fence) yield { line: startLine, text: buf.join("\n") };
}

// 脚本：先把行尾 `\` 的续行合成逻辑行（here-document 的正文不合，按原样交给后面统一处理），再取 here-document 的正文和
// echo / printf / die 后面的全部实参；注释行和行尾注释不算。
const ECHO =
	/(?:^|[;&|(){!]|\bthen\b|\bdo\b|\belse\b)\s*(?:\d*>&?\S*\s+)*(?:echo|printf|die)\b(.*)$/;

function* unitsFromShell(src: string): Generator<Unit> {
	const raw = src.split("\n");
	const trailing = (s: string): boolean => /(?:^|[^\\])(?:\\\\)*\\$/.test(s);
	for (let n = 0; n < raw.length; n++) {
		let line = raw[n] ?? "";
		const start = n;
		while (trailing(line) && n + 1 < raw.length) {
			n++;
			line = `${line.slice(0, -1)} ${(raw[n] ?? "").replace(/^\s+/, "")}`;
		}
		const h = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
		if (h && !/^\s*#/.test(line)) {
			const word = h[2];
			const body: string[] = [];
			let k = n + 1;
			while (k < raw.length && (raw[k] ?? "").replace(/^\t+/, "") !== word)
				body.push(raw[k++] ?? "");
			yield { line: n + 2, text: body.join("\n") };
			n = k;
			continue;
		}
		if (/^\s*#/.test(line)) continue;
		const c = ECHO.exec(line);
		if (c) yield { line: start + 1, text: stripTrailingComment(c[1] ?? ""), logical: true };
	}
}

function stripTrailingComment(s: string): string {
	let q: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const ch = s.charAt(i);
		if (q) {
			if (ch === "\\" && q === '"') i++;
			else if (ch === q) q = null;
		} else if (ch === "'" || ch === '"') q = ch;
		else if (ch === "#" && /\s/.test(i > 0 ? s.charAt(i - 1) : " ")) return s.slice(0, i);
	}
	return s;
}

function* unitsFromTs(src: string, file: string): Generator<Unit> {
	const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
	const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ESNext, true, kind);
	const isWrapper = (
		n: ts.Node,
	): n is
		| ts.ParenthesizedExpression
		| ts.AsExpression
		| ts.NonNullExpression
		| ts.SatisfiesExpression =>
		ts.isParenthesizedExpression(n) ||
		ts.isAsExpression(n) ||
		ts.isNonNullExpression(n) ||
		ts.isSatisfiesExpression(n);
	// 文字：字符串、模板（插值位置写成占位）、`+` 拼接（非字面量的一边写成占位）、字面量数组的 join；认不出任何字面量就不是文字
	const textOf = (n: ts.Node, holes: ts.Node[]): string | undefined => {
		if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
		if (ts.isTemplateExpression(n)) {
			holes.push(...n.templateSpans.map((s) => s.expression));
			return n.head.text + n.templateSpans.map((s) => HOLE + s.literal.text).join("");
		}
		if (isWrapper(n)) return textOf(n.expression, holes);
		if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			let a = textOf(n.left, holes);
			let b = textOf(n.right, holes);
			if (a === undefined && b === undefined) return undefined;
			if (a === undefined) {
				holes.push(n.left);
				a = HOLE;
			}
			if (b === undefined) {
				holes.push(n.right);
				b = HOLE;
			}
			return a + b;
		}
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === "join"
		) {
			let arr: ts.Expression = n.expression.expression;
			while (ts.isParenthesizedExpression(arr) || ts.isAsExpression(arr)) arr = arr.expression;
			if (ts.isArrayLiteralExpression(arr)) {
				const first = n.arguments[0];
				let sep = first ? textOf(first, holes) : ",";
				if (sep === undefined && first) {
					holes.push(first);
					sep = HOLE;
				}
				let literal = false;
				const items = arr.elements.map((el) => {
					const t = ts.isSpreadElement(el) ? undefined : textOf(el, holes);
					if (t === undefined) {
						holes.push(el);
						return HOLE;
					}
					literal = true;
					return t;
				});
				return literal ? items.join(sep) : undefined;
			}
		}
		return undefined;
	};
	const out: Unit[] = [];
	const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
	(function visit(n: ts.Node): void {
		const holes: ts.Node[] = [];
		const t = textOf(n, holes);
		if (t !== undefined && !isWrapper(n)) {
			out.push({ line: lineOf(n), text: t });
			holes.forEach(visit);
			return;
		}
		if (ts.isJsxText(n)) {
			out.push({ line: lineOf(n), text: n.text });
			return;
		}
		ts.forEachChild(n, visit);
	})(sf);
	yield* out;
}

function* unitsFromPython(file: string): Generator<Unit> {
	const raw = execFileSync(
		"python3",
		["-I", join(supportDir, "install-command-strings.py"), file],
		{
			encoding: "utf8",
			maxBuffer: 64 << 20,
		},
	);
	yield* JSON.parse(raw) as Unit[];
}

// Rust：字符串字面量（普通、原始 r#"…"#）；行注释、块注释、文档注释不算；普通字符串里行尾的 `\` 吃掉换行和下一行的缩进
function* unitsFromRust(src: string): Generator<Unit> {
	let i = 0;
	let line = 1;
	const adv = (k: number): void => {
		for (let j = 0; j < k; j++) if (src[i + j] === "\n") line++;
		i += k;
	};
	while (i < src.length) {
		if (src.startsWith("//", i)) {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (src.startsWith("/*", i)) {
			let d = 1;
			adv(2);
			while (i < src.length && d) {
				if (src.startsWith("/*", i)) {
					d++;
					adv(2);
				} else if (src.startsWith("*/", i)) {
					d--;
					adv(2);
				} else adv(1);
			}
			continue;
		}
		const r = /^b?r(#*)"/.exec(src.slice(i, i + 40));
		if (r) {
			const end = `"${r[1] ?? ""}`;
			const s = i + r[0].length;
			const e = src.indexOf(end, s);
			const text = src.slice(s, e < 0 ? src.length : e);
			const l = line;
			adv((e < 0 ? src.length : e + end.length) - i);
			yield { line: l, text };
			continue;
		}
		if (src[i] === '"' || (src[i] === "b" && src[i + 1] === '"')) {
			const l = line;
			adv(src[i] === "b" ? 2 : 1);
			let text = "";
			while (i < src.length && src[i] !== '"') {
				if (src[i] === "\\") {
					const nx = src.charAt(i + 1);
					if (nx === "\n") {
						adv(2);
						while (/[ \t\r\n]/.test(src.charAt(i))) adv(1);
						continue;
					}
					text += nx === "n" ? "\n" : nx === "t" ? "\t" : nx;
					adv(2);
					continue;
				}
				text += src.charAt(i);
				adv(1);
			}
			adv(1);
			yield { line: l, text };
			continue;
		}
		if (src[i] === "'") {
			// 字符字面量或生命周期：跳过
			const m = /^'(?:\\.[^']*|[^'\\])'/.exec(src.slice(i, i + 12));
			if (m) {
				adv(m[0].length);
				continue;
			}
		}
		adv(1);
	}
}

/** 规整：占位字符换成看得见的 ‹?›，连续空白合成一个空格，去掉首尾空白。 */
const normalize = (s: string): string => s.replaceAll(HOLE, HOLE_SHOWN).replace(/\s+/g, " ").trim();

const familyOf = (ext: string): Family => (ext === ".md" ? "md" : ext === ".sh" ? "sh" : "code");

function collect(file: string, ext: string, units: Iterable<Unit>, accepted?: string[]): Finding[] {
	const found: Finding[] = [];
	const shellish = ext === ".md" || ext === ".sh";
	for (const u of units) {
		const text = shellish && !u.logical ? joinContinuations(u.text) : u.text;
		for (const [k, lineText] of text.split("\n").entries()) {
			for (const p of checkLine(lineText, familyOf(ext), accepted)) {
				found.push({
					file,
					line: u.line + k,
					kind: p.kind,
					variable: p.variable,
					text: normalize(lineText),
				});
			}
		}
	}
	return found;
}

/** 检查一个文件的内容（按扩展名选取文字的办法）；accepted 里记下认出的合格写法。 */
export function checkSource(file: string, src: string, accepted?: string[]): Finding[] {
	const ext = extname(file);
	if (ext === ".md") return collect(file, ext, unitsFromMarkdown(src), accepted);
	if (ext === ".sh") return collect(file, ext, unitsFromShell(src), accepted);
	if (ext === ".ts" || ext === ".tsx") return collect(file, ext, unitsFromTs(src, file), accepted);
	if (ext === ".rs") return collect(file, ext, unitsFromRust(src), accepted);
	return [];
}

/** 检查磁盘上的一个 Python 文件。 */
export function checkPython(file: string, accepted?: string[]): Finding[] {
	return collect(file, ".py", unitsFromPython(file), accepted);
}

// ---- 整个仓库 ----

const SKIP_DIR = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"target",
	"coverage",
	"test",
	"tests",
	"__tests__",
	"e2e",
	"testdata",
	".venv",
]);
const TEST_FILE = /(?:\.test\.|\.spec\.|^test_|_test\.rs$|_tests\.rs$|conftest\.py$)/;

// 仓库里（已跟踪和未跟踪但没被忽略的）要检查的文件，相对仓库根的路径
function listFiles(root: string): string[] {
	const listed = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 << 20,
		},
	);
	return listed
		.split("\0")
		.filter((rel) => rel !== "" && existsSync(join(root, rel)))
		.filter((rel) => {
			const parts = rel.split("/");
			const name = parts[parts.length - 1] ?? "";
			return (
				/\.(md|sh|ts|tsx|py|rs)$/.test(name) &&
				!TEST_FILE.test(name) &&
				!parts.slice(0, -1).some((d) => SKIP_DIR.has(d))
			);
		})
		.sort();
}

/** 检查整个仓库：命中的位置，以及每个文件认出的合格写法个数。 */
export function checkTree(root: string): { found: Finding[]; accepted: Record<string, number> } {
	const found: Finding[] = [];
	const accepted: Record<string, number> = {};
	for (const rel of listFiles(root)) {
		const acc: string[] = [];
		const abs = join(root, rel);
		const hits = rel.endsWith(".py")
			? checkPython(abs, acc)
			: checkSource(rel, readFileSync(abs, "utf8"), acc);
		found.push(...hits.map((x) => ({ ...x, file: rel })));
		if (acc.length) accepted[rel] = acc.length;
	}
	return { found, accepted };
}

// ---- 允许表 ----
// 只有「无法证明」可以进允许表；每一项是文件、完整规整文本（不截断）、次数；没有文件级条目。
// 失败三种：陈旧项（允许表里有，实际没有或次数少了）、次数超了、新命中（允许表里没有）。「形式」问题永远是失败。
export function applyAllow(found: Finding[], allow: AllowEntry[]): string[] {
	const failures: string[] = [];
	const key = (file: string, text: string): string => `${file}\u0000${text}`;
	const table = new Map<string, AllowEntry & { seen: number }>();
	for (const a of allow) {
		if (!a.file || !a.text || !Number.isInteger(a.count) || a.count < 1) {
			failures.push(`允许项不完整（要有文件、完整文本、次数）：${JSON.stringify(a).slice(0, 120)}`);
			continue;
		}
		const k = key(a.file, a.text);
		if (table.has(k)) {
			failures.push(`允许项重复：${a.file} 「${a.text}」`);
			continue;
		}
		table.set(k, { ...a, seen: 0 });
	}
	for (const f of found) {
		if (f.kind === "形式") {
			failures.push(`写法不合格：${f.file}:${f.line} 「${f.text}」`);
			continue;
		}
		const a = table.get(key(f.file, f.text));
		if (a && a.seen < a.count) {
			a.seen++;
			continue;
		}
		failures.push(`新增命中，未在允许表：${f.file}:${f.line} 「${f.text}」`);
	}
	for (const a of table.values()) {
		if (a.seen < a.count)
			failures.push(
				`允许项失效，删除或更新：${a.file} 「${a.text}」 允许 ${a.count} 处，实际 ${a.seen} 处`,
			);
	}
	return failures;
}
