import {
	type ActionDetailView,
	type ActionNameCount,
	type ActionResult,
	type ActionSummaryView,
	type CountOnlyPeriod,
	type EndedActionView,
	MAX_ACTION_PAGE,
	type RunningActionView,
	sdkCountOnlyPeriods,
} from "@sfly/schema";
import { failedTotal } from "#/actions/action-filter";
import { actionCount } from "#/actions/action-table";
import type { TimeRange } from "./timeline-model";

/**
 * 链路时间线上的动作轨道（规格 #345，原型 `tlSvg` 的「动作」「子动作」两条）：一个节点每次尝试读到的动作和摘要合在一起
 * （prepareTracks，数据变了才重算），再按看的范围和轨道的像素宽度排成要画的东西（layoutTracks，每秒随「现在」重算）。
 * 纯逻辑，单测见 action-tracks.test.ts；读哪些数据见 use-action-tracks.ts，取舍写在 docs/ARCHITECTURE.md §6.3。
 *
 * 一个节点最多 10 万条明细，所以画出来的元素数只和像素宽度有关：
 *
 * - 够长的动作（{@link LONG_PX} 以上）一条条画出来（最多 {@link MAX_BARS} 条）。
 * - 其余的按它占的像素分桶（每 {@link BUCKET_PX} 个像素一桶）：桶里只有它一个就单独画成短线；
 *   和别的动作挤在同一桶里就是分不开，这些桶连成密度带，按每桶的个数分三档。
 * - 密度带上失败的动作画红色竖线、少见名称的子动作画白色竖线，每桶每种至多一个；标记画小旗，少见名称的每桶一面，
 *   常见名称的挤在一起时隔开 {@link FLAG_PX} 才再画一面。
 * - 只计数的段画成斜纹；最新一页不是全部明细时，没读到的那些只知道个数，平均分到没读过的时段里（尝试开始到最早读到
 *   的那条之间，去掉放大后按窗口读过的），并进密度带——只有平均数据的桶画成点状、悬停写明实际分布不知道；读到的和
 *   平均出来的混在同一桶里（`part`）时叠点状，看着和完整读到的不一样（#1295）。
 * - 完全在范围外的不画，跨过边缘的裁到范围里。
 */

/** 两条轨道：最外层（第 0 层）的动作，和它们里面的子动作（第 1 层起，更深的也画在这一条）。 */
export type TrackId = "top" | "child";

/** 每桶的像素宽度：一个桶里的两个动作画出来会挨在一起、分不开。 */
const BUCKET_PX = 2;
/** 至少这么长（像素）的动作一条条画出来，不进密度带。 */
const LONG_PX = 16;
/** 小旗的宽度（像素）：挤在一起的常见名称的标记，隔开这么远才再画一面。 */
const FLAG_PX = 12;
/** 每条轨道一条条画出来的动作最多这么多；多出来的按短动作处理，进密度带。 */
const MAX_BARS = 200;
/** 密度带三档的起点：每桶至少几个（含没读到、按平均分进来的）。 */
const LEVEL_FROM = [2, 8, 32] as const;

/**
 * 少见的名称：个数不到最常见那种名称的 1%（{@link RARE_SHARE}），并且不超过 {@link RARE_MAX} 个。原型里「重连撮合网关」
 * （1 个，「下单」有 128 万个）是少见的，「下单」不是。名称都不多时没有少见的：能分开时本来就一个个画出来。
 * 依据是摘要里每种名称的个数（`names`），动作和标记一起算。
 */
const RARE_SHARE = 0.01;
export const RARE_MAX = 50;

export function rareNames(names: readonly ActionNameCount[]): ReadonlySet<string> {
	const most = Math.max(0, ...names.map((n) => n.total));
	return new Set(
		names.filter((n) => n.total <= RARE_MAX && n.total <= most * RARE_SHARE).map((n) => n.name),
	);
}

