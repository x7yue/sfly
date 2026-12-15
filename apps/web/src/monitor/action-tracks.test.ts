import type {
	ActionDetailView,
	ActionNameCount,
	ActionRecordDetail,
	ActionSummaryView,
	CountOnlyPeriod,
	EndedActionView,
	RunningActionView,
} from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	controlPlanePeriodsOf,
	layoutTracks,
	partlyImputed,
	prepareTracks,
	type ReadWindowPage,
	rareNames,
	type TrackLayout,
	type TrackSource,
	WINDOW_PAGES,
	windowChainOf,
	windowGapPages,
	windowHoleOf,
	windowReadOf,
} from "./action-tracks";

const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);
const at = (ms: number) => new Date(T0 + ms).toISOString();

function action(
	id: number,
	start: number,
	{
		name = "下单",
		depth = 1,
		took = 1,
		result = "success",
	}: {
		name?: string;
		depth?: number;
		took?: number | null;
		result?: ActionRecordDetail["result"];
	} = {},
): ActionRecordDetail {
	const ended = took === null ? null : at(start + took);
	return {
		kind: "action",
		id,
		parent: depth === 0 ? null : 1,
		depth,
		name,
		fields: {},
		started_at: at(start),
		agent_started_at: at(start),
		result: took === null ? null : result,
		ended_at: ended,
		agent_ended_at: ended,
		duration_ms: took,
		reason: result === "failed" ? "拒单" : null,
	};
}

const mark = (id: number, start: number, name = "收到第一笔成交"): ActionDetailView => ({
	kind: "mark",
	id,
	parent: 1,
	depth: 1,
	name,
	fields: {},
	started_at: at(start),
	agent_started_at: at(start),
});

const running = (id: number, start: number, name: string, depth: number): RunningActionView => ({
	id,
	parent: depth === 0 ? null : 1,
	depth,
	name,
	fields: {},
	started_at: at(start),
	agent_started_at: at(start),
});

const ended = (
	id: number,
	start: number,
	took: number,
	result: EndedActionView["result"] = "success",
): EndedActionView => ({
	...running(id, start, "下单", 1),
	ended_at: at(start + took),
	agent_ended_at: at(start + took),
	duration_ms: took,
	result,
	reason: result === "failed" ? "超时" : null,
});

const count = (
	name: string,
	total: number,
	{
		failed = 0,
		reported = total,
		cappedAt,
	}: { failed?: number; reported?: number; cappedAt?: number } = {},
): ActionNameCount => ({
	name,
	total,
	failed,
	reported,
	capped_at: cappedAt === undefined ? null : at(cappedAt),
	agent_capped_at: cappedAt === undefined ? null : at(cappedAt),
});

function summary(parts: Partial<ActionSummaryView> = {}): ActionSummaryView {
	return {
		total: 0,
		marks: 0,
		reported: 0,
		capped: false,
		control_plane_capped: false,
		capped_at: null,
		agent_capped_at: null,
		failed_total: (parts.names ?? []).reduce((n, c) => n + c.failed, 0),
		names: [],
		names_complete: true,
		unlisted: null,
		running: [],
		running_complete: true,
		lists_trimmed: false,
		recent: [],
		recent_failed: [],
		...parts,
	};
}

function source(parts: Partial<TrackSource> = {}): TrackSource {
	return {
		taskId: "t1",
		summary: summary(),
		details: [],
		loadedFrom: null,
		windowRead: null,
		controlPlanePeriods: [],
		startedAt: T0,
		endedAt: null,
		...parts,
	};
}

/** 按窗口读的一页：读更早一页的游标，和这一页的明细起点（相对 T0，从新到旧）。 */
const readPage = (before: string | null, ...starts: number[]): ReadWindowPage => ({
	before,
	actions: starts.map((start, i) => ({ id: starts.length - i, started_at: at(start) })),
});

/** 带动作 ID 的按窗口读的一页：`[id, 起点]`，从新到旧（明细 ID 随写入递增）。 */
const idPage = (before: string | null, ...rows: [number, number][]): ReadWindowPage => ({
	before,
	actions: rows.map(([id, start]) => ({ id, started_at: at(start) })),
});

/** 控制面兜底的一段：从 `from` 起一直丢明细到任务结束（还在执行时为 null）。 */
const controlPlane = (
	from: number,
	{ name = "下单", ...over }: Partial<CountOnlyPeriod> = {},
): CountOnlyPeriod => ({
	name,
	reason: "control_plane",
	from: at(from),
	agent_from: at(from),
	to: null,
	count: 40,
	...over,
});

/** 分页返回的只计数的段（`count_only` 那一栏）。 */
const countOnlyPage = (...periods: CountOnlyPeriod[]) => ({ count_only: periods });

