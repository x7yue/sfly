// 任务结果的 Ack（#725）。
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { ServerMessage } from "@sfly/proto";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { AgentConnection } from "../src/agents/agent-hub.js";
import { sendAck } from "../src/engine/ack.js";
import { FakeAgent, TaskStatus } from "./support/fake-agent.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });

describe("过长的任务编号不回 Ack", () => {
	let cp: TestControlPlane;
	let agent: FakeAgent;
	let errors: MockInstance<typeof console.error>;
	const log = () => errors.mock.calls.map((call) => call.map(String).join(" "));
	const acked = (taskId: string) =>
		agent.received.some((m) => m.body.case === "ack" && m.body.value.taskId === taskId);
	const send = (taskId: string, attempt = 1) =>
		agent.send({ case: "result", value: { taskId, attempt, status: TaskStatus.SUCCESS } });

	beforeEach(async () => {
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
		cp = await startTestControlPlane({ logger: { stream: quiet } });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
		errors.mockRestore();
	});

	it("普通的编号照常回 Ack", async () => {
		const taskId = randomUUID();
		send(taskId);
		await agent.sync();
		expect(acked(taskId)).toBe(true);
		expect(log().filter((line) => line.includes("没有回 Ack"))).toEqual([]);
	});

	it("过长的编号不回 Ack，含多字节字符的编号也一样", () => {
		const sent: ServerMessage[] = [];
		const conn = {
			name: "agent-a",
			send: (m: ServerMessage) => sent.push(m),
		} as unknown as AgentConnection;
		const skipped: number[] = [];
		const run = (taskId: string) =>
			sendAck(conn, { taskId, attempt: 1 }, (event) => skipped.push(event.bytes));
		run("a".repeat(256));
		run("b".repeat(257));
		run("é".repeat(129));
		expect(sent.map((m) => (m.body.case === "ack" ? m.body.value.taskId : ""))).toEqual([
			"a".repeat(256),
		]);
		expect(skipped).toEqual([257, 258]);
	});

	it("过长的编号到不了日志，也不会被回给 Agent", async () => {
		const taskId = "c".repeat(300);
		for (let attempt = 1; attempt <= 5; attempt++) send(taskId, attempt);
		await agent.sync();

		expect(acked(taskId)).toBe(false);
		expect(log().filter((line) => line.includes(taskId))).toEqual([]);
	});
});
