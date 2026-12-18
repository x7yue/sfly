// 局部编辑的一次请求里，同一份东西只算一次（#1383）：最新版本只从库里读一次，同一份文档的大小只扫一次、静态检查只做一次，
// 最新版本整理成可比较的样子也只做一次。这里数的是次数；响应没有变由 scenario-edit-equivalence.test.ts 看。
import { Writable } from "node:stream";
import { OrchestrationDocument, StoredOrchestrationDocument } from "@sfly/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../src/actor.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { orchestrationVersions } from "../src/db/schema.js";
import type { Clearance } from "../src/orchestrations/document-size.js";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { prepareDocument } from "../src/orchestrations/version-write.js";
import { ApiClient } from "./support/api-client.js";
import { publishPackage } from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import {
	documentWithUrl,
	SizeProbe,
	SMALL_LIMIT,
	storeVersion,
	versionRows,
} from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/**
 * 静态检查（`checkDocument`）每一次对着的文档有几个节点，按先后：这个文件里上一个版本和新版本的节点数不一样，用它认是哪一份。
 * `fail`：节点数是 `nodes` 的文档接下来 `times` 次检查抛错。
 */
const checks = vi.hoisted(() => ({
	nodes: [] as number[],
	fail: undefined as undefined | { nodes: number; times: number },
}));

vi.mock("../src/orchestrations/document-checks.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/orchestrations/document-checks.js")>();
	return {
		...actual,
		checkDocument: async (...args: Parameters<typeof actual.checkDocument>) => {
			const nodes = args[2].nodes.length;
			checks.nodes.push(nodes);
			if (checks.fail && checks.fail.nodes === nodes && checks.fail.times > 0) {
				checks.fail.times--;
				throw new Error("检查不了");
			}
			return actual.checkDocument(...args);
		},
	};
});

interface Flagged {
	code: string;
	node_id?: string;
	existing: boolean;
}

/** 入口 → 取数据 → 出报告，三个节点。出报告的必填输入 url 没填：最新版本里就有一条警告。 */
const document = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [], position: { x: 0, y: 0 } },
		{
			id: "fetch",
			kind: "package",
			package: "http",
			node: "get",
			position: { x: 200, y: 0 },
			inputs: { url: "http://a.test" },
		},
		{
			id: "report",
			kind: "package",
			package: "http",
			node: "get",
			position: { x: 400, y: 0 },
			inputs: {},
		},
	],
	edges: [
		{ from: "entry", to: "fetch", kind: "chain" },
		{ from: "fetch", to: "report", kind: "chain" },
	],
	packages: { http: "1.0.0" },
};
const PREVIOUS_NODES = 3;
const NEW_NODES = 4;

/** 加一个节点：有改动，存出新版本（四个节点）。 */
const CHANGE = [
	{
		op: "add_node",
		id: "more",
		package: "http",
		node: "get",
		after: "report",
		inputs: { url: "http://b.test" },
	},
];
/** 把一个输入设成它本来的值：没有改动。 */
const NO_CHANGE = [{ op: "set", node: "fetch", field: "inputs.url", value: "http://a.test" }];

/** 超过测试里的大小上限的文档；`fill` 换一个字，大小不变、内容变了。 */
const oversized = (fill: string) =>
	OrchestrationDocument.parse(documentWithUrl(fill.repeat(SMALL_LIMIT + 2000)));

const actor: Actor = { name: "tester", via: null, userId: null, token: null };

