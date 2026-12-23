import type { DashboardSetup, RunListItem } from "@sfly/schema";
import { runStatusView, type StatusKind, type StatusView } from "#/components/status";
import { ACTION } from "#/lib/copy";
import { formatClock, formatHourMinute } from "#/lib/format";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";

/**
 * 03 工作台（docs/design/iris/M4-spec/pages-core.md「4. 03 工作台」）的纯数据与文案：
 * 两态判定、页头副题、KPI 卡、最近运行表每行、首次使用空态三条准备项。
 * 组件只负责摆布它们，口径和文案在这里单测。
 */

export const WORKSPACE_TITLE = "工作台";

/** 03-A 运行概览 / 03-B 首次使用空态。 */
export type WorkspacePhase = "overview" | "first-use";

/** 还没有任何运行时（`setup.run.done` 为假）是 03-B；加载中为 undefined。 */
export function workspacePhase(setup: DashboardSetup | undefined): WorkspacePhase | undefined {
	if (!setup) return undefined;
	return setup.run.done ? "overview" : "first-use";
}

/** 顶栏右侧的 accent 主按钮：03-A 是「新建场景」，03-B 顶栏不设（唯一主按钮在面板里）。 */
export function headerPrimaryAction(phase: WorkspacePhase): "new-scenario" | null {
	return phase === "overview" ? "new-scenario" : null;
}

/** 页头副题：「<项目> · 最近更新 14:02」（03-A）或「<项目> · 首次使用」（03-B）。项目标识是成员能写进地址的字段。 */
export function headerSubtitleParts(
	phase: WorkspacePhase,
	project: string,
	generatedAt: string | undefined,
): TextPart[] {
	if (phase === "first-use") return [untrusted(project), fixed` · 首次使用`];
	return [
		untrusted(project),
		fixed` · 最近更新 `,
		untrusted(generatedAt ? formatHourMinute(generatedAt) : "—"),
	];
}

// ───────────────────────── KPI 4 卡 ─────────────────────────

type KpiId = "running" | "today" | "successRate" | "avgDuration";

export interface KpiCard {
	id: KpiId;
	label: string;
	value: string;
	note: string;
	/** 口径未定（D-15）：值是占位符「—」，不接画板上的演示数字。 */
	pending: boolean;
}

/** 口径未拍板（D-15）时显示的占位符：不放画板演示值，也不接假数据。 */
export const KPI_PLACEHOLDER = "—";
export const KPI_PENDING_NOTE = "口径待定";

/**
 * KPI 的入参。只有「运行中」是此刻的事实（当前在跑的运行数）；
 * 今日运行 / 成功率 / 平均耗时 的口径由 D-15 拍板，未传时按占位显示。
 */
export interface WorkspaceKpiInput {
	running: number;
	/** 最近一个正在运行的运行：「#4821 · 混合压测」。 */
	runningLabel?: string | undefined;
	today?: number | undefined;
	successRate?: number | undefined;
	/** 成功运行的平均耗时（毫秒）。 */
	avgDurationMs?: number | undefined;
}

/** 成功率的百分比文字：`96.9%`；一位小数，整数也保留一位（`100.0%`）。 */
export function formatSuccessRate(rate: number): string {
	return `${(rate * 100).toFixed(1)}%`;
}

/** KPI / 表里的中文耗时：`0.9 秒`、`3.2 秒`、`2 分 14 秒`、`2 分 41 秒`、`1 小时 05 分`。 */
export function formatChineseDuration(ms: number): string {
	const d = Math.max(0, ms);
	if (d < 60_000) return `${(d / 1000).toFixed(1)} 秒`;
	const seconds = Math.floor(d / 1000);
	const m = Math.floor(seconds / 60);
	if (m < 60) {
		const s = seconds % 60;
		return `${m} 分 ${String(s).padStart(2, "0")} 秒`;
	}
	const h = Math.floor(m / 60);
	return `${h} 小时 ${String(m % 60).padStart(2, "0")} 分`;
}

export function kpiCards(input: WorkspaceKpiInput): KpiCard[] {
	const running = input.running;
	const today = input.today;
	const rate = input.successRate;
	const avg = input.avgDurationMs;
	return [
		{
			id: "running",
			label: "运行中",
			value: String(running),
			note: running === 0 ? "当前没有运行" : (input.runningLabel ?? "正在执行"),
			pending: false,
		},
		{
			id: "today",
			label: "今日运行",
			value: today === undefined ? KPI_PLACEHOLDER : String(today),
			note: today === undefined ? KPI_PENDING_NOTE : "最近 7 日",
			pending: today === undefined,
		},
		{
			id: "successRate",
			label: "成功率",
			value: rate === undefined ? KPI_PLACEHOLDER : formatSuccessRate(rate),
			note: rate === undefined ? KPI_PENDING_NOTE : "最近 7 日",
			pending: rate === undefined,
		},
		{
			id: "avgDuration",
			label: "平均耗时",
			value: avg === undefined ? KPI_PLACEHOLDER : formatChineseDuration(avg),
			note: avg === undefined ? KPI_PENDING_NOTE : "最近 7 日 · 成功运行",
			pending: avg === undefined,
		},
	];
}

