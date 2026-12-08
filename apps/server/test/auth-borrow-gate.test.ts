// 握手认证借用数据库连接。
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthBorrowGate, type GateTicket, type Orphan } from "../src/db/auth-gate.js";
import {
	BorrowBusyError,
	BorrowTimeoutError,
	withBorrowLimit,
} from "../src/db/transaction-context.js";
import { type AuthDatabase, authDatabase } from "./support/auth-db.js";
import { eventually } from "./support/eventually.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

describe("繁忙判断", () => {
	it("用满之后再要就是繁忙", () => {
		const gate = new AuthBorrowGate(3);
		const tickets = [gate.place(), gate.place(), gate.place()];
		expect(tickets.every((t) => t !== undefined)).toBe(true);
		expect(gate.busy).toBe(true);
		expect(gate.place()).toBeUndefined();
		expect(gate.outstanding).toBe(3);
	});

	it("同一次借用重复结束只算一次", () => {
		const gate = new AuthBorrowGate(2);
		const first = gate.place() as GateTicket;
		const second = gate.place() as GateTicket;
		first.settle();
		first.settle();
		first.settle();
		expect(gate.outstanding).toBe(1);
		expect(gate.busy).toBe(false);
		second.settle();
		expect(gate.outstanding).toBe(0);
	});

	it("同一次借用重复结束不会影响其他借用", () => {
		const gate = new AuthBorrowGate(2);
		const first = gate.place() as GateTicket;
		gate.place();
		first.settle();
		first.settle();
		expect(gate.outstanding).toBe(1);
		expect(gate.place()).toBeDefined();
		expect(gate.place()).toBeUndefined();
	});

	it("同时到来的请求不会超过上限", () => {
		const gate = new AuthBorrowGate(4);
		const placed = Array.from({ length: 4 + 7 }, () => gate.place()).filter((t) => t !== undefined);
		expect(placed).toHaveLength(4);
		expect(gate.outstanding).toBe(4);
	});

	it("遗留的连接和进行中的请求合起来不超过上限", () => {
		const gate = new AuthBorrowGate(3);
		gate.addOrphan(101, 0);
		gate.addOrphan(102, 0);
		expect(gate.orphans).toBe(2);
		const ticket = gate.place() as GateTicket;
		expect(gate.busy).toBe(true);
		expect(gate.place()).toBeUndefined();
		ticket.settle();
		expect(gate.place()).toBeDefined();
	});

	it("遗留的连接确认退出之后才能再借", () => {
		const gate = new AuthBorrowGate(1);
		gate.addOrphan(7, 0);
		expect(gate.busy).toBe(true);
		expect(gate.removeOrphan({ pid: 8, destroyedAt: 0 })).toBe(false);
		expect(gate.busy).toBe(true);
		const [orphan] = gate.orphanList();
		expect(gate.removeOrphan(orphan as Orphan)).toBe(true);
		expect(gate.busy).toBe(false);
	});

	it("同一个遗留连接登记两次只算一个", () => {
		const gate = new AuthBorrowGate(5);
		gate.addOrphan(7, 0);
		const [older] = gate.orphanList();
		gate.addOrphan(7, 10);
		expect(gate.orphans).toBe(1);
		expect(gate.removeOrphan(older as Orphan)).toBe(false);
		expect(gate.orphans).toBe(1);
		const [newer] = gate.orphanList();
		expect(gate.removeOrphan(newer as Orphan)).toBe(true);
		expect(gate.orphans).toBe(0);
	});

	it("登记遗留的连接会通知关注者，取消关注之后不再通知", () => {
		const gate = new AuthBorrowGate(5);
		const seen = vi.fn();
		const stop = gate.watch(seen);
		gate.addOrphan(1, 0);
		expect(seen).toHaveBeenCalledTimes(1);
		stop();
		gate.addOrphan(2, 0);
		expect(seen).toHaveBeenCalledTimes(1);
	});
});

