// 写入点扫描：用 TypeScript 的类型检查器解析符号，找出所有写 `tasks.inputs`、`tasks.outputs`、`chain_instances.params` 的位置
// （drizzle 的 update/insert 构建器，以及 execute/query/unsafe 的原始 SQL）。只认类型，不看语法形态：别名、解构、泛型都解析到表。
// 判不出来的一律当作「无法证明」报红；放行表按（文件，函数）放行写入点，按（文件，函数，片段文本，次数）放行「无法证明」的 SQL 片段。
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export interface Finding {
	at: string;
	fn: string;
	kind: "ok" | "allow" | "red";
	why: string;
}

export interface SqlAllowEntry {
	file: string;
	fn: string;
	text: string;
	count: number;
}

export interface Project {
	program: ts.Program;
	checker: ts.TypeChecker;
}

/** 打开 `root` 下的 TypeScript 项目（读 `root/tsconfig.json`）。 */
export function openProject(root: string): Project {
	const cfg = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
	const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
	const program = ts.createProgram(parsed.fileNames, parsed.options);
	return { program, checker: program.getTypeChecker() };
}

/** 夹具文件的扩展名：磁盘上是 `x.ts.fixture`，在内存程序里它们叫 `x.ts`。 */
const FIXTURE_SUFFIX = ".fixture";

/** 打开 `root` 下的夹具：磁盘上的 `*.ts.fixture` 在内存程序里当 `*.ts` 读，别的工具看不到它们。 */
export function openFixtureProject(root: string): Project {
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		types: [],
	};
	const onDisk = (name: string) =>
		name.startsWith(`${root}/`) && name.endsWith(".ts") ? `${name}${FIXTURE_SUFFIX}` : name;
	const host = ts.createCompilerHost(options);
	const original = host.getSourceFile.bind(host);
	host.fileExists = (name) => ts.sys.fileExists(onDisk(name));
	host.readFile = (name) => ts.sys.readFile(onDisk(name));
	host.getSourceFile = (name, languageVersion, ...rest) => {
		if (onDisk(name) === name) return original(name, languageVersion, ...rest);
		const text = ts.sys.readFile(onDisk(name));
		return text === undefined ? undefined : ts.createSourceFile(name, text, languageVersion);
	};
	const names = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return names(path);
			return entry.name.endsWith(`.ts${FIXTURE_SUFFIX}`)
				? [path.slice(0, -FIXTURE_SUFFIX.length)]
				: [];
		});
	const program = ts.createProgram(names(join(root, "src")), options, host);
	return { program, checker: program.getTypeChecker() };
}

export interface ScanOptions {
	/** 含 `src/` 和 `tsconfig.json` 的目录。 */
	root: string;
	/** 已经打开的项目；不给就按 `root` 打开。 */
	project?: Project;
	/** 放行的写入点：`文件:函数`，后面可以加 `+where-runs`（更新带「运行已结束」的条件）或 `+depth-zero`（插入的 depth 是字面量 0）。 */
	allow?: string[];
	/** 放行的「无法证明」的 SQL 片段。 */
	sqlAllow?: SqlAllowEntry[];
}

/** 受计量的表和列：每列有两个名字，`prop` 是 drizzle 表定义里的属性名（类型检查用），`column` 是 SQL 里的列名（文本检查用）。 */
interface Metered {
	prop: string;
	column: string;
}
const TARGETS: Record<string, readonly Metered[]> = {
	tasks: [
		{ prop: "inputs", column: "inputs" },
		{ prop: "outputs", column: "outputs" },
		{ prop: "errorMessage", column: "error_message" },
		{ prop: "errorLocation", column: "error_location" },
	],
	chain_instances: [{ prop: "params", column: "params" }],
};

