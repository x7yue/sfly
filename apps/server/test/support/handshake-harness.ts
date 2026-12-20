import { type ClientHttp2Session, connect as connectHttp2 } from "node:http2";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ConnectError } from "@connectrpc/connect";
import {
	type AgentMessage,
	AgentMessageSchema,
	type ServerMessage,
	ServerMessageSchema,
} from "@sfly/proto";
import { vi } from "vitest";
import type { AgentAuthenticator, AuthOutcome } from "../../src/agents/agent-auth.js";
import type { AgentConnection, AgentHub } from "../../src/agents/agent-hub.js";
import { AuthAborted } from "../../src/db/auth-transaction.js";
import {
	type AgentGatewayOptions,
	type AgentGatewayServer,
	startAgentGateway,
} from "../../src/gateway/agent-gateway.js";
import { AuthSlots } from "../../src/gateway/auth-slots.js";
import { ConnectionBudget } from "../../src/gateway/connection-budget.js";
import type { AsyncQueue } from "../../src/util/async-queue.js";

const WINDOW_MS = 300;

export function frame(payload: Uint8Array, declared?: number): Buffer {
	const bytes = Buffer.alloc(5 + payload.length);
	bytes.writeUInt32BE(declared ?? payload.length, 1);
	Buffer.from(payload).copy(bytes, 5);
	return bytes;
}

export const message = (body: Parameters<typeof create<typeof AgentMessageSchema>>[1]) =>
	toBinary(AgentMessageSchema, create(AgentMessageSchema, body));

export function hello(name: string, token: string, os = ""): Buffer {
	return frame(
		message({
			body: {
				case: "hello",
				value: { name, token, os, slots: 1, monotonicMs: 1n, agentVersion: "9.9.9" },
			},
		}),
	);
}

export interface Client {
	session: ClientHttp2Session;
	request: ReturnType<ClientHttp2Session["request"]>;
	status: Promise<{ code: string; message: string } | undefined>;
	/** 客户端从这条流上解码出来的每一条消息。 */
	messages: ServerMessage[];
	/** 客户端是否真的收到了 Welcome。 */
	welcomed(): boolean;
}

