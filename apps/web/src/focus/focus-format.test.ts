import {
	type FocusSource,
	focusLatestSeriesName,
	focusSeriesName,
	type MetricDeclaration,
	type RunFocusItem,
} from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { formatClock } from "#/lib/format";
import { partsText, untrustedPlain } from "#/lib/untrusted-text";
import { chartLines } from "#/monitor/charts";
import {
	anomalyText,
	readingFoot,
	readingLabel,
	readingState,
	removedAnnouncement,
	restoredAnnouncement,
} from "./focus-format";

const NOW = "2026-01-01T00:10:00.000Z";
const at = (secondsAgo: number) => new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();

function item(patch: Partial<RunFocusItem> = {}): RunFocusItem {
	return {
		position: 1,
		node_id: "load",
		chart: "母单量",
		title: "母单量",
		chart_type: "stat",
		unit: "单",
		source: {
			status: "running",
			attempt: 1,
			task_id: "t1",
			chain_instance_id: "c1",
			started_at: at(600),
			ended_at: null,
		},
		latest: { value: 1284814, metric: "orders", labels: {}, at: at(2) },
		metrics: [{ name: "orders", label_keys: [] }],
		series: [{ metric: "orders", labels: {}, points: [] }],
		bucket_seconds: 1,
		last_at: at(2),
		sample_interval_ms: null,
		stale_since: null,
		final: false,
		anomaly: null,
		...patch,
	};
}

describe("读数的文字", () => {
	it("脚注：节点 · 多久前；成功、已停止或已取消后是最终值", () => {
		expect(partsText(readingFoot(item(), NOW))).toBe("load · 2s 前");
		expect(partsText(readingFoot(item({ final: true }), NOW))).toBe("load · 最终值");
	});

	it("来源节点有显示名称时写成「显示名称（节点 ID）」，脚注和可访问名称都一样", () => {
		const named = item({ display_name: "压测" });
		expect(partsText(readingFoot(named, NOW))).toBe("压测（load） · 2s 前");
		expect(readingLabel(named, NOW)).toBe("母单量 1.3M 单，来自 压测（load）（执行中），2s 前");
	});

	it("最新值来自哪个序列：多个指标写指标名，带标签写标签值", () => {
		expect(focusLatestSeriesName(item())).toBe("");
		const cpu = item({
			metrics: [{ name: "cpu", label_keys: ["pid", "host"] }],
			latest: { value: 3, metric: "cpu", labels: { pid: "100", host: "a" }, at: at(1) },
		});
		expect(focusLatestSeriesName(cpu)).toBe("100 · a");
		const both = item({
			metrics: [
				{ name: "p50", label_keys: [] },
				{ name: "p99", label_keys: [] },
			],
			latest: { value: 3, metric: "p99", labels: {}, at: at(1) },
			series: [],
		});
		expect(focusLatestSeriesName(both)).toBe("p99");
		expect(focusLatestSeriesName(item({ latest: null }))).toBe("");
	});

	it("可访问名称：名称、值、来源节点和状态、多久前或最终值", () => {
		expect(readingLabel(item(), NOW)).toBe("母单量 1.3M 单，来自 load（执行中），2s 前");
		expect(
			readingLabel(
				item({
					final: true,
					source: { ...item().source, status: "success", ended_at: at(1) },
				}),
				NOW,
			),
		).toBe("母单量 1.3M 单，来自 load（成功），最终值");
		expect(readingLabel(item({ unavailable: "chart_missing", latest: null }), NOW)).toBe(
			"母单量，这个版本的节点没有图表 母单量，来自 load（执行中）",
		);
	});
});

