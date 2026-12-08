import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	documentWarnings,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
} from "../src/index.js";
import { type ChainMeter, STOP_BATCH, structureWarnings } from "../src/structure.js";

const catalog: PackageCatalog = new Map<string, NodeTypeIo[]>([
	[
		packageKey("demo", "1.0.0"),
		[
			{
				name: "fetch",
				inputs: { type: "object", properties: { url: { type: "string" } } },
				outputs: { type: "object", properties: { body: {} } },
			},
		],
	],
]);

type Json = Record<string, unknown>;
const pkg = (id: string, url: string): Json => ({
	id,
	kind: "package",
	package: "demo",
	node: "fetch",
	inputs: { url },
});
const make = (nodes: Json[], edges: Json[]) =>
	OrchestrationDocument.parse({ default_agent: "a", packages: { demo: "1.0.0" }, nodes, edges });
const ref = (node: string, key: string) => `\${{ nodes.${node}.outputs.${key} }}`;

function longChain(length: number, ring = false) {
	const nodes: Json[] = [{ id: "entry", kind: "entry" }];
	const edges: Json[] = [];
	let previous = "entry";
	for (let i = 0; i < length; i++) {
		const id = `n${i}`;
		const url = [ref(previous, "nope"), ref(`n${i + 1}`, "body"), ref(previous, "body")][
			i % 3
		] as string;
		nodes.push(pkg(id, url));
		edges.push({ from: previous, to: id, kind: "chain" });
		previous = id;
	}
	if (ring) edges.push({ from: previous, to: "n0", kind: "chain" });
	return make(nodes, edges);
}

function wideShallow(width: number) {
	const nodes: Json[] = [
		{ id: "entry", kind: "entry" },
		{ id: "fan", kind: "async" },
	];
	const edges: Json[] = [{ from: "entry", to: "fan", kind: "chain" }];
	for (let i = 0; i < width; i++) {
		nodes.push(
			{ id: `s${i}`, kind: "subflow_entry", name: `sub${i}` },
			pkg(`p${i}`, ref(`p${(i + 1) % width}`, "body")),
			{ id: `x${i}`, kind: "stop_subflow", subflow: `sub${(i + 1) % width}` },
		);
		edges.push(
			{ from: "fan", to: `s${i}`, kind: "dispatch" },
			{ from: `s${i}`, to: `p${i}`, kind: "chain" },
			{ from: `p${i}`, to: `x${i}`, kind: "chain" },
		);
	}
	return make(nodes, edges);
}

const warningsOf = (doc: ReturnType<typeof make> | Json) =>
	documentWarnings(doc as never, catalog, { agents: new Set(["a"]) });

function countingReads(doc: Json, catalogOf: PackageCatalog) {
	let reads = 0;
	const seen = new WeakMap<object, object>();
	const wrap = <T>(value: T): T => {
		if (typeof value !== "object" || value === null) return value;
		const known = seen.get(value);
		if (known) return known as T;
		const proxy = new Proxy(value, {
			get(target, key, receiver) {
				reads++;
				return wrap(Reflect.get(target, key, receiver));
			},
			has(target, key) {
				reads++;
				return Reflect.has(target, key);
			},
		});
		seen.set(value, proxy);
		return proxy;
	};
	class CountingCatalog extends Map<string, NodeTypeIo[] | null> {
		override get(key: string) {
			reads++;
			return wrap(super.get(key));
		}
	}
	const counted = new CountingCatalog(catalogOf as Map<string, NodeTypeIo[] | null>);
	return { doc: wrap(doc), catalog: counted as unknown as PackageCatalog, reads: () => reads };
}

const readsFor = (doc: Json, catalogOf: PackageCatalog = catalog) => {
	const counted = countingReads(doc, catalogOf);
	documentWarnings(counted.doc as never, counted.catalog, { agents: new Set(["a"]) });
	return counted.reads();
};

