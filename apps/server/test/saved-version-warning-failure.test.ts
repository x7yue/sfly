// 警告只是提示：保存、局部编辑、恢复、复制之后算警告出了问题，版本照常存下、响应照常成功，问题记进日志；
// 严格保存、预检、触发照旧按检查结果拦。
import { Writable } from "node:stream";
import { isEmptyDiff } from "@sfly/orchestration";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { versionRows } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/**
 * `on`：检查一开始就算不出来；`armed`：写入完成之后，`mode` 指的那一次读取失败
 * （保存之后专供警告的读取：项目的密钥名、场景所在的项目、复制出的第 1 版，以及警告的计算）。
 */
const failing = vi.hoisted(() => ({
	on: false,
	calls: 0,
	armed: false,
	mode: undefined as undefined | "check" | "secrets" | "project" | "first",
}));

vi.mock("../src/secrets/project-secrets.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/secrets/project-secrets.js")>();
	return {
		...actual,
		secretNamesIn: async (...args: Parameters<typeof actual.secretNamesIn>) => {
			if (failing.armed && failing.mode === "secrets") throw new Error("密钥名读不到");
			return actual.secretNamesIn(...args);
		},
	};
});

vi.mock("../src/orchestrations/document-checks.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/orchestrations/document-checks.js")>();
	return {
		...actual,
		checkDocument: async (...args: Parameters<typeof actual.checkDocument>) => {
			if (failing.armed && failing.mode === "check") throw new Error("警告算不出来");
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
		installReadFailures();
	}, 120_000);

	afterAll(async () => {
		vi.restoreAllMocks();
		failing.on = false;
		await agent?.disconnect();
		await cp?.close();
	});

	beforeEach(() => {
		failing.on = false;
		failing.calls = 0;
		failing.armed = false;
		failing.mode = undefined;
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

	/** 写入完成的那一刻起，`failing.mode` 指的那一次读取失败（只装一次；没有指定 `mode` 的用例不受影响）。 */
	function installReadFailures() {
		for (const method of ["saveVersion", "restoreVersion", "copy"] as const) {
			const original = OrchestrationStore.prototype[method] as (
				...a: unknown[]
			) => Promise<unknown>;
			vi.spyOn(OrchestrationStore.prototype, method).mockImplementation(async function (
				this: OrchestrationStore,
				...args: unknown[]
			) {
				const result = await original.apply(this, args);
				failing.armed = failing.mode !== undefined;
				return result;
			} as never);
		}
		const projectOf = OrchestrationStore.prototype.projectOf;
		vi.spyOn(OrchestrationStore.prototype, "projectOf").mockImplementation(async function (
			this: OrchestrationStore,
			id: string,
		) {
			if (failing.armed && failing.mode === "project") throw new Error("项目读不到");
			return projectOf.call(this, id);
		});
		const getVersion = OrchestrationStore.prototype.getVersion;
		vi.spyOn(OrchestrationStore.prototype, "getVersion").mockImplementation(async function (
			this: OrchestrationStore,
			...args: Parameters<OrchestrationStore["getVersion"]>
		) {
			if (failing.armed && failing.mode === "first") throw new Error("第 1 版读不到");
			return getVersion.apply(this, args);
		});
	}

	/** 日志里这一条的字段：只有发生在哪一步，没有错误本身；带着请求编号。 */
	function expectNeutralFailureLog(stage: "saved" | "unsaved") {
		const lines = loggedFailures();
		expect(lines).toHaveLength(1);
		const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
		expect(record.stage).toBe(stage);
		expect(typeof record.reqId).toBe("string");
		for (const key of ["err", "error", "type", "stack"]) expect(record).not.toHaveProperty(key);
		expect(lines[0]).not.toMatch(/读不到|算不出来/);
		expect(String(record.msg)).toContain(stage === "saved" ? "版本已经保存" : "版本还没有保存");
		const same = logged
			.split("\n")
			.filter(
				(l) => l.includes(`"reqId":"${String(record.reqId)}"`) && l.includes("incoming request"),
			);
		expect(same).toHaveLength(1);
	}

	describe.each(["check", "secrets", "project"] as const)("版本存下之后，%s 这一步失败", (mode) => {
		it("保存：成功、警告为空、日志一条、版本一份", async () => {
			const id = await api.createOrchestration(`保存-${mode}`);
			failing.mode = mode;
			const res = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
			expect(res.status, await res.clone().text()).toBe(201);
			expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
			expect(await versionRows(cp, id)).toBe(1);
			expectNeutralFailureLog("saved");
		});

		it("恢复：成功、警告为空、日志一条、版本三份", async () => {
			const id = await twoVersions(`恢复-${mode}`);
			failing.mode = mode;
			const res = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(((await res.json()) as { warnings: unknown[] }).warnings).toEqual([]);
			expect(await versionRows(cp, id)).toBe(3);
			expectNeutralFailureLog("saved");
		});

		it("局部编辑：成功、警告为空、差异照常是真的、日志一条、版本三份", async () => {
			const id = await twoVersions(`编辑-${mode}`);
			failing.mode = mode;
			const res = await api.post(`/orchestrations/${id}/edits`, {
				base_version: 2,
				operations: [{ op: "add_node", package: "demo", node: "echo", after: "a" }],
			});
			expect(res.status, await res.clone().text()).toBe(201);
			const body = (await res.json()) as {
				warnings: unknown[];
				diff: Parameters<typeof isEmptyDiff>[0];
			};
			expect(body.warnings).toEqual([]);
			expect(isEmptyDiff(body.diff)).toBe(false);
			expect(await versionRows(cp, id)).toBe(3);
			expectNeutralFailureLog("saved");
		});

		it("复制：成功、警告为空、日志一条、副本一份", async () => {
			const id = await twoVersions(`复制-${mode}`);
			failing.mode = mode;
			const res = await api.post(`/orchestrations/${id}/copy`, { name: `副本-${mode}` });
			expect(res.status, await res.clone().text()).toBe(201);
			const copy = (await res.json()) as { id: string; warnings: unknown[] };
			expect(copy.warnings).toEqual([]);
			expect(await versionRows(cp, copy.id)).toBe(1);
			expectNeutralFailureLog("saved");
		});
	});

	it("复制：复制出的第 1 版读不到，也成功、警告为空、日志一条", async () => {
		const id = await twoVersions("复制-第一版");
		failing.mode = "first";
		const res = await api.post(`/orchestrations/${id}/copy`, { name: "副本-第一版" });
		expect(res.status, await res.clone().text()).toBe(201);
		const copy = (await res.json()) as { id: string; warnings: unknown[] };
		expect(copy.warnings).toEqual([]);
		expect(await versionRows(cp, copy.id)).toBe(1);
		expectNeutralFailureLog("saved");
	});

	it("局部编辑提交之前的检查算不出来：日志写的是版本还没有保存，之后照常保存", async () => {
		const id = await twoVersions("编辑-提交前");
		failing.on = true;
		const res = await api.post(`/orchestrations/${id}/edits`, {
			base_version: 2,
			operations: [{ op: "add_node", package: "demo", node: "echo", after: "a" }],
		});
		expect(res.status, await res.clone().text()).toBe(201);
		const lines = loggedFailures().map((l) => JSON.parse(l) as { stage: string; msg: string });
		expect(lines.map((l) => l.stage)).toEqual(["unsaved", "saved"]);
		expect(lines[0]?.msg).not.toContain("版本已经保存");
		expect(await versionRows(cp, id)).toBe(3);
	});

	it("只检查的接口（检查、局部编辑的检查）遇到异常照旧回错误，不装作没有警告", async () => {
		const id = await twoVersions("只检查");
		failing.on = true;
		const check = await api.post(`/orchestrations/${id}/check`, { base_version: 2, document });
		expect(check.ok).toBe(false);
		const checkEdits = await api.post(`/orchestrations/${id}/edits/check`, {
			base_version: 2,
			operations: [{ op: "add_node", package: "demo", node: "echo", after: "a" }],
		});
		expect(checkEdits.ok).toBe(false);
		expect(await versionRows(cp, id)).toBe(2);
		expect(loggedFailures()).toHaveLength(0);
	});
});
