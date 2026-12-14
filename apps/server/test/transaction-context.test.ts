// 事务进行中向连接池要连接的探测（#455 第 1 项第 1 步，`src/db/transaction-context.ts`）。原来经过一层函数调用、在闭包里拿着连接池的写法
// lint 拦不住（#380）；现在测试里一跑到就抛错，生产里照常给连接、记一条错误日志。这里钉住它抓得到什么、不该抓什么，以及事务里
// 起的各种异步工作（并行查询、不等待的工作、串行队列、常驻循环）在谁的上下文里跑。
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import {
	CheckedPool,
	inTransaction,
	onPoolInTransaction,
	outsideTransaction,
	POOL_IN_TRANSACTION_CODE,
	POOL_IN_TRANSACTION_ENV,
	type PoolInTransaction,
	PoolInTransactionError,
} from "../src/db/transaction-context.js";
import { eventually } from "./support/eventually.js";
import { PgProxy } from "./support/pg-proxy.js";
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

	it("正常保存（经 db.transaction 借连接、begin、提交、还连接）在 throw 模式下不报", async () => {
		// 借出连接的记录从 `db.transaction(...)` 一开始就开着，但「事务回调正在执行」的判定（`open`）仍然只在回调里为 true：
		// drizzle 开事务时借连接的那一步不能算成「事务里向连接池要连接」——算成这样每次事务都会报（#646 必改 1）。
		await database.db.execute(sql`create table saved (v int)`);
		for (let i = 0; i < 3; i++) {
			await database.db.transaction(async (tx) => {
				expect(inTransaction()).toBe(true);
				await tx.execute(sql`insert into saved values (${i})`);
			});
			expect(inTransaction()).toBe(false);
		}
		const rows = await database.db.execute(sql`select count(*)::int as n from saved`);
		expect(rows.rows).toEqual([{ n: 3 }]);
	});

	it("事务回调里直接用连接池查询（pool.query）、或者用 db.transaction 另开一个事务，照样报", async () => {
		const direct = await rejection(
			database.db.transaction(async () => {
				await database.pool.query("select 1");
			}),
		);
		expect(direct?.event.kind).toBe("query");
		expect(direct?.event.site).toMatch(/test\/transaction-context\.test\.ts:\d+/);
		// 另开一个事务的那条连接也算（套在别人的事务回调里开事务：#646 必改 1 之后仍然报）。
		const nested = await rejection(
			database.db.transaction(async () => {
				await database.db.transaction(async (tx) => tx.execute(sql`select 1`));
			}),
		);
		expect(nested?.event.kind).toBe("connect");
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

describe("生产里：照常给连接，交给登记的处理记日志", () => {
	let testDb: TestDatabase;
	let database: Database;
	let mode: string | undefined;
	let logged: Error[];

	beforeEach(async () => {
		mode = process.env[POOL_IN_TRANSACTION_ENV];
		delete process.env[POOL_IN_TRANSACTION_ENV];
		testDb = await createTestDatabase();
		logged = [];
		database = openDatabase(testDb.url, (error) => logged.push(error));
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
		// openDatabase 和连接出错一样交给 onError 记一条错误日志（控制面的错误日志），调用栈是要连接那一刻的。
		expect(logged).toHaveLength(1);
		expect(logged[0]).toBeInstanceOf(PoolInTransactionError);
		expect(logged[0]?.message).toContain(events[0]?.site);
		expect(logged[0]?.stack).toBe(events[0]?.stack);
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

describe("装在 databaseOn 造的连接池和 db 实例上（#455 第 1 项第 3 步）", () => {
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

	it("直接在 openDatabase 的 db 上开事务（不经任何别的入口）也记进上下文：回调里经一层函数用连接池被抓到；保存点里仍在事务里", async () => {
		const check = preflight({ db: database.db });
		const failure = await rejection(
			database.db.transaction(async (tx) => {
				expect(inTransaction()).toBe(true);
				await tx.transaction(async () => {
					expect(inTransaction()).toBe(true);
				});
				await check();
			}),
		);
		expect(failure?.event.kind).toBe("query");
		expect(database.pool).toBeInstanceOf(CheckedPool);
	});

	it("别处自己用 drizzle 和 pg.Pool 造的 db，开事务不记进上下文，事务里用它的连接池也报不出来：所以 lint 规则 db-construction 不许别处自己造", async () => {
		// biome-ignore lint/plugin/db-construction: 这条测试就是要证明自己造的连接池和 db 不带探测
		const pool = new pg.Pool({ connectionString: testDb.url, max: 2 });
		try {
			// biome-ignore lint/plugin/db-construction: 同上
			const own = drizzle(pool);
			const result = await own.transaction(async () => {
				expect(inTransaction()).toBe(false);
				return await own.execute(sql`select 1`);
			});
			expect(result.rows).toEqual([{ "?column?": 1 }]);
		} finally {
			await pool.end();
		}
	});

	it("报出的错误带固定关键字 pool_in_transaction（说明的开头和 code），日志里按它统计", async () => {
		const failure = await rejection(
			database.db.transaction(async () => preflight({ db: database.db })()),
		);
		expect(failure?.code).toBe(POOL_IN_TRANSACTION_CODE);
		expect(failure?.message.startsWith(`${POOL_IN_TRANSACTION_CODE}：`)).toBe(true);
	});
});

describe("BEGIN 失败时借出去的连接还给连接池（#646 必改 1、2）", () => {
	let testDb: TestDatabase;
	let proxy: PgProxy;
	let database: Database;

	beforeEach(async () => {
		testDb = await createTestDatabase();
		proxy = await PgProxy.start(testDb.url);
		database = openDatabase(proxy.urlFor(testDb.url), () => {});
	});
	afterEach(async () => {
		await database.close();
		await proxy.close();
		await testDb.drop();
	});

	it("BEGIN 断掉 5 次之后池子里的连接数回到断开之前：drizzle 没还的那条替它还，不留在池子里", async () => {
		// 断开之前的基线：一条好连接。
		await database.db.transaction(async (tx) => tx.execute(sql`select 1`));
		const baseline = database.pool.totalCount;
		expect(baseline).toBe(1);

		for (let i = 0; i < 5; i++) {
			proxy.arm(/^begin/i, "drop", `begin-${i}`);
			await expect(
				database.db.transaction(async (tx) => tx.execute(sql`select 1`)),
			).rejects.toThrow();
			// 断掉的连接被池子摘掉（总数不会涨过断开之前）；没有借出去不还的连接（涨上去的就是泄漏）。
			await eventually(() => {
				expect(database.pool.totalCount).toBeLessThanOrEqual(baseline);
				expect(database.pool.totalCount - database.pool.idleCount).toBe(0);
			});
		}
		expect(proxy.armed).toBe(0);
		expect(proxy.fired).toHaveLength(5);
		expect(database.pool.totalCount).toBeLessThanOrEqual(baseline);
		// 池子仍然能用（下一次事务借得到连接）。
		await expect(
			database.db.transaction(async (tx) => tx.execute(sql`select 1`)),
		).resolves.toBeDefined();
	});
});
