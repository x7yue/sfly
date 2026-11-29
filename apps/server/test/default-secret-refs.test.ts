// 场景版本里 secret 参数的默认值引用项目密钥（#503 第 3 个 PR，ADR 0034）：secret 参数不能写 default，默认值写成 secret_ref。
// 引用的密钥不在时保存只提醒、触发前阻断；主链的默认值引用记在运行上、派发时取当时的值；子流程的在子流程创建时取；会话不解析时不用；
// 被最新版本引用的密钥不能删；运行结束之后整个库里没有原值的明文。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { SECRET_MASK as MASK, runsApi, secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = "fake-default-ref-6e1b2c";
const REPLACED = "fake-default-ref-replaced-90ad";

interface Problem {
	code: string;
	message: string;
	details?: unknown;
}

/** 入口参数 token（secret，默认值引用 `ref` 指定的密钥）；a 打印 token，可以重试一次。 */
const document = (ref: string | null = "db-password", extra: Record<string, unknown> = {}) =>
	orchestration(
		[
			[
				{
					id: "entry",
					kind: "entry",
					params: [param("token", { secret: true, ...(ref ? { secret_ref: ref } : {}), ...extra })],
				},
				{ ...echo("a", { text: "${{ params.token }}" }), retries: 1 },
			],
		],
		[],
	);

