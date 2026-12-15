// 契约路由上的访问检查：平台管理员、Agent 凭据和任务凭据、一个请求读库的次数。
// 共享夹具在 support/access-guard-harness.ts；其余主题见同目录的 access-guard{, -scope, -public, -account}.test.ts（#1026）。
import type { RouteDef } from "@sfly/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { AccessGuard } from "../src/auth/access-guard.js";
import {
	AGENT_CREDENTIAL_ROUTES,
	routeKey,
	TASK_CREDENTIAL_ROUTES,
} from "../src/auth/access-rules.js";
import type { StoredUser } from "../src/auth/access-store.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { requiredScope } from "../src/auth/scopes.js";
import type { ProjectId } from "../src/projects/project-id.js";
import {
	ALPHA,
	BEFORE,
	type Credentials,
	clock,
	DEFAULT,
	guard,
	id,
	login,
	loginOnly,
	OUTSIDE_PROJECT,
	outcome,
	personal,
	RES,
	request,
	resetAccessGuard,
	route,
	run,
	store,
	token,
	USERS,
	unique,
} from "./support/access-guard-harness.js";

describe("契约路由的访问检查", () => {
	beforeEach(resetAccessGuard);

	describe("平台管理员", () => {
		it("在每个项目里都有项目管理员的权限，读写都通过", async () => {
			for (const c of [login(USERS.admin), personal(USERS.admin)]) {
				for (const def of OUTSIDE_PROJECT) {
					if (requiredScope(def) === null) continue;
					// 签发项目令牌只认登录：个人令牌（哪怕是平台管理员的）是 403。
					const expected = loginOnly(def) && "authorization" in c ? 403 : "ok";
					expect(outcome(await run(def, c, "alpha")), routeKey(def)).toBe(expected);
				}
			}
		});

		it("在自己不是成员的项目里的写操作留记录（谁、什么时候、哪个接口、作用在哪个资源上），读不记", async () => {
			clock.set("2026-06-02T03:04:05.000Z");
			await run(route("GET /orchestrations/:id"), login(USERS.admin), "alpha");
			await run(route("GET /projects/:project/orchestrations"), login(USERS.admin));
			expect(store.adminWrites).toEqual([]);

			await run(route("POST /orchestrations/:id/versions"), login(USERS.admin), "alpha");
			await run(
				route("POST /orchestrations/:id/runs"),
				personal(USERS.admin, { name: "运维令牌" }),
			);
			await run(route("POST /projects/:project/feishu-bots"), login(USERS.admin));
			await run(route("POST /projects/:project/packages"), login(USERS.admin));
			expect(store.adminWrites).toEqual([
				{
					projectId: ALPHA,
					userId: USERS.admin.id,
					at: new Date("2026-06-02T03:04:05.000Z"),
					route: "POST /orchestrations/:id/versions",
					resourceKind: "scenario",
					resourceId: RES.scenario.alpha,
					tokenName: null,
					memberRole: null,
				},
				{
					projectId: DEFAULT,
					userId: USERS.admin.id,
					at: new Date("2026-06-02T03:04:05.000Z"),
					route: "POST /orchestrations/:id/runs",
					// 和 resourceId 说的是同一个资源：请求定位到的场景（新建出来的运行不在这里）。
					resourceKind: "scenario",
					resourceId: RES.scenario.default,
					tokenName: "运维令牌",
					memberRole: null,
				},
				expect.objectContaining({
					route: "POST /projects/:project/feishu-bots",
					resourceKind: "feishu_bot",
					resourceId: null,
				}),
				expect.objectContaining({
					route: "POST /projects/:project/packages",
					resourceKind: "package",
					resourceId: null,
				}),
			]);
		});

		it("是成员、角色本来就有这个范围的写不记；被拒绝的请求不记，别的用户（项目管理员）的写也不记", async () => {
			const editor = login(USERS.adminEditor);
			const boss = login(USERS.adminBoss);
			await run(route("POST /orchestrations/:id/versions"), editor);
			await run(route("POST /orchestrations/:id/runs"), editor);
			await run(route("POST /projects/:project/feishu-bots"), boss);
			await run(route("POST /projects/:project/packages"), boss);
			expect(store.adminWrites).toEqual([]);
			await run(route("POST /projects/:project/feishu-bots"), login(USERS.boss));
			await run(route("PUT /tasks/:id/artifacts/*"), login(USERS.admin), "alpha");
			expect(store.adminWrites).toEqual([]);
		});

		it("是成员、但这次写要靠平台管理员的权限（角色没有这个范围）：照样留记录，读不记", async () => {
			const readOnly = login(USERS.adminMember);
			const editor = login(USERS.adminEditor);
			await run(route("GET /projects/:project/orchestrations"), readOnly);
			// 只读成员写场景、编辑者管理飞书机器人：都超出了他们作为成员的角色。
			expect(outcome(await run(route("POST /orchestrations/:id/versions"), readOnly))).toBe("ok");
			expect(outcome(await run(route("POST /projects/:project/feishu-bots"), editor))).toBe("ok");
			expect(store.adminWrites.map((w) => [w.userId, w.route])).toEqual([
				[USERS.adminMember.id, "POST /orchestrations/:id/versions"],
				[USERS.adminEditor.id, "POST /projects/:project/feishu-bots"],
			]);
			// 记着他当时作为成员的角色：和「不是成员」（空）区分开。
			expect(store.adminWrites.map((w) => w.memberRole)).toEqual(["read_only", "editor"]);
		});

		it("项目不存在：404；管理员停用之后的凭据 401", async () => {
			const missing = request(route("GET /projects/:project/orchestrations"), login(USERS.admin));
			const result = await guard.check({ ...missing, params: { project: "x" } });
			expect(outcome(result)).toBe(404); // 路径里的项目 x 不存在
			const disabled = { ...USERS.admin, disabledAt: BEFORE };
			expect(
				outcome(await run(route("GET /projects/:project/orchestrations"), login(disabled))),
			).toBe(401);
		});
	});

	describe("Agent 凭据和任务凭据：显式的接口清单，不走范围表", () => {
		const agent = (project: ProjectId, name: string) => {
			const secret = unique("sfly_agt");
			store.agentCredentials.set(hashCredential(secret), {
				kind: "agent",
				projectId: project,
				agentName: name,
				user: null,
				revokedAt: null,
			});
			return { authorization: `Bearer ${secret}` };
		};
		const taskCredential = (project: ProjectId) =>
			token({ kind: "task", projectId: project, name: "任务凭据" });
		const archive = route("GET /projects/:project/packages/:name/versions/:version/archive");
		const upload = route("PUT /tasks/:id/artifacts/*");
		const download = route("GET /tasks/:id/artifacts/*");

		it("清单之外的每个接口都是 403（从契约生成）", async () => {
			for (const def of OUTSIDE_PROJECT) {
				const key = routeKey(def);
				const agentOk = key in AGENT_CREDENTIAL_ROUTES;
				const taskOk = key in TASK_CREDENTIAL_ROUTES;
				const forAgent = outcome(await run(def, agent(DEFAULT, "agent-a")));
				const forTask = outcome(await run(def, taskCredential(DEFAULT)));
				if (!agentOk) expect(forAgent, `Agent 凭据：${key}`).toBe(403);
				if (!taskOk) expect(forTask, `任务凭据：${key}`).toBe(403);
			}
		});

		it("清单之外的接口 403 不取决于资源存不存在、在哪个项目里：存在的、别的项目的、不存在的、ID 写得不对的，都是同一个 403", async () => {
			const cancel = route("POST /runs/:id/cancel");
			for (const c of [agent(DEFAULT, "agent-a"), agent(ALPHA, "agent-a"), taskCredential(ALPHA)]) {
				for (const runId of [RES.run.default, RES.run.alpha, id(999), "not-a-uuid"]) {
					const result = await guard.check({ ...request(cancel, c), params: { id: runId } });
					expect(result, `${runId}`).toMatchObject({ ok: false, status: 403, code: "forbidden" });
				}
			}
		});

		it("清单是这三个接口：Agent 凭据下载节点包归档、上传产物；任务凭据下载产物", () => {
			expect(Object.keys(AGENT_CREDENTIAL_ROUTES).sort()).toEqual([
				"GET /projects/:project/packages/:name/versions/:version/archive",
				"PUT /tasks/:id/artifacts/*",
			]);
			expect(Object.keys(TASK_CREDENTIAL_ROUTES)).toEqual(["GET /tasks/:id/artifacts/*"]);
		});

		it("下载节点包归档：本项目和公共项目的包可以，别的项目的 404", async () => {
			const cred = agent(DEFAULT, "agent-a");
			expect(outcome(await run(archive, cred))).toBe("ok");
			expect(outcome(await run(archive, agent(ALPHA, "agent-b")))).toBe(404);
			// #488 把路径改成 /projects/:project/…：清单的键跟着改，项目取路径里的。
			const inProject: RouteDef = {
				...archive,
				path: "/projects/:project/packages/:name/versions/:version/archive",
			};
			const projectGuard = new AccessGuard({
				store,
				clock,
				agentRoutes: { [routeKey(inProject)]: "package_archive" },
			});
			const at = (project: string, c: Credentials) =>
				projectGuard.check({
					route: inProject,
					params: { project, name: "n", version: "1" },
					...c,
				});
			expect(outcome(await at("public", cred))).toBe("ok");
			expect(outcome(await at("default", cred))).toBe("ok");
			expect(outcome(await at("alpha", cred))).toBe(404);
		});

		it("上传产物：只能传给派给这台 Agent 的任务；别的 Agent 的任务、别的项目的任务、不存在的任务都是 404", async () => {
			const mine = agent(DEFAULT, "agent-a");
			const result = await guard.check({
				...request(upload, mine),
				params: { id: RES.task.mine, "*": "a.txt" },
			});
			expect(result).toMatchObject({
				ok: true,
				access: { credential: "agent", name: "agent-a", userId: null },
			});
			for (const taskId of [RES.task.default, RES.task.alpha, id(999), "not-a-uuid"]) {
				const denied = await guard.check({
					...request(upload, mine),
					params: { id: taskId, "*": "a.txt" },
				});
				expect(outcome(denied), taskId).toBe(404);
			}
			// 同名的 Agent 在别的项目里：任务的项目不是它的项目。
			const sameNameElsewhere = agent(ALPHA, "agent-a");
			const other = await guard.check({
				...request(upload, sameNameElsewhere),
				params: { id: RES.task.mine, "*": "a" },
			});
			expect(outcome(other)).toBe(404);
		});

		it("任务凭据：只能下载本项目的任务的产物，读本项目任务的日志、动作被拒绝（403）", async () => {
			const cred = taskCredential(DEFAULT);
			expect(outcome(await run(download, cred))).toBe("ok");
			expect(outcome(await run(download, cred, "alpha"))).toBe(404);
			expect(outcome(await run(route("GET /tasks/:id/logs"), cred))).toBe(403);
			expect(outcome(await run(route("GET /tasks/:id/actions"), cred))).toBe(403);
			expect(outcome(await run(route("GET /tasks/:id/artifacts"), cred))).toBe(403);
			expect(outcome(await run(upload, cred))).toBe(403);
		});

		it("开发 Agent 的凭据记在编辑者名下：所属用户被停用，它立即失效（401）；按台签发的没有用户，不受影响", async () => {
			const devAgent = (user: StoredUser, name = "dev-xiaoming-laptop") => {
				const secret = unique("sfly_agt");
				store.agentCredentials.set(hashCredential(secret), {
					kind: "agent",
					projectId: DEFAULT,
					agentName: name,
					user,
					revokedAt: null,
				});
				return { authorization: `Bearer ${secret}` };
			};
			const active = devAgent(USERS.editor);
			expect(outcome(await run(archive, active))).toBe("ok");
			const disabled = devAgent({ ...USERS.editor, disabledAt: BEFORE });
			expect(outcome(await run(archive, disabled))).toBe(401);
			expect(outcome(await run(download, disabled))).toBe(401);
			// 没有用户的（管理员签发的、按台的）不看用户。
			expect(outcome(await run(archive, agent(DEFAULT, "agent-a")))).toBe("ok");
		});

		it("吊销了的 Agent 凭据是 401", async () => {
			store.agentCredentials.set(hashCredential("revoked-agent"), {
				kind: "agent",
				projectId: DEFAULT,
				agentName: "agent-a",
				user: null,
				revokedAt: BEFORE,
			});
			expect(outcome(await run(archive, { authorization: "Bearer revoked-agent" }))).toBe(401);
		});
	});

	it("处理一个请求读库的次数固定，不随请求变多：登录一次、令牌先查令牌表再查 Agent 凭据表（最多两次），成员一次，项目最多一次", async () => {
		// 令牌：查令牌表命中一次，成员一次，场景所在的项目一次。
		store.reads = 0;
		await run(route("GET /orchestrations/:id"), personal(USERS.editor));
		expect(store.reads).toBe(3);
		// 登录 Cookie：只查登录表（不查令牌表），成员一次。
		store.reads = 0;
		await run(route("GET /projects/:project/orchestrations"), login(USERS.editor));
		expect(store.reads).toBe(2);
		// 库里没有的 Bearer、共享令牌、Agent 凭据：令牌表没有，再查 Agent 凭据表，一共两次凭据查询。
		store.reads = 0;
		await run(route("GET /projects/:project/orchestrations"), { authorization: "Bearer nobody" });
		expect(store.reads).toBe(2);
		// Agent 上传产物：两次凭据查询，加任务的归属一次（任务所在的项目和派给了哪台 Agent 是同一行，不查两遍）。
		const secret = "sfly_agt_reads";
		store.agentCredentials.set(hashCredential(secret), {
			kind: "agent",
			projectId: DEFAULT,
			agentName: "agent-a",
			user: null,
			revokedAt: null,
		});
		store.reads = 0;
		const upload = await guard.check({
			...request(route("PUT /tasks/:id/artifacts/*"), { authorization: `Bearer ${secret}` }),
			params: { id: RES.task.mine, "*": "a.txt" },
		});
		expect(outcome(upload)).toBe("ok");
		expect(store.reads).toBe(3);
	});
});
