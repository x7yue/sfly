// 事务进行中向连接池要连接的探测（#455 第 1 项第 1 步，`src/db/transaction-context.ts`）。原来经过一层函数调用、在闭包里拿着连接池的写法
// lint 拦不住（#380）；现在测试里一跑到就抛错，生产里照常给连接、记一条错误日志。这里钉住它抓得到什么、不该抓什么，以及事务里
// 起的各种异步工作（并行查询、不等待的工作、串行队列、常驻循环）在谁的上下文里跑。
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import {
	inTransaction,
	onPoolInTransaction,
	outsideTransaction,
	POOL_IN_TRANSACTION_ENV,
	POOL_IN_TRANSACTION_KNOWN_ENV,
	type PoolInTransaction,
	PoolInTransactionError,
} from "../src/db/transaction-context.js";
import { singleConnection } from "./support/single-connection.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

/** #380 的形状：预检在工厂函数的闭包里拿着连接池，被事务回调经一层函数调用调到。 */
const preflight = (deps: { db: Database["db"] }) => async () => {
	return await deps.db.execute(sql`select 1`);
};

/** 抛出的错误（drizzle 把查询的错误包一层 `Failed query`，原来的在 `cause` 里）。 */
const detectedIn = (error: unknown): PoolInTransactionError | undefined => {
	for (let e = error; e instanceof Error; e = e.cause)
		if (e instanceof PoolInTransactionError) return e;
	return undefined;
};
/** 等它失败，返回抛出的探测错误。 */
const rejection = async (promise: Promise<unknown> | undefined) =>
	detectedIn(
		await promise?.then(
			() => undefined,
			(error: unknown) => error,
		),
	);

