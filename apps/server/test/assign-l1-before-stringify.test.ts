import { UTF8_CHUNK_UNITS } from "@sfly/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { maxWireBody } from "../src/engine/assign-size.js";
import { queryRows, REF_P, sinkDocument, taskRows } from "./support/assign-size-fixture.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

const MESSAGE_BYTES = 200_000;
const BODY = maxWireBody(MESSAGE_BYTES);

describe("派发前的大小检查先于输入序列化：放不进一条消息的输入不会被序列化成字符串", () => {
	let rig: Rig;
	let agent: FakeAgent;

	afterEach(async () => {
		vi.restoreAllMocks();
		await agent?.disconnect();
		await rig?.close();
	});

	/** 这一批里 `JSON.stringify` 生成过的最长字符串的长度。 */
	const longestStringified = (): { stop: () => number } => {
		const spy = vi.spyOn(JSON, "stringify");
		return {
			stop: () => {
				const lengths = spy.mock.results.map((r) =>
					r.type === "return" && typeof r.value === "string" ? r.value.length : 0,
				);
				spy.mockRestore();
				return Math.max(0, ...lengths);
			},
		};
	};

	const run = async (p: string) => {
		rig = await startRig({ limits: { messageBytes: MESSAGE_BYTES, diagnosticBytes: 400_000 } });
		agent = await connectPreparing(rig, "agent-a", 4);
		const id = await rig.api.orchestrationWith(
			{ ...sinkDocument([REF_P]), default_agent: "agent-a" },
			"huge",
		);
		let watch: ReturnType<typeof longestStringified> | undefined;
		let longest = -1;
		rig.onHead.current = () => {
			if (!watch) watch = longestStringified();
		};
		rig.onRound.current = () => {
			if (watch && longest < 0) longest = watch.stop();
		};
		const runId = await rig.api.triggerOk(id, { p, q: "q" });
		await agent.ready();
		await eventually(async () => expect(longest).toBeGreaterThanOrEqual(0), 30_000);
		return { runId, longest };
	};

	it("普通的巨大输入（解析出来的值远超一条消息）：任务以 config_error 失败，序列化没有生成那份字符串", async () => {
		const { runId, longest } = await run("a".repeat(900_000));
		await eventually(async () => expect((await rig.api.node(runId, "sink")).status).toBe("failed"));
		await agent.expectNoAssign();
		expect(longest).toBeLessThan(MESSAGE_BYTES);
		const node = await rig.api.node(runId, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain(`${MESSAGE_BYTES}`);
		expect(node.attempts).toHaveLength(1);
		const [row] = await taskRows(rig.cp.database.url, runId, "sink");
		expect(row?.inputs).toBeNull();
		expect(
			await queryRows(rig.cp.database.url, "select 1 from api_tokens where task_id = $1", [
				row?.id,
			]),
		).toHaveLength(0);

		const [stats] = rig.rounds;
		expect(stats?.items).toBe(1);
		expect(stats?.stringifyChars).toBe(0);
		expect(stats?.buildBytes).toBe(0);
		expect(stats?.l2Bytes).toBe(0);
		expect(stats?.l1Units).toBe(0);
		// 单个字符串的码元数已经超过额度：一个码元也没读，只访问了几个值。
		expect(stats?.inputsScanWork).toBeLessThan(100);
		expect(rig.work.tokens).toBe(0);
		expect(rig.work.encodes).toBe(0);
	}, 60_000);

	it("多字节的巨大输入：同样不序列化，读到的量有上界", async () => {
		const { runId } = await run("汉".repeat(190_000));
		await eventually(async () => expect((await rig.api.node(runId, "sink")).status).toBe("failed"));
		const [stats] = rig.rounds;
		expect(stats?.stringifyChars).toBe(0);
		expect(stats?.inputsScanWork).toBeGreaterThan(UTF8_CHUNK_UNITS);
		expect(stats?.inputsScanWork).toBeLessThanOrEqual(BODY / 3 + UTF8_CHUNK_UNITS + 1 + 100);
	}, 60_000);

	it("放得下的输入照常序列化、派发：工作量按实际的字符数和消息字节数记", async () => {
		const p = "a".repeat(50_000);
		const { runId, longest } = await run(p);
		const task = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(task.runId).toBe(runId);
		expect(longest).toBeGreaterThanOrEqual(p.length);
		const [stats] = rig.rounds;
		const inputsJsonChars = JSON.stringify({ v0: p }).length;
		expect(stats?.stringifyChars).toBe(inputsJsonChars);
		expect(stats?.inputsScanWork).toBeGreaterThanOrEqual(p.length);
		expect(stats?.inputsScanWork).toBeLessThan(inputsJsonChars);
		expect(stats?.buildBytes).toBeGreaterThan(inputsJsonChars);
		expect(stats?.buildBytes).toBe(stats?.l2Bytes);
		expect(stats?.l1Units).toBeGreaterThan(inputsJsonChars);
		expect(stats?.l1Units).toBeLessThanOrEqual(stats?.l2Bytes ?? 0);
	}, 60_000);
});
