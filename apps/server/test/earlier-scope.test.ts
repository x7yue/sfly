// 节点输入引用前面节点的输出。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** stub@1.0.0 的 echo 节点声明的输出键。 */
const OUTPUTS = ["v", "w", "missing"];

/** 入口节点 + 若干 stub/echo 包节点串成的单链。 */
function chain(nodes: Array<Record<string, unknown>>): Record<string, unknown> {
	const all: Array<Record<string, unknown>> = [
		{ id: "entry", kind: "entry", params: [] },
		...nodes.map((n) => ({ kind: "package", package: "stub", node: "echo", ...n })),
	];
	return {
		default_agent: "agent-a",
		nodes: all,
		edges: all.slice(1).map((n, i) => ({ from: all[i]?.id, to: n.id, kind: "chain" })),
		packages: { stub: "1.0.0" },
	};
}

describe("前面节点的输出", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: OUTPUTS });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	/** 依次完成前面的节点（按给定的输出），返回下一个派发的任务。 */
	const finish = async (outputs: Array<Record<string, unknown>>) => {
		for (const out of outputs) await agent.succeed(await agent.nextAssign(), out);
		return agent.nextAssign();
	};

	it("解析结果与预期一致", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b" },
				{ id: "c" },
				{
					id: "sink",
					inputs: {
						whole: "${{ nodes.a.outputs.v }}",
						text: "x ${{ nodes.c.outputs.w }} y ${{ nodes.a.outputs.w }}",
						list: ["${{ nodes.c.outputs.v }}", { k: "${{ nodes.a.outputs.w }}" }],
					},
				},
			]),
		);
		await api.triggerOk(id);
		const sink = await finish([{ v: 1, w: "A" }, { v: 2 }, { v: 3, w: "C" }]);
		expect(sink).toMatchObject({ nodeId: "sink" });
		expect(sink.inputs).toEqual({ whole: 1, text: "x C y A", list: [3, { k: "A" }] });
	});

	it("引用到的节点都能取到", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b" },
				{ id: "c", inputs: { x: "${{ nodes.a.outputs.v }}" } },
				{ id: "d", inputs: { x: "${{ nodes.b.outputs.v }}", y: "${{ nodes.c.outputs.v }}" } },
			]),
		);
		await api.triggerOk(id);
		await agent.succeed(await agent.nextAssign(), { v: "A" });
		await agent.succeed(await agent.nextAssign(), { v: "B" });
		const c = await agent.nextAssign();
		expect(c.inputs).toEqual({ x: "A" });
		await agent.succeed(c, { v: "C" });
		const d = await agent.nextAssign();
		expect(d.inputs).toEqual({ x: "B", y: "C" });
	});

	it("缺失的值和 null 分得清", async () => {
		const id = await api.orchestrationWith(
			chain([
				{ id: "a" },
				{ id: "b", inputs: { n: "${{ nodes.a.outputs.v }}" } },
				{ id: "c", inputs: { n: "${{ nodes.a.outputs.missing }}" } },
			]),
		);
		const runId = await api.triggerOk(id);
		const b = await finish([{ v: null }]);
		expect(b.inputs).toEqual({ n: null });
		await agent.succeed(b, {});
		await eventually(async () => expect((await api.node(runId, "c")).status).toBe("failed"));
		const c = await api.node(runId, "c");
		expect(c.error?.kind).toBe("config_error");
		expect(c.error?.message).toContain("output 'missing' of nodes.a is missing");
		await agent.expectNoAssign();
	});

	it("没有输出的节点按空处理", async () => {
		const normal = await api.orchestrationWith(
			chain([{ id: "a" }, { id: "b", inputs: { n: "${{ nodes.a.outputs.v }}" } }]),
			"normal",
		);
		const runId = await api.triggerOk(normal);
		await agent.succeed(await agent.nextAssign(), {});
		await eventually(async () => expect((await api.node(runId, "b")).status).toBe("failed"));
		const failed = await api.node(runId, "b");
		expect(failed.error?.message).toContain("output 'v' of nodes.a is missing");

		const always = await api.orchestrationWith(
			chain([{ id: "a" }, { id: "b", always: true, inputs: { n: "${{ nodes.a.outputs.v }}" } }]),
			"always",
		);
		await api.triggerOk(always);
		const b = await finish([{}]);
		expect(b).toMatchObject({ nodeId: "b" });
		expect(b.inputs).toEqual({ n: null });
	});

	it("引用缺失的值时这一步以配置错误失败", async () => {
		const document = {
			...orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						echo("a"),
						spawn("x", { k: "${{ nodes.a.outputs.missing }}" }),
					],
					[{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] }, echo("s1")],
				],
				[["x", "sub"]],
			),
			default_agent: "agent-a",
		};
		const runId = await api.triggerOk(await api.orchestrationWith(document, "spawn"));
		await agent.succeed(await agent.nextAssign(), { v: 1 });
		await eventually(async () => expect((await api.node(runId, "x")).status).toBe("failed"));
		const x = await api.node(runId, "x");
		expect(x.error?.kind).toBe("config_error");
		expect(x.error?.message).toContain("output 'missing' of nodes.a is missing");
		await agent.expectNoAssign();
		expect((await api.run(runId)).chains.map((c) => c.chain_id)).not.toContain("sub");
	});
});
