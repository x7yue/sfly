// 启动：库的结构要更新的那一步还没做完时，控制面不接受连接（HTTP、gRPC 都是）；做完以后才接受。
// 先用旧的结构起一个控制面，再用当前的结构重启：另一个连接占着 tasks 的锁，让更新停在要等这把锁的那一步，
// 在这一步等着的时候连两个端口都被拒绝；放开锁、更新做完之后两个端口都连得上。
// 「等着」靠数据库里的等待关系判断（谁被谁挡着），不靠时间。
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { backendPid, blockedBy } from "./support/lock-waits.js";
import { migrationsCopy } from "./support/migrations.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 这个端口此刻连得上吗：连上了返回 `connected`，否则返回错误码。 */
const attempt = (port: number): Promise<string> =>
	new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve("connected");
		});
		socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? String(error)));
	});

/** 当前最后一个更新之前的结构。 */
const LAST_BEFORE = 74;

const portOf = (url: string) => Number(new URL(url).port);

describe("启动时库的结构还在更新", () => {
	let cp: TestControlPlane;
	let oldDir: string;
	let holder: pg.Client;
	let observer: pg.Client;

	beforeEach(async () => {
		// 上一个编号之前的结构：当前的最后一个更新还没做。
		oldDir = await migrationsCopy({ upTo: LAST_BEFORE });
		cp = await startTestControlPlane({ migrationsDir: oldDir });
		holder = new pg.Client({ connectionString: cp.database.url });
		observer = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		await observer.connect();
	});
	afterEach(async () => {
		await holder.query("rollback").catch(() => undefined);
		await holder.end();
		await observer.end();
		await cp.close();
		await rm(oldDir, { recursive: true, force: true });
	});

	const indexes = async (): Promise<string[]> => {
		const { rows } = await observer.query<{ indexname: string }>(
			`select indexname from pg_indexes
			where tablename = 'tasks' and indexname in ('tasks_run', 'tasks_run_inputs') order by 1`,
		);
		return rows.map((r) => r.indexname);
	};

	it("更新停在等 tasks 的锁时，HTTP 和 gRPC 都不接受连接；更新做完以后都接受，两个索引都在", async () => {
		const http = portOf(cp.httpUrl);
		const grpc = portOf(cp.grpcUrl);
		expect(await indexes()).toEqual([]);
		expect(await attempt(http)).toBe("connected");

		await holder.query("begin");
		await holder.query("lock table tasks in row exclusive mode");
		const pid = await backendPid(holder);
		const restarting = cp.restart(undefined, { migrationsDir: undefined });
		// 重启失败时不让它成为没人接的拒绝（下面放开锁之后会 await）。
		restarting.catch(() => undefined);
		try {
			// 更新在等：有会话被持锁的连接挡着，而且它在做的就是建这两个索引。
			await eventually(async () => {
				expect(await blockedBy(observer, pid)).toBeGreaterThanOrEqual(1);
				const { rows } = await observer.query<{ query: string }>(
					"select query from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
					[pid],
				);
				expect(rows.some((r) => r.query.includes('"tasks_run_inputs"'))).toBe(true);
			}, 30_000);
			// 它在等的这一刻：两个端口都拒绝，库里还没有这两个索引。
			expect(await attempt(http)).toBe("ECONNREFUSED");
			expect(await attempt(grpc)).toBe("ECONNREFUSED");
			expect(await indexes()).toEqual([]);
		} finally {
			await holder.query("rollback");
		}
		await restarting;
		expect(await attempt(http)).toBe("connected");
		expect(await attempt(grpc)).toBe("connected");
		expect(await indexes()).toEqual(["tasks_run", "tasks_run_inputs"]);
		// 控制面照常服务。
		await new ApiClient(cp).createOrchestration("启动之后");
	}, 120_000);

	it("连库的默认设置没有等锁的时限和语句的时限（更新等锁不会因为时限而放弃）", async () => {
		const { rows } = await observer.query<{ lock_timeout: string; statement_timeout: string }>(
			"select current_setting('lock_timeout') as lock_timeout, current_setting('statement_timeout') as statement_timeout",
		);
		expect(rows[0]).toEqual({ lock_timeout: "0", statement_timeout: "0" });
	});
});
