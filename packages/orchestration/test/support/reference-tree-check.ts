// 整树检查：用 TypeScript 语法树和类型检查器判断一段代码是否会解析引用语法的正则，
// 或者无法静态确定它是否在构造正则。规则编号见 RULES，每条规则都可以单独关掉（用于规则变异）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** 仓库根目录，由本文件的位置算出。 */
const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

export const RULES = [
	"L",
	"C",
	"CD",
	"E",
	"RV",
	"RW",
	"RA",
	"RN",
	"RR",
	"RK",
	"RS",
	"RP",
	"RT",
	"RG",
	"RGN",
	"RGW",
	"RSY",
	"RMP",
	"RMS",
	"RM1",
	"RM2",
	"RMC",
	"RM3",
	"RM4",
	"RM5",
	"RE",
	"RB",
	"RX",
] as const;
export type Rule = (typeof RULES)[number];

export interface Hit {
	file: string;
	line: number;
	kind: string;
	rule: Rule;
	/** 规整空白后的完整节点文本。 */
	text: string;
}

export interface ScanOptions {
	/** 被关掉的规则集合。 */
	off?: ReadonlySet<Rule>;
	/** 为真时，按正则语义判断引用起始的那一步恒为假。 */
	behaviorOff?: boolean;
	/** 为真时，模板里无法求值的插值（连同它后面的字面量段）当作一个空字符 NUL（变异用）。 */
	nulPlaceholder?: boolean;
}

export const KIND_UNDECIDABLE = "无法静态确定";
export const KIND_LITERAL = "字面量";
const KIND_CONSTRUCT = "构造";
const KIND_ESCAPED_OPENER = "字符串里的转义起始";

const EXT = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const TEST_FILE = /(?:\.test\.|\.spec\.)/;
const SKIP_DIR = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	"test",
	"tests",
	"__tests__",
	"e2e",
]);

/** 列出 apps/星/src 与 packages/星/src 下所有非测试的代码文件。 */
export function listTreeFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIR.has(e.name)) walk(p);
			} else if (EXT.test(e.name) && !TEST_FILE.test(e.name)) out.push(p);
		}
	};
	for (const group of ["apps", "packages"]) {
		for (const pkg of readdirSync(join(root, group))) {
			const src = join(root, group, pkg, "src");
			try {
				if (statSync(src).isDirectory()) walk(src);
			} catch {
				// 没有 src 目录的包跳过
			}
		}
	}
	return out;
}