/** 1000px 宽的轨道，看 [from, to]（相对 T0 的毫秒）。 */
const view = (from: number, to: number, now = to, width = 1000) => ({
	range: { start: T0 + from, end: T0 + to },
	now: T0 + now,
	width,
});

/** 「保持 4 小时」（最外层，进行中）里每 3ms 一个「下单」：400 个，从第 10ms 起。 */
const ORDERS = Array.from({ length: 400 }, (_, i) => action(i + 3, 10 + i * 3));
const HOLD = running(1, 0, "保持 4 小时", 0);

const layoutOf = (s: TrackSource[], v: ReturnType<typeof view>) =>
	layoutTracks(prepareTracks(s), v);
const dense = (l: TrackLayout) => l.band.reduce((n, r) => n + (r.to - r.from), 0);

describe("rareNames：少见的名称", () => {
	it("个数不到最常见那种的 1%、并且不超过 50 个才算少见", () => {
		const names = [
			count("下单", 1_284_814),
			count("重连撮合网关", 1),
			count("撤单", 9_000),
			count("预热", 1),
			count("对账", 60),
		];
		// 撤单不到 1%，但有 9000 个：不是少见的；对账 60 个，超过 50 个。
		expect([...rareNames(names)]).toEqual(["重连撮合网关", "预热"]);
	});

	it("最常见的那种自己不算少见；名称都不多时没有少见的", () => {
		expect(rareNames([count("下单", 1)]).size).toBe(0);
		expect(rareNames([count("下单", 30), count("重连撮合网关", 1)]).size).toBe(0);
	});
});

describe("全程看时：太密的画成密度带", () => {
	const s = source({
		summary: summary({
			total: 402,
			marks: 1,
			reported: 402,
			names: [count("保持 4 小时", 1), count("收到第一笔成交", 1), count("下单", 400)],
			running: [HOLD],
		}),
		details: [...ORDERS, mark(2, 5)],
	});

	it("子动作分不开的地方是一段密度带，不一个个画；最外层够宽的动作画成一条，进行中的画到现在", () => {
		// 20 秒画在 1000px 上：400 个「下单」挤在 1.2 秒（60px）里。
		const tracks = layoutOf([s], view(0, 20_000, 5_000));
		expect(tracks.child.ticks).toEqual([]);
		expect(tracks.child.band.length).toBeGreaterThan(0);
		expect(tracks.child.band[0]?.from).toBeCloseTo(0, 2);
		expect(dense(tracks.child)).toBeCloseTo(1.2 / 20, 2);
		expect(tracks.top.bars).toMatchObject([{ state: "running", from: 0, to: 0.25 }]);
	});

	it("密度带按每 2 个像素里有几个分三档", () => {
		const tracks = layoutOf([s], view(0, 20_000, 5_000));
		// 2px 是 40ms，每 3ms 一个：每格 13 个左右，是中间一档；最后一格只剩 3 个。
		expect(tracks.child.band.map((r) => r.level)).toEqual([2, 1]);
		const sparse = layoutOf([s], view(0, 4_000, 5_000));
		// 2px 是 8ms：每格两三个，是最淡的一档。
		expect(new Set(sparse.child.band.map((r) => r.level))).toEqual(new Set([1]));
	});

	it("少见名称的标记在密度带上画成小旗", () => {
		const tracks = layoutOf([s], view(0, 20_000, 5_000));
		expect(tracks.child.flags.map((f) => f.item.name)).toEqual(["收到第一笔成交"]);
	});

	it("常见名称的标记挤在一起时也画小旗，隔开 12px 才再画一面", () => {
		// 每 3ms 一个标记，400 个挤在 60px 里：画 5 面。
		const marks = Array.from({ length: 400 }, (_, i) => mark(i + 3, 10 + i * 3, "成交"));
		const dense = source({
			summary: summary({ total: 400, marks: 400, reported: 400, names: [count("成交", 400)] }),
			details: marks,
		});
		const flags = layoutOf([dense], view(0, 20_000, 5_000)).child.flags;
		expect(flags).toHaveLength(5);
		const gaps = flags.slice(1).map((f, i) => (f.at - (flags[i]?.at ?? 0)) * 1000);
		expect(Math.min(...gaps)).toBeGreaterThan(11.99);
	});
});

