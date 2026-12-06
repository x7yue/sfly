import { INPUT_TEMPLATE_MAX_CHARS } from "@sfly/orchestration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskRows } from "./support/assign-size-fixture.js";
import { orchestration } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { storeNodeValue } from "./support/stored-node-value.js";

/** 重启期间写进库里的输入文字长度（比上限大）。 */
const STORED = 2 * INPUT_TEMPLATE_MAX_CHARS;

const document = {
	...orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [] },
				{
					id: "sink",
					kind: "package",
					package: "typed",
					node: "echo",
					retries: 1,
					inputs: { pad: "small" },
				},
			],
		],
		[],
	),
	default_agent: "worker",
	packages: { typed: "1.0.0" },
};

describe("控制面重启后已派发的任务", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
		await publishPackage(rig.cp, "typed", "1.0.0", {
			echo: {
				outputs: ["v"],
				inputs: { properties: { pad: { type: "string" } }, additionalProperties: true },
			},
		});
		agent = await connectPreparing(rig, "worker", 4);
	});
	afterEach(async () => {
		await agent.disconnect();
		await rig.close();
	});

	it("重试时输入已经太大：这次尝试失败，只重试一次，不再派发，控制面照常", async () => {
		const id = await rig.api.orchestrationWith(document, "restart");
		const runId = await rig.api.triggerOk(id);
		await agent.ready();
		const first = await agent.nextAssign({ timeoutMs: 30_000 });
		expect(first.runId).toBe(runId);

		await agent.disconnect();
		await rig.cp.restart(async () => {
			await storeNodeValue(rig.cp.database.url, id, "sink", "inputs", "pad", "a".repeat(STORED));
		});
		agent = await connectPreparing(rig, "worker", 4);
		await agent.ready();

		await eventually(async () => {
			expect((await rig.api.node(runId, "sink")).status).toBe("failed");
		}, 60_000);
		const node = await rig.api.node(runId, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("输入太大");

		const rows = await taskRows(rig.cp.database.url, runId, "sink");
		expect(rows.map((r) => r.attempt)).toEqual([1, 2]);
		expect(rows[1]?.inputs).toBeNull();
		await agent.expectNoAssign(1_000);
		// 再等一会儿，尝试数不增加。
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(await taskRows(rig.cp.database.url, runId, "sink")).toHaveLength(2);
		// 控制面还能正常处理别的请求，也不再有这个运行的新任务。
		expect((await rig.cp.fetch("/runs")).status).toBeLessThan(500);
	}, 120_000);
});
