import type { EditOperation, OrchestrationNode, StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { MAX_LISTED, MAX_LISTED_CHARS, sourceOf } from "../src/candidates.js";
import {
	missingInputsFail,
	namedNodesFail,
	noEdgeFail,
	undeclaredInputFail,
} from "../src/edit-lists.js";
import { applyEditOperations } from "../src/edit-operations.js";
import { type PackageCatalog, packageKey } from "../src/references.js";
import { LIST, newMeter, similarNodeIds, WORK_LIMIT } from "../src/similar-ids.js";
import { weighted } from "./support/similar-names-probes.js";

// 报错里的名字列表：同名节点、节点类型声明的输入、缺少的输入、同端点的连线（编号 P7、P8）。

const total = (m: { limit: number; left: number }) => m.limit - m.left;
const chars = (list: readonly string[]) => list.reduce((a, s) => a + s.length, 0);

const edgeText = (e: { from: string; to: string; kind: string }) =>
	`${e.from} → ${e.to}（${e.kind}）`;

// 规模小时的旧写法：文字要逐字相同。
const oldNamed = (id: string, ids: string[]) => {
	const hint =
		ids.length === 1
			? `节点 ID 写 ${ids[0]}`
			: `有 ${ids.length} 个节点叫这个名字，节点 ID 写其中一个`;
	return `节点 ${id} 不存在：${id} 是节点 ${ids.join("、")} 的显示名称，${hint}`;
};
const oldDeclared = (label: string, name: string, declared: string[]) =>
	`节点类型 ${label} 没有输入 ${name}，有：${declared.join("、") || "（没有输入）"}`;
const oldMissing = (label: string, missing: { name: string; type: string }[]) =>
	`节点类型 ${label} 缺少必填输入：${missing.map((m) => `${m.name}（${m.type}）`).join("、")}`;
const oldNoEdge = (edge: string, from: string, touching: Parameters<typeof edgeText>[0][]) =>
	`没有连线 ${edge}；${from} 的连线：${touching.map(edgeText).join("、") || "没有"}`;

const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i % 10).repeat(100) }));
const declaredShort = Array.from({ length: 5000 }, (_, i) => `in${i}`);
const missingMany = Array.from({ length: 5000 }, (_, i) => ({ name: `in${i}`, type: "string" }));
const edgesMany = Array.from({ length: 5000 }, (_, i) => ({
	from: "a",
	to: `n${i}`,
	kind: "data",
}));

