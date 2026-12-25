import { describe, expect, it } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	currentNodeModel,
	filterByRange,
	nextSelected,
	pageSlice,
	panelCloseFocusTarget,
	RECORDS_PAGE_SIZE,
	type RecordRun,
	recordsEmptyCopy,
	recordsPage,
	recordsPagerSummary,
	recordsSubtitleParts,
	rowKeyIntent,
	runErrorCopyText,
	runPanelChains,
	runPanelErrorDetail,
	runPanelMeta,
	runPanelStats,
	runPanelSummary,
	toggleSelected,
} from "./records-model";

/** 04-C / 04-D 运行记录（#1406）：前端分页、选中与键盘、详情面板摘要、当前节点、空态文案。 */

const base: RecordRun = {
	id: "4819aaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	orchestration_id: "scen-1",
	orchestration_name: "混合压测",
	orchestration_version: 12,
	status: "failed",
	cancelling: false,
	triggered_by: "周予",
	triggered_via: null,
	preset: null,
	started_at: "2026-12-20T11:26:00",
	ended_at: "2026-12-20T11:27:36",
	chains: [
		{
			id: "c1",
			chain_id: "entry",
			subflow: false,
			status: "failed",
			nodes: [
				{ node_id: "entry", status: "success" },
				{ node_id: "report", status: "failed" },
			],
		},
	],
	active_nodes: [],
	failures: [
		{
			chain_instance_id: "c1",
			chain_id: "entry",
			subflow: false,
			node_id: "report",
			display_name: "写入报告",
			headline: "PUSH_TIMEOUT: 写入报告超时",
		},
	],
};

const ok: RecordRun = {
	...base,
	id: "4820aaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	status: "success",
	failures: [],
	chains: [
		{
			id: "c1",
			chain_id: "entry",
			subflow: false,
			status: "success",
			nodes: [
				{ node_id: "entry", status: "success" },
				{ node_id: "check", status: "success" },
				{ node_id: "verify", status: "success" },
			],
		},
	],
};

const running: RecordRun = {
	...base,
	id: "4821aaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	status: "running",
	ended_at: null,
	failures: [],
	active_nodes: [
		{
			chain_instance_id: "c1",
			node_id: "pressure",
			display_name: "持续施压",
			status: "running",
			attempt: 1,
			agent: "agent-a",
			started_at: "2026-12-20T14:02:00",
			progress: null,
		},
	],
};

const cancelled: RecordRun = {
	...base,
	id: "4814aaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
	status: "cancelled",
	failures: [],
};

