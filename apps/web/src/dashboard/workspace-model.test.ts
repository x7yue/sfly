import type { DashboardEndedRun, DashboardSetup, RunListItem } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	attentionRuns,
	averageSuccessDurationMs,
	formatChineseDuration,
	formatSuccessRate,
	headerPrimaryAction,
	headerSubtitleParts,
	KPI_PLACEHOLDER,
	kpiCards,
	prepDetailPlain,
	prepItems,
	RECENT_RUNS_SHOWN,
	recentRunRows,
	runDistribution,
	runRowModel,
	WORKSPACE_EMPTY,
	WORKSPACE_TABLE,
	WORKSPACE_TITLE,
	workspacePhase,
} from "./workspace-model";

const setup = (
	over: Partial<Record<keyof DashboardSetup, Partial<DashboardSetup[keyof DashboardSetup]>>> = {},
) =>
	({
		agent: { done: true, online: 1, name: "linx-sh-01", ...over.agent },
		package: {
			done: true,
			count: 4,
			latest: { name: "flow-core", version: "1.2.0" },
			...over.package,
		},
		scenario: { done: true, count: 1, name: "混合压测", ...over.scenario },
		run: { done: false, ...over.run },
	}) as DashboardSetup;

const run = (over: Partial<RunListItem> = {}): RunListItem => ({
	id: "4821abcd-0000-0000-0000-000000000000",
	orchestration_id: "00000000-0000-0000-0000-000000000001",
	orchestration_name: "混合压测",
	orchestration_version: 12,
	status: "running",
	cancelling: false,
	triggered_by: "林知远",
	triggered_via: null,
	preset: null,
	started_at: "2026-12-23T14:00:04",
	ended_at: null,
	chains: [],
	active_nodes: [],
	failures: [],
	...over,
});

describe("03 工作台：两态与页头", () => {
	it("还没有运行（setup.run.done 为假）是 03-B 首次使用空态，运行过是 03-A 运行概览", () => {
		expect(workspacePhase(undefined)).toBeUndefined();
		expect(workspacePhase(setup())).toBe("first-use");
		expect(workspacePhase(setup({ run: { done: true } }))).toBe("overview");
	});

	it("页头唯一 accent 主按钮只在 03-A 顶栏；03-B 顶栏没有主按钮（唯一主按钮在面板内）", () => {
		expect(headerPrimaryAction("overview")).toBe("new-scenario");
		expect(headerPrimaryAction("first-use")).toBeNull();
		expect(headerPrimaryAction("overview") !== null).toBe(true);
		expect(headerPrimaryAction("first-use") !== null).toBe(false);
	});

	it("页头副题：03-A「<项目> · 最近更新 14:02」，03-B「<项目> · 首次使用」", () => {
		const overview = headerSubtitleParts("overview", "default", "2026-12-23T14:02:00");
		expect(overview.map((p) => ("fixed" in p ? p.fixed : p.untrusted)).join("")).toBe(
			"default · 最近更新 14:02",
		);
		const first = headerSubtitleParts("first-use", "default", undefined);
		expect(first.map((p) => ("fixed" in p ? p.fixed : p.untrusted)).join("")).toBe(
			"default · 首次使用",
		);
	});

	it("标题是「工作台」", () => {
		expect(WORKSPACE_TITLE).toBe("工作台");
	});
});

const ended = (over: Partial<DashboardEndedRun> = {}): DashboardEndedRun =>
	({
		id: "run-ended-1",
		orchestration_id: "00000000-0000-0000-0000-000000000001",
		orchestration_name: "混合压测",
		orchestration_version: 12,
		triggered_by: "林知远",
		started_at: "2026-12-23T13:50:00",
		ended_at: "2026-12-23T13:52:00",
		status: "success",
		...over,
	}) as DashboardEndedRun;