describe("很长的场景文档", () => {
	const LONG = 30_000;

	it("检查正常返回，结果和短文档里同样的节点一致", () => {
		const short = warningsOf(longChain(30));
		const long = warningsOf(longChain(LONG));
		const only = (warnings: typeof short, limit: number) =>
			warnings.filter((w) => Number(/^n(\d+)$/.exec(w.node_id ?? "")?.[1] ?? Infinity) < limit);
		expect(short.length).toBeGreaterThan(10);
		expect(only(long, 29)).toEqual(only(short, 29));
		// 预期的警告条数。
		expect(long).toHaveLength(Math.floor((LONG * 2) / 3) + (LONG % 3 === 2 ? 1 : 0));
	});

	it("另一类很长的文档也能检查，结果和短文档一致", () => {
		const cycle = (doc: ReturnType<typeof make>) =>
			warningsOf(doc).filter((w) => w.code === "cycle");
		const short = cycle(longChain(30, true));
		const long = cycle(longChain(LONG, true));
		expect(short).toHaveLength(1);
		expect(long.map((w) => w.node_id)).toEqual(short.map((w) => w.node_id));
	});
});

/** 先 parse 补上默认值，再换上测试用的输入值。 */
const rawDoc = (nodes: Json[], edges: Json[], deep?: () => unknown): Json => {
	const doc = make(nodes, edges) as unknown as { nodes: { id: string; inputs?: Json }[] };
	if (deep) {
		for (const node of doc.nodes) if (node.inputs && "url" in node.inputs) node.inputs.url = deep();
	}
	return doc as unknown as Json;
};

const chainOf = (nodes: Json[]) => {
	const edges: Json[] = [];
	let previous = "entry";
	for (const node of nodes) {
		edges.push({ from: previous, to: node.id, kind: "chain" });
		previous = node.id as string;
	}
	return { nodes: [{ id: "entry", kind: "entry" }, ...nodes], edges };
};

function nested(depth: number, leaf: unknown): unknown {
	let value = leaf;
	for (let i = 0; i < depth; i++) value = { a: value };
	return value;
}

function deepValues(depth: number): [Json, PackageCatalog] {
	const { nodes, edges } = chainOf(
		Array.from({ length: 3 }, (_, i) => ({
			id: `p${i}`,
			kind: "package",
			package: "demo",
			node: "fetch",
			inputs: { url: "x" },
		})),
	);
	return [rawDoc(nodes, edges, () => nested(depth, ref("p0", "body"))), catalog];
}

function deepDeclarations(depth: number): [Json, PackageCatalog] {
	const declared = (level: number): unknown => {
		let schema: unknown = { type: "string" };
		for (let i = 0; i < level; i++) schema = { type: "object", properties: { a: schema } };
		return schema;
	};
	const type: NodeTypeIo = {
		name: "fetch",
		inputs: { type: "object", properties: { url: declared(depth) } } as never,
		outputs: { type: "object", properties: { body: {} } },
	};
	const { nodes, edges } = chainOf(
		Array.from({ length: 3 }, (_, i) => ({
			id: `p${i}`,
			kind: "package",
			package: "demo",
			node: "fetch",
			inputs: { url: "x" },
		})),
	);
	return [
		rawDoc(nodes, edges, () => nested(depth, 5)),
		new Map([[packageKey("demo", "1.0.0"), [type]]]),
	];
}

function sameNames(size: number): [Json, PackageCatalog] {
	const nodes: Json[] = [{ id: "fan", kind: "async" }];
	const edges: Json[] = [{ from: "entry", to: "fan", kind: "chain" }];
	for (let i = 0; i < size; i++) {
		nodes.push({ id: `s${i}`, kind: "subflow_entry", name: "same" });
		edges.push({ from: "fan", to: `s${i}`, kind: "dispatch" });
	}
	return [rawDoc([{ id: "entry", kind: "entry" }, ...nodes], edges), catalog];
}

