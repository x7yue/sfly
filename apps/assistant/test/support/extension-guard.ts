// 扩展源码的形式检查。对一组源码建一个 TypeScript 程序（组内的相对导入照常解析，组外的导入不解析，不带标准库），
// 用类型检查器按符号判断：入口和事件注册（S1）、pi 的用法（E1）、工厂的绑定（E2）、process / globalThis / global /
// console 的写法（E3）、导入和动态代码（E4）、监听方法（E5）、命名空间名字的出现位置（E6）、下标写入（E7），并检查 catch 参数（G1、G2）、promise 的失败回调（G3）、
// 输出调用的实参（O1）和 throw 的写法（T1）。导入（改名、命名空间、默认）、再导出（含 `export *`）和命名空间的成员都由
// 类型检查器的符号解析找到来源再判断。`guard` 用于扩展目录，`guardHost` 用于宿主侧的远程工具文件（只查 E1、E3、
// E4 的动态代码部分、E5）。规则的说明和夹具在 extension-source.test.ts。
// `mutate` 只在测试里用：放松某一类写法（或整条规则），用来确认夹具能区分每一类。
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import ts from "typescript";

export type Rule =
	| "S1"
	| "E1"
	| "E2"
	| "E3"
	| "E4"
	| "E5"
	| "E6"
	| "E7"
	| "G1"
	| "G2"
	| "G3"
	| "O1"
	| "T1";

/**
 * 写法的类别：每条结果标上它属于哪几类，`mutate` 里列出的类别（或规则）下的结果不报。`import-source` 是经导入、再导出或
 * 命名空间成员按符号找到来源才报出的那些。
 */
type Form =
	| "entry-body"
	| "catch-pattern"
	| "catch-initializer"
	| "catch-argument"
	| "catch-template"
	| "catch-property"
	| "catch-spread"
	| "catch-void"
	| "promise-callback"
	| "process-listener"
	| "output-argument"
	| "throw-form"
	| "register-form"
	| "factory-return"
	| "factory-body"
	| "factory-later-return"
	| "pi-subscript"
	| "pi-escape"
	| "pi-method"
	| "pi-listener"
	| "listener-extra"
	| "global-member"
	| "global-binding"
	| "factory-write"
	| "factory-by-name"
	| "factory-duplicate"
	| "namespace-use"
	| "element-write"
	| "imports"
	| "dynamic"
	| "console-binding"
	| "event-name"
	| "import-source";

export type Mutation = Rule | Form;

export interface Violation {
	file: string;
	rule: Rule;
	line: number;
	text: string;
}

export interface GuardOptions {
	mutate?: Mutation | readonly Mutation[];
}

/** 程序里的文件都放在这个虚拟目录下；相对导入解析到它之外的不纳入。 */
const ROOT = "/extension/";
const LISTENERS = new Set([
	"on",
	"once",
	"off",
	"addListener",
	"prependListener",
	"prependOnceListener",
	"addEventListener",
	"setMaxListeners",
]);
const PI_METHODS = new Set(["registerTool", "getAllTools", "getActiveTools", "getThinkingLevel"]);
const MODULES = new Set(["node:fs", "node:os", "node:path", "@earendil-works/pi-coding-agent"]);
const DYNAMIC = new Set(["require", "eval", "Function", "Reflect", "Proxy"]);
const EXTENSION_GLOBALS = new Set(["process", "globalThis", "global", "module", "exports"]);
const HOST_GLOBALS = new Set(["process", "globalThis", "global"]);

/** 目录下全部 `.ts`（含子目录），键是相对路径。 */
export function readSources(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
		const file = join(entry.parentPath, entry.name);
		out[relative(dir, file).split("\\").join("/")] = readFileSync(file, "utf8");
	}
	return out;
}

/** 扩展目录的检查：全部规则。 */
export function guard(
	files: Readonly<Record<string, string>>,
	options: GuardOptions = {},
): Violation[] {
	return analyze(files, "extension", options);
}

/** 宿主侧远程工具文件的检查：E1（没有 ExtensionAPI）、E3、E4 的动态代码部分、E5。 */
export function guardHost(
	files: Readonly<Record<string, string>>,
	options: GuardOptions = {},
): Violation[] {
	return analyze(files, "host", options);
}

interface Built {
	checker: ts.TypeChecker;
	sources: ts.SourceFile[];
}

const built = new Map<string, Built>();