describe("04-C 分页纯函数", () => {
	it("每页 10 条：第 1 页首页禁用上一页、末页禁用下一页，文案写「共 N 条运行 · 每页 10 条 · 第 a–b 条」", () => {
		const first = recordsPage(128, 1);
		expect(RECORDS_PAGE_SIZE).toBe(10);
		expect(first).toMatchObject({
			page: 1,
			pageCount: 13,
			canPrev: false,
			canNext: true,
			from: 1,
			to: 10,
			total: 128,
			summary: "共 128 条运行 · 每页 10 条 · 第 1–10 条",
		});
		expect(first.items).toEqual([1, 2, 3, 4, "…", 13]);

		const last = recordsPage(128, 13);
		expect(last).toMatchObject({
			page: 13,
			canPrev: true,
			canNext: false,
			from: 121,
			to: 128,
			summary: "共 128 条运行 · 每页 10 条 · 第 121–128 条",
		});
		expect(last.items).toEqual([1, "…", 10, 11, 12, 13]);
	});

	it("页码窗口：7 页以内全列出；当前页在两端时多露出两页", () => {
		expect(recordsPage(70, 2).items).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(recordsPage(120, 6).items).toEqual([1, "…", 5, 6, 7, "…", 12]);
		expect(recordsPage(120, 3).items).toEqual([1, 2, 3, 4, "…", 12]);
		expect(recordsPage(120, 12).items).toEqual([1, "…", 9, 10, 11, 12]);
	});

	it("页码越界收回来：99 收成末页，0 和负数收成第 1 页；只有一页时上一页下一页都禁用", () => {
		expect(recordsPage(25, 99)).toMatchObject({
			page: 3,
			canPrev: true,
			canNext: false,
			from: 21,
			to: 25,
		});
		expect(recordsPage(25, 0)).toMatchObject({ page: 1, canPrev: false, canNext: true });
		expect(recordsPage(25, -4)).toMatchObject({ page: 1 });
		expect(recordsPage(7, 1)).toMatchObject({
			page: 1,
			pageCount: 1,
			canPrev: false,
			canNext: false,
		});
	});

	it("没有记录：共 0 条运行 · 每页 10 条，不写第 0–0 条，两个按钮都禁用", () => {
		expect(recordsPage(0, 1)).toMatchObject({
			page: 1,
			pageCount: 1,
			canPrev: false,
			canNext: false,
			from: 0,
			to: 0,
			summary: "共 0 条运行 · 每页 10 条",
		});
		expect(recordsPagerSummary(0, 1)).toBe("共 0 条运行 · 每页 10 条");
		expect(recordsPage(0, 5).page).toBe(1);
	});

	it("pageSlice 按收进来的页码切记录", () => {
		const rows = Array.from({ length: 25 }, (_, i) => i + 1);
		expect(pageSlice(rows, 1).items).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(pageSlice(rows, 3)).toEqual({ items: [21, 22, 23, 24, 25], page: 3 });
		expect(pageSlice(rows, 9)).toEqual({ items: [21, 22, 23, 24, 25], page: 3 });
		expect(pageSlice([], 2)).toEqual({ items: [], page: 1 });
	});

	it("近 7 天按开始时间筛：7 天前之后的留下，更早的去掉", () => {
		const now = Date.parse("2026-12-23T00:00:00Z");
		const recent = { ...base, id: "a", started_at: "2026-12-20T00:00:00Z" };
		const old = { ...base, id: "b", started_at: "2026-12-01T00:00:00Z" };
		expect(filterByRange([recent, old], "7d", now).map((r) => r.id)).toEqual(["a"]);
		expect(filterByRange([recent, old], undefined, now).map((r) => r.id)).toEqual(["a", "b"]);
	});
});

describe("04-D 选中与键盘", () => {
	it("点选同一行关掉面板，点选别的行换选中", () => {
		expect(toggleSelected(undefined, "a")).toBe("a");
		expect(toggleSelected("a", "b")).toBe("b");
		expect(toggleSelected("a", "a")).toBeUndefined();
	});

	it("键盘意图：空格开 / 关面板，Esc 关面板，↑/↓ 移动，Enter 留给链接", () => {
		expect(rowKeyIntent(" ", false)).toBe("open-panel");
		expect(rowKeyIntent(" ", true)).toBe("close-panel");
		expect(rowKeyIntent("Escape", true)).toBe("close-panel");
		expect(rowKeyIntent("Escape", false)).toBeNull();
		expect(rowKeyIntent("ArrowDown", false)).toBe("next");
		expect(rowKeyIntent("ArrowUp", false)).toBe("prev");
		expect(rowKeyIntent("Enter", true)).toBeNull();
	});

	it("↑/↓ 选中：没选中时 ↓ 去第一行、↑ 去最后一行，走到两端停住", () => {
		const ids = ["a", "b", "c"];
		expect(nextSelected(ids, undefined, 1)).toBe("a");
		expect(nextSelected(ids, undefined, -1)).toBe("c");
		expect(nextSelected(ids, "a", 1)).toBe("b");
		expect(nextSelected(ids, "c", 1)).toBe("c");
		expect(nextSelected(ids, "a", -1)).toBe("a");
		expect(nextSelected([], "a", 1)).toBeUndefined();
	});

	it("焦点回收：打开面板的行还在当前页就回到那一行，翻页或筛掉之后回到页面标题", () => {
		expect(panelCloseFocusTarget("b", ["a", "b", "c"])).toEqual({ kind: "row", id: "b" });
		expect(panelCloseFocusTarget("b", ["a", "c"])).toEqual({ kind: "heading" });
		expect(panelCloseFocusTarget(undefined, ["a"])).toEqual({ kind: "heading" });
	});
});

