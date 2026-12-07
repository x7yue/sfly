// 繁忙时一次处理里的数据库操作：每一步都会结束，不拖住其它处理。夹具自己用 openDatabase 开数据库。
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentAuth, AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { AgentHub } from "../src/agents/agent-hub.js";
import { type Database, openDatabase } from "../src/db/database.js";
import {
	configureEngineWaits,
	engineTransaction,
	isBorrowTimeout,
} from "../src/db/engine-waits.js";
import { POOL_IN_TRANSACTION_ENV, PoolInTransactionError } from "../src/db/transaction-context.js";
import { MetricRetention } from "../src/metrics/metric-retention.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { ManualClock } from "./support/manual-clock.js";
import { within } from "./support/row-hold.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const LIMIT_MS = 300;
const GRACE_MS = 1000;
const OUTER_MS = LIMIT_MS * 5;

describe("繁忙时一次处理里的每一步数据库操作都会结束", () => {
	let testDb: TestDatabase;
	let database: Database;
	let held: pg.PoolClient[] = [];
	/** 收尾开始之后才借到的连接立即还回去；收尾等这些借用都有了结果。 */
	let closing = false;
	let borrowing: Array<Promise<unknown>> = [];

	beforeEach(async () => {
		testDb = await createTestDatabase("sfly_busy_pool");
		database = openDatabase(testDb.url, () => {});
		configureEngineWaits(database.db, {
			lockTimeoutMs: LIMIT_MS,
			statementTimeoutMs: 5000,
			borrowTimeoutMs: LIMIT_MS,
		});
		held = [];
		closing = false;
		borrowing = [];
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		closing = true;
		for (const client of held.splice(0)) client.release();
		await Promise.allSettled(borrowing);
		for (const client of held.splice(0)) client.release();
		await database.close();
		await testDb.drop();
	});

	const max = () => (database.pool as unknown as { options: { max: number } }).options.max;
	const borrowAll = () =>
		Array.from({ length: max() }, () => {
			const borrowed = database.pool.connect().then((client) => {
				if (closing) client.release();
				else held.push(client);
			});
			borrowing.push(borrowed);
			return borrowed;
		});
	const occupy = async (count: number) => {
		for (let i = 0; i < count; i++) held.push(await database.pool.connect());
	};
	const failureOf = (work: Promise<unknown>): Promise<unknown> =>
		work.then(
			() => undefined,
			(error: unknown) => error,
		);

	const second = {
		query: () => database.pool.query("select 1"),
		promise: async () => {
			const client = await database.pool.connect();
			client.release();
		},
		callback: () =>
			new Promise<void>((resolve, reject) => {
				database.pool.connect((error, client, done) => {
					if (error) reject(error);
					else {
						done();
						resolve();
					}
					void client;
				});
			}),
	};

	const rowsWritten = async () =>
		Number((await database.pool.query("select count(*) as n from busy_probe")).rows[0].n);
	/** 一次取消：写一行，再做一次数据库操作。 */
	const cancelLike = (mutex: Mutex, borrow?: () => Promise<unknown>) =>
		mutex.run(() =>
			engineTransaction(database.db, async (tx) => {
				await tx.execute(sql`insert into busy_probe values (1)`);
				await borrow?.();
			}),
		);

	for (const borrow of Object.values(second)) {
		it("一次处理里再要数据库连接拿不到时：失败，之后恢复", async () => {
			vi.stubEnv(POOL_IN_TRANSACTION_ENV, "");
			await database.pool.query("create table busy_probe (n int)");
			await occupy(max() - 1);
			const mutex = new Mutex();
			const started = Date.now();
			const failure = await within(OUTER_MS, failureOf(cancelLike(mutex, borrow)));
			expect(isBorrowTimeout(failure)).toBe(true);
			expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
			await within(
				GRACE_MS,
				mutex.run(async () => {}),
			);

			for (const client of held.splice(0)) client.release();
			// 失败之前写的那一行已经回滚。
			expect(await rowsWritten()).toBe(0);
			// 全部连接可以同时借出，也都能还回去。
			const total = database.pool.totalCount;
			await within(OUTER_MS, Promise.all(borrowAll()));
			expect(database.pool.idleCount).toBe(0);
			for (const client of held.splice(0)) client.release();
			expect(database.pool.totalCount).toBe(total);
			expect(database.pool.idleCount).toBe(total);
			expect(database.pool.waitingCount).toBe(0);
			// 同一个操作这次成功，之后的操作照常进行。
			await within(OUTER_MS, cancelLike(mutex, borrow));
			expect(await rowsWritten()).toBe(1);
			await within(OUTER_MS, cancelLike(mutex));
			expect(await rowsWritten()).toBe(2);
		});

		it("测试环境里一次处理里再要数据库连接：直接报错，不用等", async () => {
			vi.stubEnv(POOL_IN_TRANSACTION_ENV, "throw");
			await occupy(max() - 1);
			const started = Date.now();
			const failure = await within(
				OUTER_MS,
				failureOf(engineTransaction(database.db, async () => borrow())),
			);
			expect(failure).toBeInstanceOf(PoolInTransactionError);
			expect(isBorrowTimeout(failure)).toBe(false);
			expect(Date.now() - started).toBeLessThan(LIMIT_MS);
		});
	}
});