/** 一次尝试画在轨道上的数据（use-action-tracks.ts 读）。时间都是控制面时间。 */
export interface TrackSource {
	taskId: string;
	summary: ActionSummaryView;
	/** 读到的明细：最新一页，以及最新一页不是全部时失败的和少见名称的那几页；可以有重复。 */
	details: readonly ActionDetailView[];
	/** 最新一页里最早一条的开始（毫秒）；最新一页就是全部明细时为 null。 */
	loadedFrom: number | null;
	/**
	 * 放大到一段时间时，按这个窗口读到的几段（毫秒）。每段的明细都读到了，段以外没读到的只算个数（#379）。
	 * 通常是连着的一段：从最早读到的那条（读完了整个窗口时是窗口的起点）到窗口的终点；补读接不上更早的几页时
	 * 是两段——新的那段，和更早的几页自己那段，中间真正空着的那一截按没读到画。没有按窗口读过时为 null。
	 */
	windowRead: readonly { from: number; until: number }[] | null;
	/** 读到的页里控制面兜底的只计数的段。 */
	controlPlanePeriods: readonly CountOnlyPeriod[];
	/** 尝试开始执行的时刻（毫秒）。 */
	startedAt: number;
	/** 尝试结束的时刻（毫秒）；还在执行时为 null。 */
	endedAt: number | null;
}

/** 轨道上的一个动作或标记：明细和摘要里的正在做、最近结束、最近失败合在一起，同一尝试的同一 ID 只有一个。 */
export interface TrackItem {
	/** `任务 ID:动作 ID`。 */
	key: string;
	kind: "action" | "mark";
	name: string;
	start: number;
	/** 结束；还在做时为 null（画到现在）。标记等于开始。 */
	end: number | null;
	/** 结果；还在做时和标记为 null。 */
	result: ActionResult | null;
	/** 名称是少见的（{@link rareNames}）。 */
	rare: boolean;
}

/** 位置都是看的范围里的比例（0–1）。 */
interface TrackBar {
	from: number;
	to: number;
	item: TrackItem;
	state: "running" | "failed" | "ended";
}

/**
 * 单独的短动作画成短线（`marker` 为 false，宽度是它的实际长度）；密度带上要突出的失败、少见的动作画成比带高的竖线（`marker` 为 true）。
 */
export interface TrackTick {
	from: number;
	to: number;
	item: TrackItem;
	tone: "plain" | "running" | "failed" | "rare";
	marker: boolean;
}

interface TrackFlag {
	at: number;
	item: TrackItem;
}

export interface BandRun {
	from: number;
	to: number;
	level: 1 | 2 | 3;
	/**
	 * 这一段的个数里有多少是没读到的那些按平均摊进来的（{@link TrackSource.windowRead} 以外没读到的）：`none` 全是读到的，
	 * `all` 一段里没有一条读到的、整段是平均出来的，`part` 读到的和平均出来的混在同一段里（看着和完整读到的一样，要说清楚，#1295）。
	 */
	imputed: "none" | "all" | "part";
}

interface CountOnlySpan {
	from: number;
	to: number;
}

export interface TrackLayout {
	bars: TrackBar[];
	ticks: TrackTick[];
	flags: TrackFlag[];
	band: BandRun[];
	countOnly: CountOnlySpan[];
}

/** 可访问名称用的概括：和看的范围无关。 */
export interface TrackOverview {
	/** 动作（不含标记）的个数（摘要里的计数）。 */
	actions: number;
	/** 正在做的最外层动作的名称，按开始的先后。 */
	running: string[];
	/** 只计数的名称和从什么时候起（毫秒），按起点的先后。 */
	countOnly: { name: string; from: number }[];
	/** 失败的动作的个数（摘要里的计数）。 */
	failed: number;
	/** 子动作里少见名称的动作（不含标记）的名称，按最早一个的开始。 */
	rare: string[];
	/** 标记的个数。 */
	marks: number;
	/**
	 * 有的时段只读到了个数、没有读到明细（{@link TrackSource.windowRead} 以外没读到的那些），画出来是平均分布：
	 * 实际分布不知道。读屏名称里要说出来。
	 */
	unread: boolean;
}

interface Spread {
	start: number;
	end: number;
	count: number;
}

