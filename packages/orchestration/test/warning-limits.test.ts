import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it, vi } from "vitest";
import {
	clipText,
	DECLARED_LISTED_MAX,
	DOCUMENT_WARNING_CODES,
	documentWarnings,
	limitWarnings,
	MAX_SAME_WARNINGS,
	mergedCount,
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

describe("名字很长、警告很多时的处理", () => {
	it("警告很多、节点 ID 很长：合并后的结果不变，处理正常完成", () => {
		const id = "n".repeat(100_000);
		const input = [
			...DOCUMENT_WARNING_CODES.flatMap((code) =>
				Array.from({ length: MAX_SAME_WARNINGS + 5 }, (_, i) => warn(code, id, `${code} ${i}`)),
			),
			...DOCUMENT_WARNING_CODES.map((code) => warn(code, "short")),
		];
		const stringify = JSON.stringify;
		let generated = 0;
		const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args) => {
			const text = (stringify as (...a: unknown[]) => string)(...args);
			generated += text?.length ?? 0;
			return text;
		});
		let out: ReturnType<typeof limitWarnings<(typeof input)[number]>>;
		try {
			out = limitWarnings(input);
		} finally {
			spy.mockRestore();
		}
		// 处理中生成的文字量和文档大小同一个数量级。
		expect(generated / id.length).toBeLessThan(5);
		// 每种警告留前面的一部分加合并的一条；别的节点的不受影响。
		expect(out.filter((w) => w.node_id === id)).toHaveLength(
			DOCUMENT_WARNING_CODES.length * (MAX_SAME_WARNINGS + 1),
		);
		expect(out.filter((w) => w.node_id === "short")).toHaveLength(DOCUMENT_WARNING_CODES.length);
	});

	it("合并后的那一条记着它代表几条，没合并的和复制出来的都算一条", () => {
		const input = Array.from({ length: MAX_SAME_WARNINGS + 7 }, (_, i) => warn("x", "a", `${i}`));
		const out = limitWarnings(input);
		expect(mergedCount(out[MAX_SAME_WARNINGS] as object)).toBe(7);
		expect(mergedCount(out[0] as object)).toBe(1);
		expect(mergedCount({ ...(out[MAX_SAME_WARNINGS] as object) })).toBe(1);
		// 合并过的再和别的一起合并：代表的条数累加。
		const again = limitWarnings([
			...out,
			...Array.from({ length: 3 }, (_, i) => warn("x", "a", `+${i}`)),
		]);
		expect(again).toHaveLength(MAX_SAME_WARNINGS + 1);
		expect(mergedCount(again[MAX_SAME_WARNINGS] as object)).toBe(7 + 3);
	});
});

