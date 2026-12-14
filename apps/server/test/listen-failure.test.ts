// 监听失败时把已经打开的资源关掉（#1236）：测试夹具换一组端口重试时，失败的那次不留下连接池。
// 夹具的重试认的是错误的 `code`（EADDRINUSE），所以这个测试也钉住它。
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "../src/control-plane.js";
import { makeTempDir } from "./support/temp-dir.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

describe("控制面监听失败", () => {
	let database: TestDatabase;
	beforeAll(async () => {
		database = await createTestDatabase();
	});
	afterAll(async () => {
		await database.drop();
	});

	it("HTTP 端口被占着时抛 EADDRINUSE，并把库连接关掉", async () => {
		const occupied = createServer().listen(0, "127.0.0.1");
		await once(occupied, "listening");
		const port = (occupied.address() as { port: number }).port;
		const dataDir = await makeTempDir("sfly-listen-failure-");
		try {
			const error: unknown = await startControlPlane({
				databaseUrl: database.url,
				dataDir,
				http: { host: "127.0.0.1", port },
			}).catch((e: unknown) => e);
			expect(error).toMatchObject({ name: "ListenError", code: "EADDRINUSE" });

			// 没有挂着的连接池：这个库上只有观察者自己这一条连接。
			const observer = new pg.Client({ connectionString: database.url });
			await observer.connect();
			try {
				const { rows } = await observer.query<{ n: number }>(
					"select count(*)::int as n from pg_stat_activity where datname = current_database()",
				);
				expect(rows[0]?.n).toBe(1);
			} finally {
				await observer.end();
			}
		} finally {
			await new Promise<void>((resolve) => occupied.close(() => resolve()));
			await rm(dataDir, { recursive: true, force: true });
		}
	});
});
