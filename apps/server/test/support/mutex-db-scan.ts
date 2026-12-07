// 关键处理里数据库操作的检查（mutex-db-calls.test.ts）：用 TypeScript 的类型检查器按符号核，不看文本。
import { join, relative } from "node:path";
import ts from "typescript";
import type {
	Binding,
	Env,
	Finding,
	FnNode,
	Handle,
	Registries,
	Scan,
	Target,
	Walk,
} from "./mutex-db-model.js";
import {
	DB_FILE,
	DB_MEMBERS,
	EMPTY,
	ENGINE_TRANSACTION,
	LATER,
	MUTEX_FILE,
	POOL_MEMBERS,
	STORES,
	TIMERS,
	WAITS_FILE,
} from "./mutex-db-model.js";
import type { Project } from "./write-site-scan.js";

export function scanMutexDb(project: Project, root: string, registries: Registries): Scan {
	const { program, checker } = project;
	const srcRoot = `${join(root, "src")}/`;
	const sources = program.getSourceFiles().filter((sf) => sf.fileName.startsWith(srcRoot));
	const inSrc = (node: ts.Node) => node.getSourceFile().fileName.startsWith(srcRoot);
	const fileOf = (node: ts.Node) => relative(root, node.getSourceFile().fileName);
	const lineOf = (node: ts.Node) =>
		node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
	const loc = (node: ts.Node) => `${fileOf(node)}:${lineOf(node)}`;
	const each = (visitor: (node: ts.Node) => void) => {
		const go = (node: ts.Node) => {
			visitor(node);
			ts.forEachChild(node, go);
		};
		for (const sf of sources) go(sf);
	};

	const sourceAt = (path: string): ts.SourceFile => {
		const sf = program.getSourceFile(join(root, path));
		if (!sf) throw new Error(`找不到 ${path}`);
		return sf;
	};
	const find = <T extends ts.Node>(at: ts.Node, test: (n: ts.Node) => n is T, name: string): T => {
		let hit: T | undefined;
		const go = (n: ts.Node) => {
			if (!hit && test(n) && (n as { name?: ts.Node }).name?.getText() === name) hit = n;
			ts.forEachChild(n, go);
		};
		go(at);
		if (!hit) throw new Error(`${fileOf(at)} 里找不到 ${name}`);
		return hit;
	};

	const mutexRun = find(
		find(sourceAt(MUTEX_FILE), ts.isClassDeclaration, "Mutex"),
		ts.isMethodDeclaration,
		"run",
	);
	const engineTx = find(sourceAt(WAITS_FILE), ts.isFunctionDeclaration, "engineTransaction");
	const dbFile = sourceAt(DB_FILE);
	const dbType = checker.getTypeFromTypeNode(find(dbFile, ts.isTypeAliasDeclaration, "Db").type);
	const poolMember = find(
		find(dbFile, ts.isInterfaceDeclaration, "Database"),
		ts.isPropertySignature,
		"pool",
	);
	const poolType = checker.getTypeFromTypeNode(poolMember.type as ts.TypeNode);

	const parts = (t: ts.Type) => (t.isUnion() ? t.types : [t]);
	const isAny = (t: ts.Type) => (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
	const isDbType = (t: ts.Type) =>
		parts(t).some(
			(p) =>
				!isAny(p) &&
				checker.isTypeAssignableTo(p, dbType) &&
				!checker.getPropertyOfType(p, "rollback"),
		);
	const isPoolType = (t: ts.Type) =>
		parts(t).some((p) => !isAny(p) && checker.isTypeAssignableTo(p, poolType));
	const isFnType = (t: ts.Type) => parts(t).some((p) => p.getCallSignatures().length > 0);
	const isNothing = (t: ts.Type) =>
		parts(t).every(
			(p) => (p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) !== 0,
		);
	const isPromise = (t: ts.Type) =>
		parts(t).some((p) => !isAny(p) && checker.getPropertyOfType(p, "then") !== undefined);

	const unwrap = (input: ts.Expression): ts.Expression => {
		let e = input;
		while (
			ts.isParenthesizedExpression(e) ||
			ts.isNonNullExpression(e) ||
			ts.isAsExpression(e) ||
			ts.isSatisfiesExpression(e) ||
			ts.isTypeAssertionExpression(e)
		) {
			e = e.expression;
		}
		return e;
	};
	const isFnWithBody = (n: ts.Node): n is FnNode =>
		(ts.isFunctionDeclaration(n) ||
			ts.isMethodDeclaration(n) ||
			ts.isConstructorDeclaration(n) ||
			ts.isGetAccessorDeclaration(n) ||
			ts.isSetAccessorDeclaration(n) ||
			ts.isArrowFunction(n) ||
			ts.isFunctionExpression(n)) &&
		n.body !== undefined;
	const encloses = (outer: ts.Node, inner: ts.Node) => {
		for (let n: ts.Node | undefined = inner; n; n = n.parent) if (n === outer) return true;
		return false;
	};

	// ---- 名字 ----
	/** 一个对象字面量叫什么（赋给的变量或字段）。 */
	const objectName = (obj: ts.Node): string => {
		const p = obj.parent;
		if (ts.isVariableDeclaration(p)) return p.name.getText();
		if (ts.isPropertyDeclaration(p)) return `${ownerName(p.parent)}.${p.name.getText()}`;
		if (ts.isPropertyAssignment(p)) return `${objectName(p.parent)}.${p.name.getText()}`;
		return "{}";
	};
	const ownerName = (n: ts.Node): string =>
		ts.isClassLike(n)
			? (n.name?.text ?? "<类>")
			: ts.isObjectLiteralExpression(n)
				? objectName(n)
				: "?";
	/** 有名字的函数：函数声明、方法、构造、赋给变量或字段的函数。 */
	const named = (n: ts.Node): boolean => {
		if (!isFnWithBody(n)) return false;
		if (!(ts.isArrowFunction(n) || ts.isFunctionExpression(n))) return true;
		const p = n.parent;
		return (
			(ts.isVariableDeclaration(p) && p.initializer === n) ||
			ts.isPropertyDeclaration(p) ||
			ts.isPropertyAssignment(p)
		);
	};
	/** 包着这个节点的最近的有名函数（匿名回调往外找）。 */
	const outerFn = (node: ts.Node): ts.Node | undefined => {
		for (let n = node.parent; n; n = n.parent) if (named(n)) return n;
		return undefined;
	};
	/** 函数的名字：`类.方法`、函数名、变量名；匿名的写所在的有名函数和行号。 */
	const fnName = (fn: ts.Node): string => {
		if (ts.isFunctionDeclaration(fn)) return fn.name?.text ?? "default";
		if (ts.isMethodDeclaration(fn) || ts.isGetAccessor(fn) || ts.isSetAccessor(fn)) {
			return `${ownerName(fn.parent)}.${fn.name.getText()}`;
		}
		if (ts.isConstructorDeclaration(fn)) return `${ownerName(fn.parent)}.constructor`;
		const p = fn.parent;
		if (ts.isVariableDeclaration(p) && p.initializer === fn) return p.name.getText();
		if (ts.isPropertyDeclaration(p)) return `${ownerName(p.parent)}.${p.name.getText()}`;
		if (ts.isPropertyAssignment(p)) return `${objectName(p.parent)}.${p.name.getText()}`;
		const outer = outerFn(fn);
		return `${outer ? fnName(outer) : "<顶层>"}:匿名@${lineOf(fn)}`;
	};
	const fnKey = (fn: ts.Node) => `${fileOf(fn)}:${fnName(fn)}`;
	const outerKey = (node: ts.Node) => {
		const fn = outerFn(node);
		return `${fileOf(node)}:${fn ? fnName(fn) : "<顶层>"}`;
	};
	/** 一个类型字面量叫什么（类型别名、或者它所在的参数、字段）。 */
	const typeLiteralName = (lit: ts.Node): string => {
		let n = lit.parent;
		while (
			ts.isIntersectionTypeNode(n) ||
			ts.isUnionTypeNode(n) ||
			ts.isParenthesizedTypeNode(n) ||
			ts.isTypeReferenceNode(n) ||
			ts.isArrayTypeNode(n)
		) {
			n = n.parent;
		}
		if (ts.isTypeAliasDeclaration(n)) return n.name.text;
		if (ts.isParameter(n)) return `${fnName(n.parent)}(${n.name.getText()})`;
		if (ts.isPropertySignature(n) || ts.isPropertyDeclaration(n)) return qualified(n);
		return "{}";
	};
	/** 一个声明的限定名：`类型.成员`、`函数(参数)`。 */
	const qualified = (n: ts.Node): string => {
		const own = (n as { name?: ts.Node }).name?.getText() ?? "?";
		if (ts.isParameter(n)) return `${fnName(n.parent)}(${own})`;
		const c = n.parent;
		if (ts.isInterfaceDeclaration(c) || ts.isClassLike(c))
			return `${c.name?.text ?? "<类>"}.${own}`;
		if (ts.isTypeLiteralNode(c)) return `${typeLiteralName(c)}.${own}`;
		if (ts.isObjectLiteralExpression(c)) return `${objectName(c)}.${own}`;
		return own;
	};
	const NAMED_DECL = (n: ts.Node) =>
		ts.isPropertySignature(n) ||
		ts.isMethodSignature(n) ||
		ts.isParameter(n) ||
		ts.isPropertyDeclaration(n) ||
		ts.isVariableDeclaration(n) ||
		ts.isTypeAliasDeclaration(n) ||
		ts.isBindingElement(n) ||
		ts.isPropertyAssignment(n);
	/** 解析不到实现的调用的登记键：从声明往外找到有名字的那一层。 */
	const memberKey = (decl: ts.Node): string => {
		let n: ts.Node | undefined = decl;
		while (n && !NAMED_DECL(n)) n = n.parent;
		return n ? `${fileOf(n)}:${qualified(n)}` : `${loc(decl)}:${decl.getText().slice(0, 60)}`;
	};

	// ---- 符号和索引 ----
	const symbolAt = (node: ts.Node): ts.Symbol | undefined => {
		let sym = checker.getSymbolAtLocation(node);
		if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
		return sym;
	};
	const symbolDecl = (expr: ts.Expression): ts.Declaration | undefined => {
		const e = unwrap(expr);
		const sym = symbolAt(ts.isPropertyAccessExpression(e) ? e.name : e);
		return sym?.valueDeclaration ?? sym?.declarations?.[0];
	};
	let built:
		| {
				idents: Map<string, ts.Identifier[]>;
				access: Map<string, ts.PropertyAccessExpression[]>;
				members: Map<string, ts.Node[]>;
		  }
		| undefined;
	const index = () => {
		if (built) return built;
		const idents = new Map<string, ts.Identifier[]>();
		const access = new Map<string, ts.PropertyAccessExpression[]>();
		const members = new Map<string, ts.Node[]>();
		const add = <V>(map: Map<string, V[]>, k: string, v: V) => {
			const list = map.get(k);
			if (list) list.push(v);
			else map.set(k, [v]);
		};
		each((node) => {
			if (ts.isIdentifier(node)) add(idents, node.text, node);
			else if (ts.isPropertyAccessExpression(node)) add(access, node.name.text, node);
			if (
				(ts.isMethodDeclaration(node) ||
					ts.isPropertyDeclaration(node) ||
					ts.isPropertyAssignment(node) ||
					ts.isShorthandPropertyAssignment(node)) &&
				(ts.isClassLike(node.parent) || ts.isObjectLiteralExpression(node.parent))
			) {
				add(members, node.name.getText(), node);
			}
		});
		built = { idents, access, members };
		return built;
	};
	/** 类的实例类型；对象字面量的类型和它要赋给的类型（字面量本身带着多余属性检查）。 */
	const ownerTypes = (owner: ts.Node): ts.Type[] => {
		if (ts.isClassLike(owner)) {
			const sym = owner.name && symbolAt(owner.name);
			return sym ? [checker.getDeclaredTypeOfSymbol(sym)] : [];
		}
		if (!ts.isObjectLiteralExpression(owner)) return [];
		const contextual = checker.getContextualType(owner);
		return [checker.getTypeAtLocation(owner), ...(contextual ? [contextual] : [])].filter(
			(t) => !isAny(t),
		);
	};
	/** 类型是 any 的不算：赋给 any、从 any 上取成员的，到处都是，算上就找不出实现、找不全调用方。 */
	const ownedBy = (owner: ts.Node, target: ts.Type) =>
		!isAny(target) && ownerTypes(owner).some((t) => checker.isTypeAssignableTo(t, target));
	/** 接收者的类型；`this` 换成它所在的类。 */
	const receiverType = (e: ts.Expression): ts.Type => {
		const t = checker.getTypeAtLocation(e);
		return t.isTypeParameter() ? (checker.getBaseConstraintOfType(t) ?? t) : t;
	};

	// ---- 解析调用 ----
	/** 重载的签名换成带函数体的实现。 */
	const implOf = (decl: ts.Node): FnNode | undefined => {
		if (isFnWithBody(decl)) return decl;
		if (!(ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) || !decl.name) {
			return undefined;
		}
		return symbolAt(decl.name)?.declarations?.find(isFnWithBody);
	};
	const paramOf = (expr: ts.Expression): ts.ParameterDeclaration | undefined => {
		const e = unwrap(expr);
		if (!ts.isIdentifier(e)) return undefined;
		const decl = symbolDecl(e);
		return decl && ts.isParameter(decl) && ts.isIdentifier(decl.name) ? decl : undefined;
	};
	const branches = (e: ts.Expression): ts.Expression[] | undefined => {
		if (ts.isConditionalExpression(e)) return [e.whenTrue, e.whenFalse];
		if (
			ts.isBinaryExpression(e) &&
			[
				ts.SyntaxKind.QuestionQuestionToken,
				ts.SyntaxKind.BarBarToken,
				ts.SyntaxKind.AmpersandAmpersandToken,
			].includes(e.operatorToken.kind)
		) {
			return [e.left, e.right];
		}
		return undefined;
	};
	const memberTarget = (decl: ts.Node, param?: ts.ParameterDeclaration): Target => ({
		kind: "member",
		key: memberKey(decl),
		decl,
		param,
	});
	/** 一个表达式作为函数值时可能是哪些函数。 */
	const targetsOfValue = (input: ts.Expression, env: Env, depth = 0): Target[] => {
		const e = unwrap(input);
		if (isFnWithBody(e)) return [{ kind: "fn", node: e, env }];
		const split = branches(e);
		if (split) return split.flatMap((b) => targetsOfValue(b, env, depth));
		if (isNothing(checker.getTypeAtLocation(e))) return [];
		if (ts.isCallExpression(e) && depth < 8) return returned(e, env, depth + 1);
		const param = paramOf(e);
		if (param) {
			const bound = env.get(param);
			if (!bound) return [memberTarget(param, param)];
			if (!bound.value) return [];
			// 往上追得太深还没追到：来源不明，按没登记处理。
			if (depth >= 8) return [memberTarget(param)];
			return targetsOfValue(bound.value.expr, bound.value.env, depth + 1);
		}
		const decl = symbolDecl(e);
		if (!decl) return [{ kind: "member", key: `${loc(e)}:${e.getText()}` }];
		if (!inSrc(decl)) return [{ kind: "lib" }];
		const impl = implOf(decl);
		if (impl) return [{ kind: "fn", node: impl, env }];
		if (depth < 8 && ts.isVariableDeclaration(decl)) {
			const values = valuesOf(decl);
			if (values) return values.flatMap((v) => targetsOfValue(v, env, depth + 1));
		}
		if (depth < 8 && ts.isPropertyAssignment(decl)) {
			return targetsOfValue(decl.initializer, env, depth + 1);
		}
		return [memberTarget(decl)];
	};
	/** 数组字面量的元素（常量、条件表达式往里找）；找不到返回 undefined。 */
	const elementsOf = (input: ts.Expression, depth = 0): ts.Expression[] | undefined => {
		const e = unwrap(input);
		if (ts.isArrayLiteralExpression(e)) {
			return e.elements.every((x) => !ts.isSpreadElement(x)) ? [...e.elements] : undefined;
		}
		const split = branches(e);
		if (split) {
			const all = split.map((b) => elementsOf(b, depth));
			return all.every((x) => x !== undefined) ? all.flat() : undefined;
		}
		const decl = ts.isIdentifier(e) ? symbolDecl(e) : undefined;
		if (decl && ts.isVariableDeclaration(decl) && depth < 8) {
			const values = valuesOf(decl);
			const all = values?.map((v) => elementsOf(v, depth + 1));
			return all?.every((x) => x !== undefined) ? all.flat() : undefined;
		}
		return undefined;
	};
	/** 变量可能拿到的值：初值和之后每一次赋值；for…of 的变量是数组的元素。找不全返回 undefined。 */
	const valuesOf = (decl: ts.VariableDeclaration): ts.Expression[] | undefined => {
		if (!ts.isIdentifier(decl.name)) return undefined;
		const list = decl.parent;
		if (ts.isVariableDeclarationList(list) && ts.isForOfStatement(list.parent)) {
			return elementsOf(list.parent.expression);
		}
		const values = decl.initializer ? [decl.initializer] : [];
		if (!(list.flags & ts.NodeFlags.Const)) {
			const sym = symbolAt(decl.name);
			for (const ref of index().idents.get(decl.name.text) ?? []) {
				const p = ref.parent;
				if (
					ts.isBinaryExpression(p) &&
					p.left === ref &&
					p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
					symbolAt(ref) === sym
				) {
					values.push(p.right);
				}
			}
		}
		return values.length > 0 ? values : undefined;
	};
	/** 一次调用返回的函数（工厂函数）：返回的函数看得见工厂的形参，形参按这次调用绑上。 */
	const returned = (call: ts.CallExpression, env: Env, depth: number): Target[] => {
		const out: Target[] = [];
		for (const t of targetsOfCall(call, env)) {
			if (t.kind === "member") out.push({ kind: "member", key: `${t.key}() 返回的函数` });
			// 库函数返回的函数（比如从 Map 里取出来的）来源不明，按没登记处理。
			if (t.kind === "lib")
				out.push({ kind: "member", key: `${outerKey(call)}:${call.getText().slice(0, 60)}` });
			if (t.kind !== "fn") continue;
			const inner = bind(t.node, call.arguments, env, t.env);
			const body = t.node.body;
			if (!body) continue;
			if (!ts.isBlock(body)) {
				out.push(...targetsOfValue(body as ts.Expression, inner, depth));
				continue;
			}
			const collect = (n: ts.Node) => {
				if (isFnWithBody(n)) return;
				if (ts.isReturnStatement(n) && n.expression) {
					out.push(...targetsOfValue(n.expression, inner, depth));
				}
				ts.forEachChild(n, collect);
			};
			collect(body);
		}
		return out;
	};
	/** 一次调用可能进到哪些函数。 */
	const targetsOfCall = (call: ts.CallExpression | ts.NewExpression, env: Env): Target[] => {
		const callee = unwrap(call.expression);
		if (branches(callee) || paramOf(callee)) return targetsOfValue(callee, env);
		const decl = checker.getResolvedSignature(call)?.declaration;
		if (decl && !ts.isJSDocSignature(decl)) {
			if (!inSrc(decl)) {
				// 签名在 src 外：库里的函数算库；src 里存下来的、没有自己声明的函数值，按它的来源查。
				const fromLib = !ts.isCallExpression(call) || callee.kind === ts.SyntaxKind.SuperKeyword;
				const own = fromLib ? undefined : symbolDecl(callee);
				const known = fromLib || (own && (!inSrc(own) || ts.isClassLike(own)));
				return known ? [{ kind: "lib" }] : targetsOfValue(callee, env);
			}
			if (ts.isClassLike(decl)) return [{ kind: "class", node: decl }];
			const impl = implOf(decl);
			if (impl) return [{ kind: "fn", node: impl, env }];
			const own = symbolDecl(callee);
			if (own && ts.isVariableDeclaration(own) && valuesOf(own)) return targetsOfValue(callee, env);
			const byName = own && !(ts.isVariableDeclaration(own) || ts.isBindingElement(own));
			return [memberTarget(byName ? own : decl)];
		}
		if (ts.isNewExpression(call)) {
			const cls = symbolDecl(callee);
			if (cls && !inSrc(cls)) return [{ kind: "lib" }];
			if (cls && ts.isClassLike(cls)) return [{ kind: "class", node: cls }];
		}
		return targetsOfValue(callee, env);
	};
	/**
	 * 接口成员在 src 里的实现：名字相同、所在的类或对象字面量的类型能赋给这个接口。展开运算符拼出来的对象、
	 * 测试里给的实现找不到；一个都找不到返回 undefined。
	 */
	const implsOf = (decl: ts.Node | undefined): Target[] | undefined => {
		if (!decl || !(ts.isPropertySignature(decl) || ts.isMethodSignature(decl))) return undefined;
		const c = decl.parent;
		let iface: ts.Type | undefined;
		if (ts.isInterfaceDeclaration(c)) {
			const sym = symbolAt(c.name);
			iface = sym && checker.getDeclaredTypeOfSymbol(sym);
		} else if (ts.isTypeLiteralNode(c)) iface = checker.getTypeFromTypeNode(c);
		if (!iface) return undefined;
		const out: Target[] = [];
		for (const cand of index().members.get(decl.name.getText()) ?? []) {
			if (!ownedBy(cand.parent, iface)) continue;
			if (ts.isMethodDeclaration(cand)) {
				const impl = implOf(cand);
				if (impl) out.push({ kind: "fn", node: impl, env: EMPTY });
			} else if (ts.isShorthandPropertyAssignment(cand)) {
				const sym = checker.getShorthandAssignmentValueSymbol(cand);
				const value = sym?.valueDeclaration;
				if (value && isFnWithBody(value)) out.push({ kind: "fn", node: value, env: EMPTY });
				else if (value && ts.isVariableDeclaration(value) && valuesOf(value)) {
					out.push(...(valuesOf(value) ?? []).flatMap((v) => targetsOfValue(v, EMPTY)));
				} else out.push(memberTarget(value ?? cand));
			} else if (
				(ts.isPropertyAssignment(cand) || ts.isPropertyDeclaration(cand)) &&
				cand.initializer
			) {
				out.push(...targetsOfValue(cand.initializer, EMPTY));
			}
		}
		return out.length > 0 ? out : undefined;
	};
	/** 这个函数在 src 里的全部调用；被当作值用了（找不全）返回那个地方。 */
	const callersOf = (fn: FnNode): ts.CallExpression[] | ts.Node | undefined => {
		const { idents, access } = index();
		const sites: ts.CallExpression[] = [];
		const p = fn.parent;
		const asCallee = (callee: ts.Node) =>
			ts.isCallExpression(callee.parent) && callee.parent.expression === callee
				? callee.parent
				: undefined;
		const nameNode = ts.isFunctionDeclaration(fn)
			? fn.name
			: ts.isVariableDeclaration(p) && p.initializer === fn && ts.isIdentifier(p.name)
				? p.name
				: undefined;
		if (nameNode) {
			const sym = symbolAt(nameNode);
			for (const ref of idents.get(nameNode.text) ?? []) {
				if (ref === nameNode || symbolAt(ref) !== sym) continue;
				const rp = ref.parent;
				if (ts.isImportSpecifier(rp) || ts.isExportSpecifier(rp) || ts.isImportClause(rp)) continue;
				const site = asCallee(ts.isPropertyAccessExpression(rp) && rp.name === ref ? rp : ref);
				if (!site) return ref;
				sites.push(site);
			}
			return sites;
		}
		const member = ts.isMethodDeclaration(fn)
			? fn
			: (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === fn
				? p
				: undefined;
		if (!member || ownerTypes(member.parent).length === 0) return undefined;
		const name = member.name.getText();
		for (const pa of access.get(name) ?? []) {
			const recv = receiverType(pa.expression);
			// 接收者的类型里得有这个成员（只有索引签名的，比如 Record<string, unknown>，不算）。
			if (!name.startsWith("#") && !checker.getPropertyOfType(recv, name)) continue;
			if (!ownedBy(member.parent, recv)) continue;
			const site = asCallee(pa);
			if (!site) return pa;
			sites.push(site);
		}
		return sites;
	};
	const isMutexRun = (t: Target) => t.kind === "fn" && t.node === mutexRun;
	const isEngineTx = (t: Target) => t.kind === "fn" && t.node === engineTx;

	// ---- 数据库句柄 ----
	/** 这个表达式是哪种数据库句柄：形参按这条路径上传进来的值算，别的按类型算。 */
	const handleOf = (expr: ts.Expression, env: Env): Handle => {
		const param = paramOf(expr);
		const bound = param && env.get(param);
		if (bound) return bound.handle;
		const t = checker.getTypeAtLocation(expr);
		return isDbType(t) ? "db" : isPoolType(t) ? "pool" : "other";
	};
	/** 把调用的实参绑到被调函数的形参上；没传的按默认值（在被调函数里算）。 */
	const bind = (fn: FnNode, args: readonly ts.Expression[], argEnv: Env, base: Env): Env => {
		const next = new Map(base);
		for (const [i, p] of fn.parameters.entries()) {
			if (p.dotDotDotToken || !ts.isIdentifier(p.name)) continue;
			const arg = args[i];
			if (arg && ts.isSpreadElement(arg)) break;
			if (arg) next.set(p, { handle: handleOf(arg, argEnv), value: { expr: arg, env: argEnv } });
			else if (p.initializer) {
				next.set(p, {
					handle: handleOf(p.initializer, next),
					value: { expr: p.initializer, env: next },
				});
			} else next.set(p, { handle: "other" });
		}
		return next;
	};
	/** 形参收到的值顺着形参往上找到的那个表达式。 */
	const origin = (b: Binding | undefined): ts.Expression | undefined => {
		let v = b?.value;
		for (let depth = 0; v && depth < 8; depth++) {
			const p = paramOf(v.expr);
			const up = p && v.env.get(p)?.value;
			if (!up) break;
			v = up;
		}
		return v && unwrap(v.expr);
	};
	/** 走过的（函数，这条路径上它看得见的形参收到的值）：只算数据库句柄和函数类型的形参。 */
	const signature = (fn: ts.Node, env: Env): string => {
		const out: string[] = [];
		for (let n: ts.Node | undefined = fn; n; n = n.parent) {
			if (!isFnWithBody(n)) continue;
			for (const p of n.parameters) {
				const t = checker.getTypeAtLocation(p);
				const b = env.get(p);
				if (isDbType(t) || isPoolType(t)) out.push(`${p.pos}:${b?.handle ?? "-"}`);
				if (isFnType(t)) {
					const v = origin(b);
					out.push(`${p.pos}:${b ? (v ? `${fileOf(v)}@${v.pos}` : "0") : "-"}`);
				}
			}
		}
		return out.join(",");
	};

	// ---- 往下走 ----
	const reds: Finding[] = [];
	const used = new Set<string>();
	const red = (w: Walk, node: ts.Node, why: string, path: string[]) => {
		const at = loc(node);
		if (!reds.some((f) => f.at === at && f.why === why)) {
			reds.push({ check: w.check, at, why, path });
		}
	};
	const memberRow = (key: string): string | undefined => {
		if (key in registries.members) return key;
		const dot = key.lastIndexOf(".");
		const wildcard = dot === -1 ? undefined : `${key.slice(0, dot)}.*`;
		return wildcard !== undefined && wildcard in registries.members ? wildcard : undefined;
	};
	/** 用到一行登记：理由是「提交之后另起」的，在关键处理里被 await 就报红。 */
	const use = (
		w: Walk,
		kind: keyof Registries,
		key: string,
		call: ts.Node | undefined,
		path: string[],
		later: boolean,
	) => {
		used.add(`${kind}:${key}`);
		const reason = registries[kind][key] ?? "";
		if (
			!later &&
			reason.startsWith(LATER) &&
			call &&
			(ts.isCallExpression(call) || ts.isNewExpression(call)) &&
			isPromise(checker.getTypeAtLocation(call))
		) {
			red(w, call, `登记为「${LATER}」的调用在这里被 await：${key}`, path);
		}
	};

	const walkFn = (fn: FnNode, path: string[], w: Walk, env: Env, call?: ts.Node): void => {
		const key = fnKey(fn);
		if (key in registries.functions) {
			use(w, "functions", key, call, path, false);
			return;
		}
		const sig = signature(fn, env);
		const seen = w.visited.get(fn) ?? new Set<string>();
		if (seen.has(sig)) return;
		seen.add(sig);
		w.visited.set(fn, seen);
		const next = named(fn) ? [...path, key] : path;
		// 排进待走的队列，不在这里递归：调用链很深时栈会用完。
		work.push(() => {
			if (ts.isConstructorDeclaration(fn)) fields(fn.parent, next, w, env);
			if (fn.body) visit(fn.body, next, w, env);
		});
	};
	const work: Array<() => void> = [];
	const drain = () => {
		for (let job = work.pop(); job; job = work.pop()) job();
	};
	/** 构造时会跑的字段初始化。 */
	const fields = (cls: ts.ClassLikeDeclaration, path: string[], w: Walk, env: Env): void => {
		if (w.visited.has(cls)) return;
		w.visited.set(cls, new Set());
		for (const m of cls.members) {
			if (
				ts.isPropertyDeclaration(m) &&
				m.initializer &&
				!(ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static)
			) {
				visit(m.initializer, path, w, env);
			}
		}
	};

	/** 正在展开实现的成员（实现又转给同一个成员时不再展开）。 */
	const expanding = new Set<string>();
	/** 解析不到实现的调用：有登记放行；找得到实现的往下走；没绑上的函数形参按调用方传的往下走；都不行报红。 */
	const member = (
		t: Extract<Target, { kind: "member" }>,
		node: ts.Node,
		path: string[],
		w: Walk,
		args: readonly ts.Expression[],
		env: Env,
	): void => {
		const row = memberRow(t.key);
		if (row) {
			use(w, "members", row, node, path, false);
			return;
		}
		if (expanding.has(t.key)) return;
		const impls = implsOf(t.decl);
		if (impls) {
			expanding.add(t.key);
			for (const impl of impls) {
				if (impl.kind === "fn")
					walkFn(impl.node, path, w, bind(impl.node, args, env, impl.env), node);
				else if (impl.kind === "member") member(impl, node, path, w, args, env);
			}
			expanding.delete(t.key);
			return;
		}
		if (t.param) {
			wrapped(t.param, node, path, w);
			return;
		}
		red(
			w,
			node,
			w.check === "mutex"
				? `解析不到实现的调用没有登记，无法证明不碰数据库：${t.key}`
				: `解析不到实现的调用没有登记，判不出够不够得着 Mutex.run：${t.key}`,
			path,
		);
	};
	/** 没绑上值的函数形参：它的值是调用方传的，按每个调用方传进来的往下走。 */
	const wrapped = (param: ts.ParameterDeclaration, node: ts.Node, path: string[], w: Walk) => {
		const fn = param.parent as FnNode;
		const i = fn.parameters.indexOf(param);
		const key = `${fnKey(fn)}#${i}`;
		if (w.wrapped.has(key)) return;
		w.wrapped.add(key);
		const sites = isFnWithBody(fn) ? callersOf(fn) : undefined;
		if (!Array.isArray(sites)) {
			const where = sites ? `（${loc(sites)} 当作值用了）` : "";
			red(
				w,
				node,
				`找不全 ${fnKey(fn)} 的调用方${where}，判不出形参 ${param.name.getText()} 是什么`,
				path,
			);
			return;
		}
		for (const site of sites) {
			const arg = site.arguments[i];
			if (!arg) continue;
			const label = [...path, `${loc(site)} ${outerKey(site)} 传进来的 ${param.name.getText()}`];
			const outer = paramOf(arg);
			if (outer && isFnWithBody(outer.parent) && encloses(outer.parent, site)) {
				wrapped(outer, site, label, w);
				continue;
			}
			for (const t of targetsOfValue(arg, EMPTY)) {
				if (t.kind === "fn") walkFn(t.node, label, w, t.env);
				else if (t.kind === "member") member(t, site, label, w, [], EMPTY);
			}
		}
	};

	/** 收下之后才调用、不等它的（`afterCommit.push`、定时器、`void`）：不往下走，直接调用的要登记。 */
	const deferred = (targets: Target[], node: ts.Node, path: string[], w: Walk): void => {
		for (const t of targets) {
			if (t.kind === "fn") {
				const key = fnKey(t.node);
				if (key in registries.functions) use(w, "functions", key, node, path, true);
				else red(w, node, `提交之后另起的调用没有登记：${key}`, path);
			} else if (t.kind === "member") {
				const row = memberRow(t.key);
				if (row) use(w, "members", row, node, path, true);
				else red(w, node, `提交之后另起的调用没有登记：${t.key}`, path);
			}
		}
	};
	/** 一段之后才跑的代码里直接调用的。 */
	const deferredBody = (node: ts.Node, path: string[], w: Walk, env: Env): void => {
		const body = isFnWithBody(node) ? (node.body as ts.Node) : node;
		const collect = (n: ts.Node) => {
			if (isFnWithBody(n) && n !== node) return;
			if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
				deferred(targetsOfCall(n, env), n, path, w);
			}
			ts.forEachChild(n, collect);
		};
		collect(body);
	};

	/** 交给库函数或解析不到实现的调用的函数值：可能马上被调用，往下走。 */
	const passedFns = (
		call: ts.CallExpression | ts.NewExpression,
		path: string[],
		w: Walk,
		env: Env,
	) => {
		for (const a of call.arguments ?? []) {
			const e = unwrap(a);
			if (isFnWithBody(e) || !(ts.isIdentifier(e) || ts.isPropertyAccessExpression(e))) continue;
			if (!isFnType(checker.getTypeAtLocation(e))) continue;
			for (const t of targetsOfValue(e, env)) {
				if (t.kind === "fn") walkFn(t.node, path, w, t.env, call);
				else if (t.kind === "member") member(t, call, path, w, [], env);
			}
		}
	};

	/** 处理一次调用；返回 true 表示子节点已经处理过。 */
	const onCall = (
		call: ts.CallExpression | ts.NewExpression,
		path: string[],
		w: Walk,
		env: Env,
	): boolean => {
		const targets = targetsOfCall(call, env);
		const args = call.arguments ?? [];
		const callee = unwrap(call.expression);
		const visitArgs = () => {
			for (const a of args) if (!isFnWithBody(unwrap(a))) visit(a, path, w, env);
		};
		if (targets.some(isMutexRun)) {
			const nested =
				w.check === "mutex" ? "关键处理里又进了 Mutex.run" : "事务的回调里够得着 Mutex.run";
			red(w, call, nested, path);
			return true;
		}
		if (targets.some(isEngineTx)) {
			use(w, "functions", ENGINE_TRANSACTION, undefined, path, false);
			visitArgs();
			// 回调的内容也按这一遍的规则检查。
			if (w.check === "mutex" && args[1]) {
				for (const t of targetsOfValue(args[1], env)) {
					if (t.kind === "fn") walkFn(t.node, path, w, t.env, call);
					else if (t.kind === "member") member(t, call, path, w, [], env);
				}
			}
			return true;
		}
		if (
			ts.isPropertyAccessExpression(callee) &&
			callee.name.text === "transaction" &&
			handleOf(callee.expression, env) === "db"
		) {
			// 不经统一入口开的事务：报红（关键处理里），回调是反向那一遍的起点。
			if (w.check === "mutex") visit(callee, path, w, env);
			visitArgs();
			return true;
		}
		const lib = targets.every((t) => t.kind === "lib");
		const timer = lib && ts.isIdentifier(callee) && TIMERS.has(callee.text);
		const store = lib && ts.isPropertyAccessExpression(callee) && STORES.has(callee.name.text);
		if (timer || store) {
			visit(callee, path, w, env);
			// 存进集合的函数：集合登记过才算提交之后另起。
			const holder = store ? symbolDecl(callee.expression) : undefined;
			const row = holder && memberRow(memberKey(holder));
			const keeps = args.some(
				(a) => isFnWithBody(unwrap(a)) || isFnType(checker.getTypeAtLocation(a)),
			);
			const why = `存下来的函数没有登记：${callee.getText().replace(/\s+/g, "")}`;
			if (row) use(w, "members", row, call, path, true);
			else if (store && keeps) red(w, call, why, path);
			for (const a of args) {
				const e = unwrap(a);
				if (isFnWithBody(e)) deferredBody(e, path, w, env);
				else if (timer && isFnType(checker.getTypeAtLocation(e))) {
					deferred(targetsOfValue(e, env), call, path, w);
				} else visit(a, path, w, env);
			}
			return true;
		}
		let opaque = false;
		for (const t of targets) {
			if (t.kind === "fn") walkFn(t.node, path, w, bind(t.node, args, env, t.env), call);
			else if (t.kind === "class") fields(t.node, path, w, env);
			else {
				opaque = true;
				if (t.kind === "member") member(t, call, path, w, args, env);
				const handed = args.some((a) => handleOf(a, env) !== "other");
				if (w.check === "mutex" && handed && !(t.kind === "member" && implsOf(t.decl))) {
					red(
						w,
						call,
						t.kind === "member"
							? `数据库句柄交给了解析不到实现的调用：${t.key}`
							: `数据库句柄交给了 src 之外的函数：${callee.getText()}`,
						path,
					);
				}
			}
		}
		if (opaque) passedFns(call, path, w, env);
		return false;
	};

	/** 直接向数据库要连接：Db 上的查询、事务，pg.Pool 上的 query、connect。 */
	const bare = (node: ts.Node, path: string[], w: Walk, env: Env): void => {
		if (ts.isPropertyAccessExpression(node)) {
			const name = node.name.text;
			const handle = handleOf(node.expression, env);
			const text = node.getText().replace(/\s+/g, "");
			if (DB_MEMBERS.has(name) && handle === "db") {
				red(w, node, `直接在 Db 上调用 ${text}：不经 engineTransaction`, path);
			} else if (POOL_MEMBERS.has(name) && handle === "pool") {
				red(w, node, `直接在 pg.Pool 上调用 ${text}：不经 engineTransaction`, path);
			} else if (
				(DB_MEMBERS.has(name) || POOL_MEMBERS.has(name)) &&
				isAny(checker.getTypeAtLocation(node.expression))
			) {
				red(w, node, `接收者的类型是 any，无法证明不碰数据库：${text}`, path);
			}
		} else if (ts.isElementAccessExpression(node) && handleOf(node.expression, env) !== "other") {
			red(w, node, `按下标取数据库句柄的成员：${node.getText()}`, path);
		} else if (
			ts.isVariableDeclaration(node) &&
			ts.isObjectBindingPattern(node.name) &&
			node.initializer &&
			handleOf(node.initializer, env) !== "other"
		) {
			red(w, node, `解构数据库句柄：${node.getText()}`, path);
		}
	};

	/** 这个函数字面量是一次能解析到 src 函数的调用的实参：被调用时（形参绑上）再走，这里不走。 */
	const argOfResolved = (fn: ts.Node, env: Env): boolean => {
		const p = fn.parent;
		if (!(ts.isCallExpression(p) || ts.isNewExpression(p))) return false;
		if (!(p.arguments ?? []).some((a) => unwrap(a) === fn)) return false;
		const targets = targetsOfCall(p, env);
		return (
			targets.length > 0 &&
			targets.every(
				(t) =>
					t.kind === "fn" ||
					t.kind === "class" ||
					(t.kind === "member" &&
						(memberRow(t.key) !== undefined || implsOf(t.decl) !== undefined)),
			)
		);
	};

	const visit = (node: ts.Node, path: string[], w: Walk, env: Env): void => {
		if (isFnWithBody(node)) {
			if (!argOfResolved(node, env)) walkFn(node, path, w, env);
			return;
		}
		if (ts.isVoidExpression(node)) {
			deferredBody(node.expression, path, w, env);
			return;
		}
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && onCall(node, path, w, env)) {
			return;
		}
		if (w.check === "mutex") bare(node, path, w, env);
		if (ts.isPropertyAccessExpression(node)) {
			const decl = symbolDecl(node);
			if (decl && inSrc(decl) && ts.isGetAccessorDeclaration(decl)) walkFn(decl, path, w, EMPTY);
		}
		ts.forEachChild(node, (c) => visit(c, path, w, env));
	};

	// ---- 第一遍：每个 Mutex.run 的回调往下走 ----
	const roots: string[] = [];
	const mutexWalk: Walk = { check: "mutex", visited: new Map(), wrapped: new Set() };
	each((node) => {
		if (ts.isCallExpression(node) && targetsOfCall(node, EMPTY).some(isMutexRun)) {
			const key = outerKey(node);
			roots.push(`${loc(node)} ${key}`);
			if (key in registries.functions) {
				use(mutexWalk, "functions", key, undefined, [], false);
				return;
			}
			const [cb] = node.arguments;
			const label = [`${loc(node)} ${key} 的 Mutex.run`];
			for (const t of cb ? targetsOfValue(cb, EMPTY) : []) {
				if (t.kind === "fn") walkFn(t.node, label, mutexWalk, t.env);
				else if (t.kind === "member") member(t, node, label, mutexWalk, [], EMPTY);
			}
		} else if (
			ts.isPropertyAccessExpression(node) &&
			node.name.text === "run" &&
			symbolAt(node.name)?.declarations?.includes(mutexRun) &&
			!(ts.isCallExpression(node.parent) && node.parent.expression === node)
		) {
			red(mutexWalk, node, "Mutex.run 被当作值用了，找不到起点", []);
		}
	});

	drain();

	// ---- 第二遍（反向）：每个事务的回调往下走，找 Mutex.run ----
	const transactionRoots: string[] = [];
	const txWalk: Walk = { check: "transaction", visited: new Map(), wrapped: new Set() };
	each((node) => {
		if (!ts.isCallExpression(node) || outerKey(node) === ENGINE_TRANSACTION) return;
		const callee = unwrap(node.expression);
		let cb: ts.Expression | undefined;
		if (targetsOfCall(node, EMPTY).some(isEngineTx)) cb = node.arguments[1];
		else if (
			ts.isPropertyAccessExpression(callee) &&
			callee.name.text === "transaction" &&
			isDbType(checker.getTypeAtLocation(callee.expression))
		) {
			cb = node.arguments[0];
		}
		if (!cb) return;
		const key = outerKey(node);
		transactionRoots.push(`${loc(node)} ${key}`);
		const label = [`${loc(node)} ${key} 的事务`];
		for (const t of targetsOfValue(cb, EMPTY)) {
			if (t.kind === "fn") walkFn(t.node, label, txWalk, t.env);
			else if (t.kind === "member") member(t, node, label, txWalk, [], EMPTY);
		}
	});
	drain();

	const referencedIn = (file: string, name: string): string[] => {
		const decl = find(sourceAt(file), ts.isFunctionDeclaration, name);
		const target = decl.name && symbolAt(decl.name);
		const out: string[] = [];
		each((node) => {
			if (!ts.isIdentifier(node) || node === decl.name) return;
			const p = node.parent;
			if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p)) return;
			if (target && symbolAt(node) === target) out.push(outerKey(node));
		});
		return out;
	};

	return { reds, roots, transactionRoots, used, referencedIn };
}