// ---- 按正则语义判断「会不会解析引用」----
const normalize = (body: string): string => body.replace(/\\(.)/g, "$1").replace(/\[\$\]/g, "$");
const PROBES = ["${{a}}", "x ${{ a.b }} y", "${{ a }}${{ b }}", "${{\n a \n}}"];
const OPENER_ESCAPED = /\\\$\\?\{\\?\{/;

function semantic(pattern: string, flags: string, behaviorOff: boolean): boolean {
	if (behaviorOff) return false;
	let re: RegExp;
	try {
		re = new RegExp(pattern, flags.includes("g") ? flags : `${flags}g`);
	} catch {
		return false;
	}
	const all = (str: string): string[] => {
		re.lastIndex = 0;
		return [...str.matchAll(re)].map((m) => m[0]);
	};
	return PROBES.some(
		(p) =>
			all(p).some((m) => m.includes("${{") && m.includes("}}")) &&
			!all(p.replaceAll("$", "#")).some((m) => m.includes("}}")),
	);
}

// ---- 类型检查器程序：只有给定的文件集合与默认库（不解析导入、不带 @types）----
const libCache = new Map<string, ts.SourceFile | undefined>();
function makeProgram(files: ReadonlyMap<string, string>, oldProgram?: ts.Program): ts.Program {
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ESNext,
		noResolve: true,
		allowJs: true,
		skipLibCheck: true,
		types: [],
		noEmit: true,
	};
	const host = ts.createCompilerHost(options, true);
	const base = host.getSourceFile.bind(host);
	host.getSourceFile = (name, lang, onError, shouldCreate) => {
		const body = files.get(name);
		if (body !== undefined) {
			return ts.createSourceFile(
				name,
				body,
				lang,
				true,
				name.endsWith("x") ? ts.ScriptKind.TSX : undefined,
			);
		}
		if (!libCache.has(name)) libCache.set(name, base(name, lang, onError, shouldCreate));
		return libCache.get(name);
	};
	const exists = host.fileExists.bind(host);
	host.fileExists = (n) => files.has(n) || exists(n);
	const read = host.readFile.bind(host);
	host.readFile = (n) => files.get(n) ?? read(n);
	return ts.createProgram([...files.keys()], options, host, oldProgram);
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
const PROTO_NAMES = new Set(["__proto__", "getPrototypeOf", "setPrototypeOf"]);
const STRING_BAD = new Set([
	"RegExp",
	"constructor",
	"species",
	"__proto__",
	"getPrototypeOf",
	"setPrototypeOf",
]);
const IMPLICIT = new Set(["match", "matchAll", "search"]);
const ARGCLASS = new Set(["replace", "replaceAll", "split"]);
const NAMES = new Set([
	"match",
	"matchAll",
	"search",
	"replace",
	"replaceAll",
	"split",
	"exec",
	"test",
]);
/** 全局对象只许点号访问下面这些名字，都与正则无关。 */
const GLOBAL_MEMBER_OK: ReadonlySet<string> = new Set([
	"localStorage",
	"location",
	"addEventListener",
	"removeEventListener",
	"matchMedia",
	"innerWidth",
	"innerHeight",
	"postMessage",
	"onmessage",
	"fetch",
	"isSecureContext",
]);

function isCtorType(t: ts.Type | undefined): boolean {
	if (!t) return false;
	if (t.symbol?.name === "RegExpConstructor") return true;
	if (t.isUnionOrIntersection()) return t.types.some(isCtorType);
	return false;
}

function maybeString(t: ts.Type | undefined): boolean {
	if (!t) return true;
	if ((t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) return true;
	if ((t.flags & ts.TypeFlags.StringLike) !== 0) return true;
	if (t.symbol?.name === "String") return true;
	if (t.isUnionOrIntersection()) return t.types.some(maybeString);
	return false;
}

/** 类型检查器明确说是字符串（不含 any / unknown）。 */
function definitelyString(t: ts.Type | undefined): boolean {
	if (!t || (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) return false;
	if ((t.flags & ts.TypeFlags.StringLike) !== 0 || t.symbol?.name === "String") return true;
	return t.isUnionOrIntersection() && t.types.some(definitelyString);
}

function isStringCtorType(t: ts.Type | undefined): boolean {
	if (!t) return false;
	if (t.symbol?.name === "StringConstructor" || t.symbol?.name === "SymbolConstructor") return true;
	return t.isUnionOrIntersection() && t.types.some(isStringCtorType);
}

/** 下标的键类型：数字，或字符串字面量（并集里没有八个方法名），不会取到方法名。 */
function keyTypeSafe(t: ts.Type | undefined): boolean {
	if (!t) return false;
	if ((t.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike)) !== 0) return true;
	if (t.isStringLiteral()) return !NAMES.has(t.value);
	if (t.isUnion()) return t.types.every(keyTypeSafe);
	return false;
}

function unwrap(e: ts.Expression): ts.Expression {
	let cur = e;
	while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
	return cur;
}

function inTypePosition(n: ts.Node): boolean {
	for (let a: ts.Node | undefined = n.parent; a; a = a.parent) {
		if (ts.isTypeNode(a) && !ts.isExpressionWithTypeArguments(a)) return true;
		if (ts.isStatement(a) || ts.isBlock(a)) return false;
		if (ts.isTypeAliasDeclaration(a) || ts.isInterfaceDeclaration(a)) return true;
	}
	return false;
}

/** 标识符是不是某个声明、属性名、标签等的名字位置（不是值的用法）。 */
function isDeclName(n: ts.Node): boolean {
	const p = n.parent;
	if (!p) return false;
	if (
		(ts.isVariableDeclaration(p) ||
			ts.isParameter(p) ||
			ts.isFunctionDeclaration(p) ||
			ts.isFunctionExpression(p) ||
			ts.isClassDeclaration(p) ||
			ts.isClassExpression(p) ||
			ts.isMethodDeclaration(p) ||
			ts.isPropertyDeclaration(p) ||
			ts.isPropertySignature(p) ||
			ts.isMethodSignature(p) ||
			ts.isEnumMember(p) ||
			ts.isEnumDeclaration(p) ||
			ts.isModuleDeclaration(p) ||
			ts.isTypeParameterDeclaration(p) ||
			ts.isGetAccessor(p) ||
			ts.isSetAccessor(p) ||
			ts.isPropertyAssignment(p) ||
			ts.isNamespaceImport(p) ||
			ts.isImportClause(p) ||
			ts.isImportSpecifier(p) ||
			ts.isExportSpecifier(p) ||
			ts.isNamespaceExport(p) ||
			ts.isImportEqualsDeclaration(p)) &&
		p.name === n
	) {
		return true;
	}
	if (ts.isLabeledStatement(p) && p.label === n) return true;
	if (ts.isBindingElement(p) && (p.name === n || p.propertyName === n)) return true;
	if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
	if (
		ts.isQualifiedName(p) ||
		ts.isJsxAttribute(p) ||
		ts.isBreakOrContinueStatement(p) ||
		ts.isMetaProperty(p)
	) {
		return true;
	}
	return false;
}

/** 在一个程序里扫一个文件。 */
function scanFile(program: ts.Program, sf: ts.SourceFile, options: ScanOptions = {}): Hit[] {
	const checker = program.getTypeChecker();
	const fileName = sf.fileName;
	const found: Hit[] = [];
	const disabled = options.off ?? new Set<Rule>();
	const off = (rule: Rule): boolean => disabled.has(rule);
	const behaviorOff = options.behaviorOff ?? false;
	const nulPlaceholder = options.nulPlaceholder ?? false;
	const at = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
	const push = (n: ts.Node, kind: string, rule: Rule, text?: string): void => {
		found.push({
			file: fileName,
			line: at(n),
			kind,
			rule,
			text: (text ?? n.getText()).replace(/\s+/g, " "),
		});
	};
	const parsesReference = (body: string, flags: string): boolean =>
		normalize(body).includes("${{") || semantic(body, flags, behaviorOff);

	// 名字在本文件里是不是「全局的那个」：没有声明，或声明全部在默认库里
	const isGlobal = (id: ts.Node): boolean => {
		const sym = checker.getSymbolAtLocation(id);
		if (!sym) return true;
		const d = sym.declarations ?? [];
		return d.length === 0 || d.every((x) => program.isSourceFileDefaultLibrary(x.getSourceFile()));
	};
	const firstDecl = (id: ts.Node): ts.Declaration | undefined =>
		checker.getSymbolAtLocation(id)?.declarations?.[0];
	/** 本文件里以 const 声明且带初始值的变量声明。 */
	const localConst = (id: ts.Node): ts.VariableDeclaration | undefined => {
		const d = firstDecl(id);
		if (!d || !ts.isVariableDeclaration(d) || d.getSourceFile() !== sf) return undefined;
		return d.parent.flags & ts.NodeFlags.Const && d.initializer ? d : undefined;
	};

	// ---- 静态求值 ----
	const consts = new Map<string, string>();
	const declCount = new Map<string, number>();
	(function count(n: ts.Node): void {
		if (
			(ts.isVariableDeclaration(n) ||
				ts.isParameter(n) ||
				ts.isFunctionDeclaration(n) ||
				ts.isClassDeclaration(n) ||
				ts.isBindingElement(n)) &&
			n.name &&
			ts.isIdentifier(n.name)
		) {
			declCount.set(n.name.text, (declCount.get(n.name.text) ?? 0) + 1);
		}
		ts.forEachChild(n, count);
	})(sf);
	(function collect(n: ts.Node): void {
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.initializer &&
			n.parent.flags & ts.NodeFlags.Const &&
			declCount.get(n.name.text) === 1
		) {
			const v = staticText(n.initializer);
			if (v !== undefined) consts.set(n.name.text, v);
		}
		ts.forEachChild(n, collect);
	})(sf);
	function joinSpans(
		head: string,
		spans: readonly ts.TemplateSpan[],
		literalOf: (s: ts.TemplateSpan) => string | undefined,
	): string | undefined {
		let acc = head;
		for (const s of spans) {
			const v = staticText(s.expression);
			if (v === undefined && nulPlaceholder) {
				acc += "\u0000";
				continue;
			}
			const lit = literalOf(s);
			if (v === undefined || lit === undefined) return undefined;
			acc += v + lit;
		}
		return acc;
	}
	function staticText(e: ts.Expression): string | undefined {
		if (ts.isStringLiteralLike(e)) return e.text;
		if (ts.isTemplateExpression(e))
			return joinSpans(e.head.text, e.templateSpans, (s) => s.literal.text);
		if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const a = staticText(e.left);
			const b = staticText(e.right);
			return a === undefined || b === undefined ? undefined : a + b;
		}
		if (ts.isIdentifier(e) && consts.has(e.text)) return consts.get(e.text);
		if (ts.isTaggedTemplateExpression(e) && e.tag.getText() === "String.raw") {
			if (ts.isNoSubstitutionTemplateLiteral(e.template)) return e.template.rawText;
			return e.template.head.rawText === undefined
				? undefined
				: joinSpans(e.template.head.rawText, e.template.templateSpans, (s) => s.literal.rawText);
		}
		return undefined;
	}
	function isDirectGlobalRegExp(n: ts.Expression): boolean {
		const e = unwrap(n);
		return ts.isIdentifier(e) && e.text === "RegExp" && isGlobal(e);
	}
	// 实参是本文件里的 const，且它的初始值是正则字面量或直接 new/调用全局 RegExp：那个正则在造出的地方已被判断，这里不重复判
	const localRegexConst = (arg: ts.Expression): boolean => {
		if (off("RMC") || !ts.isIdentifier(arg)) return false;
		const d = localConst(arg);
		if (!d?.initializer) return false;
		const init = unwrap(d.initializer);
		return (
			init.kind === ts.SyntaxKind.RegularExpressionLiteral ||
			((ts.isNewExpression(init) || ts.isCallExpression(init)) &&
				isDirectGlobalRegExp(init.expression))
		);
	};
	// 表达式可能取到的字符串值（有限集合）：字面量、条件 / ?? / || / && 的各分支、本文件单一声明 const、+ 拼接；任何一处不确定就返回 undefined
	const possible = (expr: ts.Expression, depth = 0): string[] | undefined => {
		if (depth > 6) return undefined;
		const e = unwrap(expr);
		if (ts.isStringLiteralLike(e)) return [e.text];
		if (ts.isNumericLiteral(e)) return [e.text];
		if (ts.isConditionalExpression(e)) {
			const a = possible(e.whenTrue, depth + 1);
			const b = possible(e.whenFalse, depth + 1);
			return a && b ? [...a, ...b] : undefined;
		}
		if (ts.isBinaryExpression(e)) {
			const k = e.operatorToken.kind;
			if (
				k === ts.SyntaxKind.QuestionQuestionToken ||
				k === ts.SyntaxKind.BarBarToken ||
				k === ts.SyntaxKind.AmpersandAmpersandToken
			) {
				const b = possible(e.right, depth + 1);
				return b ? [...b] : undefined;
			}
			if (k === ts.SyntaxKind.PlusToken) {
				const a = possible(e.left, depth + 1);
				const b = possible(e.right, depth + 1);
				return a && b ? a.flatMap((x) => b.map((y) => x + y)) : undefined;
			}
			return undefined;
		}
		if (ts.isTemplateExpression(e)) {
			let acc = [e.head.text];
			for (const sp of e.templateSpans) {
				const v = possible(sp.expression, depth + 1);
				if (!v) return undefined;
				acc = acc.flatMap((x) => v.map((y) => x + y + sp.literal.text));
			}
			return acc;
		}
		if (ts.isIdentifier(e)) {
			const d = localConst(e);
			if (d?.initializer) return possible(d.initializer, depth + 1);
		}
		return undefined;
	};
	// 下标的键是「拼出来的」（取值不是有限集合）：+ 拼接、带插值模板、调用结果、标签模板；或本文件单一声明的 const，初始值是这些
	const builtKey = (k: ts.Expression, depth = 0): boolean => {
		const e = unwrap(k);
		if (
			(ts.isBinaryExpression(e) &&
				e.operatorToken.kind === ts.SyntaxKind.PlusToken &&
				!ts.isNumericLiteral(unwrap(e.left)) &&
				!ts.isNumericLiteral(unwrap(e.right))) ||
			ts.isTemplateExpression(e) ||
			ts.isCallExpression(e) ||
			ts.isTaggedTemplateExpression(e)
		) {
			return true;
		}
		if (ts.isIdentifier(e) && depth < 4) {
			const d = localConst(e);
			if (d?.initializer) return builtKey(d.initializer, depth + 1);
		}
		return false;
	};
	const isSymbolCtor = (e: ts.Expression): boolean => {
		const u = unwrap(e);
		return (
			(ts.isIdentifier(u) && u.text === "Symbol" && isGlobal(u)) ||
			checker.getTypeAtLocation(u)?.symbol?.name === "SymbolConstructor"
		);
	};
	// 字符串字面量，或本文件里初始值是字符串字面量的 const（实参判断用）
	const literalText = (arg: ts.Expression): string | undefined => {
		if (ts.isStringLiteralLike(arg)) return arg.text;
		if (!ts.isIdentifier(arg)) return undefined;
		const d = localConst(arg);
		if (!d?.initializer) return undefined;
		const init = unwrap(d.initializer);
		return ts.isStringLiteralLike(init) ? init.text : undefined;
	};
	// 对象字面量是不是解构赋值的目标
	const inAssignPattern = (node: ts.Node): boolean => {
		let c: ts.Node = node;
		for (;;) {
			const p: ts.Node | undefined = c.parent;
			if (!p) return false;
			if (
				ts.isBinaryExpression(p) &&
				p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				p.left === c
			)
				return true;
			if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === c) return true;
			if (
				ts.isArrayLiteralExpression(p) ||
				ts.isParenthesizedExpression(p) ||
				ts.isSpreadElement(p) ||
				ts.isSpreadAssignment(p)
			) {
				c = p;
				continue;
			}
			if (ts.isPropertyAssignment(p) && p.initializer === c) {
				c = p.parent;
				continue;
			}
			return false;
		}
	};
	const isTextKey = (k: ts.Expression, text: string): boolean =>
		ts.isStringLiteralLike(k) && k.text === text;
	const BAD_MODULES = new Set([
		"vm",
		"node:vm",
		"module",
		"node:module",
		"worker_threads",
		"node:worker_threads",
	]);

	(function visit(n: ts.Node): void {
		// ===== 字面量、构造、字符串里的转义起始 =====
		if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
			const t = n.getText();
			const i = t.lastIndexOf("/");
			if (!off("L") && parsesReference(t.slice(1, i), t.slice(i + 1)))
				push(n, KIND_LITERAL, "L", t);
		} else if (
			(ts.isNewExpression(n) || ts.isCallExpression(n)) &&
			n.arguments?.length &&
			isDirectGlobalRegExp(n.expression)
		) {
			const first = n.arguments[0];
			const second = n.arguments[1];
			const body = first ? staticText(first) : undefined;
			const flagsText = second ? staticText(second) : "";
			if (body === undefined || flagsText === undefined) {
				if (!off("CD")) push(n, KIND_UNDECIDABLE, "C");
			} else if (!off("C") && parsesReference(body, flagsText)) push(n, KIND_CONSTRUCT, "C");
		} else if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && !inTypePosition(n)) {
			const raw = ts.isStringLiteralLike(n)
				? n.text
				: n.head.text + n.templateSpans.map((x) => x.literal.text).join("\u0000");
			const p = n.parent;
			const isRegExpArg =
				p &&
				(ts.isNewExpression(p) || ts.isCallExpression(p)) &&
				isDirectGlobalRegExp(p.expression);
			if (!off("E") && OPENER_ESCAPED.test(raw) && !isRegExpArg)
				push(n, KIND_ESCAPED_OPENER, "E", n.getText());
		}

		// RV/RW：标识符 RegExp 的值用法与符号解析（不是直接调用/new 全局那个 → 红）
		if (ts.isIdentifier(n) && n.text === "RegExp" && !isDeclName(n) && !inTypePosition(n)) {
			const callee =
				(ts.isNewExpression(n.parent) || ts.isCallExpression(n.parent)) &&
				n.parent.expression === n;
			if (!callee && !off("RV")) push(n, KIND_UNDECIDABLE, "RV");
			else if (callee && !isGlobal(n) && !off("RW")) push(n, KIND_UNDECIDABLE, "RW");
		}
		// RA：类型检查器——表达式的类型是 RegExpConstructor，且不是「直接调用/new 的全局标识符 RegExp」
		if (
			!off("RA") &&
			(ts.isIdentifier(n)
				? !isDeclName(n)
				: ts.isPropertyAccessExpression(n) ||
					ts.isElementAccessExpression(n) ||
					ts.isCallExpression(n) ||
					ts.isParenthesizedExpression(n) ||
					ts.isAsExpression(n) ||
					ts.isConditionalExpression(n) ||
					ts.isBinaryExpression(n) ||
					ts.isNonNullExpression(n) ||
					ts.isAwaitExpression(n) ||
					ts.isTypeAssertionExpression(n) ||
					ts.isSatisfiesExpression(n)) &&
			!inTypePosition(n)
		) {
			// 标识符 RegExp 本身由 RV/RW 管，这里不重复
			if (!(ts.isIdentifier(n) && n.text === "RegExp") && isCtorType(checker.getTypeAtLocation(n)))
				push(n, KIND_UNDECIDABLE, "RA");
		}
		// RN：属性名 RegExp（接收者类型不明时类型检查器看不到）
		if (!off("RN") && ts.isPropertyAccessExpression(n) && n.name.text === "RegExp")
			push(n, KIND_UNDECIDABLE, "RN");
		// RR：Reflect、eval、Function（值位置）
		if (
			!off("RR") &&
			ts.isIdentifier(n) &&
			(n.text === "Reflect" || n.text === "eval" || n.text === "Function") &&
			!isDeclName(n) &&
			!inTypePosition(n) &&
			isGlobal(n)
		) {
			push(n, KIND_UNDECIDABLE, "RR");
		}
		// RK：任何 .constructor 访问
		if (
			!off("RK") &&
			((ts.isPropertyAccessExpression(n) && n.name.text === "constructor") ||
				(ts.isElementAccessExpression(n) && isTextKey(n.argumentExpression, "constructor")))
		) {
			push(n, KIND_UNDECIDABLE, "RK");
		}
		// RS：Symbol.species
		if (
			!off("RS") &&
			((ts.isPropertyAccessExpression(n) && n.name.text === "species") ||
				(ts.isElementAccessExpression(n) && isTextKey(n.argumentExpression, "species")))
		) {
			push(n, KIND_UNDECIDABLE, "RS");
		}
		// RP：取原型
		if (
			!off("RP") &&
			((ts.isPropertyAccessExpression(n) && PROTO_NAMES.has(n.name.text)) ||
				(ts.isPropertyAssignment(n) &&
					(ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) &&
					n.name.text === "__proto__"))
		) {
			push(n, KIND_UNDECIDABLE, "RP");
		}
		// RT：字符串字面量是这些名字（非类型位置）
		if (
			!off("RT") &&
			(ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
			STRING_BAD.has(n.text) &&
			!inTypePosition(n) &&
			!ts.isImportDeclaration(n.parent) &&
			!ts.isExportDeclaration(n.parent)
		) {
			push(n, KIND_UNDECIDABLE, "RT");
		}
		// RG：全局对象只能作 `X.<名字>`（点号、不带 ?.）的接收者或 typeof 的操作数；传参、下标、解构、展开、别名一律红
		// RGN：点号访问的名字不在封闭名单里一律红
		if (
			!off("RG") &&
			ts.isIdentifier(n) &&
			GLOBAL_OBJECTS.has(n.text) &&
			!isDeclName(n) &&
			!inTypePosition(n) &&
			isGlobal(n)
		) {
			const p = n.parent;
			const dotted = ts.isPropertyAccessExpression(p) && p.expression === n && !p.questionDotToken;
			const okUse = dotted || (ts.isTypeOfExpression(p) && p.expression === n);
			if (!okUse) push(n, KIND_UNDECIDABLE, "RG");
			else if (dotted && !off("RGN") && !GLOBAL_MEMBER_OK.has(p.name.text))
				push(p, KIND_UNDECIDABLE, "RGN");
		}
		// RGW：with 语句一律红
		if (!off("RGW") && ts.isWithStatement(n)) push(n, KIND_UNDECIDABLE, "RGW");
		// RSY：Symbol 只许作被调用者或点号接收者；点号 / 下标取到 match 等名字、下标键无法确定、被当值用，一律红
		if (!off("RSY")) {
			if (
				ts.isIdentifier(n) &&
				n.text === "Symbol" &&
				!isDeclName(n) &&
				!inTypePosition(n) &&
				isGlobal(n)
			) {
				const p = n.parent;
				const callee = ts.isCallExpression(p) && p.expression === n;
				const recv =
					(ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
					p.expression === n;
				if (!callee && !recv) push(n, KIND_UNDECIDABLE, "RSY");
			}
			if (
				ts.isPropertyAccessExpression(n) &&
				isSymbolCtor(n.expression) &&
				(NAMES.has(n.name.text) || n.questionDotToken)
			) {
				push(n, KIND_UNDECIDABLE, "RSY");
			}
			if (ts.isElementAccessExpression(n) && isSymbolCtor(n.expression)) {
				const st = staticText(unwrap(n.argumentExpression));
				if (st === undefined || NAMES.has(st)) push(n, KIND_UNDECIDABLE, "RSY");
			}
		}
		// RMS：全局 String 只许被直接调用或作点号接收者（String.raw 等）；别名、传参、extends 一律红
		if (
			!off("RMS") &&
			ts.isIdentifier(n) &&
			n.text === "String" &&
			!isDeclName(n) &&
			!inTypePosition(n) &&
			isGlobal(n)
		) {
			const p = n.parent;
			const callee = (ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === n;
			const recv = ts.isPropertyAccessExpression(p) && p.expression === n && !p.questionDotToken;
			if (!callee && !recv) push(n, KIND_UNDECIDABLE, "RMS");
		}
		// RMP：String / RegExp / Symbol 构造器的 prototype
		if (!off("RMP")) {
			let recvOf: ts.Expression | undefined;
			let key: string | undefined;
			if (ts.isPropertyAccessExpression(n)) {
				recvOf = n.expression;
				key = n.name.text;
			} else if (ts.isElementAccessExpression(n)) {
				recvOf = n.expression;
				key = staticText(unwrap(n.argumentExpression));
			}
			if (recvOf) {
				const u = unwrap(recvOf);
				const ctorLike =
					(ts.isIdentifier(u) && ["String", "RegExp", "Symbol"].includes(u.text) && isGlobal(u)) ||
					isStringCtorType(checker.getTypeAtLocation(recvOf));
				if (ctorLike && (key === undefined || key === "prototype"))
					push(n, KIND_UNDECIDABLE, "RMP");
			}
		}
		// RM4：八个方法名上的 ?.（点号访问带 ?.，或调用带 ?.）
		// RM3：八个方法名以点号直接方法调用以外的方式出现（取成值、call/apply/bind 的对象、赋值目标等）
		if (
			ts.isPropertyAccessExpression(n) &&
			NAMES.has(n.name.text) &&
			!isSymbolCtor(n.expression) &&
			!inTypePosition(n)
		) {
			const p = n.parent;
			const isCallee = ts.isCallExpression(p) && p.expression === n;
			if (n.questionDotToken || (isCallee && p.questionDotToken)) {
				if (!off("RM4")) push(n, KIND_UNDECIDABLE, "RM4");
			} else if (!isCallee && !off("RM3")) push(n, KIND_UNDECIDABLE, "RM3");
		}
		// RE：下标访问可能取到八个方法名：键的可能取值（有限集合，含拼接、模板、条件、本文件 const）里有这些名字；键的取值不是有限集合时，
		// 接收者类型明确是字符串，或下标处在被调用者位置而接收者是字符串或类型不明，或键是拼出来的而接收者是字符串或类型不明
		if (
			!off("RE") &&
			ts.isElementAccessExpression(n) &&
			!isSymbolCtor(n.expression) &&
			!inTypePosition(n)
		) {
			const k = unwrap(n.argumentExpression);
			const vals = possible(k);
			if (vals !== undefined) {
				if (vals.some((v) => NAMES.has(v))) push(n, KIND_UNDECIDABLE, "RE");
			} else if (!keyTypeSafe(checker.getTypeAtLocation(k))) {
				const rt = checker.getTypeAtLocation(n.expression);
				const isCallee = ts.isCallExpression(n.parent) && n.parent.expression === n;
				if (
					definitelyString(rt) ||
					(isCallee && maybeString(rt)) ||
					(builtKey(k) && maybeString(rt))
				) {
					push(n, KIND_UNDECIDABLE, "RE");
				}
			}
		}
		// RB：解构取到八个方法名（含计算键）
		if (!off("RB")) {
			const computedBad = (key: ts.ComputedPropertyName): boolean => {
				const st = staticText(unwrap(key.expression));
				return st === undefined
					? !keyTypeSafe(checker.getTypeAtLocation(key.expression))
					: NAMES.has(st);
			};
			const check = (key: ts.PropertyName | ts.BindingName): boolean => {
				if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) return NAMES.has(key.text);
				return ts.isComputedPropertyName(key) && computedBad(key);
			};
			if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
				if (check(n.propertyName ?? n.name)) push(n, KIND_UNDECIDABLE, "RB");
			}
			if (
				(ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
				ts.isObjectLiteralExpression(n.parent) &&
				inAssignPattern(n.parent)
			) {
				if (check(n.name)) push(n, KIND_UNDECIDABLE, "RB");
			}
		}
		// RM：隐式造正则的调用（直接调用）：match / matchAll / search 的参数看行为；replace / replaceAll / split 的首参只许字面量或本文件字面量 const
		if (
			ts.isCallExpression(n) &&
			n.arguments.length >= 1 &&
			ts.isPropertyAccessExpression(n.expression) &&
			!n.expression.questionDotToken &&
			!n.questionDotToken
		) {
			const name = n.expression.name.text;
			const first = n.arguments[0];
			if (first && (IMPLICIT.has(name) || ARGCLASS.has(name))) {
				const arg = unwrap(first);
				const lit = literalText(arg);
				if (arg.kind === ts.SyntaxKind.RegularExpressionLiteral) {
					// 字面量由 L 管
				} else if (lit !== undefined) {
					if (IMPLICIT.has(name) && !off("RM1") && parsesReference(lit, ""))
						push(n, KIND_CONSTRUCT, "RM1");
				} else if (localRegexConst(arg)) {
					// 造出处已判
				} else if (IMPLICIT.has(name)) {
					if (!off("RM2")) push(n, KIND_UNDECIDABLE, "RM2");
				} else if (!off("RM5")) push(n, KIND_UNDECIDABLE, "RM5");
			}
		}
		// RX：能在运行时执行动态代码、或造出别的全局环境的模块与加载方式：vm / module / worker_threads 的导入、require 调用、实参不是字符串字面量的 import()
		if (!off("RX")) {
			if (
				(ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
				n.moduleSpecifier &&
				ts.isStringLiteralLike(n.moduleSpecifier) &&
				BAD_MODULES.has(n.moduleSpecifier.text)
			) {
				push(n, KIND_UNDECIDABLE, "RX");
			} else if (
				ts.isImportEqualsDeclaration(n) &&
				ts.isExternalModuleReference(n.moduleReference)
			) {
				push(n, KIND_UNDECIDABLE, "RX");
			} else if (
				ts.isCallExpression(n) &&
				ts.isIdentifier(n.expression) &&
				(n.expression.text === "require" || n.expression.text === "createRequire") &&
				isGlobal(n.expression)
			) {
				push(n, KIND_UNDECIDABLE, "RX");
			} else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
				const first = n.arguments[0];
				if (!(first && ts.isStringLiteralLike(first) && !BAD_MODULES.has(first.text)))
					push(n, KIND_UNDECIDABLE, "RX");
			}
		}
		ts.forEachChild(n, visit);
	})(sf);
	return found;
}