function build(files: Readonly<Record<string, string>>): Built {
	const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const key = JSON.stringify(entries);
	const cached = built.get(key);
	if (cached) return cached;
	const texts = new Map(entries.map(([rel, text]) => [ROOT + rel, text]));
	const resolve = (spec: string, from: string): ts.ResolvedModuleFull | undefined => {
		if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
		const base = posix.join(posix.dirname(from), spec);
		const found = [base.replace(/\.js$/, ".ts"), `${base}.ts`, base].find((p) => texts.has(p));
		if (found === undefined) return undefined;
		return { resolvedFileName: found, extension: ts.Extension.Ts, isExternalLibraryImport: false };
	};
	const host: ts.CompilerHost = {
		getSourceFile: (name, version) => {
			const text = texts.get(name);
			return text === undefined
				? undefined
				: ts.createSourceFile(name, text, version, true, ts.ScriptKind.TS);
		},
		getDefaultLibFileName: () => `${ROOT}lib.d.ts`,
		writeFile: () => undefined,
		getCurrentDirectory: () => ROOT,
		getCanonicalFileName: (name) => name,
		useCaseSensitiveFileNames: () => true,
		getNewLine: () => "\n",
		fileExists: (name) => texts.has(name),
		readFile: (name) => texts.get(name),
		resolveModuleNameLiterals: (literals, from) =>
			literals.map((literal) => ({ resolvedModule: resolve(literal.text, from) })),
	};
	const program = ts.createProgram({
		rootNames: [...texts.keys()],
		options: {
			noLib: true,
			noResolve: true,
			types: [],
			noEmit: true,
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
		host,
	});
	const sources = [...texts.keys()].flatMap((name) => program.getSourceFile(name) ?? []);
	const result = { checker: program.getTypeChecker(), sources };
	built.set(key, result);
	return result;
}

type Fn = ts.ArrowFunction | ts.FunctionExpression;

const isFn = (n: ts.Node): n is Fn => ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const isLit = (n: ts.Node | undefined) =>
	n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));
const unwrap = (e: ts.Expression): ts.Expression =>
	ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e;
const hasDefault = (n: ts.Node) =>
	ts.canHaveModifiers(n) &&
	(ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

/** 标识符处在属性名的位置（不是对某个变量的引用）。 */
function isPropertyName(id: ts.Identifier): boolean {
	const p = id.parent;
	if (ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) {
		return ts.isPropertyAccessExpression(p) ? p.name === id : p.right === id;
	}
	if (
		ts.isPropertyAssignment(p) ||
		ts.isMethodDeclaration(p) ||
		ts.isPropertyDeclaration(p) ||
		ts.isPropertySignature(p) ||
		ts.isMethodSignature(p) ||
		ts.isGetAccessorDeclaration(p) ||
		ts.isSetAccessorDeclaration(p) ||
		ts.isEnumMember(p)
	) {
		return p.name === id;
	}
	if (ts.isBindingElement(p) || ts.isImportSpecifier(p)) return p.propertyName === id;
	// `export { a as b }` 不带 from 时 a 是对本文件里那个绑定的引用，带 from 时才是另一个模块里的名字。
	if (ts.isExportSpecifier(p))
		return p.propertyName === id && p.parent.parent.moduleSpecifier !== undefined;
	return ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p);
}

/** 标识符是一个声明的名字。 */
function isDeclarationName(id: ts.Identifier): boolean {
	const p = id.parent;
	return (
		(ts.isVariableDeclaration(p) ||
			ts.isParameter(p) ||
			ts.isFunctionDeclaration(p) ||
			ts.isFunctionExpression(p) ||
			ts.isClassDeclaration(p) ||
			ts.isClassExpression(p) ||
			ts.isImportClause(p) ||
			ts.isImportSpecifier(p) ||
			ts.isNamespaceImport(p) ||
			ts.isImportEqualsDeclaration(p) ||
			ts.isBindingElement(p) ||
			ts.isTypeAliasDeclaration(p) ||
			ts.isInterfaceDeclaration(p) ||
			ts.isEnumDeclaration(p) ||
			ts.isModuleDeclaration(p) ||
			ts.isTypeParameterDeclaration(p)) &&
		p.name === id
	);
}

/** 文件里名字是 `name` 的全部声明。 */
function declarationsNamed(sf: ts.SourceFile, name: string): ts.Node[] {
	const out: ts.Node[] = [];
	const walk = (n: ts.Node) => {
		if (ts.isIdentifier(n) && n.text === name && isDeclarationName(n)) out.push(n.parent);
		n.forEachChild(walk);
	};
	walk(sf);
	return out;
}

