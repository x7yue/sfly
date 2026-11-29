// 成员写的名称在写入时过名字的那张表（#714）和产物的名称（#700）：和令牌的名称同一个判断，不合格的 400、说出第几个字符；
// 库里已有的旧名字不动：改别的项、保存别的节点、恢复旧版本、复制场景时照样带过去，下载时旧产物名称里看不见的字符换成 `_`。
// 真实控制面、真实 PostgreSQL；旧名字直接写库造。字符都用码位造出来，不把看不见的字符直接写在源码里。
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { renameArtifact } from "./support/legacy-artifacts.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const ZWJ = String.fromCodePoint(0x200d);
/** 带零宽连接符的表情（一家人）：连接符在合法的位置。 */
const FAMILY = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467]
	.map((c) => String.fromCodePoint(c))
	.join("");

interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

/** 入口（参数 p）→ a；`a` 是节点 a 的显示名称，`sub` 给了时多一个子流程，`box` 给了时多一个注释框。 */
const document = (names: { a?: string; sub?: string; box?: string } = {}) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "p", type: "string" }] },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { text: "1" },
			...(names.a === undefined ? {} : { display_name: names.a }),
		},
		...(names.sub === undefined
			? []
			: [
					{ id: "spawn", kind: "async", params: {} },
					{ id: "sub", kind: "subflow_entry", name: names.sub, params: [] },
				]),
	],
	edges: [
		{ from: "entry", to: "a", kind: "chain" },
		...(names.sub === undefined
			? []
			: [
					{ from: "a", to: "spawn", kind: "chain" },
					{ from: "spawn", to: "sub", kind: "dispatch" },
				]),
	],
	annotations: names.box === undefined ? [] : [{ id: "box", title: names.box, nodes: ["a"] }],
	packages: { stub: "1.0.0" },
});

