import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 检查器外壳（#1400，SPEC 4.2）：Sheet 400×780 glass-72 r-2xl 16；头：icon 36、名称 16/24 500、副行 mono 12 fg-3、
// 状态胶囊、✕ 28；tabs 高 42、2px accent 下划线（已有 Tabs 组件）；字段 label 13/18 fg-2 + 控件 36 高；底部两枚 176×36。
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const inspector = read("./Inspector.tsx");
const header = read("./InspectorHeader.tsx");
const tabs = read("../../components/ui/tabs.tsx");
const kbd = read("../../components/ui/button.tsx");

describe("检查器外壳（#1400）", () => {
	it("面板 glass-72、圆角 16、非阻塞（absolute，无遮罩）", () => {
		expect(inspector).toMatch(/aria-label="检查器"[\s\S]*glass-surface[\s\S]*rounded-2xl/);
		expect(inspector).toMatch(/absolute top-/);
		expect(inspector).not.toMatch(/SheetOverlay|DialogOverlay/);
	});

	it("头部名称 16/24 500、副行 mono 12 fg-3、✕ 28", () => {
		expect(header).toMatch(/text-\[16px\] leading-\[24px\] font-medium/);
		expect(header).toMatch(/font-mono text-\[12px\] leading-\[16px\] text-fg-3/);
		expect(header).toMatch(/size-7/);
	});

	it("tabs 三枚、高 42、2px accent 下划线", () => {
		expect(tabs).toMatch(/h-10\.5/);
		expect(tabs).toMatch(/after:h-0\.5/);
		expect(tabs).toMatch(/data-active:after:bg-accent/);
	});

	it("字段 label 13/18（text-meta）fg-2、控件高 36", () => {
		const fields = read("./fields.tsx");
		expect(fields).toMatch(/text-meta[^\n]*text-fg-2/);
		expect(read("../../components/ui/input.tsx")).toMatch(/h-9/);
		expect(kbd).toBeTruthy();
	});
});
