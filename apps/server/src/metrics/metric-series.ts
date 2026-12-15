// 一条指标序列在内存里的形状，以及点的合并、排序与去重（#29、#174）：序列是指标名加标签，一秒一个点。
// 两种时间（控制面时间 t 与 Agent 时间 agentT）怎么用见 task-metrics.ts 的文件头。
import type { Labels, MetricSummary } from "@sfly/schema";
import type { metricSeries } from "../db/schema.js";

/** 合并后的一个点（一个序列一秒一个）。 */
export interface Point {
	/** 控制面时间（Unix 秒）：序列内严格递增。 */
	t: number;
	/** Agent 时间（Unix 秒）：原样记录，可能倒退或与 t 相差很远。 */
	agentT: number;
	value: number;
	min: number;
	max: number;
}

export interface Summary {
	points: number;
	min: number;
	max: number;
	sum: number;
	last: number;
	firstAt: number;
	lastAt: number;
	firstAgentAt: number;
	lastAgentAt: number;
}

export interface Series {
	name: string;
	/** 键已排序；不带标签时为 `{}`。 */
	labels: Labels;
	/** 摘要（含尚未写入的点）；没有点时 points 为 0。 */
	points: number;
	stored: Summary;
	storedSeg: number;
	min: number;
	max: number;
	sum: number;
	last: number;
	/**
	 * 摘要里首尾的控制面时间（Unix 秒）。升级之前写入的序列（只有 Agent 时间）这两项是 Agent 时间；之后收到新点时
	 * 取能包住新旧数据的范围（序列查询的默认范围据此取），不用来和新点比较。
	 */
	firstAt: number;
	lastAt: number;
	/**
	 * 已收到的最后一个带控制面时间的点的控制面时间（Unix 秒），排序和去重用；还没有这样的点时是负无穷
	 * （新序列，或序列里只有升级之前写入的数据：新点不与旧数据的 Agent 时间比较）。
	 */
	lastT: number;
	/**
	 * 升级之前写入的段的起始时间（Unix 秒，Agent 时间）；只有这样的序列才有。新点的控制面时间避开它们：
	 * 段按起始时间区分，撞上了会覆盖旧段。
	 */
	legacyStarts?: Set<number>;
	/** 首尾的 Agent 时间（Unix 秒）。 */
	firstAgentAt: number;
	lastAgentAt: number;
	/** 已收到的最后一个点的单调时钟读数（去重用）；重启后、或最后一个点没带读数时为 undefined。 */
	lastMono: number | undefined;
	/** 当前（未关闭的）段的全部点，包括已经写入过的。 */
	segment: Point[];
	/** 已经攒满、还没写入的段。 */
	closed: Point[][];
	/** 当前段第一次有未写入的点的时刻（时钟毫秒）；没有未写入的点时为 undefined。 */
	dirtySince: number | undefined;
}

export function emptySeries(name: string, labels: Labels): Series {
	return {
		name,
		labels,
		points: 0,
		stored: {
			points: 0,
			min: Number.POSITIVE_INFINITY,
			max: Number.NEGATIVE_INFINITY,
			sum: 0,
			last: 0,
			firstAt: 0,
			lastAt: 0,
			firstAgentAt: 0,
			lastAgentAt: 0,
		},
		storedSeg: 0,
		min: Number.POSITIVE_INFINITY,
		max: Number.NEGATIVE_INFINITY,
		sum: 0,
		last: 0,
		firstAt: 0,
		lastAt: 0,
		firstAgentAt: 0,
		lastAgentAt: 0,
		lastT: Number.NEGATIVE_INFINITY,
		lastMono: undefined,
		segment: [],
		closed: [],
		dirtySince: undefined,
	};
}

export function addPoint(series: Series, p: Point): void {
	foldPoint(series, p);
	series.lastT = p.t;
	series.segment.push(p);
}

export function foldPoint(a: Summary, p: Point): void {
	if (a.points === 0) {
		a.firstAt = p.t;
		a.lastAt = p.t;
		a.firstAgentAt = p.agentT;
	} else {
		// 通常 lastAt 就是这个点的时间（序列内严格递增）；取最小最大是为了序列里还有升级之前写入的数据
		// （Agent 时间）时首尾时间能包住新旧数据。
		a.firstAt = Math.min(a.firstAt, p.t);
		a.lastAt = Math.max(a.lastAt, p.t);
	}
	a.points++;
	a.min = Math.min(a.min, p.min);
	a.max = Math.max(a.max, p.max);
	a.sum += p.value;
	a.last = p.value;
	a.lastAgentAt = p.agentT;
}

/**
 * 这个点是不是序列里已经收到过的（见文件头「两种时间」）：`t` 是它的控制面时间（Unix 秒），`mono` 是单调时钟读数。
 * 没带读数的点没法判断，一律不算重复；Agent 时间不参与判断。
 */
export function isDuplicate(series: Series, t: number, mono: number | undefined): boolean {
	if (mono === undefined) return false;
	if (series.lastMono === undefined) return t <= series.lastT;
	return mono <= series.lastMono;
}

/**
 * 段里每个点的「Agent 时间 − 控制面时间」（秒）；全段相同时（通常如此）只存一个元素。
 * 读出时见 metric-queries.ts。
 */
export function agentOffsets(segment: Point[]): number[] {
	const offsets = segment.map((p) => p.agentT - p.t);
	return offsets.every((d) => d === offsets[0]) ? offsets.slice(0, 1) : offsets;
}

/**
 * 摘要行的首尾时间。升级之前写入的行（没有 Agent 时间列）只有 Agent 时间：它的时间列就是 Agent 时间，
 * 控制面时间没有记录（null）。
 */
export function summaryTimes(
	row: Pick<
		typeof metricSeries.$inferSelect,
		"firstAt" | "lastAt" | "firstAgentAt" | "lastAgentAt"
	>,
): Pick<MetricSummary, "first_time" | "last_time" | "first_agent_time" | "last_agent_time"> {
	if (row.firstAgentAt === null || row.lastAgentAt === null) {
		return {
			first_time: null,
			last_time: null,
			first_agent_time: row.firstAt.toISOString(),
			last_agent_time: row.lastAt.toISOString(),
		};
	}
	return {
		first_time: row.firstAt.toISOString(),
		last_time: row.lastAt.toISOString(),
		first_agent_time: row.firstAgentAt.toISOString(),
		last_agent_time: row.lastAgentAt.toISOString(),
	};
}
