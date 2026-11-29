// 两个项目各登记一个同名的飞书机器人（#502）：登记都成功；各自的运行用 ctx.notify 发出的消息只到自己项目的那个机器人的地址，
// 「最近一次投递」记在自己那个上；发送队列按「项目 + 名字」分开：限速各算各的，删掉一个不丢弃另一个排队的消息，积压各算各的。
// 真实控制面和数据库，假的 Agent 和飞书 Webhook 服务。
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectId } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { chain, node, scopeMetadata } from "./support/feishu-project-scope.js";
import type { ManualClock } from "./support/manual-clock.js";
import { packageArchive, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const BOT = "ops-twin";
const TOKENS: Record<string, string> = { default: "tok-twin-default", alpha: "tok-twin-alpha" };
const PACKAGES: Record<string, string> = { default: "alerts", alpha: "alerts-alpha" };

describe("两个项目里同名的飞书机器人各是各的（#502）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let sql: pg.Client;
	let feishu: FakeFeishu;
	const agents: Record<string, FakeAgent> = {};

	const requestsTo = (project: string) =>
		feishu.requests.filter((r) => r.path === `/open-apis/bot/v2/hook/${TOKENS[project]}`);
	const listed = async (project: string) =>
		(
			(await (await cp.fetch(`/projects/${project}/feishu-bots`)).json()) as {
				bots: { name: string; backlog: number; last_delivery: unknown }[];
			}
		).bots.filter((b) => b.name === BOT);
	/** 直接写进发送队列：项目、机器人、下一次尝试的时间。 */
	const enqueue = async (project: string, text: string, nextAttemptAt: Date | null = null) =>
		Number(
			(
				await sql.query(
					`insert into feishu_messages (project_id, bot_name, source, body, enqueued_at, next_attempt_at)
					 values ($1, $2, 'notify', $3, $4, $5) returning seq`,
					[
						project,
						BOT,
						JSON.stringify({ msg_type: "text", content: { text } }),
						cp.clock.now(),
						nextAttemptAt,
					],
				)
			).rows[0].seq,
		);
	const status = async (seq: number) =>
		(await sql.query("select status from feishu_messages where seq = $1", [seq])).rows[0]?.status as
			| string
			| undefined;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
		await sql.query(
			"insert into projects (id, display_name, created_at) values ('alpha', 'alpha', now())",
		);
		await cp.users.joinProject("tester", "alpha", "project_admin");
		feishu = await startFakeFeishu();
		for (const project of ["default", "alpha"]) {
			const pkg = PACKAGES[project] as string;
			const res = await cp.fetch(
				"/projects/default/packages",
				publishInit(packageArchive(scopeMetadata(pkg))),
			);
			expect(res.status, pkg).toBe(201);
			await sql.query("update node_packages set project_id = $2 where name = $1", [pkg, project]);
			const name = `twin-${project}`;
			const token = (await cp.current.agentCredentials.issue(project as ProjectId, name)).token;
			agents[project] = await FakeAgent.connect(cp.grpcUrl, { name, token });
		}
	});
	afterAll(async () => {
		await Promise.all(Object.values(agents).map((a) => a.disconnect()));
		await sql?.end();
		await feishu?.close();
		await cp?.close();
	});

	it("两个项目都能登记这个名字，不说名字被占了；同一个项目里再登记一次被拒绝", async () => {
		for (const project of ["default", "alpha"]) {
			const res = await cp.fetch(`/projects/${project}/feishu-bots`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: BOT,
					webhook_url: feishu.webhookUrl(TOKENS[project] as string),
				}),
			});
			expect(res.status, `${project} ${await res.clone().text()}`).toBe(201);
		}
		const again = await cp.fetch("/projects/alpha/feishu-bots", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: BOT, webhook_url: feishu.webhookUrl("tok-twin-other") }),
		});
		expect(again.status).toBe(409);
	});

	it("各自的运行用 ctx.notify 发消息：只到自己项目的机器人的地址，「最近一次投递」记在自己那个上", async () => {
		for (const project of ["default", "alpha"]) {
			const agent = agents[project] as FakeAgent;
			const scenario = await api.createOrchestration(`${project} 的告警`);
			await sql.query("update orchestrations set project_id = $2 where id = $1", [
				scenario,
				project,
			]);
			await api.saveVersion(
				scenario,
				chain(
					[node("a", PACKAGES[project] as string, "alert", { bot: BOT })],
					PACKAGES[project],
					[],
					agent.name,
				),
			);
			const runId = await api.triggerOk(scenario);
			const task = await agent.nextAssign();
			agent.send({
				case: "notification",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: BOT,
						text: `来自 ${project}`,
					}),
				},
			});
			await eventually(async () => expect(requestsTo(project).length).toBe(1));
			await agent.succeed(task);
			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
		}
		for (const project of ["default", "alpha"]) {
			const sent = requestsTo(project).map((r) => JSON.stringify(r.json));
			expect(sent).toEqual([expect.stringContaining(`来自 ${project}`)]);
			await eventually(async () =>
				expect((await listed(project))[0]?.last_delivery).toMatchObject({ ok: true }),
			);
		}
	});

	it("限速各算各的：同一秒里两个机器人各发满 5 个（共用一个限速时一共只能发 5 个）", async () => {
		// 时钟不走：上一个用例各发的 1 个还在这一秒的窗口里，各自再发 4 个就到上限。
		const seqs: number[] = [];
		for (const project of ["default", "alpha"]) {
			for (let i = 0; i < 5; i++) seqs.push(await enqueue(project, `${project} 限速 ${i}`));
		}
		await eventually(async () => {
			expect(requestsTo("default").length).toBe(5);
			expect(requestsTo("alpha").length).toBe(5);
		});
		await new Promise((r) => setTimeout(r, 1500));
		expect(requestsTo("default").length).toBe(5);
		expect(requestsTo("alpha").length).toBe(5);
		(cp.clock as ManualClock).advance(1100);
		for (const seq of seqs)
			await eventually(async () => expect(await status(seq)).toBe("delivered"));
	});

	it("删掉默认项目的那个：只丢弃它自己排队的消息；alpha 的排着的消息不动、积压照算，到时间照常发给 alpha 的地址", async () => {
		const later = new Date(cp.clock.now().getTime() + 30_000);
		const own = await enqueue("default", "默认项目排着的", later);
		const theirs = await enqueue("alpha", "alpha 排着的", later);
		expect(await listed("alpha")).toEqual([expect.objectContaining({ backlog: 1 })]);
		expect(await listed("default")).toEqual([expect.objectContaining({ backlog: 1 })]);

		expect(
			(await cp.fetch(`/projects/default/feishu-bots/${BOT}`, { method: "DELETE" })).status,
		).toBe(204);
		expect(await status(own)).toBe("discarded");
		expect(await status(theirs)).toBe("queued");
		expect(await listed("default")).toEqual([]);
		expect(await listed("alpha")).toEqual([expect.objectContaining({ backlog: 1 })]);

		const before = requestsTo("alpha").length;
		(cp.clock as ManualClock).advance(31_000);
		await eventually(async () => expect(await status(theirs)).toBe("delivered"));
		expect(
			requestsTo("alpha")
				.slice(before)
				.map((r) => JSON.stringify(r.json)),
		).toEqual([expect.stringContaining("alpha 排着的")]);
	});
});
