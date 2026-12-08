// 无效的握手被拒绝，同一条连接上已经认证的流照常工作。
import { connect as connectHttp2 } from "node:http2";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema, type ServerMessage, ServerMessageSchema } from "@sfly/proto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { agentClock, credentialFor } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const decodes = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/gateway/connection-budget.js", async (original) => {
	const actual = await original<typeof import("../src/gateway/connection-budget.js")>();
	return {
		...actual,
		GATEWAY_BINARY_OPTIONS: {
			get readUnknownFields() {
				decodes.count += 1;
				return false;
			},
		},
	};
});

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

	beforeEach(async () => {
		decodes.count = 0;
		clock = new ManualClock();
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) session.destroy();
		await cp.close();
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
		sibling.write(
			message({
				body: {
					case: "heartbeat",
					value: { runningTasks: [{ taskId, attempt: 1, started: false }] },
				},
			}),
		);
		await eventually(async () => expect(await lease(taskId)).toBeGreaterThan(0));
		const before = await lease(taskId);
		const decodedBefore = decodes.count;
		expect(decodedBefore).toBeGreaterThan(0);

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
		await closed;

		expect(violatorBytes).toBe(0);
		const refusedByStatus = status !== undefined && /^(?:[1-9]|1[0-6])$/.test(status);
		const refusedByReset = violator.rstCode !== undefined && violator.rstCode > 0;
		expect(refusedByStatus || refusedByReset).toBe(true);
		expect(decodes.count).toBe(decodedBefore);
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
