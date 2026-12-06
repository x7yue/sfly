import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	fillStoredDocumentDefaults,
	StoredOrchestrationDocument,
	StoredOrchestrationDocumentView,
} from "../src/index.js";
import { fillSchemaDefaults } from "../src/schema-defaults.js";
import { bareNodes, fullDocument, REMOVED } from "./support/document-samples.js";

// 补缺：读到的文档缺默认字段时，按 schema 里写的默认值补上；只补缺的，已有的值和不认识的字段原样保留。

type Json = Record<string, unknown>;

const deepFreeze = <T>(value: T): T => {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
};

// ---------------------------------------------------------------------------------------------------------------------
// 一、已有的值原样：故意不规范的样本，逐路径核对
// ---------------------------------------------------------------------------------------------------------------------

describe("补缺：已有的值和不认识的字段原样保留", () => {
	const irregular = () => ({
		legacy_top: { keep: [1, "x"] },
		default_agent: "agent-1",
		nodes: [
			{
				id: "e",
				kind: "entry",
				note: "  note  ",
				display_name: "",
				legacy_node: 42,
				params: [
					{
						name: "p",
						type: "string",
						required: false,
						secret: false,
						description: "  d  ",
						legacy_param: null,
					},
				],
			},
			{ id: "a", kind: "async", params: {}, legacy_node: "z" },
			{ id: "st", kind: "stop_subflow", always: false, retries: 0 },
			{
				id: "p",
				kind: "package",
				package: "std",
				node: "n",
				always: false,
				inputs: {},
				retries: 0,
				timeout: 0,
			},
			{ id: "o", kind: REMOVED, legacy_cfg: { a: 1 } },
		],
		edges: [{ from: "e", to: "p", kind: "chain", legacy_edge: true }],
		packages: { std: "" },
		annotations: [{ id: "n", title: " t ", note: "  ", nodes: [], subflows: [], legacy_note: "" }],
	});

	it("逐路径和原值一致（含空串、false、0、空数组、首尾空白、不认识的字段）", () => {
		const doc = irregular();
		const filled = fillStoredDocumentDefaults(deepFreeze(irregular())) as unknown as ReturnType<
			typeof irregular
		>;
		expect(filled).toStrictEqual(doc);
		expect(filled.nodes[0]?.note).toBe("  note  ");
		expect(filled.nodes[0]?.display_name).toBe("");
		expect(filled.nodes[0]).toHaveProperty("legacy_node", 42);
		expect(filled.legacy_top).toStrictEqual({ keep: [1, "x"] });
		expect(filled.annotations[0]?.title).toBe(" t ");
		expect(filled.annotations[0]?.note).toBe("  ");
		expect(filled.annotations[0]).toHaveProperty("legacy_note", "");
		expect(filled.nodes[3]).toMatchObject({ retries: 0, timeout: 0 });
		expect(filled.packages).toStrictEqual({ std: "" });
	});

	it("不改入参（入参深冻结）", () => {
		const frozen = deepFreeze(irregular());
		expect(() => fillStoredDocumentDefaults(frozen)).not.toThrow();
		const sparse = deepFreeze({
			nodes: [{ id: "a", kind: "async" }],
			annotations: [{ id: "n", title: "t" }],
		});
		expect(() => fillStoredDocumentDefaults(sparse)).not.toThrow();
		expect(sparse).toStrictEqual({
			nodes: [{ id: "a", kind: "async" }],
			annotations: [{ id: "n", title: "t" }],
		});
	});

	it("再补一次结果不变", () => {
		for (const doc of [
			irregular(),
			{ nodes: [{ id: "a", kind: "async" }] },
			{ nodes: bareNodes },
		]) {
			const once = fillStoredDocumentDefaults(doc);
			expect(fillStoredDocumentDefaults(once)).toStrictEqual(once);
		}
	});

	it("补进去的数组和对象不共享引用，也不影响 schema 里的默认值", () => {
		const a = fillStoredDocumentDefaults({
			nodes: [
				{ id: "x", kind: "async" },
				{ id: "y", kind: "async" },
			],
		}) as Json;
		const b = fillStoredDocumentDefaults({ nodes: [] }) as Json;
		const nodes = a.nodes as Json[];
		expect(nodes[0]?.params).not.toBe(nodes[1]?.params);
		expect(a.edges).not.toBe(b.edges);
		expect(a.packages).not.toBe(b.packages);
		(a.edges as unknown[]).push("changed");
		(a.packages as Json).x = "1";
		(nodes[0]?.params as Json).k = 1;
		const c = fillStoredDocumentDefaults({ nodes: [{ id: "z", kind: "async" }] }) as Json;
		expect(c.edges).toStrictEqual([]);
		expect(c.packages).toStrictEqual({});
		expect((c.nodes as Json[])[0]?.params).toStrictEqual({});
		// 默认值本身带嵌套的任意值（走不到递归的叶子）：每次补出来的是各自独立的一份。
		const nested = z.object({ g: z.object({ blob: z.unknown() }).default({ blob: { list: [] } }) });
		const first = fillSchemaDefaults(nested, {}) as { g: { blob: { list: string[] } } };
		first.g.blob.list.push("changed");
		expect(fillSchemaDefaults(nested, {})).toStrictEqual({ g: { blob: { list: [] } } });
		expect(StoredOrchestrationDocument.parse({ nodes: [] })).toStrictEqual({
			nodes: [],
			edges: [],
			packages: {},
			annotations: [],
		});
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// 二、缺的默认字段：探针法。预期来自 zod 的解析行为，不读 schema 的内部结构
// ---------------------------------------------------------------------------------------------------------------------

type Path = (string | number)[];

const at = (root: unknown, path: Path): unknown =>
	path.reduce<unknown>((node, seg) => (node as Json)?.[seg], root);

/** 位置的名字：数组下标写成 `[种类]`（元素有 kind 字段时）或 `[]`。 */
function positionName(root: unknown, path: Path, key: string): string {
	let node: unknown = root;
	let name = "";
	for (const seg of path) {
		node = (node as Json)[seg];
		if (typeof seg === "number") {
			const kind = (node as Json | undefined)?.kind;
			name += `[${typeof kind === "string" ? kind : ""}]`;
		} else {
			name += name ? `.${seg}` : seg;
		}
	}
	return name ? `${name}.${key}` : key;
}

/** 对样本里每个对象的每个键：删掉它，用原 schema 解析；解析结果里这个键回来了的，就是默认字段。 */
function probeDefaults(
	schema: z.ZodType,
	full: unknown,
): { positions: Set<string>; wrong: string[] } {
	const positions = new Set<string>();
	const wrong: string[] = [];
	const walk = (path: Path): void => {
		const node = at(full, path);
		if (Array.isArray(node)) {
			node.forEach((_, i) => {
				walk([...path, i]);
			});
			return;
		}
		if (node === null || typeof node !== "object") return;
		for (const key of Object.keys(node)) {
			const copy = structuredClone(full);
			delete (at(copy, path) as Json)[key];
			const parsed = schema.safeParse(copy);
			const back = parsed.success ? (at(parsed.data, path) as Json | undefined) : undefined;
			if (back && key in back) {
				const name = positionName(full, path, key);
				positions.add(name);
				const expected = structuredClone(copy);
				(at(expected, path) as Json)[key] = back[key];
				const got = fillSchemaDefaults(schema, copy);
				try {
					expect(got).toStrictEqual(expected);
				} catch {
					wrong.push(name);
				}
			}
			walk([...path, key]);
		}
	};
	walk([]);
	return { positions, wrong };
}

// ---------------------------------------------------------------------------------------------------------------------
// 三、独立的只读遍历器：从 schema 列出所有「默认字段位置」，遇到不认识的结构直接报错
// ---------------------------------------------------------------------------------------------------------------------

type Def = { type: string; [key: string]: unknown };
const defOf = (schema: unknown): Def => (schema as { _zod: { def: Def } })._zod.def;

const LEAVES = new Set([
	"string",
	"number",
	"int",
	"boolean",
	"literal",
	"enum",
	"unknown",
	"any",
	"null",
	"undefined",
	"never",
]);
const WRAPPERS = new Set(["optional", "nullable", "readonly", "default", "prefault"]);

function hasDefault(field: unknown): boolean {
	const def = defOf(field);
	if (def.type === "default" || def.type === "prefault") return true;
	if (def.type === "optional" || def.type === "nullable" || def.type === "readonly") {
		return hasDefault(def.innerType);
	}
	return false;
}

function unwrap(schema: unknown): unknown {
	const def = defOf(schema);
	return WRAPPERS.has(def.type) ? unwrap(def.innerType) : schema;
}

/** 数组元素里（含联合的各个选项）的对象：带字面量 kind 的按 kind 命名。 */
function elementPositions(element: unknown, path: string): string[] {
	const inner = unwrap(element);
	const def = defOf(inner);
	if (def.type === "union") {
		return (def.options as unknown[]).flatMap((option) => elementPositions(option, path));
	}
	if (def.type !== "object") return listPositions(inner, `${path}[]`);
	const kind = (def.shape as Record<string, unknown>).kind;
	const kindDef = kind === undefined ? undefined : defOf(kind);
	const label = kindDef?.type === "literal" ? String((kindDef.values as unknown[])[0]) : "";
	return listPositions(inner, `${path}[${label}]`);
}

function listPositions(schema: unknown, path: string): string[] {
	const def = defOf(schema);
	if (LEAVES.has(def.type)) return [];
	switch (def.type) {
		case "optional":
		case "nullable":
		case "readonly":
		case "default":
		case "prefault":
			return listPositions(def.innerType, path);
		case "pipe":
			return listPositions(def.in, path);
		case "array":
			return elementPositions(def.element, path);
		case "record":
			return listPositions(def.valueType, `${path}{}`);
		case "union":
			return (def.options as unknown[]).flatMap((option) => listPositions(option, path));
		case "object":
			return Object.entries(def.shape as Record<string, unknown>).flatMap(([key, field]) => {
				const here = path ? `${path}.${key}` : key;
				return [...(hasDefault(field) ? [here] : []), ...listPositions(field, here)];
			});
		default:
			throw new Error(`遍历器不认识 zod 的 ${def.type}（${path || "(根)"}）：在这里补上它的处理`);
	}
}

/** 文档里所有默认字段位置：写死的清单，新增默认字段或新的包裹种类都要来改这里和样本。 */
const POSITIONS = [
	"annotations",
	"annotations[].nodes",
	"annotations[].subflows",
	"edges",
	"nodes[async].params",
	"nodes[entry].params",
	"nodes[entry].params[].required",
	"nodes[entry].params[].secret",
	"nodes[package].always",
	"nodes[package].inputs",
	"nodes[stop_subflow].always",
	"nodes[subflow_entry].params",
	"nodes[subflow_entry].params[].required",
	"nodes[subflow_entry].params[].secret",
	"packages",
];

describe("补缺：缺的默认字段", () => {
	const sample = StoredOrchestrationDocument.parse(fullDocument);

	it("样本里每一种节点（含已移除种类）、非空的数组都有", () => {
		const kinds = sample.nodes.map((n) => n.kind);
		for (const kind of ["entry", "subflow_entry", "async", "stop_subflow", "package", REMOVED]) {
			expect(kinds, kind).toContain(kind);
		}
		const entry = sample.nodes.find((n) => n.kind === "entry") as Json;
		expect((entry.params as unknown[]).length).toBeGreaterThan(0);
		expect(sample.edges.length).toBeGreaterThan(0);
		expect(sample.annotations.some((a) => a.nodes.length > 0 && a.subflows.length > 0)).toBe(true);
	});

	const probed = probeDefaults(StoredOrchestrationDocument, sample);

	it("探针找到的默认字段位置和写死的清单一致", () => {
		expect([...probed.positions].sort()).toEqual(POSITIONS);
		expect(POSITIONS.length).toBe(15);
	});

	it("遍历器列出的位置和写死的清单一致", () => {
		expect([...new Set(listPositions(StoredOrchestrationDocument, ""))].sort()).toEqual(POSITIONS);
	});

	it("每个位置缺了之后，补出来的值等于 zod 解析给的值，其余部分不变", () => {
		expect(probed.wrong).toEqual([]);
	});

	it("遍历器遇到不认识的结构直接报错", () => {
		expect(() => listPositions(z.object({ a: z.lazy(() => z.string()) }), "")).toThrow(/lazy.*a/);
		expect(() => listPositions(z.object({ a: z.string().catch("x") }), "")).toThrow(/catch/);
		expect(() => listPositions(z.object({ a: z.tuple([z.string()]) }), "")).toThrow(/tuple/);
	});

	it("探针在合成 schema 上找得到被包裹的默认字段", () => {
		const schema = z.object({
			a: z.boolean().default(false).optional(),
			b: z.array(z.string()).default([]).nullable(),
			c: z.string().default("x").readonly(),
			d: z.string().optional(),
			e: z.string(),
		});
		const found = probeDefaults(schema, { a: true, b: ["s"], c: "c", d: "d", e: "e" });
		expect([...found.positions].sort()).toEqual(["a", "b", "c"]);
		expect(found.wrong).toEqual([]);
		expect(listPositions(schema, "").sort()).toEqual(["a", "b", "c"]);
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// 四、合成的小 schema：每个遍历分支各一个样本，预期取 schema.parse 的结果
// ---------------------------------------------------------------------------------------------------------------------

describe("补缺：遍历的每个分支", () => {
	const same = (schema: z.ZodType, input: unknown) => {
		expect(fillSchemaDefaults(schema, input)).toStrictEqual(schema.parse(input));
	};

	it("optional、nullable、readonly 包着的默认值", () => {
		same(z.object({ a: z.boolean().default(false).optional() }), {});
		same(z.object({ a: z.array(z.string()).default([]).nullable() }), {});
		same(z.object({ a: z.string().default("x").readonly() }), {});
		same(
			z.object({
				a: z
					.object({ q: z.string().default("q") })
					.default({ q: "q" })
					.optional(),
			}),
			{},
		);
	});

	it("optional、nullable、readonly 包着的对象：里面的默认值也补", () => {
		const inner = z.object({ q: z.string().default("q") });
		same(z.object({ a: inner.optional() }), { a: {} });
		same(z.object({ a: inner.nullable() }), { a: {} });
		same(z.object({ a: inner.readonly() }), { a: {} });
		same(z.object({ a: inner.nullable().optional() }), { a: {} });
	});

	it("nullable 的 null 不算缺", () => {
		const schema = z.object({ a: z.array(z.string()).default([]).nullable() });
		expect(fillSchemaDefaults(schema, { a: null })).toStrictEqual({ a: null });
	});

	it("prefault：补出的值里的默认字段也补", () => {
		same(z.object({ g: z.object({ n: z.number().default(3) }).prefault({}) }), {});
		same(z.object({ g: z.object({ n: z.number().default(3) }).prefault({}) }), { g: {} });
	});

	it("default 的值里的默认字段也补", () => {
		const schema = z.object({ g: z.object({ n: z.number().default(3) }).default({} as never) });
		expect(fillSchemaDefaults(schema, {})).toStrictEqual({ g: { n: 3 } });
	});

	it("record 的每个值", () => {
		const schema = z.object({
			d: z.record(
				z.string(),
				z.object({
					k: z.number().default(1),
					deep: z.object({ z: z.boolean().default(true) }).optional(),
				}),
			),
		});
		same(schema, { d: { one: { deep: {} }, two: { k: 5 }, three: {} } });
	});

	it("数组的每个元素", () => {
		const schema = z.object({ list: z.array(z.object({ q: z.string().default("q") })) });
		same(schema, { list: [{}, { q: "已有" }, {}] });
	});

	it("联合：按字面量字段选选项", () => {
		const schema = z.object({
			items: z.array(
				z.union([
					z.object({ kind: z.literal("x"), p: z.number().default(7) }),
					z.object({ kind: z.literal("y"), r: z.string().default("r") }),
				]),
			),
		});
		same(schema, { items: [{ kind: "x" }, { kind: "y" }, { kind: "x", p: 1 }] });
	});

	it("联合：按枚举字段选选项", () => {
		const schema = z.object({
			items: z.array(
				z.union([
					z.object({ kind: z.enum(["m", "n"]), p: z.number().default(7) }),
					z.object({ kind: z.enum(["o"]), r: z.string().default("r") }),
				]),
			),
		});
		same(schema, { items: [{ kind: "m" }, { kind: "n" }, { kind: "o" }] });
	});

	it("联合套联合", () => {
		const schema = z.object({
			items: z.array(
				z.union([
					z.union([
						z.object({ kind: z.literal("x"), p: z.number().default(7) }),
						z.object({ kind: z.literal("y"), r: z.string().default("r") }),
					]),
					z.object({ kind: z.literal("z"), w: z.boolean().default(true) }),
				]),
			),
		});
		same(schema, { items: [{ kind: "x" }, { kind: "y" }, { kind: "z" }] });
	});

	it("联合：没有选项对得上的值原样保留", () => {
		const schema = z.object({
			item: z.union([
				z.object({ kind: z.literal("x"), p: z.number().default(7) }),
				z.object({ kind: z.literal("y"), r: z.string().default("r") }),
			]),
		});
		const value = { item: { kind: "other", extra: 1 } };
		expect(fillSchemaDefaults(schema, value)).toStrictEqual(value);
	});

	it("管道：补输入一侧", () => {
		same(z.object({ h: z.pipe(z.object({ w: z.string().default("w") }), z.any()) }), { h: {} });
		same(
			z.object({
				h: z.codec(z.object({ w: z.string().default("w") }), z.any(), {
					decode: (v) => v,
					encode: (v) => v,
				}),
			}),
			{ h: {} },
		);
	});

	it("字段值不是期望的形状时原样保留，不抛", () => {
		const schema = z.object({
			list: z.array(z.object({ q: z.string().default("q") })),
			rec: z.record(z.string(), z.object({ q: z.string().default("q") })),
			obj: z.object({ q: z.string().default("q") }),
		});
		const value = { list: "x", rec: [1], obj: 5 };
		expect(fillSchemaDefaults(schema, value)).toStrictEqual(value);
		expect(fillSchemaDefaults(schema, null)).toBeNull();
		expect(fillSchemaDefaults(schema, [1])).toStrictEqual([1]);
	});

	it("不认识的 zod 种类：保持原样，不抛", () => {
		const schema = z.object({
			a: z.lazy(() => z.object({ q: z.string().default("q") })),
			b: z.string().default("b"),
		});
		expect(fillSchemaDefaults(schema, { a: {} })).toStrictEqual({ a: {}, b: "b" });
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// 五、真文档：补出来的和按 schema 解析的一致（只差不认识的字段），过响应视图
// ---------------------------------------------------------------------------------------------------------------------

const withoutLegacy = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(withoutLegacy);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !key.startsWith("legacy_"))
			.map(([key, child]) => [key, withoutLegacy(child)]),
	);
};

const HISTORICAL: Record<string, unknown> = {
	H1: { nodes: [{ id: "e", kind: "entry" }] },
	H2: { legacy_field: { a: 1 }, nodes: [{ id: "a", kind: "async" }] },
	H3: {
		nodes: [{ id: "a", kind: "async", params: {}, legacy_node: 1 }],
		edges: [],
		packages: {},
		annotations: [],
	},
	H4: {
		legacy_field: 1,
		nodes: [
			{ id: "a", kind: "async", legacy_node: 1 },
			{ id: "s", kind: "stop_subflow" },
			{ id: "p", kind: "package", package: "std", node: "n" },
			{
				id: "se",
				kind: "subflow_entry",
				name: "n",
				params: [{ name: "a", type: "string", legacy_param: 1 }],
			},
			{ id: "e", kind: "entry", params: [{ name: "b", type: "number", secret: true }] },
		],
		annotations: [{ id: "n1", title: "t", legacy_note: 1 }],
	},
	各种节点: { legacy_x: 1, nodes: bareNodes.map((n) => ({ ...n, legacy_y: 2 })) },
	已移除种类: {
		legacy_x: 1,
		nodes: [
			{ id: "old", kind: REMOVED, legacy_cfg: 42 },
			{ id: "a", kind: "async" },
		],
	},
	满字段: { legacy_top: 1, ...fullDocument },
};

describe("补缺：历史文档", () => {
	for (const [name, doc] of Object.entries(HISTORICAL)) {
		it(`${name}：去掉不认识的字段后等于按 schema 解析的结果，未知字段仍在，过响应视图`, () => {
			const filled = fillStoredDocumentDefaults(doc);
			const clean = withoutLegacy(doc);
			if (name !== "满字段")
				expect(withoutLegacy(filled)).toStrictEqual(StoredOrchestrationDocument.parse(clean));
			expect(StoredOrchestrationDocumentView.safeParse(filled).success).toBe(true);
			const keys = (value: unknown): string[] =>
				value === null || typeof value !== "object"
					? []
					: Object.entries(value).flatMap(([key, child]) => [
							...(key.startsWith("legacy_") ? [key] : []),
							...keys(child),
						]);
			expect(keys(filled).sort()).toEqual(keys(doc).sort());
		});
	}

	it("没有对应选项的节点种类原样保留", () => {
		const doc = { nodes: [{ id: "f", kind: "future_kind", config: { a: 1 } }] };
		expect(fillStoredDocumentDefaults(doc)).toStrictEqual({
			...doc,
			edges: [],
			packages: {},
			annotations: [],
		});
	});

	it("值不满足现在规则的文档（非法参数名）：不抛，参数名原样，缺的默认字段补上，响应视图仍不接受", () => {
		const doc = {
			nodes: [{ id: "e", kind: "entry", params: [{ name: "1 bad name", type: "string" }] }],
		};
		expect(StoredOrchestrationDocument.safeParse(doc).success).toBe(false);
		const filled = fillStoredDocumentDefaults(doc) as unknown as { nodes: { params: Json[] }[] };
		expect(filled.nodes[0]?.params[0]).toStrictEqual({
			name: "1 bad name",
			type: "string",
			required: false,
			secret: false,
		});
		expect(StoredOrchestrationDocumentView.safeParse(filled).success).toBe(false);
	});
});
