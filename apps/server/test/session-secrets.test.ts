// 会话令牌触发的运行默认不解析 secret 参数（#497，ADR 0029「助手会话」）：场景版本里内嵌的默认值、运行预设里的值、传给子流程 secret 参数的
// 常量都当作没有提供，只用触发请求里给的值；会话勾选了「联调时可以使用项目密钥」才放行，触发时定下、记在运行上。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_MASK as MASK, runsApi, sessionsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WITHHELD_REASON } from "../src/runs/withheld-secrets.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { withSecretLimits } from "./support/secret-limits.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const DEFAULT = "fake-default-6a1f0c";
const PRESET = "fake-preset-93be2d";
const GIVEN = "fake-given-4d7e81";
const CONSTANT = "fake-constant-2c5b9f";

interface Problem {
	code: string;
	message: string;
}

describe("会话令牌触发的运行不解析 secret 参数", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let agent: FakeAgent;
	let alice: string;
	let session: string;
	let sessionToken: string;
	let personal: string;

	const as = (token: string, method: string, body?: unknown): RequestInit => ({
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const send = (token: string, method: string, path: string, body?: unknown) =>
		cp.fetch(path, as(token, method, body));
	/** 设项目密钥（人的「管理」凭据测试里没有，走测试用的 API 客户端）。 */
	const setSecret = (name: string, value: unknown) => new ApiClient(cp).setSecret(name, value);
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	/** 用这个凭据在默认项目里建一个场景、存一个版本，返回场景 ID。 */
	const scenarioBy = async (token: string, document: unknown) => {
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
	const trigger = (token: string, id: string, body: { params?: unknown; preset?: string } = {}) =>
		send(token, "POST", `/orchestrations/${id}/runs`, { params: {}, ...body });
	const allowSecrets = async (value: boolean) =>
		sessionsApi.update.response.parse(
			await json(
				await send(personal, "PATCH", `/sessions/${session}`, { use_project_secrets: value }),
				200,
			),
		);
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};
	const runView = async (runId: string) =>
		runsApi.get.response.parse(await json(await send(personal, "GET", `/runs/${runId}`), 200));

	beforeEach(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		alice = await accounts.user("alice");
		await accounts.member("default", alice, "editor");
		session = await accounts.session(alice, "default");
		sessionToken = await accounts.sessionTokenIn(session, alice, "default");
		personal = await accounts.personalToken(alice);
		await publishPackage(cp, "stub", "1.0.0", {
			echo: ["out"],
			need: { outputs: [], inputs: { properties: { n: { type: "string" } }, required: ["n"] } },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
		// 会话触发的运行只能派发到勾选了的 Agent（#495）。
		await accounts.grantAgent(session, "agent-a");
		// 场景里 secret 参数的默认值引用这两个项目密钥。
		await setSecret("default-secret", DEFAULT);
		await setSecret("default-cfg", { on: "y" });
	});
	afterEach(async () => {
		await agent.disconnect();
		await accounts.close();
		await cp.close();
	});

	it("「联调时可以使用项目密钥」：会话令牌改不了（403），人能改，会话视图里看得到", async () => {
		const refused = await send(sessionToken, "PATCH", `/sessions/${session}`, {
			use_project_secrets: true,
		});
		expect(refused.status).toBe(403);
		const [row] = await query<{ use_project_secrets: boolean }>(
			"select use_project_secrets from sessions where id = $1",
			[session],
		);
		expect(row?.use_project_secrets).toBe(false);
		expect((await allowSecrets(true)).use_project_secrets).toBe(true);
		const view = sessionsApi.get.response.parse(
			await json(await send(personal, "GET", `/sessions/${session}`), 200),
		);
		expect(view.use_project_secrets).toBe(true);
	});

	it("必填 secret 参数只有场景里的默认值：没勾选时触发被拒（只用已发布的节点），勾选之后照常运行、节点收到默认值", async () => {
		const id = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [
								param("token", { secret: true, required: true, secret_ref: "default-secret" }),
							],
						},
						echo("a", { text: "${{ params.token }}" }),
					],
				],
				[],
			),
		);
		const refused = await json<{ error: Problem & { details: string[] } }>(
			await trigger(sessionToken, id),
			400,
		);
		expect(refused.error.code).toBe("secret_params_withheld");
		expect(refused.error.message).toContain("参数 token 是 secret 参数");
		expect(refused.error.message).toContain(WITHHELD_REASON);
		expect(await query("select id from runs")).toEqual([]);

		await allowSecrets(true);
		const run = await json<{ id: string }>(await trigger(sessionToken, id), 201);
		const a = await agent.nextAssign();
		expect(a.inputs.text).toBe(DEFAULT);
		expect((await runView(run.id)).secrets_withheld).toBe(false);
	});

	it("会话在触发请求里给的值照常用：节点收到它，日志里是掩码；运行和会话里的记录标着不解析", async () => {
		const id = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [
								param("token", { secret: true, required: true, secret_ref: "default-secret" }),
							],
						},
						echo("a", { text: "${{ params.token }}" }),
					],
				],
				[],
			),
		);
		const run = await json<{ id: string }>(
			await trigger(sessionToken, id, { params: { token: GIVEN } }),
			201,
		);
		const a = await agent.nextAssign();
		expect(a.inputs.text).toBe(GIVEN);
		agent.logs(a, [[1, `using ${GIVEN}`]]);
		await agent.sync();
		const file = await readFile(join(cp.dataDir, "logs", run.id, `${a.taskId}.jsonl`), "utf8");
		expect(file).toContain(`using ${MASK}`);
		expect(file).not.toContain(GIVEN);
		expect((await runView(run.id)).secrets_withheld).toBe(true);
		const [record] = await query<{ payload: Record<string, unknown> }>(
			"select payload from session_events where session_id = $1 and type = 'platform' and payload->>'kind' = 'run'",
			[session],
		);
		expect(record?.payload).toMatchObject({ kind: "run", run_id: run.id, secrets_withheld: true });
	});

	it("复制带内嵌默认值和预设引用密钥的场景，会话触发副本：值和引用都当作没有提供，必填的被拒，节点收不到原值", async () => {
		const source = await scenarioBy(
			personal,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [
								param("token", { secret: true, required: true, secret_ref: "default-secret" }),
								param("extra", { secret: true, secret_ref: "default-secret" }),
							],
						},
						echo("a", { text: "${{ params.token }}" }),
						echo("b", { text: "${{ params.extra }}" }),
					],
				],
				[],
			),
		);
		await setSecret("preset-token", PRESET);
		await json(
			await send(personal, "POST", `/orchestrations/${source}/presets`, {
				name: "引用密钥",
				params: [{ name: "token", secret_ref: "preset-token" }],
			}),
			201,
		);
		const copy = (
			await json<{ id: string }>(
				await send(sessionToken, "POST", `/orchestrations/${source}/copy`, { name: "联调副本" }),
				201,
			)
		).id;
		const [preset] = await query<{ id: string }>(
			"select id from run_presets where orchestration_id = $1",
			[copy],
		);
		if (!preset) throw new Error("预设没有跟着复制过去");

		for (const body of [{}, { preset: preset.id }]) {
			const refused = await json<{ error: Problem }>(await trigger(sessionToken, copy, body), 400);
			expect(refused.error.code).toBe("secret_params_withheld");
		}
		const run = await json<{ id: string }>(
			await trigger(sessionToken, copy, { preset: preset.id, params: { token: GIVEN } }),
			201,
		);
		const a = await agent.nextAssign();
		expect(a.inputs.text).toBe(GIVEN);
		await agent.succeed(a);
		const b = await agent.nextAssign();
		expect(b.inputs.text).toBeNull();
		await agent.succeed(b);
		await eventually(async () => expect((await runView(run.id)).status).toBe("success"));
		const inputs = await query<{ inputs: unknown }>("select inputs from tasks where run_id = $1", [
			run.id,
		]);
		expect(JSON.stringify(inputs)).not.toContain(DEFAULT);
		expect(JSON.stringify(inputs)).not.toContain(PRESET);
	});

	it("可选的 secret 参数被整值引用、节点要求字符串：派发失败，错误信息写明会话触发的运行不解析 secret 参数；预检给会话一条警告", async () => {
		const id = await scenarioBy(sessionToken, {
			...orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [param("opt", { secret: true, secret_ref: "default-secret" })],
						},
						{
							id: "c",
							kind: "package",
							package: "stub",
							node: "need",
							inputs: { n: "${{ params.opt }}" },
						},
					],
				],
				[],
			),
		});
		const preflight = runsApi.preflight.response.parse(
			await json(await send(sessionToken, "GET", `/orchestrations/${id}/preflight`), 200),
		);
		expect(preflight.problems).toEqual([]);
		expect(preflight.warnings.filter((w) => w.code === "secret_param_withheld")).toEqual([
			expect.objectContaining({ message: expect.stringContaining("参数 opt 是 secret 参数") }),
		]);
		const human = runsApi.preflight.response.parse(
			await json(await send(personal, "GET", `/orchestrations/${id}/preflight`), 200),
		);
		expect(human.warnings.map((w) => w.code)).not.toContain("secret_param_withheld");

		const run = await json<{ id: string }>(await trigger(sessionToken, id), 201);
		await eventually(async () => expect((await runView(run.id)).status).toBe("failed"));
		const [task] = await query<{ error_kind: string; error_message: string }>(
			"select error_kind, error_message from tasks where run_id = $1 and node_id = 'c'",
			[run.id],
		);
		expect(task?.error_kind).toBe("config_error");
		expect(task?.error_message).toContain(`${WITHHELD_REASON}：opt 是 null`);
	});

	/** 会话读到的预检。 */
	const sessionPreflight = async (id: string) =>
		runsApi.preflight.response.parse(
			await json(await send(sessionToken, "GET", `/orchestrations/${id}/preflight`), 200),
		);

	it("子流程的 secret 参数由常量或默认值提供：必填的触发时就拒绝、预检给同样的阻断，可选的节点拿到 null、预检给警告", async () => {
		const required = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[{ id: "entry", kind: "entry", params: [] }, spawn("x", { k: CONSTANT })],
					[
						{
							id: "sub",
							kind: "subflow_entry",
							name: "S",
							params: [param("k", { secret: true, required: true })],
						},
						echo("s1", { text: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const refused = await json<{ error: Problem & { details: string[] } }>(
			await trigger(sessionToken, required),
			400,
		);
		expect(refused.error.code).toBe("secret_params_withheld");
		expect(refused.error.message).toContain(
			"子流程 S（sub） 的 secret 参数 k 由异步任务节点 x 传的值（不是整值引用的都当作常量）提供",
		);
		// 预检给的阻断就是触发时拒绝的那几条（同一份结果，按原计划看拿掉了什么）。
		const blocked = await sessionPreflight(required);
		expect(
			blocked.problems.filter((p) => p.code === "secret_params_withheld").map((p) => p.message),
		).toEqual(refused.error.details);

		const optional = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[{ id: "entry", kind: "entry", params: [] }, spawn("x", { k: CONSTANT })],
					[
						{
							id: "sub",
							kind: "subflow_entry",
							name: "S",
							params: [
								param("k", { secret: true }),
								param("d", { secret: true, secret_ref: "default-secret" }),
							],
						},
						echo("s1", { text: "${{ params.k }}", other: "${{ params.d }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const warned = await sessionPreflight(optional);
		expect(warned.problems).toEqual([]);
		const nulls = warned.warnings
			.filter((w) => w.code === "secret_param_withheld")
			.map((w) => w.message);
		expect(nulls).toEqual([
			expect.stringContaining("子流程 S（sub） 的 secret 参数 k 由异步任务节点 x 传的值"),
			expect.stringContaining(
				"子流程 S（sub） 的 secret 参数 d 由它自己的默认值（引用项目密钥 default-secret）提供",
			),
		]);
		for (const message of nulls) expect(message).toContain("节点拿到 null");
		await json(await trigger(sessionToken, optional), 201);
		const s1 = await agent.nextAssign();
		expect(s1.inputs).toEqual({ text: null, other: null });
	});

	it("说明里子流程的写法和别处一样（#436）：名称为空写「未命名子流程」，名称就是节点 ID 时只写 ID，不拿节点 ID 兜底", async () => {
		const withName = (name: string) =>
			scenarioBy(
				sessionToken,
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, spawn("x", { k: CONSTANT })],
						[
							{ id: "sub", kind: "subflow_entry", name, params: [param("k", { secret: true })] },
							echo("s1", { text: "${{ params.k }}" }),
						],
					],
					[["x", "sub"]],
				),
			);
		const withheld = async (id: string) =>
			(await sessionPreflight(id)).warnings
				.filter((w) => w.code === "secret_param_withheld")
				.map((w) => w.message);
		expect(await withheld(await withName(""))).toEqual([
			expect.stringContaining(
				"子流程 未命名子流程（sub） 的 secret 参数 k 由异步任务节点 x 传的值",
			),
		]);
		expect(await withheld(await withName("sub"))).toEqual([
			expect.stringContaining("子流程 sub 的 secret 参数 k 由异步任务节点 x 传的值"),
		]);
	});

	it("触发之后改勾选：这次运行的重试和中途创建的子流程照旧按触发时的决定", async () => {
		const id = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [param("token", { secret: true, secret_ref: "default-secret" })],
						},
						{ ...echo("a", { text: "${{ params.token }}" }), retries: 1 },
						spawn("x", { k: CONSTANT }),
					],
					[
						{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k", { secret: true })] },
						echo("s1", { text: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const run = await json<{ id: string }>(await trigger(sessionToken, id), 201);
		const a1 = await agent.nextAssign();
		expect(a1.inputs.text).toBeNull();
		await allowSecrets(true);
		await agent.fail(a1, "flaky");
		const a2 = await agent.nextAssign();
		expect(a2.attempt).toBe(2);
		expect(a2.inputs.text).toBeNull();
		await agent.succeed(a2);
		const s1 = await agent.nextAssign();
		expect(s1.inputs.text).toBeNull();
		expect((await runView(run.id)).secrets_withheld).toBe(true);

		// 对照：勾选之后新触发的运行解析默认值和常量。
		const allowed = await json<{ id: string }>(await trigger(sessionToken, id), 201);
		const a = await agent.nextAssign();
		expect(a.inputs.text).toBe(DEFAULT);
		await agent.succeed(a);
		expect((await agent.nextAssign()).inputs.text).toBe(CONSTANT);
		expect((await runView(allowed.id)).secrets_withheld).toBe(false);
	});

	it("人触发的运行照常解析默认值和预设里的值", async () => {
		const id = await scenarioBy(
			personal,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [
								param("token", { secret: true, required: true, secret_ref: "default-secret" }),
							],
						},
						echo("a", { text: "${{ params.token }}" }),
					],
				],
				[],
			),
		);
		const run = await json<{ id: string }>(await trigger(personal, id), 201);
		expect((await agent.nextAssign()).inputs.text).toBe(DEFAULT);
		expect((await runView(run.id)).secrets_withheld).toBe(false);
	});
	it("副本里把 secret 参数改成普通参数、删掉、删掉后以普通参数重新出现：预设里的引用照样是引用，会话用这个预设触发拿不到它，请求里给的值照常用", async () => {
		const entry = (params: unknown[]) =>
			orchestration(
				[[{ id: "entry", kind: "entry", params }, echo("a", { text: "${{ params.token }}" })]],
				[],
			);
		const source = await scenarioBy(personal, entry([param("token", { secret: true })]));
		await setSecret("preset-token", PRESET);
		await json(
			await send(personal, "POST", `/orchestrations/${source}/presets`, {
				name: "引用密钥",
				params: [{ name: "token", secret_ref: "preset-token" }],
			}),
			201,
		);
		const copy = (
			await json<{ id: string }>(
				await send(sessionToken, "POST", `/orchestrations/${source}/copy`, { name: "联调副本" }),
				201,
			)
		).id;
		const [preset] = await query<{ id: string }>(
			"select id from run_presets where orchestration_id = $1",
			[copy],
		);
		if (!preset) throw new Error("预设没有跟着复制过去");
		let base = 1;
		for (const [what, params] of [
			["改成普通参数", [param("token")]],
			["删掉", []],
			["以普通参数重新出现", [param("token")]],
		] as const) {
			await json(
				await send(sessionToken, "POST", `/orchestrations/${copy}/versions`, {
					base_version: base,
					document: entry([...params]),
				}),
				201,
			);
			base += 1;
			if (params.length === 0) continue;
			// 引用还在库里：人读到的是引用；会话的预检里这个预设不固定它（这次触发不用它）。
			const [stored] = await query<{ values: unknown; secret_refs: unknown }>(
				"select values, secret_refs from run_presets where id = $1",
				[preset.id],
			);
			expect(stored, what).toEqual({ values: {}, secret_refs: { token: "preset-token" } });
			const human = runsApi.preflight.response.parse(
				await json(await send(personal, "GET", `/orchestrations/${copy}/preflight`), 200),
			);
			expect(human.presets[0]?.params, what).toEqual([
				{ name: "token", secret: true, secret_ref: "preset-token" },
			]);
			const mine = await send(sessionToken, "GET", `/orchestrations/${copy}/preflight`);
			const own = runsApi.preflight.response.parse(await json(mine.clone(), 200));
			expect(own.presets[0], what).toMatchObject({ params: [], status: "ok" });
			expect(await mine.text(), what).not.toContain(PRESET);

			await json(await trigger(sessionToken, copy, { preset: preset.id }), 201);
			const a = await agent.nextAssign();
			expect(a.inputs.text, what).toBeNull();
			await agent.succeed(a);
			await json(
				await trigger(sessionToken, copy, { preset: preset.id, params: { token: GIVEN } }),
				201,
			);
			const b = await agent.nextAssign();
			expect(b.inputs.text, what).toBe(GIVEN);
			await agent.succeed(b);
			// 人用这个预设触发：引用照常固定，请求里再给值就拒绝。
			const locked = await json<{ error: Problem }>(
				await trigger(personal, copy, { preset: preset.id, params: { token: GIVEN } }),
				400,
			);
			expect(locked.error.code, what).toBe("preset_param_locked");
		}
	});

	it("传给子流程 secret 参数的值只有整个值就是一个引用才保留：引用加文字、两段引用夹文字、含引用的对象和数组都当作没有提供", async () => {
		const subflowParams = ["whole", "before", "after", "between", "obj", "arr"];
		const document = (required: boolean) =>
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("host")] },
						spawn("x", {
							whole: "${{ params.host }}",
							before: "k-${{ params.host }}",
							after: "${{ params.host }}-k",
							between: "${{ params.host }}-k-${{ params.host }}",
							obj: { host: "${{ params.host }}", key: CONSTANT },
							arr: ["${{ params.host }}", CONSTANT],
						}),
					],
					[
						{
							id: "sub",
							kind: "subflow_entry",
							name: "S",
							params: subflowParams.map((name) =>
								param(name, {
									type: name === "obj" || name === "arr" ? "json" : "string",
									secret: true,
									required: required && name !== "whole",
								}),
							),
						},
						echo(
							"s1",
							Object.fromEntries(subflowParams.map((name) => [name, `\${{ params.${name} }}`])),
						),
					],
				],
				[["x", "sub"]],
			);

		const optional = await scenarioBy(sessionToken, document(false));
		await json(await trigger(sessionToken, optional, { params: { host: "h-1" } }), 201);
		const s1 = await agent.nextAssign();
		expect(s1.inputs).toEqual({
			whole: "h-1",
			before: null,
			after: null,
			between: null,
			obj: null,
			arr: null,
		});
		await agent.succeed(s1);

		const required = await scenarioBy(sessionToken, document(true));
		const refused = await json<{ error: Problem & { details: string[] } }>(
			await trigger(sessionToken, required, { params: { host: "h-1" } }),
			400,
		);
		expect(refused.error.code).toBe("secret_params_withheld");
		expect(refused.error.details).toHaveLength(5);
		for (const name of ["before", "after", "between", "obj", "arr"]) {
			expect(refused.error.message).toContain(`secret 参数 ${name} 由异步任务节点 x 传的值`);
		}
		expect(refused.error.message).toContain("改成整值引用");
		expect(refused.error.message).not.toContain("secret 参数 whole");
		// 人触发照常解析，两段引用夹文字按字符串拼接。
		await json(await trigger(personal, required, { params: { host: "h-1" } }), 201);
		expect((await agent.nextAssign()).inputs).toMatchObject({
			whole: "h-1",
			before: "k-h-1",
			between: "h-1-k-h-1",
			obj: { host: "h-1", key: CONSTANT },
		});
	});

	it("不解析的常量不进这次运行的原值集合：节点日志里出现它时原样（它在这次运行里不是 secret 值）", async () => {
		const id = await scenarioBy(
			sessionToken,
			orchestration(
				[
					[{ id: "entry", kind: "entry", params: [] }, spawn("x", { k: CONSTANT }), echo("p")],
					[
						{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k", { secret: true })] },
						echo("s1", { text: "${{ params.k }}" }),
					],
				],
				[["x", "sub"]],
			),
		);
		const run = await json<{ id: string }>(await trigger(sessionToken, id), 201);
		const first = await agent.nextAssign();
		agent.logs(first, [[1, `saw ${CONSTANT}`]]);
		await agent.sync();
		const file = await readFile(join(cp.dataDir, "logs", run.id, `${first.taskId}.jsonl`), "utf8");
		expect(file).toContain(`saw ${CONSTANT}`);
	});

	it("不解析的常量和默认值不参与大小的检查：可选的子流程 secret 参数的常量超过上限，会话照样能触发，预检也不报", async () => {
		await withSecretLimits({ automatonChars: 64 }, async () => {
			const id = await scenarioBy(
				sessionToken,
				orchestration(
					[
						[
							{ id: "entry", kind: "entry", params: [] },
							spawn("x", { k: `${CONSTANT}-${"x".repeat(200)}` }),
						],
						[
							{
								id: "sub",
								kind: "subflow_entry",
								name: "S",
								params: [param("k", { secret: true })],
							},
							echo("s1", { text: "${{ params.k }}" }),
						],
					],
					[["x", "sub"]],
				),
			);
			const problems = runsApi.preflight.response.parse(
				await json(await send(sessionToken, "GET", `/orchestrations/${id}/preflight`), 200),
			).problems;
			expect(problems.map((p) => p.code)).not.toContain("secret_params_too_large");
			await json(await trigger(sessionToken, id), 201);
			expect((await agent.nextAssign()).inputs.text).toBeNull();
		});
	});

	it("预设里存的普通值，参数后来声明成 secret：不解析时先去掉它，请求里给的新值照常触发；人的预设失效", async () => {
		const id = await scenarioBy(
			personal,
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("token")] },
						echo("a", { text: "${{ params.token }}" }),
					],
				],
				[],
			),
		);
		const preset = await json<{ id: string }>(
			await send(personal, "POST", `/orchestrations/${id}/presets`, {
				name: "旧的",
				params: [{ name: "token", value: PRESET }],
			}),
			201,
		);
		await json(
			await send(personal, "POST", `/orchestrations/${id}/versions`, {
				base_version: 1,
				document: orchestration(
					[
						[
							{
								id: "entry",
								kind: "entry",
								params: [param("token", { secret: true, required: true })],
							},
							echo("a", { text: "${{ params.token }}" }),
						],
					],
					[],
				),
			}),
			201,
		);
		// 新版本把 token 声明成 secret：预设里存的是普通值。预检和触发看同一份：会话的预检里这个预设能用、不固定 token；人的预检里它失效。
		const own = runsApi.preflight.response.parse(
			await json(await send(sessionToken, "GET", `/orchestrations/${id}/preflight`), 200),
		);
		expect(own.presets[0]).toMatchObject({ params: [], status: "ok", problems: [] });
		const human = runsApi.preflight.response.parse(
			await json(await send(personal, "GET", `/orchestrations/${id}/preflight`), 200),
		);
		expect(human.presets[0]?.status).toBe("invalid");
		expect(human.presets[0]?.problems).toEqual([
			expect.objectContaining({ reason: "secret_value" }),
		]);
		await json(
			await send(sessionToken, "POST", `/orchestrations/${id}/runs`, {
				preset: preset.id,
				params: { token: GIVEN },
			}),
			201,
		);
		expect((await agent.nextAssign()).inputs.text).toBe(GIVEN);
		const refused = await json<{ error: Problem }>(
			await trigger(personal, id, { preset: preset.id }),
			409,
		);
		expect(refused.error.code).toBe("preset_invalid");
	});

	it("预检和触发看同一份大小：普通参数的默认值经整值引用传给子流程 secret 参数，超过上限时会话的预检给警告，照默认值触发被拒", async () => {
		await withSecretLimits({ automatonChars: 64 }, async () => {
			const id = await scenarioBy(
				sessionToken,
				orchestration(
					[
						[
							{
								id: "entry",
								kind: "entry",
								params: [param("host", { default: `${CONSTANT}-${"x".repeat(200)}` })],
							},
							spawn("x", { k: "${{ params.host }}" }),
						],
						[
							{
								id: "sub",
								kind: "subflow_entry",
								name: "S",
								params: [param("k", { secret: true })],
							},
							echo("s1", { text: "${{ params.k }}" }),
						],
					],
					[["x", "sub"]],
				),
			);
			const preflight = runsApi.preflight.response.parse(
				await json(await send(sessionToken, "GET", `/orchestrations/${id}/preflight`), 200),
			);
			expect(preflight.warnings.filter((w) => w.code === "secret_params_too_large")).toEqual([
				expect.objectContaining({ message: expect.stringContaining("子流程 S（sub） 的参数 k") }),
			]);
			const refused = await json<{ error: Problem & { details: Problem[] } }>(
				await trigger(sessionToken, id),
				400,
			);
			expect(refused.error.details.map((p) => p.code)).toEqual(["secret_params_too_large"]);
			// 触发时给了更小的值就能触发（预检给的是警告，不是阻断）。
			await json(await trigger(sessionToken, id, { params: { host: "h-1" } }), 201);
		});
	});

	it("预设里的引用不套到同名参数上：引用不用之后，现在的普通默认值不算进 secret 的大小，预检不报、用这个预设触发照常", async () => {
		await withSecretLimits({ automatonChars: 64 }, async () => {
			const big = `${CONSTANT}-${"x".repeat(200)}`;
			const id = await scenarioBy(
				personal,
				orchestration(
					[
						[
							{ id: "entry", kind: "entry", params: [param("token", { secret: true })] },
							echo("a", { text: "${{ params.token }}" }),
						],
					],
					[],
				),
			);
			await setSecret("preset-token", PRESET);
			const preset = await json<{ id: string }>(
				await send(personal, "POST", `/orchestrations/${id}/presets`, {
					name: "引用密钥",
					params: [{ name: "token", secret_ref: "preset-token" }],
				}),
				201,
			);
			// 新版本：token 改成普通参数，带一个超过上限的普通默认值；场景里没有别的 secret 参数。
			await json(
				await send(personal, "POST", `/orchestrations/${id}/versions`, {
					base_version: 1,
					document: orchestration(
						[
							[
								{ id: "entry", kind: "entry", params: [param("token", { default: big })] },
								echo("a", { text: "${{ params.token }}" }),
							],
						],
						[],
					),
				}),
				201,
			);
			const own = await sessionPreflight(id);
			expect(own.warnings.map((w) => w.code)).not.toContain("secret_params_too_large");
			expect(own.problems).toEqual([]);
			expect(own.presets[0]).toMatchObject({ params: [], status: "ok" });
			await json(await trigger(sessionToken, id, { preset: preset.id }), 201);
			expect((await agent.nextAssign()).inputs.text).toBe(big);
		});
	});

	it("预检的短值警告只看这次触发会用的值：会话不解析的 secret 默认值和预设引用的密钥的值不报，人照常报", async () => {
		const id = await scenarioBy(
			personal,
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [
								param("cfg", { type: "json", secret: true, secret_ref: "default-cfg" }),
								param("opts", { type: "json", secret: true }),
							],
						},
						echo("a", { text: "${{ params.cfg }}", other: "${{ params.opts }}" }),
					],
				],
				[],
			),
		);
		await setSecret("short-opts", { mode: "a" });
		await json(
			await send(personal, "POST", `/orchestrations/${id}/presets`, {
				name: "短值",
				params: [{ name: "opts", secret_ref: "short-opts" }],
			}),
			201,
		);
		const shortLeaves = async (token: string) =>
			runsApi.preflight.response
				.parse(await json(await send(token, "GET", `/orchestrations/${id}/preflight`), 200))
				.warnings.filter((w) => w.code === "secret_short_leaf").length;
		expect(await shortLeaves(personal)).toBe(2);
		expect(await shortLeaves(sessionToken)).toBe(0);
		await allowSecrets(true);
		expect(await shortLeaves(sessionToken)).toBe(2);
	});
});
