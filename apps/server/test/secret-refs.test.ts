// 触发请求引用项目密钥（#503 的第 2 个 PR 的前一半，ADR 0029「密钥」）：运行里只记引用，派发时从项目密钥取当时的值（重试时密钥已被替换
// 就拿新值，新旧两个值都打码）；密钥被删掉之后的派发以配置错误失败；运行结束、副本删除之后整个库里没有原值的明文。
// 会话没勾选「联调时可以使用项目密钥」时不能引用（#497）。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_MASK as MASK, runsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = "fake-ref-secret-0c7d41";
const REPLACED = "fake-ref-secret-replaced-9e2b";

interface Problem {
	code: string;
	message: string;
	details?: unknown;
}

describe("触发请求引用项目密钥", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let agent: FakeAgent;
	let admin: string;
	let alice: string;

	const send = (token: string, method: string, path: string, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	const setSecret = async (name: string, value: unknown, project = "default") =>
		expect(
			(await send(admin, "PUT", `/projects/${project}/secrets/${name}`, { value })).status,
		).toBeLessThan(300);
	const scenario = async (document: unknown, token = admin) => {
		const { id } = await json<{ id: string }>(
			await send(token, "POST", "/projects/default/orchestrations", {
				name: `场景 ${Math.random()}`,
			}),
			201,
		);
		await json(
			await send(token, "POST", `/orchestrations/${id}/versions`, { base_version: 0, document }),
			201,
		);
		return id;
	};
	const trigger = (id: string, body: Record<string, unknown>, token = admin) =>
		send(token, "POST", `/orchestrations/${id}/runs`, { params: {}, ...body });
	const runView = async (runId: string) =>
		runsApi.get.response.parse(await json(await send(admin, "GET", `/runs/${runId}`), 200));
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};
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

	/** 入口参数 token（secret）和 host；a 打印 token；a 可以重试一次。 */
	const document = (tokenDecl: Record<string, unknown> = { secret: true }) =>
		orchestration(
			[
				[
					{ id: "entry", kind: "entry", params: [param("token", tokenDecl), param("host")] },
					{ ...echo("a", { text: "${{ params.token }}" }), retries: 1 },
				],
			],
			[],
		);

	beforeEach(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		alice = await accounts.user("alice");
		await accounts.member("default", alice, "project_admin");
		admin = await accounts.personalToken(alice);
		await publishPackage(cp, "stub", "1.0.0", {
			echo: ["out", "spare"],
			need: { outputs: [], inputs: { properties: { n: { type: "number" } }, required: ["n"] } },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
	});
	afterEach(async () => {
		await agent.disconnect();
		await accounts.close();
		await cp.close();
	});

	it("节点拿到密钥的值；运行里只记引用、参数是掩码，日志里是掩码；运行结束、副本删除之后整个库里没有原值的明文", async () => {
		await setSecret("db-password", VALUE);
		const id = await scenario(document());
		const run = await json<{ id: string }>(
			await trigger(id, { params: { host: "h-1" }, secret_refs: { token: "db-password" } }),
			201,
		);
		const view = await runView(run.id);
		expect(view.params).toEqual({ token: MASK, host: "h-1" });
		expect(view.secret_refs).toEqual({ token: "db-password" });
		const a = await agent.nextAssign();
		expect(a.inputs.text).toBe(VALUE);
		agent.logs(a, [[1, `using ${VALUE}`]]);
		await agent.sync();
		await agent.succeed(a, { out: `echo ${VALUE}` });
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
		const log = await readFile(join(cp.dataDir, "logs", run.id, `${a.taskId}.jsonl`), "utf8");
		expect(log).toContain(`using ${MASK}`);
		expect(log).not.toContain(VALUE);
		expect(await plaintextIn(VALUE)).toEqual([]);
		expect(JSON.stringify(await runView(run.id))).not.toContain(VALUE);
	});

	it("重试时按引用重新取值：中途把密钥换掉，重试拿到新值；新旧两个值在日志里都打码", async () => {
		await setSecret("db-password", VALUE);
		const id = await scenario(document());
		const run = await json<{ id: string }>(
			await trigger(id, { secret_refs: { token: "db-password" } }),
			201,
		);
		const first = await agent.nextAssign();
		expect(first.inputs.text).toBe(VALUE);
		await setSecret("db-password", REPLACED);
		await agent.fail(first, `boom ${VALUE}`);
		const second = await agent.nextAssign();
		expect(second.attempt).toBe(2);
		expect(second.inputs.text).toBe(REPLACED);
		agent.logs(second, [[1, `old ${VALUE} new ${REPLACED}`]]);
		await agent.sync();
		const log = await readFile(join(cp.dataDir, "logs", run.id, `${second.taskId}.jsonl`), "utf8");
		expect(log).toContain(`old ${MASK} new ${MASK}`);
		const [task] = await query<{ error_message: string }>(
			"select error_message from tasks where id = $1",
			[first.taskId],
		);
		expect(task?.error_message).toBe(`boom ${MASK}`);
	});

	it("密钥在派发之前被删掉：这次派发以配置错误失败，写明是哪个参数、哪个密钥，节点收不到任务", async () => {
		await setSecret("db-password", VALUE);
		const id = await scenario(document());
		const run = await json<{ id: string }>(
			await trigger(id, { secret_refs: { token: "db-password" } }),
			201,
		);
		const first = await agent.nextAssign();
		expect((await send(admin, "DELETE", "/projects/default/secrets/db-password")).status).toBe(204);
		await agent.fail(first, "boom");
		await eventually(async () => expect((await runView(run.id)).status).toBe("failed"));
		const [retry] = await query<{ error_kind: string; error_message: string }>(
			"select error_kind, error_message from tasks where run_id = $1 and attempt = 2",
			[run.id],
		);
		expect(retry?.error_kind).toBe("config_error");
		expect(retry?.error_message).toContain("参数 token 引用的项目密钥 db-password 已经删除");
		await agent.expectNoAssign();
	});

	/** 入口参数 token（secret）；a 之后接 b，b 的输入是 `inputs`；收到 a 的派发后（可选地）删掉密钥，返回 b 的任务。 */
	const nextAfterDelete = async (
		inputs: Record<string, unknown>,
		deleteSecret: boolean,
		outputs: Record<string, unknown> = {},
	) => {
		await setSecret("db-password", VALUE);
		const id = await scenario(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
						echo("a", { text: "${{ params.token }}" }),
						echo("b", inputs),
					],
				],
				[],
			),
		);
		const run = await json<{ id: string }>(
			await trigger(id, { secret_refs: { token: "db-password" } }),
			201,
		);
		const a = await agent.nextAssign();
		if (deleteSecret) {
			const removed = await send(admin, "DELETE", "/projects/default/secrets/db-password");
			expect(removed.status).toBe(204);
		}
		await agent.succeed(a, outputs);
		await eventually(async () => expect((await runView(run.id)).status).toBe("failed"));
		await agent.expectNoAssign();
		const [b] = await query<{ error_kind: string; error_message: string }>(
			"select error_kind, error_message from tasks where run_id = $1 and node_id = 'b'",
			[run.id],
		);
		return b;
	};

	it("密钥在派发之前被删掉：输入没有引用前面节点的输出时，这次派发同样以配置错误失败", async () => {
		const b = await nextAfterDelete({ n: "plain" }, true);
		expect(b?.error_kind).toBe("config_error");
		expect(b?.error_message).toContain("参数 token 引用的项目密钥 db-password 已经删除");
	});

	it("密钥在派发之前被删掉：输入还引用了缺失的输出时，先报密钥", async () => {
		const inputs = { n: "${{ nodes.a.outputs.spare }}" };
		const deleted = await nextAfterDelete(inputs, true);
		expect(deleted?.error_kind).toBe("config_error");
		expect(deleted?.error_message).toContain("参数 token 引用的项目密钥 db-password 已经删除");
		expect(deleted?.error_message).not.toContain("is missing");
	});

	it("密钥在派发之前被删掉：输入太大时，先报密钥", async () => {
		const inputs = Object.fromEntries(
			Array.from({ length: 5 }, (_, i) => [`n${i}`, "${{ nodes.a.outputs.spare }}"]),
		);
		const spare = "x".repeat(900_000);
		const deleted = await nextAfterDelete(inputs, true, { spare });
		expect(deleted?.error_kind).toBe("config_error");
		expect(deleted?.error_message).toContain("参数 token 引用的项目密钥 db-password 已经删除");
		expect(deleted?.error_message).not.toContain("输入太大");
		const present = await nextAfterDelete(inputs, false, { spare });
		expect(present?.error_kind).toBe("config_error");
		expect(present?.error_message).toContain("输入太大");
	}, 60_000);

	it("输入引用了缺失的输出：密钥都在时报缺失的输出", async () => {
		const present = await nextAfterDelete({ n: "${{ nodes.a.outputs.spare }}" }, false);
		expect(present?.error_kind).toBe("config_error");
		expect(present?.error_message).toContain("output 'spare' of nodes.a is missing");
	});

	it("没有这个密钥（包括别的项目里才有的名字）：400 secret_not_found，写明参数和名字，说法一样，没有建出运行", async () => {
		await accounts.project("alpha");
		await accounts.member("alpha", alice, "project_admin");
		await setSecret("only-in-alpha", VALUE, "alpha");
		const id = await scenario(document());
		for (const name of ["only-in-alpha", "nowhere"]) {
			const refused = await json<{ error: Problem }>(
				await trigger(id, { secret_refs: { token: name } }),
				400,
			);
			expect(refused.error.code).toBe("secret_not_found");
			expect(refused.error.message).toBe(`这个项目里没有密钥 ${name}（参数 token 引用它）`);
		}
		expect(await query("select id from runs")).toEqual([]);
	});

	it("没有声明的参数、同时给了值、预设固定的参数、值的类型不对：400，说明里不回显值", async () => {
		await setSecret("db-password", VALUE);
		const id = await scenario(document());
		const undeclared = await json<{ error: Problem }>(
			await trigger(id, { secret_refs: { nope: "db-password" } }),
			400,
		);
		expect(undeclared.error.message).toContain("参数 nope 没有声明");
		const both = await json<{ error: Problem }>(
			await trigger(id, { params: { token: "x" }, secret_refs: { token: "db-password" } }),
			400,
		);
		expect(both.error.message).toContain("不能同时在 params 里给值、又在 secret_refs 里引用密钥");
		const preset = await json<{ id: string }>(
			await send(admin, "POST", `/orchestrations/${id}/presets`, {
				name: "固定 host",
				params: [{ name: "host", value: "h-1" }],
			}),
			201,
		);
		const locked = await json<{ error: Problem }>(
			await trigger(id, { preset: preset.id, secret_refs: { host: "db-password" } }),
			400,
		);
		expect(locked.error.code).toBe("preset_param_locked");

		const typed = await scenario(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("n", { type: "number", secret: true })] },
						{
							id: "c",
							kind: "package",
							package: "stub",
							node: "need",
							inputs: { n: "${{ params.n }}" },
						},
					],
				],
				[],
			),
		);
		const mismatch = await trigger(typed, { secret_refs: { n: "db-password" } });
		const text = await mismatch.text();
		expect(mismatch.status, text).toBe(400);
		expect(text).toContain("invalid_params");
		expect(text).not.toContain(VALUE);
		// 声明是普通参数的也一样：引用了密钥，它的值在检查的说明里同样打码。
		const plainTyped = await scenario(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("n", { type: "json" })] },
						{
							id: "c",
							kind: "package",
							package: "stub",
							node: "need",
							inputs: { n: "${{ params.n }}" },
						},
					],
				],
				[],
			),
		);
		const plainMismatch = await trigger(plainTyped, { secret_refs: { n: "db-password" } });
		const plainText = await plainMismatch.text();
		expect(plainMismatch.status, plainText).toBe(400);
		expect(plainText).toContain("param_input_type_mismatch");
		expect(plainText).toContain(MASK);
		expect(plainText).not.toContain(VALUE);
		expect(await query("select id from runs")).toEqual([]);
	});

	it("会话没勾选「联调时可以使用项目密钥」：不能引用，400 secret_params_withheld 写明放行办法；勾选之后照常", async () => {
		await setSecret("db-password", VALUE);
		const session = await accounts.session(alice, "default");
		const sessionToken = await accounts.sessionTokenIn(session, alice, "default");
		await accounts.grantAgent(session, "agent-a");
		const id = await scenario(document());
		const refused = await json<{ error: Problem }>(
			await trigger(id, { secret_refs: { token: "db-password" } }, sessionToken),
			400,
		);
		expect(refused.error.code).toBe("secret_params_withheld");
		expect(refused.error.message).toContain("参数 token 引用了项目密钥 db-password");
		expect(refused.error.message).toContain("勾选「联调时可以使用项目密钥」");
		expect(
			(await send(admin, "PATCH", `/sessions/${session}`, { use_project_secrets: true })).status,
		).toBe(200);
		await json(await trigger(id, { secret_refs: { token: "db-password" } }, sessionToken), 201);
		expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
	});

	it("经整值引用传给子流程的 secret 参数：子流程创建时取密钥当时的值，子流程里的节点拿到它", async () => {
		await setSecret("db-password", VALUE);
		const id = await scenario(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
						spawn("x", { k: "${{ params.token }}" }),
					],
					[
						{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k", { secret: true })] },
						echo("s1", { text: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const run = await json<{ id: string }>(
			await trigger(id, { secret_refs: { token: "db-password" } }),
			201,
		);
		expect((await agent.nextAssign()).inputs.text).toBe(VALUE);
		const chains = await query<{ params: unknown }>(
			"select params from chain_instances where run_id = $1",
			[run.id],
		);
		expect(JSON.stringify(chains)).not.toContain(VALUE);
	});
});
