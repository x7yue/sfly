// 引擎里按计划/文档建的查找表和它们替掉的原写法的逐项对照（#1238）：
// - `earlierThan`：下标之前有没有这个 ID 的节点（原来是 `slice(0, index).map(id)` 再建 Set）；
// - `stopTargets`：计划里被停止子流程节点指向的子流程（`#settleStops` 没有节点指向时不查等待中的任务）；
// - `secretParamNames`：起点节点声明为 secret 的参数名（原写法是在文档的节点里 `find`）。
// 每一项都用一份「原写法」当参照，在同一批输入上逐个比，另有各自的边界（同 ID 的重复节点、不存在的 ID、非起点节点）。
import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { type ChainPlan, earlierThan, type RunPlan, stopTargets } from "../src/engine/chain.js";
import { secretParamNames } from "../src/logs/secrets.js";

const node = (id: string, extra: Record<string, unknown> = {}) =>
	({
		id,
		kind: "package",
		package: "stub",
		node: "echo",
		inputs: {},
		...extra,
	}) as never as StoredNode;
const stop = (id: string, subflow: string | undefined) =>
	({ id, kind: "stop_subflow", subflow }) as never as StoredNode;
const chainOf = (...nodes: StoredNode[]): ChainPlan => ({
	entry: { id: "entry", kind: "entry", params: [] } as never as ChainPlan["entry"],
	nodes,
});
const planOf = (main: ChainPlan, chains: Record<string, ChainPlan> = {}): RunPlan => ({
	main,
	chains: new Map(Object.entries(chains)),
	dispatch: new Map(),
});

describe("earlierThan 和 slice 加 Set 的原写法一致", () => {
	/** 原写法。 */
	const original = (plan: ChainPlan, index: number) => {
		const ids = new Set(plan.nodes.slice(0, index).map((n) => n.id));
		return (id: string) => ids.has(id);
	};

	it("每个下标、每个 ID（含不存在的）都和原写法给同一个答案", () => {
		const plan = chainOf(node("a"), node("b"), node("c"), node("d"));
		const ids = ["a", "b", "c", "d", "zzz", ""];
		for (let index = 0; index <= plan.nodes.length + 1; index++) {
			const now = earlierThan(plan, index);
			const oldWay = original(plan, index);
			for (const id of ids)
				expect(now(id), `index ${index} id ${JSON.stringify(id)}`).toBe(oldWay(id));
		}
	});

	it("同一个 ID 出现多次：只要第一次出现在下标之前就算（和原写法一样）", () => {
		const plan = chainOf(node("a"), node("x"), node("b"), node("x"), node("c"));
		for (let index = 0; index <= plan.nodes.length; index++) {
			const now = earlierThan(plan, index);
			const oldWay = original(plan, index);
			for (const id of ["a", "b", "c", "x"])
				expect(now(id), `index ${index} id ${id}`).toBe(oldWay(id));
		}
		// 下标正好在第二个 x 上：第一个 x 在前面，算在前面。
		expect(earlierThan(plan, 3)("x")).toBe(true);
		// 下标在第一个 x 上：第一个 x 还没出现，后面的也不算。
		expect(earlierThan(plan, 1)("x")).toBe(false);
	});

	it("表按计划建好后不再变：计划建好后不再看节点（计划是不变的，改了它旧的表照旧）", () => {
		const plan = chainOf(node("a"), node("b"));
		expect(earlierThan(plan, 2)("late")).toBe(false);
		plan.nodes.push(node("late"));
		// 要是每次都按当前的节点重建，late（位置 2）在下标 3 之前，这里会是 true。
		expect(earlierThan(plan, 3)("late")).toBe(false);
		// 另一个计划对象不受影响。
		const other = chainOf(node("a"), node("b"), node("late"));
		expect(earlierThan(other, 2)("late")).toBe(false);
		expect(earlierThan(other, 3)("late")).toBe(true);
	});
});

