// 场景版本里 secret 参数的默认值（#503，ADR 0034）：保存时的写法检查、复制、保存时的警告。
// secret 参数不能写 default，默认值只能引用项目密钥（secret_ref）；写法不对 400 secret_param_default。
// HTTP API + 假 Agent + 真实 PostgreSQL。
import {
	type OrchestrationDocument,
	orchestrationsApi,
	runsApi,
	settledSchema,
} from "@sfly/schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { presetScenario } from "./support/presets.js";
import {
	DEFAULT_SECRETS,
	type ErrorBody,
	MASK,
	PARAMS,
	PIN,
	REFS,
	SECRET,
	SECRET_JSON,
	type VersionBody,
} from "./support/secret-default-refs.js";
import { paramsOf, storedDocument } from "./support/stored-document.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("场景版本里 secret 参数的默认值：保存、复制、警告", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	const connect = async () => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		agents.push(agent);
		return agent;
	};
	/** 起一个控制面：发布 stub 包，设好默认值引用的项目密钥，注册 agent-a（触发前的预检只要求 Agent 已注册）。 */
	const start = async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		for (const [name, value] of Object.entries(DEFAULT_SECRETS)) await api.setSecret(name, value);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await (await connect()).disconnect();
	};
	const stop = async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp?.close();
	};
	/** 只读写文档的测试共用一个控制面；要触发运行的测试每个用例一个（假 Agent 重连会重新分配上一个用例留下的任务）。 */
	const sharedControlPlane = () => {
		beforeAll(start, 120_000);
		afterAll(stop);
	};
	const controlPlanePerTest = () => {
		beforeEach(start, 120_000);
		afterEach(stop);
	};

	const head = (id: string) => api.getJson<VersionBody>(`/orchestrations/${id}/head`);
	/** 以场景最新版本为编辑起点保存（和 `sfly scenario push` 一样带着 base_version）。 */
	const saveOn = (id: string, base: number, document: unknown) =>
		api.post(`/orchestrations/${id}/versions`, { base_version: base, document });
	/** 读出最新版本、改一改、再存回去：「下载、修改、再上传」。 */
	async function roundTrip(id: string, edit: (document: OrchestrationDocument) => void = () => {}) {
		const { number, document } = await head(id);
		const edited = structuredClone(document);
		edit(edited);
		return saveOn(id, number, edited);
	}
	/** 文档里入口节点的第 index 个参数（可以直接改）。 */
	const paramAt = (document: OrchestrationDocument, index: number, nodeId = "entry") => {
		const found = paramsOf(document, nodeId)[index];
		if (!found) throw new Error(`${nodeId} 没有第 ${index} 个参数`);
		return found;
	};
	const withoutFirstParam = (document: OrchestrationDocument) => {
		const entry = document.nodes[0];
		if (entry?.kind === "entry") entry.params = entry.params.slice(1);
	};
	const errorOf = async (res: Response): Promise<ErrorBody["error"]> =>
		((await res.json()) as ErrorBody).error;
	/** 响应文本里不能出现的原值：字符串、json 里的字符串、数字。 */
	const RAW = [SECRET, SECRET_JSON, String(PIN), "test-secret-replaced"];
	/** 断言一个响应的全部文本（成功的、失败的、message 和 details）里没有任何 secret 原值。 */
	const expectNoRaw = (what: string, text: string) => {
		for (const raw of RAW) expect(text, `${what}：不能出现 ${raw}`).not.toContain(raw);
	};
	const headVersionOf = async (id: string) =>
		(await api.getJson<{ head_version: number }>(`/orchestrations/${id}`)).head_version;
	/** 一个场景：入口参数 PARAMS。 */
	const scenario = (params: Array<Record<string, unknown>> = PARAMS(), name = "secret 默认值") =>
		api.orchestrationWith(presetScenario(params), name);

	describe("保存：secret 参数只能引用密钥，写 default 被拒绝", () => {
		sharedControlPlane();

		/** 保存被 400 `secret_param_default` 拒绝：details 是 `expected`，响应里没有写进去的值，什么都没有保存。 */
		const expectRefused = async (
			res: Response,
			expected: Array<{ node_id: string; param: string; reason: string }>,
			versionBefore: number | undefined,
			id: string,
		) => {
			const text = await res.text();
			expect(res.status, text).toBe(400);
			expectNoRaw("被拒绝的保存", text);
			const { error } = JSON.parse(text) as ErrorBody;
			expect(error.code).toBe("secret_param_default");
			expect(error.details).toEqual(expected);
			if (versionBefore !== undefined) expect(await headVersionOf(id)).toBe(versionBefore);
		};

		it("读出来原样保存：新版本里的引用不变（库里的文档逐项相同），响应里没有密钥的值", async () => {
			const id = await scenario();
			const res = await roundTrip(id);
			expect(res.status, await res.clone().text()).toBe(201);
			const text = await res.text();
			expectNoRaw("保存", text);
			expect(paramsOf(JSON.parse(text).document)).toEqual(REFS);
			const v1 = await storedDocument(cp, id, 1);
			const v2 = await storedDocument(cp, id, 2);
			expect(paramsOf(v2)).toEqual(paramsOf(v1));
			expect(paramsOf(v2)[0]?.secret_ref).toBe("token-default");
			expect(paramsOf(v2)[3]?.secret_ref).toBe("opts-default");
		});

		it("改了别的字段（默认 Agent、别的节点、参数说明）再保存：secret 参数的引用不变", async () => {
			const id = await scenario();
			const res = await roundTrip(id, (document) => {
				document.default_agent = "agent-b";
				paramAt(document, 1).description = "区域";
				paramAt(document, 0).description = "访问令牌";
			});
			expect(res.status, await res.clone().text()).toBe(201);
			const v2 = await storedDocument(cp, id, 2);
			expect(v2.default_agent).toBe("agent-b");
			expect(paramsOf(v2)[0]).toMatchObject({
				secret_ref: "token-default",
				description: "访问令牌",
			});
		});

		it("局部编辑（#470）存出的新版本：secret 参数的引用不变（逐项相同）", async () => {
			const id = await scenario();
			const res = await api.post(`/orchestrations/${id}/edits`, {
				base_version: 1,
				operations: [
					{ op: "set", node: "entry", field: "display_name", value: "开始" },
					{ op: "set", node: "a", field: "inputs.token", value: "${{ params.token }}" },
				],
			});
			expect(res.status, await res.clone().text()).toBe(201);
			const [v1, v2] = [await storedDocument(cp, id, 1), await storedDocument(cp, id, 2)];
			expect(paramsOf(v2)).toEqual(paramsOf(v1));
			expect(paramsOf(v2)[0]?.secret_ref).toBe("token-default");
		});

		it("改成引用别的密钥再保存：存的是新的密钥名，读出来也是；去掉引用再保存：新版本没有默认值", async () => {
			const id = await scenario();
			await api.setSecret("token-other", "test-secret-replaced");
			const changed = await roundTrip(id, (document) => {
				paramAt(document, 0).secret_ref = "token-other";
			});
			expect(changed.status, await changed.clone().text()).toBe(201);
			expectNoRaw("改引用", await changed.text());
			expect(paramsOf(await storedDocument(cp, id, 2))[0]?.secret_ref).toBe("token-other");
			expect(paramsOf((await head(id)).document)[0]?.secret_ref).toBe("token-other");

			const removed = await roundTrip(id, (document) => {
				delete paramAt(document, 0).secret_ref;
			});
			expect(removed.status, await removed.clone().text()).toBe(201);
			const v3 = await storedDocument(cp, id, 3);
			expect(paramsOf(v3)[0]).not.toHaveProperty("secret_ref");
			expect(paramsOf(v3)[0]).not.toHaveProperty("default");
			expect(paramsOf(v3)[2]?.secret_ref).toBe("pin-default");
		});

		it("子流程入口、主链入口各自按节点保存引用：同名参数互不串", async () => {
			await api.setSecret("main-key", "test-secret-main");
			await api.setSecret("sub-key", "test-secret-sub");
			const document = orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [param("key", { secret: true, secret_ref: "main-key" })],
						},
						spawn("s"),
					],
					[
						{
							id: "sub",
							kind: "subflow_entry",
							name: "inner",
							params: [param("key", { secret: true, secret_ref: "sub-key" })],
						},
						echo("e"),
					],
				],
				[["s", "sub"]],
			);
			const id = await api.orchestrationWith(document);
			const res = await roundTrip(id);
			expect(res.status, await res.clone().text()).toBe(201);
			const v2 = await storedDocument(cp, id, 2);
			expect(paramsOf(v2, "entry")[0]?.secret_ref).toBe("main-key");
			expect(paramsOf(v2, "sub")[0]?.secret_ref).toBe("sub-key");
		});

		it("恢复历史版本：追加的新版本带着那个版本的引用", async () => {
			const id = await scenario([
				{ name: "token", type: "string", secret: true, secret_ref: "token-default" },
			]);
			await api.setSecret("token-v2", "test-secret-v2");
			await saveOn(
				id,
				1,
				presetScenario([{ name: "token", type: "string", secret: true, secret_ref: "token-v2" }]),
			);
			const res = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
			expect(res.status).toBe(201);
			expect(paramsOf(await storedDocument(cp, id, 3))[0]?.secret_ref).toBe("token-default");
		});

		it("编辑起点过期：照常报版本冲突，不保存", async () => {
			const id = await scenario();
			const { number, document } = await head(id);
			await roundTrip(id, (d) => {
				d.default_agent = "agent-b";
			});
			const res = await saveOn(id, number, document);
			expect(res.status).toBe(409);
			expect((await errorOf(res)).code).toBe("version_conflict");
			expect(await headVersionOf(id)).toBe(2);
		});

		it("参数改了名：引用跟着参数存下来，还是密钥名", async () => {
			const id = await scenario();
			const res = await roundTrip(id, (document) => {
				paramAt(document, 0).name = "access_token";
			});
			expect(res.status, await res.clone().text()).toBe(201);
			expect(paramsOf(await storedDocument(cp, id, 2))[0]).toMatchObject({
				name: "access_token",
				secret_ref: "token-default",
			});
		});

		it("参数删了再加回来：加回来的参数不写引用就是一个新参数，没有默认值", async () => {
			const id = await scenario();
			const removed = await roundTrip(id, withoutFirstParam);
			expect(removed.status).toBe(201);
			const again = await roundTrip(id, (document) => {
				const entry = document.nodes[0];
				if (entry?.kind === "entry") {
					entry.params = [
						{ name: "token", type: "string", required: false, secret: true },
						...entry.params,
					];
				}
			});
			expect(again.status).toBe(201);
			const added = paramsOf(await storedDocument(cp, id, 3))[0];
			expect(added).not.toHaveProperty("default");
			expect(added).not.toHaveProperty("secret_ref");
		});

		it("secret 参数写了 default：400 secret_param_default，details 指出是哪个参数，响应里没有写进去的值，不产生版本", async () => {
			const id = await api.createOrchestration("写了默认值");
			const res = await saveOn(
				id,
				0,
				presetScenario([
					{ name: "token", type: "string", secret: true, default: SECRET },
					{ name: "pin", type: "number", secret: true, default: PIN },
					{ name: "region", type: "string", default: "cn-east" },
				]),
			);
			await expectRefused(
				res,
				[
					{ node_id: "entry", param: "token", reason: "secret_default" },
					{ node_id: "entry", param: "pin", reason: "secret_default" },
				],
				0,
				id,
			);
		});

		it("读出来的文档里，secret 参数改成写 default（有引用也一样）：400，不保存", async () => {
			const id = await scenario();
			const res = await roundTrip(id, (document) => {
				paramAt(document, 0).default = SECRET;
			});
			await expectRefused(
				res,
				[{ node_id: "entry", param: "token", reason: "secret_default" }],
				1,
				id,
			);
		});

		it("子流程入口节点的 secret 参数写 default 同样是 400，details 里是子流程入口节点", async () => {
			const id = await api.createOrchestration("子流程写了默认值");
			const res = await saveOn(
				id,
				0,
				orchestration(
					[
						[{ id: "entry", kind: "entry", params: [] }, spawn("s")],
						[
							{
								id: "sub",
								kind: "subflow_entry",
								name: "inner",
								params: [param("key", { secret: true, default: SECRET })],
							},
							echo("e", { key: "${{ params.key }}" }),
						],
					],
					[["s", "sub"]],
				),
			);
			await expectRefused(res, [{ node_id: "sub", param: "key", reason: "secret_default" }], 0, id);
		});

		it("占位符碰撞：普通参数的默认值可以是 ******；secret 参数的默认值写 ****** 也是 secret_default，不是什么特殊值", async () => {
			const plain = await scenario([{ name: "mask", type: "string", default: MASK }]);
			expect(paramsOf((await head(plain)).document)[0]?.default).toBe(MASK);
			expect((await roundTrip(plain)).status).toBe(201);
			expect(paramsOf(await storedDocument(cp, plain, 2))[0]?.default).toBe(MASK);

			const fresh = await api.createOrchestration("secret 参数写掩码");
			const res = await saveOn(
				fresh,
				0,
				presetScenario([{ name: "token", type: "string", secret: true, default: MASK }]),
			);
			await expectRefused(
				res,
				[{ node_id: "entry", param: "token", reason: "secret_default" }],
				0,
				fresh,
			);
		});

		it("检查接口和保存一样：secret 参数写了 default 是 400，不产生版本", async () => {
			const id = await scenario();
			const { number, document } = await head(id);
			const bad = structuredClone(document);
			paramAt(bad, 0).default = SECRET;
			const res = await api.post(`/orchestrations/${id}/check`, {
				base_version: number,
				document: bad,
			});
			await expectRefused(
				res,
				[{ node_id: "entry", param: "token", reason: "secret_default" }],
				1,
				id,
			);
		});

		it("从 secret 改成普通参数、引用还在：400 ref_not_secret，不保存", async () => {
			const id = await scenario();
			const res = await roundTrip(id, (document) => {
				paramAt(document, 0).secret = false;
			});
			await expectRefused(
				res,
				[{ node_id: "entry", param: "token", reason: "ref_not_secret" }],
				1,
				id,
			);
		});

		it("从 secret 改成普通参数：去掉引用，写一个普通的默认值或者不写，都可以；密钥的值不会被带过去", async () => {
			const id = await scenario();
			const given = await roundTrip(id, (document) => {
				const token = paramAt(document, 0);
				token.secret = false;
				delete token.secret_ref;
				token.default = "test-plain-new";
			});
			expect(given.status, await given.clone().text()).toBe(201);
			const removed = await roundTrip(id, (document) => {
				delete paramAt(document, 0).default;
			});
			expect(removed.status).toBe(201);
			const v2 = await storedDocument(cp, id, 2);
			expect(paramsOf(v2)[0]).toMatchObject({ secret: false, default: "test-plain-new" });
			expect(paramsOf(v2)[0]).not.toHaveProperty("secret_ref");
			const v3 = await storedDocument(cp, id, 3);
			expect(paramsOf(v3)[0]).not.toHaveProperty("default");
			expectNoRaw("版本", JSON.stringify([v2, v3]));
		});

		it("从普通参数改成 secret：原来明文的默认值不能留在版本里，400 secret_default；改成引用密钥之后可以保存", async () => {
			const id = await scenario([{ name: "token", type: "string", default: "test-plain-value" }]);
			const refused = await roundTrip(id, (document) => {
				paramAt(document, 0).secret = true;
			});
			await expectRefused(
				refused,
				[{ node_id: "entry", param: "token", reason: "secret_default" }],
				1,
				id,
			);
			const ok = await roundTrip(id, (document) => {
				const token = paramAt(document, 0);
				token.secret = true;
				delete token.default;
				token.secret_ref = "token-default";
			});
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(paramsOf(await storedDocument(cp, id, 2))[0]).toMatchObject({
				secret: true,
				secret_ref: "token-default",
			});
		});

		it("普通参数写了 secret_ref、密钥名不合规则：400 ref_not_secret、ref_invalid_name，不保存", async () => {
			const id = await api.createOrchestration("引用写法不对");
			const res = await saveOn(
				id,
				0,
				presetScenario([
					{ name: "plain", type: "string", secret_ref: "token-default" },
					{ name: "bad", type: "string", secret: true, secret_ref: "bad name!" },
				]),
			);
			await expectRefused(
				res,
				[
					{ node_id: "entry", param: "plain", reason: "ref_not_secret" },
					{ node_id: "entry", param: "bad", reason: "ref_invalid_name" },
				],
				0,
				id,
			);
		});

		it("改了类型、引用还在：保存成功（引用的密钥的值是否符合类型，在预检和触发时按密钥的值检查）", async () => {
			const id = await scenario();
			const res = await roundTrip(id, (document) => {
				paramAt(document, 0).type = "number";
			});
			expect(res.status, await res.clone().text()).toBe(201);
			expect(paramsOf(await storedDocument(cp, id, 2))[0]).toMatchObject({
				type: "number",
				secret_ref: "token-default",
			});
			const preflight = runsApi.preflight.response.parse(
				await api.getJson(`/orchestrations/${id}/preflight`),
			);
			expectNoRaw("预检", JSON.stringify(preflight));
			const triggered = await api.trigger(id);
			const text = await triggered.text();
			expect(triggered.status, text).toBe(400);
			expect(text).toContain("token");
			expectNoRaw("触发", text);
		});
	});

	describe("复制场景", () => {
		controlPlanePerTest();

		it("默认值引用跟着复制：副本的第 1 版和原来逐项相同，读副本也是密钥名；触发副本，节点收到密钥的值", async () => {
			const id = await scenario();
			const res = await api.post(`/orchestrations/${id}/copy`, { name: "联调副本" });
			expect(res.status).toBe(201);
			const { id: copyId } = (await res.json()) as { id: string };
			expect(paramsOf(await storedDocument(cp, copyId, 1))).toEqual(
				paramsOf(await storedDocument(cp, id, 1)),
			);
			expect(paramsOf((await head(copyId)).document)).toEqual(REFS);
			const agent = await connect();
			await api.triggerOk(copyId);
			expect((await agent.nextAssign()).inputs).toMatchObject({ token: SECRET });
		});
	});

	describe("保存时的警告", () => {
		sharedControlPlane();

		it("默认值引用的密钥项目里没有：警告 secret_ref_unknown 指着入口节点和参数，说明里有密钥名，仍然保存；引用的密钥有的不警告", async () => {
			const id = await api.createOrchestration("警告");
			const res = await saveOn(
				id,
				0,
				presetScenario([
					{ name: "token", type: "string", secret: true, secret_ref: "not-set-yet" },
					{ name: "pin", type: "number", secret: true, secret_ref: "pin-default" },
					{ name: "region", type: "string", default: "cn-east" },
				]),
			);
			expect(res.status, await res.clone().text()).toBe(201);
			const { warnings } = settledSchema(orchestrationsApi.saveVersion.response).parse(
				await res.json(),
			);
			const found = warnings.filter((w) => w.code === "secret_ref_unknown");
			expect(found).toHaveLength(1);
			expect(found[0]).toMatchObject({ node_id: "entry", input: "token" });
			expect(found[0]?.message).toContain("not-set-yet");
			expect(warnings.some((w) => w.code === "secret_param_default")).toBe(false);
			expectNoRaw("警告", JSON.stringify(found));
		});

		it("原样保存沿用下来的引用也提示（密钥还没有）；密钥设好之后不再提示", async () => {
			const id = await scenario([
				{ name: "token", type: "string", secret: true, secret_ref: "set-later" },
			]);
			const kept = await roundTrip(id);
			const keptWarnings = settledSchema(orchestrationsApi.saveVersion.response).parse(
				await kept.json(),
			).warnings;
			expect(keptWarnings.some((w) => w.code === "secret_ref_unknown")).toBe(true);
			await api.setSecret("set-later", SECRET);
			const after = await roundTrip(id);
			const afterWarnings = settledSchema(orchestrationsApi.saveVersion.response).parse(
				await after.json(),
			).warnings;
			expect(afterWarnings.some((w) => w.code === "secret_ref_unknown")).toBe(false);
		});
	});
});
