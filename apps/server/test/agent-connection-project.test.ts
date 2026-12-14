// 连接的项目（ADR 0029「迁移与过渡」，规格 #492，#502）：
// - Agent 按项目 + 名字认：两个项目的凭据连同一个名字，各自登记在自己的项目里、各是一台，谁也不顶掉谁；连接记下它的项目，
//   派发以连接的项目为准；
// - 连接的一方对这个项目里的这个名字没有有效凭据时，「还没有登记」「这个名字有 Agent 凭据」是同一个回应、同一句话；
//   别的项目里同名的 Agent（在不在线、停没停用）不影响这次连接，也不出现在回应里。
// 真实控制面和数据库，假 Agent 走真实的 gRPC。
import { ConnectError } from "@connectrpc/connect";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { notRegisteredHere } from "../src/agents/agent-auth.js";
import { DEFAULT_PROJECT, type ProjectId } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const ALPHA = "alpha" as ProjectId;

describe("连接的项目", () => {
	let cp: TestControlPlane;
	let db: pg.Client;
	let accounts: TestAccounts | undefined;
	const agents: FakeAgent[] = [];

	const start = async (options: NonNullable<Parameters<typeof startTestControlPlane>[0]> = {}) => {
		cp = await startTestControlPlane(options);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		accounts = new TestAccounts(cp.database.url);
		await accounts.project("alpha");
	};
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		await db?.end();
		await accounts?.close();
		accounts = undefined;
		await cp?.close();
	});

	const connect = async (name: string, token?: string) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, {
			name,
			...(token === undefined ? {} : { token }),
		});
		agents.push(agent);
		return agent;
	};
	/** 连一次又断开（把这个名字登记在这个凭据的项目里）。 */
	const registerAndLeave = async (name: string, token: string) => {
		const agent = await connect(name, token);
		await agent.disconnect();
		agents.splice(agents.indexOf(agent), 1);
		await eventually(async () => expect((await row(name))?.status).toBe("offline"));
	};
	const issue = async (project: ProjectId, name: string) =>
		(await cp.current.agentCredentials.issue(project, name)).token;
	/** 这个名字的登记（`project` 不给时只能有一条，两个项目各有一条时要给项目）。 */
	const row = async (name: string, project?: ProjectId) => {
		const { rows } = await db.query(
			"select project_id, status, disabled_at from agents where name = $1 and ($2::text is null or project_id = $2)",
			[name, project ?? null],
		);
		expect(rows.length, `${name} 的登记`).toBeLessThanOrEqual(1);
		return rows[0] as { project_id: string; status: string; disabled_at: Date | null } | undefined;
	};
	const alphaCredential = (name: string) => issue(ALPHA, name);
	/** 被拒绝的连接：gRPC 状态和说明（说明里的名字换成 NAME，好互相比较）。 */
	const refusal = async (name: string, token?: string) => {
		const error = await connect(name, token).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error, `${name} 应该被拒绝`).toBeInstanceOf(ConnectError);
		const refused = error as ConnectError;
		return { code: refused.code, message: refused.rawMessage.split(name).join("NAME") };
	};
	/** 项目管理员的个人令牌：停用、恢复 Agent 要凭据。 */
	const adminHeaders = async (): Promise<Record<string, string>> => {
		const id = await (accounts as TestAccounts).user("boss");
		await (accounts as TestAccounts).member("default", id, "project_admin");
		return bearer(await (accounts as TestAccounts).personalToken(id));
	};

	it("两个项目的凭据同时连同一个还没登记过的名字，反复做：两条都连上，各自登记在自己的项目里、都在线，后到的不顶掉先到的（#502）", async () => {
		await start();
		for (let round = 0; round < 10; round++) {
			const name = `race-${round}`;
			const [mine, theirs] = await Promise.all([issue(DEFAULT_PROJECT, name), issue(ALPHA, name)]);
			const [a, b] = await Promise.all([connect(name, mine), connect(name, theirs)]);
			for (const project of [DEFAULT_PROJECT, ALPHA]) {
				expect((await row(name, project))?.status, `第 ${round} 轮 ${project}`).toBe("online");
			}
			// 两条连接都还活着：后到的没有顶掉先到的（顶掉时控制面关闭旧连接的流）。
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect([a.ended, b.ended], `第 ${round} 轮`).toEqual([false, false]);
		}
	}, 60_000);

	it("派发以连接的项目为准：登记记录被改成默认项目、连接却是项目 alpha 的凭据连的，默认项目的运行不派给它（任务等默认项目里的这台，#502）", async () => {
		await start();
		await publishPackage(cp, "stub", "1.0.0", { echo: [] });
		const api = new ApiClient(cp);
		const agent = await connect("agent-a", await issue(ALPHA, "agent-a"));
		expect((await row("agent-a"))?.project_id).toBe("alpha");
		// 坏数据：产品没有改 Agent 登记项目的路径，这是升级前竞争留下的状态（#502），写不出来，故意不走接口。
		await db.query("update agents set project_id = 'default' where name = 'agent-a'");
		const id = await api.orchestrationWith({
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "a", kind: "package", package: "stub", node: "echo" },
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			packages: { stub: "1.0.0" },
		});
		const runId = await api.triggerOk(id);
		// 任务派给默认项目里的 agent-a（项目 + 名字）：alpha 的连接不是它，派发找不到在线的那台，任务留在队里
		// （排队超时按环境错误失败；控制面重启时按配置错误失败，`foreign-agent-tasks.ts`）。
		await agent.expectNoAssign(300);
		expect((await api.node(runId, "a")).status).toBe("queued");
	});

	/** 没有有效凭据时统一的回应（说明里的名字换成了 NAME）。 */
	const SAME = { code: 16, message: notRegisteredHere("NAME") };

	it("三种情况同一个回应：连接的一方对这个名字所在的项目没有有效凭据时，还没有登记、登记在别的项目、在别的项目里被停用、这个名字有 Agent 凭据，说法一样（状态和说明都一样）", async () => {
		await start();
		// 登记在 alpha 的两台（一台停用了）、登记在默认项目并签发过 Agent 凭据的一台。
		await registerAndLeave("in-alpha", await issue(ALPHA, "in-alpha"));
		await registerAndLeave("off-alpha", await issue(ALPHA, "off-alpha"));
		await db.query("update agents set disabled_at = now() where name = 'off-alpha'");
		await registerAndLeave("has-cred", await issue(DEFAULT_PROJECT, "has-cred"));

		const cells: Record<string, { code: number; message: string }> = {};
		for (const [how, token] of [
			["没有凭据", ""],
			["不认识的旧令牌", "stale-token"],
		] as const) {
			for (const name of ["fresh", "in-alpha", "off-alpha", "has-cred"]) {
				cells[`${how} × ${name}`] = await refusal(name, token);
			}
		}
		for (const [cell, outcome] of Object.entries(cells)) {
			expect(outcome, cell).toEqual(SAME);
		}
		expect(Object.keys(cells).length).toBeGreaterThanOrEqual(8);
	}, 60_000);

	describe("别的项目里同名的 Agent 是另一台（#502）", () => {
		it("带着这个项目的有效 Agent 凭据：别的项目里登记过这个名字（在线、离线、停用、共享令牌连的都一样）也照常连上，登记在自己的项目里，别的项目的登记不变", async () => {
			await start({ agentToken: "s3cret" });
			await registerAndLeave("in-alpha", await issue(ALPHA, "in-alpha"));
			await registerAndLeave("off-alpha", await issue(ALPHA, "off-alpha"));
			await db.query("update agents set disabled_at = now() where name = 'off-alpha'");
			const online = await connect("live-alpha", await issue(ALPHA, "live-alpha"));
			await connect("by-shared", "s3cret").then((agent) => agent.disconnect());
			for (const name of ["in-alpha", "off-alpha", "live-alpha"]) {
				await connect(name, await issue(DEFAULT_PROJECT, name));
				expect((await row(name, DEFAULT_PROJECT))?.status, name).toBe("online");
			}
			await connect("by-shared", await issue(ALPHA, "by-shared"));
			expect((await row("by-shared", ALPHA))?.status).toBe("online");
			expect((await row("off-alpha", ALPHA))?.disabled_at).not.toBeNull();
			expect((await row("off-alpha", DEFAULT_PROJECT))?.disabled_at).toBeNull();
			expect((await row("by-shared", DEFAULT_PROJECT))?.status).toBe("offline");
			expect(online.ended).toBe(false);
		}, 60_000);

		it("共享令牌（默认项目的旧方式）连一个只在别的项目里登记过的名字：登记成默认项目里的一台；凭据的名字和 Hello 的对不上照旧拒绝", async () => {
			await start({ agentToken: "s3cret" });
			await registerAndLeave("taken", await issue(ALPHA, "taken"));
			// 没有凭据：默认项目里没有登记过这个名字，和还没有登记一样。
			expect(await refusal("taken", "")).toMatchObject({ code: 16 });
			await connect("taken", "s3cret");
			expect((await row("taken", DEFAULT_PROJECT))?.status).toBe("online");
			expect((await row("taken", ALPHA))?.status).toBe("offline");
			const mismatch = await refusal("taken", await issue(ALPHA, "other-name"));
			expect(mismatch.code).toBe(7);
			expect(mismatch.message).toContain("other-name");
		}, 60_000);
	});

	it("配了共享令牌的部署：共享令牌连默认项目里有 Agent 凭据的名字，是这一句话", async () => {
		await start({ agentToken: "s3cret" });
		await registerAndLeave("has-cred", await issue(DEFAULT_PROJECT, "has-cred"));
		expect(await refusal("has-cred", "s3cret")).toEqual(SAME);
	}, 60_000);

	it("只看这个项目里的 Agent 凭据：别的项目为同一个名字签发了凭据，不能让默认项目里用旧方式连着的那台连不上", async () => {
		await start({ agentToken: "s3cret" });
		await connect("legacy-1", "s3cret");
		await alphaCredential("legacy-1");
		// 默认项目里这个名字没有 Agent 凭据：共享令牌照旧能重连（顶掉旧连接）。
		await connect("legacy-1", "s3cret");
		expect((await row("legacy-1"))?.project_id).toBe("default");
		// 默认项目为它签发了凭据之后才只认凭据。
		await issue(DEFAULT_PROJECT, "legacy-1");
		expect((await refusal("legacy-1", "s3cret")).message).toBe(SAME.message);
	}, 60_000);

	it("只看这个项目里的停用：别的项目里被停用的同名 Agent 不影响这个项目的这台；自己项目里被停用的才说已被停用", async () => {
		await start();
		await registerAndLeave("off-alpha", await issue(ALPHA, "off-alpha"));
		await registerAndLeave("off-default", await issue(DEFAULT_PROJECT, "off-default"));
		await db.query("update agents set disabled_at = now() where name = 'off-alpha'");
		expect(
			(
				await cp.fetch("/projects/default/agents/off-default/disable", {
					method: "POST",
					headers: await adminHeaders(),
				})
			).status,
		).toBe(204);
		// 默认项目的凭据连 alpha 里被停用的名字：是默认项目里的另一台，照常连上。
		await connect("off-alpha", await issue(DEFAULT_PROJECT, "off-alpha"));
		expect((await row("off-alpha", DEFAULT_PROJECT))?.status).toBe("online");
		// 自己项目里被停用的：说明被停用。
		const own = await refusal("off-default", await issue(DEFAULT_PROJECT, "off-default"));
		expect(own.message).toMatch(/已被停用/);
	}, 60_000);
});