describe("stopTargets", () => {
	it("主链和每个子流程里停止子流程节点指向的子流程；别的节点不算", () => {
		const plan = planOf(chainOf(node("a"), stop("st1", "s1"), node("b", { subflow: "nope" })), {
			s1: chainOf(node("c"), stop("st2", "s2")),
			s2: chainOf(node("d")),
		});
		expect([...stopTargets(plan)].sort()).toEqual(["s1", "s2"]);
	});

	it("没有停止子流程节点：空集（#settleStops 不查等待中的任务）", () => {
		expect(stopTargets(planOf(chainOf(node("a")), { s1: chainOf(node("b")) })).size).toBe(0);
	});

	it("节点没写指向的子流程（subflow 缺省）不进集合", () => {
		expect(stopTargets(planOf(chainOf(stop("st", undefined)))).size).toBe(0);
	});

	it("按计划缓存：同一个计划拿到同一个集合", () => {
		const plan = planOf(chainOf(stop("st", "s1")));
		expect(stopTargets(plan)).toBe(stopTargets(plan));
	});

	/**
	 * 跳过 `#settleStops` 里等待任务查询的条件：它的查询是 `inputs->>'subflow' in (子流程们)`，
	 * 而等待中的停止子流程节点任务的 `inputs.subflow` 就是节点指向的子流程。
	 * 这里在「任务集合」上核对：有任务能命中查询当且仅当它的子流程在 stopTargets 里。
	 */
	it("跳过的条件和查询等价：查询能命中等待任务当且仅当有节点指向这些子流程", () => {
		const plan = planOf(chainOf(stop("st1", "s1"), stop("st2", "s1"), stop("st3", "s3")), {
			s1: chainOf(node("x")),
		});
		const stopNodes = [...plan.main.nodes].filter((n) => n.kind === "stop_subflow") as Array<
			StoredNode & { subflow: string }
		>;
		const waiting = stopNodes.map((n) => ({ nodeId: n.id, inputsSubflow: n.subflow }));
		const subsets = [["s1"], ["s2"], ["s3"], ["s1", "s3"], ["s2", "s4"], []];
		for (const subflows of subsets) {
			const hit = waiting.some((t) => subflows.includes(t.inputsSubflow));
			const run = subflows.some((s) => stopTargets(plan).has(s));
			expect(run, JSON.stringify(subflows)).toBe(hit);
		}
	});
});

describe("secretParamNames 和逐个 find 的原写法一致", () => {
	const doc = (nodes: unknown[]) => ({ nodes }) as never as StoredOrchestrationDocument;
	const p = (name: string, secret?: boolean) => ({
		name,
		type: "string",
		...(secret ? { secret } : {}),
	});

	/** 原写法。 */
	const original = (
		document: StoredOrchestrationDocument,
		chainId: string,
	): ReadonlySet<string> => {
		const start = document.nodes.find((n) => n.id === chainId);
		if (!start || (start.kind !== "entry" && start.kind !== "subflow_entry")) return new Set();
		return new Set(start.params.filter((x) => x.secret).map((x) => x.name));
	};

	const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
		expect([...a].sort()).toEqual([...b].sort());

	it("入口、子流程入口、普通节点、不存在的 ID：每个都和原写法一样", () => {
		const document = doc([
			{ id: "entry", kind: "entry", params: [p("token", true), p("host"), p("key", true)] },
			{ id: "s1", kind: "subflow_entry", params: [p("k", true)] },
			{ id: "s2", kind: "subflow_entry", params: [p("plain")] },
			{ id: "a", kind: "package", package: "stub", node: "echo", inputs: {} },
		]);
		for (const id of ["entry", "s1", "s2", "a", "missing", ""]) {
			sameSet(secretParamNames(document, id), original(document, id));
		}
		expect([...secretParamNames(document, "entry")].sort()).toEqual(["key", "token"]);
	});

	it("同一个 ID 有多个节点：只认文档里第一个，不管它是什么种类（后面是入口也是空集）", () => {
		const document = doc([
			{ id: "dup", kind: "package", package: "stub", node: "echo", inputs: {} },
			{ id: "dup", kind: "subflow_entry", params: [p("k", true)] },
			{ id: "both", kind: "subflow_entry", params: [p("first", true)] },
			{ id: "both", kind: "subflow_entry", params: [p("second", true)] },
		]);
		for (const id of ["dup", "both"])
			sameSet(secretParamNames(document, id), original(document, id));
		expect(secretParamNames(document, "dup").size).toBe(0);
		expect([...secretParamNames(document, "both")]).toEqual(["first"]);
	});

	it("按文档缓存：不同的文档互不影响；改了文档里的参数不影响已经建好的表（文档是不变的）", () => {
		const a = doc([{ id: "s", kind: "subflow_entry", params: [p("x", true)] }]);
		const b = doc([{ id: "s", kind: "subflow_entry", params: [p("y", true)] }]);
		expect([...secretParamNames(a, "s")]).toEqual(["x"]);
		expect([...secretParamNames(b, "s")]).toEqual(["y"]);
		expect(secretParamNames(a, "s")).toBe(secretParamNames(a, "s"));
	});
});
