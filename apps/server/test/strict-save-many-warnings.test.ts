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
		// 删掉靠前的一条，在最后多写一条。
		swapped: (count: number) => ({
			inputs: Object.fromEntries(
				Array.from({ length: count + 1 }, (_, i) => i)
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
		swapped: (count: number) => ({
			inputs: {
				url: Array.from({ length: count + 1 }, (_, i) => i)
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

			it("原来有很多条，改掉靠前的一条、同时在后面多写一条：不保存，响应里有新增的警告", async () => {
				const id = await api.orchestrationWith(
					documentWith(kind.extra(COUNT)),
					`严格保存-${name}-一改一增`,
				);
				const res = await strictSave(id, documentWith(kind.swapped(COUNT)));
				const text = await res.text();
				expect(res.status, text).toBe(400);
				const details = orchestrationsApi.check.response.parse(JSON.parse(text).error.details);
				const mine = details.warnings.filter((w) => w.code === kind.code && w.node_id === "a");
				expect(mine.some((w) => !w.existing)).toBe(true);
				expect(await versionCount(id)).toBe(1);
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

	describe("没声明的输入：写的先后和库里取出来的不同", () => {
		// 名字长短不一，从长到短写；库里取出来是从短到长。
		const inputsOf = (extra: string[] = []) =>
			Object.fromEntries(
				[...Array.from({ length: 30 }, (_, i) => "y".repeat(30 - i)), ...extra].map((name) => [
					name,
					"v",
				]),
			);

		it("原样再保存：没有新增，保存成功", async () => {
			const id = await api.orchestrationWith(
				documentWith({ inputs: inputsOf() }),
				"严格保存-顺序-原样",
			);
			const res = await strictSave(id, documentWith({ inputs: inputsOf() }));
			expect(res.status, await res.text()).toBe(201);
		});

		it("再多写一个没声明的输入：不保存，响应里有新增的警告", async () => {
			const id = await api.orchestrationWith(
				documentWith({ inputs: inputsOf() }),
				"严格保存-顺序-多一个",
			);
			const res = await strictSave(id, documentWith({ inputs: inputsOf(["n".repeat(31)]) }));
			const text = await res.text();
			expect(res.status, text).toBe(400);
			const details = orchestrationsApi.check.response.parse(JSON.parse(text).error.details);
			const mine = details.warnings.filter((w) => w.code === "input_not_declared");
			expect(mine.some((w) => !w.existing)).toBe(true);
			expect(await versionCount(id)).toBe(1);
		});
	});

	describe("名字很长的参数", () => {
		const PREFIX = "p".repeat(100);
		const subflowDocument = (paramName: string) => ({
			default_agent: "agent-a",
			packages: {},
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "spawn", kind: "async" },
				{
					id: "sub",
					kind: "subflow_entry",
					name: "s",
					params: [{ name: paramName, type: "string", required: true }],
				},
			],
			edges: [
				{ from: "entry", to: "spawn", kind: "chain" },
				{ from: "spawn", to: "sub", kind: "dispatch" },
			],
		});

		it("原样再保存：没有新增，保存成功", async () => {
			const id = await api.orchestrationWith(
				subflowDocument(`${PREFIX}1`),
				"严格保存-长参数名-原样",
			);
			const res = await strictSave(id, subflowDocument(`${PREFIX}1`));
			expect(res.status, await res.text()).toBe(201);
		});

		it("换成前面一段相同、后面不同的另一个名字：不保存，响应里有新增的警告", async () => {
			const id = await api.orchestrationWith(
				subflowDocument(`${PREFIX}1`),
				"严格保存-长参数名-换名",
			);
			const res = await strictSave(id, subflowDocument(`${PREFIX}2`));
			const text = await res.text();
			expect(res.status, text).toBe(400);
			const details = orchestrationsApi.check.response.parse(JSON.parse(text).error.details);
			const mine = details.warnings.filter((w) => w.code === "subflow_param_missing");
			expect(mine.some((w) => !w.existing)).toBe(true);
			expect(await versionCount(id)).toBe(1);
		});
	});
});
