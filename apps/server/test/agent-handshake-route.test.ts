// 无效的握手被拒绝，同一条连接上已经认证的流照常工作。
import { connect as connectHttp2, constants as http2Constants } from "node:http2";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema, type ServerMessage, ServerMessageSchema } from "@sfly/proto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { agentClock, credentialFor } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { type ParseObserver, startParseObserver } from "./support/parse-observer.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

function frame(payload: Buffer): Buffer {
	const bytes = Buffer.alloc(5 + payload.length);
	bytes.writeUInt32BE(payload.length, 1);
	payload.copy(bytes, 5);
	return bytes;
}

const message = (body: Parameters<typeof create<typeof AgentMessageSchema>>[1]) =>
	frame(Buffer.from(toBinary(AgentMessageSchema, create(AgentMessageSchema, body))));

const helloMessage = (name: string, token: string, at: Date) =>
	message({
		body: {
			case: "hello",
			value: {
				name,
				token,
				slots: 4,
				agentVersion: packageJson.version,
				...agentClock(at, 1_000_000_000_000),
			},
		},
	});

describe("无效的握手被拒绝，同一条连接上的其它流照常工作", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let clock: ManualClock;
	const sessions: ReturnType<typeof connectHttp2>[] = [];
	const streams: ReturnType<ReturnType<typeof connectHttp2>["request"]>[] = [];
	let parses: ParseObserver;
	/** 入站消息被解析的次数：连接库解析的，加上收齐之后解码的。 */
	const inbound = () => parses.count("library") + parses.count("inline");

	beforeEach(async () => {
		parses = startParseObserver();
		clock = new ManualClock();
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
	});
	afterEach(async () => {
		// 测试失败时也能结束清理。
		for (const stream of streams.splice(0)) {
			if (!stream.closed) stream.close(http2Constants.NGHTTP2_CANCEL);
		}
		for (const session of sessions.splice(0)) session.destroy();
		try {
			await cp.close();
		} finally {
			parses.stop();
		}
	});

	const lease = async (taskId: string): Promise<number> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{ at: Date | null }>(
				"select lease_expires_at as at from tasks where id = $1",
				[taskId],
			);
			return rows[0]?.at?.getTime() ?? 0;
		} finally {
			await client.end();
		}
	};

	it("无效的流没有 Welcome、没有登记，已认证的流照常续约", async () => {
		const session = connectHttp2(new URL(cp.grpcUrl));
		sessions.push(session);
		session.on("error", () => {});
		const open = () => {
			const stream = session.request({
				":method": "POST",
				":path": "/sfly.agent.v1.AgentGateway/Session",
				"content-type": "application/grpc",
				te: "trailers",
			});
			stream.on("error", () => {});
			streams.push(stream);
			return stream;
		};

		const received: ServerMessage[] = [];
		let pending = Buffer.alloc(0);
		const sibling = open();
		sibling.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
				const size = pending.readUInt32BE(1);
				received.push(fromBinary(ServerMessageSchema, pending.subarray(5, 5 + size)));
				pending = pending.subarray(5 + size);
			}
		});
		const token = await credentialFor(cp.grpcUrl, "agent-a");
		expect(token).toBeDefined();
		sibling.write(helloMessage("agent-a", token ?? "", clock.now()));
		await eventually(() => expect(received.map((m) => m.body.case)).toContain("welcome"));
		sibling.write(message({ body: { case: "heartbeat", value: {} } }));
		await api.triggerOk(await api.orchestrationWith(SCENARIO));
		await eventually(() => expect(received.map((m) => m.body.case)).toContain("assign"));
		const assign = received.find((m) => m.body.case === "assign");
		const taskId = (assign?.body.value as { taskId: string }).taskId;
		await eventually(async () => expect(await lease(taskId)).toBeGreaterThan(0));

		// 对照：一条合法的入站消息被处理后，计数会增加。
		const leaseBeforeControl = await lease(taskId);
		const inboundBeforeControl = inbound();
		clock.advance(10_000);
		sibling.write(
			message({
				body: {
					case: "heartbeat",
					value: { runningTasks: [{ taskId, attempt: 1, started: false }] },
				},
			}),
		);
		await eventually(async () => expect(await lease(taskId)).toBeGreaterThan(leaseBeforeControl));
		expect(inbound()).toBeGreaterThan(inboundBeforeControl);
		expect(parses.count("outbound")).toBeGreaterThan(0);
		expect(parses.count("other")).toBe(0);
		const before = await lease(taskId);
		const decodedBefore = inbound();

		const violator = open();
		let violatorBytes = 0;
		let status: string | undefined;
		violator.on("data", (chunk: Buffer) => {
			violatorBytes += chunk.length;
		});
		const noteStatus = (headers: Record<string, unknown>) => {
			if (headers["grpc-status"] !== undefined) status = String(headers["grpc-status"]);
		};
		violator.on("response", noteStatus);
		violator.on("trailers", noteStatus);
		const closed = new Promise<void>((resolve) => violator.on("close", () => resolve()));
		violator.write(
			Buffer.concat([helloMessage("agent-b", token ?? "", clock.now()), Buffer.from([7, 7])]),
		);
		// 流没有按时关闭时不再等，直接判失败。
		const closedInTime = await Promise.race([
			closed.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
		]);

		expect(inbound()).toBe(decodedBefore);
		expect(closedInTime).toBe(true);
		expect(violatorBytes).toBe(0);
		const refusedByStatus = status !== undefined && /^(?:[1-9]|1[0-6])$/.test(status);
		const refusedByReset = violator.rstCode !== undefined && violator.rstCode > 0;
		expect(refusedByStatus || refusedByReset).toBe(true);
		expect(inbound()).toBe(decodedBefore);
		expect(parses.count("other")).toBe(0);
		const list = (await (await cp.fetch("/projects/default/agents")).json()) as {
			agents: Array<{ name: string; online?: boolean }>;
		};
		expect(list.agents.map((a) => a.name)).not.toContain("agent-b");

		clock.advance(10_000);
		sibling.write(
			message({
				body: {
					case: "heartbeat",
					value: { runningTasks: [{ taskId, attempt: 1, started: false }] },
				},
			}),
		);
		await eventually(async () => expect(await lease(taskId)).toBeGreaterThan(before));
	});
});
