// 触发前检查：从预检问题里挑出版本冲突时按节点 ID 找节点；文档变大时依然正常完成，每个节点 ID 最多读一次，结果与原来一致。
import { lockedVersion, type StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { agentFor } from "../src/engine/chain.js";
import type { ProjectId } from "../src/projects/project-id.js";
import { versionConflicts } from "../src/runs/version-conflicts.js";

const PROJECT = "demo" as ProjectId;
const IN_USE = "package_version_in_use";

type Problem = { code: string; message: string; node_id?: string };

function docOf(count: number) {
	const reads = { ids: 0 };
	const nodes = Array.from({ length: count }, (_, i) => ({
		get id() {
			reads.ids++;
			return `p${i}`;
		},
		kind: "package",
		package: "stub",
		node: "run",
		inputs: {},
	}));
	const doc = {
		default_agent: "agent-a",
		packages: { stub: "1.0.0" },
		nodes,
	} as unknown as StoredOrchestrationDocument;
	return { reads, doc };
}

function problemsOf(count: number, code = IN_USE): Problem[] {
	return Array.from({ length: count }, (_, i) => ({
		code,
		message: `m${i}`,
		node_id: `p${count - 1}`,
	}));
}

function idsRead(count: number): number {
	const { reads, doc } = docOf(count);
	const found = versionConflicts(PROJECT, doc, problemsOf(count));
	// 每个问题都转成了一条结果（检查确实做了）。
	expect(found).toHaveLength(count);
	return reads.ids;
}

/** 原来的写法。 */
function versionConflictsBefore(
	projectId: ProjectId,
	doc: StoredOrchestrationDocument,
	problems: readonly Problem[],
) {
	return problems.flatMap((p) => {
		const node = doc.nodes.find((n) => n.id === p.node_id);
		if (p.code !== IN_USE || node?.kind !== "package") return [];
		return [
			{
				projectId,
				agentName: agentFor(doc, node),
				package: node.package,
				version: lockedVersion(doc.packages, node.package) ?? "",
				message: p.message,
			},
		];
	});
}

describe("触发前检查：版本冲突的节点查找", () => {
	it("文档变大，检查依然正常完成", () => {
		const small = idsRead(100);
		const large = idsRead(400);
		expect(large / small).toBeLessThan(5);
	});

	it("每个节点 ID 最多读一次；没有版本冲突的问题时不读", () => {
		expect(idsRead(200)).toBeLessThanOrEqual(200);
		const { reads, doc } = docOf(200);
		expect(versionConflicts(PROJECT, doc, problemsOf(200, "other_problem"))).toEqual([]);
		expect(reads.ids).toBe(0);
	});

	it("结果与原来一致", () => {
		const doc = {
			default_agent: "agent-a",
			packages: { stub: "1.0.0", other: "2.0.0" },
			nodes: [
				{ id: "dup", kind: "package", package: "stub", node: "run", inputs: {} },
				{ id: "dup", kind: "package", package: "other", node: "run", inputs: {}, agent: "agent-b" },
				{ id: "task", kind: "async_task", subflow: "s" },
				{ id: "free", kind: "package", package: "unlocked", node: "run", inputs: {} },
				{
					id: "last",
					kind: "package",
					package: "other",
					node: "run",
					inputs: {},
					agent: "agent-c",
				},
				{ id: "ctor", kind: "package", package: "constructor", node: "run", inputs: {} },
			],
		} as unknown as StoredOrchestrationDocument;
		const problems: Problem[] = [
			{ code: IN_USE, message: "重名节点", node_id: "dup" },
			{ code: IN_USE, message: "没写节点" },
			{ code: "other_problem", message: "别的问题", node_id: "last" },
			{ code: IN_USE, message: "不是包节点", node_id: "task" },
			{ code: IN_USE, message: "没有这个节点", node_id: "missing" },
			{ code: IN_USE, message: "包没有锁定版本", node_id: "free" },
			{ code: IN_USE, message: "指定了 Agent", node_id: "last" },
			{ code: IN_USE, message: "重名节点又一次", node_id: "dup" },
			{ code: IN_USE, message: "包名像对象自带的键", node_id: "ctor" },
		];
		const before = versionConflictsBefore(PROJECT, doc, problems);
		const after = versionConflicts(PROJECT, doc, problems);
		expect(after).toEqual(before);
		// 顺序与问题的顺序一致；同 ID 的节点取第一个。
		expect(after.map((c) => [c.message, c.package, c.agentName, c.version])).toEqual([
			["重名节点", "stub", "agent-a", "1.0.0"],
			["包没有锁定版本", "unlocked", "agent-a", ""],
			["指定了 Agent", "other", "agent-c", "2.0.0"],
			["重名节点又一次", "stub", "agent-a", "1.0.0"],
			["包名像对象自带的键", "constructor", "agent-a", ""],
		]);
		expect(versionConflicts(PROJECT, doc, [])).toEqual([]);
	});
});