export function setup(options: {
	slots?: number;
	reservedSmall?: number;
	budget?: ConstructorParameters<typeof ConnectionBudget>[0];
	handshakeTimeoutMs?: number;
	handshakeMaxBytes?: number;
	/** 单条消息的上限（不给就用网关的默认值）。 */
	readMaxBytes?: number;
	/** 处理收到的消息（不给就只记下）；抛错时按网关处理失败的方式结束。 */
	onMessage?: (message: AgentMessage) => void | Promise<void>;
	authWindowMs?: number;
	/** 直接交给网关的选项（盖过上面的）：测试里换连接数上限、计时器等。 */
	gateway?: Partial<AgentGatewayOptions>;
	authenticate?: (
		token: string,
		name: string,
		context?: { signal: AbortSignal; gate?: AuthSlots["gate"]; deadline?: number },
	) => Promise<AuthOutcome>;
}) {
	const holds = new Map<string, () => void>();
	const calls: string[] = [];
	const online: string[] = [];
	const messages: number[] = [];
	const received: AgentMessage[] = [];
	const rejected: string[] = [];
	/** 握手没完成的原因（`handshake-request.ts` 的 `HandshakeRefusal`）与来源地址。 */
	const refusals: Array<{ source: string; reason: string }> = [];
	/** 网关记下的处理错误（错误码和说明）。 */
	const errors: Array<{ code: number; message: string }> = [];
	/** 网关记下的「消息超过上限」报告。 */
	const tooLarge: Array<{ size: number; limit: number }> = [];
	const outboxes = new Map<AgentConnection, AsyncQueue<ServerMessage>>();
	let latest: AgentConnection | undefined;
	const hub = {
		now: () => new Date(),
		minAgentVersion: "0.0.0",
		attach: vi.fn(async (...args: unknown[]) => {
			const outbox = args[3] as AsyncQueue<ServerMessage>;
			const made = {
				get closed() {
					return outbox.ended;
				},
				info: { slots: 1 },
				close: vi.fn(() => outbox.end()),
				welcome: vi.fn(),
			} as unknown as AgentConnection;
			outboxes.set(made, outbox);
			latest = made;
			return made;
		}),
		detach: vi.fn(async () => {}),
		recordBelowMinimum: vi.fn(),
		recordClock: vi.fn(),
	} as unknown as AgentHub;
	const authenticator = {
		authenticate: (
			token: string,
			_name: string,
			context?: { signal: AbortSignal; gate?: AuthSlots["gate"]; deadline?: number },
		): Promise<AuthOutcome> => {
			calls.push(token);
			if (options.authenticate !== undefined) return options.authenticate(token, _name, context);
			const ok = {
				ok: true,
				auth: { kind: "agent", credentialId: "test-credential" },
				project: "default",
			} as AuthOutcome;
			// "reject-" 开头的令牌：认证不通过。
			if (token.startsWith("reject-")) {
				return Promise.resolve({
					ok: false,
					code: "unauthenticated",
					message: "invalid agent token",
				} as AuthOutcome);
			}
			if (!token.startsWith("hold")) return Promise.resolve(ok);
			return new Promise<AuthOutcome>((resolve, reject) => {
				holds.set(token, () => resolve(ok));
				context?.signal.addEventListener("abort", () => reject(new AuthAborted()));
			});
		},
	} as unknown as AgentAuthenticator;
	const sessions: ClientHttp2Session[] = [];
	const slots = new AuthSlots({
		...(options.slots === undefined ? {} : { slots: options.slots }),
		...(options.reservedSmall === undefined ? {} : { reservedSmall: options.reservedSmall }),
		authWindowMs: options.authWindowMs ?? WINDOW_MS,
	});
	const budget = new ConnectionBudget(options.budget);
	let gateway: AgentGatewayServer | undefined;
	const client = {
		get connection(): AgentConnection {
			return latest as AgentConnection;
		},
		slots,
		budget,
		holds,
		calls,
		online,
		messages,
		received,
		rejected,
		refusals,
		errors,
		tooLarge,
		hub,
		/**
		 * 网关的 gRPC 地址（`FakeAgent.connect` 连它）。网关监听在 `::`（IPv4 也收），`[::]` 不是能连的地址，
		 * 换成本机的回环地址（和 {@link Client.open} 用的一样）。
		 */
		get url(): string {
			const port = new URL(gateway?.url ?? "http://127.0.0.1:0").port;
			return `http://127.0.0.1:${port}`;
		},
		async start() {
			gateway = await startAgentGateway({
				host: "::",
				port: 0,
				hub,
				authenticator,
				handler: {
					onOnline: async (conn) => {
						online.push("online");
						outboxes
							.get(conn)
							?.push(create(ServerMessageSchema, { body: { case: "welcome", value: {} } }));
					},
					onMessage: async (_conn, message) => {
						received.push(message);
						await options.onMessage?.(message);
						messages.push(
							message.body.case === "logs"
								? message.body.value.lines.length
								: message.body.case === "heartbeat"
									? message.body.value.runningTasks.length
									: 0,
						);
					},
				},
				onRequestRejected: ({ code }) => rejected.push(code),
				// 握手没完成的原因（`handshake-request.ts` 的 `HandshakeRefusal`）：认证名额满、内存预算不够各记各的（#1358）。
				onPreHandshakeRefused: ({ source, reason }) => refusals.push({ source, reason }),
				onError: (error) => {
					const found = ConnectError.from(error);
					errors.push({ code: found.code, message: found.rawMessage });
				},
				onMessageTooLarge: ({ size, limit }) => tooLarge.push({ size, limit }),
				...(options.readMaxBytes === undefined ? {} : { readMaxBytes: options.readMaxBytes }),
				authSlots: slots,
				connectionBudget: budget,
				handshakeTimeoutMs: options.handshakeTimeoutMs ?? 5000,
				handshakeMaxBytes: options.handshakeMaxBytes ?? 1024 * 1024,
				...options.gateway,
			});
			return gateway;
		},
		open(
			from: "127.0.0.1" | "::1",
			first: Buffer | undefined,
			headers: Record<string, string> = {},
		): Client {
			const port = new URL(gateway?.url ?? "").port;
			const session = connectHttp2(
				from === "::1" ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`,
			);
			session.on("error", () => {});
			sessions.push(session);
			const request = session.request({
				":method": "POST",
				":authority": "localhost",
				":path": "/sfly.agent.v1.AgentGateway/Session",
				"content-type": "application/grpc",
				te: "trailers",
				...headers,
			});
			request.on("error", () => {});
			const messages: ServerMessage[] = [];
			let pending = Buffer.alloc(0);
			request.on("data", (chunk: Buffer) => {
				pending = Buffer.concat([pending, chunk]);
				while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
					const size = pending.readUInt32BE(1);
					messages.push(fromBinary(ServerMessageSchema, pending.subarray(5, 5 + size)));
					pending = pending.subarray(5 + size);
				}
			});
			if (first !== undefined) request.write(first);
			const status = new Promise<{ code: string; message: string } | undefined>((resolve) => {
				const done = (received: Record<string, unknown>) => {
					if (received["grpc-status"] !== undefined) {
						resolve({
							code: String(received["grpc-status"]),
							message: decodeURIComponent(String(received["grpc-message"] ?? "")),
						});
					}
				};
				request.on("response", done);
				request.on("trailers", done);
				request.on("close", () => resolve(undefined));
			});
			return {
				session,
				request,
				status,
				messages,
				welcomed: () => messages.some((m) => m.body.case === "welcome"),
			};
		},
		async close() {
			for (const session of sessions) session.destroy();
			await gateway?.close();
		},
	};
	return client;
}

export const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