describe("放大以后：能分开的一个个画出来，窗口外的不画", () => {
	const s = source({
		summary: summary({
			total: 401,
			reported: 401,
			names: [count("保持 4 小时", 1), count("下单", 400)],
			running: [HOLD],
		}),
		details: ORDERS,
	});

	it("放大到 1 秒，每 3ms 一个的「下单」一个个画出来，没有密度带", () => {
		const tracks = layoutOf([s], view(200, 1_200, 5_000));
		expect(tracks.child.band).toEqual([]);
		// 第 200ms 到 1200ms 开始的：ID 67 到 400。
		const ids = tracks.child.ticks.map((t) => t.item.key);
		expect(ids).toHaveLength(334);
		expect(ids[0]).toBe("t1:66");
		expect(ids.at(-1)).toBe("t1:399");
		expect(tracks.child.ticks.every((t) => t.tone === "plain" && !t.marker)).toBe(true);
	});

	it("跨过窗口边缘的裁到窗口里，完全在窗口外的不画", () => {
		const long = action(500, 100, { name: "等待回报", depth: 1, took: 3_000 });
		const tracks = layoutOf(
			[source({ ...s, details: [...ORDERS, long] })],
			view(2_000, 3_000, 5_000),
		);
		expect(tracks.child.bars).toMatchObject([{ from: 0, to: 1, state: "ended" }]);
		expect(tracks.child.ticks).toEqual([]);
		// 最外层进行中的「保持 4 小时」从窗口外开始，画在窗口左端到右端。
		expect(tracks.top.bars).toMatchObject([{ from: 0, to: 1, state: "running" }]);
		const before = layoutOf([s], view(-10_000, -1_000, 5_000));
		expect(before.child).toEqual({ bars: [], ticks: [], flags: [], band: [], countOnly: [] });
	});
});

describe("只计数的一段", () => {
	it("从这个名称只计数的时刻画到任务结束（还在执行时到现在），在这个名称所在的轨道上", () => {
		const s = source({
			summary: summary({
				total: 1_200,
				reported: 400,
				capped: true,
				names: [count("下单", 1_200, { reported: 400, cappedAt: 1_500 })],
			}),
			details: ORDERS,
		});
		const live = layoutOf([s], view(0, 10_000, 5_000));
		expect(live.child.countOnly).toEqual([{ from: 0.15, to: 0.5 }]);
		expect(live.top.countOnly).toEqual([]);
		const done = layoutOf([{ ...s, endedAt: T0 + 8_000 }], view(0, 10_000, 9_000));
		expect(done.child.countOnly).toEqual([{ from: 0.15, to: 0.8 }]);
	});

	it("控制面兜底的段也画；同一名称的两段合成一段", () => {
		const cp: CountOnlyPeriod = {
			name: "下单",
			reason: "control_plane",
			from: at(1_000),
			agent_from: at(1_000),
			to: null,
			count: 40,
		};
		const s = source({
			summary: summary({
				total: 1_200,
				reported: 400,
				capped: true,
				names: [count("下单", 1_200, { reported: 400, cappedAt: 1_500 })],
			}),
			details: ORDERS,
			controlPlanePeriods: [cp],
		});
		expect(layoutOf([s], view(0, 10_000, 5_000)).child.countOnly).toEqual([{ from: 0.1, to: 0.5 }]);
	});

	it("按窗口读到的页里也有控制面的段：只收最新几页的话，放大到这段之后是空白（#379）", () => {
		const period = controlPlane(1_000);
		// 段从 1s 起一直丢明细到现在，起点不在最新一页的范围里，最新一页不返回它。
		expect(controlPlanePeriodsOf([countOnlyPage()], [])).toEqual([]);
		expect(controlPlanePeriodsOf([countOnlyPage()], [countOnlyPage(period)])).toEqual([period]);
		// SDK 上限的段由摘要算，不在这里。
		expect(controlPlanePeriodsOf([], [countOnlyPage({ ...period, reason: "name_limit" })])).toEqual(
			[],
		);
	});

	it("段在窗口之前开始、延续进窗口时画成被窗口裁开的带（不是空白），几页都返回同一段也只画一遍、只念一遍", () => {
		const period = controlPlane(1_000);
		// 窗口是 [3s, 6s)：段从 1s 开始，按窗口读的每一页都会返回它一次。
		const s = source({
			summary: summary({ total: 40, names: [count("下单", 40)] }),
			controlPlanePeriods: controlPlanePeriodsOf(
				[countOnlyPage()],
				[countOnlyPage(period), countOnlyPage(period)],
			),
		});
		const prepared = prepareTracks([s]);
		// 读屏念的段（ActionTracks 的总结）：同一段返回了几次也只念一遍。
		expect(prepared.overview.countOnly).toEqual([{ name: "下单", from: T0 + 1_000 }]);
		// 画出来的带：从窗口左边起，到窗口右边（还在执行，算到现在）。
		expect(layoutTracks(prepared, view(3_000, 6_000)).child.countOnly).toEqual([
			{ from: 0, to: 1 },
		]);
	});

	it("只计数以后失败、少见的动作仍有明细，画成竖线", () => {
		const s = source({
			summary: summary({
				total: 1_202,
				reported: 403,
				capped: true,
				names: [
					count("下单", 1_200, { failed: 2, reported: 402, cappedAt: 1_500 }),
					count("重连撮合网关", 1),
				],
			}),
			details: [
				...ORDERS,
				action(1100, 3_000, { result: "failed" }),
				action(1150, 4_000, { result: "failed", took: 30 }),
				action(1171, 3_500, { name: "重连撮合网关", took: 300 }),
			],
		});
		const tracks = layoutOf([s], view(0, 20_000, 5_000));
		expect(tracks.child.ticks.map((t) => [t.item.key, t.tone])).toEqual([
			["t1:1100", "failed"],
			["t1:1171", "rare"],
			["t1:1150", "failed"],
		]);
	});
});

