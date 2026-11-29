// API 客户端认待批准的操作（#496）：只按 HTTP 状态码 202、并且接口在契约里标了 approvable，不看响应体的字段。批准、拒绝的 200
// 也带着 `pending_operation`，按字段猜会把它们认成「等人批准」。经真实的客户端：对着控制面发真的请求，另用假的传输试两个边界。
import { createClient, type FetchLike, isPendingOperation } from "@sfly/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TestAccounts } from "./support/credentials.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const JSON_HEADERS = { "content-type": "application/json" };

const document = (host: string) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", default: host }] },
		{ id: "a", kind: "package", package: "stub", node: "echo", inputs: {} },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

/** 一个待批准操作的响应体：202 的样子。 */
const accepted = {
	pending_operation: {
		id: "7b0f3a52-6f0e-4c1a-9a51-2d8e6c4b1f90",
		project: "default",
		session_id: "0c9d6b0a-2f4e-4a53-9e6b-7d1f3a5c8e21",
		kind: "scenario",
		method: "POST",
		path: "/x",
		reason: "没勾选",
		status: "pending",
		requested_by: "小编",
		created_at: "2026-11-30T00:00:00.000Z",
		decided_by: null,
		decided_at: null,
		result: null,
		outcome: null,
	},
	message: "等人批准",
};

/** 每个请求都回同一个状态码和响应体的假传输。 */
const fixed =
	(status: number, body: unknown): FetchLike =>
	async () =>
		new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

describe("API 客户端认待批准的操作：按状态码，不按字段", () => {
	describe("对着控制面", () => {
		let cp: TestControlPlane;
		let accounts: TestAccounts;
		let editor: string;
		let approverToken: string;

		beforeAll(async () => {
			cp = await startTestControlPlane();
			accounts = new TestAccounts(cp.database.url);
			await publishPackage(cp, "stub", "1.0.0", { echo: [] });
			editor = await accounts.user("client_ops_editor", { displayName: "小编" });
			await accounts.member("default", editor, "editor");
			const approver = await accounts.user("client_ops_approver", { displayName: "小审" });
			await accounts.member("default", approver, "editor");
			approverToken = await accounts.personalToken(approver);
		}, 60_000);
		afterAll(async () => {
			await accounts?.close();
			await cp?.close();
		});

		let human: ReturnType<typeof createClient>;
		let session: ReturnType<typeof createClient>;
		let sessionId: string;
		let scenario: string;
		beforeEach(async () => {
			human = createClient({ baseUrl: cp.httpUrl, token: approverToken });
			const admin = createClient({ baseUrl: cp.httpUrl, token: await cp.users.token() });
			const created = await admin.orchestrations.create({
				params: { project: "default" },
				body: { name: `场景 ${Date.now()}` },
			});
			scenario = created.id;
			await admin.orchestrations.saveVersion({
				params: { id: scenario },
				body: { base_version: 0, document: document("a") as never },
			});
			sessionId = await accounts.session(editor, "default");
			session = createClient({
				baseUrl: cp.httpUrl,
				token: await accounts.sessionTokenIn(sessionId, editor, "default", {
					scopes: ["read", "run", "edit", "session_build"],
				}),
			});
		});

		const submit = async (host: string) => {
			const res = await session.orchestrations.saveVersion({
				params: { id: scenario },
				body: { base_version: 1, document: document(host) as never },
			});
			if (!isPendingOperation(res)) throw new Error("应当是待批准的操作");
			return res.pending_operation;
		};

		it("会话令牌越权保存：真的 202，认成待批准的操作", async () => {
			const res = await session.orchestrations.saveVersion({
				params: { id: scenario },
				body: { base_version: 1, document: document("b") as never },
			});
			expect(isPendingOperation(res)).toBe(true);
		});

		it("人保存：201，不是待批准的操作", async () => {
			const res = await human.orchestrations.saveVersion({
				params: { id: scenario },
				body: { base_version: 1, document: document("c") as never },
			});
			expect(isPendingOperation(res)).toBe(false);
		});

		it("批准、拒绝的 200 也带着 pending_operation：原样返回，不认成待批准的操作", async () => {
			const first = await submit("d");
			const approved = await human.pendingOperations.approve({
				params: { id: sessionId, operation: first.id },
			});
			expect(approved.pending_operation.status).toBe("succeeded");
			expect(isPendingOperation(approved)).toBe(false);
			const second = await submit("e");
			const rejected = await human.pendingOperations.reject({
				params: { id: sessionId, operation: second.id },
			});
			expect(rejected.pending_operation.status).toBe("rejected");
			expect(isPendingOperation(rejected)).toBe(false);
		});
	});

	describe("假的传输：边界", () => {
		it("没标 approvable 的接口回 202：不算待批准的操作", async () => {
			const client = createClient({ baseUrl: "http://sfly.test", fetch: fixed(202, accepted) });
			const res = await client.sessions.end({ params: { id: "x" } });
			expect(isPendingOperation(res)).toBe(false);
		});

		it("标了 approvable 的接口回 200，响应体里恰好有 pending_operation：不算", async () => {
			const client = createClient({ baseUrl: "http://sfly.test", fetch: fixed(200, accepted) });
			const res = await client.orchestrations.saveVersion({
				params: { id: "x" },
				body: { base_version: 1, document: document("f") as never },
			});
			expect(isPendingOperation(res)).toBe(false);
		});

		it("标了 approvable 的接口回 202：算（同样的响应体）；别处造的同样内容的对象不算", async () => {
			const client = createClient({ baseUrl: "http://sfly.test", fetch: fixed(202, accepted) });
			const res = await client.orchestrations.saveVersion({
				params: { id: "x" },
				body: { base_version: 1, document: document("g") as never },
			});
			expect(isPendingOperation(res)).toBe(true);
			expect(isPendingOperation(structuredClone(res))).toBe(false);
		});
	});
});
