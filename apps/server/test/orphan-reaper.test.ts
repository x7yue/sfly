// 清理握手认证遗留的数据库连接。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthBorrowGate } from "../src/db/auth-gate.js";
import { AuthAborted, authTransaction, isAuthBusy } from "../src/db/auth-transaction.js";
import {
	ORPHAN_REAPER_DEFAULTS,
	OrphanReaper,
	type OrphanReaperOptions,
	type ReaperConnection,
	reaperConnection,
} from "../src/db/orphan-reaper.js";
import { BorrowBusyError } from "../src/db/transaction-context.js";
import {
	aliveBackends,
	authDatabase,
	type BlackholeProxy,
	ManualTimers,
	startBlackholeProxy,
} from "./support/auth-db.js";
import { eventually } from "./support/eventually.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

type Reply = "ok" | "silent" | "error";

class FakeServer {
	opens = 0;
	closes = 0;
	checks = 0;
	terminated: number[][] = [];
	alive = new Set<number>();
	killable = true;
	openScript: Array<"ok" | "silent" | "refused" | "answered"> = ["ok"];
	checkScript: Reply[] = ["ok"];
	terminateReply: Reply = "ok";
	openTimes: number[] = [];

	constructor(private readonly timers: ManualTimers) {}

	readonly open = async (): Promise<ReaperConnection> => {
		const mode = this.openScript[Math.min(this.opens, this.openScript.length - 1)];
		this.opens += 1;
		this.openTimes.push(this.timers.now);
		if (mode === "silent") return new Promise<ReaperConnection>(() => {});
		if (mode === "refused")
			throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
		if (mode === "answered") {
			throw Object.assign(new Error("remaining connection slots are reserved"), {
				code: "53300",
				severity: "FATAL",
			});
		}
		return {
			query: (text, values) => this.query(text, values),
			close: () => {
				this.closes += 1;
			},
		};
	};

	private query(
		text: string,
		values: unknown[],
	): Promise<{ rows: Array<Record<string, unknown>> }> {
		const pids = values[0] as number[];
		if (text.includes("pg_terminate_backend")) {
			if (this.terminateReply === "silent") return new Promise(() => {});
			if (this.terminateReply === "error") return Promise.reject(answeredError());
			this.terminated.push(pids);
			if (this.killable) for (const pid of pids) this.alive.delete(pid);
			return Promise.resolve({ rows: pids.map(() => ({ pg_terminate_backend: true })) });
		}
		const reply = this.checkScript[Math.min(this.checks, this.checkScript.length - 1)];
		this.checks += 1;
		if (reply === "silent") return new Promise(() => {});
		if (reply === "error") return Promise.reject(answeredError());
		return Promise.resolve({
			rows: pids.filter((pid) => this.alive.has(pid)).map((pid) => ({ pid })),
		});
	}
}

