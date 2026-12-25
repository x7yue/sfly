// 01-A 顶栏右侧（#1402 切片 2）：头像叠组 · 「编辑 / 只读」Segmented 92×30 · 校验 36 · 运行 36（D-05）。
// 01-C 只读模式：只读快照态、运行禁用、校验仍可用、画布不可编辑、检查器只读横幅。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const chrome = readFileSync(fileURLToPath(new URL("./EditorChrome.tsx", import.meta.url)), "utf8");
const editor = readFileSync(
	fileURLToPath(new URL("./ScenarioEditor.tsx", import.meta.url)),
	"utf8",
);
const inspector = readFileSync(
	fileURLToPath(new URL("./inspector/Inspector.tsx", import.meta.url)),
	"utf8",
);
const header = readFileSync(
	fileURLToPath(new URL("./inspector/InspectorHeader.tsx", import.meta.url)),
	"utf8",
);
const readOnly = readFileSync(
	fileURLToPath(new URL("./inspector/read-only.tsx", import.meta.url)),
	"utf8",
);
const runState = readFileSync(
	fileURLToPath(new URL("./run-state/RunState.tsx", import.meta.url)),
	"utf8",
);

describe("顶栏右侧（01-A）", () => {
	it("头像叠组、Segmented 92×30、校验 36 次按钮、运行 36 按钮都在右上控件组", () => {
		const right = chrome.slice(chrome.indexOf("export function EditorTopRight"));
		expect(right).toContain("MutedAvatarStack");
		expect(right).toContain("<ModeSegmented");
		expect(right).toMatch(/<ModeSegmented[\s\S]*?\/>/);
		expect(right.indexOf("<ModeSegmented")).toBeLessThan(right.indexOf("校验"));
		expect(right.indexOf("校验")).toBeLessThan(right.indexOf("运行\n"));
		expect(right).toContain("ShieldCheckIcon");
		expect(right).toMatch(/size-4/);
	});

	it("Segmented 是「编辑 / 只读」两段，92×30，激活块 selection 44×24", () => {
		expect(chrome).not.toContain('["run", "运行状态"');
		expect(chrome).toContain("编辑");
		expect(chrome).toContain("只读");
		expect(chrome).toMatch(
			/aria-label="模式"[\s\S]{0,400}w-\[92px\][\s\S]{0,100}h-\[30px\]|aria-label="模式"[\s\S]{0,400}h-\[30px\][\s\S]{0,100}w-\[92px\]/,
		);
		expect(chrome).toMatch(/rounded-md[^"]*border-border[^"]*bg-secondary/);
		expect(chrome).toMatch(/bg-selection[^"]*text-foreground/);
	});

	it("D-05：运行按钮的变体由 runButtonVariant 决定（检查器打开时降为次按钮）", () => {
		const right = chrome.slice(chrome.indexOf("export function EditorTopRight"));
		expect(right).toContain("runButtonVariant(");
		expect(right).toMatch(/variant=\{runButtonVariant\(/);
	});

	it("只读快照态：queued 环点 + 「只读快照 · vN」；只读时运行禁用、校验仍可点、保存隐藏", () => {
		const right = chrome.slice(chrome.indexOf("export function EditorTopRight"));
		expect(right).toContain("snapshotLabel(");
		expect(right).toMatch(/ring-queued|border-queued/);
		expect(right).toMatch(/disabled=\{readOnly\}/);
		expect(right).toMatch(/!readOnly &&[\s\S]{0,200}保存/);
		expect(right).not.toMatch(/校验[\s\S]{0,200}disabled=\{readOnly\}/);
	});
});

describe("只读模式（01-C / D-14）", () => {
	it("运行查看态右上也有模式分段，可切回编辑 / 只读", () => {
		expect(runState).toMatch(/export function RunTopRight[\s\S]*<ModeSegmented/);
	});

	it("只读时画布不可编辑，显示已保存版本；只读模式下不显示添加节点与工具条", () => {
		expect(editor).toMatch(/const editing = mode === "edit"/);
		expect(editor).toContain("editable={editing}");
		expect(editor).toMatch(/dockStart=\{\s*editing \?/);
		expect(editor).toMatch(/dockTools=\{editing \?/);
		expect(editor).toContain("readOnly={readOnly}");
		expect(editor).toContain('initialRun ? "run" : "edit"');
	});

	it("检查器只读横幅与禁用字段", () => {
		expect(inspector).toContain("readOnly");
		expect(header).toContain("ReadOnlyBanner");
		expect(readOnly).toMatch(/只读模式/);
	});
});
