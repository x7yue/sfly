import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { clampPanelWidth, INSPECTOR_MIN_WIDTH } from "#/lib/panel-width";
import {
	DOCK_INSPECTOR_GAP,
	DOCK_LEFT_CLEAR,
	DOCK_MINIMAP_GAP,
	DOCK_WIDTH,
	FLOAT_GAP,
	INSPECTOR_SIZE,
	MINIMAP_COLLAPSED_SIZE,
	MINIMAP_SIZE,
	MINIMAP_THUMB,
	minimapLifted,
} from "./geometry";

const read = (rel: string) =>
	readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replace(
		/\/\*[\s\S]*?\*\//g,
		"",
	);

describe("画布周边 chrome 几何（#1400 切片 5）", () => {
	it("minimap：展开 160×104、缩略图 140×68 @(10,30)、收起 44×40", () => {
		expect(MINIMAP_SIZE).toEqual({ width: 160, height: 104 });
		expect(MINIMAP_THUMB).toEqual({ x: 10, y: 30, width: 140, height: 68 });
		expect(MINIMAP_COLLAPSED_SIZE).toEqual({ width: 44, height: 40 });
	});

	it("1280×800 展开侧栏（凹槽 994、检查器 372）：收起的小地图与工具条并排放得下、不重叠", () => {
		const well = 994;
		const inspectorSpace = 372 + 12;
		// 左：边距 12 + 收起的小地图 44 + 间距 4 = 60；右：检查器 372 + 边距 12 + 间距 8 = 392；加工具条 542 正好 994。
		expect(DOCK_LEFT_CLEAR).toBe(FLOAT_GAP + MINIMAP_COLLAPSED_SIZE.width + DOCK_MINIMAP_GAP);
		expect(DOCK_LEFT_CLEAR + DOCK_WIDTH + inspectorSpace + DOCK_INSPECTOR_GAP).toBe(well);
		expect(DOCK_MINIMAP_GAP).toBeGreaterThan(0);
	});

	it("展开的小地图同一行放不下时抬到工具条上方：1280×800 抬、1440 不抬", () => {
		expect(minimapLifted(994, 372 + 12)).toBe(true);
		expect(minimapLifted(1154, 400 + 12)).toBe(false);
		expect(minimapLifted(1154, 404 + 12)).toBe(false);
		expect(minimapLifted(undefined, 0)).toBe(false);
	});

	it("检查器默认 400 宽（高度随凹槽自适应），拖动下限 360，上限视口 50%", () => {
		expect(INSPECTOR_SIZE).toEqual({ width: 400 });
		expect(INSPECTOR_MIN_WIDTH).toBe(360);
		expect(clampPanelWidth(null, 1154, INSPECTOR_MIN_WIDTH, 0, INSPECTOR_SIZE.width)).toBe(400);
		expect(clampPanelWidth(392, 1154, INSPECTOR_MIN_WIDTH)).toBe(392);
		expect(clampPanelWidth(300, 1154, INSPECTOR_MIN_WIDTH)).toBe(360);
		expect(clampPanelWidth(2000, 1920, INSPECTOR_MIN_WIDTH)).toBe(960);
		expect(clampPanelWidth(300, 640, INSPECTOR_MIN_WIDTH)).toBe(360);
	});

	it("FlowCanvas：小地图收起态是 44×40 按钮、展开态有「概览」头与收起按钮，都走 toggleMinimap", () => {
		const canvas = read("./FlowCanvas.tsx");
		expect(canvas).toContain("MINIMAP_COLLAPSED_SIZE");
		expect(canvas).toContain("MINIMAP_THUMB");
		expect(canvas).toContain('aria-label="收起小地图"');
		expect(canvas).toContain('aria-label="展开小地图"');
		expect(canvas).toContain("概览");
		expect(canvas).toContain("minimapLifted");
	});
});
