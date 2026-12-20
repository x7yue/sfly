// 握手认证的数据库访问。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { systemClock } from "../src/clock.js";
import { AuthBorrowGate } from "../src/db/auth-gate.js";
import {
	AuthAborted,
	type AuthTransactionOptions,
	authTransaction,
	isAuthAborted,
	isAuthBusy,
} from "../src/db/auth-transaction.js";
import { openDatabase } from "../src/db/database.js";
import { isBusy, isStatementTimeout } from "../src/db/engine-waits.js";
import { BorrowBusyError, BorrowTimeoutError } from "../src/db/transaction-context.js";
import { type AuthDatabase, aliveBackends, authDatabase, ManualTimers } from "./support/auth-db.js";
import { eventually } from "./support/eventually.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const rejection = (work: Promise<unknown>): Promise<unknown> =>
	work.then(
		() => {
			throw new Error("应该失败");
		},
		(error: unknown) => error,
	);

describe("认证的数据库访问", () => {
	let testDb: TestDatabase;
	let admin: pg.Client;
	let database: AuthDatabase | undefined;
	const held: pg.PoolClient[] = [];
	const extra: pg.Client[] = [];

	beforeAll(async () => {
		testDb = await createTestDatabase("sfly_auth_tx");
		admin = new pg.Client({ connectionString: testDb.url });
		await admin.connect();
		await admin.query("create table auth_probe (id int primary key, note text)");
	});
	beforeEach(async () => {
		await admin.query("truncate auth_probe");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const client of held.splice(0)) client.release();
		for (const client of extra.splice(0)) await client.end().catch(() => {});
		await database?.close();
		database = undefined;
	});
	afterAll(async () => {
		await admin.end();
		await testDb.drop();
	});

	const open = (max: number): AuthDatabase => {
		database = authDatabase(testDb.url, max);
		return database;
	};
	const exhaust = async (pool: pg.Pool, max: number): Promise<void> => {
		for (let i = 0; i < max; i++) held.push(await pool.connect());
	};
	const options = (
		gate: AuthBorrowGate,
		overrides: Partial<AuthTransactionOptions> = {},
	): AuthTransactionOptions => ({
		deadline: performance.now() + 10_000,
		gate,
		borrowMs: 1_000,
		statementMs: 1_000,
		...overrides,
	});
	const sawStatement = (db: AuthDatabase, marker: string): boolean =>
		db.statements.some((text) => text.includes(marker));
	const setting = async (
		tx: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> },
		name: string,
	) => {
		const { rows } = await tx.execute(
			sql`select setting::int as value from pg_settings where name = ${name}`,
		);
		return (rows[0] as { value: number }).value;
	};

	describe("正常完成", () => {
		it("返回认证的结果，连接用完归还", async () => {
			const { db, pool } = open(3);
			const gate = new AuthBorrowGate(3);
			const result = await authTransaction(db, options(gate), async (tx, check) => {
				await check.step();
				const { rows } = await tx.execute(sql`select 41 + 1 as answer`);
				return (rows[0] as { answer: number }).answer;
			});
			expect(result).toBe(42);
			expect(gate.outstanding).toBe(0);
			expect(gate.orphans).toBe(0);
			expect(pool.idleCount).toBe(1);
			expect(pool.waitingCount).toBe(0);
		});

		it("整个认证只占用一条连接", async () => {
			const { db, pool } = open(5);
			const gate = new AuthBorrowGate(5);
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			await authTransaction(db, options(gate), async (tx, check) => {
				for (let i = 0; i < 4; i++) {
					await check.step();
					await tx.execute(sql`select 1`);
				}
			});
			expect(connect).toHaveBeenCalledTimes(1);
			expect(pool.totalCount).toBe(1);
		});

		it("认证里的写入随事务一起提交", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			await authTransaction(db, options(gate), async (tx, check) => {
				await check.step();
				await tx.execute(sql`insert into auth_probe values (1, 'kept')`);
			});
			const { rows } = await admin.query("select note from auth_probe");
			expect(rows).toEqual([{ note: "kept" }]);
		});

		it("认证自己出错就回滚，错误原样抛出，连接归还", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(2);
			const failure = new Error("verify failed");
			const thrown = await rejection(
				authTransaction(db, options(gate), async (tx, check) => {
					await check.step();
					await tx.execute(sql`insert into auth_probe values (1, 'dropped')`);
					throw failure;
				}),
			);
			expect(thrown).toBe(failure);
			expect(isAuthBusy(thrown)).toBe(false);
			expect((await admin.query("select 1 from auth_probe")).rowCount).toBe(0);
			expect(gate.outstanding).toBe(0);
			expect(pool.idleCount).toBe(1);
		});
	});

	describe("借连接", () => {
		it("繁忙时立刻拒绝，不去要连接", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(1);
			gate.place();
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			const thrown = await rejection(authTransaction(db, options(gate), async () => 1));
			expect(thrown).toBeInstanceOf(BorrowBusyError);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(connect).not.toHaveBeenCalled();
			expect(pool.totalCount).toBe(0);
			expect(gate.outstanding).toBe(1);
		});

		it("有遗留的连接没确认退出时也是繁忙", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(1);
			gate.addOrphan(1, 0);
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			const thrown = await rejection(authTransaction(db, options(gate), async () => 1));
			expect(isAuthBusy(thrown)).toBe(true);
			expect(connect).not.toHaveBeenCalled();
			expect(pool.totalCount).toBe(0);
		});

		it("要连接时等不到就在自己的等待时间内结束", async () => {
			const { db, pool } = open(1);
			const gate = new AuthBorrowGate(3);
			await exhaust(pool, 1);
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(db, options(gate, { borrowMs: 100, statementMs: 8_000 }), async () => 1),
			);
			expect(performance.now() - started).toBeLessThan(1_500);
			expect(thrown).toBeInstanceOf(BorrowTimeoutError);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(isStatementTimeout(thrown)).toBe(false);
		});

		it("已经过期就不借连接，什么语句也不发", async () => {
			const { db, pool, statements } = open(2);
			const gate = new AuthBorrowGate(2);
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			const thrown = await rejection(
				authTransaction(db, options(gate, { deadline: performance.now() - 1 }), async () => 1),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(connect).not.toHaveBeenCalled();
			expect(statements).toEqual([]);
			expect(gate.outstanding).toBe(0);
			expect(pool.totalCount).toBe(0);
		});

		it("已经取消就不借连接", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const controller = new AbortController();
			controller.abort();
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			const thrown = await rejection(
				authTransaction(db, options(gate, { signal: controller.signal }), async () => 1),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(connect).not.toHaveBeenCalled();
			expect(gate.outstanding).toBe(0);
		});

		it("等连接的时候过期了，立刻放弃，晚到的连接立刻还回", async () => {
			const { db, pool } = open(1);
			const gate = new AuthBorrowGate(3);
			await exhaust(pool, 1);
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(
					db,
					options(gate, { deadline: performance.now() + 150, borrowMs: 8_000 }),
					async () => 1,
				),
			);
			expect(performance.now() - started).toBeLessThan(1_500);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(isAuthBusy(thrown)).toBe(true);
			held.shift()?.release();
			await eventually(() => {
				expect(gate.outstanding).toBe(0);
				expect(pool.waitingCount).toBe(0);
				expect(pool.idleCount).toBe(1);
			});
		});

		it("开事务就失败了，借到的连接销毁，错误原样抛出", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(2);
			const failure = new Error("begin refused");
			pool.on("connect", (client) => {
				const query = client.query.bind(client) as (...args: unknown[]) => unknown;
				client.query = ((...args: unknown[]) => {
					const first = args[0];
					const text =
						typeof first === "string" ? first : String((first as { text?: string }).text);
					return /^\s*begin/i.test(text) ? Promise.reject(failure) : query(...args);
				}) as typeof client.query;
			});
			const thrown = await rejection(authTransaction(db, options(gate), async () => 1));
			expect((thrown as Error).message).toContain("begin");
			expect(gate.outstanding).toBe(0);
			await eventually(() => expect(pool.totalCount).toBe(0));
			expect(pool.waitingCount).toBe(0);
		});

		it("借到连接时已经过期，这条连接立刻销毁", async () => {
			const { db, pool, statements } = open(1);
			const gate = new AuthBorrowGate(3);
			const timers = new ManualTimers();
			await exhaust(pool, 1);
			const pending = rejection(
				authTransaction(
					db,
					options(gate, { deadline: 100, borrowMs: 60_000, now: () => timers.now, timers }),
					async () => 1,
				),
			);
			await eventually(() => expect(pool.waitingCount).toBe(1));
			timers.now = 101;
			held.shift()?.release();
			const thrown = await pending;
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(gate.outstanding).toBe(0);
			expect(statements).toEqual([]);
			await eventually(() => expect(pool.totalCount).toBe(0));
		});
	});

	describe("语句", () => {
		it("语句执行太久就以繁忙结束，认证没有结果", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(2);
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(db, options(gate, { statementMs: 150 }), async (tx, check) => {
					await check.step();
					await tx.execute(sql`select pg_sleep(5)`);
				}),
			);
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(isStatementTimeout(thrown)).toBe(true);
			expect(isBusy(thrown)).toBe(true);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(isAuthAborted(thrown)).toBe(false);
			expect(gate.outstanding).toBe(0);
			await eventually(() => expect(pool.idleCount).toBe(1));
		});

		it("被其他事务挡住时也会及时结束", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			await admin.query("insert into auth_probe values (1, 'locked')");
			const holder = new pg.Client({ connectionString: testDb.url });
			extra.push(holder);
			await holder.connect();
			await holder.query("begin");
			await holder.query("select * from auth_probe for update");
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(db, options(gate, { statementMs: 150 }), async (tx, check) => {
					await check.step();
					await tx.execute(sql`select * from auth_probe for update`);
				}),
			);
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(isBusy(thrown)).toBe(true);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(gate.outstanding).toBe(0);
			await holder.query("rollback");
		});

		it("快到期时语句更早结束，不会拖过期限", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const [first, second] = await authTransaction(
				db,
				options(gate, { deadline: performance.now() + 700, statementMs: 5_000 }),
				async (tx, check) => {
					await check.step();
					const first = await setting(tx, "statement_timeout");
					await new Promise((resolve) => setTimeout(resolve, 400));
					await check.step();
					const second = await setting(tx, "statement_timeout");
					return [first, second] as const;
				},
			);
			expect(first).toBeLessThanOrEqual(700);
			expect(first).toBeGreaterThan(400);
			expect(second).toBeLessThan(first);
			expect(second).toBeLessThanOrEqual(300);
			expect(second).toBeGreaterThan(0);
		});

		it("事务运行中，认证仍然按期结束", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const [first, second, statement] = await authTransaction(
				db,
				options(gate, { deadline: performance.now() + 900, statementMs: 5_000 }),
				async (tx, check) => {
					await check.step();
					const first = await setting(tx, "transaction_timeout");
					await new Promise((resolve) => setTimeout(resolve, 400));
					await check.step();
					const second = await setting(tx, "transaction_timeout");
					return [first, second, await setting(tx, "statement_timeout")] as const;
				},
			);
			expect(first).toBeGreaterThan(0);
			expect(first).toBeLessThanOrEqual(900);
			expect(second).toBe(first);
			expect(statement).toBeLessThan(first);
		});

		it("事务里调整设置不会改变事务的结束时间", async () => {
			const client = new pg.Client({ connectionString: testDb.url });
			client.on("error", () => {});
			await client.connect();
			try {
				await client.query("begin");
				await client.query("select set_config('transaction_timeout', '1000ms', true)");
				const set = performance.now();
				await new Promise((resolve) => setTimeout(resolve, 500));
				await client.query("select set_config('transaction_timeout', '200ms', true)");
				const thrown = await rejection(client.query("select pg_sleep(3)"));
				expect((thrown as { code?: string }).code).toBe("25P04");
				const ended = performance.now() - set;
				expect(ended).toBeGreaterThan(850);
				expect(ended).toBeLessThan(1_300);
			} finally {
				await client.end().catch(() => {});
			}
		});

		it("语句的等待不会放宽", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const limit = await authTransaction(
				db,
				options(gate, { deadline: performance.now() + 60_000, statementMs: 200 }),
				async (tx, check) => {
					await check.step();
					return setting(tx, "statement_timeout");
				},
			);
			expect(limit).toBe(200);
		});

		it("已经过期就不再发语句", async () => {
			const db = open(2);
			const gate = new AuthBorrowGate(2);
			const timers = new ManualTimers();
			let clock = 0;
			const thrown = await rejection(
				authTransaction(
					db.db,
					options(gate, { deadline: 1_000, now: () => clock, timers }),
					async (tx, check) => {
						await check.step();
						await tx.execute(sql`select 'marker_first'`);
						clock = 1_001;
						await check.step();
						await tx.execute(sql`select 'marker_second'`);
					},
				),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(sawStatement(db, "marker_first")).toBe(true);
			expect(sawStatement(db, "marker_second")).toBe(false);
			expect(gate.outstanding).toBe(0);
			expect(db.pool.idleCount).toBe(1);
		});

		it("恰好到期的那一刻也算超时", async () => {
			const db = open(2);
			const gate = new AuthBorrowGate(2);
			const timers = new ManualTimers();
			let clock = 0;
			const thrown = await rejection(
				authTransaction(
					db.db,
					options(gate, { deadline: 1_000, now: () => clock, timers }),
					async (tx, check) => {
						clock = 1_000;
						await check.step();
						await tx.execute(sql`select 'marker_at_deadline'`);
					},
				),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(sawStatement(db, "marker_at_deadline")).toBe(false);
		});

		it("取消之后不再发语句", async () => {
			const db = open(2);
			const gate = new AuthBorrowGate(2);
			const controller = new AbortController();
			const thrown = await rejection(
				authTransaction(db.db, options(gate, { signal: controller.signal }), async (tx, check) => {
					await check.step();
					await tx.execute(sql`select 'marker_before_cancel'`);
					controller.abort();
					await check.step();
					await tx.execute(sql`select 'marker_after_cancel'`);
				}),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(sawStatement(db, "marker_before_cancel")).toBe(true);
			expect(sawStatement(db, "marker_after_cancel")).toBe(false);
			expect(gate.outstanding).toBe(0);
		});

		it("过期之后才到的结果一律丢弃", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const timers = new ManualTimers();
			let clock = 0;
			const thrown = await rejection(
				authTransaction(
					db,
					options(gate, { deadline: 1_000, now: () => clock, timers }),
					async (tx, check) => {
						await check.step();
						await tx.execute(sql`select 1`);
						clock = 1_500;
						return "verified";
					},
				),
			);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(gate.outstanding).toBe(0);
		});
	});

	describe("到期时", () => {
		it("认证到期后请求结束", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(2);
			let pid = 0;
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(
					db,
					options(gate, { deadline: performance.now() + 300, statementMs: 8_000 }),
					async (tx, check) => {
						await check.step();
						const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
						pid = (rows[0] as { pid: number }).pid;
						await tx.execute(
							sql`select set_config('statement_timeout', '0', true), set_config('transaction_timeout', '0', true), set_config('lock_timeout', '0', true)`,
						);
						await tx.execute(sql`select pg_sleep(2)`);
					},
				),
			);
			const elapsed = performance.now() - started;
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(elapsed).toBeGreaterThanOrEqual(250);
			expect(elapsed).toBeLessThan(1_200);
			expect(gate.outstanding).toBe(0);
			expect(gate.orphanList().map((o) => o.pid)).toEqual([pid]);
			expect(gate.orphanList()[0]?.destroyedAt).toBeGreaterThan(0);
			await eventually(() => expect(pool.totalCount).toBe(0));
			expect(await aliveBackends(admin, [pid])).toEqual([pid]);
			await eventually(async () => expect(await aliveBackends(admin, [pid])).toEqual([]), 8_000);
			for (const orphan of gate.orphanList()) gate.removeOrphan(orphan);
		});

		it("事务空着的时候到期：连接自己退出，不留遗留", async () => {
			const { db, pool } = open(2);
			const gate = new AuthBorrowGate(2);
			let pid = 0;
			let aliveWhileIdle: number[] = [];
			const timers = new ManualTimers();
			const thrown = await rejection(
				authTransaction(
					db,
					options(gate, { deadline: performance.now() + 300, timers }),
					async (tx, check) => {
						await check.step();
						const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
						pid = (rows[0] as { pid: number }).pid;
						await new Promise((resolve) => setTimeout(resolve, 700));
						aliveWhileIdle = await aliveBackends(admin, [pid]);
						await check.step();
					},
				),
			);
			expect(aliveWhileIdle).toEqual([]);
			expect(thrown).toBeInstanceOf(AuthAborted);
			expect(gate.outstanding).toBe(0);
			expect(gate.orphans).toBe(0);
			await eventually(async () => expect(await aliveBackends(admin, [pid])).toEqual([]), 5_000);
			await eventually(() => expect(pool.totalCount).toBe(0));
		});

		it("数据库自己先结束了事务：连接断了，认证以超时结束", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const timers = new ManualTimers();
			const started = performance.now();
			const thrown = await rejection(
				authTransaction(
					db,
					options(gate, { deadline: performance.now() + 300, timers }),
					async (tx, check) => {
						await check.step();
						await tx.execute(sql`select set_config('statement_timeout', '0', true)`);
						await tx.execute(sql`select pg_sleep(3)`);
					},
				),
			);
			expect(performance.now() - started).toBeLessThan(1_500);
			expect(isAuthBusy(thrown)).toBe(true);
			expect(gate.outstanding).toBe(0);
		});

		it("认证做完之后，到期也不再有任何动作", async () => {
			const { db } = open(2);
			const gate = new AuthBorrowGate(2);
			const timers = new ManualTimers();
			await authTransaction(db, options(gate, { timers }), async (_tx, check) => {
				await check.step();
				expect(timers.pending).toBe(1);
			});
			expect(timers.pending).toBe(0);
			expect(gate.orphans).toBe(0);
		});
	});

	describe("数据库连接都被占用的时候", () => {
		it("同时来很多认证：一部分去要连接，其余立刻繁忙，空出来之后排着的全部处理完", async () => {
			const n = 3;
			const { db, pool } = open(n);
			const gate = new AuthBorrowGate(n);
			await exhaust(pool, n);
			const connect = vi.spyOn(pg.Pool.prototype, "connect");
			let highestWaiting = 0;
			const sampler = setInterval(() => {
				highestWaiting = Math.max(highestWaiting, pool.waitingCount);
			}, 2);
			const attempts = Array.from({ length: 4 * n }, () =>
				rejection(
					authTransaction(
						db,
						options(gate, { borrowMs: 150, deadline: performance.now() + 400 }),
						async () => 1,
					),
				),
			);
			const results = await Promise.all(attempts);
			clearInterval(sampler);
			expect(results.every((e) => isAuthBusy(e))).toBe(true);
			expect(results.filter((e) => e instanceof BorrowBusyError)).toHaveLength(3 * n);
			expect(connect).toHaveBeenCalledTimes(n);
			expect(highestWaiting).toBeLessThanOrEqual(n);
			expect(pool.waitingCount).toBe(n);
			expect(gate.outstanding).toBe(n);
			expect(isAuthBusy(await rejection(authTransaction(db, options(gate), async () => 1)))).toBe(
				true,
			);
			expect(pool.waitingCount).toBe(n);
			held.shift()?.release();
			await eventually(() => {
				expect(pool.waitingCount).toBe(0);
				expect(gate.outstanding).toBe(0);
			});
			for (const client of held.splice(0)) client.release();
			expect(await authTransaction(db, options(gate), async () => "again")).toBe("again");
		});

		it("不受限的借用不受认证的影响", async () => {
			const { db, pool } = open(3);
			const gate = new AuthBorrowGate(1);
			gate.place();
			const thrown = await rejection(authTransaction(db, options(gate), async () => 1));
			expect(isAuthBusy(thrown)).toBe(true);
			const { rows } = await pool.query("select 1 as one");
			expect(rows[0]).toEqual({ one: 1 });
		});
	});

	describe("判断繁忙", () => {
		it("超时、繁忙、数据库的超时都算繁忙，别的错误不算", () => {
			expect(isAuthBusy(new AuthAborted())).toBe(true);
			expect(isAuthBusy(new BorrowBusyError())).toBe(true);
			expect(isAuthBusy(new BorrowTimeoutError())).toBe(true);
			expect(isAuthBusy(Object.assign(new Error("x"), { code: "57014" }))).toBe(true);
			expect(isAuthBusy(Object.assign(new Error("x"), { code: "55P03" }))).toBe(true);
			expect(isAuthBusy(new Error("other", { cause: new AuthAborted() }))).toBe(true);
			expect(isAuthBusy(new Error("other"))).toBe(false);
			expect(isAuthBusy(Object.assign(new Error("x"), { code: "23505" }))).toBe(false);
		});

		it("认证中止的错误里不带 Agent 发来的任何东西", () => {
			expect(new AuthAborted().message).not.toMatch(/token|name/i);
		});
	});
});

