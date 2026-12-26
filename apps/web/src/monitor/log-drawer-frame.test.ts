import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOG_DRAWER_SIZE } from "./LogDrawerFrame";

const src = readFileSync(fileURLToPath(new URL("./LogDrawerFrame.tsx", import.meta.url)), "utf8");

describe("日志抽屉外框（切片 5）", () => {
	it("外框 720×280 实体浮层（bg-popover + border + shadow-modal）r-lg 16", () => {
		expect(LOG_DRAWER_SIZE).toEqual({ width: 720, height: 280 });
		expect(src).toMatch(/bg-popover/);
		expect(src).toMatch(/border border-border/);
		expect(src).toMatch(/rounded-lg/);
		expect(src).toMatch(/width: LOG_DRAWER_SIZE\.width/);
		expect(src).toMatch(/height: LOG_DRAWER_SIZE\.height/);
	});

	it("头部 40：标题 13/18 foreground、副题与右侧状态 12/16 muted-foreground、底边 border", () => {
		expect(src).toMatch(/h-10/);
		expect(src).toMatch(/text-\[13px\] leading-\[18px\] text-foreground/);
		expect(src).toMatch(/text-\[12px\] leading-\[16px\] text-muted-foreground/);
		expect(src).toMatch(/border-b border-border/);
	});

	it("正文 surface-inset mono 13/21", () => {
		expect(src).toMatch(/bg-surface-inset/);
		expect(src).toMatch(/font-mono text-\[13px\] leading-\[21px\]/);
	});
});
