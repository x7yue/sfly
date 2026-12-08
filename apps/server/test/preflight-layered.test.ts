// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
// 触发前预检：文档很大且结构上有问题时，预检接口很快返回，槽位的警告和 secret 值的检查照常给出。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, type Node, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface Problem {
	code: string;
	message: string;
}

const LAYERS = 28;

function layered() {
	const chains: Node[][] = [
		[
			{ id: "entry", kind: "entry", params: [param("k", { secret: true })] },
			spawn("go-a", { k: "${{ params.k }}" }),
			spawn("go-b", { k: "${{ params.k }}" }),
			echo("end"),
		],
	];
	const dispatch: Array<[string, string]> = [
		["go-a", "s1"],
		["go-b", "s1"],
	];
	for (let i = 1; i <= LAYERS; i++) {
		const last = i === LAYERS;
		chains.push([
			{ id: `s${i}`, kind: "subflow_entry", name: `s${i}`, params: [param("k", { secret: true })] },
			...(last
				? []
				: [spawn(`a${i}`, { k: "${{ params.k }}" }), spawn(`b${i}`, { k: "${{ params.k }}" })]),
			echo(`p${i}`),
		]);
		if (!last) dispatch.push([`a${i}`, `s${i + 1}`], [`b${i}`, `s${i + 1}`]);
	}
	return orchestration(chains, dispatch);
}

describe("触发前预检：结构上有问题的大文档", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent | undefined;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	});
	afterEach(async () => {
		await agent?.disconnect();
		await cp.close();
	});

	it("很快返回；阻断项指出问题，槽位不够的警告照常给出", {
		timeout: 20_000,
	}, async () => {
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		const id = await api.orchestrationWith(layered());
		const preflight = await api.getJson<{ problems: Problem[]; warnings: Problem[] }>(
			`/orchestrations/${id}/preflight`,
		);
		// 这样的文档结构上有问题（阻断项），但预检照常很快返回。
		expect(new Set(preflight.problems.map((p) => p.code))).toEqual(
			new Set(["nesting_too_deep", "subflow_multiple_triggers"]),
		);
		const slots = preflight.warnings.filter((w) => w.code === "agent_slots_short");
		expect(slots).toHaveLength(1);
		expect(slots[0]?.message).toContain(`最多会在 Agent agent-a 上执行 ${LAYERS + 1} 个任务`);
	});
});
