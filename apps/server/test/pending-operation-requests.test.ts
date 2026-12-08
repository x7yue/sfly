// 待批准的操作：请求没有成功时，操作行、会话事件、归档文件和已经执行的结果各是什么样（#1185）。
// 真实控制面、真实 PostgreSQL。
import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PendingOperationAccepted } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bearer } from "./support/credentials.js";
import { nodePackageArchive, publishInit } from "./support/package-archive.js";
import { pendingOpsPlane, rmFile } from "./support/pending-ops-plane.js";

const BUSY_MS = 300;

describe("待批准的操作：请求没有成功时", () => {
	const plane = pendingOpsPlane({ sessionWriteLockTimeoutMs: BUSY_MS });
	const { decide, decided, head, json, operationRows, scenarioIn, send, sessionEvents } = plane;
	let locker: pg.Client;
	beforeEach(async () => {
		locker = new pg.Client({ connectionString: plane.cp.database.url });
		await locker.connect();
	});
	afterEach(async () => {
		await locker.query("rollback").catch(() => undefined);
		await locker.end();
		for (const name of await archiveFiles()) await rmFile(join(archivesDir(), name));
		await plane.db.query("drop trigger if exists sfly_test_fail_commit on pending_operations");
		await plane.db.query("drop trigger if exists sfly_test_fail_record on pending_operations");
	});

	const archivesDir = () => join(plane.cp.dataDir, "pending-operations");
	const archiveFiles = async () => {
		try {
			return (await readdir(archivesDir())).sort();
		} catch {
			return [];
		}
	};
	const upload = (credential: Record<string, string>, bytes: Uint8Array) =>
		plane.cp.fetch("/projects/default/packages", {
			...publishInit(bytes),
			headers: { "content-type": "application/octet-stream", ...credential },
		});
	const newArchive = () =>
		nodePackageArchive(`ops-pkg-${randomBytes(4).toString("hex")}`, "1.0.0", { echo: ["v"] });

	describe("提交带归档的发布", () => {
		it("别的写没有做完：503，没有操作、没有新的会话事件、归档目录里没有文件；放开后重试成功", async () => {
			const { sessionId, token } = await plane.sessionWithToken();
			const bytes = newArchive();
			const eventsBefore = (await sessionEvents(sessionId)).length;
			await locker.query("begin");
			await locker.query("select id from sessions where id = $1 for update", [sessionId]);

			const blocked = await upload(token, bytes);
			expect(blocked.status, await blocked.clone().text()).toBe(503);
			expect(await operationRows()).toEqual([]);
			expect((await sessionEvents(sessionId)).length).toBe(eventsBefore);
			expect(await archiveFiles()).toEqual([]);

			await locker.query("rollback");
			const retried = await json<PendingOperationAccepted>(await upload(token, bytes), 202);
			expect(await operationRows()).toEqual([{ status: "pending" }]);
			expect(await archiveFiles()).toEqual([`${retried.pending_operation.id}.sflypkg`]);
		});

		it("数据库没有接受这次提交：没有操作、没有新的会话事件、归档目录里没有文件；之后重试成功", async () => {
			const { sessionId, token } = await plane.sessionWithToken();
			const bytes = newArchive();
			const eventsBefore = (await sessionEvents(sessionId)).length;
			await plane.db.query(`
				create or replace function sfly_test_fail_commit() returns trigger language plpgsql as $$
				begin raise exception 'boom' using errcode = 'XX001'; end $$;
				create constraint trigger sfly_test_fail_commit after insert on pending_operations
					deferrable initially deferred for each row execute function sfly_test_fail_commit();`);

			const failed = await upload(token, bytes);
			expect(failed.status).toBeGreaterThanOrEqual(500);
			expect(await operationRows()).toEqual([]);
			expect((await sessionEvents(sessionId)).length).toBe(eventsBefore);
			expect(await archiveFiles()).toEqual([]);

			await plane.db.query("drop trigger sfly_test_fail_commit on pending_operations");
			const retried = await json<PendingOperationAccepted>(await upload(token, bytes), 202);
			expect(await archiveFiles()).toEqual([`${retried.pending_operation.id}.sflypkg`]);
		});
	});

	describe("批准的操作已经执行、结果暂时没记上", () => {
		it("批准的响应、查询和同一个批准人的重试都是已经执行的结果，原请求只执行一次，之后库里也记上了", async () => {
			const { sessionId, token } = await plane.sessionWithToken();
			const id = await scenarioIn();
			const operation = await plane.submitSave(token, id);
			expect(await head(id)).toBe(1);
			await plane.db.query(`
				create or replace function sfly_test_fail_record() returns trigger language plpgsql as $$
				begin
					if new.status = 'succeeded' then raise exception 'boom' using errcode = 'XX001'; end if;
					return new;
				end $$;
				create trigger sfly_test_fail_record before update on pending_operations
					for each row execute function sfly_test_fail_record();`);
			const approver = bearer(plane.approverToken);

			const first = await decided(await decide("approve", sessionId, operation.id, approver), 200);
			expect(first).toMatchObject({ status: "succeeded", result: { status: 201 } });
			expect(await head(id)).toBe(2);
			expect(await operationRows()).toEqual([{ status: "executing" }]);

			const queried = await json<{ status: string; result: { status: number } | null }>(
				await send("GET", `/sessions/${sessionId}/operations/${operation.id}`, approver),
				200,
			);
			expect(queried).toMatchObject({ status: "succeeded", result: { status: 201 } });

			await plane.db.query("drop trigger sfly_test_fail_record on pending_operations");
			const again = await decided(await decide("approve", sessionId, operation.id, approver), 200);
			expect(again).toMatchObject({ status: "succeeded", result: { status: 201 } });
			expect(await head(id)).toBe(2);
			expect(await operationRows()).toEqual([{ status: "succeeded" }]);
			expect(
				(await sessionEvents(sessionId))
					.filter((e) => e.type === "operation")
					.map((e) => e.payload.status),
			).toEqual(["pending", "executing", "succeeded"]);
		});
	});
});
