import type { DashboardEndedRun, DashboardSetup, DashboardView, RunListItem } from "@sfly/schema";
import { runStatusView, type StatusKind, type StatusView } from "#/components/status";
import { ACTION } from "#/lib/copy";
import { formatClock, formatHourMinute } from "#/lib/format";
import {
	fixed,
	foldTextLayout,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
} from "#/lib/untrusted-text";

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
	/** 窗口里没有可用的样本（值是占位符「—」），不是口径未定。 */
	empty: boolean;
}

/** 占位符：窗口里还没有样本时显示「—」，不放演示数字。 */
export const KPI_PLACEHOLDER = "—";

/** 控制台统计的运行数字（DashboardView.runs）与 Agent 槽位（DashboardView.agents）。 */
export type WorkspaceRunStats = DashboardView["runs"];
export type WorkspaceAgentStats = DashboardView["agents"];

/** 控制台统计的窗口（packages/schema 的 DashboardView：按结束时间归入最近 24 小时）。 */
const KPI_WINDOW = "最近 24 小时";

/**
 * KPI 的入参：都取控制台统计接口（DashboardView）里已有的数字。
 * 「运行中」是此刻的事实；「今日运行 / 成功率 / 平均耗时」取接口的最近 24 小时窗口（runs 与 recent_ended）。
 */
export interface WorkspaceKpiInput {
	running: number;
	/** 最近一个正在运行的运行：「#4821」。 */
	runningLabel?: string | undefined;
	/** 窗口内的结果计数（成功 / 失败 / 取消）。 */
	stats?: Pick<WorkspaceRunStats, "success" | "failed" | "cancelled"> | undefined;
	/** 窗口内结束的运行（recent_ended，最多 10 条）：算成功运行的平均耗时。 */
	ended?: readonly DashboardEndedRun[] | undefined;
}

/** 窗口里成功运行的平均耗时（毫秒）；没有成功的样本时 undefined。 */
export function averageSuccessDurationMs(ended: readonly DashboardEndedRun[]): number | undefined {
	const durations = ended
		.filter((run) => run.status === "success")
		.map((run) => Date.parse(run.ended_at) - Date.parse(run.started_at))
		.filter((ms) => Number.isFinite(ms) && ms >= 0);
	if (durations.length === 0) return undefined;
	return Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length);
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

const NO_ENDED_NOTE = `${KPI_WINDOW} · 还没有结束的运行`;
const NO_SUCCESS_NOTE = `${KPI_WINDOW} · 还没有成功的运行`;

export function kpiCards(input: WorkspaceKpiInput): KpiCard[] {
	const running = input.running;
	const stats = input.stats;
	const success = stats?.success ?? 0;
	const failed = stats?.failed ?? 0;
	const cancelled = stats?.cancelled ?? 0;
	const ended = success + failed + cancelled;
	const avg = averageSuccessDurationMs(input.ended ?? []);
	return [
		{
			id: "running",
			label: "运行中",
			value: String(running),
			note: running === 0 ? "当前没有运行" : (input.runningLabel ?? "正在执行"),
			empty: false,
		},
		{
			id: "today",
			label: "今日运行",
			value: stats ? String(ended) : KPI_PLACEHOLDER,
			note: stats && ended > 0 ? `${KPI_WINDOW} · 已结束` : NO_ENDED_NOTE,
			empty: !stats || ended === 0,
		},
		{
			id: "successRate",
			label: "成功率",
			value: ended > 0 ? formatSuccessRate(success / ended) : KPI_PLACEHOLDER,
			note: ended > 0 ? `${KPI_WINDOW} · ${success}/${ended} 成功` : NO_ENDED_NOTE,
			empty: ended === 0,
		},
		{
			id: "avgDuration",
			label: "平均耗时",
			value: avg === undefined ? KPI_PLACEHOLDER : formatChineseDuration(avg),
			note: avg === undefined ? NO_SUCCESS_NOTE : `${KPI_WINDOW} · 成功运行`,
			empty: avg === undefined,
		},
	];
}

// ───────────────────────── 近期运行状态分布 ─────────────────────────

type DistributionId = "success" | "failed" | "cancelled" | "running";

interface DistributionSegment {
	id: DistributionId;
	kind: StatusKind;
	label: string;
	count: number;
}

export interface RunDistribution {
	/** 窗口内结束的运行总数（成功 + 失败 + 取消）。 */
	ended: number;
	segments: DistributionSegment[];
}

/** 最近 24 小时窗口的状态分布：成功 / 失败 / 已取消（已结束）+ 运行中（此刻在跑）。 */
export function runDistribution(
	runs: Pick<WorkspaceRunStats, "running" | "success" | "failed" | "cancelled">,
): RunDistribution {
	return {
		ended: runs.success + runs.failed + runs.cancelled,
		segments: [
			{ id: "success", kind: "ok", label: "成功", count: runs.success },
			{ id: "failed", kind: "danger", label: "失败", count: runs.failed },
			{ id: "cancelled", kind: "skipped", label: "已取消", count: runs.cancelled },
			{ id: "running", kind: "running", label: "运行中", count: runs.running },
		],
	};
}

// ───────────────────────── 信息轨：需要关注 ─────────────────────────

export interface AttentionRun {
	id: string;
	scenarioName: string;
	/** 最先出问题的节点名称（没有显示名时退回节点 ID）；数据不完整时为 null。 */
	nodeLabel: string | null;
	/** 这次失败的报错第一行（已把换行折成空格）；没有报错时为 null。 */
	headline: string | null;
}

/** 窗口内失败的运行 → 信息轨「需要关注」的条目（按 recent_ended 的原顺序，最多取 3 条）。 */
export function attentionRuns(ended: readonly DashboardEndedRun[], limit = 3): AttentionRun[] {
	return ended
		.filter((run) => run.status === "failed")
		.slice(0, limit)
		.map((run) => {
			const failure = run.status === "failed" ? run.failure : null;
			const message = failure?.error?.message ?? null;
			return {
				id: run.id,
				scenarioName: run.orchestration_name,
				nodeLabel: failure ? (failure.display_name ?? failure.node_id) : null,
				headline: message === null ? null : foldTextLayout(message),
			};
		});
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
