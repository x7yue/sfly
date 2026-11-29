// 升级时把场景版本里 secret 参数的默认值搬成项目密钥（#503 第 3 个 PR，ADR 0034）：启动时、开始服务之前做完。同一个场景里同一个参数的
// 同一个值用一个密钥（名字「场景名-参数」），值不同的加序号；版本里的 default 换成 secret_ref。改写前后照默认值触发，节点拿到的值一样；
// 文档里不再有原值；再启动不再搬。升级前的版本直接改库里的文档模拟（新版本不允许写 secret 默认值）。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rewriteDocument } from "../src/secrets/version-secret-move.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const V1 = "fake-version-default-1-3a9e";
const V2 = "fake-version-default-2-b71c";
const SUB = "fake-subflow-default-5d02";

/** 主链入口：token（secret）、host（普通，默认 h）；子流程入口：k（secret）。都不写默认值，升级前的默认值另外写进库里。 */
const scenario = orchestration(
	[
		[
			{
				id: "entry",
				kind: "entry",
				params: [param("token", { secret: true }), param("host", { default: "h" })],
			},
			echo("a", { text: "${{ params.token }}" }),
			spawn("x", {}),
		],
		[
			{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k", { secret: true })] },
			echo("s1", { text: "${{ params.k }}" }),
		],
	],
	[["x", "sub"]],
);

describe("改写一份文档", () => {
	it("同一个参数的同一个值用同一个密钥，值不同的另起一个；普通参数和没有默认值的不动", async () => {
		const doc = (token: unknown) =>
			({
				...scenario,
				nodes: scenario.nodes.map((n) =>
					n.id === "entry"
						? {
								...n,
								params: [
									{ name: "token", type: "string", secret: true, required: false, default: token },
									{ name: "host", type: "string", secret: false, required: false, default: "h" },
								],
							}
						: n,
				),
			}) as unknown as StoredOrchestrationDocument;
		const adopted: Array<[string, unknown]> = [];
		const adopt = async (param: string, value: unknown) => {
			adopted.push([param, value]);
			return `${param}-${adopted.length}`;
		};
		const moved: Parameters<typeof rewriteDocument>[1] = [];
		const first = await rewriteDocument(doc(V1), moved, adopt);
		const again = await rewriteDocument(doc(V1), moved, adopt);
		const other = await rewriteDocument(doc(V2), moved, adopt);
		expect(adopted).toEqual([
			["token", V1],
			["token", V2],
		]);
		const entryOf = (d: StoredOrchestrationDocument | undefined) =>
			d?.nodes.find((n) => n.id === "entry") as { params: unknown[] } | undefined;
		expect(entryOf(first)?.params).toEqual([
			{ name: "token", type: "string", secret: true, required: false, secret_ref: "token-1" },
			{ name: "host", type: "string", secret: false, required: false, default: "h" },
		]);
		expect(entryOf(again)?.params[0]).toMatchObject({ secret_ref: "token-1" });
		expect(entryOf(other)?.params[0]).toMatchObject({ secret_ref: "token-2" });
		expect(await rewriteDocument(scenario as never, [], adopt)).toBeUndefined();
	});
});

describe("升级时搬场景版本里的 secret 默认值", () => {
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
	/** 把升级前的 secret 默认值写进某个版本的文档：主链 token 是 `token`，子流程 k 是 SUB。 */
	const oldDefaults = async (id: string, number: number, token: string) => {
		await query(
			`update orchestration_versions set document = jsonb_set(jsonb_set(document,
				'{nodes,0,params,0,default}', to_jsonb($3::text)),
				'{nodes,3,params,0,default}', to_jsonb($4::text))
			where orchestration_id = $1 and number = $2`,
			[id, number, token, SUB],
		);
	};
	const secretNames = async () =>
		secretsApi.list.response
			.parse(await api.getJson("/projects/default/secrets"))
			.secrets.map((s) => s.name);

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
	});
	afterEach(async () => {
		await agent?.disconnect();
		agent = undefined;
		await cp.close();
	});

	it("每个值搬成一条密钥，版本改成引用；文档里不再有原值；照默认值触发，节点拿到的值和升级前一样；再启动不再搬", async () => {
		const id = await api.orchestrationWith(scenario, "压测");
		await api.saveVersion(id, scenario);
		await api.saveVersion(id, scenario);
		// 第 1、2 版的 token 默认值相同，第 3 版换了一个；子流程的默认值三版都一样。
		await oldDefaults(id, 1, V1);
		await oldDefaults(id, 2, V1);
		await oldDefaults(id, 3, V2);
		// 项目里已经有和生成的名字相同的密钥：搬出来的加序号。
		await api.setSecret("压测-k", "fake-existing-0000");
		await cp.restart();

		const docs = await query<{ number: number; document: StoredOrchestrationDocument }>(
			"select number, document from orchestration_versions where orchestration_id = $1 order by number",
			[id],
		);
		const refs = docs.map(({ document }) =>
			document.nodes.flatMap((n) =>
				n.kind === "entry" || n.kind === "subflow_entry"
					? n.params.map((p) => `${p.name}:${p.secret_ref ?? ""}:${p.default ?? ""}`)
					: [],
			),
		);
		expect(refs).toEqual([
			["token:压测-token:", "host::h", "k:压测-k-2:"],
			["token:压测-token:", "host::h", "k:压测-k-2:"],
			["token:压测-token-2:", "host::h", "k:压测-k-2:"],
		]);
		expect(JSON.stringify(docs)).not.toMatch(new RegExp(`${V1}|${V2}|${SUB}`));
		const listed = secretsApi.list.response.parse(await api.getJson("/projects/default/secrets"));
		expect(listed.secrets.map((s) => s.name)).toEqual([
			"压测-k",
			"压测-k-2",
			"压测-token",
			"压测-token-2",
		]);
		expect(listed.secrets.find((s) => s.name === "压测-token-2")?.used_by).toEqual([
			expect.objectContaining({ kind: "version", version: 3, param: "token" }),
		]);

		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		expect((await api.trigger(id)).status).toBe(201);
		const main = await agent.nextAssign();
		expect(main.inputs.text).toBe(V2);
		await agent.succeed(main, { out: "ok" });
		expect((await agent.nextAssign()).inputs.text).toBe(SUB);

		const before = await secretNames();
		await cp.restart();
		expect(await secretNames()).toEqual(before);
	});
});