/**
 * 按窗口读到的一页，这里只用到三项（放窗口读的 {@link TrackSource.windowRead} 时用）。
 */
export interface ReadWindowPage {
	/** 读更早的一页的游标；为 null 表示这一页已经读到了窗口里最早的一条。 */
	before: string | null;
	/** 这一页的明细，从新到旧。 */
	actions: ReadonlyArray<{ id: number; started_at: string }>;
}

/**
 * 放大到一段时间时，每次尝试按窗口最多读几页（{@link MAX_ACTION_PAGE} 条一页）。4 页 = 2000 条：放大后看的多是几十秒到
 * 几分钟的窗口，几千条以内能读完；再多就只知道个数，画成点状带并写明实际分布不知道（#379）。
 */
export const WINDOW_PAGES = 4;

/** 同一条明细出现在两页里（翻页和第一页有重叠）时，ID 差 1 以内算接得上。 */
const LINKED_IDS = 1;

/**
 * 第一页前进以后，掉出第一页、又不在更早几页里的明细有几条：第一页最旧的一条和更早几页最新的一条之间差多少条。
 * 第一页已经读到窗口里最早的一条（`before` 为 null）、或者还没有更早的几页时为 0（接得上）。
 *
 * 按页读是按键集游标接着的，同一次读里页与页一定接得上；接不上的只有一种情况：第一页又读了一次、往前走了，
 * 走的那些既不在新的第一页里，也不在之前读的更早几页里。动作的 ID 随写入递增，页按开始时间从新到旧排，所以差几条就是缺几个。
 */
export function windowHoleOf(
	head: readonly ReadWindowPage[],
	older: readonly ReadWindowPage[],
): number {
	const page = head.at(-1);
	const oldest = page?.actions.at(-1);
	const newest = older[0]?.actions[0];
	if (page?.before === null || oldest === undefined || newest === undefined) return 0;
	return Math.max(0, oldest.id - newest.id - LINKED_IDS);
}

/**
 * 第一页前进以后要补读的页数：从新的第一页游标往前读这几页就接上更早的几页（{@link windowHoleOf} 条里有几页）。
 * 接得上时为 0；缺得比 {@link WINDOW_PAGES} 还多时只补到上限，剩下的按没读到画。
 */
export function windowGapPages(
	head: readonly ReadWindowPage[],
	older: readonly ReadWindowPage[],
): number {
	const hole = windowHoleOf(head, older);
	return hole === 0 ? 0 : Math.min(WINDOW_PAGES - 1, Math.ceil(hole / MAX_ACTION_PAGE));
}

/**
 * 按窗口读到的几页合起来时真正连续读过的那一段（从新到旧）：第一页、第一页前进后补读的几页、更早的几页。
 * 补读的页是从新的第一页游标接着读的，一定接在第一页后面；它和更早的几页之间也接得上时才连起来。接不上时更早的几页
 * 仍然要画（明细是真的），但不能说那一段读过——中间缺的那些按没读到画（#379）。
 */
export function windowChainOf(
	head: readonly ReadWindowPage[],
	gap: readonly ReadWindowPage[],
	older: readonly ReadWindowPage[],
): readonly ReadWindowPage[] {
	const chain = [...head, ...gap];
	const tail = chain.at(-1);
	if (tail === undefined || tail.before === null) return chain;
	const oldest = tail.actions.at(-1);
	const newest = older[0]?.actions[0];
	if (oldest === undefined || newest === undefined) return chain;
	return oldest.id - newest.id <= LINKED_IDS ? [...chain, ...older] : chain;
}

/**
 * 按窗口读到的几段：走过的那几页从最早读到的那条（读到窗口起点时是窗口的起点）到窗口的终点算一段；更早的几页
 * 没和补读接上时，它们自己（读到它们最新那条为止）也算一段。重叠或相接的段合并。一页都没读到（或运行已过保留期）
 * 时为 null，这时没读到的只知道个数。
 *
 * 最后一页的 `before` 是 null 才说明这一段读到了窗口起点；否则只知道「读到这一页最早的那条为止」。跨进窗口的动作
 * 起点在窗口之前，所以起点不早于窗口起点。
 */
