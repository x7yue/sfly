// 访问检查经 HTTP 的第三个文件（#1026）：凭据的生命周期——开发 Agent 的凭据随用户停用失效、
// 共享令牌不再登记（#848）、旧的三条过渡通道不再放行（#494 的窗口已经关上）。
// 带凭据的请求本身在同目录的 access-http.test.ts；管理员写记录与怪值在 access-http-admin.test.ts。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_AGENT_VERSION } from "../src/agents/min-agent-version.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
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

describe("共享令牌：不再登记（#848）", () => {
	let cp: TestControlPlane;
	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false });
	});
	afterAll(async () => {
		await cp.close();
	});

	it("不带凭据是 401，说明写明 sfly login；旧的共享令牌、库里没有的 Bearer 也是 401", async () => {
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
		const anonymous = await cp.fetch("/projects/default/orchestrations", { headers: {} });
		expect(await anonymous.json()).toMatchObject({
			error: { code: "unauthorized", message: expect.stringContaining("sfly login") },
		});
		const old = await cp.fetch("/projects/default/orchestrations", { headers: bearer("s3cret") });
		expect(old.status).toBe(401);
		expect(await old.json()).toMatchObject({ error: { code: "unauthorized" } });
	});

	it("上传产物：Agent 凭据照常；共享令牌和不带凭据的 401；别的 Agent 的凭据 404", async () => {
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

describe("旧的三条过渡通道不再放行（#848 关上了 #494 的窗口）", () => {
	const DOC = {
		default_agent: "draining-a",
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: "a", kind: "package", package: "stub", node: "echo" },
		],
		edges: [{ from: "entry", to: "a", kind: "chain" }],
		packages: { stub: "1.0.0" },
	};
	let cp: TestControlPlane;
	const agents: FakeAgent[] = [];
	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false });
		await publishPackage(cp.asTester(), "stub", "1.0.0", { echo: ["text"] });
	});
	afterAll(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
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

	it("升过级的上一版 Agent（版本不一致，带 Agent 凭据）手上还有任务时：不带凭据、带共享令牌的下载归档、上传产物、下载产物都是 401；凭据上传照常", async () => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "draining-a" });
		agents.push(agent);
		const api = new ApiClient(cp.asTester());
		await api.triggerOk(await api.orchestrationWith(DOC));
		const task = await agent.nextAssign();
		await agent.disconnect();
		const draining = await FakeAgent.connect(cp.grpcUrl, {
			name: "draining-a",
			agentVersion: MIN_AGENT_VERSION,
			runningTasks: [{ taskId: task.taskId, attempt: task.attempt }],
		});
		agents.push(draining);
		for (const headers of [{}, bearer("s3cret")]) {
			expect((await archive(headers)).status).toBe(401);
			expect((await upload(task.taskId, headers)).status).toBe(401);
			expect((await download(task.taskId, headers)).status).toBe(401);
		}
		expect((await upload(task.taskId, draining.auth)).status).toBe(201);
		await draining.succeed(task);
		expect((await archive({})).status).toBe(401);
	});
});
