// 主机快照（#287）在控制面这边的三件纯事：proto 转成接口的样子、和上一份合并、判断过期。
import { create } from "@bufbuild/protobuf";
import { HostSnapshotSchema } from "@sfly/proto";
import { describe, expect, it } from "vitest";
import {
	HOST_SNAPSHOT_STALE_AFTER_MS,
	hostSnapshotView,
	hostStale,
	mergeHostSnapshot,
} from "../src/agents/host-snapshot.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const START = new Date("2026-12-15T00:00:00.000Z");
const at = (ms: number) => new Date(START.getTime() + ms);

describe("快照转成接口的样子", () => {
	it("大整数换成 number，字段换成接口的写法，没给的可选项是 null", () => {
		const snapshot = create(HostSnapshotSchema, {
			agentTimeUnixMs: 1_700_000_000_000n,
			monotonicMs: 123n,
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
					availableBytes: 40_000_000_000n,
					usedBytes: 60_000_000_000n,
					usedPercent: 60,
					agentHome: true,
				},
				{
					mountPoint: "/data",
					device: "/dev/vdb1",
					fsType: "xfs",
					totalBytes: 10n,
					availableBytes: 5n,
					usedBytes: 5n,
					usedPercent: 50,
					inodeUsedPercent: 3.5,
				},
			],
			problems: [{ text: "读不到 /proc/meminfo" }],
		});
		expect(hostSnapshotView(snapshot)).toEqual({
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
					available_bytes: 40_000_000_000,
					used_bytes: 60_000_000_000,
					used_percent: 60,
					inode_used_percent: null,
					agent_home: true,
				},
				{
					mount_point: "/data",
					device: "/dev/vdb1",
					fs_type: "xfs",
					total_bytes: 10,
					available_bytes: 5,
					used_bytes: 5,
					used_percent: 50,
					inode_used_percent: 3.5,
					agent_home: false,
				},
			],
			tasks: [],
			problems: ["读不到 /proc/meminfo"],
		});
	});

	it("没采到的几块是 null，列表是空的", () => {
		const view = hostSnapshotView(create(HostSnapshotSchema, {}));
		expect(view).toEqual({
			host: null,
			cpu: null,
			memory: null,
			disks: [],
			tasks: [],
			problems: [],
		});
	});
});

describe("和上一份合并", () => {
	const view = (tasks: Array<{ task_id: string; processes: number }>) => ({
		host: null,
		cpu: null,
		memory: null,
		disks: [],
		tasks: tasks.map((task) => ({
			...task,
			attempt: 1,
			cpu_percent: null,
			rss_bytes: 0,
		})),
		problems: [],
	});
	const previous = view([
		{ task_id: TASK, processes: 3 },
		{ task_id: "22222222-2222-4222-8222-222222222222", processes: 1 },
	]);
	const OTHER = "22222222-2222-4222-8222-222222222222";

	it("新快照带了 tasks：整份替换，已经结束的任务随之消失", () => {
		const next = {
			...view([{ task_id: "33333333-3333-4333-8333-333333333333", processes: 2 }]),
			problems: ["x"],
		};
		expect(mergeHostSnapshot(previous, next, new Set())).toEqual(next);
	});

	it("新快照没带 tasks（采集失败）：沿用上一份里控制面记着还在跑的任务", () => {
		const next = { ...view([]), problems: ["读不到 /proc"] };
		expect(mergeHostSnapshot(previous, next, new Set([TASK, OTHER]))).toEqual({
			...next,
			tasks: previous.tasks,
		});
	});

	it("任务全部结束（控制面记着一个在跑的都没有）：沿用来的条目清掉", () => {
		const next = view([]);
		expect(mergeHostSnapshot(previous, next, new Set())).toEqual(next);
	});

	it("采集失败时只留下还在跑的那个：控制面认为已经结束的不再沿用", () => {
		const next = view([]);
		const merged = mergeHostSnapshot(previous, next, new Set([OTHER]));
		expect(merged.tasks).toEqual(previous.tasks.filter((task) => task.task_id === OTHER));
	});

	it("非空 tasks 整份替换，不受控制面记着的任务影响", () => {
		const next = view([{ task_id: TASK, processes: 1 }]);
		expect(mergeHostSnapshot(previous, next, new Set())).toBe(next);
	});

	it("没有上一份：新快照原样保存", () => {
		const next = view([]);
		expect(mergeHostSnapshot(null, next, new Set())).toBe(next);
	});

	it("上一份本来就没有任务占用：新快照原样保存", () => {
		const next = view([]);
		expect(mergeHostSnapshot(view([]), next, new Set())).toBe(next);
	});
});

describe("过期", () => {
	it("没有快照不算过期", () => {
		expect(hostStale(null, START)).toBe(false);
	});

	it("刚好到阈值还不算过期", () => {
		expect(hostStale(at(-HOST_SNAPSHOT_STALE_AFTER_MS), START)).toBe(false);
	});

	it("超过阈值算过期", () => {
		expect(hostStale(at(-HOST_SNAPSHOT_STALE_AFTER_MS - 1), START)).toBe(true);
	});

	it("时钟回拨（收到时间在未来）不算过期", () => {
		expect(hostStale(at(60_000), START)).toBe(false);
	});
});
