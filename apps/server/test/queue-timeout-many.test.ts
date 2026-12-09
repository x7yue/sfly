// 排队超时的报错：同一次扫描里有多个任务一起排队超时（docs/SEMANTICS.md §3.3 queue_timeout）。
// HTTP API + 讲真实 gRPC 的假 Agent + 手动时钟 + 真实 PostgreSQL。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { orchestration as chains, echo, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** 一个包节点的场景：排队超时 120 秒，在给定的 Agent 上。 */
const waiting = (agent: string) => ({
	default_agent: agent,
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", queue_timeout: 120 },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

/** 开始记录发给数据库的语句文字；`stop` 之后不再记。 */
function recordStatements() {
	const seen: string[] = [];
	const original = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
	const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
		this: pg.Client,
		...args: unknown[]
	) {
		const first = args[0];
		seen.push(typeof first === "string" ? first : ((first as { text?: string }).text ?? ""));
		return original.apply(this, args);
	} as never);
	return { seen, stop: () => spy.mockRestore() };
}

describe("多个任务同时排队超时", () => {
	let clock: ManualClock;
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		clock = new ManualClock();
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("两台 Agent 各占满槽位，各有任务一起排队超时：报错各自写明这台 Agent 上占着槽位的节点，同一台上的任务写的一样", async () => {
		const first = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 1 });
		const second = await FakeAgent.connect(cp.grpcUrl, { name: "agent-b", slots: 1 });
		agents.push(first, second);
		// 同一个场景在两台 Agent 上各占一个槽位：主链的节点在 agent-a，子流程里的节点在 agent-b。
		const holding = await api.orchestrationWith(
			chains(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						spawn("go"),
						{ ...echo("holdA"), agent: "agent-a" },
					],
					[
						{ id: "mon", kind: "subflow_entry", name: "监控", params: [] },
						{ ...echo("holdB"), agent: "agent-b" },
					],
				],
				[["go", "mon"]],
			),
			"占用",
		);
		const holder = await api.triggerOk(holding);
		await first.nextAssign();
		await second.nextAssign();
		const onA = [];
		const onB = [];
		for (let i = 0; i < 3; i++)
			onA.push(await api.triggerOk(await api.orchestrationWith(waiting("agent-a"))));
		for (let i = 0; i < 2; i++)
			onB.push(await api.triggerOk(await api.orchestrationWith(waiting("agent-b"))));

		// 占着槽位的任务一直在心跳续约；排队的任务同一时刻进队，到期也在同一时刻。最后一次推进时记下发出的语句。
		for (let waited = 0; waited < 2 * MINUTE - 20 * SECOND; waited += 20 * SECOND) {
			clock.advance(20 * SECOND);
			await first.heartbeat();
			await second.heartbeat();
		}
		const recording = recordStatements();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			clock.advance(20 * SECOND);
			await eventually(async () => {
				const { rows } = await client.query<{ n: string }>(
					"select count(*) as n from tasks where status = 'failed'",
				);
				expect(Number(rows[0]?.n)).toBe(5);
			});
		} finally {
			recording.stop();
			await client.end();
		}

		const run = `占用（运行 ${holder.slice(0, 8)}）`;
		for (const runId of onA) {
			expect((await api.node(runId, "a")).error?.message).toBe(
				`排队超过 120 秒仍未派发：Agent agent-a 的 1 个槽位都被占着：${run}的节点 holdA`,
			);
		}
		for (const runId of onB) {
			expect((await api.node(runId, "a")).error?.message).toBe(
				`排队超过 120 秒仍未派发：Agent agent-b 的 1 个槽位都被占着：${run}的子流程 监控 里的节点 holdB`,
			);
		}
		// 读占着槽位的任务的语句：按 Agent 分；场景版本的文档两台共用同一份。
		const holdersReads = recording.seen.filter(
			(t) => /from "tasks"/.test(t) && /inner join "orchestrations"/.test(t),
		);
		expect(holdersReads).toHaveLength(2);
		const documentReads = recording.seen.filter(
			(t) => /from "orchestration_versions"/.test(t) && /"document"/.test(t),
		);
		expect(documentReads.length).toBeLessThanOrEqual(1);
	});
});