/** 给每段代码一个独立文件（模块，避免脚本文件的全局合并），一次建好程序，之后可以反复扫。 */
export function makeCodeScanner(codes: ReadonlyMap<string, string>): {
	scan: (id: string, options?: ScanOptions) => Hit[];
} {
	const path = (id: string): string => `/v/${id}.ts`;
	const files = new Map([...codes].map(([id, code]) => [path(id), `${code}\nexport {};\n`]));
	const program = makeProgram(files);
	return {
		scan(id, options) {
			const sf = program.getSourceFile(path(id));
			if (!sf) throw new Error(`没有这个文件：${id}`);
			return scanFile(program, sf, options);
		},
	};
}

/** 扫一段代码，命中里的文件名固定为 a.ts。 */
export function scanCode(code: string): Hit[] {
	const hits = makeCodeScanner(new Map([["a", code]])).scan("a");
	return hits.map((h) => ({ ...h, file: "a.ts" }));
}

const BATCH = 200;
/** 扫整棵树：每 200 个文件建一个程序，命中里的文件名是相对仓库根的路径。 */
export function scanTree(root: string = REPO_ROOT): { files: number; hits: Hit[] } {
	const list = listTreeFiles(root);
	const hits: Hit[] = [];
	for (let i = 0; i < list.length; i += BATCH) {
		const part = new Map(list.slice(i, i + BATCH).map((f) => [f, readFileSync(f, "utf8")]));
		const program = makeProgram(part);
		for (const f of part.keys()) {
			const sf = program.getSourceFile(f);
			if (!sf) throw new Error(`没有这个文件：${f}`);
			for (const h of scanFile(program, sf))
				hits.push({ ...h, file: relative(root, f).replaceAll("\\", "/") });
		}
	}
	return { files: list.length, hits };
}

