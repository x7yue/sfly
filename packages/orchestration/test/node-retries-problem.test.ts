import { NODE_RETRIES_MAX } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { nodeRetriesProblem } from "../src/node-config.js";
import { type StructureDocument, structureWarnings } from "../src/structure.js";

describe("重试次数的校验说明", () => {
	it("重试次数的校验说明：基本情形", () => {
		for (const ok of [undefined, 0, 1, NODE_RETRIES_MAX]) {
			expect(nodeRetriesProblem("a", ok), String(ok)).toBeUndefined();
		}
	});

	it("重试次数的校验说明：场景 2", () => {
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

describe("结构检查中的重试次数", () => {
	it("结构检查中的重试次数：基本情形", () => {
		const warnings = structureWarnings(doc(1000));

		expect(warnings.filter((w) => w.code === "retries_out_of_range")).toEqual([
			expect.objectContaining({
				node_id: "w",
				input: "retries",
				message: expect.stringContaining("retries 必须是 0 到 100 之间的整数，实际是 1000"),
			}),
		]);
	});

	it("结构检查中的重试次数：场景 2", () => {
		for (const ok of [undefined, 0, NODE_RETRIES_MAX]) {
			expect(
				structureWarnings(doc(ok)).filter((w) => w.code === "retries_out_of_range"),
				String(ok),
			).toEqual([]);
		}
	});
});
