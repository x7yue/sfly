import { describe, expect, it } from "vitest";
import { clampPanelWidth } from "./panel-width";

describe("clampPanelWidth", () => {
	it("范围内的宽度原样保留（取整）", () => {
		expect(clampPanelWidth(520.4, 1440, 400)).toBe(520);
	});
	it("不小于下限", () => {
		expect(clampPanelWidth(200, 1440, 400)).toBe(400);
	});
	it("不大于视口宽度的 50%", () => {
		expect(clampPanelWidth(2000, 1440, 400)).toBe(720);
	});
	it("没有保存过宽度时用下限", () => {
		expect(clampPanelWidth(null, 1440, 400)).toBe(400);
		expect(clampPanelWidth(null, 1440, 460)).toBe(460);
	});
	it("视口窄到 50% 不足下限时仍用下限", () => {
		expect(clampPanelWidth(500, 500, 400)).toBe(400);
	});
	it("给左边的内容留出 reserve：上限取视口 50% 与「视口减 reserve」里小的那个", () => {
		expect(clampPanelWidth(2000, 1280, 400, 742)).toBe(538);
		expect(clampPanelWidth(2000, 1440, 400, 742)).toBe(698);
		expect(clampPanelWidth(2000, 1920, 400, 742)).toBe(960);
	});
	it("留出 reserve 之后放不下下限时仍用下限", () => {
		expect(clampPanelWidth(2000, 1024, 400, 742)).toBe(400);
	});
});
