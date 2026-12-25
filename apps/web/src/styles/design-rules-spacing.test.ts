import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countByFile, detailOf, ratchetViolations, readSources } from "./design-rules-support";

/**
 * 4px 间距、控件高度、裸控件与手写分割线的自动守卫（MASTER-PLAN §0.3 / §0.4，02-design-system-spec §2.6 的 S1 / S2 / C1 / C2 / C3）。
 *
 * 现状是「首版 ratchet」（Wave 2A）：`components/ui/**` 与 `components/app-shell/**` 已清零、零容忍；
 * 业务页面（Wave 3 各域迁移）登记在下面的表里，只许减少不许增加——某文件清零后删掉那一行。
 * 纯函数都导出给反例夹具直接用：喂一行样例字符串就能证明规则会拦 / 会放。
 */

const webRoot = join(import.meta.dirname, "..", "..");
const srcDir = join(webRoot, "src");
const sources = readSources(srcDir);

// ───────────────────────── 纯函数 ─────────────────────────

/** 剥掉 Tailwind 变体前缀（`md:`, `data-[a=b]:`, `[&_svg]:` 等，方括号里的冒号不算）与末尾的 `!`。 */
export function splitVariant(raw: string): string {
	let depth = 0;
	let last = -1;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (c === "[") depth++;
		else if (c === "]") depth--;
		else if (c === ":" && depth === 0) last = i;
	}
	return (last >= 0 ? raw.slice(last + 1) : raw).replace(/!$/, "");
}

/** S1：间距 / 尺寸类前缀（与 02-design-system-spec §2.6 相同，加逻辑方向 ps/pe/ms/me/start/end/min-*）。 */
const SPACING_PROPS = [
	"p",
	"px",
	"py",
	"pt",
	"pb",
	"pl",
	"pr",
	"ps",
	"pe",
	"m",
	"mx",
	"my",
	"mt",
	"mb",
	"ml",
	"mr",
	"ms",
	"me",
	"gap",
	"gap-x",
	"gap-y",
	"space-x",
	"space-y",
	"h",
	"w",
	"size",
	"min-w",
	"min-h",
	"max-w",
	"max-h",
	"basis",
	"inset",
	"inset-x",
	"inset-y",
	"top",
	"left",
	"right",
	"bottom",
	"start",
	"end",
	"translate-x",
	"translate-y",
].join("|");

/** 半步 0.5（2px）只允许用于视觉微调的位置前缀（MASTER-PLAN §0.3）。 */
const HALF_STEP_OK = new Set([
	"inset",
	"inset-x",
	"inset-y",
	"top",
	"left",
	"right",
	"bottom",
	"start",
	"end",
	"translate-x",
	"translate-y",
]);

const FRACTIONAL = new RegExp(`^-?(${SPACING_PROPS})-(\\d+\\.\\d+)$`);
const ARBITRARY_PX = new RegExp(`^-?(${SPACING_PROPS})-\\[(\\d+(?:\\.\\d+)?)px\\]$`);

/** 图形细节的白名单（03 图形专用，不是布局尺寸）：1.5px 的时间线条细线。 */
export const ARBITRARY_PX_GRAPHIC = new Set(["min-w-[1.5px]"]);

/**
 * S1：一行里的非 4px 间距类。Tailwind 的间距刻度单位是 0.25rem = 4px，整数刻度天然落在 4px 网格；
 * 违规只来自小数刻度（`gap-1.5` = 6px、`h-7.5` = 30px…）与非 4px 的任意 px 值（`h-[30px]`）。
 * `*-0.5` 只放行视觉微调前缀（top-0.5 放、p-0.5 拦）。
 */
