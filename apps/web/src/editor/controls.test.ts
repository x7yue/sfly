// 01-A / 01-C / D-05（#1402 切片 2）：顶栏右侧控件与只读模式的纯逻辑。
import { describe, expect, it } from "vitest";
import { isModePressed, runButtonVariant, snapshotLabel, validateLabel } from "./controls";

describe("模式分段（编辑 / 只读，D-14）", () => {
	it("编辑态按下「编辑」，只读态和运行查看态按下「只读」", () => {
		expect(isModePressed("edit", "edit")).toBe(true);
		expect(isModePressed("edit", "readonly")).toBe(false);
		expect(isModePressed("readonly", "edit")).toBe(false);
		expect(isModePressed("readonly", "readonly")).toBe(true);
		// 运行查看是只读视图：只读按下（运行查看走 02 运行监控的「打开场景」带 ?run=）。
		expect(isModePressed("run", "readonly")).toBe(true);
		expect(isModePressed("run", "edit")).toBe(false);
	});
});

describe("运行按钮变体（D-05）", () => {
	it("检查器打开时降为次按钮，关闭时是主按钮", () => {
		expect(runButtonVariant({ unsaved: false, inspectorOpen: true, readOnly: false })).toBe(
			"default",
		);
		expect(runButtonVariant({ unsaved: false, inspectorOpen: false, readOnly: false })).toBe(
			"primary",
		);
	});
	it("有未保存的修改时白色主操作是保存，运行是次按钮", () => {
		expect(runButtonVariant({ unsaved: true, inspectorOpen: false, readOnly: false })).toBe(
			"default",
		);
	});
	it("只读快照里运行禁用（样式仍是主按钮的禁用态）", () => {
		expect(runButtonVariant({ unsaved: false, inspectorOpen: false, readOnly: true })).toBe(
			"primary",
		);
	});
});

describe("校验按钮状态（01-A / 01-C）", () => {
	it("校验中 → 校验通过 → 警告 / 字段错误", () => {
		expect(validateLabel(true, 0, 0)).toBe("校验中");
		expect(validateLabel(true, 2, 3)).toBe("校验中");
		expect(validateLabel(false, 0, 0)).toBe("校验通过");
		expect(validateLabel(false, 0, 2)).toBe("2 条警告");
		expect(validateLabel(false, 1, 2)).toBe("1 处字段错误");
	});
});

describe("只读快照保存态（01-C）", () => {
	it("「只读快照 · vN」，没有保存过版本时写未保存过", () => {
		expect(snapshotLabel(12)).toBe("只读快照 · v12");
		expect(snapshotLabel(0)).toBe("只读快照 · 未保存过");
	});
});