describe("失败的、少见的在密度带上突出", () => {
	it("密度带里失败的画红色竖线、少见的画白色竖线，每 2 个像素各一条", () => {
		const s = source({
			summary: summary({
				total: 404,
				reported: 404,
				names: [count("下单", 402, { failed: 2 }), count("重连撮合网关", 2)],
			}),
			details: [
				...ORDERS,
				action(900, 100.5, { result: "failed" }),
				action(901, 100.6, { result: "failed" }),
				action(902, 400, { name: "重连撮合网关" }),
				action(903, 400.2, { name: "重连撮合网关" }),
			],
		});
		const tracks = layoutOf([s], view(0, 20_000, 5_000));
		expect(tracks.child.ticks.map((t) => [t.item.key, t.tone, t.marker])).toEqual([
			["t1:900", "failed", true],
			["t1:902", "rare", true],
		]);
	});

	it("够长的少见子动作一条条画出来，开头标白色竖线；最外层少见的动作不单独突出", () => {
		const s = source({
			summary: summary({
				total: 403,
				reported: 403,
				names: [count("预热", 1), count("下单", 400), count("重连撮合网关", 1), count("连接", 1)],
			}),
			details: [
				...ORDERS,
				action(900, 0, { name: "预热", depth: 0, took: 2_000 }),
				action(901, 3_000, { name: "重连撮合网关", took: 1_000 }),
				action(902, 6_000, { name: "连接", depth: 0, took: 1 }),
			],
		});
		const tracks = layoutOf([s], view(0, 10_000));
		expect(tracks.child.bars.map((b) => b.item.key)).toEqual(["t1:901"]);
		expect(tracks.child.ticks).toMatchObject([{ from: 0.3, tone: "rare", marker: true }]);
		expect(tracks.top.bars.map((b) => b.item.key)).toEqual(["t1:900"]);
		expect(tracks.top.ticks).toMatchObject([{ tone: "plain", marker: false }]);
	});

	it("最外层失败的动作画成满高的红色，单独的短动作画成短线", () => {
		const s = source({
			summary: summary({ total: 2, reported: 2, names: [count("连接撮合网关", 2, { failed: 1 })] }),
			details: [
				action(1, 0, { name: "连接撮合网关", depth: 0, took: 4_000, result: "failed" }),
				action(2, 9_000, { name: "连接撮合网关", depth: 0, took: 2 }),
			],
		});
		const tracks = layoutOf([s], view(0, 10_000));
		expect(tracks.top.bars).toMatchObject([{ state: "failed", from: 0, to: 0.4 }]);
		expect(tracks.top.ticks).toMatchObject([{ tone: "plain", marker: false }]);
	});
});

describe("合并明细和摘要", () => {
	it("同一个 ID 只画一次，已结束的为准；任务结束时还在做的画到任务结束", () => {
		const s = source({
			summary: summary({
				total: 3,
				reported: 3,
				names: [count("保持 4 小时", 1), count("下单", 2)],
				running: [HOLD, running(7, 2_000, "下单", 1)],
				recent: [ended(6, 1_000, 3_000)],
			}),
			// 最新一页读得早：6 那时还在做。
			details: [action(6, 1_000, { took: null }), action(7, 2_000, { took: null })],
		});
		const tracks = layoutOf([s], view(0, 10_000, 5_000));
		expect(tracks.child.bars.map((b) => [b.item.key, b.state, b.to])).toEqual([
			["t1:6", "ended", 0.4],
			["t1:7", "running", 0.5],
		]);
		const done = layoutOf([{ ...s, endedAt: T0 + 6_000 }], view(0, 10_000, 9_000));
		expect(done.child.bars.map((b) => [b.item.key, b.state, b.to])).toEqual([
			["t1:6", "ended", 0.4],
			["t1:7", "ended", 0.6],
		]);
	});

	it("每次尝试分开去重：两次尝试的同一个 ID 各画各的", () => {
		const first = source({
			summary: summary({ total: 1, reported: 1, names: [count("预热", 1)] }),
			details: [action(1, 0, { name: "预热", depth: 0, took: 2_000 })],
		});
		const second = source({
			taskId: "t2",
			summary: summary({ total: 1, reported: 1, names: [count("预热", 1)] }),
			details: [action(1, 5_000, { name: "预热", depth: 0, took: 2_000 })],
			startedAt: T0 + 5_000,
		});
		const tracks = layoutOf([first, second], view(0, 10_000));
		expect(tracks.top.bars.map((b) => [b.item.key, b.from])).toEqual([
			["t1:1", 0],
			["t2:1", 0.5],
		]);
	});
});