describe("认证有期限时走独立的事务", () => {
	let testDb: TestDatabase;
	let database: AuthDatabase | undefined;

	beforeAll(async () => {
		testDb = await createTestDatabase("sfly_auth_fn");
		const opened = openDatabase(testDb.url, () => {});
		try {
			await opened.migrate();
		} finally {
			await opened.close();
		}
	}, 60_000);
	afterEach(async () => {
		await database?.close();
		database = undefined;
	});
	afterAll(async () => {
		await testDb.drop();
	});

	const authenticator = (): { auth: AgentAuthenticator; db: AuthDatabase } => {
		database = authDatabase(testDb.url, 3);
		return { auth: new AgentAuthenticator({ db: database.db, clock: systemClock }), db: database };
	};

	it("有期限时给出的结果和没有期限时一样，每条语句都在同一个事务里", async () => {
		const { auth, db } = authenticator();
		const gate = new AuthBorrowGate(3);
		const plain = await auth.authenticate(undefined, "ghost-agent");
		const connections = vi.spyOn(pg.Pool.prototype, "connect");
		const before = db.statements.length;
		const gated = await auth.authenticate(undefined, "ghost-agent", {
			gate,
			deadline: performance.now() + 5_000,
		});
		expect(gated).toEqual(plain);
		expect(gated.ok).toBe(false);
		expect(connections).toHaveBeenCalledTimes(1);
		connections.mockRestore();
		const issued = db.statements.slice(before);
		expect(issued[0]).toMatch(/^begin/i);
		expect(issued.at(-1)).toMatch(/^commit/i);
		expect(gate.outstanding).toBe(0);
	});

	it("已经过期就不发任何语句", async () => {
		const { auth, db } = authenticator();
		const gate = new AuthBorrowGate(3);
		const thrown = await rejection(
			auth.authenticate(undefined, "ghost-agent", { gate, deadline: performance.now() - 1 }),
		);
		expect(isAuthBusy(thrown)).toBe(true);
		expect(db.statements).toEqual([]);
	});

	it("认证中途过期就停在下一条语句之前", async () => {
		const { auth, db } = authenticator();
		const gate = new AuthBorrowGate(3);
		const timers = new ManualTimers();
		// 不认识的令牌：要查库（不是空 token 直接拒绝），才会在语句之间被期限打断。
		const token = "sfly_agt_not-a-real-token";
		const full = await auth.authenticate(token, "ghost-agent", {
			gate,
			deadline: 1_000,
			now: () => timers.now,
			timers,
		});
		const fullCount = db.statements.length;
		db.statements.length = 0;
		let reads = 0;
		const thrown = await rejection(
			auth.authenticate(token, "ghost-agent", {
				gate,
				deadline: 1_000,
				// 第一条语句（开始事务）之后过期：不再发下一条语句。
				now: () => (reads++ < 4 ? 0 : 1_001),
				timers,
			}),
		);
		expect(full.ok).toBe(false);
		expect(isAuthBusy(thrown)).toBe(true);
		expect(db.statements.length).toBeLessThan(fullCount);
		expect(gate.outstanding).toBe(0);
	});
});
