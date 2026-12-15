// 遥测的累计确认（#1166 A1）：控制面在哪里回 TelemetryAck、水位只升不降、同一窗口里合并，以及没声明能力的 Agent
// 一个 ack 都不收。假 Agent 经 gRPC 发日志、指标、动作，用 Hello 的 telemetry_acks 声明认识 ack；
// 控制面用手动时钟（虚拟定时器），推进时钟让合并窗口到期。

import { LogLevel, LogSource } from "@sfly/proto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent, type HelloInit } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 手动时钟的起点（2026-01-01T00:00:00Z）。 */
const T0 = "2026-01-01T00:00:00.000Z";
/** T0 之后第 s 秒（Unix 秒）。 */
const at = (s: number) => Date.parse(T0) / 1000 + s;

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "work", kind: "package", package: "stub", node: "work" },
	],
	edges: [{ from: "entry", to: "work", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("遥测的累计确认（#1166）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		// 虚拟定时器：ack 的合并窗口只在 advance 时到期，什么时候发是确定的。
		cp = await startTestControlPlane({ clock: new ManualClock(T0, { timers: "virtual" }) });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", {
			work: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	/** 手动时钟：推进时钟让 ack 的合并窗口到期。 */
	const clock = () => cp.clock as ManualClock;
	const connect = async (hello: Partial<HelloInit> = { telemetryAcks: true }) => {
		const agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", ...hello },
			{ clock: clock() },
		);
		agents.push(agent);
		return agent;
	};
	const start = async (agent: FakeAgent): Promise<AssignedTask> => {
		await api.triggerOk(await api.orchestrationWith(DOC));
		return agent.nextAssign();
	};
	/** 控制面推来的全部 TelemetryAck。 */
	const acks = (agent: FakeAgent) =>
		agent.received.flatMap((m) => (m.body.case === "telemetryAck" ? [m.body.value] : []));
	/** 某个任务的水位（按到达顺序；同一条 ack 里同一任务只有一项）。 */
	const watermarks = (agent: FakeAgent, task: AssignedTask) =>
		acks(agent).flatMap((ack) => ack.streams.filter((s) => s.taskId === task.taskId));
	/**
	 * 推进一个合并窗口并等它落地：先让控制面把已发的遥测处理完（sync 的 Ack 在同一流的后面），
	 * 再推进 200 毫秒让窗口到期；到期之后发的 ack 排在 sync 的 Ack 之后到达，再 sync 一次等它到齐。
	 */
	const window = async (agent: FakeAgent) => {
		await agent.sync();
		await clock().advance(200);
		await agent.sync();
	};

	const sendLogs = (agent: FakeAgent, task: AssignedTask, seqs: number[]) =>
		agent.send({
			case: "logs",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				lines: seqs.map((seq) => ({
					seq: BigInt(seq),
					timeUnixMs: BigInt(Date.parse(T0)),
					source: LogSource.STDOUT,
					level: LogLevel.INFO,
					text: `第 ${seq} 行`,
				})),
			},
		});

	const sendMetrics = (agent: FakeAgent, task: AssignedTask, seq: number, seconds: number[]) =>
		agent.send({
			case: "metrics",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				seq: BigInt(seq),
				points: seconds.map((s) => ({
					name: "tps",
					timeUnixS: BigInt(at(s)),
					// 单调时钟读数对齐控制面时间：点的控制面时间就是给定的那一秒。
					monotonicMs: agent.monotonicAt(at(s) * 1000),
					value: 1,
					min: 1,
					max: 1,
				})),
			},
		});

	const sendActions = (agent: FakeAgent, task: AssignedTask, seq: number) =>
		agent.send({
			case: "actions",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				seq: BigInt(seq),
				events: [agent.actionStart(seq, `第 ${seq} 个动作`, agent.stamp(Date.parse(T0)))],
			},
		});

	const sendSummary = (agent: FakeAgent, task: AssignedTask, seq: number) =>
		agent.send({
			case: "actionSummary",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				seq: BigInt(seq),
				eventJson: JSON.stringify({
					type: "action_summary",
					total: 0,
					marks: 0,
					reported: 0,
					capped_ts: null,
					capped_mono: null,
					names: [],
					running: [],
					recent: [],
					recent_failed: [],
				}),
			},
		});

	/** 一个整段的指标点：从第 from 秒起连续 120 个。 */
	const sequence = (from: number) => Array.from({ length: 120 }, (_, i) => from + i);

	/** 直接对测试库执行一条语句（断言库里的水位、改旧行）。 */
	const runSql = async (query: Parameters<Db["execute"]>[0]) => {
		const db = openDatabase(cp.database.url, () => {});
		try {
			return await db.db.execute(query);
		} finally {
			await db.close();
		}
	};

	/** 这个任务在 metric_series 里的行（一个指标一行），带点数与和。 */
	const seriesPoints = async (task: AssignedTask) => {
		const rows = await runSql(
			sql`select points::text as points, sum::text as sum from metric_series where task_id = ${task.taskId}`,
		);
		return rows.rows as Array<{ points: string; sum: string }>;
	};

	/** 这个任务在 metric_series 里有几行。 */
	const seriesRows = async (task: AssignedTask) => (await seriesPoints(task)).length;

	const watermarkInDb = async (task: AssignedTask) => {
		const rows = await runSql(
			sql`select metric_agent_seq::text as seq from tasks where id = ${task.taskId}`,
		);
		return (rows.rows[0] as { seq: string | null } | undefined)?.seq ?? null;
	};

	it("Hello 没声明 telemetry_acks：整条会话一个 ack 都不发", async () => {
		const agent = await connect({});
		expect(agent.welcome.telemetryAcks).toBe(false);
		const task = await start(agent);
		sendLogs(agent, task, [1, 2]);
		sendMetrics(agent, task, 1, [1]);
		sendActions(agent, task, 1);
		sendSummary(agent, task, 1);
		await window(agent);
		await clock().advance(5_000);
		await agent.sync();
		expect(acks(agent)).toHaveLength(0);
	});

	it("声明了才发：写进去之后、窗口到期才发，水位是这一批的序号", async () => {
		const agent = await connect();
		expect(agent.welcome.telemetryAcks).toBe(true);
		const task = await start(agent);
		sendLogs(agent, task, [7]);
		// 只是收到、还没到窗口也不写：这一刻不应该有 ack。
		await agent.sync();
		expect(acks(agent)).toHaveLength(0);
		await clock().advance(200);
		await agent.sync();
		expect(watermarks(agent, task)[0]?.logs).toBe(7n);
	});

	it("窗口内多次前进合并成一条，带最大的水位；没有前进就不发", async () => {
		const agent = await connect();
		const task = await start(agent);
		sendLogs(agent, task, [3]);
		sendLogs(agent, task, [9]);
		await window(agent);
		expect(watermarks(agent, task)).toHaveLength(1);
		expect(watermarks(agent, task)[0]?.logs).toBe(9n);
		// 再过一个窗口、什么也没前进：不发第二条。
		await clock().advance(200);
		await agent.sync();
		expect(watermarks(agent, task)).toHaveLength(1);
	});

	it("水位只升不降：重发更小的序号不倒退，也不再发 ack", async () => {
		const agent = await connect();
		const task = await start(agent);
		sendLogs(agent, task, [9]);
		await window(agent);
		expect(watermarks(agent, task)[0]?.logs).toBe(9n);
		sendLogs(agent, task, [5]);
		await window(agent);
		expect(watermarks(agent, task)).toHaveLength(1);
		sendLogs(agent, task, [12]);
		await window(agent);
		const last = watermarks(agent, task).at(-1);
		expect(last?.logs).toBe(12n);
	});

	it("序号是 0 的批次（A1 期间的 Agent）不推进水位，也不发 ack", async () => {
		const agent = await connect();
		const task = await start(agent);
		sendMetrics(agent, task, 0, [1]);
		sendActions(agent, task, 0);
		sendSummary(agent, task, 0);
		await window(agent);
		expect(acks(agent)).toHaveLength(0);
	});

	it("指标重发：同一序号第二次不重复计入，水位停在 5；旧行（没有水位）照常收下", async () => {
		const agent = await connect();
		const task = await start(agent);
		// 一整段点（120 个）才会立刻写库、推进水位。
		sendMetrics(agent, task, 5, sequence(1));
		await window(agent);
		const first = await seriesPoints(task);
		expect(first).toHaveLength(1);
		expect(Number(first[0]?.points)).toBe(120);
		expect(Number(first[0]?.sum)).toBe(120);
		expect(await watermarkInDb(task)).toBe("5");
		// 重连之后少的批次重新成形：同一序号再发一次，点不重复、水位不动。
		sendMetrics(agent, task, 5, sequence(1));
		await window(agent);
		const second = await seriesPoints(task);
		expect(await seriesRows(task)).toBe(1);
		expect(Number(second[0]?.points)).toBe(120);
		expect(Number(second[0]?.sum)).toBe(120);
		expect(await watermarkInDb(task)).toBe("5");
		// 升级之前的行没有水位（null）：按 0 算。等内存里的任务状态闲置后丢掉，下一批从库里重新读。
		await runSql(sql`update tasks set metric_agent_seq = null where id = ${task.taskId}`);
		await clock().advance(5 * 60_000 + 10_000);
		await agent.sync();
		sendMetrics(agent, task, 1, sequence(200));
		await window(agent);
		const third = await seriesPoints(task);
		expect(Number(third[0]?.points)).toBe(240);
		expect(await watermarkInDb(task)).toBe("1");
	});

	it("被拒绝的遥测也回 ack：任务已经结束，动作明细照样推进水位", async () => {
		const agent = await connect();
		const task = await start(agent);
		await agent.succeed(task);
		sendActions(agent, task, 3);
		await window(agent);
		expect(watermarks(agent, task).at(-1)?.actions).toBe(3n);
	});
});
