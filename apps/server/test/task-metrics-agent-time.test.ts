// 指标的控制面时间与 Agent 时间（#174，ADR 0018）：点按控制面时间落位、逐点带着 Agent 时间，
// Agent 时间可以比控制面快、倒退、远在将来；断线排队的点重连后按发生的时刻落位。
// 上报与存储、单任务上限在 task-metrics.test.ts；升级之前的指标数据不再支持读取（#437）在 task-metrics-upgrades.test.ts。
import { metricsApi } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { agentClock, FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { at, iso, ORCHESTRATION } from "./support/task-metrics-harness.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("指标的控制面时间与 Agent 时间（#174，ADR 0018）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	/** 假 Agent 连接时的单调时钟读数（毫秒）：连接时刻的控制面时间与它对应。 */
	const MONO = 50_000;
	const DAY_S = 86_400;

	/** 连接一台 Agent 时间与控制面相差 offsetS 秒的 Agent（连接时单调时钟读数为 {@link MONO}）。 */
	const connect = async (offsetS = 0) => {
		const agentTime = cp.clock.now().getTime() + offsetS * 1000;
		const agent = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			...agentClock(agentTime, MONO),
		});
		agents.push(agent);
		return agent;
	};
	/** 一个点：Agent 时间为 agentS（Unix 秒），在单调时钟读数 monoMs 时读到；`monoMs` 不给时不带读数。 */
	const point = (agentS: number, value: number, monoMs?: number) => ({
		name: "tps",
		timeUnixS: BigInt(agentS),
		...(monoMs === undefined ? {} : { monotonicMs: BigInt(monoMs) }),
		value,
		min: value,
		max: value,
	});
	const start = async (agent: FakeAgent) => {
		const runId = await api.triggerOk(await api.orchestrationWith(ORCHESTRATION));
		return { runId, task: await agent.nextAssign() };
	};
	const tpsSummary = async (runId: string) => {
		const res = await cp.fetch(`/runs/${runId}/metrics/summary`);
		const body = metricsApi.summary.response.parse(await res.json());
		return body.tasks[0]?.metrics.find((m) => m.name === "tps");
	};
	/** tps 的每个桶：[控制面时间, Agent 时间, 最新值]（每秒一个桶）。 */
	const tpsBuckets = async (runId: string, query: Record<string, string> = {}) => {
		// 升级后旧版的用户和令牌随占位表删掉了，用平常的测试身份。
		const chain = (await new ApiClient(cp).run(runId)).chains[0]?.id as string;
		const params = new URLSearchParams({
			chain_instance_id: chain,
			node_id: "load",
			metrics: "tps",
			...query,
		});
		const res = await cp.fetch(`/runs/${runId}/metrics/series?${params}`);
		expect(res.status, await res.clone().text()).toBe(200);
		const series = metricsApi.series.response.parse(await res.json());
		return (series.series[0]?.buckets ?? []).map((b) => [b.time, b.agent_time, b.last]);
	};
	const isoS = (unixS: number) => new Date(unixS * 1000).toISOString();
	const clock = () => cp.clock as ManualClock;

	beforeEach(async () => {
		// 测试里时钟一次推进一分钟：任务租约设得更长，免得没有心跳的假 Agent 的任务以 agent_lost 结束。
		cp = await startTestControlPlane({ leaseMs: DAY_S * 1000 });
		api = new ApiClient(cp);
		await publishPackage(cp, "bench", "1.0.0", {
			load: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("Agent 时间比控制面快 613 天：点照常接收，按控制面时间存储，每个点带 Agent 时间", async () => {
		const fast = 613 * DAY_S;
		const agent = await connect(fast);
		const { runId, task } = await start(agent);
		agent.metrics(task, [
			point(at(1) + fast, 10, MONO + 1000),
			point(at(2) + fast, 20, MONO + 2000),
			point(at(3) + fast, 30, MONO + 3000),
		]);
		await agent.sync();
		// 还没写库（内存里）和写库之后，查到的都一样。
		const expected = [
			[iso(1), isoS(at(1) + fast), 10],
			[iso(2), isoS(at(2) + fast), 20],
			[iso(3), isoS(at(3) + fast), 30],
		];
		expect(await tpsBuckets(runId)).toEqual(expected);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual(expected);
		expect(await tpsSummary(runId)).toMatchObject({
			points: 3,
			first_time: iso(1),
			last_time: iso(3),
			first_agent_time: isoS(at(1) + fast),
			last_agent_time: isoS(at(3) + fast),
		});
	});

	it("Agent 时间是 1970 年或远在将来：对 Agent 时间不做范围检查", async () => {
		const agent = await connect(-at(0));
		const { runId, task } = await start(agent);
		const year2099 = Date.UTC(2099, 0, 1) / 1000;
		agent.metrics(task, [
			point(1, 10, MONO + 1000),
			point(2, 20, MONO + 2000),
			point(year2099, 30, MONO + 3000),
			// 时间戳表示不了的 Agent 时间：点照常接收，Agent 时间记成能表示的最大值。
			point(Number.MAX_SAFE_INTEGER, 40, MONO + 4000),
		]);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([
			[iso(1), "1970-01-01T00:00:01.000Z", 10],
			[iso(2), "1970-01-01T00:00:02.000Z", 20],
			[iso(3), "2099-01-01T00:00:00.000Z", 30],
			[iso(4), "9999-12-31T23:59:59.000Z", 40],
		]);
	});

	it("Agent 时间中途倒退或往前跳：曲线连续，不丢点", async () => {
		const agent = await connect();
		const { runId, task } = await start(agent);
		agent.metrics(task, [point(at(1), 1, MONO + 1000), point(at(2), 2, MONO + 2000)]);
		// 往回拨一小时，再往前跳一天。
		agent.metrics(task, [point(at(3) - 3600, 3, MONO + 3000)]);
		agent.metrics(task, [point(at(4) - 3600, 4, MONO + 4000)]);
		agent.metrics(task, [point(at(5) + DAY_S, 5, MONO + 5000)]);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([
			[iso(1), iso(1), 1],
			[iso(2), iso(2), 2],
			[iso(3), isoS(at(3) - 3600), 3],
			[iso(4), isoS(at(4) - 3600), 4],
			[iso(5), isoS(at(5) + DAY_S), 5],
		]);
		expect(await tpsSummary(runId)).toMatchObject({ points: 5, min: 1, max: 5, last: 5 });
	});

	it("同一秒（单调时钟读数相同）重复上报的点只算一次，即使 Agent 时间不同", async () => {
		const agent = await connect();
		const { runId, task } = await start(agent);
		agent.metrics(task, [point(at(1), 1, MONO + 1000), point(at(2), 2, MONO + 2000)]);
		agent.metrics(task, [point(at(9), 99, MONO + 2000), point(at(3), 3, MONO + 3000)]);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([
			[iso(1), iso(1), 1],
			[iso(2), iso(2), 2],
			[iso(3), iso(3), 3],
		]);
	});

	it("断线期间排队的点重连后按发生的时刻落位，不挤在重连那一刻", async () => {
		const first = await connect();
		const { runId, task } = await start(first);
		first.metrics(task, [point(at(1), 1, MONO + 1000)]);
		await first.sync();
		await first.disconnect();
		agents.splice(0);

		// 断线 60 秒后重连：这期间 Agent 的单调时钟照常前进，排队的点带着发生时的读数。
		clock().advance(60_000);
		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			runningTasks: [{ taskId: task.taskId, attempt: task.attempt }],
			...agentClock(clock().now(), MONO + 60_000),
		});
		agents.push(again);
		again.metrics(task, [
			point(at(2), 2, MONO + 2000),
			point(at(30), 30, MONO + 30_000),
			point(at(59), 59, MONO + 59_000),
		]);
		await again.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([
			[iso(1), iso(1), 1],
			[iso(2), iso(2), 2],
			[iso(30), iso(30), 30],
			[iso(59), iso(59), 59],
		]);
	});

	it("重连后对应关系略有变化、折算出的时间撞上已有的点时，紧接着排在后一秒而不是丢弃", async () => {
		const first = await connect();
		const { runId, task } = await start(first);
		first.metrics(task, [point(at(1), 1, MONO + 1000), point(at(2), 2, MONO + 2000)]);
		await first.sync();
		await first.disconnect();
		agents.splice(0);

		// 重连时 Hello 在路上多花了 1.5 秒：同一个读数折算出的控制面时间比上一次连接早 1.5 秒。
		clock().advance(10_000);
		const again = await FakeAgent.connect(cp.grpcUrl, {
			name: "agent-a",
			runningTasks: [{ taskId: task.taskId, attempt: task.attempt }],
			...agentClock(clock().now(), MONO + 11_500),
		});
		agents.push(again);
		again.metrics(task, [point(at(3), 3, MONO + 3000), point(at(6), 6, MONO + 6000)]);
		await again.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([
			[iso(1), iso(1), 1],
			[iso(2), iso(2), 2],
			[iso(3), iso(3), 3],
			[iso(4), iso(6), 6],
		]);
	});

	it("控制面时间超出可接收范围的点被丢弃：排队太久、已经过了保留期的点", async () => {
		const agent = await connect();
		const { runId, task } = await start(agent);
		const day = DAY_S * 1000;
		agent.metrics(task, [
			// 读数对应 40 天前（保留期 30 天）。
			point(at(0), 1, MONO - 40 * day),
			point(at(1), 2, MONO + 1000),
		]);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([[iso(1), iso(1), 2]]);
	});

	it("没带读数（0）的点控制面时间取收到的时刻", async () => {
		const agent = await connect();
		const { runId, task } = await start(agent);
		clock().advance(3000);
		agent.metrics(task, [point(at(500), 1, 0)]);
		await agent.succeed(task);

		expect(await tpsBuckets(runId)).toEqual([[iso(3), iso(500), 1]]);
	});

	it("序列查询的时间范围按控制面时间筛选", async () => {
		const fast = 613 * DAY_S;
		const agent = await connect(fast);
		const { runId, task } = await start(agent);
		agent.metrics(
			task,
			[1, 2, 3, 4, 5].map((s) => point(at(s) + fast, s, MONO + s * 1000)),
		);
		await agent.succeed(task);

		expect(await tpsBuckets(runId, { from: iso(2), to: iso(4) })).toEqual([
			[iso(2), isoS(at(2) + fast), 2],
			[iso(3), isoS(at(3) + fast), 3],
			[iso(4), isoS(at(4) + fast), 4],
		]);
		// 降采样后每个桶的 Agent 时间取桶里最后一个点的。
		expect(await tpsBuckets(runId, { points: "2" })).toEqual([
			[iso(1), isoS(at(3) + fast), 3],
			[iso(4), isoS(at(5) + fast), 5],
		]);
	});

	it("一段里 Agent 时间与控制面时间的差值有变化时逐点保存，跨段、降采样后都读得出来", async () => {
		const agent = await connect();
		const { runId, task } = await start(agent);
		// 300 个点（两段多）：第 150 个点起 Agent 时间往回拨一小时。
		const agentAt = (s: number) => (s < 150 ? at(s) : at(s) - 3600);
		agent.metrics(
			task,
			Array.from({ length: 300 }, (_, s) => point(agentAt(s), s, MONO + s * 1000)),
		);
		await agent.succeed(task);

		expect(await tpsBuckets(runId, { points: "300" })).toEqual(
			Array.from({ length: 300 }, (_, s) => [iso(s), isoS(agentAt(s)), s]),
		);
		// 3 个桶（每桶 100 秒）：最后一段整段落在一个桶里，直接用段摘要。
		expect(await tpsBuckets(runId, { points: "3" })).toEqual([
			[iso(0), isoS(agentAt(99)), 99],
			[iso(100), isoS(agentAt(199)), 199],
			[iso(200), isoS(agentAt(299)), 299],
		]);
	});
});
