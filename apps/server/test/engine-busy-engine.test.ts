// 控制面繁忙时引擎的各条处理：触发、取消、结果、开始和心跳、周期扫描、提交之后的派发，都会结束，不拖住其它处理。
// 模拟别的处理正在改某一行。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { holdRows, type RowHold, within } from "./support/row-hold.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT_MS = 300;
const GRACE_MS = 1500;
const OUTER_MS = LIMIT_MS * 5;
const HANDSHAKE_MS = 3000;

interface Waits {
	lockTimeoutMs: number;
	statementTimeoutMs: number;
	borrowTimeoutMs: number;
}
const DEFAULT_WAITS: Waits = {
	lockTimeoutMs: LIMIT_MS,
	statementTimeoutMs: 5000,
	borrowTimeoutMs: LIMIT_MS,
};

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
	work.then(
		() => undefined,
		(error: unknown) => error,
	);

/** 入口节点 + 若干 stub/echo 包节点串成的单链。 */
function chain(nodes: Array<Record<string, unknown>>): Record<string, unknown> {
	const all: Array<Record<string, unknown>> = [
		{ id: "entry", kind: "entry", params: [] },
		...nodes.map((n) => ({ kind: "package", package: "stub", node: "echo", ...n })),
	];
	return {
		default_agent: "agent-a",
		nodes: all,
		edges: all.slice(1).map((n, i) => ({ from: all[i]?.id, to: n.id, kind: "chain" })),
		packages: { stub: "1.0.0" },
	};
}