describe("成员写的名称和产物的名称在写入时过名字的那张表", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let db: pg.Client;
	let agent: FakeAgent;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	}, 60_000);
	afterAll(async () => {
		await agent?.disconnect();
		await db?.end();
		await cp?.close();
	});

	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	/** 400、错误码，说明里写着 `what` 和第几个字符。 */
	const rejected = async (res: Response, code: string, pattern: RegExp) => {
		const body = await json<ErrorBody>(res, 400);
		expect(body.error.code).toBe(code);
		expect(body.error.message).toMatch(pattern);
		return body;
	};
	const save = (id: string, base: number, doc: unknown) =>
		api.post(`/orchestrations/${id}/versions`, { base_version: base, document: doc });
	/** 把一个已有场景的最新版本里节点 a 的显示名称在库里改成旧名字（升级前存下的）。 */
	const legacyDisplayName = (id: string, name: string) =>
		db.query(
			`update orchestration_versions v set document = jsonb_set(document, '{nodes,1,display_name}', to_jsonb($2::text))
			from orchestrations o where o.id = v.orchestration_id and o.id = $1 and v.number = o.head_version`,
			[id, name],
		);

	describe("场景的名称", () => {
		it("新建、复制时不合格的 400 invalid_request，说出第几个字符；合格的照常", async () => {
			await rejected(
				await api.post("/projects/default/orchestrations", { name: `巡检${RLO}` }),
				"invalid_request",
				/^场景的名称的第 3 个字符是 U\+202E：/,
			);
			const id = await api.createOrchestration("巡检 · 第 1 版");
			await rejected(
				await api.post(`/orchestrations/${id}/copy`, { name: `${ZWSP}副本` }),
				"invalid_request",
				/^场景的名称的第 1 个字符是 U\+200B：/,
			);
			await json(await api.post(`/orchestrations/${id}/copy`, { name: "巡检-副本" }), 201);
		});

		it("改名时查新名字；带着和现在一样的旧名字照样能改别的项", async () => {
			const id = await api.createOrchestration("改名");
			await rejected(
				await api.patch(`/orchestrations/${id}`, { name: `改名${RLO}` }),
				"invalid_request",
				/^场景的名称的第 3 个字符是 U\+202E：/,
			);
			await db.query("update orchestrations set name = $2 where id = $1", [id, `旧名${RLO}`]);
			const updated = await json<{ description: string }>(
				await api.patch(`/orchestrations/${id}`, { name: `旧名${RLO}`, description: "新说明" }),
				200,
			);
			expect(updated.description).toBe("新说明");
		});
	});

	describe("场景文档里的名字", () => {
		it("保存时新写的显示名称、子流程的名称、注释框的标题不合格：400 invalid_document，逐项写明；检查接口同样", async () => {
			const id = await api.createOrchestration("文档里的名字");
			const bad = document({ a: `下单${RLO}`, sub: `${ZWSP}监控`, box: `收盘${RLO}` });
			const body = await rejected(
				await save(id, 0, bad),
				"invalid_document",
				/节点 a 的显示名称的第 3 个字符是 U\+202E/,
			);
			expect(body.error.message).toContain("子流程 sub 的名称的第 1 个字符是 U+200B");
			expect(body.error.message).toContain("注释框 box 的标题的第 3 个字符是 U+202E");
			await rejected(
				await api.post(`/orchestrations/${id}/check`, { document: bad }),
				"invalid_document",
				/节点 a 的显示名称/,
			);
			await json(await save(id, 0, document({ a: "下单", sub: "监控", box: "收盘" })), 201);
		});

		it("经过请求解码（保存、检查、局部编辑接口）：显示名称、注释框标题首尾的 U+FEFF、制表符、U+2028 不会被去掉，照样拒；名字规则那份空白去掉之后存", async () => {
			const cp_ = (c: number) => String.fromCodePoint(c);
			const id = await api.createOrchestration("解码不去首尾");
			const bad = document({ a: `${cp_(0xfeff)}入口`, box: "标题\t" });
			const body = await rejected(
				await save(id, 0, bad),
				"invalid_document",
				/节点 a 的显示名称的第 1 个字符是 U\+FEFF/,
			);
			expect(body.error.message).toContain("注释框 box 的标题的第 3 个字符是 U+0009");
			const checked = await rejected(
				await api.post(`/orchestrations/${id}/check`, { document: bad }),
				"invalid_document",
				/节点 a 的显示名称的第 1 个字符是 U\+FEFF/,
			);
			expect(checked.error.message).toContain("注释框 box 的标题的第 3 个字符是 U+0009");
			// 名字规则那份空白（全角空格、空格、U+00A0）在首尾：去掉之后存，存下的就是检查过的值。
			await json(
				await save(id, 0, document({ a: `${cp_(0x3000)}下单 `, box: ` 收盘${cp_(0xa0)}` })),
				201,
			);
			const stored = async () =>
				(
					await db.query(
						`select v.document->'nodes'->1->>'display_name' as name, v.document->'annotations'->0->>'title' as title
						from orchestration_versions v join orchestrations o on o.id = v.orchestration_id and v.number = o.head_version
						where o.id = $1`,
						[id],
					)
				).rows[0];
			expect(await stored()).toEqual({ name: "下单", title: "收盘" });
			// 局部编辑同样：解码之后才检查，首尾的 U+2028 留着、被拒。
			await rejected(
				await api.post(`/orchestrations/${id}/edits`, {
					base_version: 1,
					operations: [
						{ op: "set", node: "a", field: "display_name", value: `下单${cp_(0x2028)}` },
					],
				}),
				"invalid_document",
				/节点 a 的显示名称的第 3 个字符是 U\+2028/,
			);
			// 库里的旧名字（首尾带 U+FEFF，升级之前存下的）读出来原样，没碰它的保存照常。
			await legacyDisplayName(id, `${cp_(0xfeff)}下单`);
			const head = await json<{ document: { nodes: { display_name?: string }[] } }>(
				await api.get(`/orchestrations/${id}/head`),
				200,
			);
			expect(head.document.nodes[1]?.display_name).toBe(`${cp_(0xfeff)}下单`);
			await json(
				await save(id, 1, {
					...head.document,
					annotations: [{ id: "box", title: "改了", nodes: ["a"] }],
				}),
				201,
			);
		});

		it("上一个版本里就有的旧名字照样带过去：改别的节点能保存，局部编辑没碰到它也能保存；改了这一项才查", async () => {
			const id = await api.createOrchestration("旧名字");
			await json(await save(id, 0, document({ a: "下单" })), 201);
			await legacyDisplayName(id, `下单${RLO}`);
			// 整份保存：节点 a 的显示名称和上一个版本一样，只改了输入。
			const same = document({ a: `下单${RLO}` });
			(same.nodes[1] as { inputs: unknown }).inputs = { text: "2" };
			await json(await save(id, 1, same), 201);
			// 局部编辑：改节点 a 的备注，显示名称原样。
			await json(
				await api.post(`/orchestrations/${id}/edits`, {
					base_version: 2,
					operations: [{ op: "set", node: "a", field: "note", value: "备注" }],
				}),
				201,
			);
			// 改了这一项：查。
			await rejected(
				await api.post(`/orchestrations/${id}/edits`, {
					base_version: 3,
					operations: [{ op: "set", node: "a", field: "display_name", value: `下单${RLO}2` }],
				}),
				"invalid_document",
				/节点 a 的显示名称/,
			);
		});

		it("恢复旧版本、复制场景不查：旧名字原样进新版本", async () => {
			const id = await api.createOrchestration("恢复");
			await json(await save(id, 0, document({ a: "下单" })), 201);
			await legacyDisplayName(id, `下单${RLO}`);
			await json(await save(id, 1, document({ a: "改好了" })), 201);
			await json(await api.post(`/orchestrations/${id}/versions/1/restore`, {}), 201);
			const copied = await json<{ id: string }>(
				await api.post(`/orchestrations/${id}/copy`, { name: "恢复-副本" }),
				201,
			);
			const { rows } = await db.query(
				`select v.document->'nodes'->1->>'display_name' as name from orchestration_versions v
				join orchestrations o on o.id = v.orchestration_id and v.number = o.head_version where o.id = any($1)`,
				[[id, copied.id]],
			);
			expect(rows.map((r) => r.name)).toEqual([`下单${RLO}`, `下单${RLO}`]);
		});
	});

	describe("运行预设的名称", () => {
		let scenario: string;
		beforeAll(async () => {
			scenario = await api.createOrchestration("预设");
			await json(await save(scenario, 0, document()), 201);
		});
		const params = [{ name: "p", value: "x" }];

		it("新建、复制时不合格的 400 invalid_preset，问题指着 name；改名时查新名字，带着旧名字照样能改别的项", async () => {
			const created = await rejected(
				await api.post(`/orchestrations/${scenario}/presets`, {
					name: `环境${RLO}`,
					description: "",
					params,
				}),
				"invalid_preset",
				/运行预设的名称的第 3 个字符是 U\+202E/,
			);
			expect(created.error.details).toEqual([
				{ code: "custom", path: ["name"], message: expect.stringContaining("运行预设的名称") },
			]);
			const preset = await json<{ id: string }>(
				await api.post(`/orchestrations/${scenario}/presets`, {
					name: "测试环境",
					description: "",
					params,
				}),
				201,
			);
			const at = `/orchestrations/${scenario}/presets/${preset.id}`;
			await rejected(
				await api.post(`${at}/copy`, { name: `${ZWSP}副本` }),
				"invalid_preset",
				/运行预设的名称的第 1 个字符是 U\+200B/,
			);
			await rejected(
				await api.patch(at, { name: `测试环境${RLO}` }),
				"invalid_preset",
				/运行预设的名称/,
			);
			await db.query("update run_presets set name = $2 where id = $1", [preset.id, `旧环境${RLO}`]);
			await json(await api.patch(at, { name: `旧环境${RLO}`, description: "改说明" }), 200);
		});
	});

	describe("飞书机器人的名称", () => {
		it("登记时不合格的 400，说出第几个字符；旧名字照样能选做运行通知的机器人", async () => {
			const res = await api.post("/projects/default/feishu-bots", {
				name: `告警${RLO}`,
				webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/x",
			});
			const body = await json<ErrorBody>(res, 400);
			expect(JSON.stringify(body)).toContain("机器人的名称的第 3 个字符是 U+202E");
			await api.createFeishuBot("告警群", "https://open.feishu.cn/open-apis/bot/v2/hook/y");
			await db.query("update feishu_bots set name = $2 where name = $1", [
				"告警群",
				`旧告警${RLO}`,
			]);
			const id = await api.createOrchestration("通知");
			await json(
				await api.patch(`/orchestrations/${id}`, { run_notification: { bot: `旧告警${RLO}` } }),
				200,
			);
		});
	});

	describe("产物的名称", () => {
		let task: AssignedTask;
		beforeAll(async () => {
			await api.triggerOk(await api.orchestrationWith(document()), { p: "x" });
			task = await agent.nextAssign();
		});
		const upload = (name: string, body = "x") =>
			fetch(`${task.artifactUploadUrl}${name.split("/").map(encodeURIComponent).join("/")}`, {
				method: "PUT",
				headers: { "content-type": "application/octet-stream", ...agent.auth },
				body,
			});

		it("看不见的字符、首尾空白、没有看得见的字符的一段：400 invalid_artifact_name，写明名称和原因", async () => {
			const bidi = await rejected(
				await upload(`report${RLO}.html`),
				"invalid_artifact_name",
				/^产物的名称的第 7 个字符是 U\+202E：.*（名称是「report\\u202e\.html」）$/,
			);
			expect(bidi.error.message).not.toContain(RLO);
			await rejected(await upload(" report.html"), "invalid_artifact_name", /首尾不能有空白/);
			await rejected(await upload("report.html "), "invalid_artifact_name", /首尾不能有空白/);
			await rejected(await upload(`out/${ZWSP}/a.txt`), "invalid_artifact_name", /U\+200B/);
			await rejected(
				await upload("out/ /a.txt"),
				"invalid_artifact_name",
				/^产物的名称的第 2 段路径里没有看得见的字符/,
			);
		});

		it("每一段路径单独按名字的规则：段首的零宽连接符（整段只有它，或后面还有字）说出相对整个名称的位置；控制字符也说出位置", async () => {
			await rejected(
				await upload(`out/${ZWJ}/a.txt`),
				"invalid_artifact_name",
				/^产物的名称的第 5 个字符是 U\+200D：零宽连接符/,
			);
			await rejected(
				await upload(`out/${ZWJ}b.txt`),
				"invalid_artifact_name",
				/^产物的名称的第 5 个字符是 U\+200D：零宽连接符/,
			);
			await rejected(
				await upload("a\tb.txt"),
				"invalid_artifact_name",
				/^产物的名称的第 2 个字符是 U\+0009：.*（名称是「a\\u0009b\.txt」）$/,
			);
			// 先逐段过表、再看首尾空白：首、尾的制表符（和 U+0085、U+001C、U+FEFF 这类 trim/strip 会去掉的）报位置和码位，
			// 位置从名称的第一个字符数起；首尾的普通空格照旧按空白拒。
			await rejected(
				await upload("\treport.html"),
				"invalid_artifact_name",
				/^产物的名称的第 1 个字符是 U\+0009：.*（第几个字符按码位数，从名称的第一个字符算起）（名称是「\\u0009report\.html」）$/,
			);
			await rejected(
				await upload("out/report.html\t"),
				"invalid_artifact_name",
				/^产物的名称的第 16 个字符是 U\+0009：/,
			);
			await rejected(
				await upload(`${String.fromCodePoint(0x85)}a.txt`),
				"invalid_artifact_name",
				/^产物的名称的第 1 个字符是 U\+0085：/,
			);
			await rejected(
				await upload(`a.txt${String.fromCodePoint(0x1c)}`),
				"invalid_artifact_name",
				/^产物的名称的第 6 个字符是 U\+001C：/,
			);
			await rejected(
				await upload(`a.txt${String.fromCodePoint(0xfeff)}`),
				"invalid_artifact_name",
				/^产物的名称的第 6 个字符是 U\+FEFF：/,
			);
			await rejected(
				await upload(`${String.fromCodePoint(0x3000)}a.txt`),
				"invalid_artifact_name",
				/首尾不能有空白/,
			);
			// 表情序列里合法位置的零宽连接符照常。
			expect((await upload(`out/${FAMILY}.png`)).status).toBe(201);
		});

		it("正常的中文、带空格和点的名称照常；旧名称下载时看不见的字符换成 _", async () => {
			expect((await upload("报告 2026.11.29/汇总 v1.2.html")).status).toBe(201);
			expect((await upload("legacy.txt", "old")).status).toBe(201);
			await renameArtifact(cp.database.url, task.taskId, "legacy.txt", `leg${RLO}acy${ZWSP}.txt`);
			const res = await cp.fetch(
				`/tasks/${task.taskId}/artifacts/${encodeURIComponent(`leg${RLO}acy${ZWSP}.txt`)}`,
			);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("old");
			expect(res.headers.get("content-disposition")).toBe(
				"attachment; filename=\"leg_acy_.txt\"; filename*=UTF-8''leg_acy_.txt",
			);
			// 位置不对的零宽连接符（段首）也换成 _；表情序列里合法位置的留着（只改响应头，不改存下的名字和下载地址）。
			expect((await upload("legacy2.txt", "old2")).status).toBe(201);
			const oldName = `${ZWJ}x${FAMILY}.txt`;
			await renameArtifact(cp.database.url, task.taskId, "legacy2.txt", oldName);
			const second = await cp.fetch(
				`/tasks/${task.taskId}/artifacts/${encodeURIComponent(oldName)}`,
			);
			expect(second.status).toBe(200);
			const disposition = second.headers.get("content-disposition") ?? "";
			const utf8 = decodeURIComponent(disposition.split("filename*=UTF-8''")[1] ?? "");
			expect(utf8).toBe(`_x${FAMILY}.txt`);
		});
	});
});
