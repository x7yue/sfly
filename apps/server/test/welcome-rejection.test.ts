// Welcome 过大时的处理（#725）。
import { Writable } from "node:stream";
import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ServerMessageSchema, TaskAction } from "@sfly/proto";
import { type AgentView, agentsApi } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ConnectionClock } from "../src/agents/agent-clock.js";
import { AgentConnection } from "../src/agents/agent-hub.js";
import type { AgentInfo } from "../src/db/schema.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { seedTask } from "./support/seed-task.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });

async function listAgents(cp: TestControlPlane): Promise<AgentView[]> {
	const res = await cp.fetch("/projects/default/agents");
	return agentsApi.list.response.parse(await res.json()).agents;
}

describe("Welcome 过大时的处理", () => {
	let cp: TestControlPlane | undefined;
	let errors: MockInstance<typeof console.error>;
	const agents: FakeAgent[] = [];
	const log = () => errors.mock.calls.map((call) => call.map(String).join(" "));

	beforeEach(() => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		await cp?.close();
		cp = undefined;
		errors.mockRestore();
	});

	const start = async (welcomeMaxBytes?: number) => {
		cp = await startTestControlPlane({ welcomeMaxBytes, logger: { stream: quiet } });
		return cp;
	};

	const rejection = async (connecting: Promise<FakeAgent>): Promise<ConnectError> => {
		const outcome = await connecting.then(
			(agent) => {
				agents.push(agent);
				return undefined;
			},
			(error: unknown) => ConnectError.from(error),
		);
		if (outcome === undefined) throw new Error("握手没有被拒绝");
		return outcome;
	};

	it("放不下：客户端收到拒绝，说明里没有值", async () => {
		const plane = await start(16);
		const { task } = await seedTask(plane, { agent: "agent-r", status: "running" });

		const error = await rejection(
			FakeAgent.connect(plane.grpcUrl, {
				name: "agent-r",
				runningTasks: [{ taskId: task, attempt: 1 }],
			}),
		);

		expect(error.code).toBe(Code.FailedPrecondition);
		expect(error.rawMessage).toMatch(
			/^Welcome \d+ 字节，超过上限 16：dispositions \d+、peer_keys \d+、地址类字段 \d+$/,
		);
		expect(error.rawMessage).not.toContain(task);
		expect(error.rawMessage).not.toContain("http");
	});

	it("被拒绝的连接被清理、Agent 离线；连续重连，服务端日志只有一行", async () => {
		const plane = await start(16);
		for (let i = 0; i < 5; i++) {
			const error = await rejection(FakeAgent.connect(plane.grpcUrl, { name: "agent-r" }));
			expect(error.code).toBe(Code.FailedPrecondition);
		}

		await eventually(async () => expect((await listAgents(plane))[0]?.status).toBe("offline"));
		const lines = log().filter((line) => line.includes("拒绝了 Agent agent-r"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/握手：Welcome \d+ 字节，超过上限 16：dispositions/);
	});

	it("能放下时：所有「放弃」的处置都在，没有「继续」", async () => {
		const first = await start();
		const seeded = await seedTask(first, { agent: "agent-r", status: "running" });
		const held = [
			{ taskId: seeded.task, attempt: 1 },
			{ taskId: "unknown-1", attempt: 1 },
			{ taskId: "unknown-2", attempt: 1 },
		];
		const full = await FakeAgent.connect(first.grpcUrl, { name: "agent-r", runningTasks: held });
		const fullBytes = toBinary(
			ServerMessageSchema,
			create(ServerMessageSchema, { body: { case: "welcome", value: full.welcome } }),
		).byteLength;
		expect(full.welcome.dispositions.map((d) => d.action)).toEqual([
			TaskAction.CONTINUE,
			TaskAction.ABANDON,
			TaskAction.ABANDON,
		]);
		await full.disconnect();
		await first.close();
		cp = undefined;

		const second = await start(fullBytes - 1);
		const again = await seedTask(second, { agent: "agent-r", status: "running" });
		const agent = await FakeAgent.connect(second.grpcUrl, {
			name: "agent-r",
			runningTasks: [
				{ taskId: again.task, attempt: 1 },
				{ taskId: "unknown-1", attempt: 1 },
				{ taskId: "unknown-2", attempt: 1 },
			],
		});
		agents.push(agent);

		expect(agent.welcome.dispositions.map((d) => [d.taskId, d.action])).toEqual([
			["unknown-1", TaskAction.ABANDON],
			["unknown-2", TaskAction.ABANDON],
		]);
		expect(log().filter((line) => line.includes("拒绝了 Agent"))).toEqual([]);
	});
});

describe("AgentConnection 推送 Welcome", () => {
	const connection = () =>
		new AgentConnection(
			"agent-a",
			{} as AgentInfo,
			new AsyncQueue(),
			new ConnectionClock(
				{ now: () => new Date(0) },
				{ agentTimeMs: 0, monotonicMs: 0 },
				new Date(0),
			),
			{ kind: "agent", credentialId: "test-credential" },
		);
	const welcome = create(ServerMessageSchema, { body: { case: "welcome", value: {} } });
	const at = new Date("2026-12-01T00:00:00Z");

	it("推送成功才进入准备环境的阶段", () => {
		const conn = connection();
		expect(conn.welcome(welcome, at)).toBe("sent");
		expect(conn.preparingSince).toEqual(at);
	});

	it("连接已关闭：返回 closed，不进入准备环境的阶段，不抛错", () => {
		const conn = connection();
		conn.close();
		expect(conn.welcome(welcome, at)).toBe("closed");
		expect(conn.preparingSince).toBeUndefined();
	});

	it("过大的消息：不入队，返回 too_large", () => {
		const conn = connection();
		const huge = create(ServerMessageSchema, {
			body: { case: "welcome", value: { sdkWheelUrl: "a".repeat(4 * 1024 * 1024) } },
		});
		expect(conn.welcome(huge, at)).toBe("too_large");
		expect(conn.preparingSince).toBeUndefined();
		expect(conn.send(welcome)).toBe("sent");
	});
});
