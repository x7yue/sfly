import { describe, expect, it } from "vitest";
import {
	isNodeRetries,
	NODE_RETRIES_MAX,
	nodeRetriesMessage,
	OrchestrationDocument,
	StoredOrchestrationDocument,
} from "../src/index.js";

// 场景里节点的重试次数有上限：保存时拦下，读库时不拦（升级前保存的版本里可能已经有更大的值，读出来要能处理）。
const document = (retries: unknown, extra: Record<string, unknown> = {}) => ({
	default_agent: "a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "work", kind: "package", package: "p", node: "n", retries, ...extra },
	],
	edges: [{ from: "entry", to: "work", kind: "chain" }],
	packages: { p: "1.0.0" },
});

describe("场景里节点的重试次数上限", () => {
	it("保存：0、1 和上限本身可以", () => {
		for (const ok of [0, 1, NODE_RETRIES_MAX]) {
			expect(OrchestrationDocument.safeParse(document(ok)).success, String(ok)).toBe(true);
		}
	});

	it("保存：超过上限被拒绝，错误信息写明是哪个节点、字段、范围、实际是多少，位置指到这个节点的 retries", () => {
		const parsed = OrchestrationDocument.safeParse(document(NODE_RETRIES_MAX + 1));

		expect(parsed.success).toBe(false);
		const issues = parsed.error?.issues ?? [];
		expect(issues).toHaveLength(1);
		expect(issues[0]?.path).toEqual(["nodes", 1, "retries"]);
		expect(issues[0]?.message).toBe("节点 work：retries 必须是 0 到 100 之间的整数，实际是 101");
	});

	it("保存：很大的值也是同一句；节点有显示名称时写「显示名称（节点 ID）」", () => {
		const parsed = OrchestrationDocument.safeParse(
			document(Number.MAX_SAFE_INTEGER, { display_name: "重试很多次" }),
		);

		expect(parsed.error?.issues[0]?.message).toBe(
			"节点 重试很多次（work）：retries 必须是 0 到 100 之间的整数，实际是 9007199254740991",
		);
	});

	it("保存：原来的限制照旧（负数、小数、字符串、null）", () => {
		for (const bad of [-1, 2.5, "3", null, true]) {
			expect(OrchestrationDocument.safeParse(document(bad)).success, String(bad)).toBe(false);
		}
	});

	it("保存：超时、排队超时、重试次数都超限时各报一条，互不影响", () => {
		const parsed = OrchestrationDocument.safeParse(
			document(NODE_RETRIES_MAX + 1, { timeout: 5_000_000_000, queue_timeout: 5_000_000_000 }),
		);

		expect((parsed.error?.issues ?? []).map((i) => i.path)).toEqual([
			["nodes", 1, "timeout"],
			["nodes", 1, "retries"],
			["nodes", 1, "queue_timeout"],
		]);
	});

	it("读库：超过上限的值照常读出来（旧版本里可能有）", () => {
		const parsed = StoredOrchestrationDocument.safeParse(document(1000));

		expect(parsed.success).toBe(true);
		expect(parsed.data?.nodes[1]).toMatchObject({ retries: 1000, always: false, inputs: {} });
	});

	it("isNodeRetries：0 到上限的整数合格，其余不合格", () => {
		for (const ok of [0, 1, 50, NODE_RETRIES_MAX]) expect(isNodeRetries(ok), String(ok)).toBe(true);
		for (const bad of [
			-1,
			1.5,
			NODE_RETRIES_MAX + 1,
			Number.MAX_SAFE_INTEGER,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			"3",
			true,
			null,
			undefined,
		]) {
			expect(isNodeRetries(bad), String(bad)).toBe(false);
		}
	});

	it("说明写明字段名 retries 和范围", () => {
		expect(nodeRetriesMessage("n", -1)).toBe(
			"节点 n：retries 必须是 0 到 100 之间的整数，实际是 -1",
		);
		expect(nodeRetriesMessage("n", "3")).toBe(
			'节点 n：retries 必须是 0 到 100 之间的整数，实际是 "3"',
		);
	});
});
