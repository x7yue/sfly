// 运行预设里和对象原型同名的参数名（#910 第 2 轮）：参数名的规则允许 `__proto__`、`constructor`。按名字往普通对象上赋值时，
// `__proto__` 改的是原型、不产生自有属性，`constructor` 会读到继承来的函数。新建预设、读取视图、触发、升级时的搬迁都只认自有键：
// 引用不丢、不会多出一条，搬迁后预设行里不留原值。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import {
	createPresetOk,
	listPresets,
	presetScenario,
	triggerWithPreset,
} from "./support/presets.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECRET = "fake-proto-secret-41c7e9";
const OLD = "fake-proto-old-value-8d2a";

/**
 * 入口参数：`__proto__`（secret）、`constructor`（普通）、`toString`（普通，不放进预设）。节点的输入名用普通的名字：请求体里以
 * `__proto__` 为键的 JSON 会被控制面拒绝，参数名只出现在值里。
 */
const PARAMS = [
	{ name: "__proto__", type: "string", secret: true },
	{ name: "constructor", type: "string" },
	{ name: "toString", type: "string" },
];
const scenario = () => ({
	...presetScenario(PARAMS),
	nodes: [
		{ id: "entry", kind: "entry", params: PARAMS },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { token: "${{ params.__proto__ }}", ctor: "${{ params.constructor }}" },
		},
	],
});

describe("和对象原型同名的预设参数", () => {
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
		await api.setSecret("proto-token", SECRET);
	});
	afterEach(async () => {
		await agent?.disconnect();
		await cp.close();
	});

	it("新建时 __proto__ 的引用和 constructor 的值都存成自有键；视图只列存下的参数；触发时节点拿到密钥的值", async () => {
		const id = await api.orchestrationWith(scenario());
		const preset = await createPresetOk(api, id, {
			name: "p",
			params: [
				{ name: "__proto__", secret_ref: "proto-token" },
				{ name: "constructor", value: "c-1" },
			],
		});
		expect(preset.params).toEqual([
			{ name: "__proto__", secret: true, secret_ref: "proto-token" },
			{ name: "constructor", secret: false, value: "c-1" },
		]);
		const [row] = await query<{ refs: string; values: string }>(
			"select secret_refs::text as refs, values::text as values from run_presets where id = $1",
			[preset.id],
		);
		expect(JSON.parse(row?.refs ?? "")).toEqual(JSON.parse('{"__proto__": "proto-token"}'));
		expect(JSON.parse(row?.values ?? "")).toEqual({ constructor: "c-1" });
		expect((await listPresets(api, id))[0]?.params).toEqual(preset.params);

		const res = await triggerWithPreset(api, id, preset.id, {});
		expect(res.status, await res.clone().text()).toBe(201);
		expect((await agent?.nextAssign())?.inputs).toEqual({ token: SECRET, ctor: "c-1" });
	});

	it("升级时搬 __proto__ 上存的 secret 值：搬成项目密钥、预设引用它，预设行里不留原值，再启动不再搬", async () => {
		const id = await api.orchestrationWith(scenario(), "原型");
		const presetId = randomUUID();
		await query(
			`insert into run_presets (id, orchestration_id, name, description, values, secret_params, secret_refs,
				created_at, updated_at, updated_by)
			values ($1, $2, '旧', '', $3::jsonb, '{__proto__}', null, now(), now(), '小红')`,
			[
				presetId,
				id,
				JSON.stringify({ constructor: "c-1" }).replace("{", `{"__proto__": "${OLD}", `),
			],
		);
		await cp.restart();
		const [row] = await query<{ refs: string; values: string }>(
			"select secret_refs::text as refs, values::text as values from run_presets where id = $1",
			[presetId],
		);
		expect(row?.values).not.toContain(OLD);
		expect(JSON.parse(row?.values ?? "")).toEqual({ constructor: "c-1" });
		expect(JSON.parse(row?.refs ?? "")).toEqual(JSON.parse('{"__proto__": "原型-旧-__proto__"}'));
		await cp.restart();
		const secrets = await query<{ name: string }>("select name from project_secrets order by name");
		expect(secrets.map((s) => s.name)).toEqual(["proto-token", "原型-旧-__proto__"]);
	});
});