describe("03 工作台：KPI 卡（全部取 DashboardView 里已有的口径，不出现「口径待定」）", () => {
	it("没有统计或窗口内没有样本时：今日运行 / 成功率 / 平均耗时 显示占位符「—」与简洁的空态说明，不接演示数字", () => {
		const cards = kpiCards({ running: 1 });
		expect(cards.map((c) => c.id)).toEqual(["running", "today", "successRate", "avgDuration"]);
		expect(cards.map((c) => c.label)).toEqual(["运行中", "今日运行", "成功率", "平均耗时"]);
		const empty = cards.filter((c) => c.empty);
		expect(empty.map((c) => c.id)).toEqual(["today", "successRate", "avgDuration"]);
		for (const c of empty) {
			expect(c.value).toBe(KPI_PLACEHOLDER);
			expect(c.note).not.toContain("口径待定");
		}
		const zero = kpiCards({
			running: 0,
			stats: { success: 0, failed: 0, cancelled: 0 },
			ended: [],
		});
		expect(zero[1]).toMatchObject({
			value: "0",
			note: "最近 24 小时 · 还没有结束的运行",
			empty: true,
		});
		expect(zero[2]).toMatchObject({
			value: KPI_PLACEHOLDER,
			note: "最近 24 小时 · 还没有结束的运行",
			empty: true,
		});
		expect(zero[3]).toMatchObject({
			value: KPI_PLACEHOLDER,
			note: "最近 24 小时 · 还没有成功的运行",
			empty: true,
		});
		const text = cards.map((c) => `${c.label} ${c.value} ${c.note}`).join(" ");
		expect(text).not.toMatch(/口径待定|128|96\.9%|2 分 41 秒/);
	});

	it("运行中是真实数字；没有运行时副文写「当前没有运行」", () => {
		const running = kpiCards({ running: 1, runningLabel: "#4821" });
		expect(running[0]).toMatchObject({ value: "1", note: "#4821", empty: false });
		expect(kpiCards({ running: 0 })[0]?.note).toBe("当前没有运行");
	});

	it("传入统计与窗口内的成功运行：今日运行取已结束总数、成功率一位小数、平均耗时取成功运行的平均值", () => {
		const cards = kpiCards({
			running: 2,
			stats: { success: 8, failed: 1, cancelled: 1 },
			ended: [
				ended({
					id: "a",
					status: "success",
					started_at: "2026-12-23T13:50:00",
					ended_at: "2026-12-23T13:52:00",
				}),
				ended({
					id: "b",
					status: "success",
					started_at: "2026-12-23T13:00:00",
					ended_at: "2026-12-23T13:01:00",
				}),
				ended({
					id: "c",
					status: "cancelled",
					started_at: "2026-12-23T12:00:00",
					ended_at: "2026-12-23T12:00:05",
				}),
				ended({
					id: "d",
					status: "failed",
					started_at: "2026-12-23T11:00:00",
					ended_at: "2026-12-23T11:00:10",
					failure: null,
					focus: [],
				}),
			],
		});
		expect(cards[1]).toMatchObject({ value: "10", note: "最近 24 小时 · 已结束", empty: false });
		expect(cards[2]).toMatchObject({
			value: "80.0%",
			note: "最近 24 小时 · 8/10 成功",
			empty: false,
		});
		// (120s + 60s) / 2 = 90s = 1 分 30 秒
		expect(cards[3]).toMatchObject({
			value: "1 分 30 秒",
			note: "最近 24 小时 · 成功运行",
			empty: false,
		});
		expect(formatSuccessRate(1)).toBe("100.0%");
	});

	it("平均耗时只看成功运行；没有成功运行或耗时无效时为 undefined", () => {
		expect(averageSuccessDurationMs([])).toBeUndefined();
		expect(averageSuccessDurationMs([ended({ status: "cancelled" })])).toBeUndefined();
		expect(
			averageSuccessDurationMs([
				ended({ started_at: "2026-12-23T13:00:00", ended_at: "2026-12-23T13:00:03" }),
				ended({ started_at: "2026-12-23T13:00:00", ended_at: "2026-12-23T12:59:59" }),
			]),
		).toBe(3000);
	});

	it("中文耗时格式：秒、分秒、小时分", () => {
		expect(formatChineseDuration(900)).toBe("0.9 秒");
		expect(formatChineseDuration(3200)).toBe("3.2 秒");
		expect(formatChineseDuration(134_000)).toBe("2 分 14 秒");
		expect(formatChineseDuration(242_000)).toBe("4 分 02 秒");
		expect(formatChineseDuration(3_900_000)).toBe("1 小时 05 分");
	});
});

describe("03 工作台：状态分布与需要关注", () => {
	it("状态分布：成功 / 失败 / 已取消 / 运行中，已结束总数只算窗口内结束的运行", () => {
		const distribution = runDistribution({ running: 2, success: 8, failed: 1, cancelled: 1 });
		expect(distribution.ended).toBe(10);
		expect(distribution.segments.map((s) => [s.id, s.label, s.count])).toEqual([
			["success", "成功", 8],
			["failed", "失败", 1],
			["cancelled", "已取消", 1],
			["running", "运行中", 2],
		]);
	});

	it("需要关注：只列失败的运行，取出失败节点与折成一行的报错开头，最多 3 条", () => {
		const items = attentionRuns([
			ended({ id: "ok", status: "success" }),
			ended({
				id: "fail-1",
				status: "failed",
				orchestration_name: "订单链路",
				failure: {
					chain_instance_id: "c1",
					chain_id: "main",
					subflow: false,
					node_id: "check",
					display_name: "复核",
					attempt: 2,
					error: { kind: "node_error", message: "断言失败\n第二行", location: null },
				},
				focus: [],
			}),
			ended({
				id: "fail-2",
				status: "failed",
				orchestration_name: "巡检",
				failure: null,
				focus: [],
			}),
		]);
		expect(items).toEqual([
			{
				id: "fail-1",
				scenarioName: "订单链路",
				nodeLabel: "复核",
				headline: "断言失败 第二行",
			},
			{ id: "fail-2", scenarioName: "巡检", nodeLabel: null, headline: null },
		]);
		expect(attentionRuns([])).toEqual([]);
	});
});

