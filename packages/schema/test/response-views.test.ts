import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import * as C from "../src/index.js";
import {
	annotation,
	asyncNode,
	bareNodes,
	entry,
	fullDocument,
	params,
	pkg,
	REMOVED,
	removed,
	stop,
	subflowEntry,
} from "./support/document-samples.js";

// 响应视图（orchestration-document.ts、package-metadata.ts 里的 `XxxView`）和它们对应的原 schema：
// 一、原 schema 解析出来的数据，经视图解析后一个字节都不变；二、除封闭和默认值注解外，输出方向的 JSON Schema 相同；
// 三、TypeScript 类型相同。每个视图都要在样本表里有样本。

const views = C.responseViewNames as unknown as Record<string, z.ZodType>;
const base = C as unknown as Record<string, z.ZodType>;

const SAMPLES: Record<keyof typeof C.responseViewNames, unknown[]> = {
	ParamDeclaration: params,
	EntryNode: [entry, { id: "e2", kind: "entry" }],
	SubflowEntryNode: [subflowEntry, { id: "s2", kind: "subflow_entry", name: "x" }],
	AsyncTaskNode: [asyncNode, { id: "a2", kind: "async" }],
	StopSubflowNode: [stop, { id: "st2", kind: "stop_subflow" }],
	PackageNode: [pkg, { id: "p2", kind: "package", package: "std", node: "n" }],
	OrchestrationNode: [entry, subflowEntry, asyncNode, stop, pkg, ...bareNodes],
	RemovedNode: [removed, { id: "old2", kind: REMOVED }],
	StoredNode: [entry, subflowEntry, asyncNode, stop, pkg, removed, ...bareNodes],
	Edge: [
		{ from: "a", to: "b", kind: "chain" },
		{ from: "a", to: "b", kind: "dispatch" },
	],
	Annotation: [annotation, { id: "n2", title: "x" }, { id: "n3", title: " y ", color: "pink" }],
	StoredOrchestrationDocument: [
		fullDocument,
		{ nodes: [] },
		{ nodes: bareNodes },
		{ nodes: [], annotations: [{ id: "n", title: "t" }] },
	],
	MetricDeclaration: [
		{ name: "rps", unit: "1/s", kind: "gauge" },
		{ name: "n", unit: "", kind: "counter", description: "d", labels: ["code", "path"] },
	],
};

describe("响应视图：解析原 schema 的输出，数据不变", () => {
	it("每个视图都有样本", () => {
		expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(views).sort());
		expect(Object.keys(views).length).toBe(13);
	});

	for (const name of Object.keys(SAMPLES)) {
		it(`${name}`, () => {
			const samples = SAMPLES[name as keyof typeof SAMPLES];
			expect(samples.length).toBeGreaterThan(0);
			for (const raw of samples) {
				const parsed = base[name]?.parse(raw);
				expect(views[name]?.parse(parsed)).toStrictEqual(parsed);
			}
		});
	}
});

describe("响应视图：每处默认值、转换和嵌套对象都被样本走到", () => {
	const doc = C.StoredOrchestrationDocument.parse(fullDocument);
	const minimal = C.StoredOrchestrationDocument.parse({ nodes: bareNodes });
	const node = (document: typeof doc, id: string) => {
		const found = document.nodes.find((n) => n.id === id);
		if (!found) throw new Error(id);
		return found as Record<string, unknown>;
	};

	it("缺的默认字段由原 schema 补上，视图原样接受", () => {
		const empty = C.StoredOrchestrationDocument.parse({ nodes: [] });
		expect(empty).toEqual({ nodes: [], edges: [], packages: {}, annotations: [] });
		expect(node(minimal, "e2").params).toEqual([]);
		expect(node(minimal, "s2").params).toEqual([]);
		expect(node(minimal, "a2").params).toEqual({});
		expect(node(minimal, "st2").always).toBe(false);
		expect(node(minimal, "p2")).toMatchObject({ always: false, inputs: {} });
		const [declared] = (node(doc, "e").params as Record<string, unknown>[]).slice(0, 1);
		expect(declared).toMatchObject({ required: false, secret: false });
		const bare = C.StoredOrchestrationDocument.parse({
			nodes: [],
			annotations: [{ id: "n", title: "t" }],
		});
		expect(bare.annotations[0]).toMatchObject({ nodes: [], subflows: [] });
		for (const parsed of [doc, minimal, empty, bare]) {
			expect(C.StoredOrchestrationDocumentView.parse(parsed)).toStrictEqual(parsed);
		}
	});

	it("转换过的字段（去掉首尾空白）视图不再改动", () => {
		expect(node(doc, "e").note).toBe("备注\n第二行");
		expect(node(doc, "e").display_name).toBe("名字");
		expect(node(doc, "s").note).toBe("n");
		expect((node(doc, "e").params as Record<string, unknown>[])[1]?.description).toBe("说明");
		expect(doc.annotations[0]).toMatchObject({ title: "标题", note: "说明" });
		const view = C.StoredOrchestrationDocumentView.parse(doc);
		expect(view.annotations[0]).toMatchObject({ title: "标题", note: "说明" });
		expect(view).toStrictEqual(doc);
	});

	it("已移除种类的节点保留它的共有字段", () => {
		expect(node(doc, "old")).toStrictEqual(removed);
		expect(
			C.StoredOrchestrationDocumentView.parse(doc).nodes.find((n) => n.id === "old"),
		).toStrictEqual(removed);
	});

	it("每种节点和每个嵌套对象的字段都在", () => {
		const view = C.StoredOrchestrationDocumentView.parse(doc);
		expect(view.nodes.map((n) => n.kind)).toEqual(doc.nodes.map((n) => n.kind));
		expect(node(doc, "p")).toMatchObject({
			agent: "agent-1",
			timeout: 30,
			retries: 2,
			queue_timeout: 60,
			position: { x: 1, y: -2 },
		});
		expect(view.edges).toEqual(fullDocument.edges);
		expect(view.packages).toEqual(fullDocument.packages);
		expect(view.default_agent).toBe("agent-1");
	});
});

