// 任务上报的准入（#455 第 2 项，`reports/report-admission.ts`）：每类上报进来时要回答的那组问题只在一处回答。这里每个判断一条用例，
// 最后用一类假想的上报演示：新增一类上报只声明规则，不再写一遍这组判断。各类上报接上之后的行为由原来的用例钉住
// （task-logs、task-metrics、action-details、action-summary、feishu-ctx-notify、runs、artifacts、released……）。
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConnectionClock } from "../src/agents/agent-clock.js";
import { type SecretSet, secretSetOf } from "../src/logs/secrets.js";
import type { ProjectId } from "../src/projects/project-id.js";
import {
	accepting,
	admitReport,
	CHECKED_BY_CREDENTIAL,
	REPORT_RULES,
	type ReportGate,
	type ReportRule,
	type ReportTask,
	rejectionOf,
} from "../src/reports/report-admission.js";
import { ManualClock } from "./support/manual-clock.js";

const T0 = Date.parse("2026-11-17T09:00:00.000Z");
const agentA = { project: "default" as ProjectId, name: "agent-a" };
const agentB = { project: "default" as ProjectId, name: "agent-b" };
const otherProject = { project: "beta" as ProjectId, name: "agent-a" };

/** 在控制面时间 T0、单调时钟读数 1000 时收到 Hello 的 agent-a 的连接。 */
const conn = (ref = agentA) => ({
	ref,
	clock: new ConnectionClock(
		new ManualClock(new Date(T0).toISOString()),
		{ agentTimeMs: T0, monotonicMs: 1000 },
		new Date(T0),
	),
});

const task = (overrides: Partial<ReportTask> = {}): ReportTask => ({
	runId: "run-1",
	attempt: 2,
	agent: agentA,
	status: "running",
	startedAt: new Date(T0),
	purged: false,
	...overrides,
});

/** 运行的闸门：`deleted` 时副本已经删除，丢弃、计数；否则给出 `secrets`。 */
function gate(secrets: SecretSet, deleted = false) {
	const dropped: string[] = [];
	const fn: ReportGate = async (runId, write) => {
		if (deleted) {
			dropped.push(runId);
			return undefined;
		}
		return write(secrets);
	};
	return { fn, dropped };
}

const NOT_ACCEPTING_STATUSES = [
	"queued",
	"success",
	"failed",
	"cancelled",
	"dispatched",
] as const;

