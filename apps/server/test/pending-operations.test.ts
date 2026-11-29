// 待批准的操作（#496，ADR 0029「助手会话」）：会话令牌改勾选以外的场景时不执行，存成一条待批准的操作（202）；有权限的人批准之后，
// 控制面以批准人的身份把原请求重新走一遍同一条路由，结果记在操作上；拒绝不执行；会话结束失效。值都是假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import type { PendingOperationAccepted, PendingOperationView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bearer, TestAccounts } from "./support/credentials.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const JSON_HEADERS = { "content-type": "application/json" };

const document = (host = "a") => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", default: host }] },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "${{ params.host }}" },
		},
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

describe("待批准的操作（#496）", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	/** 发起人（会话的发起人，编辑者）。 */
	let editor: string;
	/** 批准人：另一个编辑者。 */
	let approver: string;
	let approverToken: string;
	let readerToken: string;
	/** 另一个项目（beta）的项目管理员：只是 beta 的成员。 */
	let betaToken: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		editor = await accounts.user("ops_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		approver = await accounts.user("ops_approver", { displayName: "小审" });
		await accounts.member("default", approver, "editor");
		approverToken = await accounts.personalToken(approver);
		const reader = await accounts.user("ops_reader", { displayName: "只读" });
		await accounts.member("default", reader, "read_only");
		readerToken = await accounts.personalToken(reader);
		await accounts.project("beta");
		const beta = await accounts.user("ops_beta", { displayName: "乙" });
		await accounts.member("beta", beta, "project_admin");
		betaToken = await accounts.personalToken(beta);
	}, 60_000);

	afterAll(async () => {
		await db?.end();
		await accounts?.close();
		await cp?.close();
	});

	beforeEach(async () => {
		await db.query("delete from sessions");
		await accounts.member("default", editor, "editor");
	});

	const send = (method: string, path: string, credential: Record<string, string>, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: { ...(body === undefined ? {} : JSON_HEADERS), ...credential },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	/** 平台管理员（测试控制面默认的用户）在 `project` 里建一个场景并保存第 1 版。 */
	async function scenarioIn(project = "default", name = "巡检"): Promise<string> {
		const created = await json<{ id: string }>(
			await cp.fetch(`/projects/${project}/orchestrations`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ name }),
			}),
			201,
		);
		await json(
			await cp.fetch(`/orchestrations/${created.id}/versions`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ document: document(), base_version: 0 }),
			}),
			201,
		);
		return created.id;
	}
	/** 编辑者建一个会话（不经接口，没有勾选）和它的会话令牌。 */
	const sessionWithToken = async (title = "改巡检节点") => {
		const sessionId = await accounts.session(editor, "default", { title });
		const token = bearer(
			await accounts.sessionTokenIn(sessionId, editor, "default", {
				name: `会话：${title}`,
				scopes: ["read", "run", "edit", "session_build"],
			}),
		);
		return { sessionId, token };
	};
	const save = (credential: Record<string, string>, id: string, base: number, host = "b") =>
		send("POST", `/orchestrations/${id}/versions`, credential, {
			document: document(host),
			base_version: base,
		});
	/** 会话令牌越权保存：202，返回操作。 */
	const submitSave = async (token: Record<string, string>, id: string, base = 1, host = "b") =>
		(await json<PendingOperationAccepted>(await save(token, id, base, host), 202))
			.pending_operation;
	const decide = (
		verb: "approve" | "reject",
		sessionId: string,
		operationId: string,
		credential: Record<string, string>,
	) => send("POST", `/sessions/${sessionId}/operations/${operationId}/${verb}`, credential);
	const head = async (id: string) =>
		(
			await db.query<{ head_version: number }>(
				"select head_version from orchestrations where id = $1",
				[id],
			)
		).rows[0]?.head_version;
	const operationRows = async () =>
		(await db.query<{ status: string }>("select status from pending_operations")).rows;
	const sessionEvents = async (sessionId: string) =>
		(
			await db.query<{ type: string; payload: Record<string, unknown> }>(
				"select type, payload from session_events where session_id = $1 order by seq",
				[sessionId],
			)
		).rows;

	it("越权保存：202 和操作、不执行；同一个请求再发一次是同一条；批准之后以批准人的身份执行：版本的「谁」是批准人、「经」是会话，成果清单里有", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const first = await submitSave(token, id);
		expect(first).toMatchObject({
			kind: "scenario",
			status: "pending",
			method: "POST",
			path: `/orchestrations/${id}/versions`,
			requested_by: "小编",
			session_id: sessionId,
		});
		expect(first.reason).toContain("请在会话页勾选这个场景");
		expect((await submitSave(token, id)).id).toBe(first.id);
		expect(await operationRows()).toEqual([{ status: "pending" }]);
		expect(await head(id)).toBe(1);

		const done = await json<PendingOperationView>(
			await decide("approve", sessionId, first.id, bearer(approverToken)),
			200,
		);
		expect(done).toMatchObject({ status: "succeeded", decided_by: "小审", outcome: null });
		expect(done.result?.status).toBe(201);
		expect(await head(id)).toBe(2);
		const version = await db.query(
			`select author, author_user_id, author_token, session_id from orchestration_versions
			where orchestration_id = $1 and number = 2`,
			[id],
		);
		expect(version.rows).toEqual([
			{
				author: "小审",
				author_user_id: approver,
				author_token: "会话：改巡检节点",
				session_id: sessionId,
			},
		]);
		const events = await sessionEvents(sessionId);
		expect(
			events
				.filter((e) => e.type === "operation")
				.map((e) => [e.payload.status, e.payload.operation_id]),
		).toEqual([
			["pending", first.id],
			["succeeded", first.id],
		]);
		// 成果清单（会话的平台记录）里有这个版本。
		expect(events.filter((e) => e.type === "platform").map((e) => e.payload)).toEqual([
			expect.objectContaining({ kind: "scenario_version", scenario_id: id, version: 2 }),
		]);
		const listed = await json<{ operations: PendingOperationView[] }>(
			await send("GET", `/sessions/${sessionId}/operations`, token),
			200,
		);
		expect(listed.operations.map((o) => [o.id, o.status])).toEqual([[first.id, "succeeded"]]);
	});

	it("改设置、运行预设的建和改也一样；拒绝之后不执行，再批准是 409", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const patched = await json<PendingOperationAccepted>(
			await send("PATCH", `/orchestrations/${id}`, token, { description: "改说明" }),
			202,
		);
		const preset = await json<PendingOperationAccepted>(
			await send("POST", `/orchestrations/${id}/presets`, token, {
				name: "测试环境",
				params: [{ name: "host", value: "c" }],
			}),
			202,
		);
		const rejected = await json<PendingOperationView>(
			await decide("reject", sessionId, patched.pending_operation.id, bearer(approverToken)),
			200,
		);
		expect(rejected).toMatchObject({ status: "rejected", decided_by: "小审", result: null });
		const again = await json<ErrorBody>(
			await decide("approve", sessionId, patched.pending_operation.id, bearer(approverToken)),
			409,
		);
		expect(again.error.code).toBe("operation_not_pending");
		const description = await db.query("select description from orchestrations where id = $1", [
			id,
		]);
		expect(description.rows).toEqual([{ description: "" }]);
		const created = await json<PendingOperationView>(
			await decide("approve", sessionId, preset.pending_operation.id, bearer(approverToken)),
			200,
		);
		expect(created.result?.status).toBe(201);
		const presets = await db.query("select name from run_presets where orchestration_id = $1", [
			id,
		]);
		expect(presets.rows).toEqual([{ name: "测试环境" }]);
	});

	it("不可以批准的越权（删除、归档不是会话建的东西，会话的写）：直接 403，不产生操作", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		await json(await send("POST", `/orchestrations/${id}/archive`, token), 403);
		await json(await send("PUT", `/sessions/${sessionId}/grants`, token, { scenarios: [id] }), 403);
		await json(await send("POST", "/projects/default/sessions", token, { text: "再开一个" }), 403);
		expect(await operationRows()).toEqual([]);
	});

	it("会话令牌调批准、拒绝接口被拒绝：自己的操作也不行", async () => {
		const { sessionId, token } = await sessionWithToken();
		const op = await submitSave(token, await scenarioIn());
		await json(await decide("approve", sessionId, op.id, token), 403);
		await json(await decide("reject", sessionId, op.id, token), 403);
		expect(await operationRows()).toEqual([{ status: "pending" }]);
	});

	it("原请求已经过时（批准之前别人存了新版本）：记为失败、带原因，不覆盖", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const op = await submitSave(token, id, 1, "会话的改动");
		await json(await save({}, id, 1, "别人的改动"), 201);
		const done = await json<PendingOperationView>(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			200,
		);
		expect(done.status).toBe("failed");
		expect(done.result?.status).toBe(409);
		expect(done.outcome).toBeTruthy();
		expect(await head(id)).toBe(2);
		const latest = await db.query(
			"select document from orchestration_versions where orchestration_id = $1 and number = 2",
			[id],
		);
		expect(JSON.stringify(latest.rows)).toContain("别人的改动");
	});

	it("控制面重启之后，没处理的操作还在，批准照常工作；执行中途退出的记失败、结果未知", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const op = await submitSave(token, id);
		const other = await json<PendingOperationAccepted>(
			await send("PATCH", `/orchestrations/${id}`, token, { description: "改" }),
			202,
		);
		// 假装上次批准了 `other`、执行到一半控制面退出了。
		await db.query("update pending_operations set status = 'executing' where id = $1", [
			other.pending_operation.id,
		]);
		await cp.restart();
		const stuck = await json<PendingOperationView>(
			await send("GET", `/sessions/${sessionId}/operations/${other.pending_operation.id}`, token),
			200,
		);
		expect(stuck.status).toBe("failed");
		expect(stuck.outcome).toContain("结果未知");
		const done = await json<PendingOperationView>(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			200,
		);
		expect(done.status).toBe("succeeded");
		expect(await head(id)).toBe(2);
	});

	it("批准人自己没有「编辑」不能批准（403，操作不变）；发起人在批准之前被降级，操作作废", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const op = await submitSave(token, id);
		const refused = await json<ErrorBody>(
			await decide("approve", sessionId, op.id, bearer(readerToken)),
			403,
		);
		expect(refused.error.message).toContain("编辑");
		expect(await operationRows()).toEqual([{ status: "pending" }]);
		await accounts.member("default", editor, "read_only");
		const lost = await json<ErrorBody>(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			409,
		);
		expect(lost.error.code).toBe("operation_void");
		expect(lost.error.message).toContain("作废");
		expect(await operationRows()).toEqual([{ status: "void" }]);
		expect(await head(id)).toBe(1);
	});

	it("同一个会话待批准的最多 20 条：第 21 条不同的请求 409，相同的照样拿回已有的", async () => {
		const { token } = await sessionWithToken();
		const id = await scenarioIn();
		const ids: string[] = [];
		for (let i = 0; i < 20; i++) ids.push((await submitSave(token, id, 1, `h${i}`)).id);
		expect(new Set(ids).size).toBe(20);
		const full = await json<ErrorBody>(await save(token, id, 1, "h20"), 409);
		expect(full.error.code).toBe("pending_operations_full");
		expect((await submitSave(token, id, 1, "h3")).id).toBe(ids[3]);
	});

	it("另一个项目的成员看不到、批准不了；项目的列表只有本项目的", async () => {
		const { sessionId, token } = await sessionWithToken();
		const op = await submitSave(token, await scenarioIn());
		const beta = bearer(betaToken);
		await json(await send("GET", `/sessions/${sessionId}/operations`, beta), 404);
		await json(await send("GET", `/sessions/${sessionId}/operations/${op.id}`, beta), 404);
		await json(await decide("approve", sessionId, op.id, beta), 404);
		await json(await decide("reject", sessionId, op.id, beta), 404);
		const betaList = await json<{ operations: unknown[] }>(
			await send("GET", "/projects/beta/pending-operations", beta),
			200,
		);
		expect(betaList.operations).toEqual([]);
		const mine = await json<{ operations: PendingOperationView[] }>(
			await send(
				"GET",
				"/projects/default/pending-operations?status=pending",
				bearer(approverToken),
			),
			200,
		);
		expect(mine.operations.map((o) => o.id)).toEqual([op.id]);
		expect(await operationRows()).toEqual([{ status: "pending" }]);
	});

	it("会话结束：没处理的失效，不能再批准", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const op = await submitSave(token, id);
		// 结束会话（`POST /sessions/:id/end` 要配了助手服务；这里直接调同一个落库的地方）。
		expect(await cp.current.sessions.end(sessionId, "小审")).toMatchObject({ ended: true });
		expect(await operationRows()).toEqual([{ status: "expired" }]);
		const late = await json<ErrorBody>(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			409,
		);
		expect(late.error.code).toBe("operation_not_pending");
		expect(await head(id)).toBe(1);
	});

	it("存下的请求在批准之前被改过：哈希对不上，不执行", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const op = await submitSave(token, id);
		await db.query(
			`update pending_operations set body = jsonb_set(body, '{base_version}', '7') where id = $1`,
			[op.id],
		);
		const done = await json<PendingOperationView>(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			200,
		);
		expect(done.status).toBe("failed");
		expect(done.outcome).toContain("不一致");
		expect(done.result).toBeNull();
		expect(await head(id)).toBe(1);
	});

	describe("批准执行的票据：只能在控制面里造出来", () => {
		const grantFor = async (userId: string, sessionId: string, scenarioId: string) => {
			const [user] = (
				await db.query<{ id: string; displayName: string; isPlatformAdmin: boolean }>(
					`select id, display_name as "displayName", is_platform_admin as "isPlatformAdmin" from users where id = $1`,
					[userId],
				)
			).rows;
			if (!user) throw new Error("没有这个用户");
			return {
				user: { ...user, disabledAt: null },
				sessionId,
				project: "default" as never,
				tokenName: "会话：票据",
				route: "POST /orchestrations/:id/versions",
				params: { id: scenarioId },
			};
		};

		it("外面带来的票据认不出（401），什么也不写；没有别的凭据时也一样", async () => {
			const id = await scenarioIn();
			for (const ticket of ["x", "a".repeat(43), "Bearer x"]) {
				const res = await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: { ...JSON_HEADERS, "x-sfly-approval": ticket },
					body: JSON.stringify({ document: document("伪造"), base_version: 1 }),
				});
				expect(res.status).toBe(401);
			}
			expect(await head(id)).toBe(1);
		});

		it("票据只能用一次、只认说好的接口和路径参数", async () => {
			const { sessionId } = await sessionWithToken();
			const id = await scenarioIn();
			const otherScenario = await scenarioIn("default", "另一个");
			const post = (ticket: string, scenarioId: string) =>
				cp.fetch(`/orchestrations/${scenarioId}/versions`, {
					method: "POST",
					headers: { ...JSON_HEADERS, "x-sfly-approval": ticket },
					body: JSON.stringify({ document: document("票据"), base_version: 1 }),
				});
			const ticket = cp.current.approvals.issue(await grantFor(approver, sessionId, id));
			// 用在别的场景上：401，票据也作废了。
			expect((await post(ticket, otherScenario)).status).toBe(401);
			expect((await post(ticket, id)).status).toBe(401);
			const fresh = cp.current.approvals.issue(await grantFor(approver, sessionId, id));
			expect((await post(fresh, id)).status).toBe(201);
			expect((await post(fresh, id)).status).toBe(401);
			expect(await head(otherScenario)).toBe(1);
			expect(await head(id)).toBe(2);
		});

		it("按批准人此刻的范围：被降为只读、移出项目之后，票据也做不了写", async () => {
			const { sessionId } = await sessionWithToken();
			const id = await scenarioIn();
			const post = (ticket: string) =>
				cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: { ...JSON_HEADERS, "x-sfly-approval": ticket },
					body: JSON.stringify({ document: document("降级"), base_version: 1 }),
				});
			try {
				await accounts.member("default", approver, "read_only");
				expect(
					(await post(cp.current.approvals.issue(await grantFor(approver, sessionId, id)))).status,
				).toBe(403);
				await accounts.removeMember("default", approver);
				expect(
					(await post(cp.current.approvals.issue(await grantFor(approver, sessionId, id)))).status,
				).toBe(404);
			} finally {
				await accounts.member("default", approver, "editor");
			}
			expect(await head(id)).toBe(1);
		});
	});
});