describe("控制面繁忙时引擎的各条处理", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let holds: RowHold[] = [];
	const extra: FakeAgent[] = [];

	/** 启动控制面和一台 Agent；换一组参数的用例再调一次（先关掉上一套）。 */
	const boot = async (
		waits: Waits = DEFAULT_WAITS,
		options: { slots?: number; logger?: boolean } = {},
	) => {
		await shutdown();
		cp = await startTestControlPlane({
			engineWaits: waits,
			...(options.logger ? { logger: true } : {}),
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: options.slots ?? 4 });
	};
	const shutdown = async () => {
		for (const hold of holds.splice(0)) await hold.release();
		await Promise.all(extra.splice(0).map((a) => a.disconnect()));
		await agent?.disconnect();
		await cp?.close();
	};

	beforeEach(async () => {
		holds = [];
		await boot();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await shutdown();
	});

	const hold = async (lockSql: string, params: unknown[] = []) => {
		const held = await holdRows(cp.database.url, lockSql, params);
		holds.push(held);
		return held;
	};
	const sql = async (text: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return await client.query(text, params);
		} finally {
			await client.end();
		}
	};
	const count = async (table: string) =>
		Number((await sql(`select count(*) as n from ${table}`)).rows[0].n);
	const statuses = async (runId: string) =>
		Object.fromEntries(
			(await api.run(runId)).chains[0]?.nodes.map((n) => [n.node_id, n.status]) ?? [],
		);
	const taskRows = async (runId: string, node: string) =>
		(
			await sql(
				"select id, attempt, status, error_kind, error_message from tasks where run_id = $1 and node_id = $2 order by attempt",
				[runId, node],
			)
		).rows as Array<{
			id: string;
			attempt: number;
			status: string;
			error_kind: string | null;
			error_message: string | null;
		}>;
	const errorCode = async (res: Response) =>
		((await res.clone().json()) as { error: { code: string } }).error.code;
	const waitingOnLocks = async () =>
		Number(
			(
				await sql(
					"select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
				)
			).rows[0].n,
		);
	/** 之后改任务的事务在提交时报繁忙；`failCommits(false)` 恢复。 */
	const failCommits = async (armed: boolean) => {
		await sql(`create table if not exists commit_fault (armed boolean not null)`);
		await sql(`delete from commit_fault`);
		await sql(`insert into commit_fault values ($1)`, [armed]);
		await sql(`create or replace function commit_fault() returns trigger language plpgsql as $$
			begin
				if exists (select 1 from commit_fault where armed) then
					raise exception 'injected' using errcode = '55P03';
				end if;
				return null;
			end $$`);
		await sql(`drop trigger if exists commit_fault on tasks`);
		await sql(`create constraint trigger commit_fault after update on tasks
			deferrable initially deferred for each row execute function commit_fault()`);
	};

	it("触发遇到繁忙：失败，没有运行和任务；别的触发不受牵连；空闲后成功", async () => {
		const blocked = await api.orchestrationWith(chain([{ id: "a" }]), "blocked");
		const other = await api.orchestrationWith(chain([{ id: "a" }]), "other");
		const held = await hold("select 1 from orchestrations where id = $1 for update", [blocked]);

		const started = Date.now();
		const [first, second] = await within(
			OUTER_MS * 2,
			Promise.all([api.trigger(blocked), api.trigger(other)]),
		);
		expect(first.status).toBe(503);
		expect(await errorCode(first)).toBe("server_busy");
		// 另一个场景的触发照常完成。
		expect(second.status).toBe(201);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		expect(await count("runs")).toBe(1);
		// 这一次触发没有留下任务；别的读取照常。
		expect((await sql("select distinct run_id from tasks")).rows).toHaveLength(1);
		expect((await api.get("/projects/default/sessions")).status).toBe(200);

		await held.release();
		const again = await api.trigger(blocked);
		expect(again.status).toBe(201);
		expect(await count("runs")).toBe(2);
		await eventually(async () =>
			expect((await sql("select distinct run_id from tasks")).rows).toHaveLength(2),
		);
	});

	it("取消遇到繁忙：失败，运行没有变化；空闲后取消得到的是优雅取消", async () => {
		const id = await api.orchestrationWith(chain([{ id: "a" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		const held = await hold("select 1 from runs where id = $1 for update", [runId]);

		const started = Date.now();
		const res = await within(OUTER_MS, api.cancel(runId));
		expect(res.status).toBe(503);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		// 取消没有生效的这段时间里，别的触发照常开始新的运行。
		const other = await api.orchestrationWith(chain([{ id: "a" }]), "other");
		expect((await api.trigger(other)).status).toBe(201);
		const run = (await sql("select cancel_requested_at, cancel_forced_at from runs")).rows[0];
		expect(run.cancel_requested_at).toBeNull();
		expect(run.cancel_forced_at).toBeNull();
		await agent.expectNoCancel();

		await held.release();
		const view = await api.cancelOk(runId);
		expect(view.cancel).toMatchObject({ forced_at: null });
		expect(await agent.nextCancel()).toMatchObject({ taskId: a.taskId, force: false });
		// 新的运行照常分到任务。
		const next = await agent.nextAssign();
		expect(next.taskId).not.toBe(a.taskId);
	});

	it("结果遇到繁忙：流被关闭，任务保持运行、不记节点错误、不消耗重试；空闲后重发成功一次", async () => {
		const id = await api.orchestrationWith(chain([{ id: "a", retries: 3 }, { id: "b" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await agent.started(a);
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runId,
		]);

		const started = Date.now();
		const failure = await within(OUTER_MS * 2, failureOf(agent.succeed(a, { v: 1 })));
		expect(failure).toBeDefined();
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		await eventually(() => expect(agent.ended).toBe(true));
		const during = await taskRows(runId, "a");
		expect(during).toHaveLength(1);
		expect(during[0]).toMatchObject({ attempt: 1, status: "running", error_kind: null });

		await held.release();
		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			slots: 4,
			runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
		});
		extra.push(again);
		expect(again.dispositions[a.taskId]).toBe("continue");
		const ack = await again.succeed(a, { v: 1 });
		expect(ack.taskId).toBe(a.taskId);
		const after = await taskRows(runId, "a");
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({ attempt: 1, status: "success" });
		const b = await again.nextAssign();
		expect(b.nodeId).toBe("b");
		await again.succeed(b);
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
	});

	it("结果保存没有完成：任务以环境错误失败、不重试、Agent 收到 Ack，后面的普通节点跳过，always 节点照常", async () => {
		await boot({ lockTimeoutMs: 5000, statementTimeoutMs: LIMIT_MS, borrowTimeoutMs: LIMIT_MS });
		await sql(`
			create function slow_result() returns trigger language plpgsql as $$
			begin
				perform pg_sleep(1);
				return new;
			end $$;
			create trigger slow_result before update on tasks
				for each row when (new.node_id = 'a' and new.status = 'success') execute function slow_result();
		`);
		const id = await api.orchestrationWith(
			chain([{ id: "a", retries: 3 }, { id: "b" }, { id: "c", always: true }]),
		);
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await agent.started(a);

		const ack = await within(OUTER_MS * 4, agent.succeed(a, { secret: "sentinel-value-9" }));
		expect(ack.taskId).toBe(a.taskId);
		const rows = await taskRows(runId, "a");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ status: "failed", error_kind: "env_error" });
		expect(rows[0]?.error_message ?? "").not.toContain("sentinel-value-9");
		const c = await agent.nextAssign();
		expect(c.nodeId).toBe("c");
		expect(await statuses(runId)).toMatchObject({ a: "failed", b: "skipped" });
		await agent.succeed(c);
		await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
	});

	it("繁忙时开始和心跳上报没有处理：任务保持原样，没有错误扩散；空闲后下一次心跳补成运行", async () => {
		const id = await api.orchestrationWith(chain([{ id: "a" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign({ start: false });
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runId,
		]);

		await within(OUTER_MS * 2, failureOf(agent.started(a)));
		await within(OUTER_MS * 2, failureOf(agent.heartbeat([a])));
		expect((await taskRows(runId, "a"))[0]).toMatchObject({ status: "dispatched" });
		expect((await api.run(runId)).status).toBe("running");

		await held.release();
		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			slots: 4,
			runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
		});
		extra.push(again);
		await again.heartbeat([a]);
		await eventually(async () =>
			expect((await taskRows(runId, "a"))[0]).toMatchObject({ status: "running" }),
		);
	});

	it("繁忙时周期扫描放弃这一轮并退让：退让期内不再重试，空闲后把过期任务判为 Agent 丢失", async () => {
		await boot(DEFAULT_WAITS, { logger: true });
		const failures = vi.spyOn(console, "error").mockImplementation(() => {});
		const sweepFailures = () =>
			failures.mock.calls.filter((call) => String(call[0]).startsWith("sweep failed:")).length;
		const id = await api.orchestrationWith(chain([{ id: "a" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await agent.started(a);
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runId,
		]);

		// 租约过期，第一轮扫描没有做成。
		(cp.clock as ManualClock).advance(60 * 60_000);
		await eventually(() => expect(sweepFailures()).toBe(1), 5000);
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(sweepFailures()).toBe(1);
		expect((await taskRows(runId, "a"))[0]).toMatchObject({ status: "running" });

		await held.release();
		(cp.clock as ManualClock).advance(5000);
		await eventually(async () =>
			expect((await taskRows(runId, "a"))[0]).toMatchObject({
				status: "failed",
				error_kind: "agent_lost",
			}),
		);
		expect(sweepFailures()).toBe(1);
	});

	it("周期扫描碰到繁忙后，隔满一段时间才再扫描", async () => {
		await boot(DEFAULT_WAITS, { logger: true });
		const failures = vi.spyOn(console, "error").mockImplementation(() => {});
		const sweepFailures = () =>
			failures.mock.calls.filter((call) => String(call[0]).startsWith("sweep failed:")).length;
		const id = await api.orchestrationWith(chain([{ id: "a" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await agent.started(a);
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runId,
		]);
		const clock = cp.clock as ManualClock;

		// 租约过期，这一轮扫描没有做成。
		clock.advance(60 * 60_000);
		await eventually(async () => expect(await waitingOnLocks()).toBeGreaterThan(0), 5000);
		clock.advance(1500);
		await eventually(() => expect(sweepFailures()).toBe(1), 5000);

		// 从失败算起时间还不够：不再扫描。
		clock.advance(1000);
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(sweepFailures()).toBe(1);

		// 从失败算起时间够了：再扫描一次，这次成功。
		await held.release();
		clock.advance(1500);
		await eventually(async () =>
			expect((await taskRows(runId, "a"))[0]).toMatchObject({
				status: "failed",
				error_kind: "agent_lost",
			}),
		);
		expect(sweepFailures()).toBe(1);
	});

	it("心跳没有写成功：连续两次没上报才判丢失，只数提交了的心跳", async () => {
		const first = await api.orchestrationWith(chain([{ id: "a" }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "b" }]), "second");
		const runA = await api.triggerOk(first);
		await api.triggerOk(second);
		await agent.nextAssign();
		const b = await agent.nextAssign();

		// 只报 b：这一次提交不成功，不算没上报 a 的第一次。
		await failCommits(true);
		await within(OUTER_MS * 2, failureOf(agent.heartbeat([b])));
		await failCommits(false);
		await agent.heartbeat([b]);
		expect((await taskRows(runA, "a"))[0]).toMatchObject({ status: "running", error_kind: null });

		// 提交成功的第二次没上报：这时才判丢失。
		await agent.heartbeat([b]);
		await eventually(async () =>
			expect((await taskRows(runA, "a"))[0]).toMatchObject({
				status: "failed",
				error_kind: "agent_lost",
			}),
		);
	});

	it("准备好后的第一次心跳没有提交成功：下一次心跳仍是第一次，排队的任务照常派出去", async () => {
		const first = await api.orchestrationWith(chain([{ id: "a" }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "q" }]), "second");
		const runOne = await api.triggerOk(first);
		const a = await agent.nextAssign();
		const hello = {
			name: "agent-a",
			slots: 4,
			runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
		};
		// 重新连上、还没准备好：排队的任务先不派发。
		const again = await FakeAgent.connect(cp.grpcUrl, hello, { preparing: true });
		extra.push(again);
		const runTwo = await api.triggerOk(second);
		await again.expectNoAssign();
		expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" });

		await failCommits(true);
		await within(OUTER_MS * 2, failureOf(again.heartbeat()));
		await again.expectNoAssign();
		expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" });

		await failCommits(false);
		await again.heartbeat();
		const q = await again.nextAssign({ timeoutMs: 5000 });
		expect(q.nodeId).toBe("q");
		expect(await taskRows(runTwo, "q")).toHaveLength(1);
		expect((await taskRows(runOne, "a"))[0]).toMatchObject({ status: "running" });
	});

	it("准备派发时读运行状态碰到繁忙：任务仍在排队，空闲后派出去，只派一次", async () => {
		await publishPackage(cp, "report", "1.0.0", {
			run_summary: {
				outputs: [],
				inputs: {
					properties: { run: { type: "object", "x-sfly-type": "run_state" } },
					required: ["run"],
				},
			},
		});
		const preparing = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-p", slots: 4 },
			{ preparing: true },
		);
		extra.push(preparing);
		const id = await api.orchestrationWith(
			{
				default_agent: "agent-p",
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{
						id: "s",
						kind: "package",
						package: "report",
						node: "run_summary",
						inputs: { run: "${{ run.state }}" },
					},
				],
				edges: [{ from: "entry", to: "s", kind: "chain" }],
				packages: { report: "1.0.0" },
			},
			"summary",
		);
		const runId = await api.triggerOk(id);
		// 运行属于一个会话：读运行状态时要读会话。
		const accounts = new TestAccounts(cp.database.url);
		try {
			const editor = await accounts.user("editor1");
			await accounts.member("default", editor, "editor");
			await accounts.sessionToken(editor, "default");
		} finally {
			await accounts.close();
		}
		await sql("update runs set session_id = (select id from sessions limit 1) where id = $1", [
			runId,
		]);
		expect((await taskRows(runId, "s"))[0]).toMatchObject({ status: "queued" });

		const held = await hold("lock table sessions in access exclusive mode");
		await within(OUTER_MS * 2, preparing.heartbeat());
		await preparing.expectNoAssign();
		expect(await taskRows(runId, "s")).toMatchObject([
			{ attempt: 1, status: "queued", error_kind: null },
		]);

		await held.release();
		const s = await preparing.nextAssign({ timeoutMs: 5000 });
		expect(s.nodeId).toBe("s");
		await preparing.expectNoAssign();
		expect(await taskRows(runId, "s")).toMatchObject([{ attempt: 1, error_kind: null }]);
		expect(
			preparing.received.filter(
				(m) => m.body.case === "assign" && m.body.value.taskId === s.taskId,
			),
		).toHaveLength(1);
	});

	it("提交之后的派发碰到繁忙：事件照常成功，空闲后下一轮把排队的任务派出去", async () => {
		await boot(DEFAULT_WAITS, { slots: 1 });
		const first = await api.orchestrationWith(chain([{ id: "a" }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "q" }]), "second");
		const runOne = await api.triggerOk(first);
		const a = await agent.nextAssign();
		const runTwo = await api.triggerOk(second);
		// 槽位已满，另一个运行的任务排队。
		await eventually(async () =>
			expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" }),
		);
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'q' for update", [
			runTwo,
		]);

		// 任务 a 的结果提交之后，派发碰到繁忙：结果照常确认，派发留到之后。
		const ack = await within(OUTER_MS * 2, agent.succeed(a));
		expect(ack.taskId).toBe(a.taskId);
		await eventually(async () => expect((await api.run(runOne)).status).toBe("success"));
		await agent.expectNoAssign();
		expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" });

		await held.release();
		const q = await agent.nextAssign({ timeoutMs: 5000 });
		expect(q.nodeId).toBe("q");
		expect(await taskRows(runTwo, "q")).toHaveLength(1);
	});

	it("会话令牌的触发和普通用户的触发遇到繁忙时结果一样", async () => {
		const wait = 1000;
		await boot({ lockTimeoutMs: wait, statementTimeoutMs: 5000, borrowTimeoutMs: wait });
		const accounts = new TestAccounts(cp.database.url);
		try {
			const editor = await accounts.user("editor1");
			await accounts.member("default", editor, "editor");
			const sessionHeaders = {
				...bearer(await accounts.sessionToken(editor, "default")),
				"content-type": "application/json",
			};
			const id = await api.orchestrationWith(chain([{ id: "a" }]));
			await hold("select 1 from orchestrations where id = $1 for update", [id]);

			const post = (headers: Record<string, string>) =>
				cp.fetch(`/orchestrations/${id}/runs`, {
					method: "POST",
					headers,
					body: JSON.stringify({ params: {} }),
				});
			const timed = async (headers: Record<string, string>) => {
				const started = Date.now();
				const res = await within(wait * 6, post(headers));
				return { status: res.status, ms: Date.now() - started };
			};
			const user = await timed({ "content-type": "application/json" });
			const session = await timed(sessionHeaders);
			expect(user.status).toBe(503);
			expect(session.status).toBe(503);
			// 会话令牌的触发和普通用户的触发同样结束。
			expect(user.ms).toBeLessThan(wait + GRACE_MS);
			expect(session.ms).toBeLessThan(wait + GRACE_MS);
		} finally {
			await accounts.close();
		}
	});

	it("连续的繁忙不消耗重试：结果被拒、再连上也被拒好几次，任务保持原样；空闲后重发成功一次", async () => {
		const id = await api.orchestrationWith(chain([{ id: "a", retries: 3 }, { id: "b" }]));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runId,
		]);
		const hello = {
			name: "agent-a",
			slots: 4,
			runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
		};

		expect(await within(OUTER_MS * 2, failureOf(agent.succeed(a)))).toBeDefined();
		for (let i = 0; i < 3; i++) {
			// 握手也被拒绝，Agent 手上的任务不动。
			const refused = await within(OUTER_MS * 2, failureOf(FakeAgent.connect(cp.grpcUrl, hello)));
			expect(refused).toBeDefined();
			expect(await taskRows(runId, "a")).toMatchObject([{ attempt: 1, status: "running" }]);
		}
		expect((await taskRows(runId, "a"))[0]?.error_kind).toBeNull();
		// 被拒的这几次里：没有收到 Ack，也没有再派发一次。
		const assignsOf = (who: FakeAgent) =>
			who.received.filter((m) => m.body.case === "assign" && m.body.value.taskId === a.taskId);
		const acksOf = (who: FakeAgent) =>
			who.received.filter((m) => m.body.case === "ack" && m.body.value.taskId === a.taskId);
		expect(acksOf(agent)).toHaveLength(0);
		expect(assignsOf(agent)).toHaveLength(1);

		await held.release();
		const again = await FakeAgent.connect(cp.grpcUrl, hello);
		extra.push(again);
		expect(again.dispositions[a.taskId]).toBe("continue");
		await again.succeed(a);
		expect(acksOf(again)).toHaveLength(1);
		expect(assignsOf(again)).toHaveLength(0);
		expect(await taskRows(runId, "a")).toMatchObject([{ attempt: 1, status: "success" }]);
		expect((await again.nextAssign()).nodeId).toBe("b");
	});

	it("同一台 Agent 上别的任务：一个任务的结果和握手遇到繁忙时，另一个任务不受牵连，再连上后两个都继续", async () => {
		const first = await api.orchestrationWith(chain([{ id: "a", retries: 3 }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "a", retries: 3 }]), "second");
		const runA = await api.triggerOk(first);
		const runB = await api.triggerOk(second);
		const a = await agent.nextAssign();
		const b = await agent.nextAssign();
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'a' for update", [
			runA,
		]);
		const hello = {
			name: "agent-a",
			slots: 4,
			runningTasks: [a, b].map((t) => ({ taskId: t.taskId, attempt: t.attempt, started: true })),
		};

		expect(await within(OUTER_MS * 2, failureOf(agent.succeed(a)))).toBeDefined();
		expect(
			await within(OUTER_MS * 2, failureOf(FakeAgent.connect(cp.grpcUrl, hello))),
		).toBeDefined();
		expect(await taskRows(runB, "a")).toMatchObject([{ attempt: 1, status: "running" }]);

		await held.release();
		const again = await FakeAgent.connect(cp.grpcUrl, hello);
		extra.push(again);
		expect(again.dispositions[a.taskId]).toBe("continue");
		expect(again.dispositions[b.taskId]).toBe("continue");
		await again.succeed(a);
		await again.succeed(b);
		await eventually(async () => {
			expect((await api.run(runA)).status).toBe("success");
			expect((await api.run(runB)).status).toBe("success");
		});
	});

	it("控制面重启后：提交之后没派发成的任务不丢，放开后派发出去，只派一次", async () => {
		await boot(DEFAULT_WAITS, { slots: 1 });
		const first = await api.orchestrationWith(chain([{ id: "a" }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "q" }]), "second");
		await api.triggerOk(first);
		const a = await agent.nextAssign();
		const runTwo = await api.triggerOk(second);
		await eventually(async () =>
			expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" }),
		);
		const held = await hold("select 1 from tasks where run_id = $1 and node_id = 'q' for update", [
			runTwo,
		]);
		await within(OUTER_MS * 2, agent.succeed(a));

		// 没放开就重启，Agent 再连上之后任务照常派发。
		await cp.restart();
		const hello = { name: "agent-a", slots: 1 };
		const during = await within(
			OUTER_MS * 2,
			FakeAgent.connect(cp.grpcUrl, hello).then(
				(connected) => connected,
				() => undefined,
			),
		);
		if (during) {
			extra.push(during);
			await during.expectNoAssign();
		}
		expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" });

		await held.release();
		const live = during ?? (await FakeAgent.connect(cp.grpcUrl, hello));
		if (!during) extra.push(live);
		const q = await live.nextAssign({ timeoutMs: 5000 });
		expect(q.nodeId).toBe("q");
		expect(await taskRows(runTwo, "q")).toMatchObject([{ attempt: 1 }]);
		await live.expectNoAssign();
	});

	it("同一台 Agent 上一个任务的租约过期：重连时它被放弃，另一个任务继续并成功", async () => {
		const first = await api.orchestrationWith(chain([{ id: "a", retries: 3 }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "b" }]), "second");
		const clock = cp.clock as ManualClock;
		const runA = await api.triggerOk(first);
		const a = await agent.nextAssign();
		await agent.started(a);
		clock.advance(20_000);
		const runB = await api.triggerOk(second);
		const b = await agent.nextAssign();
		await agent.started(b);

		// 只有先开始的那个任务过了租约。
		clock.advance(15_000);
		await eventually(async () =>
			expect((await taskRows(runA, "a"))[0]).toMatchObject({
				attempt: 1,
				status: "failed",
				error_kind: "agent_lost",
			}),
		);
		expect((await taskRows(runB, "b"))[0]).toMatchObject({ status: "running" });

		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			slots: 4,
			runningTasks: [a, b].map((t) => ({ taskId: t.taskId, attempt: t.attempt, started: true })),
		});
		extra.push(again);
		expect(again.dispositions[a.taskId]).toBe("abandon");
		expect(again.dispositions[b.taskId]).toBe("continue");
		await again.succeed(b);
		await eventually(async () => expect((await api.run(runB)).status).toBe("success"));
	});

	it("重连的握手遇到繁忙：没有发 Welcome，任务保持原样；放开后连得上", async () => {
		const file = join(tmpdir(), `dev-b-1185-open-${process.pid}.log`);
		vi.stubEnv("SFLY_POOL_IN_TRANSACTION_LOG", file);
		try {
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 3 }]));
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			await agent.started(a);
			const held = await hold(
				"select 1 from tasks where run_id = $1 and node_id = 'a' for update",
				[runId],
			);
			const hello = {
				name: "agent-a",
				slots: 4,
				runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
			};
			writeFileSync(file, "");
			expect(
				await within(OUTER_MS * 2, failureOf(FakeAgent.connect(cp.grpcUrl, hello))),
			).toBeDefined();
			await new Promise((resolve) => setTimeout(resolve, 500));
			// 握手失败时没有重复的数据库操作。
			const opened = readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line.startsWith('{"open"'))
				.map((line) => (JSON.parse(line) as { open: string }).open.split(":")[0] ?? "")
				.filter(
					(site) => site.startsWith("src/agents/agent-hub") || site.startsWith("src/engine/"),
				);
			expect(opened.sort()).toEqual([
				"src/agents/agent-hub.ts",
				"src/agents/agent-hub.ts",
				"src/engine/engine.ts",
			]);
			expect(await taskRows(runId, "a")).toMatchObject([{ attempt: 1, status: "running" }]);

			await held.release();
			const again = await FakeAgent.connect(cp.grpcUrl, hello);
			extra.push(again);
			expect(again.dispositions[a.taskId]).toBe("continue");
		} finally {
			vi.unstubAllEnvs();
			rmSync(file, { force: true });
		}
	});

	it("控制面重启后 Agent 一直没有回来：排队的任务到时间照常失败", async () => {
		await boot(DEFAULT_WAITS, { slots: 1 });
		const first = await api.orchestrationWith(chain([{ id: "a" }]), "first");
		const second = await api.orchestrationWith(chain([{ id: "q", queue_timeout: 60 }]), "second");
		await api.triggerOk(first);
		await agent.nextAssign();
		const runTwo = await api.triggerOk(second);
		await eventually(async () =>
			expect((await taskRows(runTwo, "q"))[0]).toMatchObject({ status: "queued" }),
		);

		await agent.disconnect();
		await cp.restart();
		(cp.clock as ManualClock).advance(61_000);
		await eventually(async () =>
			expect((await taskRows(runTwo, "q"))[0]).toMatchObject({
				status: "failed",
				error_kind: "env_error",
			}),
		);
		expect((await taskRows(runTwo, "q"))[0]?.error_message ?? "").toContain("排队超过 60 秒");
		expect(await taskRows(runTwo, "q")).toHaveLength(1);
	});
});

