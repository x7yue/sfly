// 检查场景时，只读有节点用到的节点包的信息；文档里还锁定着别的包，警告和不锁它们时完全一样。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const lookups = vi.hoisted(() => ({ names: [] as string[] }));

vi.mock("../src/packages/package-repository.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/packages/package-repository.js")>();
	return {
		...actual,
		findPackageVersion: async (...args: Parameters<typeof actual.findPackageVersion>) => {
			lookups.names.push(`${args[2]}@${args[3]}`);
			return actual.findPackageVersion(...args);
		},
	};
});

const packageNode = (id: string, pkg: string, node = "echo") => ({
	id,
	kind: "package",
	package: pkg,
	node,
});

/** 三个节点用 demo（其中一个节点类型不存在），一个节点用锁定了、但不存在的版本的包。 */
const nodes = [
	{ id: "entry", kind: "entry" },
	packageNode("a", "demo"),
	packageNode("b", "demo"),
	packageNode("c", "demo", "missing_type"),
	packageNode("d", "gone"),
];
const edges = [
	{ from: "entry", to: "a", kind: "chain" },
	{ from: "a", to: "b", kind: "chain" },
	{ from: "b", to: "c", kind: "chain" },
	{ from: "c", to: "d", kind: "chain" },
];
const used = { demo: "1.0.0", gone: "9.9.9" };
/** 另外还锁定着：已发布的包、不存在的版本、不存在的包。 */
const unused = { other: "1.0.0", stale: "0.0.1", nowhere: "3.0.0" };

const documentWith = (packages: Record<string, string>) => ({
	default_agent: "agent-a",
	nodes,
	edges,
	packages,
});

describe("检查只读有节点用到的节点包", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", { echo: ["text"] });
		await publishPackage(cp, "other", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	beforeEach(() => {
		lookups.names.length = 0;
	});

	const warningsOf = async (path: string, body: object) => {
		const res = await api.post(path, body);
		expect(res.status, await res.clone().text()).toBe(200);
		return ((await res.json()) as { warnings: Record<string, unknown>[] }).warnings;
	};

	it("检查：每个用到的包名只读一次，没用到的包不读；警告和不锁没用到的包时完全一样", async () => {
		const id = await api.createOrchestration("只读用到的包");
		const base = await warningsOf(`/orchestrations/${id}/check`, {
			base_version: 0,
			document: documentWith(used),
		});
		expect(lookups.names.sort()).toEqual(["demo@1.0.0", "gone@9.9.9"]);
		expect(base.length).toBeGreaterThan(0);

		lookups.names.length = 0;
		const withUnused = await warningsOf(`/orchestrations/${id}/check`, {
			base_version: 0,
			document: documentWith({ ...used, ...unused }),
		});
		expect(lookups.names.sort()).toEqual(["demo@1.0.0", "gone@9.9.9"]);
		expect(withUnused).toEqual(base);
	});

	it("保存：同样只读用到的包，警告一样", async () => {
		const id = await api.createOrchestration("保存时只读用到的包");
		const saved = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document: documentWith({ ...used, ...unused }),
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		const warnings = ((await saved.json()) as { warnings: Record<string, unknown>[] }).warnings;
		const names = new Set(lookups.names);
		expect([...names].sort()).toEqual(["demo@1.0.0", "gone@9.9.9"]);
		const plain = await warningsOf(`/orchestrations/${id}/check`, {
			base_version: 1,
			document: documentWith(used),
		});
		// 保存的响应里每条警告多一个「已有」标记，其余完全一样。
		expect(
			warnings.map(({ existing: _existing, ...rest }: Record<string, unknown>) => rest),
		).toEqual(plain.map(({ existing: _existing, ...rest }: Record<string, unknown>) => rest));
	});
});