// ───────────────────────── 最近运行表 ─────────────────────────

/** 表格规格：表头 36、行 46、行线 1px 末行不画；用 ui/table 的舒适密度，不自己写高度。 */
export const WORKSPACE_TABLE = {
	headerHeight: 36,
	rowHeight: 46,
	density: "comfortable",
	lastRowBorder: false,
} as const;

export interface WorkspaceRunRow {
	id: string;
	/** 所属场景：失败行「重试」打开它的运行抽屉。 */
	orchestrationId: string;
	/** `#4821`：模板里是 4 位运行号，这里取运行 ID 的前 4 位十六进制。 */
	number: string;
	scenarioName: string;
	status: StatusView & { kind: StatusKind };
	duration: string;
	triggeredBy: string;
	startedAt: string;
	canRetry: boolean;
}

/** 一行最近运行：状态统一走 runStatusView（取消中不显示成运行中）；失败的行才有「重试」。 */
export function runRowModel(item: RunListItem, nowMs: number): WorkspaceRunRow {
	const started = Date.parse(item.started_at);
	const ended = item.ended_at === null ? null : Date.parse(item.ended_at);
	const durationMs = ended === null ? nowMs - started : ended - started;
	const status = runStatusView(item.status, { cancelling: item.cancelling });
	return {
		id: item.id,
		orchestrationId: item.orchestration_id,
		number: `#${item.id.replace(/-/g, "").slice(0, 4)}`,
		scenarioName: item.orchestration_name,
		status,
		duration: formatChineseDuration(Number.isFinite(durationMs) ? durationMs : 0),
		triggeredBy: item.triggered_by,
		startedAt: formatClock(item.started_at),
		canRetry: item.status === "failed",
	};
}

/** 最近运行最多列出的行数（6 行 × 46）。 */
export const RECENT_RUNS_SHOWN = 6;

export function recentRunRows(items: readonly RunListItem[], nowMs: number): WorkspaceRunRow[] {
	return items.slice(0, RECENT_RUNS_SHOWN).map((item) => runRowModel(item, nowMs));
}

// ───────────────────────── 03-B 首次使用空态 ─────────────────────────

export const WORKSPACE_EMPTY = {
	title: "还没有运行记录",
	description: "先把节点连成一个场景并运行一次：这里会出现 KPI、最近运行与收藏场景。",
	action: ACTION.newScenario,
	ready: "已就绪",
	next: "下一步",
	/** 空态里绝不写的词。 */
	forbidden: "暂无数据",
} as const;

type PrepNo = "01" | "02" | "03";

export interface PrepItem {
	no: PrepNo;
	title: string;
	detail: TextPart[];
	/** ready：已就绪胶囊；next：下一步 pill（可点，去新建场景）；todo：未就绪，去修复的链接。 */
	state: "ready" | "next" | "todo";
	/** 可点时去哪里。 */
	target: "new-scenario" | "/agents" | "/packages";
}

/**
 * 三条准备项：01 连接 Agent、02 准备节点包、03 新建第一个场景。
 * 前两条的状态与副文取真实 setup 数据；第三条永远是「下一步」。
 */
export function prepItems(setup: DashboardSetup): PrepItem[] {
	const agentDetail: TextPart[] = !setup.agent.done
		? [fixed`还没有在线的 Agent，按安装命令接入一台`]
		: setup.agent.online > 1
			? [
					untrusted(setup.agent.name ?? ""),
					fixed` 在线 · 共 `,
					untrusted(String(setup.agent.online)),
					fixed` 台`,
				]
			: [untrusted(setup.agent.name ?? ""), fixed` 在线`];
	const latest = setup.package.latest;
	const packageDetail: TextPart[] = setup.package.done
		? latest
			? [
					untrusted(latest.name),
					fixed` `,
					untrusted(`v${latest.version}`),
					fixed` · 共 `,
					untrusted(String(setup.package.count)),
					fixed` 个节点包`,
				]
			: [fixed`已发布节点包`]
		: [fixed`还没有发布节点包，发布第一个版本后会显示在这里`];
	return [
		{
			no: "01",
			title: "连接 Agent",
			detail: agentDetail,
			state: setup.agent.done ? "ready" : "todo",
			target: "/agents",
		},
		{
			no: "02",
			title: "准备节点包",
			detail: packageDetail,
			state: setup.package.done ? "ready" : "todo",
			target: "/packages",
		},
		{
			no: "03",
			title: "新建第一个场景",
			detail: [fixed`从空白画布或模板开始，保存 v1 后即可发起运行`],
			state: "next",
			target: "new-scenario",
		},
	];
}

/** 一条准备项的副文纯文字（读屏、测试）。 */
export function prepDetailPlain(item: PrepItem): string {
	return untrustedPartsPlain(item.detail);
}