export function windowReadOf(
	pages: readonly ReadWindowPage[],
	more: readonly ReadWindowPage[],
	view: TimeRange,
): TrackSource["windowRead"] {
	const segments: { from: number; until: number }[] = [];
	const last = pages.at(-1);
	if (last !== undefined) {
		const oldest = last.actions.at(-1);
		if (last.before === null) {
			segments.push({ from: view.start, until: view.end });
		} else if (oldest !== undefined) {
			segments.push({ from: Math.max(view.start, Date.parse(oldest.started_at)), until: view.end });
		}
	}
	// 更早的几页（`more`）是另一次读：它自己那一段从读到的最早一条（读到窗口起点时是窗口起点）到最新一条。
	const newest = more[0]?.actions[0];
	const bottomPage = more.at(-1);
	const bottom = bottomPage?.actions.at(-1);
	if (newest !== undefined && bottom !== undefined) {
		segments.push({
			from:
				bottomPage?.before === null
					? view.start
					: Math.max(view.start, Date.parse(bottom.started_at)),
			until: Date.parse(newest.started_at),
		});
	}
	return mergeSegments(segments);
}

/** 合并重叠或相接的段，按起点排；一段都没有时是 null。 */
function mergeSegments(
	segments: readonly { from: number; until: number }[],
): { from: number; until: number }[] | null {
	const sorted = segments.filter((s) => s.until > s.from).sort((a, b) => a.from - b.from);
	const merged: { from: number; until: number }[] = [];
	for (const seg of sorted) {
		const tail = merged.at(-1);
		if (tail !== undefined && seg.from <= tail.until) tail.until = Math.max(tail.until, seg.until);
		else merged.push({ ...seg });
	}
	return merged.length === 0 ? null : merged;
}

/** 一页明细里用的那部分：只计数的段（{@link TrackSource.controlPlanePeriods} 从这里来）。 */
export interface CountOnlyPage {
	count_only: readonly CountOnlyPeriod[];
}

/**
 * 控制面兜底的只计数的段（`reason: "control_plane"`）：始终读到的那些页（`loaded`：最新一页、失败的、少见名称的）和按窗口
 * 读的那些页（`window`）合在一起。SDK 上限的段由摘要算（{@link sdkCountOnlyPeriods}），不在这里。
 *
 * 按窗口读的页也要收进来：控制面从某一批起就一直丢弃明细时，段从那一刻起延续到任务结束，窗口里读到的每一页都会返回这一段
 * （与窗口相交，控制面那侧的取舍见 `countOnlyPeriods`），只收 `loaded` 的话放大到这段之后时间线上是空白（#379）。
 * 同一段出现在好几页里是常态，按 (name, from) 去重交给 {@link prepareTracks} 合并时做。
 */
export function controlPlanePeriodsOf(
	loaded: readonly CountOnlyPage[],
	window: readonly CountOnlyPage[],
): CountOnlyPeriod[] {
	return [...loaded, ...window].flatMap((page) =>
		page.count_only.filter((c) => c.reason === "control_plane"),
	);
}

/**
 * [start, end) 里没有读到的区间：去掉按窗口读过的各段（`read` 为空时就是整段）。段可以有好几段，重叠的合并后一起减；
 * 只减到真正空着的那几截，读到的那几段（包括接不上第一页的更早几页）都不算没读到（#379）。
 */
function unreadGaps(
	start: number,
	end: number,
	read: TrackSource["windowRead"],
): { start: number; end: number }[] {
	if (end <= start) return [];
	const gaps: { start: number; end: number }[] = [];
	let cursor = start;
	const segments = [...(read ?? [])].sort((a, b) => a.from - b.from);
	for (const seg of segments) {
		const from = Math.max(seg.from, start);
		const until = Math.min(seg.until, end);
		if (until <= cursor) continue;
		if (from > cursor) gaps.push({ start: cursor, end: from });
		cursor = until;
	}
	if (cursor < end) gaps.push({ start: cursor, end });
	return gaps;
}

