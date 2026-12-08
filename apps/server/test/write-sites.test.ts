// 写数据库时要先取得独占的地方都登记过（#1185）：新增一处、或者某个文件里的个数变了，这个测试就红，提示作者回来决定这一处归哪一类。
// 读源码的测试：数每个文件里（不算注释行）这类写法的行数，和下面的登记表对照；每一类另有各自的核对，见各个用例。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../src");

/** 每一类的做法。 */
const KINDS = {
	request: "请求里的写：事务的第一条语句是 `limitWriteLockWait`",
	inEngine: "引擎里的写：经 `engineTransaction`",
	background: "后台清理：自己的处理，放弃这一轮",
	startup: "启动时的迁移",
	inTransaction: "在上面某一类的事务里，不单独处理",
	unbounded: "不另外处理：持有的一方几条语句就结束",
	noWait: "不等：跳过被占着的行",
	enqueue: "运行通知入队：次序见 `src/feishu/feishu-queue.ts`",
} as const;
type Kind = keyof typeof KINDS;

/** 文件 → [行数, 类别]。 */
const REGISTRY: Record<string, [number, Kind]> = {
	"actions/task-actions.ts": [2, "unbounded"],
	"agents/agent-credentials.ts": [1, "request"],
	"agents/peer-tickets.ts": [2, "request"],
	"artifacts/artifact-store.ts": [1, "request"],
	"auth/accounts.ts": [1, "request"],
	"auth/tokens.ts": [1, "request"],
	"engine/dispatch-protocol.ts": [5, "inEngine"],
	"engine/dispatch-queue.ts": [1, "inEngine"],
	"engine/engine.ts": [5, "inEngine"],
	"engine/foreign-agent-tasks.ts": [1, "inEngine"],
	"engine/removed-nodes.ts": [1, "inEngine"],
	"feishu/feishu-queue.ts": [3, "enqueue"],
	"metrics/metric-retention.ts": [4, "background"],
	"metrics/task-metrics.ts": [1, "unbounded"],
	"orchestrations/orchestration-store.ts": [5, "request"],
	"packages/package-repository.ts": [2, "request"],
	"packages/session-builds.ts": [1, "noWait"],
	"pending-operations/pending-operations.ts": [4, "request"],
	"presets/preset-store.ts": [2, "request"],
	"projects/project-members.ts": [2, "request"],
	"retention/retention.ts": [2, "background"],
	"runs/trigger-admission.ts": [1, "inEngine"],
	"secrets/history-runs.ts": [1, "background"],
	"secrets/preset-secret-move.ts": [1, "startup"],
	"secrets/project-secrets.ts": [2, "request"],
	"secrets/version-secret-move.ts": [1, "startup"],
	"sessions/session-events.ts": [1, "unbounded"],
	"sessions/session-grants.ts": [3, "inTransaction"],
	"sessions/session-rows.ts": [1, "inTransaction"],
	"sessions/session-store.ts": [1, "request"],
};

