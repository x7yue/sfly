import { describe, expect, it } from "vitest";
import { type LayoutDocument, NODE_SIZE, SUBFLOW_BOX, subflowRegions } from "../src/index.js";

/**
 * 画布节点几何的定值（docs/design/iris/M4-spec/SPEC.md 的第 4.2 节 / docs/design/iris/M4-spec/SPEC.md 的第 5.10 节、pages-core.md 的第 1.8 节）：
 * 节点卡 232×72；子流程框 568×372，标题栏 44，内边距 12。
 */
describe("画布节点几何定值", () => {
	it("节点卡 232×72", () => {
		expect(NODE_SIZE).toEqual({ width: 232, height: 72 });
	});

	it("子流程框 568×372、标题栏 44、内边距 12", () => {
		expect(SUBFLOW_BOX).toEqual({ width: 568, height: 372, header: 44, padding: 12 });
	});

	it("只有一两个节点的子流程也画成 568×372 的框，卡片离框左 12、标题栏下 12", () => {
		const doc: LayoutDocument = {
			nodes: [
				{ id: "sub", kind: "subflow_entry", position: { x: 100, y: 200 } },
				{ id: "a", kind: "package", position: { x: 100 + NODE_SIZE.width + 44, y: 200 } },
			],
			edges: [{ from: "sub", to: "a", kind: "chain" }],
		};
		expect(subflowRegions(doc)).toEqual([
			{
				entry: "sub",
				members: ["sub", "a"],
				box: { x: 100 - 12, y: 200 - 56, w: 568, h: 372 },
			},
		]);
	});

	it("成员多到超过 568 宽时框向右长，高度仍至少 372", () => {
		const doc: LayoutDocument = {
			nodes: [
				{ id: "sub", kind: "subflow_entry", position: { x: 0, y: 0 } },
				{ id: "a", kind: "package", position: { x: 276, y: 0 } },
				{ id: "b", kind: "package", position: { x: 552, y: 0 } },
				{ id: "c", kind: "package", position: { x: 828, y: 0 } },
			],
			edges: [
				{ from: "sub", to: "a", kind: "chain" },
				{ from: "a", to: "b", kind: "chain" },
				{ from: "b", to: "c", kind: "chain" },
			],
		};
		const [region] = subflowRegions(doc);
		expect(region?.box).toEqual({ x: -12, y: -56, w: 828 + 232 + 12 + 12, h: 372 });
	});
});
