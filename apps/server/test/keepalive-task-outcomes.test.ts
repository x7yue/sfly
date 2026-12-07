// 连接静默丢失被发现之后任务的结局：规则仍由租约和重连时 Hello 与周期扫描的先后决定，连接保活不改变它。
// 真实的控制面、假 Agent、手动时钟；连接的丢失由进程内的代理造出来（保活销毁一个会话和连接断开在控制面看来是同一件事，
// 保活本身由 agent-gateway-keepalive.test.ts 验证）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { eventually } from "./support/eventually.js";
import {
	type AssignedTask,
	FakeAgent,
	registerControlPlaneClock,
	registerCredentialIssuer,
} from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { type SilentProxy, startSilentProxy } from "./support/silent-proxy.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;
/** 控制面默认的任务租约。 */
const LEASE = 30 * SECOND;
/** 节点默认的排队时限。 */
const QUEUE_TIMEOUT = 10 * 60 * SECOND;

const orchestration = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", retries: 1 },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("连接丢失之后任务的结局", () => {
	let clock: ManualClock;
	let cp: TestControlPlane;
	let api: ApiClient;
	let proxy: SilentProxy;
	const agents: FakeAgent[] = [];
	const cleanups: Array<() => void> = [];

	beforeEach(async () => {
		clock = new ManualClock();
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
		proxy = await startSilentProxy(cp.grpcUrl);
		// 假 Agent 经代理连：凭据和时钟按代理的地址取。
		cleanups.push(
			registerCredentialIssuer(proxy.url, async (name) => {
				const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, name);
				return issued.token;
			}),
			registerControlPlaneClock(proxy.url, clock),
		);
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		for (const cleanup of cleanups.splice(0)) cleanup();
		await proxy.close();
		await cp.close();
	});

	const connect = async (running: AssignedTask[] = [], options: { preparing?: boolean } = {}) => {
		const agent = await FakeAgent.connect(
			proxy.url,
			{
				name: "agent-a",
				runningTasks: running.map((t) => ({ taskId: t.taskId, attempt: t.attempt, started: true })),
			},
			options,
		);
		agents.push(agent);
		return agent;
	};
	/** 连接丢了：客户端看到流结束，控制面也已经把这台标成离线。 */
	const lose = async (agent: FakeAgent) => {
		proxy.cut();
		await eventually(() => expect(agent.ended).toBe(true));
		await eventually(async () => expect(await agentStatus()).toBe("offline"));
		agents.splice(agents.indexOf(agent), 1);
	};
	const agentStatus = async () => {
		const res = await cp.fetch("/projects/default/agents");
		const { agents: list } = (await res.json()) as { agents: { name: string; status: string }[] };
		return list.find((a) => a.name === "agent-a")?.status;
	};
	/** 这次运行里节点 a 最近一次尝试的租约到期时间（毫秒）。 */
	const leaseOf = async (runId: string) => {
		const [row] = await queryRows<{ lease_expires_at: Date | null }>(
			cp.database.url,
			"select lease_expires_at from tasks where run_id = $1 and node_id = 'a' order by attempt desc limit 1",
			[runId],
		);
		return row?.lease_expires_at?.getTime();
	};
	const attempts = async (runId: string) =>
		(await api.node(runId, "a")).attempts.map((t) => [t.attempt, t.status, t.error?.kind]);

	it("租约还没过期、Agent 重连的 Hello 先到：继续同一次尝试，之后的扫描不判丢", async () => {
		const agent = await connect();
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		const task = await agent.nextAssign();
		const leaseBefore = await leaseOf(runId);
		await lose(agent);

		clock.advance(LEASE - 5 * SECOND);
		// 重连之后先不发心跳：此刻租约只可能是 Hello 续的。
		const back = await connect([task], { preparing: true });
		expect(back.dispositions[task.taskId]).toBe("continue");
		expect(await leaseOf(runId)).toBe(clock.now().getTime() + LEASE);
		expect(await leaseOf(runId)).toBeGreaterThan(leaseBefore ?? Number.POSITIVE_INFINITY);
		await back.ready();
		clock.advance(LEASE - 5 * SECOND);
		await back.heartbeat();
		clock.advance(LEASE - 5 * SECOND);
		await back.expectNoCancel();
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);

		await back.succeed(task);
		expect((await api.run(runId)).status).toBe("success");
		expect(await attempts(runId)).toHaveLength(1);
	});

	it("租约先过期、扫描先到：以 agent_lost 失败并排下一次尝试；之后重连的 Hello 放弃旧的尝试，新的尝试在准备好之后才派发", async () => {
		const agent = await connect();
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		const first = await agent.nextAssign();
		await lose(agent);

		clock.advance(LEASE + SECOND);
		await eventually(async () =>
			expect(await attempts(runId)).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", undefined],
			]),
		);

		const back = await connect([first], { preparing: true });
		expect(back.dispositions[first.taskId]).toBe("abandon");
		await back.expectNoAssign();
		await back.ready();
		const retry = await back.nextAssign();
		expect(retry).toMatchObject({ nodeId: "a", attempt: 2 });
		expect(retry.taskId).not.toBe(first.taskId);
	});

	it("派发写进了丢失的连接、Agent 没收到：重连的 Hello 里没有它，立即以 agent_lost 失败，不等租约", async () => {
		const agent = await connect();
		// 从这时起控制面发出的消息到不了 Agent。
		proxy.dropToClient();
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		await eventually(async () => expect((await attempts(runId))[0]?.[1]).not.toBe("queued"));
		await agent.expectNoAssign();
		await lose(agent);

		// 租约一秒也没有过：旧的尝试立即判丢，新的尝试在 Agent 准备好之前一直排着。
		const back = await connect([], { preparing: true });
		await eventually(async () =>
			expect(await attempts(runId)).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", undefined],
			]),
		);
		await back.ready();
		const retry = await back.nextAssign();
		expect(retry).toMatchObject({ nodeId: "a", attempt: 2 });
	});

	it("准备环境期间连接丢失：重连后准备中的任务不过期，再次断开的就不再算准备中", async () => {
		const first = await connect();
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		const task = await first.nextAssign();
		await lose(first);

		// 重连后还在准备环境（没有发过心跳）：过了几个租约，任务仍然是原来的尝试、在运行。
		const preparing = await connect([task], { preparing: true });
		expect(preparing.dispositions[task.taskId]).toBe("continue");
		// 另一个排队的任务排到了超时：同一次周期扫描会处理它。它失败，就说明这次扫描已经完成、并且看过了准备中的任务。
		const control = await api.triggerOk(await api.orchestrationWith(orchestration));
		expect(await attempts(control)).toEqual([[1, "queued", undefined]]);
		clock.advance(QUEUE_TIMEOUT + SECOND);
		await eventually(async () => expect((await attempts(control))[0]?.[1]).toBe("failed"));
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
		await preparing.expectNoCancel();

		// 准备环境时又丢了连接：不再算准备中，过一个租约照常判丢。
		await lose(preparing);
		clock.advance(LEASE + SECOND);
		await eventually(async () =>
			expect(await attempts(runId)).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", undefined],
			]),
		);
	});

	it("连接丢失之后排进来的任务留在队列里，重连并准备好才派发", async () => {
		const agent = await connect();
		await lose(agent);

		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		expect(await attempts(runId)).toEqual([[1, "queued", undefined]]);

		const back = await connect([], { preparing: true });
		await back.expectNoAssign();
		await back.ready();
		const task = await back.nextAssign();
		expect(task).toMatchObject({ runId, nodeId: "a", attempt: 1 });
		await back.succeed(task);
		expect((await api.run(runId)).status).toBe("success");
	});
});
