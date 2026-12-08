// 覆盖上传时数据库连接断开、提交被拒绝：不管出在哪一步，这个产物始终是一份完整的版本（原来的或新的），内容、大小和摘要互相对得上；
// 结局能确定没有提交的，多出来的文件立刻删；结局不明的先留着，等确认事务结束后按记录核对（运行没有过期时就回收）。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
		for (let i = 0; i < 4; i++) {
			const runId = await api.triggerOk(scenario);
			tasks.push({ runId, taskId: (await agent.nextAssign()).taskId });
		}
		database = openDatabase(cp.database.url, () => {});
		proxy = await PgProxy.start(cp.database.url);
		// 提交时由数据库拒绝：延迟到提交时检查的约束触发器，按产物名决定回哪个错误码（真的服务端答复，不是替身）。
		const admin = new pg.Client({ connectionString: cp.database.url });
		await admin.connect();
		try {
			await admin.query(`
				create function reject_at_commit() returns trigger language plpgsql as $$
				begin
					if new.name = 'reject-40001.bin' then raise exception 'rejected' using errcode = '40001'; end if;
					if new.name = 'reject-40003.bin' then raise exception 'unknown' using errcode = '40003'; end if;
					return new;
				end $$`);
			await admin.query(`
				create constraint trigger reject_at_commit after insert or update on artifacts
				deferrable initially deferred for each row execute function reject_at_commit()`);
		} finally {
			await admin.end();
		}
	}, 90_000);
	afterAll(async () => {
		await proxy?.close();
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});

	const store = (db: ReturnType<typeof openDatabase>) =>
		new ArtifactStore({ db: db.db, clock: cp.clock, dataDir: cp.dataDir, limitBytes: 1000 });
	// 不带「借出去的连接断了就结束连接池」的处理（生产里那样处理后进程会退出，内存里待核对的也随之没有）：这里要接着用同一个库核对。
	const lossyDb = () => openDatabase(proxy.urlFor(cp.database.url), () => {});
	/** 这个任务的版本文件（文件名）。 */
	const versions = async (runId: string, taskId: string) =>
		readdir(join(cp.dataDir, "artifacts", runId, ".versions", taskId)).catch(() => [] as string[]);
	/** 核对到没有待核对的为止（连接要等数据库那边结束才算）。 */
	const settle = (target: ArtifactStore) =>
		vi.waitFor(
			async () => {
				await target.reclaimUnresolved();
				expect(target.unresolvedUploads).toBe(0);
			},
			{ timeout: 20_000, interval: 100 },
		);

	it.each([
		["新版本已经存下后断开", "commit-after", 7],
		["新版本没有存下就断开", "commit-before", 5],
	] as const)(
		"%s：产物是一份完整的版本，记录指向的文件读得出来；运行没有过期时，没有记录指向的文件被回收",
		async (_label, action, expectedSize) => {
			const { runId, taskId } = tasks[next++] ?? { runId: "", taskId: "" };
			const original = Buffer.alloc(5, 1);
			const replacement = Buffer.alloc(7, 2);
			expect((await store(database).save(taskId, "out.bin", bodyOf(original))).ok).toBe(true);

			const lossy = lossyDb();
			const lossyStore = store(lossy);
			proxy.arm(/^insert into "artifacts"/, action);
			try {
				const outcome = await lossyStore.save(taskId, "out.bin", bodyOf(replacement)).then(
					() => "ok",
					() => "failed",
				);
				expect(outcome).toBe("failed");
				expect(proxy.fired.map((f) => f.action)).toContain(action);

				// 结局不明：这时两份版本文件都还在，也都记着待核对（没有当场删）。
				expect(lossyStore.unresolvedUploads).toBe(1);
				expect(await versions(runId, taskId)).toHaveLength(2);

				// 运行没有过期；原连接的后端结束之后核对：有记录指向的留下，另一份回收。
				await settle(lossyStore);
			} finally {
				await lossy.close();
			}

			const kept = await store(database).get(taskId, "out.bin");
			if (kept === "expired" || kept === undefined) throw new Error("产物不见了");
			expect(kept.size).toBe(expectedSize);
			const expected = expectedSize === 7 ? replacement : original;
			expect(kept.sha256).toBe(sha(expected));
			expect(await readFile(kept.file)).toEqual(expected);
			expect(await versions(runId, taskId)).toEqual([kept.file.split("/").pop()]);
			// 没有残留的临时文件。
			const names = await readdir(join(cp.dataDir, "artifacts"), { recursive: true });
			expect(names.some((name) => name.split("/").pop()?.startsWith(".upload-"))).toBe(false);
		},
		60_000,
	);

	it("数据库明确拒绝了这次提交：当场删掉新版本文件，原来的产物原样可用，没有待核对的", async () => {
		const { runId, taskId } = tasks[next++] ?? { runId: "", taskId: "" };
		const original = Buffer.alloc(5, 1);
		const target = store(database);
		await expect(target.save(taskId, "reject-40001.bin", bodyOf(original))).rejects.toThrow();
		// 第一次上传提交就被拒绝（没有原来的产物）：文件也不留。
		expect(await versions(runId, taskId)).toEqual([]);
		expect(target.unresolvedUploads).toBe(0);
	}, 60_000);

	it("数据库回了完成情况不明的错误：不当作没有提交，文件留着，连接结束后按记录核对", async () => {
		const { runId, taskId } = tasks[next++] ?? { runId: "", taskId: "" };
		const lossy = lossyDb();
		const lossyStore = store(lossy);
		try {
			const outcome = await lossyStore
				.save(taskId, "reject-40003.bin", bodyOf(Buffer.alloc(5, 3)))
				.then(
					() => "ok",
					(error: unknown) => error,
				);
			expect(outcome).toBeInstanceOf(Error);
			expect(lossyStore.unresolvedUploads).toBe(1);
			expect(await versions(runId, taskId)).toHaveLength(1);
			// 连接还在（数据库那边的事务没有证明结束）：核对不动文件。
			expect(await lossyStore.reclaimUnresolved()).toBe(0);
			expect(await versions(runId, taskId)).toHaveLength(1);
			// 连接断开之后：没有记录指向它，回收。
			await proxy.outage();
			await proxy.recover();
			await settle(lossyStore);
		} finally {
			await lossy.close();
		}
		expect(await versions(runId, taskId)).toEqual([]);
	}, 60_000);
});