/** 节点处在被写入的位置：赋值、`++`/`--`、`delete`、解构赋值的目标、`for-in/of` 的目标。 */
function isWrite(node: ts.Node): boolean {
	let n = node;
	for (;;) {
		const p: ts.Node = n.parent;
		if (
			ts.isParenthesizedExpression(p) ||
			ts.isNonNullExpression(p) ||
			ts.isAsExpression(p) ||
			ts.isSatisfiesExpression(p) ||
			ts.isTypeAssertionExpression(p) ||
			ts.isArrayLiteralExpression(p) ||
			ts.isSpreadElement(p) ||
			ts.isSpreadAssignment(p) ||
			(ts.isShorthandPropertyAssignment(p) && p.name === n) ||
			(ts.isPropertyAssignment(p) && p.initializer === n)
		) {
			n = ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) ? p.parent : p;
			continue;
		}
		if (ts.isObjectLiteralExpression(n) && ts.isParenthesizedExpression(p)) {
			n = p;
			continue;
		}
		if (ts.isBinaryExpression(p)) {
			const op = p.operatorToken.kind;
			return (
				p.left === n && op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment
			);
		}
		if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) {
			return (
				p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken
			);
		}
		if (ts.isForInStatement(p) || ts.isForOfStatement(p)) return p.initializer === n;
		return ts.isDeleteExpression(p);
	}
}

/** 函数自己的 return（不含嵌套函数里的）。 */
function returnsOf(fn: ts.FunctionDeclaration): ts.ReturnStatement[] {
	const out: ts.ReturnStatement[] = [];
	const walk = (n: ts.Node) => {
		if (ts.isFunctionLike(n)) return;
		if (ts.isReturnStatement(n)) out.push(n);
		n.forEachChild(walk);
	};
	fn.body?.forEachChild(walk);
	return out;
}

/** 从标识符往上的成员访问链上的名字（`process.stderr.write` 从 `process` 起是 stderr、write）。 */
function memberNames(id: ts.Identifier): string[] {
	const names: string[] = [];
	let n: ts.Node = id;
	for (;;) {
		const p: ts.Node = n.parent;
		if (ts.isPropertyAccessExpression(p) && p.expression === n) names.push(p.name.text);
		else if (ts.isElementAccessExpression(p) && p.expression === n) {
			names.push(ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : "");
		} else return names;
		n = p;
	}
}