describe("P7", () => {
	it("P7a", () => {
		const big = [1, 2, 3].map((i) => ({ id: String(i).repeat(1_000_000) }));
		const meter = newMeter(WORK_LIMIT);
		const f = namedNodesFail("展示名", big, meter);
		expect(f.message.startsWith("节点 展示名 不存在：展示名 是节点 111")).toBe(true);
		expect(f.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 80);
		expect(f.list.length).toBe(0);
		expect(weighted(meter)).toBe(total(meter));
		expect(f.message.includes("1".repeat(3000))).toBe(false);
	});
	it("P7b", () => {
		const f = namedNodesFail("展示名", [{ id: "k".repeat(5_000_000) }], newMeter(WORK_LIMIT));
		expect(f.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 80);
		expect(f.list.length).toBe(0);
		expect(f.message.includes("节点 ID 写 kkk")).toBe(false);
	});
	it("P7c", () => {
		const meter = newMeter(WORK_LIMIT);
		const f = namedNodesFail("x", many, meter);
		expect(f.list.length).toBe(20);
		expect(chars(f.list)).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(f.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 120);
		expect(f.message.includes("有 40 个节点叫这个名字")).toBe(true);
		expect(weighted(meter)).toBe(total(meter));
	});
	it("P7d", () => {
		const one = namedNodesFail("甲", [{ id: "n1" }], newMeter(WORK_LIMIT));
		const two = namedNodesFail("乙", [{ id: "n1" }, { id: "n2" }], newMeter(WORK_LIMIT));
		expect(one.message).toBe("节点 甲 不存在：甲 是节点 n1 的显示名称，节点 ID 写 n1");
		expect(one.list).toEqual(["n1"]);
		expect(two.message).toBe(
			"节点 乙 不存在：乙 是节点 n1、n2 的显示名称，有 2 个节点叫这个名字，节点 ID 写其中一个",
		);
		expect(two.list).toEqual(["n1", "n2"]);
		for (let n = 1; n <= 12; n++) {
			const ids = Array.from({ length: n }, (_, i) => `id_${i}`);
			const f = namedNodesFail(
				"名",
				ids.map((id) => ({ id })),
				newMeter(WORK_LIMIT),
			);
			expect(f.message).toBe(oldNamed("名", ids));
			expect(f.list).toEqual(ids);
		}
	});
	it("P7e", () => {
		const decl = Array.from({ length: 5000 }, (_, i) => String(i % 10).repeat(10_000));
		const meter = newMeter(WORK_LIMIT);
		const g = undeclaredInputFail("包/节点", "输入x", decl, meter);
		expect(g.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 80);
		expect(chars(g.list)).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(g.list.length).toBe(0);
		expect(weighted(meter)).toBe(total(meter));
	});
	it("P7f", () => {
		const meter = newMeter(WORK_LIMIT);
		const g = undeclaredInputFail("包/节点", "输入x", declaredShort, meter);
		expect(g.list.length).toBe(MAX_LISTED);
		expect(chars(g.list)).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(meter.by[LIST]).toBe(MAX_LISTED * 16 + chars(declaredShort.slice(0, MAX_LISTED)));
	});
	it("P7g", () => {
		const a = undeclaredInputFail("p/n", "z", ["a", "b"], newMeter(WORK_LIMIT));
		const b = undeclaredInputFail("p/n", "z", [], newMeter(WORK_LIMIT));
		expect(a.message).toBe("节点类型 p/n 没有输入 z，有：a、b");
		expect(a.list).toEqual(["a", "b"]);
		expect(b.message).toBe("节点类型 p/n 没有输入 z，有：（没有输入）");
		expect(b.list.length).toBe(0);
		for (let n = 0; n <= 12; n++) {
			const declared = Array.from({ length: n }, (_, i) => `in_${i}`);
			const g = undeclaredInputFail("p/n", "z", declared, newMeter(WORK_LIMIT));
			expect(g.message).toBe(oldDeclared("p/n", "z", declared));
			expect(g.list).toEqual(declared);
		}
	});
	it("P7h", () => {
		const dead = newMeter(100);
		dead.out = true;
		const f = namedNodesFail("展示名", many, dead);
		const g = undeclaredInputFail("p/n", "z", declaredShort, dead);
		expect(f.list.length).toBe(0);
		expect(f.message).toBe("节点 展示名 不存在：展示名 是 40 个节点的显示名称，节点 ID 写其中一个");
		expect(g.list.length).toBe(0);
		expect(g.message).toBe("节点类型 p/n 没有输入 z");
		expect(dead.by[LIST]).toBe(0);
	});
	it("P7i", () => {
		const meter = newMeter(WORK_LIMIT);
		similarNodeIds(
			"没有这个",
			sourceOf(many, (n) => n.id),
			meter,
		);
		namedNodesFail("x", many, meter);
		undeclaredInputFail("p/n", "z", declaredShort, meter);
		expect(weighted(meter)).toBe(total(meter));
		expect(total(meter)).toBeLessThanOrEqual(WORK_LIMIT);
	});
});

