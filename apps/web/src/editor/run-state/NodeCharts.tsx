import {
	type CatalogNode,
	type ChartView,
	chartMetrics,
	type FocusItemView,
	type FocusLatest,
	focusSeriesOf,
	latestSeries,
	type MetricDeclaration,
	type MetricSeries,
	type NodeRunView,
} from "@sfly/schema";
import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";
import { SectionHeading } from "#/components/page";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { FocusPlot } from "#/focus/FocusPlot";
import { FocusQuota, FocusToggle } from "#/focus/FocusToggle";
import { FocusValue } from "#/focus/FocusValue";
import type { PlotWindow } from "#/focus/focus-chart";
import { chartMissingParts, readingValue } from "#/focus/focus-format";
import type { FocusItems } from "#/focus/use-focus-items";
import {
	FOCUS,
	hiddenSeriesLabel,
	MESSAGE,
	noDataLabel,
	TERM,
	ZOOM_IN_DETAIL_LABEL,
} from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { useNow } from "#/lib/use-now";
import { attemptWindow, chartLines, pointsOutsideAttempt, timeRangeText } from "#/monitor/charts";
import type { TimeRange } from "#/monitor/timeline-model";
import { seriesQuery } from "#/monitor/use-run-metrics";
import { Skeleton } from "@/components/ui/skeleton";

/** 每个序列降采样的点数：检查器里的图约 300px 宽。 */
const CHART_POINTS = 120;
/** 绘图区的高度（px）。 */
const PLOT_HEIGHT = 88;

/**
 * 检查器里的一张图表：节点类型声明的图表（`declared`），或者是关注项、这次运行锁定的节点包版本却没有声明的图表
 * （`declared` 为 undefined：照样列出来，写明原因，不悄悄消失）。`focus` 是它在场景关注项列表里的那一项（不是关注项时为
 * undefined）。
 */
interface NodeChart {
	title: string;
	declared: ChartView | undefined;
	focus: FocusItemView | undefined;
}

/**
 * 排序：关注项在前，按场景列表里作者的顺序，其他图表按声明的顺序。是不是关注项看场景的列表（点「关注」后立刻变）；
 * 关注项的读数（异常）只在运行监控概览里（#819），这里不按异常排。
 */
function orderCharts(
	charts: readonly ChartView[],
	focusItems: readonly FocusItemView[],
): NodeChart[] {
	const rows = [
		...charts.map(
			(chart): NodeChart => ({
				title: chart.title,
				declared: chart,
				focus: focusItems.find((item) => item.chart === chart.title),
			}),
		),
		...focusItems
			.filter((item) => !charts.some((c) => c.title === item.chart))
			.map((item): NodeChart => ({ title: item.chart, declared: undefined, focus: item })),
	];
	const at = (row: NodeChart) => (row.focus ? focusItems.indexOf(row.focus) : focusItems.length);
	return rows.sort((a, b) => at(a) - at(b));
}

/**
 * 不是关注项的图表的最新值：最近更新的那个序列的最后一个点（`latestSeries`，和控制面给关注项取最新值同一个取法，
 * 按每个序列最后一个点的精确时间比）。
 */
function latestOf(series: MetricSeries["series"]): FocusLatest | null {
	const newest = latestSeries(series, (s) => (s.last_at === null ? null : Date.parse(s.last_at)));
	const point = newest?.buckets.at(-1);
	return newest?.last_at && point
		? { value: point.last, metric: newest.name, labels: newest.labels, at: newest.last_at }
		: null;
}

/**
 * 画布运行状态检查器里选中节点的图表：节点类型声明的全部图表（运行指标目录里这个节点的，含平台给没被图表引用的指标生成的
 * 默认图表），按 {@link orderCharts} 排，每张带「关注」开关，立即生效。图固定显示最新一次尝试的全程，不能缩放：要缩放，打开运行监控
 * 详情。序列与运行监控详情的图表用同一个查询（`seriesQuery`），运行中由运行事件流追加新的点；最新值取序列里最近更新的那个。
 * 不读关注项的读数（异常、无新数据），那些只在运行监控概览里（#819）。数值卡只显示数值（取第一个序列，与关注项一样）。
 */
