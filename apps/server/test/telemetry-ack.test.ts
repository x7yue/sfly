// 遥测的累计确认（#1166 A1）：控制面在哪里回 TelemetryAck、水位只升不降、同一窗口里合并，以及没声明能力的 Agent
// 一个 ack 都不收。假 Agent 经 gRPC 发日志、指标、动作，用 Hello 的 telemetry_acks 声明认识 ack；
// 控制面用手动时钟（虚拟定时器），推进时钟让合并窗口到期。

import { LogLevel, LogSource, type ServerMessage } from "@sfly/proto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	TelemetryAcks,
	type TelemetryStream,
	type TelemetryTarget,
} from "../src/agents/telemetry-ack.js";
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
			work: {
				outputs: [],
				metrics: [
					{ name: "tps", unit: "req/s", kind: "gauge" },
					{ name: "latency", unit: "ms", kind: "gauge" },
				],
			},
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

	/** 一批指标点：每个名字一组秒数，点都在给定的那一秒。 */
	const sendMetricBatch = (
		agent: FakeAgent,
		task: AssignedTask,
		seq: number,
		series: Array<{ name: string; seconds: number[] }>,
	) =>
		agent.send({
			case: "metrics",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				seq: BigInt(seq),
				points: series.flatMap(({ name, seconds }) =>
					seconds.map((s) => ({
						name,
						timeUnixS: BigInt(at(s)),
						// 单调时钟读数对齐控制面时间：点的控制面时间就是给定的那一秒。
						monotonicMs: agent.monotonicAt(at(s) * 1000),
						value: 1,
						min: 1,
						max: 1,
					})),
				),
			},
		});

	const sendMetrics = (agent: FakeAgent, task: AssignedTask, seq: number, seconds: number[]) =>
		sendMetricBatch(agent, task, seq, [{ name: "tps", seconds }]);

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

	it("一批里只有一个序列攒满整段：这次写不推进水位；扫描写完全部未写的序列之后才推进", async () => {
		const agent = await connect();
		const task = await start(agent);
		// 同一批：tps 攒满一整段（120 个），latency 只有 3 个。收到时立刻写库的只有 tps，latency 还在内存里。
		sendMetricBatch(agent, task, 4, [
			{ name: "tps", seconds: sequence(1) },
			{ name: "latency", seconds: [1, 2, 3] },
		]);
		await agent.sync();
		// 只写下去了一部分：库里没有水位，也不回 ack。
		expect(await watermarkInDb(task)).toBeNull();
		expect(await seriesRows(task)).toBe(1);
		expect(watermarks(agent, task)).toHaveLength(0);
		// 扫描一次：把这个任务还没写的序列一起写下去，水位和 ack 在同一轮里到。
		await clock().advance(20);
		await clock().advance(200);
		await agent.sync();
		expect(await seriesRows(task)).toBe(2);
		expect(await watermarkInDb(task)).toBe("4");
		expect(watermarks(agent, task).at(-1)?.metrics).toBe(4n);
	});

	it("安静的任务：不足一整段也推进水位、回 ack，点的个数不多不少", async () => {
		const agent = await connect();
		const task = await start(agent);
		sendMetrics(agent, task, 2, [1]);
		await agent.sync();
		// 不满一整段：收到时不写库，先留在内存里。
		expect(await seriesRows(task)).toBe(0);
		await clock().advance(20);
		await clock().advance(200);
		await agent.sync();
		const rows = await seriesPoints(task);
		expect(rows).toHaveLength(1);
		expect(Number(rows[0]?.points)).toBe(1);
		expect(await watermarkInDb(task)).toBe("2");
		expect(watermarks(agent, task).at(-1)?.metrics).toBe(2n);
	});

	it("断线重连重放已经落库的批次：不重复计入，但要回一次 ack，水位不倒退", async () => {
		const first = await connect();
		const task = await start(first);
		sendMetrics(first, task, 5, sequence(1));
		await window(first);
		expect(await watermarkInDb(task)).toBe("5");
		expect(watermarks(first, task).at(-1)?.metrics).toBe(5n);
		await first.disconnect();
		// 新连接的水位从 0 开始：Agent 把没收到 ack 的那一批重放一次。
		const second = await connect({
			telemetryAcks: true,
			runningTasks: [{ taskId: task.taskId, attempt: task.attempt }],
		});
		sendMetrics(second, task, 5, sequence(1));
		await window(second);
		const rows = await seriesPoints(task);
		expect(rows).toHaveLength(1);
		expect(Number(rows[0]?.points)).toBe(120);
		expect(watermarks(second, task).at(-1)?.metrics).toBe(5n);
		expect(await watermarkInDb(task)).toBe("5");
	});

	it("任务结束：结果之前的最后一批点写下去，水位推进、ack 跟着到", async () => {
		const agent = await connect();
		const task = await start(agent);
		sendMetrics(agent, task, 3, [1, 2, 3, 4, 5]);
		await agent.sync();
		await agent.succeed(task);
		await window(agent);
		const rows = await seriesPoints(task);
		expect(rows).toHaveLength(1);
		expect(Number(rows[0]?.points)).toBe(5);
		expect(await watermarkInDb(task)).toBe("3");
		expect(watermarks(agent, task).at(-1)?.metrics).toBe(3n);
	});
});

