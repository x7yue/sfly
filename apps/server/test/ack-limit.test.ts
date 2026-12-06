// 任务结果的 Ack（#725）。
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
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
		const taskId = "a".repeat(256);
		send(taskId);
		await agent.sync();
		expect(acked(taskId)).toBe(true);
		expect(log().filter((line) => line.includes("没有回 Ack"))).toEqual([]);
	});

	it("过长的编号不回 Ack，多字节字符的编号按字节算", async () => {
		const ascii = "b".repeat(257);
		const wide = "é".repeat(129);
		send(ascii);
		send(wide);
		await agent.sync();
		expect(acked(ascii)).toBe(false);
		expect(acked(wide)).toBe(false);
	});

	it("日志不写编号，同一台 Agent 连续几次只有一行", async () => {
		const taskId = "c".repeat(300);
		for (let attempt = 1; attempt <= 5; attempt++) send(taskId, attempt);
		await agent.sync();

		const lines = log().filter((line) => line.includes("没有回 Ack"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("agent-a");
		expect(lines[0]).toContain("300");
		expect(lines[0]).not.toContain(taskId);
	});
});
