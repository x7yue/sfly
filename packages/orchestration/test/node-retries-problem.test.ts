import { NODE_RETRIES_MAX } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { nodeRetriesProblem } from "../src/node-config.js";
import { type StructureDocument, structureWarnings } from "../src/structure.js";

describe("节点的重试次数不合格的说明", () => {
	it("没写、0、上限以内：没有问题", () => {
		for (const ok of [undefined, 0, 1, NODE_RETRIES_MAX]) {
			expect(nodeRetriesProblem("a", ok), String(ok)).toBeUndefined();
		}
	});

	it("超过上限、负数、小数、字符串、null：同一句话，写明节点、范围和实际的值", () => {
		expect(nodeRetriesProblem("a", NODE_RETRIES_MAX + 1)).toBe(
			"节点 a：retries 必须是 0 到 100 之间的整数，实际是 101",
		);
		for (const bad of [-1, 1.5, "3", null]) {
			expect(nodeRetriesProblem("a", bad), String(bad)).toMatch(/^节点 a：retries 必须是 0 到 100/);
		}
	});
});

const doc = (retries: unknown): StructureDocument =>
	({
		default_agent: "a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id: "w", kind: "package", package: "p", node: "n", inputs: {}, retries },
		],
		edges: [{ from: "entry", to: "w", kind: "chain" }],
	}) as unknown as StructureDocument;

describe("结构检查里的重试次数", () => {
	it("超过上限：给这个节点的 retries 一条警告（触发前的预检据此阻断）", () => {
		const warnings = structureWarnings(doc(1000));

		expect(warnings.filter((w) => w.code === "retries_out_of_range")).toEqual([
			expect.objectContaining({
				node_id: "w",
				input: "retries",
				message: expect.stringContaining("retries 必须是 0 到 100 之间的整数，实际是 1000"),
			}),
		]);
	});

	it("上限以内和没写：没有这条警告", () => {
		for (const ok of [undefined, 0, NODE_RETRIES_MAX]) {
			expect(
				structureWarnings(doc(ok)).filter((w) => w.code === "retries_out_of_range"),
				String(ok),
			).toEqual([]);
		}
	});
});