/** 连接状态本身的单测：直接驱动 TelemetryAcks，不经 gRPC。 */
describe("遥测累计确认的连接状态（#1166）", () => {
	const fake = (
		clock: ManualClock,
		options: {
			sendResult?: unknown;
			onAckTooLarge?: (tasks: number) => void;
			/** 已结束任务水位表的条数上限（容量回收那条路要用小一点的上限）。 */
			recentFinishedLimit?: number;
		} = {},
	) => {
		const sent: ServerMessage[] = [];
		const target: { telemetryAcks: boolean; closed: boolean; send(m: ServerMessage): unknown } = {
			telemetryAcks: true,
			closed: false,
			send(message) {
				sent.push(message);
				return options.sendResult ?? "sent";
			},
		};
		const acks = new TelemetryAcks({
			clock,
			...(options.onAckTooLarge === undefined ? {} : { onAckTooLarge: options.onAckTooLarge }),
			...(options.recentFinishedLimit === undefined
				? {}
				: { recentFinishedLimit: options.recentFinishedLimit }),
		});
		const streams = () =>
			sent.flatMap((m) => (m.body.case === "telemetryAck" ? m.body.value.streams : []));
		return { target, sent, acks, streams };
	};

	const advanceOf = (
		acks: TelemetryAcks,
		target: TelemetryTarget,
		taskId: string,
		attempt: number,
		stream: TelemetryStream,
		seq: number,
	) => acks.advance(target, taskId, attempt, stream, BigInt(seq));

	const advance = (
		acks: TelemetryAcks,
		target: TelemetryTarget,
		attempt: number,
		stream: TelemetryStream,
		seq: number,
	) => advanceOf(acks, target, "task-1", attempt, stream, seq);

	it("没认过的旧尝试也回 ack：只推它自己的水位，不动当前尝试", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		advance(acks, target, 2, "logs", 5);
		await clock.advance(200);
		expect(streams()).toHaveLength(1);
		expect(streams()[0]?.attempt).toBe(2);
		expect(streams()[0]?.logs).toBe(5n);
		// 迟到的 attempt=1 序号 3：它的水位从没在这里记过（没退役进 finished），也要回一条它自己的 ack，
		// 否则 Agent 队头那条 attempt=1 的条目永远等不到确认。当前 attempt=2 / logs=5 原样留着。
		advance(acks, target, 1, "logs", 3);
		await clock.advance(200);
		expect(streams()).toHaveLength(2);
		expect(streams()[1]?.attempt).toBe(1);
		expect(streams()[1]?.logs).toBe(3n);
		expect(streams()[1]?.metrics).toBe(0n);
		expect(streams()[1]?.actions).toBe(0n);
		expect(streams()[1]?.summary).toBe(0n);
		expect(streams().filter((s) => s.attempt === 2)).toHaveLength(1);
		expect(
			streams()
				.filter((s) => s.attempt === 2)
				.at(-1)?.logs,
		).toBe(5n);
		// 再来一条更小的序号：水位只升不降，不再发 ack。
		advance(acks, target, 1, "logs", 2);
		await clock.advance(200);
		expect(streams()).toHaveLength(2);
	});

	it("换代时旧尝试还没发出去的水位先发出去：退役不能把它丢掉", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		advance(acks, target, 1, "logs", 3);
		// 窗口还没到，这笔水位还在等。
		expect(streams()).toHaveLength(0);
		advance(acks, target, 2, "logs", 1);
		// 换代这一刻就把 attempt 1 的 3 发出去，而不是等窗口、更不能随退役丢掉。
		expect(streams()).toHaveLength(1);
		expect(streams()[0]?.attempt).toBe(1);
		expect(streams()[0]?.logs).toBe(3n);
		await clock.advance(200);
		expect(streams()).toHaveLength(2);
		expect(streams().at(-1)?.attempt).toBe(2);
		expect(streams().at(-1)?.logs).toBe(1n);
	});

	it("结果之后、下一次窗口之前来了新尝试：结果前那笔水位也不丢", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		advance(acks, target, 1, "logs", 2);
		// 结果先到：水位还 dirty，留着等窗口再收起来。
		acks.finish(target, "task-1", 1);
		expect(streams()).toHaveLength(0);
		advance(acks, target, 2, "logs", 1);
		expect(streams()).toHaveLength(1);
		expect(streams()[0]?.attempt).toBe(1);
		expect(streams()[0]?.logs).toBe(2n);
		await clock.advance(200);
		expect(streams().at(-1)?.attempt).toBe(2);
		expect(streams().at(-1)?.logs).toBe(1n);
	});

	it("旧尝试退役之后迟到的批次仍然回 ack：只推它自己的水位，不动当前尝试", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		advance(acks, target, 1, "logs", 2);
		advance(acks, target, 2, "logs", 5);
		await clock.advance(200);
		expect(streams().at(-1)?.attempt).toBe(2);
		expect(streams().at(-1)?.logs).toBe(5n);
		const sentBefore = streams().length;
		// attempt 1 的迟到批次：回一条 attempt=1 的 ack，序号在它自己的水位上续。
		advance(acks, target, 1, "logs", 4);
		await clock.advance(200);
		expect(streams()).toHaveLength(sentBefore + 1);
		expect(streams().at(-1)?.attempt).toBe(1);
		expect(streams().at(-1)?.logs).toBe(4n);
		// attempt 2 接着正常前进：从 5 到 6，没被那条迟到的批次重置。
		advance(acks, target, 2, "logs", 6);
		await clock.advance(200);
		expect(streams().at(-1)?.attempt).toBe(2);
		expect(streams().at(-1)?.logs).toBe(6n);
	});

	it("当前尝试还没发出去的水位不会被旧尝试的迟到批次盖掉：两条水位同一窗口发出", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, sent, acks, streams } = fake(clock);
		advance(acks, target, 1, "logs", 1);
		// attempt 2 刚推进到 5，窗口还没到；它才是这个任务当前的水位。
		advance(acks, target, 2, "logs", 5);
		// 同一条连接上 attempt 1 又来一批：只推它自己那条，tasks 里的 attempt 2 不动。
		advance(acks, target, 1, "logs", 2);
		await clock.advance(200);
		expect(
			streams()
				.filter((s) => s.attempt === 2)
				.at(-1)?.logs,
		).toBe(5n);
		expect(
			streams()
				.filter((s) => s.attempt === 1)
				.at(-1)?.logs,
		).toBe(2n);
		// 同一窗口里的两笔合在一条 ack 里，不重复发。
		const last = sent.at(-1);
		expect(last?.body.case).toBe("telemetryAck");
		if (last?.body.case === "telemetryAck") expect(last.body.value.streams).toHaveLength(2);
	});

	it("退役顶掉同任务的上一条时先把它的水位发出去", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		advance(acks, target, 1, "logs", 1);
		advance(acks, target, 2, "logs", 1);
		await clock.advance(200);
		expect(streams()).toHaveLength(2);
		// attempt 1 的迟到批次：退役表里那条变 dirty，还没到窗口。
		advance(acks, target, 1, "logs", 2);
		expect(streams()).toHaveLength(2);
		// attempt 2 结束（它没在等发）：退役时不能把 attempt 1 那笔还没发出去的水位顶掉。
		acks.finish(target, "task-1", 2);
		expect(streams()).toHaveLength(3);
		expect(streams().at(-1)?.attempt).toBe(1);
		expect(streams().at(-1)?.logs).toBe(2n);
		// 退役表里现在是 attempt 2：再迟到的 attempt 1 不再认。
		advance(acks, target, 1, "logs", 3);
		await clock.advance(200);
		expect(streams()).toHaveLength(3);
	});

	it("容量回收跳过着还在等确认的条目：宁可先丢掉刚退役的那条", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock, { recentFinishedLimit: 1 });
		advanceOf(acks, target, "task-a", 1, "logs", 1);
		advanceOf(acks, target, "task-a", 2, "logs", 1);
		advanceOf(acks, target, "task-b", 1, "logs", 1);
		await clock.advance(200);
		// task-a 的 attempt 1 迟到：退役表里那条被推进、等着发。
		advanceOf(acks, target, "task-a", 1, "logs", 2);
		// task-b 结果先到（它没在等发）：退役时表里已经满了，回收不能把 task-a 还在等确认的那条逐掉。
		acks.finish(target, "task-b", 1);
		await clock.advance(200);
		// task-a 的旧尝试还能续上：再迟到一批仍然回 ack。
		advanceOf(acks, target, "task-a", 1, "logs", 3);
		await clock.advance(200);
		expect(streams().at(-1)?.taskId).toBe("task-a");
		expect(streams().at(-1)?.attempt).toBe(1);
		expect(streams().at(-1)?.logs).toBe(3n);
	});

	it("窗口到期前连接关闭：#flush 的 closed 分支不发 ack", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, sent, acks } = fake(clock);
		advance(acks, target, 2, "logs", 5);
		target.closed = true;
		await clock.advance(200);
		expect(sent).toHaveLength(0);
	});

	it("结果后收起活动条目：未发的最后水位照发；迟到遥测续上旧水位、不倒退", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const { target, acks, streams } = fake(clock);
		// 结果之前前进过、还在窗口里（dirty），result 的 Ack 先到：finish 要等 flush 把它带走再收起。
		advance(acks, target, 2, "logs", 5);
		acks.finish(target, "task-1", 2);
		await clock.advance(200);
		expect(streams()).toHaveLength(1);
		expect(streams()[0]?.logs).toBe(5n);
		// 任务结束后迟到的动作明细（会被拒收，但同样要回 ack）：旧的 logs=5 带着，不退回 0。
		advance(acks, target, 2, "actions", 3);
		await clock.advance(200);
		const last = streams().at(-1);
		expect(last?.attempt).toBe(2);
		expect(last?.logs).toBe(5n);
		expect(last?.actions).toBe(3n);
		// 更早 attempt 的迟到批次继续丢弃。
		advance(acks, target, 1, "logs", 9);
		await clock.advance(200);
		expect(streams()).toHaveLength(2);
	});

	it("ack 超过出站上限（too_large）时回调报告", async () => {
		const clock = new ManualClock(T0, { timers: "virtual" });
		const reported: number[] = [];
		const { target, acks } = fake(clock, {
			sendResult: "too_large",
			onAckTooLarge: (tasks) => reported.push(tasks),
		});
		advance(acks, target, 2, "logs", 5);
		await clock.advance(200);
		expect(reported).toEqual([1]);
	});
});
