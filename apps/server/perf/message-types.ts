// 按消息类型分测控制面处理 Agent 消息的耗时（#1222）：先量出哪一类消息在控制面里花的时间多，再决定修哪一段。
//
// 每种类型：一个假 Agent 连着控制面，手上有一批执行中的任务；连续发 BURST 条同一类型的消息，随后发一条同步探测
// （不存在任务的结果，控制面按顺序处理同一连接上的消息，它的 Ack 返回时前面的消息都已处理完）。往返时间减去
// 单独测得的探测本身的中位数，再除以条数，就是这一条消息占用控制面的时间。任务结果有 Ack，逐个计时即可。
//
// 另外测以旧方式连接（Hello 不带凭据，只限默认项目里已登记的名字，#848 的过渡期）：连上、断开、再连，
// 覆盖 Hello 与重连这条路。这一项只记录数值；硬性断言只看有没有哪一类消息把控制面压到每条约定的上限以上。
import { type AssignedTask, FakeAgent, TaskStatus } from "../test/support/fake-agent.js";
import { publishPackage } from "../test/support/package-archive.js";
import type { ControlPlaneUnderTest } from "./control-plane-load.js";
import { hard, type ItemRun, type PerfContext } from "./item.js";
import { type Distribution, distribution } from "./latency.js";
import type { Measurement } from "./report.js";
import { sleep } from "./stack.js";

const PACKAGE = "perf-messages";
const PACKAGE_VERSION = "1.0.0";
const NODE = "handle";
/** 节点声明的指标数：一条指标批放满 10 个点。 */
const METRICS = 10;
/** 每种类型测几轮、每轮发几条。 */
const ROUNDS = 5;
const BURST = 100;
/** 一条日志批的行数与每行的长度（字节）：接近 Agent 实际一次的批量。 */
const LOG_LINES = 100;
const LOG_LINE_CHARS = 120;
/** 一条动作明细的事件数。 */
const ACTION_EVENTS = 20;
/** 任务结果用多少个新任务逐个量（每个任务只报一次结果）。 */
const RESULT_TASKS = 50;
/** 以旧方式连接与重连的次数。 */
const LEGACY_ROUNDS = 20;
/** 每一条消息占用控制面的上限（毫秒，硬性断言）。本机实测在个位数，留出一个数量级的余量。 */
const PER_MESSAGE_LIMIT_MS = 50;
/** 以旧方式连接（Hello + Welcome）的上限（毫秒，硬性断言）。 */
const LEGACY_HELLO_LIMIT_MS = 2_000;
/** 同步探测本身的中位数样本数。 */
const PROBE_SAMPLES = 20;

/** 一种可以批量发的消息类型：造出 count 条消息，发到手上的任务上。 */
interface MessageType {
	/** 报告里的名字。 */
	label: string;
	/** 一条消息的大致内容，写进报告。 */
	size: string;
	send(agent: FakeAgent, tasks: readonly AssignedTask[], count: number, seq: number): void;
}

/** 按顺序把消息分给几个任务，每个任务的动作与日志序号不同。 */
function spread(tasks: readonly AssignedTask[], count: number) {
	return Array.from({ length: count }, (_, i) => tasks[i % tasks.length] as AssignedTask);
}

const TYPES: MessageType[] = [
	{
		label: "日志批",
		size: `每批 ${LOG_LINES} 行，每行 ${LOG_LINE_CHARS} 字符`,
		send(agent, tasks, count, seq) {
			for (const [i, task] of spread(tasks, count).entries()) {
				agent.logs(
					task,
					Array.from({ length: LOG_LINES }, (_, line): [number, string] => [
						seq + i * LOG_LINES + line + 1,
						`${"x".repeat(LOG_LINE_CHARS - 12)} ${i}:${line}`,
					]),
				);
			}
		},
	},
	{
		label: "指标批",
		size: `每批 ${METRICS} 个点`,
		send(agent, tasks, count, seq) {
			const second = Math.floor(Date.now() / 1000);
			for (const [i, task] of spread(tasks, count).entries()) {
				agent.metrics(
					task,
					Array.from({ length: METRICS }, (_, m): [string, number, number] => [
						`m${String(m).padStart(2, "0")}`,
						// 每次换一秒，避免同一点被后面的覆盖。
						second + Math.floor((seq + i) / 1000) * 1000,
						(i + m) % 100,
					]),
				);
			}
		},
	},
	{
		label: "动作明细",
		size: `每批 ${ACTION_EVENTS} 个事件`,
		send(agent, tasks, count, seq) {
			for (const [i, task] of spread(tasks, count).entries()) {
				const at = agent.stamp(Date.now());
				agent.actions(
					task,
					Array.from({ length: ACTION_EVENTS }, (_, e) =>
						agent.actionStart(seq * 10_000 + i * ACTION_EVENTS + e + 1, "read", at),
					),
				);
			}
		},
	},
	{
		label: "心跳",
		size: "带上手上全部执行中的任务",
		send(agent, _tasks, count) {
			const held = agent.held;
			for (let i = 0; i < count; i++) {
				agent.send({
					case: "heartbeat",
					value: {
						runningTasks: held.map((t) => ({
							taskId: t.taskId,
							attempt: t.attempt,
							started: true,
						})),
					},
				});
			}
		},
	},
];