interface PreparedTrack {
	/** 按开始的先后。 */
	items: TrackItem[];
	/** `items` 到第 i 个为止最晚的结束（还在做的是无穷大）：找和范围有交集的第一个用。 */
	maxEnd: Float64Array;
	countOnly: { start: number; end: number | null }[];
	spread: Spread[];
}

export interface PreparedTracks {
	tracks: Record<TrackId, PreparedTrack>;
	overview: TrackOverview;
}

const trackOf = (depth: number): TrackId => (depth === 0 ? "top" : "child");

/**
 * 要画的轨道：「动作」总在；「子动作」只在节点有嵌套的动作时画（读到了第 1 层起的动作，或者有落在那一层的只计数、
 * 没读到的个数），只有一层动作的节点不留一条空轨道（#809）。
 */
export function shownTracks(prepared: PreparedTracks): readonly TrackId[] {
	const child = prepared.tracks.child;
	return child.items.length > 0 || child.countOnly.length > 0 || child.spread.length > 0
		? ["top", "child"]
		: ["top"];
}

/** 节点下面要画几行轨道（{@link shownTracks}）；节点没有动作（没有轨道）时是 0。 */
export const trackRows = (prepared: PreparedTracks | undefined): number =>
	prepared ? shownTracks(prepared).length : 0;

/**
 * 画出来的密度带里有没有只有一部分是平均出来的段（{@link BandRun.imputed} 为 `part`）：那一段看着和完整读到的一样，
 * 可访问名称要多说一句（#1295）。整段平均出来的那种不用问——{@link TrackOverview.unread} 已经说了。
 */
export function partlyImputed(layouts: readonly TrackLayout[]): boolean {
	return layouts.some((l) => l.band.some((r) => r.imputed === "part"));
}

type Summarized = RunningActionView | EndedActionView;

/** 一次尝试的动作：明细在前（来自分页），再用摘要补上；已结束的比还在做的新。 */
function sourceItems(source: TrackSource) {
	const rare = rareNames(source.summary.names);
	const items = new Map<number, { item: TrackItem; depth: number }>();
	/** 每种名称读到了几条明细（只算分页读到的：摘要里最近的那些可能是只计数的）。 */
	const paged = new Map<string, Set<number>>();
	const taskEnd = source.endedAt;
	const put = (id: number, depth: number, item: TrackItem) => {
		const before = items.get(id);
		if (before && (before.item.end !== null || item.end === null)) return;
		items.set(id, { item, depth });
	};
	const make = (
		id: number,
		kind: TrackItem["kind"],
		name: string,
		start: number,
		end: number | null,
		result: ActionResult | null,
	): TrackItem => ({
		key: `${source.taskId}:${id}`,
		kind,
		name,
		start,
		end: kind === "mark" ? start : end,
		result,
		rare: rare.has(name),
	});
	for (const d of source.details) {
		const start = Date.parse(d.started_at);
		const item =
			d.kind === "mark"
				? make(d.id, "mark", d.name, start, start, null)
				: make(
						d.id,
						"action",
						d.name,
						start,
						d.ended_at === null ? null : Date.parse(d.ended_at),
						d.result,
					);
		put(d.id, d.depth, item);
		const ids = paged.get(d.name) ?? new Set<number>();
		paged.set(d.name, ids);
		ids.add(d.id);
	}
	const summarized = (a: Summarized) => {
		const ended = "ended_at" in a;
		put(
			a.id,
			a.depth,
			make(
				a.id,
				"action",
				a.name,
				Date.parse(a.started_at),
				ended ? Date.parse(a.ended_at) : null,
				ended ? a.result : null,
			),
		);
	};
	const { summary } = source;
	for (const a of summary.recent_failed) summarized(a);
	for (const a of summary.recent) summarized(a);
	for (const a of summary.running) summarized(a);
	const merged = [...items.values()];
	if (taskEnd !== null) {
		// 任务结束时还在做的记为未结束，结束在任务结束的那一刻（控制面读取时也是这样算的）。
		for (const m of merged) {
			if (m.item.kind === "action" && m.item.end === null) {
				m.item = { ...m.item, end: Math.max(m.item.start, taskEnd), result: "unfinished" };
			}
		}
	}
	return { items: merged, paged };
}

