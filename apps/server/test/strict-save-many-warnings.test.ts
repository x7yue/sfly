// 严格保存（`strict`）遇到同一个节点上同一种警告很多的情况：
// 判断「这次改动有没有新带进来警告」，多一条看得出来，少一条不会当成多了。
import { orchestrationsApi } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { publishPackage } from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Doc = {
	default_agent: string;
	packages: Record<string, string>;
	nodes: Array<Record<string, unknown>>;
	edges: Array<Record<string, unknown>>;
};

/** 两种警告：没声明的输入、引用了不存在的节点。 */
const KINDS = {
	没声明的输入: {
		code: "input_not_declared",
		extra: (count: number) => ({
			inputs: Object.fromEntries(Array.from({ length: count }, (_, i) => [`x${i}`, "v"])),
		}),
		// 删掉靠前的一条。
		without: (count: number) => ({
			inputs: Object.fromEntries(
				Array.from({ length: count }, (_, i) => i)
					.filter((i) => i !== 3)
					.map((i) => [`x${i}`, "v"]),
			),
		}),
	},
	引用了不存在的节点: {
		code: "reference_unknown_node",
		extra: (count: number) => ({
			inputs: {
				url: Array.from({ length: count }, (_, i) => `\${{ nodes.z${i}.outputs.body }}`).join(","),
			},
		}),
		without: (count: number) => ({
			inputs: {
				url: Array.from({ length: count }, (_, i) => i)
					.filter((i) => i !== 3)
					.map((i) => `\${{ nodes.z${i}.outputs.body }}`)
					.join(","),
			},
		}),
	},
} as const;

const documentWith = (node: Record<string, unknown>): Doc => ({
	default_agent: "agent-a",
	packages: { demo: "1.0.0" },
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "demo", node: "fetch", ...node },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
});

describe("严格保存：同一处的同一种警告很多", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await registerAgents(cp.database.url, ["agent-a"]);
		await publishPackage(cp, "demo", "1.0.0", {
			fetch: { outputs: ["body"], inputs: { properties: { url: { type: "string" } } } },
		});
	}, 120_000);
	afterAll(async () => {
		await cp.close();
	});

	const strictSave = async (id: string, document: unknown) =>
		api.post(`/orchestrations/${id}/versions`, {
			document,
			base_version: await api.headVersion(id),
			strict: true,
		});
	const versionCount = async (id: string) =>
		(await api.getJson<{ versions: unknown[] }>(`/orchestrations/${id}/versions`)).versions.length;

	for (const [name, kind] of Object.entries(KINDS)) {
		describe(name, () => {
			const COUNT = 25;

			it("原来有很多条，又多写了一条：不保存，响应里有新增的那条警告", async () => {
				const id = await api.orchestrationWith(
					documentWith(kind.extra(COUNT)),
					`严格保存-${name}-多一条`,
				);
				const res = await strictSave(id, documentWith(kind.extra(COUNT + 1)));
				const text = await res.text();
				expect(res.status, text).toBe(400);
				const error = JSON.parse(text).error;
				expect(error.code).toBe("strict_warnings");
				const details = orchestrationsApi.check.response.parse(error.details);
				const mine = details.warnings.filter((w) => w.code === kind.code && w.node_id === "a");
				expect(mine.some((w) => !w.existing)).toBe(true);
				expect(await versionCount(id)).toBe(1);
			});

			it("原来有很多条，改掉了靠前的一条：保存成功", async () => {
				const id = await api.orchestrationWith(
					documentWith(kind.extra(COUNT)),
					`严格保存-${name}-少一条`,
				);
				const res = await strictSave(id, documentWith(kind.without(COUNT)));
				expect(res.status, await res.text()).toBe(201);
				expect(await versionCount(id)).toBe(2);
			});

			it("原来有很多条，原样再保存：没有新增，保存成功", async () => {
				const id = await api.orchestrationWith(
					documentWith(kind.extra(COUNT)),
					`严格保存-${name}-原样`,
				);
				const res = await strictSave(id, documentWith(kind.extra(COUNT)));
				expect(res.status, await res.text()).toBe(201);
			});
		});
	}
});
