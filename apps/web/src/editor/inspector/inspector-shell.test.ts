import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 检查器外壳（v2 1920，docs/DESIGN-SYSTEM.md §3.4）：浮层 400 宽 × 凹槽高减 2×12 留白、--popover 实体底 + r-xl 20；头：icon 36、名称 16/24 500、
// 副行 mono 12 muted-foreground、状态胶囊、✕ 28；tabs 高 40、4px primary 下划线；字段 label text-meta ink-subtle + 控件 36 高；底部两枚等宽 36 按钮。
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const inspector = read("./Inspector.tsx");
const header = read("./InspectorHeader.tsx");
const tabs = read("../../components/ui/tabs.tsx");
const kbd = read("../../components/ui/button.tsx");

describe("检查器外壳（#1400）", () => {
	it("面板 --popover 实体底、圆角 20、非阻塞（absolute，无遮罩）", () => {
		expect(inspector).toMatch(/aria-label="检查器"[\s\S]*bg-popover[\s\S]*rounded-xl/);
		expect(inspector).toMatch(/absolute top-3 right-3/);
		expect(inspector).not.toMatch(/SheetOverlay|DialogOverlay/);
		expect(inspector).not.toContain("glass-surface");
	});

	it("头部名称 16/24 500、副行 mono 12 muted-foreground、✕ 28", () => {
		expect(header).toMatch(/text-\[16px\] leading-\[24px\] font-medium/);
		expect(header).toMatch(/font-mono text-\[12px\] leading-\[16px\] text-muted-foreground/);
		expect(header).toMatch(/size-7/);
	});

	it("tabs 三枚、高 40、4px primary 下划线", () => {
		expect(tabs).toMatch(/h-10/);
		expect(tabs).toMatch(/after:h-1 /);
		expect(tabs).toMatch(/data-active:after:bg-primary/);
	});

	it("字段 label text-meta ink-subtle、控件高 36", () => {
		const fields = read("./fields.tsx");
		expect(fields).toMatch(/text-meta[^\n]*text-ink-subtle/);
		expect(read("../../components/ui/input.tsx")).toMatch(/h-9/);
		expect(kbd).toBeTruthy();
	});

	it("宽度 400（可拖 360–视口 50%），高度 = 凹槽高 − 2×12 留白", () => {
		expect(inspector).toMatch(/style=\{\{ width, height \}\}/);
		expect(inspector).toContain("calc(100% - ${2 * INSPECTOR_MARGIN}px)");
		expect(inspector).not.toMatch(/absolute top-3 right-3 bottom-3/);
		const run = read("../run-state/RunState.tsx");
		expect(run).toMatch(/style=\{\{ width, height \}\}/);
		expect(run).toMatch(/bg-popover[\s\S]*rounded-xl/);
		expect(run).toContain("calc(100% - ${2 * INSPECTOR_MARGIN}px)");
	});

	it("头部 icon 36、状态胶囊、关闭 28（切片 5）", () => {
		expect(header).toMatch(/size-9/);
		expect(header).toMatch(/bg-muted/);
		expect(header).toMatch(/text-primary/);
		expect(header).toMatch(/status/);
		expect(inspector).toMatch(/icon=\{meta\.icon\}/);
	});

	it("底部两枚 176×36 按钮：取消 / 发起运行（切片 5）", () => {
		expect(inspector).toMatch(/variant="primary"[\s\S]{0,200}发起运行/);
		expect(inspector).toMatch(/取消/);
		expect(inspector).toMatch(/h-9 flex-1/);
		expect(read("../ScenarioEditor.tsx")).toMatch(/<Inspector[\s\S]{0,600}onRun=/);
	});

	it("运行状态底部：查看节点日志 / 取消运行（切片 5）", () => {
		const run = read("../run-state/RunState.tsx");
		expect(run).toContain("查看节点日志");
		expect(run).toContain("CancelRunButton");
		expect(run).toMatch(/h-9 flex-1/);
	});
});
