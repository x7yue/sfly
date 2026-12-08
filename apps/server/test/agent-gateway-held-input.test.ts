// Agent 连接多发来的内容：服务端不留着它们。
import { Writable } from "node:stream";
import { Code } from "@connectrpc/connect";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { readEnvSettings } from "../src/config/env-settings.js";
import {
	AGENT_AFTER_REPLY_READ_BYTES,
	AGENT_MAX_CONCURRENT_STREAMS,
} from "../src/gateway/agent-gateway.js";
import { eventually } from "./support/eventually.js";
import { frame, hello, message, setup } from "./support/handshake-harness.js";
import { ManualClock } from "./support/manual-clock.js";
import { RawH2, TEST_STALL, TEST_WRITE_FAILS, watchServer } from "./support/raw-h2.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 服务端留着的多发内容的上限：零碎地发（一次一个字节）时；一次发一大批时（一次读的量以内）。 */
const SMALL_LIMIT = 4 * 1024;
const LARGE_LIMIT = 32 * 1024;
const ONE_READ = 64 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5000;
const SUMMARY_MS = 10_000;
const BUSY = "控制面暂时繁忙，请稍后重试";
/** 握手消息不算太大，但一个字节也分不到：每次握手都被告知繁忙。 */
const NO_BYTES = {
	sharedBytes: 0,
	floorBytes: 0,
	smallMessageBytes: 64 * 1024,
	perSourceBytes: 1 << 20,
};

const heartbeat = () => frame(message({ body: { case: "heartbeat", value: {} } }));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise: Promise<unknown>, ms: number) =>
	Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
	]);

/** 手动触发的计时器：`pending` 按登记的顺序记着每一个。 */
function manualTimers() {
	const pending: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
	return {
		pending,
		set(callback: () => void, ms: number) {
			const entry = { callback, ms, cleared: false };
			pending.push(entry);
			return entry;
		},
		clear(handle: unknown) {
			(handle as { cleared: boolean }).cleared = true;
		},
	};
}

