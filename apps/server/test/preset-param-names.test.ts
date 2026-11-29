// 和对象原型同名的参数名（#910）：参数名的规则允许 `constructor`、`toString` 这类和继承属性同名的名字。预设的新建、视图、触发、
// 升级时的搬迁按名字取值之前都先看是不是自有属性，不会把继承来的函数当成引用或值。`__proto__` 更特殊（往普通对象上赋值改的是原型），
// 新保存的版本不许参数叫它（ADR 0034）；升级之前存下的版本里有的，启动时记一行警告，搬迁照样对。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { reservedParamVersions } from "../src/orchestrations/reserved-param-names.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { createPresetOk, listPresets, triggerWithPreset } from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECRET = "fake-ctor-secret-41c7e9";
const OLD = "fake-proto-old-value-8d2a";

/** 入口参数 `params`，节点 a 的输入 token、text 分别整值引用 `inputs` 里给的两个参数。 */
const scenario = (params: Array<Record<string, unknown>>, inputs: [string, string]) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { token: `\${{ params.${inputs[0]} }}`, text: `\${{ params.${inputs[1]} }}` },
		},
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});
/** `constructor`（secret）、`toString`（普通）、`valueOf`（普通，不放进预设）。 */
const INHERITED = [
	{ name: "constructor", type: "string", secret: true },
	{ name: "toString", type: "string" },
	{ name: "valueOf", type: "string" },
];

describe("和对象原型同名的参数名", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent | undefined;
	const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, args)).rows as T[];
		} finally {
			await client.end();
		}
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		await api.setSecret("ctor-token", SECRET);
	});
	afterEach(async () => {
		await agent?.disconnect();
		await cp.close();
	});

	it("constructor、toString：预设存成自有键，视图只列存下的参数，触发时运行记下引用、参数打码，节点拿到密钥的值和给的值", async () => {
		const id = await api.orchestrationWith(scenario(INHERITED, ["constructor", "toString"]));
		const preset = await createPresetOk(api, id, {
			name: "p",
			params: [
				{ name: "constructor", secret_ref: "ctor-token" },
				{ name: "toString", value: "t-1" },
			],
		});
		expect(preset.params).toEqual([
			{ name: "constructor", secret: true, secret_ref: "ctor-token" },
			{ name: "toString", secret: false, value: "t-1" },
		]);
		expect((await listPresets(api, id))[0]?.params).toEqual(preset.params);
		const res = await triggerWithPreset(api, id, preset.id, {});
		expect(res.status, await res.clone().text()).toBe(201);
		const runId = ((await res.json()) as { id: string }).id;
		const run = await api.run(runId);
		expect(run.params).toMatchObject({ constructor: "******", toString: "t-1", valueOf: null });
		expect(run.secret_refs).toEqual({ constructor: "ctor-token" });
		expect((await agent?.nextAssign())?.inputs).toEqual({ token: SECRET, text: "t-1" });
	});

	it("新保存的版本不许参数叫 __proto__：400 invalid_document，写明原因和位置，不产生版本；子流程入口也一样", async () => {
		const id = await api.createOrchestration("原型");
		const doc = scenario([{ name: "__proto__", type: "string" }], ["__proto__", "__proto__"]);
		for (const document of [
			doc,
			{
				...doc,
				nodes: [
					...doc.nodes,
					{
						id: "sub",
						kind: "subflow_entry",
						name: "S",
						params: [{ name: "__proto__", type: "string" }],
					},
				],
			},
		]) {
			const res = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
			const text = await res.text();
			expect(res.status, text).toBe(400);
			expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("invalid_document");
			expect(text).toContain("参数名 __proto__ 不能用");
		}
		expect(await api.headVersion(id)).toBe(0);
	});

	it("存量版本里有 __proto__ 参数：启动时能查出来（记警告用）；它上面存的 secret 值照样搬成项目密钥，预设行里不留原值，再启动不再搬", async () => {
		const id = await api.orchestrationWith(
			scenario(INHERITED, ["constructor", "toString"]),
			"原型",
		);
		// 升级前保存的版本：入口多一个叫 __proto__ 的 secret 参数（新版本保存不进去，直接改库）。
		await query(
			`update orchestration_versions set document = jsonb_insert(document, '{nodes,0,params,0}',
				'{"name": "__proto__", "type": "string", "secret": true}') where orchestration_id = $1`,
			[id],
		);
		const database = openDatabase(cp.database.url, () => {});
		try {
			expect(await reservedParamVersions(database.db)).toEqual([{ scenario: "原型", version: 1 }]);
		} finally {
			await database.close();
		}
		const presetId = randomUUID();
		await query(
			`insert into run_presets (id, orchestration_id, name, description, values, secret_params, secret_refs,
				created_at, updated_at, updated_by)
			values ($1, $2, '旧', '', $3::jsonb, '{__proto__}', null, now(), now(), '小红')`,
			[presetId, id, `{"__proto__": "${OLD}", "toString": "t-1"}`],
		);
		await cp.restart();
		const rows = async () =>
			query<{ refs: string; values: string }>(
				"select secret_refs::text as refs, values::text as values from run_presets where id = $1",
				[presetId],
			);
		const [row] = await rows();
		expect(row?.values).not.toContain(OLD);
		expect(JSON.parse(row?.values ?? "")).toEqual({ toString: "t-1" });
		expect(JSON.parse(row?.refs ?? "")).toEqual(JSON.parse('{"__proto__": "原型-旧-__proto__"}'));
		await cp.restart();
		expect(await rows()).toEqual([row]);
		const secrets = await query<{ name: string }>("select name from project_secrets order by name");
		expect(secrets.map((s) => s.name)).toEqual(["ctor-token", "原型-旧-__proto__"]);
	});
	it("存量版本里有 __proto__ 参数：照常能读；恢复它、复制这个场景、在它上面做局部编辑、检查它，都是 400 invalid_document，不产生新版本、不产生副本", async () => {
		const id = await api.orchestrationWith(
			scenario(INHERITED, ["constructor", "toString"]),
			"原型",
		);
		await api.saveVersion(id, scenario(INHERITED, ["constructor", "toString"]));
		// 升级前保存的第 1、2 版：入口多一个叫 __proto__ 的参数（新版本保存不进去，直接改库）。
		await query(
			`update orchestration_versions set document = jsonb_insert(document, '{nodes,0,params,0}',
				'{"name": "__proto__", "type": "string"}') where orchestration_id = $1`,
			[id],
		);
		const read = await api.get(`/orchestrations/${id}/versions/1`);
		expect(read.status).toBe(200);
		expect(await read.text()).toContain('"name":"__proto__"');
		const refused = async (res: Response) => {
			const text = await res.text();
			expect(res.status, text).toBe(400);
			expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("invalid_document");
			expect(text).toContain("参数名 __proto__ 不能用");
		};
		await refused(await api.postEmpty(`/orchestrations/${id}/versions/1/restore`));
		await refused(await api.post(`/orchestrations/${id}/copy`, { name: "副本" }));
		await refused(
			await api.post(`/orchestrations/${id}/edits`, {
				base_version: 2,
				operations: [{ op: "set", node: "a", field: "note", value: "看一眼" }],
			}),
		);
		const head = await api.getJson<{ document: unknown }>(`/orchestrations/${id}/head`);
		await refused(await api.post(`/orchestrations/${id}/check`, { document: head.document }));
		expect(await api.headVersion(id)).toBe(2);
		expect(await query("select id from orchestrations where name = '副本'")).toEqual([]);
	});
});