describe("借不到数据库连接时 Agent 登记里的处理", () => {
	let testDb: TestDatabase;
	let database: Database;
	let held: pg.PoolClient[] = [];
	let hub: AgentHub;
	let authenticator: AgentAuthenticator;
	let service: AgentCredentialService;
	let mutex: Mutex;
	const clock = new ManualClock();
	const INFO = { agent_version: "1.0.0", os: "linux", arch: "x86_64", slots: 1 };

	beforeEach(async () => {
		testDb = await createTestDatabase("sfly_busy_hub");
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		const { db } = database;
		configureEngineWaits(db, {
			lockTimeoutMs: LIMIT_MS,
			statementTimeoutMs: 5000,
			borrowTimeoutMs: LIMIT_MS,
		});
		mutex = new Mutex();
		hub = new AgentHub({ db, clock, mutex, version: "1.0.0" });
		authenticator = new AgentAuthenticator({ db, clock });
		service = new AgentCredentialService({
			db,
			clock,
			onRevoked: (ids) => hub.closeByCredentials(ids),
		});
		held = [];
	});
	afterEach(async () => {
		for (const client of held.splice(0)) client.release();
		await database.close();
		await testDb.drop();
	});

	const max = () => (database.pool as unknown as { options: { max: number } }).options.max;
	const occupy = async () => {
		for (let i = 0; i < max(); i++) held.push(await database.pool.connect());
	};
	const freeAll = () => {
		for (const client of held.splice(0)) client.release();
	};
	const authenticated = async (name: string): Promise<AgentAuth> => {
		const issued = await service.issue(DEFAULT_PROJECT, name);
		const outcome = await authenticator.authenticate(issued.token, name);
		if (!outcome.ok) throw new Error(outcome.message);
		return outcome.auth;
	};
	const attach = (name: string, auth: AgentAuth) =>
		hub.attach(
			DEFAULT_PROJECT,
			name,
			INFO,
			new AsyncQueue(),
			{ agentTimeMs: clock.now().getTime(), monotonicMs: 1 },
			clock.now(),
			auth,
			(tx) => authenticator.recheck(auth, name, DEFAULT_PROJECT, tx),
		);
	const failureOf = (work: Promise<unknown>): Promise<unknown> =>
		work.then(
			() => undefined,
			(error: unknown) => error,
		);
	const barrier = () =>
		within(
			GRACE_MS,
			mutex.run(async () => {}),
		);

	it("繁忙时新的登记失败，已在线的 Agent 保持原样，空闲后登记成功", async () => {
		const auth = await authenticated("worker-1");
		const first = await attach("worker-1", auth);
		await occupy();

		const started = Date.now();
		const failure = await within(OUTER_MS, failureOf(attach("worker-1", auth)));
		expect(isBorrowTimeout(failure)).toBe(true);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		expect(first.closed).toBe(false);
		await barrier();

		freeAll();
		const again = await attach("worker-1", auth);
		expect(again.closed).toBe(false);
		expect(first.closed).toBe(true);
	});

	it("繁忙时停用和上线失败，空闲后都成功", async () => {
		const auth = await authenticated("worker-1");
		const first = await attach("worker-1", auth);
		await occupy();

		const started = Date.now();
		const failure = await within(
			OUTER_MS,
			failureOf(hub.setDisabled(DEFAULT_PROJECT, "worker-1", true)),
		);
		expect(isBorrowTimeout(failure)).toBe(true);
		expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
		expect(first.closed).toBe(false);
		await barrier();

		freeAll();
		const row = async () =>
			(await database.pool.query("select disabled_at, status from agents where name = 'worker-1'"))
				.rows[0];
		expect(await row()).toMatchObject({ disabled_at: null, status: "online" });
		expect(await hub.setDisabled(DEFAULT_PROJECT, "worker-1", true)).toBe("ok");
		expect(first.closed).toBe(true);
		expect(await row()).toMatchObject({ status: "offline" });
		expect((await row()).disabled_at).not.toBeNull();
		expect(await hub.setDisabled(DEFAULT_PROJECT, "worker-1", false)).toBe("ok");
		const again = await attach("worker-1", auth);
		expect(again.closed).toBe(false);
	});

	it("同一批凭据吊销时，第一台的下线写入出错（不是繁忙）：其余的照常下线，请求以该错误失败", async () => {
		const first = await service.issue(DEFAULT_PROJECT, "worker-1");
		const second = await service.issue(DEFAULT_PROJECT, "worker-2");
		const authOf = async (token: string, name: string) => {
			const outcome = await authenticator.authenticate(token, name);
			if (!outcome.ok) throw new Error(outcome.message);
			return outcome.auth;
		};
		const one = await attach("worker-1", await authOf(first.token, "worker-1"));
		const two = await attach("worker-2", await authOf(second.token, "worker-2"));
		await database.pool.query(`
			create function fail_offline() returns trigger language plpgsql as $$
			begin raise exception 'offline write refused' using errcode = 'P0001'; end $$;
			create trigger fail_offline before update on agents
				for each row when (new.name = 'worker-1' and new.status = 'offline') execute function fail_offline();
		`);

		const failure = await failureOf(
			hub.closeByCredentials([first.credential.id, second.credential.id]),
		);
		expect(String(((failure as Error | undefined)?.cause as Error | undefined)?.message)).toContain(
			"offline write refused",
		);
		expect(one.closed).toBe(true);
		expect(two.closed).toBe(true);
		const status = async (name: string) =>
			(await database.pool.query("select status from agents where name = $1", [name])).rows[0]
				.status;
		expect(await status("worker-2")).toBe("offline");
		expect(await status("worker-1")).toBe("online");
	});
});

