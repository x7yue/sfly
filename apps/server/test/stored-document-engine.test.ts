// 读到的历史文档（升级前保存、按现在的规则解析不了的版本）交给引擎和预检：缺默认字段的那份（A）和默认字段齐全的那份（B）
// 读出来一样，排出的链、判断、打码、预检结论和整个运行的过程都一样。
import { ResolveBudget } from "@sfly/orchestration";
import { MAX_SERVER_MESSAGE_BYTES, type StoredOrchestrationDocument } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chainsForReading, planRun, type RunPlan } from "../src/engine/chain.js";
import { isAlways } from "../src/engine/failures.js";
import { WriteMasking } from "../src/engine/write-masking.js";
import { ApiClient } from "./support/api-client.js";
import { chainOf, statuses } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const echo = { package: "stub", node: "echo" };

/** 默认字段都不写、带着一个不认识的字段（所以按现在的规则解析不了）：库里的样子。 */
const A = {
	legacy_field: 1,
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "n", type: "string" },
				{ name: "tok", type: "string", secret: true },
			],
		},
		{ id: "spawn", kind: "async", legacy_node: 1 },
		{ id: "load", kind: "package", ...echo },
		{ id: "stop", kind: "stop_subflow", subflow: "mon" },
		{ id: "cleanup", kind: "package", ...echo },
		{ id: "mon", kind: "subflow_entry", name: "监控" },
		{ id: "watch", kind: "package", ...echo },
		{ id: "flush", kind: "package", ...echo, always: true },
	],
	edges: [
		{ from: "entry", to: "spawn", kind: "chain" },
		{ from: "spawn", to: "load", kind: "chain" },
		{ from: "load", to: "stop", kind: "chain" },
		{ from: "stop", to: "cleanup", kind: "chain" },
		{ from: "mon", to: "watch", kind: "chain" },
		{ from: "watch", to: "flush", kind: "chain" },
		{ from: "spawn", to: "mon", kind: "dispatch" },
	],
	packages: { stub: "1.0.0" },
};

/** 同一份文档，默认字段都写明：A 补缺之后应有的样子。 */
const B = {
	legacy_field: 1,
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "n", type: "string", required: false, secret: false },
				{ name: "tok", type: "string", required: false, secret: true },
			],
		},
		{ id: "spawn", kind: "async", params: {}, legacy_node: 1 },
		{ id: "load", kind: "package", ...echo, always: false, inputs: {} },
		{ id: "stop", kind: "stop_subflow", subflow: "mon", always: false },
		{ id: "cleanup", kind: "package", ...echo, always: false, inputs: {} },
		{ id: "mon", kind: "subflow_entry", name: "监控", params: [] },
		{ id: "watch", kind: "package", ...echo, always: false, inputs: {} },
		{ id: "flush", kind: "package", ...echo, always: true, inputs: {} },
	],
	edges: A.edges,
	packages: A.packages,
	annotations: [],
};

