// 待批准的操作（#496）的几种：用没勾选的 Agent、取消不是这个会话触发的运行、发布正式版本。准备在 support/pending-ops-plane.ts。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { randomBytes } from "node:crypto";
import { readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PendingOperationAccepted } from "@sfly/schema";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingArchives } from "../src/pending-operations/archives.js";
import { bearer, type TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { nodePackageArchive, publishInit } from "./support/package-archive.js";
import {
	type ErrorBody,
	JSON_HEADERS,
	pendingOpsPlane,
	readFileBytes,
	rendered,
	rmFile,
	sha256,
} from "./support/pending-ops-plane.js";
import type { TestControlPlane } from "./support/test-control-plane.js";

describe("待批准的操作（#496）", () => {
	const plane = pendingOpsPlane();
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	let approver: string;
	let approverToken: string;
	let readerToken: string;
	beforeAll(() => {
		({ cp, accounts, db, approver, approverToken, readerToken } = plane);
	});
	const { agents, send, json, scenarioIn, sessionWithToken, decided, decide, operationRows } =
		plane;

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
});
