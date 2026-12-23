// 切入点 A：节点包声明的最低 SDK 版本（requires_sdk，#79）。Agent 上 SDK 运行时的版本等于 Agent 版本（ADR 0010），
// 派发前控制面比较两者，不满足时任务以 env_error 失败、提示升级 Agent。触发前预检比较的是控制面版本：控制面只给
// 同版本的 Agent 派任务（ADR 0014），旧 Agent 会先自更新到控制面的版本，所以提示如实写控制面版本、请升级控制面。
// 早于 #79 构建的节点包没有这个字段，行为不变（其余测试里的节点包都没有它）。

import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent, type HelloInit } from "./support/fake-agent.js";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VERSION = "1.0.0";

const document = (pkg: string, version: string) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "p", kind: "package", package: pkg, node: "ping", inputs: { host: "example.com" } },
	],
	edges: [{ from: "entry", to: "p", kind: "chain" }],
	packages: { [pkg]: version },
});

interface Problem {
	code: string;
	message: string;
	node_id?: string;
}

describe("最低 SDK 版本", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	const connect = async ({ devPackages, ...hello }: HelloInit) => {
		// 开发包清单走新路径：连接后单独发 DevPackages（#1215），不在 Hello 里了。
		const agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ agentVersion: VERSION, ...hello },
			{ devPackages },
		);
		agents.push(agent);
		return agent;
	};
	const start = async () => {
		cp = await startTestControlPlane({ version: VERSION });
		api = new ApiClient(cp);
	};
	const publish = async (requires_sdk: string) => {
		const archive = packageArchive(packageMetadata({ requires_sdk }));
		expect((await cp.fetch("/projects/default/packages", publishInit(archive))).status).toBe(201);
	};

	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("Agent 版本低于节点包需要的 SDK 版本时，任务不派给它，以 env_error 失败并写明两个版本、提示升级 Agent", async () => {
		await start();
		const metadata = packageMetadata({ name: "demo-dev", version: "dev", requires_sdk: ">=1.1" });
		const agent = await connect({
			name: "agent-a",
			devPackages: [
				{ name: "demo-dev", source: "/src/demo-dev", metadataJson: JSON.stringify(metadata) },
			],
		});
		const runId = await api.triggerOk(await api.orchestrationWith(document("demo-dev", "dev")));

		await eventually(async () => {
			const node = await api.node(runId, "p");
			expect(node.status).toBe("failed");
			expect(node.error?.kind).toBe("env_error");
			expect(node.error?.message).toBe(
				"节点包 demo-dev@dev 需要 SDK >=1.1，Agent agent-a 的版本是 1.0.0：请升级 Agent",
			);
		});
		await agent.expectNoAssign();
		expect((await api.run(runId)).status).toBe("failed");
		// 版本不满足时在校验输入之前就失败：尝试上没有记输入。
		expect((await api.node(runId, "p")).attempts[0]?.inputs).toBeNull();
	});

	it("开发模式加载的节点包在连接之后才上报时，同样按它需要的 SDK 版本以 env_error 失败", async () => {
		// 1188-I8
		await start();
		const metadata = packageMetadata({ name: "demo-dev", version: "dev", requires_sdk: ">=1.1" });
		const agent = await connect({ name: "agent-a" });
		// 新方案的 Agent 在连接之后加载了开发包：用 DevPackages 重报（#1215），不放在 InstallStatus 里。
		agent.send({
			case: "devPackages",
			value: {
				packages: [
					{ name: "demo-dev", source: "/src/demo-dev", metadataJson: JSON.stringify(metadata) },
				],
			},
		});
		await agent.sync();
		const runId = await api.triggerOk(await api.orchestrationWith(document("demo-dev", "dev")));

		await eventually(async () => {
			const node = await api.node(runId, "p");
			expect(node.status).toBe("failed");
			expect(node.error?.kind).toBe("env_error");
			expect(node.error?.message).toBe(
				"节点包 demo-dev@dev 需要 SDK >=1.1，Agent agent-a 的版本是 1.0.0：请升级 Agent",
			);
		});
		await agent.expectNoAssign();
	});

	it("开发模式加载的节点包上报的元信息不可用时，照常派发", async () => {
		// 1188-I8
		await start();
		const agent = await connect({
			name: "agent-a",
			devPackages: [{ name: "demo-dev", source: "/src/demo-dev", metadataJson: "不是 JSON" }],
		});
		const runId = await api.triggerOk(await api.orchestrationWith(document("demo-dev", "dev")));

		const assign = await agent.nextAssign();
		await agent.succeed(assign, {});
		await eventually(async () => expect((await api.node(runId, "p")).status).toBe("success"));
	});

	it("满足要求时照常派发", async () => {
		await start();
		await publish(">=1.0, <2");
		const agent = await connect({ name: "agent-a" });
		const runId = await api.triggerOk(
			await api.orchestrationWith(document("demo-checks", "1.2.0")),
		);

		const assign = await agent.nextAssign();
		await agent.succeed(assign, {});
		await eventually(async () => expect((await api.node(runId, "p")).status).toBe("success"));
	});

	it("触发前预检按控制面版本判断，提示写明控制面的版本并请升级控制面，拒绝触发", async () => {
		await start();
		await publish(">=1.1");
		await connect({ name: "agent-a" });
		const id = await api.orchestrationWith(document("demo-checks", "1.2.0"));

		const { problems } = await api.getJson<{ problems: Problem[] }>(
			`/orchestrations/${id}/preflight`,
		);
		expect(problems).toEqual([
			{
				code: "sdk_version_unsatisfied",
				node_id: "p",
				message:
					"节点 p：节点包 demo-checks@1.2.0 需要 SDK >=1.1，控制面的版本是 1.0.0：Agent 会先自更新到控制面的版本再执行任务，请升级控制面",
			},
		]);
		expect((await api.trigger(id)).status).toBe(400);
	});

	// 按 PEP 440 的语义比较；位数不同时补 0。控制面版本为 1.0.0（Agent 执行任务时也是这个版本）。
	it.each([
		[">=1.0", true],
		["==1", true],
		[">0.9.9, <2", true],
		["~=0.9", false],
		["~=1.0.0", true],
		["!=1.0.0", false],
		["<=0.9", false],
		[" >= 1.0.1 ", false],
	])("要求 %s 时 1.0.0 的 Agent 是否满足：%s", async (requirement, ok) => {
		await start();
		await publish(requirement);
		await connect({ name: "agent-a" });
		const id = await api.orchestrationWith(document("demo-checks", "1.2.0"));
		const { problems } = await api.getJson<{ problems: Problem[] }>(
			`/orchestrations/${id}/preflight`,
		);
		expect(problems.map((p) => p.code)).toEqual(ok ? [] : ["sdk_version_unsatisfied"]);
	});
});

