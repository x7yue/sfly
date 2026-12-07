// 繁忙时的提示和任务结果处理：哪些数据库错误算「繁忙」，HTTP 怎么回，Agent 的结果怎么处理。
import { Writable } from "node:stream";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	BorrowTimeoutError,
	isBorrowTimeout,
	isBusy,
	isContention,
	isStatementTimeout,
	REQUEST_NOT_COMPLETED_MESSAGE,
} from "../src/db/engine-waits.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { holdRows, within } from "./support/row-hold.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 带数据库错误码的错误。 */
function dbError(code: string, cause?: unknown): Error {
	return Object.assign(new Error(`database error ${code}`), { code, ...(cause ? { cause } : {}) });
}

describe("繁忙时的提示和任务结果处理：错误分类", () => {
	it.each([
		["55P03", true, false],
		["40P01", true, false],
		["40001", true, false],
		["57014", false, true],
		["23505", false, false],
		["42P01", false, false],
		["08006", false, false],
	])("数据库错误的分类（第 %# 种）", (code, contention, statement) => {
		expect(isContention(dbError(code))).toBe(contention);
		expect(isStatementTimeout(dbError(code))).toBe(statement);
		expect(isBusy(dbError(code))).toBe(contention || statement);
	});

	it("包在 cause 里的错误码和拿不到连接也认", () => {
		expect(isBusy(new Error("wrapped", { cause: dbError("55P03") }))).toBe(true);
		expect(isBusy(new Error("wrapped", { cause: dbError("57014") }))).toBe(true);
		expect(isBusy(new Error("wrapped", { cause: new BorrowTimeoutError() }))).toBe(true);
		expect(isBorrowTimeout(new BorrowTimeoutError())).toBe(true);
	});

	it("其它错误、不是错误的值都不算繁忙", () => {
		expect(isBusy(new Error("boom"))).toBe(false);
		expect(isBusy("55P03")).toBe(false);
		expect(isBusy(undefined)).toBe(false);
		expect(isBusy(null)).toBe(false);
	});
});

/** 入口节点 + 一个 stub/echo 包节点。 */
function singleNode(retries = 0): Record<string, unknown> {
	return {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id: "a", kind: "package", package: "stub", node: "echo", retries },
		],
		edges: [{ from: "entry", to: "a", kind: "chain" }],
		packages: { stub: "1.0.0" },
	};
}

