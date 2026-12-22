import { describe, expect, it } from "vitest";
import { statusLegend } from "./status-legend";

describe("概览链路的状态图例", () => {
	it("只列出现过的状态，合并到 6 个状态 token，按固定顺序", () => {
		expect(
			statusLegend(["pending", "success", "failed", "cancelled", "success", "queued"]),
		).toEqual([
			{ kind: "ok", label: "成功" },
			{ kind: "danger", label: "失败" },
			{ kind: "queued", label: "排队中、待执行" },
			{ kind: "skipped", label: "已取消" },
		]);
	});

	it("准备中和执行中是同一个圆点：合成一项，执行中在前；只有一种时只写那一种", () => {
		expect(statusLegend(["running", "dispatched"])).toEqual([
			{ kind: "running", label: "执行中、准备中" },
		]);
		expect(statusLegend(["dispatched", "running"])).toEqual([
			{ kind: "running", label: "执行中、准备中" },
		]);
		expect(statusLegend(["dispatched"])).toEqual([{ kind: "running", label: "准备中" }]);
		expect(statusLegend(["running"])).toEqual([{ kind: "running", label: "执行中" }]);
	});

	it("等待、跳过、停止：停止与跳过、取消同为 skipped 圆点", () => {
		expect(statusLegend(["waiting", "skipped", "stopped"]).map((e) => e.kind)).toEqual([
			"warn",
			"skipped",
		]);
		expect(statusLegend(["waiting", "skipped", "stopped"])[0]?.label).toBe("等待中");
		expect(statusLegend(["waiting", "skipped", "stopped"])[1]?.label).toBe("已跳过、已停止");
	});

	it("没有节点：没有图例", () => {
		expect(statusLegend([])).toEqual([]);
	});
});
