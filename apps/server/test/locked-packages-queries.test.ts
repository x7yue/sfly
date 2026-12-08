// 触发前检查里取节点包元信息：只查节点用到的包，每个包查一次；没有节点用到的包不查；文档变大时依然正常完成。
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";

const queried = vi.hoisted(() => ({ names: [] as string[] }));

vi.mock("../src/packages/package-repository.js", () => ({
	findPackageVersion: vi.fn(async (_db: unknown, _project: unknown, name: string) => {
		queried.names.push(name);
		return { metadata: { name, nodes: [] } };
	}),
}));

const { lockedPackages } = await import("../src/runs/locked-packages.js");

function document(count: number, used: number): StoredOrchestrationDocument {
	const packages: Record<string, string> = {};
	const nodes: Record<string, unknown>[] = [{ id: "entry", kind: "entry", params: [] }];
	for (let i = 0; i < count; i++) {
		packages[`pkg${i}`] = "1.0.0";
		if (i >= used) continue;
		for (const k of [0, 1]) {
			nodes.push({
				id: `n${i}-${k}`,
				kind: "package",
				package: `pkg${i}`,
				node: "echo",
				inputs: {},
			});
		}
	}
	return { nodes, edges: [], packages } as unknown as StoredOrchestrationDocument;
}

async function queriesFor(count: number, used: number): Promise<string[]> {
	queried.names.length = 0;
	await lockedPackages({} as never, "p" as never, document(count, used), null);
	return [...queried.names];
}

describe("触发前检查：取节点包的元信息", () => {
	beforeEach(() => {
		queried.names.length = 0;
	});

	it("文档变大，查询依然正常完成", async () => {
		const small = await queriesFor(25, 25);
		const large = await queriesFor(100, 100);
		expect(large.length / small.length).toBeLessThan(5);
	});

	it("每个用到的包只查一次，没有节点用到的包不查", async () => {
		const names = await queriesFor(40, 10);
		expect(names).toHaveLength(10);
		expect(new Set(names)).toEqual(new Set(Array.from({ length: 10 }, (_, i) => `pkg${i}`)));
	});

	it("包有节点用到但文档没有锁定版本时不查", async () => {
		queried.names.length = 0;
		const doc = document(3, 3);
		delete (doc.packages as Record<string, string>).pkg1;
		await lockedPackages({} as never, "p" as never, doc, null);
		expect(queried.names).toEqual(["pkg0", "pkg2"]);
	});
});