/** 一个类型测出来的数值：每条消息占用控制面的毫秒数。 */
interface TypeTiming {
	label: string;
	size: string;
	perMessage: Distribution;
	/** 每一轮的往返时间（毫秒），用于看是否一轮比一轮慢。 */
	rounds: number[];
}

/**
 * 对已经启动的控制面施加按消息类型分的负载。会发布一个节点包、连一个假 Agent、触发几个任务。
 * 被中断（ctx.signal）时提前结束，只交出已采集的数据。
 */
export async function messageTypes(
	ctx: PerfContext,
	server: ControlPlaneUnderTest,
): Promise<ItemRun> {
	const { api, grpcUrl } = server;
	await publishPackage({ fetch: (path, init) => api.fetch(path, init) }, PACKAGE, PACKAGE_VERSION, {
		[NODE]: {
			outputs: [],
			metrics: Array.from({ length: METRICS }, (_, i) => ({
				name: `m${String(i).padStart(2, "0")}`,
				unit: "",
				kind: "gauge" as const,
			})),
		},
	});

	const tasks = await startTasks(ctx, api, grpcUrl, 8);
	const agent = tasks[0]?.agent as FakeAgent;

	// 探测本身的中位数：后面每次批量发的往返都扣掉它。
	ctx.log(`量同步探测本身（${PROBE_SAMPLES} 次）`);
	const probeSamples: number[] = [];
	for (let i = 0; i < PROBE_SAMPLES; i++) {
		ctx.signal.throwIfAborted();
		const started = Date.now();
		await agent.sync({ timeoutMs: 60_000 });
		probeSamples.push(Date.now() - started);
	}
	const probeMs = distribution(probeSamples)?.p50 ?? 0;
	ctx.log(`同步探测中位数 ${probeMs.toFixed(1)} ms`);

	const types: TypeTiming[] = [];
	let seq = 0;
	for (const type of TYPES) {
		ctx.log(`量「${type.label}」：${ROUNDS} 轮 × ${BURST} 条`);
		const rounds: number[] = [];
		const perMessage: number[] = [];
		for (let round = 0; round < ROUNDS; round++) {
			ctx.signal.throwIfAborted();
			seq += BURST;
			type.send(
				agent,
				tasks.map((t) => t.task),
				BURST,
				seq,
			);
			const started = Date.now();
			await agent.sync({ timeoutMs: 600_000 });
			const elapsed = Date.now() - started;
			rounds.push(elapsed);
			perMessage.push(Math.max(0, elapsed - probeMs) / BURST);
			await sleep(100, ctx.signal);
		}
		types.push({
			label: type.label,
			size: type.size,
			perMessage: distribution(perMessage) as Distribution,
			rounds,
		});
	}

	ctx.log(`量「任务结果」：${RESULT_TASKS} 个新任务，逐个计时`);
	const result = await measureResults(ctx, api, grpcUrl);

	ctx.log(`量以旧方式连接与重连：${LEGACY_ROUNDS} 次`);
	const legacyHello = await measureLegacyHello(ctx, api, grpcUrl);

	const measurements: Measurement[] = [];
	for (const type of types) {
		measurements.push({
			id: `message_${measurementId(type.label)}_p95_ms`,
			label: `${type.label}每条占用控制面（p95）`,
			value: type.perMessage.p95,
			unit: "ms",
			check: hard("<=", PER_MESSAGE_LIMIT_MS),
		});
		measurements.push({
			id: `message_${measurementId(type.label)}_p50_ms`,
			label: `${type.label}每条占用控制面（p50）`,
			value: type.perMessage.p50,
			unit: "ms",
		});
	}
	measurements.push({
		id: "message_result_p95_ms",
		label: "任务结果每条往返（p95）",
		value: result.rtt.p95,
		unit: "ms",
		check: hard("<=", PER_MESSAGE_LIMIT_MS),
	});
	measurements.push({
		id: "message_result_p50_ms",
		label: "任务结果每条往返（p50）",
		value: result.rtt.p50,
		unit: "ms",
	});
	measurements.push({
		id: "message_legacy_hello_p95_ms",
		label: "以旧方式连接（Hello + Welcome，p95）",
		value: legacyHello.connect.p95,
		unit: "ms",
		check: hard("<=", LEGACY_HELLO_LIMIT_MS),
	});
	measurements.push({
		id: "message_legacy_hello_p50_ms",
		label: "以旧方式连接（Hello + Welcome，p50）",
		value: legacyHello.connect.p50,
		unit: "ms",
	});

	const notes = [
		`同步探测本身的中位数 ${probeMs.toFixed(1)} ms，已从批量往返里扣掉`,
		...types.map(
			(t) =>
				`${t.label}（${t.size}）：每轮往返 ${t.rounds.map((r) => r.toFixed(0)).join(" / ")} ms`,
		),
		`任务结果：${result.tasks} 个新任务，往返 p50 ${result.rtt.p50.toFixed(1)} ms、p95 ${result.rtt.p95.toFixed(1)} ms`,
		`以旧方式连接：${legacyHello.reconnects} 次连接与重连，p50 ${legacyHello.connect.p50.toFixed(1)} ms、p95 ${legacyHello.connect.p95.toFixed(1)} ms`,
	];
	return { measurements, notes };
}

