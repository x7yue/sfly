// 覆盖上传时数据库连接断开：不管断在哪一步，这个产物始终是一份完整的版本（原来的或新的），内容、大小和摘要互相对得上。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifacts/artifact-store.js";
import { openDatabase } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { PgProxy } from "./support/pg-proxy.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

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
const bodyOf = (bytes: Buffer) => {
	const body = new PassThrough();
	body.end(bytes);
	return body;
};

describe("覆盖上传时数据库连接断开", () => {
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let database: ReturnType<typeof openDatabase>;
	let proxy: PgProxy;
	const tasks: Array<{ runId: string; taskId: string }> = [];
	let next = 0;

	beforeAll(async () => {
		cp = await startTestControlPlane({ artifactLimitBytes: 1000, retentionDays: 36_500 });
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		const api = new ApiClient(cp);
		const scenario = await api.orchestrationWith(DOC);
		for (let i = 0; i < 2; i++) {
			const runId = await api.triggerOk(scenario);
			tasks.push({ runId, taskId: (await agent.nextAssign()).taskId });
		}
		database = openDatabase(cp.database.url, () => {});
		proxy = await PgProxy.start(cp.database.url);
	}, 90_000);
	afterAll(async () => {
		await proxy?.close();
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});

	const store = (db: ReturnType<typeof openDatabase>) =>
		new ArtifactStore({ db: db.db, clock: cp.clock, dataDir: cp.dataDir, limitBytes: 1000 });

	it.each([
		["新版本已经存下后断开", "commit-after", 7],
		["新版本没有存下就断开", "commit-before", 5],
	] as const)(
		"%s：产物是一份完整的版本，记录指向的文件读得出来",
		async (_label, action, expectedSize) => {
			const { runId, taskId } = tasks[next++] ?? { runId: "", taskId: "" };
			const original = Buffer.alloc(5, 1);
			const replacement = Buffer.alloc(7, 2);
			expect((await store(database).save(taskId, "out.bin", bodyOf(original))).ok).toBe(true);

			const lossy = openDatabase(proxy.urlFor(cp.database.url), () => {}, undefined, {
				onInUseError: () => {},
			});
			proxy.arm(/^insert into "artifacts"/, action);
			try {
				const outcome = await store(lossy)
					.save(taskId, "out.bin", bodyOf(replacement))
					.then(
						() => "ok",
						() => "failed",
					);
				expect(outcome).toBe("failed");
			} finally {
				await lossy.close();
			}
			expect(proxy.fired.map((f) => f.action)).toContain(action);

			const kept = await store(database).get(taskId, "out.bin");
			if (kept === "expired" || kept === undefined) throw new Error("产物不见了");
			expect(kept.size).toBe(expectedSize);
			const expected = expectedSize === 7 ? replacement : original;
			expect(kept.sha256).toBe(sha(expected));
			expect(await readFile(kept.file)).toEqual(expected);
			// 产物的文件在，没有残留的临时文件。
			const names = await readdir(join(cp.dataDir, "artifacts"), { recursive: true });
			expect(names.some((name) => name.split("/").pop()?.startsWith(".upload-"))).toBe(false);
			expect(names.filter((name) => name.startsWith(runId)).length).toBeGreaterThan(0);
		},
		60_000,
	);
});
