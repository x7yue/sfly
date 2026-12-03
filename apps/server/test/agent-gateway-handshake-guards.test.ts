// Agent 网关握手之前的两处要紧的边界（#724 第 1 轮审查）：
// 1. 读请求体的小上限要等**认证通过**才放开，不是第一条消息收完就放开（`guardMessages`，含边界）；
// 2. 握手的时限和「认证、登记、上线」互斥：时限先到的连接不能再登记、上线，已经登记了一部分的要收回
//    （可控的认证和登记：假的认证器、假的 hub，计时器手动触发，不靠真实的等待）。
import { connect as connectHttp2 } from "node:http2";
import { create, toBinary } from "@bufbuild/protobuf";
import { Code, type ConnectError } from "@connectrpc/connect";
import { AgentMessageSchema } from "@sfly/proto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthenticator, AuthOutcome } from "../src/agents/agent-auth.js";
import type { AgentConnection, AgentHub } from "../src/agents/agent-hub.js";
import {
	type AgentGatewayServer,
	guardMessages,
	type HandshakeTimers,
	startAgentGateway,
} from "../src/gateway/agent-gateway.js";
import { eventually } from "./support/eventually.js";

/** gRPC 的一条消息：1 字节标志、4 字节长度、内容；declared 可以和内容的长度不一样。 */
function frame(payload: Buffer | number, declared?: number): Buffer {
	const body = typeof payload === "number" ? Buffer.alloc(payload) : payload;
	const bytes = Buffer.alloc(5 + body.length);
	bytes.writeUInt32BE(declared ?? body.length, 1);
	body.copy(bytes, 5);
	return bytes;
}

async function* chunks(...parts: Buffer[]): AsyncGenerator<Uint8Array> {
	for (const part of parts) yield part;
}

async function drain(source: AsyncIterable<Uint8Array>): Promise<number> {
	let count = 0;
	for await (const chunk of source) count += chunk.length;
	return count;
}

const rejection = async (run: Promise<unknown>) =>
	run.then(
		() => undefined,
		(error: unknown) => error as ConnectError,
	);

describe("guardMessages：认证通过之前每一条消息的上限，认证通过之后放开", () => {
	const MAX = 100;

	it("等于上限的放行，多一个字节的在交出这个数据块之前就被拒（resource_exhausted，文字和连接库一样）", async () => {
		expect(await drain(guardMessages(chunks(frame(MAX)), MAX, () => false))).toBe(5 + MAX);
		const error = await rejection(drain(guardMessages(chunks(frame(MAX + 1)), MAX, () => false)));
		expect(error?.code).toBe(Code.ResourceExhausted);
		expect(error?.rawMessage).toBe(
			`message size ${MAX + 1} is larger than configured readMaxBytes ${MAX}`,
		);
	});

	it("第一条收完之后紧跟着的第二条也受限：同一个数据块里 Hello 加上超限的下一条的前缀", async () => {
		const both = Buffer.concat([frame(10), frame(Buffer.alloc(0), 10_000_000)]);
		const delivered: Uint8Array[] = [];
		const error = await rejection(
			(async () => {
				for await (const chunk of guardMessages(chunks(both), MAX, () => false))
					delivered.push(chunk);
			})(),
		);
		expect(error?.code).toBe(Code.ResourceExhausted);
		// 这个数据块一个字节也没有交出去（连接库不会为下一条留缓冲区）。
		expect(delivered).toEqual([]);
	});

	it("5 字节的前缀跨在数据块的边界上、内容跨好几个数据块、一个块里好几条：都按声明的长度逐条数", async () => {
		const one = frame(60);
		const two = frame(MAX);
		const stream = Buffer.concat([one, two]);
		const parts = [
			stream.subarray(0, 3),
			stream.subarray(3, 5),
			stream.subarray(5, 70),
			stream.subarray(70),
		];
		expect(await drain(guardMessages(chunks(...parts), MAX, () => false))).toBe(stream.length);
		// 第二条的前缀被切成 2 个字节加 3 个字节，声明超限：照样认出来。
		const bad = Buffer.concat([frame(60), frame(Buffer.alloc(0), MAX + 1)]);
		const cut = [bad.subarray(0, 65 + 2), bad.subarray(65 + 2)];
		const error = await rejection(drain(guardMessages(chunks(...cut), MAX, () => false)));
		expect(error?.code).toBe(Code.ResourceExhausted);
	});

	it("长度为 0 的消息、紧挨着的几条：不卡住、不多数", async () => {
		const stream = Buffer.concat([frame(0), frame(0), frame(5)]);
		expect(await drain(guardMessages(chunks(stream), MAX, () => false))).toBe(stream.length);
	});

	it("认证通过之后放开：之后的消息声明多大都由连接库的上限管；通过之前已经收下的前缀不再追究", async () => {
		let authenticated = false;
		const huge = frame(Buffer.alloc(0), 50_000_000);
		const seen: number[] = [];
		const source = guardMessages(
			(async function* () {
				yield frame(10); // Hello
				authenticated = true; // 认证通过
				yield huge; // 之后的超大消息：放行（连接库再按 readMaxBytes 管）
			})(),
			MAX,
			() => authenticated,
		);
		for await (const chunk of source) seen.push(chunk.length);
		expect(seen).toEqual([15, 5]);
		// 没有通过认证（认证失败、没做完）就一直受限，不会因为第一条收完就放开。
		const error = await rejection(drain(guardMessages(chunks(frame(10), huge), MAX, () => false)));
		expect(error?.code).toBe(Code.ResourceExhausted);
	});
});