describe("P8", () => {
	const missingChars = (l: readonly { name: string; type: string }[]) =>
		l.reduce((a, m) => a + m.name.length + m.type.length + 2, 0);
	it("P8a", () => {
		const big = [1, 2, 3].map((i) => ({ name: `n${i}`, type: String(i).repeat(1_000_000) }));
		const meter = newMeter(WORK_LIMIT);
		const r = missingInputsFail("p/n", big, meter);
		expect(r.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 80);
		expect(r.missing.length).toBe(0);
		expect(r.message.startsWith("节点类型 p/n 缺少必填输入：n1（111")).toBe(true);
		expect(weighted(meter)).toBe(total(meter));
	});
	it("P8b", () => {
		const r = missingInputsFail(
			"p/n",
			[{ name: "k".repeat(5_000_000), type: "string" }],
			newMeter(WORK_LIMIT),
		);
		expect(r.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 80);
		expect(r.missing.length).toBe(0);
		expect(r.message.includes("k".repeat(MAX_LISTED_CHARS + 1))).toBe(false);
	});
	it("P8c", () => {
		const meter = newMeter(WORK_LIMIT);
		const r = missingInputsFail("p/n", missingMany, meter);
		expect(r.missing.length).toBe(r.message.split("、").length);
		expect(missingChars(r.missing)).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(r.missing.length).toBeLessThanOrEqual(MAX_LISTED);
		expect(r.missing.length).toBeGreaterThan(0);
		expect(weighted(meter)).toBe(total(meter));
	});
	it("P8d", () => {
		const two = [
			{ name: "a", type: "string" },
			{ name: "b", type: "number" },
		];
		const r = missingInputsFail("p/n", two, newMeter(WORK_LIMIT));
		expect(r.message).toBe("节点类型 p/n 缺少必填输入：a（string）、b（number）");
		expect(r.missing).toEqual(two);
		for (let n = 1; n <= 12; n++) {
			const missing = Array.from({ length: n }, (_, i) => ({ name: `in_${i}`, type: "string" }));
			const x = missingInputsFail("p/n", missing, newMeter(WORK_LIMIT));
			expect(x.message).toBe(oldMissing("p/n", missing));
			expect(x.missing).toEqual(missing);
		}
	});
	it("P8e", () => {
		const dead = newMeter(100);
		dead.out = true;
		const r = missingInputsFail("p/n", missingMany, dead);
		expect(r.missing.length).toBe(0);
		expect(r.message).toBe("节点类型 p/n 缺少 5000 个必填输入");
	});
	it("P8f", () => {
		const big = [1, 2, 3].map((i) => ({
			from: String(i).repeat(1_000_000),
			to: "t",
			kind: "data",
		}));
		const meter = newMeter(WORK_LIMIT);
		const e = noEdgeFail("a → b（data）", "a", big, meter);
		expect(e.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 120);
		expect(weighted(meter)).toBe(total(meter));
	});
	it("P8g", () => {
		const meter = newMeter(WORK_LIMIT);
		const e = noEdgeFail("a → b（data）", "a", edgesMany, meter);
		expect(e.message.split("、").length).toBe(MAX_LISTED);
		expect(e.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 120);
		expect(meter.by[LIST]).toBe(
			MAX_LISTED * 16 + edgesMany.slice(0, MAX_LISTED).reduce((a, x) => a + edgeText(x).length, 0),
		);
	});
	it("P8h", () => {
		const edge = "a → b（data）";
		const one = noEdgeFail(edge, "a", [{ from: "a", to: "c", kind: "data" }], newMeter(WORK_LIMIT));
		const none = noEdgeFail(edge, "a", [], newMeter(WORK_LIMIT));
		expect(one.message).toBe("没有连线 a → b（data）；a 的连线：a → c（data）");
		expect(none.message).toBe("没有连线 a → b（data）；a 的连线：没有");
		for (let n = 0; n <= 12; n++) {
			const touching = Array.from({ length: n }, (_, i) => ({
				from: "a",
				to: `t_${i}`,
				kind: i % 2 ? "data" : "chain",
			}));
			const e = noEdgeFail(edge, "a", touching, newMeter(WORK_LIMIT));
			expect(e.message).toBe(oldNoEdge(edge, "a", touching));
		}
	});
	it("P8i", () => {
		const dead = newMeter(100);
		dead.out = true;
		const e = noEdgeFail("a → b（data）", "a", edgesMany, dead);
		expect(e.message).toBe("没有连线 a → b（data）；a 有 5000 条连线");
	});
	it("P8j", () => {
		const meter = newMeter(WORK_LIMIT);
		similarNodeIds(
			"没有这个",
			sourceOf(edgesMany, (e) => e.to),
			meter,
		);
		namedNodesFail("x", many, meter);
		undeclaredInputFail("p/n", "z", declaredShort, meter);
		missingInputsFail("p/n", missingMany, meter);
		noEdgeFail("e", "a", edgesMany, meter);
		expect(weighted(meter)).toBe(total(meter));
		expect(total(meter)).toBeLessThanOrEqual(WORK_LIMIT);
	});
});

