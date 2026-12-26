// 01-A 顶栏（#1402）：返回钮 32 · 场景编排面包屑 · 场景名 16/24 500 · 版本钮 32（104×32，mono 版本号 + 草稿 tag + chev）·
// 保存态 8px ok 点 + 「已保存 HH:mm」12/16 fg-3。保存态和版本钮都不新增 Tab 停靠点。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./EditorChrome.tsx", import.meta.url)), "utf8");

describe("场景编排顶栏（01-A）", () => {
	it("返回钮 32 + 面包屑 + 场景名 16/24 500", () => {
		expect(source).toMatch(
			/aria-label="返回场景编排"[\s\S]{0,120}buttonVariants\(\{ variant: "ghost", size: "icon" \}\)/,
		);
		expect(source).toContain("场景编排");
		expect(source).toMatch(
			/<h1 className="[^"]*text-\[16px\][^"]*leading-\[24px\][^"]*font-medium/,
		);
		expect(source).not.toMatch(/<h1 className="[^"]*text-lead/);
	});

	it("版本钮 32 高、至少 104 宽（带草稿徽标按内容撑宽、单行不竖排），mono 版本号 + 草稿 tag + chev，仍是「版本历史」链接", () => {
		expect(source).toContain("h-8");
		expect(source).toContain("min-w-[104px]");
		expect(source).toContain("whitespace-nowrap");
		// 不再是固定宽度（固定 104 时「草稿」徽标被挤成竖排两行）。
		expect(source).not.toMatch(/\sw-\[104px\]/);
		expect(source).toContain("rounded-md");
		expect(source).toContain("bg-secondary");
		expect(source).toContain("font-mono");
		expect(source).toContain("草稿");
		expect(source).toMatch(/ChevronDownIcon/);
		expect(source).not.toMatch(/size-\[12px\]/);
		expect(source).toContain('aria-label="版本历史"');
	});

	it("已保存态：8px ok 实心点 + 「已保存 HH:mm」12/16 muted-foreground", () => {
		expect(source).toMatch(/size-2[^"]*rounded-full[^"]*bg-ok/);
		expect(source).toMatch(/text-\[12px\][^"]*leading-\[16px\][^"]*text-muted-foreground/);
		expect(source).toContain("已保存");
		expect(source).toContain("formatHourMinute");
		expect(source).not.toContain(">已保存</span>");
	});
});