describe("03 工作台：最近运行表", () => {
	const now = Date.parse("2026-12-23T14:02:18");

	it("表格规格：表头 36、行 46、舒适密度、末行不画线", () => {
		expect(WORKSPACE_TABLE).toEqual({
			headerHeight: 36,
			rowHeight: 46,
			density: "comfortable",
			lastRowBorder: false,
		});
		expect(RECENT_RUNS_SHOWN).toBe(6);
	});

	it("运行中的行：状态胶囊「运行中」+ 已持续耗时，没有重试", () => {
		const row = runRowModel(run(), now);
		expect(row.number).toBe("#4821");
		expect(row.status).toEqual({ kind: "running", label: "运行中" });
		expect(row.duration).toBe("2 分 14 秒");
		expect(row.startedAt).toBe("14:00:04");
		expect(row.canRetry).toBe(false);
	});

	it("状态映射：成功 / 失败 / 已跳过 / 取消中；失败行才有「重试」", () => {
		const ended = (status: RunListItem["status"], over: Partial<RunListItem> = {}) =>
			runRowModel(
				run({
					status,
					started_at: "2026-12-23T13:52:10",
					ended_at: "2026-12-23T13:56:12",
					...over,
				}),
				now,
			);
		expect(ended("success").status).toEqual({ kind: "ok", label: "成功" });
		expect(ended("success").duration).toBe("4 分 02 秒");
		expect(ended("failed").status).toEqual({ kind: "danger", label: "失败" });
		expect(ended("failed").canRetry).toBe(true);
		expect(ended("cancelled").status).toEqual({ kind: "skipped", label: "已取消" });
		expect(ended("running", { cancelling: true, ended_at: null }).status).toEqual({
			kind: "skipped",
			label: "取消中",
		});
	});

	it("最近运行最多取 6 行，按原顺序", () => {
		const items = Array.from({ length: 8 }, (_, i) =>
			run({ id: `000${i}abcd-0000-0000-0000-000000000000` }),
		);
		const rows = recentRunRows(items, now);
		expect(rows).toHaveLength(6);
		expect(rows[0]?.number).toBe("#0000");
	});
});

describe("03 工作台：03-B 首次使用空态", () => {
	it("空态文案：标题「还没有运行记录」+ 下一步说明 + 「新建场景」，不含「暂无数据」", () => {
		expect(WORKSPACE_EMPTY.title).toBe("还没有运行记录");
		expect(WORKSPACE_EMPTY.description).toBe(
			"先把节点连成一个场景并运行一次：这里会出现 KPI、最近运行与收藏场景。",
		);
		expect(WORKSPACE_EMPTY.action).toBe("新建场景");
		for (const text of [
			WORKSPACE_EMPTY.title,
			WORKSPACE_EMPTY.description,
			WORKSPACE_EMPTY.action,
		]) {
			expect(text).not.toContain(WORKSPACE_EMPTY.forbidden);
		}
	});

	it("全就绪时三条准备项：01 连接 Agent / 02 准备节点包 是已就绪，03 新建第一个场景 是下一步", () => {
		const items = prepItems(setup());
		expect(items.map((i) => [i.no, i.title, i.state, i.target])).toEqual([
			["01", "连接 Agent", "ready", "/agents"],
			["02", "准备节点包", "ready", "/packages"],
			["03", "新建第一个场景", "next", "new-scenario"],
		]);
		expect(prepDetailPlain(items[0]!)).toBe("linx-sh-01 在线");
		expect(prepDetailPlain(items[1]!)).toBe("flow-core v1.2.0 · 共 4 个节点包");
		expect(prepDetailPlain(items[2]!)).toBe("从空白画布或模板开始，保存 v1 后即可发起运行");
	});

	it("未就绪变体：没有在线 Agent / 没有节点包时是 todo，仍可点去修复，不写「暂无数据」", () => {
		const items = prepItems(
			setup({
				agent: { done: false, online: 0, name: null },
				package: { done: false, count: 0, latest: null },
			}),
		);
		expect(items[0]).toMatchObject({ state: "todo", target: "/agents" });
		expect(items[1]).toMatchObject({ state: "todo", target: "/packages" });
		expect(items[2]).toMatchObject({ state: "next", target: "new-scenario" });
		for (const item of items) expect(prepDetailPlain(item)).not.toContain("暂无数据");
	});
});