describe("读到的历史文档：引擎和预检", () => {
	let cp: TestControlPlane;
	let api: ApiClient;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	}, 120_000);

	afterAll(async () => {
		await cp?.close();
	});

	/** 造一个场景：库里的文档换成 raw（接口不会保存这样的文档）。 */
	async function seed(name: string, raw: unknown): Promise<string> {
		const id = await api.createOrchestration(name);
		await api.saveVersion(id, { nodes: [{ id: "entry", kind: "entry", params: [] }] });
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const res = await client.query(
				"update orchestration_versions set document = $2::jsonb where orchestration_id = $1 and number = 1",
				[id, JSON.stringify(raw)],
			);
			expect(res.rowCount).toBe(1);
		} finally {
			await client.end();
		}
		return id;
	}

	/** 经过读列的那一层读出来的文档（接口返回的最新版本）。 */
	async function readThrough(id: string): Promise<StoredOrchestrationDocument> {
		const res = await cp.fetch(`/orchestrations/${id}/head`);
		expect(res.status).toBe(200);
		return (JSON.parse(await res.text()) as { document: StoredOrchestrationDocument }).document;
	}

	describe("纯函数：排链、判断、打码", () => {
		let docA: StoredOrchestrationDocument;
		let docB: StoredOrchestrationDocument;

		beforeAll(async () => {
			docA = await readThrough(await seed("纯函数 A", A));
			docB = await readThrough(await seed("纯函数 B", B));
		});

		it("两份读出来一样，也和写明默认字段的样子一样", () => {
			expect(docA).toStrictEqual(B);
			expect(docB).toStrictEqual(B);
		});

		it("planRun：排出的链、调度连线一样，没有错误", () => {
			const planA = planRun(docA);
			const planB = planRun(docB);
			expect("errors" in planA).toBe(false);
			expect("errors" in planB).toBe(false);
			const shape = (plan: RunPlan) => ({
				main: plan.main.nodes.map((n) => n.id),
				chains: [...plan.chains].map(([id, chain]) => [id, chain.nodes.map((n) => n.id)]),
				dispatch: [...plan.dispatch],
			});
			expect(shape(planA as RunPlan)).toStrictEqual(shape(planB as RunPlan));
			expect(shape(planA as RunPlan)).toStrictEqual({
				main: ["entry", "spawn", "load", "stop", "cleanup"],
				chains: [
					["entry", ["entry", "spawn", "load", "stop", "cleanup"]],
					["mon", ["mon", "watch", "flush"]],
				],
				dispatch: [["spawn", "mon"]],
			});
		});

		it("chainsForReading：每条链的节点一样", () => {
			const ids = (doc: StoredOrchestrationDocument) =>
				[...(chainsForReading(doc) ?? [])].map(([id, nodes]) => [id, nodes.map((n) => n.id)]);
			expect(ids(docA)).toStrictEqual(ids(docB));
			expect(ids(docA)).toHaveLength(2);
		});

		it("isAlways：每个节点的判断一样", () => {
			const flags = (doc: StoredOrchestrationDocument) => doc.nodes.map((n) => [n.id, isAlways(n)]);
			expect(flags(docA)).toStrictEqual(flags(docB));
			expect(flags(docA).filter(([, always]) => always)).toStrictEqual([["flush", true]]);
		});

		it("WriteMasking.firstVault：打码后的参数、副本一样，密钥的值不在参数里", () => {
			const masking = new WriteMasking({} as never, { values: async () => new Map() } as never);
			const firstVault = (doc: StoredOrchestrationDocument) =>
				masking.firstVault({
					document: doc,
					plan: planRun(doc) as RunPlan,
					chainInstanceId: "chain-1",
					params: { n: "a", tok: "s3cret-value" },
					refs: [],
					budget: new ResolveBudget(MAX_SERVER_MESSAGE_BYTES),
				});
			const a = firstVault(docA);
			expect(a).toStrictEqual(firstVault(docB));
			expect(a.oversize).toBe(false);
			expect(a.vault.values).toContain("s3cret-value");
			expect(JSON.stringify(a.params)).not.toContain("s3cret-value");
			expect(a.params.n).toBe("a");
		});
	});

	describe("预检", () => {
		it("两份的结论一样（预检都没有问题）", async () => {
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
			try {
				const a = await seed("预检 A", A);
				const b = await seed("预检 B", B);
				const problems = async (id: string) =>
					(await api.getJson<{ problems: unknown[] }>(`/orchestrations/${id}/preflight`)).problems;
				const got = await problems(a);
				expect(got).toStrictEqual(await problems(b));
				expect(got).toStrictEqual([]);
			} finally {
				await agent.disconnect();
			}
		});
	});

	describe("整个运行", () => {
		/** 按停止子流程节点的走法把一个运行走到结束，返回过程里能看到的东西（不含编号和时间）。 */
		async function walk(name: string, raw: unknown) {
			const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
			try {
				const id = await seed(name, raw);
				const runId = await api.triggerOk(id, { n: "a", tok: "s3cret-value" });
				const first = [await agent.nextAssign(), await agent.nextAssign()];
				const byNode = Object.fromEntries(first.map((t) => [t.nodeId, t]));
				await agent.succeed(byNode.load as (typeof first)[number]);
				const cancel = await agent.nextCancel();
				expect(cancel.taskId).toBe(byNode.watch?.taskId);
				const waiting = statuses(chainOf(await api.run(runId), "entry"));
				await agent.cancelled(byNode.watch as (typeof first)[number]);
				const flush = await agent.nextAssign();
				expect(flush.nodeId).toBe("flush");
				await agent.succeed(flush);
				const cleanup = await agent.nextAssign();
				expect(cleanup.nodeId).toBe("cleanup");
				await agent.succeed(cleanup);
				const run = await api.run(runId);
				return {
					waiting,
					status: run.status,
					params: run.params,
					chains: run.chains.map((c) => ({
						chain_id: c.chain_id,
						status: c.status,
						nodes: c.nodes.map((n) => ({
							node_id: n.node_id,
							kind: n.kind,
							status: n.status,
							attempts: n.attempts.map((x) => x.inputs),
						})),
					})),
				};
			} finally {
				await agent.disconnect();
			}
		}

		it("两份走出同样的过程：终态、每个节点的状态、输入一样，密钥的值不落在运行的参数里", async () => {
			const a = await walk("运行 A", A);
			const b = await walk("运行 B", B);
			expect(a).toStrictEqual(b);
			expect(a.status).toBe("success");
			expect(a.waiting).toMatchObject({ stop: "waiting", cleanup: "pending" });
			expect(a.chains.map((c) => [c.chain_id, c.status])).toStrictEqual([
				["entry", "success"],
				["mon", "success"],
			]);
			expect(a.params.n).toBe("a");
			expect(JSON.stringify(a.params)).not.toContain("s3cret-value");
		}, 60_000);
	});
});
