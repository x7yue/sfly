// 拿不到数据库连接时引擎入口的处理：取消、触发和 Agent 上线都会结束，之后恢复；触发在等待时别的读取照常完成。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../src/actor.js";
import { isBorrowTimeout } from "../src/db/engine-waits.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { holdRows, type RowHold, within } from "./support/row-hold.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT_MS = 300;
const GRACE_MS = 1500;
const OUTER_MS = LIMIT_MS * 5;
const WAITS = { lockTimeoutMs: LIMIT_MS, statementTimeoutMs: 5000, borrowTimeoutMs: LIMIT_MS };
const ACTOR: Actor = { name: "tester", via: null, userId: null, token: null, sessionId: null };

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
	work.then(
		() => undefined,
		(error: unknown) => error,
	);

/** 入口节点 + 一个 stub 包节点。 */
function single(id: string, node = "echo", pkg = "stub"): Record<string, unknown> {
	return {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id, kind: "package", package: pkg, node },
		],
		edges: [{ from: "entry", to: id, kind: "chain" }],
		packages: { [pkg]: "1.0.0" },
	};
}

describe("拿不到数据库连接时引擎入口的处理", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let lock: RowHold | undefined;
	let saves: Array<Promise<unknown>> = [];
	const extra: FakeAgent[] = [];
	/** 上线处理开始之前等它：`undefined` 时不等。 */
	let gate: Promise<void> | undefined;
	let onlineEnds: string[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: WAITS,
			dispatchHooks: {
				beforeOnline: async (who) => {
					if (who.name === "agent-c") await gate;
				},
				afterOnline: (who) => {
					onlineEnds.push(who.name);
				},
			},
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await publishPackage(cp, "bench", "1.0.0", {
			load: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		lock = undefined;
		saves = [];
		gate = undefined;
		onlineEnds = [];
	});
	afterEach(async () => {
		await lock?.release();
		await Promise.allSettled(saves);
		await Promise.all(extra.splice(0).map((a) => a.disconnect()));
		await agent.disconnect();
		await cp.close();
	});

	const sql = async (text: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return await client.query(text, params);
		} finally {
			await client.end();
		}
	};
	const waitingOnLocks = async () =>
		Number(
			(
				await sql(
					"select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
				)
			).rows[0].n,
		);
	/** 让数据库连接都在忙。 */
	const exhaust = async (scenarioId: string) => {
		lock = await holdRows(
			cp.database.url,
			"select 1 from orchestrations where id = $1 for update",
			[scenarioId],
		);
		const document = single("a");
		saves = Array.from({ length: 14 }, () =>
			api.post(`/orchestrations/${scenarioId}/versions`, { base_version: 1, document }),
		);
		await eventually(async () => expect(await waitingOnLocks()).toBe(10), 10_000);
	};
	const release = async () => {
		await lock?.release();
		lock = undefined;
		await Promise.allSettled(saves);
	};
	const runRow = async (runId: string) =>
		(await sql("select cancel_requested_at, cancel_forced_at from runs where id = $1", [runId]))
			.rows[0];

	it("取消和触发都失败、没有任何变化；空闲后取消生效，新的运行照常推进", async () => {
		const id = await api.orchestrationWith(single("a"));
		const other = await api.orchestrationWith(single("a"), "other");
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await exhaust(id);

		const started = Date.now();
		const cancelFailure = await within(
			OUTER_MS * 2,
			failureOf(cp.current.engine.cancel(runId, ACTOR)),
		);
		const triggerFailure = await within(
			OUTER_MS * 2,
			failureOf(cp.current.engine.trigger(other, { params: {} }, ACTOR)),
		);
		expect(isBorrowTimeout(cancelFailure)).toBe(true);
		expect(isBorrowTimeout(triggerFailure)).toBe(true);
		// 前后相接，都在放开之前结束。
		expect(Date.now() - started).toBeLessThan(4 * LIMIT_MS + GRACE_MS);
		expect(await runRow(runId)).toEqual({ cancel_requested_at: null, cancel_forced_at: null });
		expect(Number((await sql("select count(*) as n from runs")).rows[0].n)).toBe(1);
		await agent.expectNoCancel();

		await release();
		expect(await cp.current.engine.cancel(runId, ACTOR)).toMatchObject({ ok: true, force: false });
		expect(await agent.nextCancel()).toMatchObject({ taskId: a.taskId, force: false });
		expect((await runRow(runId)).cancel_requested_at).not.toBeNull();
		expect(await cp.current.engine.trigger(other, { params: {} }, ACTOR)).toMatchObject({
			ok: true,
		});
		const next = await agent.nextAssign();
		expect(next.taskId).not.toBe(a.taskId);
		await agent.cancelled(a);
		await eventually(async () => expect((await api.run(runId)).status).toBe("cancelled"));
	});

	it("指标的写入只是排队、不失败；空闲后写入，能查到这次上报的点", async () => {
		const id = await api.orchestrationWith(single("a", "load", "bench"));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		const second = await api.orchestrationWith(single("a"), "second");
		const nowS = Math.floor(cp.clock.now().getTime() / 1000);
		agent.metrics(a, [{ name: "tps", timeUnixS: BigInt(nowS), value: 5, min: 5, max: 5 }]);
		// 心跳排在指标后面：它处理完，指标已经收下。
		await agent.heartbeat([a]);
		const written = async () =>
			(
				await sql(
					"select coalesce(sum(points), 0)::int as n, max(last) as last from metric_segments where run_id = $1",
					[runId],
				)
			).rows[0];
		expect(await written()).toMatchObject({ n: 0 });
		await exhaust(second);

		(cp.clock as ManualClock).advance(11_000);
		await new Promise((resolve) => setTimeout(resolve, 3 * LIMIT_MS));
		expect(await written()).toMatchObject({ n: 0 });

		await release();
		await eventually(async () => expect(await written()).toMatchObject({ n: 1, last: 5 }), 10_000);
	});

	it("上线处理拿不到数据库连接：没有发 Welcome、流结束；空闲后同一身份连得上", async () => {
		// 先连一次再断开，之后用同一份凭据重连。
		await (await FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 2 })).disconnect();
		onlineEnds = [];
		let open!: () => void;
		gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const attempt = FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 3 }).then(
			(connected) => {
				extra.push(connected);
				return undefined;
			},
			(error: unknown) => error,
		);
		const registered = async () =>
			(await sql("select status, info->>'slots' as slots from agents where name = 'agent-c'")).rows;
		// 登记已经完成、上线处理还没开始。
		await eventually(async () =>
			expect(await registered()).toEqual([{ status: "online", slots: "3" }]),
		);
		expect(onlineEnds).toEqual([]);
		await exhaust(await api.orchestrationWith(single("a")));

		const started = Date.now();
		open();
		const refused = await within(OUTER_MS * 4, attempt);
		expect(refused).toBeDefined();
		expect(onlineEnds).toEqual(["agent-c"]);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);

		await release();
		const joined = await FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 3 });
		extra.push(joined);
		expect(joined.welcome).toBeDefined();
		expect(await registered()).toEqual([{ status: "online", slots: "3" }]);
	});
});

describe("触发在等待时别的读取", () => {
	let cp: TestControlPlane;

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: 3000, statementTimeoutMs: 5000, borrowTimeoutMs: LIMIT_MS },
		});
	});
	afterEach(async () => {
		await cp.close();
	});

	it("触发还在等待时，独立的读取已经完成", async () => {
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		const online = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		const id = await api.orchestrationWith(single("a"));
		const held = await holdRows(
			cp.database.url,
			"select 1 from orchestrations where id = $1 for update",
			[id],
		);
		try {
			let settled = false;
			const trigger = api.trigger(id).finally(() => {
				settled = true;
			});
			await eventually(async () => {
				const client = new pg.Client({ connectionString: cp.database.url });
				await client.connect();
				try {
					const { rows } = await client.query(
						"select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
					);
					expect(Number(rows[0].n)).toBeGreaterThan(0);
				} finally {
					await client.end();
				}
			}, 5000);

			expect((await api.get("/projects/default/sessions")).status).toBe(200);
			expect(settled).toBe(false);

			await held.release();
			expect((await trigger).status).toBe(201);
		} finally {
			await held.release();
			await online.disconnect();
		}
	});
});
