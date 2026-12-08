import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	clipText,
	DECLARED_LISTED_MAX,
	documentWarnings,
	limitWarnings,
	MAX_SAME_WARNINGS,
	messagePartsOf,
	NAME_MAX_CHARS,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
	VALUE_MAX_CHARS,
} from "../src/index.js";

type Json = Record<string, unknown>;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const MAX_RATIO = 800;

const fetchType = (inputs: string[], long = 0): NodeTypeIo => ({
	name: "fetch",
	inputs: {
		type: "object",
		properties: Object.fromEntries(
			inputs.map((name) => [`${"d".repeat(long)}${name}`, { type: "string" }]),
		),
	},
	outputs: { type: "object", properties: { body: {} } },
});
const catalogOf = (type: NodeTypeIo): PackageCatalog =>
	new Map([[packageKey("demo", "1.0.0"), [type]]]);

const make = (nodes: Json[], edges: Json[]) =>
	OrchestrationDocument.parse({ default_agent: "a", packages: { demo: "1.0.0" }, nodes, edges });

function chained(nodes: Json[]) {
	const all: Json[] = [{ id: "entry", kind: "entry" }, ...nodes];
	const edges: Json[] = [];
	let previous = "entry";
	for (const node of nodes) {
		edges.push({ from: previous, to: node.id, kind: "chain" });
		previous = node.id as string;
	}
	return { nodes: all, edges };
}

const warn = (code: string, node: string, text = code) => ({
	code,
	message: text,
	node_id: node,
});

describe("同一处的同一种警告很多时", () => {
	it("不超过上限加一条的原样返回，超过的合并成一条", () => {
		const make20 = (n: number) => Array.from({ length: n }, (_, i) => warn("x", "a", `第 ${i} 条`));
		for (const n of [0, 1, MAX_SAME_WARNINGS, MAX_SAME_WARNINGS + 1]) {
			expect(limitWarnings(make20(n))).toEqual(make20(n));
		}
		const merged = limitWarnings(make20(MAX_SAME_WARNINGS + 2));
		expect(merged).toHaveLength(MAX_SAME_WARNINGS + 1);
		expect(merged.slice(0, MAX_SAME_WARNINGS)).toEqual(make20(MAX_SAME_WARNINGS));
		const last = merged[MAX_SAME_WARNINGS];
		expect(last?.code).toBe("x");
		expect(last?.node_id).toBe("a");
		expect(last?.message.startsWith(`第 ${MAX_SAME_WARNINGS} 条`)).toBe(true);
		expect(last?.message).toContain("超过");
	});

	it("合并的是同一个节点上同一种警告：别的节点、别的警告种类不受影响，顺序不变", () => {
		const input = [
			...Array.from({ length: 30 }, (_, i) => warn("x", "a", `a${i}`)),
			warn("y", "a"),
			...Array.from({ length: 5 }, (_, i) => warn("x", "b", `b${i}`)),
		];
		const out = limitWarnings(input);
		expect(out.filter((w) => w.code === "x" && w.node_id === "a")).toHaveLength(
			MAX_SAME_WARNINGS + 1,
		);
		expect(out.filter((w) => w.node_id === "b")).toEqual(input.filter((w) => w.node_id === "b"));
		expect(out.filter((w) => w.code === "y")).toHaveLength(1);
		expect(out.map((w) => w.code)).toEqual([
			...Array(MAX_SAME_WARNINGS + 1).fill("x"),
			"y",
			...Array(5).fill("x"),
		]);
	});

	it("再过一遍不变；合并后那一条的各段还在，位置字段是被合并的第一条的", () => {
		const input = Array.from({ length: 50 }, (_, i) => ({
			code: "x",
			message: `m${i}`,
			node_id: "a",
			input: `i${i}`,
		}));
		const once = limitWarnings(input);
		expect(limitWarnings(once)).toEqual(once);
		const summary = once[MAX_SAME_WARNINGS];
		expect(summary?.input).toBe(`i${MAX_SAME_WARNINGS}`);
		expect(messagePartsOf(summary as never).length).toBeGreaterThan(1);
	});
});

