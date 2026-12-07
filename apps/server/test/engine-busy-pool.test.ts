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
import { POOL_IN_TRANSACTION_ENV } from "../src/db/transaction-context.js";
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

	beforeEach(async () => {
		testDb = await createTestDatabase("sfly_busy_pool");
		database = openDatabase(testDb.url, () => {});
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
	const occupy = async (count: number) => {
		for (let i = 0; i < count; i++) held.push(await database.pool.connect());
	};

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

	for (const [style, borrow] of Object.entries(second)) {
		it(`事务里再要连接拿不到时（${style}）：失败，之后恢复`, async () => {
			vi.stubEnv(POOL_IN_TRANSACTION_ENV, "");
			await occupy(max() - 1);
			const mutex = new Mutex();
			const started = Date.now();
			const failure = await within(
				OUTER_MS,
				mutex
					.run(() => engineTransaction(database.db, async () => borrow()))
					.then(
						() => undefined,
						(error: unknown) => error,
					),
			);
			expect(isBorrowTimeout(failure)).toBe(true);
			expect(Date.now() - started).toBeLessThan(2 * LIMIT_MS + GRACE_MS);
			await within(
				GRACE_MS,
				mutex.run(async () => {}),
			);

			for (const client of held.splice(0)) client.release();
			const total = database.pool.totalCount;
			await within(
				OUTER_MS,
				Promise.all(Array.from({ length: max() }, () => database.pool.query("select 1"))),
			);
			expect(database.pool.totalCount).toBe(total);
			await within(
				OUTER_MS,
				engineTransaction(database.db, (tx) => tx.execute(sql`select 1`)),
			);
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
});

describe("连接的设置不漏连接，也只用在引擎的处理里", () => {
	let testDb: TestDatabase;
	let database: Database;
	let held: pg.PoolClient[] = [];

	beforeEach(async () => {
		testDb = await createTestDatabase("sfly_busy_limit");
		database = openDatabase(testDb.url, () => {});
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
		// 迟到的连接立即还回去：放开之后，连接数不增加，借出和空闲的数目对得上，并发的查询都拿得到连接。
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
		await occupy();
		// 作用域之外的两种借法（请求路径、后台）不受影响：只是排队，没有失败。
		let settled: "pending" | "done" | Error = "pending";
		const query = database.pool.query("select 1").then(
			() => {
				settled = "done";
			},
			(error: Error) => {
				settled = error;
			},
		);
		let connected = false;
		const connect = database.pool.connect().then((client) => {
			connected = true;
			client.release();
		});
		await new Promise((resolve) => setTimeout(resolve, 3 * LIMIT_MS));
		expect(settled).toBe("pending");
		expect(connected).toBe(false);

		freeAll();
		await within(OUTER_MS, Promise.all([query, connect]));
		expect(settled).toBe("done");
		expect(connected).toBe(true);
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
