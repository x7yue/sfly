import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	documentWarnings,
	MAX_SAME_WARNINGS,
	mergedCount,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
} from "../src/index.js";

// 同一个节点上同一种警告很多时，合并后的那一条记着它代表几条（严格保存比较新旧警告时用），多一条、少一条都看得出来。

const RUN = { type: "object", "x-sfly-type": "run_state" };

const names = (count: number, prefix: string) =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`);

const catalog: PackageCatalog = new Map<string, NodeTypeIo[]>([
	[
		packageKey("demo", "1.0.0"),
		[
			{
				name: "fetch",
				inputs: {
					type: "object",
					properties: Object.fromEntries(names(60, "r").map((name) => [name, { type: "string" }])),
					required: names(60, "r"),
				},
				outputs: { type: "object", properties: {} },
			},
			{
				name: "state",
				inputs: {
					type: "object",
					properties: Object.fromEntries(names(60, "s").map((name) => [name, RUN])),
					required: names(60, "s"),
				},
				outputs: { type: "object", properties: {} },
			},
		],
	],
]);

const chain = (nodes: Record<string, unknown>[]) =>
	OrchestrationDocument.parse({
		default_agent: "a",
		packages: { demo: "1.0.0" },
		nodes: [{ id: "entry", kind: "entry" }, ...nodes],
		edges: ["entry", ...nodes.map((n) => n.id as string)].slice(1).map((to, i, all) => ({
			from: i === 0 ? "entry" : (all[i - 1] as string),
			to,
			kind: "chain",
		})),
	});

function represented(doc: ReturnType<typeof chain>, code: string, node: string): number {
	const found = documentWarnings(doc, catalog, { agents: new Set(["a"]) }).filter(
		(w) => w.code === code && w.node_id === node,
	);
	if (found.length <= MAX_SAME_WARNINGS) return 0;
	expect(found).toHaveLength(MAX_SAME_WARNINGS + 1);
	return mergedCount(found[MAX_SAME_WARNINGS] as object);
}

describe("合并后的那一条代表的条数", () => {
	it("没声明的输入：合并的那一条代表的条数和实际一致", () => {
		for (const [count, expected] of [
			[25, 5],
			[70, 50],
		] as const) {
			const inputs = Object.fromEntries(
				names(count, "x")
					.concat(names(60, "r"))
					.map((name) => [name, "v"]),
			);
			const doc = chain([{ id: "a", kind: "package", package: "demo", node: "fetch", inputs }]);
			expect(represented(doc, "input_not_declared", "a")).toBe(expected + 0);
		}
	});

	it("必填的输入没写：合并的那一条代表的条数和实际一致", () => {
		const inputs = Object.fromEntries(names(10, "r").map((name) => [name, "v"]));
		const doc = chain([{ id: "a", kind: "package", package: "demo", node: "fetch", inputs }]);
		expect(represented(doc, "input_required", "a")).toBe(50 - MAX_SAME_WARNINGS);
	});

	it("要接运行状态的输入没接：合并的那一条代表的条数和实际一致", () => {
		const inputs = Object.fromEntries(names(10, "s").map((name) => [name, "${{ run.state }}"]));
		const doc = chain([{ id: "a", kind: "package", package: "demo", node: "state", inputs }]);
		expect(represented(doc, "input_run_state_missing", "a")).toBe(50 - MAX_SAME_WARNINGS);
	});

	it("子流程的必填参数没映射：合并的那一条代表的条数和实际一致", () => {
		const params = names(30, "p").map((name) => ({ name, type: "string", required: true }));
		const doc = OrchestrationDocument.parse({
			nodes: [
				{ id: "entry", kind: "entry" },
				{
					id: "spawn",
					kind: "async",
					params: Object.fromEntries(names(5, "p").map((name) => [name, "1"])),
				},
				{ id: "sub", kind: "subflow_entry", name: "s", params },
			],
			edges: [
				{ from: "entry", to: "spawn", kind: "chain" },
				{ from: "spawn", to: "sub", kind: "dispatch" },
			],
		});
		expect(represented(doc, "subflow_param_missing", "spawn")).toBe(25 - MAX_SAME_WARNINGS);
	});
});
