// 对 candidates.ts 的结构检查：名字序列只按下标读、读 length，每个循环先计量，不整体映射、排序、过滤、切片、展开。
// 规则：N0 名字表 / Q1 顶层清单 / Q2 可调用清单 / Q3 循环形态与首句 / Q4 数组参数的用法 / Q5 禁用语法 / Q6 几个函数体固定。
import { readFileSync } from "node:fs";
import ts from "typescript";

export const RULES = ["N0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6"] as const;
export type Rule = (typeof RULES)[number];

export interface Finding {
	line: number;
	rule: Rule;
	msg: string;
}

/** 本文件相对仓库根目录的路径，名字表要改时提示用。 */
const CHECK_FILE = "packages/orchestration/test/support/similar-names-check.ts";

/** 被检查的文件。 */
const TARGET_URL = new URL("../../src/candidates.ts", import.meta.url);
export const readTarget = (): string => readFileSync(TARGET_URL, "utf8");

const FUNCS = [
	"step",
	"charge",
	"sourceOf",
	"listedNames",
	"takeVersions",
	"collectPackageNames",
	"prepareNames",
];
const CONSTS = [
	"MAX_LISTED",
	"MAX_LISTED_CHARS",
	"MAX_VERSIONS",
	"VERSION_MAX_CHARS",
	"VERSION_FETCH_CHARS",
];
const IFACES = ["Prepared", "AgentDev", "Listed"];
const ARRAY_PARAMS = new Set(["items", "published", "agents", "rows", "versionRows"]);

type NameKind = "函数" | "常量" | "接口" | "形参" | "局部变量" | "成员";
/** 检查依赖的名字：改了名就要同步改这里，所以先查它们都在。 */
const NAME_TABLE: { kind: NameKind; name: string }[] = [
	...FUNCS.map((name) => ({ kind: "函数" as const, name })),
	...CONSTS.map((name) => ({ kind: "常量" as const, name })),
	...IFACES.map((name) => ({ kind: "接口" as const, name })),
	...[...ARRAY_PARAMS].map((name) => ({ kind: "形参" as const, name })),
	{ kind: "局部变量", name: "agent" },
	{ kind: "成员", name: "dev" },
];

const norm = (s: string) => s.replace(/\s+/g, "");

interface LoopSpec {
	conds: string[];
	first: string;
	bound?: string;
}
const LOOPS: Record<string, LoopSpec> = {
	collectPackageNames: {
		conds: ["i<published.length", "a<agents.length", "i<agent.dev.length"],
		first: "if(!step(prep))returnout;",
	},
	listedNames: {
		conds: ["i<count"],
		first: "if(!spend(work,LIST,CANDIDATE_COST))break;",
		bound: "Math.min(items.length,MAX_LISTED)",
	},
	takeVersions: {
		conds: ["i<count"],
		first: "if(!charge(work,1))returnout;",
		bound: "Math.min(rows.length,MAX_VERSIONS)",
	},
	prepareNames: {
		conds: ["v<versionRows.length"],
		first: "versions[v]=takeVersions(versionRows[v]asreadonlystring[],work).sort(newer);",
	},
};

