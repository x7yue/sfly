// 对 reference-scan.ts 做结构检查：用 TypeScript 类型检查器按符号解析，只检查这一个文件。
// 规则：X1 固定的顶层声明与签名；H1 遮蔽、arguments、重复声明；
// R1 基本操作、入口、包装函数只能作为直接调用的被调用者，且标识符解析到顶层那一个声明，调用者受限；
// A1 第一个实参必须是调用者自己的 text 形参；K1 token 实参必须是字符串字面量；
// W1/W2 输入文字（text 形参的符号）只能按表使用；W3 其他函数的形参只能是 number/boolean/Work；
// W5 cut 的结果只能是对象字面量的属性值，且该对象直接是 push 的实参或 return 的表达式；
// B1–B5 全文件禁用清单。
import ts from "typescript";

export interface Violation {
	rule: string;
	line: number;
	msg: string;
}

type Kind = "basic" | "entry" | "wrap";

interface Spec {
	kind: Kind;
	/** text 之后的形参类型。 */
	params: string[];
	ret: string;
	/** 允许对 text 使用的方法（只对基本操作有意义）。 */
	methods: string[];
	/** 允许调用的函数。 */
	calls: string[];
	/** 第二个实参必须是字符串字面量。 */
	token: boolean;
}

const S = "string";
const N = "number";
const B = "boolean";
const W = "Work";

const ALL_BASIC = [
	"spaceAt",
	"skipSpace",
	"backSpace",
	"nextTerminator",
	"indexFrom",
	"hasAt",
	"cut",
];

const SPECS: ReadonlyMap<string, Spec> = new Map<string, Spec>([
	[
		"spaceAt",
		{
			kind: "basic",
			params: [N],
			ret: B,
			methods: ["charCodeAt", "charAt"],
			calls: [],
			token: false,
		},
	],
	[
		"skipSpace",
		{ kind: "basic", params: [N, N, W], ret: N, methods: [], calls: ["spaceAt"], token: false },
	],
	[
		"backSpace",
		{ kind: "basic", params: [N, W], ret: N, methods: [], calls: ["spaceAt"], token: false },
	],
	[
		"nextTerminator",
		{ kind: "basic", params: [N, N, W], ret: N, methods: ["charCodeAt"], calls: [], token: false },
	],
	[
		"indexFrom",
		{
			kind: "basic",
			params: [S, N, W, B],
			ret: N,
			methods: ["indexOf", "length"],
			calls: [],
			token: true,
		},
	],
	[
		"hasAt",
		{ kind: "basic", params: [S, N, W], ret: B, methods: ["startsWith"], calls: [], token: true },
	],
	[
		"cut",
		{ kind: "basic", params: [N, N, W], ret: S, methods: ["slice"], calls: [], token: false },
	],
	[
		"scanWithWork",
		{
			kind: "entry",
			params: [],
			ret: "{ matches: ReferenceMatch[]; work: Work }",
			methods: [],
			calls: ALL_BASIC,
			token: false,
		},
	],
	[
		"wholeWithWork",
		{
			kind: "entry",
			params: [],
			ret: "{ value: string | undefined; work: Work }",
			methods: [],
			calls: ALL_BASIC,
			token: false,
		},
	],
	[
		"findReferences",
		{
			kind: "wrap",
			params: [],
			ret: "ReferenceMatch[]",
			methods: [],
			calls: ["scanWithWork"],
			token: false,
		},
	],
	[
		"wholeReferenceText",
		{
			kind: "wrap",
			params: [],
			ret: "string | undefined",
			methods: [],
			calls: ["wholeWithWork"],
			token: false,
		},
	],
]);

const ARRAY_TRAVERSAL = new Set([
	"forEach",
	"map",
	"reduce",
	"reduceRight",
	"some",
	"every",
	"flatMap",
	"flat",
	"filter",
	"find",
	"findIndex",
	"findLast",
	"findLastIndex",
]);
const STRING_SCAN = new Set(["split", "match", "matchAll", "search", "replace", "replaceAll"]);
const OTHER_PARAM_TYPES = new Set([N, B, W]);

export const RULES: readonly string[] = [
	"X1",
	"H1",
	"R1",
	"A1",
	"K1",
	"W1",
	"W2",
	"W3",
	"W5",
	"B1",
	"B2",
	"B3",
	"B4",
	"B5",
];

const norm = (t: string): string => t.replace(/\s+/g, " ").trim();

