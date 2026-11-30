// 升级时把场景版本里 secret 参数的默认值搬成项目密钥（#503 第 3 个 PR，ADR 0034）：启动时、开始服务之前做完。同一个场景里同一个参数的
// 同一个值用一个密钥（名字「场景名-参数」），值不同的加序号；版本里的 default 换成 secret_ref。改写前后照默认值触发，节点拿到的值一样；
// 文档里不再有原值；再启动不再搬。升级前的版本直接改库里的文档模拟（新版本不允许写 secret 默认值）。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { secretsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { ProjectSecrets } from "../src/secrets/project-secrets.js";
import { openVaultKey } from "../src/secrets/vault-key.js";
import { moveVersionSecrets, rewriteDocument } from "../src/secrets/version-secret-move.js";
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
			}) as Parameters<typeof rewriteDocument>[0];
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
		const entryOf = (d: Awaited<ReturnType<typeof rewriteDocument>>) =>
			d?.document.nodes?.find((n) => n.id === "entry") as { params: unknown[] } | undefined;
		expect(entryOf(first)?.params).toEqual([
			{ name: "token", type: "string", secret: true, required: false, secret_ref: "token-1" },
			{ name: "host", type: "string", secret: false, required: false, default: "h" },
		]);
		expect(entryOf(again)?.params[0]).toMatchObject({ secret_ref: "token-1" });
		expect(entryOf(other)?.params[0]).toMatchObject({ secret_ref: "token-2" });
		expect(first?.count).toBe(1);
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

	it("每个值搬成一条密钥，版本改成引用；文档里不再有原值；照每一版的默认值触发（旧版本恢复之后触发），节点拿到的值和升级前一样；再启动不再搬", async () => {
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
		const sub = await agent.nextAssign();
		expect(sub.inputs.text).toBe(SUB);
		await agent.succeed(sub, { out: "ok" });
		// 旧版本：恢复第 1、2 版（恢复出来的新版本就是那一版的文档），照默认值触发，节点拿到的是那一版升级前的默认值。
		for (const number of [1, 2]) {
			const restored = await api.postEmpty(`/orchestrations/${id}/versions/${number}/restore`);
			expect(restored.status, await restored.clone().text()).toBe(201);
			expect((await api.trigger(id)).status).toBe(201);
			const old = await agent.nextAssign();
			expect(old.inputs.text).toBe(V1);
			await agent.succeed(old, { out: "ok" });
			const oldSub = await agent.nextAssign();
			expect(oldSub.inputs.text).toBe(SUB);
			await agent.succeed(oldSub, { out: "ok" });
		}

		const before = await secretNames();
		await cp.restart();
		expect(await secretNames()).toEqual(before);
	});
	it("默认值是 [] 和 [null] 的也搬；只换掉目标参数的 default 和 secret_ref，文档里别的字段（包括历史版本里的便签）原样保留", async () => {
		const doc = orchestration(
			[
				[
					{ id: "entry", kind: "entry", params: [param("cfg", { type: "json", secret: true })] },
					echo("a", { text: "${{ params.cfg }}" }),
				],
			],
			[],
		);
		const id = await api.orchestrationWith(doc, "空值");
		await api.saveVersion(id, doc);
		// 升级前的版本：默认值分别是 [] 和 [null]，还带着已移除的便签字段（读文档时会去掉它）。
		for (const [number, value] of [
			[1, "[]"],
			[2, "[null]"],
		] as const) {
			await query(
				`update orchestration_versions set document = jsonb_set(document, '{nodes,0,params,0,default}', $3::jsonb)
					|| '{"sticky_notes": [{"id": "n1", "text": "旧便签"}]}'::jsonb
				where orchestration_id = $1 and number = $2`,
				[id, number, value],
			);
		}
		const raw = async () =>
			(
				await query<{ raw: string }>(
					"select document::text as raw from orchestration_versions where orchestration_id = $1 order by number",
					[id],
				)
			).map(
				(r) => JSON.parse(r.raw) as { nodes: Array<{ params?: Array<Record<string, unknown>> }> },
			);
		const before = await raw();
		await cp.restart();
		const after = await raw();
		const expected = before.map((d, i) => {
			const copy = structuredClone(d);
			const target = copy.nodes[0]?.params?.[0] as Record<string, unknown>;
			delete target.default;
			target.secret_ref = i === 0 ? "空值-cfg" : "空值-cfg-2";
			return copy;
		});
		expect(after).toEqual(expected);
		expect(after[0]).toHaveProperty("sticky_notes", [{ id: "n1", text: "旧便签" }]);
	});

	it("做到一半退出：已经提交的场景不再动，没搬的下次接着搬；返回的数量只算这一次提交的", async () => {
		const first = await api.orchestrationWith(scenario, "甲");
		const second = await api.orchestrationWith(scenario, "乙");
		await oldDefaults(first, 1, V1);
		await oldDefaults(second, 1, V2);
		const database = openDatabase(cp.database.url, () => {});
		try {
			const secrets = new ProjectSecrets({
				db: database.db,
				clock: cp.clock,
				key: await openVaultKey(cp.dataDir, database.db),
			});
			// 第一个场景搬完、提交之后，搬第二个场景时退出（adopt 抛错，这个场景的事务回滚）。哪个先搬不固定。
			let firstScenario: string | undefined;
			const crashing = {
				adopt: async (...args: Parameters<ProjectSecrets["adopt"]>) => {
					const scenarioName = args[2].split("-")[0];
					firstScenario ??= scenarioName;
					if (scenarioName !== firstScenario) throw new Error("模拟中途退出");
					return secrets.adopt(...args);
				},
			};
			await expect(moveVersionSecrets(database.db, crashing)).rejects.toThrow("模拟中途退出");
			const names = async () =>
				(await query<{ name: string }>("select name from project_secrets order by name")).map(
					(r) => r.name,
				);
			expect(await names()).toEqual([`${firstScenario}-k`, `${firstScenario}-token`]);
			const leftValue = firstScenario === "甲" ? V2 : V1;
			expect(JSON.stringify(await query("select document from orchestration_versions"))).toContain(
				leftValue,
			);

			expect(await moveVersionSecrets(database.db, secrets)).toEqual({
				scenarios: 1,
				versions: 1,
				values: 2,
			});
			expect(await names()).toEqual(["乙-k", "乙-token", "甲-k", "甲-token"]);
			expect(await moveVersionSecrets(database.db, secrets)).toEqual({
				scenarios: 0,
				versions: 0,
				values: 0,
			});
		} finally {
			await database.close();
		}
	});
});
