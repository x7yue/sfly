// 待批准的操作（#496，ADR 0029「助手会话」）：会话令牌改勾选以外的场景时不执行，存成一条待批准的操作（202）；有权限的人批准之后，
// 控制面以批准人的身份把原请求重新走一遍同一条路由，结果记在操作上；拒绝不执行；会话结束失效。值都是假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串

import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	OperationSummary,
	PendingOperationAccepted,
	PendingOperationDecision,
	PendingOperationView,
	Scope,
} from "@sfly/schema";
import { sql } from "drizzle-orm";
import Fastify from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Db, openDatabase } from "../src/db/database.js";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { PendingArchives } from "../src/pending-operations/archives.js";
import { PendingOperations } from "../src/pending-operations/pending-operations.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { nodePackageArchive, publishInit, publishPackage } from "./support/package-archive.js";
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

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const readFileBytes = async (file: string) => new Uint8Array(await readFile(file));
const rmFile = (file: string) => rm(file, { force: true });
/** 摘要逐行写成文字，成员写的段用 ‹› 括起来（证明它们是单独的段）；没有、算不出来的写状态。 */
const rendered = (summary: OperationSummary) =>
	summary.state === "computed"
		? summary.lines.map((line) =>
				line.map((segment) => ("text" in segment ? segment.text : `‹${segment.member}›`)).join(""),
			)
		: summary.state;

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

	/** 测试里连上的假 Agent，每个用例之后断开。 */
	const agents: FakeAgent[] = [];
	afterEach(async () => {
		for (const agent of agents.splice(0)) await agent.disconnect();
	});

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
	/** 批准、拒绝的响应里处理之后的操作。 */
	const decided = async (res: Response, status: number) =>
		(await json<PendingOperationDecision>(res, status)).pending_operation;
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

		const done = await decided(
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
			["executing", first.id],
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
		const rejected = await decided(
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
		const created = await decided(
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
		const done = await decided(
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
		const done = await decided(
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
		const other = await scenarioIn("default", "另一个");
		const op = await submitSave(token, id);
		// 存下的路径换成另一个场景的：HMAC 对不上（请求体是密文，改了它解不开，那是另一种失败）。
		await db.query("update pending_operations set path = $2 where id = $1", [
			op.id,
			`/orchestrations/${other}/versions`,
		]);
		const done = await decided(
			await decide("approve", sessionId, op.id, bearer(approverToken)),
			200,
		);
		expect(done.status).toBe("failed");
		expect(done.outcome).toContain("不一致");
		expect(done.result).toBeNull();
		expect(await head(id)).toBe(1);
		expect(await head(other)).toBe(1);
	});

	it("同一个项目里两个会话：会话令牌按项目列出也只看得到自己的会话的，读别的会话的 403", async () => {
		const a = await sessionWithToken("会话甲");
		const b = await sessionWithToken("会话乙");
		const id = await scenarioIn();
		const mine = await submitSave(a.token, id, 1, "甲");
		const theirs = await submitSave(b.token, id, 1, "乙");
		const listed = await json<{ operations: PendingOperationView[] }>(
			await send("GET", "/projects/default/pending-operations", a.token),
			200,
		);
		expect(listed.operations.map((o) => o.id)).toEqual([mine.id]);
		await json(await send("GET", `/sessions/${b.sessionId}/operations`, a.token), 403);
		await json(await send("GET", `/sessions/${b.sessionId}/operations/${theirs.id}`, a.token), 403);
		// 人看得到项目里全部的。
		const all = await json<{ operations: PendingOperationView[] }>(
			await send("GET", "/projects/default/pending-operations", bearer(approverToken)),
			200,
		);
		expect(all.operations.map((o) => o.id).sort()).toEqual([mine.id, theirs.id].sort());
	});

	it("请求里带着 secret 的原值（业务层会拒绝的预设）：库里（含 bytea）、操作的视图、会话事件、批准的响应里都没有原值", async () => {
		const RAW = "fake-pending-secret-71d0a4";
		const created = await json<{ id: string }>(
			await cp.fetch("/projects/default/orchestrations", {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ name: "带 secret 参数" }),
			}),
			201,
		);
		const secretDocument = {
			...document(),
			nodes: [
				{ id: "entry", kind: "entry", params: [{ name: "token", type: "string", secret: true }] },
				{
					id: "a",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { v: "${{ params.token }}" },
				},
			],
		};
		await json(
			await cp.fetch(`/orchestrations/${created.id}/versions`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ document: secretDocument, base_version: 0 }),
			}),
			201,
		);
		const { sessionId, token } = await sessionWithToken();
		const accepted = await json<PendingOperationAccepted>(
			await send("POST", `/orchestrations/${created.id}/presets`, token, {
				name: "带原值",
				params: [{ name: "token", value: RAW }],
			}),
			202,
		);
		expect(JSON.stringify(accepted)).not.toContain(RAW);
		const stored = async () => {
			const parts: string[] = [];
			const bytes: Buffer[] = [];
			for (const { name } of (
				await db.query<{ name: string }>(
					"select tablename as name from pg_tables where schemaname = 'public'",
				)
			).rows) {
				for (const row of (await db.query(`select * from "${name}"`)).rows) {
					parts.push(JSON.stringify(row));
					for (const value of Object.values(row)) if (Buffer.isBuffer(value)) bytes.push(value);
				}
			}
			return { text: parts.join("\n"), bytes };
		};
		const before = await stored();
		expect(before.text).toContain(accepted.pending_operation.id);
		expect(before.text).not.toContain(RAW);
		expect(before.bytes.some((b) => b.includes(Buffer.from(RAW)))).toBe(false);
		const res = await decide(
			"approve",
			sessionId,
			accepted.pending_operation.id,
			bearer(approverToken),
		);
		const text = await res.clone().text();
		const done = await decided(res, 200);
		expect(done.status).toBe("failed");
		expect(done.result?.status).toBe(400);
		expect(text).not.toContain(RAW);
		for (const path of [
			`/sessions/${sessionId}/operations`,
			`/sessions/${sessionId}/operations/${done.id}`,
			"/projects/default/pending-operations",
		]) {
			expect(await (await send("GET", path, bearer(approverToken))).text()).not.toContain(RAW);
		}
		const after = await stored();
		expect(after.text).not.toContain(RAW);
		expect(after.bytes.some((b) => b.includes(Buffer.from(RAW)))).toBe(false);
	});

	it("每次状态变化都记一条会话事件：新建、执行中、做完；会话结束时失效的；重启时收拾的", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const approved = await submitSave(token, id, 1, "批准");
		await decided(await decide("approve", sessionId, approved.id, bearer(approverToken)), 200);
		const left = await submitSave(token, id, 2, "留着");
		const stuck = await submitSave(token, id, 2, "执行到一半");
		await db.query("update pending_operations set status = 'executing' where id = $1", [stuck.id]);
		await cp.restart();
		expect(await cp.current.sessions.end(sessionId, "小审")).toMatchObject({ ended: true });
		const events = (await sessionEvents(sessionId)).filter(
			(e) => e.type === "operation" || e.type === "session_ended",
		);
		expect(
			events.map((e) => [e.type, e.payload.operation_id ?? null, e.payload.status ?? null]),
		).toEqual([
			["operation", approved.id, "pending"],
			["operation", approved.id, "executing"],
			["operation", approved.id, "succeeded"],
			["operation", left.id, "pending"],
			["operation", stuck.id, "pending"],
			["operation", stuck.id, "failed"],
			["operation", left.id, "expired"],
			["session_ended", null, null],
		]);
	});

	it("同一个会话里的操作同时批准、拒绝：都处理完，没有死锁", async () => {
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const ops: PendingOperationView[] = [];
		for (let i = 0; i < 8; i++) ops.push(await submitSave(token, id, 1, `并发${i}`));
		const results = await Promise.all(
			ops.map((op, i) =>
				decide(i % 2 === 0 ? "approve" : "reject", sessionId, op.id, bearer(approverToken)),
			),
		);
		expect(results.map((r) => r.status)).toEqual(ops.map(() => 200));
		const statuses = (await operationRows()).map((r) => r.status).sort();
		// 同时批准的保存都以版本 1 为起点：一个做成，别的版本冲突、失败；拒绝的四条不执行。
		expect(statuses).toEqual([
			"failed",
			"failed",
			"failed",
			"rejected",
			"rejected",
			"rejected",
			"rejected",
			"succeeded",
		]);
	});

	it("准备执行时出错（批准之后、发请求之前）：记失败「没有执行」，不留在执行中", async () => {
		const opened = openDatabase(cp.database.url, () => {});
		try {
			const { sessionId } = await sessionWithToken();
			const id = await scenarioIn();
			const broken = new PendingOperations({
				db: opened.db,
				clock: cp.clock,
				sessions: cp.current.sessions,
				guard: {
					issueApproval: () => {
						throw new Error("造票据失败");
					},
					revokeApproval: () => {},
				},
				key: randomBytes(32),
				archives: new PendingArchives(cp.dataDir),
				orchestrations: new OrchestrationStore({
					db: opened.db,
					clock: cp.clock,
					sessions: cp.current.sessions,
				}),
			});
			broken.attach(Fastify());
			const access = (userId: string, scopes: Scope[], session: string | null) => ({
				credential: "session" as const,
				userId,
				name: "x",
				tokenName: null,
				loginId: null,
				tokenId: null,
				sessionId: session,
				adminActionId: null,
				project: "default" as never,
				role: null,
				scopes,
			});
			const accepted = await broken.submit(access(editor, ["read", "run", "edit"], sessionId), {
				kind: "scenario",
				reason: "没勾选",
				method: "POST",
				path: `/orchestrations/${id}/versions`,
				route: "POST /orchestrations/:id/versions",
				params: { id },
				body: { document: document("x"), base_version: 1 },
			});
			const done = await broken.approve(
				sessionId,
				accepted.pending_operation.id,
				access(approver, ["read", "run", "edit"], null),
			);
			expect(done.pending_operation).toMatchObject({
				status: "failed",
				outcome: "准备执行时出错，没有执行",
				result: null,
			});
			expect(await head(id)).toBe(1);
		} finally {
			await opened.close();
		}
	});

	describe("请求的摘要：批准人分得开两条同一类的操作，看不到值", () => {
		/** 一条操作视图的全文：断言值不在里面（列表、单条都查）。 */
		const everywhere = async (
			sessionId: string,
			operationId: string,
			token: Record<string, string>,
		) =>
			[
				await (await send("GET", `/sessions/${sessionId}/operations/${operationId}`, token)).text(),
				await (await send("GET", `/sessions/${sessionId}/operations`, token)).text(),
				await (
					await send("GET", "/projects/default/pending-operations", bearer(approverToken))
				).text(),
			].join("\n");
		const accepted = async (res: Response) =>
			(await json<PendingOperationAccepted>(res, 202)).pending_operation;
		/** 平台管理员建一个还没有版本的场景（第 0 版是新建场景的初始文档）。 */
		const emptyScenario = async () =>
			(
				await json<{ id: string }>(
					await cp.fetch("/projects/default/orchestrations", {
						method: "POST",
						headers: JSON_HEADERS,
						body: JSON.stringify({ name: "空场景" }),
					}),
					201,
				)
			).id;

		it("同一个场景的两次保存：一条改了入口参数的默认值，一条加了节点，摘要不同，都不含提交的值；编辑起点不是最新时写做不成", async () => {
			const { sessionId, token } = await sessionWithToken();
			const id = await scenarioIn();
			const first = await submitSave(token, id, 1, "值-甲-4f9a");
			const withNode = document("a");
			withNode.nodes.push({
				id: "z",
				kind: "package",
				package: "stub",
				node: "echo",
				inputs: { v: "值-乙-7c2e" },
			});
			withNode.edges.push({ from: "a", to: "z", kind: "chain" });
			const second = await accepted(
				await send("POST", `/orchestrations/${id}/versions`, token, {
					document: withNode,
					base_version: 1,
				}),
			);
			expect(rendered(first.summary)).toEqual([
				"保存场景「‹巡检›」的新版本",
				"改节点 ‹entry›：改 ‹params.host.default›",
			]);
			expect(rendered(second.summary)).toEqual([
				"保存场景「‹巡检›」的新版本",
				"新增节点 ‹z›",
				"新增连线 ‹a› → ‹z›",
			]);
			const text = await everywhere(sessionId, first.id, token);
			expect(text).toContain("params.host.default");
			expect(text).not.toContain("值-甲-4f9a");
			expect(text).not.toContain("值-乙-7c2e");
			const stale = await submitSave(token, id, 0, "值-己");
			expect(rendered(stale.summary)).toEqual([
				"保存场景「‹巡检›」的新版本",
				"按现在的版本这个请求做不成：编辑起点不是最新版本（请求基于第 0 版，现在是第 1 版）",
			]);
		});

		it("严格保存、这次改动带进来了新的警告：摘要写做不成（和保存一样），批准执行也是 400；不严格的同一份照常写差异", async () => {
			const { sessionId, token } = await sessionWithToken();
			const id = await scenarioIn();
			// 加一个节点 z（派发到还没注册过的默认 Agent）：保存时它带来一条新的警告（agent_not_registered，指向 z），严格保存不保存。
			const warned = document("a");
			warned.nodes.push({
				id: "z",
				kind: "package",
				package: "stub",
				node: "echo",
				inputs: { v: "值-壬-6a3f" },
			});
			warned.edges.push({ from: "a", to: "z", kind: "chain" });
			const save = (strict: boolean) =>
				send("POST", `/orchestrations/${id}/versions`, token, {
					document: warned,
					base_version: 1,
					...(strict ? { strict: true } : {}),
				});
			const strict = await accepted(await save(true));
			expect(rendered(strict.summary)).toEqual([
				"保存场景「‹巡检›」的新版本",
				"按现在的版本这个请求做不成：严格保存，这次改动带进来了新的警告",
			]);
			const loose = await accepted(await save(false));
			expect(rendered(loose.summary)).toEqual([
				"保存场景「‹巡检›」的新版本",
				"新增节点 ‹z›",
				"新增连线 ‹a› → ‹z›",
			]);
			expect(JSON.stringify([strict, loose])).not.toContain("值-壬-6a3f");
			const done = await decided(
				await decide("approve", sessionId, strict.id, bearer(approverToken)),
				200,
			);
			expect(done).toMatchObject({ status: "failed", result: { status: 400 } });
			expect(await head(id)).toBe(1);
		});

		it("还没有版本的场景，第一次保存只改入口参数：对着新建场景的初始文档比，写改了入口的哪个字段，不说新增入口", async () => {
			const { token } = await sessionWithToken();
			const id = await emptyScenario();
			const op = await accepted(
				await send("POST", `/orchestrations/${id}/versions`, token, {
					base_version: 0,
					document: {
						nodes: [
							{
								id: "entry",
								kind: "entry",
								params: [{ name: "host", type: "string", default: "值-庚-5d1c" }],
							},
						],
						edges: [],
						packages: {},
					},
				}),
			);
			expect(rendered(op.summary)).toEqual([
				"保存场景「‹空场景›」的新版本",
				"改节点 ‹entry›：加上 ‹params.host›",
			]);
			expect(JSON.stringify(op)).not.toContain("值-庚-5d1c");
		});

		it("请求体省略了契约有默认值的字段（入口没写 params）：按解析之后的请求体算，和保存看到的一样，算得出来", async () => {
			const { token } = await sessionWithToken();
			const id = await scenarioIn();
			const op = await accepted(
				await send("POST", `/orchestrations/${id}/versions`, token, {
					base_version: 1,
					document: {
						default_agent: "agent-z",
						nodes: [
							{ id: "entry", kind: "entry" },
							{ id: "a", kind: "package", package: "stub", node: "echo", inputs: {} },
						],
						edges: [{ from: "entry", to: "a", kind: "chain" }],
						packages: { stub: "1.0.0" },
					},
				}),
			);
			expect(op.summary.state).toBe("computed");
			expect(rendered(op.summary)).toContain("场景的设置：改 ‹default_agent›");
		});

		it("新文档没写坐标：摘要和保存之后实际存下的布局一致（原来的坐标被整理布局换掉就写移动了）", async () => {
			const { sessionId, token } = await sessionWithToken();
			const id = await scenarioIn();
			const placed = document("a") as ReturnType<typeof document> & {
				nodes: Array<{ position?: { x: number; y: number } }>;
			};
			for (const node of placed.nodes) node.position = { x: 981, y: 653 };
			await json(
				await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ document: placed, base_version: 1 }),
				}),
				201,
			);
			const op = await submitSave(token, id, 2, "a");
			expect(rendered(op.summary)).toEqual(["保存场景「‹巡检›」的新版本", "移动了 2 个节点的位置"]);
			await decided(await decide("approve", sessionId, op.id, bearer(approverToken)), 200);
			const saved = await db.query<{ document: { nodes: { position: { x: number } }[] } }>(
				"select document from orchestration_versions where orchestration_id = $1 and number = 3",
				[id],
			);
			expect(saved.rows[0]?.document.nodes.map((n) => n.position.x)).not.toContain(981);
		});

		it("局部编辑：同一个输入去掉和改成 null 的摘要不同，都不带值；改设置、运行预设写改了哪几项、预设的名称和参数名", async () => {
			const { sessionId, token } = await sessionWithToken();
			const id = await scenarioIn();
			const edit = (operation: Record<string, unknown>) =>
				send("POST", `/orchestrations/${id}/edits`, token, {
					base_version: 1,
					operations: [{ op: "set", node: "a", field: "inputs.v", ...operation }],
				});
			const cleared = await accepted(await edit({}));
			const nulled = await accepted(await edit({ value: null }));
			const valued = await accepted(await edit({ value: "值-丙-81d0" }));
			expect(rendered(cleared.summary)).toEqual([
				"局部编辑场景「‹巡检›」",
				"改节点 ‹a›：去掉 ‹inputs.v›",
			]);
			expect(rendered(nulled.summary)).toEqual([
				"局部编辑场景「‹巡检›」",
				"改节点 ‹a›：改 ‹inputs.v›",
			]);
			expect(rendered(valued.summary)).toEqual(rendered(nulled.summary));
			const patched = await accepted(
				await send("PATCH", `/orchestrations/${id}`, token, { description: "值-丁-2b6e" }),
			);
			expect(rendered(patched.summary)).toEqual(["改场景「‹巡检›」的设置：说明"]);
			const preset = await accepted(
				await send("POST", `/orchestrations/${id}/presets`, token, {
					name: "测试环境",
					params: [{ name: "host", value: "值-戊-93fa" }],
				}),
			);
			expect(rendered(preset.summary)).toEqual([
				"在场景「‹巡检›」新建运行预设「‹测试环境›」",
				"预设参数：‹host›",
			]);
			const text = [
				await everywhere(sessionId, valued.id, token),
				JSON.stringify([patched, preset]),
			].join("\n");
			for (const value of ["值-丙-81d0", "值-丁-2b6e", "值-戊-93fa"]) {
				expect(text).not.toContain(value);
			}
		});

		it("恢复版本写恢复到第几版和差在哪里；取消归档写场景名", async () => {
			const { token } = await sessionWithToken();
			const id = await scenarioIn();
			await json(
				await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ document: document("新"), base_version: 1 }),
				}),
				201,
			);
			const restored = await accepted(
				await send("POST", `/orchestrations/${id}/versions/1/restore`, token, { base_version: 2 }),
			);
			expect(rendered(restored.summary)).toEqual([
				"把场景「‹巡检›」恢复到第 1 版（现在是第 2 版）",
				"改节点 ‹entry›：改 ‹params.host.default›",
			]);
			await json(await cp.fetch(`/orchestrations/${id}/archive`, { method: "POST" }), 200);
			const unarchived = await accepted(
				await send("POST", `/orchestrations/${id}/unarchive`, token),
			);
			expect(rendered(unarchived.summary)).toEqual(["取消归档场景「‹巡检›」"]);
		});

		describe("算的时候出错", () => {
			/** 一个摘要换成 `summarize` 的待批准的操作（直接调 submit，不经路由）。 */
			let opened: ReturnType<typeof openDatabase>;
			beforeAll(() => {
				opened = openDatabase(cp.database.url, () => {});
			});
			afterAll(async () => {
				await opened?.close();
			});
			const withSummarize = (summarizeWith: (db: Db) => Promise<never>) => {
				const logged: Array<{ message: string; fields: Record<string, unknown> }> = [];
				const operations = new PendingOperations({
					db: opened.db,
					clock: cp.clock,
					sessions: cp.current.sessions,
					guard: { issueApproval: () => "", revokeApproval: () => {} },
					key: randomBytes(32),
					orchestrations: new OrchestrationStore({
						db: opened.db,
						clock: cp.clock,
						sessions: cp.current.sessions,
					}),
					archives: new PendingArchives(cp.dataDir),
					summarize: ({ db }) => summarizeWith(db),
					logError: (message, fields) => logged.push({ message, fields }),
				});
				return { operations, logged };
			};
			const submitWith = async (operations: PendingOperations, sessionId: string, id: string) =>
				operations.submit(
					{
						credential: "session",
						userId: editor,
						name: "小编",
						tokenName: null,
						loginId: null,
						tokenId: null,
						sessionId,
						adminActionId: null,
						project: "default" as never,
						role: null,
						scopes: ["read", "run", "edit"],
					},
					{
						kind: "scenario",
						reason: "没勾选",
						method: "POST",
						path: `/orchestrations/${id}/versions`,
						route: "POST /orchestrations/:id/versions",
						params: { id },
						body: { document: document("值-辛-0e7a"), base_version: 1 },
					},
				);

			it("计算本身出错：照样存下操作，摘要标「算不出来」；日志带操作 ID，不带请求体", async () => {
				const { sessionId } = await sessionWithToken();
				const id = await scenarioIn();
				const { operations, logged } = withSummarize(async () => {
					throw new TypeError("没想到的文档形状");
				});
				const op = (await submitWith(operations, sessionId, id)).pending_operation;
				expect(op.summary).toEqual({ state: "unavailable", reason: "calculation_failed" });
				expect(await operationRows()).toEqual([{ status: "pending" }]);
				const listed = await json<{ operations: PendingOperationView[] }>(
					await send("GET", `/sessions/${sessionId}/operations`, bearer(approverToken)),
					200,
				);
				expect(listed.operations[0]?.summary).toEqual({
					state: "unavailable",
					reason: "calculation_failed",
				});
				expect(logged).toEqual([
					{
						message: "待批准的操作的摘要算不出来",
						fields: expect.objectContaining({ operationId: op.id, error: "TypeError" }),
					},
				]);
				expect(JSON.stringify(logged)).not.toContain("值-辛-0e7a");
			});

			it("读库出错：不接住，提交失败，没有存下操作", async () => {
				const { sessionId } = await sessionWithToken();
				const id = await scenarioIn();
				const { operations, logged } = withSummarize(async (db) => {
					await db.execute(sql`select 1 / 0`);
					throw new Error("走不到这里");
				});
				await expect(submitWith(operations, sessionId, id)).rejects.toThrow();
				expect(await operationRows()).toEqual([]);
				expect(logged).toEqual([]);
			});
		});
	});

	describe("用没勾选的 Agent（agent）", () => {
		let agentA: FakeAgent;
		let agentB: FakeAgent;
		let agentC: FakeAgent;
		beforeAll(async () => {
			agentA = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
			agentB = await FakeAgent.connect(cp.grpcUrl, { name: "agent-b" });
			agentC = await FakeAgent.connect(cp.grpcUrl, { name: "agent-c" });
		});
		/** 收掉留下的运行和任务：别的用例里同名的假 Agent 不会收到这里的任务。 */
		const settle = async () => {
			await db.query(
				"update runs set status = 'cancelled', ended_at = now() where status = 'running'",
			);
			await db.query(
				"update tasks set status = 'cancelled', ended_at = now() where status in ('queued', 'dispatched', 'running')",
			);
		};
		afterAll(async () => {
			await settle();
			await agentA?.disconnect();
			await agentB?.disconnect();
			await agentC?.disconnect();
		});
		beforeEach(settle);

		/** 入口 → a（默认 Agent agent-a）→ b（派发到 `second`）。 */
		const twoAgents = (second: string) => ({
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "a", kind: "package", package: "stub", node: "echo", inputs: { v: "1" } },
				{
					id: "b",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { v: "2" },
					agent: second,
				},
			],
			edges: [
				{ from: "entry", to: "a", kind: "chain" },
				{ from: "a", to: "b", kind: "chain" },
			],
			packages: { stub: "1.0.0" },
		});
		/** 平台管理员建一个用 agent-a、agent-b 的场景。 */
		const scenarioUsing = async (second = "agent-b") => {
			const id = await scenarioIn();
			await json(
				await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ document: twoAgents(second), base_version: 1 }),
				}),
				201,
			);
			return id;
		};
		/** 会话勾选了 agent-a（没勾选 agent-b）。 */
		const sessionWithAgentA = async () => {
			const { sessionId, token } = await sessionWithToken();
			await db.query(
				"insert into session_agents (session_id, project_id, agent_name) values ($1, 'default', 'agent-a')",
				[sessionId],
			);
			return { sessionId, token };
		};
		const trigger = (credential: Record<string, string>, id: string) =>
			send("POST", `/orchestrations/${id}/runs`, credential, { params: {} });
		const runsOf = async (sessionId: string) =>
			(
				await db.query<{
					triggered_by: string;
					triggered_by_user_id: string;
					granted_agents: string[] | null;
				}>(
					"select triggered_by, triggered_by_user_id, granted_agents from runs where session_id = $1",
					[sessionId],
				)
			).rows;

		it("会话令牌用了没勾选的 Agent：202 和操作（种类 agent，列出要放开的 Agent），不触发；批准之后以批准人的身份触发，运行记在会话上，勾选快照只多放开批准的那几台", async () => {
			const { sessionId, token } = await sessionWithAgentA();
			const id = await scenarioUsing();
			const op = (await json<PendingOperationAccepted>(await trigger(token, id), 202))
				.pending_operation;
			expect(op).toMatchObject({
				kind: "agent",
				agents: ["agent-b"],
				status: "pending",
				method: "POST",
				path: `/orchestrations/${id}/runs`,
				requested_by: "小编",
			});
			expect(op.reason).toContain("节点 b 派发到 Agent agent-b");
			expect(await runsOf(sessionId)).toEqual([]);

			const done = await decided(
				await decide("approve", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(done).toMatchObject({ status: "succeeded", decided_by: "小审", agents: ["agent-b"] });
			expect(done.result?.status).toBe(201);
			expect(await runsOf(sessionId)).toEqual([
				{
					triggered_by: "小审",
					triggered_by_user_id: approver,
					granted_agents: ["agent-a", "agent-b"],
				},
			]);
			// 派发照常：a 到 agent-a，b 到批准放开的 agent-b。
			await agentA.succeed(await agentA.nextAssign());
			await agentB.succeed(await agentB.nextAssign());
		});

		it("批准之前场景改成用项目里另一台没勾选的 Agent：批准只放开当时列出的那几台，重放按新版本被拒（403，不再变成新的待批准的操作），操作记为失败，不产生运行", async () => {
			const { sessionId, token } = await sessionWithAgentA();
			const id = await scenarioUsing();
			const op = (await json<PendingOperationAccepted>(await trigger(token, id), 202))
				.pending_operation;
			await json(
				await cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ document: twoAgents("agent-c"), base_version: 2 }),
				}),
				201,
			);
			const done = await decided(
				await decide("approve", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(done.status).toBe("failed");
			expect(done.result?.status).toBe(403);
			expect(await runsOf(sessionId)).toEqual([]);
			expect(await operationRows()).toEqual([{ status: "failed" }]);
			await agentC.expectNoAssign();
		});

		it("拒绝：不触发；没有「运行」的（只读成员、只带读和编辑的令牌）不能批准，403", async () => {
			const { sessionId, token } = await sessionWithAgentA();
			const id = await scenarioUsing();
			const op = (await json<PendingOperationAccepted>(await trigger(token, id), 202))
				.pending_operation;
			expect((await decide("approve", sessionId, op.id, bearer(readerToken))).status).toBe(403);
			// 编辑者的令牌只带了读和编辑：用 Agent 要「运行」。
			const noRun = await accounts.personalToken(approver, { scopes: ["read", "edit"] });
			const refused = await json<ErrorBody>(
				await decide("approve", sessionId, op.id, bearer(noRun)),
				403,
			);
			expect(refused.error.message).toContain("「运行」");
			const rejected = await decided(
				await decide("reject", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(rejected).toMatchObject({ status: "rejected", result: null });
			expect(await runsOf(sessionId)).toEqual([]);
		});

		it("人触发不受勾选限制：201，不产生操作；会话令牌勾选了的照常 201", async () => {
			const id = await scenarioUsing();
			expect((await trigger(bearer(approverToken), id)).status).toBe(201);
			const { sessionId, token } = await sessionWithAgentA();
			await db.query(
				"insert into session_agents (session_id, project_id, agent_name) values ($1, 'default', 'agent-b')",
				[sessionId],
			);
			expect((await trigger(token, id)).status).toBe(201);
			expect(await operationRows()).toEqual([]);
		});
	});

	describe("取消不是这个会话触发的运行（cancel_run）", () => {
		/** 人触发一个运行（节点派给假的 Agent、一直在跑），返回运行 ID。 */
		const runningByPerson = async () => {
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
			agents.push(agent);
			const id = await scenarioIn();
			const run = await json<{ id: string }>(
				await cp.fetch(`/orchestrations/${id}/runs`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({}),
				}),
				201,
			);
			await agent.nextAssign();
			return run.id;
		};
		const cancelOf = async (runId: string) =>
			(
				await db.query(
					`select cancel_requested_by, cancel_requested_by_user_id, cancel_requested_token
					from runs where id = $1`,
					[runId],
				)
			).rows[0];

		it("会话令牌取消人触发的运行：202、不取消；批准之后以批准人的身份取消，「谁」是批准人、「经」是会话", async () => {
			const { sessionId, token } = await sessionWithToken();
			const runId = await runningByPerson();
			const accepted = await json<PendingOperationAccepted>(
				await send("POST", `/runs/${runId}/cancel`, token, {}),
				202,
			);
			expect(accepted.pending_operation).toMatchObject({ kind: "cancel_run", status: "pending" });
			expect(accepted.pending_operation.reason).toContain("只能取消这个会话自己触发的运行");
			// 请求的摘要写取消哪个场景的哪一版的运行。
			expect(rendered(accepted.pending_operation.summary)).toEqual([
				"取消场景「‹巡检›」第 1 版的一次运行",
			]);
			expect(await cancelOf(runId)).toMatchObject({ cancel_requested_by: null });
			const done = await decided(
				await decide("approve", sessionId, accepted.pending_operation.id, bearer(approverToken)),
				200,
			);
			expect(done).toMatchObject({ status: "succeeded", result: { status: 200 } });
			expect(await cancelOf(runId)).toEqual({
				cancel_requested_by: "小审",
				cancel_requested_by_user_id: approver,
				cancel_requested_token: "会话：改巡检节点",
			});
		});

		it("拒绝：不取消", async () => {
			const { sessionId, token } = await sessionWithToken();
			const runId = await runningByPerson();
			const accepted = await json<PendingOperationAccepted>(
				await send("POST", `/runs/${runId}/cancel`, token, {}),
				202,
			);
			await decided(
				await decide("reject", sessionId, accepted.pending_operation.id, bearer(approverToken)),
				200,
			);
			expect(await cancelOf(runId)).toMatchObject({ cancel_requested_by: null });
		});

		it("批准人的令牌有「编辑」、没有「运行」：不能批准取消（403），操作不变", async () => {
			const { sessionId, token } = await sessionWithToken();
			const runId = await runningByPerson();
			const accepted = await json<PendingOperationAccepted>(
				await send("POST", `/runs/${runId}/cancel`, token, {}),
				202,
			);
			const editOnly = bearer(await accounts.personalToken(approver, { scopes: ["read", "edit"] }));
			const refused = await json<ErrorBody>(
				await decide("approve", sessionId, accepted.pending_operation.id, editOnly),
				403,
			);
			expect(refused.error.message).toContain("运行");
			expect(await operationRows()).toEqual([{ status: "pending" }]);
			expect(await cancelOf(runId)).toMatchObject({ cancel_requested_by: null });
		});
	});

	describe("发布正式版本（publish）", () => {
		const archivesDir = () => join(cp.dataDir, "pending-operations");
		const filesInDir = async () => {
			try {
				return (await readdir(archivesDir())).sort();
			} catch {
				return [];
			}
		};
		/** 一个新的节点包（每次名字不同，不和别的用例撞）的归档。 */
		const archiveOf = (name: string) => nodePackageArchive(name, "1.0.0", { echo: ["v"] });
		const newName = () => `ops-pkg-${randomBytes(4).toString("hex")}`;
		const archive = () => archiveOf(newName());
		const upload = (credential: Record<string, string>, bytes: Uint8Array, project = "default") =>
			cp.fetch(`/projects/${project}/packages`, {
				...publishInit(bytes),
				headers: { "content-type": "application/octet-stream", ...credential },
			});
		const packageRows = async (name: string) =>
			(
				await db.query<{
					version: string;
					published_by: string | null;
					published_by_user_id: string | null;
					published_token: string | null;
					published_session_id: string | null;
				}>(
					`select version, published_by, published_by_user_id, published_token, published_session_id
					from node_packages where name = $1`,
					[name],
				)
			).rows;
		afterEach(async () => {
			// 每条用例自己的归档都应该已经处理掉了；留下的（失败的用例）删掉，免得影响下一条的「目录里有什么」。
			for (const name of await filesInDir()) await rmFile(join(archivesDir(), name));
		});

		it("会话令牌发布：202 和操作（种类 publish），归档按流写进数据目录、没有发布；同一份再传是同一条；批准之后以批准人的身份发布，记下经哪个会话，归档删掉", async () => {
			const { sessionId, token } = await sessionWithToken();
			const name = newName();
			const bytes = archiveOf(name);
			const op = (await json<PendingOperationAccepted>(await upload(token, bytes), 202))
				.pending_operation;
			expect(op).toMatchObject({
				kind: "publish",
				status: "pending",
				method: "POST",
				path: "/projects/default/packages",
				requested_by: "小编",
			});
			expect(op.reason).toContain("要有「发布」范围的人批准");
			expect(await filesInDir()).toEqual([`${op.id}.sflypkg`]);
			const kept = await readFileBytes(join(archivesDir(), `${op.id}.sflypkg`));
			expect(sha256(kept)).toBe(sha256(bytes));
			expect(await packageRows(name)).toEqual([]);
			// 同一份归档再传：拿回同一条，目录里不多出文件（写到一半的临时文件也删掉了）。
			expect(
				(await json<PendingOperationAccepted>(await upload(token, bytes), 202)).pending_operation
					.id,
			).toBe(op.id);
			expect(await filesInDir()).toEqual([`${op.id}.sflypkg`]);

			const done = await decided(
				await decide("approve", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(done).toMatchObject({
				status: "succeeded",
				decided_by: "小审",
				result: { status: 201 },
			});
			expect(await packageRows(name)).toEqual([
				{
					version: "1.0.0",
					published_by: "小审",
					published_by_user_id: approver,
					published_token: "会话：改巡检节点",
					published_session_id: sessionId,
				},
			]);
			const view = await json<{ published_session_id: string | null }>(
				await cp.fetch(`/projects/default/packages/${name}/versions/1.0.0`),
				200,
			);
			expect(view.published_session_id).toBe(sessionId);
			expect(await filesInDir()).toEqual([]);
		});

		it("两次批准重叠：后一次 409（还在执行，不是待批准），不删归档；前一次照常发布，发布的就是核对过的那份字节", async () => {
			const { sessionId, token } = await sessionWithToken();
			const name = newName();
			const op = (await json<PendingOperationAccepted>(await upload(token, archiveOf(name)), 202))
				.pending_operation;
			// 第一次批准读到归档之后停住（已经是执行中），等第二次批准回来再放行。
			let reached!: () => void;
			const atRead = new Promise<void>((resolve) => {
				reached = resolve;
			});
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const read = PendingArchives.prototype.read;
			const spy = vi
				.spyOn(PendingArchives.prototype, "read")
				.mockImplementationOnce(async function (this: PendingArchives, id: string) {
					const bytes = await read.call(this, id);
					reached();
					await released;
					return bytes;
				});
			try {
				const first = decide("approve", sessionId, op.id, bearer(approverToken));
				await atRead;
				const second = await json<ErrorBody>(
					await decide("approve", sessionId, op.id, bearer(approverToken)),
					409,
				);
				expect(second.error.code).toBe("operation_not_pending");
				expect(await filesInDir()).toEqual([`${op.id}.sflypkg`]);
				// 读进来之后文件再被换掉也不影响：发布的是读进来、核对过的那份。
				await writeFile(join(archivesDir(), `${op.id}.sflypkg`), archive());
				release();
				expect(await decided(await first, 200)).toMatchObject({
					status: "succeeded",
					result: { status: 201 },
				});
			} finally {
				release();
				spy.mockRestore();
			}
			expect((await packageRows(name)).map((r) => r.version)).toEqual(["1.0.0"]);
			expect(await filesInDir()).toEqual([]);
		});

		it("请求在提交之前就被拒绝（查询参数校验不过）：写进数据目录的临时文件在请求结束时删掉", async () => {
			const { token } = await sessionWithToken();
			const res = await cp.fetch("/projects/default/packages?x=%00", {
				...publishInit(archive()),
				headers: { "content-type": "application/octet-stream", ...token },
			});
			expect(res.status).toBe(400);
			expect(await operationRows()).toEqual([]);
			// 在响应发完之后删（onResponse）：客户端拿到响应时可能还没删。
			await vi.waitFor(async () => expect(await filesInDir()).toEqual([]), { timeout: 5000 });
		});

		it("拒绝：不发布，归档删掉；人直接发布照常 201，不记会话", async () => {
			const { sessionId, token } = await sessionWithToken();
			const name = newName();
			const bytes = archiveOf(name);
			const op = (await json<PendingOperationAccepted>(await upload(token, bytes), 202))
				.pending_operation;
			const rejected = await decided(
				await decide("reject", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(rejected).toMatchObject({ status: "rejected", result: null });
			expect(await packageRows(name)).toEqual([]);
			expect(await filesInDir()).toEqual([]);
			expect((await upload(bearer(approverToken), bytes)).status).toBe(201);
			expect((await packageRows(name)).map((r) => r.published_session_id)).toEqual([null]);
		});

		it("批准之前归档被改了：重放前重新算 sha256 对不上，记失败「没有执行」，不发布；归档不在了也一样", async () => {
			const { sessionId, token } = await sessionWithToken();
			const firstName = newName();
			const op = (
				await json<PendingOperationAccepted>(await upload(token, archiveOf(firstName)), 202)
			).pending_operation;
			await writeFile(join(archivesDir(), `${op.id}.sflypkg`), archive());
			const done = await decided(
				await decide("approve", sessionId, op.id, bearer(approverToken)),
				200,
			);
			expect(done).toMatchObject({
				status: "failed",
				result: null,
				outcome: "存下的请求和提交时不一致，没有执行",
			});
			expect(await packageRows(firstName)).toEqual([]);

			const secondName = newName();
			const gone = (
				await json<PendingOperationAccepted>(await upload(token, archiveOf(secondName)), 202)
			).pending_operation;
			await rmFile(join(archivesDir(), `${gone.id}.sflypkg`));
			const missing = await decided(
				await decide("approve", sessionId, gone.id, bearer(approverToken)),
				200,
			);
			expect(missing).toMatchObject({
				status: "failed",
				outcome: "上传的归档已经不在了，没有执行",
			});
			expect(await packageRows(secondName)).toEqual([]);
		});

		it("不可以批准的：发起人自己没有「发布」（只读）、发到公共项目、请求体不是归档（JSON）都直接拒绝，不产生操作，数据目录里没有文件", async () => {
			const reader = await accounts.user(`ops_pub_reader_${randomBytes(3).toString("hex")}`, {
				displayName: "只读发起人",
			});
			await accounts.member("default", reader, "read_only");
			const readerSession = await accounts.session(reader, "default", { title: "只读的会话" });
			const readerSessionToken = bearer(
				await accounts.sessionTokenIn(readerSession, reader, "default", {
					scopes: ["read", "run", "edit", "session_build"],
				}),
			);
			const refused = await json<ErrorBody>(await upload(readerSessionToken, archive()), 403);
			expect(refused.error.message).toContain("「发布」");

			const { token } = await sessionWithToken();
			const toPublic = await upload(token, archive(), "public");
			expect([403, 404]).toContain(toPublic.status);

			// 请求体是 JSON、长得像写好的归档：不能指到别的文件。
			const forged = await cp.fetch("/projects/default/packages", {
				method: "POST",
				headers: { ...JSON_HEADERS, ...token },
				body: JSON.stringify({ file: "/etc/hosts", sha256: "0".repeat(64), size: 1 }),
			});
			expect(forged.status).toBe(415);
			expect(await operationRows()).toEqual([]);
			expect(await filesInDir()).toEqual([]);
		});

		it("批准人没有「发布」：403，操作还是待批准；会话结束失效后，清理删掉它的归档（刚写的不动）", async () => {
			const { sessionId, token } = await sessionWithToken();
			const op = (await json<PendingOperationAccepted>(await upload(token, archive()), 202))
				.pending_operation;
			const noPublish = await accounts.personalToken(approver, { scopes: ["read", "run", "edit"] });
			const refused = await json<ErrorBody>(
				await decide("approve", sessionId, op.id, bearer(noPublish)),
				403,
			);
			expect(refused.error.message).toContain("「发布」");
			expect(await operationRows()).toEqual([{ status: "pending" }]);

			// 待批准的：清理不删。
			const file = join(archivesDir(), `${op.id}.sflypkg`);
			const old = new Date(cp.clock.now().getTime() - 2 * 60 * 60 * 1000);
			await utimes(file, old, old);
			expect(await cp.current.sweepPendingArchives()).toBe(0);
			expect(await filesInDir()).toEqual([`${op.id}.sflypkg`]);

			// 失效之前先把它改成刚写过的：控制面自己的周期清理（测试里每 20 毫秒一次，和这里用同一个时钟）在失效之后
			// 随时会跑，文件还是旧的就可能在下面改时间之前被它删掉（#961、#832）。刚写过的哪一次清理都不删。
			const fresh = new Date(cp.clock.now().getTime());
			await utimes(file, fresh, fresh);
			expect(await cp.current.sessions.end(sessionId, "小审")).toMatchObject({ ended: true });
			expect(await operationRows()).toEqual([{ status: "expired" }]);
			// 失效了：刚改过的不动（可能正在写），过了宽限期的删掉。
			expect(await cp.current.sweepPendingArchives()).toBe(0);
			expect(await filesInDir()).toEqual([`${op.id}.sflypkg`]);
			await utimes(file, old, old);
			// 控制面自己的周期清理也可能在这时删掉它：看文件没了，不看这一次删了几个。
			await cp.current.sweepPendingArchives();
			expect(await filesInDir()).toEqual([]);
		});
	});

	describe("批准执行的票据：只能在控制面里造出来", () => {
		const grantFor = (userId: string, sessionId: string, scenarioId: string) => ({
			userId,
			sessionId,
			project: "default" as never,
			tokenName: "会话：票据",
			route: "POST /orchestrations/:id/versions",
			params: { id: scenarioId },
		});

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
			const ticket = cp.current.approvals.issue(grantFor(approver, sessionId, id));
			// 用在别的场景上：401，票据也作废了。
			expect((await post(ticket, otherScenario)).status).toBe(401);
			expect((await post(ticket, id)).status).toBe(401);
			const fresh = cp.current.approvals.issue(grantFor(approver, sessionId, id));
			expect((await post(fresh, id)).status).toBe(201);
			expect((await post(fresh, id)).status).toBe(401);
			expect(await head(otherScenario)).toBe(1);
			expect(await head(id)).toBe(2);
		});

		it("票据用掉时重读批准人：签票之后被停用的 401；签票之后去掉平台管理员标记的，按不是成员处理（404）", async () => {
			const { sessionId } = await sessionWithToken();
			const id = await scenarioIn();
			const post = (ticket: string) =>
				cp.fetch(`/orchestrations/${id}/versions`, {
					method: "POST",
					headers: { ...JSON_HEADERS, "x-sfly-approval": ticket },
					body: JSON.stringify({ document: document("重读"), base_version: 1 }),
				});
			const gone = await accounts.user("ops_gone", { displayName: "要停用的" });
			await accounts.member("default", gone, "editor");
			const ticket = cp.current.approvals.issue(grantFor(gone, sessionId, id));
			await accounts.disable(gone);
			expect((await post(ticket)).status).toBe(401);
			const admin = await accounts.user("ops_admin", { displayName: "前管理员", admin: true });
			const adminTicket = cp.current.approvals.issue(grantFor(admin, sessionId, id));
			await db.query("update users set is_platform_admin = false where id = $1", [admin]);
			expect((await post(adminTicket)).status).toBe(404);
			expect(await head(id)).toBe(1);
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
					(await post(cp.current.approvals.issue(grantFor(approver, sessionId, id)))).status,
				).toBe(403);
				await accounts.removeMember("default", approver);
				expect(
					(await post(cp.current.approvals.issue(grantFor(approver, sessionId, id)))).status,
				).toBe(404);
			} finally {
				await accounts.member("default", approver, "editor");
			}
			expect(await head(id)).toBe(1);
		});
	});
});