describe("最新一页不是全部明细时", () => {
	it("没读到的明细按个数平均画在尝试开始到最早读到的那条之间，只计数以后的不算", () => {
		// 「下单」有明细的 5 万个，只读到最后 400 个（第 1000ms 到 1399ms 开始的）；第 1.5 秒起只计数。
		const s = source({
			summary: summary({
				total: 60_000,
				reported: 50_000,
				capped: true,
				names: [count("下单", 60_000, { reported: 50_000, cappedAt: 1_500 })],
			}),
			details: Array.from({ length: 400 }, (_, i) => action(i + 3, 1_000 + i)),
			loadedFrom: T0 + 1_000,
			startedAt: T0 - 9_000,
		});
		const tracks = layoutOf([s], view(-10_000, 10_000, 5_000));
		// 带从尝试开始（-9s，第 0.05 处）连到读到的那段（1.0–1.4s），之后是只计数的斜纹。
		expect(tracks.child.band[0]?.from).toBeCloseTo(0.05, 2);
		expect(tracks.child.band.at(-1)?.to).toBeCloseTo(0.57, 2);
		expect(dense(tracks.child)).toBeCloseTo(0.52, 2);
		expect(tracks.child.countOnly).toEqual([{ from: 0.575, to: 0.75 }]);
	});

	it("放大后按窗口读过的时段不再平均铺开，只有平均数据的带另有标记（#379）", () => {
		// 同上，但放大到 -8s 到 -7s 时按窗口读过了：那 1 秒的明细都读到了（一个都没有），没读到的只剩前后两段。
		const s = source({
			summary: summary({
				total: 40_000,
				reported: 30_000,
				names: [count("下单", 40_000, { reported: 30_000 })],
			}),
			details: Array.from({ length: 400 }, (_, i) => action(i + 3, 1_000 + i)),
			loadedFrom: T0 + 1_000,
			startedAt: T0 - 9_000,
			windowRead: [{ from: T0 - 8_000, until: T0 - 7_000 }],
		});
		const prepared = prepareTracks([s]);
		expect(prepared.tracks.child.spread.map((g) => [g.start - T0, g.end - T0])).toEqual([
			[-9_000, -8_000],
			[-7_000, 1_000],
		]);
		expect(prepared.overview.unread).toBe(true);
		// 读到的那 1 秒里没有带：放大看这一段是空的，不是满的。
		const read = layoutOf([s], view(-8_000, -7_000, -7_000));
		expect(read.child.band).toEqual([]);
		// 没读到的两段还是平均分布的带，标成只有平均数据。
		const gap = layoutOf([s], view(-9_000, -8_000, -8_000));
		expect(gap.child.band.length).toBeGreaterThan(0);
		expect(gap.child.band.every((r) => r.imputed === "all")).toBe(true);
	});

	it("按窗口读到两段时，两段都不算没读到，带只盖中间空着的那截（#379）", () => {
		// 放大后按窗口读到两段（第一页和接不上它的更早几页），中间 -5s 到 -3s 才是真正空着的。
		const s = source({
			summary: summary({
				total: 40_000,
				reported: 30_000,
				names: [count("下单", 40_000, { reported: 30_000 })],
			}),
			details: Array.from({ length: 400 }, (_, i) => action(i + 3, 1_000 + i)),
			loadedFrom: T0 + 1_000,
			startedAt: T0 - 9_000,
			windowRead: [
				{ from: T0 - 9_000, until: T0 - 7_000 },
				{ from: T0 - 5_000, until: T0 - 3_000 },
			],
		});
		const prepared = prepareTracks([s]);
		expect(prepared.tracks.child.spread.map((g) => [g.start - T0, g.end - T0])).toEqual([
			[-7_000, -5_000],
			[-3_000, 1_000],
		]);
		expect(prepared.overview.unread).toBe(true);
	});

	it("窗口读完整个没读到的范围以后没有平均分布的带，读屏名称也不再说实际分布不知道", () => {
		// 明细只有 1000ms 起的那一条；更早的按窗口读过（没有动作），没有没读到的时段了。
		const s = source({
			summary: summary({
				total: 40_000,
				reported: 30_000,
				names: [count("下单", 40_000, { reported: 30_000 })],
			}),
			details: [action(3, 1_000)],
			loadedFrom: T0 + 1_000,
			startedAt: T0 - 9_000,
			windowRead: [{ from: T0 - 9_000, until: T0 + 1_000 }],
		});
		const prepared = prepareTracks([s]);
		expect(prepared.tracks.child.spread).toEqual([]);
		expect(prepared.overview.unread).toBe(false);
		expect(layoutOf([s], view(-9_000, -1_000, -1_000)).child.band).toEqual([]);
	});

	it("按窗口只读到一半时，前面没读到的时段照样平均铺开（不因为读了几页就当整窗读完）", () => {
		// 尝试从 -9s 起，最新一页只覆盖 1000ms 以后。放大到整个尝试后按窗口读，读了 4 页还没读完，
		// 最后一页最早读到 3s：3s 之前那一段仍然只知道个数。
		const s = source({
			summary: summary({
				total: 40_000,
				reported: 30_000,
				names: [count("下单", 40_000, { reported: 30_000 })],
			}),
			details: [action(3, 3_000), action(4, 4_500)],
			loadedFrom: T0 + 5_000,
			startedAt: T0 - 9_000,
			windowRead: windowReadOf([readPage("a", 5_000, 4_500), readPage("b", 3_800, 3_000)], [], {
				start: T0 - 9_000,
				end: T0 + 6_000,
			}),
		});
		const prepared = prepareTracks([s]);
		expect(prepared.tracks.child.spread.map((g) => [g.start - T0, g.end - T0])).toEqual([
			[-9_000, 3_000],
		]);
		expect(prepared.overview.unread).toBe(true);
	});

	it("桶里既有读到的动作、又有按平均摊进来的个数时，标成只有一部分是平均的（#1295）", () => {
		// 失败的那一页是单独读到的，可以早于最新一页（1000ms 起）：那个桶里既有真读到的动作，也有平均摊进来的个数。
		const s = source({
			summary: summary({
				total: 40_000,
				reported: 30_000,
				names: [count("下单", 40_000, { reported: 30_000 })],
			}),
			details: [
				action(2, -5_000, { result: "failed" }),
				...Array.from({ length: 400 }, (_, i) => action(i + 3, 1_000 + i)),
			],
			loadedFrom: T0 + 1_000,
			startedAt: T0 - 9_000,
		});
		const tracks = layoutOf([s], view(-5_500, -4_500, -4_500));
		const mixed = tracks.child.band.find((r) => r.from <= 0.5 && r.to > 0.5);
		expect(mixed?.imputed).toBe("part");
		// 那一条以外没读到的桶整段都是平均出来的；读到的时段没有平均成分。
		expect(tracks.child.band[0]?.imputed).toBe("all");
		expect(tracks.child.band.at(-1)?.imputed).toBe("all");
		const read = layoutOf([s], view(1_000, 1_400, 1_400));
		expect(read.child.band.length).toBeGreaterThan(0);
		expect(read.child.band.every((r) => r.imputed === "none")).toBe(true);
		// 可访问名称只在这种混合的段画出来时多说一句。
		expect(partlyImputed([tracks.child])).toBe(true);
		expect(partlyImputed([read.child])).toBe(false);
	});
});