type FnNode =
	| ts.FunctionDeclaration
	| ts.ArrowFunction
	| ts.FunctionExpression
	| ts.MethodDeclaration
	| ts.ConstructorDeclaration
	| ts.GetAccessorDeclaration
	| ts.SetAccessorDeclaration;

const isFn = (n: ts.Node): n is FnNode =>
	ts.isFunctionDeclaration(n) ||
	ts.isArrowFunction(n) ||
	ts.isFunctionExpression(n) ||
	ts.isMethodDeclaration(n) ||
	ts.isConstructorDeclaration(n) ||
	ts.isGetAccessor(n) ||
	ts.isSetAccessor(n);

/** 一个节点声明的名字（标识符节点）。 */
function declNames(n: ts.Node): ts.Identifier[] {
	const out: ts.Identifier[] = [];
	const bind = (b: ts.BindingName): void => {
		if (ts.isIdentifier(b)) out.push(b);
		else
			for (const e of b.elements) {
				if (ts.isBindingElement(e)) bind(e.name);
			}
	};
	if (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) {
		bind(n.name);
	} else if (
		(ts.isFunctionDeclaration(n) ||
			ts.isFunctionExpression(n) ||
			ts.isClassDeclaration(n) ||
			ts.isClassExpression(n)) &&
		n.name
	) {
		out.push(n.name);
	} else if (ts.isImportSpecifier(n) || ts.isNamespaceImport(n) || ts.isImportClause(n)) {
		if (n.name) out.push(n.name);
	} else if (
		ts.isTypeAliasDeclaration(n) ||
		ts.isInterfaceDeclaration(n) ||
		ts.isEnumDeclaration(n) ||
		ts.isModuleDeclaration(n)
	) {
		if (ts.isIdentifier(n.name)) out.push(n.name);
	}
	return out;
}

/**
 * 检查一个文件的文本，返回违规列表。disabled 里的规则编号不报告。
 * 文件只在内存里建一个不带标准库、不解析导入的单文件程序。
 */