/** 假的 hub 和认证器：认证、登记都由测试手动放行，计时器由测试手动触发。 */
function controlled() {
	const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
	const handshakeTimers: HandshakeTimers = {
		set: (callback, ms) => {
			const entry = { callback, ms, cleared: false };
			timers.push(entry);
			return entry;
		},
		clear: (handle) => {
			(handle as { cleared: boolean }).cleared = true;
		},
	};
	let releaseAuth: (outcome: AuthOutcome) => void = () => {};
	let releaseAttach: () => void = () => {};
	const connection = {
		closed: false,
		close: vi.fn(),
		welcome: vi.fn(),
	} as unknown as AgentConnection;
	const attach = vi.fn(
		() =>
			new Promise<AgentConnection>((resolve) => {
				releaseAttach = () => resolve(connection);
			}),
	);
	const detach = vi.fn(async () => {});
	const authenticate = vi.fn(
		() =>
			new Promise<AuthOutcome>((resolve) => {
				releaseAuth = resolve;
			}),
	);
	const onOnline = vi.fn(async () => {});
	const hub = {
		now: () => new Date(),
		minAgentVersion: "0.0.0",
		attach,
		detach,
		recordBelowMinimum: vi.fn(),
		recordClock: vi.fn(),
	} as unknown as AgentHub;
	return {
		timers,
		handshakeTimers,
		hub,
		attach,
		detach,
		authenticate,
		onOnline,
		authenticator: { authenticate } as unknown as AgentAuthenticator,
		allowAuth: () =>
			releaseAuth({ ok: true, auth: { kind: "none" }, project: "default" } as AuthOutcome),
		allowAttach: () => releaseAttach(),
	};
}

const helloBytes = Buffer.from(
	toBinary(
		AgentMessageSchema,
		create(AgentMessageSchema, {
			body: {
				case: "hello",
				value: { name: "race-agent", token: "x", slots: 1, monotonicMs: 1n, agentVersion: "9.9.9" },
			},
		}),
	),
);

describe("握手的时限和认证、登记、上线互斥", () => {
	let gateway: AgentGatewayServer | undefined;
	let session: ReturnType<typeof connectHttp2> | undefined;
	afterEach(async () => {
		session?.destroy();
		await gateway?.close();
		gateway = undefined;
		session = undefined;
	});

	async function connectWithHello(
		c: ReturnType<typeof controlled>,
		trailing: Uint8Array = new Uint8Array(),
	) {
		gateway = await startAgentGateway({
			host: "127.0.0.1",
			port: 0,
			hub: c.hub,
			authenticator: c.authenticator,
			handler: { onOnline: c.onOnline, onMessage: async () => {} },
			handshakeTimers: c.handshakeTimers,
			handshakeTimeoutMs: 10_000,
			handshakeMaxBytes: 4096,
		});
		session = connectHttp2(new URL(gateway.url));
		session.on("error", () => {});
		const request = session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
		});
		request.on("error", () => {});
		request.write(Buffer.concat([frame(helloBytes), trailing]));
		const closed = new Promise<void>((resolve) => session?.on("close", () => resolve()));
		const status = new Promise<string | undefined>((resolve) => {
			const done = (received: Record<string, unknown>) => {
				if (received["grpc-status"] !== undefined) resolve(String(received["grpc-status"]));
			};
			request.on("response", done);
			request.on("trailers", done);
			request.on("close", () => resolve(undefined));
		});
		return { request, closed, status };
	}

	it("Hello 后面紧跟着超限的下一条消息的前缀（认证还没做完）：以 resource_exhausted 拒绝，认证都不用做", async () => {
		const c = controlled();
		const { status } = await connectWithHello(c, frame(0, 10_000_000));
		expect(await status).toBe(String(Code.ResourceExhausted));
		expect(c.authenticate).not.toHaveBeenCalled();
		expect(c.attach).not.toHaveBeenCalled();
	});

	it("时限定的就是配置的毫秒数；握手完成就清掉计时器（时限不会在完成之后再触发）", async () => {
		const c = controlled();
		await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		expect(c.timers.map((t) => t.ms)).toEqual([10_000]);
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		c.allowAttach();
		await eventually(() => expect(c.onOnline).toHaveBeenCalledTimes(1));
		expect(c.timers[0]?.cleared).toBe(true);
		expect(c.detach).not.toHaveBeenCalled();
	});

	it("时限先到、认证之后才完成：认证完成之后不登记、不上线（先发生的关闭不会丢）", async () => {
		const c = controlled();
		const { closed } = await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		// 时限到了：连接被关掉，认证还没完成。
		c.timers[0]?.callback();
		await closed;
		c.allowAuth();
		// 给后面的异步一点机会：看着它们没有发生（等的是事件循环走几轮，不是真实的时间）。
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(c.attach).not.toHaveBeenCalled();
		expect(c.onOnline).not.toHaveBeenCalled();
	});

	it("时限先到、登记之后才完成：登记的部分收回来（detach），不上线（不调 onOnline）", async () => {
		const c = controlled();
		const { closed } = await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		// 登记进行中，时限到了。
		c.timers[0]?.callback();
		await closed;
		c.allowAttach();
		await eventually(() => expect(c.detach).toHaveBeenCalledTimes(1));
		expect(c.onOnline).not.toHaveBeenCalled();
	});

	it("登记先完成、时限之后才到：这条连接已经是 Agent，时限不再管它（计时器已清，手动触发也不关）", async () => {
		const c = controlled();
		await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		c.allowAttach();
		await eventually(() => expect(c.onOnline).toHaveBeenCalledTimes(1));
		const before = c.timers[0];
		expect(before?.cleared).toBe(true);
		// 即使计时器还是被触发了（回调里再看一遍有没有还在握手）：不关。
		before?.callback();
		for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(session?.destroyed).toBe(false);
		expect(c.detach).not.toHaveBeenCalled();
	});
});
