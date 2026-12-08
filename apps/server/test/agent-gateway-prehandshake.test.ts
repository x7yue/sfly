// Agent 网关握手之前的加固（#724，在 #674 之上）：握手有时限；握手那一条消息的上限比正常的小；同时开着的连接数有上限（总数和同一个来源上
// 没握手的）；握手之前被拒绝的日志按来源限频。每一条一个用例：真的 h2c 客户端连上去，不经过连接库。
import { connect as connectHttp2 } from "node:http2";
import { Writable } from "node:stream";
import { create, toBinary } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { AgentMessageSchema } from "@sfly/proto";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const HANDSHAKE_TIMEOUT_MS = 400;
const HANDSHAKE_MAX = 4096;
const REFUSED_LOG_WINDOW_MS = 10_000;

/** gRPC 的一条消息：1 字节标志、4 字节长度、内容；declared 可以和内容的长度不一样。 */
function frame(payload: Buffer, declared = payload.length): Buffer {
	const bytes = Buffer.alloc(5 + payload.length);
	bytes.writeUInt32BE(declared, 1);
	payload.copy(bytes, 5);
	return bytes;
}

const hello = (name: string, token = "") =>
	Buffer.from(
		toBinary(
			AgentMessageSchema,
			create(AgentMessageSchema, { body: { case: "hello", value: { name, token, slots: 1 } } }),
		),
	);

/** 连上去的 h2c 连接：`closed` 在连接关闭（或出错）时兑现。 */
function rawConnection(url: string) {
	const session = connectHttp2(new URL(url));
	const closed = new Promise<void>((resolve) => {
		session.on("close", () => resolve());
		session.on("error", () => resolve());
	});
	const stream = () =>
		session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
		});
	return { session, closed, stream };
}

/** 手动触发的握手计时器：`fire(i)` 触发第 i 个登记的计时器（不管有没有被清掉，回调里自己再看握手有没有完成）。 */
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
		fire: (index: number) => pending[index]?.callback(),
	};
}

const within = (promise: Promise<unknown>, ms: number) =>
	Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
	]);