function manySubflows(size: number): [Json, PackageCatalog] {
	const nodes: Json[] = [{ id: "entry", kind: "entry" }];
	const edges: Json[] = [];
	let previous = "entry";
	for (let i = 0; i < size; i++) {
		nodes.push(
			{ id: `f${i}`, kind: "async" },
			{ id: `s${i}`, kind: "subflow_entry", name: `sub${i}` },
			pkg(`p${i}`, ref(`p${(i + 7) % size}`, "body")),
			{ id: `x${i}`, kind: "stop_subflow", subflow: `s${(i * 3) % size}` },
		);
		edges.push(
			{ from: previous, to: `f${i}`, kind: "chain" },
			{ from: `f${i}`, to: `s${i}`, kind: "dispatch" },
			{ from: `s${i}`, to: `p${i}`, kind: "chain" },
			{ from: `p${i}`, to: `x${i}`, kind: "chain" },
		);
		previous = `f${i}`;
	}
	return [rawDoc(nodes, edges), catalog];
}

function longInputNames(length: number): [Json, PackageCatalog] {
	const declared = "u".repeat(length);
	const type: NodeTypeIo = {
		name: "fetch",
		inputs: { type: "object", properties: { [declared]: { type: "string" } } } as never,
		outputs: { type: "object", properties: { body: {} } },
	};
	const { nodes, edges } = chainOf(
		Array.from({ length: 5 }, (_, i) => ({
			id: `p${i}`,
			kind: "package",
			package: "demo",
			node: "fetch",
			inputs: { [`${declared.slice(0, -1)}v`]: "x" },
		})),
	);
	return [rawDoc(nodes, edges), new Map([[packageKey("demo", "1.0.0"), [type]]])];
}

describe("文档变长时，检查依然正常完成", () => {
	const families: [string, (size: number) => [Json, PackageCatalog], number][] = [
		["文档类型一", (size) => [longChain(size) as Json, catalog], 500],
		["文档类型二", (size) => [longChain(size, true) as Json, catalog], 500],
		["文档类型三", (size) => [wideShallow(size) as Json, catalog], 500],
		["文档类型四", manySubflows, 300],
		["文档类型五", sameNames, 500],
		["文档类型六", deepValues, 2000],
		["文档类型七", deepDeclarations, 2000],
		["文档类型八", longInputNames, 2000],
	];
	for (const [name, build, small] of families) {
		it(`${name}：文档变长，检查依然正常完成`, () => {
			const [smallDoc, smallCatalog] = build(small);
			const [largeDoc, largeCatalog] = build(small * 4);
			const ratio = readsFor(largeDoc, largeCatalog) / readsFor(smallDoc, smallCatalog);
			expect(ratio).toBeLessThan(5);
		});
	}

	it("另外两类很大的文档：检查正常返回", () => {
		const [values, valuesCatalog] = deepValues(100_000);
		expect(() => warningsOf(values)).not.toThrow();
		const [declarations, declarationsCatalog] = deepDeclarations(100_000);
		expect(() =>
			documentWarnings(declarations as never, declarationsCatalog, { agents: new Set(["a"]) }),
		).not.toThrow();
		void valuesCatalog;
	});
});

