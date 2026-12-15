// 按运行合并读取日志的三个测试文件共用的夹具（#1026）：场景文档、两台 Agent 的 Agent 时间偏差、
// 起控制面与两台假 Agent 的 setup，以及翻页、读行的小工具。
// 三个文件的外层 describe 仍叫「按运行合并读取日志」，fullName 不变；每个文件自己 beforeEach(() => resetRunLogPages())、
// afterEach(closeRunLogPages)。

import { logsApi, type RunLogLine, type RunLogPage, runsApi } from "@sfly/schema";
import { expect } from "vitest";
import { ApiClient } from "./api-client.js";
import { echo, orchestration, spawn } from "./chains.js";
import { eventually } from "./eventually.js";
import { agentClock, FakeAgent, LogLevel, LogSource } from "./fake-agent.js";
import { ManualClock } from "./manual-clock.js";
import { publishPackage } from "./package-archive.js";
import {} from "./run-log-pages-harness.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

/**
 * 主链 entry → spawn → z（失败重试 1 次）→ a，spawn 派发子流程「回放」sub → s（在 agent-b 上执行）。
 * z 排在 a 前面：时间相同时按链上的顺序，而不是按节点 ID 的字母顺序。
 */
export const DOC = orchestration(
	[
		[{ id: "entry", kind: "entry" }, spawn("spawn"), { ...echo("z"), retries: 1 }, echo("a")],
		[
			{ id: "sub", kind: "subflow_entry", name: "回放", params: [] },
			{ ...echo("s"), agent: "agent-b" },
		],
	],
	[["spawn", "sub"]],
);

export const T0 = Date.parse("2026-03-01T00:00:00.000Z");
export const DAY = 86_400_000;
export const iso = (ms: number) => new Date(ms).toISOString();

/** 两台 Agent 的 Agent 时间都与控制面不一致，而且方向相反：按 Agent 时间排序会把 agent-b 的行全排在前面。 */
export const AGENTS = {
	"agent-a": { agentT0: T0 + 613 * DAY, m0: 5_000 },
	"agent-b": { agentT0: T0 - DAY, m0: 90_000 },
} as const;
export type AgentName = keyof typeof AGENTS;

export let cp: TestControlPlane;
export let clock: ManualClock;
export let api: ApiClient;
export const agents: FakeAgent[] = [];

export function resetRunLogPages(): void {
	clock = new ManualClock(iso(T0));
}
export async function closeRunLogPages(): Promise<void> {
	await Promise.all(agents.splice(0).map((a) => a.disconnect()));
	await cp.close();
}

export const setup = async (
	options: {
		logLimitBytes?: number;
		retentionDays?: number;
		logScanBytes?: number;
		doc?: typeof DOC;
	} = {},
) => {
	const { doc = DOC, ...controlPlane } = options;
	cp = await startTestControlPlane({ clock, leaseMs: 30 * DAY, ...controlPlane });
	api = new ApiClient(cp);
	await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
	const connect = async (name: AgentName) => {
		const { agentT0, m0 } = AGENTS[name];
		const agent = await FakeAgent.connect(cp.grpcUrl, { name, ...agentClock(agentT0, m0) });
		agents.push(agent);
		return agent;
	};
	const a = await connect("agent-a");
	const b = await connect("agent-b");
	const runId = await api.triggerOk(await api.orchestrationWith(doc));
	return { a, b, runId };
};

/** 第 seq 行：Agent 在控制面时间 T0 + atMs 读到它（Agent 时间按这台 Agent 的偏差，单调时钟读数照实走）。 */
export const line = (
	agent: FakeAgent,
	seq: number,
	atMs: number,
	text: string,
	level = LogLevel.INFO,
) => {
	const { agentT0, m0 } = AGENTS[agent.name as AgentName];
	return {
		seq: BigInt(seq),
		timeUnixMs: BigInt(agentT0 + atMs),
		monotonicMs: BigInt(m0 + atMs),
		source: LogSource.STDOUT,
		level,
		text,
	};
};

export const page = async (runId: string, query = ""): Promise<RunLogPage> => {
	const res = await cp.fetch(`/runs/${runId}/logs${query ? `?${query}` : ""}`);
	expect(res.status, await res.clone().text()).toBe(200);
	return logsApi.runPage.response.parse(await res.json());
};
/** 等合并结果里有 n 行。 */
export const settled = async (runId: string, n: number) => {
	await eventually(async () => expect((await page(runId, "limit=1000")).lines).toHaveLength(n));
	return page(runId, "limit=1000");
};
export const brief = (l: RunLogLine) => [l.node_id, l.attempt, l.seq, l.text];
export const query = (params: Record<string, string | number>) =>
	new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
/** 从最新一页用 before 游标往前翻，直到读到开头；返回各页，从新到旧。extra 是每个请求都带的范围、级别参数。 */
export const pagesToStart = async (
	runId: string,
	limit: number,
	first?: RunLogPage,
	extra: Record<string, string> = {},
) => {
	const pages = [first ?? (await page(runId, query({ limit, ...extra })))];
	for (let last = pages[0]; !last?.reached_start; last = pages.at(-1)) {
		if (!last || pages.length > 200) throw new Error("翻不到开头");
		pages.push(await page(runId, query({ limit, ...extra, before: last.before })));
	}
	return pages;
};
/** 各页（从新到旧）按时间先后拼起来。 */
export const joined = (pages: RunLogPage[]) => pages.toReversed().flatMap((p) => p.lines);
/** 从 after 游标往后接续，直到读到末尾；返回读到的全部行。 */
export const linesAfter = async (
	runId: string,
	after: string,
	limit: number,
	extra: Record<string, string> = {},
) => {
	const lines: RunLogLine[] = [];
	for (let cursor = after, n = 0; ; n++) {
		if (n > 200) throw new Error("接续不完");
		const next = await page(runId, query({ limit, ...extra, after: cursor }));
		lines.push(...next.lines);
		if (next.reached_end) return lines;
		expect(next.after, "没读到末尾时游标要往后走").not.toBe(cursor);
		cursor = next.after;
	}
};
/** 等这个任务自己的日志（按任务的接口）有 n 行：扫描量很小时合并结果一页读不完。 */
export const ownLines = (task: { taskId: string }, n: number) =>
	eventually(async () => {
		const own = logsApi.page.response.parse(
			await (await cp.fetch(`/tasks/${task.taskId}/logs`)).json(),
		);
		expect(own.lines).toHaveLength(n);
	});
export const taskOf = async (runId: string, nodeId: string, attempt: number) => {
	const run = runsApi.get.response.parse(await (await cp.fetch(`/runs/${runId}`)).json());
	for (const chain of run.chains) {
		const task = chain.nodes
			.find((n) => n.node_id === nodeId)
			?.attempts.find((t) => t.attempt === attempt);
		if (task) return { task, chain };
	}
	throw new Error(`${nodeId} 第 ${attempt} 次不在运行里`);
};