function answeredError(): Error {
	return Object.assign(new Error("canceling statement due to statement timeout"), {
		code: "57014",
		severity: "ERROR",
	});
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function run(timers: ManualTimers, ms: number, step = 25): Promise<void> {
	await settle();
	for (let elapsed = 0; elapsed < ms; elapsed += step) {
		timers.advance(step);
		await settle();
	}
}

async function runUntil(
	timers: ManualTimers,
	done: () => boolean,
	limitMs = 600_000,
	step = 25,
): Promise<void> {
	await settle();
	for (let elapsed = 0; elapsed < limitMs && !done(); elapsed += step) {
		timers.advance(step);
		await settle();
	}
	expect(done()).toBe(true);
}

describe("遗留连接的清理（模拟的数据库）", () => {
	const reapers: OrphanReaper[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const reaper of reapers.splice(0)) await reaper.close();
	});

	const setup = (
		max: number,
		overrides: Partial<OrphanReaperOptions> = {},
	): {
		gate: AuthBorrowGate;
		timers: ManualTimers;
		server: FakeServer;
		logs: string[];
		reaper: OrphanReaper;
	} => {
		const gate = new AuthBorrowGate(max);
		const timers = new ManualTimers();
		const server = new FakeServer(timers);
		const logs: string[] = [];
		const reaper = new OrphanReaper({
			gate,
			open: server.open,
			now: () => timers.now,
			timers,
			onLog: (message) => logs.push(message),
			intervalMs: 100,
			statementMs: 200,
			graceMs: 150,
			reconnectMinMs: 250,
			reconnectMaxMs: 2_000,
			...overrides,
		});
		reapers.push(reaper);
		return { gate, timers, server, logs, reaper };
	};

	it("没有遗留的连接时不运行，也不开连接", async () => {
		const { timers, server, reaper } = setup(3);
		await run(timers, 10_000);
		expect(reaper.running).toBe(false);
		expect(server.opens).toBe(0);
	});

	it("遗留的连接确认已经退出就清掉，随后停止并关掉专用连接", async () => {
		const { gate, timers, server, reaper } = setup(2);
		gate.addOrphan(101, 0);
		gate.addOrphan(102, 0);
		expect(gate.busy).toBe(true);
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(gate.busy).toBe(false);
		await run(timers, 500);
		expect(reaper.running).toBe(false);
		expect(server.closes).toBe(server.opens);
		expect(server.terminated).toEqual([]);
	});

	it("还在的连接，等一小段时间才结束它，结束之后确认退出才清掉", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(100);
		gate.addOrphan(100, 0);
		await run(timers, 300);
		expect(server.terminated).toEqual([]);
		expect(gate.orphans).toBe(1);
		await run(timers, 200);
		expect(server.terminated).toEqual([[100]]);
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(server.terminated).toHaveLength(1);
	});

	it("只结束该结束的连接，其余的等着", async () => {
		const { gate, timers, server } = setup(3);
		server.alive.add(1);
		server.alive.add(2);
		server.killable = false;
		gate.addOrphan(1, 0);
		await run(timers, 1_000);
		expect(server.terminated.length).toBeGreaterThan(0);
		gate.addOrphan(2, timers.now);
		await run(timers, 100);
		expect(server.terminated.every((pids) => !pids.includes(2))).toBe(true);
		await run(timers, 400);
		expect(server.terminated.some((pids) => pids.includes(2))).toBe(true);
	});

	it("结束请求发出去了而连接仍在，不放弃，只偶尔记日志", async () => {
		const { gate, timers, server, logs } = setup(2, { intervalMs: 1_000 });
		server.alive.add(100);
		server.killable = false;
		gate.addOrphan(100, 0);
		await run(timers, 200_000, 50);
		expect(gate.orphans).toBe(1);
		expect(gate.busy).toBe(false);
		expect(server.terminated.length).toBeGreaterThan(150);
		expect(logs.length).toBeGreaterThanOrEqual(1);
		expect(logs.length).toBeLessThanOrEqual(5);
		expect(logs.every((line) => !/\d/.test(line))).toBe(true);
	});

	it("一直没有回音：不当作已经退出，也不放弃等待", async () => {
		const { gate, timers, server } = setup(3, {
			intervalMs: 1_000,
			statementMs: 200,
			answeredErrorRounds: 5,
		});
		server.checkScript = ["silent"];
		for (const pid of [1, 2, 3]) {
			server.alive.add(pid);
			gate.addOrphan(pid, 0);
		}
		await run(timers, 120_000, 50);
		expect(gate.orphans).toBe(3);
		expect(gate.busy).toBe(true);
		expect(gate.place()).toBeUndefined();
		expect(server.opens).toBeGreaterThan(5);
		expect(server.closes).toBeGreaterThan(5);
	});

	it("连接数据库一直没有回音：不当作已经退出，重连的间隔逐步拉长", async () => {
		const { gate, timers, server } = setup(3, { statementMs: 200, answeredErrorRounds: 5 });
		server.openScript = ["silent"];
		for (const pid of [1, 2, 3]) gate.addOrphan(pid, 0);
		await run(timers, 120_000, 50);
		expect(gate.orphans).toBe(3);
		expect(gate.busy).toBe(true);
		const gaps = server.openTimes.slice(1).map((at, i) => at - (server.openTimes[i] ?? 0) - 200);
		expect(Math.min(...gaps)).toBeGreaterThanOrEqual(250 - 50);
		expect(Math.max(...gaps)).toBeLessThanOrEqual(2_000 + 150);
		expect(gaps.slice(0, 4).every((gap, i, all) => i === 0 || gap > (all[i - 1] ?? 0))).toBe(true);
		expect(Math.max(...gaps)).toBeGreaterThanOrEqual(2_000 - 50);
	});

	it("连不上（没有数据库的错误应答）也不放弃", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.openScript = ["refused"];
		gate.addOrphan(1, 0);
		await run(timers, 200_000, 100);
		expect(gate.orphans).toBe(1);
		expect(server.opens).toBeGreaterThan(60);
	});

	it("数据库一直给错误应答、确认不了，持续够久才不再等", async () => {
		const { gate, timers, server, logs } = setup(2, { intervalMs: 1_000 });
		server.alive.add(1);
		server.checkScript = ["error"];
		gate.addOrphan(1, 0);
		expect(ORPHAN_REAPER_DEFAULTS.answeredErrorRounds).toBe(60);
		await run(timers, 55_000, 100);
		expect(gate.orphans).toBe(1);
		await runUntil(timers, () => gate.orphans === 0, 20_000, 100);
		expect(server.checks).toBeGreaterThanOrEqual(60);
		expect(logs.length).toBeGreaterThanOrEqual(1);
	});

	it("连接时数据库给错误应答，同样持续够久才不再等", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.openScript = ["answered"];
		gate.addOrphan(1, 0);
		await runUntil(timers, () => server.opens >= 4, 60_000, 50);
		expect(gate.orphans).toBe(1);
		await runUntil(timers, () => gate.orphans === 0, 60_000, 50);
		expect(server.opens).toBeGreaterThanOrEqual(5);
	});

	it("确认成功一次，错误应答的计算从头开始", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0);
		for (let attempt = 0; attempt < 3; attempt++) {
			server.checkScript = ["error", "error", "error", "error", "ok"];
			server.checks = 0;
			await runUntil(timers, () => server.checks >= 5, 60_000, 25);
			await settle();
			// 中间核实成功过：错误合起来再多也不该放弃等待。
			expect(gate.orphans).toBe(1);
		}
		server.checkScript = ["error"];
		server.checks = 0;
		await runUntil(timers, () => gate.orphans === 0, 60_000, 25);
	});

	it("错误应答之间夹着没有回音的情况，没有回音的不算", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5, intervalMs: 100 });
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0);
		server.checkScript = [
			"error",
			"silent",
			"error",
			"silent",
			"error",
			"silent",
			"error",
			"silent",
		];
		await runUntil(timers, () => server.checks >= 8, 600_000, 25);
		expect(gate.orphans).toBe(1);
		server.checkScript = ["silent"];
		server.checks = 0;
		await runUntil(timers, () => server.checks >= 50, 600_000, 50);
		expect(gate.orphans).toBe(1);
	});

	it("不依赖系统时间", async () => {
		const { gate, timers, server } = setup(2, { intervalMs: 1_000 });
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0);
		const skew = 3_600_000_000;
		const realNow = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => realNow + skew);
		const realPerf = performance.now();
		vi.spyOn(performance, "now").mockImplementation(() => realPerf + skew);
		await run(timers, 300, 25);
		expect(server.checks).toBeGreaterThan(0);
		expect(server.terminated).toEqual([]);
		expect(gate.orphans).toBe(1);
	});

	it("没有遗留的连接之后停止，再出现又开始", async () => {
		const { gate, timers, server, reaper } = setup(2);
		gate.addOrphan(1, 0);
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		await run(timers, 500);
		expect(reaper.running).toBe(false);
		const opened = server.opens;
		await run(timers, 5_000);
		expect(server.opens).toBe(opened);
		server.alive.add(2);
		gate.addOrphan(2, timers.now);
		await settle();
		expect(reaper.running).toBe(true);
		await runUntil(timers, () => gate.orphans === 0, 10_000);
		expect(server.opens).toBeGreaterThan(opened);
	});

	it("关闭之后不再开连接，已开的专用连接关掉", async () => {
		const { gate, timers, server, reaper } = setup(2);
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0);
		await run(timers, 500);
		expect(server.opens).toBeGreaterThan(0);
		await reaper.close();
		expect(server.closes).toBe(server.opens);
		const opened = server.opens;
		gate.addOrphan(2, timers.now);
		await run(timers, 5_000);
		expect(server.opens).toBe(opened);
		expect(reaper.running).toBe(false);
	});

	it("连接晚到（已经放弃等了）就立刻关掉，不留下没人管的连接", async () => {
		const gate = new AuthBorrowGate(2);
		const timers = new ManualTimers();
		const closed = vi.fn();
		let deliver: ((connection: ReaperConnection) => void) | undefined;
		const reaper = new OrphanReaper({
			gate,
			open: () =>
				new Promise<ReaperConnection>((resolve) => {
					deliver = resolve;
				}),
			now: () => timers.now,
			timers,
			intervalMs: 100,
			statementMs: 200,
			graceMs: 150,
		});
		reapers.push(reaper);
		gate.addOrphan(1, 0);
		await run(timers, 300);
		expect(deliver).toBeDefined();
		deliver?.({ query: () => new Promise(() => {}), close: closed });
		await settle();
		expect(closed).toHaveBeenCalledTimes(1);
		expect(gate.orphans).toBe(1);
	});

	it("结束请求没有回音：专用连接丢掉重开，连接不当作已经退出", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(1);
		server.terminateReply = "silent";
		gate.addOrphan(1, 0);
		await run(timers, 20_000, 50);
		expect(gate.orphans).toBe(1);
		expect(server.opens).toBeGreaterThan(3);
		expect(server.closes).toBeGreaterThan(3);
	});
});