const LOCK = /\.for\(|pg_advisory_xact_lock|lock table|for update|skip locked/i;
/** 事务的第一条语句：设置等待上限。 */
const LIMIT = /limitWriteLockWait|#?limitLockWait/;

/**
 * 请求里每一处取锁的站点（文件 :: 所在的函数）：
 * - `own`：它所在的事务，第一条语句就是设置等待上限；
 * - `callers`：站点在共享函数里，每个调用它的地方（`only` 限定哪些调用算，比如只算 `lock: true` 的）所在的事务都以设置等待上限开头；
 *   调用的地方又在别的共享函数里时，继续往上查它的调用方；
 * - `unbounded`：不设上限，写明原因。
 */
type Site = "own" | { callers: string; only?: RegExp } | { unbounded: string };
const REQUEST_SITES: Record<string, Site> = {
	"agents/agent-credentials.ts::issueDev": "own",
	"agents/peer-tickets.ts::rotatePeerKey": "own",
	"artifacts/artifact-store.ts::#save": "own",
	"auth/accounts.ts::#createFirstAdmin": "own",
	"auth/tokens.ts::#insert": "own",
	"orchestrations/orchestration-store.ts::archive": "own",
	"orchestrations/orchestration-store.ts::copy": "own",
	"orchestrations/orchestration-store.ts::restoreVersion": "own",
	"orchestrations/orchestration-store.ts::saveVersion": "own",
	"orchestrations/orchestration-store.ts::update": "own",
	"packages/package-repository.ts::rejectEquivalentVersion": { callers: "rejectEquivalentVersion" },
	"packages/package-repository.ts::rejectNameAcrossPublic": { callers: "rejectNameAcrossPublic" },
	"pending-operations/pending-operations.ts::#submit": "own",
	"pending-operations/pending-operations.ts::#finish": {
		unbounded: "原动作已经生效，结果必须记下",
	},
	"pending-operations/pending-operations.ts::#lockPending": { callers: "#lockPending" },
	"presets/preset-store.ts::findPreset": { callers: "findPreset", only: /lock:\s*true/ },
	"presets/preset-store.ts::lockedHead": { callers: "lockedHead" },
	"projects/project-members.ts::rename": "own",
	"projects/project-members.ts::lockProject": { callers: "lockProject" },
	"secrets/project-secrets.ts::lockSecrets": { callers: "lockSecrets" },
	"secrets/project-secrets.ts::delete": "own",
	"sessions/session-store.ts::setUseProjectSecrets": "own",
};

/** 共享函数再被别的共享函数调用时，可以继续往上查的函数名（再加限定的话只算符合的调用）。 */
const HOPS: Record<string, RegExp | undefined> = {
	lockRefs: undefined,
	copyPresets: undefined,
	"#checked": undefined,
	missing: /secrets\.missing\(/,
};

/**
 * 引擎里每一处取行的站点登记它对应的表；新增站点要回来填表名。
 */
const ENGINE_SITES: Record<string, string> = {
	"engine/dispatch-protocol.ts::expireTasks": "tasks",
	"engine/dispatch-protocol.ts::onOnline": "tasks",
	"engine/dispatch-protocol.ts::updateNow": "tasks",
	"engine/dispatch-protocol.ts::#resultTask": "tasks",
	"engine/dispatch-protocol.ts::#heartbeat": "tasks",
	"engine/dispatch-queue.ts::loadQueuedHead": "tasks",
	"engine/engine.ts::cancel": "runs",
	"engine/engine.ts::#cancelChain": "tasks",
	"engine/engine.ts::#stopSubflow": "chainInstances",
	"engine/engine.ts::#stopChain": "tasks",
	"engine/engine.ts::#settleStops": "tasks",
	"engine/foreign-agent-tasks.ts::failForeignAgentTasks": "tasks",
	"engine/removed-nodes.ts::failRemovedWaits": "tasks",
	"runs/trigger-admission.ts::createTriggerAdmission": "orchestrations",
};

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);
const linesOf = (file: string): string[] => readFileSync(join(SRC, file), "utf8").split("\n");

/** 不算注释行的源码行。 */
const codeLines = (path: string): string[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => !isComment(line));

const scanned = () =>
	Object.fromEntries(
		sourceFiles(SRC)
			.map((path) => [
				relative(SRC, path),
				codeLines(path).filter((line) => LOCK.test(line)).length,
			])
			.filter(([, count]) => (count as number) > 0),
	) as Record<string, number>;

const NOT_A_DECLARATION = /^\s*(if|for|while|switch|return|await|const|let|catch|else|throw)\b/;
/** 第 i 行所在的函数（方法）名：往上找最近的、缩进不超过一个制表符的声明行。 */
function ownerOf(lines: string[], i: number): string {
	for (let j = i; j >= 0; j--) {
		const line = lines[j] as string;
		if (isComment(line) || NOT_A_DECLARATION.test(line) || /;\s*$/.test(line)) continue;
		const m = line.match(
			/^\t?(?:export\s+)?(?:async\s+)?(?:function\s+)?(#?[A-Za-z_]\w*)\s*(?:<[^>]*>)?\(/,
		);
		if (m) return m[1] as string;
	}
	return "?";
}

const trees = new Map<string, ts.SourceFile>();
/** 文件的语法树（注释不在树里）。 */
function treeOf(file: string): ts.SourceFile {
	let tree = trees.get(file);
	if (!tree) {
		tree = ts.createSourceFile(
			file,
			readFileSync(join(SRC, file), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		trees.set(file, tree);
	}
	return tree;
}

/** 调用的是谁：`f(…)` 的 `f`，`a.b(…)` 的 `b`（私有方法带 `#`）。 */
const calleeName = (call: ts.CallExpression): string | undefined =>
	ts.isIdentifier(call.expression) || ts.isPrivateIdentifier(call.expression)
		? call.expression.text
		: ts.isPropertyAccessExpression(call.expression)
			? call.expression.name.text
			: undefined;

/** 按出现的先后列出 `root` 里的调用（先外层再里层；不进入嵌套的函数）。 */
function callsIn(root: ts.Node): ts.CallExpression[] {
	const found: ts.CallExpression[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isFunctionLike(node) && node !== root) return;
		if (ts.isCallExpression(node)) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}

/** 按出现的先后列出 `root` 里的全部调用（包括嵌套的回调里的）。 */
function allCalls(root: ts.Node): ts.CallExpression[] {
	const found: ts.CallExpression[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node)) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}

/**
 * 第 i 行所在的事务：返回事务回调里**真正被调用的第一个函数**（语法树里的第一个调用：注释、只是引用一下名字不算）；
 * 不在一个 `transaction(` 回调里返回 undefined；回调里没有调用时返回空串。
 */
function transactionHead(file: string, i: number): string | undefined {
	const tree = treeOf(file);
	const line = (linesOf(file)[i] as string).search(/\S/);
	const at = tree.getPositionOfLineAndCharacter(i, Math.max(line, 0));
	let callback: ts.Node | undefined;
	const visit = (node: ts.Node) => {
		if (at < node.getStart(tree) || at >= node.getEnd()) return;
		if (
			ts.isCallExpression(node) &&
			["transaction", "#transaction", "engineTransaction"].includes(calleeName(node) ?? "")
		) {
			const fn = node.arguments.find(
				(a) => ts.isFunctionLike(a) && at >= a.getStart(tree) && at < a.getEnd(),
			);
			if (fn) callback = fn;
		}
		ts.forEachChild(node, visit);
	};
	visit(tree);
	if (!callback) return undefined;
	const body = (callback as ts.FunctionLikeDeclaration).body;
	const first = body ? callsIn(body)[0] : undefined;
	return first ? (calleeName(first) ?? first.expression.getText(tree)) : "";
}

/** 调用 name 的地方：（文件、行号）；定义本身和注释不算。 */
function callSites(name: string, only?: RegExp): Array<[string, number]> {
	const call = new RegExp(`(?<![\\w#])${name.replace("#", "#?")}\\(`);
	const found: Array<[string, number]> = [];
	for (const path of sourceFiles(SRC)) {
		const file = relative(SRC, path);
		const lines = linesOf(file);
		lines.forEach((line, i) => {
			if (isComment(line) || !call.test(line)) return;
			if (
				/^\t?(?:export\s+)?(?:async\s+)?(?:function\s+)?#?[A-Za-z_]\w*\s*(?:<[^>]*>)?\(/.test(line)
			) {
				if (!NOT_A_DECLARATION.test(line) && !/;\s*$/.test(line)) return;
			}
			if (only && !only.test(line)) return;
			found.push([file, i]);
		});
	}
	return found;
}

/** 第 i 行的事务（或者它所在函数的每个调用方的事务）是以设置等待上限开头的；返回不合格的位置。 */
function unlimited(file: string, i: number, depth = 4): string[] {
	const lines = linesOf(file);
	const head = transactionHead(file, i);
	if (head !== undefined) return LIMIT.test(head) ? [] : [`${file}:${i + 1} 事务以「${head}」开头`];
	const owner = ownerOf(lines, i);
	if (owner === "?") return [`${file}:${i + 1} 找不到所在的函数`];
	if (!(owner in HOPS))
		return [`${file}:${i + 1} ${owner} 不在事务里，也没有登记为可以往上查的共享函数`];
	if (depth === 0) return [`${file}:${i + 1} 往上查了几层还没有到事务`];
	const callers = callSites(owner, HOPS[owner]);
	if (callers.length === 0) return [`${file}:${i + 1} ${owner} 没有调用方`];
	return callers.flatMap(([f, line]) => unlimited(f, line, depth - 1));
}

function lockSites(files: string[]): Map<string, Array<[string, number]>> {
	const sites = new Map<string, Array<[string, number]>>();
	for (const file of files) {
		const lines = linesOf(file);
		lines.forEach((line, i) => {
			if (isComment(line) || !LOCK.test(line)) return;
			const key = `${file}::${ownerOf(lines, i)}`;
			sites.set(key, [...(sites.get(key) ?? []), [file, i]]);
		});
	}
	return sites;
}

const filesOfKind = (kind: Kind) =>
	Object.entries(REGISTRY)
		.filter(([, [, k]]) => k === kind)
		.map(([file]) => file);

describe("取得独占的地方都登记过", () => {
	it("每个文件里的个数和登记表一致（新增或个数变了：回来决定归哪一类、改登记表）", () => {
		const found = scanned();
		const registered = Object.fromEntries(Object.entries(REGISTRY).map(([f, [n]]) => [f, n]));
		expect(found).toEqual(registered);
	});

	it("请求里的每一处站点都登记了，登记表里没有多余的", () => {
		const found = [...lockSites(filesOfKind("request")).keys()].sort();
		expect(found).toEqual(Object.keys(REQUEST_SITES).sort());
	});

	it("请求里的每一处：所在的事务（共享函数则是每个调用方的事务）一开始就设置限时", () => {
		const bad: string[] = [];
		for (const [key, places] of lockSites(filesOfKind("request"))) {
			const site = REQUEST_SITES[key];
			if (site === undefined || site === "own") {
				for (const [file, i] of places) {
					const head = transactionHead(file, i);
					if (head === undefined || !LIMIT.test(head)) bad.push(`${key} 的事务以「${head}」开头`);
				}
			} else if ("callers" in site) {
				const callers = callSites(site.callers, site.only);
				if (callers.length === 0) bad.push(`${key} 没有调用方`);
				for (const [file, i] of callers) bad.push(...unlimited(file, i));
			}
		}
		expect(bad).toEqual([]);
	});

	it("不设上限的站点只有登记过的几处，都写了原因", () => {
		const unbounded = Object.entries(REQUEST_SITES).filter(
			([, site]) => typeof site === "object" && "unbounded" in site,
		);
		expect(unbounded.map(([key]) => key)).toEqual([
			"pending-operations/pending-operations.ts::#finish",
		]);
		for (const [key, places] of lockSites(filesOfKind("request"))) {
			if (REQUEST_SITES[key] === undefined || typeof REQUEST_SITES[key] === "string") continue;
			if (!("unbounded" in (REQUEST_SITES[key] as object))) continue;
			for (const [file, i] of places) {
				expect(transactionHead(file, i), key).not.toMatch(LIMIT);
			}
		}
	});

	it("别的类别的文件不设请求里的等待上限", () => {
		for (const [file, [, kind]] of Object.entries(REGISTRY)) {
			if (kind === "request") continue;
			const uses = codeLines(join(SRC, file)).some((line) => LIMIT.test(line));
			expect(uses, `${file}（${KINDS[kind]}）`).toBe(false);
		}
	});

	it("引擎里的每一处写都登记了表", () => {
		const sites = lockSites(filesOfKind("inEngine"));
		const tables: Record<string, string> = {};
		for (const [key, places] of sites) {
			const [file, i] = places[0] as [string, number];
			const lines = linesOf(file);
			const around = lines.slice(Math.max(0, i - 15), i + 1).join("\n");
			const of = (lines[i] as string).match(/of:\s*(\w+)/)?.[1];
			const from = [...around.matchAll(/\.(?:from|update)\((\w+)\)/g)].pop()?.[1];
			tables[key] = of ?? from ?? "?";
		}
		// 触发准入在运行的引擎事务之外登记，一并核对。
		const admission = lockSites(["runs/trigger-admission.ts"]);
		for (const [key, places] of admission) {
			const [file, i] = places[0] as [string, number];
			const around = linesOf(file)
				.slice(Math.max(0, i - 15), i + 1)
				.join("\n");
			tables[key] = [...around.matchAll(/\.(?:from|update)\((\w+)\)/g)].pop()?.[1] ?? "?";
		}
		expect(tables).toEqual(ENGINE_SITES);
	});

	it("引擎里的每一处按登记的次序处理（缺了要检查的调用就红，不跳过）", () => {
		const tree = treeOf("engine/engine.ts");
		const method = (name: string): ts.MethodDeclaration => {
			let found: ts.MethodDeclaration | undefined;
			const visit = (node: ts.Node) => {
				if (ts.isMethodDeclaration(node) && node.name.getText(tree) === name) found = node;
				ts.forEachChild(node, visit);
			};
			visit(tree);
			if (!found) throw new Error(`engine.ts 里找不到 ${name}`);
			return found;
		};
		/** 方法里 `.from(表)…for("update")` 的调用。 */
		const lockOn = (owner: ts.MethodDeclaration, table: string) =>
			allCalls(owner).filter(
				(call) =>
					calleeName(call) === "for" &&
					call.arguments.length === 1 &&
					ts.isStringLiteralLike(call.arguments[0] as ts.Expression) &&
					(call.arguments[0] as ts.StringLiteral).text === "update" &&
					call.expression.getText(tree).includes(`.from(${table})`),
			);
		const checks: Array<{ owner: string; table: string; later: string }> = [
			{ owner: "cancel", table: "runs", later: "#cancelChain" },
			{ owner: "#stopSubflow", table: "chainInstances", later: "#stopChain" },
		];
		for (const { owner, table, later } of checks) {
			const m = method(owner);
			const locks = lockOn(m, table);
			const calls = allCalls(m).filter((call) => calleeName(call) === later);
			expect(locks.length, `${owner} 里取 ${table} 行的调用`).toBeGreaterThan(0);
			expect(calls.length, `${owner} 里对 ${later} 的调用`).toBeGreaterThan(0);
			for (const call of calls) {
				expect(call.getStart(tree), `${later} 在 ${owner} 取 ${table} 行之后`).toBeGreaterThan(
					(locks[0] as ts.CallExpression).getStart(tree),
				);
			}
		}
		const strong = Object.entries(ENGINE_SITES)
			.filter(([, table]) => table === "runs")
			.map(([key]) => key);
		expect(strong).toEqual(["engine/engine.ts::cancel"]);
	});

	it("运行通知入队只有两个调用方：任务通知和引擎的运行通知", () => {
		const callers = sourceFiles(SRC)
			.map(
				(path) =>
					[
						relative(SRC, path),
						codeLines(path).filter((l) => l.includes("enqueueFeishuMessage(")).length,
					] as const,
			)
			.filter(([file, n]) => n > 0 && file !== "feishu/feishu-queue.ts");
		expect(callers).toEqual([
			["feishu/engine-notifications.ts", 1],
			["feishu/task-notifications.ts", 1],
		]);
	});

	it("引擎的运行通知先处理所有引用的行，再入队", () => {
		const text = readFileSync(join(SRC, "feishu/engine-notifications.ts"), "utf8");
		const flush = text.indexOf("async #flush");
		expect(flush).toBeGreaterThan(0);
		const call = text.indexOf("enqueueFeishuMessage(savepoint");
		const rows = text.indexOf("lockReferencedRows(step.tx");
		expect(call).toBeGreaterThan(flush);
		expect(rows).toBeGreaterThan(flush);
		expect(rows).toBeLessThan(call);
		expect(text.indexOf("enqueueFeishuMessage(savepoint", call + 1)).toBe(-1);
	});

	it("次序：运行行在任务行之前；任务通知先处理引用的行，再入队", () => {
		const queue = readFileSync(join(SRC, "feishu/feishu-queue.ts"), "utf8");
		const runs = queue.indexOf(".from(runs)");
		const tasks = queue.indexOf(".from(tasks)");
		expect(runs).toBeGreaterThan(0);
		expect(tasks).toBeGreaterThan(runs);
		const notify = readFileSync(join(SRC, "feishu/task-notifications.ts"), "utf8");
		const limit = notify.indexOf("this.#limitLockWait(tx)");
		const rows = notify.indexOf("lockReferencedRows(tx");
		expect(limit).toBeGreaterThan(0);
		expect(rows).toBeGreaterThan(limit);
		expect(notify.indexOf("enqueueFeishuMessage(tx")).toBeGreaterThan(rows);
	});
});