// 固定的函数体（规整空白后逐字比较）：计量只记在传进来的那个计量对象上，入口只建一个并交给下游，也原样返回。
const FIXED: Record<string, string> = {
	step: "{if(prep.taken>=MAX_CANDIDATES){prep.out=true;returnfalse;}if(!spend(prep,PREP,1))returnfalse;prep.taken++;returntrue;}",
	charge: "{returnspend(prep,PREP,length);}",
	listedNames:
		'{consttexts:string[]=[];if(work.out)return{texts,whole:0};letused=0;constcount=Math.min(items.length,MAX_LISTED);for(leti=0;i<count;i++){if(!spend(work,LIST,CANDIDATE_COST))break;constshown=text(items[i]asT);if(!spend(work,LIST,shown.length))break;constroom=MAX_LISTED_CHARS-used-(i>0?1:0);if(shown.length>room){if(room>1)texts.push(shown.slice(0,room-1)+"…");return{texts,whole:i};}texts.push(shown);used+=shown.length+(i>0?1:0);}return{texts,whole:texts.length};}',
	takeVersions:
		"{constout:string[]=[];constcount=Math.min(rows.length,MAX_VERSIONS);for(leti=0;i<count;i++){if(!charge(work,1))returnout;constversion=rows[i]asstring;if(!charge(work,version.length))returnout;if(version.length<=VERSION_MAX_CHARS)out.push(version);}returnout;}",
	prepareNames:
		"{constwork=newMeter(limit);constversions:string[][]=[];for(letv=0;v<versionRows.length;v++){versions[v]=takeVersions(versionRows[v]asreadonlystring[],work).sort(newer);}return{versions,names:collectPackageNames(published,agents,work),work};}",
};

const FILE_NAME = "/g/candidates.ts";
const OPTIONS: ts.CompilerOptions = {
	target: ts.ScriptTarget.ESNext,
	noResolve: true,
	strict: true,
	noUncheckedIndexedAccess: true,
	types: [],
	noEmit: true,
	skipLibCheck: true,
};
/** 标准库的源文件只解析一次。 */
const libFiles = new Map<string, ts.SourceFile | undefined>();

function program(text: string): { checker: ts.TypeChecker; sf: ts.SourceFile } {
	const host = ts.createCompilerHost(OPTIONS, true);
	const base = host.getSourceFile.bind(host);
	host.getSourceFile = (name, languageVersion, ...rest) => {
		if (name === FILE_NAME) return ts.createSourceFile(name, text, languageVersion, true);
		if (!libFiles.has(name)) libFiles.set(name, base(name, languageVersion, ...rest));
		return libFiles.get(name);
	};
	const exists = host.fileExists.bind(host);
	host.fileExists = (name) => name === FILE_NAME || exists(name);
	const read = host.readFile.bind(host);
	host.readFile = (name) => (name === FILE_NAME ? text : read(name));
	const p = ts.createProgram([FILE_NAME], OPTIONS, host);
	return { checker: p.getTypeChecker(), sf: p.getSourceFile(FILE_NAME) as ts.SourceFile };
}

/** 文件里实际有的名字，按种类分。 */
function presentNames(sf: ts.SourceFile): Record<NameKind, Set<string>> {
	const found: Record<NameKind, Set<string>> = {
		函数: new Set(),
		常量: new Set(),
		接口: new Set(),
		形参: new Set(),
		局部变量: new Set(),
		成员: new Set(),
	};
	for (const st of sf.statements) {
		if (ts.isFunctionDeclaration(st) && st.name) found.函数.add(st.name.text);
		else if (ts.isInterfaceDeclaration(st)) found.接口.add(st.name.text);
		else if (ts.isVariableStatement(st))
			for (const d of st.declarationList.declarations)
				if (ts.isIdentifier(d.name)) found.常量.add(d.name.text);
	}
	(function walk(n: ts.Node) {
		if (ts.isParameter(n) && ts.isIdentifier(n.name)) found.形参.add(n.name.text);
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) found.局部变量.add(n.name.text);
		if (ts.isPropertySignature(n) && ts.isIdentifier(n.name)) found.成员.add(n.name.text);
		ts.forEachChild(n, walk);
	})(sf);
	return found;
}

/** 检查找不到预期的名字：多半是改了名。 */
function missingNames(sf: ts.SourceFile): Finding[] {
	const present = presentNames(sf);
	return NAME_TABLE.filter(({ kind, name }) => !present[kind].has(name)).map(({ name }) => ({
		line: 1,
		rule: "N0" as const,
		msg: `检查找不到预期的名字 ${name}：若是改了名，请同步改 ${CHECK_FILE} 里的名字表`,
	}));
}