describe("04-D 详情面板与当前节点", () => {
	it("失败运行的摘要卡：标题写失败于哪个节点，描述是失败原因，代码行写链与节点", () => {
		const summary = runPanelSummary(base);
		expect(summary.kind).toBe("danger");
		expect(untrustedPartsPlain(summary.titleParts)).toBe("失败于 写入报告（report）");
		expect(untrustedPartsPlain(summary.descriptionParts)).toBe("PUSH_TIMEOUT: 写入报告超时");
		expect(summary.codeLine).toBe("chain=main · node=report · failures=1");
	});

	it("失败的节点在子流程里：标题带上子流程名；没有失败原因时给一句兜底", () => {
		const sub: RecordRun = {
			...base,
			failures: [
				{
					chain_instance_id: "c2",
					chain_id: "sub",
					subflow: true,
					subflow_name: "压测监控",
					node_id: "probe",
					display_name: "探测延迟",
					headline: null,
				},
			],
		};
		const summary = runPanelSummary(sub);
		expect(untrustedPartsPlain(summary.titleParts)).toBe(
			"失败于 子流程 压测监控 / 探测延迟（probe）",
		);
		expect(untrustedPartsPlain(summary.descriptionParts)).toBe(
			"这次运行失败了，控制面没有留下错误信息。",
		);
		expect(summary.codeLine).toBe("chain=subflow:压测监控 · node=probe · failures=1");
	});

	it("成功 / 取消 / 运行中的摘要卡", () => {
		expect(runPanelSummary(ok)).toMatchObject({ kind: "ok", codeLine: null });
		expect(untrustedPartsPlain(runPanelSummary(ok).titleParts)).toBe("运行成功");
		expect(untrustedPartsPlain(runPanelSummary(ok).descriptionParts)).toBe("3 节点全部通过");
		expect(untrustedPartsPlain(runPanelSummary(cancelled).titleParts)).toBe("已取消");
		expect(untrustedPartsPlain(runPanelSummary(cancelled).descriptionParts)).toContain("手动取消");
		const live = runPanelSummary(running);
		expect(live.kind).toBe("running");
		expect(untrustedPartsPlain(live.descriptionParts)).toBe("正在执行 持续施压（pressure）");
		expect(
			untrustedPartsPlain(runPanelSummary({ ...running, cancelling: true }).descriptionParts),
		).toBe("正在取消：等执行中的任务收尾。");
	});

	it("复制错误：失败运行写 JSON（错误、节点、链）；不是失败时为 null", () => {
		expect(JSON.parse(runErrorCopyText(base) ?? "null")).toEqual({
			error: "PUSH_TIMEOUT: 写入报告超时",
			node: "report",
			display_name: "写入报告",
			chain: "main",
		});
		expect(runErrorCopyText(ok)).toBeNull();
		expect(runErrorCopyText(running)).toBeNull();
	});

	it("当前节点：运行中写正在执行的节点；成功写「N 节点全部通过」；取消写「手动取消」；失败写失败节点与原因", () => {
		const textOf = (run: typeof base) => {
			const model = currentNodeModel(run);
			if (model.kind !== "text") throw new Error("应为文字摘要");
			return model;
		};
		const active = currentNodeModel(running);
		expect(active.kind).toBe("active");
		if (active.kind === "active") expect(active.node.node_id).toBe("pressure");
		expect(untrustedPartsPlain(textOf(ok).parts)).toBe("3 节点全部通过");
		expect(untrustedPartsPlain(textOf(cancelled).parts)).toBe("手动取消");
		const failed = textOf(base);
		expect(untrustedPartsPlain(failed.parts)).toBe("写入报告（report）");
		expect(failed.failureReason).toBe("PUSH_TIMEOUT: 写入报告超时");
		expect(untrustedPartsPlain(textOf({ ...running, active_nodes: [] }).parts)).toBe("等待节点");
	});

	it("面板 meta：触发人、开始时间、耗时（分秒 / 一位小数秒）", () => {
		const now = Date.parse("2026-12-20T11:30:00");
		expect(runPanelMeta(base, now)).toBe("触发人 周予 · 12-20 11:26 开始 · 耗时 1 分 36 秒");
		expect(runPanelMeta({ ...base, ended_at: "2026-12-20T11:26:00" }, now)).toContain(
			"耗时 0.0 秒",
		);
	});
});