describe("借用连接", () => {
	let testDb: TestDatabase;
	let database: AuthDatabase | undefined;
	const held: pg.PoolClient[] = [];

	beforeAll(async () => {
		testDb = await createTestDatabase("sfly_auth_gate");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const client of held.splice(0)) client.release();
		await database?.close();
		database = undefined;
	});
	afterAll(async () => {
		await testDb.drop();
	});

	const open = (max: number): AuthDatabase => {
		database = authDatabase(testDb.url, max);
		return database;
	};
	const exhaust = async (pool: pg.Pool, max: number): Promise<void> => {
		for (let i = 0; i < max; i++) held.push(await pool.connect());
	};

	it("要连接时立即判定是否繁忙", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		let during = -1;
		let pending: Promise<pg.PoolClient> | undefined;
		await withBorrowLimit(
			500,
			async () => {
				pending = pool.connect();
				during = gate.outstanding;
				(await pending).release();
			},
			gate,
		);
		expect(during).toBe(1);
		expect(gate.outstanding).toBe(0);
	});

	it("繁忙时立刻拒绝，不去要连接，状态不变", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(1);
		await exhaust(pool, 2);
		const first = gate.place() as GateTicket;
		const connect = vi.spyOn(pg.Pool.prototype, "connect");
		const before = {
			waiting: pool.waitingCount,
			total: pool.totalCount,
			outstanding: gate.outstanding,
		};
		const failures: unknown[] = [];
		for (let i = 0; i < 20; i++) {
			await withBorrowLimit(
				500,
				async () => {
					await pool.connect();
				},
				gate,
			).catch((error: unknown) => failures.push(error));
		}
		expect(failures).toHaveLength(20);
		expect(failures.every((e) => e instanceof BorrowBusyError)).toBe(true);
		expect(connect).not.toHaveBeenCalled();
		expect({
			waiting: pool.waitingCount,
			total: pool.totalCount,
			outstanding: gate.outstanding,
		}).toEqual(before);
		first.settle();
	});

	it("繁忙的拒绝同时是借用超时", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(0);
		const failure = await withBorrowLimit(
			500,
			async () => {
				await pool.connect();
			},
			gate,
		).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(BorrowBusyError);
		expect(failure).toBeInstanceOf(BorrowTimeoutError);
	});

	it("回调写法繁忙时也立刻拒绝，不去要连接", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(0);
		const connect = vi.spyOn(pg.Pool.prototype, "connect");
		const error = await withBorrowLimit(
			500,
			() =>
				new Promise<unknown>((resolve) => {
					pool.connect((e) => resolve(e));
				}),
			gate,
		);
		expect(error).toBeInstanceOf(BorrowBusyError);
		expect(connect).not.toHaveBeenCalled();
		expect(pool.totalCount).toBe(0);
	});

	it("繁忙时不受限的借用照常拿到连接", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(1);
		const ticket = gate.place() as GateTicket;
		const client = await withBorrowLimit(500, () => pool.connect());
		client.release();
		const viaPool = await pool.query("select 1 as one");
		expect(viaPool.rows[0]?.one).toBe(1);
		expect(gate.outstanding).toBe(1);
		ticket.settle();
	});

	it("借到的连接还回后别人又能借", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		const client = await withBorrowLimit(500, () => pool.connect(), gate);
		expect(gate.outstanding).toBe(1);
		client.release();
		expect(gate.outstanding).toBe(0);
	});

	it("连接被销毁着还回，别人也又能借", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		const client = await withBorrowLimit(500, () => pool.connect(), gate);
		client.release(true);
		expect(gate.outstanding).toBe(0);
		await eventually(() => expect(pool.totalCount).toBe(0));
	});

	it("回调写法借到的连接还回后别人又能借", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		const outstanding = await withBorrowLimit(
			500,
			() =>
				new Promise<number>((resolve, reject) => {
					pool.connect((error, client, done) => {
						if (error || !client) return reject(error);
						const during = gate.outstanding;
						done();
						resolve(during);
					});
				}),
			gate,
		);
		expect(outstanding).toBe(1);
		expect(gate.outstanding).toBe(0);
	});

	it("等不到连接就超时，晚到的连接立刻还回", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(3);
		await exhaust(pool, 1);
		const failure = await withBorrowLimit(
			50,
			async () => {
				await pool.connect();
			},
			gate,
		).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(BorrowTimeoutError);
		expect(failure).not.toBeInstanceOf(BorrowBusyError);
		expect(gate.outstanding).toBe(1);
		expect(pool.waitingCount).toBe(1);
		held.shift()?.release();
		await eventually(() => {
			expect(gate.outstanding).toBe(0);
			expect(pool.waitingCount).toBe(0);
			expect(pool.idleCount).toBe(1);
		});
	});

	it("取消之后正在等的借用立刻失败，晚到的连接立刻还回", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(3);
		await exhaust(pool, 1);
		const controller = new AbortController();
		const reason = new Error("stopped");
		const waiting = withBorrowLimit(
			5_000,
			async () => {
				await pool.connect();
			},
			{ gate, signal: controller.signal },
		).catch((error: unknown) => error);
		await eventually(() => expect(pool.waitingCount).toBe(1));
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		expect(gate.outstanding).toBe(1);
		held.shift()?.release();
		await eventually(() => {
			expect(gate.outstanding).toBe(0);
			expect(pool.idleCount).toBe(1);
		});
	});

	it("已经取消的借用不会去要连接", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(3);
		const controller = new AbortController();
		const reason = new Error("stopped");
		controller.abort(reason);
		const connect = vi.spyOn(pg.Pool.prototype, "connect");
		const failure = await withBorrowLimit(
			500,
			async () => {
				await pool.connect();
			},
			{ gate, signal: controller.signal },
		).catch((error: unknown) => error);
		expect(failure).toBe(reason);
		expect(gate.outstanding).toBe(0);
		expect(connect).not.toHaveBeenCalled();
	});

	it("接收连接的一方拒绝它时，这条连接被销毁，调用方拿到那个错误", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		const refusal = new Error("refused");
		const failure = await withBorrowLimit(
			500,
			async () => {
				await pool.connect();
			},
			{
				gate,
				claim: () => {
					throw refusal;
				},
			},
		).catch((error: unknown) => error);
		expect(failure).toBe(refusal);
		expect(gate.outstanding).toBe(0);
		await eventually(() => expect(pool.totalCount).toBe(0));
	});

	it("接收连接的一方可以提前结束这次借用，别人随即又能借", async () => {
		const { pool } = open(2);
		const gate = new AuthBorrowGate(2);
		let seen: GateTicket | undefined;
		const client = await withBorrowLimit(500, () => pool.connect(), {
			gate,
			claim: (_client, ticket) => {
				seen = ticket;
			},
		});
		expect(gate.outstanding).toBe(1);
		seen?.settle();
		expect(gate.outstanding).toBe(0);
		client.release();
		expect(gate.outstanding).toBe(0);
	});

	it("拿不到连接时报错，别人又能借", async () => {
		const { pool } = open(1);
		const gate = new AuthBorrowGate(2);
		vi.spyOn(pg.Pool.prototype, "connect").mockRejectedValueOnce(new Error("pool is broken"));
		const failure = await withBorrowLimit(
			500,
			async () => {
				await pool.connect();
			},
			gate,
		).catch((error: unknown) => error);
		expect((failure as Error).message).toBe("pool is broken");
		expect(gate.outstanding).toBe(0);
	});
	describe("借用的结局", () => {
		const settleTimer = (ms: number): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, ms));
		const fakeClient = () => {
			const release = vi.fn();
			return { client: { release } as unknown as pg.PoolClient, release };
		};
		const borrowAgain = async (pool: pg.Pool, gate: AuthBorrowGate): Promise<void> => {
			vi.restoreAllMocks();
			const client = await withBorrowLimit(500, () => pool.connect(), gate);
			expect(gate.outstanding).toBe(1);
			client.release();
			expect(gate.outstanding).toBe(0);
		};
		// 回调写法：返回每次通知的错误，第一次通知到达时 resolve。
		const callbackBorrow = (pool: pg.Pool, gate: AuthBorrowGate, ms: number) => {
			const notices: Array<Error | undefined> = [];
			let first!: () => void;
			const arrived = new Promise<void>((resolve) => {
				first = resolve;
			});
			const run = withBorrowLimit(
				ms,
				async () => {
					pool.connect((error) => {
						notices.push(error);
						first();
					});
					await arrived;
				},
				gate,
			);
			return { notices, run };
		};

		it("回调写法同步抛错时通知一次，占位归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const failure = new Error("connect threw");
			vi.spyOn(pg.Pool.prototype, "connect").mockImplementationOnce(() => {
				throw failure;
			});
			const { notices, run } = callbackBorrow(pool, gate, 30);
			await run;
			expect(gate.outstanding).toBe(0);
			await settleTimer(120);
			expect(notices).toEqual([failure]);
			expect(gate.outstanding).toBe(0);
			await borrowAgain(pool, gate);
		});

		it("回调写法异步失败时通知一次，占位归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const failure = new Error("connect failed");
			vi.spyOn(pg.Pool.prototype, "connect").mockImplementationOnce(((
				callback: (error: Error | undefined, client: undefined, done: () => void) => void,
			) => {
				queueMicrotask(() => callback(failure, undefined, () => {}));
			}) as never);
			const { notices, run } = callbackBorrow(pool, gate, 30);
			await run;
			await settleTimer(120);
			expect(notices).toEqual([failure]);
			expect(gate.outstanding).toBe(0);
			await borrowAgain(pool, gate);
		});

		it("回调写法迟到的连接被放弃时通知一次，占位在它到达后归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const { client, release } = fakeClient();
			const done = vi.fn();
			let deliver: (() => void) | undefined;
			vi.spyOn(pg.Pool.prototype, "connect").mockImplementationOnce(((
				callback: (error: Error | undefined, client: pg.PoolClient, done: () => void) => void,
			) => {
				deliver = () => callback(undefined, client, done);
			}) as never);
			const { notices, run } = callbackBorrow(pool, gate, 30);
			await run;
			expect(notices).toHaveLength(1);
			expect(notices[0]).toBeInstanceOf(BorrowTimeoutError);
			expect(gate.outstanding).toBe(1);
			deliver?.();
			expect(gate.outstanding).toBe(0);
			expect(done).toHaveBeenCalledTimes(1);
			expect(release).not.toHaveBeenCalled();
			await settleTimer(60);
			expect(notices).toHaveLength(1);
			await borrowAgain(pool, gate);
		});

		it("承诺写法同步抛错时通知一次，占位归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const failure = new Error("connect threw");
			vi.spyOn(pg.Pool.prototype, "connect").mockImplementationOnce(() => {
				throw failure;
			});
			const notices: unknown[] = [];
			const started = performance.now();
			await withBorrowLimit(
				2_000,
				async () => {
					await pool.connect();
				},
				gate,
			).catch((error: unknown) => notices.push(error));
			expect(performance.now() - started).toBeLessThan(1_000);
			expect(gate.outstanding).toBe(0);
			await settleTimer(60);
			expect(notices).toEqual([failure]);
			await borrowAgain(pool, gate);
		});

		it("承诺写法异步失败时通知一次，占位归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const failure = new Error("connect failed");
			vi.spyOn(pg.Pool.prototype, "connect").mockRejectedValueOnce(failure);
			const notices: unknown[] = [];
			await withBorrowLimit(
				30,
				async () => {
					await pool.connect();
				},
				gate,
			).catch((error: unknown) => notices.push(error));
			expect(gate.outstanding).toBe(0);
			await settleTimer(120);
			expect(notices).toEqual([failure]);
			await borrowAgain(pool, gate);
		});

		it("承诺写法迟到的连接被放弃时通知一次，占位在它到达后归零，之后还能借", async () => {
			const { pool } = open(1);
			const gate = new AuthBorrowGate(1);
			const { client, release } = fakeClient();
			let deliver: (() => void) | undefined;
			vi.spyOn(pg.Pool.prototype, "connect").mockImplementationOnce(
				() =>
					new Promise<pg.PoolClient>((resolve) => {
						deliver = () => resolve(client);
					}) as never,
			);
			const notices: unknown[] = [];
			await withBorrowLimit(
				30,
				async () => {
					await pool.connect();
				},
				gate,
			).catch((error: unknown) => notices.push(error));
			expect(notices).toHaveLength(1);
			expect(notices[0]).toBeInstanceOf(BorrowTimeoutError);
			expect(gate.outstanding).toBe(1);
			deliver?.();
			await eventually(() => expect(gate.outstanding).toBe(0));
			expect(release).toHaveBeenCalledTimes(1);
			await settleTimer(60);
			expect(notices).toHaveLength(1);
			await borrowAgain(pool, gate);
		});
	});
});
