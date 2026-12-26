import type { DashboardSetup } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// SSR 渲染不挂路由器：Link 换成只拼 href 的 <a>（真实导航由 e2e 覆盖）。
vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		children?: React.ReactNode;
		[key: string]: unknown;
	}) => {
		const href = to.replace(/\$(\w+)/g, (_, key: string) => params?.[key] ?? "");
		return createElement("a", { href, ...rest }, children);
	},
}));

import { WorkspaceView } from "./WorkspaceView";
import { attentionRuns, kpiCards, runRowModel, WORKSPACE_EMPTY } from "./workspace-model";

const setup: DashboardSetup = {
	agent: { done: true, online: 1, name: "linx-sh-01" },
	package: { done: true, count: 4, latest: { name: "flow-core", version: "1.2.0" } },
	scenario: { done: true, count: 1, name: "混合压测" },
	run: { done: false },
};

const noop = () => undefined;

const render = (props: Partial<Parameters<typeof WorkspaceView>[0]>) =>
	renderToStaticMarkup(
		createElement(WorkspaceView, {
			phase: "first-use",
			project: "default",
			setup,
			actions: { newScenario: noop },
			...props,
		}),
	);

/** 标记里 `<button … data-variant="primary"` 出现的次数。 */
const primaryButtons = (html: string) => (html.match(/data-variant="primary"/g) ?? []).length;

const rows = [
	runRowModel(
		{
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
		},
		Date.parse("2026-12-23T14:02:18"),
	),
	runRowModel(
		{
			id: "4820abcd-0000-0000-0000-000000000000",
			orchestration_id: "00000000-0000-0000-0000-000000000001",
			orchestration_name: "冒烟回归",
			orchestration_version: 12,
			status: "failed",
			cancelling: false,
			triggered_by: "陈默",
			triggered_via: null,
			preset: null,
			started_at: "2026-12-23T13:47:30",
			ended_at: "2026-12-23T13:49:06",
			chains: [],
			active_nodes: [],
			failures: [],
		},
		Date.parse("2026-12-23T14:02:18"),
	),
];

