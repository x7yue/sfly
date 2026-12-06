import { describe, expect, it } from "vitest";
import {
	isNodeRetries,
	NODE_RETRIES_MAX,
	nodeRetriesMessage,
	OrchestrationDocument,
	StoredOrchestrationDocument,
} from "../src/index.js";

// 节点重试次数的校验夹具。
const document = (retries: unknown, extra: Record<string, unknown> = {}) => ({
	default_agent: "a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "work", kind: "package", package: "p", node: "n", retries, ...extra },
	],
	edges: [{ from: "entry", to: "work", kind: "chain" }],
	packages: { p: "1.0.0" },
});

describe("场景里节点的重试次数", () => {
	it("重试次数的校验：基本情形", () => {
		for (const ok of [0, 1, NODE_RETRIES_MAX]) {
			expect(OrchestrationDocument.safeParse(document(ok)).success, String(ok)).toBe(true);
		}
	});

	it("重试次数的校验：场景 2", () => {
		const parsed = OrchestrationDocument.safeParse(document(NODE_RETRIES_MAX + 1));

		expect(parsed.success).toBe(false);
		const issues = parsed.error?.issues ?? [];
		expect(issues).toHaveLength(1);
		expect(issues[0]?.path).toEqual(["nodes", 1, "retries"]);
		expect(issues[0]?.message).toBe("节点 work：retries 必须是 0 到 100 之间的整数，实际是 101");
	});

	it("重试次数的校验：场景 3", () => {
		const parsed = OrchestrationDocument.safeParse(
			document(Number.MAX_SAFE_INTEGER, { display_name: "重试很多次" }),
		);

		expect(parsed.error?.issues[0]?.message).toBe(
			"节点 重试很多次（work）：retries 必须是 0 到 100 之间的整数，实际是 9007199254740991",
		);
	});

	it("重试次数的校验：场景 4", () => {
		for (const bad of [-1, 2.5, "3", null, true]) {
			expect(OrchestrationDocument.safeParse(document(bad)).success, String(bad)).toBe(false);
		}
	});

	it("重试次数的校验：场景 5", () => {
		const parsed = OrchestrationDocument.safeParse(
			document(NODE_RETRIES_MAX + 1, { timeout: 5_000_000_000, queue_timeout: 5_000_000_000 }),
		);

		expect((parsed.error?.issues ?? []).map((i) => i.path)).toEqual([
			["nodes", 1, "timeout"],
			["nodes", 1, "retries"],
			["nodes", 1, "queue_timeout"],
		]);
	});

	it("重试次数的校验：场景 6", () => {
		const parsed = StoredOrchestrationDocument.safeParse(document(1000));

		expect(parsed.success).toBe(true);
		expect(parsed.data?.nodes[1]).toMatchObject({ retries: 1000, always: false, inputs: {} });
	});

	it("重试次数的校验：场景 7", () => {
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

	it("重试次数的校验：场景 8", () => {
		expect(nodeRetriesMessage("n", -1)).toBe(
			"节点 n：retries 必须是 0 到 100 之间的整数，实际是 -1",
		);
		expect(nodeRetriesMessage("n", "3")).toBe(
			'节点 n：retries 必须是 0 到 100 之间的整数，实际是 "3"',
		);
	});
});
