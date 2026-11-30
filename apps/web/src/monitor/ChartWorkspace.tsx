import {
	type CatalogNode,
	errorHeadline,
	isLabeled,
	isOnAgentStatus,
	MAX_SERIES,
	type MetricDataLoss,
	type MetricSeries,
	type PlatformMetrics,
	type RunView,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { useQueries } from "@tanstack/react-query";
import { cn } from "cn";
import { BarChart3Icon, ChevronRightIcon, SearchIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { ErrorState } from "#/components/feedback/states";
import { NodeName, runNodeName } from "#/components/node-name";
import { NoteIcon } from "#/components/note-icon";
import { STATUS, StatusPill } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import {
	attemptLabel,
	ERROR_LOCATION_LABEL,
	MESSAGE,
	noDataLabel,
	PROGRESS_LABEL,
} from "#/lib/copy";
import { formatDuration, formatProgress } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { nodeNameParts } from "#/lib/run-names";
import {
	fixed,
	joinParts,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
	untrustedPlain,
} from "#/lib/untrusted-text";
import { useElementWidth } from "#/lib/use-element-width";
import { PrimaryMetric } from "#/metrics/PrimaryMetric";
import { primaryMetricData } from "#/metrics/use-primary-metric";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Truncate } from "@/components/ui/truncate";
import {
	buildGroups,
	type ChartGroup,
	chartCountText,
	failedFirst,
	groupHasData,
	isActive,
	isFailed,
} from "./chart-groups";
import {
	balancedColumns,
	chartLines,
	chartWindow,
	pointsOutsideAttempt,
	timeRangeText,
} from "./charts";
import { MetricChart } from "./MetricChart";
import { PLATFORM_KEY, useMonitor, useMonitorActions, useTimeAxis } from "./monitor-state";
import { NodeFilter } from "./NodeFilter";
import { nodeKey } from "./node-ref";
import { NODE_TOTAL_HINT, NODE_TOTAL_LABEL, timingTitle } from "./node-timing";
import { chainParts, documentNodes, findNode } from "./run-model";
import { nodeSegments, type TimeRange, timingOf } from "./timeline-model";
import { useRevealGroup } from "./use-reveal-group";
import {
	attemptsSignature,
	seriesQuery,
	type useMetricCatalog,
	usePlatformMetrics,
} from "./use-run-metrics";

const PLATFORM_TEXT = "平台自带图表 节点耗时 槽位 并发 重试";
const PLATFORM_CHARTS = 4;
const MIN_COLUMN = { standard: 340, compact: 230 };
type Density = keyof typeof MIN_COLUMN;
/**
 * 图表工作区最少的高度（px，大约是工具栏）：窗口矮到连 {@link CHARTS_RESERVED_HEIGHT} 也放不下时，图表最后让到这里，
 * 滚动查看，时间线、图表、底部面板总在窗口里。
 */
export const CHARTS_MIN_HEIGHT = 48;

/**
 * 图表工作区预留的高度（px）：窗口变矮（1280×800 带失败横幅）、底部面板被拖高时，先压底部面板，图表工作区至少有这么高
 * （内容不够这么高时只留内容的高度，不留空白）。够放下工具栏、一个图表组的标题和节点摘要，加上一张 136px 高的图表
 * 的绝大部分，能看清曲线。依据和实测写在 docs/DESIGN-SYSTEM.md 的「运行监控详情的竖直分配」。
 */
export const CHARTS_RESERVED_HEIGHT = 300;

/** 能看清曲线的图表高度（px）：一张图表（绘图区 136px 高）的绘图区至少露出这么多。 */
export const CHARTS_VISIBLE_FIGURE = 120;

/**
 * 图表工作区要预留的高度（px）：{@link CHARTS_RESERVED_HEIGHT} 是 1280px 及以上窗口里的数。窗口窄于 1280px 时工具栏折成
 * 几行、节点摘要折行，第一张图表的上沿被推下去，300px 里只露出一小截（1024×768 里露出 72/136px），所以预留的高度至少是
 * 第一张图表的上沿加 {@link CHARTS_VISIBLE_FIGURE}：第一张图表露出能看清曲线的高度。宽窗口里仍是 300px，不随内容变：
 * 选中节点时它的摘要在图表上面，也会把图表推下去，这时加预留会让底部面板在常用的窗口里变矮（面板的下限是 190px，
 * 1440×900、1280×800 里的分配是量过的）。
 */
export const chartsReservedHeight = (firstChartTop: number, narrow: boolean): number =>
	narrow
		? Math.max(CHARTS_RESERVED_HEIGHT, firstChartTop + CHARTS_VISIBLE_FIGURE)
		: CHARTS_RESERVED_HEIGHT;

/** 窄窗口的界限：和运行监控页别处（`max-xl`）一样，窄于 1280px。 */
export const NARROW_WINDOW = "(max-width: 1279.98px)";

/** 第一张图表的上沿离内容顶部（滚动区域的内边距上沿）的距离（px）；没有图表时为 0。 */
function firstChartTop(inner: HTMLElement, outer: HTMLElement): number {
	const chart = inner.querySelector<HTMLElement>("[data-chart]");
	if (!chart) return 0;
	return Math.ceil(
		chart.getBoundingClientRect().top - outer.getBoundingClientRect().top + outer.scrollTop,
	);
}

/** 分组内外的水平留白（px）：工作区 12×2、分组 10×2、描边。 */
const GROUP_INSET = 48;

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * 图表工作区（原型 monitorHTML 的 wsp 部分）：工具栏（节点筛选、图表搜索、全部展开 / 折叠、密度）吸顶；
 * 每个上报指标的包节点一组，按链上的执行顺序（运行里有失败的节点时失败的组排在最前），组标题显示状态、名称、主指标的最新值与迷你趋势、图表数与 Agent；
 * 平台自带图表是最后一组。默认只展开执行中与失败的组，打开页面时滚到第一个执行中或失败的组（或选中的节点）；
 * 选中节点时展开它的组、滚到可见处，并在组内顶部显示节点摘要。悬停、缩放、日志标记与时间线共享（monitor-state.tsx）。
 * compact（没有任何节点有图表，见 chartsCompact）：没有工具栏，只有一行说明和折叠的平台自带图表，高度随内容，剩下的高度归底部面板。
 */
export function ChartWorkspace({
	run,
	doc,
	catalog,
	compact,
	onContentHeight,
}: {
	run: RunView;
	/** 运行绑定的版本文档：节点的备注。 */
	doc: StoredOrchestrationDocument | undefined;
	catalog: ReturnType<typeof useMetricCatalog>;
	compact: boolean;
	/**
	 * 报告内容（含工作区自己的内边距）排出来的高度（px），和第一张图表的上沿离内容顶部有多远（px，没有图表时为 0）：
	 * 底部面板据此留出图表需要的那一截，见 {@link CHARTS_RESERVED_HEIGHT}、{@link chartsReservedHeight}。
	 */
	onContentHeight?: (height: number, firstChartTop: number) => void;
}) {
	const { range, live, now } = useTimeAxis();
	const zoom = useMonitor((s) => s.zoom);
	const filter = useMonitor((s) => s.filter);
	const selected = useMonitor((s) => s.scope.selected);
	const actions = useMonitorActions();
	const signature = useMemo(() => attemptsSignature(run), [run]);
	const platform = usePlatformMetrics(run.id, signature, live);
	// 重试过的节点要看的尝试（默认最新一次）。
	const [chosen, setChosen] = useState<Record<string, number>>({});
	const groups = useMemo(
		() => buildGroups(run, catalog.data?.nodes ?? [], chosen),
		[run, catalog.data, chosen],
	);
	const decls = useMemo(() => documentNodes(doc), [doc]);

	const [search, setSearch] = useState("");
	const [density, setDensity] = useState<Density>("standard");
	const [opened, setOpened] = useState<Record<string, boolean>>({});
	const scroller = useRef<HTMLElement>(null);
	const toolbar = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const [measure, width] = useElementWidth<HTMLElement>();
	const scrollerRef = useCallback(
		(el: HTMLElement | null) => {
			scroller.current = el;
			measure(el);
		},
		[measure],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: compact 变了内边距就变了，要重新报告一次，只用来触发重新量
	useLayoutEffect(() => {
		const inner = content.current;
		const outer = scroller.current;
		if (!inner || !outer || !onContentHeight) return;
		// 内边距随 compact 变（紧凑时上下各不同），每次报告时现读，不用挂载那一刻的值。
		const report = () => {
			const style = getComputedStyle(outer);
			const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
			onContentHeight(Math.ceil(inner.offsetHeight + padding), firstChartTop(inner, outer));
		};
		report();
		const observer = new ResizeObserver(report);
		observer.observe(inner);
		return () => observer.disconnect();
	}, [onContentHeight, compact]);

	const query = search.trim().toLowerCase();
	const matches = (text: string) => text.toLowerCase().includes(query);
	const inFilter = (key: string) => !filter || filter.has(key);
	// 有失败的节点时失败的组排在最前（筛选菜单里仍按链上的执行顺序）。
	const ordered = useMemo(() => failedFirst(groups), [groups]);
	const shown = ordered
		.filter((g) => inFilter(g.key))
		.map((g) => ({
			group: g,
			charts:
				!query || matches(runNodeName(g.node)) || matches(`${g.entry.package}/${g.entry.node}`)
					? g.entry.charts
					: g.entry.charts.filter((c) => matches(c.title)),
		}))
		.filter((x) => x.charts.length > 0);
	const showPlatform = inFilter(PLATFORM_KEY) && (!query || PLATFORM_TEXT.includes(query));
	const chartCount =
		shown.reduce((n, x) => n + x.charts.length, 0) + (showPlatform ? PLATFORM_CHARTS : 0);

	const defaultOpen = (g: ChartGroup) => !!filter || !!query || isActive(g) || isFailed(g);
	const isOpen = (key: string, fallback: boolean) => opened[key] ?? fallback;
	const platformOpen = isOpen(PLATFORM_KEY, !!filter || !!query);

	// 序列查询（显示的那次尝试；缩放时按缩放范围查询，得到更细的桶），每张图表只查它引用的指标（#153）：
	// 每个分组查主指标（组标题、筛选菜单用，只有一个序列，折叠时也查），展开的分组里显示的每张图表各查一次。
	// 查询耗时与点数成正比，按图表查询时只取决于一张图表的序列数，而不是整个节点的。
	const requests: SeriesRequest[] = [
		...groups.flatMap((g) =>
			g.entry.primary_metric ? [{ group: g, chart: null, metrics: [g.entry.primary_metric] }] : [],
		),
		...shown.flatMap(({ group, charts }) =>
			isOpen(group.key, defaultOpen(group))
				? charts.map((c) => ({ group, chart: c.title, metrics: c.metrics }))
				: [],
		),
	];
	// 只引用主指标的图表与组标题是同一个查询：按「分组 + 指标」去重后再查询。
	const unique = [...new Map(requests.map((r) => [requestKey(r), r])).values()];
	const results = useQueries({
		queries: unique.map(({ group: g, metrics }) =>
			seriesQuery(
				run.id,
				{
					chain_instance_id: g.ref.chainInstanceId,
					node_id: g.ref.nodeId,
					attempt: g.attempt.attempt,
					metrics: metrics.join(","),
					...(zoom && {
						from: iso(Math.floor(zoom.start / 1000) * 1000),
						to: iso(Math.ceil(zoom.end / 1000) * 1000),
					}),
				},
				!!g.runAttempt?.ended_at,
			),
		),
	});
	const resultOf = new Map(unique.map((r, i) => [requestKey(r), results[i] as SeriesResult]));
	const seriesByGroup = new Map<string, GroupSeries>();
	for (const request of requests) {
		const { group, chart } = request;
		const result = resultOf.get(requestKey(request)) as SeriesResult;
		let entry = seriesByGroup.get(group.key);
		if (!entry) {
			entry = noSeries();
			seriesByGroup.set(group.key, entry);
		}
		if (chart === null) entry.primary = result.data;
		else entry.charts.set(chart, result);
		if (result.data && !entry.loaded.includes(result.data)) entry.loaded.push(result.data);
	}

	// 打开页面时滚到选中节点或第一个执行中 / 失败的组；之后选中节点时展开它的组并滚到可见处，版面变了再对准。
	const {
		reveal,
		stop: stopRevealing,
		userScroll,
	} = useRevealGroup({ scroller, content, toolbar });
	const changeFilter = (next: ReadonlySet<string> | null, open: Record<string, boolean> = {}) => {
		actions.setFilter(next);
		setOpened(open);
		// 筛选变化时回到顶部。
		stopRevealing();
		if (scroller.current) scroller.current.scrollTop = 0;
	};
	const setAll = (open: boolean) =>
		setOpened(
			Object.fromEntries([...groups.map((g) => g.key), PLATFORM_KEY].map((k) => [k, open])),
		);

	const [scrollTo, setScrollTo] = useState<string | null>(null);
	const selectedKey = selected ? nodeKey(selected) : null;
	const lastSelected = useRef<string | null | undefined>(undefined);
	const groupKeys = groups.map((g) => g.key).join("|");
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在目录与选中节点变化时定位
	useEffect(() => {
		if (!catalog.data) return;
		const first = lastSelected.current === undefined;
		if (!first && lastSelected.current === selectedKey) return;
		lastSelected.current = selectedKey;
		const target = groups.find((g) => g.key === selectedKey)?.key;
		if (target) {
			setOpened((o) => ({ ...o, [target]: true }));
			setScrollTo(target);
		} else if (first) {
			const busy = ordered.find((g) => isActive(g) || isFailed(g));
			if (busy) setScrollTo(busy.key);
		}
	}, [catalog.data, selectedKey, groupKeys]);
	useLayoutEffect(() => {
		if (!scrollTo) return;
		setScrollTo(null);
		reveal(scrollTo);
	}, [scrollTo, reveal]);

	const nodes = filter ? [...filter].filter((k) => k !== PLATFORM_KEY) : [];
	const only = groups.find((g) => g.key === nodes[0])?.node;
	const filterLabel: TextPart[] = !filter
		? [fixed`全部节点`]
		: nodes.length === 1 && !filter.has(PLATFORM_KEY)
			? only
				? nodeNameParts(only)
				: [fixed`已选 1 个节点`]
			: [fixed`已选 `, untrusted(String(nodes.length)), fixed` 个节点`];
	const minColumn = MIN_COLUMN[density];
	const dense = density === "compact";

	return (
		<section
			ref={scrollerRef}
			{...userScroll}
			aria-label="图表工作区"
			className={cn(
				"relative flex-initial overflow-auto px-3 [scrollbar-gutter:stable]",
				// 高度按内容取：图表少的时候多出来的高度归底部面板（日志），图表多的时候这里滚动。
				compact ? "pt-2 pb-2.5" : "pb-7",
			)}
			style={compact ? undefined : { minHeight: CHARTS_MIN_HEIGHT }}
		>
			{/* flow-root：最后一个子元素的下外边距算进它的高度（内容高度要量全）。 */}
			<div ref={content} className="flow-root">
				{!compact && (
					<div
						ref={toolbar}
						role="toolbar"
						aria-label="图表工具栏"
						className="sticky top-0 z-4 -mx-3 mb-2.5 flex flex-wrap items-center gap-2 border-b border-border-soft bg-bg px-3 pt-2.5 pb-2"
					>
						<NodeFilter
							label={filterLabel}
							groups={groups}
							filter={filter}
							hasData={(g) => groupHasData(g, seriesByGroup.get(g.key)?.loaded ?? [])}
							onChange={(next) => changeFilter(next)}
						/>
						{filter && (
							<Button variant="ghost" size="sm" onClick={() => changeFilter(null)}>
								清除筛选
							</Button>
						)}
						<span className="text-xs text-fg-3" data-testid="chart-count">
							{chartCountText(shown.length, chartCount, showPlatform)}
						</span>
						<div className="relative w-55">
							<SearchIcon
								aria-hidden
								className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3"
							/>
							<Input
								aria-label="搜索图表或节点"
								placeholder="搜索图表或节点"
								value={search}
								onChange={(e) => {
									setSearch(e.target.value);
									setOpened({});
								}}
								className="h-6.5 pl-7 text-xs"
							/>
						</div>
						<span className="flex-1" />
						<Button variant="ghost" size="sm" onClick={() => setAll(true)}>
							全部展开
						</Button>
						<Button variant="ghost" size="sm" onClick={() => setAll(false)}>
							全部折叠
						</Button>
						<Segmented
							label="图表密度"
							value={density}
							onChange={setDensity}
							options={[
								{ value: "standard", label: "标准" },
								{ value: "compact", label: "紧凑" },
							]}
							className="h-6.5"
						/>
					</div>
				)}

				{catalog.error && !catalog.data ? (
					<ErrorState
						title="无法加载指标"
						error={catalog.error}
						onRetry={() => void catalog.refetch()}
						className="mb-2.5"
					/>
				) : !catalog.data ? (
					<output
						aria-label={MESSAGE.loading}
						aria-busy="true"
						className="mb-2.5 flex flex-col gap-2.5"
					>
						<Skeleton className="h-10 w-full" />
						<Skeleton className="h-10 w-full" />
					</output>
				) : catalog.data.expired ? (
					<Notice compact={compact}>{MESSAGE.metricsExpired}</Notice>
				) : groups.length === 0 ? (
					<Notice compact={compact}>
						这次运行没有节点上报指标。节点类型声明了指标后，图表会按节点显示在这里。
					</Notice>
				) : shown.length === 0 && !showPlatform ? (
					<Notice>没有匹配的图表。</Notice>
				) : null}

				{shown.map(({ group, charts }) => (
					<NodeGroup
						key={group.key}
						group={group}
						note={decls.get(group.ref.nodeId)?.note?.trim() || undefined}
						charts={charts}
						series={seriesByGroup.get(group.key) ?? noSeries()}
						open={isOpen(group.key, defaultOpen(group))}
						onToggle={(open) => setOpened((o) => ({ ...o, [group.key]: open }))}
						onlyThis={
							filter?.size === 1 && filter.has(group.key)
								? undefined
								: () => changeFilter(new Set([group.key]), { [group.key]: true })
						}
						selected={selectedKey === group.key}
						onAttempt={(attempt) => setChosen((c) => ({ ...c, [group.key]: attempt }))}
						columns={balancedColumns(charts.length, width - GROUP_INSET, minColumn)}
						dense={dense}
						range={range}
						zoomed={!!zoom}
						now={now}
					/>
				))}
				{showPlatform && (
					<PlatformGroup
						run={run}
						data={platform.data}
						error={platform.error}
						open={platformOpen}
						onToggle={(open) => setOpened((o) => ({ ...o, [PLATFORM_KEY]: open }))}
						columns={balancedColumns(PLATFORM_CHARTS - 1, width - GROUP_INSET, minColumn)}
						dense={dense}
						range={range}
						now={now}
					/>
				)}
			</div>
		</section>
	);
}

type SeriesResult = { data?: MetricSeries; isPending: boolean };

/** 一个序列查询：分组的主指标（chart 为 null），或一张图表（按标题）。 */
interface SeriesRequest {
	group: ChartGroup;
	chart: string | null;
	metrics: readonly string[];
}

/** 一个分组的序列查询结果：主指标、每张图表（按标题；分组折叠时没有）、已加载的全部结果。 */
interface GroupSeries {
	primary: MetricSeries | undefined;
	charts: Map<string, SeriesResult>;
	loaded: MetricSeries[];
}

const requestKey = (r: SeriesRequest) => `${r.group.key}\u0000${r.metrics.join(",")}`;

const noSeries = (): GroupSeries => ({ primary: undefined, charts: new Map(), loaded: [] });

function Notice({ children, compact }: { children: React.ReactNode; compact?: boolean }) {
	return (
		<div
			className={cn(
				"flex items-center gap-2 text-sm text-fg-3",
				compact ? "mb-2 px-1" : "mb-2.5 rounded-xl border border-border-soft bg-surface px-4 py-6",
			)}
		>
			<BarChart3Icon aria-hidden className="size-4.5 flex-none" />
			{children}
		</div>
	);
}

/**
 * 分组的外框：标题行（展开按钮、备注图标、其余信息、尝试选择与「只看」）和展开后的内容。
 * 展开按钮里是 `title`（`titleText` 是它的全文：里面的名字被截断时，悬停或聚焦展开按钮就显示）；
 * 备注图标是自己的按钮，不能嵌在展开按钮里，所以放在按钮后面，标题行其余的信息（`header`）点了也展开或收起。
 */
function GroupShell({
	groupKey,
	label,
	selected,
	open,
	onToggle,
	title,
	titleText,
	note,
	header,
	attempts,
	only,
	children,
}: {
	groupKey: string;
	label: string;
	selected?: boolean;
	open: boolean;
	onToggle: (open: boolean) => void;
	title: React.ReactNode;
	titleText: string;
	note?: React.ReactNode;
	header: React.ReactNode;
	attempts?: React.ReactNode;
	only?: React.ReactNode;
	children: React.ReactNode;
}) {
	return (
		<section
			aria-label={label}
			data-group={groupKey}
			data-selected={selected || undefined}
			className="mb-2.5 rounded-xl border border-border-soft bg-surface data-selected:border-selected"
		>
			<div className="flex items-center gap-2 py-1 pr-2">
				<Truncate
					label={titleText}
					render={
						<button
							type="button"
							aria-expanded={open}
							onClick={() => onToggle(!open)}
							className="flex h-8 min-w-0 items-center gap-2 pl-3 text-left text-sm whitespace-nowrap"
						/>
					}
				>
					<span className="grid w-3.5 flex-none place-items-center text-fg-3">
						<ChevronRightIcon
							className="size-3.5 transition-[rotate] duration-(--motion-base) ease-(--motion-ease-out) motion-reduce:transition-none"
							style={{ rotate: open ? "90deg" : "0deg" }}
						/>
					</span>
					{title}
				</Truncate>
				{note}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: 只是把点击区扩大到整行，键盘用左边的展开按钮 */}
				{/* biome-ignore lint/a11y/useKeyWithClickEvents: 同上 */}
				<div
					onClick={() => onToggle(!open)}
					className="flex h-8 min-w-0 flex-1 items-center gap-2 overflow-hidden text-sm whitespace-nowrap"
				>
					{header}
				</div>
				{/* 右侧两栏的位置固定（没有尝试选择器、没有「只看」时留空），各组的右侧信息竖着对齐 */}
				<div className="flex flex-none items-center gap-2">
					<div className="w-42">{attempts}</div>
					<div className="w-11">{only}</div>
				</div>
			</div>
			{open && children}
		</section>
	);
}

function NodeGroup({
	group,
	note,
	charts,
	series,
	open,
	onToggle,
	onlyThis,
	selected,
	onAttempt,
	columns,
	dense,
	range,
	zoomed,
	now,
}: {
	group: ChartGroup;
	/** 节点的备注（运行绑定的版本里的，去掉首尾空白）；没有时为 undefined。 */
	note: string | undefined;
	onAttempt: (attempt: number) => void;
	charts: CatalogNode["charts"];
	series: GroupSeries;
	open: boolean;
	onToggle: (open: boolean) => void;
	onlyThis: (() => void) | undefined;
	selected: boolean;
	columns: number;
	dense: boolean;
	range: TimeRange;
	zoomed: boolean;
	now: number;
}) {
	const { entry, node, chain, attempt, runAttempt, status } = group;
	const units = new Map(entry.metrics.map((m) => [m.name, m.unit]));
	const labeled = new Set(entry.metrics.filter(isLabeled).map((m) => m.name));
	const window = runAttempt ? chartWindow(runAttempt, range, now) : null;
	// 目录里的摘要只在写库时更新，序列查询（含内存里的点）可能更新：截断与序列超限取任一。
	const loss: MetricDataLoss = {
		truncated: attempt.truncated || series.loaded.some((s) => s.truncated),
		series_capped: attempt.series_capped || series.loaded.some((s) => s.series_capped),
		dropped_points: attempt.dropped_points,
	};
	const noData = noDataLabel(runAttempt ?? { started_at: null, ended_at: null }, node.status);
	const empty = (loading: boolean) =>
		!runAttempt?.started_at
			? noData
			: !window || zoomed
				? MESSAGE.noDataInRange
				: loading
					? MESSAGE.loading
					: noData;
	// 包名、节点类型各自是一段（`包/节点类型`）。
	const title = [
		member("package.name", entry.package),
		fixed`/`,
		member("package.node_type", entry.node),
	];
	// 只用在属性和纯文字里（读屏名称、悬停提示）：显示名称、节点 ID 是成员写的，各自写成看得见的样子。
	const name = untrustedPartsPlain(nodeNameParts(node));
	return (
		<GroupShell
			groupKey={group.key}
			label={`${name} 的图表`}
			selected={selected}
			open={open}
			onToggle={onToggle}
			title={
				<>
					<StatusPill kind={status.kind}>{status.label}</StatusPill>
					<NodeName node={node} className="font-medium" />
				</>
			}
			titleText={name}
			note={note && <NoteIcon note={note} className="flex-none text-sm" />}
			header={
				<>
					<span className="min-w-0 truncate font-mono text-fg-2">
						<UntrustedParts parts={title} />
					</span>
					{group.chainName && (
						<span
							className="flex-none text-xs text-fg-3"
							title={untrustedPartsPlain(chainParts(chain))}
						>
							<UntrustedParts parts={group.chainName} />
						</span>
					)}
					{entry.primary_metric && (
						<PrimaryMetric
							variant="chip"
							data={primaryMetricData(entry.primary_metric, entry, attempt, series.primary)}
						/>
					)}
					<span className="flex-1" />
					<DataLossBadges loss={loss} />
					<span className={GROUP_COUNT}>{charts.length} 张图表</span>
					<span className={GROUP_AGENT}>
						<UntrustedText text={node.agent ?? ""} />
					</span>
				</>
			}
			attempts={
				entry.attempts.length > 1 && (
					<NativeSelect
						aria-label={`${name} 的尝试`}
						title="切换查看这个节点的每次尝试"
						className="w-full [&_select]:h-6.5 [&_select]:text-xs"
						value={String(attempt.attempt)}
						onChange={(e) => onAttempt(Number(e.target.value))}
					>
						{entry.attempts.map((a, i) => (
							<NativeSelectOption key={a.task_id} value={String(a.attempt)}>
								{`${attemptLabel(a.attempt)}${i === entry.attempts.length - 1 ? "（最新）" : ""}`}
							</NativeSelectOption>
						))}
					</NativeSelect>
				)
			}
			only={
				onlyThis && (
					<Button
						variant="ghost"
						size="sm"
						onClick={onlyThis}
						aria-label={`只看 ${name}`}
						title="只看这个节点的图表"
					>
						只看
					</Button>
				)
			}
		>
			<div
				className="grid gap-2 px-2.5 pb-2.5"
				style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
			>
				{selected && (
					<div className="col-span-full">
						<NodeSummary group={group} now={now} />
					</div>
				)}
				<LossNotes loss={loss} />
				{charts.map((chart) => {
					const result = series.charts.get(chart.title);
					const lines = chartLines(chart.metrics, entry.metrics, result?.data?.series);
					const bucketSeconds = result?.data?.bucket_seconds ?? 1;
					// 缩放时只查到选区里的桶，判断不了整次尝试：选区里没有点就是选区空态。
					const outside =
						!zoomed && runAttempt && pointsOutsideAttempt(lines, runAttempt, now, bucketSeconds);
					return (
						<MetricChart
							key={chart.title}
							title={chart.title}
							type={chart.type}
							unit={units.get(chart.metrics[0] ?? "") ?? ""}
							lines={lines}
							bucketSeconds={bucketSeconds}
							window={window}
							empty={
								outside ? (
									<span data-clock-offset className="px-3 text-center">
										{MESSAGE.clockOffset(timeRangeText(outside, now))}
									</span>
								) : (
									empty(result?.isPending ?? true)
								)
							}
							dense={dense}
							// 只有一张图表时不横贯整行：1920 宽下 1870 × 150 的一条线看不出斜率
							className={charts.length === 1 ? "max-w-[max(50%,720px)]" : undefined}
							truncated={loss.truncated}
							notice={
								loss.series_capped && chart.metrics.some((m) => labeled.has(m)) ? (
									<Badge {...SERIES_CAPPED} className="h-4 px-1" />
								) : undefined
							}
						/>
					);
				})}
			</div>
		</GroupShell>
	);
}

/** 组标题右侧两栏的宽度固定：几张图表、在哪台 Agent 上，各组竖着对齐。 */
const GROUP_COUNT = "w-16 flex-none text-right text-xs text-fg-3";
const GROUP_AGENT = "w-28 flex-none truncate text-right font-mono text-2xs text-fg-3";

const LOSS_TRUNCATED = "指标数据超过单个任务的上限，之后的点已被丢弃";
const LOSS_SERIES_CAPPED = `序列数超过单个任务的上限（${MAX_SERIES} 个），之后新出现的序列的点已被丢弃，已有序列照常上报`;
const LOSS_DROPPED = "被丢弃的点：Agent 断线期间排队超过上限、标签与声明不一致或序列超限";

/** 「序列超限」提示（组标题与引用了带标签指标的图表上，与「截断」提示一致）。 */
const SERIES_CAPPED = {
	variant: "warn",
	title: LOSS_SERIES_CAPPED,
	children: "序列超限",
} as const;

/** 组标题上的指标数据缺失提示：截断、序列超限、丢弃的点数。 */
function DataLossBadges({ loss }: { loss: MetricDataLoss }) {
	return (
		<>
			{loss.truncated && (
				<Badge variant="warn" title={LOSS_TRUNCATED}>
					数据已截断
				</Badge>
			)}
			{loss.series_capped && <Badge {...SERIES_CAPPED} />}
			{loss.dropped_points > 0 && (
				<Badge variant="warn" title={LOSS_DROPPED}>
					丢弃 {loss.dropped_points} 个点
				</Badge>
			)}
		</>
	);
}

/** 数据缺失的说明：会影响怎么读图表，不能只放在悬停提示里（键盘、触屏拿不到），写在分组的图表上方。 */
function LossNotes({ loss }: { loss: MetricDataLoss }) {
	const notes = [
		loss.truncated && LOSS_TRUNCATED,
		loss.series_capped && LOSS_SERIES_CAPPED,
		loss.dropped_points > 0 && `${LOSS_DROPPED}（共 ${loss.dropped_points} 个）`,
	].filter((note): note is string => note !== false);
	if (notes.length === 0) return null;
	return (
		<ul
			aria-label="指标数据缺失说明"
			className="col-span-full m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-warn-fg"
		>
			{notes.map((note) => (
				<li key={note}>{note}</li>
			))}
		</ul>
	);
}

/** 选中节点的摘要（组内顶部）：状态、节点类型、Agent、总耗时（和时间线的节点行是同一个数）、尝试、进度、错误。 */
function NodeSummary({ group, now }: { group: ChartGroup; now: number }) {
	const { node, entry, status } = group;
	const timing = timingOf(nodeSegments(node, now));
	const progress = node.attempts.at(-1)?.progress;
	// 摘要只占一行：总耗时的构成写在悬停提示里，不多占一行把下面的图表推下去。
	const item = (label: string, value: React.ReactNode, hint?: string) => (
		<div className="min-w-0" title={hint}>
			<div className="text-xs text-fg-3">{label}</div>
			<div className="font-mono text-xs">{value}</div>
		</div>
	);
	return (
		<div data-testid="node-summary" className="flex flex-wrap items-center gap-6 px-1 py-1">
			<StatusPill kind={status.kind}>{status.label}</StatusPill>
			{item("节点类型", <UntrustedText text={`${entry.package}/${entry.node}@${entry.version}`} />)}
			{item("Agent", <UntrustedText text={node.agent ?? "—"} />)}
			{item(
				NODE_TOTAL_LABEL,
				timing.total === null ? "—" : formatDuration(timing.total),
				timingTitle(timing),
			)}
			{item("尝试", node.attempts.length)}
			{progress && (
				<div className="min-w-45">
					<div className="text-xs text-fg-3">{PROGRESS_LABEL}</div>
					<div className="font-mono text-xs">
						{formatProgress(progress.current, progress.total)}
						{progress.message && (
							<span className="ml-2 font-sans text-fg-2">
								<UntrustedText text={progress.message} />
							</span>
						)}
					</div>
				</div>
			)}
			{node.error && (
				<div className="min-w-0">
					<div className="text-xs text-fg-3">错误</div>
					<div className="flex items-center gap-1.5 text-xs">
						<Badge variant="danger">
							<UntrustedText text={node.error.kind} />
						</Badge>
						<span className="truncate text-danger-fg">
							<UntrustedText text={errorHeadline(node.error.message)} />
						</span>
					</div>
					{node.error.location && (
						<div
							data-testid="node-error-location"
							title={untrustedPlain(node.error.location)}
							className="mt-0.5 truncate font-mono text-xs text-fg-2"
						>
							{ERROR_LOCATION_LABEL}：<UntrustedText text={node.error.location} />
						</div>
					)}
				</div>
			)}
		</div>
	);
}

const toBuckets = (buckets: PlatformMetrics["concurrency"]) =>
	buckets.map((b) => ({
		time: b.time,
		// 由任务记录推导，不是在 Agent 上产生的：没有 Agent 时间。
		agent_time: null,
		points: 1,
		min: b.max,
		max: b.max,
		avg: b.avg,
		last: b.max,
	}));

/** 平台自带图表（由任务记录推导，不需要节点注册）：节点耗时 Top 10、Agent 槽位占用、并发任务数、重试次数。 */
function PlatformGroup({
	run,
	data,
	error,
	open,
	onToggle,
	columns,
	dense,
	range,
	now,
}: {
	run: RunView;
	data: PlatformMetrics | undefined;
	error: Error | null;
	open: boolean;
	onToggle: (open: boolean) => void;
	columns: number;
	dense: boolean;
	range: TimeRange;
	now: number;
}) {
	const window = data
		? chartWindow({ started_at: data.from, ended_at: run.ended_at }, range, now)
		: null;
	const empty = data ? (
		MESSAGE.noDataInRange
	) : error ? (
		<>
			无法加载：
			<ErrorMessage error={error} />
		</>
	) : (
		MESSAGE.loading
	);
	return (
		<GroupShell
			groupKey={PLATFORM_KEY}
			label="平台自带图表"
			open={open}
			onToggle={onToggle}
			title={
				<>
					<Badge>平台</Badge>
					<span className="font-semibold">平台自带图表</span>
				</>
			}
			titleText="平台自带图表"
			header={
				<>
					<span className="min-w-0 truncate text-xs text-fg-3">
						节点耗时 · 槽位 · 并发 · 重试，不需要节点注册
					</span>
					<span className="flex-1" />
					<span className={GROUP_COUNT}>{PLATFORM_CHARTS} 张图表</span>
					<span aria-hidden className={GROUP_AGENT} />
				</>
			}
		>
			<div
				className="grid gap-2 px-2.5 pb-2.5"
				style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
			>
				<div className="col-span-full">
					<NodeDurations run={run} data={data} />
				</div>
				<MetricChart
					title="Agent 槽位占用"
					type="area"
					unit="槽位"
					lines={(data?.agents ?? []).map((a) => ({
						name: a.slots === null ? a.name : `${a.name}（${a.slots} 槽位）`,
						buckets: toBuckets(a.occupancy),
					}))}
					bucketSeconds={data?.bucket_seconds ?? 1}
					window={window}
					empty={empty}
					dense={dense}
				/>
				<MetricChart
					title="并发任务数"
					type="line"
					unit="个"
					lines={[{ name: "执行中", buckets: toBuckets(data?.concurrency ?? []) }]}
					bucketSeconds={data?.bucket_seconds ?? 1}
					window={window}
					empty={empty}
					dense={dense}
				/>
				<figure
					aria-label="重试次数"
					className="relative m-0 min-w-0 rounded-lg border border-border-soft bg-bg px-2.5 pt-2 pb-1.5"
				>
					<figcaption className="text-xs text-fg-2">重试次数</figcaption>
					<div className="mt-1.5 mb-0.5 font-mono text-lg font-semibold" data-latest>
						{data ? data.retries : "—"}
						<small className="ml-1 text-xs font-normal text-fg-3">次</small>
					</div>
					<div className="truncate text-xs text-fg-3">
						{!data ? (
							empty
						) : data.nodes.some((n) => n.retries > 0) ? (
							<UntrustedParts
								parts={joinParts(
									data.nodes
										.filter((n) => n.retries > 0)
										.map((n) => [
											...nodeNameParts(platformNode(run, n)),
											fixed` ×`,
											untrusted(String(n.retries)),
										]),
									fixed`、`,
								)}
							/>
						) : (
							"没有重试"
						)}
					</div>
				</figure>
			</div>
		</GroupShell>
	);
}

/** 平台自带图表里的一个节点在运行视图里的样子（带显示名称）；运行视图里还没有时只有节点 ID。 */
const platformNode = (run: RunView, n: { chain_instance_id: string; node_id: string }) =>
	findNode(run, { chainInstanceId: n.chain_instance_id, nodeId: n.node_id }) ?? n;

/** 节点耗时 Top 10：条长为总耗时（各次尝试从排队到结束的合计，含排队与等待；和时间线的节点行、选中节点的摘要是同一个口径）。 */
function NodeDurations({ run, data }: { run: RunView; data: PlatformMetrics | undefined }) {
	const statusOf = new Map(
		run.chains.flatMap((c) => c.nodes.map((n) => [`${c.id}:${n.node_id}`, n.status])),
	);
	const nodes = [...(data?.nodes ?? [])]
		.filter((n) => n.duration_ms > 0)
		.sort((a, b) => b.duration_ms - a.duration_ms)
		.slice(0, 10);
	const max = Math.max(1, ...nodes.map((n) => n.duration_ms));
	return (
		<figure
			aria-label="节点耗时 Top 10"
			className="m-0 rounded-lg border border-border-soft bg-bg px-2.5 pt-2 pb-2"
		>
			<figcaption className="flex items-baseline gap-2 text-xs">
				<span className="text-fg-2">节点耗时 Top 10</span>
				<span className="text-xs text-fg-3" title={NODE_TOTAL_HINT}>
					含排队与等待
				</span>
			</figcaption>
			{nodes.length === 0 ? (
				<p className="m-0 mt-1.5 text-xs text-fg-3">
					{data ? "还没有节点开始执行。" : MESSAGE.loading}
				</p>
			) : (
				<ol
					data-viz
					className="m-0 mt-1.5 grid list-none grid-cols-[140px_1fr_64px] items-center gap-x-2.5 gap-y-1 p-0 text-xs"
				>
					{nodes.map((n) => {
						const status = statusOf.get(`${n.chain_instance_id}:${n.node_id}`) ?? "";
						const bar =
							STATUS[isOnAgentStatus(status) ? "running" : status === "failed" ? "failed" : "ok"]
								.area;
						const queued = STATUS.queued.area;
						return (
							<li key={`${n.chain_instance_id}:${n.node_id}`} className="contents">
								<NodeName node={platformNode(run, n)} className="truncate text-fg-2" />
								<span className="relative h-2.5 overflow-hidden rounded-[2px] bg-track">
									<i
										className={cn(
											"absolute left-0 rounded-[2px]",
											bar.tall ? "inset-y-0" : "inset-y-0.75",
											bar.box,
										)}
										style={{ width: `${(n.duration_ms / max) * 100}%` }}
									/>
									{n.queue_ms > 0 && (
										<i
											className={cn("absolute inset-y-0.75 left-0 rounded-[2px]", queued.box)}
											style={{ width: `${(n.queue_ms / max) * 100}%` }}
										/>
									)}
								</span>
								<span className="text-right font-mono text-fg-3">
									{formatDuration(n.duration_ms)}
								</span>
							</li>
						);
					})}
				</ol>
			)}
		</figure>
	);
}