describe("繁忙时的提示和任务结果处理：整机", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	const extra: FakeAgent[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: 300, statementTimeoutMs: 1000, borrowTimeoutMs: 300 },
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	});
	afterEach(async () => {
		await Promise.all(extra.splice(0).map((a) => a.disconnect()));
		await agent.disconnect();
		await cp.close();
	});

	const sql = async (text: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return await client.query(text, params);
		} finally {
			await client.end();
		}
	};
	const body = async (res: Response) =>
		(await res.clone().json()) as { error: { code: string; message: string } };
	/** 响应里不带数据库的文字：语句、表名、列名。 */
	const expectNoDatabaseText = (text: string) => {
		for (const word of ["tasks", "runs", "orchestrations", "UPDATE", "INSERT", "FOR ", "SELECT"]) {
			expect(text).not.toContain(word);
		}
	};

	it("遇到争用：返回已有的那一句并带稍后重试的提示，响应里没有数据库的文字", async () => {
		const id = await api.orchestrationWith(singleNode());
		const held = await holdRows(
			cp.database.url,
			"select 1 from orchestrations where id = $1 for update",
			[id],
		);
		try {
			const res = await within(3000, api.trigger(id));
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).not.toBeNull();
			const { error } = await body(res);
			expect(error.code).toBe("server_busy");
			expectNoDatabaseText(error.message);
		} finally {
			await held.release();
		}
	});

	it("语句没有执行完：新的一句、不带稍后重试的提示，这一次没有生效", async () => {
		await sql(`
			create function slow_run() returns trigger language plpgsql as $$
			begin perform pg_sleep(3); return new; end $$;
			create trigger slow_run before insert on runs for each row execute function slow_run();
		`);
		const id = await api.orchestrationWith(singleNode());
		const res = await within(5000, api.trigger(id));
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBeNull();
		const { error } = await body(res);
		expect(error.code).toBe("server_busy");
		expect(error.message).toBe(REQUEST_NOT_COMPLETED_MESSAGE);
		expect(error.message).toBe("这一次请求没有在时限内完成，没有生效");
		expectNoDatabaseText(error.message);
		expect(Number((await sql("select count(*) as n from runs")).rows[0].n)).toBe(0);
	});

	it("拿不到数据库连接：同一句、不带稍后重试的提示，这一次没有生效", async () => {
		const lines: string[] = [];
		const stream = new Writable({
			write(chunk, _encoding, done) {
				lines.push(String(chunk));
				done();
			},
		});
		let armed = false;
		await cp.close();
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: 300, statementTimeoutMs: 1000, borrowTimeoutMs: 300 },
			scenarioSizeHooks: {
				afterClearance: () => {
					if (armed) throw new BorrowTimeoutError();
				},
			},
			logger: { stream },
		});
		api = new ApiClient(cp);
		const id = await api.orchestrationWith(singleNode());
		armed = true;

		const res = await within(
			5000,
			api.post(`/orchestrations/${id}/versions`, { base_version: 1, document: singleNode() }),
		);
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBeNull();
		const { error } = await body(res);
		expect(error.code).toBe("server_busy");
		expect(error.message).toBe("这一次请求没有在时限内完成，没有生效");
		expectNoDatabaseText(error.message);
		expect(lines.some((line) => line.includes("borrow timed out"))).toBe(true);
		expect(Number((await sql("select count(*) as n from orchestration_versions")).rows[0].n)).toBe(
			1,
		);
	});

	it("另一种繁忙情形：和语句没有执行完同一句，这一次没有生效", async () => {
		await sql(`
			create function deadlock_run() returns trigger language plpgsql as $$
			begin raise exception 'injected' using errcode = '40P01'; end $$;
			create trigger deadlock_run before insert on runs for each row execute function deadlock_run();
		`);
		const id = await api.orchestrationWith(singleNode());
		const res = await within(5000, api.trigger(id));
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBeNull();
		expect((await body(res)).error.message).toBe(REQUEST_NOT_COMPLETED_MESSAGE);
		expect(Number((await sql("select count(*) as n from runs")).rows[0].n)).toBe(0);
	});

	it.each([
		["情形一", "40P01"],
		["情形二", "40001"],
	])("结果被数据库回绝（%s）：流关闭、任务保持运行、不记节点错误、重发成功", async (_, code) => {
		const id = await api.orchestrationWith(singleNode(3));
		const runId = await api.triggerOk(id);
		const a = await agent.nextAssign();
		await sql(`
			create function reject_result() returns trigger language plpgsql as $$
			begin raise exception 'injected' using errcode = '${code}'; end $$;
			create trigger reject_result before update on tasks
				for each row when (new.status = 'success') execute function reject_result();
		`);
		const failure = await within(
			3000,
			agent.succeed(a).then(
				() => undefined,
				(error: unknown) => error,
			),
		);
		expect(failure).toBeDefined();
		await eventually(() => expect(agent.ended).toBe(true));
		const rows = (
			await sql(
				"select attempt, status, error_kind from tasks where run_id = $1 and node_id = 'a'",
				[runId],
			)
		).rows;
		expect(rows).toEqual([{ attempt: 1, status: "running", error_kind: null }]);

		await sql("drop trigger reject_result on tasks");
		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			slots: 4,
			runningTasks: [{ taskId: a.taskId, attempt: a.attempt, started: true }],
		});
		extra.push(again);
		const ack = await again.succeed(a);
		expect(ack.taskId).toBe(a.taskId);
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
	});
});
