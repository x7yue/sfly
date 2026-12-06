// 局部编辑：场景里有很长的节点 ID、操作里写了很长的不存在的 ID。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { summarize } from "../src/pending-operations/summary.js";
import { ApiClient } from "./support/api-client.js";
import { echo } from "./support/chains.js";
import { publishPackage } from "./support/package-archive.js";
import { rendered } from "./support/pending-ops-plane.js";
import { problem } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const FIRST = `a${"x".repeat(99_999)}`;
const SECOND = `b${"y".repeat(99_999)}`;
const WANTED = "q".repeat(500_000);
const LISTED = "，场景里的节点：";
const document = {
	default_agent: "agent-a",
	nodes: [{ id: "entry", kind: "entry", params: [] }, echo(FIRST), echo(SECOND)],
	edges: [
		{ from: "entry", to: FIRST, kind: "chain" },
		{ from: FIRST, to: SECOND, kind: "chain" },
	],
	packages: { stub: "1.0.0" },
};
const operations = [{ op: "remove_node", node: WANTED }];

describe("很长的节点 ID", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let id: string;
	let opened: ReturnType<typeof openDatabase>;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
		id = await api.orchestrationWith(document, "长 ID");
		opened = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await opened?.close();
		await cp?.close();
	});

	it("A1", async () => {
		const started = Date.now();
		const res = await problem(
			await api.post(`/orchestrations/${id}/edits`, {
				base_version: await api.headVersion(id),
				operations,
			}),
		);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(res.status).toBe(400);
		expect(res.code).toBe("invalid_operation");
		const head = `第 1 个操作（remove_node）：节点 ${WANTED} 不存在${LISTED}`;
		expect(res.message.startsWith(head)).toBe(true);
		const list = res.message.slice(head.length);
		expect(list.startsWith("entry、")).toBe(true);
		expect(list.length).toBeLessThanOrEqual(2052);
		const details = res.details as {
			index: number;
			op: string;
			similar: string[];
			choices: string[];
		};
		expect(details.index).toBe(0);
		expect(details.op).toBe("remove_node");
		expect(details.similar).toEqual([]);
		expect(details.choices.join("").length).toBeLessThanOrEqual(2048);
	});

	it("A2", async () => {
		const started = Date.now();
		const summary = await summarize(
			{
				db: opened.db,
				orchestrations: new OrchestrationStore({
					db: opened.db,
					clock: cp.clock,
					sessions: cp.current.sessions,
				}),
			},
			{
				route: "POST /orchestrations/:id/edits",
				params: { id },
				body: { operations, base_version: await api.headVersion(id) },
				sessionId: null,
			},
		);
		expect(Date.now() - started).toBeLessThan(5_000);
		if (summary === null) throw new Error("没有摘要");
		const lines = rendered(summary);
		expect(lines).toContain("按现在的版本这个请求做不成：编辑操作不合法");
		expect(JSON.stringify(lines).length).toBeLessThan(1_000);
	});
});
