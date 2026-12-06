import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import {
	assignMessageBytes,
	REF_P,
	REF_Q,
	sinkDocument,
	taskRows,
} from "./support/assign-size-fixture.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT = MAX_SERVER_MESSAGE_BYTES;
const document = sinkDocument([REF_P, REF_P, REF_P, REF_P, REF_Q]);

describe("派发消息的大小上限（真实控制面和 Agent 的接收上限）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	const trigger = async (p: number, q: number) => {
		const id = await api.orchestrationWith(document);
		return api.triggerOk(id, { p: "a".repeat(p), q: "b".repeat(q) });
	};

	const sizeOf = async (p: number, q: number): Promise<number> => {
		await trigger(p, q);
		const task = await agent.nextAssign();
		await agent.succeed(task, {});
		return assignMessageBytes(task);
	};

	it("编码后恰好等于上限的消息派发成功，多一个字节的失败且不重试、不记输入", async () => {
		const base = 1_000_000;
		const measured = await sizeOf(base, 1);
		const extra = LIMIT - measured;
		const step = Math.floor(extra / 4);
		const pad = extra - 4 * step;
		const p = base + step;
		const exact = await trigger(p, 1 + pad);
		const task = await agent.nextAssign();
		expect(assignMessageBytes(task)).toBe(LIMIT);
		await agent.succeed(task, {});
		await eventually(async () => expect((await api.node(exact, "sink")).status).toBe("success"));

		const over = await trigger(p, 1 + pad + 1);
		await eventually(async () => expect((await api.node(over, "sink")).status).toBe("failed"));
		await agent.expectNoAssign();
		const node = await api.node(over, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.attempts).toHaveLength(1);
		const [attempt] = node.attempts;
		expect(attempt?.inputs).toBeNull();
		expect(attempt?.inputs_omitted_bytes).toBeNull();
		const rows = await taskRows(cp.database.url, over, "sink");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.inputs).toBeNull();
		expect(rows[0]?.status).toBe("failed");
	}, 60_000);
});
