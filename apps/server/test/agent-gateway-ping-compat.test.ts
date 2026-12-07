// 真实的 HTTP/2 客户端和网关自己的保活同时在一条已认证的空闲流上跑：客户端每 5 秒发一个 PING，连续四轮，
// 每个都有应答、没有 GOAWAY、会话上没有错误；之后同一条流还能收到控制面推的消息。
import { connect as connectHttp2 } from "node:http2";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema, ServerMessageSchema } from "@sfly/proto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { AgentHub } from "../src/agents/agent-hub.js";
import { openDatabase } from "../src/db/database.js";
import { type AgentGatewayServer, startAgentGateway } from "../src/gateway/agent-gateway.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { Mutex } from "../src/util/mutex.js";
import { eventually } from "./support/eventually.js";
import { agentClock } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const START = "2025-03-07T00:00:00.000Z";
const NAME = "ping-compat";
const CLIENT_PING_INTERVAL_MS = 5000;
const CLIENT_PING_ROUNDS = 4;

/** gRPC 的一条消息：1 字节标志、4 字节长度、内容。 */
function frame(payload: Uint8Array): Buffer {
	const bytes = Buffer.alloc(5 + payload.length);
	bytes.writeUInt32BE(payload.length, 1);
	Buffer.from(payload).copy(bytes, 5);
	return bytes;
}

describe("真实的 HTTP/2 探测和网关保活并存", () => {
	const clock = new ManualClock(START);
	let testDb: TestDatabase;
	let database: ReturnType<typeof openDatabase>;
	let hub: AgentHub;
	let gateway: AgentGatewayServer;
	let token = "";

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({ db: database.db, clock, mutex: new Mutex(), version: "1.0.0" });
		gateway = await startAgentGateway({
			host: "127.0.0.1",
			port: 0,
			hub,
			authenticator: new AgentAuthenticator({ db: database.db, clock }),
			// 网关自己的探测在这四轮里也在跑。
			keepalive: { intervalMs: 2000, timeoutMs: 2000 },
		});
		token = (
			await new AgentCredentialService({ db: database.db, clock }).issue(DEFAULT_PROJECT, NAME)
		).token;
	});
	afterAll(async () => {
		await gateway.close();
		await database.close();
		await testDb.drop();
	});

	// 用例自己的超时：四轮每轮 5 秒，比全局的 20 秒长。
	it("客户端的每个 PING 都有应答，没有 GOAWAY 和错误，流之后仍然可用", async () => {
		const session = connectHttp2(new URL(gateway.url));
		const events: string[] = [];
		session.on("goaway", () => events.push("goaway"));
		session.on("error", (error) => events.push(`error: ${error.message}`));
		session.on("close", () => events.push("close"));
		const stream = session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
		});
		const received: Buffer[] = [];
		stream.on("data", (chunk: Buffer) => received.push(chunk));
		const hello = create(AgentMessageSchema, {
			body: {
				case: "hello",
				value: {
					name: NAME,
					token,
					slots: 1,
					agentVersion: "1.0.0",
					...agentClock(Date.parse(START), 7_000),
				},
			},
		});
		stream.write(frame(toBinary(AgentMessageSchema, hello)));
		await eventually(() => expect(received.length).toBeGreaterThan(0));

		for (let round = 0; round < CLIENT_PING_ROUNDS; round++) {
			const answered = await new Promise<{ error: Error | null; duration: number }>(
				(resolve, reject) => {
					const timer = setTimeout(() => {
						const sent = session.ping((error, duration) => resolve({ error, duration }));
						if (!sent) reject(new Error("session cannot send ping"));
					}, CLIENT_PING_INTERVAL_MS);
					timer.unref();
				},
			);
			expect(answered.error).toBeNull();
			expect(events).toEqual([]);
		}

		// 同一条流：控制面推一条消息，客户端收到。
		const before = received.length;
		hub
			.connection({ project: DEFAULT_PROJECT, name: NAME })
			?.outbox.push(create(ServerMessageSchema, { body: { case: "welcome", value: {} } }));
		await eventually(() => expect(received.length).toBeGreaterThan(before));
		expect(events).toEqual([]);
		expect(session.closed).toBe(false);
		session.destroy();
	}, 40_000);
});
