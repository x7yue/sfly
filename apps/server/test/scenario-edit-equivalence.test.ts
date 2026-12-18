// 局部编辑、检查和严格保存的响应里的警告和差异（#1383）：和「拿同一对文档直接算一遍」逐字节相同——顺序、键的先后、
// `existing` 标记都算。局部编辑存出新版本时，响应对着的是从库里读回的新版本（输入、锁定的包这些记录里键的先后，和值是对象时
// 里面键的先后，是库里的先后）；没有改动、只检查时对着的是还没存的那份文档。期望值都由导出的函数现算（checkedWarnings、
// versionWarnings、versionDiff），不管路由和存储层怎么安排这些计算：同一次请求里少算几遍，响应不能变。
import { applyEditOperations, isEmptyDiff } from "@sfly/orchestration";
import {
	EditOperations,
	OrchestrationDocument,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { orchestrationVersions } from "../src/db/schema.js";
import { initialDocument } from "../src/orchestrations/orchestration-store.js";
import { editContext } from "../src/orchestrations/scenario-edits.js";
import {
	checkedWarnings,
	versionDiff,
	versionWarnings,
} from "../src/orchestrations/version-check.js";
import { prepareDocument } from "../src/orchestrations/version-write.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { secretNamesIn } from "../src/secrets/project-secrets.js";
import { ApiClient } from "./support/api-client.js";
import { publishPackage } from "./support/package-archive.js";
import { createPresetOk } from "./support/presets.js";
import { registerAgents } from "./support/registered-agents.js";
import { storeVersion, versionRows } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Stored = StoredOrchestrationDocument;
type Json = Record<string, unknown>;
interface Flagged {
	code: string;
	node_id?: string;
	input?: string;
	target?: string;
	existing: boolean;
}
interface Checked {
	warnings: Flagged[];
	diff: Parameters<typeof isEmptyDiff>[0];
}

/** `many` 节点类型的必填输入：一个都不填时同一个节点上有 25 条 `input_required`，超过逐条列的上限。 */
const REQUIRED = Array.from({ length: 25 }, (_, i) => `r${String(i + 1).padStart(2, "0")}`);

/** 存下的版本的响应里的键，按先后。 */
const VERSION_KEYS = [
	"id",
	"orchestration_id",
	"number",
	"author",
	"author_via",
	"created_at",
	"document",
];

const text = (value: unknown) => JSON.stringify(value);

const chain = (ids: string[]) =>
	ids.slice(1).map((to, i) => ({ from: ids[i] as string, to, kind: "chain" }));

/**
 * 入口 → 取数据 → 出报告 → 宽输入。最新版本里就有两条警告：入口的 secret 参数引用了项目里没有的密钥，出报告的必填输入 url 没填。
 * `wide` 是宽输入节点的输入（`a`、`zz` 都声明成整数）。
 */
const baseDocument = (wide: Json = {}) => ({
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "env", type: "string", default: "staging" },
				{ name: "token", type: "string", secret: true, secret_ref: "missing-secret" },
			] as Json[],
		},
		{
			id: "fetch",
			kind: "package",
			package: "http",
			node: "get",
			display_name: "取数据",
			inputs: { url: "http://a.test" },
		},
		{ id: "report", kind: "package", package: "http", node: "get", inputs: {} },
		{ id: "wide", kind: "package", package: "http", node: "wide", inputs: wide },
	],
	edges: chain(["entry", "fetch", "report", "wide"]),
	packages: { http: "1.0.0" },
});

/** 入口 → 一个有 25 个必填输入的节点，`filled` 是填了的那几个。 */
const manyDocument = (filled: string[]) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{
			id: "many",
			kind: "package",
			package: "http",
			node: "many",
			inputs: Object.fromEntries(filled.map((name) => [name, "v"])),
		},
	],
	edges: chain(["entry", "many"]),
	packages: { http: "1.0.0" },
});