describe("03-A 工作台 · 运行概览（渲染）", () => {
	const stats = {
		running: 1,
		running_chains: 1,
		running_tasks: 2,
		queued_tasks: 0,
		success: 3,
		failed: 1,
		cancelled: 0,
		failed_subflows: 0,
	};
	const agents = { online: 2, offline: 1, disabled: 0, slots: 8, used_slots: 3 };
	const attention = attentionRuns([
		{
			id: "4820abcd-0000-0000-0000-000000000000",
			orchestration_id: "00000000-0000-0000-0000-000000000001",
			orchestration_name: "冒烟回归",
			orchestration_version: 12,
			triggered_by: "陈默",
			started_at: "2026-12-23T13:47:30",
			ended_at: "2026-12-23T13:49:06",
			status: "failed",
			failure: {
				chain_instance_id: "c1",
				chain_id: "main",
				subflow: false,
				node_id: "check",
				display_name: "复核",
				attempt: 1,
				error: { kind: "node_error", message: "断言没过", location: null },
			},
			focus: [],
		},
	]);
	const html = render({
		phase: "overview",
		generatedAt: "2026-12-23T14:02:00",
		kpis: kpiCards({
			running: 1,
			runningLabel: "#4821",
			stats,
			ended: [
				{
					id: "e1",
					orchestration_id: "00000000-0000-0000-0000-000000000001",
					orchestration_name: "巡检",
					orchestration_version: 12,
					triggered_by: "林知远",
					started_at: "2026-12-23T13:00:00",
					ended_at: "2026-12-23T13:00:04",
					status: "success",
				},
			],
		}),
		stats,
		agents,
		attention,
		rows,
		setup: { ...setup, run: { done: true } },
		actions: { newScenario: noop, retry: noop },
	});

	it("页头：标题「工作台」+ 副题「default · 最近更新 14:02」+ 恰好 1 个 accent 主按钮「新建场景」", () => {
		expect(html).toMatch(/<h1[^>]*>工作台<\/h1>/);
		expect(html).toContain("default · 最近更新 14:02");
		expect(primaryButtons(html)).toBe(1);
		expect(html).toMatch(/data-variant="primary"[^>]*>[\s\S]*?新建场景/);
		expect(html).not.toContain("暂无数据");
		expect(html).not.toContain("口径待定");
	});

	it("KPI 4 卡：运行中 / 今日运行 / 成功率 / 平均耗时，数字用 tabular-nums；都取真实口径，不再出现「口径待定」", () => {
		for (const label of ["运行中", "今日运行", "成功率", "平均耗时"]) expect(html).toContain(label);
		expect(html.match(/data-slot="kpi-card"/g) ?? []).toHaveLength(4);
		expect(html).toContain("tabular-nums");
		expect(html).not.toContain("口径待定");
		// 窗口内 3 成功 / 1 失败 / 0 取消：今日运行 4、成功率 75.0%、平均耗时 4.0 秒。
		expect(html).toContain("最近 24 小时 · 已结束");
		expect(html).toContain("75.0%");
		expect(html).toContain("4.0 秒");
	});

	it("双栏：左侧最近运行表 + 状态分布条，右侧 400px 信息轨（需要关注 / Agent 槽位与在线状态 / 快捷入口）", () => {
		expect(html).toContain("min-[1500px]:grid-cols-[minmax(0,1fr)_400px]");
		expect(html).toContain("近期运行状态分布");
		expect(html).toContain("需要关注");
		expect(html).toContain("断言没过");
		expect(html).toContain("复核");
		expect(html).toContain("3 / 8");
		expect(html).toContain("5 个空闲槽位");
		expect(html).toContain('aria-label="快捷入口"');
		// 脉冲只留给最近运行表的状态胶囊：分布条与信息轨用静止的 StatusDot。
		expect(html.match(/pulse-ring/g) ?? []).toHaveLength(1);
	});

	it("最近运行表：复用 ui/table（表头 h-9 = 36、行 h-12 = 48、末行不画线）", () => {
		expect(html).toContain('data-slot="table"');
		expect(html).toContain('data-slot="table-head"');
		expect(html).toMatch(/data-slot="table-head"[^>]*\bh-9\b/);
		// 表头 1 行（TableHeader 让行高回到 auto，由 TableHead 的 h-9 定 36）+ 数据 2 行（TableRow 舒适密度 h-12 = 48）
		expect(html.match(/data-slot="table-row"/g) ?? []).toHaveLength(3);
		expect(html.match(/data-slot="table-row"[^>]*\bh-12\b/g) ?? []).toHaveLength(3);
		expect(html).toContain("[&amp;_tr]:h-auto");
		expect(html.match(/data-testid="run-status"/g) ?? []).toHaveLength(2);
		expect(html).toContain("[&amp;_tr:last-child]:border-0");
		expect(html).not.toMatch(/\bborder-dashed\b/);
	});

	it("表格列与行内容：运行号、场景、状态胶囊、耗时、触发人、开始时间、操作；失败行才有「重试」", () => {
		for (const head of ["运行号", "场景", "状态", "耗时", "触发人", "开始时间", "操作"]) {
			expect(html).toContain(`>${head}<`);
		}
		expect(html).toContain("#4821");
		expect(html).toContain("混合压测");
		expect(html).toContain("冒烟回归");
		expect(html).toContain("运行中");
		expect(html).toContain("失败");
		expect(html).toContain("2 分 14 秒");
		expect(html).toContain("林知远");
		expect(html).toContain("14:00:04");
		// 状态列只用状态胶囊（#1399 的 StatusCapsule，高 24）
		expect(html).toContain('data-slot="status-capsule"');
		expect((html.match(/data-slot="status-capsule"/g) ?? []).length).toBe(2);
		// 失败行 1 个「重试」（Button 原语），运行中的行没有；页面里所有 button 都经 @/components/ui 的 Button（没有裸控件）
		expect((html.match(/>重试</g) ?? []).length).toBe(1);
		expect(html.match(/<button\b/g) ?? []).toHaveLength(
			(html.match(/<button\b[^>]*data-slot="button"/g) ?? []).length,
		);
	});

	it("区块「最近运行」+ 右侧「查看全部运行」→ /p/default/runs；行号与「查看」→ /p/default/runs/<id>", () => {
		expect(html).toContain("最近运行");
		expect(html).toContain("查看全部运行");
		expect(html).toContain("items-baseline");
		expect(html).toContain('href="/p/default/runs"');
		expect(html).toContain('href="/p/default/runs/4821abcd-0000-0000-0000-000000000000"');
	});
});