describe("测试版的本地版本段（+beta.N）", () => {
	// 测试版控制面的版本是 0.6.0+beta.1（docs/agents/branching-and-release.md「测试版发布」）：
	// 版本要求比较时只看 + 之前的基础版本；在测试版上用 sfly build 打出的节点包默认声明 >=0.6.0+beta.1。
	it.each([
		[">=0.6.0+beta.1", true],
		[">=0.6.0", true],
		["==0.6.0", true],
		[">0.6.0", false],
		["<0.6.0", false],
		[">=0.4.0", true],
		["!=0.6.0", false],
		[">=0.6.0+beta.1, <0.7", true],
	])("要求 %s 时测试版 0.6.0+beta.1 是否满足：%s", async (requirement, ok) => {
		const beta = await startTestControlPlane({ version: "0.6.0+beta.1" });
		const local = new ApiClient(beta);
		try {
			const archive = packageArchive(packageMetadata({ requires_sdk: requirement }));
			expect((await beta.fetch("/projects/default/packages", publishInit(archive))).status).toBe(
				201,
			);
			await FakeAgent.connect(beta.grpcUrl, {
				name: "agent-a",
				agentVersion: "0.6.0+beta.1",
			});
			const id = await local.orchestrationWith(document("demo-checks", "1.2.0"));
			const { problems } = await local.getJson<{ problems: Problem[] }>(
				`/orchestrations/${id}/preflight`,
			);
			expect(problems.map((p) => p.code)).toEqual(ok ? [] : ["sdk_version_unsatisfied"]);
		} finally {
			await beta.close();
		}
	});
});
