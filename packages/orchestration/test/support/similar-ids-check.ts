// 对 similar-ids.ts 的结构检查：规则编号见各检查处。
import ts from "typescript";

export interface Violation {
	rule: string;
	line: number;
	msg: string;
}

/** 本文件的名字，改名提示里用。 */
const CHECK_FILE = "similar-ids-check.ts";

/** 规则编号。 */
export const RULES = ["X1", "B1", "W1", "W2", "W3", "R1", "R2", "C1", "C2", "C3", "H1"] as const;

const TOP_FUNCS = [
	"newMeter",
	"spend",
	"isSeparator",
	"lowerCodes",
	"boundedDistance",
	"containsCodes",
	"newTop",
	"offer",
	"similarWithWork",
	"similarNodeIds",
];
const CONSTS = [
	"MAX_DISTANCE",
	"TOP",
	"CANDIDATE_COST",
	"WORK_LIMIT",
	"LOWER",
	"LOOSE",
	"CELLS",
	"KMP",
	"RANK",
	"CAND",
	"PREP",
	"LIST",
	"OUT",
	"MAX_CANDIDATES",
];
const IFACES = ["Meter", "Codes", "Top", "Source"];
/** 各函数里规则按名字认的形参和局部变量。 */
const INSIDE: Readonly<Record<string, readonly string[]>> = {
	lowerCodes: ["text", "m", "lowered", "i"],
	boundedDistance: ["m"],
	containsCodes: ["m"],
	newTop: ["id"],
	offer: ["top", "id", "m", "pos"],
	similarWithWork: ["id", "source", "m", "count", "candidate", "top", "out", "i"],
	similarNodeIds: ["id", "source"],
};
const BANNED_GLOBALS = new Set([
	"RegExp",
	"eval",
	"Function",
	"arguments",
	"Array",
	"Object",
	"JSON",
	"Symbol",
	"Intl",
	"String",
	"Reflect",
	"Map",
	"Set",
	"WeakMap",
	"Date",
	"Proxy",
	"Promise",
	"globalThis",
	"process",
	"Number",
	"parseInt",
	"BigInt",
	"Boolean",
]);
const TYPED_ARRAY_FUNCS = ["lowerCodes", "boundedDistance", "containsCodes", "newTop", "offer"];

const libCache = new Map<string, ts.SourceFile | undefined>();
function makeProgram(name: string, text: string): ts.Program {
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ESNext,
		noResolve: true,
		strict: true,
		noUncheckedIndexedAccess: true,
		types: [],
		noEmit: true,
		skipLibCheck: true,
	};
	const host = ts.createCompilerHost(options, true);
	const base = host.getSourceFile.bind(host);
	host.getSourceFile = (n, lang, onError, shouldCreate) => {
		if (n === name) return ts.createSourceFile(n, text, lang, true);
		if (!libCache.has(n)) libCache.set(n, base(n, lang, onError, shouldCreate));
		return libCache.get(n);
	};
	const exists = host.fileExists.bind(host);
	host.fileExists = (n) => n === name || exists(n);
	const read = host.readFile.bind(host);
	host.readFile = (n) => (n === name ? text : read(n));
	return ts.createProgram([name], options, host);
}

const norm = (s: string) =>
	s
		.replace(/\s+/g, "")
		.replace(/\(([^()]*?)asstring\)/g, "$1")
		.replace(/asstring/g, "");
const stripAs = (e: ts.Node): ts.Node => {
	let x = e;
	while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x)) {
		x = x.expression;
	}
	return x;
};
const compact = (s: string | undefined) => (s ?? "").replace(/\s+/g, "");

interface SpendCall {
	fn: string;
	pos: number;
	kind: string | undefined;
	size: string | undefined;
}
interface CtorCall {
	fn: string;
	pos: number;
	size: string;
	node: ts.Node;
}