export function scanWriteSites(options: ScanOptions): Finding[] {
	const { root } = options;
	const ALLOW = options.allow ?? [];
	const SQL_ALLOW = options.sqlAllow ?? [];
	const { program, checker } = options.project ?? openProject(root);
	const srcRoot = join(root, "src");

	const isAnyish = (t: ts.Type) => (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
	/** 表类型的名字：drizzle 的表类型有 `_.name` 字面量；不是表返回 null；认不出返回 undefined（无法证明）。 */
	function tableNameOfType(type: ts.Type): string | null | undefined {
		if (isAnyish(type)) return undefined;
		const underscore = checker.getPropertyOfType(type, "_");
		if (!underscore) return null;
		const nameSym = checker.getPropertyOfType(checker.getTypeOfSymbol(underscore), "name");
		if (!nameSym) return null;
		const n = checker.getTypeOfSymbol(nameSym);
		return n.isStringLiteral() ? n.value : undefined;
	}
	const hasMethod = (type: ts.Type, name: string) => !!checker.getPropertyOfType(type, name);
	const loc = (sf: ts.SourceFile, node: ts.Node) =>
		`${relative(root, sf.fileName)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

	const findings: Finding[] = [];
	interface Pending {
		sf: ts.SourceFile;
		node: ts.Node;
		fn: string;
		file: string;
		text: string;
		why: string;
	}
	const pendingSql: Pending[] = [];

	function enclosingFn(node: ts.Node): string {
		for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
			if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) {
				return n.name.getText();
			}
			if (
				ts.isVariableDeclaration(n) &&
				n.initializer &&
				(ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
			) {
				return n.name.getText();
			}
		}
		return "<top>";
	}

	/** 从构建器起点往上找 `.where(…)`，参数子树里要出现类型为 runs 表的引用。 */
	function whereOnRuns(node: ts.Node): boolean {
		let n: ts.Node = node;
		while (n.parent && (ts.isPropertyAccessExpression(n.parent) || ts.isCallExpression(n.parent))) {
			n = n.parent;
			if (
				ts.isCallExpression(n) &&
				ts.isPropertyAccessExpression(n.expression) &&
				n.expression.name.text === "where"
			) {
				let found = false;
				const walk = (c: ts.Node) => {
					if (ts.isIdentifier(c) && tableNameOfType(checker.getTypeAtLocation(c)) === "runs") {
						found = true;
					}
					ts.forEachChild(c, walk);
				};
				for (const a of n.arguments) walk(a);
				return found;
			}
		}
		return false;
	}

	/** 插入的值里 `depth` 是字面量 0。 */
	function depthZero(node: ts.Node): boolean {
		const p1 = node.parent;
		if (!ts.isPropertyAccessExpression(p1) || !ts.isCallExpression(p1.parent)) return false;
		const arg = p1.parent.arguments[0];
		if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
		return arg.properties.some(
			(p) =>
				ts.isPropertyAssignment(p) &&
				ts.isIdentifier(p.name) &&
				p.name.text === "depth" &&
				ts.isNumericLiteral(p.initializer) &&
				p.initializer.text === "0",
		);
	}

	function add(
		sf: ts.SourceFile,
		node: ts.Node,
		kind: Finding["kind"],
		why: string,
		noAllow = false,
	): void {
		const fn = enclosingFn(node);
		const file = relative(root, sf.fileName);
		const hit =
			kind === "red" && !noAllow
				? ALLOW.find((a) => a.split("+")[0] === `${file}:${fn}`)
				: undefined;
		if (hit) {
			if (hit.includes("+where-runs") && !whereOnRuns(node)) {
				findings.push({ at: loc(sf, node), fn, kind, why: `放行位置缺已结束条件（${why}）` });
				return;
			}
			if (hit.includes("+depth-zero") && !depthZero(node)) {
				findings.push({
					at: loc(sf, node),
					fn,
					kind,
					why: `放行位置的 depth 不是字面量 0（${why}）`,
				});
				return;
			}
			findings.push({ at: loc(sf, node), fn, kind: "allow", why });
			return;
		}
		findings.push({ at: loc(sf, node), fn, kind, why });
	}

	/** 参数里会不会写受计量的列：返回 "ok" | "hit"（类型里有这一列）| 原因（无法证明）。 */
	function typeProves(expr: ts.Expression, col: string): string {
		let e = expr;
		while (ts.isParenthesizedExpression(e)) e = e.expression;
		if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e)) {
			return "操作数带类型断言，无法证明";
		}
		let t = checker.getTypeAtLocation(e);
		if (checker.isArrayType(t)) t = checker.getTypeArguments(t as ts.TypeReference)[0] as ts.Type;
		const parts = t.isUnion() ? t.types : [t];
		for (const part of parts) {
			if (isAnyish(part)) return "类型是 any/unknown，无法证明";
			if (part.getStringIndexType() || part.getNumberIndexType()) {
				return "类型有索引签名（不封闭），无法证明";
			}
			if (checker.getPropertyOfType(part, col)) return "hit";
		}
		return "ok";
	}

	function classifyValues(expr: ts.Expression, col: string, depth = 0): string {
		if (
			ts.isParenthesizedExpression(expr) ||
			ts.isAsExpression(expr) ||
			ts.isSatisfiesExpression(expr)
		) {
			return classifyValues(expr.expression, col, depth);
		}
		if (ts.isObjectLiteralExpression(expr)) {
			for (const p of expr.properties) {
				if (ts.isSpreadAssignment(p)) {
					const r = typeProves(p.expression, col);
					if (r !== "ok") return r === "hit" ? `展开的操作数类型含 ${col}` : `展开：${r}`;
					continue;
				}
				if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
					const nm = p.name;
					if (ts.isComputedPropertyName(nm)) {
						if (ts.isStringLiteralLike(nm.expression)) {
							if (nm.expression.text === col) return "hit";
							continue;
						}
						return "动态键";
					}
					if ((nm as ts.Identifier).text === col) return "hit";
				} else return "方法或访问器";
			}
			return "ok";
		}
		if (ts.isArrayLiteralExpression(expr)) {
			for (const el of expr.elements) {
				if (ts.isSpreadElement(el)) {
					const r = typeProves(el.expression, col);
					if (r !== "ok") return `展开：${r}`;
					continue;
				}
				const r = classifyValues(el, col, depth);
				if (r !== "ok") return r;
			}
			return "ok";
		}
		if (ts.isIdentifier(expr) && depth < 3) {
			const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
			if (
				decl &&
				ts.isVariableDeclaration(decl) &&
				decl.initializer &&
				decl.parent.flags & ts.NodeFlags.Const
			) {
				return classifyValues(decl.initializer, col, depth + 1);
			}
			const r = typeProves(expr, col);
			return r === "ok" ? "ok" : `变量：${r}`;
		}
		const r = typeProves(expr, col);
		return r === "ok" ? "ok" : r;
	}

	/** 一次展开里所有「无法证明」的片段（不在第一个就停：同一个调用里新增的动态插值也要被看到）。 */
	const fails: Array<{ node: ts.Node; why: string }> = [];
	const fail = (node: ts.Node, why: string): undefined => {
		fails.push({ node, why });
		return undefined;
	};

	/** 认 `sql` 的模块名（精确清单）。 */
	const DRIZZLE_MODULES = ["drizzle-orm", "drizzle-orm/sql"];
	/**
	 * 这个表达式的符号（经别名解析）就是从 drizzle-orm 导入的 `sql`：只认标识符，它的唯一声明是 `import { sql }` 或
	 * `import { sql as 别名 }`。本地声明、参数、解构、重新赋值、内层遮蔽、本仓库模块转出的、命名空间导入、解析不到，都不是。
	 */
	function isDrizzleSql(input: ts.Expression): boolean {
		let e = input;
		while (ts.isParenthesizedExpression(e)) e = e.expression;
		if (!ts.isIdentifier(e)) return false;
		const decls = checker.getSymbolAtLocation(e)?.declarations;
		const decl = decls?.length === 1 ? decls[0] : undefined;
		if (!decl || !ts.isImportSpecifier(decl) || decl.isTypeOnly) return false;
		const clause = decl.parent.parent;
		const imp = clause.parent;
		if (
			clause.isTypeOnly ||
			!ts.isImportDeclaration(imp) ||
			!ts.isStringLiteral(imp.moduleSpecifier)
		) {
			return false;
		}
		return (
			DRIZZLE_MODULES.includes(imp.moduleSpecifier.text) &&
			(decl.propertyName ?? decl.name).text === "sql"
		);
	}
	/** `sql.raw(…)` 一类的调用：返回成员名；`sql` 不是 drizzle 的那个、或不是这几个成员，返回 undefined。 */
	function sqlCall(call: ts.CallExpression): string | undefined {
		const c = call.expression;
		if (!ts.isPropertyAccessExpression(c) || !isDrizzleSql(c.expression)) return undefined;
		return ["raw", "identifier", "join", "placeholder"].includes(c.name.text)
			? c.name.text
			: undefined;
	}
	/** 看起来是 `标识符.raw/identifier/join/placeholder(…)` 或任意标签模板，但标识符不是 drizzle 的 `sql`。 */
	function foreignSql(x: ts.Expression): boolean {
		if (ts.isTaggedTemplateExpression(x)) return !isDrizzleSql(x.tag);
		return (
			ts.isCallExpression(x) &&
			ts.isPropertyAccessExpression(x.expression) &&
			ts.isIdentifier(x.expression.expression) &&
			["raw", "identifier", "join", "placeholder"].includes(x.expression.name.text) &&
			sqlCall(x) === undefined
		);
	}

	/**
	 * 封闭形式：execute / query / unsafe 的参数只接受字符串字面量、`sql.raw(字面量)`、sql 标签模板（插值只能是表或表.列、
	 * `sql.identifier(字面量)`、嵌套的 sql 模板、数组字面量的 `sql.join`、普通值参数），别的一律「无法证明」。
	 * `sql` 必须是从 drizzle-orm 导入的那个符号。
	 */
	function closedSql(input: ts.Expression): undefined {
		let e = input;
		while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) {
			e = e.expression;
		}
		if (ts.isStringLiteralLike(e)) return;
		if (ts.isCallExpression(e)) {
			const member = sqlCall(e);
			if (member === "raw") {
				const a = e.arguments[0];
				if (!(a && ts.isStringLiteralLike(a))) fail(e, "sql.raw 的参数不是字面量");
				return;
			}
			if (member === "identifier") return identifierOf(e);
			if (member === "join") return joinOf(e);
			return fail(e, "函数调用的返回值，无法证明");
		}
		if (ts.isTaggedTemplateExpression(e)) {
			if (isDrizzleSql(e.tag)) return templateOf(e.template);
			return fail(e, "标签不是从 drizzle-orm 导入的 sql，无法证明");
		}
		if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) || ts.isConditionalExpression(e)) {
			return fail(e, "变量、属性或条件表达式，无法证明");
		}
		fail(e, "不是封闭形式");
	}
	function identifierOf(call: ts.CallExpression): undefined {
		const a = call.arguments[0];
		if (!(a && ts.isStringLiteralLike(a))) fail(call, "sql.identifier 的参数不是字面量");
	}
	function joinOf(call: ts.CallExpression): undefined {
		const [items, sep] = call.arguments;
		if (!items || !ts.isArrayLiteralExpression(items)) {
			return fail(call, "sql.join 的第一个参数不是数组字面量");
		}
		for (const it of items.elements) substOf(it);
		if (sep) substOf(sep);
	}
	function templateOf(t: ts.TemplateLiteral): undefined {
		if (ts.isNoSubstitutionTemplateLiteral(t)) return;
		for (const sp of t.templateSpans) substOf(sp.expression);
	}
	/** 模板里的一个插值。 */
	function substOf(input: ts.Expression): undefined {
		let x = input;
		while (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
		if (ts.isAsExpression(x)) return fail(x, "插值带类型断言，无法证明");
		if (tableNameOfType(checker.getTypeAtLocation(x))) return;
		if (ts.isPropertyAccessExpression(x)) {
			if (tableNameOfType(checker.getTypeAtLocation(x.expression))) return;
		}
		if (foreignSql(x)) return fail(x, "sql 不是从 drizzle-orm 导入的符号，无法证明");
		if (ts.isCallExpression(x)) {
			const member = sqlCall(x);
			if (member === "identifier") return identifierOf(x);
			if (member === "join") return joinOf(x);
			if (member === "raw") return closedSql(x);
			if (member === "placeholder") return;
		}
		if (ts.isTaggedTemplateExpression(x)) return templateOf(x.template);
		const t = checker.getTypeAtLocation(x);
		if (isAnyish(t)) return fail(x, "插值类型是 any/unknown，无法证明");
		const parts = t.isUnion() || t.isIntersection() ? t.types : [t];
		for (const part of parts) {
			if (
				checker.getPropertyOfType(part, "getSQL") ||
				/^(SQL|SQLChunk|SQLWrapper|Placeholder|Param)\b/.test(checker.typeToString(part))
			) {
				return fail(x, "插值是 SQL 系列类型的变量或表达式，无法证明");
			}
		}
	}

	// 连续文本重建：把 sink 参数里能证明的部分按源码顺序拼成一整段文本，片段之间不插任何分隔符；
	// 证明不了的位置记成「未知槽」（SLOT），驱动库自己会加分隔的位置（值参数、带引号的标识符）记成空格。
	const SLOT = "\u0000";
	const SEP = " ";
	const unwrap = (input: ts.Expression): ts.Expression => {
		let e = input;
		while (
			ts.isParenthesizedExpression(e) ||
			ts.isAsExpression(e) ||
			ts.isTypeAssertionExpression(e) ||
			ts.isNonNullExpression(e) ||
			ts.isSatisfiesExpression(e)
		) {
			e = e.expression;
		}
		return e;
	};
	function textOf(input: ts.Expression): string {
		const e = unwrap(input);
		if (ts.isStringLiteralLike(e)) return e.text;
		if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			return textOf(e.left) + textOf(e.right);
		}
		if (ts.isTemplateExpression(e)) return templateText(e, false);
		if (ts.isTaggedTemplateExpression(e)) {
			return isDrizzleSql(e.tag) ? templateText(e.template, true) : SLOT;
		}
		if (ts.isCallExpression(e)) {
			const member = sqlCall(e);
			const [a, b] = e.arguments;
			if (member === "raw") return a ? textOf(a) : SLOT;
			if (member === "identifier") return a ? SEP + textOf(a) + SEP : SLOT;
			if (member === "placeholder") return SEP;
			if (member === "join") {
				if (!a || !ts.isArrayLiteralExpression(a)) return SLOT;
				return a.elements.map(substText).join(b ? substText(b) : "");
			}
		}
		return SLOT;
	}
	function templateText(t: ts.TemplateLiteral, inSql: boolean): string {
		if (ts.isNoSubstitutionTemplateLiteral(t)) return t.text;
		let text = t.head.text;
		for (const sp of t.templateSpans) {
			text += (inSql ? substText(sp.expression) : textOf(sp.expression)) + sp.literal.text;
		}
		return text;
	}
	/** 驱动库的 sql 模板里的一个插值。 */
	function substText(input: ts.Expression): string {
		let x = input;
		while (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
		if (ts.isAsExpression(x)) return SLOT;
		const tn = tableNameOfType(checker.getTypeAtLocation(x));
		if (tn) return `${SEP}${tn}${SEP}`;
		if (ts.isPropertyAccessExpression(x)) {
			const owner = tableNameOfType(checker.getTypeAtLocation(x.expression));
			if (owner) return `${SEP}${owner}${SEP}${x.name.text}${SEP}`;
		}
		if (ts.isCallExpression(x) || ts.isTaggedTemplateExpression(x)) {
			if (foreignSql(x)) return SLOT;
			if (ts.isTaggedTemplateExpression(x) || sqlCall(x) !== undefined) return textOf(x);
		}
		const t = checker.getTypeAtLocation(x);
		if (isAnyish(t)) return SLOT;
		const parts = t.isUnion() || t.isIntersection() ? t.types : [t];
		for (const part of parts) {
			if (
				checker.getPropertyOfType(part, "getSQL") ||
				/^(SQL|SQLChunk|SQLWrapper|Placeholder|Param)\b/.test(checker.typeToString(part))
			) {
				return SLOT;
			}
		}
		return SEP;
	}

	/** 去掉完整的 SQL 注释（`--…` 到行尾，连换行一起去掉，这样拆开的名字会拼回去；`/*…*\/`）；单引号字符串里的不算；注释里含未知槽的不去（保守）。 */
	function stripComments(text: string): string {
		let out = "";
		let i = 0;
		while (i < text.length) {
			const c = text[i] as string;
			if (c === "'") {
				let j = i + 1;
				while (j < text.length && !(text[j] === "'" && text[j + 1] !== "'"))
					j += text[j] === "'" ? 2 : 1;
				out += text.slice(i, j + 1);
				i = j + 1;
			} else if (c === "-" && text[i + 1] === "-") {
				const nl = text.indexOf("\n", i);
				const end = nl === -1 ? text.length : nl;
				if (text.slice(i, end).includes(SLOT)) {
					out += text.slice(i, end);
					i = end;
				} else i = nl === -1 ? end : end + 1;
			} else if (c === "/" && text[i + 1] === "*") {
				const close = text.indexOf("*/", i + 2);
				if (close === -1 || text.slice(i, close + 2).includes(SLOT)) {
					out += c;
					i += 1;
				} else i = close + 2;
			} else {
				out += c;
				i += 1;
			}
		}
		return out;
	}
	const METERED_NAMES = [
		...Object.keys(TARGETS),
		...Object.values(TARGETS).flatMap((list) => list.map((m) => m.column)),
	];
	/** 一段重建出来的文本里，有没有写受计量列的迹象：返回命中的原因，没有返回 undefined。 */
	function textHit(text: string): { kind: "names" | "slot"; why: string } | undefined {
		const unquote = (t: string) => t.toLowerCase().replace(/["`]/g, "");
		for (const variant of [unquote(text), unquote(stripComments(text))]) {
			for (const [table, list] of Object.entries(TARGETS)) {
				for (const { column } of list) {
					if (
						new RegExp(`\\b${table}\\b`).test(variant) &&
						new RegExp(`\\b${column}\\b`).test(variant)
					) {
						return { kind: "names", why: `静态文本同时提到 ${table} 和 ${column}` };
					}
				}
			}
			for (let at = variant.indexOf(SLOT); at !== -1; at = variant.indexOf(SLOT, at + 1)) {
				const left = /[a-z0-9_]*$/.exec(variant.slice(0, at))?.[0] ?? "";
				const right = /^[a-z0-9_]*/.exec(variant.slice(at + 1))?.[0] ?? "";
				if (METERED_NAMES.some((n) => (left && n.includes(left)) || (right && n.includes(right)))) {
					return { kind: "slot", why: "未知部分紧邻的文本可能拼成受计量的表名或列名" };
				}
			}
		}
		return undefined;
	}

	function analyseBuilder(sf: ts.SourceFile, call: ts.CallExpression, method: string): void {
		const arg = call.arguments[0] as ts.Expression;
		const name = tableNameOfType(checker.getTypeAtLocation(arg));
		if (name === undefined || name === null) {
			add(sf, call, "red", "写入目标表无法证明");
			return;
		}
		if (!(name in TARGETS)) return;
		const targets = TARGETS[name] as readonly Metered[];
		const kind = method === "update" ? "set" : "values";
		const p1 = call.parent;
		if (
			!(
				ts.isPropertyAccessExpression(p1) &&
				p1.expression === call &&
				p1.name.text === kind &&
				ts.isCallExpression(p1.parent) &&
				p1.parent.expression === p1
			)
		) {
			add(
				sf,
				call,
				"red",
				`${method}(${name}) 之后不是直接的 .${kind}(…) 调用（下标、变量或传出），无法证明`,
			);
			return;
		}
		const valueArg = p1.parent.arguments[0] as ts.Expression;
		for (const { prop, column } of targets) {
			const r = classifyValues(valueArg, prop);
			if (r === "ok") continue;
			add(
				sf,
				call,
				"red",
				r === "hit" || r.startsWith("展开的操作数类型含 ")
					? `写 ${name}.${column}（${method}${r === "hit" ? "" : `；${r}`}）`
					: `${method}(${name}).${kind}(…)：${r}`,
			);
			return;
		}
		const names = targets.map((m) => m.column).join("、");
		add(sf, call, "ok", `${method}(${name}).${kind}(已证明不含 ${names})`);
	}

	function sqlSink(sf: ts.SourceFile, node: ts.CallExpression, name: string): void {
		const a = node.arguments[0];
		if (!a) return;
		fails.length = 0;
		closedSql(a);
		const list = fails.splice(0);
		// 第一步（先于放行）：文本检查对每个 sink 都做，与能不能证明、在不在放行表里无关，放行表盖不过它。
		// 检查两份文本：连续重建的文本（片段之间不插分隔符，证明不了的位置是未知槽）和参数里每个字面量各自的文本。
		const literals: string[] = [];
		const walk = (n: ts.Node) => {
			if (
				ts.isStringLiteralLike(n) ||
				ts.isTemplateHead(n) ||
				ts.isTemplateMiddle(n) ||
				ts.isTemplateTail(n)
			) {
				literals.push(n.text);
			}
			ts.forEachChild(n, walk);
		};
		walk(a);
		const seen = new Set<string>();
		for (const text of [textOf(a), literals.join(" ")]) {
			const hit = textHit(text);
			if (hit && !seen.has(hit.kind)) {
				seen.add(hit.kind);
				add(sf, node, "red", `${name}(…) 的${hit.why}`, true);
			}
		}
		// 第二步：closedSql 失败的片段才去比放行表（放行只放行「无法证明」，不放行文本命中）。
		if (list.length > 0) {
			for (const f of list) {
				pendingSql.push({
					sf,
					node,
					fn: enclosingFn(node),
					file: relative(root, sf.fileName),
					text: f.node.getText().replace(/\s+/g, " "),
					why: `${name}(…) 的参数不是封闭形式的 SQL：${f.why}`,
				});
			}
		}
	}

	/** execute / query / unsafe 之外的 sql 模板和字符串：同样按连续重建的文本查「写 tasks.inputs」。 */
	function rawTextCheck(sf: ts.SourceFile, node: ts.Expression): void {
		if (ts.isTaggedTemplateExpression(node) && !isDrizzleSql(node.tag)) return;
		const inExecute = (() => {
			for (let n: ts.Node | undefined = node.parent; n && !ts.isStatement(n); n = n.parent) {
				if (
					ts.isCallExpression(n) &&
					/execute|run|raw/.test(n.expression.getText().split(".").pop() ?? "")
				) {
					return true;
				}
			}
			return false;
		})();
		if (inExecute) return;
		const text = textOf(node);
		const writeVerb = /\b(update|insert|merge|copy|upsert)\b/i.test(text);
		const hit = textHit(text);
		if (writeVerb && hit?.kind === "names") add(sf, node, "red", `sql 文本${hit.why}`, true);
	}

	function visit(sf: ts.SourceFile, node: ts.Node): void {
		if (ts.isCallExpression(node)) {
			let callee: ts.Expression = node.expression;
			while (
				ts.isNonNullExpression(callee) ||
				ts.isParenthesizedExpression(callee) ||
				ts.isAsExpression(callee)
			) {
				callee = callee.expression;
			}
			let method: string | undefined;
			let recv: ts.Expression | undefined;
			let dynamic = false;
			if (ts.isPropertyAccessExpression(callee)) {
				method = callee.name.text;
				recv = callee.expression;
			} else if (ts.isElementAccessExpression(callee)) {
				recv = callee.expression;
				if (ts.isStringLiteralLike(callee.argumentExpression))
					method = callee.argumentExpression.text;
				else dynamic = true;
			}
			if (recv && (dynamic || method === "update" || method === "insert")) {
				const rt = checker.getTypeAtLocation(recv);
				const looksDb = hasMethod(rt, "update") && hasMethod(rt, "insert");
				if (dynamic) {
					const touchesTable = node.arguments.some((a) => {
						const at = checker.getTypeAtLocation(a);
						return isAnyish(at) || tableNameOfType(at) !== null;
					});
					if (looksDb || touchesTable) add(sf, node, "red", "动态键调用写入方法，无法证明");
				} else if (looksDb && node.arguments.length === 1)
					analyseBuilder(sf, node, method as string);
			}
			if (ts.isPropertyAccessExpression(node.expression)) {
				const nm = node.expression.name.text;
				if (nm === "execute" || nm === "query" || nm === "unsafe") sqlSink(sf, node, nm);
			}
		}
		const plusChain =
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
			!(
				ts.isBinaryExpression(node.parent) &&
				node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
			);
		if (
			plusChain ||
			ts.isTaggedTemplateExpression(node) ||
			ts.isStringLiteralLike(node) ||
			ts.isTemplateExpression(node)
		) {
			const skipped =
				ts.isStringLiteralLike(node) &&
				(ts.isImportDeclaration(node.parent) ||
					ts.isExportDeclaration(node.parent) ||
					ts.isLiteralTypeNode(node.parent) ||
					(ts.isPropertyAssignment(node.parent) && node.parent.name === node) ||
					ts.isElementAccessExpression(node.parent));
			if (!skipped) rawTextCheck(sf, node);
		}
		ts.forEachChild(node, (c) => visit(sf, c));
	}

	for (const sf of program.getSourceFiles()) {
		if (!sf.fileName.startsWith(srcRoot)) continue;
		visit(sf, sf);
	}

	// 放行表（动态 SQL 的「无法证明」）：键是（文件、函数、被放行片段的完整源码文本、必须命中次数）。
	const groups = new Map<string, Pending[]>();
	for (const p of pendingSql) {
		const key = JSON.stringify([p.file, p.fn, p.text]);
		const list = groups.get(key) ?? [];
		list.push(p);
		groups.set(key, list);
	}
	const used = new Set<SqlAllowEntry>();
	for (const [key, list] of groups) {
		const [file, fn, text] = JSON.parse(key) as [string, string, string];
		const entry = SQL_ALLOW.find((e) => e.file === file && e.fn === fn && e.text === text);
		const first = list[0] as Pending;
		const at = loc(first.sf, first.node);
		if (entry) {
			used.add(entry);
			if (entry.count === list.length) {
				for (const p of list)
					findings.push({ at: loc(p.sf, p.node), fn, kind: "allow", why: p.why });
			} else {
				findings.push({
					at,
					fn,
					kind: "red",
					why: `放行项失效：命中次数不对（期望 ${entry.count}，实际 ${list.length}）：${text}。删除或更新这一项`,
				});
			}
		} else if (SQL_ALLOW.some((e) => e.file === file && e.fn === fn)) {
			for (const p of list) {
				findings.push({
					at: loc(p.sf, p.node),
					fn,
					kind: "red",
					why: `新增命中，没在放行表里：${text}`,
				});
			}
		} else {
			for (const p of list) findings.push({ at: loc(p.sf, p.node), fn, kind: "red", why: p.why });
		}
	}
	for (const e of SQL_ALLOW) {
		if (!used.has(e)) {
			findings.push({
				at: `${e.file}:0`,
				fn: e.fn,
				kind: "red",
				why: `放行项失效：文本对不上或没有命中：${e.text}。删除或更新这一项`,
			});
		}
	}
	return findings;
}