describe("场景版本里 secret 参数的默认值引用项目密钥", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	const save = async (id: string, doc: unknown) =>
		api.post(`/orchestrations/${id}/versions`, {
			base_version: await api.headVersion(id),
			document: doc,
		});
	const runView = async (runId: string) =>
		runsApi.get.response.parse(await json(await api.get(`/runs/${runId}`), 200));
	/** 整个库里（public 下每张表的每个文本、jsonb 列）含有这段文字的地方：`表.列`。 */
	const plaintextIn = async (text: string) => {
		const columns = await query<{ table_name: string; column_name: string }>(
			`select table_name, column_name from information_schema.columns
			where table_schema = 'public' and data_type in ('text', 'jsonb', 'json', 'character varying', 'ARRAY')`,
		);
		const found: string[] = [];
		for (const { table_name, column_name } of columns) {
			const rows = await query<{ n: number }>(
				`select count(*)::int as n from "${table_name}" where "${column_name}"::text like $1`,
				[`%${text}%`],
			);
			if ((rows[0]?.n ?? 0) > 0) found.push(`${table_name}.${column_name}`);
		}
		return found;
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
		await api.setSecret("db-password", VALUE);
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	it("secret 参数写 default、普通参数写 secret_ref、密钥名不合规则：400 secret_param_default，什么都不保存，说明里不回显值", async () => {
		const id = await api.createOrchestration("写法");
		const refused = async (doc: unknown) => {
			const res = await save(id, doc);
			const text = await res.clone().text();
			expect(text).not.toContain(VALUE);
			return json<{ error: Problem }>(res, 400);
		};
		const withDefault = await refused(document(null, { default: VALUE }));
		expect(withDefault.error.code).toBe("secret_param_default");
		expect(withDefault.error.details).toEqual([
			{ node_id: "entry", param: "token", reason: "secret_default" },
		]);
		expect(withDefault.error.message).toContain("secret_ref");
		const notSecret = await refused(document("db-password", { secret: false }));
		expect(notSecret.error.details).toEqual([
			{ node_id: "entry", param: "token", reason: "ref_not_secret" },
		]);
		const badName = await refused(document("has space"));
		expect(badName.error.details).toEqual([
			{ node_id: "entry", param: "token", reason: "ref_invalid_name" },
		]);
		const check = await api.post(`/orchestrations/${id}/check`, {
			document: document(null, { default: VALUE }),
		});
		expect((await json<{ error: Problem }>(check, 400)).error.code).toBe("secret_param_default");
		expect(await api.headVersion(id)).toBe(0);
	});

	it("引用的密钥项目里没有：保存只提醒（secret_ref_unknown），预检阻断、不能触发；设好密钥之后照常", async () => {
		const id = await api.createOrchestration("没有的密钥");
		const saved = await json<{
			warnings: Array<{ code: string; node_id?: string; input?: string }>;
		}>(await save(id, document("later")), 201);
		expect(saved.warnings).toContainEqual(
			expect.objectContaining({ code: "secret_ref_unknown", node_id: "entry", input: "token" }),
		);
		const preflight = runsApi.preflight.response.parse(
			await api.getJson(`/orchestrations/${id}/preflight`),
		);
		expect(preflight.problems).toContainEqual(
			expect.objectContaining({ code: "secret_ref_unknown", node_id: "entry" }),
		);
		expect(preflight.params).toEqual([
			expect.objectContaining({ name: "token", secret_ref: "later" }),
		]);
		const refused = await api.trigger(id);
		expect((await json<{ error: Problem }>(refused, 400)).error.code).toBe("invalid_orchestration");

		await api.setSecret("later", VALUE);
		await json(await api.trigger(id), 201);
		expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
	});

	it("主链的默认值引用：节点拿到值，运行里参数是掩码、记下引用，版本里只有密钥名；重试拿到替换后的值；运行结束之后全库没有明文", async () => {
		const id = await api.orchestrationWith(document());
		const version = await api.getJson<{ document: unknown }>(`/orchestrations/${id}/head`);
		expect(JSON.stringify(version.document)).toContain('"secret_ref":"db-password"');
		const run = await json<{ id: string }>(await api.trigger(id), 201);
		const view = await runView(run.id);
		expect(view.params).toEqual({ token: MASK });
		expect(view.secret_refs).toEqual({ token: "db-password" });
		const first = await agent.nextAssign();
		expect(first.inputs.text).toBe(VALUE);
		await api.setSecret("db-password", REPLACED);
		await agent.fail(first, `boom ${VALUE}`);
		const second = await agent.nextAssign();
		expect(second.inputs.text).toBe(REPLACED);
		await agent.succeed(second, { out: `echo ${REPLACED}` });
		await eventually(async () =>
			expect(
				(
					await query<{ at: Date | null }>(
						"select vault_deleted_at as at from runs where id = $1",
						[run.id],
					)
				)[0]?.at,
			).not.toBeNull(),
		);
		expect(await plaintextIn(VALUE)).toEqual([]);
		expect(await plaintextIn(REPLACED)).toEqual([]);
	});

	it("请求里给了值、运行预设引用了别的密钥：用给的值，不用默认值的引用", async () => {
		const id = await api.orchestrationWith(document());
		const given = await json<{ id: string }>(
			await api.trigger(id, { token: "fake-given-1f2e" }),
			201,
		);
		expect((await agent.nextAssign()).inputs.text).toBe("fake-given-1f2e");
		expect((await runView(given.id)).secret_refs).toEqual({});

		await api.setSecret("other", "fake-other-7c3d");
		const preset = await json<{ id: string }>(
			await api.post(`/orchestrations/${id}/presets`, {
				name: "别的",
				params: [{ name: "token", secret_ref: "other" }],
			}),
			201,
		);
		const viaPreset = await json<{ id: string }>(
			await api.post(`/orchestrations/${id}/runs`, { preset: preset.id, params: {} }),
			201,
		);
		expect((await agent.nextAssign()).inputs.text).toBe("fake-other-7c3d");
		expect((await runView(viaPreset.id)).secret_refs).toEqual({ token: "other" });
	});

	it("子流程入口的默认值引用：子流程创建时取值，子流程里的节点拿到它，链实例里没有明文；密钥不在了，子流程的创建以配置错误失败", async () => {
		const sub = orchestration(
			[
				[{ id: "entry", kind: "entry", params: [] }, echo("a", { text: "before" }), spawn("x", {})],
				[
					{
						id: "sub",
						kind: "subflow_entry",
						name: "S",
						params: [param("k", { secret: true, secret_ref: "db-password" })],
					},
					echo("s1", { text: "${{ params.k }}" }),
				],
			],
			[["x", "sub"]],
		);
		const id = await api.orchestrationWith(sub);
		const run = await json<{ id: string }>(await api.trigger(id), 201);
		await agent.succeed(await agent.nextAssign(), { out: "ok" });
		expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
		const chains = await query<{ params: unknown }>(
			"select params from chain_instances where run_id = $1",
			[run.id],
		);
		expect(JSON.stringify(chains)).not.toContain(VALUE);

		// 触发之后、子流程创建之前密钥不在了（绕过删除的检查直接从库里删）：异步任务节点以配置错误失败。
		const second = await json<{ id: string }>(await api.trigger(id), 201);
		const before = await agent.nextAssign();
		await query("delete from project_secrets where name = 'db-password'");
		await agent.succeed(before, { out: "ok" });
		await eventually(async () => {
			const [task] = await query<{ error_kind: string; error_message: string }>(
				"select error_kind, error_message from tasks where run_id = $1 and node_id = 'x'",
				[second.id],
			);
			expect(task?.error_kind).toBe("config_error");
			expect(task?.error_message).toContain(
				"子流程参数 k 的默认值引用的项目密钥 db-password 在这个项目里没有",
			);
		});
		// 再触发时预检阻断。
		const refused = await api.trigger(id);
		expect((await json<{ error: Problem }>(refused, 400)).error.message).toContain("db-password");
	});

	it("会话没勾选「联调时可以使用项目密钥」：默认值的引用当作没有提供，必填的被拒；勾选之后照常", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			const alice = await accounts.user("alice");
			await accounts.member("default", alice, "project_admin");
			const session = await accounts.session(alice, "default");
			const sessionToken = await accounts.sessionTokenIn(session, alice, "default");
			const id = await api.orchestrationWith(document("db-password", { required: true }));
			const trigger = () =>
				cp.fetch(`/orchestrations/${id}/runs`, {
					method: "POST",
					headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
					body: JSON.stringify({ params: {} }),
				});
			const refused = await json<{ error: Problem }>(await trigger(), 400);
			expect(refused.error.code).toBe("secret_params_withheld");
			const admin = await accounts.personalToken(alice);
			expect(
				(
					await cp.fetch(`/sessions/${session}`, {
						method: "PATCH",
						headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
						body: JSON.stringify({ use_project_secrets: true }),
					})
				).status,
			).toBe(200);
			await json(await trigger(), 201);
			expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
		} finally {
			await accounts.close();
		}
	});

	it("被最新版本引用的密钥不能删：409 secret_in_use 写明场景、版本、节点和参数，used_by 也写明；新版本不再引用以后能删（旧版本里的不挡）", async () => {
		const id = await api.orchestrationWith(document(), "引用的场景");
		const use = {
			kind: "version",
			scenario_id: id,
			scenario: "引用的场景",
			version: 1,
			node_id: "entry",
			param: "token",
		};
		const listed = secretsApi.list.response.parse(await api.getJson("/projects/default/secrets"));
		expect(listed.secrets.find((s) => s.name === "db-password")?.used_by).toEqual([use]);
		const refused = await api.delete("/projects/default/secrets/db-password");
		const error = (await json<{ error: Problem }>(refused, 409)).error;
		expect(error.code).toBe("secret_in_use");
		expect(error.message).toContain(
			"场景「引用的场景」最新版本（第 1 版）里节点 entry 的参数 token 的默认值",
		);
		expect(error.details).toEqual([use]);

		await api.saveVersion(id, document(null));
		expect((await api.delete("/projects/default/secrets/db-password")).status).toBe(204);
	});
	it("会话没勾选时，引用了项目里没有的密钥的默认值不挡触发：默认值的引用本来就不用，会话自己给的值照常用；人的预检照样阻断", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			const alice = await accounts.user("alice");
			await accounts.member("default", alice, "project_admin");
			const session = await accounts.session(alice, "default");
			const sessionToken = await accounts.sessionTokenIn(session, alice, "default");
			const id = await api.orchestrationWith(document("nowhere"));
			const asSession = {
				authorization: `Bearer ${sessionToken}`,
				"content-type": "application/json",
			};
			const preflight = runsApi.preflight.response.parse(
				await json(await cp.fetch(`/orchestrations/${id}/preflight`, { headers: asSession }), 200),
			);
			expect(preflight.problems.map((p) => p.code)).not.toContain("secret_ref_unknown");
			const humanPreflight = runsApi.preflight.response.parse(
				await api.getJson(`/orchestrations/${id}/preflight`),
			);
			expect(humanPreflight.problems.map((p) => p.code)).toContain("secret_ref_unknown");
			await json(
				await cp.fetch(`/orchestrations/${id}/runs`, {
					method: "POST",
					headers: asSession,
					body: JSON.stringify({ params: { token: "fake-session-given-5a" } }),
				}),
				201,
			);
			expect((await agent.nextAssign()).inputs.text).toBe("fake-session-given-5a");
		} finally {
			await accounts.close();
		}
	});

	it("升级前开始、不在写入时打码的运行，升级后才创建子流程：不取密钥，异步任务节点以配置错误失败，两张表里都没有密钥的明文", async () => {
		const id = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [] },
						echo("a", { text: "before" }),
						spawn("x", {}),
					],
					[
						{
							id: "sub",
							kind: "subflow_entry",
							name: "S",
							params: [param("k", { secret: true, secret_ref: "db-password" })],
						},
						echo("s1", { text: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const run = await json<{ id: string }>(await api.trigger(id), 201);
		const first = await agent.nextAssign();
		// 模拟升级前开始的运行：读取时才打码。
		await query("update runs set masked_on_write = false where id = $1", [run.id]);
		await agent.succeed(first, { out: "ok" });
		await eventually(async () => {
			const [task] = await query<{ error_kind: string; error_message: string }>(
				"select error_kind, error_message from tasks where run_id = $1 and node_id = 'x'",
				[run.id],
			);
			expect(task?.error_kind).toBe("config_error");
			expect(task?.error_message).toContain("这次运行在升级之前开始，不能在里面取密钥");
		});
		const stored = await query(
			"select c.params, t.inputs from chain_instances c join tasks t on t.run_id = c.run_id where c.run_id = $1",
			[run.id],
		);
		expect(JSON.stringify(stored)).not.toContain(VALUE);
	});

	it("严格保存和删除密钥同时进行：删除先拿到锁时，严格保存等它提交之后看到引用了没有的密钥，不保存；最新版本不会引用没有的密钥", async () => {
		const id = await api.orchestrationWith(document(null));
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		try {
			// 一个连接先拿住密钥行的排他锁（删除密钥拿到锁、数过引用），严格保存要引用它。
			await holder.query("begin");
			await holder.query("select 1 from project_secrets where name = 'db-password' for update");
			const saving = api.post(`/orchestrations/${id}/versions`, {
				base_version: 1,
				document: document(),
				strict: true,
			});
			await expect
				.poll(async () => {
					// 另开一个连接查：事务里的 pg_stat_activity 是事务开始时的快照，不会变。
					const rows = await query<{ n: number }>(
						"select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%project_secrets%for share%'",
					);
					return rows[0]?.n;
				})
				.toBe(1);
			await holder.query("delete from project_secrets where name = 'db-password'");
			await holder.query("commit");
			const refused = await json<{
				error: Problem & { details: { warnings: Array<{ code: string }> } };
			}>(await saving, 400);
			expect(refused.error.code).toBe("strict_warnings");
			expect(refused.error.details.warnings.map((w) => w.code)).toContain("secret_ref_unknown");
			expect(await api.headVersion(id)).toBe(1);
		} finally {
			await holder.end();
		}
	});
});