// 经 applyEditOperations：真实的报错路径上，名字列表都走同一个计量对象。
describe("P9", () => {
	type Doc = StoredOrchestrationDocument;
	const io = (names: readonly string[], required: readonly string[] = []) => ({
		type: "object" as const,
		properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])) as Record<
			string,
			Record<string, unknown>
		>,
		required: [...required],
	});
	const pkgNode = (id: string, extra: Record<string, unknown> = {}): OrchestrationNode =>
		({
			id,
			kind: "package",
			package: "svc",
			node: "scan",
			always: false,
			inputs: {},
			position: { x: 0, y: 0 },
			...extra,
		}) as OrchestrationNode;
	const docOf = (
		nodes: OrchestrationNode[],
		edges: Doc["edges"] = [],
		packages: Doc["packages"] = { svc: "2.0.0" },
	): Doc => ({ default_agent: "agent-a", nodes, edges, packages, annotations: [] });
	const run = (
		doc: Doc,
		operation: Record<string, unknown>,
		over: {
			types?: { name: string; inputs: ReturnType<typeof io> }[];
			published?: string[];
		} = {},
	) => {
		const work = newMeter(WORK_LIMIT);
		const catalog: PackageCatalog = new Map([
			[
				packageKey("svc", "2.0.0"),
				(over.types ?? [{ name: "scan", inputs: io([]) }]).map((t) => ({
					name: t.name,
					inputs: t.inputs,
					outputs: io([]),
				})),
			],
			[packageKey("svc", "9.9.9"), null],
		]);
		const result = applyEditOperations(doc, [operation as EditOperation], {
			catalog,
			defaultVersion: () => "2.0.0",
			packageNames: ["svc"],
			publishedVersions: () => over.published ?? [],
			work,
		});
		if (result.ok) throw new Error("应该被拒绝");
		return { problem: result.problem, work };
	};
	const sound = (work: ReturnType<typeof newMeter>) => {
		expect(work.by[LIST] as number).toBeGreaterThan(0);
		expect(weighted(work)).toBe(total(work));
		expect(total(work)).toBeLessThanOrEqual(WORK_LIMIT);
	};

	it("P9-named", () => {
		const nodes = [1, 2, 3].map((i) =>
			pkgNode(String(i).repeat(1_000_000), { display_name: "取数据" }),
		);
		const { problem, work } = run(docOf(nodes), { op: "remove_node", node: "取数据" });
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 200);
		expect(problem.message.includes("显示名称")).toBe(true);
		expect(chars(problem.similar ?? [])).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		expect(work.by[LIST] as number).toBeGreaterThan(0);
		sound(work);
	});
	it("P9-nodes", () => {
		const nodes = Array.from({ length: 5000 }, (_, i) => pkgNode(`node_${i}_${"x".repeat(200)}`));
		const { problem, work } = run(docOf(nodes), { op: "remove_node", node: "没有这个" });
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 200);
		expect((problem.choices ?? []).length).toBeLessThanOrEqual(MAX_LISTED);
		expect(chars(problem.choices ?? [])).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		sound(work);
	});
	it("P9-declared-add", () => {
		const names = Array.from({ length: 5000 }, (_, i) => `in_${i}_${"x".repeat(100)}`);
		const { problem, work } = run(
			docOf([]),
			{ op: "add_node", package: "svc", node: "scan", inputs: { other: "1" } },
			{ types: [{ name: "scan", inputs: io(names) }] },
		);
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 200);
		expect(chars(problem.choices ?? [])).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		sound(work);
	});
	it("P9-declared-set", () => {
		const names = Array.from({ length: 5000 }, (_, i) => `in_${i}_${"x".repeat(100)}`);
		const { problem, work } = run(
			docOf([pkgNode("n1")]),
			{ op: "set", node: "n1", field: "inputs.other", value: "1" },
			{ types: [{ name: "scan", inputs: io(names) }] },
		);
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 200);
		expect(chars(problem.choices ?? [])).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		sound(work);
	});
	it("P9-missing", () => {
		const names = Array.from({ length: 5000 }, (_, i) => `in_${i}_${"x".repeat(100)}`);
		const { problem, work } = run(
			docOf([]),
			{ op: "add_node", package: "svc", node: "scan" },
			{ types: [{ name: "scan", inputs: io(names, names) }] },
		);
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 200);
		expect((problem.missing ?? []).length).toBeLessThanOrEqual(MAX_LISTED);
		sound(work);
	});
	it("P9-edges", () => {
		const nodes = [pkgNode("a"), pkgNode("b")];
		const edges = Array.from({ length: 5000 }, (_, i) => ({
			from: "a",
			to: `t${i}_${"x".repeat(100)}`,
			kind: "dispatch" as const,
		}));
		const { problem, work } = run(docOf(nodes, edges), {
			op: "disconnect",
			from: "a",
			to: "b",
			kind: "chain",
		});
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 300);
		sound(work);
	});
	it("P9-types", () => {
		const types = Array.from({ length: 5000 }, (_, i) => ({
			name: `type_${i}_${"x".repeat(100)}`,
			inputs: io([]),
		}));
		const { problem, work } = run(
			docOf([]),
			{ op: "add_node", package: "svc", node: "没有这个类型" },
			{ types },
		);
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 300);
		expect((problem.choices ?? []).length).toBeLessThanOrEqual(MAX_LISTED);
		expect(chars(problem.choices ?? [])).toBeLessThanOrEqual(MAX_LISTED_CHARS);
		sound(work);
	});
	it("P9-versions", () => {
		const published = Array.from({ length: 200 }, (_, i) => `1.${i}.${"0".repeat(100)}`);
		const { problem, work } = run(
			docOf([], [], {}),
			{ op: "add_node", package: "svc", node: "scan", version: "9.9.9" },
			{ published },
		);
		expect(problem.message.length).toBeLessThanOrEqual(MAX_LISTED_CHARS + 300);
		expect((problem.choices ?? []).length).toBeLessThanOrEqual(MAX_LISTED);
		sound(work);
	});
});
