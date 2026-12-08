// 触发前检查：控制面版本对节点包要求的核对，每个包（和 Agent）只核对一次；文档变大时检查依然正常完成。
import { ResolveBudget } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { planRun } from "../src/engine/chain.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const seen = vi.hoisted(() => ({ sdk: 0, agent: 0, typeNameReads: 0 }));

vi.mock("../src/packages/requires-sdk.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/packages/requires-sdk.js")>();
	return {
		...original,
		controlPlaneSdkProblem: (...args: Parameters<typeof original.controlPlaneSdkProblem>) => {
			seen.sdk++;
			return original.controlPlaneSdkProblem(...args);
		},
	};
});
vi.mock("../src/packages/requires-agent.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/packages/requires-agent.js")>();
	return {
		...original,
		controlPlaneAgentProblem: (...args: Parameters<typeof original.controlPlaneAgentProblem>) => {
			seen.agent++;
			return original.controlPlaneAgentProblem(...args);
		},
	};
});
vi.mock("../src/orchestrations/document-checks.js", () => ({ checkDocument: async () => [] }));
vi.mock("../src/packages/package-repository.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/packages/package-repository.js")>();
	return {
		...original,
		findPackageVersion: async (_db: unknown, _project: unknown, name: string) => ({
			metadata: {
				name,
				version: "1.0.0",
				requires_agent: ">=0.0.1",
				nodes: Array.from({ length: 300 }, (_, i) => ({
					get name() {
						seen.typeNameReads++;
						return `n${i}`;
					},
					inputs: { properties: {}, required: [] },
					outputs: [],
				})),
			},
		}),
	};
});

const { createParamsCheck, createPreflight } = await import("../src/runs/preflight.js");

let testDb: TestDatabase;
let database: Database;

beforeAll(async () => {
	testDb = await createTestDatabase();
	database = openDatabase(testDb.url, () => {});
	await database.migrate();
});
afterAll(async () => {
	await database?.close();
	await testDb?.drop();
});
beforeEach(() => {
	seen.sdk = 0;
	seen.agent = 0;
	seen.typeNameReads = 0;
});

function chain(count: number, agents: string[]): StoredOrchestrationDocument {
	const nodes: Record<string, unknown>[] = [{ id: "entry", kind: "entry", params: [] }];
	const edges: Record<string, unknown>[] = [];
	for (let i = 0; i < count; i++) {
		nodes.push({
			id: `p${i}`,
			kind: "package",
			package: "stub",
			node: `n${i % 300}`,
			agent: agents[i % agents.length],
			inputs: {},
		});
		edges.push({ from: i === 0 ? "entry" : `p${i - 1}`, to: `p${i}`, kind: "chain" });
	}
	return { nodes, edges, packages: { stub: "1.0.0" } } as unknown as StoredOrchestrationDocument;
}

async function check(doc: StoredOrchestrationDocument) {
	const preflight = createPreflight({
		version: "1.0.0",
		now: () => new Date(0),
		runLink: () => "",
	});
	await preflight(database.db, DEFAULT_PROJECT, doc, null, true);
}

describe("触发前检查：节点包版本要求的核对", () => {
	it("同一个包的节点再多，SDK 版本只核对一次；每个 Agent 只核对一次", async () => {
		await check(chain(200, ["agent-a", "agent-b"]));
		expect(seen.sdk).toBe(1);
		expect(seen.agent).toBe(2);
	});

	it("文档变大，核对依然正常完成，结果不变", async () => {
		await check(chain(50, ["agent-a"]));
		const small = { sdk: seen.sdk, agent: seen.agent };
		beforeEachReset();
		await check(chain(200, ["agent-a"]));
		expect({ sdk: seen.sdk, agent: seen.agent }).toEqual(small);
	});

	it("文档变大，节点类型的检查依然正常完成", async () => {
		await check(chain(100, ["agent-a"]));
		const small = seen.typeNameReads;
		beforeEachReset();
		await check(chain(400, ["agent-a"]));
		expect(seen.typeNameReads / small).toBeLessThan(5);
		expect(seen.typeNameReads).toBeLessThanOrEqual(300 * 2);
	});

	it("触发时的检查里，文档变大，节点类型的检查依然正常完成", async () => {
		await checkParams(chain(100, ["agent-a"]));
		const small = seen.typeNameReads;
		beforeEachReset();
		await checkParams(chain(400, ["agent-a"]));
		expect(seen.typeNameReads / small).toBeLessThan(5);
		expect(seen.typeNameReads).toBeLessThanOrEqual(300 * 2);
	});
});

/** 触发时的检查（按入口参数的实际值）。 */
async function checkParams(doc: StoredOrchestrationDocument) {
	const plan = planRun(doc);
	if ("errors" in plan) throw new Error(plan.errors.join("; "));
	await createParamsCheck()(
		database.db,
		DEFAULT_PROJECT,
		doc,
		null,
		plan,
		{},
		{ preset: null, given: new Set() },
		new ResolveBudget(1 << 20),
	);
}

function beforeEachReset() {
	seen.sdk = 0;
	seen.agent = 0;
	seen.typeNameReads = 0;
}
