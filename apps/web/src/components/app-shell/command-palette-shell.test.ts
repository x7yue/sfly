import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 命令面板外壳（#1400，SPEC 4.2）：520×712 glass-72 r-xl 14；顶栏 52（搜索 18 + 输入 16/22 + esc kbd）；
// 列表行高 36、组标 28、选中行 selection + 2px accent 左条；底栏 40、上方 glass-line；kbd border-strong 高 22。
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const command = read("../ui/command.tsx");
const palette = read("./CommandPalette.tsx");
const kbd = read("../ui/kbd.tsx");

describe("命令面板外壳（#1400）", () => {
	it("弹窗 520×712、圆角 14、glass-72、内部不再铺实色底", () => {
		expect(command).toMatch(/CommandDialog[\s\S]*w-\[520px\]/);
		expect(command).toMatch(/CommandDialog[\s\S]*h-\[712px\]/);
		expect(command).toMatch(/h-\[712px\][^\n]*rounded-xl/);
		expect(command).toMatch(/CommandPrimitive[\s\S]*bg-transparent/);
	});

	it("顶栏高 52、搜索图标 18、输入 16/22，带 esc 按键", () => {
		expect(command).toMatch(/command-input-wrapper[\s\S]*h-\[52px\]/);
		expect(command).toMatch(/<SearchIcon className="size-\[18px\]/);
		expect(command).toMatch(/text-\[16px\] leading-\[22px\]/);
		expect(command).toMatch(/<KeyHint keys="Esc" \/>/);
	});

	it("列表行高 36、组标 28、选中行 selection + 2px accent 左条、图标 15、标题 14/22", () => {
		expect(command).toMatch(/CommandPrimitive\.Item[\s\S]*h-9/);
		expect(command).toMatch(/data-selected:bg-selection/);
		expect(command).toMatch(/data-selected:before:bg-accent/);
		expect(command).toMatch(/w-0\.5/);
		expect(command).toMatch(/\[&_svg:not\(\[class\*='size-'\]\)\]:size-\[15px\]/);
		expect(command).toMatch(/text-\[14px\] leading-\[22px\]/);
		expect(command).toMatch(/text-\[12px\] leading-\[16px\]/);
		expect(command).toMatch(/cmdk-group-heading[\s\S]*h-7/);
	});

	it("底栏高 40、上分隔 glass-line、打开/重跑/更多动作与结果数", () => {
		expect(palette).toMatch(/h-10[^\n]*border-t border-glass-line/);
		expect(palette).toContain("打开");
		expect(palette).toContain("重跑");
		expect(palette).toContain("更多动作");
		expect(palette).toContain("项结果");
	});

	it("kbd 按 00-A：border-strong、高 22（h-5.5）", () => {
		expect(kbd).toMatch(/h-5\.5/);
		expect(kbd).toMatch(/border border-border-strong/);
	});
});
