/**
 * 01-A 顶栏右侧控件与 01-C 只读模式的纯逻辑（#1402 切片 2；单测见 controls.test.ts）。
 *
 * 画布模式三种：编辑（`edit`）、只读快照（`readonly`，看已保存版本）、运行查看（`run`，叠加一次运行的节点状态）。
 * D-14：模式分段只有「编辑 / 只读」两段；运行查看是只读视图（只读段按下），入口是 `?run=` 与 R 快捷键，
 * 从运行监控页的「打开场景」进来。
 */
export type EditorMode = "edit" | "readonly" | "run";

/** 模式分段的两个选项（D-14）。 */
export const MODE_OPTIONS = [
	{ value: "edit", label: "编辑" },
	{ value: "readonly", label: "只读" },
] as const;

/** 分段里这一段是否按下：运行查看是只读视图，所以按下「只读」。 */
export function isModePressed(mode: EditorMode, option: (typeof MODE_OPTIONS)[number]["value"]) {
	return option === "edit" ? mode === "edit" : mode !== "edit";
}

/**
 * 顶栏「运行」按钮的变体：
 * - D-05：检查器打开时降为次按钮（白色主操作让给检查器里的「发起运行」），检查器关闭时恢复主按钮。
 * - 有未保存的修改（或还没保存过版本）时白色主操作是「保存」，运行是次按钮。
 * - 只读快照里运行禁用；样式按画板仍是主按钮（禁用态由 Button 的 disabled token 接管）。
 */
export function runButtonVariant({
	unsaved,
	inspectorOpen,
	readOnly,
}: {
	unsaved: boolean;
	inspectorOpen: boolean;
	readOnly: boolean;
}): "primary" | "default" {
	if (readOnly) return "primary";
	return !unsaved && !inspectorOpen ? "primary" : "default";
}

/** 顶栏「校验」按钮的状态文字：先校验中，再看字段错误与警告，都没有是校验通过。 */
export function validateLabel(validating: boolean, fieldErrors: number, warnings: number): string {
	if (validating) return "校验中";
	if (fieldErrors > 0) return `${fieldErrors} 处字段错误`;
	if (warnings > 0) return `${warnings} 条警告`;
	return "校验通过";
}

/** 01-C 只读快照的保存态文字。 */
export function snapshotLabel(version: number): string {
	return version > 0 ? `只读快照 · v${version}` : "只读快照 · 未保存过";
}