describe("局部编辑的一次请求里同一份东西只算一次", () => {
	const probe = new SizeProbe(SMALL_LIMIT);
	let cp: TestControlPlane;
	let api: ApiClient;
	let database: Database;
	let logged = "";
	/** 版本的文档从库里读出来（并解析）的次数：读版本的每一处、写入之后返回的那一行都算。 */
	let reads: { mock: { calls: unknown[] }; mockClear(): unknown };
	/** 整份文档按读取的 schema 解析的次数：从库里读出来的每一次，加上算差异时两边各一次。 */
	let parses: { mock: { calls: unknown[] }; mockClear(): unknown };

	beforeAll(async () => {
		const stream = new Writable({
			write(chunk, _encoding, done) {
				logged += String(chunk);
				done();
			},
		});
		cp = await startTestControlPlane({ logger: { stream }, scenarioSizeHooks: probe.hooks });
		api = new ApiClient(cp);
		database = openDatabase(cp.database.url, () => {});
		await registerAgents(cp.database.url, ["agent-a"]);
		await publishPackage(cp, "http", "1.0.0", {
			get: {
				outputs: ["body"],
				inputs: { properties: { url: { type: "string" } }, required: ["url"] },
			},
		});
		reads = vi.spyOn(orchestrationVersions.document, "mapFromDriverValue");
		parses = vi.spyOn(StoredOrchestrationDocument, "safeParse");
	}, 120_000);

	afterAll(async () => {
		vi.restoreAllMocks();
		await database?.close();
		await cp?.close();
	});

	/** 从这里开始数。 */
	const startCounting = () => {
		checks.nodes.length = 0;
		checks.fail = undefined;
		probe.reset();
		reads.mockClear();
		parses.mockClear();
		logged = "";
	};
	beforeEach(startCounting);

	const scenario = async (name: string, first: unknown = document) => {
		const id = await api.createOrchestration(name);
		await storeVersion(cp, id, first);
		return id;
	};
	const post = async (path: string, body: unknown) => {
		const res = await api.post(path, body);
		const raw = await res.text();
		return {
			status: res.status,
			raw,
			body: JSON.parse(raw) as Record<string, unknown> & { warnings: Flagged[] },
		};
	};
	const edit = (id: string, operations: unknown[], base = 1) =>
		post(`/orchestrations/${id}/edits`, { base_version: base, operations });
	const clears = () => probe.of("clear").map((event) => event.outcome);
	const failures = () =>
		logged
			.split("\n")
			.filter((line) => line.includes("警告没有算出来"))
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	describe("次数", () => {
		it("有改动的编辑：上一个版本和新版本各检查一次，大小扫两次，版本读三次", async () => {
			const id = await scenario("有改动");
			startCounting();
			const res = await edit(id, CHANGE);
			expect(res.status, res.raw).toBe(201);
			expect(res.body.number).toBe(2);
			// 提交之前检查上一个版本，提交之后检查存下的新版本；上一个版本不再检查第二次。
			expect(checks.nodes).toEqual([PREVIOUS_NODES, NEW_NODES]);
			// 解析之前一次、保存之前的检查一次；保存接着用后面这一次的凭证，不再扫。
			expect(clears()).toEqual(["pass", "pass"]);
			// 编辑的起点、保存的事务里读上一个版本、写入之后返回的新版本。
			expect(reads.mock.calls).toHaveLength(3);
			// 上面三次读各解析一次；算差异时最新版本整理一次，编辑之后的文档、存下的新版本各整理一次。
			expect(parses.mock.calls).toHaveLength(6);
			expect(res.body.warnings).toEqual([
				expect.objectContaining({ code: "input_required", node_id: "report", existing: true }),
			]);
			expect(failures()).toEqual([]);
		});

		it("没有改动的编辑：两份文档各检查一次，版本只读一次，响应里就是读到的那个版本", async () => {
			const id = await scenario("没有改动");
			const current = await api.getJson<Record<string, unknown>>(
				`/orchestrations/${id}/versions/1`,
			);
			startCounting();
			const res = await edit(id, NO_CHANGE);
			expect(res.status, res.raw).toBe(200);
			expect(res.body.unchanged).toBe(true);
			expect(checks.nodes).toEqual([PREVIOUS_NODES, PREVIOUS_NODES]);
			expect(clears()).toEqual(["pass", "pass"]);
			expect(reads.mock.calls).toHaveLength(1);
			// 读一次；算差异时两边各整理一次。
			expect(parses.mock.calls).toHaveLength(3);
			const { warnings: _warnings, diff: _diff, unchanged: _unchanged, ...version } = res.body;
			expect(JSON.stringify(version)).toBe(JSON.stringify(current));
			expect(await versionRows(cp, id)).toBe(1);
		});

		it("只检查编辑：版本只读一次", async () => {
			const id = await scenario("只检查编辑");
			startCounting();
			const res = await post(`/orchestrations/${id}/edits/check`, { operations: CHANGE });
			expect(res.status, res.raw).toBe(200);
			expect(checks.nodes).toEqual([NEW_NODES, PREVIOUS_NODES]);
			expect(clears()).toEqual(["pass", "pass"]);
			expect(reads.mock.calls).toHaveLength(1);
			expect(parses.mock.calls).toHaveLength(3);
			expect(await versionRows(cp, id)).toBe(1);
		});

		it("检查整份文档没有刚读到的最新版本可用：照旧自己读一次", async () => {
			const id = await scenario("检查整份");
			startCounting();
			const res = await post(`/orchestrations/${id}/check`, {
				base_version: 1,
				document: { ...document, default_agent: "agent-b" },
			});
			expect(res.status, res.raw).toBe(200);
			expect(checks.nodes).toEqual([PREVIOUS_NODES, PREVIOUS_NODES]);
			expect(clears()).toEqual(["pass"]);
			expect(reads.mock.calls).toHaveLength(1);
		});

		it("最新版本超过大小上限的场景：对着最新版本放行的凭证也只算一次", async () => {
			const id = await scenario("超限", oversized("x"));
			startCounting();
			const res = await edit(id, [
				{ op: "set", node: "pad", field: "inputs.url", value: "z".repeat(SMALL_LIMIT + 2000) },
			]);
			expect(res.status, res.raw.slice(0, 300)).toBe(201);
			expect(probe.of("clear")).toEqual([
				{ kind: "clear", purpose: "save", outcome: "against_head", headNumber: 1 },
				{ kind: "clear", purpose: "save", outcome: "against_head", headNumber: 1 },
			]);
			// 编辑的起点、大小检查对照的最新版本、保存的事务里读上一个版本、写入之后返回的新版本。
			expect(reads.mock.calls).toHaveLength(4);
			expect(await versionRows(cp, id)).toBe(2);
		});
	});

	describe("提交之前上一个版本的检查抛错", () => {
		it("响应里的警告和不抛错时逐字节相同，日志恰好一条，写的是版本还没有保存", async () => {
			const normal = await edit(await scenario("对照"), CHANGE);
			expect(normal.status, normal.raw).toBe(201);
			const id = await scenario("提交前抛错");
			startCounting();
			checks.fail = { nodes: PREVIOUS_NODES, times: 1 };
			const res = await edit(id, CHANGE);
			expect(res.status, res.raw).toBe(201);
			// 提交之前那一次抛了错；提交之后新版本照常检查，上一个版本重新检查一次，不把没算出来当成没有警告。
			expect(checks.nodes).toEqual([PREVIOUS_NODES, NEW_NODES, PREVIOUS_NODES]);
			expect(JSON.stringify(res.body.warnings)).toBe(JSON.stringify(normal.body.warnings));
			expect(res.body.warnings.map((w) => w.existing)).toEqual([true]);
			const lines = failures();
			expect(lines).toHaveLength(1);
			expect(lines[0]?.stage).toBe("unsaved");
			expect(String(lines[0]?.msg)).toContain("版本还没有保存");
			for (const key of ["err", "error", "type", "stack"]) expect(lines[0]).not.toHaveProperty(key);
			expect(await versionRows(cp, id)).toBe(2);
		});

		it("提交之后上一个版本的检查也抛错：版本照常存下，警告为空，日志两条", async () => {
			const id = await scenario("前后都抛错");
			startCounting();
			checks.fail = { nodes: PREVIOUS_NODES, times: 2 };
			const res = await edit(id, CHANGE);
			expect(res.status, res.raw).toBe(201);
			expect(checks.nodes).toEqual([PREVIOUS_NODES, NEW_NODES, PREVIOUS_NODES]);
			expect(res.body.warnings).toEqual([]);
			expect(failures().map((line) => line.stage)).toEqual(["unsaved", "saved"]);
			expect(await versionRows(cp, id)).toBe(2);
		});
	});

	describe("带着提交之前的凭证保存时，别人先存了一版", () => {
		/** 这次编辑的保存拿到凭证之后、开事务之前，插进来一次别的保存（只插一次）。 */
		const bargeIn = (id: string, other: unknown) => {
			const barged: number[] = [];
			probe.after = async () => {
				if (barged.length > 0) return;
				barged.push(0);
				const res = await api.post(`/orchestrations/${id}/versions`, {
					base_version: 1,
					document: other,
				});
				barged[0] = res.status;
			};
			return barged;
		};

		it("返回 409，编辑没有存下", async () => {
			const id = await scenario("并发");
			startCounting();
			const barged = bargeIn(id, { ...document, default_agent: "agent-b" });
			const res = await edit(id, CHANGE);
			expect(barged).toEqual([201]);
			expect(res.status, res.raw).toBe(409);
			expect((res.body.error as { code: string }).code).toBe("version_conflict");
			expect(await versionRows(cp, id)).toBe(2);
			const head = await api.getJson<{ number: number; document: { nodes: unknown[] } }>(
				`/orchestrations/${id}/head`,
			);
			expect(head.number).toBe(2);
			expect(head.document.nodes).toHaveLength(PREVIOUS_NODES);
			// 编辑的两次，加上插进来的那次保存自己的一次：编辑的保存没有再扫。
			expect(clears()).toEqual(["pass", "pass", "pass"]);
		});

		it("最新版本超过大小上限的场景也一样：对着旧的最新版本放行的凭证写不进去", async () => {
			const id = await scenario("超限并发", oversized("x"));
			startCounting();
			const barged = bargeIn(id, documentWithUrl("短"));
			const res = await edit(id, [
				{ op: "set", node: "pad", field: "inputs.url", value: "z".repeat(SMALL_LIMIT + 2000) },
			]);
			expect(barged).toEqual([201]);
			expect(res.status, res.raw.slice(0, 300)).toBe(409);
			expect((res.body.error as { code: string }).code).toBe("version_conflict");
			expect(await versionRows(cp, id)).toBe(2);
			const head = await api.getJson<{
				document: { nodes: Array<{ inputs?: { url?: string } }> };
			}>(`/orchestrations/${id}/head`);
			expect(head.document.nodes[1]?.inputs?.url).toBe("短");
			expect(clears()).toEqual(["against_head", "against_head", "pass"]);
		});
	});

	describe("保存只认针对同一个对象、还没过期的凭证", () => {
		let store: OrchestrationStore;
		/** 保存拿到凭证之后的那一步走了几次：每一次尝试一次。 */
		let attempts = 0;

		beforeAll(() => {
			store = new OrchestrationStore({ db: database.db, clock: cp.clock, size: probe.hooks });
		});
		/** 从这里开始数（{@link startCounting} 会把探针上的钩子一起清掉，所以放在它后面装）。 */
		const startCountingAttempts = () => {
			startCounting();
			attempts = 0;
			probe.after = () => {
				attempts++;
			};
		};

		/** 按保存的办法处理好的文档：保存里再处理一遍，还是这一个对象。 */
		const prepared = (source: unknown) => {
			const first = prepareDocument(OrchestrationDocument.parse(source));
			if (!("document" in first)) throw new Error("secret 参数的写法不对");
			const again = prepareDocument(first.document);
			expect("document" in again && again.document).toBe(first.document);
			return first.document;
		};
		const save = (id: string, next: OrchestrationDocument, cleared: Clearance) =>
			store.saveVersion(id, next, actor, 1, { cleared });

		it("针对这个对象的凭证：不再扫", async () => {
			const id = await scenario("凭证-同一个对象");
			const next = prepared({ ...document, default_agent: "agent-b" });
			startCountingAttempts();
			const result = await save(id, next, { kind: "pass", document: next });
			expect(result.kind).toBe("saved");
			expect(probe.of("count")).toEqual([]);
			expect(clears()).toEqual([]);
			expect(attempts).toBe(1);
		});

		it("针对另一个对象的凭证（内容一样也不行）：照常扫一次", async () => {
			const id = await scenario("凭证-另一个对象");
			const next = prepared({ ...document, default_agent: "agent-b" });
			startCountingAttempts();
			const result = await save(id, next, { kind: "pass", document: structuredClone(next) });
			expect(result.kind).toBe("saved");
			expect(clears()).toEqual(["pass"]);
			expect(attempts).toBe(1);
		});

		it("凭证对着的最新版本已经不是最新的：这一次不写，重试时重新检查", async () => {
			const id = await scenario("凭证-过期", oversized("x"));
			const next = prepared(oversized("z"));
			startCountingAttempts();
			const result = await save(id, next, { kind: "against_head", document: next, headNumber: 7 });
			expect(result.kind).toBe("saved");
			// 第一次尝试用带来的凭证，在事务里发现过期；第二次尝试自己重新检查。
			expect(attempts).toBe(2);
			expect(probe.of("clear")).toEqual([
				{ kind: "clear", purpose: "save", outcome: "against_head", headNumber: 1 },
			]);
			expect(await versionRows(cp, id)).toBe(2);
		});
	});
});