/** 一个节点每次尝试的动作合在一起，按轨道分好、排好。 */
export function prepareTracks(sources: readonly TrackSource[]): PreparedTracks {
	const lists: Record<TrackId, TrackItem[]> = { top: [], child: [] };
	const countOnly: Record<TrackId, PreparedTrack["countOnly"]> = { top: [], child: [] };
	const spread: Record<TrackId, Spread[]> = { top: [], child: [] };
	const overview: TrackOverview = {
		actions: 0,
		running: [],
		countOnly: [],
		failed: 0,
		rare: [],
		marks: 0,
		unread: false,
	};
	const rareChildren: TrackItem[] = [];
	const runningTop: TrackItem[] = [];

	for (const source of sources) {
		const { items, paged } = sourceItems(source);
		/** 名称所在的轨道：读到的这个名称的动作多数在哪一层；一个都没读到时算子动作。 */
		const depthVotes = new Map<string, number>();
		for (const { item, depth } of items) {
			lists[trackOf(depth)].push(item);
			depthVotes.set(item.name, (depthVotes.get(item.name) ?? 0) + (depth === 0 ? 1 : -1));
			if (depth === 0 && item.end === null) runningTop.push(item);
			if (depth > 0 && item.rare && item.kind === "action") rareChildren.push(item);
		}
		const nameTrack = (name: string): TrackId =>
			(depthVotes.get(name) ?? 0) > 0 ? "top" : "child";

		const { summary } = source;
		overview.failed += failedTotal(summary);
		overview.marks += summary.marks;
		overview.actions += actionCount(summary);
		const periods = [
			...sdkCountOnlyPeriods(
				summary,
				{},
				source.endedAt === null ? null : new Date(source.endedAt).toISOString(),
			),
			...source.controlPlanePeriods,
		];
		// 按窗口读时，跨进窗口的段在好几页里都会返回一次，按 (name, from) 去重：同一条带只画一遍、只算一段（#379）。
		const seenPeriods = new Set<string>();
		for (const p of periods) {
			const key = `${p.name}\n${p.from}`;
			if (seenPeriods.has(key)) continue;
			seenPeriods.add(key);
			const start = Date.parse(p.from);
			countOnly[nameTrack(p.name)].push({ start, end: p.to === null ? null : Date.parse(p.to) });
			overview.countOnly.push({ name: p.name, from: start });
		}
		if (source.loadedFrom !== null) {
			for (const n of summary.names) {
				const missing = n.reported - (paged.get(n.name)?.size ?? 0);
				if (missing <= 0) continue;
				// 没读到的是最新一页之前的；这个名称只计数以后只有失败的有明细，都已经读到了。
				const capped = n.capped_at === null ? Number.POSITIVE_INFINITY : Date.parse(n.capped_at);
				const end = Math.min(source.loadedFrom, capped);
				// 放大后按窗口读过的时段也读到了，不算没读到（#379）。
				const gaps = unreadGaps(source.startedAt, end, source.windowRead);
				const total = gaps.reduce((ms, g) => ms + (g.end - g.start), 0);
				if (total <= 0) continue;
				overview.unread = true;
				for (const g of gaps) {
					spread[nameTrack(n.name)].push({
						start: g.start,
						end: g.end,
						// 没读到的个数按没读到的时长分：每段每毫秒多少和全程平均一样。
						count: (missing * (g.end - g.start)) / total,
					});
				}
			}
		}
	}
	const byStart = (a: TrackItem, b: TrackItem) => a.start - b.start;
	overview.running = runningTop.sort(byStart).map((a) => a.name);
	overview.rare = [...new Set(rareChildren.sort(byStart).map((a) => a.name))];
	overview.countOnly.sort((a, b) => a.from - b.from);
	const track = (id: TrackId): PreparedTrack => {
		const items = lists[id].sort((a, b) => a.start - b.start);
		const maxEnd = new Float64Array(items.length);
		let latest = Number.NEGATIVE_INFINITY;
		items.forEach((item, i) => {
			latest = Math.max(latest, item.end ?? Number.POSITIVE_INFINITY);
			maxEnd[i] = latest;
		});
		return { items, maxEnd, countOnly: countOnly[id], spread: spread[id] };
	};
	return { tracks: { top: track("top"), child: track("child") }, overview };
}