function analyze(
	files: Readonly<Record<string, string>>,
	profile: "extension" | "host",
	options: GuardOptions,
): Violation[] {
	const { checker, sources } = build(files);
	const relaxed = new Set<Mutation>(
		options.mutate === undefined
			? []
			: typeof options.mutate === "string"
				? [options.mutate]
				: options.mutate,
	);
	const extension = profile === "extension";
	const byName = relaxed.has("factory-by-name");
	const out: Violation[] = [];
	const add = (rule: Rule, node: ts.Node, forms: readonly Form[] = []) => {
		if (relaxed.has(rule) || forms.some((f) => relaxed.has(f))) return;
		const sf = node.getSourceFile();
		const start = ts.isSourceFile(node) ? 0 : node.getStart(sf);
		out.push({
			file: sf.fileName.slice(ROOT.length),
			rule,
			line: sf.getLineAndCharacterOfPosition(start).line + 1,
			text: (ts.isSourceFile(node) ? "" : node.getText(sf)).replace(/\s+/g, " ").slice(0, 60),
		});
	};
	const symbolOf = (id: ts.Identifier): ts.Symbol | undefined =>
		ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
			? checker.getShorthandAssignmentValueSymbol(id.parent)
			: checker.getSymbolAtLocation(id);
	const declared = (id: ts.Identifier) => (symbolOf(id)?.declarations?.length ?? 0) > 0;
	const isImportLike = (sym: ts.Symbol | undefined): sym is ts.Symbol =>
		sym !== undefined && (sym.flags & ts.SymbolFlags.Alias) !== 0;
	/** 名字是命名空间（`import * as m`，或经再导出、再导入拿到的组内文件）。 */
	const isNamespaceBinding = (id: ts.Identifier): boolean => {
		const own = symbolOf(id);
		if (!isImportLike(own)) return false;
		if (own.declarations?.some((d) => ts.isNamespaceImport(d) || ts.isNamespaceExport(d)))
			return true;
		const d = resolve(own)?.declarations?.[0];
		return d !== undefined && ts.isSourceFile(d);
	};
	/** 导入、再导出（含 `export *`）的符号换成它最终指向的那个符号，由类型检查器解析。 */
	const resolve = (sym: ts.Symbol | undefined): ts.Symbol | undefined =>
		isImportLike(sym) ? checker.getAliasedSymbol(sym) : sym;
	/**
	 * 导入、再导出的绑定一层层往回找，返回来源处的名字：来源在组内时是那个声明的名字，来源在组外（或是没有声明的全局名）时
	 * 是最后一层写出的名字（`import { on as x } from "node:events"` 是 on，`export { process as p }` 是 process）。
	 */
	const sourceName = (start: ts.Symbol): string | undefined => {
		let sym: ts.Symbol | undefined = start;
		let name: string | undefined;
		for (let depth = 0; isImportLike(sym) && depth < 16; depth++) {
			const d: ts.Declaration | undefined = sym.declarations?.[0];
			if (d === undefined) break;
			if (ts.isImportSpecifier(d) || ts.isExportSpecifier(d))
				name = (d.propertyName ?? d.name).text;
			else if (ts.isImportClause(d)) name = "default";
			else if (ts.isNamespaceImport(d) || ts.isNamespaceExport(d)) name = "*";
			else if (ts.isExportAssignment(d) && ts.isIdentifier(d.expression)) name = d.expression.text;
			sym = checker.getImmediateAliasedSymbol(sym);
		}
		return sym !== undefined &&
			(sym.flags & ts.SymbolFlags.Alias) === 0 &&
			(sym.declarations?.length ?? 0) > 0
			? sym.name
			: name;
	};

	// S1 ①：入口只有一个，是默认导出的函数声明，第一个形参是单个标识符（它的符号就是 pi），函数体恰好一个带 catch 的 try。
	const checkBody = (fn: ts.FunctionLikeDeclaration, forms: readonly Form[]) => {
		const body = fn.body;
		const only =
			body && ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : undefined;
		if (!(only && ts.isTryStatement(only) && only.catchClause)) add("S1", fn, forms);
	};
	let pi: ts.Symbol | undefined;
	let piDeclaration: ts.Identifier | undefined;
	if (extension) {
		const entries: ts.FunctionDeclaration[] = [];
		for (const sf of sources) {
			for (const s of sf.statements) {
				const exported =
					ts.canHaveModifiers(s) &&
					(ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
				if (ts.isFunctionDeclaration(s) && exported && hasDefault(s)) entries.push(s);
				else if (
					ts.isExportAssignment(s) ||
					(exported && hasDefault(s)) ||
					(ts.isExportDeclaration(s) &&
						s.exportClause !== undefined &&
						ts.isNamedExports(s.exportClause) &&
						s.exportClause.elements.some((e) => e.name.text === "default"))
				) {
					add("S1", s);
				}
			}
		}
		const [entry, ...extra] = entries;
		for (const e of extra) add("S1", e);
		if (entry === undefined) {
			const first = sources[0];
			if (first) add("S1", first.statements[0] ?? first);
		} else {
			checkBody(entry, ["entry-body"]);
			const param = entry.parameters[0];
			if (param && ts.isIdentifier(param.name)) {
				piDeclaration = param.name;
				pi = checker.getSymbolAtLocation(param.name);
			} else add("S1", param ?? entry);
		}
	}
	const isPi = (n: ts.Node): n is ts.Identifier =>
		pi !== undefined &&
		ts.isIdentifier(n) &&
		n !== piDeclaration &&
		n.text === piDeclaration?.text &&
		symbolOf(n) === pi;
	/** pi 的一处引用属于哪一类写法；`site` 是事件注册 `pi.on(…)`，`null` 是清单里的方法的直接调用。 */
	const classifyPi = (id: ts.Identifier): Form | "site" | null => {
		const p = id.parent;
		if (ts.isElementAccessExpression(p) && p.expression === id) return "pi-subscript";
		if (!(ts.isPropertyAccessExpression(p) && p.expression === id) || p.questionDotToken) {
			return "pi-escape";
		}
		const call = p.parent;
		const direct = ts.isCallExpression(call) && call.expression === p && !call.questionDotToken;
		const name = p.name.text;
		if (name === "on") return direct ? "site" : "pi-escape";
		if (LISTENERS.has(name)) return "pi-listener";
		if (!PI_METHODS.has(name)) return "pi-method";
		return direct ? null : "pi-escape";
	};
	const isSite = (pa: ts.PropertyAccessExpression) =>
		isPi(pa.expression) && classifyPi(pa.expression) === "site";
	/** 被访问的对象从哪里来：pi、全局对象，标上对应的类别。 */
	const receiverForms = (expr: ts.Expression, binding: boolean): Form[] => {
		let root = expr;
		while (
			ts.isPropertyAccessExpression(root) ||
			ts.isElementAccessExpression(root) ||
			ts.isParenthesizedExpression(root) ||
			ts.isNonNullExpression(root)
		) {
			root = root.expression;
		}
		if (!ts.isIdentifier(root)) return [];
		const global = (extension ? EXTENSION_GLOBALS : HOST_GLOBALS).has(root.text);
		if (isPi(root)) {
			const form = binding ? "pi-escape" : classifyPi(root);
			return form === null || form === "site" ? [] : [form];
		}
		if (global) {
			return binding || declared(root) ? ["global-binding"] : ["global-member", "process-listener"];
		}
		return [];
	};
	const listenerForms = (name: string): Form[] => (name === "on" ? [] : ["listener-extra"]);

	// O1：名叫 log、唯一参数类型是 Code 的函数，函数体里那一次 write 的模板里只允许这个参数。
	const logParams = new Map<ts.Node, string>();
	for (const sf of sources) {
		const find = (n: ts.Node) => {
			if (ts.isFunctionDeclaration(n) && n.name?.text === "log" && n.parameters.length === 1) {
				const param = n.parameters[0];
				const t = param?.type;
				if (param && ts.isIdentifier(param.name) && t && ts.isTypeReferenceNode(t)) {
					if (t.typeName.getText(sf) === "Code") logParams.set(n, param.name.text);
				}
			}
			n.forEachChild(find);
		};
		find(sf);
	}
	const logParamAround = (n: ts.Node): string | undefined => {
		for (let p: ts.Node | undefined = n; p; p = p.parent) {
			const name = logParams.get(p);
			if (name !== undefined) return name;
		}
		return undefined;
	};
	const checkOutputArgs = (call: ts.CallExpression) => {
		for (const a of call.arguments) {
			const param = logParamAround(call);
			const allowed =
				param !== undefined &&
				ts.isTemplateExpression(a) &&
				a.templateSpans.length === 1 &&
				a.templateSpans[0] !== undefined &&
				ts.isIdentifier(a.templateSpans[0].expression) &&
				a.templateSpans[0].expression.text === param;
			if (!isLit(a) && !allowed) add("O1", a, ["output-argument"]);
		}
	};

	const sites: ts.CallExpression[] = [];

	const identifier = (id: ts.Identifier, catchNames: readonly string[]) => {
		const property = isPropertyName(id);
		// G2：catch 参数的任何读取（单独一句 `void e;` 除外），按名字判，同名的内层声明也算。
		if (catchNames.includes(id.text) && !property) {
			const p = id.parent;
			if (!(ts.isVoidExpression(p) && ts.isExpressionStatement(p.parent))) {
				const forms: Form[] = [];
				for (let a: ts.Node = p; !ts.isSourceFile(a); a = a.parent) {
					if (ts.isVoidExpression(a)) forms.push("catch-void");
				}
				if (ts.isVariableDeclaration(p) && p.initializer === id) forms.push("catch-initializer");
				if (ts.isCallExpression(p) && p.arguments.includes(id)) forms.push("catch-argument");
				if (ts.isTemplateSpan(p)) forms.push("catch-template");
				if (
					(ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
					p.expression === id
				) {
					forms.push("catch-property");
				}
				if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) forms.push("catch-spread");
				add("G2", id, forms);
			}
		}
		const globals = extension ? EXTENSION_GLOBALS : HOST_GLOBALS;
		// 导入、再导出的绑定和命名空间的成员按符号往回找到来源：来源是全局对象的算 E3，是监听方法的算 E5，和直接写出那个名字
		// 一样。`import { a as b }` 里的 a 是另一个模块里的名字，由 b 代表。
		const remote =
			(ts.isImportSpecifier(id.parent) || ts.isExportSpecifier(id.parent)) &&
			id.parent.propertyName === id;
		const own = remote ? undefined : symbolOf(id);
		const source = isImportLike(own) ? sourceName(own) : undefined;
		if (source !== undefined) {
			if (globals.has(source)) add("E3", id, ["global-binding", "import-source"]);
			if (extension && source === "console") add("E3", id, ["console-binding", "import-source"]);
			if (LISTENERS.has(source)) add("E5", id, [...listenerForms(source), "import-source"]);
		}
		if (!extension) {
			// E1（宿主文件）：ExtensionAPI（含改名导入、命名空间里的、再导出的）只以取清单里方法类型的形式出现
			// （`ExtensionAPI["registerTool"]`），导入本身不算。
			const qualified = ts.isQualifiedName(id.parent) && id.parent.right === id;
			if (
				((id.text === "ExtensionAPI" && (!property || qualified)) || source === "ExtensionAPI") &&
				!ts.isImportSpecifier(id.parent)
			) {
				const ref: ts.Node = qualified ? id.parent : id;
				const type = ref.parent;
				const q = type.parent;
				const method =
					ts.isTypeReferenceNode(type) &&
					type.typeName === ref &&
					q !== undefined &&
					ts.isIndexedAccessTypeNode(q) &&
					q.objectType === type &&
					ts.isLiteralTypeNode(q.indexType) &&
					ts.isStringLiteral(q.indexType.literal) &&
					PI_METHODS.has(q.indexType.literal.text);
				if (!method) add("E1", id, id.text === "ExtensionAPI" ? [] : ["import-source"]);
			}
		}
		if (property) return;
		// E6：命名空间的名字只作点号成员访问（或类型里的限定名）的对象，其他出现一律不许。
		if (
			extension &&
			!isDeclarationName(id) &&
			!ts.isNamespaceExport(id.parent) &&
			isNamespaceBinding(id)
		) {
			const p = id.parent;
			const dotted = ts.isPropertyAccessExpression(p) && p.expression === id && !p.questionDotToken;
			const typeName = ts.isQualifiedName(p) && p.left === id;
			if (!dotted && !typeName) add("E6", id, ["namespace-use"]);
		}
		// E4：动态代码。
		if (DYNAMIC.has(id.text)) add("E4", id, ["dynamic"]);
		// E3：全局对象只许 `process.stderr.write(…)` 与 `console.<方法>(…)`（宿主文件一种都不许，console 不查）。
		if (globals.has(id.text) || (extension && id.text === "console")) {
			const isConsole = id.text === "console";
			const bindingForm: Form = isConsole ? "console-binding" : "global-binding";
			if (isDeclarationName(id) || declared(id)) add("E3", id, [bindingForm]);
			else if (isConsole) {
				const p = id.parent;
				const direct =
					ts.isPropertyAccessExpression(p) &&
					p.expression === id &&
					!p.questionDotToken &&
					ts.isCallExpression(p.parent) &&
					p.parent.expression === p &&
					!p.parent.questionDotToken;
				if (!direct) add("E3", id, ["console-binding"]);
			} else {
				const names = memberNames(id);
				const p1 = id.parent;
				const p2 = p1.parent;
				const stderrWrite =
					extension &&
					id.text === "process" &&
					ts.isPropertyAccessExpression(p1) &&
					!p1.questionDotToken &&
					p1.name.text === "stderr" &&
					ts.isPropertyAccessExpression(p2) &&
					p2.expression === p1 &&
					!p2.questionDotToken &&
					p2.name.text === "write" &&
					ts.isCallExpression(p2.parent) &&
					p2.parent.expression === p2 &&
					!p2.parent.questionDotToken;
				if (!stderrWrite) {
					if (names.length === 0) add("E3", id, ["global-binding"]);
					else {
						const listeners = names.filter((name) => LISTENERS.has(name));
						const forms: Form[] = ["global-member"];
						if (listeners.length > 0) forms.push("process-listener");
						if (listeners.some((name) => name !== "on")) forms.push("listener-extra");
						add("E3", id, forms);
					}
				}
			}
		}
		if (!extension) return;
		// E1：pi 只能是 `pi.on("<字面量>", H)` 或 `pi.<清单里的方法>(…)`。
		if (isPi(id)) {
			const kind = classifyPi(id);
			if (kind === "site") sites.push(id.parent.parent as ts.CallExpression);
			else if (kind !== null) add("E1", id, [kind]);
		}
	};

	const visit = (n: ts.Node, catchNames: readonly string[]): void => {
		if (ts.isIdentifier(n)) {
			identifier(n, catchNames);
			return;
		}
		if (ts.isCatchClause(n)) {
			const names: string[] = [];
			const decl = n.variableDeclaration;
			if (decl && extension) {
				if (ts.isIdentifier(decl.name)) names.push(decl.name.text);
				else add("G1", decl.name, ["catch-pattern"]);
			}
			if (decl) visit(decl, catchNames);
			visit(n.block, [...catchNames, ...names]);
			return;
		}
		if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
			const callee = unwrap(n.expression);
			// E5：下标位置的调用。
			if (ts.isElementAccessExpression(callee)) {
				add("E5", callee, receiverForms(callee.expression, false));
			}
			if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
				add("E4", n, ["dynamic"]);
			}
			if (ts.isCallExpression(n) && extension) {
				const target = n.expression;
				if (ts.isPropertyAccessExpression(target)) {
					const pa = target;
					// G3：promise 的失败回调是零参数的内联函数。
					const check = (a: ts.Expression | undefined) => {
						if (a && !(isFn(a) && a.parameters.length === 0)) add("G3", a, ["promise-callback"]);
					};
					if (pa.name.text === "catch") n.arguments.forEach(check);
					if (pa.name.text === "then" && n.arguments.length >= 2) check(n.arguments[1]);
					// O1：输出调用的实参。
					const text = pa.getText(pa.getSourceFile());
					if (
						text === "process.stderr.write" ||
						(ts.isIdentifier(pa.expression) && pa.expression.text === "console")
					) {
						checkOutputArgs(n);
					}
				}
				if (ts.isIdentifier(target) && (target.text === "log" || target.text === "die")) {
					for (const a of n.arguments) if (!isLit(a)) add("O1", a, ["output-argument"]);
				}
			}
		}
		// E7：下标访问不许作写入的目标（赋值、复合赋值、`++`/`--`、`delete`、解构赋值）。
		if (extension && ts.isElementAccessExpression(n) && isWrite(n)) add("E7", n, ["element-write"]);
		// E5：监听方法的属性、下标访问和解构，不论对象是谁（事件注册 `pi.on(…)` 那一处除外）。
		if (
			ts.isPropertyAccessExpression(n) &&
			LISTENERS.has(n.name.text) &&
			!(extension && isSite(n))
		) {
			add("E5", n, [...listenerForms(n.name.text), ...receiverForms(n.expression, false)]);
		}
		if (
			ts.isElementAccessExpression(n) &&
			ts.isStringLiteralLike(n.argumentExpression) &&
			LISTENERS.has(n.argumentExpression.text)
		) {
			add("E5", n, [
				...listenerForms(n.argumentExpression.text),
				...receiverForms(n.expression, false),
			]);
		}
		if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
			const key = n.propertyName ?? n.name;
			if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && LISTENERS.has(key.text)) {
				let root: ts.Node = n.parent;
				while (
					ts.isBindingElement(root) ||
					ts.isObjectBindingPattern(root) ||
					ts.isArrayBindingPattern(root)
				) {
					root = root.parent;
				}
				const init =
					ts.isVariableDeclaration(root) || ts.isParameter(root) ? root.initializer : undefined;
				add("E5", n, [...listenerForms(key.text), ...(init ? receiverForms(init, true) : [])]);
			}
		}
		// T1：throw 只能是 `throw new Error("<字面量>")`。
		if (ts.isThrowStatement(n) && extension) {
			const e = n.expression;
			const ok =
				ts.isNewExpression(e) &&
				ts.isIdentifier(e.expression) &&
				e.expression.text === "Error" &&
				e.arguments?.length === 1 &&
				isLit(e.arguments[0]);
			if (!ok) add("T1", n, ["throw-form"]);
		}
		// E4：导入的模块只能是相对路径和清单里的几个（宿主文件不查导入）。
		if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && extension) {
			const spec = n.moduleSpecifier;
			if (spec && ts.isStringLiteral(spec)) {
				const ok =
					spec.text.startsWith("./") || spec.text.startsWith("../") || MODULES.has(spec.text);
				if (!ok) add("E4", spec, ["imports"]);
			}
		}
		// E3（宿主文件）：从 process 模块导入或再导出，不论哪种导入写法（扩展目录里由 E4 的模块清单拦下）。
		if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && !extension) {
			const spec = n.moduleSpecifier;
			if (
				spec &&
				ts.isStringLiteral(spec) &&
				(spec.text === "process" || spec.text === "node:process")
			) {
				add("E3", spec, ["global-binding"]);
			}
		}
		if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
			add("E4", n, ["dynamic"]);
		}
		n.forEachChild((c) => visit(c, catchNames));
	};
	for (const sf of sources) visit(sf, []);
	if (!extension) return finish(out);

	// S1 ②③：`pi.on("<字面量>", H)` 的 H 是带一个 try 的内联函数，或对目录内顶层函数声明（工厂）的直接调用。
	const isTopFunction = (d: ts.Declaration): d is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(d) &&
		ts.isSourceFile(d.parent) &&
		d.getSourceFile().fileName.startsWith(ROOT);
	const factoryByName = (callee: ts.Identifier): ts.FunctionDeclaration[] | undefined => {
		const sf = callee.getSourceFile();
		const named = (file: ts.SourceFile, name: string) =>
			file.statements.find(
				(s): s is ts.FunctionDeclaration =>
					ts.isFunctionDeclaration(s) && s.name?.text === name && !!s.body,
			);
		const local = named(sf, callee.text);
		if (local) return [local];
		for (const s of sf.statements) {
			if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
			const bindings = s.importClause?.namedBindings;
			const spec =
				bindings && ts.isNamedImports(bindings)
					? bindings.elements.find((e) => e.name.text === callee.text)
					: undefined;
			if (spec === undefined) continue;
			const target = checker.getSymbolAtLocation(s.moduleSpecifier)?.declarations?.[0];
			const fn =
				target && ts.isSourceFile(target)
					? named(target, (spec.propertyName ?? spec.name).text)
					: undefined;
			return fn ? [fn] : undefined;
		}
		return undefined;
	};
	// E2：工厂的符号只有一个声明、没有写入，同一个文件里没有同名的其他声明。`local` 为假时调用写成 `m.make()`（m 是命名空间
	// 导入），这时调用处文件里同名的顶层函数不是这个工厂。
	const checkBinding = (callee: ts.Identifier, local: boolean) => {
		const own = checker.getSymbolAtLocation(callee);
		const sym = resolve(own);
		const decls = sym?.declarations ?? [];
		const valid = decls.length > 0 && decls.every(isTopFunction);
		const sf = callee.getSourceFile();
		const tops = local
			? sf.statements.filter((s) => ts.isFunctionDeclaration(s) && s.name?.text === callee.text)
			: [];
		const forms: Form[] = ["factory-duplicate", "factory-by-name"];
		if (valid || tops.length > 0) {
			const allowed = new Set<ts.Node>([...tops, ...(valid ? decls : [])]);
			if (valid) for (const d of own?.declarations ?? []) allowed.add(d);
			for (const d of declarationsNamed(sf, callee.text)) if (!allowed.has(d)) add("E2", d, forms);
		}
		const first = decls[0];
		if (!valid || sym === undefined || first === undefined || !ts.isFunctionDeclaration(first))
			return;
		if (decls.length !== 1) add("E2", callee, forms);
		const home = first.getSourceFile();
		if (home !== sf && first.name) {
			for (const d of declarationsNamed(home, first.name.text))
				if (!decls.some((x) => x === d)) add("E2", d, forms);
		}
		// 写入：直接写这个名字，或经命名空间写它（`m.make = …`）。
		for (const file of sources) {
			const walk = (n: ts.Node) => {
				if (ts.isIdentifier(n)) {
					const member = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
					const target = member || !isPropertyName(n) ? resolve(symbolOf(n)) : undefined;
					if (target === sym && isWrite(member ? n.parent : n)) {
						add("E2", n, ["factory-write", "factory-by-name"]);
					}
				}
				n.forEachChild(walk);
			};
			walk(file);
		}
	};
	/** 名字解析到组内的一个文件：命名空间导入（`import * as m`）或 `export * as m` 再导入的。 */
	const isNamespace = (id: ts.Identifier) => {
		const d = resolve(checker.getSymbolAtLocation(id))?.declarations?.[0];
		return d !== undefined && ts.isSourceFile(d);
	};
	const checkRegistered = (h: ts.Expression) => {
		const e = unwrap(h);
		if (isFn(e)) return checkBody(e, ["entry-body"]);
		const target = ts.isCallExpression(e) ? e.expression : undefined;
		const local = target !== undefined && ts.isIdentifier(target);
		const callee =
			target === undefined
				? undefined
				: ts.isIdentifier(target)
					? target
					: ts.isPropertyAccessExpression(target) &&
							!target.questionDotToken &&
							ts.isIdentifier(target.expression) &&
							ts.isIdentifier(target.name) &&
							isNamespace(target.expression)
						? target.name
						: undefined;
		if (callee === undefined) return add("S1", h, ["register-form"]);
		let fns: ts.FunctionDeclaration[] | undefined;
		if (byName) fns = local ? factoryByName(callee) : undefined;
		else {
			checkBinding(callee, local);
			const decls = resolve(checker.getSymbolAtLocation(callee))?.declarations ?? [];
			fns =
				decls.length > 0 && decls.every(isTopFunction)
					? (decls as ts.FunctionDeclaration[])
					: undefined;
		}
		if (fns === undefined) return add("S1", h, ["register-form"]);
		const bodies = fns.filter((f) => f.body !== undefined);
		if (bodies.every((f) => returnsOf(f).length === 0)) {
			return add("S1", h, ["factory-return", "register-form"]);
		}
		for (const fn of bodies) {
			returnsOf(fn).forEach((r, i) => {
				const later: Form[] = i > 0 ? ["factory-later-return"] : [];
				const v = r.expression ? unwrap(r.expression) : undefined;
				if (v && isFn(v)) checkBody(v, ["entry-body", "factory-body", "register-form", ...later]);
				else add("S1", r, ["factory-return", "register-form", ...later]);
			});
		}
	};
	for (const call of sites) {
		const [event, handler] = call.arguments;
		if (call.arguments.length !== 2) add("E1", call, ["pi-escape"]);
		if (!isLit(event)) add("E1", event ?? call, ["event-name"]);
		if (handler) checkRegistered(handler);
	}

	// O1：Code 是纯字符串字面量联合。
	for (const sf of sources) {
		for (const s of sf.statements) {
			if (!ts.isTypeAliasDeclaration(s) || s.name.text !== "Code") continue;
			const members = ts.isUnionTypeNode(s.type) ? s.type.types : [s.type];
			if (!members.every((m) => ts.isLiteralTypeNode(m) && ts.isStringLiteral(m.literal)))
				add("O1", s);
		}
	}
	return finish(out);
}

/** 去重，按文件、行、规则排序。 */
function finish(out: Violation[]): Violation[] {
	const seen = new Set<string>();
	return out
		.filter((v) => {
			const key = `${v.file}\0${v.line}\0${v.rule}\0${v.text}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((a, b) =>
			a.file !== b.file
				? a.file < b.file
					? -1
					: 1
				: a.line !== b.line
					? a.line - b.line
					: a.rule < b.rule
						? -1
						: a.rule > b.rule
							? 1
							: 0,
		);
}