describe("Agent 网关：握手之前的加固", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let errors: MockInstance<typeof console.error>;
	const agents: FakeAgent[] = [];
	const opened: ReturnType<typeof rawConnection>[] = [];
	const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
	const log = () => errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const lines = (needle: string) =>
		log()
			.split("\n")
			.filter((l) => l.includes(needle));

	const start = async (options: Parameters<typeof startTestControlPlane>[0] = {}) => {
		cp = await startTestControlPlane({ clock, logger: { stream: quiet }, ...options });
	};
	const open = () => {
		const connection = rawConnection(cp.grpcUrl);
		opened.push(connection);
		return connection;
	};

	beforeEach(() => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
		clock = new ManualClock();
	});
	afterEach(async () => {
		for (const connection of opened.splice(0)) connection.session.destroy();
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		await cp.close();
		errors.mockRestore();
	});

	describe("握手的时限", () => {
		it("连上之后什么都不发：到时限被关掉，日志写来源地址和原因，没有别的内容", async () => {
			// 时限由测试手动触发：没触发之前连接一直开着（不靠真实时间的下界），触发之后被关（真实时间只作等待的上限）。
			const manual = manualTimers();
			await start({ agentHandshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS, agentHandshakeTimers: manual });
			const connection = open();
			await eventually(() => expect(manual.pending).toHaveLength(1));
			expect(manual.pending[0]?.ms).toBe(HANDSHAKE_TIMEOUT_MS);
			expect(connection.session.destroyed).toBe(false);
			manual.fire(0);
			expect(await within(connection.closed, 5_000)).toBe(true);
			await eventually(() =>
				expect(lines("没有在时限内完成握手")).toEqual([
					expect.stringMatching(
						/^sfly: 来源地址 \S+ 的连接（握手之前）没有在时限内完成握手，关闭这条连接$/,
					),
				]),
			);
		});

		it("开了流、只发半条消息（声明的长度没发完）：同样被关掉", async () => {
			await start({ agentHandshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS });
			const connection = open();
			const request = connection.stream();
			request.on("error", () => {});
			const body = hello("agent-half");
			request.write(frame(body).subarray(0, 5 + Math.floor(body.length / 2)));
			expect(await within(connection.closed, 5_000)).toBe(true);
		});

		it("开了流、发了 Hello 之外的东西或不发：同样被关掉", async () => {
			await start({ agentHandshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS });
			const connection = open();
			const request = connection.stream();
			request.on("error", () => {});
			request.write(Buffer.alloc(0));
			expect(await within(connection.closed, 5_000)).toBe(true);
		});

		it("完成握手的 Agent 不受时限管：过了时限还连着，心跳照常", async () => {
			const manual = manualTimers();
			await start({ agentHandshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS, agentHandshakeTimers: manual });
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-ok", slots: 1 });
			agents.push(agent);
			// 握手完成时计时器已经清掉；就算它到点了，也不关这条连接。
			expect(manual.pending[0]?.cleared).toBe(true);
			manual.fire(0);
			await agent.heartbeat();
			expect(agent.ended).toBe(false);
			expect(lines("没有在时限内完成握手")).toHaveLength(0);
		});
	});

	describe("握手那一条消息的上限", () => {
		it("Hello 超过握手的上限（比正常的上限小得多）：这条流以 resource_exhausted 结束，日志里的上限是握手的上限，没有内容", async () => {
			await start({ agentHandshakeMaxBytes: HANDSHAKE_MAX });
			const secret = "SECRET-PAYLOAD-";
			await expect(
				FakeAgent.connectRaw(cp.grpcUrl, (raw) =>
					raw.send({ case: "hello", value: { name: "agent-big", token: secret.repeat(2000) } }),
				),
			).rejects.toMatchObject({ code: Code.ResourceExhausted });
			await eventually(() =>
				expect(lines("超过上限")).toEqual([
					expect.stringMatching(
						/^sfly: 来源地址 \S+ 的连接（握手之前）发来的消息超过上限（声明 \d+ 字节，上限 4096 字节），关闭这条连接$/,
					),
				]),
			);
			expect(log()).not.toContain(secret);
		});

		it("声明的长度超过握手上限、只发出前几个字节：不等整条收齐，马上被拒（正常的上限是 80 MiB）", async () => {
			await start({ agentHandshakeMaxBytes: HANDSHAKE_MAX });
			const connection = open();
			const request = connection.stream();
			const status = new Promise<string | undefined>((resolve) => {
				const done = (headers: Record<string, unknown>) => {
					if (headers["grpc-status"] !== undefined) resolve(String(headers["grpc-status"]));
				};
				request.on("response", done);
				request.on("trailers", done);
				request.on("error", () => resolve(undefined));
				request.on("close", () => resolve(undefined));
			});
			request.write(frame(Buffer.alloc(10), 10 * 1024 * 1024));
			expect(
				await Promise.race([status, new Promise((r) => setTimeout(() => r("超时"), 3_000))]),
			).toBe(String(Code.ResourceExhausted));
			await eventually(() => expect(log()).toContain("声明 10485760 字节，上限 4096 字节"));
		});

		it("上限以内的 Hello 照常；握手之后的消息用正常的上限，比握手的上限大得多的消息照收", async () => {
			await start({ agentHandshakeMaxBytes: HANDSHAKE_MAX });
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-fine", slots: 1 });
			agents.push(agent);
			agent.send({
				case: "notification",
				value: {
					taskId: "t",
					attempt: 1,
					eventJson: JSON.stringify({ type: "x", text: "n".repeat(HANDSHAKE_MAX * 20) }),
				},
			});
			await agent.heartbeat();
			expect(agent.ended).toBe(false);
			expect(lines("超过上限")).toHaveLength(0);
		});
	});

	describe("连接数上限", () => {
		it("同时开着的连接数到了上限：新的连接被丢掉，已有的不受影响；日志不随条数增长，每个时间段一行带条数", async () => {
			const manual = manualTimers();
			await start({
				agentMaxConnections: 3,
				agentHandshakeTimeoutMs: 60_000,
				agentHandshakeTimers: manual,
			});
			const first = [open(), open(), open()];
			await Promise.all(
				first.map(
					(c) => new Promise<void>((resolve) => c.session.once("connect", () => resolve())),
				),
			);
			const extra = [open(), open(), open(), open(), open()];
			for (const c of extra) expect(await within(c.closed, 5_000)).toBe(true);
			expect(first.every((c) => !c.session.destroyed && !c.session.closed)).toBe(true);
			// 这个时间段到点才写：只有一行，行里的条数等于实际被丢掉的条数。
			const summaryTimers = () => manual.pending.filter((t) => t.ms === REFUSED_LOG_WINDOW_MS);
			await eventually(() => expect(summaryTimers()).toHaveLength(1));
			expect(lines("连接数已到上限")).toHaveLength(0);
			summaryTimers()[0]?.callback();
			expect(lines("连接数已到上限")).toEqual([
				"sfly: 最近 10 秒内被拒绝的新连接：Agent 网关的连接数已到上限 5 条",
			]);
			// 已有的连接不受影响；下一个时间段有新的被丢掉时再写一行。
			const another = open();
			expect(await within(another.closed, 5_000)).toBe(true);
			await eventually(() => expect(summaryTimers()).toHaveLength(2));
			summaryTimers()[1]?.callback();
			expect(lines("连接数已到上限")).toHaveLength(2);
			expect(lines("连接数已到上限")[1]).toBe(
				"sfly: 最近 10 秒内被拒绝的新连接：Agent 网关的连接数已到上限 1 条",
			);
			expect(first.every((c) => !c.session.destroyed && !c.session.closed)).toBe(true);
		});

		it("同一个来源上没握手的连接太多：多出的被丢掉；完成握手的不算在里面，到了时限的也释放", async () => {
			await start({
				agentMaxPrehandshakePerSource: 2,
				agentHandshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS * 4,
			});
			// 完成了握手的不占没握手的名额：连三台都行（上限是 2）。
			for (const name of ["agent-a", "agent-b", "agent-c"]) {
				agents.push(await FakeAgent.connect(cp.grpcUrl, { name, slots: 1 }));
			}
			const pendingOne = open();
			const pendingTwo = open();
			await Promise.all(
				[pendingOne, pendingTwo].map(
					(c) => new Promise<void>((resolve) => c.session.once("connect", () => resolve())),
				),
			);
			const third = open();
			expect(await within(third.closed, 3_000)).toBe(true);
			await eventually(() => expect(lines("没完成握手的连接太多")).toHaveLength(1));
			// 前两条到了时限被关掉、名额释放：新的连接又能连上、并完成握手。
			expect(await within(pendingOne.closed, 5_000)).toBe(true);
			expect(await within(pendingTwo.closed, 5_000)).toBe(true);
			agents.push(await FakeAgent.connect(cp.grpcUrl, { name: "agent-d", slots: 1 }));
		});
	});

	describe("日志限频", () => {
		it("握手时限到了的日志：同一个来源一个窗口里一行，下一个窗口带上省掉的次数", async () => {
			await start({ agentHandshakeTimeoutMs: 100 });
			for (let i = 0; i < 4; i++) {
				const connection = open();
				expect(await within(connection.closed, 5_000)).toBe(true);
			}
			await eventually(() => expect(lines("没有在时限内完成握手")).toHaveLength(1));
			clock.advance(REFUSED_LOG_WINDOW_MS);
			const connection = open();
			expect(await within(connection.closed, 5_000)).toBe(true);
			await eventually(() => expect(lines("没有在时限内完成握手")).toHaveLength(2));
			expect(lines("没有在时限内完成握手")[1]).toMatch(/（这个来源地址之前还有 3 次没有写）$/);
		});
	});
});