describe("遗留连接的清理（真实的数据库，数据库没有回音）", () => {
	let testDb: TestDatabase;
	let admin: pg.Client;
	let proxy: BlackholeProxy | undefined;
	const reapers: OrphanReaper[] = [];
	const closers: Array<() => Promise<void>> = [];

	beforeAll(async () => {
		testDb = await createTestDatabase("sfly_reaper");
		admin = new pg.Client({ connectionString: testDb.url });
		await admin.connect();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		proxy?.blackhole(false);
		for (const reaper of reapers.splice(0)) await reaper.close();
		for (const close of closers.splice(0)) await close();
		await proxy?.close();
		proxy = undefined;
	});
	afterAll(async () => {
		await admin.end();
		await testDb.drop();
	});

	it("没有回音的时候新的认证立刻繁忙；数据库恢复之后遗留的连接被清掉", async () => {
		const n = 3;
		const started = await startBlackholeProxy(testDb.url);
		proxy = started;
		const viaProxy = started.url(testDb.url);
		const database = authDatabase(viaProxy, n);
		closers.push(database.close);
		const gate = new AuthBorrowGate(n);
		const reaper = new OrphanReaper({
			gate,
			open: reaperConnection(viaProxy),
			intervalMs: 100,
			statementMs: 200,
			graceMs: 100,
			reconnectMinMs: 50,
			reconnectMaxMs: 200,
		});
		reapers.push(reaper);

		const pids: number[] = [];
		let inWork = 0;
		let release: () => void = () => {};
		const go = new Promise<void>((resolve) => {
			release = resolve;
		});
		const attempts = Array.from({ length: n }, () =>
			authTransaction(
				database.db,
				{
					deadline: performance.now() + 1_500,
					gate,
					borrowMs: 1_000,
					statementMs: 10_000,
				},
				async (tx, check) => {
					await check.step();
					const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
					pids.push((rows[0] as { pid: number }).pid);
					inWork += 1;
					await go;
					await tx.execute(sql`select pg_sleep(30)`);
				},
			).then(
				() => undefined,
				(error: unknown) => error,
			),
		);
		await eventually(() => expect(inWork).toBe(n));
		started.blackhole(true);
		release();
		const failures = await Promise.all(attempts);
		expect(failures.every((e) => e instanceof AuthAborted)).toBe(true);
		expect(gate.outstanding).toBe(0);
		expect(gate.orphans).toBe(n);
		expect(gate.busy).toBe(true);

		// 没有回音的这段时间里：新的认证立刻繁忙。
		const connect = vi.spyOn(pg.Pool.prototype, "connect");
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(gate.orphans).toBe(n);
		const refused = await authTransaction(
			database.db,
			{ deadline: performance.now() + 1_000, gate, borrowMs: 500, statementMs: 500 },
			async () => 1,
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(refused).toBeInstanceOf(BorrowBusyError);
		expect(isAuthBusy(refused)).toBe(true);
		expect(connect).not.toHaveBeenCalled();
		connect.mockRestore();

		// 恢复：遗留的连接被清掉。
		started.blackhole(false);
		await eventually(() => expect(gate.orphans).toBe(0), 15_000);
		expect(await aliveBackends(admin, pids)).toEqual([]);
		expect(gate.busy).toBe(false);
		const result = await authTransaction(
			database.db,
			{ deadline: performance.now() + 5_000, gate, borrowMs: 1_000, statementMs: 1_000 },
			async (tx, check) => {
				await check.step();
				const { rows } = await tx.execute(sql`select 7 as seven`);
				return (rows[0] as { seven: number }).seven;
			},
		);
		expect(result).toBe(7);
		await eventually(() => expect(reaper.running).toBe(false));
	}, 40_000);
});