describe("任务上报的准入：每个判断各一处", () => {
	it("任务存在：任务 ID 不是 UUID、任务不存在都丢弃，不读任务、不过闸门", async () => {
		const g = gate(secretSetOf([]));
		let reads = 0;
		const source = {
			get: async () => {
				reads++;
				return undefined;
			},
		};
		const write = async () => "written";
		const rule = REPORT_RULES.logs;
		expect(
			await admitReport(g.fn, conn(), rule, { taskId: "not-a-uuid" }, new Date(T0), source, write),
		).toBeUndefined();
		expect(reads).toBe(0);
		expect(
			await admitReport(g.fn, conn(), rule, { taskId: randomUUID() }, new Date(T0), source, write),
		).toBeUndefined();
		expect(reads).toBe(1);
		expect(rejectionOf(rule, undefined, agentA, {})).toBe("missing");
		expect(g.dropped).toEqual([]);
	});

	it("归属：只收派给发来的这台 Agent 的任务（项目 + 名字）；缓存的任务不是它的时重新读一次", async () => {
		const rule = REPORT_RULES.logs;
		expect(rejectionOf(rule, task(), agentA, {})).toBeUndefined();
		expect(rejectionOf(rule, task(), agentB, {})).toBe("not_mine");
		expect(rejectionOf(rule, task(), otherProject, {})).toBe("not_mine");
		expect(rejectionOf(rule, task({ agent: undefined }), agentA, {})).toBe("not_mine");
		// 产物：归属由凭据检查过。
		expect(
			rejectionOf(REPORT_RULES.artifact, task({ agent: agentB }), CHECKED_BY_CREDENTIAL, {}),
		).toBeUndefined();

		// 缓存的是派发之前读到的（还没有 Agent）：重新读一次，读到派给 agent-a 了就收。
		const g = gate(secretSetOf([]));
		let rereads = 0;
		const source = {
			get: async () => task({ agent: undefined }),
			reread: async () => {
				rereads++;
				return task();
			},
		};
		const admitted = await admitReport(
			g.fn,
			conn(),
			rule,
			{ taskId: randomUUID() },
			new Date(T0),
			source,
			async () => "written",
		);
		expect(admitted).toBe("written");
		expect(rereads).toBe(1);
		// 重新读到的还不是它的：丢弃。
		expect(
			await admitReport(
				g.fn,
				conn(agentB),
				rule,
				{ taskId: randomUUID() },
				new Date(T0),
				source,
				async () => "written",
			),
		).toBeUndefined();
	});

	it("尝试号：规则要求时，消息里的尝试号和任务的不一致就丢弃；不要求的不看", () => {
		expect(rejectionOf(REPORT_RULES.metrics, task(), agentA, { attempt: 2 })).toBeUndefined();
		expect(rejectionOf(REPORT_RULES.metrics, task(), agentA, { attempt: 1 })).toBe("attempt");
		expect(rejectionOf(REPORT_RULES.result, task(), agentA, { attempt: 3 })).toBe("attempt");
		expect(rejectionOf(REPORT_RULES.logs, task(), agentA, { attempt: 1 })).toBeUndefined();
	});

	it("状态：准入时看状态的（动作摘要）只在执行中收；在锁里看的准入时不看，写入的事务里再看", () => {
		const summary = REPORT_RULES.action_summary;
		expect(rejectionOf(summary, task(), agentA, {})).toBeUndefined();
		for (const status of NOT_ACCEPTING_STATUSES)
			expect(rejectionOf(summary, task({ status }), agentA, {}), status).toBe("not_accepting");
		// 动作明细：准入时不看状态（迟到的一批先过运行的闸门），写入的事务里锁住任务行再看。
		const batch = REPORT_RULES.action_batch;
		expect(rejectionOf(batch, task({ status: "success" }), agentA, {})).toBeUndefined();
		expect(accepting(batch, { status: "success" })).toBe(false);
		expect(accepting(batch, { status: "running" })).toBe(true);
		expect(accepting(batch, undefined)).toBe(false);
		// 结果：派发阶段、执行阶段收。
		expect(accepting(REPORT_RULES.result, { status: "dispatched" })).toBe(true);
		expect(accepting(REPORT_RULES.result, { status: "cancelled" })).toBe(false);
		// 产物：取消了的也收，只要取消前开始执行过。
		expect(accepting(REPORT_RULES.artifact, { status: "cancelled", startedAt: new Date(T0) })).toBe(
			true,
		);
		expect(accepting(REPORT_RULES.artifact, { status: "cancelled", startedAt: null })).toBe(false);
		// 没有状态要求的（日志）：任务结束之后迟到的也收（由运行的闸门兜住）。
		expect(
			rejectionOf(REPORT_RULES.logs, task({ status: "success" }), agentA, {}),
		).toBeUndefined();
		expect(accepting(REPORT_RULES.logs, { status: "success" })).toBe(true);
		// 准入时要看状态，读任务时却没带：是读任务的写法错了，直接报错，不当成「收」。
		expect(() => rejectionOf(summary, task({ status: undefined }), agentA, {})).toThrow(/status/);
	});

	it("保留期：按规则的那一列，过了就丢弃；规则不看保留期的不看", () => {
		expect(rejectionOf(REPORT_RULES.action_batch, task({ purged: true }), agentA, {})).toBe(
			"purged",
		);
		expect(rejectionOf(REPORT_RULES.metrics, task({ purged: true }), agentA, { attempt: 2 })).toBe(
			"purged",
		);
		expect(rejectionOf(REPORT_RULES.logs, task({ purged: true }), agentA, {})).toBeUndefined();
		expect(() =>
			rejectionOf(REPORT_RULES.artifact, task({ purged: undefined }), CHECKED_BY_CREDENTIAL, {}),
		).toThrow(/purged/);
	});

	it("时间：单调时钟读数按这次连接折算成控制面时间，没带读数的取收到的时刻；Agent 时间超出范围按边界值", async () => {
		const receivedAt = new Date(T0 + 30_000);
		const times = await admitReport(
			gate(secretSetOf([])).fn,
			conn(),
			REPORT_RULES.logs,
			{ taskId: randomUUID() },
			receivedAt,
			{ get: async () => task() },
			async ({ controlPlaneTime, agentTimeMs }) => ({
				read: controlPlaneTime(6000n).toISOString(),
				none: controlPlaneTime(0n).toISOString(),
				agent: agentTimeMs(Number.MAX_SAFE_INTEGER),
			}),
		);
		expect(times).toEqual({
			read: new Date(T0 + 5000).toISOString(),
			none: receivedAt.toISOString(),
			agent: 253_402_300_799_999,
		});
	});

	it("打码：写入拿到的是运行的闸门给的值集合；副本已经删除时不写、丢弃并计数", async () => {
		const open = gate(secretSetOf(["hunter2"]));
		const masked = await admitReport(
			open.fn,
			conn(),
			REPORT_RULES.progress,
			{ taskId: randomUUID() },
			new Date(T0),
			{ get: async () => task() },
			async ({ secrets }) => secrets.mask("密码是 hunter2"),
		);
		expect(masked).toBe("密码是 ******");

		const closed = gate(secretSetOf(["hunter2"]), true);
		let wrote = false;
		expect(
			await admitReport(
				closed.fn,
				conn(),
				REPORT_RULES.progress,
				{ taskId: randomUUID() },
				new Date(T0),
				{ get: async () => task() },
				async () => {
					wrote = true;
				},
			),
		).toBeUndefined();
		expect(wrote).toBe(false);
		expect(closed.dropped).toEqual(["run-1"]);
	});
});