export function NodeCharts({
	runId,
	node,
	entry,
	focus,
	enabled,
	runEnded,
}: {
	runId: string;
	node: NodeRunView;
	/** 运行指标目录里这个节点（它所在的链实例）的条目；没有声明图表、也没有关注项时什么也不画。 */
	entry: CatalogNode;
	focus: FocusItems;
	/**
	 * 这个节点的图表能不能设为关注项：最新版本里还是同一个节点类型、同一个节点包版本。还不知道（运行绑定的版本还在加载）时为
	 * undefined，开关先禁用、不写原因。
	 */
	enabled: boolean | undefined;
	/** 运行已经结束：一直待执行的节点写「这次运行没有执行」「未执行」，不写「还没有开始执行」「待执行」。 */
	runEnded: boolean;
}) {
	const headingId = useId();
	const latest = entry.attempts.at(-1);
	const attempt = node.attempts.find((a) => a.task_id === latest?.task_id);
	const live = !!attempt?.started_at && attempt.ended_at === null;
	const now = useNow(live);
	const axis = attempt ? attemptWindow(attempt, now) : null;
	const charts = orderCharts(
		entry.charts,
		focus.items.filter((item) => item.node_id === node.node_id),
	);
	const results = useQueries({
		queries: charts.map(({ declared }) => ({
			...seriesQuery(
				runId,
				{
					chain_instance_id: entry.chain_instance_id,
					node_id: entry.node_id,
					attempt: latest?.attempt,
					metrics: declared ? chartMetrics(declared).join(",") : "",
					points: CHART_POINTS,
				},
				!live,
			),
			enabled: !!declared,
		})),
	});
	if (charts.length === 0) return null;
	const declaredMetric = new Map(entry.metrics.map((m) => [m.name, m]));
	return (
		<section aria-labelledby={headingId}>
			<SectionHeading id={headingId}>
				{TERM.chart}
				<span className="font-mono">{charts.length}</span>
			</SectionHeading>
			<FocusQuota focus={focus} saved />
			{enabled === false && (
				<p className="m-0 mb-2 text-meta text-muted-foreground">
					{`最新版本里这个节点已删除，或者换了节点类型、节点包版本，不能把它的${TERM.chart}设为${TERM.focusItem}。`}
				</p>
			)}
			<ul aria-label={TERM.chart} className="m-0 flex list-none flex-col gap-2 p-0">
				{charts.map((row, i) => {
					const result = results[i];
					const titleId = `${headingId}-${i}`;
					// 点都在最新一次尝试的时段之外：多半是 Agent 的时间换算有偏差（#845，和运行监控详情的图表同一个判断）。
					const outside =
						row.declared && attempt
							? pointsOutsideAttempt(
									chartLines(chartMetrics(row.declared), entry.metrics, result?.data?.series),
									attempt,
									now,
									result?.data?.bucket_seconds ?? 1,
								)
							: null;
					return (
						<li key={row.title}>
							<article
								aria-labelledby={titleId}
								data-node-chart={row.title}
								className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-background px-2.5 pt-2 pb-1.5"
							>
								{row.declared ? (
									<DeclaredChart
										titleId={titleId}
										chart={row.declared}
										result={result}
										metricOf={(name) => declaredMetric.get(name)}
										axis={axis}
										noData={noDataLabel(attempt ?? NOT_STARTED, node.status, runEnded)}
										outside={outside}
										now={now}
										toggle={
											<FocusToggle
												focus={focus}
												nodeId={node.node_id}
												chart={row.title}
												chartType={row.declared.type}
												enabled={enabled === true}
											/>
										}
									/>
								) : (
									<>
										<header className="flex min-w-0 items-center gap-2">
											<ChartTitle id={titleId}>{row.title}</ChartTitle>
											<span className="ml-auto" />
											<FocusToggle
												focus={focus}
												nodeId={node.node_id}
												chart={row.title}
												// 这一行总是关注项，开关只会取消它，类型用不上。
												chartType={row.focus?.status === "ok" ? row.focus.chart_type : "line"}
												enabled={enabled === true}
											/>
										</header>
										<p className="m-0 text-meta text-muted-foreground">
											<UntrustedParts parts={chartMissingParts(row.title)} />
										</p>
									</>
								)}
							</article>
						</li>
					);
				})}
			</ul>
			<p className="m-0 mt-2.5 text-meta text-muted-foreground">
				{`${TERM.focusItem}排在前面，再是其他${TERM.chart}。图表显示最新一次${TERM.attempt}的全程，${ZOOM_IN_DETAIL_LABEL}。${FOCUS.notVersioned}`}
			</p>
		</section>
	);
}