/** 每条警告写成「已有/新的 种类 节点 输入 对象」（没有的部分不写），按响应里的先后。 */
const flags = (warnings: Flagged[]) =>
	warnings.map((w) =>
		[w.existing ? "已有" : "新的", w.code, w.node_id, w.input, w.target]
			.filter((part) => part !== undefined)
			.join(" "),
	);

/** 类型不对的输入，按响应里的先后。 */
const mismatched = (warnings: Flagged[]) =>
	warnings.filter((w) => w.code === "input_type_mismatch").map((w) => w.input);

describe("局部编辑、检查的响应和直接算出来的逐字节相同", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let database: Database;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		database = openDatabase(cp.database.url, () => {});
		await registerAgents(cp.database.url, ["agent-a"]);
		await publishPackage(cp, "http", "1.0.0", {
			get: {
				outputs: ["body"],
				inputs: { properties: { url: { type: "string" } }, required: ["url"] },
			},
			probe: {
				outputs: [],
				inputs: {
					properties: { host: { type: "string" }, count: { type: "integer" } },
					required: ["host", "count"],
				},
			},
			wide: {
				outputs: [],
				inputs: { properties: { a: { type: "integer" }, zz: { type: "integer" } } },
			},
			many: {
				outputs: [],
				inputs: {
					properties: Object.fromEntries(REQUIRED.map((name) => [name, { type: "string" }])),
					required: REQUIRED,
					order: REQUIRED,
				},
			},
		});
	}, 120_000);

	afterAll(async () => {
		await database?.close();
		await cp?.close();
	});

	const post = async (path: string, body: unknown) => {
		const res = await api.post(path, body);
		const raw = await res.text();
		return { status: res.status, raw, body: JSON.parse(raw) as Json & Checked };
	};

	/** 库里存着的一个版本的文档，按控制面读它的办法读（同一个列类型：解析过、补了默认值）。 */
	const stored = async (id: string, number: number): Promise<Stored> => {
		const [row] = await database.db
			.select({ document: orchestrationVersions.document })
			.from(orchestrationVersions)
			.where(
				and(
					eq(orchestrationVersions.orchestrationId, id),
					eq(orchestrationVersions.number, number),
				),
			);
		if (!row) throw new Error(`场景 ${id} 没有第 ${number} 版`);
		return row.document;
	};

	const secrets = () => secretNamesIn(database.db, DEFAULT_PROJECT);

	/** 对着一对文档直接算：带标记的警告，和相对上一个版本（没有时是初始文档）的差异。 */
	const computed = async (id: string, document: Stored, previous: Stored | undefined) => ({
		warnings: await checkedWarnings(
			database.db,
			DEFAULT_PROJECT,
			id,
			document,
			previous,
			await secrets(),
		),
		diff: versionDiff(previous ?? initialDocument(), document),
	});

	/** 整份上传的文档按保存的办法处理好（还没存）。 */
	const uploaded = (document: unknown): Stored => {
		const prepared = prepareDocument(OrchestrationDocument.parse(document));
		if (!("document" in prepared)) throw new Error("secret 参数的写法不对");
		return prepared.document;
	};

	/** 一组操作作用在最新版本上、按保存的办法处理好（还没存）的文档。 */
	const edited = async (id: string, operations: unknown[]): Promise<Stored> => {
		const number = await api.headVersion(id);
		const head = number > 0 ? await stored(id, number) : initialDocument();
		const parsed = EditOperations.parse(operations);
		const outcome = applyEditOperations(
			head,
			parsed,
			await editContext(database.db, DEFAULT_PROJECT, head, parsed),
		);
		if (!outcome.ok) throw new Error(`操作不合法：${text(outcome.problem)}`);
		return uploaded(outcome.doc);
	};

	const headDocument = async (id: string) =>
		(await api.getJson<{ document: Json & { nodes: Json[] } }>(`/orchestrations/${id}/head`))
			.document;

	/** 存出了新版本的局部编辑：响应里的警告、差异、文档对着库里的新旧两个版本。 */
	const expectSavedEdit = async (
		id: string,
		res: Awaited<ReturnType<typeof post>>,
		number: number,
	) => {
		expect(res.status, res.raw).toBe(201);
		expect(Object.keys(res.body)).toEqual([...VERSION_KEYS, "warnings", "diff"]);
		expect(res.body.number).toBe(number);
		const before = number > 1 ? await stored(id, number - 1) : undefined;
		const after = await stored(id, number);
		const expected = await computed(id, after, before);
		expect(text(res.body.warnings)).toBe(text(expected.warnings));
		expect(text(res.body.diff)).toBe(text(expected.diff));
		expect(text(res.body.document)).toBe(text(after));
		expect(isEmptyDiff(res.body.diff)).toBe(false);
		return after;
	};

	describe("存出新版本（201）", () => {
		it("已有的和新带进来的警告并存；没写坐标的新节点补上坐标，存下的就是处理好的那份文档", async () => {
			const id = await api.orchestrationWith(baseDocument(), "有改动");
			// 有运行预设：会不会失效照常查（局部编辑改不了入口参数，查出来没有）。
			await createPresetOk(api, id, { name: "生产", params: [{ name: "env", value: "prod" }] });
			const operations = [
				{ op: "set", node: "fetch", field: "display_name", value: "取一下数据" },
				{
					op: "add_node",
					id: "p",
					package: "http",
					node: "probe",
					inputs: { host: "h", count: "三" },
				},
				{
					op: "add_node",
					id: "q",
					package: "http",
					node: "get",
					after: "fetch",
					inputs: { url: "http://q.test" },
				},
			];
			const unsaved = await edited(id, operations);
			const res = await post(`/orchestrations/${id}/edits`, { base_version: 1, operations });
			const after = await expectSavedEdit(id, res, 2);
			expect(flags(res.body.warnings).sort()).toEqual(
				[
					"已有 input_required report url",
					"已有 secret_ref_unknown entry token",
					"新的 input_type_mismatch p count",
					"新的 orphan_node p",
				].sort(),
			);
			expect(after).toEqual(unsaved);
			for (const node of ["p", "q"]) {
				expect(after.nodes.find((n) => n.id === node)?.position, node).toBeDefined();
			}
		});

		it("同一个节点一次新加两个输入、值是对象：保存的响应跟库里的先后走，只检查的响应跟还没存的那份走", async () => {
			const id = await api.orchestrationWith(baseDocument(), "键的先后");
			const value = { y: 1, x: 2 };
			const operations = [
				{ op: "set", node: "wide", field: "inputs.zz", value },
				{ op: "set", node: "wide", field: "inputs.a", value },
			];
			const before = await stored(id, 1);
			const check = await post(`/orchestrations/${id}/edits/check`, { operations });
			expect(check.status, check.raw).toBe(200);
			expect(check.raw).toBe(text(await computed(id, await edited(id, operations), before)));
			expect(mismatched(check.body.warnings)).toEqual(["zz", "a"]);

			const saved = await post(`/orchestrations/${id}/edits`, { base_version: 1, operations });
			await expectSavedEdit(id, saved, 2);
			expect(mismatched(saved.body.warnings)).toEqual(["a", "zz"]);
			// 同一组操作，存之前和存之后算出来的不是同一串字节：存之前的结果不能拿来当保存的响应。
			expect(text(saved.body.warnings)).not.toBe(text(check.body.warnings));
			expect(text(saved.body.diff)).not.toBe(text(check.body.diff));
		});

		it("同一个节点上同一种警告多到合并：改好一条，整组算已有", async () => {
			const id = await api.orchestrationWith(manyDocument([]), "合并-变少");
			const res = await post(`/orchestrations/${id}/edits`, {
				base_version: 1,
				operations: [{ op: "set", node: "many", field: "inputs.r01", value: "v" }],
			});
			await expectSavedEdit(id, res, 2);
			const required = res.body.warnings.filter((w) => w.code === "input_required");
			expect(required).toHaveLength(21);
			expect(required.map((w) => w.existing)).toEqual(required.map(() => true));
		});

		it("同一个节点上同一种警告多到合并：又多出一条，合并的那一条算新的", async () => {
			const id = await api.orchestrationWith(manyDocument(["r01"]), "合并-变多");
			const res = await post(`/orchestrations/${id}/edits`, {
				base_version: 1,
				operations: [{ op: "set", node: "many", field: "inputs.r01" }],
			});
			await expectSavedEdit(id, res, 2);
			const required = res.body.warnings.filter((w) => w.code === "input_required");
			expect(required).toHaveLength(21);
			expect(required.filter((w) => !w.existing).length).toBeGreaterThan(0);
			expect(required.filter((w) => w.existing).length).toBeGreaterThan(0);
		});

		it("还没有版本的场景：第一个版本的警告都是新的，差异从初始文档算起", async () => {
			const id = await api.createOrchestration("第一个版本");
			const res = await post(`/orchestrations/${id}/edits`, {
				base_version: 0,
				operations: [
					{ op: "add_node", id: "first", package: "http", node: "wide", inputs: { a: "bad" } },
				],
			});
			await expectSavedEdit(id, res, 1);
			expect(flags(res.body.warnings).sort()).toEqual(
				[
					"新的 input_type_mismatch first a",
					"新的 missing_agent first",
					"新的 orphan_node first",
				].sort(),
			);
		});
	});

	describe("没有改动（200）", () => {
		it("不存新版本；警告对着还没存的那份文档、都标成已有，差异是空的", async () => {
			const id = await api.orchestrationWith(baseDocument({ a: "bad", zz: "bad" }), "没有改动");
			// 去掉再写回同一个值：文档没变，这个输入在还没存的那份里排到了后面。
			const operations = [
				{ op: "set", node: "wide", field: "inputs.a" },
				{ op: "set", node: "wide", field: "inputs.a", value: "bad" },
			];
			const head = await stored(id, 1);
			const expected = await computed(id, await edited(id, operations), head);
			const res = await post(`/orchestrations/${id}/edits`, { base_version: 1, operations });
			expect(res.status, res.raw).toBe(200);
			expect(Object.keys(res.body)).toEqual([...VERSION_KEYS, "warnings", "diff", "unchanged"]);
			expect(res.body).toMatchObject({ number: 1, unchanged: true });
			expect(text(res.body.warnings)).toBe(text(expected.warnings));
			expect(text(res.body.diff)).toBe(text(expected.diff));
			expect(isEmptyDiff(res.body.diff)).toBe(true);
			expect(text(res.body.document)).toBe(text(head));
			expect(mismatched(res.body.warnings)).toEqual(["zz", "a"]);
			expect(flags(res.body.warnings).sort()).toEqual(
				[
					"已有 input_required report url",
					"已有 input_type_mismatch wide a",
					"已有 input_type_mismatch wide zz",
					"已有 secret_ref_unknown entry token",
				].sort(),
			);
			expect(await versionRows(cp, id)).toBe(1);
		});
	});

	describe("只检查", () => {
		it("局部编辑的检查：和对着还没存的那份文档算出来的相同，不产生版本", async () => {
			const id = await api.orchestrationWith(baseDocument(), "检查编辑");
			const operations = [
				{ op: "remove_node", node: "report" },
				{
					op: "add_node",
					id: "p",
					package: "http",
					node: "probe",
					after: "wide",
					inputs: { host: "h", count: "三" },
				},
			];
			const expected = text(await computed(id, await edited(id, operations), await stored(id, 1)));
			for (const body of [{ operations }, { base_version: 1, operations }]) {
				const res = await post(`/orchestrations/${id}/edits/check`, body);
				expect(res.status, res.raw).toBe(200);
				expect(res.raw).toBe(expected);
			}
			expect(await versionRows(cp, id)).toBe(1);
		});

		it("检查和严格保存：会失效的预设算新的，引用了没有的密钥新的旧的各一条；严格保存的 details 和检查的响应相同", async () => {
			const id = await api.orchestrationWith(baseDocument(), "检查文档");
			await createPresetOk(api, id, { name: "生产", params: [{ name: "env", value: "prod" }] });
			const document = await headDocument(id);
			document.nodes[0] = {
				...document.nodes[0],
				params: [
					{ name: "stage", type: "string", default: "staging" },
					{ name: "token", type: "string", secret: true, secret_ref: "missing-secret" },
					{ name: "token2", type: "string", secret: true, secret_ref: "missing-too" },
				],
			};
			const expected = await computed(id, uploaded(document), await stored(id, 1));
			const check = await post(`/orchestrations/${id}/check`, { document, base_version: 1 });
			expect(check.status, check.raw).toBe(200);
			expect(check.raw).toBe(text(expected));
			expect(flags(check.body.warnings).sort()).toEqual(
				[
					"已有 input_required report url",
					"已有 secret_ref_unknown entry token",
					"新的 preset_invalidated 生产",
					"新的 secret_ref_unknown entry token2",
				].sort(),
			);
			// 不写 base_version 时对照最新版本，结果一样。
			expect((await post(`/orchestrations/${id}/check`, { document })).raw).toBe(check.raw);

			const strict = await post(`/orchestrations/${id}/versions`, {
				document,
				base_version: 1,
				strict: true,
			});
			expect(strict.status, strict.raw).toBe(400);
			const error = strict.body.error as { code: string; details: unknown };
			expect(error.code).toBe("strict_warnings");
			expect(text(error.details)).toBe(check.raw);
			expect(await versionRows(cp, id)).toBe(1);
		});

		it("严格保存没有新带进来的警告：照常保存，响应里的警告对着库里的新旧两个版本", async () => {
			const id = await api.orchestrationWith(baseDocument(), "严格保存");
			const document = await headDocument(id);
			document.nodes[1] = { ...document.nodes[1], display_name: "改个名" };
			const res = await post(`/orchestrations/${id}/versions`, {
				document,
				base_version: 1,
				strict: true,
			});
			expect(res.status, res.raw).toBe(201);
			expect(Object.keys(res.body)).toEqual([...VERSION_KEYS, "warnings"]);
			const expected = await versionWarnings(
				database.db,
				DEFAULT_PROJECT,
				id,
				await stored(id, 2),
				await stored(id, 1),
				await secrets(),
			);
			expect(text(res.body.warnings)).toBe(text(expected));
			expect(expected.map((w) => w.code).sort()).toEqual(["input_required", "secret_ref_unknown"]);
		});
	});

	describe("不能成为新版本的文档：局部编辑和它的检查回同一个错误", () => {
		it("最新版本里 secret 参数写了默认值（升级前存下的）：400 secret_param_default，不产生版本", async () => {
			const id = await api.createOrchestration("secret 写法");
			const document = baseDocument();
			(document.nodes[0] as { params: Json[] }).params = [
				{ name: "token", type: "string", secret: true, default: "明文" },
			];
			await storeVersion(cp, id, uploadedLayout(document));
			const operations = [{ op: "set", node: "fetch", field: "display_name", value: "改名" }];
			const responses = [];
			for (const path of ["edits", "edits/check"]) {
				const res = await post(`/orchestrations/${id}/${path}`, { base_version: 1, operations });
				expect(res.status, `${path} ${res.raw}`).toBe(400);
				expect((res.body.error as { code: string }).code, path).toBe("secret_param_default");
				responses.push(res.raw);
			}
			expect(responses[1]).toBe(responses[0]);
			expect(await versionRows(cp, id)).toBe(1);
		});
	});
});

/** 直接写库的文档先补好坐标（和保存时一样），免得局部编辑时再整份排一遍。 */
function uploadedLayout(document: ReturnType<typeof baseDocument>): unknown {
	return {
		...document,
		nodes: document.nodes.map((node, i) => ({ ...node, position: { x: (i + 1) * 200, y: 0 } })),
		annotations: [],
	};
}
