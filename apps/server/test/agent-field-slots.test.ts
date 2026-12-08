// Agent 上报的并发数原样保留（派发按它算）；运行中的任务列表超出个数上限的部分，续约时当作没有上报。
import { randomUUID } from "node:crypto";
import { agentsApi } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runningTasksLimit, SLOTS_CEILING } from "../src/gateway/field-quota.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent, type TaskRef } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

/** 控制面不认识的任务（填充用）。 */
const strangers = (n: number): TaskRef[] =>
	Array.from({ length: n }, () => ({ taskId: randomUUID(), attempt: 1 }));

describe("Agent 上报的并发数", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const connect = async (
		hello: Parameters<typeof FakeAgent.connect>[1],
		options: Parameters<typeof FakeAgent.connect>[2] = {},
	) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, hello, options);
		agents.push(agent);
		return agent;
	};
	const attempts = async (runId: string) =>
		(await api.node(runId, "a")).attempts.map((t) => [t.attempt, t.status, t.error?.kind]);
	const queueWait = async (runId: string) =>
		(await api.node(runId, "a")).attempts.at(-1)?.queue_wait;

	it.each([
		4,
		SLOTS_CEILING,
		SLOTS_CEILING * 5,
		0xffff_ffff,
	])("并发数 %i 原样记下，派发也按它算", async (slots) => {
		const agent = await connect({ name: "agent-a", slots }, { preparing: true });
		const runId = await api.triggerOk(await api.orchestrationWith(SCENARIO));

		// 准备环境期间排队的任务，看到的是这条连接登记的并发数。
		expect(await queueWait(runId)).toMatchObject({ state: "preparing", slots });
		const list = agentsApi.list.response.parse(
			await (await cp.fetch("/projects/default/agents")).json(),
		);
		expect(list.agents.find((a) => a.name === "agent-a")?.info.slots).toBe(slots);

		await agent.ready();
		const task = await agent.nextAssign();
		await agent.succeed(task);
		expect((await api.run(runId)).status).toBe("success");
	});

	it("并发数超过旧的上限时，旧上限的名额占满之后仍继续派发", async () => {
		const wide = SLOTS_CEILING + 1;
		const agent = await connect({ name: "agent-a", slots: 0xffff_ffff });
		const orchestration = await api.orchestrationWith(SCENARIO);
		for (let done = 0; done < wide; done += 64) {
			await Promise.all(
				Array.from({ length: Math.min(64, wide - done) }, () => api.triggerOk(orchestration)),
			);
		}
		const assigned = new Set<string>();
		for (let i = 0; i < wide; i++) {
			assigned.add((await agent.nextAssign({ start: false, timeoutMs: 30_000 })).taskId);
		}
		expect(assigned.size).toBe(wide);
	}, 300_000);

	// 个数上限按折算后的并发数算：并发数比折算的上界大时用上界。
	describe.each([4, 100, SLOTS_CEILING * 5])("并发数 %i 时心跳里运行中的任务", (slots) => {
		const limit = runningTasksLimit(slots);

		const start = async () => {
			const agent = await connect({ name: "agent-a", slots });
			const runId = await api.triggerOk(await api.orchestrationWith(SCENARIO));
			return { agent, runId, task: await agent.nextAssign() };
		};

		it("排在上限之后的任务当作没有上报，连续两次心跳都没有上报就以 agent_lost 失败", async () => {
			const { agent, runId, task } = await start();
			await agent.heartbeat([...strangers(limit), task]);
			expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
			await agent.heartbeat([...strangers(limit), task]);
			expect(await attempts(runId)).toEqual([[1, "failed", "agent_lost"]]);
		});

		it("排在上限之内的任务照常续约", async () => {
			const { agent, runId, task } = await start();
			await agent.heartbeat([...strangers(limit - 1), task]);
			await agent.heartbeat([...strangers(limit - 1), task]);
			expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
			await agent.succeed(task);
			expect((await api.run(runId)).status).toBe("success");
		});
	});

	describe.each([4, 100, SLOTS_CEILING * 5])("并发数 %i 时握手里运行中的任务", (slots) => {
		const limit = runningTasksLimit(slots);

		const reconnect = async (held: (task: TaskRef) => TaskRef[]) => {
			const first = await connect({ name: "agent-a", slots });
			const runId = await api.triggerOk(await api.orchestrationWith(SCENARIO));
			const task = await first.nextAssign();
			agents.splice(agents.indexOf(first), 1);
			await first.disconnect();
			const back = await connect(
				{
					name: "agent-a",
					slots,
					runningTasks: held(task).map((t) => ({ ...t, started: t.taskId === task.taskId })),
				},
				{ preparing: true },
			);
			return { back, runId, task };
		};

		it("排在上限之后的任务当作没有上报，握手时就以 agent_lost 失败", async () => {
			const { back, runId, task } = await reconnect((t) => [...strangers(limit), t]);
			expect(back.dispositions[task.taskId]).toBeUndefined();
			expect(await attempts(runId)).toEqual([[1, "failed", "agent_lost"]]);
		});

		it("排在上限之内的任务照常继续", async () => {
			const { back, runId, task } = await reconnect((t) => [...strangers(limit - 1), t]);
			expect(back.dispositions[task.taskId]).toBe("continue");
			expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
		});
	});
});
