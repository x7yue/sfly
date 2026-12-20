// Agent 网关握手之前的边界。
import { connect as connectHttp2 } from "node:http2";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema } from "@sfly/proto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthenticator, AuthOutcome } from "../src/agents/agent-auth.js";
import type { AgentConnection, AgentHub } from "../src/agents/agent-hub.js";
import {
	type AgentGatewayServer,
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
			releaseAuth({
				ok: true,
				auth: { kind: "agent", credentialId: "test-credential" },
				project: "default",
			} as AuthOutcome),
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

describe("握手没有及时完成时不登记、不上线", () => {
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

	it("Hello 后面紧跟着别的内容（认证还没做完）：这条请求被拒绝，认证都不用做", async () => {
		const c = controlled();
		const { status } = await connectWithHello(c, frame(0, 10_000_000));
		expect(await status).toBeUndefined();
		expect(c.authenticate).not.toHaveBeenCalled();
		expect(c.attach).not.toHaveBeenCalled();
	});

	it("握手超时按配置生效；握手完成之后不会再因超时被关", async () => {
		const c = controlled();
		await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		expect(c.timers[0]?.ms).toBe(10_000);
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		c.allowAttach();
		await eventually(() => expect(c.onOnline).toHaveBeenCalledTimes(1));
		expect(c.timers[0]?.cleared).toBe(true);
		expect(c.detach).not.toHaveBeenCalled();
	});

	it("超时先发生、认证之后才完成：不登记、不上线（先发生的关闭不会丢）", async () => {
		const c = controlled();
		const { closed } = await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		c.timers[0]?.callback();
		await closed;
		c.allowAuth();
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(c.attach).not.toHaveBeenCalled();
		expect(c.onOnline).not.toHaveBeenCalled();
	});

	it("超时先发生、登记之后才完成：已登记的部分收回，不上线", async () => {
		const c = controlled();
		const { closed } = await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		c.timers[0]?.callback();
		await closed;
		c.allowAttach();
		await eventually(() => expect(c.detach).toHaveBeenCalledTimes(1));
		expect(c.onOnline).not.toHaveBeenCalled();
	});

	it("登记先完成、超时之后才发生：这条连接已经是 Agent，不会被关", async () => {
		const c = controlled();
		await connectWithHello(c);
		await eventually(() => expect(c.authenticate).toHaveBeenCalledTimes(1));
		c.allowAuth();
		await eventually(() => expect(c.attach).toHaveBeenCalledTimes(1));
		c.allowAttach();
		await eventually(() => expect(c.onOnline).toHaveBeenCalledTimes(1));
		const before = c.timers[0];
		expect(before?.cleared).toBe(true);
		before?.callback();
		for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(session?.destroyed).toBe(false);
		expect(c.detach).not.toHaveBeenCalled();
	});
});
