import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as C from "../src/index.js";
import type { buildRouteManifest } from "../src/route-manifest.js";

// 契约里响应的约定（http/contract.ts 约定 3）：响应 schema 只描述形状。
// 这个文件检查三层：契约里每个响应的 zod schema；随 SDK 打包的路由清单里响应的 JSON Schema；
// 响应比清单里的 schema 多出字段时清单的 schema 仍然认得。

// ---------------------------------------------------------------------------------------------------------------------
// 一、zod 层：走遍每个响应（和 SSE 事件）的 schema
// ---------------------------------------------------------------------------------------------------------------------

type Kind = "strictObject" | "transform" | "default" | "catch" | "refine";
interface Hit {
	kind: Kind;
	where: string;
}
type Def = { type: string; [key: string]: unknown };
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** 遇到不认识的 zod schema 种类直接报错：zod 升级后新增的种类不能让这个检查悄悄失效。 */
function scan(
	schema: z.ZodType,
	where: string,
	hits: Hit[],
	exempt: ReadonlyMap<z.ZodType, Set<Kind>>,
	used: Set<z.ZodType>,
	seen = new Set<z.ZodType>(),
): void {
	if (seen.has(schema)) return;
	seen.add(schema);
	const def = defOf(schema);
	const skip = exempt.get(schema);
	const add = (kind: Kind) => {
		if (skip?.has(kind)) used.add(schema);
		else hits.push({ kind, where });
	};
	for (const check of (def.checks ?? []) as { _zod: { def: { check: string } } }[]) {
		if (check._zod.def.check === "custom") add("refine");
		// `.trim()`、`.toLowerCase()` 这类：改写收到的值，和转换一样。
		if (check._zod.def.check === "overwrite") add("transform");
	}
	const next = (child: unknown, suffix: string): void =>
		scan(child as z.ZodType, `${where}${suffix}`, hits, exempt, used, seen);
	switch (def.type) {
		case "string":
		case "number":
		case "int":
		case "boolean":
		case "bigint":
		case "date":
		case "null":
		case "undefined":
		case "any":
		case "unknown":
		case "never":
		case "literal":
		case "enum":
		case "nan":
		case "void":
		case "file":
		case "template_literal":
		case "symbol":
			return;
		case "object": {
			const catchall = def.catchall as z.ZodType | undefined;
			if (catchall !== undefined && defOf(catchall).type === "never") add("strictObject");
			for (const [key, child] of Object.entries(def.shape as object)) next(child, `.${key}`);
			return;
		}
		case "array":
			next(def.element, "[]");
			return;
		case "tuple":
			for (const [i, child] of (def.items as unknown[]).entries()) next(child, `[${i}]`);
			return;
		case "union":
			for (const [i, child] of (def.options as unknown[]).entries()) next(child, `|${i}`);
			return;
		case "intersection":
			next(def.left, "&l");
			next(def.right, "&r");
			return;
		case "record":
		case "map":
			next(def.keyType, "{key}");
			next(def.valueType, "{}");
			return;
		case "optional":
		case "nullable":
		case "readonly":
		case "nonoptional":
			next(def.innerType, "");
			return;
		case "default":
		case "prefault":
			add("default");
			next(def.innerType, "");
			return;
		case "catch":
			add("catch");
			next(def.innerType, "");
			return;
		case "lazy":
			next((def.getter as () => unknown)(), "");
			return;
		case "pipe":
			add("transform");
			next(def.in, ".in");
			next(def.out, ".out");
			return;
		case "transform":
			add("transform");
			return;
		default:
			throw new Error(
				`响应检查不认识 zod 的 ${def.type}：在这里补上它是哪一种（形状、转换还是附加校验）`,
			);
	}
}

const routeOf = (def: { method: string; path: string }) => `${def.method} ${def.path}`;

const responseParts = C.httpContract.flatMap((def) => [
	...("response" in def
		? [{ route: routeOf(def), part: "response", schema: def.response as z.ZodType }]
		: []),
	...("events" in def
		? Object.entries(def.events).map(([name, schema]) => ({
				route: routeOf(def),
				part: `event:${name}`,
				schema: schema as z.ZodType,
			}))
		: []),
]);

/**
 * 登记的例外：这个 schema（和它里面）允许出现哪几种。每条写原因；没用上的登记会让测试失败，不留过期的登记。
 * 这几处都不进 JSON Schema，清单里看不到。
 */