function ChartTitle({ id, children }: { id: string; children: string }) {
	return (
		<h4
			id={id}
			className="m-0 line-clamp-2 min-w-0 text-meta font-normal wrap-anywhere text-ink-subtle"
		>
			<UntrustedText text={children} />
		</h4>
	);
}

/** 节点类型声明的一张图表：标题、最新值（取序列）、「关注」开关；数值卡以外画最新一次尝试的全程。 */
function DeclaredChart({
	titleId,
	chart,
	result,
	metricOf,
	axis,
	noData,
	outside,
	now,
	toggle,
}: {
	titleId: string;
	chart: ChartView;
	result: UseQueryResult<MetricSeries> | undefined;
	metricOf: (name: string) => MetricDeclaration | undefined;
	axis: PlotWindow | null;
	/** 序列里一个点都没有时写什么（按这次尝试和节点的状态）。 */
	noData: string;
	/** 点全在这次尝试的时段之外时，数据桶的范围；否则 null。 */
	outside: TimeRange | null;
	now: number;
	toggle: ReactNode;
}) {
	const raw = result?.data?.series ?? [];
	const series = raw.map(focusSeriesOf);
	const metrics = chartMetrics(chart).map((name) => ({
		name,
		label_keys: metricOf(name)?.labels ?? [],
	}));
	const unit = metricOf(chart.metrics[0] ?? "")?.unit ?? "";
	const value = { latest: latestOf(raw), metrics, unit };
	const failed = result?.error && !result.data;
	const empty =
		outside !== null ? (
			<span data-clock-offset className="px-3 text-center">
				{MESSAGE.clockOffset(timeRangeText(outside, now))}
			</span>
		) : failed ? (
			MESSAGE.loadFailed(TERM.metric)
		) : value.latest === null ? (
			noData
		) : null;
	return (
		<>
			<header className="flex min-w-0 items-center gap-2">
				<ChartTitle id={titleId}>{chart.title}</ChartTitle>
				<FocusValue item={value} className="ml-auto min-w-0 truncate" />
				{toggle}
			</header>
			{chart.type === "stat" ? (
				failed && (
					<p className="m-0 text-meta text-muted-foreground">{MESSAGE.loadFailed(TERM.metric)}</p>
				)
			) : result?.isPending ? (
				<Skeleton style={{ height: PLOT_HEIGHT }} />
			) : (
				<FocusPlot
					series={series}
					type={chart.type}
					metrics={metrics}
					axis={axis}
					bucketSeconds={result?.data?.bucket_seconds ?? 1}
					staleSince={null}
					height={PLOT_HEIGHT}
					label={`${untrustedPlain(chart.title)} ${untrustedPlain(readingValue(value))}`}
					empty={empty}
					gapText={null}
					hiddenNote={hiddenSeriesLabel.openPage}
				/>
			)}
		</>
	);
}

/** 还没开始执行的尝试：没有数据的原因按节点状态写。 */
const NOT_STARTED = { started_at: null, ended_at: null };