describe("节点包和子流程声明的名字、类型很长时", () => {
	const LONG = 20_000;
	const longNames = (prefix: string, count: number) =>
		Array.from({ length: count }, (_, i) => `${prefix.repeat(LONG)}${i}`);

	const nodesOf = (count: number, inputs?: Record<string, unknown>) =>
		chained(
			Array.from({ length: count }, (_, i) => ({
				id: `p${i}`,
				kind: "package",
				package: "demo",
				node: "fetch",
				...(inputs ? { inputs } : {}),
			})),
		);
	const typeOf = (inputs: Record<string, unknown>): NodeTypeIo => ({
		name: "fetch",
		inputs: { type: "object", ...inputs } as never,
		outputs: { type: "object", properties: { body: {} } },
	});
	const ratio = (doc: ReturnType<typeof make>, catalog: PackageCatalog) =>
		bytes(documentWarnings(doc, catalog, { agents: new Set(["a"]) })) / bytes(doc);

	it("必填的输入名很长时：警告里的输入名只留前面一段", () => {
		const names = longNames("r", 30);
		const type = typeOf({
			properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
			required: names,
		});
		const { nodes, edges } = nodesOf(50);
		const found = documentWarnings(make(nodes, edges), catalogOf(type), { agents: new Set(["a"]) });
		const mine = found.filter((w) => w.code === "input_required" && w.node_id === "p0");
		expect(mine).toHaveLength(MAX_SAME_WARNINGS + 1);
		for (const w of mine)
			expect((w as { input: string }).input.length).toBeLessThanOrEqual(NAME_MAX_CHARS + 1);
		expect(ratio(make(nodes, edges), catalogOf(type))).toBeLessThanOrEqual(MAX_RATIO);
	});

	it("要接运行状态的输入名很长时：警告里的输入名只留前面一段", () => {
		const names = longNames("s", 30);
		const run = { type: "object", "x-sfly-type": "run_state" };
		const type = typeOf({
			properties: Object.fromEntries(names.map((name) => [name, run])),
			required: names,
		});
		const { nodes, edges } = nodesOf(50);
		const found = documentWarnings(make(nodes, edges), catalogOf(type), { agents: new Set(["a"]) });
		const mine = found.filter((w) => w.code === "input_run_state_missing" && w.node_id === "p0");
		expect(mine).toHaveLength(MAX_SAME_WARNINGS + 1);
		for (const w of mine)
			expect((w as { input: string }).input.length).toBeLessThanOrEqual(NAME_MAX_CHARS + 1);
		expect(ratio(make(nodes, edges), catalogOf(type))).toBeLessThanOrEqual(MAX_RATIO);
	});

	it("声明的类型很长时：说明里的类型只留前面一段", () => {
		const choices = Array.from({ length: 5000 }, (_, i) => `choice${i}`);
		const names = Array.from({ length: 25 }, (_, i) => `a${i}`);
		const type = typeOf({
			properties: Object.fromEntries(names.map((name) => [name, { enum: choices }])),
		});
		const { nodes, edges } = nodesOf(30, Object.fromEntries(names.map((name) => [name, "none"])));
		const found = documentWarnings(make(nodes, edges), catalogOf(type), { agents: new Set(["a"]) });
		const mine = found.filter((w) => w.code === "input_type_mismatch" && w.node_id === "p0");
		expect(mine).toHaveLength(MAX_SAME_WARNINGS + 1);
		for (const w of mine) expect(w.message.length).toBeLessThan(VALUE_MAX_CHARS * 3);
		expect(ratio(make(nodes, edges), catalogOf(type))).toBeLessThanOrEqual(MAX_RATIO);
	});

	it("子流程声明的必填参数名很长时：警告里的参数名只留前面一段", () => {
		const names = longNames("p", 5);
		const { nodes, edges } = chained(
			Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, kind: "async", params: {} })),
		);
		nodes.push({
			id: "sf",
			kind: "subflow_entry",
			name: "子流程",
			params: names.map((name) => ({ name, type: "string", required: true })),
		});
		for (let i = 0; i < 100; i++) edges.push({ from: `s${i}`, to: "sf", kind: "dispatch" });
		const doc = make(nodes, edges);
		const found = documentWarnings(doc, new Map() as PackageCatalog);
		const mine = found.filter((w) => w.code === "subflow_param_missing" && w.node_id === "s0");
		expect(mine).toHaveLength(names.length);
		for (const w of mine)
			expect((w as { input: string }).input.length).toBeLessThanOrEqual(NAME_MAX_CHARS + 1);
		// 警告里的参数名只留前面一段，响应大小和文档大小同一个数量级。
		expect(bytes(found) / bytes(doc)).toBeLessThanOrEqual(30);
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

	it("节点 ID 很长时：文字里只留前面一段，`node_id` 字段仍是完整的 ID", () => {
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

	it("重名的很多时：名单只列前面一部分并写明一共几个；警告码和位置不变", () => {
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

describe("名称很长、警告很多时的响应", () => {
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

	function longSubflowName() {
		const { nodes, edges } = chained(
			Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, kind: "stop_subflow", subflow: "sf" })),
		);
		nodes.push({ id: "sf", kind: "subflow_entry", name: "S".repeat(5000) });
		return { doc: make(nodes, edges), catalog: new Map() as PackageCatalog };
	}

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

	function multiByteDeclared(char: string) {
		const names = Array.from(
			{ length: 100 },
			(_, i) =>
				`${char.repeat(Math.floor(NAME_MAX_CHARS / char.length) - 1)}${String.fromCodePoint(0x4e00 + i).repeat(char.length)}`,
		);
		return manyDeclared(names, 1);
	}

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
		["情形一", longIds],
		["情形二", longSubflowName],
		["情形三", () => manyDeclared()],
		["情形四", () => multiByteDeclared("中")],
		["情形五", () => multiByteDeclared("\u{20000}")],
		["情形六", manyRequired],
		["情形七", longInputNames],
	];
	for (const [name, build] of cases) {
		it(`${name}：警告合并成摘要，名称和名单只显示一部分`, () => {
			const { doc, catalog } = build();
			const found = documentWarnings(doc, catalog, { agents: new Set(["a"]) });
			expect(found.length).toBeGreaterThan(0);
			expect(bytes(found) / bytes(doc)).toBeLessThanOrEqual(MAX_RATIO);
		});
	}

	it("没声明的输入的警告：声明的输入名单只列前面一部分并写明一共几个；警告码和位置不变", () => {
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
