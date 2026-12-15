// 切入点 A：开发模式（sfly dev）的控制面行为——Agent 上报以开发模式加载的节点包（Hello / InstallStatus），
// Agent 列表里能看到它们（画布据此提供 dev 版本选项）；锁定 `包名@dev` 的编排可以保存、触发，
// 任务派发给节点指定的 Agent，不带下载地址；在线的 Agent 没有加载它时触发前的预检阻断（preflight-dev-package-loaded.test.ts），
// 触发时不在线、上线后才发现没有加载它的 Agent 以 env_error 失败。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent, type HelloInit } from "./support/fake-agent.js";
import { packageArchive, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const devMetadata = {
	name: "demo-dev",
	version: "dev",
	requires_python: ">=3.10",
	nodes: [
		{
			name: "ping",
			title: "Ping",
			entry: "demo_dev:ping",
			inputs: { type: "object", properties: { host: { type: "string" } }, required: [] },
			outputs: { type: "object", properties: { ok: {} } },
		},
	],
};

const devPackage = (source: string) => ({
	name: "demo-dev",
	source,
	metadataJson: JSON.stringify(devMetadata),
});

interface AgentView {
	name: string;
	installed_packages: { name: string; version: string }[];
	dev_packages: { name: string; source: string; metadata: unknown }[] | null;
	dev_packages_reported_at: string | null;
}

describe("开发模式", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	const connect = async (hello: HelloInit) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, hello);
		agents.push(agent);
		return agent;
	};
	const agentView = async (name: string): Promise<AgentView | undefined> => {
		const { agents } = await api.getJson<{ agents: AgentView[] }>("/projects/default/agents");
		return agents.find((a) => a.name === name);
	};
	/** 库里这一行原始的 info（看有没有某个键，而不是 API 映射后的 null）。 */
	const agentInfo = async (name: string): Promise<Record<string, unknown>> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{ info: Record<string, unknown> }>(
				"select info from agents where project_id = $1 and name = $2",
				["default", name],
			);
			return rows[0]?.info ?? {};
		} finally {
			await client.end();
		}
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("旧 Agent 在 Hello 中上报的开发版本（源码目录与元信息）出现在 Agent 列表里；Hello 里没有清单就是确实没有，写 []", async () => {
		// 版本与控制面不一致＝旧 Agent（ADR 0014 的同一个前提）：清单仍从 Hello 取。
		await connect({
			name: "agent-dev",
			agentVersion: "1.0.0",
			devPackages: [devPackage("/home/dev/demo-dev")],
		});
		await connect({ name: "agent-plain", agentVersion: "1.0.0" });

		expect(await agentView("agent-dev")).toMatchObject({
			dev_packages: [{ name: "demo-dev", source: "/home/dev/demo-dev", metadata: devMetadata }],
			// 上报时间取自收到 Hello 的时刻（#1215）。
			dev_packages_reported_at: expect.any(String),
		});
		expect((await agentView("agent-plain"))?.dev_packages).toEqual([]);
	});

	it("新方案的 Agent 在 Hello 里的开发包不再采信：连上来是未知（缺键），收到 DevPackages 才写（#1215）", async () => {
		// 默认版本＝控制面的版本：走新方案，清单由 Welcome 之后的 DevPackages 单独上报。
		const agent = await connect({ name: "agent-dev", devPackages: [devPackage("/src/hello")] });

		// 库里的 info 连这个键都没有：不是被写成 []，是「从未收到过上报」。
		expect((await agentView("agent-dev"))?.dev_packages).toBeNull();
		expect((await agentView("agent-dev"))?.dev_packages_reported_at).toBeNull();
		const info = await agentInfo("agent-dev");
		expect(Object.keys(info)).not.toContain("dev_packages");
		expect(Object.keys(info)).not.toContain("dev_packages_reported_at");

		agent.send({ case: "devPackages", value: { packages: [devPackage("/src/report")] } });
		await eventually(async () =>
			expect(await agentView("agent-dev")).toMatchObject({
				dev_packages: [{ name: "demo-dev", source: "/src/report", metadata: devMetadata }],
				dev_packages_reported_at: expect.any(String),
			}),
		);
	});

	it("新方案的 Agent 重连后清单仍在：重连的 Hello 不带清单，不会把它抹掉或变成 []（#1215）", async () => {
		const first = await connect({ name: "agent-dev" });
		first.send({ case: "devPackages", value: { packages: [devPackage("/src/kept")] } });
		await eventually(async () =>
			expect((await agentView("agent-dev"))?.dev_packages).toEqual([
				{ name: "demo-dev", source: "/src/kept", metadata: devMetadata },
			]),
		);
		await first.close();

		// 重连：新方案的 Hello 不带清单，登记时把上一行的清单和上报时间接回来。
		await connect({ name: "agent-dev" });
		const view = await agentView("agent-dev");
		expect(view?.dev_packages).toEqual([
			{ name: "demo-dev", source: "/src/kept", metadata: devMetadata },
		]);
		expect(view?.dev_packages_reported_at).toEqual(expect.any(String));
	});

	it("Welcome 要求 Agent 单独上报开发包清单（#1215）", async () => {
		const agent = await connect({ name: "agent-dev" });
		expect(agent.welcome.reportDevPackages).toBe(true);
	});

	it("Agent 用 DevPackages 单独上报：整份替换清单，并更新上报时间（#1215）", async () => {
		const agent = await connect({ name: "agent-dev" });
		expect((await agentView("agent-dev"))?.dev_packages).toBeNull();

		agent.send({ case: "devPackages", value: { packages: [devPackage("/src/old")] } });
		await eventually(async () => {
			expect((await agentView("agent-dev"))?.dev_packages_reported_at).toEqual(expect.any(String));
			expect((await agentView("agent-dev"))?.dev_packages).toEqual([
				{ name: "demo-dev", source: "/src/old", metadata: devMetadata },
			]);
		});

		agent.send({ case: "devPackages", value: { packages: [devPackage("/src/new")] } });
		await eventually(async () =>
			expect(await agentView("agent-dev")).toMatchObject({
				dev_packages: [{ name: "demo-dev", source: "/src/new", metadata: devMetadata }],
			}),
		);

		// 空列表表示确实没有加载任何开发包，不是「没上报过」。
		agent.send({ case: "devPackages", value: { packages: [] } });
		await eventually(async () => expect((await agentView("agent-dev"))?.dev_packages).toEqual([]));
		expect((await agentView("agent-dev"))?.dev_packages).not.toBeNull();
	});

	it("旧 Agent 的 InstallStatus 仍带着开发包清单，实时上报后照旧写库", async () => {
		const agent = await connect({ name: "agent-dev", agentVersion: "1.0.0" });
		agent.send({
			case: "install",
			value: {
				package: "demo-dev",
				version: "dev",
				state: 2, // INSTALLED
				taskId: "",
				output: "Installed 1 package",
				installedPackages: [{ name: "demo-dev", version: "dev" }],
				devPackages: [devPackage("/src/demo-dev")],
			},
		});
		await eventually(async () =>
			expect(await agentView("agent-dev")).toMatchObject({
				installed_packages: [{ name: "demo-dev", version: "dev" }],
				install: { package: "demo-dev", version: "dev", state: "installed", task_id: "" },
				dev_packages: [{ name: "demo-dev", source: "/src/demo-dev", metadata: devMetadata }],
			}),
		);
	});

	it("新方案的 InstallStatus 不写开发包清单：没收到 DevPackages 时保持未知，已上报的也不被它覆盖（#1215）", async () => {
		const agent = await connect({ name: "agent-dev" });
		const install = (source: string) => ({
			case: "install" as const,
			value: {
				package: "demo-dev",
				version: "dev",
				state: 2, // INSTALLED
				taskId: "",
				output: "Installed 1 package",
				installedPackages: [{ name: "demo-dev", version: "dev" }],
				devPackages: [devPackage(source)],
			},
		});

		// 还没收到 DevPackages：安装状态不能把「未知」写成 []。
		agent.send(install("/src/install"));
		await eventually(async () =>
			expect((await agentView("agent-dev"))?.installed_packages).toEqual([
				{ name: "demo-dev", version: "dev" },
			]),
		);
		expect((await agentView("agent-dev"))?.dev_packages).toBeNull();

		// 收到过一次之后：安装状态带的那份也不写进来，清单只由 DevPackages 管。
		agent.send({ case: "devPackages", value: { packages: [devPackage("/src/report")] } });
		await eventually(async () =>
			expect((await agentView("agent-dev"))?.dev_packages).toEqual([
				{ name: "demo-dev", source: "/src/report", metadata: devMetadata },
			]),
		);
		agent.send(install("/src/install"));
		await agent.sync();
		expect((await agentView("agent-dev"))?.dev_packages).toEqual([
			{ name: "demo-dev", source: "/src/report", metadata: devMetadata },
		]);
	});

	it("锁定 包名@dev 的编排可以保存和触发：任务派发给节点指定的 Agent，不带下载地址", async () => {
		const id = await api.orchestrationWith({
			default_agent: "agent-dev",
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: "a", kind: "package", package: "demo-dev", node: "ping", inputs: {} },
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			packages: { "demo-dev": "dev" },
		});
		// 触发预检要求 Agent 已注册；dev 版本跳过“包版本未发布”检查。
		const agent = await connect({ name: "agent-dev", devPackages: [devPackage("/src")] });
		const runId = await api.triggerOk(id);

		const task = await agent.nextAssign();
		expect(task).toMatchObject({
			package: "demo-dev",
			packageVersion: "dev",
			packageUrl: "",
			packageSha256: "",
		});
		await agent.succeed(task, { ok: true });
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
	});

	it("开发版本的任务派发到没有加载它的 Agent 时以 env_error 失败（触发时 Agent 不在线，预检不知道它加载了什么）；同一编排里的已发布版本照常带下载地址", async () => {
		expect(
			(await cp.fetch("/projects/default/packages", publishInit(packageArchive()))).status,
		).toBe(201);
		const id = await api.orchestrationWith({
			default_agent: "agent-plain",
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{
					id: "p",
					kind: "package",
					package: "demo-checks",
					node: "ping",
					inputs: { host: "example.com" },
				},
				{ id: "a", kind: "package", package: "demo-dev", node: "ping", inputs: {} },
			],
			edges: [
				{ from: "entry", to: "p", kind: "chain" },
				{ from: "p", to: "a", kind: "chain" },
			],
			packages: { "demo-checks": "1.2.0", "demo-dev": "dev" },
		});
		// 注册之后断线：Agent 不在线时触发，预检不阻断，任务排队；它重新连上、没有加载开发版本，派发到那里才失败。
		await (await connect({ name: "agent-plain" })).close();
		const runId = await api.triggerOk(id);
		const agent = await connect({ name: "agent-plain" });

		const published = await agent.nextAssign();
		expect(published.packageVersion).toBe("1.2.0");
		expect(published.packageUrl).not.toBe("");
		await agent.succeed(published, {});

		const dev = await agent.nextAssign();
		expect(dev.packageVersion).toBe("dev");
		const message = "开发版本 demo-dev@dev 没有在 Agent agent-plain 上加载";
		await agent.fail(dev, message, ErrorKind.ENV_ERROR);
		await eventually(async () => {
			const node = await api.node(runId, "a");
			expect(node.status).toBe("failed");
			expect(node.error).toEqual({ kind: "env_error", message, location: null });
		});
		expect((await api.run(runId)).status).toBe("failed");
		expect((await api.node(runId, "p")).status).toBe("success");
	});
});
