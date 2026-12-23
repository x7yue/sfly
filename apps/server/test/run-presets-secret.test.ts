// 运行预设引用项目密钥（#503，ADR 0034）：预设里不存 secret 的值，按 secret 对待的参数只能引用密钥。响应里只有密钥名；
// 触发时节点拿到密钥当时的值，运行里参数是掩码、记下引用；请求里不能改；改声明、复制预设和场景、删除密钥各自的行为；
// 运行结束、副本删除之后整个库里没有原值的明文。值都是明显的假值。
// HTTP API + 假 Agent + 真实 PostgreSQL。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runsApi, secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import {
	copyPresetOk,
	createPreset,
	createPresetOk,
	errorOf,
	invalidPresetFields,
	listPresets,
	PRESET_PARAMS,
	type PresetParamBody,
	presetScenario as scenario,
	triggerWithPreset,
	updatePresetOk,
} from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const MASK = "******";
const SECRET = "fake-preset-ref-secret-3d7a91";
const REPLACED = "fake-preset-ref-replaced-b04c2e";

describe("运行预设引用项目密钥", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	let live: FakeAgent | undefined;
	const connect = async (name = "agent-a") => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name }, { clock: cp.clock });
		agents.push(agent);
		return agent;
	};
	/** 在线的 agent-a（第一次用到时才连接，之后复用）。 */
	const agentA = async () => (live ??= await connect());

	/** 场景和一个固定了 host、引用密钥 cluster-token 给 secret 参数 token 的预设。 */
	async function sceneWithRefPreset(params: Array<Record<string, unknown>> = PRESET_PARAMS) {
		const id = await api.orchestrationWith(scenario(params));
		const preset = await createPresetOk(api, id, {
			name: "压测 A 集群",
			params: [
				{ name: "host", value: "a.example" },
				{ name: "token", secret_ref: "cluster-token" },
			],
		});
		return { id, preset };
	}

	/** 用预设触发，返回运行 ID 和 Agent 收到的任务。 */
	async function triggered(orchestrationId: string, presetId: string, params = {}) {
		const res = await triggerWithPreset(api, orchestrationId, presetId, params);
		expect(res.status, await res.clone().text()).toBe(201);
		const runId = ((await res.json()) as { id: string }).id;
		return { runId, task: await (await agentA()).nextAssign() };
	}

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

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		live = undefined;
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		// 触发前的预检只要求 Agent 已注册。
		await (await connect()).disconnect();
		await api.setSecret("cluster-token", SECRET);
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("新建、列表、修改、复制、预检的响应里只有密钥名；节点拿到密钥的值，运行里参数是掩码、记下引用，日志打码", async () => {
		const id = await api.orchestrationWith(scenario());
		const body = {
			name: "压测 A 集群",
			params: [
				{ name: "host", value: "a.example" },
				{ name: "token", secret_ref: "cluster-token" },
			],
		};
		const created = await createPreset(api, id, body);
		expect(created.status, await created.clone().text()).toBe(201);
		const preset = (await created.clone().json()) as { id: string; params: unknown };
		expect(preset.params).toEqual([
			{ name: "host", secret: false, value: "a.example" },
			{ name: "token", secret: true, secret_ref: "cluster-token" },
		]);
		const responses = [
			created,
			await api.get(`/orchestrations/${id}/presets`),
			await api.patch(`/orchestrations/${id}/presets/${preset.id}`, { params: body.params }),
			await api.post(`/orchestrations/${id}/presets/${preset.id}/copy`, { name: "副本" }),
			await api.get(`/orchestrations/${id}/preflight`),
		];
		for (const res of responses) {
			expect(res.status).toBeLessThan(300);
			expect(await res.text()).not.toContain(SECRET);
		}

		const { runId, task } = await triggered(id, preset.id);
		expect(task.inputs).toMatchObject({ host: "a.example", token: SECRET });
		const run = runsApi.get.response.parse(await api.getJson(`/runs/${runId}`));
		expect(run.params).toMatchObject({ host: "a.example", token: MASK });
		expect(run.secret_refs).toEqual({ token: "cluster-token" });
		expect(run.preset?.params).toEqual(["host", "token"]);

		const agent = await agentA();
		agent.logs(task, [[1, `login with ${SECRET} ok`]]);
		await eventually(async () => {
			const { lines } = await api.getJson<{ lines: Array<{ text: string }> }>(
				`/tasks/${task.taskId}/logs`,
			);
			expect(lines.map((l) => l.text)).toEqual([`login with ${MASK} ok`]);
		});
		await agent.succeed(task, { v: `echo ${SECRET}` });
		await eventually(async () =>
			expect(
				(
					await query<{ at: Date | null }>(
						"select vault_deleted_at as at from runs where id = $1",
						[runId],
					)
				)[0]?.at,
			).not.toBeNull(),
		);
		const log = await readFile(join(cp.dataDir, "logs", runId, `${task.taskId}.jsonl`), "utf8");
		expect(log).not.toContain(SECRET);
		// 设值、触发、运行结束之后，整个库里没有原值的明文（密钥表里是密文）。
		expect(await plaintextIn(SECRET)).toEqual([]);
	});

	it("secret 参数只能引用密钥：给值（包括 ******）、引用项目里没有的密钥、两个都给、写 keep，都是 400 invalid_preset 并指出字段", async () => {
		const id = await api.orchestrationWith(scenario());
		const fields = async (params: Array<PresetParamBody & { keep?: unknown }>) =>
			invalidPresetFields(await createPreset(api, id, { name: "p", params }));
		expect(await fields([{ name: "token", value: "tok-x" }])).toEqual(["body.params.0.value"]);
		expect(await fields([{ name: "token", value: MASK }])).toEqual(["body.params.0.value"]);
		expect(await fields([{ name: "token", secret_ref: "nowhere" }])).toEqual([
			"body.params.0.secret_ref",
		]);
		expect(await fields([{ name: "token", secret_ref: "cluster-token", value: "tok-x" }])).toEqual([
			"body.params.0.secret_ref",
		]);
		expect(await fields([{ name: "token", secret_ref: "has space" }])).toEqual([
			"body.params.0.secret_ref",
		]);
		expect((await fields([{ name: "token", keep: true }])).length).toBeGreaterThan(0);
		const refused = await createPreset(api, id, {
			name: "p",
			params: [{ name: "token", secret_ref: "nowhere" }],
		});
		expect((await errorOf(refused)).details).toEqual([
			expect.objectContaining({ message: "这个项目里没有密钥 nowhere（参数 token 引用它）" }),
		]);
		expect(await listPresets(api, id)).toEqual([]);
	});

	it("别的项目里才有的密钥名：引用被拒，说法和没有这个密钥一样", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			await accounts.project("alpha");
		} finally {
			await accounts.close();
		}
		await api.setSecret("only-in-alpha", SECRET, "alpha");
		const id = await api.orchestrationWith(scenario());
		const refused = await createPreset(api, id, {
			name: "p",
			params: [{ name: "token", secret_ref: "only-in-alpha" }],
		});
		expect((await errorOf(refused)).details).toEqual([
			expect.objectContaining({ message: "这个项目里没有密钥 only-in-alpha（参数 token 引用它）" }),
		]);
	});

	it("编辑者看不到密钥列表，也能在预设里按名字引用密钥", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			const bob = await accounts.user("bob");
			await accounts.member("default", bob, "editor");
			const token = await accounts.personalToken(bob);
			const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
			expect((await cp.fetch("/projects/default/secrets", { headers: auth })).status).toBe(403);
			const id = await api.orchestrationWith(scenario());
			const res = await cp.fetch(`/orchestrations/${id}/presets`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({
					name: "p",
					params: [{ name: "token", secret_ref: "cluster-token" }],
				}),
			});
			expect(res.status, await res.clone().text()).toBe(201);
		} finally {
			await accounts.close();
		}
	});

	it("声明是普通参数的也能引用密钥：未覆盖时按 secret 打码，也允许本次运行临时覆盖", async () => {
		const id = await api.orchestrationWith(scenario());
		await api.setSecret("cluster-host", "fake-host-9f1e.example");
		const preset = await createPresetOk(api, id, {
			name: "p",
			params: [{ name: "host", secret_ref: "cluster-host" }],
		});
		expect(preset.params).toEqual([{ name: "host", secret: true, secret_ref: "cluster-host" }]);

		// 不覆盖时沿用预设引用的密钥，参数打码，overridden_params 为空。
		const { runId, task } = await triggered(id, preset.id);
		expect(task.inputs).toMatchObject({ host: "fake-host-9f1e.example" });
		const run = runsApi.get.response.parse(await api.getJson(`/runs/${runId}`));
		expect(run.params).toMatchObject({ host: MASK });
		expect(run.preset?.overridden_params).toEqual([]);

		// 临时传入普通值覆盖（即使碰巧与密钥原值相同也记为已临时覆盖，不泄露是否猜中）：仅本次生效，预设不变。
		const { runId: overriddenId, task: overriddenTask } = await triggered(id, preset.id, {
			host: "temp-host.example",
		});
		expect(overriddenTask.inputs).toMatchObject({ host: "temp-host.example" });
		const overriddenRun = runsApi.get.response.parse(await api.getJson(`/runs/${overriddenId}`));
		expect(overriddenRun.secret_refs).toEqual({});
		expect(overriddenRun.preset?.overridden_params).toEqual(["host"]);
	});

	it("声明是普通参数但在预设里引用密钥时，触发请求传 ****** 同样按占位符拒绝", async () => {
		const id = await api.orchestrationWith(scenario());
		await api.setSecret("cluster-host", "fake-host-9f1e.example");
		const preset = await createPresetOk(api, id, {
			name: "p",
			params: [{ name: "host", secret_ref: "cluster-host" }],
		});

		const refused = await api.post(`/orchestrations/${id}/runs`, {
			preset: preset.id,
			params: { host: MASK },
		});
		expect(refused.status).toBe(400);
		expect((await errorOf(refused)).code).toBe("invalid_params");
		expect((await api.getJson<{ runs: unknown[] }>(`/orchestrations/${id}/runs`)).runs).toEqual([]);

		// 不带这个预设时，声明为普通参数的 host 仍允许直接传字面 ******。
		const plain = await api.post(`/orchestrations/${id}/runs`, {
			params: { host: MASK, token: "plain-token-1" },
		});
		expect(plain.status, await plain.clone().text()).toBe(201);
		expect((await (await agentA()).nextAssign()).inputs).toMatchObject({ host: MASK });
	});

	it("触发时允许临时覆盖 secret 预设参数（临时值或换用项目密钥）：仅本次生效、不暴露原值；传 ****** 仍拒绝", async () => {
		const { id, preset } = await sceneWithRefPreset();
		await api.setSecret("other-token", "fake-other-token-77aa");

		// 1. 传掩码占位符 ******：按 placeholderParams 拒绝，不创建运行。
		const placeholder = await api.post(`/orchestrations/${id}/runs`, {
			preset: preset.id,
			params: { token: MASK },
		});
		expect(placeholder.status).toBe(400);
		expect((await errorOf(placeholder)).code).toBe("invalid_params");
		expect((await api.getJson<{ runs: unknown[] }>(`/orchestrations/${id}/runs`)).runs).toEqual([]);

		// 2. 传临时值（即使碰巧与密钥原值相同）：成功触发，记入 overridden_params（绝不通过与原值比对暴露是否猜中），
		// 运行参数打码，secret_refs 不再保留预设旧引用。
		for (const tempVal of [SECRET, "fake-temp-override-88bb"]) {
			const res = await api.post(`/orchestrations/${id}/runs`, {
				preset: preset.id,
				params: { token: tempVal },
			});
			expect(res.status, await res.clone().text()).toBe(201);
			const text = await res.clone().text();
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain(tempVal);
			const run = runsApi.trigger.response.parse(await res.json());
			expect(run.params).toMatchObject({ host: "a.example", token: MASK });
			expect(run.secret_refs).toEqual({});
			expect(run.preset).toEqual({
				id: preset.id,
				name: "压测 A 集群",
				params: ["host", "token"],
				overridden_params: ["token"],
			});
			expect((await (await agentA()).nextAssign()).inputs).toMatchObject({ token: tempVal });
		}

		// 3. 传不同的 secret_ref：用新密钥的值，记入 overridden_params，预设本身不变。
		const swapped = await api.post(`/orchestrations/${id}/runs`, {
			preset: preset.id,
			params: {},
			secret_refs: { token: "other-token" },
		});
		expect(swapped.status, await swapped.clone().text()).toBe(201);
		const swappedRun = runsApi.trigger.response.parse(await swapped.json());
		expect(swappedRun.params).toMatchObject({ host: "a.example", token: MASK });
		expect(swappedRun.secret_refs).toEqual({ token: "other-token" });
		expect(swappedRun.preset?.overridden_params).toEqual(["token"]);
		expect((await (await agentA()).nextAssign()).inputs).toMatchObject({
			token: "fake-other-token-77aa",
		});

		// 4. 传与预设相同的 secret_ref：不算覆盖（密钥名本身公开可见），overridden_params 为空。
		const sameRef = await api.post(`/orchestrations/${id}/runs`, {
			preset: preset.id,
			params: {},
			secret_refs: { token: "cluster-token" },
		});
		expect(sameRef.status, await sameRef.clone().text()).toBe(201);
		const sameRefRun = runsApi.trigger.response.parse(await sameRef.json());
		expect(sameRefRun.secret_refs).toEqual({ token: "cluster-token" });
		expect(sameRefRun.preset?.overridden_params).toEqual([]);
		expect((await (await agentA()).nextAssign()).inputs).toMatchObject({ token: SECRET });

		// 5. 预设本身未受任何影响。
		expect((await listPresets(api, id))[0]?.params).toEqual([
			{ name: "host", secret: false, value: "a.example" },
			{ name: "token", secret: true, secret_ref: "cluster-token" },
		]);
	});

	it("替换密钥的值之后，用预设触发拿到新值，预设不用改", async () => {
		const { id, preset } = await sceneWithRefPreset();
		expect((await triggered(id, preset.id)).task.inputs).toMatchObject({ token: SECRET });
		await api.setSecret("cluster-token", REPLACED);
		expect((await triggered(id, preset.id)).task.inputs).toMatchObject({ token: REPLACED });
	});

	it("声明从 secret 改成普通参数：引用照样是引用，未覆盖时仍打码；也允许临时覆盖；参数删掉之后预设失效", async () => {
		const { id, preset } = await sceneWithRefPreset();
		await api.saveVersion(
			id,
			scenario(PRESET_PARAMS.map((p) => (p.name === "token" ? { ...p, secret: false } : p))),
		);
		const [listed] = await listPresets(api, id);
		expect(listed?.params[1]).toEqual({ name: "token", secret: true, secret_ref: "cluster-token" });
		expect(listed?.status).toBe("ok");
		const { runId, task } = await triggered(id, preset.id);
		expect(task.inputs).toMatchObject({ token: SECRET });
		expect(runsApi.get.response.parse(await api.getJson(`/runs/${runId}`)).params).toMatchObject({
			token: MASK,
		});
		// 即使声明已改为普通参数，传临时值覆盖预设的密钥引用仍计入 overridden_params（即使与原密钥值相同也不比较原值）。
		const { runId: overriddenId, task: overriddenTask } = await triggered(id, preset.id, {
			token: SECRET,
		});
		expect(overriddenTask.inputs).toMatchObject({ token: SECRET });
		expect(
			runsApi.get.response.parse(await api.getJson(`/runs/${overriddenId}`)).preset
				?.overridden_params,
		).toEqual(["token"]);

		await api.saveVersion(id, scenario(PRESET_PARAMS.filter((p) => p.name !== "token")));
		const [gone] = await listPresets(api, id);
		expect(gone?.status).toBe("invalid");
		expect(gone?.problems).toEqual([
			{ param: "token", reason: "missing", message: "参数 token 已不存在" },
		]);
		expect(gone?.params[1]).toEqual({ name: "token", secret: true, secret_ref: "cluster-token" });
	});

	it("复制预设、复制场景：引用一起复制，按副本触发用的是同一个密钥", async () => {
		const { id, preset } = await sceneWithRefPreset();
		const copy = await copyPresetOk(api, id, preset.id, "副本");
		expect(copy.params).toEqual(preset.params);
		expect((await triggered(id, copy.id)).task.inputs).toMatchObject({ token: SECRET });

		const res = await api.post(`/orchestrations/${id}/copy`, { name: "场景副本" }, "小明");
		expect(res.status, await res.clone().text()).toBe(201);
		const copyId = ((await res.json()) as { id: string }).id;
		const copied = (await listPresets(api, copyId)).find((p) => p.name === "压测 A 集群");
		expect(copied?.params[1]).toEqual({ name: "token", secret: true, secret_ref: "cluster-token" });
		expect((await triggered(copyId, copied?.id ?? "")).task.inputs).toMatchObject({
			token: SECRET,
		});
	});

	it("被预设引用的密钥不能删：409 secret_in_use 写明引用处，密钥列表的 used_by 也写明；改掉引用以后能删", async () => {
		const { id, preset } = await sceneWithRefPreset();
		const listed = secretsApi.list.response.parse(await api.getJson("/projects/default/secrets"));
		const use = {
			kind: "preset",
			scenario_id: id,
			scenario: expect.any(String),
			preset_id: preset.id,
			preset: "压测 A 集群",
			param: "token",
		};
		expect(listed.secrets.find((s) => s.name === "cluster-token")?.used_by).toEqual([use]);

		const refused = await api.delete("/projects/default/secrets/cluster-token");
		expect(refused.status).toBe(409);
		const error = await errorOf(refused);
		expect(error.code).toBe("secret_in_use");
		expect(error.message).toContain("的运行预设「压测 A 集群」的参数 token");
		expect(error.details).toEqual([use]);

		await updatePresetOk(api, id, preset.id, { params: [{ name: "host", value: "a.example" }] });
		expect((await api.delete("/projects/default/secrets/cluster-token")).status).toBe(204);
	});

	it("引用的密钥不在了（绕过删除的检查，直接从库里删）：未覆盖时 400 secret_not_found；本次显式用新值或新密钥覆盖时允许触发", async () => {
		const { id, preset } = await sceneWithRefPreset();
		await api.setSecret("backup-token", REPLACED);
		await query("delete from project_secrets where name = 'cluster-token'");
		const res = await triggerWithPreset(api, id, preset.id, {});
		expect(res.status).toBe(400);
		const error = await errorOf(res);
		expect(error.code).toBe("secret_not_found");
		expect(error.message).toBe(
			"这个项目里没有密钥 cluster-token（运行预设「压测 A 集群」的参数 token 引用它）",
		);
		expect((await api.getJson<{ runs: unknown[] }>(`/orchestrations/${id}/runs`)).runs).toEqual([]);

		// 显式用临时值覆盖缺失密钥的参数：本次运行不依赖缺失的密钥，成功触发。
		const byValue = await triggerWithPreset(api, id, preset.id, { token: "temp-recovery-val" });
		expect(byValue.status, await byValue.clone().text()).toBe(201);
		const byValueRun = runsApi.trigger.response.parse(await byValue.json());
		expect(byValueRun.preset?.overridden_params).toEqual(["token"]);
		expect((await (await agentA()).nextAssign()).inputs).toMatchObject({
			token: "temp-recovery-val",
		});

		// 显式用存在的新密钥覆盖缺失密钥的参数：成功触发并取新密钥的值。
		const byRef = await api.post(`/orchestrations/${id}/runs`, {
			preset: preset.id,
			params: {},
			secret_refs: { token: "backup-token" },
		});
		expect(byRef.status, await byRef.clone().text()).toBe(201);
		const byRefRun = runsApi.trigger.response.parse(await byRef.json());
		expect(byRefRun.secret_refs).toEqual({ token: "backup-token" });
		expect(byRefRun.preset?.overridden_params).toEqual(["token"]);
		expect((await (await agentA()).nextAssign()).inputs).toMatchObject({ token: REPLACED });
	});
});