export function spacingViolations(line: string): string[] {
	const bad = new Set<string>();
	for (const raw of line.split(/[\s"'`]+/)) {
		const token = splitVariant(raw);
		if (!token) continue;
		const frac = FRACTIONAL.exec(token);
		if (frac) {
			const [, prop, value] = frac;
			if (value === "0.5" && HALF_STEP_OK.has(prop as string)) continue;
			bad.add(token);
			continue;
		}
		const arb = ARBITRARY_PX.exec(token);
		if (arb) {
			if (ARBITRARY_PX_GRAPHIC.has(token) || Number(arb[2]) % 4 === 0) continue;
			bad.add(token);
		}
	}
	return [...bad];
}

/** S2：控件 / 容器高度的整数刻度白名单（×4 = 24 / 28 / 32 / 36 / 40 / 48 / 56 / 64）。 */
export const CONTROL_HEIGHTS = new Set([6, 7, 8, 9, 10, 12, 14, 16]);
const CONTROL_HEIGHT_PX = new Set([24, 28, 32, 36, 40, 48, 56, 64]);
const HEIGHT_INT = /^(?:min-)?(?:h|size)-(\d+(?:\.\d+)?)$/;
const HEIGHT_PX = /^(?:min-)?(?:h|size)-\[(\d+(?:\.\d+)?)px\]$/;

/**
 * S2：`h-*` / `min-h-*` / `size-*` 落在 20–64px（> 20 且 ≤ 64）却不在白名单里 → 违规。
 * 小于等于 20px 的是图形细节（状态点、分隔条、开关轨道、图标），不归控件高度管；小数刻度归 S1，这里只认整数刻度与 `[..px]`。
 */
export function controlHeightViolations(line: string): string[] {
	const bad = new Set<string>();
	for (const raw of line.split(/[\s"'`]+/)) {
		const token = splitVariant(raw);
		if (!token) continue;
		const int = HEIGHT_INT.exec(token);
		if (int && !int[1]?.includes(".")) {
			const n = Number(int[1]);
			if (n * 4 > 20 && n <= 16 && !CONTROL_HEIGHTS.has(n)) bad.add(token);
			continue;
		}
		const px = HEIGHT_PX.exec(token);
		if (px) {
			const v = Number(px[1]);
			if (v >= 20 && v <= 64 && !CONTROL_HEIGHT_PX.has(v)) bad.add(token);
		}
	}
	return [...bad];
}

/** C1：裸控件（`components/ui/**` 之外不许写原生 button / input / select / textarea；Do not use `<input` 之类由 ui 封装）。 */
export const RAW_CONTROL = /<(?:button|input|select|textarea)\b/;

/** C2：手写分割线——`h-px w-full bg-*` 或 `<hr`（Markdown 渲染器的 `<hr>` 是唯一例外）。 */
export function dividerViolations(line: string): string[] {
	const out: string[] = [];
	const tokens = line.split(/[\s"'`]+/).map(splitVariant);
	const horizontalRule = tokens.some((t) => /^h-px$/.test(t)) && tokens.some((t) => /^w-full$/.test(t)) && tokens.some((t) => /^bg-/.test(t));
	if (horizontalRule) out.push("h-px w-full bg-*");
	if (/<hr\b/.test(line)) out.push("<hr");
	return out;
}

// ───────────────────────── 扫描 ─────────────────────────

function scanFn(fn: (line: string) => string[]): string[] {
	const hits: string[] = [];
	for (const { at, lines } of sources) {
		lines.forEach((line, i) => {
			const found = fn(line);
			if (found.length) hits.push(`${at}:${i + 1}：${line.trim()}（${found.join(" ")}）`);
		});
	}
	return hits;
}

function expectRatchet(hits: string[], debt: Record<string, number>) {
	expect(ratchetViolations(hits, debt), detailOf(hits, debt).join("\n")).toEqual([]);
}

// ───────────────────────── S1 ─────────────────────────

describe("S1 非 4px 间距类：ui / app-shell 零容忍，其余文件 ratchet（只许减少）", () => {
	it("反例夹具：gap-2.5 拦、gap-2 放、top-0.5 放、p-0.5 拦、h-7.5 拦、h-8 放、h-[30px] 拦、h-[32px] 放、变体前缀后照样拦", () => {
		expect(spacingViolations('<div className="gap-2.5" />')).toEqual(["gap-2.5"]);
		expect(spacingViolations('<div className="gap-2" />')).toEqual([]);
		expect(spacingViolations('<div className="top-0.5" />')).toEqual([]);
		expect(spacingViolations('<div className="-top-0.5" />')).toEqual([]);
		expect(spacingViolations('<div className="p-0.5" />')).toEqual(["p-0.5"]);
		expect(spacingViolations('<div className="h-7.5" />')).toEqual(["h-7.5"]);
		expect(spacingViolations('<div className="h-8" />')).toEqual([]);
		expect(spacingViolations('<div className="h-[30px]" />')).toEqual(["h-[30px]"]);
		expect(spacingViolations('<div className="h-[32px]" />')).toEqual([]);
		expect(spacingViolations('<div className="md:hover:gap-1.5" />')).toEqual(["gap-1.5"]);
		expect(spacingViolations('cn("px-3", ok && "top-0.5", "min-w-[1.5px]")')).toEqual([]);
		expect(spacingViolations('<div className="mt-0.5" />')).toEqual(["mt-0.5"]);
		expect(spacingViolations('gap-2.5 to-50%')).toEqual(["gap-2.5"]);
	});

	it("components/ui 与 components/app-shell：0 处", () => {
		const hits = scanFn(spacingViolations).filter(
			(h) => h.startsWith("components/ui/") || h.startsWith("components/app-shell/"),
		);
		expect(hits).toEqual([]);
	});

	it("业务页面：不超过登记的 ratchet（Wave 3 各域清零）", () => {
		const hits = scanFn(spacingViolations);
		expectRatchet(hits, SPACING_DEBT);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(SPACING_DEBT).sort());
	});

	it("反例：没登记的文件冒出一行 gap-1.5、或登记文件超出登记行数，ratchet 会报", () => {
		expect(ratchetViolations(["monitor/New.tsx:1：<div className=\"gap-1.5\" />"], SPACING_DEBT)).toHaveLength(1);
		expect(
			ratchetViolations(
				Array.from({ length: 15 }, (_, i) => `monitor/Timeline.tsx:${i + 1}：x`),
				SPACING_DEBT,
			),
		).toHaveLength(1);
	});
});

/** S1 首版 ratchet：Wave 2A 时业务页面的非 4px 间距类（Wave 3 各域清零后删表）。 */
const SPACING_DEBT: Record<string, number> = {
	"actions/ActionTable.tsx": 13,
	"actions/ActionToolbar.tsx": 6,
	"actions/InspectorActions.tsx": 14,
	"agents/AgentRack.tsx": 8,
	"agents/AgentsView.tsx": 7,
	"agents/ConnectPanel.tsx": 4,
	"agents/HostReadings.tsx": 2,
	"agents/RejectedAgents.tsx": 1,
	"agents/TaskSlot.tsx": 3,
	"agents/UpdateNowButton.tsx": 3,
	"agents/credentials/CredentialsDialog.tsx": 5,
	"components/ResizeHandle.tsx": 5,
	"components/account/AccountMenu.tsx": 3,
	"components/account/AuthPage.tsx": 1,
	"components/account/OriginNotice.tsx": 1,
	"components/canvas/AnnotationBoxes.tsx": 1,
	"components/canvas/AnnotationColorPicker.tsx": 1,
	"components/canvas/CanvasDock.tsx": 5,
	"components/canvas/CanvasToolbar.tsx": 3,
	"components/canvas/DiffMark.tsx": 1,
	"components/canvas/FlowCanvas.tsx": 1,
	"components/canvas/FlowEdge.tsx": 1,
	"components/canvas/NodeCard.tsx": 9,
	"components/chain-progress.tsx": 2,
	"components/feedback/banner.tsx": 3,
	"components/feedback/states.tsx": 7,
	"components/note-icon.tsx": 1,
	"components/projects/NoProject.tsx": 1,
	"components/projects/ProjectSwitcher.tsx": 1,
	"components/run-lines.tsx": 3,
	"components/shortcuts.tsx": 2,
	"components/slot-cell.tsx": 5,
	"components/status.tsx": 4,
	"dashboard/WorkspaceView.tsx": 3,
	"docs/DocsPage.tsx": 2,
	"docs/Markdown.tsx": 1,
	"editor/AddNodeMenu.tsx": 1,
	"editor/EditorChrome.tsx": 9,
	"editor/OutlinePanel.tsx": 6,
	"editor/inspector/AnnotationInspector.tsx": 3,
	"editor/inspector/Inspector.tsx": 11,
	"editor/inspector/InspectorHeader.tsx": 5,
	"editor/inspector/NodeOutputs.tsx": 2,
	"editor/inspector/ParamsEditor.tsx": 5,
	"editor/inspector/ReferenceList.tsx": 4,
	"editor/inspector/ReferencePicker.tsx": 1,
	"editor/inspector/ZoomEditor.tsx": 1,
	"editor/inspector/fields.tsx": 5,
	"editor/inspector/node-forms.tsx": 4,
	"editor/inspector/read-only.tsx": 1,
	"editor/run-state/NodeCharts.tsx": 2,
	"editor/run-state/RunState.tsx": 17,
	"editor/subflow-forms.tsx": 2,
	"feishu-bots/dialogs.tsx": 1,
	"focus/AnomalyNote.tsx": 2,
	"focus/FocusChart.tsx": 1,
	"focus/FocusList.tsx": 8,
	"focus/FocusPlot.tsx": 1,
	"focus/FocusReadout.tsx": 2,
	"focus/FocusSettingsLink.tsx": 1,
	"focus/FocusValue.tsx": 1,
	"metrics/MetricDeclarations.tsx": 6,
	"metrics/PrimaryMetric.tsx": 2,
	"monitor/ActionTracks.tsx": 17,
	"monitor/AttemptTabs.tsx": 13,
	"monitor/Attention.tsx": 6,
	"monitor/BottomPanel.tsx": 8,
	"monitor/CancelRunDialog.tsx": 1,
	"monitor/ChartWorkspace.tsx": 10,
	"monitor/FailureArea.tsx": 3,
	"monitor/GroupShell.tsx": 2,
	"monitor/LogList.tsx": 2,
	"monitor/MetricChart.tsx": 7,
	"monitor/MonitorPage.tsx": 1,
	"monitor/MonitorTopBar.tsx": 8,
	"monitor/NodeFilter.tsx": 6,
	"monitor/NodeSummary.tsx": 2,
	"monitor/Overview.tsx": 7,
	"monitor/PanelTabTrigger.tsx": 1,
	"monitor/PlatformGroup.tsx": 9,
	"monitor/RunMonitorPage.tsx": 1,
	"monitor/RunMonitorTopBar.tsx": 1,
	"monitor/RunPresetInfo.tsx": 6,
	"monitor/StatusLegend.tsx": 1,
	"monitor/Timeline.tsx": 14,
	"monitor/TimelineRows.tsx": 8,
	"monitor/ViewTabs.tsx": 1,
	"monitor/top-bar.ts": 1,
	"packages/PackagesView.tsx": 6,
	"presets/GoneParams.tsx": 2,
	"presets/RunPresetsDialog.tsx": 3,
	"presets/SecretNameInput.tsx": 1,
	"projects/RoleCards.tsx": 6,
	"projects/admin-actions.tsx": 3,
	"projects/members.tsx": 3,
	"projects/role-access.ts": 1,
	"routes/_shell/-system-view.tsx": 1,
	"routes/p/$project/_shell/feishu-bots.tsx": 3,
	"routes/p/$project/_shell/orchestrations/index.tsx": 5,
	"routes/p/$project/_shell/runs/index.tsx": 4,
	"routes/p/$project/_shell/secrets.tsx": 1,
	"run-drawer/ParamField.tsx": 5,
	"run-drawer/PresetSelect.tsx": 1,
	"run-drawer/RunDrawer.tsx": 1,
	"run-drawer/RunSummary.tsx": 8,
	"run-drawer/SectionTitle.tsx": 2,
	"run-drawer/TriggerForm.tsx": 8,
	"run-records/RunDetailPanel.tsx": 1,
	"run-records/RunRecordsTable.tsx": 1,
	"scenarios/ScenarioEmpty.tsx": 2,
	"scenarios/ScenarioList.tsx": 13,
	"secrets/SecretUses.tsx": 1,
	"secrets/dialogs.tsx": 2,
	"tokens/TokensPanel.tsx": 3,
	"tokens/dialogs.tsx": 5,
	"users/AccountCards.tsx": 5,
	"users/UsersPanel.tsx": 5,
	"users/password-dialogs.tsx": 1,
	"versions/ConflictDialog.tsx": 1,
	"versions/DocumentDiffView.tsx": 1,
	"versions/FieldDiffView.tsx": 3,
	"versions/VersionHistory.tsx": 8,
};

// ───────────────────────── S2 ─────────────────────────

describe("S2 控件高度白名单（24/28/32/36/40/48/56/64 与 20 及以下图形细节；其余 24–64 的整数刻度与任意 px 报错）", () => {
	it("反例夹具：h-7.5 → S1 拦（小数）；h-6 / h-7 / h-8 / h-9 / h-10 / h-12 / h-14 / h-16 放；h-11 / size-13 / h-[30px] / h-[60px] 拦；状态点 h-3 / size-2 放", () => {
		expect(controlHeightViolations('<div className="h-6" />')).toEqual([]);
		expect(controlHeightViolations('<div className="h-16" />')).toEqual([]);
		expect(controlHeightViolations('<div className="h-11" />')).toEqual(["h-11"]);
		expect(controlHeightViolations('<div className="size-13" />')).toEqual(["size-13"]);
		expect(controlHeightViolations('<div className="h-[30px]" />')).toEqual(["h-[30px]"]);
		expect(controlHeightViolations('<div className="h-[60px]" />')).toEqual(["h-[60px]"]);
		expect(controlHeightViolations('<div className="h-[32px]" />')).toEqual([]);
		expect(controlHeightViolations('<div className="h-3 size-2 size-9 min-h-12" />')).toEqual([]);
	});

	it("components/ui 与 components/app-shell：0 处", () => {
		const hits = scanFn(controlHeightViolations).filter(
			(h) => h.startsWith("components/ui/") || h.startsWith("components/app-shell/"),
		);
		expect(hits).toEqual([]);
	});

	it("业务页面：不超过登记的 ratchet（Wave 3 各域清零）", () => {
		const hits = scanFn(controlHeightViolations);
		expectRatchet(hits, CONTROL_HEIGHT_DEBT);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(CONTROL_HEIGHT_DEBT).sort());
	});
});

/** S2 首版 ratchet：不在控件高度白名单、且落在 24–64px 的 h-* / min-h-* / size-*（Wave 3 各域清零后删表）。 */
const CONTROL_HEIGHT_DEBT: Record<string, number> = {
	"components/canvas/FlowCanvas.tsx": 1,
	"editor/EditorChrome.tsx": 2,
	"monitor/LogList.tsx": 1,
};

// ───────────────────────── C1 ─────────────────────────

describe("C1 裸控件：components/ui/** 与 components/app-shell/** 之外不写原生 <button> / <input> / <select> / <textarea>；业务页面 ratchet", () => {
	it("反例夹具：<button> / <select> / <input> / <textarea> 都拦；<Button> / <Input> / note-icon 不拦", () => {
		expect(RAW_CONTROL.test("<button type=\"button\">x</button>")).toBe(true);
		expect(RAW_CONTROL.test("<select value={x} />")).toBe(true);
		expect(RAW_CONTROL.test("<input className=\"x\" />")).toBe(true);
		expect(RAW_CONTROL.test("<textarea rows={3} />")).toBe(true);
		expect(RAW_CONTROL.test("<Button>x</Button>")).toBe(false);
		expect(RAW_CONTROL.test("<Input value={x} />")).toBe(false);
		expect(RAW_CONTROL.test("<InputGroup />")).toBe(false);
	});

	it("components/app-shell：0 处（壳层的行按钮用 ui/row-button 的 RowButton）", () => {
		const hits = scanFn((line) => (RAW_CONTROL.test(line) ? ["裸控件"] : [])).filter((h) =>
			h.startsWith("components/app-shell/"),
		);
		expect(hits).toEqual([]);
	});

	it("业务页面：不超过登记的 ratchet（45 处；members.tsx 的 <select> 也在表里）", () => {
		const hits = scanFn((line) => (RAW_CONTROL.test(line) ? ["裸控件"] : [])).filter(
			(h) => !h.startsWith("components/ui/") && !h.startsWith("components/app-shell/"),
		);
		expectRatchet(hits, RAW_CONTROL_DEBT);
		expect([...countByFile(hits).keys()].sort()).toEqual(Object.keys(RAW_CONTROL_DEBT).sort());
	});
});

/** C1 首版 ratchet：业务页面里的裸控件（Wave 3 各域改用 Button / Input / NativeSelect / RowButton / RowButton render 后清零）。 */
const RAW_CONTROL_DEBT: Record<string, number> = {
	"actions/ActionTable.tsx": 2,
	"actions/ActionToolbar.tsx": 1,
	"components/account/PasswordInput.tsx": 1,
	"components/canvas/AnnotationBoxes.tsx": 1,
	"components/canvas/AnnotationColorPicker.tsx": 1,
	"components/canvas/FlowCanvas.tsx": 2,
	"components/canvas/SubflowRegions.tsx": 1,
	"components/note-icon.tsx": 1,
	"dashboard/WorkspaceView.tsx": 2,
	"editor/AddNodeMenu.tsx": 1,
	"editor/EditorChrome.tsx": 2,
	"editor/OutlinePanel.tsx": 3,
	"editor/inspector/Inspector.tsx": 2,
	"monitor/Attention.tsx": 1,
	"monitor/BottomPanel.tsx": 5,
	"monitor/GroupShell.tsx": 1,
	"monitor/LogList.tsx": 3,
	"monitor/MetricChart.tsx": 1,
	"monitor/MonitorTopBar.tsx": 1,
	"monitor/NodeFilter.tsx": 1,
	"monitor/Overview.tsx": 1,
	"monitor/RunMonitorPage.tsx": 2,
	"monitor/Timeline.tsx": 1,
	"monitor/TimelineRows.tsx": 2,
	"monitor/ViewTabs.tsx": 1,
	"projects/members.tsx": 1,
	"run-records/RunDetailPanel.tsx": 2,
	"scenarios/ScenarioList.tsx": 1,
	"versions/VersionHistory.tsx": 1,
};

// ───────────────────────── C2 / C3 ─────────────────────────

describe("C2 手写分割线：不用 h-px w-full bg-* 与 <hr>（Markdown 渲染器的 <hr> 是唯一例外）", () => {
	it("反例夹具：h-px w-full bg-border 拦；<Separator /> 放；w-full h-px bg-border 拦；<hr /> 拦", () => {
		expect(dividerViolations('<div className="h-px w-full bg-border" />')).toEqual(["h-px w-full bg-*"]);
		expect(dividerViolations('<div className="w-full h-px bg-border" />')).toEqual(["h-px w-full bg-*"]);
		expect(dividerViolations("<Separator />")).toEqual([]);
		expect(dividerViolations('<div className="h-px w-full" />')).toEqual([]);
		expect(dividerViolations("<hr />")).toEqual(["<hr"]);
	});

	it("仓库里 0 处（docs/Markdown.tsx 的 <hr> 是唯一例外）", () => {
		const hits = scanFn(dividerViolations).filter((h) => !h.startsWith("docs/Markdown.tsx:"));
		expect(hits).toEqual([]);
		const md = sources.find((s) => s.at === "docs/Markdown.tsx");
		expect(md?.lines.filter((l) => dividerViolations(l).includes("<hr")).length).toBe(1);
	});
});

describe("C3 重复组件：CodeBlock 定义只有 1 处（components/ui/code-block.tsx）", () => {
	it("源码里 function CodeBlock 恰好 1 行，在 components/ui/code-block.tsx；page.tsx 不再导出自己的 CodeBlock", () => {
		const defs = scanFn((line) => (/function CodeBlock\b/.test(line) ? ["CodeBlock"] : []));
		expect(defs).toHaveLength(1);
		expect(defs[0]?.startsWith("components/ui/code-block.tsx:")).toBe(true);
		const page = readFileSync(join(srcDir, "components", "page.tsx"), "utf8");
		expect(page).not.toMatch(/function CodeBlock\b/);
		expect(page).not.toMatch(/export\s*\{[^}]*\bCodeBlock\b/);
	});
});