/** 测量 id 里用的英文名：报告对比时 id 不能变。 */
function measurementId(label: string): string {
	return (
		{ 日志批: "logs", 指标批: "metrics", 动作明细: "actions", 心跳: "heartbeat" }[label] ?? label
	);
}

/** 发布节点包、连一个假 Agent、触发 count 个任务并让它们进入执行中。 */
async function startTasks(
	ctx: PerfContext,
	api: ControlPlaneUnderTest["api"],
	grpcUrl: string,
	count: number,
): Promise<Array<{ agent: FakeAgent; task: AssignedTask }>> {
	const agent = await FakeAgent.connect(grpcUrl, { name: "messages", slots: count });
	ctx.defer(() => agent.disconnect());
	const orchestration = await api.createOrchestration(
		{
			default_agent: agent.name,
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: NODE, kind: "package", package: PACKAGE, node: NODE },
			],
			edges: [{ from: "entry", to: NODE, kind: "chain" }],
			packages: { [PACKAGE]: PACKAGE_VERSION },
		},
		agent.name,
	);
	await Promise.all(Array.from({ length: count }, () => api.trigger(orchestration)));
	const tasks: AssignedTask[] = [];
	for (let i = 0; i < count; i++) {
		const task = await agent.nextAssign({ timeoutMs: 120_000, start: false });
		agent.send({ case: "started", value: { taskId: task.taskId, attempt: task.attempt } });
		tasks.push(task);
	}
	return tasks.map((task) => ({ agent, task }));
}

/** 任务结果：每个新任务报一次结果，等它的 Ack，往返时间就是这一条的处理时间。 */
async function measureResults(
	ctx: PerfContext,
	api: ControlPlaneUnderTest["api"],
	grpcUrl: string,
): Promise<{ rtt: Distribution; tasks: number }> {
	const agent = await FakeAgent.connect(grpcUrl, { name: "results", slots: 1 });
	ctx.defer(() => agent.disconnect());
	const orchestration = await api.createOrchestration(
		{
			default_agent: agent.name,
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: NODE, kind: "package", package: PACKAGE, node: NODE },
			],
			edges: [{ from: "entry", to: NODE, kind: "chain" }],
			packages: { [PACKAGE]: PACKAGE_VERSION },
		},
		agent.name,
	);
	const samples: number[] = [];
	for (let i = 0; i < RESULT_TASKS; i++) {
		ctx.signal.throwIfAborted();
		await api.trigger(orchestration);
		const task = await agent.nextAssign({ timeoutMs: 120_000, start: false });
		const started = Date.now();
		await agent.report(
			{ taskId: task.taskId, attempt: task.attempt, status: TaskStatus.SUCCESS },
			{ timeoutMs: 120_000 },
		);
		samples.push(Date.now() - started);
	}
	return { rtt: distribution(samples) as Distribution, tasks: samples.length };
}

/**
 * 以旧方式连接：Hello 不带凭据，只限默认项目里已登记的名字。控制面只接受「登记过、且这个名字没有有效凭据」的旧方式连接，
 * 所以先签发一个凭据、用它连一次把名字登记下来，再吊销这个凭据（凭据全部吊销之后才又接受旧方式），之后不带凭据反复断开重连，
 * 量 Hello 到 Welcome 的时间。
 */
async function measureLegacyHello(
	ctx: PerfContext,
	api: ControlPlaneUnderTest["api"],
	grpcUrl: string,
): Promise<{ connect: Distribution; reconnects: number }> {
	const name = "legacy-messages";
	const issued = (await api.postJson(
		`/projects/default/agents/${encodeURIComponent(name)}/credentials`,
		{},
	)) as { credential: { id: string }; token: string };
	const registered = await FakeAgent.connect(grpcUrl, { name, token: issued.token });
	await registered.disconnect();
	await api.request(
		`/projects/default/agents/${encodeURIComponent(name)}/credentials/${issued.credential.id}`,
		{ method: "DELETE" },
	);

	const samples: number[] = [];
	for (let i = 0; i < LEGACY_ROUNDS; i++) {
		ctx.signal.throwIfAborted();
		const started = Date.now();
		// token 写空字符串：不带凭据的旧方式（见 test/support/fake-agent.ts 的 connect）。
		const agent = await FakeAgent.connect(grpcUrl, { name, token: "" });
		samples.push(Date.now() - started);
		await agent.disconnect();
	}
	return { connect: distribution(samples) as Distribution, reconnects: samples.length };
}
