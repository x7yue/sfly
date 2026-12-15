// 主机快照（#287）落到 agents 表、从接口读回来：控制面的收到时间、过期判断，以及没带 tasks 时沿用上一份的合并。
import { type AgentView, agentsApi } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_SNAPSHOT_STALE_AFTER_MS } from "../src/agents/host-snapshot.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { seedTask } from "./support/seed-task.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const START = "2025-03-07T00:00:00.000Z";
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";

describe("主机快照（#287）", () => {
	let cp: TestControlPlane | undefined;
	const agents: FakeAgent[] = [];
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp?.close();
		cp = undefined;
	});

	async function connect(clock: ManualClock): Promise<FakeAgent> {
		cp = await startTestControlPlane({ clock });
		const agent = await FakeAgent.connect((cp as TestControlPlane).grpcUrl, { name: "agent-a" });
		agents.push(agent);
		return agent;
	}

	async function detail(): Promise<AgentView> {
		const res = await (cp as TestControlPlane).fetch("/projects/default/agents/agent-a");
		expect(res.status).toBe(200);
		return agentsApi.get.response.parse(await res.json());
	}

	/** 等到接口里的快照变成 `check` 认可的样子。 */
	const snapshotEventually = (check: (agent: AgentView) => void) =>
		eventually(async () => check(await detail()));

	const usage = (taskId: string, processes: number) => ({
		taskId,
		attempt: 1,
		processes,
		cpuPercent: 12.5,
		rssBytes: 1_000_000n,
	});

	it("收到快照后接口返回它和控制的收到时间；超过 3 个间隔算过期", async () => {
		const clock = new ManualClock(START);
		const agent = await connect(clock);
		agent.send({
			case: "hostSnapshot",
			value: {
				agentTimeUnixMs: 1_700_000_000_000n,
				monotonicMs: 5_000n,
				host: {
					hostname: "box",
					osPrettyName: "Debian GNU/Linux 13",
					kernelRelease: "6.12.0",
					cpuCount: 8,
					uptimeSeconds: 9_000_000n,
				},
				cpu: { percent: 12.3, load1: 0.5, load5: 0.4, load15: 0.3 },
				memory: {
					totalBytes: 33_000_000_000n,
					availableBytes: 20_000_000_000n,
					usedBytes: 13_000_000_000n,
					usedPercent: 39.4,
					swapTotalBytes: 0n,
					swapUsedBytes: 0n,
				},
				disks: [
					{
						mountPoint: "/",
						device: "/dev/vda1",
						fsType: "ext4",
						totalBytes: 100_000_000_000n,
						availableBytes: 900_000_000n,
						usedBytes: 99_100_000_000n,
						usedPercent: 99.1,
						agentHome: true,
					},
				],
				problems: [{ text: "读不到 /proc/meminfo" }],
			},
		});

		const host = {
			host: {
				hostname: "box",
				os_pretty_name: "Debian GNU/Linux 13",
				kernel_release: "6.12.0",
				cpu_count: 8,
				uptime_seconds: 9_000_000,
			},
			cpu: { percent: 12.3, load1: 0.5, load5: 0.4, load15: 0.3 },
			memory: {
				total_bytes: 33_000_000_000,
				available_bytes: 20_000_000_000,
				used_bytes: 13_000_000_000,
				used_percent: 39.4,
				swap_total_bytes: 0,
				swap_used_bytes: 0,
			},
			disks: [
				{
					mount_point: "/",
					device: "/dev/vda1",
					fs_type: "ext4",
					total_bytes: 100_000_000_000,
					available_bytes: 900_000_000,
					used_bytes: 99_100_000_000,
					used_percent: 99.1,
					inode_used_percent: null,
					agent_home: true,
				},
			],
			tasks: [],
			problems: ["读不到 /proc/meminfo"],
		};
		await snapshotEventually((a) => expect(a.host).toEqual(host));
		expect((await detail()).host_measured_at).toBe(START);
		expect((await detail()).host_stale).toBe(false);

		clock.advance(HOST_SNAPSHOT_STALE_AFTER_MS);
		expect((await detail()).host_stale).toBe(false);
		clock.advance(1);
		expect((await detail()).host_stale).toBe(true);
	});

	it("新快照没带 tasks 时只沿用控制面记着还在跑的任务；带了就整份替换", async () => {
		const clock = new ManualClock(START);
		const agent = await connect(clock);
		// 控制面记着 T1、T2 都在这台 Agent 上跑着。
		await seedTask(cp as TestControlPlane, { agent: "agent-a", status: "running", id: T1 });
		await seedTask(cp as TestControlPlane, { agent: "agent-a", status: "running", id: T2 });
		agent.send({ case: "hostSnapshot", value: { tasks: [usage(T1, 3), usage(T2, 1)] } });
		await snapshotEventually((a) =>
			expect(a.host?.tasks.map((t) => [t.task_id, t.processes])).toEqual([
				[T1, 3],
				[T2, 1],
			]),
		);

		// 采集失败：这次没带 tasks，不能把还在跑的占用清掉。
		agent.send({ case: "hostSnapshot", value: { problems: [{ text: "读不到 /proc" }] } });
		await snapshotEventually((a) => expect(a.host?.problems).toEqual(["读不到 /proc"]));
		expect((await detail()).host?.tasks.map((t) => [t.task_id, t.processes])).toEqual([
			[T1, 3],
			[T2, 1],
		]);

		// 采到了：整份替换，已经结束的任务随之消失。
		agent.send({ case: "hostSnapshot", value: { tasks: [usage(T2, 2)] } });
		await snapshotEventually((a) =>
			expect(a.host?.tasks.map((t) => [t.task_id, t.processes])).toEqual([[T2, 2]]),
		);
	});

	it("任务结束之后来的空 tasks 清掉它的条目，还在跑的那个留下", async () => {
		const clock = new ManualClock(START);
		const agent = await connect(clock);
		// T1 已经结束（控制面记的是 success），T2 还在跑。
		await seedTask(cp as TestControlPlane, { agent: "agent-a", status: "success", id: T1 });
		await seedTask(cp as TestControlPlane, { agent: "agent-a", status: "running", id: T2 });
		agent.send({ case: "hostSnapshot", value: { tasks: [usage(T1, 3), usage(T2, 1)] } });
		await snapshotEventually((a) =>
			expect(a.host?.tasks.map((t) => [t.task_id, t.processes])).toEqual([
				[T1, 3],
				[T2, 1],
			]),
		);

		// 下一次采集失败（没带 tasks）：控制面认为 T1 已经结束，它的条目不再沿用；T2 还在跑，保留。
		agent.send({ case: "hostSnapshot", value: { problems: [{ text: "读不到 /proc" }] } });
		await snapshotEventually((a) => expect(a.host?.problems).toEqual(["读不到 /proc"]));
		expect((await detail()).host?.tasks.map((t) => [t.task_id, t.processes])).toEqual([[T2, 1]]);
	});

	it("没有这台 Agent 时详情是 404 not_found", async () => {
		const clock = new ManualClock(START);
		cp = await startTestControlPlane({ clock });
		const res = await (cp as TestControlPlane).fetch("/projects/default/agents/nope");
		expect(res.status).toBe(404);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
	});
});
