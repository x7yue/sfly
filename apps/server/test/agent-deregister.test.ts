// 注销一台 Agent（#777）：按「项目 + 名字」断开连接、吊销它的全部 Agent 凭据、删掉登记行，名字立即可以再登记；
// 运行记录、事件和审计不跟着消失。和停用可恢复不同，注销不可恢复。要「管理」范围；重复注销、名字不存在都是 404。
// 和 #1139 的同名替换串行在同一个锁里：内存里那一个连接被断开，之后新登记（新凭据或旧方式）才能占用这个名字。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT, type ProjectId } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 控制面默认的任务租约。 */
const LEASE_MS = 30_000;

const orchestration = (retries: number) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", retries },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

describe("注销 Agent", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let db: pg.Client;
	let accounts: TestAccounts;
	const agents: FakeAgent[] = [];
	const connect = async (name = "agent-a", token?: string) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, {
			name,
			...(token === undefined ? {} : { token }),
		});
		agents.push(agent);
		return agent;
	};
	/** 注销、凭据这些要「管理」范围：项目管理员的个人令牌。 */
	let admin: Record<string, string>;
	let editor: Record<string, string>;
	let reader: Record<string, string>;
	let outsider: Record<string, string>;
	let projectToken: Record<string, string>;
	const del = (path: string, headers: Record<string, string> = admin) =>
		cp.fetch(path, { method: "DELETE", credentials: "omit", headers });
	const names = async () => {
		const res = await cp.fetch("/projects/default/agents", { headers: admin });
		const { agents: list } = (await res.json()) as { agents: { name: string; status: string }[] };
		return list.map((a) => a.name);
	};
	// 每个项目各算各的：同名 Agent 可以同时在两个项目里，注销只该动本项目的行和凭据。
	const credentialRows = async (name: string, project = "default") =>
		(
			await db.query(
				"select prefix, revoked_at from agent_credentials where project_id = $1 and agent_name = $2 order by created_at",
				[project, name],
			)
		).rows as { prefix: string; revoked_at: Date | null }[];
	const hasAgentRow = async (name: string, project = "default") =>
		((await db.query("select 1 from agents where project_id = $1 and name = $2", [project, name]))
			.rowCount ?? 0) > 0;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		accounts = new TestAccounts(cp.database.url);
		const bossId = await accounts.user("boss");
		await accounts.member("default", bossId, "project_admin");
		const editorId = await accounts.user("alice");
		await accounts.member("default", editorId, "editor");
		const readerId = await accounts.user("rita");
		await accounts.member("default", readerId, "read_only");
		const outsiderId = await accounts.user("bob");
		admin = bearer(await accounts.personalToken(bossId));
		editor = bearer(await accounts.personalToken(editorId));
		reader = bearer(await accounts.personalToken(readerId));
		outsider = bearer(await accounts.personalToken(outsiderId));
		projectToken = bearer(await accounts.projectToken("default"));
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await db.end();
		await accounts.close();
		await cp.close();
	});

	it("注销：连接断开、这个名字的全部有效凭据吊销、登记行删掉，名字释放；运行记录和凭据记录都留着；旧凭据连不上来", async () => {
		const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const agent = await connect("agent-a", issued.token);
		// 先跑完一次，留下一段历史。
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration(0)));
		const task = await agent.nextAssign();
		await agent.started(task);
		await agent.succeed(task, { text: "ok" });
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));

		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);

		// 连接立刻断开，列表里没有这个名字了，登记行删了。
		await eventually(async () => expect(agent.ended).toBe(true));
		expect(await names()).not.toContain("agent-a");
		expect(await hasAgentRow("agent-a")).toBe(false);
		// 凭据只打吊销标记：行还在（前缀留给审计），值已经不可用。
		const credentials = await credentialRows("agent-a");
		expect(credentials).toHaveLength(1);
		expect(credentials[0]?.prefix).toBe(issued.credential.prefix);
		expect(credentials[0]?.revoked_at).not.toBeNull();
		// 历史不跟着消失：运行、节点输出照常读。
		const view = await api.run(runId);
		expect(view.status).toBe("success");
		expect((await api.node(runId, "a")).status).toBe("success");
		// 旧凭据已经吊销：带着它重连被拒。
		await expect(connect("agent-a", issued.token)).rejects.toThrow(/已被吊销/);
	});

	it("名字释放之后可以再登记：新凭据连上来就是一台在线的新 Agent；旧凭据被吊销，要重新签发凭据才能连", async () => {
		const before = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const first = await connect("agent-a", before.token);
		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
		await eventually(async () => expect(first.ended).toBe(true));

		// 新凭据：这个名字属于新登记的 Agent。
		const after = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const second = await connect("agent-a", after.token);
		expect(second.name).toBe("agent-a");
		await eventually(async () => expect(await names()).toContain("agent-a"));
		expect(await hasAgentRow("agent-a")).toBe(true);
		await second.disconnect();

		// 再注销一次；注销之后没有有效凭据、没有登记行，旧凭据连不上，要重新签发凭据才能连。
		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
		await expect(connect("agent-a", after.token)).rejects.toThrow(/吊销/);
		const again = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const fresh = await connect("agent-a", again.token);
		expect(fresh.name).toBe("agent-a");
		await eventually(async () => expect(await names()).toContain("agent-a"));
		expect(await hasAgentRow("agent-a")).toBe(true);
	});

	it("注销之后重复、名字不存在、别的项目里的同名 Agent 都是 404，什么都没变", async () => {
		await registerAgents(cp.database.url, ["agent-a"]);
		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
		// 重复注销：名字已经不在了。
		expect((await del("/projects/default/agents/agent-a")).status).toBe(404);
		// 从来没有的名字。
		expect((await del("/projects/default/agents/nobody")).status).toBe(404);

		// 别的项目里的同名 Agent：从 default 注销不到它，它自己的项目可以。
		await accounts.project("alpha");
		const alphaId = await accounts.user("anna");
		await accounts.member("alpha", alphaId, "project_admin");
		const alphaAdmin = bearer(await accounts.personalToken(alphaId));
		await registerAgents(cp.database.url, ["agent-b"], "alpha");
		expect((await del("/projects/default/agents/agent-b")).status).toBe(404);
		expect(await hasAgentRow("agent-b", "alpha")).toBe(true);
		expect((await del("/projects/alpha/agents/agent-b", alphaAdmin)).status).toBe(204);
		expect(await hasAgentRow("agent-b", "alpha")).toBe(false);
	});

	it("两个项目同时各有一台同名 Agent：在 default 注销只吊销 default 的凭据、删 default 的登记行；alpha 那一台连接不断、凭据还能用", async () => {
		await accounts.project("alpha");
		const alphaId = await accounts.user("anna");
		await accounts.member("alpha", alphaId, "project_admin");
		const alphaAdmin = bearer(await accounts.personalToken(alphaId));
		const alphaNames = async () => {
			const res = await cp.fetch("/projects/alpha/agents", { headers: alphaAdmin });
			const { agents: list } = (await res.json()) as { agents: { name: string }[] };
			return list.map((a) => a.name);
		};

		// 两个项目各自的 agent-a：各有一行登记、各有一份有效凭据，同时在线。
		const mine = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const theirs = await cp.current.agentCredentials.issue("alpha" as ProjectId, "agent-a");
		const mineAgent = await connect("agent-a", mine.token);
		const theirsAgent = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			token: theirs.token,
		});
		agents.push(theirsAgent);
		await eventually(async () => {
			expect(await names()).toContain("agent-a");
			expect(await alphaNames()).toContain("agent-a");
		});

		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);

		// default 那一台：连接断开、登记行删掉、凭据吊销。
		await eventually(async () => expect(mineAgent.ended).toBe(true));
		expect(await hasAgentRow("agent-a")).toBe(false);
		expect((await credentialRows("agent-a")).map((c) => c.revoked_at !== null)).toEqual([true]);

		// alpha 那一台原样：连接没断、登记行还在、凭据没被吊销；断开之后同一份凭据还能连上来。
		expect(theirsAgent.ended).toBe(false);
		expect(await hasAgentRow("agent-a", "alpha")).toBe(true);
		expect(await credentialRows("agent-a", "alpha")).toEqual([
			{ prefix: theirs.credential.prefix, revoked_at: null },
		]);
		await theirsAgent.disconnect();
		const again = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", token: theirs.token });
		agents.push(again);
		expect(again.name).toBe("agent-a");
		await eventually(async () => expect(await alphaNames()).toContain("agent-a"));
	});

	it("要「管理」：编辑者、只读、项目令牌都是 403；没有登录凭据、只有共享令牌是 401；不是项目成员是 404", async () => {
		await registerAgents(cp.database.url, ["agent-a"]);
		for (const who of [editor, reader, projectToken]) {
			expect((await del("/projects/default/agents/agent-a", who)).status).toBe(403);
		}
		expect((await del("/projects/default/agents/agent-a", {})).status).toBe(401);
		expect((await del("/projects/default/agents/agent-a", outsider)).status).toBe(404);
		// 都没有删：项目管理员才删得掉。
		expect(await hasAgentRow("agent-a")).toBe(true);
		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
	});

	it("正在执行任务时注销：连接断开，任务凭据立刻不认（不等租约过期），任务在租约过期后以 agent_lost 失败并按 retries 重试；重试留在队列里等新登记的 Agent", async () => {
		const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const agent = await connect("agent-a", issued.token);
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration(1)));
		const task = await agent.nextAssign();
		await agent.started(task);
		await eventually(async () => expect((await api.node(runId, "a")).status).toBe("running"));
		// 任务凭据在任务还在 Agent 手上时是能用的（本来就没有这个产物：404 说明过了凭据这一关）。
		const download = (name: string) =>
			cp.fetch(`/tasks/${task.taskId}/artifacts/${name}`, { headers: bearer(task.taskToken) });
		expect((await download("nothing.txt")).status).toBe(404);

		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
		await eventually(async () => expect(agent.ended).toBe(true));
		// 任务还在执行中（租约没过期），但派发时用的那个凭据已经吊销：任务凭据立刻 401，不新造状态。
		expect((await api.node(runId, "a")).status).toBe("running");
		expect((await download("nothing.txt")).status).toBe(401);

		(cp.clock as ManualClock).advance(LEASE_MS + 1000);
		await eventually(async () => {
			const a = await api.node(runId, "a");
			expect(a.attempts.map((t) => [t.attempt, t.status, t.error?.kind ?? null])).toEqual([
				[1, "failed", "agent_lost"],
				[2, "queued", null],
			]);
		});
		// 新登记的 Agent 用同一个名字接走第 2 次尝试。
		const after = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const again = await connect("agent-a", after.token);
		const second = await again.nextAssign();
		expect(second).toMatchObject({ runId, nodeId: "a", attempt: 2 });
		await again.succeed(second, { text: "ok" });
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
	});

	it("同名替换（#1139）之后再注销：当前那一个连接被断开，两个用过的凭据都吊销；注销后旧连接不能把名字带回来", async () => {
		const first = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const secondCredential = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
		const old = await connect("agent-a", first.token);
		const current = await connect("agent-a", secondCredential.token);
		await eventually(async () => expect(old.ended).toBe(true));

		expect((await del("/projects/default/agents/agent-a")).status).toBe(204);
		await eventually(async () => expect(current.ended).toBe(true));
		expect(await hasAgentRow("agent-a")).toBe(false);
		const credentials = await credentialRows("agent-a");
		expect(credentials.map((c) => c.revoked_at !== null)).toEqual([true, true]);
		// 两个旧连接都带着已吊销的凭据：谁也不能把名字登记回来。
		await expect(connect("agent-a", first.token)).rejects.toThrow(/已被吊销/);
		await expect(connect("agent-a", secondCredential.token)).rejects.toThrow(/已被吊销/);
		expect(await hasAgentRow("agent-a")).toBe(false);
	});
});
