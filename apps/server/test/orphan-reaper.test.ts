// 清理握手认证遗留的数据库连接。

import net from "node:net";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthOutcome } from "../src/agents/agent-auth.js";
import { AuthBorrowGate } from "../src/db/auth-gate.js";
import { AuthAborted, authTransaction, isAuthBusy } from "../src/db/auth-transaction.js";
import { HANDSHAKE_BUSY_MESSAGE } from "../src/db/engine-waits.js";
import {
	ORPHAN_REAPER_DEFAULTS,
	ORPHAN_RECOVERY_BOUND_MS,
	OrphanReaper,
	type OrphanReaperOptions,
	type ReaperAttempt,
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
import { hello, setup } from "./support/handshake-harness.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

type Reply = "ok" | "silent" | "error";
type OpenMode = "ok" | "silent" | "slow" | "refused" | "answered";

class FakeServer {
	opens = 0;
	closes = 0;
	cancels = 0;
	checks = 0;
	/** 建连中和已连接的专用连接数，以及它的峰值。 */
	live = 0;
	peak = 0;
	terminated: number[][] = [];
	killed: number[] = [];
	alive = new Set<number>();
	generation = new Map<number, string>();
	killable = true;
	openScript: OpenMode[] = ["ok"];
	checkScript: Reply[] = ["ok"];
	terminateReply: Reply = "ok";
	openTimes: number[] = [];
	/** 「slow」的建连在取消之后多久才结清（假时钟的毫秒）。 */
	settleAfterCancelMs = 1_000;

	constructor(private readonly timers: ManualTimers) {}

	readonly open = (): ReaperAttempt => {
		const mode = this.openScript[Math.min(this.opens, this.openScript.length - 1)] ?? "ok";
		this.opens += 1;
		this.openTimes.push(this.timers.now);
		this.live += 1;
		this.peak = Math.max(this.peak, this.live);
		let left = false;
		const leave = (): void => {
			if (left) return;
			left = true;
			this.live -= 1;
		};
		let fail: (error: Error) => void = () => {};
		const connection = new Promise<ReaperConnection>((resolve, reject) => {
			fail = (error) => {
				leave();
				reject(error);
			};
			if (mode === "ok") {
				resolve({
					query: (text, values) => this.query(text, values),
					close: () => {
						this.closes += 1;
						leave();
					},
				});
			} else if (mode === "refused") {
				fail(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
			} else if (mode === "answered") {
				fail(
					Object.assign(new Error("remaining connection slots are reserved"), {
						code: "53300",
						severity: "FATAL",
					}),
				);
			}
		});
		const cancel = (): void => {
			if (mode === "silent") {
				this.cancels += 1;
				fail(new Error("cancelled"));
			} else if (mode === "slow") {
				this.cancels += 1;
				this.timers.set(() => fail(new Error("cancelled")), this.settleAfterCancelMs);
			}
		};
		return { connection, cancel };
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
			// 和真实的服务器一样：只结束标识对得上的连接。
			const started = values[1] as string[];
			const ended = pids.filter(
				(pid, i) => this.alive.has(pid) && (this.generation.get(pid) ?? "g1") === started[i],
			);
			this.killed.push(...ended);
			if (this.killable) for (const pid of ended) this.alive.delete(pid);
			return Promise.resolve({ rows: ended.map(() => ({ pg_terminate_backend: true })) });
		}
		const reply = this.checkScript[Math.min(this.checks, this.checkScript.length - 1)];
		this.checks += 1;
		if (reply === "silent") return new Promise(() => {});
		if (reply === "error") return Promise.reject(answeredError());
		return Promise.resolve({
			rows: pids
				.filter((pid) => this.alive.has(pid))
				.map((pid) => ({ pid, started: this.generation.get(pid) ?? "g1" })),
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
		gate.addOrphan(101, 0, "g1");
		gate.addOrphan(102, 0, "g1");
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
		gate.addOrphan(100, 0, "g1");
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
		gate.addOrphan(1, 0, "g1");
		await run(timers, 1_000);
		expect(server.terminated.length).toBeGreaterThan(0);
		gate.addOrphan(2, timers.now, "g1");
		await run(timers, 100);
		expect(server.terminated.every((pids) => !pids.includes(2))).toBe(true);
		await run(timers, 400);
		expect(server.terminated.some((pids) => pids.includes(2))).toBe(true);
	});

	it("结束请求发出去了而连接仍在，不放弃，只偶尔记日志", async () => {
		const { gate, timers, server, logs } = setup(2, { intervalMs: 1_000 });
		server.alive.add(100);
		server.killable = false;
		gate.addOrphan(100, 0, "g1");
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
			gate.addOrphan(pid, 0, "g1");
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
		for (const pid of [1, 2, 3]) gate.addOrphan(pid, 0, "g1");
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
		gate.addOrphan(1, 0, "g1");
		await run(timers, 200_000, 100);
		expect(gate.orphans).toBe(1);
		expect(server.opens).toBeGreaterThan(60);
	});

	it("数据库一直给错误应答、确认不了，持续够久才不再等", async () => {
		const { gate, timers, server, logs } = setup(2, { intervalMs: 1_000 });
		server.alive.add(1);
		server.checkScript = ["error"];
		gate.addOrphan(1, 0, "g1");
		expect(ORPHAN_REAPER_DEFAULTS.answeredErrorRounds).toBe(60);
		await run(timers, 55_000, 100);
		expect(gate.orphans).toBe(1);
		await runUntil(timers, () => gate.orphans === 0, 20_000, 100);
		expect(server.checks).toBeGreaterThanOrEqual(60);
		expect(logs.length).toBeGreaterThanOrEqual(1);
	});

	it("建连被数据库拒绝不算核实，遗留的连接一直保留", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.openScript = ["answered"];
		gate.addOrphan(1, 0, "g1");
		await run(timers, 200_000, 100);
		expect(server.opens).toBeGreaterThan(5 * 3);
		expect(gate.orphans).toBe(1);
	});

	it("建连被拒绝过的轮次不计入，核实查询报错要满既定轮次才不再等", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.alive.add(1);
		server.killable = false;
		server.openScript = [...Array.from({ length: 12 }, () => "answered" as const), "ok"];
		server.checkScript = ["error"];
		gate.addOrphan(1, 0, "g1");
		await runUntil(timers, () => server.opens > 12, 600_000, 50);
		expect(gate.orphans).toBe(1);
		await runUntil(timers, () => gate.orphans === 0, 600_000, 50);
		expect(server.checks).toBe(5);
	});

	it("核实查询报错满既定轮次之前保留登记", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.alive.add(1);
		server.checkScript = ["error"];
		gate.addOrphan(1, 0, "g1");
		await runUntil(timers, () => server.checks >= 4, 600_000, 25);
		expect(gate.orphans).toBe(1);
		await runUntil(timers, () => gate.orphans === 0, 600_000, 25);
		expect(server.checks).toBe(5);
	});

	it("建连一直没有应答时，专用连接不会重叠，关闭之后归零", async () => {
		const { gate, timers, server, reaper } = setup(2);
		server.openScript = ["silent"];
		gate.addOrphan(1, 0, "g1");
		await run(timers, 60_000, 25);
		expect(server.opens).toBeGreaterThan(10);
		expect(server.peak).toBe(1);
		await reaper.close();
		expect(server.live).toBe(0);
	});

	it("前一次建连结清之前不另建，结清之后才重试", async () => {
		const { gate, timers, server, reaper } = setup(2);
		server.openScript = ["slow"];
		server.settleAfterCancelMs = 1_000;
		gate.addOrphan(1, 0, "g1");
		await run(timers, 60_000, 25);
		expect(server.opens).toBeGreaterThan(10);
		expect(server.peak).toBe(1);
		const closing = reaper.close();
		await run(timers, 2_000, 25);
		await closing;
		expect(server.live).toBe(0);
	});

	it("关闭时正在建连的连接被取消，不再重试", async () => {
		const { gate, timers, server, reaper } = setup(2);
		server.openScript = ["silent"];
		gate.addOrphan(1, 0, "g1");
		await settle();
		await run(timers, 50, 25);
		expect(server.opens).toBe(1);
		expect(server.live).toBe(1);
		await reaper.close();
		expect(server.live).toBe(0);
		expect(server.cancels).toBeGreaterThanOrEqual(1);
		await run(timers, 10_000, 100);
		expect(server.opens).toBe(1);
	});

	it("标识对不上的连接不结束，登记释放", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(7);
		server.generation.set(7, "g2");
		gate.addOrphan(7, 0, "g1");
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(server.terminated).toEqual([]);
		expect(server.alive.has(7)).toBe(true);
	});

	it("标识对得上的连接照常结束", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(7);
		server.generation.set(7, "g2");
		gate.addOrphan(7, 0, "g2");
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(server.killed).toEqual([7]);
		expect(server.alive.has(7)).toBe(false);
	});

	it("登记时没有取到身份的不结束，只保留登记", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(7);
		gate.addOrphan(7, timers.now);
		await run(timers, 2_000, 25);
		expect(server.checks).toBeGreaterThan(0);
		expect(server.terminated).toEqual([]);
		expect(server.alive.has(7)).toBe(true);
		expect(gate.orphans).toBe(1);
		expect(gate.busy).toBe(false);
	});

	it("登记时没有取到身份的，第一次核对之前连接就已经换代，也不结束", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(7);
		server.generation.set(7, "g2");
		gate.addOrphan(7, 0);
		await run(timers, 2_000, 25);
		expect(server.checks).toBeGreaterThan(0);
		expect(server.terminated).toEqual([]);
		expect(server.alive.has(7)).toBe(true);
		expect(gate.orphans).toBe(1);
	});

	it("登记时没有取到身份的，连接退出之后登记才释放", async () => {
		const { gate, timers, server } = setup(2);
		server.alive.add(7);
		gate.addOrphan(7, 0);
		await run(timers, 1_000, 25);
		expect(gate.orphans).toBe(1);
		server.alive.delete(7);
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(server.terminated).toEqual([]);
	});

	it("身份未知的遗留数据库连接，退出之前不会被提前释放", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.alive.add(7);
		server.checkScript = [...Array.from({ length: 12 }, () => "error" as const), "ok"];
		gate.addOrphan(7, 0);
		await runUntil(timers, () => server.checks >= 12, 600_000, 25);
		expect(gate.orphans).toBe(1);
		expect(gate.busy).toBe(false);
		await run(timers, 500, 25);
		expect(gate.orphans).toBe(1);
		server.alive.delete(7);
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		expect(server.terminated).toEqual([]);
	});

	it("登记时没有取到身份的连接一直在，只偶尔记日志，不放弃", async () => {
		const { gate, timers, server, logs } = setup(2, { intervalMs: 1_000 });
		server.alive.add(7);
		gate.addOrphan(7, 0);
		await run(timers, 200_000, 50);
		expect(server.terminated).toEqual([]);
		expect(gate.orphans).toBe(1);
		expect(logs.length).toBeGreaterThanOrEqual(1);
		expect(logs.length).toBeLessThanOrEqual(5);
		expect(logs.every((line) => !/\d/.test(line))).toBe(true);
	});

	describe("同号换成新的登记", () => {
		interface Pending {
			text: string;
			resolve: (rows: Array<Record<string, unknown>>) => void;
			reject: (error: Error) => void;
		}
		const held = () => {
			const pending: Pending[] = [];
			const open = (): ReaperAttempt => ({
				connection: Promise.resolve({
					query: (text) =>
						new Promise((resolve, reject) => {
							pending.push({ text, resolve: (rows) => resolve({ rows }), reject });
						}),
					close: () => {},
				}),
				cancel: () => {},
			});
			return { pending, open };
		};

		it("旧一轮的核对结果不会清掉同号的新登记", async () => {
			const { pending, open } = held();
			const { gate, timers } = setup(2, { open });
			gate.addOrphan(7, 0, "g1");
			await runUntil(timers, () => pending.length > 0, 5_000);
			gate.addOrphan(7, timers.now, "g1");
			const [first] = pending.splice(0);
			first?.resolve([]);
			await settle();
			expect(gate.orphans).toBe(1);
			expect(gate.orphanList()[0]?.destroyedAt).toBe(timers.now);
		});

		it("旧一轮的核对报错不会算到同号的新登记上", async () => {
			const { pending, open } = held();
			const { gate, timers } = setup(2, { open, answeredErrorRounds: 2 });
			gate.addOrphan(7, 0, "g1");
			const failNext = async (replace: boolean): Promise<void> => {
				await runUntil(timers, () => pending.length > 0, 5_000);
				if (replace) gate.addOrphan(7, timers.now, "g1");
				pending.splice(0)[0]?.reject(answeredError());
				await settle();
			};
			await failNext(false);
			expect(gate.orphans).toBe(1);
			await failNext(true);
			expect(gate.orphans).toBe(1);
			await failNext(false);
			expect(gate.orphans).toBe(1);
			await failNext(false);
			expect(gate.orphans).toBe(0);
		});
	});

	it("确认成功一次，错误应答的计算从头开始", async () => {
		const { gate, timers, server } = setup(2, { answeredErrorRounds: 5 });
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0, "g1");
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
		gate.addOrphan(1, 0, "g1");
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
		gate.addOrphan(1, 0, "g1");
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
		gate.addOrphan(1, 0, "g1");
		await runUntil(timers, () => gate.orphans === 0, 5_000);
		await run(timers, 500);
		expect(reaper.running).toBe(false);
		const opened = server.opens;
		await run(timers, 5_000);
		expect(server.opens).toBe(opened);
		server.alive.add(2);
		gate.addOrphan(2, timers.now, "g1");
		await settle();
		expect(reaper.running).toBe(true);
		await runUntil(timers, () => gate.orphans === 0, 10_000);
		expect(server.opens).toBeGreaterThan(opened);
	});

	it("关闭之后不再开连接，已开的专用连接关掉", async () => {
		const { gate, timers, server, reaper } = setup(2);
		server.alive.add(1);
		server.killable = false;
		gate.addOrphan(1, 0, "g1");
		await run(timers, 500);
		expect(server.opens).toBeGreaterThan(0);
		await reaper.close();
		expect(server.closes).toBe(server.opens);
		const opened = server.opens;
		gate.addOrphan(2, timers.now, "g1");
		await run(timers, 5_000);
		expect(server.opens).toBe(opened);
		expect(reaper.running).toBe(false);
	});

	it("连接晚到（已经放弃等了）就立刻关掉，不留下没人管的连接", async () => {
		const gate = new AuthBorrowGate(2);
		const timers = new ManualTimers();
		const closed = vi.fn();
		let opens = 0;
		let deliver: ((connection: ReaperConnection) => void) | undefined;
		const reaper = new OrphanReaper({
			gate,
			open: () => {
				opens += 1;
				return {
					connection: new Promise<ReaperConnection>((resolve) => {
						deliver = resolve;
					}),
					cancel: () => {},
				};
			},
			now: () => timers.now,
			timers,
			intervalMs: 100,
			statementMs: 200,
			graceMs: 150,
		});
		reapers.push(reaper);
		gate.addOrphan(1, 0, "g1");
		await run(timers, 3_000);
		// 前一次还没结清，不会另建。
		expect(opens).toBe(1);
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
		gate.addOrphan(1, 0, "g1");
		await run(timers, 20_000, 50);
		expect(gate.orphans).toBe(1);
		expect(server.opens).toBeGreaterThan(3);
		expect(server.closes).toBeGreaterThan(3);
	});
});

