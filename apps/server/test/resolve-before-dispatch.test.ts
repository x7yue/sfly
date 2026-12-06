import { INPUT_TEMPLATE_MAX_CHARS } from "@sfly/orchestration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { orchestration } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { storeNodeValue } from "./support/stored-node-value.js";

/** 刚好放得进一次保存请求的输入文字长度（比上限略小）。 */
const NEAR_LIMIT = INPUT_TEMPLATE_MAX_CHARS - 4096;
/** 再追加这么多就超过上限。 */
const EXTRA = 8192;
/** 存量版本里的输入文字长度（远大于上限）。 */
const STORED = 3 * INPUT_TEMPLATE_MAX_CHARS;

const documentOf = (inputs: Record<string, unknown>) => ({
	...orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [] },
				{ id: "sink", kind: "package", package: "typed", node: "echo", inputs },
			],
		],
		[],
	),
	default_agent: "worker",
	packages: { typed: "1.0.0" },
});

describe("节点输入在派发之前就处理完：输入太大的任务不进入后面的派发步骤", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
		await publishPackage(rig.cp, "typed", "1.0.0", {
			echo: {
				outputs: ["v"],
				inputs: {
					properties: { pad: { type: "string" }, more: { type: "string" } },
					additionalProperties: true,
				},
			},
		});
		agent = await connectPreparing(rig, "worker", 4);
	});
	afterEach(async () => {
		await agent.disconnect();
		await rig.close();
	});

	/** 触发一次运行，等节点失败，断言它没有进入派发之后的任何一步。 */
	const expectStopsBeforeDispatch = async (scenario: string) => {
		const resolvedBefore = rig.resolved.length;
		const tokens = rig.work.tokens;
		const encodes = rig.work.encodes;
		const roundsBefore = rig.rounds.length;
		const runId = await rig.api.triggerOk(scenario);
		await agent.ready();
		await eventually(async () => {
			expect((await rig.api.node(runId, "sink")).status).toBe("failed");
		}, 30_000);

		const node = await rig.api.node(runId, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).toContain("输入太大");
		expect(node.error?.message).not.toContain("aaaa");

		await agent.expectNoAssign();
		const [task] = await taskRows(rig.cp.database.url, runId, "sink");
		expect(task?.inputs).toBeNull();
		expect(
			await queryRows(
				rig.cp.database.url,
				"select 1 from tasks where id = $1 and lease_expires_at is not null",
				[task?.id],
			),
		).toHaveLength(0);
		expect(
			await queryRows(rig.cp.database.url, "select 1 from api_tokens where task_id = $1", [
				task?.id,
			]),
		).toHaveLength(0);

		// 后面各步的工作量都是 0：没有生成令牌、没有编码、没有数过输入、没有构造消息。
		expect(rig.work.tokens).toBe(tokens);
		expect(rig.work.encodes).toBe(encodes);
		for (const round of rig.rounds.slice(roundsBefore)) {
			expect(round.l1Units).toBe(0);
			expect(round.inputsScanWork).toBe(0);
			expect(round.stringifyChars).toBe(0);
			expect(round.buildBytes).toBe(0);
			expect(round.l2Bytes).toBe(0);
			expect(round.maskUnits).toBe(0);
		}
		// 失败的那次解析把自己的预算记满了，之后没有再解析这个任务的输入。
		const budgets = rig.resolved.slice(resolvedBefore);
		expect(budgets).toHaveLength(1);
		expect(budgets[0]?.used).toBe(budgets[0]?.limit);
	};

	it("输入文字略小于上限的节点照常派发", async () => {
		const id = await rig.api.orchestrationWith(documentOf({ pad: "a".repeat(NEAR_LIMIT) }), "near");
		const runId = await rig.api.triggerOk(id);
		await agent.ready();
		const task = await agent.nextAssign({ timeoutMs: 30_000 });
		expect(task.runId).toBe(runId);
		const budget = rig.resolved.at(-1);
		expect(budget?.used).toBeGreaterThan(0);
		expect(budget?.used).toBeLessThan(budget?.limit ?? 0);
		const round = rig.rounds.find((s) => s.items > 0);
		expect(round?.l1Units).toBeGreaterThan(0);
	}, 60_000);

	it("按操作改大之后的版本：节点失败，不进入派发的后续步骤", async () => {
		const id = await rig.api.orchestrationWith(
			documentOf({ pad: "a".repeat(NEAR_LIMIT) }),
			"edited",
		);
		const edited = await rig.api.post(`/orchestrations/${id}/edits`, {
			base_version: await rig.api.headVersion(id),
			operations: [{ op: "set", node: "sink", field: "inputs.more", value: "b".repeat(EXTRA) }],
		});
		expect(edited.status, await edited.clone().text()).toBe(201);
		await expectStopsBeforeDispatch(id);
	}, 60_000);

	it("复制出来的副本和恢复出来的版本同样处理", async () => {
		const id = await rig.api.orchestrationWith(documentOf({ pad: "a".repeat(NEAR_LIMIT) }), "src");
		const edited = await rig.api.post(`/orchestrations/${id}/edits`, {
			base_version: await rig.api.headVersion(id),
			operations: [{ op: "set", node: "sink", field: "inputs.more", value: "b".repeat(EXTRA) }],
		});
		expect(edited.status, await edited.clone().text()).toBe(201);
		const copied = await rig.api.post(`/orchestrations/${id}/copy`, { name: "copy" });
		expect(copied.status, await copied.clone().text()).toBe(201);
		const copyId = ((await copied.json()) as { id: string }).id;
		await expectStopsBeforeDispatch(copyId);

		const small = await rig.api.post(`/orchestrations/${id}/edits`, {
			base_version: await rig.api.headVersion(id),
			operations: [{ op: "set", node: "sink", field: "inputs.more", value: "c" }],
		});
		expect(small.status, await small.clone().text()).toBe(201);
		const restored = await rig.api.post(`/orchestrations/${id}/versions/2/restore`, {});
		expect(restored.status, await restored.clone().text()).toBe(201);
		await expectStopsBeforeDispatch(id);
	}, 120_000);

	it("库里已有的版本：同样不进入派发的后续步骤，同批的其他任务照常派发", async () => {
		const stored = await rig.api.orchestrationWith(documentOf({ pad: "a" }), "stored");
		await storeNodeValue(rig.cp.database.url, stored, "sink", "inputs", "pad", "a".repeat(STORED));
		const normal = await rig.api.orchestrationWith(documentOf({ pad: "ok" }), "normal");
		const normalRun = await rig.api.triggerOk(normal);
		await agent.ready();
		const task = await agent.nextAssign({ timeoutMs: 30_000 });
		expect(task.runId).toBe(normalRun);
		await expectStopsBeforeDispatch(stored);
	}, 60_000);

	it("检查接口对输入很大的版本照常返回", async () => {
		const id = await rig.api.orchestrationWith(
			documentOf({ pad: "a".repeat(NEAR_LIMIT) }),
			"check",
		);
		const checked = await rig.api.post(`/orchestrations/${id}/edits/check`, {
			operations: [{ op: "set", node: "sink", field: "inputs.more", value: "b".repeat(EXTRA) }],
		});
		expect(checked.status, await checked.clone().text()).toBe(200);
	}, 60_000);
});