describe("按窗口读到的区间（windowReadOf）", () => {
	const WINDOW = { start: T0 + 1_000, end: T0 + 9_000 };
	const whole = { from: WINDOW.start, until: WINDOW.end };

	it("一页都没读到（或运行已过保留期）时是 null，不是整窗", () => {
		expect(windowReadOf([], [], WINDOW)).toBeNull();
	});

	it("最后一页没有更早的明细时是整窗，翻了多页也是", () => {
		expect(windowReadOf([readPage(null, 2_000, 5_000)], [], WINDOW)).toEqual([whole]);
		expect(
			windowReadOf([readPage("a", 6_000, 8_000), readPage(null, 2_000, 5_000)], [], WINDOW),
		).toEqual([whole]);
	});

	it("最后一页还有更早的明细时，从这一页最早的那条算起", () => {
		expect(
			windowReadOf([readPage("a", 8_000, 6_000), readPage("b", 4_000, 3_500)], [], WINDOW),
		).toEqual([{ from: T0 + 3_500, until: WINDOW.end }]);
	});

	it("最早读到的那条早于窗口起点时退回窗口起点", () => {
		// 跨进窗口的动作起点在窗口之前，但和窗口有交集，按窗口读会包含它。
		expect(windowReadOf([readPage("a", 6_000), readPage("b", 900, 500)], [], WINDOW)).toEqual([
			whole,
		]);
	});

	it("读到的是空的和一页都没读要分开：服务端看了整窗没东西，算读完", () => {
		expect(windowReadOf([readPage(null)], [], WINDOW)).toEqual([whole]);
		expect(windowReadOf([], [], WINDOW)).toBeNull();
	});

	it("更早的几页接不上时，它们自己也算一段，中间空着的那截才没读到（#379）", () => {
		// 连着的这段读到 3.5s 为止；更早的几页从窗口起点读到 1.5s：中间 1.5s 到 3.5s 才是真正空着的。
		const head = [readPage("a", 8_000, 6_000), readPage("b", 4_000, 3_500)];
		expect(windowReadOf(head, [readPage(null, 1_500, 1_200)], WINDOW)).toEqual([
			{ from: WINDOW.start, until: T0 + 1_500 },
			{ from: T0 + 3_500, until: WINDOW.end },
		]);
	});

	it("更早的几页和连着的那段相接时合并成一段", () => {
		const head = [readPage("a", 8_000), readPage("b", 4_000, 3_500)];
		// 更早的几页读到窗口起点，最新一条正好和第一页最早那条同一刻：并成整窗。
		expect(windowReadOf(head, [readPage(null, 3_500, 3_000)], WINDOW)).toEqual([whole]);
	});
});