interface Backend {
	pid: number;
	started: string;
}

const STARTED_OF_PID =
	"select extract(epoch from backend_start)::text as started from pg_stat_activity where pid = $1";

async function connectedBackend(url: string): Promise<{ client: pg.Client; backend: Backend }> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", () => {});
	await client.connect();
	const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
	const pid = rows[0]?.pid ?? 0;
	const started = await client.query<{ started: string }>(STARTED_OF_PID, [pid]);
	return { client, backend: { pid, started: started.rows[0]?.started ?? "" } };
}

/** 真实的 Agent 网关，认证走给定的数据库和网关名额里的那个 gate。 */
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

	it("没有回音的时候新的认证立刻繁忙；数据库恢复之后遗留的连接被清掉，新的握手拿到 Welcome", async () => {
		const n = 3;
		const started = await startBlackholeProxy(testDb.url);
		proxy = started;
		const viaProxy = started.url(testDb.url);
		const database = authDatabase(viaProxy, n);
		closers.push(database.close);
		const gateway = setup({
			slots: n,
			reservedSmall: 1,
			authWindowMs: 1_500,
			authenticate: (_token, _name, context) =>
				authTransaction(
					database.db,
					{
						deadline: context?.deadline ?? performance.now() + 1_000,
						gate: context?.gate ?? gateway.slots.gate,
						borrowMs: 250,
						statementMs: 250,
						...(context === undefined ? {} : { signal: context.signal }),
					},
					async (tx, check) => {
						await check.step();
						await tx.execute(sql`select 1`);
						return {
							ok: true,
							auth: { kind: "agent", credentialId: "test-credential" },
							project: "default",
						} as AuthOutcome;
					},
				),
		});
		await gateway.start();
		closers.push(gateway.close);
		const slots = gateway.slots;
		const gate = slots.gate;
		const other = authDatabase(testDb.url, 4);
		closers.push(other.close);
		// 默认的回收设置，就是生产里用的那一套。
		const reaper = new OrphanReaper({ gate, open: reaperConnection(viaProxy) });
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
		const startedOf = new Map<number, string | undefined>();
		for (const pid of pids) {
			const real = await admin.query<{ started: string }>(STARTED_OF_PID, [pid]);
			startedOf.set(pid, real.rows[0]?.started);
		}
		started.blackhole(true);
		release();
		const failures = await Promise.all(attempts);
		expect(failures.every((e) => e instanceof AuthAborted)).toBe(true);
		expect(gate.outstanding).toBe(0);
		expect(gate.orphans).toBe(n);
		expect(gate.busy).toBe(true);
		// 登记里带着每个遗留连接自己的标识。
		expect(
			gate
				.orphanList()
				.map((o) => o.pid)
				.sort(),
		).toEqual([...pids].sort());
		for (const orphan of gate.orphanList()) {
			expect(orphan.started).toBeDefined();
			expect(orphan.started).toBe(startedOf.get(orphan.pid));
		}

		// 没有回音的这段时间里：遗留的连接保持在账，新的认证立刻繁忙，别的请求照常借到连接。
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
		const busyClient = gateway.open("127.0.0.1", hello("agent-a", ""));
		const busyReply = await busyClient.status;
		expect(busyReply?.message).toBe(HANDSHAKE_BUSY_MESSAGE);
		expect(busyClient.welcomed()).toBe(false);
		expect(gateway.online).toEqual([]);
		expect(connect).not.toHaveBeenCalled();
		connect.mockRestore();
		expect((await other.pool.query("select 1 as one")).rows[0]?.one).toBe(1);
		expect(gate.orphans).toBe(n);

		// 恢复：遗留的连接在有界时间内被清掉。
		const recovered = performance.now();
		started.blackhole(false);
		await eventually(() => expect(gate.orphans).toBe(0), ORPHAN_RECOVERY_BOUND_MS);
		expect(performance.now() - recovered).toBeLessThanOrEqual(ORPHAN_RECOVERY_BOUND_MS);
		expect(await aliveBackends(admin, pids)).toEqual([]);
		expect(gate.busy).toBe(false);
		// 同一个名额里的 gate 上，新的握手完成认证并上线。
		const client = gateway.open("127.0.0.1", hello("agent-a", ""));
		await eventually(() => expect(client.welcomed()).toBe(true), 5_000);
		expect(gateway.online).toEqual(["online"]);
		await eventually(() => expect(reaper.running).toBe(false));
	}, 40_000);

	it("建连一直没有应答时，真实的专用连接不会重叠，关闭之后归零", async () => {
		const live = new Set<net.Socket>();
		let attempts = 0;
		let peak = 0;
		const accepted = new Set<net.Socket>();
		const server = net.createServer((socket) => {
			accepted.add(socket);
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		closers.push(
			() =>
				new Promise<void>((resolve) => {
					for (const socket of accepted) socket.destroy();
					server.close(() => resolve());
				}),
		);
		const port = (server.address() as net.AddressInfo).port;
		const original = net.Socket.prototype.connect;
		vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
			this: net.Socket,
			...args: unknown[]
		) {
			const first = args[0] as { port?: number } | number;
			if ((typeof first === "object" ? first.port : first) === port) {
				attempts += 1;
				live.add(this);
				peak = Math.max(peak, live.size);
				this.once("close", () => live.delete(this));
			}
			return (original as (...a: unknown[]) => net.Socket).apply(this, args);
		} as typeof net.Socket.prototype.connect);
		const gate = new AuthBorrowGate(2);
		gate.addOrphan(1, 0);
		const reaper = new OrphanReaper({
			gate,
			open: reaperConnection(`postgres://u:p@127.0.0.1:${port}/db`),
			intervalMs: 50,
			statementMs: 100,
			reconnectMinMs: 20,
			reconnectMaxMs: 50,
		});
		reapers.push(reaper);
		await eventually(() => expect(attempts).toBeGreaterThanOrEqual(6), 10_000);
		await eventually(() => expect(live.size).toBe(1));
		await reaper.close();
		expect(peak).toBe(1);
		expect(live.size).toBe(0);
		expect(gate.orphans).toBe(1);
	});

	const reaperAt = (
		gate: AuthBorrowGate,
		wrap?: (inner: ReaperConnection, counts: { terminates: number }) => ReaperConnection,
	): { reaper: OrphanReaper; counts: { terminates: number } } => {
		const inner = reaperConnection(testDb.url);
		const counts = { terminates: 0 };
		const reaper = new OrphanReaper({
			gate,
			open: () => {
				const attempt = inner();
				return {
					cancel: attempt.cancel,
					connection: attempt.connection.then((connection) => {
						const counted: ReaperConnection = {
							query: (text, values) => {
								if (text.includes("pg_terminate_backend")) counts.terminates += 1;
								return connection.query(text, values);
							},
							close: connection.close,
						};
						return wrap ? wrap(counted, counts) : counted;
					}),
				};
			},
			intervalMs: 50,
			statementMs: 500,
			graceMs: 0,
			reconnectMinMs: 20,
			reconnectMaxMs: 50,
		});
		reapers.push(reaper);
		return { reaper, counts };
	};

	it("标识对不上的连接保持不动，登记释放", async () => {
		const { client, backend } = await connectedBackend(testDb.url);
		closers.push(() => client.end().catch(() => {}));
		const gate = new AuthBorrowGate(2);
		const { counts } = reaperAt(gate);
		gate.addOrphan(backend.pid, 0, "0.000001");
		await eventually(() => expect(gate.orphans).toBe(0), 10_000);
		expect(counts.terminates).toBe(0);
		expect(await aliveBackends(admin, [backend.pid])).toEqual([backend.pid]);
		expect((await client.query("select 1 as one")).rows[0]?.one).toBe(1);
	});

	it("核实之后连接换了，结束请求不动它", async () => {
		const { client, backend } = await connectedBackend(testDb.url);
		closers.push(() => client.end().catch(() => {}));
		const gate = new AuthBorrowGate(2);
		const registered = "0.000001";
		// 核实查询这一步仍然认为标识对得上；结束请求发到真实的数据库。
		const { counts } = reaperAt(gate, (inner) => ({
			close: inner.close,
			query: (text, values) =>
				text.includes("pg_terminate_backend")
					? inner.query(text, values)
					: Promise.resolve({ rows: [{ pid: backend.pid, started: registered }] }),
		}));
		gate.addOrphan(backend.pid, 0, registered);
		await eventually(() => expect(counts.terminates).toBeGreaterThanOrEqual(3), 10_000);
		expect(await aliveBackends(admin, [backend.pid])).toEqual([backend.pid]);
		expect((await client.query("select 1 as one")).rows[0]?.one).toBe(1);
	});

	it("标识对得上的连接被结束，登记释放", async () => {
		const { client, backend } = await connectedBackend(testDb.url);
		closers.push(() => client.end().catch(() => {}));
		const gate = new AuthBorrowGate(2);
		const { counts } = reaperAt(gate);
		gate.addOrphan(backend.pid, 0, backend.started);
		await eventually(() => expect(gate.orphans).toBe(0), 10_000);
		expect(counts.terminates).toBeGreaterThanOrEqual(1);
		expect(await aliveBackends(admin, [backend.pid])).toEqual([]);
	});
});