/** 对一份 candidates.ts 的文本做全部检查。 */
export function checkNames(text: string): Finding[] {
	const { checker, sf } = program(text);
	const found: Finding[] = [];
	const T = (n: ts.Node) => n.getText(sf);
	const push = (n: ts.Node, rule: Rule, msg: string) => {
		found.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, rule, msg });
	};
	const fnOf = (n: ts.Node): string => {
		for (let a: ts.Node | undefined = n; a; a = a.parent)
			if (ts.isFunctionDeclaration(a) && a.name) return a.name.text;
		return "";
	};

	const missing = missingNames(sf);
	if (missing.length > 0) return missing;

	// Q1：顶层只许规定的导入、数字常量、接口、函数声明。
	const seen = new Set<string>();
	for (const st of sf.statements) {
		if (ts.isImportDeclaration(st)) {
			if (T(st.moduleSpecifier) !== '"./similar-ids.js"') push(st, "Q1", "导入只许相似度计算文件");
		} else if (ts.isVariableStatement(st)) {
			for (const d of st.declarationList.declarations) {
				const ok =
					ts.isIdentifier(d.name) &&
					CONSTS.includes(d.name.text) &&
					d.initializer !== undefined &&
					ts.isNumericLiteral(d.initializer);
				if (!ok) push(st, "Q1", `顶层常量 ${T(d).slice(0, 30)}`);
			}
		} else if (ts.isInterfaceDeclaration(st)) {
			if (!IFACES.includes(st.name.text)) push(st, "Q1", `接口 ${st.name.text}`);
		} else if (ts.isFunctionDeclaration(st) && st.name) {
			if (!FUNCS.includes(st.name.text) || seen.has(st.name.text))
				push(st, "Q1", `函数 ${st.name.text}`);
			seen.add(st.name.text);
		} else push(st, "Q1", `顶层语句 ${ts.SyntaxKind[st.kind]}`);
	}

	const paramSyms = new Set<ts.Symbol>();
	(function collect(n: ts.Node) {
		if (ts.isParameter(n) && ts.isIdentifier(n.name) && ARRAY_PARAMS.has(n.name.text)) {
			const s = checker.getSymbolAtLocation(n.name);
			if (s) paramSyms.add(s);
		}
		ts.forEachChild(n, collect);
	})(sf);
	const isArr = (n: ts.Node): boolean => {
		if (ts.isIdentifier(n)) {
			const s = checker.getSymbolAtLocation(n);
			return !!s && paramSyms.has(s);
		}
		return (
			ts.isPropertyAccessExpression(n) &&
			n.name.text === "dev" &&
			ts.isIdentifier(n.expression) &&
			n.expression.text === "agent"
		);
	};

	(function visit(n: ts.Node) {
		const fn = fnOf(n);
		// Q5：禁用语法。
		if (
			ts.isSpreadElement(n) ||
			ts.isArrayBindingPattern(n) ||
			ts.isObjectBindingPattern(n) ||
			ts.isTemplateExpression(n) ||
			ts.isTaggedTemplateExpression(n) ||
			ts.isTryStatement(n) ||
			ts.isAwaitExpression(n) ||
			ts.isYieldExpression(n) ||
			ts.isForOfStatement(n) ||
			ts.isForInStatement(n) ||
			ts.isWhileStatement(n) ||
			ts.isDoStatement(n) ||
			n.kind === ts.SyntaxKind.RegularExpressionLiteral
		)
			push(n, "Q5", `语法 ${ts.SyntaxKind[n.kind]}`);

		// Q3：每个循环的形态、次数和首句按函数写死。
		if (ts.isForStatement(n)) {
			const rule = LOOPS[fn];
			const cond = n.condition && norm(T(n.condition));
			const init = n.initializer && norm(T(n.initializer));
			const inc = n.incrementor ? norm(T(n.incrementor)) : "";
			if (
				!rule ||
				!cond ||
				!rule.conds.includes(cond) ||
				!/^let(i|a|v)=0$/.test(init ?? "") ||
				!/^(i|a|v)\+\+$/.test(inc)
			)
				push(n, "Q3", `循环形态 ${T(n).slice(0, 40)}`);
			else {
				const body = n.statement;
				const first = ts.isBlock(body) ? body.statements[0] : undefined;
				if (!first || norm(T(first)) !== rule.first) push(n, "Q3", `循环首句不是 ${rule.first}`);
				if (rule.bound) {
					const holder: { decl?: ts.VariableDeclaration } = {};
					(function w(y: ts.Node) {
						if (ts.isVariableDeclaration(y) && T(y.name) === "count") holder.decl = y;
						ts.forEachChild(y, w);
					})(n.parent);
					const init2 = holder.decl?.initializer;
					if (!init2 || norm(T(init2)) !== rule.bound) push(n, "Q3", `${fn} 的循环次数没有被限定`);
				}
			}
		}

		// Q2：只许调用清单里的函数。
		if (ts.isCallExpression(n)) {
			const c = n.expression;
			let ok = false;
			if (ts.isIdentifier(c)) {
				ok =
					FUNCS.includes(c.text) ||
					(c.text === "name" && fn === "sourceOf") ||
					(c.text === "text" && fn === "listedNames") ||
					(c.text === "spend" && ["step", "charge", "listedNames"].includes(fn)) ||
					(c.text === "newMeter" && fn === "prepareNames");
			} else if (ts.isPropertyAccessExpression(c)) {
				const k = T(c);
				ok =
					k === "Math.min" ||
					((k === "seen.has" || k === "seen.add") && fn === "collectPackageNames") ||
					(k === "out.push" && ["collectPackageNames", "takeVersions"].includes(fn)) ||
					(k === "texts.push" && fn === "listedNames") ||
					(k === "shown.slice" && fn === "listedNames") ||
					(c.name.text === "sort" &&
						fn === "prepareNames" &&
						norm(T(c.expression)).startsWith("takeVersions("));
			}
			if (!ok) push(n, "Q2", `调用 ${T(c).slice(0, 30)}`);
		}
		if (ts.isNewExpression(n) && !(T(n.expression) === "Set" && fn === "collectPackageNames"))
			push(n, "Q2", `new ${T(n.expression)}`);

		// Q4：数组参数只许 .length 和下标读取。
		if (
			(ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) &&
			isArr(n) &&
			!(ts.isIdentifier(n) && n.parent && ts.isParameter(n.parent))
		) {
			const p = n.parent;
			const okUse =
				(ts.isCallExpression(p) &&
					T(p.expression) === "collectPackageNames" &&
					fn === "prepareNames" &&
					p.arguments.includes(n as ts.Expression)) ||
				(ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "length") ||
				(ts.isElementAccessExpression(p) && p.expression === n) ||
				(ts.isPropertyAccessExpression(p) && p.name === n && isArr(p));
			if (
				!okUse &&
				!(ts.isPropertyAccessExpression(n) && ts.isPropertyAccessExpression(n.expression))
			)
				push(n, "Q4", `数组参数的用法 ${T(p).slice(0, 40)}`);
		}
		ts.forEachChild(n, visit);
	})(sf);

	// Q6：几个函数体固定。
	for (const st of sf.statements) {
		if (ts.isFunctionDeclaration(st) && st.name && st.body) {
			const want = FIXED[st.name.text];
			if (want !== undefined && norm(T(st.body)) !== want)
				push(st, "Q6", `函数体与固定写法不同：${st.name.text}`);
		}
	}
	return found;
}

/** 去掉被关掉的规则之后剩下的发现。 */
export const without = (found: readonly Finding[], off: readonly Rule[]): Finding[] =>
	found.filter((f) => !off.includes(f.rule));