/** 检查 similar-ids.ts 的全文，返回所有违反（带规则编号）。 */
export function checkSimilarIds(text: string): Violation[] {
	const fileName = "/g/similar-ids.ts";
	const program = makeProgram(fileName, text);
	const sf = program.getSourceFile(fileName) as ts.SourceFile;
	const checker = program.getTypeChecker();
	const found: Violation[] = [];
	const push = (n: ts.Node, rule: string, msg: string) => {
		found.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, rule, msg });
	};
	const T = (n: ts.Node) => n.getText(sf);
	const isGlobalId = (id: ts.Identifier) => {
		const d = checker.getSymbolAtLocation(id)?.declarations ?? [];
		return d.length === 0 || d.every((x) => program.isSourceFileDefaultLibrary(x.getSourceFile()));
	};
	const typeName = (n: ts.Node) => checker.getTypeAtLocation(n).symbol?.name ?? "";
	const isStr = (n: ts.Node) => {
		const t = checker.getTypeAtLocation(n);
		return (
			(t.flags & ts.TypeFlags.StringLike) !== 0 ||
			checker.typeToString(t) === "String" ||
			(t.isUnion() && t.types.every((x) => (x.flags & ts.TypeFlags.StringLike) !== 0))
		);
	};
	const isTyped = (n: ts.Node) => {
		const s = typeName(n);
		return s === "Uint16Array" || s === "Int32Array";
	};
	const inTypePos = (n: ts.Node) => {
		for (let a: ts.Node | undefined = n.parent; a; a = a.parent) {
			if (ts.isTypeNode(a) && !ts.isExpressionWithTypeArguments(a)) return true;
			if (ts.isStatement(a) || ts.isBlock(a)) return false;
			if (ts.isInterfaceDeclaration(a)) return true;
		}
		return false;
	};
	const isDeclName = (n: ts.Node) => {
		const p = n.parent;
		if (!p) return false;
		if (
			(ts.isVariableDeclaration(p) ||
				ts.isParameter(p) ||
				ts.isFunctionDeclaration(p) ||
				ts.isPropertySignature(p) ||
				ts.isPropertyAssignment(p) ||
				ts.isInterfaceDeclaration(p) ||
				ts.isBindingElement(p)) &&
			p.name === n
		) {
			return true;
		}
		return ts.isPropertyAccessExpression(p) && p.name === n;
	};
	const fnOf = (n: ts.Node) => {
		for (let a: ts.Node | undefined = n; a; a = a.parent) {
			if (ts.isFunctionDeclaration(a) && a.name) return a.name.text;
		}
		return "";
	};

	// ---- 名字表：缺名字时先报「是不是改了名」，其余规则不再往下查 ----
	const missingName = (name: string) =>
		`检查找不到预期的名字 ${name}：若是改了名，请同步改 ${CHECK_FILE} 里的名字表`;
	const topNames = new Map<string, "function" | "const" | "interface">();
	const functions = new Map<string, ts.FunctionDeclaration>();
	for (const st of sf.statements) {
		if (ts.isFunctionDeclaration(st) && st.name) {
			topNames.set(st.name.text, "function");
			functions.set(st.name.text, st);
		} else if (ts.isInterfaceDeclaration(st)) {
			topNames.set(st.name.text, "interface");
		} else if (ts.isVariableStatement(st)) {
			for (const d of st.declarationList.declarations) {
				if (ts.isIdentifier(d.name)) topNames.set(d.name.text, "const");
			}
		}
	}
	const wantTop: [readonly string[], "function" | "const" | "interface"][] = [
		[TOP_FUNCS, "function"],
		[CONSTS, "const"],
		[IFACES, "interface"],
	];
	for (const [names, kind] of wantTop) {
		for (const name of names) {
			if (topNames.get(name) !== kind) push(sf, "NAMES", missingName(name));
		}
	}
	for (const [fnName, names] of Object.entries(INSIDE)) {
		const f = functions.get(fnName);
		if (!f) continue;
		const declared = new Set<string>();
		const collect = (n: ts.Node) => {
			if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isIdentifier(n.name)) {
				declared.add(n.name.text);
			}
			ts.forEachChild(n, collect);
		};
		collect(f);
		for (const name of names) {
			if (!declared.has(name)) push(f, "NAMES", missingName(`${fnName} 里的 ${name}`));
		}
	}
	if (found.length > 0) return found;

	// ---- X1 顶层清单 ----
	const funcs = new Map<string, ts.FunctionDeclaration>();
	for (const st of sf.statements) {
		if (ts.isVariableStatement(st)) {
			const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
			for (const d of st.declarationList.declarations) {
				const init = d.initializer;
				const okInit =
					init !== undefined &&
					(ts.isNumericLiteral(init) ||
						(ts.isPrefixUnaryExpression(init) && ts.isNumericLiteral(init.operand)));
				if (!isConst || !ts.isIdentifier(d.name) || !CONSTS.includes(d.name.text) || !okInit) {
					push(st, "X1", `顶层常量不在清单里或不是数字字面量：${T(d).slice(0, 40)}`);
				}
			}
		} else if (ts.isInterfaceDeclaration(st)) {
			if (!IFACES.includes(st.name.text)) push(st, "X1", `接口 ${st.name.text}`);
		} else if (ts.isFunctionDeclaration(st) && st.name) {
			const isAsync = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
			if (
				!TOP_FUNCS.includes(st.name.text) ||
				funcs.has(st.name.text) ||
				st.asteriskToken ||
				isAsync
			) {
				push(st, "X1", `函数 ${st.name.text}`);
			}
			funcs.set(st.name.text, st);
		} else {
			push(st, "X1", `顶层语句 ${ts.SyntaxKind[st.kind]}`);
		}
	}
	for (const f of TOP_FUNCS) if (!funcs.has(f)) push(sf, "X1", `缺少函数 ${f}`);

	// ---- 逐节点 ----
	const spendCalls: SpendCall[] = [];
	const ctorCalls: CtorCall[] = [];
	const calls = new Map<string, Set<string>>();
	let forOfCount = 0;
	const isSpendIf = (st: ts.Statement | undefined) => {
		if (!st || !ts.isIfStatement(st) || st.elseStatement) return false;
		const e = st.expression;
		if (!ts.isPrefixUnaryExpression(e) || e.operator !== ts.SyntaxKind.ExclamationToken)
			return false;
		const c = e.operand;
		if (
			!ts.isCallExpression(c) ||
			!ts.isIdentifier(c.expression) ||
			c.expression.text !== "spend"
		) {
			return false;
		}
		if (c.arguments[0]?.getText(sf) !== "m") return false;
		const t = st.thenStatement;
		const s = ts.isBlock(t) && t.statements.length === 1 ? t.statements[0] : t;
		return s !== undefined && (ts.isReturnStatement(s) || ts.isBreakStatement(s));
	};
	const fixedLoop = (n: ts.Node) => {
		if (!ts.isForStatement(n) || !n.initializer || !n.condition || !n.incrementor) return false;
		const fn = fnOf(n);
		const head = [T(n.initializer), T(n.condition), T(n.incrementor)].join(" | ");
		return (
			(head === "let i = 0 | i < TOP | i++" && ["newTop", "similarWithWork"].includes(fn)) ||
			(head === "let i = TOP - 1 | i > pos | i--" && fn === "offer")
		);
	};
	const stringArrayElem = (x: ts.Node, fn: string) =>
		ts.isElementAccessExpression(x) &&
		(/^(top\.id|out)$/.test(T(x.expression)) || (fn === "newTop" && T(x.expression) === "id"));

	const visit = (n: ts.Node): void => {
		const fn = fnOf(n);
		// B1
		if (
			ts.isTemplateExpression(n) ||
			ts.isNoSubstitutionTemplateLiteral(n) ||
			ts.isTaggedTemplateExpression(n) ||
			n.kind === ts.SyntaxKind.RegularExpressionLiteral
		) {
			push(n, "B1", `模板或正则：${T(n).slice(0, 30)}`);
		} else if (ts.isStringLiteral(n) && !(T(n) === '""' && fn === "newTop")) {
			push(n, "B1", `字符串字面量 ${T(n).slice(0, 30)}`);
		}
		if (
			ts.isIdentifier(n) &&
			BANNED_GLOBALS.has(n.text) &&
			!isDeclName(n) &&
			!inTypePos(n) &&
			isGlobalId(n)
		) {
			push(n, "B1", `全局 ${n.text}`);
		}
		if (
			ts.isArrayBindingPattern(n) ||
			ts.isObjectBindingPattern(n) ||
			ts.isSpreadElement(n) ||
			ts.isSpreadAssignment(n) ||
			ts.isAwaitExpression(n) ||
			ts.isYieldExpression(n) ||
			ts.isTryStatement(n) ||
			ts.isThrowStatement(n) ||
			ts.isClassDeclaration(n) ||
			ts.isClassExpression(n) ||
			ts.isForInStatement(n) ||
			ts.isLabeledStatement(n) ||
			ts.isDoStatement(n) ||
			ts.isWithStatement(n) ||
			ts.isArrowFunction(n) ||
			ts.isFunctionExpression(n)
		) {
			push(n, "B1", `语法 ${ts.SyntaxKind[n.kind]}`);
		}
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			(ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left))
		) {
			push(n, "B1", "解构赋值");
		}
		if (
			ts.isBinaryExpression(n) &&
			(n.operatorToken.kind === ts.SyntaxKind.PlusToken ||
				n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
			(isStr(n) || isStr(n.left) || isStr(n.right))
		) {
			push(n, "B1", "字符串拼接");
		}
		if (ts.isArrayLiteralExpression(n)) {
			const meterNumbers = fn === "newMeter" && n.elements.every((e) => ts.isNumericLiteral(e));
			const emptyDecl =
				["newTop", "similarWithWork"].includes(fn) &&
				n.elements.length === 0 &&
				ts.isVariableDeclaration(n.parent);
			const assigned = ts.isBinaryExpression(n.parent) && n.parent.left === n;
			if (!meterNumbers && !emptyDecl && !assigned) push(n, "B1", "数组字面量");
		}
		if (ts.isVariableDeclarationList(n) && !(n.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) {
			push(n, "B1", "var");
		}
		// C2
		if (ts.isContinueStatement(n)) push(n, "C2", "continue");
		// 循环
		if (ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isForOfStatement(n)) {
			const body = n.statement;
			const first = ts.isBlock(body) ? body.statements[0] : undefined;
			if (ts.isForOfStatement(n)) forOfCount++;
			if (!isSpendIf(first) && !fixedLoop(n))
				push(n, "C1", `循环首句不是记账：${T(n).slice(0, 40)}`);
		}
		// 调用
		if (ts.isCallExpression(n)) visitCall(n, fn);
		if (ts.isNewExpression(n)) {
			const c = n.expression;
			const typed = ts.isIdentifier(c) && (c.text === "Int32Array" || c.text === "Uint16Array");
			if (!(typed && isGlobalId(c) && n.arguments?.length === 1)) {
				push(n, "R1", `new ${T(c)}`);
			} else {
				ctorCalls.push({ fn, pos: n.getStart(sf), size: T(n.arguments?.[0] as ts.Node), node: n });
			}
		}
		// W1：字符串表达式只能出现在固定位置
		if (
			(ts.isIdentifier(n) ||
				ts.isPropertyAccessExpression(n) ||
				ts.isElementAccessExpression(n) ||
				ts.isCallExpression(n)) &&
			!(ts.isIdentifier(n) && isDeclName(n)) &&
			!inTypePos(n) &&
			isStr(n)
		) {
			stringUse(n, fn);
		}
		// W3：类型化数组
		if (
			(ts.isIdentifier(n) ||
				ts.isPropertyAccessExpression(n) ||
				ts.isElementAccessExpression(n) ||
				ts.isCallExpression(n)) &&
			!(ts.isIdentifier(n) && isDeclName(n)) &&
			!inTypePos(n) &&
			isTyped(n)
		) {
			typedUse(n, fn);
		}
		if (ts.isPropertyAccessExpression(n) && isTyped(n.expression) && !inTypePos(n)) {
			push(n, "W3", `类型化数组成员 .${n.name.text}`);
		}
		ts.forEachChild(n, visit);
	};

	const visitCall = (n: ts.CallExpression, fn: string) => {
		const c = n.expression;
		if (ts.isIdentifier(c)) {
			const d = checker.getSymbolAtLocation(c)?.declarations?.[0];
			const isOurs =
				d !== undefined &&
				d.getSourceFile() === sf &&
				ts.isFunctionDeclaration(d) &&
				TOP_FUNCS.includes(c.text);
			if (!isOurs) {
				push(n, "R1", `调用 ${c.text}`);
				return;
			}
			if (!calls.has(fn)) calls.set(fn, new Set());
			calls.get(fn)?.add(c.text);
			if (c.text === "spend") {
				spendCalls.push({
					fn,
					pos: n.getStart(sf),
					kind: n.arguments[1] && T(n.arguments[1]),
					size: n.arguments[2] && T(n.arguments[2]),
				});
			}
		} else if (ts.isPropertyAccessExpression(c)) {
			const o = c.expression;
			const nm = c.name.text;
			const arg0 = n.arguments[0];
			const sourceOk =
				fn === "similarWithWork" &&
				nm === "at" &&
				T(o) === "source" &&
				n.arguments.length === 1 &&
				arg0 !== undefined &&
				T(arg0) === "i";
			const mathOk =
				ts.isIdentifier(o) &&
				o.text === "Math" &&
				isGlobalId(o) &&
				["min", "max", "floor"].includes(nm);
			const lowerOk =
				fn === "lowerCodes" &&
				((nm === "toLowerCase" && T(o) === "text" && n.arguments.length === 0) ||
					(nm === "charCodeAt" &&
						T(o) === "lowered" &&
						n.arguments.length === 1 &&
						arg0 !== undefined &&
						T(arg0) === "i"));
			if (!mathOk && !lowerOk && !sourceOk) push(n, "R1", `调用 .${nm}`);
		} else {
			push(n, "R1", `调用形态 ${ts.SyntaxKind[c.kind]}`);
		}
	};

	const stringUse = (n: ts.Node, fn: string) => {
		let e = n;
		while (
			e.parent &&
			(ts.isParenthesizedExpression(e.parent) ||
				ts.isAsExpression(e.parent) ||
				ts.isNonNullExpression(e.parent))
		) {
			e = e.parent;
		}
		const p = e.parent;
		const isCallTo = (name: string, index: number) =>
			ts.isCallExpression(p) &&
			p.arguments[index] === e &&
			ts.isIdentifier(p.expression) &&
			p.expression.text === name;
		const inner = T(stripAs(e));
		const ok =
			(ts.isPropertyAccessExpression(p) && p.expression === e && p.name.text === "length") ||
			(ts.isPropertyAccessExpression(p) &&
				p.expression === e &&
				fn === "lowerCodes" &&
				((p.name.text === "toLowerCase" && T(e) === "text") ||
					(p.name.text === "charCodeAt" && T(e) === "lowered"))) ||
			(isCallTo("lowerCodes", 0) &&
				fn === "similarWithWork" &&
				["id", "candidate"].includes(T(e))) ||
			(isCallTo("similarWithWork", 0) && fn === "similarNodeIds" && T(e) === "id") ||
			(isCallTo("offer", 2) && fn === "similarWithWork" && T(e) === "candidate") ||
			(ts.isVariableDeclaration(p) &&
				p.initializer === e &&
				fn === "lowerCodes" &&
				ts.isCallExpression(stripAs(e))) ||
			(ts.isVariableDeclaration(p) &&
				p.initializer === e &&
				fn === "similarWithWork" &&
				T(p.name) === "candidate" &&
				inner === "source.at(i)") ||
			(ts.isBinaryExpression(p) &&
				p.operatorToken.kind === ts.SyntaxKind.LessThanToken &&
				fn === "offer") ||
			(ts.isBinaryExpression(p) &&
				p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				["offer", "similarWithWork", "newTop"].includes(fn) &&
				(p.right === e || p.left === e) &&
				((stringArrayElem(stripAs(p.left), fn) &&
					(p.right === e ? inner === "id" || stringArrayElem(stripAs(e), fn) : true)) ||
					(p.left === e && stringArrayElem(e, fn))));
		if (!ok) push(n, "W1", `字符串用在固定位置之外：${T(e).slice(0, 40)}`);
	};

	const typedUse = (n: ts.Node, fn: string) => {
		const p = n.parent;
		const ok =
			(ts.isElementAccessExpression(p) && p.expression === n && TYPED_ARRAY_FUNCS.includes(fn)) ||
			ts.isShorthandPropertyAssignment(p) ||
			(ts.isVariableDeclaration(p) && p.initializer === n) ||
			(ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
			ts.isReturnStatement(p) ||
			ts.isPropertyAssignment(p);
		if (!ok) push(n, "W3", `类型化数组的非索引用法：${T(p).slice(0, 40)}`);
	};

	visit(sf);

	// W2：名字序列只在固定的两处被引用，全文件没有 for…of
	{
		const sim = funcs.get("similarWithWork");
		const par = sim?.parameters.find((p) => T(p.name) === "source");
		const psym = par && checker.getSymbolAtLocation(par.name);
		const refs: ts.Identifier[] = [];
		if (sim && par && psym) {
			const walk = (n: ts.Node) => {
				if (ts.isIdentifier(n) && n !== par.name && checker.getSymbolAtLocation(n) === psym) {
					refs.push(n);
				}
				ts.forEachChild(n, walk);
			};
			walk(sim);
		}
		const countOk = (id: ts.Identifier) => {
			const pa = id.parent;
			const call = pa.parent;
			const decl = call?.parent;
			return (
				ts.isPropertyAccessExpression(pa) &&
				pa.name.text === "count" &&
				ts.isCallExpression(call) &&
				norm(T(call)) === "Math.min(source.count,MAX_CANDIDATES)" &&
				ts.isVariableDeclaration(decl) &&
				T(decl.name) === "count" &&
				decl.initializer === call
			);
		};
		const atOk = (id: ts.Identifier) => {
			const pa = id.parent;
			const call = pa.parent;
			const decl = call?.parent;
			const stmt = decl?.parent?.parent;
			const loop = stmt?.parent?.parent;
			return (
				ts.isPropertyAccessExpression(pa) &&
				pa.name.text === "at" &&
				ts.isCallExpression(call) &&
				T(call) === "source.at(i)" &&
				ts.isVariableDeclaration(decl) &&
				T(decl.name) === "candidate" &&
				ts.isVariableStatement(stmt) &&
				ts.isBlock(stmt.parent) &&
				stmt.parent.statements[1] === stmt &&
				ts.isForStatement(loop) &&
				loop.condition !== undefined &&
				loop.initializer !== undefined &&
				loop.incrementor !== undefined &&
				T(loop.condition) === "i < count" &&
				T(loop.initializer) === "let i = 0" &&
				T(loop.incrementor) === "i++" &&
				isSpendIf(stmt.parent.statements[0])
			);
		};
		const countRefs = refs.filter(countOk).length;
		const atRefs = refs.filter(atOk).length;
		if (!(refs.length === 2 && countRefs === 1 && atRefs === 1 && forOfCount === 0)) {
			push(
				sim ?? sf,
				"W2",
				`候选来源使用 ${refs.length} 处（封顶的 count ${countRefs} 处，循环里的 at(i) ${atRefs} 处），全文件 for…of ${forOfCount} 个`,
			);
		}
	}

	// R2：调用图无环
	{
		const state = new Map<string, number>();
		const dfs = (f: string, path: string[]) => {
			if (state.get(f) === 1) {
				push(funcs.get(f) ?? sf, "R2", `调用成环：${[...path, f].join("→")}`);
				return;
			}
			if (state.get(f) === 2) return;
			state.set(f, 1);
			for (const g of calls.get(f) ?? []) dfs(g, [...path, f]);
			state.set(f, 2);
		};
		for (const f of funcs.keys()) dfs(f, []);
	}

	// C3：每个内置批量调用之前有对应的扣减
	for (const c of ctorCalls) {
		if (c.size === "TOP") continue;
		const before = spendCalls.filter((s) => s.fn === c.fn && s.pos < c.pos);
		const want = compact(c.size);
		const same = ctorCalls.filter((x) => x.fn === c.fn && x.size === c.size).length;
		const one = before.some((s) => compact(s.size) === want && same <= 1);
		const two = before.some((s) => compact(s.size) === `2*${want}` && same <= 2);
		if (!one && !two) push(c.node, "C3", `new(${c.size}) 前没有对应的记账`);
	}
	const walkNative = (n: ts.Node) => {
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === "toLowerCase"
		) {
			const fn = fnOf(n);
			const ok = spendCalls.some(
				(s) =>
					s.fn === fn && s.pos < n.getStart(sf) && s.kind === "LOWER" && s.size === "text.length",
			);
			if (!ok) push(n, "C3", "toLowerCase 前没有 spend(m, LOWER, text.length)");
		}
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.LessThanToken &&
			(isStr(n.left) || isStr(n.right))
		) {
			const a = T(stripAs(n.left));
			const b = T(stripAs(n.right));
			const want = [
				norm(`1+Math.min(${a}.length,${b}.length)`),
				norm(`1+Math.min(${b}.length,${a}.length)`),
			];
			const ok = spendCalls.some(
				(s) =>
					s.fn === "offer" &&
					s.pos < n.getStart(sf) &&
					s.kind === "RANK" &&
					want.includes(norm(s.size ?? "")),
			);
			if (!ok) push(n, "C3", `字符串比较 ${a} < ${b} 前没有对应的记账`);
		}
		ts.forEachChild(n, walkNative);
	};
	walkNative(sf);

	// H1：内层声明不得与外层可见的声明同名，也不得与顶层名字同名
	for (const [name, f] of funcs) {
		interface Decl {
			id: ts.Identifier;
			scope: ts.Node;
		}
		const decls: Decl[] = [];
		const scopeOf = (n: ts.Node): ts.Node => {
			for (let a: ts.Node | undefined = n.parent; a; a = a.parent) {
				if (
					ts.isBlock(a) ||
					ts.isForStatement(a) ||
					ts.isForOfStatement(a) ||
					ts.isFunctionDeclaration(a)
				) {
					return a;
				}
			}
			return sf;
		};
		const collect = (n: ts.Node) => {
			if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isIdentifier(n.name)) {
				decls.push({ id: n.name, scope: ts.isParameter(n) ? f : scopeOf(n) });
			}
			ts.forEachChild(n, collect);
		};
		collect(f);
		const within = (inner: ts.Node, outer: ts.Node) => {
			for (let a: ts.Node | undefined = inner; a; a = a.parent) if (a === outer) return true;
			return false;
		};
		for (const d of decls) {
			const k = d.id.text;
			if (TOP_FUNCS.includes(k) || CONSTS.includes(k) || IFACES.includes(k)) {
				push(d.id, "H1", `${name} 里 ${k} 与顶层名字相同`);
			} else if (
				decls.some(
					(o) => o !== d && o.id.text === k && o.scope !== d.scope && within(d.scope, o.scope),
				)
			) {
				push(d.id, "H1", `${name} 里 ${k} 遮蔽外层的同名声明`);
			}
		}
	}
	return found;
}
