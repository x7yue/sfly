// 待批准的操作（#496）的请求摘要：批准人分得开两条同一类的操作，看不到值。准备在 support/pending-ops-plane.ts。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { randomBytes } from "node:crypto";
import type { PendingOperationAccepted, PendingOperationView } from "@sfly/schema";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../src/db/database.js";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { PendingArchives } from "../src/pending-operations/archives.js";
import { PendingOperations } from "../src/pending-operations/pending-operations.js";
import { bearer } from "./support/credentials.js";
import { document, JSON_HEADERS, pendingOpsPlane, rendered } from "./support/pending-ops-plane.js";
import type { TestControlPlane } from "./support/test-control-plane.js";

describe("待批准的操作（#496）", () => {
	const plane = pendingOpsPlane();
	let cp: TestControlPlane;
	let db: pg.Client;
	let editor: string;
	let approverToken: string;
	beforeAll(() => {
		({ cp, db, editor, approverToken } = plane);
	});
	const {
		send,
		json,
		scenarioIn,
		sessionWithToken,
		submitSave,
		decided,
		decide,
		head,
		operationRows,
	} = plane;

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
});