// ---- 精确允许表 ----
export interface AllowEntry {
	file: string;
	rule: Rule;
	/** 完整的规整后节点文本。 */
	text: string;
	/** 必须命中的次数。 */
	count: number;
}

/**
 * 每个命中先找文件、规则、文本都相同且次数未用完的项；找不到的是「新增命中」；
 * 允许表里命中次数不符的项是「允许项失效」。
 */
export function applyAllow(
	hits: readonly Hit[],
	allow: readonly AllowEntry[],
): { left: Hit[]; problems: string[] } {
	const used = new Map<AllowEntry, number>();
	const left: Hit[] = [];
	const problems: string[] = [];
	for (const h of hits) {
		const hit = allow.find(
			(a) =>
				a.file === h.file && a.rule === h.rule && a.text === h.text && (used.get(a) ?? 0) < a.count,
		);
		if (!hit) {
			left.push(h);
			continue;
		}
		used.set(hit, (used.get(hit) ?? 0) + 1);
	}
	for (const a of allow) {
		const n = used.get(a) ?? 0;
		if (n !== a.count)
			problems.push(
				`允许项失效，删除或更新：${a.file} ${a.rule} 「${a.text}」 应命中 ${a.count} 次，实际 ${n} 次`,
			);
	}
	for (const h of left)
		problems.push(`新增命中，未在允许表：${h.file}:${h.line} ${h.rule} 「${h.text}」`);
	return { left, problems };
}
