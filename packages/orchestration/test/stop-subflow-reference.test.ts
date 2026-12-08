// 停止子流程节点的警告：和另一种写法（stopCandidates / chainMembers 直接算出来的候选和链成员）逐个节点对照。
import { describe, expect, it } from "vitest";
import { chainMembers, stopCandidates, structureWarnings } from "../src/structure.js";

type Json = Record<string, unknown>;

function rng(seed: number) {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const KINDS = [
	"package",
	"async",
	"subflow_entry",
	"stop_subflow",
	"async",
	"stop_subflow",
	"subflow_entry",
	"package",
] as const;

/** 随机的小文档：节点种类、链和调度连线都随便连，有重名的子流程、空的和不存在的目标、环和共用的后半段。 */
function randomDocument(seed: number) {
	const next = rng(seed);
	const count = 3 + Math.floor(next() * 22);
	const nodes: Json[] = [];
	for (let i = 0; i < count; i++) {
		const kind = i === 0 ? "entry" : KINDS[Math.floor(next() * KINDS.length)];
		nodes.push({
			id: `n${i}`,
			kind,
			...(kind === "subflow_entry" ? { name: next() < 0.2 ? "same" : `s${i}` } : {}),
			...(kind === "stop_subflow" && next() < 0.9
				? { subflow: `n${Math.floor(next() * (count + 1))}` }
				: {}),
		});
	}
	const edges: Json[] = [];
	for (let i = 0; i < count; i++) {
		if (next() < 0.8)
			edges.push({
				from: `n${i}`,
				to: `n${next() < 0.8 ? (i + 1) % count : Math.floor(next() * count)}`,
				kind: "chain",
			});
	}
	const asyncs = nodes.filter((n) => n.kind === "async");
	const subflows = nodes.filter((n) => n.kind === "subflow_entry");
	for (const node of asyncs) {
		for (let k = 0; k < 2; k++) {
			const target = subflows[Math.floor(next() * subflows.length)];
			if (target && next() < 0.7) edges.push({ from: node.id, to: target.id, kind: "dispatch" });
		}
	}
	for (let i = 0; i < 3; i++) {
		edges.push({
			from: `n${Math.floor(next() * count)}`,
			to: `n${Math.floor(next() * count)}`,
			kind: next() < 0.5 ? "dispatch" : "chain",
		});
	}
	return { default_agent: "a", nodes, edges };
}

/** 另一种写法：每个停止子流程节点应得的警告码。 */
function expected(doc: ReturnType<typeof randomDocument>): Map<string, string> {
	const byId = new Map(doc.nodes.map((n) => [n.id as string, n]));
	const members = chainMembers(doc as never);
	const result = new Map<string, string>();
	for (const node of doc.nodes) {
		if (node.kind !== "stop_subflow") continue;
		const id = node.id as string;
		if (!node.subflow) {
			result.set(id, "stop_subflow_unset");
			continue;
		}
		const target = byId.get(node.subflow as string);
		if (target?.kind !== "subflow_entry") {
			result.set(id, "stop_subflow_unknown");
			continue;
		}
		const own = [...members.values()].find((ids) => ids.includes(id));
		if (!own) continue;
		if (stopCandidates(doc as never, id).includes(target.id as string)) continue;
		const triggers = doc.edges.filter(
			(e) =>
				e.kind === "dispatch" && e.to === target.id && byId.get(e.from as string)?.kind === "async",
		);
		result.set(
			id,
			triggers.some((e) => own.includes(e.from as string))
				? "stop_subflow_before_trigger"
				: "stop_subflow_out_of_scope",
		);
	}
	return result;
}

describe("停止子流程节点的警告", () => {
	it("随机的小文档里，和直接算出来的候选逐个节点一致", () => {
		const seen = new Set<string>();
		for (let seed = 1; seed <= 4000; seed++) {
			const doc = randomDocument(seed);
			const actual = new Map<string, string>();
			for (const w of structureWarnings(doc as never)) {
				if (w.code.startsWith("stop_subflow_") && w.node_id) actual.set(w.node_id, w.code);
			}
			const want = expected(doc);
			expect([...actual].sort(), `seed ${seed}`).toEqual([...want].sort());
			// 被停止的子流程分很小的几批处理，结果不变。
			const batched = structureWarnings(doc as never, {
				visits: 0,
				words: 0,
				components: 0,
				batches: 0,
				vectorWords: 0,
				batch: 2,
			});
			expect(batched, `seed ${seed}`).toEqual(structureWarnings(doc as never));
			for (const code of want.values()) seen.add(code);
		}
		// 四种情形都出现过，对照才有意义。
		expect([...seen].sort()).toEqual([
			"stop_subflow_before_trigger",
			"stop_subflow_out_of_scope",
			"stop_subflow_unknown",
			"stop_subflow_unset",
		]);
	});
});