export interface TrackView {
	range: TimeRange;
	/** 现在：还在做的动作画到这里。 */
	now: number;
	/** 轨道的像素宽度。 */
	width: number;
}

/** 按看的范围和像素宽度排好两条轨道。 */
export function layoutTracks(
	prepared: PreparedTracks,
	view: TrackView,
): Record<TrackId, TrackLayout> {
	return {
		top: layoutTrack(prepared.tracks.top, view, false),
		child: layoutTrack(prepared.tracks.child, view, true),
	};
}

/** 第一个满足 `pass` 的下标（`pass` 对下标单调：前面不满足、后面满足）；都不满足时是 n。 */
function firstIndex(n: number, pass: (i: number) => boolean): number {
	let lo = 0;
	let hi = n;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (pass(mid)) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

const levelOf = (count: number): BandRun["level"] =>
	count >= LEVEL_FROM[2] ? 3 : count >= LEVEL_FROM[1] ? 2 : 1;

/**
 * `highlightRare`：少见名称的动作画白色竖线（子动作这条）。最外层的动作多半只有几个、每个持续很久，
 * 不再单独突出；少见名称的标记在两条轨道上都画小旗。
 */
function layoutTrack(
	track: PreparedTrack,
	{ range, now, width }: TrackView,
	highlightRare: boolean,
): TrackLayout {
	const out: TrackLayout = { bars: [], ticks: [], flags: [], band: [], countOnly: [] };
	const span = range.end - range.start;
	if (width <= 0 || span <= 0) return out;
	const buckets = Math.max(1, Math.ceil(width / BUCKET_PX));
	const frac = (t: number) => (t - range.start) / span;
	const clamp = (f: number) => Math.min(1, Math.max(0, f));
	const bucketOf = (f: number) => Math.min(buckets - 1, Math.max(0, Math.floor(f * buckets)));

	const { items, maxEnd } = track;
	const lo = firstIndex(items.length, (i) => (maxEnd[i] as number) >= range.start);
	const hi = firstIndex(items.length, (i) => (items[i] as TrackItem).start > range.end);
	/** 每桶里短动作的个数（一个动作占它覆盖的每一桶）。 */
	const crowd = new Uint32Array(buckets);
	/** 每桶里没读到、按平均分进来的个数。 */
	const unread = new Float64Array(buckets);
	/** 短动作：在 `items` 里的下标和它覆盖的第一桶、最后一桶（10 万条时不为每条建对象）。 */
	const shortIndex = new Int32Array(Math.max(0, hi - lo));
	const shortFirst = new Int32Array(shortIndex.length);
	const shortLast = new Int32Array(shortIndex.length);
	let shorts = 0;
	for (let i = lo; i < hi; i++) {
		const item = items[i] as TrackItem;
		const end = item.end ?? now;
		if (end < range.start) continue;
		const from = clamp(frac(item.start));
		const to = clamp(frac(end));
		if (item.kind === "action" && (to - from) * width >= LONG_PX && out.bars.length < MAX_BARS) {
			const state = item.end === null ? "running" : item.result === "failed" ? "failed" : "ended";
			out.bars.push({ from, to, item, state });
			// 够长、一条条画出来的少见动作也在开头标一条白色竖线，和密度带上的一样认得出来。
			if (highlightRare && item.rare && state !== "failed") {
				out.ticks.push({ from, to: from, item, tone: "rare", marker: true });
			}
			continue;
		}
		const first = bucketOf(from);
		const last = Math.max(first, bucketOf(to - 1e-9));
		for (let b = first; b <= last; b++) crowd[b] = (crowd[b] as number) + 1;
		shortIndex[shorts] = i;
		shortFirst[shorts] = first;
		shortLast[shorts] = last;
		shorts++;
	}
	const bucketMs = span / buckets;
	for (const s of track.spread) {
		const start = Math.max(s.start, range.start);
		const end = Math.min(s.end, range.end);
		if (end <= start) continue;
		const perMs = s.count / (s.end - s.start);
		for (let b = bucketOf(frac(start)); b <= bucketOf(frac(end) - 1e-9); b++) {
			const b0 = range.start + b * bucketMs;
			const overlap = Math.min(end, b0 + bucketMs) - Math.max(start, b0);
			if (overlap > 0) unread[b] = (unread[b] as number) + perMs * overlap;
		}
	}
	const dense = (b: number) => (crowd[b] as number) >= 2 || (unread[b] as number) > 0;

	const failedMarked = new Set<number>();
	const rareMarked = new Set<number>();
	const flagged = new Set<number>();
	/** 上一面小旗的位置（像素）：挤在一起的常见标记隔开 {@link FLAG_PX} 才再画一面。 */
	let lastFlag = Number.NEGATIVE_INFINITY;
	const flag = (at: number, item: TrackItem) => {
		out.flags.push({ at, item });
		lastFlag = at * width;
	};
	for (let k = 0; k < shorts; k++) {
		const item = items[shortIndex[k] as number] as TrackItem;
		const first = shortFirst[k] as number;
		const last = shortLast[k] as number;
		const from = clamp(frac(item.start));
		const to = clamp(frac(item.end ?? now));
		let crowded = false;
		for (let b = first; b <= last && !crowded; b++) crowded = dense(b);
		if (!crowded) {
			if (item.kind === "mark") flag(from, item);
			else out.ticks.push({ from, to, item, tone: toneOf(item, highlightRare), marker: false });
			continue;
		}
		if (item.kind === "mark") {
			if ((item.rare && !flagged.has(first)) || from * width - lastFlag >= FLAG_PX) {
				flagged.add(first);
				flag(from, item);
			}
		} else if (item.result === "failed") {
			if (!failedMarked.has(first)) {
				failedMarked.add(first);
				out.ticks.push({ from, to: from, item, tone: "failed", marker: true });
			}
		} else if (highlightRare && item.rare && !rareMarked.has(first)) {
			rareMarked.add(first);
			out.ticks.push({ from, to: from, item, tone: "rare", marker: true });
		}
	}

	let run: BandRun | null = null;
	for (let b = 0; b < buckets; b++) {
		if (!dense(b)) {
			run = null;
			continue;
		}
		const level = levelOf((crowd[b] as number) + (unread[b] as number));
		// 桶里有没有读到的、有没有平均摊进来的：只看「一条读到的都没有」会把混着的桶当成完整读到的（#1295）。
		const imputed =
			(crowd[b] as number) === 0 ? "all" : (unread[b] as number) > 0 ? "part" : "none";
		const from = b / buckets;
		const to = (b + 1) / buckets;
		if (run && run.level === level && run.imputed === imputed && run.to === from) run.to = to;
		else {
			run = { from, to, level, imputed };
			out.band.push(run);
		}
	}

	const spans = track.countOnly
		.filter((p) => (p.end ?? now) >= range.start && p.start <= range.end)
		.map((p) => ({ from: clamp(frac(p.start)), to: clamp(frac(p.end ?? now)) }))
		.sort((a, b) => a.from - b.from);
	for (const p of spans) {
		const prev = out.countOnly.at(-1);
		if (prev && p.from <= prev.to) prev.to = Math.max(prev.to, p.to);
		else out.countOnly.push({ from: p.from, to: p.to });
	}
	return out;
}

const toneOf = (item: TrackItem, highlightRare: boolean): TrackTick["tone"] =>
	item.result === "failed"
		? "failed"
		: item.end === null
			? "running"
			: highlightRare && item.rare
				? "rare"
				: "plain";
