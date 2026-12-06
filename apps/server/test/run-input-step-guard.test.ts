// 运行节点输入总量的写入要在互斥执行里的状态迁移里：判定的每一项各自成立；预留的顺序，以及它不受运行这一行上别的事务影响。
import { randomUUID } from "node:crypto";
import { jsonBytes } from "@sfly/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase, type Tx } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import { recordTaskInputs } from "../src/engine/run-input-quota.js";
import type { Step } from "../src/engine/step.js";
import { assertLiveStep, withLiveStep } from "../src/engine/step-guard.js";
import { currentHold, Mutex, type MutexHold } from "../src/util/mutex.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { orchestration } from "./support/chains.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const NOT_LIVE = "不是当前互斥执行里的状态迁移";
const fakeTx = () => ({}) as Tx;
const stepOf = (tx: Tx) => ({ tx, now: new Date() }) as unknown as Step;

describe("状态迁移的判定", () => {
	it("事务登记在当前这一次互斥执行里、这次互斥执行仍在进行、调用链也是这一次时通过", async () => {
		const tx = fakeTx();
		const hold: MutexHold = { open: true };
		await currentHold.run(hold, () =>
			withLiveStep(tx, async () => {
				expect(() => assertLiveStep({ tx })).not.toThrow();
			}),
		);
	});

	it("互斥执行已经结束（open 为 false）而事务体还在跑：拒绝", async () => {
		const tx = fakeTx();
		const hold: MutexHold = { open: true };
		await currentHold.run(hold, () =>
			withLiveStep(tx, async () => {
				hold.open = false;
				expect(() => assertLiveStep({ tx })).toThrow(NOT_LIVE);
			}),
		);
	});

	it("调用链属于另一次互斥执行：拒绝；不在任何互斥执行里：拒绝", async () => {
		const tx = fakeTx();
		await currentHold.run({ open: true }, () =>
			withLiveStep(tx, async () => {
				await currentHold.run({ open: true }, async () => {
					expect(() => assertLiveStep({ tx })).toThrow(NOT_LIVE);
				});
				await currentHold.exit(async () => {
					expect(() => assertLiveStep({ tx })).toThrow(NOT_LIVE);
				});
			}),
		);
	});

	it("没有登记过的事务：拒绝", async () => {
		await currentHold.run({ open: true }, async () => {
			expect(() => assertLiveStep({ tx: fakeTx() })).toThrow(NOT_LIVE);
		});
	});

	it("Mutex.run 结束后（成功或抛出）这一次互斥执行的 open 为 false，运行期间为 true", async () => {
		const mutex = new Mutex();
		let ok: MutexHold | undefined;
		let failed: MutexHold | undefined;
		await mutex.run(async () => {
			ok = currentHold.getStore();
			expect(ok?.open).toBe(true);
		});
		await expect(
			mutex.run(async () => {
				failed = currentHold.getStore();
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(ok?.open).toBe(false);
		expect(failed?.open).toBe(false);
	});
});

describe("预留的顺序", () => {
	let cp: TestControlPlane;
	let database: Database;
	let runId: string;
	let chain: string;
	const mutex = new Mutex();
	const VALUE = { x: "y".repeat(50) };
	const SIZE = jsonBytes(VALUE, 1000).bytes;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		runId = await api.triggerOk(
			await api.orchestrationWith(
				orchestration([[{ id: "entry", kind: "entry", params: [] }]], []),
			),
		);
		chain = (await api.run(runId)).chains[0]?.id as string;
		database = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await database?.close();
		await cp?.close();
	});

	const newTask = async (): Promise<string> => {
		const id = randomUUID();
		await database.db.insert(tasks).values({
			id,
			runId,
			chainInstanceId: chain,
			nodeId: `g${id}`,
			attempt: 1,
			projectId: "default" as never,
			status: "queued" as const,
			queuedAt: new Date(),
		});
		return id;
	};
	const reset = () =>
		queryRows(cp.database.url, "delete from run_quotas where run_id = $1", [runId]);

	const record = (id: string, limitBytes: number, afterReserve?: (tx: Tx) => Promise<void>) =>
		mutex.run(() =>
			database.db.transaction((tx) =>
				withLiveStep(tx, () =>
					recordTaskInputs(stepOf(tx), { id: runId }, id, VALUE, {
						limitBytes,
						outputLimitBytes: 1 << 30,
						afterReserve: afterReserve ? () => afterReserve(tx) : undefined,
					}),
				),
			),
		);

	it("测试注入口在预留之后调用，那时这个事务里已经能读到计数；放不进时不调用", async () => {
		await reset();
		const seen: Array<number | undefined> = [];
		const peek = async (tx: Tx) => {
			const result = await tx.execute(
				sql`select inputs_bytes from run_quotas where run_id = ${runId}::uuid`,
			);
			const row = result.rows[0] as { inputs_bytes: string } | undefined;
			seen.push(row === undefined ? undefined : Number(row.inputs_bytes));
		};
		expect(await record(await newTask(), 2 * SIZE, peek)).toBe(true);
		expect(seen).toEqual([SIZE]);
		expect(await record(await newTask(), 2 * SIZE - 1, peek)).toBe(false);
		expect(seen).toEqual([SIZE]);
	});

	it("预留不受运行这一行上别的事务影响", async () => {
		await reset();
		const id = await newTask();
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let ready = () => {};
		const readyP = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const holder = database.db.transaction(async (tx) => {
			await tx.execute(sql`select 1 from runs where id = ${runId}::uuid for update`);
			ready();
			await gate;
		});
		await readyP;
		const pending = record(id, 2 * SIZE);
		const outcome = await Promise.race([
			pending.then(() => "done"),
			new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 3000)),
		]);
		release();
		await holder;
		await pending;
		expect(outcome).toBe("done");
	});
});
