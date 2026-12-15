// 访问检查经 HTTP 的第三个文件（#1026）：凭据的生命周期——开发 Agent 的凭据随用户停用失效、
// 共享令牌和不带凭据一样、以旧方式连接的 Agent 手上的任务还能装包和传产物（ADR 0029 的过渡窗口）。
// 带凭据的请求本身在同目录的 access-http.test.ts；管理员写记录与怪值在 access-http-admin.test.ts。

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_AGENT_VERSION } from "../src/agents/min-agent-version.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { seedTask } from "./support/seed-task.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("开发 Agent 的凭据随用户停用失效（真库）", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false });
		accounts = new TestAccounts(cp.database.url);
		await publishPackage(cp.asTester(), "stub", "1.0.0", { echo: ["v"] });
	});
	afterAll(async () => {
		await accounts.close();
		await cp.close();
	});

	const archive = (headers: Record<string, string>) =>
		cp.fetch("/projects/default/packages/stub/versions/1.0.0/archive", { headers });

	it("所属用户启用时能下载节点包归档；停用之后 401；吊销过的、按台签发的（没有用户）各按各的", async () => {
		const owner = await accounts.user("owner1");
		await accounts.member("default", owner, "editor");
		const dev = bearer(
			await accounts.agentCredential("default", "dev-owner1-laptop", { userId: owner }),
		);
		const perAgent = bearer(await accounts.agentCredential("default", "agent-a"));
		expect((await archive(dev)).status).toBe(200);
		expect((await archive(perAgent)).status).toBe(200);

		await accounts.disable(owner);
		const stopped = await archive(dev);
		expect(stopped.status).toBe(401);
		expect(await stopped.json()).toMatchObject({ error: { code: "unauthorized" } });
		// 按台签发的凭据没有用户，不受影响。
		expect((await archive(perAgent)).status).toBe(200);
	});
});

describe("共享令牌：和不带凭据一样（#494）", () => {
	let cp: TestControlPlane;
	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false, agentToken: "s3cret" });
	});
	afterAll(async () => {
		await cp.close();
	});

	it("带共享令牌的 HTTP 请求：读、写都是 401，说明写明 sfly login；库里没有的 Bearer 也是 401", async () => {
		for (const headers of [bearer("s3cret"), bearer("wrong"), {}]) {
			const read = await cp.fetch("/projects/default/orchestrations", { headers });
			expect(read.status).toBe(401);
			const write = await cp.fetch("/projects/default/orchestrations", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ name: "x" }),
			});
			expect(write.status).toBe(401);
		}
		const shared = await cp.fetch("/projects/default/orchestrations", {
			headers: bearer("s3cret"),
		});
		expect(await shared.json()).toMatchObject({
			error: { code: "unauthorized", message: expect.stringContaining("sfly login") },
		});
	});

	it("上传产物：Agent 凭据照常；共享令牌和不带凭据的，任务不在以旧方式连接的 Agent 上时 401；别的 Agent 的凭据 404", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			const { task } = await seedTask(cp.asTester(), { agent: "agent-x", status: "running" });
			const upload = (headers: Record<string, string>, name: string) =>
				cp.fetch(`/tasks/${task}/artifacts/${name}`, {
					method: "PUT",
					headers: { "content-type": "application/octet-stream", ...headers },
					body: "x",
				});
			const credential = await accounts.agentCredential("default", "agent-x");
			expect((await upload(bearer(credential), "own.txt")).status).toBe(201);
			expect((await upload(bearer("s3cret"), "shared.txt")).status).toBe(401);
			expect((await upload({}, "anonymous.txt")).status).toBe(401);
			const other = await accounts.agentCredential("default", "agent-y");
			expect((await upload(bearer(other), "other.txt")).status).toBe(404);
		} finally {
			await accounts.close();
		}
	});
});

