import type { RunFocusItem } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { countAttention, focusPreview } from "./focus-preview";

type Item = Pick<RunFocusItem, "node_id" | "chart" | "anomaly">;

const warn = { kind: "log", level: "warn", at: "2026-01-01T00:00:00.000Z", message: "慢" } as const;
const item = (node_id: string, chart: string, anomaly: Item["anomaly"] = null): Item => ({
	node_id,
	chart,
	anomaly,
});

/** 控制面排好的读数：有异常的在最前，其余按作者的顺序。 */
const ITEMS = [
	item("sys_mon", "内存使用率", warn),
	item("load", "下单延迟", warn),
	item("load", "母单量"),
	item("proc_mon", "CPU"),
	item("load", "子单量"),
	item("load", "拒单数"),
];

describe("只放得下几项时显示哪几项", () => {
	it("按读数的顺序取前几项（控制台的运行块按宽度放 3 或 4 格），其余只计数", () => {
		const preview = focusPreview(ITEMS, 4);
		expect(preview.shown.map((i) => i.chart)).toEqual(["内存使用率", "下单延迟", "母单量", "CPU"]);
		expect(preview.more).toBe(2);
	});

	it("不到上限时全部显示，没有「还有 N 个」", () => {
		const preview = focusPreview(ITEMS.slice(0, 2), 4);
		expect(preview.shown.map((i) => i.chart)).toEqual(["内存使用率", "下单延迟"]);
		expect(preview.more).toBe(0);
	});

	it("「N 项需要注意」数全部有异常的项，含没显示出来的", () => {
		expect(countAttention(focusPreview(ITEMS, 1).shown)).toBe(1);
		expect(countAttention(ITEMS)).toBe(2);
		expect(countAttention(ITEMS.filter((i) => i.node_id === "proc_mon"))).toBe(0);
	});
});