describe("序列的名字和详情里同一条序列的一样", () => {
	const cpu: MetricDeclaration = { name: "cpu", unit: "%", kind: "gauge", labels: ["pid", "host"] };
	const mem: MetricDeclaration = { name: "mem", unit: "MB", kind: "gauge" };
	const detailNames = (
		names: string[],
		series: Array<{ name: string; labels: Record<string, string> }>,
	) =>
		chartLines(
			names,
			[cpu, mem],
			series.map((s) => ({ ...s, buckets: [], last_at: null })),
		).map((line) => line.name);

	it("标签值按声明的标签键的顺序排，不按键名排", () => {
		const labels = { host: "a", pid: "100" };
		const overview = item({
			metrics: [{ name: "cpu", label_keys: ["pid", "host"] }],
			latest: { value: 3, metric: "cpu", labels, at: at(1) },
		});
		expect(focusLatestSeriesName(overview)).toBe("100 · a");
		expect(focusLatestSeriesName(overview)).toBe(
			detailNames(["cpu"], [{ name: "cpu", labels }])[0],
		);
	});

	it("图表读了好几个指标时前面写指标名，序列还没有点（points 为 0）时也一样", () => {
		const labels = { pid: "100", host: "a" };
		const overview = item({
			metrics: [
				{ name: "cpu", label_keys: ["pid", "host"] },
				{ name: "mem", label_keys: [] },
			],
			series: [],
		});
		expect(focusSeriesName(overview, { metric: "cpu", labels })).toBe("cpu · 100 · a");
		expect(focusSeriesName(overview, { metric: "mem", labels: {} })).toBe("mem");
		expect([
			focusSeriesName(overview, { metric: "cpu", labels }),
			focusSeriesName(overview, { metric: "mem", labels: {} }),
		]).toEqual(
			detailNames(
				["cpu", "mem"],
				[
					{ name: "cpu", labels },
					{ name: "mem", labels: {} },
				],
			),
		);
	});
});

describe("读数的状态：脚注、可访问名称和图表的空状态都由它决定", () => {
	const source = (
		status: FocusSource["status"],
		patch: Partial<FocusSource> = {},
	): FocusSource => ({
		status,
		attempt: 0,
		task_id: null,
		chain_instance_id: "c1",
		started_at: null,
		ended_at: null,
		...patch,
	});
	const empty = (status: FocusSource["status"], patch: Partial<FocusSource> = {}, final = false) =>
		item({ latest: null, last_at: null, final, source: source(status, patch) });

	it.each([
		["还没开始（待执行）", empty("pending"), "还没有开始执行"],
		[
			"排队中：已有任务，但没有开始",
			empty("queued", { attempt: 1, task_id: "t1" }),
			"还没有开始执行",
		],
		[
			"准备中：已派发，还没开始",
			empty("dispatched", { attempt: 1, task_id: "t1" }),
			"还没有开始执行",
		],
		[
			"没开始就失败（排队超时、安装节点包失败）",
			empty("failed", { attempt: 1, task_id: "t1", ended_at: "2026-01-01T00:00:05.000Z" }),
			"没有开始执行就失败了",
		],
		["被跳过", empty("skipped"), "已跳过，没有执行"],
		["没开始就被取消", empty("cancelled"), "在开始前被取消，没有执行"],
		[
			"所在子流程被停止，节点没开始（读数里 final 为 true）",
			empty("stopped", {}, true),
			"子流程被停止，没有执行",
		],
	])("%s：写这个状态没有执行的原因，不写「最终值」", (_name, reading, text) => {
		expect(readingState(reading, NOW)).toEqual({ kind: "empty", text });
		expect(partsText(readingFoot(reading, NOW))).toBe(`load · ${text}`);
		expect(readingLabel(reading, NOW)).toMatch(new RegExp(`，${text}$`));
		expect(readingLabel(reading, NOW)).not.toContain("最终值");
	});

	it("运行已经结束、节点一直待执行（没轮到它，或子流程没有触发）：写「这次运行没有执行」「未执行」，不再说还会执行", () => {
		const reading = empty("pending");
		expect(readingState(reading, NOW, true)).toEqual({ kind: "empty", text: "这次运行没有执行" });
		expect(partsText(readingFoot(reading, NOW, true))).toBe("load · 这次运行没有执行");
		expect(readingLabel(reading, NOW, true)).toBe(
			"母单量 — 单，来自 load（未执行），这次运行没有执行",
		);
		// 没开始就被取消的节点原因本来就是结束的说法，运行结束后不变。
		expect(partsText(readingFoot(empty("cancelled"), NOW, true))).toBe(
			"load · 在开始前被取消，没有执行",
		);
	});

	it.each([
		["执行中", "running", undefined, false, "还没有数据"],
		["已成功（final 为 true）", "success", at(30), true, "这次尝试没有上报数据"],
		["已失败", "failed", at(30), false, "这次尝试没有上报数据"],
	] as const)("已经开始但还没有点，尝试%s：写「还没有数据」或「这次尝试没有上报数据」，不写「最终值」", (_name, status, endedAt, final, text) => {
		const reading = empty(
			status,
			{ attempt: 1, task_id: "t1", started_at: at(60), ended_at: endedAt ?? null },
			final,
		);
		expect(readingState(reading, NOW)).toEqual({ kind: "empty", text });
		expect(partsText(readingFoot(reading, NOW))).toBe(`load · ${text}`);
		expect(readingLabel(reading, NOW)).toMatch(new RegExp(`，${text}$`));
	});

	it("有值：来源节点还在是多久前，成功、已停止或已取消后是最终值", () => {
		expect(readingState(item(), NOW)).toEqual({ kind: "live", ageMs: 2000 });
		expect(readingState(item({ final: true }), NOW)).toEqual({ kind: "final" });
	});

	it("图表在这次运行的节点包版本里不存在：没有值可说，脚注只写来源节点", () => {
		const missing = item({
			unavailable: "chart_missing",
			latest: null,
			last_at: null,
			final: true,
			source: { ...item().source, status: "success", ended_at: at(1) },
		});
		expect(partsText(readingFoot(missing, NOW))).toBe("load");
		expect(readingLabel(missing, NOW)).toBe(
			"母单量，这个版本的节点没有图表 母单量，来自 load（成功）",
		);
	});
});