describe("拿不到数据库连接时引擎的处理", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let lock: RowHold | undefined;
	let saves: Array<Promise<unknown>> = [];
	const extra: FakeAgent[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: DEFAULT_WAITS,
			agentHandshakeTimeoutMs: HANDSHAKE_MS,
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		lock = undefined;
		saves = [];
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
	const waitingOnLocks = async () => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query(
				"select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
			);
			return Number(rows[0].n);
		} finally {
			await client.end();
		}
	};
	const exhaust = async (scenarioId: string) => {
		lock = await holdRows(
			cp.database.url,
			"select 1 from orchestrations where id = $1 for update",
			[scenarioId],
		);
		const document = chain([{ id: "a" }]);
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

	it("拿不到数据库连接时，Agent 的结果失败、不记节点错误、其它事件不受牵连；空闲后重发成功", async () => {
		const other = await FakeAgent.connect(cp.grpcUrl, { name: "agent-b", slots: 4 });
		try {
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 3 }]));
			const second = await api.orchestrationWith(
				{ ...chain([{ id: "a", retries: 3 }]), default_agent: "agent-b" },
				"second",
			);
			const runOne = await api.triggerOk(id);
			const runTwo = await api.triggerOk(second);
			const a = await agent.nextAssign();
			const b = await other.nextAssign();
			await exhaust(id);

			const started = Date.now();
			const [first, again] = await within(
				OUTER_MS * 4,
				Promise.all([failureOf(agent.succeed(a)), failureOf(other.succeed(b))]),
			);
			expect(first).toBeDefined();
			expect(again).toBeDefined();
			// 两个事件前后相接，都在放开之前结束。
			expect(Date.now() - started).toBeLessThan(3 * LIMIT_MS + GRACE_MS);
			for (const [run, node] of [
				[runOne, a],
				[runTwo, b],
			] as const) {
				const rows = (
					await sql(
						"select attempt, status, error_kind from tasks where run_id = $1 and node_id = 'a'",
						[run],
					)
				).rows;
				expect(rows).toEqual([{ attempt: 1, status: "running", error_kind: null }]);
				expect(node.attempt).toBe(1);
			}

			await release();
			const resend = async (name: string, task: { taskId: string; attempt: number }) => {
				const reconnected = await FakeAgent.connect(cp.grpcUrl, {
					name,
					slots: 4,
					runningTasks: [{ taskId: task.taskId, attempt: task.attempt, started: true }],
				});
				extra.push(reconnected);
				await reconnected.succeed(task);
			};
			await resend("agent-a", a);
			await resend("agent-b", b);
			await eventually(async () => {
				expect((await api.run(runOne)).status).toBe("success");
				expect((await api.run(runTwo)).status).toBe("success");
			});
		} finally {
			await other.disconnect();
		}
	});

	it("拿不到数据库连接时，重连的 Agent 连不上、登记不变、没有收到 Welcome；空闲后连得上", async () => {
		// 先连一次再断开，之后用同一份凭据重连。
		const first = await FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 2 });
		await first.disconnect();
		const registered = async () =>
			(await sql("select status, info->>'slots' as slots from agents where name = 'agent-c'")).rows;
		expect(await registered()).toEqual([{ status: "offline", slots: "2" }]);
		const id = await api.orchestrationWith(chain([{ id: "a" }]));
		await exhaust(id);

		const refused = await within(
			HANDSHAKE_MS * 3,
			failureOf(FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 3 })),
		);
		expect(refused).toBeDefined();
		expect(await registered()).toEqual([{ status: "offline", slots: "2" }]);

		await release();
		const joined = await FakeAgent.connect(cp.grpcUrl, { name: "agent-c", slots: 3 });
		extra.push(joined);
		expect(joined.welcome).toBeDefined();
		expect(await registered()).toEqual([{ status: "online", slots: "3" }]);
	});
});