describe("响应视图：只用于响应的几个 schema", () => {
	it("图表（ChartView）", () => {
		for (const chart of [
			{ title: "吞吐", type: "line", metrics: ["rps"], default: false },
			{ title: "y", type: "stat", metrics: ["a", "b"], default: true },
		]) {
			expect(C.ChartView.parse(chart)).toStrictEqual(chart);
		}
		expect(() => C.ChartView.parse({ title: "t", type: "line", metrics: ["a"] })).toThrow();
	});

	it("节点类型（NodeTypeView）：说明、指标、图表", () => {
		const metadata = C.NodeTypeMetadata.parse({
			name: "http_get",
			title: "GET",
			description: "  说明\n第二行  ",
			entry: "m:f",
			inputs: { type: "object", properties: {} },
			outputs: { type: "object", properties: {} },
			metrics: [
				{ name: "rps", unit: "1/s", kind: "gauge", labels: ["code"] },
				{ name: "total", unit: "1/s", kind: "counter" },
			],
			charts: [{ title: "吞吐", type: "line", metrics: ["rps"] }],
			primary_metric: "total",
			timeout: 30,
		});
		expect(metadata.description).toBe("说明\n第二行");
		const view = {
			...metadata,
			charts: [
				...(metadata.charts ?? []).map((chart) => ({ ...chart, default: false })),
				{ title: "n", type: "line", metrics: ["x"], default: true },
			],
		};
		expect(C.NodeTypeView.parse(view)).toStrictEqual(view);
		const bare = {
			name: "n",
			title: "t",
			entry: "m:f",
			inputs: { type: "object", properties: {} },
			outputs: { type: "object", properties: {} },
		};
		const parsedBare = C.NodeTypeMetadata.parse(bare);
		expect(C.NodeTypeView.parse(parsedBare)).toStrictEqual(parsedBare);
	});

	it("待批准操作的摘要（OperationSummary、SummarySegment）", () => {
		for (const summary of [
			{ state: "computed", lines: [] },
			{ state: "computed", lines: [[{ text: "改了 " }, { member: "场景 A" }], [{ text: "x" }]] },
			{ state: "unavailable", reason: "calculation_failed" },
			{ state: "none" },
		]) {
			expect(C.OperationSummary.parse(summary)).toStrictEqual(summary);
		}
		expect(
			C.OperationSummary.safeParse({ state: "computed", lines: [[{ other: 1 }]] }).success,
		).toBe(false);
	});
});

describe("响应视图：和原 schema 的输出方向一致", () => {
	const strip = (json: unknown): unknown => {
		if (Array.isArray(json)) return json.map(strip);
		if (typeof json !== "object" || json === null) return json;
		return Object.fromEntries(
			Object.entries(json)
				.filter(([k, v]) => !(k === "additionalProperties" && v === false) && k !== "default")
				.map(([k, v]) => [k, strip(v)]),
		);
	};
	const out = (schema: z.ZodType) =>
		strip(z.toJSONSchema(schema, { io: "output", target: "draft-2020-12" }));

	for (const [name, view] of Object.entries(views)) {
		it(`${name}：JSON Schema 除封闭和默认值注解外相同`, () => {
			expect(out(view)).toEqual(out(base[name] as z.ZodType));
		});
	}

	it("TypeScript 类型相同", () => {
		type R = typeof C.responseViewNames;
		expectTypeOf<z.output<R["ParamDeclaration"]>>().toEqualTypeOf<C.ParamDeclaration>();
		expectTypeOf<z.output<R["EntryNode"]>>().toEqualTypeOf<z.output<typeof C.EntryNode>>();
		expectTypeOf<z.output<R["SubflowEntryNode"]>>().toEqualTypeOf<
			z.output<typeof C.SubflowEntryNode>
		>();
		expectTypeOf<z.output<R["AsyncTaskNode"]>>().toEqualTypeOf<z.output<typeof C.AsyncTaskNode>>();
		expectTypeOf<z.output<R["StopSubflowNode"]>>().toEqualTypeOf<
			z.output<typeof C.StopSubflowNode>
		>();
		expectTypeOf<z.output<R["PackageNode"]>>().toEqualTypeOf<z.output<typeof C.PackageNode>>();
		expectTypeOf<z.output<R["OrchestrationNode"]>>().toEqualTypeOf<
			z.output<typeof C.OrchestrationNode>
		>();
		expectTypeOf<z.output<R["RemovedNode"]>>().toEqualTypeOf<z.output<typeof C.RemovedNode>>();
		expectTypeOf<z.output<R["StoredNode"]>>().toEqualTypeOf<C.StoredNode>();
		expectTypeOf<z.output<R["Edge"]>>().toEqualTypeOf<z.output<typeof C.Edge>>();
		expectTypeOf<z.output<R["Annotation"]>>().toEqualTypeOf<z.output<typeof C.Annotation>>();
		expectTypeOf<
			z.output<R["StoredOrchestrationDocument"]>
		>().toEqualTypeOf<C.StoredOrchestrationDocument>();
		expectTypeOf<z.output<R["MetricDeclaration"]>>().toEqualTypeOf<C.MetricDeclaration>();
	});
});