describe("异常原因的短句：写法由这里决定，有没有异常、是哪一种由控制面判断", () => {
	it("WARN / ERROR 写这次尝试的条数（多于一条时不说成最近一条的级别）和最近一条的时间，无新数据写多久，失败、重试各一句；没有异常为 null", () => {
		const warnAt = at(30);
		expect(
			anomalyText(
				item({ anomaly: { kind: "log", level: "error", at: warnAt, message: "x", count: 3 } }),
				NOW,
			),
		).toBe(`3 条 WARN / ERROR · ${formatClock(warnAt)}`);
		expect(
			anomalyText(
				item({ anomaly: { kind: "log", level: "warn", at: warnAt, message: "x", count: 1 } }),
				NOW,
			),
		).toBe(`1 条 WARN · ${formatClock(warnAt)}`);
		expect(anomalyText(item({ anomaly: { kind: "stale", at: at(130), message: "" } }), NOW)).toBe(
			"已 2m 10s 无新数据",
		);
		expect(
			anomalyText(item({ anomaly: { kind: "failed", at: at(5), message: "boom" } }), NOW),
		).toBe("来源节点失败");
		const retried = item({
			source: { ...item().source, attempt: 2 },
			anomaly: { kind: "retry", at: at(40), message: "boom" },
		});
		expect(anomalyText(retried, NOW)).toBe(`重试（第 2 次尝试）· ${formatClock(at(40))}`);
		expect(anomalyText(item(), NOW)).toBeNull();
	});

	it("可访问名称：有异常时最后写「需要注意：原因」，代替多久前", () => {
		const stale = item({ anomaly: { kind: "stale", at: at(130), message: "" } });
		expect(readingLabel(stale, NOW)).toBe(
			"母单量 1.3M 单，来自 load（执行中），需要注意：已 2m 10s 无新数据",
		);
	});
});

describe("关注项移除、撤销移除的读屏播报", () => {
	const ZWJ = String.fromCodePoint(0x200d);
	it("名称在自己的边界上处理：开头的零宽连接符跟在固定的「后面也写出来（移除、撤销两种都是）", () => {
		expect(removedAnnouncement(`${ZWJ}母单量`)).toBe("已移除「⟨U+200D⟩母单量」，可以撤销");
		expect(restoredAnnouncement(`${ZWJ}母单量`)).toBe("已恢复「⟨U+200D⟩母单量」");
		// 整句处理时不写出来：这就是要避免的写法。
		expect(untrustedPlain(`已恢复「${ZWJ}母单量」`)).toBe(`已恢复「${ZWJ}母单量」`);
	});
});
