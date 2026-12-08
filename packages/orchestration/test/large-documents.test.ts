import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	documentWarnings,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
} from "../src/index.js";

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

/** 一条 entry → n0 → n1 → … 的长链：每三个节点里，一个引用不存在的输出键，一个引用链上更靠后的节点，一个正常。 */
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

/**
 * 宽而浅：一个异步节点同时触发 width 个子流程，每个子流程只有两个节点，
 * 其中的包节点引用别的子流程里的节点，每个子流程末尾还有一个停止别的子流程的节点。
 */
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

const warningsOf = (doc: ReturnType<typeof make>) =>
	documentWarnings(doc, catalog, { agents: new Set(["a"]) });

/** 给文档套一层只数读取次数的代理：数的是整个文档里的每一次属性读取。 */
function countingReads(doc: ReturnType<typeof make>) {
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
	const wrapped = wrap(doc);
	return { wrapped, reads: () => reads };
}

const readsFor = (doc: ReturnType<typeof make>) => {
	const counted = countingReads(doc);
	warningsOf(counted.wrapped);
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
		// 每三个节点里有两个有问题；最后一个节点引用的下一个节点不存在。
		expect(long).toHaveLength(Math.floor((LONG * 2) / 3) + (LONG % 3 === 2 ? 1 : 0));
	});

	it("很长的环也能检查，和短环一样只在同一个节点上给出一条环的警告", () => {
		const cycle = (doc: ReturnType<typeof make>) =>
			warningsOf(doc).filter((w) => w.code === "cycle");
		const short = cycle(longChain(30, true));
		const long = cycle(longChain(LONG, true));
		expect(short).toHaveLength(1);
		expect(long.map((w) => w.node_id)).toEqual(short.map((w) => w.node_id));
	});
});

describe("检查的工作量和文档大小成正比", () => {
	const families: [string, (size: number) => ReturnType<typeof make>][] = [
		["长链", (size) => longChain(size)],
		["长环", (size) => longChain(size, true)],
		["宽而浅", (size) => wideShallow(size)],
	];
	for (const [name, build] of families) {
		it(`${name}：文档放大到四倍，读取次数不到五倍`, () => {
			const small = readsFor(build(500));
			const large = readsFor(build(2000));
			expect(large / small).toBeLessThan(5);
		});
	}
});