describe("和停止子流程有关的大文档", () => {
	function nestedLayers(layers: number): { nodes: Json[]; edges: Json[] } {
		const nodes: Json[] = [
			{ id: "entry", kind: "entry" },
			{ id: "f", kind: "async" },
		];
		const edges: Json[] = [
			{ from: "entry", to: "f", kind: "chain" },
			{ from: "f", to: "s0", kind: "dispatch" },
		];
		for (let i = 0; i < layers; i++) {
			nodes.push(
				{ id: `s${i}`, kind: "subflow_entry", name: `sub${i}` },
				{ id: `a${i}`, kind: "async" },
				{ id: `x${i}`, kind: "stop_subflow", subflow: `s${i + 1}` },
			);
			edges.push(
				{ from: `s${i}`, to: `a${i}`, kind: "chain" },
				{ from: `a${i}`, to: `x${i}`, kind: "chain" },
				{ from: `a${i}`, to: `s${i + 1}`, kind: "dispatch" },
			);
		}
		nodes.push({ id: `s${layers}`, kind: "subflow_entry", name: `sub${layers}` });
		return { nodes, edges };
	}

	function sharedTail(size: number): { nodes: Json[]; edges: Json[] } {
		const nodes: Json[] = [
			{ id: "entry", kind: "entry" },
			{ id: "f", kind: "async" },
		];
		const edges: Json[] = [{ from: "entry", to: "f", kind: "chain" }];
		for (let j = 0; j < size; j++) {
			nodes.push(
				{ id: `t${j}`, kind: "async" },
				{ id: `u${j}`, kind: "subflow_entry", name: `under${j}` },
				{ id: `s${j}`, kind: "subflow_entry", name: `sub${j}` },
				{ id: `a${j}`, kind: "async" },
				{ id: `x${j}`, kind: "stop_subflow", subflow: `u${(j * 7) % size}` },
			);
			edges.push(
				{ from: `t${j}`, to: `u${j}`, kind: "dispatch" },
				{ from: `u${j}`, to: "t0", kind: "chain" },
				{ from: `s${j}`, to: `a${j}`, kind: "chain" },
				{ from: `a${j}`, to: `x${j}`, kind: "chain" },
				{ from: `a${j}`, to: `u${j}`, kind: "dispatch" },
				{ from: `x${j}`, to: "t0", kind: "chain" },
				{ from: "f", to: `s${j}`, kind: "dispatch" },
			);
			if (j + 1 < size) edges.push({ from: `t${j}`, to: `t${j + 1}`, kind: "chain" });
		}
		return { nodes, edges };
	}

	const families: [string, (size: number) => { nodes: Json[]; edges: Json[] }][] = [
		["文档类型九", nestedLayers],
		["文档类型十", sharedTail],
	];
	for (const [name, build] of families) {
		it(`${name}：文档变长，检查依然正常完成`, () => {
			const measure = (size: number) => {
				const doc = { default_agent: "a", ...build(size) };
				const meter: ChainMeter = {
					visits: 0,
					words: 0,
					components: 0,
					batches: 0,
					vectorWords: 0,
					triggerSteps: 0,
				};
				structureWarnings(doc as never, meter);
				const targets = new Set(
					doc.nodes.filter((n) => n.kind === "stop_subflow").map((n) => n.subflow),
				).size;
				const bound = 2 * (doc.nodes.length + doc.edges.length) * Math.ceil(targets / 32);
				return { ...meter, bound, targets };
			};
			const small = measure(250);
			const large = measure(1000);
			expect(large.visits / small.visits).toBeLessThan(5);
			expect(small.words).toBeLessThanOrEqual(small.bound);
			expect(large.words).toBeLessThanOrEqual(large.bound);
			for (const m of [small, large]) {
				expect(m.vectorWords).toBeLessThanOrEqual(m.components * Math.ceil(STOP_BATCH / 32));
			}
		});

		it(`${name}：文档很大时，检查结果保持一致`, () => {
			const doc = { default_agent: "a", ...build(2 * STOP_BATCH + 300) };
			const run = (batch?: number) => {
				const meter: ChainMeter = {
					visits: 0,
					words: 0,
					components: 0,
					batches: 0,
					vectorWords: 0,
					triggerSteps: 0,
					...(batch === undefined ? {} : { batch }),
				};
				const found = structureWarnings(doc as never, meter);
				return { found, meter };
			};
			const split = run();
			expect(split.meter.batches).toBe(3);
			expect(split.meter.vectorWords).toBeLessThanOrEqual(
				split.meter.components * Math.ceil(STOP_BATCH / 32),
			);
			const whole = run(1_000_000);
			expect(whole.meter.batches).toBe(1);
			expect(split.found).toEqual(whole.found);
		});
	}
});
