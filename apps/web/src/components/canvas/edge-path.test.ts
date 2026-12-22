import { CHAIN_WRAP_DROP } from "@sfly/orchestration";
import { describe, expect, it } from "vitest";
import { edgePath } from "./edge-path";

describe("链连线的路径", () => {
	it("同一行：直线", () => {
		expect(edgePath("chain", [0, 56], [44, 56])).toEqual({ d: "M0 56 L44 56" });
	});

	it("换到下一行（两行主链相邻）：在上一行卡片底边往下 70 处往左折回，在目标左侧 28 处（注释框的框外）竖直落下，拐角 r=10", () => {
		const { d } = edgePath("chain", [1456, 30], [0, 192]);
		expect(CHAIN_WRAP_DROP).toBe(72 / 2 + 34);
		// 水平走到拐角，竖直落到目标所在的高度附近，再水平进入目标。
		expect(d).toContain("L-18 100 Q-28 100 -28 110");
		expect(d).toContain("L-28 182 Q-28 192 -18 192");
		expect(d.endsWith("L0 192")).toBe(true);
	});

	it("两行之间夹着子流程：贴着上一行折回，不从子流程中间穿过", () => {
		const { d } = edgePath("chain", [712, 270], [0, 1606]);
		expect(d).toContain(
			`L-18 ${270 + CHAIN_WRAP_DROP} Q-28 ${270 + CHAIN_WRAP_DROP} -28 ${280 + CHAIN_WRAP_DROP}`,
		);
	});

	it("目标在上方的回绕：仍在两端之间的正中折回", () => {
		const { d } = edgePath("chain", [500, 400], [0, 100]);
		expect(d).toContain("L0 250");
	});
});
