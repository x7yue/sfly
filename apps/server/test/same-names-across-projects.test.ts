// #502 的验收：项目 default 和 alpha 各有一台同名的 Agent、一个同名同版本的节点包（内容不同）、一个同名的飞书机器人，
// 全部经接口建出来（不改库）。两边的场景各自只用到自己项目的那一个：派发到的 Agent、下载和校验的包内容、ctx.notify 发出消息的
// 机器人都对；alpha 的同名 Agent 连上时不会顶掉 default 的。真实控制面和数据库，假的 Agent 和飞书 Webhook 服务。
import { createHash } from "node:crypto";
import { strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectId } from "../src/projects/project-id.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { chain, node, scopeMetadata } from "./support/feishu-project-scope.js";
import { packageArchive, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const PROJECTS = ["default", "alpha"] as const;
type Project = (typeof PROJECTS)[number];
const AGENT = "box";
const PACKAGE = "same-alerts";
const BOT = "ops";
const TOKENS: Record<Project, string> = { default: "tok-same-default", alpha: "tok-same-alpha" };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("两个项目里同名的 Agent、节点包、飞书机器人各是各的（#502 验收）", () => {
	let cp: TestControlPlane;
	let feishu: FakeFeishu;
	const agents = {} as Record<Project, FakeAgent>;
	const archives = {} as Record<Project, Uint8Array>;

	const call = async (method: string, path: string, body?: unknown) => {
		const res = await cp.fetch(path, {
			method,
			headers: { "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		expect(res.status, `${method} ${path} ${await res.clone().text()}`).toBeLessThan(300);
		return res.json() as Promise<Record<string, unknown>>;
	};
	const requestsTo = (project: Project) =>
		feishu.requests.filter((r) => r.path === `/open-apis/bot/v2/hook/${TOKENS[project]}`);

	beforeAll(async () => {
		cp = await startTestControlPlane();
		feishu = await startFakeFeishu();
		await cp.users.joinProject("tester", "alpha", "project_admin");
		for (const project of PROJECTS) {
			// 同名同版本、内容不同的包：wheel 里写着它是哪个项目的。
			archives[project] = packageArchive(scopeMetadata(PACKAGE), {
				[`${PACKAGE.replace("-", "_")}-1.0.0-py3-none-any.whl`]: strToU8(`${project} 的内容`),
			});
			const res = await cp.fetch(`/projects/${project}/packages`, publishInit(archives[project]));
			expect(res.status, `${project} ${await res.clone().text()}`).toBe(201);
			await call("POST", `/projects/${project}/feishu-bots`, {
				name: BOT,
				webhook_url: feishu.webhookUrl(TOKENS[project]),
			});
		}
		expect(sha256(archives.default)).not.toBe(sha256(archives.alpha));
	});
	afterAll(async () => {
		await Promise.all(Object.values(agents).map((a) => a.disconnect()));
		await feishu?.close();
		await cp?.close();
	});

	it("同名的 Agent 各用自己项目的凭据连上：两台都登记、都在线，alpha 的连上之后 default 的连接还在", async () => {
		for (const project of PROJECTS) {
			const token = (await cp.current.agentCredentials.issue(project as ProjectId, AGENT)).token;
			agents[project] = await FakeAgent.connect(cp.grpcUrl, { name: AGENT, token });
			const listed = (await call("GET", `/projects/${project}/agents`)).agents as {
				name: string;
				status: string;
			}[];
			expect(listed.filter((a) => a.name === AGENT)).toEqual([
				expect.objectContaining({ status: "online" }),
			]);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect([agents.default.ended, agents.alpha.ended]).toEqual([false, false]);
	});

	it("两边的场景各自派发到自己项目的那台 Agent，下载、校验到的是自己项目的包，ctx.notify 只发给自己项目的机器人", async () => {
		const runs = {} as Record<Project, string>;
		for (const project of PROJECTS) {
			const { id } = await call("POST", `/projects/${project}/orchestrations`, {
				name: `${project} 的告警`,
			});
			await call("POST", `/orchestrations/${id}/versions`, {
				base_version: 0,
				document: chain([node("a", PACKAGE, "alert", { bot: BOT })], PACKAGE, [], AGENT),
			});
			runs[project] = (await call("POST", `/orchestrations/${id}/runs`, { params: {} }))
				.id as string;
		}
		for (const project of PROJECTS) {
			const agent = agents[project];
			const task = await agent.nextAssign();
			expect(task.runId, project).toBe(runs[project]);
			expect(task.packageUrl, project).toBe(
				`${cp.httpUrl}/projects/${project}/packages/${PACKAGE}/versions/1.0.0/archive`,
			);
			expect(task.packageSha256, project).toBe(sha256(archives[project]));
			const downloaded = await fetch(task.packageUrl, { headers: agent.auth });
			expect(downloaded.status, project).toBe(200);
			expect(sha256(new Uint8Array(await downloaded.arrayBuffer())), project).toBe(
				sha256(archives[project]),
			);
			agent.send({
				case: "notification",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: BOT,
						text: `来自 ${project} 的运行`,
					}),
				},
			});
			await eventually(async () => expect(requestsTo(project)).toHaveLength(1));
			await agent.succeed(task);
		}
		// 谁也没有收到对方的任务；每个机器人只收到自己项目的那条消息。
		await agents.default.expectNoAssign();
		await agents.alpha.expectNoAssign();
		for (const project of PROJECTS) {
			expect(
				requestsTo(project).map((r) => JSON.stringify(r.json)),
				project,
			).toEqual([expect.stringContaining(`来自 ${project} 的运行`)]);
			await eventually(async () =>
				expect((await call("GET", `/runs/${runs[project]}`)).status, project).toBe("success"),
			);
		}
	});
});