const EXCEPTIONS: { schema: z.ZodType; kinds: Kind[]; reason: string }[] = [
	{
		schema: C.Readiness,
		kinds: ["refine"],
		reason: "写事件前的既有不变量（sessions.test.ts 守着 ready 与 problems 的关系）",
	},
	{
		schema: C.sessionEventSchemas.notice,
		kinds: ["refine"],
		reason: "同一份 schema 是控制面写事件前的自检",
	},
	{
		schema: C.PlatformCommitEvent.shape.files,
		kinds: ["refine"],
		reason: "同一份 schema 是控制面写事件前的自检；数值和被拒绝的用例在 assistant-protocol.test.ts",
	},
	{
		schema: C.PlatformCommitEvent.shape.diff,
		kinds: ["refine"],
		reason: "同上",
	},
];

describe("响应的 zod schema", () => {
	const exempt = new Map(EXCEPTIONS.map((e) => [e.schema, new Set(e.kinds)]));
	const used = new Set<z.ZodType>();
	const hits = responseParts.flatMap(({ route, part, schema }) => {
		const found: Hit[] = [];
		scan(schema, "", found, exempt, used);
		return found.map((h) => `${route} [${part}] ${h.kind} @${h.where || "(根)"}`);
	});

	it("只描述形状（登记的例外除外）", () => {
		expect(hits).toEqual([]);
	});

	it("登记的例外都还在用", () => {
		expect(EXCEPTIONS.filter((e) => !used.has(e.schema)).map((e) => e.reason)).toEqual([]);
	});

	it("每个响应都被走到：路由、响应、事件的个数钉住", () => {
		const withResponse = C.httpContract.filter((def) => "response" in def);
		const withEvents = C.httpContract.filter((def) => "events" in def);
		const events = withEvents.flatMap((def) => Object.keys((def as { events: object }).events));
		expect(C.httpContract.length).toBe(133);
		expect(withResponse.length).toBe(114);
		expect(withEvents.length).toBe(5);
		expect(events.length).toBe(26);
		expect(responseParts.length).toBe(114 + 26);
	});

	it("检查本身认得每一种构造", () => {
		const cases: [Kind, z.ZodType][] = [
			["strictObject", z.strictObject({ a: z.string() })],
			["transform", z.string().transform((s) => s.trim())],
			[
				"transform",
				z.codec(z.string(), z.string().optional(), {
					decode: (s) => s || undefined,
					encode: (s) => s ?? "",
				}),
			],
			["transform", z.preprocess((v) => v, z.string())],
			["default", z.string().default("x")],
			["default", z.array(z.string()).prefault([])],
			["catch", z.string().catch("x")],
			["transform", z.string().trim()],
			["transform", z.object({ a: z.string().toLowerCase().optional() })],
			["refine", z.string().refine((s) => s.length > 0)],
			["refine", z.object({ a: z.string() }).superRefine(() => {})],
			["strictObject", z.array(z.union([z.object({ a: z.strictObject({}) })]))],
			["strictObject", z.record(z.string(), z.strictObject({}))],
			["default", z.object({ a: z.boolean().default(false).optional() })],
		];
		for (const [kind, schema] of cases) {
			const found: Hit[] = [];
			scan(schema, "", found, new Map(), new Set());
			expect(
				found.map((h) => h.kind),
				kind,
			).toContain(kind);
		}
		const plain: Hit[] = [];
		scan(
			z.object({
				a: z.string().min(1).max(5).regex(/x/).optional(),
				b: z.array(z.enum(["x"])),
				c: z.looseObject({ d: z.number().int() }),
			}),
			"",
			plain,
			new Map(),
			new Set(),
		);
		expect(plain).toEqual([]);
	});

	it("不认识的 zod 种类直接报错", () => {
		const hits: Hit[] = [];
		expect(() =>
			scan(z.object({ a: z.promise(z.string()) }), "", hits, new Map(), new Set()),
		).toThrow(/不认识 zod 的 promise/);
		expect(() =>
			scan(
				z.custom<string>(() => true),
				"",
				hits,
				new Map(),
				new Set(),
			),
		).toThrow(/不认识 zod 的 custom/);
	});

	it("登记的例外按 schema 身份生效，换一个同形状的 schema 不算", () => {
		const registered = z.string().refine(() => true);
		const other = z.string().refine(() => true);
		const used = new Set<z.ZodType>();
		const exempt = new Map([[registered, new Set<Kind>(["refine"])]]);
		const hitsA: Hit[] = [];
		scan(registered, "", hitsA, exempt, used);
		const hitsB: Hit[] = [];
		scan(other, "", hitsB, exempt, used);
		expect(hitsA).toEqual([]);
		expect(hitsB.map((h) => h.kind)).toEqual(["refine"]);
		expect(used.has(registered)).toBe(true);
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// 二、清单层：随 SDK 打包的那一份（sdk/python/src/sfly/schemas/routes.json）
// ---------------------------------------------------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const shipped = JSON.parse(
	readFileSync(join(here, "../../../sdk/python/src/sfly/schemas/routes.json"), "utf8"),
) as ReturnType<typeof buildRouteManifest>;

const closedObjects = (json: unknown, path = ""): string[] => {
	if (Array.isArray(json)) return json.flatMap((x, i) => closedObjects(x, `${path}[${i}]`));
	if (typeof json !== "object" || json === null) return [];
	return Object.entries(json).flatMap(([k, v]) =>
		k === "additionalProperties" && v === false
			? [path || "(根)"]
			: closedObjects(v, `${path}/${k}`),
	);
};

describe("随 SDK 打包的路由清单里的响应", () => {
	it("路由集合和契约一致", () => {
		const fromManifest = shipped.routes.map((r) => `${r.method} ${r.path}`).sort();
		const fromContract = C.httpContract.map(routeOf).sort();
		expect(fromManifest).toEqual(fromContract);
		expect(shipped.routes.length).toBe(133);
	});

	it("显式的响应个数钉住", () => {
		expect(shipped.routes.filter((r) => r.response !== undefined).length).toBe(100);
	});

	it("响应和事件里没有 additionalProperties: false", () => {
		const closed = shipped.routes.flatMap((r) =>
			[
				["response", r.response],
				...Object.entries(r.events ?? {}).map(([n, s]) => [`event:${n}`, s]),
			].flatMap(([part, schema]) =>
				closedObjects(schema).map((p) => `${r.method} ${r.path} [${part as string}] ${p}`),
			),
		);
		expect(closed).toEqual([]);
	});

	it("检查本身认得封闭的对象", () => {
		expect(
			closedObjects({ type: "object", properties: { a: { additionalProperties: false } } }),
		).toEqual(["/properties/a"]);
		expect(closedObjects({ items: [{ additionalProperties: false }] })).toEqual(["/items[0]"]);
		expect(
			closedObjects({ additionalProperties: true, default: { additionalProperties: 1 } }),
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------------------------------------------------
// 三、控制面的响应比清单里的 schema 多一个字段：用清单的 schema 校验仍通过
// ---------------------------------------------------------------------------------------------------------------------

/**
 * 照着 JSON Schema 给每个有固定字段的对象多加一个字段（`packages` 这样的名称 → 值的映射不加：它多一个键不是「多一个字段」）。
 * 几选一的位置选第一个能通过校验的成员。
 */
function withExtraFields(schema: Record<string, unknown>, value: unknown): unknown {
	const options = (schema.anyOf ?? schema.oneOf) as Record<string, unknown>[] | undefined;
	if (options) {
		const member = options.find((o) =>
			new Ajv2020({ strict: false, validateFormats: false }).compile(o)(value),
		);
		return member ? withExtraFields(member, value) : value;
	}
	if (Array.isArray(value)) {
		const items = schema.items as Record<string, unknown> | undefined;
		return value.map((v) => (items ? withExtraFields(items, v) : v));
	}
	const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
	if (typeof value !== "object" || value === null || !properties) return value;
	const out = Object.fromEntries(
		Object.entries(value).map(([k, v]) => [
			k,
			properties[k] ? withExtraFields(properties[k], v) : v,
		]),
	);
	return { ...out, added_in_a_later_version: { nested: [1] } };
}

const ajv = new Ajv2020({ strict: false, validateFormats: false });
const responseOf = (method: string, path: string) => {
	const route = shipped.routes.find((r) => r.method === method && r.path === path);
	if (!route?.response) throw new Error(`清单里没有 ${method} ${path} 的响应`);
	const schema = route.response;
	const validate = ajv.compile(schema);
	return {
		plain: (v: unknown) => validate(v),
		extra: (v: unknown) => validate(withExtraFields(schema, v)),
		errors: () => JSON.stringify(validate.errors),
	};
};

const now = "2026-12-05T01:00:00.000Z";
// 每种节点、已移除种类的节点、带成员的注释框、带说明和默认值的参数：场景文档响应里会出现的各种对象。
const document = {
	default_agent: "agent-1",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			note: "入口",
			display_name: "开始",
			params: [
				{ name: "n", type: "number", required: true, secret: false, description: "次数" },
				{ name: "k", type: "string", required: false, secret: true, default: "x" },
			],
		},
		{ id: "sub", kind: "subflow_entry", name: "清理", params: [] },
		{ id: "go", kind: "async", params: { n: "${{ entry.n }}" } },
		{ id: "stop", kind: "stop_subflow", always: false, subflow: "sub" },
		{
			id: "pkg",
			kind: "package",
			always: false,
			package: "std",
			node: "http_get",
			inputs: { url: "x" },
			timeout: 30,
		},
		{ id: "old", kind: C.REMOVED_NODE_KIND_NAMES[0], position: { x: 1, y: 1 } },
	],
	edges: [{ from: "entry", to: "pkg", kind: "chain" }],
	packages: { std: "1.0.0" },
	annotations: [{ id: "a1", title: "分组", color: "blue", nodes: ["pkg"], subflows: [] }],
};

describe("控制面的响应比清单里的 schema 多出字段", () => {
	const head = {
		orchestration_id: "o1",
		number: 3,
		author: "u",
		author_via: null,
		created_at: now,
		document,
	};

	it("场景文档（最新版本）：每一层对象多一个字段仍通过", () => {
		const check = responseOf("GET", "/orchestrations/:id/head");
		expect(check.plain(head), check.errors()).toBe(true);
		expect(check.extra(head), check.errors()).toBe(true);
	});

	it("节点类型（指标、图表、说明）", () => {
		const nodeType = {
			name: "http_get",
			title: "GET",
			description: "说明",
			entry: "m:f",
			inputs: { type: "object", properties: {} },
			outputs: { type: "object", properties: {} },
			metrics: [{ name: "rps", unit: "1/s", kind: "gauge", labels: ["code"] }],
			charts: [{ title: "吞吐", type: "line", metrics: ["rps"], default: false }],
		};
		const check = responseOf(
			"GET",
			"/projects/:project/packages/:name/versions/:version/nodes/:node",
		);
		expect(check.plain(nodeType), check.errors()).toBe(true);
		expect(check.extra(nodeType), check.errors()).toBe(true);
	});

	it("运行的指标目录（指标声明、图表）", () => {
		const catalog = {
			run_id: "11111111-1111-4111-8111-111111111111",
			expired: false,
			nodes: [
				{
					chain_instance_id: "22222222-2222-4222-8222-222222222222",
					node_id: "pkg",
					package: "std",
					node: "http_get",
					version: "1.0.0",
					metrics: [{ name: "rps", unit: "1/s", kind: "gauge" }],
					charts: [{ title: "吞吐", type: "line", metrics: ["rps"], default: true }],
					primary_metric: "rps",
					attempts: [
						{
							task_id: "33333333-3333-4333-8333-333333333333",
							attempt: 1,
							truncated: false,
							series_capped: false,
							dropped_points: 0,
							metrics: [],
						},
					],
				},
			],
		};
		const check = responseOf("GET", "/runs/:id/metrics");
		expect(check.plain(catalog), check.errors()).toBe(true);
		expect(check.extra(catalog), check.errors()).toBe(true);
	});

	it("待批准的操作（摘要）", () => {
		const operation = {
			id: "11111111-1111-4111-8111-111111111111",
			project: "p",
			session_id: "22222222-2222-4222-8222-222222222222",
			kind: "scenario",
			method: "PUT",
			path: "/x",
			reason: "r",
			summary: { state: "computed", lines: [[{ text: "改了 " }, { member: "场景 A" }]] },
			agents: null,
			status: "pending",
			requested_by: "u",
			created_at: now,
			decided_by: null,
			decided_at: null,
			result: null,
			outcome: null,
		};
		const check = responseOf("GET", "/sessions/:id/operations/:operation");
		expect(check.plain(operation), check.errors()).toBe(true);
		expect(check.extra(operation), check.errors()).toBe(true);
	});

	it("没有放宽的 schema 会拒绝多出的字段（这个检查不是空转）", () => {
		const closed = {
			type: "object",
			properties: { a: { type: "string" } },
			additionalProperties: false,
		};
		const strict = ajv.compile(closed);
		expect(strict({ a: "x" })).toBe(true);
		expect(strict(withExtraFields(closed, { a: "x" }))).toBe(false);
	});
});
