// 切入点 A：Agent 断线、排队超时与控制面重启恢复（docs/SEMANTICS.md §3.3、docs/ARCHITECTURE.md §6.1）。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL；时间只由手动时钟推进，不做真实等待。
import { TaskAction } from "@sfly/proto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient, type RunView } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, ErrorKind, FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** 控制面默认的任务租约：30 秒（Agent 每 10 秒心跳一次）。 */
const LEASE = 30 * SECOND;

type Node = Record<string, unknown> & { id: string };

/** 由若干条链组成的编排（第一个节点是起点）；没写 kind 的是 stub/echo 包节点。 */
function orchestration(chains: Node[][], dispatch: Array<[string, string]> = []) {
	const nodes = chains.map((c) =>
		c.map((n) => (n.kind ? n : { kind: "package", package: "stub", node: "echo", ...n })),
	);
	return {
		default_agent: "agent-a",
		nodes: nodes.flat(),
		edges: [
			...nodes.flatMap((c) =>
				c.slice(1).map((n, i) => ({ from: c[i]?.id, to: n.id, kind: "chain" })),
			),
			...dispatch.map(([from, to]) => ({ from, to, kind: "dispatch" })),
		],
		packages: { stub: "1.0.0" },
	};
}

/** 入口节点 + 若干节点串成的单链。 */
const chain = (nodes: Node[]) =>
	orchestration([[{ id: "entry", kind: "entry", params: [] }, ...nodes]]);

const statuses = (run: RunView, chainIndex = 0) =>
	Object.fromEntries(run.chains[chainIndex]?.nodes.map((n) => [n.node_id, n.status]) ?? []);

/** Agent 按顺序收到的 Welcome、派发和取消指令：真实 Agent 在一条有序的流上逐条处理它们。 */
const orders = (agent: FakeAgent) =>
	agent.received.flatMap(({ body }) => {
		if (body.case === "welcome") return [["welcome"]];
		if (body.case === "assign") return [["assign", body.value.taskId, body.value.attempt]];
		if (body.case === "cancel") {
			return [["cancel", body.value.taskId, body.value.attempt, body.value.force]];
		}
		return [];
	});

