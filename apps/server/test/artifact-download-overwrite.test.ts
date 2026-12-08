// 下载产物的同时，同一个产物被新上传覆盖：下载拿到的是完整的一个版本（内容、大小、摘要互相对得上），不是 500，也不是半份。
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** 打开这个路径之前做的事（做一次）：这里是上传一份新版本、等它完成。 */
const hooks = vi.hoisted(() => ({
	before: undefined as { path: string; act: () => Promise<void> } | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const open = async (...args: Parameters<typeof actual.open>) => {
		const hook = hooks.before;
		if (hook && String(args[0]) === hook.path) {
			hooks.before = undefined;
			await hook.act();
		}
		return actual.open(...args);
	};
	return { ...actual, default: { ...actual, open }, open };
});

const { ArtifactStore } = await import("../src/artifacts/artifact-store.js");
const { openDatabase } = await import("../src/db/database.js");
const { ApiClient } = await import("./support/api-client.js");
const { FakeAgent } = await import("./support/fake-agent.js");
const { publishPackage } = await import("./support/package-archive.js");
const { startTestControlPlane } = await import("./support/test-control-plane.js");

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("下载产物时它被覆盖", () => {
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let task: Awaited<ReturnType<typeof agent.nextAssign>>;
	let database: ReturnType<typeof openDatabase>;

	beforeAll(async () => {
		cp = await startTestControlPlane({ artifactLimitBytes: 1_000_000 });
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const api = new ApiClient(cp);
		await api.triggerOk(await api.orchestrationWith(DOC));
		task = await agent.nextAssign();
		database = openDatabase(cp.database.url, () => {});
	}, 60_000);
	afterAll(async () => {
		hooks.before = undefined;
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});
	afterEach(() => {
		hooks.before = undefined;
	});

	const upload = async (name: string, body: Buffer) => {
		const res = await fetch(`${task.artifactUploadUrl}${name}`, {
			method: "PUT",
			headers: { ...agent.auth, "content-type": "application/octet-stream" },
			body,
		});
		expect(res.status, await res.clone().text()).toBe(201);
		return (await res.json()) as { size: number; sha256: string };
	};
	/** 下载：状态码、头里的长度、读到的字节。 */
	const download = async (name: string) => {
		const headers = { authorization: `Bearer ${await cp.users.token()}` };
		return new Promise<{ status: number; length: string | undefined; body: Buffer }>(
			(resolve, reject) => {
				httpRequest(`${cp.httpUrl}/tasks/${task.taskId}/artifacts/${name}`, { headers }, (res) => {
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer) => chunks.push(chunk));
					res.on("close", () =>
						resolve({
							status: res.statusCode ?? 0,
							length: res.headers["content-length"],
							body: Buffer.concat(chunks),
						}),
					);
				})
					.on("error", reject)
					.end();
			},
		);
	};

	it("下载打开文件之前它被覆盖：拿到的是新的完整版本，长度、内容和记录的摘要都对得上", async () => {
		const name = "report.bin";
		const original = Buffer.alloc(300, 1);
		const replacement = Buffer.alloc(700, 2);
		await upload(name, original);
		const store = new ArtifactStore({
			db: database.db,
			clock: cp.clock,
			dataDir: cp.dataDir,
			limitBytes: 1_000_000,
		});
		const old = await store.get(task.taskId, name);
		if (old === "expired" || old === undefined) throw new Error("没有上传成功");
		hooks.before = { path: old.file, act: () => upload(name, replacement).then(() => undefined) };

		const res = await download(name);

		expect(res.status).toBe(200);
		expect(res.length).toBe(String(replacement.length));
		expect(res.body.equals(replacement)).toBe(true);
		const current = await store.get(task.taskId, name);
		if (current === "expired" || current === undefined) throw new Error("产物不见了");
		expect(current.size).toBe(res.body.length);
		expect(current.sha256).toBe(sha(res.body));
	}, 60_000);

	it("产物没有被覆盖时照常下载", async () => {
		const name = "plain.bin";
		const body = Buffer.alloc(123, 9);
		await upload(name, body);

		const res = await download(name);

		expect(res.status).toBe(200);
		expect(res.length).toBe("123");
		expect(res.body.equals(body)).toBe(true);
	});
});
