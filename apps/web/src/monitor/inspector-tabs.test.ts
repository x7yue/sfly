import { describe, expect, it } from "vitest";
import { INSPECTOR_TABS, type InspectorTab, legacyDestination } from "./inspector-tabs";
import { PANEL_TABS } from "./run-link";

/**
 * 检查器页签的重排（#1403 切片 2，D-13）：旧底部面板的五个页签收进日志抽屉与检查器的两个页签，
 * 一个功能入口都不能丢。
 */
describe("检查器页签", () => {
	it("两个页签：运行、输入输出（顺序与设计稿一致）", () => {
		expect(INSPECTOR_TABS.map((t) => t.label)).toEqual(["运行", "输入输出"]);
		expect(INSPECTOR_TABS.map((t) => t.id)).toEqual(["run", "io"] satisfies InspectorTab[]);
	});

	it("旧「日志」页签收进日志抽屉，不再占检查器的页签", () => {
		expect(legacyDestination("logs")).toEqual({ kind: "drawer" });
	});

	it("旧的「动作」「尝试」页签落在「运行」页签", () => {
		expect(legacyDestination("actions")).toEqual({ kind: "tab", tab: "run" });
		expect(legacyDestination("attempts")).toEqual({ kind: "tab", tab: "run" });
	});

	it("旧的「输入输出」「产物」页签落在「输入输出」页签", () => {
		expect(legacyDestination("io")).toEqual({ kind: "tab", tab: "io" });
		expect(legacyDestination("artifacts")).toEqual({ kind: "tab", tab: "io" });
	});

	it("旧页签每一个都有去处", () => {
		for (const tab of PANEL_TABS) {
			const target = legacyDestination(tab);
			expect(target.kind === "drawer" || INSPECTOR_TABS.some((t) => t.id === target.tab)).toBe(
				true,
			);
		}
	});
});