describe("第一页重读往前走了以后（#379）", () => {
	// 600 条明细：ID 1 到 600，ID 越大越新（写入顺序），起点每 1 秒一条。窗口取整个尝试。
	const item = (id: number) => action(id, -700_000 + id * 1_000);
	const ids = (...range: [number, number][]) =>
		range.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
	const page = (before: string | null, list: number[]): ReadWindowPage => ({
		before,
		actions: list.map((id) => ({ id, started_at: at(-700_000 + id * 1_000) })),
	});
	const WINDOW = { start: T0 - 700_000, end: T0 };

	// 第一次读：第一页 ID 600..101，更早的一页 ID 100..1（读完整个窗口）。
	const more = page(null, ids([1, 100]).reverse());

	// 之后又写了 20 条（ID 601..620）：第一页重读后是 ID 620..121，ID 101..120 掉出了第一页。
	const head1 = page("c1", ids([121, 620]).reverse());

	it("补读一页以后，掉出第一页的那几条仍在轨道上，整窗仍然算读完了", () => {
		// 第一页和更早的一页之间缺了 20 条（ID 101..120），补读一页就够。
		expect(windowHoleOf([head1], [more])).toBe(20);
		expect(windowGapPages([head1], [more])).toBe(1);
		// ID 121 之后接着读一页，就是刚才掉出去的 ID 120..1。
		const gap = page(null, ids([1, 120]).reverse());
		const read = windowChainOf([head1], [gap], [more]);
		expect(windowReadOf(read, [more], WINDOW)).toEqual([{ from: WINDOW.start, until: WINDOW.end }]);
		const details = [head1, gap, more].flatMap((p) => p.actions.map((a) => item(a.id)));
		const prepared = prepareTracks([
			source({
				summary: summary({ total: 620, reported: 620, names: [count("下单", 620)] }),
				details,
				startedAt: T0 - 700_000,
				windowRead: windowReadOf(read, [more], WINDOW),
			}),
		]);
		const drawn = new Set(prepared.tracks.child.items.map((t) => Number(t.key.split(":")[1])));
		for (const id of ids([101, 120])) expect(drawn.has(id)).toBe(true);
		expect(prepared.overview.unread).toBe(false);
		expect(prepared.tracks.child.spread).toEqual([]);
	});

	it("补不上空隙时只标出真正空着的那截：那 20 条没有画，更早读到的几页不说没读到", () => {
		const read = windowChainOf([head1], [], [more]);
		// 连着的这段只读到新的第一页最早那条（ID 121）为止；更早的几页是另一次读，从窗口起点读到 ID 100。
		expect(windowReadOf(read, [more], WINDOW)).toEqual([
			{ from: WINDOW.start, until: T0 - 600_000 },
			{ from: T0 - 700_000 + 121_000, until: WINDOW.end },
		]);
		const details = [head1, more].flatMap((p) => p.actions.map((a) => item(a.id)));
		const s = source({
			summary: summary({ total: 620, reported: 620, names: [count("下单", 620)] }),
			details,
			startedAt: T0 - 700_000,
			loadedFrom: T0 - 700_000 + 121_000,
			windowRead: windowReadOf(read, [more], WINDOW),
		});
		const prepared = prepareTracks([s]);
		const drawn = new Set(prepared.tracks.child.items.map((t) => Number(t.key.split(":")[1])));
		expect(drawn.has(110)).toBe(false);
		expect(prepared.overview.unread).toBe(true);
		// 没读到的只有 ID 101..120 那一段（-600s 到 -579s）；更早读到的 ID 1..100 不算没读到。
		expect(prepared.tracks.child.spread.map((g) => [g.start - T0, g.end - T0])).toEqual([
			[-600_000, -579_000],
		]);
		// 掉出去的那 20 条正好在 -579s 到 -600s 之间：那段没有明细、整段是没读到的带。
		const before = layoutOf([s], view(-598_000, -581_000, -581_000));
		expect(before.child.band.length).toBeGreaterThan(0);
		expect(before.child.band.every((r) => r.imputed === "all")).toBe(true);
	});
});