describe("Agent 连接多发来的内容", () => {
	let current: ReturnType<typeof setup> | undefined;
	let watch: ReturnType<typeof watchServer>;
	const raws: RawH2[] = [];

	beforeEach(() => {
		watch = watchServer();
	});
	afterEach(async () => {
		for (const raw of raws.splice(0)) raw.close();
		await current?.close();
		current = undefined;
		watch.restore();
	});

	const boot = async (options: Parameters<typeof setup>[0] = {}) => {
		const made = setup({
			authWindowMs: 60_000,
			handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
			...options,
		});
		current = made;
		const gateway = await made.start();
		return { t: made, port: Number(new URL(gateway.url).port) };
	};
	const connect = async (port: number, options: Parameters<typeof RawH2.connect>[1] = {}) => {
		const raw = await RawH2.connect(port, options);
		raws.push(raw);
		return raw;
	};
	/** 开一条请求，发完一条消息。 */
	const begin = (raw: RawH2, id: number, first: Buffer, headers: Record<string, string> = {}) => {
		raw.request(id, { headers });
		raw.send(id, first);
	};
	const lastSession = () => watch.sessions.at(-1);
	/** 握手时限的两个计时器里，请求的那一个（先登记的是连接的）。 */
	const requestTimer = (manual: ReturnType<typeof manualTimers>) =>
		manual.pending.filter((entry) => entry.ms === HANDSHAKE_TIMEOUT_MS)[1];
	/** 一条连接上完成握手：返回之后服务端允许的同时处理的请求数已是完成握手之后的值。 */
	const welcome = async (t: Awaited<ReturnType<typeof boot>>["t"], raw: RawH2, name: string) => {
		begin(raw, 1, hello(name, `go-${name}`));
		await eventually(() => expect(raw.served.get(1) ?? 0).toBeGreaterThan(0));
		await eventually(() => expect(raw.concurrency.at(-1)).toBe(AGENT_MAX_CONCURRENT_STREAMS));
		expect(t.online).toHaveLength(1);
	};

	describe.each([
		["等名额时", "slot"],
		["认证还没完时", "auth"],
	] as const)("%s", (_label, phase) => {
		const prepare = async () => {
			const booted = await boot({ slots: 1, reservedSmall: 0 });
			if (phase === "slot") {
				booted.t.open("127.0.0.1", hello("a1", "hold-1"));
				await eventually(() => expect(booted.t.calls).toEqual(["hold-1"]));
			}
			const raw = await connect(booted.port);
			begin(raw, 1, hello("a2", phase === "slot" ? "go-2" : "hold-2"));
			if (phase === "auth") await eventually(() => expect(booted.t.calls).toEqual(["hold-2"]));
			else await pause(150);
			return raw;
		};

		describe("零碎地多发", () => {
			it("多发来的内容不会被服务端留着", async () => {
				const raw = await prepare();
				await raw.trickle(1, { batches: 50, perBatch: 500, intervalMs: 20 });
				await eventually(() => expect(raw.ended(1)).toBe(true), 1000);
				expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
			});
		});

		describe("一次多发一大批", () => {
			it("多发来的内容不会被服务端留着", async () => {
				const raw = await prepare();
				raw.send(1, Buffer.alloc(16 * 1024));
				await eventually(() => expect(raw.ended(1)).toBe(true), 1000);
				expect(watch.held()).toBeLessThanOrEqual(LARGE_LIMIT);
			});
		});
	});

	describe("同一条连接上多发起的请求", () => {
		it("刚连上时同一条连接上多发起的请求被拒绝，连上之后恢复", async () => {
			const { t, port } = await boot();
			const ids = [1, 3, 5, 7];
			// 对端还没确认服务端发来的设置。
			const early = await connect(port, { autoAck: false });
			for (const id of ids) early.request(id);
			await pause(200);
			expect(watch.requests).toHaveLength(1);

			// 对端确认了设置之后。
			const acked = await connect(port);
			await eventually(() => expect(acked.concurrency).toEqual([1]));
			for (const id of ids) acked.request(id);
			await pause(200);
			expect(watch.requests).toHaveLength(2);

			// 完成握手之后、服务端发出新的并发数而对端还没有确认时。
			const late = await connect(port);
			await eventually(() => expect(late.concurrency).toEqual([1]));
			late.autoAck = false;
			begin(late, 1, hello("a3", "go-3"));
			await eventually(() => expect(late.concurrency).toEqual([1, AGENT_MAX_CONCURRENT_STREAMS]));
			await eventually(() => expect(t.online).toHaveLength(1));
			expect(watch.requests).toHaveLength(3);
			for (const id of [3, 5, 7]) late.request(id);
			await pause(200);
			expect(watch.requests).toHaveLength(3);

			// 对端确认了新的并发数之后恢复。
			const ready = await connect(port);
			begin(ready, 1, hello("a4", "go-4"));
			await eventually(() => expect(ready.concurrency).toEqual([1, AGENT_MAX_CONCURRENT_STREAMS]));
			for (const id of [3, 5, 7]) ready.request(id);
			await eventually(() => expect(watch.requests).toHaveLength(7));
		});
	});

	describe("没发完的内容", () => {
		const START = frame(new Uint8Array(0), 200_000).subarray(0, 5);

		it("没发完的内容不会被服务端越攒越多", async () => {
			const { port } = await boot();
			const raw = await connect(port);
			begin(raw, 1, START);
			for (let round = 0; round < 6; round++) {
				raw.send(1, Buffer.alloc(20_000));
				await pause(100);
				expect(watch.held()).toBeLessThanOrEqual(ONE_READ);
			}
			expect(raw.closed).toBe(false);
		});

		it("没发完的请求持续多发内容也不会被留着", async () => {
			const { port } = await boot();
			const raw = await connect(port);
			begin(raw, 1, START);
			for (let round = 0; round < 5; round++) {
				await raw.trickle(1, { batches: 5, perBatch: 200, intervalMs: 20 });
				await pause(50);
				expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
			}
			expect(raw.closed).toBe(false);
			expect(raw.resets.has(1)).toBe(false);
		});
	});

	describe("连接太多", () => {
		const linux = process.platform === "linux";
		/** 回环上的第 n 个本机地址（只有 Linux 把整个 127.0.0.0/8 都当作本机）。 */
		const source = (n: number) => `127.0.0.${n}`;

		it.skipIf(!linux)("连接太多时新连接被拒绝", async () => {
			const refused: string[] = [];
			const { t, port } = await boot({
				gateway: {
					maxPrehandshakePerSource: 1,
					maxPrehandshake: 8,
					onPreHandshakeRefused: ({ reason }) => refused.push(reason),
				},
			});
			const kept: RawH2[] = [];
			for (let n = 2; n <= 9; n++) kept.push(await connect(port, { localAddress: source(n) }));
			await pause(300);
			expect(kept.every((raw) => !raw.closed)).toBe(true);
			expect(refused).toEqual([]);

			// 第 9 个来源：被拒绝的是合计的那一条。
			const ninth = await connect(port, { localAddress: source(10) });
			expect(await within(ninth.closedPromise, 2000)).toBe(true);
			expect(refused).toEqual(["too_many_unauthenticated"]);
			// 同一个来源上再来一条：两个上限都到了，报每个来源的那一条。
			const again = await connect(port, { localAddress: source(2) });
			expect(await within(again.closedPromise, 2000)).toBe(true);
			expect(refused).toEqual(["too_many_unauthenticated", "too_many_unauthenticated_from_source"]);
			expect(kept.every((raw) => !raw.closed)).toBe(true);

			// 有一条关了，新的又能进来。
			kept[0]?.close();
			await eventually(async () => {
				const next = await connect(port, { localAddress: source(11) });
				await pause(150);
				expect(next.closed).toBe(false);
			});
			expect(t.online).toEqual([]);
		});

		describe("日志", () => {
			let cp: TestControlPlane;
			let errors: MockInstance<typeof console.error>;
			const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
			const lines = () =>
				errors.mock.calls
					.map((call) => call.map(String).join(" "))
					.join("\n")
					.split("\n")
					.filter((line) => line.includes("被拒绝的新连接"));
			const summaryTimers = (manual: ReturnType<typeof manualTimers>) =>
				manual.pending.filter((entry) => entry.ms === SUMMARY_MS);
			const start = async (options: Parameters<typeof startTestControlPlane>[0]) => {
				const manual = manualTimers();
				cp = await startTestControlPlane({
					clock: new ManualClock(),
					logger: { stream: quiet },
					agentHandshakeTimeoutMs: 60_000,
					agentHandshakeTimers: manual,
					...options,
				});
				return { manual, port: Number(new URL(cp.grpcUrl).port) };
			};
			beforeEach(() => {
				errors = vi.spyOn(console, "error").mockImplementation(() => {});
			});
			afterEach(async () => {
				for (const raw of raws.splice(0)) raw.close();
				await cp?.close();
				errors.mockRestore();
			});
			/** 从 count 个不同的来源各连一条（从第 first 个地址起）。 */
			const dial = async (port: number, first: number, count: number) => {
				const made: RawH2[] = [];
				for (let n = first; n < first + count; n++) {
					made.push(await connect(port, { localAddress: source(n) }));
				}
				return made;
			};

			it.skipIf(!linux)("很多来源同时被拒绝时只记一行", async () => {
				const { manual, port } = await start({
					agentMaxPrehandshakePerSource: 1,
					agentMaxPrehandshake: 8,
				});
				await dial(port, 2, 8);
				const extra = await dial(port, 10, 5);
				for (const raw of extra) expect(await within(raw.closedPromise, 5000)).toBe(true);
				await eventually(() => expect(summaryTimers(manual)).toHaveLength(1));
				expect(lines()).toEqual([]);
				summaryTimers(manual)[0]?.callback();
				expect(lines()).toHaveLength(1);
			});

			it.skipIf(!linux)("被拒绝的条数记在这一行里", async () => {
				const { manual, port } = await start({
					agentMaxPrehandshakePerSource: 1,
					agentMaxPrehandshake: 8,
				});
				await dial(port, 2, 8);
				for (const raw of await dial(port, 10, 5)) {
					expect(await within(raw.closedPromise, 5000)).toBe(true);
				}
				await eventually(() => expect(summaryTimers(manual)).toHaveLength(1));
				summaryTimers(manual)[0]?.callback();
				expect(lines()).toEqual(["sfly: 最近 10 秒内被拒绝的新连接：还没完成握手的连接太多 5 条"]);
				// 下一个时间段重新数。
				for (const raw of await dial(port, 20, 2)) {
					expect(await within(raw.closedPromise, 5000)).toBe(true);
				}
				await eventually(() => expect(summaryTimers(manual)).toHaveLength(2));
				summaryTimers(manual)[1]?.callback();
				expect(lines()).toHaveLength(2);
				expect(lines()[1]).toBe("sfly: 最近 10 秒内被拒绝的新连接：还没完成握手的连接太多 2 条");
			});

			it.skipIf(!linux)("很多来源撞到总连接数上限时也只记一行", async () => {
				const { manual, port } = await start({ agentMaxConnections: 4 });
				await dial(port, 2, 4);
				for (const raw of await dial(port, 10, 6)) {
					expect(await within(raw.closedPromise, 5000)).toBe(true);
				}
				await eventually(() => expect(summaryTimers(manual)).toHaveLength(1));
				summaryTimers(manual)[0]?.callback();
				expect(lines()).toEqual([
					"sfly: 最近 10 秒内被拒绝的新连接：Agent 网关的连接数已到上限 6 条",
				]);
			});
		});
	});

	describe("两个连接数上限", () => {
		const problem = /必须不小于 \S+ 的 8 倍/;

		it("相关的两个上限配得不合理时启动就报错", async () => {
			for (const gateway of [
				{ maxPrehandshake: 100, maxPrehandshakePerSource: 100 },
				{ maxPrehandshake: 7, maxPrehandshakePerSource: 1 },
			]) {
				const made = setup({ gateway });
				await expect(made.start()).rejects.toThrow(problem);
				await made.close();
			}
			// 刚好满足的启动得了。
			const { port } = await boot({ gateway: { maxPrehandshake: 8, maxPrehandshakePerSource: 1 } });
			expect(port).toBeGreaterThan(0);
			expect(() =>
				readEnvSettings({
					SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE: "100",
					SFLY_AGENT_MAX_PREHANDSHAKE: "100",
				}),
			).toThrow(
				"SFLY_AGENT_MAX_PREHANDSHAKE 必须不小于 SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE 的 8 倍（现在是 100 和 100）",
			);
		});

		it("只改了其中一个上限也会报错", async () => {
			const made = setup({ gateway: { maxPrehandshakePerSource: 200 } });
			await expect(made.start()).rejects.toThrow("现在是 1024 和 200");
			const other = setup({ gateway: { maxPrehandshake: 100 } });
			await expect(other.start()).rejects.toThrow("现在是 100 和 128");
			await made.close();
			await other.close();
			expect(() => readEnvSettings({ SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE: "200" })).toThrow(
				"（现在是 1024 和 200）",
			);
			expect(() => readEnvSettings({ SFLY_AGENT_MAX_PREHANDSHAKE: "100" })).toThrow(
				"（现在是 100 和 128）",
			);
			const fine = readEnvSettings({
				SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE: "200",
				SFLY_AGENT_MAX_PREHANDSHAKE: "1600",
			});
			expect([fine.agentMaxPrehandshakePerSource, fine.agentMaxPrehandshake]).toEqual([200, 1600]);
		});
	});

	describe("官方 Agent", () => {
		it("官方 Agent 照常连上", async () => {
			const { t } = await boot();
			const agent = t.open("127.0.0.1", hello("a1", "go-1"));
			await eventually(() => expect(agent.welcomed()).toBe(true));
			agent.request.write(heartbeat());
			await eventually(() => expect(t.received.map((m) => m.body.case)).toContain("heartbeat"));
			expect(t.rejected).toEqual([]);
			agent.request.close();
		});

		it("官方 Agent 连上后发出的空消息和结束标记不会被当成多发的内容", async () => {
			const { t, port } = await boot();
			const raw = await connect(port);
			begin(raw, 1, hello("a2", "hold-2"));
			await eventually(() => expect(t.calls).toEqual(["hold-2"]));
			raw.ping();
			raw.send(1, Buffer.alloc(0));
			raw.send(1, Buffer.alloc(0), true);
			await pause(200);
			expect(raw.closed).toBe(false);
			t.holds.get("hold-2")?.();
			await eventually(() => expect(t.online).toHaveLength(1));
			await eventually(() => expect(raw.concurrency.at(-1)).toBe(AGENT_MAX_CONCURRENT_STREAMS));
			expect(t.rejected).toEqual([]);
			expect(raw.closed).toBe(false);
			expect(raw.resets.get(1) ?? 0).toBe(0);
			// 通过之后第 2 条请求被接受。
			begin(raw, 3, hello("a3", "go-3"));
			await eventually(() => expect(t.online).toHaveLength(2));
		});
	});

	describe("被拒绝的请求之后", () => {
		it("被直接回复的请求之后多发来的内容也不会被留着", async () => {
			const { port } = await boot();
			const raw = await connect(port);
			raw.request(1, { headers: { "grpc-encoding": "gzip" } });
			await eventually(() => expect(raw.answered.has(1)).toBe(true));
			await raw.trickle(1, { batches: 20, perBatch: 200, intervalMs: 20 });
			await eventually(() => expect(raw.ended(1)).toBe(true), 1000);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
		});

		const FAILURES = [
			["令牌不对", () => hello("a", "reject-1"), Code.Unauthenticated],
			["名称不合格", () => hello("", "go-1"), Code.InvalidArgument],
			["第一条消息不是握手消息", heartbeat, Code.InvalidArgument],
		] as const;

		it("只发了合格的内容就被拒绝时，连接仍然保留，客户端收到错误回复", async () => {
			const { t } = await boot();
			for (const [label, first, code] of FAILURES) {
				const agent = t.open("127.0.0.1", first());
				const status = await agent.status;
				expect(status?.code, label).toBe(String(code));
				await pause(100);
				expect(lastSession()?.destroyed, label).toBe(false);
				expect(agent.welcomed(), label).toBe(false);
			}
		});

		it("被拒绝的请求之后多发来的内容也不会被留着", async () => {
			const { port } = await boot();
			for (const [label, first] of FAILURES) {
				// 回复写不出去的期间多发一个字节。
				const raw = await connect(port);
				begin(raw, 1, first(), { [TEST_STALL]: "1" });
				await pause(300);
				expect(raw.closed, label).toBe(false);
				raw.send(1, Buffer.from([1]));
				await eventually(() => expect(raw.closed, label).toBe(true), 1000);
				expect(lastSession()?.destroyed, label).toBe(true);
				expect(watch.held(), label).toBeLessThanOrEqual(SMALL_LIMIT);
			}
		});

		it("被告知繁忙之后多发来的内容不会被留着", async () => {
			const { t, port } = await boot({ budget: NO_BYTES });
			// 回复之后不再发：这条请求很快结束，没有留下的内容。
			const quiet = t.open("127.0.0.1", hello("a1", "go-1"));
			const status = await quiet.status;
			expect(status?.code).toBe(String(Code.Unavailable));
			expect(status?.message).toBe(BUSY);
			await eventually(() => expect(watch.alive()).toBe(0), 1000);
			expect(watch.held()).toBe(0);
			// 回复写不出去的期间继续发：连接被断开。
			const raw = await connect(port);
			begin(raw, 1, hello("a2", "go-2"), { [TEST_STALL]: "1" });
			await pause(300);
			expect(raw.closed).toBe(false);
			raw.send(1, Buffer.from([1]));
			await eventually(() => expect(raw.closed).toBe(true), 1000);
			expect(lastSession()?.destroyed).toBe(true);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
		});

		it("超时的请求被关掉之后不留下占用", async () => {
			const manual = manualTimers();
			const { t, port } = await boot({ gateway: { handshakeTimers: manual } });
			// 关掉之后没有多发：这条请求结束，没有留下的内容。
			const quiet = await connect(port);
			begin(quiet, 1, hello("a1", "hold-1"));
			await eventually(() => expect(t.calls).toEqual(["hold-1"]));
			requestTimer(manual)?.callback();
			await eventually(() => expect(quiet.answered.has(1)).toBe(true));
			await eventually(() => expect(quiet.ended(1)).toBe(true), 1000);
			await eventually(() => expect(watch.alive()).toBe(0));
			expect(watch.held()).toBe(0);
			// 关掉之后多发：留着的在阈值内，请求结束。
			const noisy = await connect(port);
			begin(noisy, 1, hello("a2", "hold-2"));
			await eventually(() => expect(t.calls).toEqual(["hold-1", "hold-2"]));
			const timers = manual.pending.filter((entry) => entry.ms === HANDSHAKE_TIMEOUT_MS);
			timers[3]?.callback();
			await eventually(() => expect(noisy.answered.has(1)).toBe(true));
			noisy.send(1, Buffer.from([1]));
			await eventually(() => expect(noisy.ended(1)).toBe(true), 1000);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
			await eventually(() => expect(watch.alive()).toBe(0));
		});

		it("回复发不出去时，多发来的内容也会让连接被断开", async () => {
			// 繁忙。
			const busy = await boot({ budget: NO_BYTES });
			const first = await connect(busy.port);
			begin(first, 1, hello("a1", "go-1"), { [TEST_STALL]: "1" });
			await pause(300);
			expect(first.closed).toBe(false);
			expect(lastSession()?.destroyed).toBe(false);
			first.send(1, Buffer.from([1]));
			await eventually(() => expect(first.closed).toBe(true), 1000);
			expect(lastSession()?.destroyed).toBe(true);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
			await busy.t.close();

			// 超时。
			const manual = manualTimers();
			const slow = await boot({ gateway: { handshakeTimers: manual } });
			const second = await connect(slow.port);
			begin(second, 1, hello("a2", "hold-2"), { [TEST_STALL]: "1" });
			await eventually(() => expect(slow.t.calls).toEqual(["hold-2"]));
			requestTimer(manual)?.callback();
			await pause(300);
			expect(second.closed).toBe(false);
			expect(lastSession()?.destroyed).toBe(false);
			second.send(1, Buffer.from([1]));
			await eventually(() => expect(second.closed).toBe(true), 1000);
			expect(lastSession()?.destroyed).toBe(true);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
		});
	});

	describe("太大的握手消息", () => {
		/** 一条长度为 `size` 的消息（内容不是合格的握手消息）。 */
		const filler = (size: number) => frame(Buffer.alloc(size));
		/** 客户端把要发的都交给连接（或这条请求已经结束）之后才 resolve。 */
		const flushed = (client: { request: Writable }, bytes: Buffer) =>
			new Promise<void>((resolve) => {
				client.request.once("close", resolve);
				client.request.write(bytes, () => resolve());
			});
		const stall = { [TEST_STALL]: "1" };

		it.each([
			[
				"握手消息本身太大",
				(t: { budget: { helloMaxBytes: number } }) => t.budget.helloMaxBytes + 1,
				Code.FailedPrecondition,
			],
			["比一条消息能有的还大", () => AGENT_AFTER_REPLY_READ_BYTES, Code.ResourceExhausted],
		] as const)("%s：完整发来时，客户端仍收到明确拒绝，连接保留", async (_label, size, code) => {
			const { t } = await boot();
			const client = t.open("127.0.0.1", undefined);
			const sent = flushed(client, filler(size(t)));
			const status = await client.status;
			expect(status?.code).toBe(String(code));
			await sent;
			client.request.end();
			await eventually(() => expect(watch.alive()).toBe(0), 5000);
			await pause(100);
			expect(lastSession()?.destroyed).toBe(false);
			expect(client.session.closed).toBe(false);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
		});

		it("回复发不出去时，声明很长的一条消息一直发下去：连接被断开", async () => {
			// 握手时限放长：断开不是时限到了。
			const { t } = await boot({ handshakeTimeoutMs: 60_000 });
			const client = t.open("127.0.0.1", undefined, stall);
			// 声明的长度很大，一直发下去。
			const head = Buffer.alloc(5);
			head.writeUInt32BE(0xffffffff, 1);
			client.request.write(head);
			for (
				let sent = 0;
				sent <= AGENT_AFTER_REPLY_READ_BYTES && !client.session.closed;
				sent += ONE_READ
			) {
				await flushed(client, Buffer.alloc(ONE_READ));
			}
			await eventually(() => expect(lastSession()?.destroyed).toBe(true), 1000);
			expect(watch.held()).toBeLessThanOrEqual(LARGE_LIMIT);
		});

		it("回复发不出去时，一条太大的消息之后又多发了内容：连接被断开", async () => {
			// 握手时限放长：断开不是时限到了。
			const { t } = await boot({ handshakeTimeoutMs: 60_000 });
			const client = t.open("127.0.0.1", undefined, stall);
			client.request.write(Buffer.concat([filler(t.budget.helloMaxBytes + 1), Buffer.from([1])]));
			await eventually(() => expect(lastSession()?.destroyed).toBe(true), 1000);
			expect(watch.held()).toBeLessThanOrEqual(LARGE_LIMIT);
		});

		it("回复发不出去时，太大的消息慢慢地发：连接仍在原来的时限到时被关掉，期间照样占着连接数", async () => {
			const timeoutMs = 1500;
			const refused: string[] = [];
			const { t } = await boot({
				handshakeTimeoutMs: timeoutMs,
				gateway: {
					maxPrehandshakePerSource: 1,
					maxPrehandshake: 8,
					onPreHandshakeRefused: ({ reason }) => refused.push(reason),
				},
			});
			const startedAt = performance.now();
			const client = t.open("127.0.0.1", undefined, stall);
			const size = t.budget.helloMaxBytes + 1;
			client.request.write(filler(size).subarray(0, 64));
			await eventually(() => expect(watch.requests).toHaveLength(1));
			const closed = new Promise<void>((resolve) => client.session.once("close", resolve));
			let sent = 64;
			let closedAt: number | undefined;
			void closed.then(() => {
				closedAt = performance.now();
			});
			// 这期间同一来源再来的连接被拒绝。
			const other = t.open("127.0.0.1", undefined);
			await eventually(
				() => expect(other.session.closed || other.session.destroyed).toBe(true),
				2000,
			);
			expect(refused).toEqual(["too_many_unauthenticated_from_source"]);
			while (closedAt === undefined && performance.now() - startedAt < timeoutMs * 3) {
				client.request.write(Buffer.alloc(16));
				sent += 16;
				await pause(50);
			}
			expect(closedAt).toBeDefined();
			const elapsed = (closedAt ?? 0) - startedAt;
			expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 100);
			expect(elapsed).toBeLessThan(timeoutMs + 1000);
			expect(sent).toBeLessThan(size);
			expect(watch.held()).toBeLessThanOrEqual(SMALL_LIMIT);
		});
	});

	describe("违规的请求", () => {
		const violation = (name: string, token: string) =>
			Buffer.concat([hello(name, token), Buffer.from([1])]);

		it("违规的连接被直接断开，不留下占用", async () => {
			const { t, port } = await boot();
			let last: RawH2 | undefined;
			for (let i = 0; i < 20; i++) {
				const raw = await connect(port);
				begin(raw, 1, violation(`a${i}`, `hold-${i}`));
				expect(await within(raw.closedPromise, 1000), `第 ${i} 条`).toBe(true);
				last = raw;
			}
			expect(watch.requests).toHaveLength(20);
			expect(watch.alive()).toBe(0);
			expect(t.rejected).toHaveLength(20);
			expect(t.online).toEqual([]);
			expect(t.hub.attach).not.toHaveBeenCalled();
			// 同一条连接上再开请求：连接已经没了。
			last?.request(3);
			await pause(100);
			expect(watch.requests).toHaveLength(20);
		});

		it("在线的 Agent 的连接上，无效的请求只结束它自己", async () => {
			const { t, port } = await boot();
			const raw = await connect(port);
			await welcome(t, raw, "a1");
			begin(raw, 3, violation("a2", "go-a2"));
			await eventually(() => expect(raw.resets.has(3)).toBe(true));
			expect(raw.closed).toBe(false);
			raw.send(1, heartbeat());
			await eventually(() => expect(t.received.map((m) => m.body.case)).toContain("heartbeat"));
			expect(raw.resets.has(1)).toBe(false);
		});
	});

	describe("处理请求时出错", () => {
		it("处理请求时出错，这条连接被断开", async () => {
			const { t, port } = await boot();
			const raw = await connect(port);
			raw.request(1, {
				path: "/no/such/route",
				headers: { [TEST_WRITE_FAILS]: "1" },
				endStream: true,
			});
			await eventually(() => expect(raw.closed).toBe(true), 1000);
			expect(t.rejected).toHaveLength(1);
			expect(lastSession()?.destroyed).toBe(true);
		});

		it("回复写不出去时，这条连接被断开", async () => {
			const { t, port } = await boot();
			const raw = await connect(port);
			begin(raw, 1, hello("a1", "reject-1"), { [TEST_WRITE_FAILS]: "1" });
			await eventually(() => expect(raw.closed).toBe(true), 1000);
			expect(t.rejected).toHaveLength(1);
			expect(lastSession()?.destroyed).toBe(true);
		});

		it("处理请求时出错，已在线的 Agent 的连接不受影响", async () => {
			const { t, port } = await boot();
			const raw = await connect(port);
			await welcome(t, raw, "a1");
			// 同步出错（路径不存在）。
			raw.request(3, {
				path: "/no/such/route",
				headers: { [TEST_WRITE_FAILS]: "1" },
				endStream: true,
			});
			await eventually(() => expect(raw.resets.has(3)).toBe(true));
			// 异步出错（写回复失败）。
			begin(raw, 5, hello("a2", "reject-2"), { [TEST_WRITE_FAILS]: "1" });
			await eventually(() => expect(raw.resets.has(5)).toBe(true));
			expect(t.rejected).toHaveLength(2);
			expect(raw.closed).toBe(false);
			expect(lastSession()?.destroyed).toBe(false);
			raw.send(1, heartbeat());
			await eventually(() => expect(t.received.map((m) => m.body.case)).toContain("heartbeat"));
			expect(raw.resets.has(1)).toBe(false);
		});
	});

	describe("连接中途断开", () => {
		it("连接在中途断开时不留下在线记录", async () => {
			const { t, port } = await boot();
			const hub = t.hub as unknown as { attach: (...args: unknown[]) => Promise<unknown> };
			const attach = hub.attach;
			hub.attach = async (...args) => {
				const made = await attach(...args);
				lastSession()?.destroy();
				return made;
			};
			const raw = await connect(port);
			begin(raw, 1, hello("a1", "go-1"));
			await eventually(() => expect(attach).toHaveBeenCalledTimes(1));
			await eventually(() => expect(t.hub.detach).toHaveBeenCalledTimes(1));
			await eventually(() => expect(raw.closed).toBe(true));
		});
	});
});