describe("Agent 断线、排队超时与重启恢复", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		// 虚拟定时器（#419）：`await clock.advance(…)` 返回时，这段时间里到期的扫描和它们触发的写入都做完了。
		clock = new ManualClock(undefined, { timers: "virtual" });
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const connect = async (
		name: string,
		extra: { slots?: number; running?: AssignedTask[] } = {},
	) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, {
			name,
			slots: extra.slots ?? 4,
			runningTasks: (extra.running ?? []).map((t) => ({ taskId: t.taskId, attempt: t.attempt })),
		});
		agents.push(agent);
		return agent;
	};
	const disconnect = async (agent: FakeAgent) => {
		agents.splice(agents.indexOf(agent), 1);
		await agent.disconnect();
	};
	const statusesOf = async (runId: string) => statuses(await api.run(runId));

	describe("租约与断线重试", () => {
		it("心跳为运行中的任务续约；Agent 断线后租约过期，任务以 agent_lost 失败并派回同一个 Agent", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }, { id: "b" }]));
			const runId = await api.triggerOk(id);
			const first = await agent.nextAssign();

			// 有心跳时，运行超过一个租约也不会过期。
			await clock.advance(LEASE - SECOND);
			await agent.heartbeat();
			await clock.advance(LEASE - SECOND);
			await agent.heartbeat();
			await agent.expectNoAssign(150);
			expect(await statusesOf(runId)).toMatchObject({ a: "running" });

			await disconnect(agent);
			// 推进到租约到期前一秒：窗口末尾的那次扫描已经跑过（虚拟定时器），没有判失联。
			await clock.advance(LEASE - SECOND);
			expect(await statusesOf(runId)).toMatchObject({ a: "running" });

			await clock.advance(SECOND);
			// 到期的这一秒窗口末尾扫描已经跑过：旧尝试判了 agent_lost，重试已经排回队列。
			const retried = await api.node(runId, "a");
			expect(retried.attempts.map((t) => [t.attempt, t.status, t.error?.kind])).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", undefined],
			]);
			expect(retried.attempts[1]?.agent).toBe("agent-a");

			const back = await connect("agent-a");
			const retry = await back.nextAssign();
			expect(retry).toMatchObject({ nodeId: "a", attempt: 2 });
			expect(retry.taskId).not.toBe(first.taskId);
			await back.succeed(retry);
			expect((await back.nextAssign()).nodeId).toBe("b");
		});

		it("重试用尽后 agent_lost 是最终失败：普通节点跳过，always 节点照常执行", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(
				chain([{ id: "a" }, { id: "b" }, { id: "c", always: true }]),
			);
			const runId = await api.triggerOk(id);
			await agent.nextAssign();
			await disconnect(agent);

			await clock.advance(LEASE);
			// 租约到期的窗口末尾扫描已经跑过：a 判了 agent_lost，重试排回队列，后面的节点跳过。
			expect(await statusesOf(runId)).toMatchObject({
				a: "failed",
				b: "skipped",
				c: "queued",
			});
			const back = await connect("agent-a");
			await back.succeed(await back.nextAssign());
			const run = await api.run(runId);
			expect(run.status).toBe("failed");
			expect((await api.node(runId, "a")).error?.kind).toBe("agent_lost");
		});

		/**
		 * 断线之后推进到租约到期前一秒：任务还是 dispatched，没有被判失联。只靠「推进满一个租约之后
		 * 失败了」分不出「断线就立即判」和「等满一个租约才判」；有这一步才分得出（#508）。
		 * 扫描每 20 毫秒跑一次（test-control-plane.ts 的 sweepIntervalMs），等 150 毫秒它跑过好几次。
		 */
		const stillPreparingJustBeforeTheLeaseEnds = async (runId: string) => {
			// 推进到租约到期前一秒：窗口末尾的那次扫描已经跑过（虚拟定时器），任务还是 dispatched。
			await clock.advance(LEASE - SECOND);
			const a = await api.node(runId, "a");
			expect(a.attempts.map((t) => [t.attempt, t.status, t.error?.kind])).toEqual([
				[1, "dispatched", undefined],
			]);
		};

		// 任务派发出去之后 Agent 还没报「任务已开始」（任务停在「准备中」，状态 dispatched）就断线：
		// 租约扫描对「准备中」和「执行中」的任务一视同仁（dispatch-protocol.ts 的 ON_AGENT，模型里的 OnAgent），
		// 一个租约内没回来就是 agent_lost（#508）。上面两个用例都是任务已经开始之后才断线。
		it("任务停在「准备中」时 Agent 断线，一个租约内没回来：agent_lost，按重试配置派回同一个 Agent", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }, { id: "b" }]));
			const runId = await api.triggerOk(id);
			const first = await agent.nextAssign({ start: false });
			expect((await api.node(runId, "a")).attempts.map((t) => t.status)).toEqual(["dispatched"]);

			await disconnect(agent);
			await stillPreparingJustBeforeTheLeaseEnds(runId);
			await clock.advance(SECOND);
			// 到期的这一秒窗口末尾扫描已经跑过：旧尝试判了 agent_lost，重试已经排回队列。
			const retried = await api.node(runId, "a");
			expect(retried.attempts.map((t) => [t.attempt, t.status, t.error?.kind])).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", undefined],
			]);
			expect(retried.attempts[1]?.agent).toBe("agent-a");

			const back = await connect("agent-a");
			const retry = await back.nextAssign();
			expect(retry).toMatchObject({ nodeId: "a", attempt: 2 });
			expect(retry.taskId).not.toBe(first.taskId);
			await back.succeed(retry);
			expect((await back.nextAssign()).nodeId).toBe("b");
		});

		it("任务停在「准备中」时 Agent 断线，重试用尽：agent_lost 是最终失败，普通节点跳过，always 节点照常执行", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(
				chain([{ id: "a" }, { id: "b" }, { id: "c", always: true }]),
			);
			const runId = await api.triggerOk(id);
			await agent.nextAssign({ start: false });
			await disconnect(agent);

			await stillPreparingJustBeforeTheLeaseEnds(runId);
			await clock.advance(SECOND);
			// 到期的这一秒窗口末尾扫描已经跑过：a 判了 agent_lost，b 跳过，always 的 c 进队列。
			expect(await statusesOf(runId)).toMatchObject({
				a: "failed",
				b: "skipped",
				c: "queued",
			});
			const a = await api.node(runId, "a");
			expect(a.attempts.map((t) => [t.attempt, t.status, t.error?.kind])).toEqual([
				[1, "failed", "agent_lost"],
			]);
			expect(a.error?.kind).toBe("agent_lost");

			const back = await connect("agent-a");
			const c = await back.nextAssign();
			expect(c.nodeId).toBe("c");
			await back.succeed(c);
			expect((await api.run(runId)).status).toBe("failed");
		});

		it("Agent 离线时优雅取消的任务在租约过期后记为 cancelled，always 节点继续执行", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(
				chain([{ id: "a", retries: 3 }, { id: "b" }, { id: "c", always: true }]),
			);
			const runId = await api.triggerOk(id);
			await agent.nextAssign();
			await disconnect(agent);
			await api.cancelOk(runId);

			await clock.advance(LEASE);
			// 租约到期的窗口末尾扫描已经跑过：离线的任务记为 cancelled，always 的 c 照常进队列。
			expect(await statusesOf(runId)).toMatchObject({
				a: "cancelled",
				b: "cancelled",
				c: "queued",
			});
			const back = await connect("agent-a");
			const c = await back.nextAssign();
			expect(c.nodeId).toBe("c");
			await back.succeed(c);
			expect((await api.run(runId)).status).toBe("cancelled");
		});

		it("Agent 在线时租约过期（例如派发消息晚到）：先强制取消旧尝试，再派发新尝试", async () => {
			const agent = await connect("agent-a");
			const runId = await api.triggerOk(
				await api.orchestrationWith(chain([{ id: "a", retries: 1 }])),
			);
			const first = await agent.nextAssign({ start: false });
			await clock.advance(LEASE);
			const retry = await agent.nextAssign();
			expect(orders(agent)).toEqual([
				["welcome"],
				["assign", first.taskId, 1],
				["cancel", first.taskId, 1, true],
				["assign", retry.taskId, 2],
			]);
			// 被杀掉的旧尝试上报的结果被忽略。
			await agent.cancelled(first);
			await agent.succeed(retry);
			expect((await api.node(runId, "a")).attempts.map((t) => [t.status, t.error?.kind])).toEqual([
				["failed", "agent_lost"],
				["success", undefined],
			]);
		});
	});

	describe("重连后的处置", () => {
		it("Welcome 告诉 Agent 心跳间隔（租约的三分之一）", async () => {
			const agent = await connect("agent-a");
			expect(agent.welcome.heartbeatIntervalMs).toBe(LEASE / 3);
			expect(agent.welcome.dispositions).toEqual([]);
		});

		it("Hello 上报的运行中任务：控制面仍在等的继续，结果照常生效；不认识的放弃", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a" }, { id: "b" }]));
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			await disconnect(agent);

			const unknown = { ...a, taskId: "11111111-1111-4111-8111-111111111111" };
			const stale = { ...a, attempt: 7 };
			const back = await connect("agent-a", { running: [a, unknown, stale] });
			expect(back.welcome.dispositions).toHaveLength(3);
			expect(back.dispositions[unknown.taskId]).toBe("abandon");
			expect(
				back.welcome.dispositions
					.filter((d) => d.taskId === a.taskId)
					.map((d) => [d.attempt, d.action]),
			).toEqual([
				[1, TaskAction.CONTINUE],
				[7, TaskAction.ABANDON],
			]);
			expect(await statusesOf(runId)).toMatchObject({ a: "running" });

			// 重连续约了租约：从重连时起一个租约内都不会过期。
			await clock.advance(LEASE - SECOND);
			await back.succeed(a);
			expect((await back.nextAssign()).nodeId).toBe("b");
			expect((await api.node(runId, "a")).attempts).toHaveLength(1);
		});

		it("控制面认为在运行、但 Hello 里没有的任务立即以 agent_lost 失败并重试（例如 Agent 重启过）", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }]));
			const runId = await api.triggerOk(id);
			await agent.nextAssign();
			await disconnect(agent);

			const back = await connect("agent-a");
			const retry = await back.nextAssign();
			expect(retry).toMatchObject({ nodeId: "a", attempt: 2 });
			const a = await api.node(runId, "a");
			expect(a.attempts[0]).toMatchObject({ status: "failed", error: { kind: "agent_lost" } });
			// Agent 握手时第一条消息必须是 Welcome；它没上报的任务不用取消。
			expect(orders(back)).toEqual([["welcome"], ["assign", retry.taskId, 2]]);
			await back.succeed(retry);
			expect((await api.run(runId)).status).toBe("success");
		});

		it("租约过期并已重试后才重连：旧尝试放弃，它后来的结果被忽略，新尝试照常派发", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }, { id: "b" }]));
			const runId = await api.triggerOk(id);
			const old = await agent.nextAssign();
			await disconnect(agent);
			await clock.advance(LEASE);
			// 租约到期的窗口末尾扫描已经跑过：旧尝试判了 agent_lost，重试排回队列。
			expect((await api.node(runId, "a")).attempts.map((t) => t.status)).toEqual([
				"failed",
				"queued",
			]);

			const back = await connect("agent-a", { running: [old] });
			expect(back.dispositions).toEqual({ [old.taskId]: "abandon" });
			const retry = await back.nextAssign();
			expect(retry.attempt).toBe(2);
			await back.succeed(old, { v: "stale" });
			await back.expectNoAssign();
			await back.succeed(retry, { v: "fresh" });
			expect((await back.nextAssign()).nodeId).toBe("b");
			expect((await api.node(runId, "a")).outputs).toEqual({ v: "fresh" });
		});
	});

	describe("控制面重启恢复", () => {
		/** 模拟控制面崩溃重启：Agent 的连接断开，控制面在同一个数据库上重新启动。 */
		const restart = async (downtimeMs = 0) => {
			await Promise.all(agents.splice(0).map((a) => a.disconnect()));
			await cp.restart(() => clock.advance(downtimeMs));
		};

		it("运行中的任务：停机再久也给 Agent 一个租约的时间重连，重连后继续，结果照常推进链", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a" }, { id: "b" }]));
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			// 停机期间时间走过了租约。
			await restart(5 * MINUTE);
			// 重启后已经跑过一轮扫描（虚拟定时器在窗口末尾跑），任务仍然在：重启会给在跑的任务一个完整的租约。
			await clock.advance(SECOND);
			expect(await statusesOf(runId)).toMatchObject({ a: "running" });

			const back = await connect("agent-a", { running: [a] });
			expect(back.dispositions).toEqual({ [a.taskId]: "continue" });
			await back.succeed(a, { v: 1 });
			const b = await back.nextAssign();
			expect(b.nodeId).toBe("b");
			await back.succeed(b);
			expect((await api.run(runId)).status).toBe("success");
		});

		it("运行中的任务：Agent 重启后不在线，重启后一个租约内没回来就是 agent_lost", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a" }]));
			const runId = await api.triggerOk(id);
			await agent.nextAssign();
			await restart();
			await clock.advance(LEASE);
			// 重启后的第一次扫描在这个窗口末尾跑过：没回来的任务判了 agent_lost。
			expect((await api.run(runId)).status).toBe("failed");
			expect((await api.node(runId, "a")).error?.kind).toBe("agent_lost");
		});

		it("排队中的任务：重启后 Agent 上线就派发", async () => {
			await disconnect(await connect("agent-b"));
			const id = await api.orchestrationWith(chain([{ id: "a", agent: "agent-b" }]));
			const runId = await api.triggerOk(id);
			await restart();
			expect(await statusesOf(runId)).toMatchObject({ a: "queued" });

			const b = await connect("agent-b");
			const a = await b.nextAssign();
			expect(a.nodeId).toBe("a");
			await b.succeed(a);
			expect((await api.run(runId)).status).toBe("success");
		});

		it("子流程实例和任务不会因为重启而重复创建", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, { id: "s", kind: "async" }, { id: "m" }],
						[
							{ id: "sub", kind: "subflow_entry", name: "sub", params: [] },
							{ id: "x" },
							{ id: "y" },
						],
					],
					[["s", "sub"]],
				),
			);
			const runId = await api.triggerOk(id);
			const first = [await agent.nextAssign(), await agent.nextAssign()];
			expect(first.map((t) => t.nodeId).sort()).toEqual(["m", "x"]);
			const before = await api.run(runId);
			expect(before.chains).toHaveLength(2);

			await restart();
			const back = await connect("agent-a", { running: first });
			await back.expectNoAssign();
			for (const task of first) await back.succeed(task);
			const y = await back.nextAssign();
			expect(y.nodeId).toBe("y");
			await back.succeed(y);
			await back.expectNoAssign();

			const run = await api.run(runId);
			expect(run.status).toBe("success");
			expect(run.chains.map((c) => c.id)).toEqual(before.chains.map((c) => c.id));
			for (const c of run.chains) {
				for (const n of c.nodes) expect(n.attempts, `${c.chain_id}/${n.node_id}`).toHaveLength(1);
			}
			expect(statuses(run, 1)).toEqual({ sub: "success", x: "success", y: "success" });
		});

		it("结果重复上报是幂等的：重启前已处理的结果重报只回 Ack，不会再次推进链", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a" }, { id: "b" }, { id: "c" }]));
			const runId = await api.triggerOk(id);
			const a = await agent.nextAssign();
			await agent.succeed(a, { v: "first" });
			const b = await agent.nextAssign();
			await restart();

			// Agent 没收到 a 的 Ack（例如控制面在发送 Ack 前崩溃），重连后把 a 和 b 都报为手上的任务。
			const back = await connect("agent-a", { running: [a, b] });
			expect(back.dispositions).toEqual({ [a.taskId]: "abandon", [b.taskId]: "continue" });
			await back.succeed(a, { v: "again" });
			await back.succeed(a, { v: "again" });
			await back.expectNoAssign();
			await back.succeed(b);
			await back.succeed(b);
			const c = await back.nextAssign();
			expect(c.nodeId).toBe("c");
			await back.expectNoAssign();
			await back.succeed(c);

			const run = await api.run(runId);
			expect(run.status).toBe("success");
			expect((await api.node(runId, "a")).outputs).toEqual({ v: "first" });
			for (const n of run.chains[0]?.nodes ?? []) expect(n.attempts).toHaveLength(1);
		});
	});

	describe("排队超时", () => {
		it("目标 Agent 不在线时任务保持 queued，超过 queue_timeout 后以 env_error 失败且不重试", async () => {
			await disconnect(await connect("agent-b"));
			const always = await connect("agent-a");
			const id = await api.orchestrationWith(
				chain([
					{ id: "a", agent: "agent-b", queue_timeout: 120, retries: 2 },
					{ id: "b" },
					{ id: "c", always: true },
				]),
			);
			const runId = await api.triggerOk(id);

			await clock.advance(2 * MINUTE - SECOND);
			await always.expectNoAssign(150);
			expect(await statusesOf(runId)).toMatchObject({ a: "queued" });

			await clock.advance(SECOND);
			const c = await always.nextAssign();
			expect(c.nodeId).toBe("c");
			const a = await api.node(runId, "a");
			expect(a.status).toBe("failed");
			expect(a.error?.kind).toBe("env_error");
			expect(a.error?.message).toContain("agent-b");
			expect(a.attempts).toHaveLength(1);
			expect(await statusesOf(runId)).toMatchObject({ b: "skipped", c: "running" });

			// Agent 之后上线也不会收到这个任务。
			const late = await connect("agent-b");
			await late.expectNoAssign();
			await always.succeed(c);
			expect((await api.run(runId)).status).toBe("failed");
		});

		it("默认排队超时是 10 分钟", async () => {
			await disconnect(await connect("agent-a"));
			const id = await api.orchestrationWith(chain([{ id: "a" }]));
			const runId = await api.triggerOk(id);
			await clock.advance(10 * MINUTE - SECOND);
			expect(await statusesOf(runId)).toMatchObject({ a: "queued" });
			await clock.advance(SECOND);
			// 排队满 10 分钟的这一秒窗口末尾扫描已经跑过：排队超时，运行失败。
			expect((await api.run(runId)).status).toBe("failed");
			expect((await api.node(runId, "a")).error?.kind).toBe("env_error");
		});

		it("Agent 在线但没有空闲槽位时同样排队，超时后 env_error，报错写明槽位数和占着槽位的是哪次运行的哪个节点（#475）；重试的尝试从重新排队时计时", async () => {
			const agent = await connect("agent-a", { slots: 1 });
			const busyId = await api.orchestrationWith(chain([{ id: "busy" }]), "压测");
			const waitId = await api.orchestrationWith(chain([{ id: "w", queue_timeout: 20 }]));
			const busyRun = await api.triggerOk(busyId);
			const busy = await agent.nextAssign();
			const waitRun = await api.triggerOk(waitId);
			expect(await statusesOf(waitRun)).toMatchObject({ w: "queued" });

			await clock.advance(20 * SECOND);
			// 排队满 20 秒的这一刻窗口末尾扫描已经跑过：排队超时，运行失败。
			expect((await api.run(waitRun)).status).toBe("failed");
			expect((await api.node(waitRun, "w")).error).toMatchObject({
				kind: "env_error",
				message: `排队超过 20 秒仍未派发：Agent agent-a 的 1 个槽位都被占着：压测（运行 ${busyRun.slice(0, 8)}）的节点 busy`,
			});
			expect(await statusesOf(busyRun)).toMatchObject({ busy: "running" });
			await agent.expectNoAssign();
			await agent.succeed(busy);

			// 重试：attempt 2 在失败时重新排队，排队超时从那时开始算。
			const retryId = await api.orchestrationWith(
				chain([{ id: "r", retries: 1, queue_timeout: 20 }]),
			);
			const retryRun = await api.triggerOk(retryId);
			const first = await agent.nextAssign();
			const blocker = await api.triggerOk(busyId);
			await clock.advance(15 * SECOND);
			await agent.fail(first);
			const blocking = await agent.nextAssign();
			expect(blocking.runId).toBe(blocker);
			await clock.advance(15 * SECOND);
			await agent.heartbeat();
			expect((await api.node(retryRun, "r")).attempts.map((t) => t.status)).toEqual([
				"failed",
				"queued",
			]);
			await clock.advance(5 * SECOND);
			// 重排后满 20 秒的这一刻窗口末尾扫描已经跑过：重试的尝试排队超时。
			expect((await api.run(retryRun)).status).toBe("failed");
			expect((await api.node(retryRun, "r")).error?.kind).toBe("env_error");
		});
	});

	describe("派发阶段（TaskStarted）与心跳上报的任务", () => {
		it("派发后处于 dispatched，Agent 上报 TaskStarted 后才是 running，耗时从这时起算", async () => {
			const agent = await connect("agent-a");
			const runId = await api.triggerOk(await api.orchestrationWith(chain([{ id: "a" }])));
			const task = await agent.nextAssign({ start: false });
			let a = await api.node(runId, "a");
			expect(a.status).toBe("dispatched");
			expect(a.attempts[0]?.started_at).toBeNull();

			// 下载、安装节点包花了 40 秒：期间心跳照常续约，不算执行时间。
			await clock.advance(20 * SECOND);
			await agent.heartbeat();
			await clock.advance(20 * SECOND);
			await agent.heartbeat();
			await agent.started(task);
			a = await api.node(runId, "a");
			expect(a.status).toBe("running");
			expect(a.attempts[0]?.started_at).toBe("2026-01-01T00:00:40.000Z");

			// 别的 Agent、别的尝试上报的 TaskStarted 被忽略。
			const other = await connect("agent-b");
			await other.started(task);
			await agent.started({ taskId: task.taskId, attempt: 2 });
			expect((await api.node(runId, "a")).attempts[0]?.started_at).toBe("2026-01-01T00:00:40.000Z");

			await agent.succeed(task, { v: 1 });
			expect((await api.run(runId)).status).toBe("success");
		});

		it("派发阶段失败（安装失败）的任务没有开始时间", async () => {
			const agent = await connect("agent-a");
			const runId = await api.triggerOk(await api.orchestrationWith(chain([{ id: "a" }])));
			const task = await agent.nextAssign({ start: false });
			await agent.fail(task, "安装失败", ErrorKind.ENV_ERROR);
			const a = await api.node(runId, "a");
			expect(a).toMatchObject({ status: "failed", error: { kind: "env_error" } });
			expect(a.attempts[0]?.started_at).toBeNull();
		});

		it("心跳只为上报的任务续约：连续两次心跳都没有上报的任务以 agent_lost 失败", async () => {
			const agent = await connect("agent-a");
			const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }]));
			const kept = await api.triggerOk(id);
			const lost = await api.triggerOk(id);
			const first = await agent.nextAssign();
			const second = await agent.nextAssign();
			const keptTask = first.runId === kept ? first : second;

			// 第一次没上报可能是心跳与派发消息在路上交错，先不处理。
			await agent.heartbeat([keptTask]);
			expect((await api.node(lost, "a")).status).toBe("running");
			await agent.heartbeat([keptTask]);
			const failed = await api.node(lost, "a");
			expect(failed.attempts[0]).toMatchObject({ status: "failed", error: { kind: "agent_lost" } });
			expect(failed.attempts[0]?.error?.message).toContain("连续两次心跳都没有上报这个任务");
			// 按重试配置派回同一个 Agent。
			expect(await agent.nextAssign()).toMatchObject({ taskId: expect.any(String), attempt: 2 });
			expect((await api.node(kept, "a")).status).toBe("running");
		});

		it("连续两次心跳都没有上报的任务（派发消息晚到）：先强制取消，再派发新尝试", async () => {
			const agent = await connect("agent-a");
			await api.triggerOk(await api.orchestrationWith(chain([{ id: "a", retries: 1 }])));
			const first = await agent.nextAssign({ start: false });
			await agent.heartbeat([]);
			await agent.heartbeat([]);
			const retry = await agent.nextAssign();
			expect(orders(agent)).toEqual([
				["welcome"],
				["assign", first.taskId, 1],
				["cancel", first.taskId, 1, true],
				["assign", retry.taskId, 2],
			]);
		});

		it("没有上报的任务不续约，租约照常过期", async () => {
			const agent = await connect("agent-a");
			const runId = await api.triggerOk(await api.orchestrationWith(chain([{ id: "a" }])));
			await agent.nextAssign();
			await clock.advance(LEASE - SECOND);
			await agent.heartbeat([]);
			await clock.advance(2 * SECOND);
			// 租约到期的窗口末尾扫描已经跑过：没上报的任务没续约，判了 agent_lost。
			expect((await api.node(runId, "a")).status).toBe("failed");
			expect((await api.node(runId, "a")).error?.kind).toBe("agent_lost");
		});

		it("TaskStarted 随断开的连接丢失时，重连的 Hello 里标记已启动的任务补记为 running", async () => {
			const agent = await connect("agent-a");
			const runId = await api.triggerOk(await api.orchestrationWith(chain([{ id: "a" }])));
			const task = await agent.nextAssign({ start: false });
			await disconnect(agent);
			const again = await FakeAgent.connect(cp.grpcUrl, {
				name: "agent-a",
				runningTasks: [{ taskId: task.taskId, attempt: task.attempt, started: true }],
			});
			agents.push(again);
			expect(again.dispositions).toEqual({ [task.taskId]: "continue" });
			await eventually(async () => expect((await api.node(runId, "a")).status).toBe("running"));
		});
	});
});
