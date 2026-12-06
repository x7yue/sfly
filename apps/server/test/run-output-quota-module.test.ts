// 运行节点结果总量的写入函数：边界、副本一起计、两个总量互不拦、放不进时什么都不写、事务不是当前互斥执行里的就拒绝。
import { randomUUID } from "node:crypto";
import { jsonBytes, type StoredNode } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import {
	endTaskCounted,
	endTaskWithOutputs,
	FIXED_TEXT_MARGIN_BYTES,
	insertSubflowStart,
	insertSucceededTask,
	type RunQuota,
	recordTaskInputs,
	runInputQuotaMessage,
	runOutputQuotaMessage,
} from "../src/engine/run-input-quota.js";
import type { Step } from "../src/engine/step.js";
import { withLiveStep } from "../src/engine/step-guard.js";
import { Mutex } from "../src/util/mutex.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { orchestration } from "./support/chains.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = { x: "y".repeat(50) };
const SIZE = jsonBytes(VALUE, 1000).bytes;
const BIG = 1 << 30;

describe("运行节点结果总量的写入函数", () => {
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

	const step = <T>(work: (step: Step) => Promise<T>): Promise<T> =>
		mutex.run(() =>
			database.db.transaction((tx) =>
				withLiveStep(tx, () => work({ tx, now: new Date() } as unknown as Step)),
			),
		);

	/** 当前运行的 [输入, 结果] 计数；没有这一行是 undefined。 */
	const used = async (): Promise<[number, number] | undefined> => {
		const rows = await queryRows<{ i: string; o: string }>(
			cp.database.url,
			"select inputs_bytes::text as i, outputs_bytes::text as o from run_quotas where run_id = $1",
			[runId],
		);
		return rows[0] === undefined ? undefined : [Number(rows[0].i), Number(rows[0].o)];
	};
	const reset = () =>
		queryRows(cp.database.url, "delete from run_quotas where run_id = $1", [runId]);
	const quota = (extra: Partial<RunQuota> = {}): RunQuota => ({
		limitBytes: BIG,
		outputLimitBytes: BIG,
		...extra,
	});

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
	/** 一个运行中的任务（等着记结果）。 */
	const running = async (node: string): Promise<string> => {
		const id = randomUUID();
		await step((s) => s.tx.insert(tasks).values({ ...taskRow(id, node), status: "running" }));
		return id;
	};
	const row = async (id: string) =>
		(await queryRows(cp.database.url, "select status, outputs from tasks where id = $1", [id]))[0];
	const count = async (table: "tasks" | "chain_instances", id: string) =>
		(await queryRows(cp.database.url, `select 1 from ${table} where id = $1`, [id])).length;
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
		outputs: VALUE,
	});

	describe("endTaskWithOutputs", () => {
		it("上限恰好等于结果的大小：记下并预留；少一个字节：什么都不写，计数不变", async () => {
			await reset();
			const ok = await running("o1");
			const exact = quota({ outputLimitBytes: SIZE });
			expect(
				await step((s) => endTaskWithOutputs(s, { id: runId }, ok, { outputs: VALUE }, exact)),
			).toBe(true);
			expect(await used()).toEqual([0, SIZE]);
			expect(await row(ok)).toMatchObject({ status: "success", outputs: VALUE });
			const over = await running("o2");
			const less = quota({ outputLimitBytes: SIZE });
			// 计数已经是 SIZE：再放一份就超过上限。
			expect(
				await step((s) => endTaskWithOutputs(s, { id: runId }, over, { outputs: VALUE }, less)),
			).toBe(false);
			expect(await used()).toEqual([0, SIZE]);
			expect(await row(over)).toMatchObject({ status: "running", outputs: null });
		});

		it("副本里原样的一份一起计，放得进才写副本；放不进时不写副本", async () => {
			await reset();
			const kept: string[] = [];
			const copy = { value: VALUE, keep: async () => void kept.push("kept") };
			const first = await running("c1");
			const fits = quota({ outputLimitBytes: 2 * SIZE });
			expect(
				await step((s) =>
					endTaskWithOutputs(s, { id: runId }, first, { outputs: VALUE, copy }, fits),
				),
			).toBe(true);
			expect(await used()).toEqual([0, 2 * SIZE]);
			expect(kept).toEqual(["kept"]);
			await reset();
			kept.length = 0;
			const second = await running("c2");
			const tight = quota({ outputLimitBytes: 2 * SIZE - 1 });
			expect(
				await step((s) =>
					endTaskWithOutputs(s, { id: runId }, second, { outputs: VALUE, copy }, tight),
				),
			).toBe(false);
			expect(kept).toEqual([]);
			expect(await used()).toBeUndefined();
			expect(await row(second)).toMatchObject({ status: "running" });
		});

		it("预留之后写入之前出错：整个事务回滚，副本没有写", async () => {
			await reset();
			const id = await running("r1");
			const kept: string[] = [];
			const hook = quota({
				afterReserve: () => {
					throw new Error("injected");
				},
			});
			const copy = { value: VALUE, keep: async () => void kept.push("kept") };
			await expect(
				step((s) => endTaskWithOutputs(s, { id: runId }, id, { outputs: VALUE, copy }, hook)),
			).rejects.toThrow("injected");
			expect(kept).toEqual([]);
			expect(await used()).toBeUndefined();
			expect(await row(id)).toMatchObject({ status: "running", outputs: null });
		});
	});

	describe("两个总量互不拦", () => {
		it("输入的计数已经超过（调小了上限）：只记结果的写入照常放行", async () => {
			await reset();
			await queryRows(
				cp.database.url,
				"insert into run_quotas (run_id, inputs_bytes, outputs_bytes) values ($1, 1000, 0)",
				[runId],
			);
			const id = await running("z1");
			const small = quota({ limitBytes: 10 });
			expect(
				await step((s) => endTaskWithOutputs(s, { id: runId }, id, { outputs: VALUE }, small)),
			).toBe(true);
			expect(await used()).toEqual([1000, SIZE]);
		});

		it("结果的计数已经超过：只记输入的写入照常放行", async () => {
			await reset();
			await queryRows(
				cp.database.url,
				"insert into run_quotas (run_id, inputs_bytes, outputs_bytes) values ($1, 0, 1000)",
				[runId],
			);
			const id = await running("z2");
			const small = quota({ outputLimitBytes: 10 });
			expect(await step((s) => recordTaskInputs(s, { id: runId }, id, VALUE, small))).toBe(true);
			expect(await used()).toEqual([SIZE, 1000]);
			expect((await row(id))?.status).toBe("running");
		});

		it("两个总量都在上限里才预留；一个放不进时另一个也不加", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "z3" };
			const out = await step((s) =>
				insertSubflowStart(
					s,
					{ id: runId },
					subflow(n),
					quota({ limitBytes: 10 * SIZE, outputLimitBytes: SIZE - 1 }),
				),
			);
			expect(out).toEqual({ over: "outputs" });
			expect(await used()).toBeUndefined();
			expect(await count("chain_instances", n.child)).toBe(0);
			expect(await count("tasks", n.task)).toBe(0);
		});
	});

	describe("insertSucceededTask", () => {
		const entry = (id: string, node: string) => ({ ...taskRow(id, node), startedAt: new Date() });

		it("新插入：预留结果；重放：什么都不预留；放不进：撤销插入", async () => {
			await reset();
			const id = randomUUID();
			const q = quota({ outputLimitBytes: SIZE });
			expect(
				await step((s) => insertSucceededTask(s, { id: runId }, entry(id, "e1"), VALUE, q)),
			).toBe("inserted");
			expect(await used()).toEqual([0, SIZE]);
			expect(await row(id)).toMatchObject({ status: "success", outputs: VALUE });
			expect(
				await step((s) => insertSucceededTask(s, { id: runId }, entry(id, "e1"), VALUE, q)),
			).toBe("exists");
			expect(await used()).toEqual([0, SIZE]);
			const other = randomUUID();
			expect(
				await step((s) => insertSucceededTask(s, { id: runId }, entry(other, "e2"), VALUE, q)),
			).toBe("over");
			expect(await count("tasks", other)).toBe(0);
			expect(await used()).toEqual([0, SIZE]);
		});
	});

	describe("insertSubflowStart", () => {
		it("任务的结果记进结果总量，只对真正插入的任务预留", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "s1" };
			const q = quota();
			await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), q));
			expect(await used()).toEqual([2 * SIZE, SIZE]);
			await step((s) => insertSubflowStart(s, { id: runId }, subflow(n), q));
			expect(await used()).toEqual([2 * SIZE, SIZE]);
		});

		it("输入放不进时说是输入，输入和结果都放不进时也是输入；计数不变", async () => {
			await reset();
			const n = { child: randomUUID(), task: randomUUID(), node: "s2" };
			const out = await step((s) =>
				insertSubflowStart(
					s,
					{ id: runId },
					subflow(n),
					quota({ limitBytes: 2 * SIZE - 1, outputLimitBytes: SIZE - 1 }),
				),
			);
			expect(out).toEqual({ over: "inputs" });
			expect(await used()).toBeUndefined();
			const only = await step((s) =>
				insertSubflowStart(s, { id: runId }, subflow(n), quota({ limitBytes: 2 * SIZE - 1 })),
			);
			expect(only).toEqual({ over: "inputs" });
		});
	});

	describe("endTaskCounted", () => {
		const longNode = (name: string) => ({ id: name, kind: "entry" }) as unknown as StoredNode;
		const stored = async (ids: string[]) =>
			queryRows<{ kind: string | null; message: string | null; location: string | null }>(
				cp.database.url,
				"select error_kind as kind, error_message as message, error_location as location from tasks where id = any($1::uuid[]) order by node_id",
				[ids],
			);

		it("多个后续失败的文字：存下的文字合计和计数一致，存不下的存空", async () => {
			await reset();
			const limit = 2000;
			await queryRows(
				cp.database.url,
				"insert into run_quotas (run_id, outputs_bytes) values ($1, $2)",
				[runId, limit],
			);
			const node = longNode("节".repeat(500));
			const ids: string[] = [];
			for (let i = 0; i < 400; i++) {
				const id = await running(`f${String(i).padStart(4, "0")}`);
				ids.push(id);
				const kind = await step((s) =>
					endTaskCounted(
						s,
						{ id: runId },
						node,
						id,
						{ status: "failed", kind: "node_error", message: "m", location: "l" },
						quota({ outputLimitBytes: limit }),
					),
				);
				expect(kind).toBe("env_error");
			}
			const rows = await stored(ids);
			expect(rows.every((r) => r.kind === "env_error" && r.location === null)).toBe(true);
			const kept = rows.filter((r) => r.message !== null);
			const dropped = rows.filter((r) => r.message === null);
			expect(kept.length).toBeGreaterThan(0);
			expect(dropped.length).toBeGreaterThan(0);
			expect(rows.slice(0, kept.length).every((r) => r.message !== null)).toBe(true);
			const text = Buffer.byteLength(
				runOutputQuotaMessage({ node: "节".repeat(500), limitBytes: limit }),
			);
			expect(kept.every((r) => Buffer.byteLength(r.message ?? "") === text)).toBe(true);
			const total = kept.reduce((n, r) => n + Buffer.byteLength(r.message ?? ""), 0);
			expect(await used()).toEqual([0, limit + total]);
			expect(limit + total).toBeLessThanOrEqual(limit + FIXED_TEXT_MARGIN_BYTES);
			expect(limit + total + text).toBeGreaterThan(limit + FIXED_TEXT_MARGIN_BYTES);
		});

		it("固定的一句：超长的节点名先截短，含四字节字符的名字也一样", () => {
			for (const name of ["x".repeat(100_000), "𠮷".repeat(100_000), "节".repeat(65)]) {
				const text = runOutputQuotaMessage({ node: name, limitBytes: 64 * 1024 * 1024 });
				expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
				expect(text).toContain("…");
				for (const mapping of [false, true]) {
					const input = runInputQuotaMessage({ node: name, limitBytes: 4 * 1024 * 1024, mapping });
					expect(Buffer.byteLength(input)).toBeLessThanOrEqual(512);
					expect(input).toContain("…");
				}
			}
		});

		it("普通的失败文字和结果：计数已经超过时放不进", async () => {
			await reset();
			await queryRows(
				cp.database.url,
				"insert into run_quotas (run_id, outputs_bytes) values ($1, $2)",
				[runId, 1000 + 10],
			);
			const id = await running("plain");
			const kind = await step((s) =>
				endTaskCounted(
					s,
					{ id: runId },
					longNode("plain"),
					id,
					{ status: "failed", kind: "node_error", message: "m" },
					quota({ outputLimitBytes: 1000 }),
				),
			);
			expect(kind).toBe("env_error");
			const ok = await running("plain2");
			expect(
				await step((s) =>
					endTaskWithOutputs(
						s,
						{ id: runId },
						ok,
						{ outputs: {} },
						quota({ outputLimitBytes: 1000 }),
					),
				),
			).toBe(false);
		});

		it("取消、停止的文字放不进时不换固定的一句，状态不变", async () => {
			await reset();
			await queryRows(
				cp.database.url,
				"insert into run_quotas (run_id, outputs_bytes) values ($1, $2)",
				[runId, 1000],
			);
			const id = await running("cancel");
			const kind = await step((s) =>
				endTaskCounted(
					s,
					{ id: runId },
					longNode("cancel"),
					id,
					{ status: "cancelled", message: "m" },
					quota({ outputLimitBytes: 1000 }),
				),
			);
			expect(kind).toBeUndefined();
			expect(await stored([id])).toEqual([{ kind: null, message: null, location: null }]);
			expect(await used()).toEqual([0, 1000]);
		});
	});

	describe("不是当前互斥执行里的状态迁移", () => {
		it("没有登记的事务：记结果的写入函数都拒绝，什么都不写", async () => {
			await reset();
			await database.db.transaction(async (tx) => {
				const bare = { tx, now: new Date() } as unknown as Step;
				const id = randomUUID();
				const message = "不是当前互斥执行里的状态迁移";
				await expect(
					endTaskWithOutputs(bare, { id: runId }, id, { outputs: VALUE }, quota()),
				).rejects.toThrow(message);
				await expect(
					insertSucceededTask(bare, { id: runId }, taskRow(id, "g"), VALUE, quota()),
				).rejects.toThrow(message);
			});
			expect(await used()).toBeUndefined();
		});
	});
});