describe("过渡窗口：以旧方式连接的 Agent 手上的任务还能装包、传产物、在任务里下载产物（ADR 0029「迁移与过渡」，#494）", () => {
	const SHARED = "legacy-window-shared-token";
	const DOC = {
		default_agent: "legacy-a",
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: "a", kind: "package", package: "stub", node: "echo" },
		],
		edges: [{ from: "entry", to: "a", kind: "chain" }],
		packages: { stub: "1.0.0" },
	};
	let cp: TestControlPlane;
	let db: pg.Client;
	const agents: FakeAgent[] = [];
	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false, agentToken: SHARED });
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp.asTester(), "stub", "1.0.0", { echo: ["text"] });
		await publishPackage(cp.asTester(), "stub", "2.0.0", { echo: ["text"] });
		await publishPackage(cp.asTester(), "other", "1.0.0", { echo: ["text"] });
	});
	afterAll(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await db.end();
		await cp.close();
	});

	const archive = (headers: Record<string, string>, name = "stub", version = "1.0.0") =>
		cp.fetch(`/projects/default/packages/${name}/versions/${version}/archive`, { headers });
	const upload = (task: string, headers: Record<string, string>, name = "report.txt") =>
		cp.fetch(`/tasks/${task}/artifacts/${name}`, {
			method: "PUT",
			headers: { "content-type": "application/octet-stream", ...headers },
			body: "x",
		});
	const download = (task: string, headers: Record<string, string>, name = "report.txt") =>
		cp.fetch(`/tasks/${task}/artifacts/${name}`, { headers });
	/** 以旧方式（共享令牌）连上 legacy-a，触发一次运行，拿到派给它的任务。 */
	const legacyTask = async (name = "legacy-a") => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name, token: SHARED });
		agents.push(agent);
		const api = new ApiClient(cp.asTester());
		const runId = await api.triggerOk(await api.orchestrationWith({ ...DOC, default_agent: name }));
		return { agent, runId, task: await agent.nextAssign() };
	};

	it("放行：任务在以旧方式连接的 Agent 上时，不带凭据、带共享令牌的三条通道都通过", async () => {
		const { agent, task } = await legacyTask();
		for (const headers of [{}, bearer(SHARED)]) {
			expect((await archive(headers)).status).toBe(200);
		}
		expect((await upload(task.taskId, {})).status).toBe(201);
		expect((await upload(task.taskId, bearer(SHARED), "shared.txt")).status).toBe(201);
		expect((await download(task.taskId, {})).status).toBe(200);
		expect((await download(task.taskId, bearer(SHARED), "shared.txt")).status).toBe(200);
		await agent.succeed(task);
	});

	it("不放行：任务要的不是这个版本、这个包；任务结束之后；别的接口一律 401", async () => {
		const { agent, task } = await legacyTask();
		// 运行锁定的是 stub@1.0.0：2.0.0 和别的包不是它要的。
		expect((await archive({}, "stub", "2.0.0")).status).toBe(401);
		expect((await archive({}, "other", "1.0.0")).status).toBe(401);
		// 同一个任务的日志、动作不在放行的三条里。
		expect((await cp.fetch(`/tasks/${task.taskId}/logs`)).status).toBe(401);
		expect((await upload(task.taskId, {})).status).toBe(201);
		await agent.succeed(task);
		// 任务结束了：不再在旧方式连接的 Agent 手上。
		await eventually(async () => expect((await archive({})).status).toBe(401));
		expect((await upload(task.taskId, {}, "late.txt")).status).toBe(401);
		expect((await download(task.taskId, {})).status).toBe(401);
	});

	it("不放行：任务在带 Agent 凭据连接的 Agent 上时，不带凭据、带共享令牌的都 401（凭据照常）", async () => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "modern-a" });
		agents.push(agent);
		const api = new ApiClient(cp.asTester());
		await api.triggerOk(await api.orchestrationWith({ ...DOC, default_agent: "modern-a" }));
		const task = await agent.nextAssign();
		for (const headers of [{}, bearer(SHARED)]) {
			expect((await archive(headers)).status).toBe(401);
			expect((await upload(task.taskId, headers)).status).toBe(401);
			expect((await download(task.taskId, headers)).status).toBe(401);
		}
		expect((await upload(task.taskId, agent.auth)).status).toBe(201);
		await agent.succeed(task);
	});

	it("放行：升级控制面之后，上一版的 Agent 即使用 Agent 凭据连接，手上的任务也照常做完（ADR 0014；它下载归档不带凭据）", async () => {
		const first = await FakeAgent.connect(cp.grpcUrl, { name: "draining-a" });
		const api = new ApiClient(cp.asTester());
		await api.triggerOk(await api.orchestrationWith({ ...DOC, default_agent: "draining-a" }));
		const task = await first.nextAssign();
		// 版本一致、带 Agent 凭据：不放行。
		expect((await archive({})).status).toBe(401);
		await first.disconnect();
		// 以另一个版本重连（同一个 Agent 凭据），上报手上的任务：不派新任务，只等它做完。
		const agent = await FakeAgent.connect(cp.grpcUrl, {
			name: "draining-a",
			agentVersion: MIN_AGENT_VERSION,
			runningTasks: [{ taskId: task.taskId, attempt: task.attempt }],
		});
		agents.push(agent);
		await eventually(async () => expect((await archive({})).status).toBe(200));
		expect((await upload(task.taskId, {})).status).toBe(201);
		expect((await download(task.taskId, {})).status).toBe(200);
		await agent.succeed(task);
		await eventually(async () => expect((await archive({})).status).toBe(401));
	});
});
