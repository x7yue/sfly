import type { RunPresetView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunPresetInfo } from "./RunPresetInfo";

describe("RunPresetInfo 触发器文案（沿用 vs 已临时修改）", () => {
	const render = (preset: RunPresetView) =>
		renderToStaticMarkup(createElement(RunPresetInfo, { preset }));

	it("没有临时修改时只显示预设名称，不标「已临时修改」也不写「触发时已固定」", () => {
		const html = render({
			id: "p1",
			name: "压测 A 集群",
			params: ["host", "steps"],
			overridden_params: [],
		});
		expect(html).toContain("预设：压测 A 集群");
		expect(html).not.toContain("已临时修改");
		expect(html).not.toContain("触发时已固定");
	});

	it("兼容历史运行（没有 overridden_params 字段）：按没有临时修改显示", () => {
		const html = render({
			id: "p1",
			name: "压测 A 集群",
			params: ["host"],
		});
		expect(html).toContain("预设：压测 A 集群");
		expect(html).not.toContain("已临时修改");
	});

	it("有临时修改时顶栏标出「已临时修改」", () => {
		const html = render({
			id: "p1",
			name: "压测 A 集群",
			params: ["host", "steps"],
			overridden_params: ["steps"],
		});
		expect(html).toContain("预设：压测 A 集群");
		expect(html).toContain("已临时修改");
	});
});
