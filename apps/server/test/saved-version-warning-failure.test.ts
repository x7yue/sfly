// 警告只是提示：保存、局部编辑、恢复、复制之后算警告出了问题，版本照常存下、响应照常成功，问题记进日志；
// 严格保存、预检、触发照旧按检查结果拦。
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { versionRows } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const failing = vi.hoisted(() => ({ on: false, calls: 0 }));

vi.mock("../src/orchestrations/document-checks.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/orchestrations/document-checks.js")>();
	return {
		...actual,
		checkDocument: async (...args: Parameters<typeof actual.checkDocument>) => {
			if (failing.on) {
				failing.calls++;
				throw new Error("警告算不出来");
			}
			return actual.checkDocument(...args);
		},
	};
});

const document = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "demo", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { demo: "1.0.0" },
};

describe("保存之后警告算不出来", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let logged = "";

	beforeAll(async () => {
		const stream = new Writable({
			write(chunk, _encoding, done) {
				logged += String(chunk);
				done();
			},
		});
		cp = await startTestControlPlane({ logger: { stream } });
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		failing.on = false;
		await agent?.disconnect();
		await cp?.close();
	});

	beforeEach(() => {
		failing.on = false;
		failing.calls = 0;
		logged = "";
	});

	const loggedFailures = () => logged.split("\n").filter((l) => l.includes("警告没有算出来"));

	/** 存一个有两个版本的场景（警告还正常的时候）。 */
	async function twoVersions(name: string) {
		const id = await api.createOrchestration(name);
		await api.saveVersion(id, document);
		await api.saveVersion(id, { ...document, default_agent: "agent-b" });
		return id;
	}

	it("保存：版本存下一份，响应成功、警告为空，日志里有一条", async () => {
		const id = await api.createOrchestration("保存");
		failing.on = true;
		const res = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
		expect(res.status, await res.clone().text()).toBe(201);
		expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
		expect(failing.calls).toBeGreaterThan(0);
		expect(await versionRows(cp, id)).toBe(1);
		expect(loggedFailures()).toHaveLength(1);
	});

	it("局部编辑：版本存下一份，响应成功，日志里有一条", async () => {
		const id = await twoVersions("局部编辑");
		failing.on = true;
		const res = await api.post(`/orchestrations/${id}/edits`, {
			base_version: 2,
			operations: [{ op: "add_node", package: "demo", node: "echo", after: "a" }],
		});
		expect(res.status, await res.clone().text()).toBe(201);
		expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
		expect(await versionRows(cp, id)).toBe(3);
		expect(loggedFailures().length).toBeGreaterThan(0);
	});

	it("恢复历史版本：版本存下一份，响应成功，日志里有一条", async () => {
		const id = await twoVersions("恢复");
		failing.on = true;
		const res = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
		expect(res.status, await res.clone().text()).toBe(201);
		expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
		expect(await versionRows(cp, id)).toBe(3);
		expect(loggedFailures()).toHaveLength(1);
	});

	it("复制：副本存下，响应成功，日志里有一条", async () => {
		const id = await twoVersions("复制");
		failing.on = true;
		const res = await api.post(`/orchestrations/${id}/copy`, { name: "副本" });
		expect(res.status, await res.clone().text()).toBe(201);
		const copy = (await res.json()) as { id: string; warnings: unknown[] };
		expect(copy.warnings).toEqual([]);
		expect(await versionRows(cp, copy.id)).toBe(1);
		expect(loggedFailures()).toHaveLength(1);
	});

	it("严格保存、预检和触发不吞这个错误：不存版本，也不放行", async () => {
		const id = await twoVersions("严格");
		failing.on = true;
		const strict = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 2,
			document: { ...document, default_agent: "agent-c" },
			strict: true,
		});
		expect(strict.ok).toBe(false);
		expect(await versionRows(cp, id)).toBe(2);
		expect((await api.get(`/orchestrations/${id}/preflight`)).ok).toBe(false);
		expect((await api.trigger(id)).ok).toBe(false);
	});
});
