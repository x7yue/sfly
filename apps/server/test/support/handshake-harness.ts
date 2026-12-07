import { type ClientHttp2Session, connect as connectHttp2 } from "node:http2";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema } from "@sfly/proto";
import { vi } from "vitest";
import type { AgentAuthenticator, AuthOutcome } from "../../src/agents/agent-auth.js";
import type { AgentConnection, AgentHub } from "../../src/agents/agent-hub.js";
import { AuthAborted } from "../../src/db/auth-transaction.js";
import { type AgentGatewayServer, startAgentGateway } from "../../src/gateway/agent-gateway.js";
import { AuthSlots } from "../../src/gateway/auth-slots.js";
import { ConnectionBudget } from "../../src/gateway/connection-budget.js";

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
	request: ReturnType<ClientHttp2Session["request"]>;
	status: Promise<{ code: string; message: string } | undefined>;
}

export function setup(options: {
	slots?: number;
	reservedSmall?: number;
	budget?: ConstructorParameters<typeof ConnectionBudget>[0];
	handshakeTimeoutMs?: number;
	handshakeMaxBytes?: number;
}) {
	const holds = new Map<string, () => void>();
	const calls: string[] = [];
	const online: string[] = [];
	const messages: number[] = [];
	const connection = {
		closed: false,
		info: { slots: 1 },
		close: vi.fn(),
		welcome: vi.fn(),
	} as unknown as AgentConnection;
	const hub = {
		now: () => new Date(),
		minAgentVersion: "0.0.0",
		attach: vi.fn(async () => connection),
		detach: vi.fn(async () => {}),
		recordBelowMinimum: vi.fn(),
		recordClock: vi.fn(),
	} as unknown as AgentHub;
	const authenticator = {
		authenticate: (
			token: string,
			_name: string,
			context?: { signal: AbortSignal },
		): Promise<AuthOutcome> => {
			calls.push(token);
			const ok = { ok: true, auth: { kind: "none" }, project: "default" } as AuthOutcome;
			if (!token.startsWith("hold")) return Promise.resolve(ok);
			return new Promise<AuthOutcome>((resolve, reject) => {
				holds.set(token, () => resolve(ok));
				context?.signal.addEventListener("abort", () => reject(new AuthAborted()));
			});
		},
	} as unknown as AgentAuthenticator;
	const sessions: ClientHttp2Session[] = [];
	let gateway: AgentGatewayServer | undefined;
	const client = {
		holds,
		calls,
		online,
		messages,
		hub,
		async start() {
			const slotOptions = {
				...(options.slots === undefined ? {} : { slots: options.slots }),
				...(options.reservedSmall === undefined ? {} : { reservedSmall: options.reservedSmall }),
				authWindowMs: WINDOW_MS,
			};
			gateway = await startAgentGateway({
				host: "::",
				port: 0,
				hub,
				authenticator,
				handler: {
					onOnline: async (conn) => {
						online.push("online");
						void conn;
					},
					onMessage: async (_conn, received) => {
						messages.push(
							received.body.case === "logs"
								? received.body.value.lines.length
								: received.body.case === "heartbeat"
									? received.body.value.runningTasks.length
									: 0,
						);
					},
				},
				authSlots: new AuthSlots(slotOptions),
				connectionBudget: new ConnectionBudget(options.budget),
				handshakeTimeoutMs: options.handshakeTimeoutMs ?? 5000,
				handshakeMaxBytes: options.handshakeMaxBytes ?? 1024 * 1024,
			});
			return gateway;
		},
		open(from: "127.0.0.1" | "::1", first: Buffer | undefined): Client {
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
			});
			request.on("error", () => {});
			request.resume();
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
			return { request, status };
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