export function checkFile(
	fileName: string,
	text: string,
	disabled: ReadonlySet<string> = new Set(),
): Violation[] {
	const sf0 = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const host = ts.createCompilerHost({});
	host.getSourceFile = (f) => (f === fileName ? sf0 : undefined);
	host.fileExists = (f) => f === fileName;
	host.readFile = (f) => (f === fileName ? text : undefined);
	const program = ts.createProgram(
		[fileName],
		{ noLib: true, noResolve: true, target: ts.ScriptTarget.ESNext, types: [] },
		host,
	);
	const sf = program.getSourceFile(fileName);
	if (!sf) throw new Error(`没有取到文件 ${fileName}`);
	const checker = program.getTypeChecker();
	const out: Violation[] = [];
	const add = (rule: string, n: ts.Node, msg: string): void => {
		if (!disabled.has(rule))
			out.push({ rule, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, msg });
	};
	const typeOf = (p: ts.ParameterDeclaration | undefined): string | undefined =>
		p?.type ? norm(p.type.getText()) : undefined;
	const sym = (id: ts.Identifier): ts.Symbol | undefined => {
		const parent = id.parent;
		return ts.isShorthandPropertyAssignment(parent) && parent.name === id
			? checker.getShorthandAssignmentValueSymbol(parent)
			: checker.getSymbolAtLocation(id);
	};

	const top = new Map<string, ts.FunctionDeclaration>();
	for (const s of sf.statements) {
		if (ts.isFunctionDeclaration(s) && s.name && s.body) top.set(s.name.text, s);
	}
	const enclosingTop = (n: ts.Node): { decl: ts.FunctionDeclaration; name: string } | undefined => {
		for (let p: ts.Node | undefined = n; p; p = p.parent) {
			if (
				p.parent === sf &&
				ts.isFunctionDeclaration(p) &&
				p.name &&
				SPECS.has(p.name.text) &&
				top.get(p.name.text) === p
			)
				return { decl: p, name: p.name.text };
		}
		return undefined;
	};

	// X1：顶层声明与签名
	for (const [name, spec] of SPECS) {
		const d = top.get(name);
		if (!d) {
			add("X1", sf, `缺少顶层函数声明 ${name}`);
			continue;
		}
		const ps = d.parameters;
		const first = ps[0];
		if (!first || !ts.isIdentifier(first.name) || first.name.text !== "text" || typeOf(first) !== S)
			add("X1", d, `${name} 的第一个形参必须是 text: string`);
		else if (
			ps.length !== 1 + spec.params.length ||
			spec.params.some((t, i) => typeOf(ps[i + 1]) !== t)
		)
			add("X1", d, `${name} 的其余形参类型不对`);
		if (!d.type || norm(d.type.getText()) !== spec.ret) add("X1", d, `${name} 的返回类型不对`);
	}

	// H1：遮蔽、arguments、重复声明
	const h1 = (n: ts.Node): void => {
		if (ts.isIdentifier(n) && n.text === "arguments") add("H1", n, "不允许使用 arguments");
		for (const id of declNames(n)) {
			const isTopDecl = ts.isFunctionDeclaration(n) && n.parent === sf && top.get(id.text) === n;
			const isTypeName = id.text === "Work" || id.text === "ReferenceMatch";
			if (SPECS.has(id.text) || isTypeName) {
				const isTopType = isTypeName && ts.isInterfaceDeclaration(n) && n.parent === sf;
				if (!isTopDecl && !isTopType) add("H1", id, `同名声明 ${id.text}`);
			}
			if (id.text === "text") {
				const parent: ts.Node = n.parent;
				const okParam =
					ts.isParameter(n) &&
					ts.isFunctionDeclaration(parent) &&
					parent.parameters[0] === n &&
					parent.parent === sf &&
					parent.name !== undefined &&
					SPECS.has(parent.name.text);
				if (!okParam) add("H1", id, "不允许再声明另一个 text");
			}
		}
		ts.forEachChild(n, h1);
	};
	h1(sf);
	for (const s of sf.statements) {
		if (
			ts.isFunctionDeclaration(s) &&
			s.name &&
			SPECS.has(s.name.text) &&
			top.get(s.name.text) !== s
		)
			add("H1", s, `重复的顶层声明 ${s.name.text}`);
	}

	// 逐节点检查
	const visit = (n: ts.Node): void => {
		// B 规则
		if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) add("B4", n, "不允许正则字面量");
		if (ts.isIdentifier(n) && ["RegExp", "eval", "Function"].includes(n.text))
			add("B4", n, `不允许使用 ${n.text}`);
		if (ts.isForOfStatement(n) || ts.isForInStatement(n)) add("B5", n, "不允许 for-of/for-in");
		if (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) add("B5", n, "不允许展开");
		if (ts.isIdentifier(n) && n.text === "Symbol") add("B5", n, "不允许使用 Symbol");
		if (ts.isPropertyAccessExpression(n)) {
			const name = n.name.text;
			if (ts.isIdentifier(n.expression) && n.expression.text === "Array" && name === "from")
				add("B5", n, "不允许 Array.from");
			if (ARRAY_TRAVERSAL.has(name)) add("B1", n, `不允许 .${name}`);
			if (STRING_SCAN.has(name)) add("B2", n, `不允许 .${name}`);
			if (name === "exec" || name === "test") add("B3", n, `不允许 .${name}`);
		}
		if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
			const k = n.argumentExpression.text;
			if (ARRAY_TRAVERSAL.has(k)) add("B1", n, `不允许 ["${k}"]`);
			if (STRING_SCAN.has(k)) add("B2", n, `不允许 ["${k}"]`);
			if (k === "exec" || k === "test") add("B3", n, `不允许 ["${k}"]`);
		}
		// W3：其他函数的形参
		if (
			isFn(n) &&
			!(
				ts.isFunctionDeclaration(n) &&
				n.parent === sf &&
				n.name &&
				SPECS.has(n.name.text) &&
				top.get(n.name.text) === n
			)
		) {
			for (const p of n.parameters) {
				const t = typeOf(p);
				if (t === undefined || !OTHER_PARAM_TYPES.has(t))
					add("W3", p, `其他函数的形参类型不允许是 ${t ?? "（无）"}`);
			}
		}
		// R1 / A1 / K1 / W5：对固定函数名的引用
		if (
			ts.isIdentifier(n) &&
			SPECS.has(n.text) &&
			!declNames(n.parent).includes(n) &&
			!(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
			!(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
		) {
			const p = n.parent;
			const call = ts.isCallExpression(p) && p.expression === n ? p : undefined;
			const caller = enclosingTop(n);
			const s = sym(n);
			if (!call) add("R1", n, `${n.text} 不是直接调用的被调用者`);
			else if (!s || s.valueDeclaration !== top.get(n.text))
				add("R1", n, `${n.text} 解析不到顶层声明`);
			else if (!caller) add("R1", n, `${n.text} 在固定函数之外被调用`);
			else {
				const callerSpec = SPECS.get(caller.name);
				const allowed = callerSpec?.calls ?? [];
				if (!allowed.includes(n.text)) add("R1", n, `${caller.name} 不允许调用 ${n.text}`);
				// 嵌套函数里的调用也算在这个顶层函数内，第一个实参仍要求是它自己的 text
				const first = call.arguments[0];
				const firstParam = caller.decl.parameters[0];
				const holder = firstParam ? checker.getSymbolAtLocation(firstParam.name) : undefined;
				if (
					!first ||
					!ts.isIdentifier(first) ||
					holder === undefined ||
					checker.getSymbolAtLocation(first) !== holder
				)
					add("A1", first ?? call, `${n.text} 的第一个实参必须是 ${caller.name} 的 text 形参`);
				const second = call.arguments[1];
				if (SPECS.get(n.text)?.token && !(second && ts.isStringLiteralLike(second)))
					add("K1", second ?? call, `${n.text} 的 token 实参必须是字符串字面量`);
				if (n.text === "cut") {
					const pa = call.parent;
					const ob = pa.parent;
					const gp = ob.parent;
					const okParent =
						ts.isPropertyAssignment(pa) &&
						pa.initializer === call &&
						ts.isObjectLiteralExpression(ob) &&
						((ts.isCallExpression(gp) &&
							ts.isPropertyAccessExpression(gp.expression) &&
							gp.expression.name.text === "push" &&
							gp.arguments.includes(ob)) ||
							(ts.isReturnStatement(gp) && gp.expression === ob));
					if (!okParent)
						add(
							"W5",
							call,
							"cut 的结果只能作对象字面量的属性值，且该对象直接是 push 的实参或 return 的表达式",
						);
				}
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);

	// W1 / W2：输入文字（固定函数的第一个形参的符号）
	for (const [name, fn] of top) {
		const spec = SPECS.get(name);
		const body = fn.body;
		const firstParam = fn.parameters[0];
		if (!spec || !body || !firstParam || !ts.isIdentifier(firstParam.name)) continue;
		const firstName = firstParam.name;
		const holder = checker.getSymbolAtLocation(firstName);
		const walk = (n: ts.Node): void => {
			if (ts.isIdentifier(n) && n !== firstName && n.text === firstName.text && sym(n) === holder) {
				const p = n.parent;
				const method =
					ts.isPropertyAccessExpression(p) && p.expression === n ? p.name.text : undefined;
				const calleeName =
					ts.isCallExpression(p) &&
					p.arguments[0] === n &&
					ts.isIdentifier(p.expression) &&
					SPECS.has(p.expression.text)
						? p.expression.text
						: undefined;
				const suffix = method ? `.${method}` : "";
				if (spec.kind === "basic") {
					const okMethod =
						method !== undefined &&
						spec.methods.includes(method) &&
						(method === "length" || (ts.isCallExpression(p.parent) && p.parent.expression === p));
					if (calleeName === undefined && !okMethod)
						add("W2", n, `${name} 里 ${n.text}${suffix} 不在允许的用法内`);
					if (calleeName !== undefined && !spec.calls.includes(calleeName))
						add("W2", n, `${name} 不应再把输入交给 ${calleeName}`);
				} else if (calleeName === undefined && method !== "length")
					add("W1", n, `${name} 里 ${n.text}${suffix} 不是 .length 也不是调用的第一个实参`);
				else if (spec.kind === "wrap" && method === "length")
					add("W1", n, `${name} 里不允许使用 .length`);
			}
			ts.forEachChild(n, walk);
		};
		walk(body);
	}
	// 包装函数：函数体恰好是一条 return 入口(text).属性
	for (const [name, spec] of SPECS) {
		if (spec.kind !== "wrap") continue;
		const d = top.get(name);
		if (!d?.body) continue;
		const st = d.body.statements;
		const only = st.length === 1 ? st[0] : undefined;
		const ret = only && ts.isReturnStatement(only) ? only.expression : undefined;
		const call = ret && ts.isPropertyAccessExpression(ret) ? ret.expression : undefined;
		const ok =
			call !== undefined &&
			ts.isCallExpression(call) &&
			ts.isIdentifier(call.expression) &&
			call.expression.text === spec.calls[0] &&
			call.arguments.length === 1;
		if (!ok) add("X1", d, `${name} 的函数体必须恰好是 return ${spec.calls[0]}(text).<属性>`);
	}
	return out;
}