describe("03-B 工作台 · 首次使用空态（渲染）", () => {
	const html = render({ phase: "first-use", setup });
	const shell = (markup: string) => markup.replace(/<script[\s\S]*?<\/script>/g, "");

	it("页头：标题「工作台」+ 副题「default · 首次使用」；顶栏没有 accent 主按钮", () => {
		expect(html).toMatch(/<h1[^>]*>工作台<\/h1>/);
		expect(html).toContain("default · 首次使用");
		const header = html.slice(
			0,
			html.indexOf('data-slot="kpi-card"') === -1
				? undefined
				: html.indexOf('data-slot="kpi-card"'),
		);
		const headerEnd = header.indexOf("</div></div>") === -1 ? header : header;
		expect(headerEnd).toContain("首次使用");
		// 页面里唯一的 accent 主按钮在面板里
		expect(primaryButtons(html)).toBe(1);
	});

	it("面板 role=region 且与标题关联；标题「还没有运行记录」+ 下一步说明 + 面板内「新建场景」；不出现「暂无数据」", () => {
		expect(html).toMatch(/<section[^>]*aria-labelledby="workspace-empty-title"/);
		expect(html).toContain('id="workspace-empty-title"');
		expect(html).toContain(WORKSPACE_EMPTY.title);
		expect(html).toContain(WORKSPACE_EMPTY.description);
		expect(html).toMatch(/data-variant="primary"[^>]*>[\s\S]*?新建场景/);
		expect(html).not.toContain("暂无数据");
		expect(html).not.toContain("开始使用");
	});

	it("三条准备项：640 宽的 prep 行、圆形序号 01/02/03、01/02 可点去 /agents 与 /packages、03「下一步」", () => {
		expect(html.match(/data-slot="prep-item"/g) ?? []).toHaveLength(3);
		for (const no of ["01", "02", "03"]) expect(html).toContain(`data-prep-no="${no}"`);
		expect(html.match(/data-prep-state="ready"/g) ?? []).toHaveLength(2);
		expect(html.match(/data-prep-state="next"/g) ?? []).toHaveLength(1);
		expect(html).toContain("已就绪");
		expect(html).toContain("下一步");
		expect(html).toContain('href="/p/default/agents"');
		expect(html).toContain('href="/p/default/packages"');
		expect(html).toContain("连接 Agent");
		expect(html).toContain("准备节点包");
		expect(html).toContain("新建第一个场景");
		expect(html).toContain("linx-sh-01 在线");
		expect(html).toContain("flow-core v1.2.0 · 共 4 个节点包");
	});

	it("未就绪变体：胶囊换成待处理文案 + 去修复的链接，版式与「下一步」不变", () => {
		const notReady = render({
			phase: "first-use",
			setup: {
				...setup,
				agent: { done: false, online: 0, name: null },
				package: { done: false, count: 0, latest: null },
			},
		});
		expect(notReady.match(/data-prep-state="todo"/g) ?? []).toHaveLength(2);
		expect(notReady.match(/data-prep-state="next"/g) ?? []).toHaveLength(1);
		expect(notReady).toContain('href="/p/default/agents"');
		expect(notReady).toContain('href="/p/default/packages"');
		expect(notReady).not.toContain("已就绪");
		expect(notReady).not.toContain("暂无数据");
		expect(shell(notReady)).toContain("下一步");
	});
});
