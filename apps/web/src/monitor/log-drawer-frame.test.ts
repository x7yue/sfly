import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOG_DRAWER_SIZE } from "./LogDrawerFrame";

const src = readFileSync(fileURLToPath(new URL("./LogDrawerFrame.tsx", import.meta.url)), "utf8");

describe("日志抽屉外框（切片 5）", () => {
	it("外框 720×280 glass-72 r-xl", () => {
		expect(LOG_DRAWER_SIZE).toEqual({ width: 720, height: 280 });
		expect(src).toMatch(/glass-surface/);
		expect(src).toMatch(/rounded-xl/);
		expect(src).toMatch(/width: LOG_DRAWER_SIZE\.width/);
		expect(src).toMatch(/height: LOG_DRAWER_SIZE\.height/);
	});

	it("头部 40：标题 13/18 fg-1、副题与右侧状态 12/16 fg-3、分隔线 glass-line", () => {
		expect(src).toMatch(/h-10/);
		expect(src).toMatch(/text-\[13px\] leading-\[18px\] text-fg-1/);
		expect(src).toMatch(/text-\[12px\] leading-\[16px\] text-fg-3/);
		expect(src).toMatch(/border-glass-line/);
	});

	it("正文 sunk mono 13/21", () => {
		expect(src).toMatch(/bg-sunk/);
		expect(src).toMatch(/font-mono text-\[13px\] leading-\[21px\]/);
	});
});