describe("补读几页（windowHoleOf / windowGapPages / windowChainOf）", () => {
	const page = (before: string | null, ...ids: number[]): ReadWindowPage =>
		idPage(before, ...ids.map((id): [number, number] => [id, 0]));

	it("重叠一条（ID 差 1）算接得上，缺几条算几条", () => {
		expect(windowHoleOf([page("c", 600, 599)], [page("d", 599, 500)])).toBe(0);
		expect(windowHoleOf([page("c", 600, 599)], [page("d", 100, 1)])).toBe(498);
		// 第一页已经读到窗口里最早的一条时，后面没有更早的页也接得上。
		expect(windowHoleOf([page(null, 600, 599)], [page("d", 100)])).toBe(0);
	});

	it("缺的按页数补，最多补到按窗口读的页数上限", () => {
		expect(windowGapPages([page("c", 600, 599)], [page("d", 599)])).toBe(0);
		expect(windowGapPages([page("c", 600, 599)], [page("d", 100)])).toBe(1);
		expect(windowGapPages([page("c", 2_000, 1_501)], [page("d", 1)])).toBe(3);
		expect(windowGapPages([page("c", 9_000, 8_501)], [page("d", 1)])).toBe(WINDOW_PAGES - 1);
	});

	it("补读的页接得更早的几页时才连起来，否则只算第一页和补读的", () => {
		const head = page("c", 600, 101);
		const gap = page("e", 100, 1);
		expect(windowChainOf([head], [gap], [page(null, 1)])).toHaveLength(3);
		// 补读的页和更早的几页之间还缺着一截：不连起来，那一段按没读到画。
		expect(windowChainOf([head], [page("e", 100, 50)], [page(null, 1)])).toHaveLength(2);
		// 补读的页读到窗口底以后，更早的几页不再加进来（它们已经在补读的范围里了）。
		expect(windowChainOf([page("c", 600, 101)], [page(null, 100, 1)], [page(null, 1)])).toEqual([
			page("c", 600, 101),
			page(null, 100, 1),
		]);
		// 没有补读、第一页和更早的几页之间有缺口：不能连起来，那一段按没读到画。
		expect(windowChainOf([head], [], [page(null, 90)])).toEqual([head]);
	});
});

describe("10 万条明细", () => {
	/** 数读了几次：对象的属性每读一次加一。时间线不依赖耗时，只数操作次数，随条数平方增长的写法会超出上限。 */
	const counter = () => {
		const reads = { n: 0 };
		const watch = <T extends object>(o: T): T =>
			new Proxy(o, {
				get(target, key, receiver) {
					reads.n += 1;
					return Reflect.get(target, key, receiver);
				},
			});
		return { reads, watch };
	};
	const COUNT = 100_000;
	const elements = (l: TrackLayout) =>
		l.bars.length + l.ticks.length + l.flags.length + l.band.length + l.countOnly.length;
	const bigSource = (watch: <T extends object>(o: T) => T) =>
		source({
			summary: summary({
				total: COUNT + 1,
				reported: COUNT + 1,
				names: [count("保持 4 小时", 1), count("下单", COUNT, { failed: 100 })],
				running: [HOLD],
			}),
			details: Array.from({ length: COUNT }, (_, i) =>
				watch(i % 1000 === 0 ? action(i + 2, i * 5, { result: "failed" }) : action(i + 2, i * 5)),
			),
		});

	it("整理时每条明细只读常数次", () => {
		const { reads, watch } = counter();
		const s = bigSource(watch);
		prepareTracks([s]);
		expect(reads.n).toBeLessThanOrEqual(COUNT * 20);
	});

	it("画出来的元素只和像素宽度有关，放大时只读范围里的明细", () => {
		const prepared = prepareTracks([bigSource((o) => o)]);
		const { reads, watch } = counter();
		const child = prepared.tracks.child;
		const watched = {
			...prepared,
			tracks: { ...prepared.tracks, child: { ...child, items: watch(child.items) } },
		};
		const full = layoutTracks(watched, view(0, 600_000));
		// 全程：1000px 是 500 格，画出来的元素和明细的条数无关；每条明细只读常数次。
		expect(elements(full.child)).toBeLessThanOrEqual(500 * 2);
		expect(full.child.ticks.filter((t) => t.tone === "failed")).toHaveLength(100);
		expect(reads.n).toBeLessThanOrEqual(COUNT * 4);

		// 第 250 秒到 251 秒开始的 201 个一个个画出来，其余的明细不读（二分查找范围的两端）。
		reads.n = 0;
		const zoomed = layoutTracks(watched, view(250_000, 251_000));
		expect(zoomed.child.ticks).toHaveLength(201);
		expect(reads.n).toBeLessThanOrEqual(2_000);
	});
});
