import { INPUT_TEMPLATE_MAX_CHARS } from "@sfly/orchestration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryRows } from "./support/assign-size-fixture.js";
import { orchestration, param, spawn } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { storeNodeValue } from "./support/stored-node-value.js";

/** 存量版本里参数映射的文字长度（超过限制）。 */
const STORED = 2 * INPUT_TEMPLATE_MAX_CHARS;

const subflowDocument = (mapping: string) => ({
	...orchestration(
		[
			[{ id: "entry", kind: "entry", params: [] }, spawn("x", { k: mapping })],
			[
				{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] },
				{
					id: "s1",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { v: "${{ params.k }}" },
				},
			],
		],
		[["x", "sub"]],
	),
	default_agent: "worker",
});

describe("子流程的参数映射：超过限制的映射以配置错误失败", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
		agent = await connectPreparing(rig, "worker", 4);
	});
	afterEach(async () => {
		await agent.disconnect();
		await rig.close();
	});

	it("映射在限制以内：子流程照常创建，里面的节点照常运行", async () => {
		const id = await rig.api.orchestrationWith(subflowDocument("ok"), "small");
		const runId = await rig.api.triggerOk(id);
		await agent.ready();
		const task = await agent.nextAssign({ timeoutMs: 30_000 });
		expect(task.runId).toBe(runId);
	}, 60_000);

	it("映射超过限制的版本：触发照常成功，异步节点以配置错误失败，没有创建子流程", async () => {
		const id = await rig.api.orchestrationWith(subflowDocument("ok"), "stored");
		await storeNodeValue(rig.cp.database.url, id, "x", "params", "k", "a".repeat(STORED));
		const triggered = await rig.api.trigger(id);
		expect(triggered.status, await triggered.clone().text()).toBe(201);
		const runId = ((await triggered.json()) as { id: string }).id;
		await eventually(async () => {
			expect((await rig.api.node(runId, "x")).status).toBe("failed");
		}, 30_000);
		const node = await rig.api.node(runId, "x");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("输入太大");
		expect(node.error?.message).not.toContain("aaaa");
		await agent.expectNoAssign();
		expect(
			await queryRows(
				rig.cp.database.url,
				"select 1 from chain_instances where run_id = $1 and chain_id = 'sub'",
				[runId],
			),
		).toHaveLength(0);
		expect(rig.work.tokens).toBe(0);
	}, 60_000);

	it("预检接口对映射超过限制的版本照常返回", async () => {
		const id = await rig.api.orchestrationWith(subflowDocument("ok"), "preflight");
		await storeNodeValue(rig.cp.database.url, id, "x", "params", "k", "a".repeat(STORED));
		const started = Date.now();
		const res = await rig.api.get(`/orchestrations/${id}/preflight`);
		expect(res.status, await res.clone().text()).toBe(200);
		expect(Date.now() - started).toBeLessThan(20_000);
	}, 60_000);
});
