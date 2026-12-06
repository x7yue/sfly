// 运行节点输入总量的写入函数：重放不重复计数、只对真正插入的行预留、放不进时撤销、事务不是当前互斥执行里的就拒绝。
import { randomUUID } from "node:crypto";
import { jsonBytes } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import {
	insertSubflowStart,
	insertTaskWithInputs,
	recordTaskInputs,
} from "../src/engine/run-input-quota.js";
import type { Step } from "../src/engine/step.js";
import { withLiveStep } from "../src/engine/step-guard.js";
import {
	rewriteEndedChainParams,
	rewriteEndedTaskContent,
} from "../src/secrets/ended-run-rewrite.js";
import { Mutex } from "../src/util/mutex.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = { x: "y".repeat(50) };
const SIZE = jsonBytes(VALUE, 1000).bytes;
/** 结果总量的上限：这个文件的用例不碰它。 */
const OUT = 1 << 30;

describe("运行节点输入总量的写入函数", () => {
	let cp: TestControlPlane;
	let database: Database;
	let runId: string;
	let mainChain: string;
	const mutex = new Mutex();

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		const id = await api.orchestrationWith(
			orchestration([[{ id: "entry", kind: "entry", params: [] }]], []),
		);
		runId = await api.triggerOk(id);
		mainChain = (await api.run(runId)).chains[0]?.id as string;
		database = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await database?.close();
		await cp?.close();
	});

	/** 开一个状态迁移（和引擎里的 `#step` 同样的包法）；`work` 抛出时事务回滚。 */
	const step = <T>(work: (step: Step) => Promise<T>): Promise<T> =>
		mutex.run(() =>
			database.db.transaction((tx) =>
				withLiveStep(tx, () => work({ tx, now: new Date() } as unknown as Step)),
			),
		);

	const used = async (): Promise<number | undefined> => {
		const rows = await queryRows<{ inputs_bytes: string }>(
			cp.database.url,
			"select inputs_bytes from run_quotas where run_id = $1",
			[runId],
		);
		return rows[0] === undefined ? undefined : Number(rows[0].inputs_bytes);
	};
	const reset = () =>
		queryRows(cp.database.url, "delete from run_quotas where run_id = $1", [runId]);

	const taskRow = (id: string, node: string) => ({
		id,
		runId,
		chainInstanceId: mainChain,
		nodeId: node,
		attempt: 1,
		projectId: "default" as never,
		agentName: null,
		queuedAt: new Date(),
	});
	const subflow = (n: { child: string; task: string; node: string }) => ({
		chain: {
			id: n.child,
			runId,
			chainId: "sub",
			parentChainInstanceId: mainChain,
			asyncNodeId: n.node,
			depth: 1,
			status: "running" as const,
			startedAt: new Date(),
		},
		params: VALUE,
		task: taskRow(n.task, n.node),
		outputs: {},
	});
	/** 启动子流程的结果里新插入的子流程实例。 */
	const childOf = (out: Awaited<ReturnType<typeof insertSubflowStart>>) =>
		"child" in out ? out.child : undefined;
	const count = async (table: "tasks" | "chain_instances", id: string) =>
		(await queryRows(cp.database.url, `select 1 from ${table} where id = $1`, [id])).length;

	describe("insertTaskWithInputs", () => {
		it("插入并预留；同一行重放时返回 exists，不再预留；放不进时撤销插入", async () => {
			await reset();
			const id = randomUUID();
			const quota = { limitBytes: 2 * SIZE, outputLimitBytes: OUT };
			const first = await step((s) =>
				insertTaskWithInputs(s, { id: runId }, taskRow(id, "n1"), VALUE, "running", quota),
			);
			expect(first).toMatchObject({ id });
			expect(await used()).toBe(SIZE);
			const again = await step((s) =>
				insertTaskWithInputs(s, { id: runId }, taskRow(id, "n1"), VALUE, "running", quota),
			);
			expect(again).toBe("exists");
			expect(await used()).toBe(SIZE);

			const second = randomUUID();
			expect(
				await step((s) =>
					insertTaskWithInputs(s, { id: runId }, taskRow(second, "n2"), VALUE, "running", quota),
				),
			).toMatchObject({ id: second });
			const third = randomUUID();
			const over = await step((s) =>
				insertTaskWithInputs(s, { id: runId }, taskRow(third, "n3"), VALUE, "running", quota),
			);
			expect(over).toBe("over");
			expect(await count("tasks", third)).toBe(0);
			expect(await used()).toBe(2 * SIZE);
		});
	});

	describe("insertSubflowStart", () => {
		it("两行都是新插入的：预留两份；重放：什么都不预留", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "go1" };
			const quota = { limitBytes: 10 * SIZE, outputLimitBytes: OUT };
			const first = await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), quota));
			expect(childOf(first)?.id).toBe(n.child);
			expect(await used()).toBe(2 * SIZE);
			const again = await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), quota));
			expect(again).toEqual({ child: undefined });
			expect(await used()).toBe(2 * SIZE);
		});

		it("只有一行是新插入的：只预留一份", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "go2" };
			const quota = { limitBytes: 10 * SIZE, outputLimitBytes: OUT };
			await step((s) =>
				s.tx.insert(tasks).values({
					...subflow(n).task,
					inputs: VALUE,
					status: "success",
				}),
			);
			const out = await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), quota));
			expect(childOf(out)?.id).toBe(n.child);
			expect(await used()).toBe(SIZE);
		});

		it("放不进：两次插入都撤销，计数不变", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "go3" };
			const quota = { limitBytes: 2 * SIZE - 1, outputLimitBytes: OUT };
			const out = await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), quota));
			expect(out).toEqual({ over: "inputs" });
			expect(await count("chain_instances", n.child)).toBe(0);
			expect(await count("tasks", n.task)).toBe(0);
			expect(await used()).toBeUndefined();
		});

		it("预留之后写入之前出错：整个事务回滚", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "go4" };
			const quota = {
				limitBytes: 10 * SIZE,
				outputLimitBytes: OUT,
				afterReserve: () => {
					throw new Error("injected");
				},
			};
			await expect(
				step((s) => insertSubflowStart(s, { id: runId }, subflow(n), quota)),
			).rejects.toThrow("injected");
			expect(await count("chain_instances", n.child)).toBe(0);
			expect(await used()).toBeUndefined();
		});
	});

	describe("不是当前互斥执行里的状态迁移", () => {
		const row = () => ({ id: runId });
		const quota = { limitBytes: 10 * SIZE, outputLimitBytes: OUT };

		it("没有登记的事务：每个写入函数都拒绝，什么都不写", async () => {
			await reset();
			await database.db.transaction(async (tx) => {
				const bare = { tx, now: new Date() } as unknown as Step;
				const id = randomUUID();
				await expect(recordTaskInputs(bare, row(), id, VALUE, quota)).rejects.toThrow(
					"不是当前互斥执行里的状态迁移",
				);
				await expect(
					insertTaskWithInputs(bare, row(), taskRow(id, "n"), VALUE, "running", quota),
				).rejects.toThrow("不是当前互斥执行里的状态迁移");
				await expect(
					insertSubflowStart(
						bare,
						row(),
						subflow({ child: randomUUID(), task: id, node: "g" }),
						quota,
					),
				).rejects.toThrow("不是当前互斥执行里的状态迁移");
			});
			expect(await used()).toBeUndefined();
		});

		it("互斥执行结束之后拿着事务调用：拒绝", async () => {
			await reset();
			let leaked: Step | undefined;
			await step(async (s) => {
				leaked = s;
			});
			const id = randomUUID();
			await expect(recordTaskInputs(leaked as Step, row(), id, VALUE, quota)).rejects.toThrow(
				"不是当前互斥执行里的状态迁移",
			);
			expect(await used()).toBeUndefined();
		});

		it("在另一次互斥执行里用别的状态迁移的事务：拒绝", async () => {
			await reset();
			let leaked: Step | undefined;
			await step(async (s) => {
				leaked = s;
			});
			await expect(
				mutex.run(() => recordTaskInputs(leaked as Step, row(), randomUUID(), VALUE, quota)),
			).rejects.toThrow("不是当前互斥执行里的状态迁移");
		});

		it("不在互斥执行的调用链里不能开始状态迁移", async () => {
			await expect(
				database.db.transaction((tx) => withLiveStep(tx, async () => undefined)),
			).rejects.toThrow("不在互斥执行里");
		});
	});

	describe("已结束运行的重写", () => {
		const taskInputs = async (id: string) =>
			(
				await queryRows<{ inputs: unknown }>(
					cp.database.url,
					"select inputs from tasks where id = $1",
					[id],
				)
			)[0]?.inputs;
		const paramsOf = async (id: string) =>
			(
				await queryRows<{ params: unknown }>(
					cp.database.url,
					"select params from chain_instances where id = $1",
					[id],
				)
			)[0]?.params;

		it("只改已结束的运行：运行中的运行里的任务和链参数不动，也不碰输入总量", async () => {
			await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 1 });
			const api = new ApiClient(cp);
			const id = await api.orchestrationWith(
				orchestration([[{ id: "entry", kind: "entry", params: [] }, echo("a")]], []),
			);
			const live = await api.triggerOk(id);
			await agent.nextAssign();
			const liveChain = (await api.run(live)).chains[0]?.id as string;
			const [liveTask] = await queryRows<{ id: string }>(
				cp.database.url,
				"select id from tasks where run_id = $1 and node_id = 'a'",
				[live],
			);
			expect((await api.run(live)).status).toBe("running");
			await reset();
			const before = await paramsOf(liveChain);
			const beforeInputs = await taskInputs(liveTask?.id as string);
			await database.db.transaction(async (tx) => {
				await rewriteEndedTaskContent(tx, liveTask?.id as string, { inputs: { rewritten: true } });
				await rewriteEndedChainParams(tx, liveChain, { rewritten: true });
			});
			expect(await taskInputs(liveTask?.id as string)).toEqual(beforeInputs);
			expect(await paramsOf(liveChain)).toEqual(before);

			// 把运行结束之后，同样的重写生效。
			await queryRows(cp.database.url, "update runs set status = 'success' where id = $1", [live]);
			await database.db.transaction(async (tx) => {
				await rewriteEndedTaskContent(tx, liveTask?.id as string, { inputs: { rewritten: true } });
				await rewriteEndedChainParams(tx, liveChain, { rewritten: true });
			});
			expect(await taskInputs(liveTask?.id as string)).toEqual({ rewritten: true });
			expect(await paramsOf(liveChain)).toEqual({ rewritten: true });
			expect(await used()).toBeUndefined();
			await agent.disconnect();
		});
	});
});
