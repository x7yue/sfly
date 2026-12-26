import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 命令面板外壳（docs/DESIGN-SYSTEM.md §3.4 / v2 1920）：640 宽（--command-w）、最高 720、r-2xl 24、实体浮层；
// 顶栏 56（搜索 16 + 输入 16/24 + esc kbd）；列表行高 36、组标 28、选中行 selection + 4px primary 左条；
// 底栏 40、上方 border；kbd border-strong 高 24。
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const command = read("../ui/command.tsx");
const palette = read("./CommandPalette.tsx");
const kbd = read("../ui/kbd.tsx");

describe("命令面板外壳（#1400）", () => {
	it("弹窗 640 宽（--command-w）、最高 720、圆角 24（rounded-2xl）、实体浮层、内部不再铺实色底", () => {
		expect(command).toMatch(/CommandDialog[\s\S]*w-\(--command-w\)/);
		expect(command).toMatch(/CommandDialog[\s\S]*h-\[min\(720px,calc\(100dvh-96px\)\)\]/);
		expect(command).toMatch(/h-\[min\(720px,calc\(100dvh-96px\)\)\][^\n]*rounded-2xl/);
		expect(command).toMatch(/CommandPrimitive[\s\S]*bg-transparent/);
	});

	it("顶栏高 56、搜索图标 16、输入 16/24，带 esc 按键", () => {
		expect(command).toMatch(/command-input-wrapper[\s\S]*h-14/);
		expect(command).toMatch(/<SearchIcon className="size-4 /);
		expect(command).toMatch(/text-lead text-foreground/);
		expect(command).toMatch(/<KeyHint keys="Esc" \/>/);
	});

	it("列表行高 36、组标 28、选中行 selection + 4px primary 左条、图标 16、正文 14/20", () => {
		expect(command).toMatch(/CommandPrimitive\.Item[\s\S]*h-9/);
		expect(command).toMatch(/data-selected:bg-selection/);
		expect(command).toMatch(/data-selected:before:bg-primary/);
		expect(command).toMatch(/before:w-1 /);
		expect(command).toMatch(/\[&_svg:not\(\[class\*='size-'\]\)\]:size-4/);
		expect(command).toMatch(/px-3 text-body/);
		expect(command).toMatch(/text-mono-sm/);
		expect(command).toMatch(/cmdk-group-heading[\s\S]*h-7/);
	});

	it("底栏高 40、上分隔 border、打开/重跑/更多动作与结果数", () => {
		expect(palette).toMatch(/h-10[^\n]*border-t border-border/);
		expect(palette).toContain("打开");
		expect(palette).toContain("重跑");
		expect(palette).toContain("更多动作");
		expect(palette).toContain("项结果");
	});

	it("kbd：border-strong、高 24（h-6）、r-sm 4", () => {
		expect(kbd).toMatch(/h-6/);
		expect(kbd).toMatch(/rounded-sm border border-border-strong/);
	});
});
