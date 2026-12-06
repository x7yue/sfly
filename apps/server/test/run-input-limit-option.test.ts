// 运行节点输入总量：控制面选项给的上限对子流程的参数（引擎里的写入处）同样生效。
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const MIB = 1024 * 1024;

const spawnThree = () => {
	const sub = (id: string) => [
		{ id, kind: "subflow_entry", name: id, params: [param("x")] },
		echo(`s-${id}`, { v: "k" }),
	];
	return orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [param("p")] },
				spawn("g1", { x: "${{ params.p }}" }),
				spawn("g2", { x: "${{ params.p }}" }),
				spawn("g3", { x: "${{ params.p }}" }),
			],
			sub("sub1"),
			sub("sub2"),
			sub("sub3"),
		],
		[
			["g1", "sub1"],
			["g2", "sub2"],
			["g3", "sub3"],
		],
	);
};

describe("控制面选项给的上限", () => {
	let cp: TestControlPlane;
	let agent: FakeAgent;

	afterEach(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("对子流程的参数同样生效：累计放不下的子流程启动以配置错误失败，前面的不受影响", async () => {
		cp = await startTestControlPlane({ runInputLimitBytes: 4 * MIB });
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const doc = spawnThree();
		const run = await api.triggerOk(await api.orchestrationWith(doc), {
			p: "z".repeat(900_000),
		});
		await eventually(async () => expect((await api.node(run, "g3")).status).toBe("failed"));
		const failed = await api.node(run, "g3");
		expect(failed.error?.kind).toBe("config_error");
		expect(failed.error?.message).toContain("上限 4 MiB");
		expect((await api.node(run, "g1")).status).not.toBe("failed");
		expect((await api.node(run, "g2")).status).not.toBe("failed");
	});

	it("测试注入口给了上限时以注入口为准", async () => {
		cp = await startTestControlPlane({
			runInputLimitBytes: 4 * MIB,
			dispatchHooks: { limits: { runInputBytes: 16 * MIB } },
		});
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const run = await api.triggerOk(await api.orchestrationWith(spawnThree()), {
			p: "z".repeat(900_000),
		});
		for (let i = 0; i < 3; i++) expect((await agent.nextAssign()).runId).toBe(run);
		expect((await api.node(run, "g3")).status).not.toBe("failed");
	});
});