describe("警告里嵌的名字", () => {
	it("不超过上限的原样写出，超过的截断并加省略号", () => {
		expect(clipText("a".repeat(NAME_MAX_CHARS), NAME_MAX_CHARS)).toBe("a".repeat(NAME_MAX_CHARS));
		expect(clipText("a".repeat(NAME_MAX_CHARS + 1), NAME_MAX_CHARS)).toBe(
			`${"a".repeat(NAME_MAX_CHARS)}…`,
		);
		expect(clipText("😀".repeat(NAME_MAX_CHARS), NAME_MAX_CHARS)).not.toMatch(/[\ud800-\udbff]…$/);
		expect(VALUE_MAX_CHARS).toBeGreaterThan(NAME_MAX_CHARS);
	});

	it("很长的节点 ID：文字里只留前面一段，`node_id` 字段仍是完整的 ID", () => {
		const id = "n".repeat(NAME_MAX_CHARS * 4);
		const { nodes, edges } = chained([
			{ id, kind: "package", package: "demo", node: "fetch", inputs: { missing: "x" } },
		]);
		const found = documentWarnings(make(nodes, edges), catalogOf(fetchType(["url"])), {
			agents: new Set(["a"]),
		});
		const mine = found.filter((w) => w.node_id === id);
		expect(mine.length).toBeGreaterThan(0);
		for (const w of mine) expect(w.message).not.toContain(id);
	});
});

describe("子流程重名", () => {
	const subflows = (count: number) => {
		const { nodes, edges } = chained(
			Array.from({ length: count }, (_, i) => ({
				id: `s${i}`,
				kind: "subflow_entry",
				name: "同名",
			})),
		);
		return make(nodes, edges);
	};
	const duplicates = (count: number) =>
		documentWarnings(subflows(count), new Map(), { agents: new Set(["a"]) }).filter(
			(w) => w.code === "subflow_name_duplicate",
		);

	it("重名的不多时，每个入口节点一条警告，名单列全", () => {
		const found = duplicates(3);
		expect(found.map((w) => w.node_id)).toEqual(["s0", "s1", "s2"]);
		for (const w of found)
			expect(w.message).toBe("子流程名称「同名」重复（子流程入口节点 s0、s1、s2）");
	});

	it("重名的很多时，名单只列前面一部分并写明一共几个；警告码和位置不变", () => {
		const total = DECLARED_LISTED_MAX * 4;
		const found = duplicates(total);
		expect(found).toHaveLength(total);
		expect(found.map((w) => w.node_id)).toEqual(Array.from({ length: total }, (_, i) => `s${i}`));
		const listed = Array.from({ length: DECLARED_LISTED_MAX }, (_, i) => `s${i}`).join("、");
		for (const w of found) {
			expect(w.message).toBe(`子流程名称「同名」重复（子流程入口节点 ${listed} 等 ${total} 个）`);
		}
	});
});