describe("连接的设置不漏连接，也只用在引擎的处理里", () => {
	let testDb: TestDatabase;
	let database: Database;
	let held: pg.PoolClient[] = [];

	beforeEach(async () => {
		testDb = await createTestDatabase("sfly_busy_limit");
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		configureEngineWaits(database.db, {
			lockTimeoutMs: LIMIT_MS,
			statementTimeoutMs: 5000,
			borrowTimeoutMs: LIMIT_MS,
		});
		held = [];
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const client of held.splice(0)) client.release();
		await database.close();
		await testDb.drop();
	});

	const max = () => (database.pool as unknown as { options: { max: number } }).options.max;
	const occupy = async () => {
		for (let i = 0; i < max(); i++) held.push(await database.pool.connect());
	};
	const freeAll = () => {
		for (const client of held.splice(0)) client.release();
	};
	const failureOf = (work: Promise<unknown>): Promise<unknown> =>
		work.then(
			() => undefined,
			(error: unknown) => error,
		);

	it("繁忙过去之后，其它操作的并发能力恢复", async () => {
		await occupy();
		const failure = await within(
			OUTER_MS,
			failureOf(engineTransaction(database.db, (tx) => tx.execute(sql`select 1`))),
		);
		expect(isBorrowTimeout(failure)).toBe(true);
		// 放开之后连接数不增加，并发的查询都拿得到连接。
		const total = database.pool.totalCount;
		freeAll();
		await within(
			OUTER_MS,
			Promise.all(Array.from({ length: max() }, () => database.pool.query("select 1"))),
		);
		expect(database.pool.totalCount).toBe(total);
		expect(database.pool.idleCount).toBe(database.pool.totalCount);
		expect(database.pool.waitingCount).toBe(0);
	});

	it("繁忙时其它请求、清理和指标写入照常排队，不失败", async () => {
		const retention = new MetricRetention({ db: database.db, clock: new ManualClock() });
		await occupy();
		// 作用域之外的几种入口（请求路径、后台清理、指标写入）不受影响：只是排队，没有失败。
		const outcomes: Record<string, "pending" | "done" | Error> = {};
		const watch = (name: string, work: Promise<unknown>) => {
			outcomes[name] = "pending";
			return work.then(
				() => {
					outcomes[name] = "done";
				},
				(error: Error) => {
					outcomes[name] = error;
				},
			);
		};
		let connected = false;
		const day = Math.floor(new ManualClock().now().getTime() / 1000);
		const all = [
			watch("query", database.pool.query("select 1")),
			watch("清理", retention.sweep()),
			watch("指标写入", retention.ensurePartition(day - 86_400)),
			database.pool.connect().then((client) => {
				connected = true;
				client.release();
			}),
		];
		await new Promise((resolve) => setTimeout(resolve, 3 * LIMIT_MS));
		expect(outcomes).toEqual({ query: "pending", 清理: "pending", 指标写入: "pending" });
		expect(connected).toBe(false);

		freeAll();
		await within(OUTER_MS * 4, Promise.all(all));
		expect(outcomes).toEqual({ query: "done", 清理: "done", 指标写入: "done" });
		expect(connected).toBe(true);
		const partitions = await database.pool.query(
			"select count(*) as n from pg_class where relname like 'metric_segments_%' and relkind = 'r'",
		);
		expect(Number(partitions.rows[0].n)).toBeGreaterThan(0);
	});

	it("繁忙结束后遗留的后台操作不受影响", async () => {
		vi.stubEnv(POOL_IN_TRANSACTION_ENV, "");
		let go!: () => void;
		const signal = new Promise<void>((resolve) => {
			go = resolve;
		});
		let leftover: Promise<unknown> | undefined;
		await engineTransaction(database.db, async (tx) => {
			await tx.execute(sql`select 1`);
			// 处理结束之后才去要连接的遗留工作。
			leftover = signal.then(() => database.pool.query("select 1"));
		});
		await occupy();
		go();
		let settled: "pending" | "done" | Error = "pending";
		const watched = (leftover as Promise<unknown>).then(
			() => {
				settled = "done";
			},
			(error: Error) => {
				settled = error;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 3 * LIMIT_MS));
		expect(settled).toBe("pending");
		freeAll();
		await within(OUTER_MS, watched);
		expect(settled).toBe("done");
	});
});
