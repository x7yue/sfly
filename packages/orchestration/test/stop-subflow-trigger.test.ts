// 停止子流程节点排在触发之前时，警告里点名的触发者；以及触发者、停止节点很多时检查依然正常完成。
import { describe, expect, it } from "vitest";
import { type ChainMeter, chainMembers, structureWarnings } from "../src/structure.js";

type Json = Record<string, unknown>;
type Doc = { default_agent: string; nodes: Json[]; edges: Json[] };

function rng(seed: number) {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

/** 随机的小文档。 */
function randomDocument(seed: number): Doc {
	const next = rng(seed);
	const count = 6 + Math.floor(next() * 30);
	const nodes: Json[] = [];
	for (let i = 0; i < count; i++) {
		const roll = next();
		const kind =
			i === 0
				? "entry"
				: roll < 0.4
					? "async"
					: roll < 0.6
						? "subflow_entry"
						: roll < 0.85
							? "stop_subflow"
							: "package";
		nodes.push({ id: `n${i}`, kind, name: `T${i}` });
	}
	const subflows = nodes.filter((n) => n.kind === "subflow_entry");
	for (const node of nodes) {
		if (node.kind === "stop_subflow" && subflows.length > 0 && next() < 0.9) {
			node.subflow = (subflows[Math.floor(next() * subflows.length)] as Json).id;
		}
	}
	const edges: Json[] = [];
	for (let i = 0; i < count; i++) {
		if (next() < 0.85) {
			edges.push({
				from: `n${i}`,
				to: `n${next() < 0.6 ? (i + 1) % count : Math.floor(next() * count)}`,
				kind: "chain",
			});
		}
	}
	for (const node of nodes.filter((n) => n.kind === "async")) {
		for (let k = 0; k < 3; k++) {
			const target = subflows[Math.floor(next() * subflows.length)];
			if (!target || next() > 0.8) continue;
			edges.push({ from: node.id, to: target.id, kind: "dispatch" });
			if (next() < 0.2) edges.push({ from: node.id, to: target.id, kind: "dispatch" });
		}
	}
	return { default_agent: "a", nodes, edges };
}

/** 另一种写法：停止节点所在的链上，按连线在文档里的顺序第一个触发目标子流程的异步任务节点。 */
function firstTriggerOnChain(doc: Doc, stopId: string, targetId: string): string | undefined {
	const kinds = new Map(doc.nodes.map((n) => [n.id as string, n.kind]));
	const members = chainMembers(doc as never);
	const own = [...members.values()].find((ids) => ids.includes(stopId));
	if (!own) return undefined;
	for (const edge of doc.edges) {
		if (
			edge.kind !== "dispatch" ||
			edge.to !== targetId ||
			kinds.get(edge.from as string) !== "async"
		)
			continue;
		if (own.includes(edge.from as string)) return edge.from as string;
	}
	return undefined;
}

describe("停止子流程节点排在触发之前", () => {
	it("随机的文档里，警告点名的触发者是本链上按连线顺序第一个触发它的节点", () => {
		let named = 0;
		for (let seed = 1; seed <= 3000; seed++) {
			const doc = randomDocument(seed);
			for (const w of structureWarnings(doc as never)) {
				if (w.code !== "stop_subflow_before_trigger" || !w.node_id) continue;
				const trigger = firstTriggerOnChain(doc, w.node_id, w.target as string);
				expect(trigger, `seed ${seed}`).toBeDefined();
				expect(w.message, `seed ${seed}`).toContain(`异步任务节点 ${trigger} 之前`);
				named++;
			}
		}
		// 点名的情形出现过，对照才有意义。
		expect(named).toBeGreaterThan(200);
	});

	it("触发者在环上时也一样", () => {
		const doc: Doc = {
			default_agent: "a",
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "stop", kind: "stop_subflow", subflow: "sub" },
				{ id: "ring1", kind: "async", name: "R1" },
				{ id: "ring2", kind: "async", name: "R2" },
				{ id: "sub", kind: "subflow_entry", name: "sub" },
				{ id: "other", kind: "async", name: "O" },
			],
			edges: [
				{ from: "entry", to: "stop", kind: "chain" },
				{ from: "stop", to: "ring1", kind: "chain" },
				{ from: "ring1", to: "ring2", kind: "chain" },
				{ from: "ring2", to: "ring1", kind: "chain" },
				{ from: "other", to: "sub", kind: "dispatch" },
				{ from: "ring2", to: "sub", kind: "dispatch" },
				{ from: "ring1", to: "sub", kind: "dispatch" },
				{ from: "ring1", to: "sub", kind: "dispatch" },
			],
		};
		const found = structureWarnings(doc as never).filter(
			(w) => w.code === "stop_subflow_before_trigger",
		);
		expect(found).toHaveLength(1);
		expect(found[0]?.message).toContain("异步任务节点 ring2 之前");
	});
});

function manyStops(size: number, shared: boolean): Doc {
	const nodes: Json[] = [
		{ id: "entry", kind: "entry" },
		{ id: "sub", kind: "subflow_entry", name: "sub" },
	];
	const edges: Json[] = [];
	let previous = "entry";
	for (let i = 0; i < size; i++) {
		nodes.push({ id: `t${i}`, kind: "async" });
		edges.push({ from: previous, to: `t${i}`, kind: "chain" });
		for (let k = 0; k < 2; k++) edges.push({ from: `t${i}`, to: "sub", kind: "dispatch" });
		previous = `t${i}`;
	}
	if (shared) {
		nodes.push({ id: "tail", kind: "async" });
		edges.push({ from: "tail", to: "sub", kind: "dispatch" });
	}
	for (let i = 0; i < size; i++) {
		nodes.push(
			{ id: `u${i}`, kind: "subflow_entry", name: `u${i}` },
			{ id: `x${i}`, kind: "stop_subflow", subflow: "sub" },
		);
		edges.push({ from: `u${i}`, to: `x${i}`, kind: "chain" });
		if (shared) edges.push({ from: `x${i}`, to: "tail", kind: "chain" });
	}
	return { default_agent: "a", nodes, edges };
}

describe("文档很大时的停止子流程节点", () => {
	for (const [name, shared] of [
		["情形一", false],
		["情形二", true],
	] as const) {
		it(`${name}：文档变长，检查依然正常完成`, () => {
			const measure = (size: number) => {
				const meter: ChainMeter = {
					visits: 0,
					words: 0,
					components: 0,
					batches: 0,
					vectorWords: 0,
					triggerSteps: 0,
				};
				const found = structureWarnings(manyStops(size, shared) as never, meter);
				return { found, steps: meter.triggerSteps };
			};
			const small = measure(250);
			const large = measure(1000);
			expect(large.steps / small.steps).toBeLessThan(5);
			// 每个停止节点都得到警告，点名的触发者和另一种写法算出来的一致。
			for (const [size, run] of [
				[250, small],
				[1000, large],
			] as const) {
				const warnings = run.found.filter((w) => w.code.startsWith("stop_subflow_"));
				expect(warnings).toHaveLength(size);
				const doc = manyStops(size, shared);
				for (const w of warnings.slice(0, 5)) {
					const trigger = firstTriggerOnChain(doc, w.node_id as string, "sub");
					expect(w.code).toBe(
						trigger ? "stop_subflow_before_trigger" : "stop_subflow_out_of_scope",
					);
					if (trigger) expect(w.message).toContain(`异步任务节点 ${trigger} 之前`);
				}
			}
		});
	}
});