describe("警告很多、名称很长时", () => {
	/** 文档里一个节点带很多输入，节点 ID 很长。 */
	function longIds() {
		const { nodes, edges } = chained(
			Array.from({ length: 30 }, (_, i) => ({
				id: `${"n".repeat(300)}${i}`,
				kind: "package",
				package: "demo",
				node: "fetch",
				inputs: Object.fromEntries(
					Array.from({ length: 40 }, (_, j) => [
						`bad_${j}`,
						`\${{ nodes.${"g".repeat(300)}.outputs.x }}`,
					]),
				),
			})),
		);
		return { doc: make(nodes, edges), catalog: catalogOf(fetchType(["url"])) };
	}

	/** 很多节点停止同一个名字很长的子流程。 */
	function longSubflowName() {
		const { nodes, edges } = chained(
			Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, kind: "stop_subflow", subflow: "sf" })),
		);
		nodes.push({ id: "sf", kind: "subflow_entry", name: "S".repeat(5000) });
		return { doc: make(nodes, edges), catalog: new Map() as PackageCatalog };
	}

	/** 节点类型声明了很多输入（名字很长），文档里每个节点又写了很多没有声明的输入。 */
	function manyDeclared(declaredNames?: string[], nodeCount = 30) {
		const names = declaredNames ?? Array.from({ length: 100 }, (_, i) => `${i}`);
		const { nodes, edges } = chained(
			Array.from({ length: nodeCount }, (_, i) => ({
				id: `p${i}`,
				kind: "package",
				package: "demo",
				node: "fetch",
				inputs: Object.fromEntries(Array.from({ length: 21 }, (_, j) => [`q${j}`, "v"])),
			})),
		);
		return {
			doc: make(nodes, edges),
			catalog: catalogOf(fetchType(names, declaredNames ? 0 : 200)),
		};
	}

	/** 声明的输入名很长、用的是占多个字节的字符；文档里只有一个节点。 */
	function multiByteDeclared(char: string) {
		const names = Array.from(
			{ length: 100 },
			(_, i) =>
				`${char.repeat(Math.floor(NAME_MAX_CHARS / char.length) - 1)}${String.fromCodePoint(0x4e00 + i).repeat(char.length)}`,
		);
		return manyDeclared(names, 1);
	}

	/** 节点类型有很多必填的输入，文档里的节点什么也没写。 */
	function manyRequired() {
		const type = fetchType([]);
		const required = Array.from({ length: 200 }, (_, i) => `${"r".repeat(100)}${i}`);
		type.inputs = {
			type: "object",
			properties: Object.fromEntries(required.map((name) => [name, { type: "string" }])),
			required,
		} as never;
		const { nodes, edges } = chained(
			Array.from({ length: 100 }, (_, i) => ({
				id: `p${i}`,
				kind: "package",
				package: "demo",
				node: "fetch",
			})),
		);
		return { doc: make(nodes, edges), catalog: catalogOf(type) };
	}

	/** 输入名很长（和声明的名字只差一个字符），很多个节点。 */
	function longInputNames() {
		const declared = "u".repeat(100_000);
		const { nodes, edges } = chained(
			Array.from({ length: 30 }, (_, i) => ({
				id: `p${i}`,
				kind: "package",
				package: "demo",
				node: "fetch",
				inputs: { [`${declared.slice(0, -1)}v`]: "x" },
			})),
		);
		const type = fetchType([]);
		type.inputs = { type: "object", properties: { [declared]: { type: "string" } } } as never;
		return { doc: make(nodes, edges), catalog: catalogOf(type) };
	}

	const cases: [string, () => { doc: ReturnType<typeof make>; catalog: PackageCatalog }][] = [
		["节点 ID 很长、节点带很多输入", longIds],
		["很多节点引用同一个名字很长的子流程", longSubflowName],
		["类型声明了很多输入、文档里又有很多没声明的输入", () => manyDeclared()],
		["类型声明的输入名很长、用的是汉字", () => multiByteDeclared("中")],
		["类型声明的输入名很长、用的是更少见的汉字", () => multiByteDeclared("\u{20000}")],
		["类型有很多必填的输入、文档里的节点什么也没写", manyRequired],
		["输入名很长、和声明的名字只差一个字符", longInputNames],
	];
	for (const [name, build] of cases) {
		it(`${name}：警告合并成摘要，名称和名单只显示一部分`, () => {
			const { doc, catalog } = build();
			const found = documentWarnings(doc, catalog, { agents: new Set(["a"]) });
			expect(found.length).toBeGreaterThan(0);
			expect(bytes(found) / bytes(doc)).toBeLessThanOrEqual(MAX_RATIO);
		});
	}

	it("没声明的输入的警告：声明的输入名单只列前面一部分，写明一共几个；警告码和位置不变", () => {
		const { doc, catalog } = manyDeclared();
		const found = documentWarnings(doc, catalog, { agents: new Set(["a"]) }).filter(
			(w) => w.node_id === "p0" && w.code === "input_not_declared",
		);
		expect(found).toHaveLength(MAX_SAME_WARNINGS + 1);
		expect(found.every((w) => "input" in w && w.input !== undefined)).toBe(true);
		expect(found[0]?.message).toContain(` 等 100 个`);
		expect(found[0]?.message.split("、").length).toBeLessThanOrEqual(DECLARED_LISTED_MAX + 1);
	});

	it("正常规模的文档：警告的文字和位置没有任何变化", () => {
		const names = ["url", "method", "headers"];
		const { nodes, edges } = chained([
			{
				id: "a",
				kind: "package",
				package: "demo",
				node: "fetch",
				inputs: { urll: "x", method: 1 },
			},
		]);
		const found = documentWarnings(make(nodes, edges), catalogOf(fetchType(names)), {
			agents: new Set(["a"]),
		});
		expect(found.map((w) => [w.code, w.node_id, w.message])).toMatchInlineSnapshot(`
			[
			  [
			    "input_not_declared",
			    "a",
			    "节点 a 的输入 urll 没有声明：节点类型 fetch 声明的输入有 url、method、headers；是不是想写 url？",
			  ],
			  [
			    "input_type_mismatch",
			    "a",
			    "节点 a 的输入 method 应为 string，实际是 1",
			  ],
			]
		`);
	});
});