describe("新增一类上报：只声明规则，这组判断不用再写", () => {
	// 假想的一类上报「任务里的心跳备注」：核对尝试号、只在执行中收、按运行的保留期。只写了这条规则和写入，存在、归属、尝试号、状态、
	// 保留期、时间、打码都由准入回答。
	const heartbeatNote: ReportRule = {
		attempt: true,
		status: { accepts: ({ status }) => status === "running", checked: "admission" },
		retention: "run",
	};
	const note = (t: ReportTask | undefined, from = agentA, attempt = 2) => {
		const written: string[] = [];
		return admitReport(
			gate(secretSetOf(["hunter2"])).fn,
			conn(from),
			heartbeatNote,
			{ taskId: randomUUID(), attempt },
			new Date(T0),
			{ get: async () => t },
			async ({ secrets, controlPlaneTime }) => {
				written.push(`${controlPlaneTime(2000n).toISOString()} ${secrets.mask("令牌 hunter2")}`);
				return written;
			},
		);
	};

	it("合格的备注写下来：时间折算、打码都有", async () => {
		expect(await note(task())).toEqual([`${new Date(T0 + 1000).toISOString()} 令牌 ******`]);
	});

	it("不合格的都丢弃：任务不存在、别的 Agent、旧的尝试、任务已结束、过了保留期", async () => {
		expect(await note(undefined)).toBeUndefined();
		expect(await note(task(), agentB)).toBeUndefined();
		expect(await note(task(), agentA, 1)).toBeUndefined();
		expect(await note(task({ status: "success" }))).toBeUndefined();
		expect(await note(task({ purged: true }))).toBeUndefined();
	});
});