describe("04-C 空态 / 无结果与副标题", () => {
	it("空态与无结果文案（SPEC 5.7）：不写「暂无数据」", () => {
		expect(recordsEmptyCopy(false)).toEqual({
			title: "还没有运行记录",
			description: "在场景卡片上点「运行」，记录会出现在这里。",
		});
		expect(recordsEmptyCopy(true)).toEqual({
			title: "没有匹配的运行",
			description: "换一个状态、场景或关键字试试。",
		});
		for (const copy of [recordsEmptyCopy(true), recordsEmptyCopy(false)]) {
			expect(copy.title).not.toContain("暂无数据");
			expect(copy.description).not.toContain("暂无数据");
		}
	});

	it("页头副标题：全部场景的每次运行 · 共 N 条；选中时写选中运行与失败时间，项目名单独成段", () => {
		const plain = recordsSubtitleParts("交易系统测试", 128, null);
		expect(untrustedPartsPlain(plain)).toBe("交易系统测试 · 全部场景的每次运行 · 共 128 条");
		expect(plain[0]).toMatchObject({ untrusted: "交易系统测试" });
		const selected = recordsSubtitleParts("交易系统测试", 128, base);
		expect(untrustedPartsPlain(selected)).toBe(
			"交易系统测试 · 选中 #4819aaaa 混合压测 · 失败于 12-20 11:26",
		);
	});
});

describe("04-D 诊断面板：节点执行顺序、计数与错误详情", () => {
	it("按链分组给出每个节点的状态色与标签，节点带稳定且互不相同的 key", () => {
		const chains = runPanelChains({
			...base,
			chains: [
				base.chains[0]!,
				{
					id: "c2",
					chain_id: "sub",
					subflow: true,
					subflow_name: "校验子流程",
					status: "failed",
					nodes: [
						{ node_id: "check", status: "success" },
						{ node_id: "check", status: "failed" },
						{ node_id: "tail", status: "skipped" },
					],
				},
			],
		});
		expect(chains).toHaveLength(2);
		expect(chains[0]!.subflowName).toBeNull();
		expect(chains[1]!.subflowName).toBe("校验子流程");
		expect(chains[0]!.nodes.map((n) => [n.node_id, n.statusLabel, n.kind])).toEqual([
			["entry", "成功", "ok"],
			["report", "失败", "danger"],
		]);
		const keys = chains.flatMap((chain) => chain.nodes.map((node) => node.key));
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("统计四格：节点总数、通过（含已停止）、失败、未执行", () => {
		expect(runPanelStats(base)).toEqual({ total: 2, passed: 1, failed: 1, notRun: 0 });
		const stats = runPanelStats({
			chains: [
				{
					id: "c1",
					chain_id: "main",
					subflow: false,
					status: "failed",
					nodes: [
						{ node_id: "a", status: "success" },
						{ node_id: "b", status: "stopped" },
						{ node_id: "c", status: "failed" },
						{ node_id: "d", status: "pending" },
						{ node_id: "e", status: "queued" },
						{ node_id: "f", status: "skipped" },
					],
				},
			],
		});
		expect(stats).toEqual({ total: 6, passed: 2, failed: 1, notRun: 3 });
		expect(runPanelStats({ chains: [] })).toEqual({ total: 0, passed: 0, failed: 0, notRun: 0 });
	});

	it("错误详情只在失败时给出：完整摘要与出错位置；成功运行为 null", () => {
		expect(runPanelErrorDetail(ok)).toBeNull();
		expect(runPanelErrorDetail(base)).toEqual({
			headline: "PUSH_TIMEOUT: 写入报告超时",
			chain: "main",
			nodeId: "report",
			nodeLabel: "写入报告",
		});
		expect(
			runPanelErrorDetail({
				status: "failed",
				failures: [
					{
						chain_instance_id: "c1",
						chain_id: "sub",
						subflow: true,
						subflow_name: "子流程 A",
						node_id: null,
						headline: null,
					},
				],
			}),
		).toEqual({ headline: null, chain: "子流程 A", nodeId: null, nodeLabel: null });
		expect(runPanelErrorDetail({ status: "failed", failures: [] })).toEqual({
			headline: null,
			chain: "main",
			nodeId: null,
			nodeLabel: null,
		});
	});
});
