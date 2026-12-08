// 待批准的操作的测试（pending-operation*.test.ts）共用的准备（#844 从 pending-operations.test.ts 拆出）：
// 起一个测试控制面、建几个用户和项目，和发请求、读库的辅助。
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import type {
	OperationSummary,
	PendingOperationAccepted,
	PendingOperationDecision,
} from "@sfly/schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { bearer, TestAccounts } from "./credentials.js";
import type { FakeAgent } from "./fake-agent.js";
import { publishPackage } from "./package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

export const JSON_HEADERS = { "content-type": "application/json" };

export const document = (host = "a") => ({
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

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const readFileBytes = async (file: string) => new Uint8Array(await readFile(file));
export const rmFile = (file: string) => rm(file, { force: true });
/** 摘要逐行写成文字，成员写的段用 ‹› 括起来（证明它们是单独的段）；没有、算不出来的写状态。 */
export const rendered = (summary: OperationSummary) =>
	summary.state === "computed"
		? summary.lines.map((line) =>
				line.map((segment) => ("text" in segment ? segment.text : `‹${segment.member}›`)).join(""),
			)
		: summary.state;

export interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

/**
 * 在调用它的 describe 里登记准备和收尾的钩子（和原来写在 describe 里一样），返回控制面、用户和辅助。
 * 控制面和用户在 beforeAll 之后才有，用 getter 取。
 */
export function pendingOpsPlane(options: Parameters<typeof startTestControlPlane>[0] = {}) {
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
		cp = await startTestControlPlane(options);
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
	return {
		get cp() {
			return cp;
		},
		get accounts() {
			return accounts;
		},
		get db() {
			return db;
		},
		get editor() {
			return editor;
		},
		get approver() {
			return approver;
		},
		get approverToken() {
			return approverToken;
		},
		get readerToken() {
			return readerToken;
		},
		get betaToken() {
			return betaToken;
		},
		agents,
		send,
		json,
		scenarioIn,
		sessionWithToken,
		save,
		submitSave,
		decided,
		decide,
		head,
		operationRows,
		sessionEvents,
	};
}