describe("事务进行中向连接池要连接：测试里抛错", () => {
	let testDb: TestDatabase;
	let database: Database;

	beforeEach(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
	});
	afterEach(async () => {
		await database.close();
		await testDb.drop();
	});

	it("#380 的形状（事务回调经一层函数调用，在闭包里拿连接池查询）被抓到，报出调用位置", async () => {
		const check = preflight({ db: database.db });
		const failure = await rejection(
			database.db.transaction(async (tx) => {
				await tx.execute(sql`select 1`);
				await check();
			}),
		);
		expect(failure?.event.kind).toBe("query");
		// 调用位置是闭包里那个函数（它 await 了这次查询）。
		expect(failure?.event.site).toMatch(/test\/transaction-context\.test\.ts:\d+/);
	});

	it("事务里再从连接池开一个独立的事务（另一条连接）被抓到；用事务对象开保存点不算", async () => {
		await expect(
			database.db.transaction(async () => {
				await database.db.transaction(async (inner) => inner.execute(sql`select 1`));
			}),
		).rejects.toMatchObject({ event: { kind: "connect" } });
		await database.db.transaction(async (tx) => {
			await tx.transaction(async (savepoint) => savepoint.execute(sql`select 1`));
		});
	});

	it("不算的：事务里只用事务对象；事务之外用连接池；事务结束之后回调里遗留的工作再用连接池", async () => {
		await database.db.transaction(async (tx) => {
			expect(inTransaction()).toBe(true);
			await tx.execute(sql`select 1`);
		});
		expect(inTransaction()).toBe(false);
		await database.db.execute(sql`select 1`);

		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let leftover: Promise<unknown> | undefined;
		await database.db.transaction(async () => {
			leftover = gate.then(() => database.db.execute(sql`select 1`));
		});
		release();
		await expect(leftover).resolves.toBeDefined();
	});

	it("有意独立（outsideTransaction）：事务里经它用连接池不算，另一条连接上的写入不随事务回滚；它里面起的异步工作也在事务之外", async () => {
		await database.db.execute(sql`create table independent (v int)`);
		let nested: Promise<unknown> | undefined;
		await expect(
			database.db.transaction(async (tx) => {
				await tx.execute(sql`select 1`);
				await outsideTransaction(async () => {
					expect(inTransaction()).toBe(false);
					await database.db.execute(sql`insert into independent values (1)`);
					nested = new Promise((resolve) => setImmediate(resolve)).then(() =>
						database.db.execute(sql`insert into independent values (2)`),
					);
				});
				expect(inTransaction()).toBe(true);
				await nested;
				throw new Error("回滚");
			}),
		).rejects.toThrow("回滚");
		const rows = await database.db.execute(sql`select v from independent order by v`);
		expect(rows.rows).toEqual([{ v: 1 }, { v: 2 }]);
	});

	it("事务里并行地用连接池查询：每一条都被抓到", async () => {
		const events: string[] = [];
		await database.db.transaction(async () => {
			const settled = await Promise.allSettled([
				database.db.execute(sql`select 1`),
				database.db.execute(sql`select 2`),
			]);
			for (const s of settled) events.push(s.status);
		});
		expect(events).toEqual(["rejected", "rejected"]);
	});

	it("事务里起、不等它结束的工作：事务还没结束时它用连接池，被抓到（它继承了事务的上下文）", async () => {
		let started: Promise<unknown> | undefined;
		await database.db.transaction(async (tx) => {
			started = new Promise((resolve) => setImmediate(resolve)).then(() =>
				database.db.execute(sql`select 1`),
			);
			// 让它在事务还没结束时跑起来。
			await started.catch(() => {});
			await tx.execute(sql`select 1`);
		});
		expect(await rejection(started)).toBeInstanceOf(PoolInTransactionError);
	});

	it("串行队列：排队的人接在前一个后面（promise 链）时，排进去的工作在排队那一方的上下文里跑；常驻的循环取出来跑时不在", async () => {
		// 排队的人接在前一个后面（日志、指标、动作的 #serial 就是这样）：事务里排进去的工作继承事务的上下文。
		let tail: Promise<unknown> = Promise.resolve();
		const enqueue = (work: () => Promise<unknown>) => {
			const next = tail.then(work, work);
			tail = next.catch(() => {});
			return next;
		};
		let chained: Promise<unknown> | undefined;
		await database.db.transaction(async () => {
			chained = enqueue(() => database.db.execute(sql`select 1`));
			await chained.catch(() => {});
		});
		expect(await rejection(chained)).toBeInstanceOf(PoolInTransactionError);

		// 常驻的循环（在事务之外起的）取出工作来跑：工作在循环自己的上下文里，不算事务里。
		const pending: Array<{ work: () => Promise<unknown>; done: (v: unknown) => void }> = [];
		let wake = () => {};
		let stop = false;
		const loop = (async () => {
			while (!stop) {
				const item = pending.shift();
				if (item) {
					item.done(
						await item.work().then(
							(v) => v,
							(e: unknown) => e,
						),
					);
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		})();
		let looped: unknown;
		await database.db.transaction(async () => {
			looped = await new Promise((done) => {
				pending.push({ work: () => database.db.execute(sql`select 1`), done });
				wake();
			});
		});
		expect(looped).not.toBeInstanceOf(Error);
		stop = true;
		wake();
		await loop;
	});
});

describe("已知清单（待 #455 第 2 步决定）：调用位置和事务开在哪两样都对上才不抛，照样报出来", () => {
	let testDb: TestDatabase;
	let database: Database;
	let known: string | undefined;

	beforeEach(async () => {
		known = process.env[POOL_IN_TRANSACTION_KNOWN_ENV];
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
	});
	afterEach(async () => {
		if (known === undefined) delete process.env[POOL_IN_TRANSACTION_KNOWN_ENV];
		else process.env[POOL_IN_TRANSACTION_KNOWN_ENV] = known;
		await database.close();
		await testDb.drop();
	});

	it("vitest.config.ts 里的清单是空的（#455 第 2 步逐处决定之后）", () => {
		expect(JSON.parse(known ?? "")).toEqual([]);
	});

	it("清单里的那一处报给登记的处理、不抛；同一个调用位置换一个开事务的地方，和清单之外的位置，照样抛", async () => {
		const check = preflight({ db: database.db });
		const other = async () => database.db.execute(sql`select 2`);
		// 同一个调用位置（check 里那一行），事务开在两个地方。「事务开在哪」取的是事务回调开始执行时异步调用栈里第一个 await 它的
		// 帧，所以这里各自 await 自己开的事务。
		const viaA = async () => await database.db.transaction(async () => check());
		const viaB = async () => await database.db.transaction(async () => check());

		const first = await rejection(viaA());
		if (!first) throw new Error("没有抛出探测错误");
		expect(first.event.transaction).toMatch(/test\/transaction-context\.test\.ts:\d+:\d+/);
		process.env[POOL_IN_TRANSACTION_KNOWN_ENV] = JSON.stringify([
			{ site: first.event.site, transaction: first.event.transaction },
		]);

		const events: PoolInTransaction[] = [];
		const off = onPoolInTransaction((event) => events.push(event));
		try {
			await expect(viaA()).resolves.toBeDefined();
			expect(events.map((e) => [e.kind, e.site, e.transaction, e.known])).toEqual([
				["query", first.event.site, first.event.transaction, true],
			]);

			const elsewhere = await rejection(viaB());
			expect(elsewhere?.event.site).toBe(first.event.site);
			expect(elsewhere?.event.transaction).not.toBe(first.event.transaction);
			expect(elsewhere?.event.known).toBeUndefined();

			const outside = await rejection(
				(async () => await database.db.transaction(async () => other()))(),
			);
			expect(outside?.event.site).not.toBe(first.event.site);
			expect(events).toHaveLength(1);
		} finally {
			off();
		}
	});

	it("清单只认原样相等：同一个文件、同一个函数里换一行也抛", async () => {
		const check = preflight({ db: database.db });
		const via = async () => await database.db.transaction(async () => check());
		const first = await rejection(via());
		if (!first) throw new Error("没有抛出探测错误");
		const line = (at: string, delta: number) =>
			at.replace(/:(\d+):(\d+)$/, (_, l: string, c: string) => `:${Number(l) + delta}:${c}`);
		process.env[POOL_IN_TRANSACTION_KNOWN_ENV] = JSON.stringify([
			{ site: line(first.event.site, 1), transaction: first.event.transaction },
			{ site: first.event.site, transaction: line(first.event.transaction ?? "", 1) },
		]);
		expect(await rejection(via())).toBeInstanceOf(PoolInTransactionError);
		// 两样都对上就不抛（上面抛错不是因为别的）。
		process.env[POOL_IN_TRANSACTION_KNOWN_ENV] = JSON.stringify([
			{ site: first.event.site, transaction: first.event.transaction },
		]);
		await expect(via()).resolves.toBeDefined();
	});
});

describe("生产里：照常给连接，交给登记的处理记日志", () => {
	let testDb: TestDatabase;
	let database: Database;
	let mode: string | undefined;

	beforeEach(async () => {
		mode = process.env[POOL_IN_TRANSACTION_ENV];
		delete process.env[POOL_IN_TRANSACTION_ENV];
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
	});
	afterEach(async () => {
		if (mode === undefined) delete process.env[POOL_IN_TRANSACTION_ENV];
		else process.env[POOL_IN_TRANSACTION_ENV] = mode;
		await database.close();
		await testDb.drop();
	});

	it("事务里经一层函数用了连接池：查询照常完成（今天的行为），处理收到调用位置", async () => {
		const events: PoolInTransaction[] = [];
		const off = onPoolInTransaction((event) => events.push(event));
		const check = preflight({ db: database.db });
		const result = await database.db.transaction(async () => check());
		off();
		expect(result.rows).toEqual([{ "?column?": 1 }]);
		expect(events.map((e) => [e.kind, /transaction-context\.test\.ts/.test(e.site)])).toEqual([
			["query", true],
		]);
	});
});

describe("只有一个连接的连接池上也抓得到（不必等到卡死）", () => {
	it("事务占着唯一的连接时经一层函数用连接池：立刻抛错，不是等 1 秒超时", async () => {
		const testDb = await createTestDatabase();
		const single = singleConnection(testDb.url);
		try {
			const check = preflight({ db: single.db });
			const startedAt = Date.now();
			expect(await rejection(single.db.transaction(async () => check()))).toBeInstanceOf(
				PoolInTransactionError,
			);
			expect(Date.now() - startedAt).toBeLessThan(1000);
		} finally {
			await single.end();
			await testDb.drop();
		}
	});
});
