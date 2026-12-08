// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
// 触发时就知道入口参数的链（knownParams）：文档变大时计算依然正常完成，结果不变。
import { nodeNameWithId, ResolveBudget } from "@sfly/orchestration";
import { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { planRun, type RunPlan } from "../src/engine/chain.js";
import {
	KNOWN_CHAINS_MAX,
	type KnownMeter,
	type KnownParams,
	knownParams,
	resolved,
} from "../src/runs/known-params.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";

const budget = () => new ResolveBudget(1_000_000);
const sub = (id: string): Node => ({ id, kind: "subflow_entry", name: id, params: [param("k")] });

function planOf(chains: Node[][], dispatch: Array<[string, string]>): RunPlan {
	const doc = orchestration(chains, dispatch);
	const planned = planRun(StoredOrchestrationDocument.parse(doc));
	if ("errors" in planned) throw new Error(planned.errors.join("；"));
	return planned;
}

function layered(layers: number, distinct: boolean): RunPlan {
	const chains: Node[][] = [
		[
			{ id: "entry", kind: "entry", params: [param("k")] },
			spawn("go", { k: "${{ params.k }}" }),
			echo("end"),
		],
	];
	const dispatch: Array<[string, string]> = [["go", "s1"]];
	for (let i = 1; i <= layers; i++) {
		const last = i === layers;
		chains.push([
			sub(`s${i}`),
			...(last
				? []
				: [
						spawn(`a${i}`, { k: distinct ? "${{ params.k }}x" : "${{ params.k }}" }),
						spawn(`b${i}`, { k: distinct ? "${{ params.k }}y" : "${{ params.k }}" }),
					]),
			echo(`p${i}`),
		]);
		if (!last) {
			dispatch.push([`a${i}`, `s${i + 1}`], [`b${i}`, `s${i + 1}`]);
		}
	}
	return planOf(chains, dispatch);
}

const measure = (plan: RunPlan, params: Record<string, unknown> = { k: "v" }) => {
	const meter: KnownMeter = { visits: 0 };
	const found = knownParams(plan, params, budget(), meter);
	return { found, visits: meter.visits };
};

describe("触发时入口参数的计算", () => {
	it("文档变大，计算依然正常完成", () => {
		const small = measure(layered(8, false));
		const large = measure(layered(16, false));
		expect(small.found.length).toBeLessThanOrEqual(2 * 8 + 1);
		expect(large.found.length).toBeLessThanOrEqual(2 * 16 + 1);
		expect(large.visits / small.visits).toBeLessThan(5);
	});

	it("文档稍变大，计算量变化很小", () => {
		const a = measure(layered(8, false)).visits;
		const b = measure(layered(9, false)).visits;
		expect(b / a).toBeLessThan(1.5);
	});

	it("取值很多的文档：链数和计算量都有上限", () => {
		const { found, visits } = measure(layered(20, true));
		expect(found.length).toBeLessThanOrEqual(KNOWN_CHAINS_MAX);
		expect(visits).toBeLessThanOrEqual(4 * KNOWN_CHAINS_MAX);
	});

	it("取值不多的小文档不受上限影响，各种情形都算到", () => {
		const { found } = measure(layered(6, true));
		expect(found.length).toBe(64);
	});
});

/** 另一种写法，用于对照。 */
function reference(plan: RunPlan, params: Record<string, unknown>): KnownParams[] {
	const found: KnownParams[] = [];
	const path = new Set([plan.main.entry.id]);
	const root: KnownParams = { chain: plan.main, params, source: "取自入口参数" };
	found.push(root);
	const stack: { known: KnownParams; at: number }[] = [{ known: root, at: 0 }];
	for (let top = stack[stack.length - 1]; top; top = stack[stack.length - 1]) {
		const node = top.known.chain.nodes[top.at++];
		if (node === undefined) {
			path.delete(top.known.chain.entry.id);
			stack.pop();
			continue;
		}
		if (node.kind !== "async") continue;
		const subflow = plan.chains.get(plan.dispatch.get(node.id) ?? "");
		if (!subflow || path.has(subflow.entry.id)) continue;
		const entries: [string, unknown][] = [];
		for (const decl of subflow.entry.params) {
			const value = Object.hasOwn(node.params, decl.name)
				? resolved(node.params[decl.name], top.known.params, budget())
				: (decl.default ?? null);
			if (value !== undefined) entries.push([decl.name, value]);
		}
		const next: KnownParams = {
			chain: subflow,
			params: Object.fromEntries(entries),
			source: `取自子流程的参数，由异步任务节点 ${nodeNameWithId(node)} 传入`,
		};
		found.push(next);
		path.add(subflow.entry.id);
		stack.push({ known: next, at: 0 });
	}
	return found;
}

const keyOf = (known: KnownParams) =>
	JSON.stringify([known.chain.entry.id, known.params, known.source]);

describe("结果与另一种写法一致", () => {
	// 各种调度关系下，各种（链、值、来源）和另一种写法的一样；先后次序不变。
	const cases: Array<[string, RunPlan]> = [
		["情形一", layered(1, false)],
		["情形二", layered(5, false)],
		["情形三", layered(5, true)],
		[
			"情形四",
			planOf(
				[
					[
						{ id: "entry", kind: "entry", params: [param("k")] },
						spawn("go", { k: "${{ params.k }}" }),
					],
					[sub("s1"), spawn("again", { k: "${{ params.k }}z" }), echo("p")],
				],
				[
					["go", "s1"],
					["again", "s1"],
				],
			),
		],
		[
			"情形五",
			planOf(
				[
					[
						{ id: "entry", kind: "entry", params: [param("k")] },
						spawn("go1", { k: "${{ params.k }}" }),
						spawn("go2", { k: "${{ params.k }}" }),
					],
					[sub("s1"), spawn("toS2", { k: "${{ params.k }}1" }), echo("p1")],
					[
						sub("s2"),
						spawn("toS1", { k: "${{ params.k }}2" }),
						spawn("toS2b", { k: "${{ params.k }}" }),
					],
				],
				[
					["go1", "s1"],
					["go2", "s2"],
					["toS2", "s2"],
					["toS1", "s1"],
					["toS2b", "s2"],
				],
			),
		],
		[
			"情形七",
			planOf(
				[
					[{ id: "entry", kind: "entry", params: [] }, spawn("go1", {}), spawn("go2", {})],
					[
						{ id: "s1", kind: "subflow_entry", name: "s1", params: [param("k", { default: "a" })] },
						spawn("x", {}),
					],
					[
						{ id: "s2", kind: "subflow_entry", name: "s2", params: [param("k", { default: "b" })] },
						echo("p2"),
					],
				],
				[
					["go1", "s1"],
					["go2", "s2"],
					["x", "s2"],
				],
			),
		],
		[
			"情形六",
			planOf(
				[
					[
						{ id: "entry", kind: "entry", params: [param("k")] },
						spawn("go", { k: "${{ params.k }}" }),
					],
					[
						sub("s1"),
						spawn("a12", { k: "${{ params.k }}" }),
						spawn("a1o", { k: "${{ params.k }}" }),
					],
					[
						sub("s2"),
						spawn("a23", { k: "${{ params.k }}" }),
						spawn("a2o", { k: "${{ params.k }}" }),
					],
					[sub("s3"), spawn("a31", { k: "${{ params.k }}" })],
					[sub("o"), echo("po")],
				],
				[
					["go", "s1"],
					["a12", "s2"],
					["a1o", "o"],
					["a23", "s3"],
					["a2o", "o"],
					["a31", "s1"],
				],
			),
		],
	];
	it.each(cases)("%s", (_name, plan) => {
		const before = reference(plan, { k: "v" });
		const after = knownParams(plan, { k: "v" }, budget());
		expect(new Set(after.map(keyOf))).toEqual(new Set(before.map(keyOf)));
		// 先后次序不变。
		let at = 0;
		for (const known of after) {
			at = before.findIndex((b, i) => i >= at && keyOf(b) === keyOf(known)) + 1;
			expect(at).toBeGreaterThan(0);
		}
	});
});

describe("很大的场景：触发时的参数检查照常完成", () => {
	function bigDefault(fan: number, size: number): RunPlan {
		const main: Node[] = [{ id: "entry", kind: "entry", params: [] }];
		const a: Node[] = [sub("sa")];
		const dispatch: Array<[string, string]> = [];
		for (let i = 0; i < fan; i++) {
			main.push(spawn(`m${i}`, { k: "v" }));
			dispatch.push([`m${i}`, "sa"]);
			a.push(spawn(`a${i}`, {}));
			dispatch.push([`a${i}`, "sb"]);
		}
		const b: Node[] = [
			{
				id: "sb",
				kind: "subflow_entry",
				name: "sb",
				params: [param("big", { default: "z".repeat(size) })],
			},
			echo("pb"),
		];
		return planOf([main, a, b], dispatch);
	}

	function ring(depth: number): RunPlan {
		const chains: Node[][] = [
			[{ id: "entry", kind: "entry", params: [] }, spawn("go", { k: "v" })],
		];
		const dispatch: Array<[string, string]> = [["go", "r0"]];
		for (let i = 0; i < depth; i++) {
			chains.push([
				sub(`r${i}`),
				spawn(`x${i}`, { k: "${{ params.k }}" }),
				spawn(`y${i}`, { k: "${{ params.k }}" }),
			]);
			dispatch.push([`x${i}`, `r${(i + 1) % depth}`], [`y${i}`, `r${(i + 1) % depth}`]);
		}
		return planOf(chains, dispatch);
	}

	const keyed = (plan: RunPlan) => {
		const meter: KnownMeter = { visits: 0, keyChars: 0 };
		const found = knownParams(plan, { k: "v" }, budget(), meter);
		return { found, visits: meter.visits, keyChars: meter.keyChars ?? 0 };
	};

	it("情形一", () => {
		const small = keyed(bigDefault(20, 1_000));
		const large = keyed(bigDefault(20, 200_000));
		expect(large.found.length).toBe(small.found.length);
		expect(large.keyChars / small.keyChars).toBeLessThan(1.5);
	});

	it("情形二", () => {
		const small = keyed(bigDefault(20, 50_000));
		const large = keyed(bigDefault(80, 50_000));
		expect(large.keyChars / large.visits / (small.keyChars / small.visits)).toBeLessThan(1.5);
	});

	it("情形三", () => {
		const short = keyed(ring(10));
		const long = keyed(ring(40));
		expect(long.found.length).toBeGreaterThan(short.found.length);
		expect(long.keyChars / long.visits / (short.keyChars / short.visits)).toBeLessThan(1.5);
	});

	it("情形四", () => {
		// 结果和另一种写法一致。
		const plan = ring(4);
		const after = knownParams(plan, { k: "v" }, budget());
		const before = reference(plan, { k: "v" });
		expect(new Set(after.map(keyOf))).toEqual(new Set(before.map(keyOf)));
	});
});
