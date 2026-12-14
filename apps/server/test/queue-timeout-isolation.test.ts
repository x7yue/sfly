// 排队超时的报错里列出的占着槽位的任务只来自这个项目（#475 第 1 轮复审）：Agent 按项目 + 名字认（#502），别的项目里
// 同名的 Agent 是另一台，它的槽位、占着它的任务和这个项目无关。项目乙用同名的 agent-a 把它的槽位占满，项目甲的运行排队超时：
// 报错里没有项目乙的场景名、运行 ID、子流程名、节点名。
//
// 这条是防退化的：按现在的代码泄露不了（占着槽位的任务按 `tasksOf`，项目 + 名字查），所以改动之前也是绿的；
// 以后有人把 `tasksOf` 的项目条件去掉，它就红。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, spawn } from "./support/chains.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { nodePackageArchive, publishInit, publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;

/** 项目乙的场景：主链节点「乙的主链节点」，触发子流程「乙的子流程」，里面一个节点「乙的子流程节点」；都派到 agent-a。 */
const betaDocument = orchestration(
	[
		[
			{ id: "entry", kind: "entry", params: [] },
			spawn("go"),
			{ ...echo("beta_main"), display_name: "乙的主链节点" },
		],
		[
			{ id: "beta_sf", kind: "subflow_entry", name: "乙的子流程", params: [] },
			{ ...echo("beta_sub"), display_name: "乙的子流程节点" },
		],
	],
	[["go", "beta_sf"]],
);

describe("排队超时的报错只列这个项目里占着槽位的任务", () => {
	let clock: ManualClock;
	let cp: TestControlPlane;
	let api: ApiClient;
	let accounts: TestAccounts;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		// 虚拟定时器（#419）：`await clock.advance(…)` 返回时，这段时间里到期的扫描和它们触发的写入都做完了。
		clock = new ManualClock(undefined, { timers: "virtual" });
		cp = await startTestControlPlane({ clock });
		api = new ApiClient(cp);
		accounts = new TestAccounts(cp.database.url);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await accounts.close();
		await cp.close();
	});

	it("项目乙用同名的 agent-a 占满槽位，项目甲排队超时：报错里没有乙的场景名、运行 ID、子流程名、节点名", async () => {
		// 项目乙：管理员、节点包、它自己的 agent-a（2 个槽位），一个运行把槽位占满。
		await accounts.project("beta");
		const boss = await accounts.user("boss_beta");
		await accounts.member("beta", boss, "project_admin");
		const beta = bearer(await accounts.personalToken(boss));
		const init = publishInit(nodePackageArchive("stub", "1.0.0", { echo: ["v"] }));
		const published = await cp.fetch("/projects/beta/packages", {
			...init,
			headers: { ...(init.headers as Record<string, string>), ...beta },
		});
		expect(published.status, await published.clone().text()).toBe(201);
		const betaAgent = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			slots: 2,
			token: (await cp.current.agentCredentials.issue("beta" as never, "agent-a")).token,
		});
		agents.push(betaAgent);
		const created = await cp.fetch("/projects/beta/orchestrations", {
			method: "POST",
			headers: { "content-type": "application/json", ...beta },
			body: JSON.stringify({ name: "乙的压测场景" }),
		});
		expect(created.status, await created.clone().text()).toBe(201);
		const betaScenario = ((await created.json()) as { id: string }).id;
		const saved = await cp.fetch(`/orchestrations/${betaScenario}/versions`, {
			method: "POST",
			headers: { "content-type": "application/json", ...beta },
			body: JSON.stringify({
				base_version: (
					(await (await cp.fetch(`/orchestrations/${betaScenario}`, { headers: beta })).json()) as {
						head_version: number;
					}
				).head_version,
				document: betaDocument,
			}),
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		const triggered = await cp.fetch(`/orchestrations/${betaScenario}/runs`, {
			method: "POST",
			headers: { "content-type": "application/json", ...beta },
			body: JSON.stringify({ params: {} }),
		});
		expect(triggered.status, await triggered.clone().text()).toBe(201);
		const betaRun = ((await triggered.json()) as { id: string }).id;
		await betaAgent.nextAssign();
		await betaAgent.nextAssign();

		// 项目甲（默认项目）：自己的 agent-a（1 个槽位），一个运行占着，另一个运行排队到超时。
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 1 });
		agents.push(agent);
		const holding = await api.orchestrationWith(
			orchestration([[{ id: "entry", kind: "entry", params: [] }, echo("hold")]], []),
			"甲的场景",
		);
		const holder = await api.triggerOk(holding);
		await agent.nextAssign();
		const waiting = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						{ ...echo("w"), queue_timeout: 60 },
					],
				],
				[],
			),
			"甲的排队场景",
		);
		const runId = await api.triggerOk(waiting);

		// 占着槽位的任务一直在心跳续约（租约 30 秒），排队的任务等满 60 秒。
		for (let waited = 0; waited < 60 * SECOND; waited += 20 * SECOND) {
			await clock.advance(20 * SECOND);
			await Promise.all([agent.heartbeat(), betaAgent.heartbeat()]);
		}
		// 第 60 秒窗口末尾的扫描已经跑过（虚拟定时器）：排队超时的失败已经写下，不用再轮询。
		expect((await api.node(runId, "w")).status).toBe("failed");
		const message = (await api.node(runId, "w")).error?.message ?? "";
		expect(message).toBe(
			`排队超过 60 秒仍未派发：Agent agent-a 的 1 个槽位都被占着：甲的场景（运行 ${holder.slice(0, 8)}）的节点 hold`,
		);
		for (const leaked of [
			"乙的压测场景",
			betaRun.slice(0, 8),
			"乙的主链节点",
			"乙的子流程",
			"乙的子流程节点",
			"beta_main",
			"beta_sub",
		]) {
			expect(message).not.toContain(leaked);
		}
		// 项目乙的任务确实占着它自己那台 agent-a。
		const sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
		const { rows } = await sql.query(
			"select count(*)::int as n from tasks where project_id = 'beta' and agent_name = 'agent-a' and status in ('dispatched', 'running')",
		);
		await sql.end();
		expect(rows[0]?.n).toBe(2);
	});
});
