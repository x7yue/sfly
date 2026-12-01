// 触发前预检：场景在某台 Agent 上同时要执行的任务数的上界比它的槽位多时给警告（#475，docs/SEMANTICS.md §6）。
// 警告不阻断触发（上界可能达不到：子流程会自己先结束）；Agent 不在线时按它最后一次上报的槽位数判断；没有注册过的 Agent 不报这一条。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, type Node, orchestration, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface Problem {
	code: string;
	message: string;
	node_id?: string;
}

const SUBFLOWS = ["s1", "s2", "s3", "s4", "s5"];

/** 主链触发 5 个子流程（各有一个常驻的节点），再执行一个节点：都派到默认 Agent agent-a，上界 6。 */
function sixAtOnce(defaultAgent = "agent-a") {
	const entry: Node = { id: "entry", kind: "entry", params: [] };
	return {
		...orchestration(
			[
				[entry, ...SUBFLOWS.map((s) => spawn(`go-${s}`)), echo("soak")],
				...SUBFLOWS.map((s) => [
					{ id: s, kind: "subflow_entry", name: `监控${s.slice(1)}`, params: [] },
					echo(`watch-${s}`),
				]),
			],
			SUBFLOWS.map((s) => [`go-${s}`, s] as [string, string]),
		),
		default_agent: defaultAgent,
	};
}

const WARNING = (slots: number) => ({
	code: "agent_slots_short",
	message: `场景同时最多会在 Agent agent-a 上执行 6 个任务（主链和子流程 监控1（s1）、监控2（s2）、监控3（s3）、监控4（s4）、监控5（s5）各一个），它只有 ${slots} 个槽位：多出来的任务会排队，排队超时（默认 10 分钟）还没派发就会失败。在那台机器的 agent.env 里把 SFLY_SLOTS 设成至少 6 并重启 Agent，或者把一部分节点派到别的 Agent`,
});

describe("触发前预检：Agent 的槽位不够", () => {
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

	const warningsOf = async (id: string) =>
		(
			await api.getJson<{ problems: Problem[]; warnings: Problem[] }>(
				`/orchestrations/${id}/preflight`,
			)
		).warnings.filter((w) => w.code === "agent_slots_short");

	it("主链加 5 个子流程都派到同一台 4 槽位的 Agent：警告写明上界 6、槽位 4 和怎么改；不阻断触发", async () => {
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		const id = await api.orchestrationWith(sixAtOnce());

		const preflight = await api.getJson<{ problems: Problem[]; warnings: Problem[] }>(
			`/orchestrations/${id}/preflight`,
		);
		expect(preflight.problems).toEqual([]);
		expect(preflight.warnings).toContainEqual(WARNING(4));
		const res = await api.post(`/orchestrations/${id}/runs`, {});
		expect(res.status, await res.clone().text()).toBe(201);
	});

	it("调成 6 个槽位之后没有这条警告", async () => {
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 6 });
		const id = await api.orchestrationWith(sixAtOnce());
		expect(await warningsOf(id)).toEqual([]);
	});

	it("Agent 不在线时按它最后一次上报的槽位数判断", async () => {
		const gone = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		await gone.disconnect();
		const id = await api.orchestrationWith(sixAtOnce());
		expect(await warningsOf(id)).toEqual([WARNING(4)]);

		const roomy = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		await roomy.disconnect();
		expect(await warningsOf(id)).toEqual([]);
	});

	it("没有注册过的 Agent 不报这一条（它有别的阻断）", async () => {
		const id = await api.orchestrationWith(sixAtOnce("agent-new"));
		const preflight = await api.getJson<{ problems: Problem[]; warnings: Problem[] }>(
			`/orchestrations/${id}/preflight`,
		);
		expect(preflight.problems.map((p) => p.code)).toContain("agent_not_registered");
		expect(preflight.warnings.filter((w) => w.code === "agent_slots_short")).toEqual([]);
	});
});
