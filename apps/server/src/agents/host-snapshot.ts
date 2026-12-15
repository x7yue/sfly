// 主机快照（#287）在控制面这边怎么放：proto 转成保存与接口返回的样子、保存时和上一份合并、判断过期。
import type { HostSnapshot } from "@sfly/proto";
import type { HostSnapshotView } from "@sfly/schema";
import type { z } from "zod";

/** 保存下来的主机快照（就是接口里的 {@link HostSnapshotView}）。 */
export type StoredHostSnapshot = z.infer<typeof HostSnapshotView>;

/** Agent 默认的上报间隔：Welcome 里的 `host_snapshot_interval_ms` 为 0 时 Agent 用它（proto 的 HostSnapshot 注释）。 */
export const HOST_SNAPSHOT_INTERVAL_MS = 10_000;

/**
 * 距收到快照超过这么多个间隔就算过期：采集卡住了，或者 Agent 所在的机器刚休眠过。
 * 按控制面下发的间隔（`HOST_SNAPSHOT_INTERVAL_MS`）算，不跟 Agent 把它 clamp 到下限之后的实际间隔：
 * 实际间隔只会更长，晚一点判过期比误报好。
 */
export const HOST_SNAPSHOT_STALE_AFTER_MS = 3 * HOST_SNAPSHOT_INTERVAL_MS;

/**
 * Agent 发来的快照转成保存和接口返回的样子：uint64 的字节数、uptime 和 int64 的时钟读数换成 number，
 * 字段名换成接口的写法。快照本身就是显示用的数字，没有需要按位精确的值。
 */
export function hostSnapshotView(snapshot: HostSnapshot): StoredHostSnapshot {
	const { host, cpu, memory } = snapshot;
	return {
		host: host
			? {
					hostname: host.hostname,
					os_pretty_name: host.osPrettyName,
					kernel_release: host.kernelRelease,
					cpu_count: host.cpuCount,
					uptime_seconds: Number(host.uptimeSeconds),
				}
			: null,
		cpu: cpu
			? { percent: cpu.percent, load1: cpu.load1, load5: cpu.load5, load15: cpu.load15 }
			: null,
		memory: memory
			? {
					total_bytes: Number(memory.totalBytes),
					available_bytes: Number(memory.availableBytes),
					used_bytes: Number(memory.usedBytes),
					used_percent: memory.usedPercent,
					swap_total_bytes: Number(memory.swapTotalBytes),
					swap_used_bytes: Number(memory.swapUsedBytes),
				}
			: null,
		disks: snapshot.disks.map((disk) => ({
			mount_point: disk.mountPoint,
			device: disk.device,
			fs_type: disk.fsType,
			total_bytes: Number(disk.totalBytes),
			available_bytes: Number(disk.availableBytes),
			used_bytes: Number(disk.usedBytes),
			used_percent: disk.usedPercent,
			inode_used_percent: disk.inodeUsedPercent ?? null,
			agent_home: disk.agentHome,
		})),
		tasks: snapshot.tasks.map((task) => ({
			task_id: task.taskId,
			attempt: task.attempt,
			processes: task.processes,
			cpu_percent: task.cpuPercent ?? null,
			rss_bytes: Number(task.rssBytes),
		})),
		problems: snapshot.problems.map((problem) => problem.text),
	};
}

/**
 * 保存新快照时和上一份合并。proto3 的 repeated 分不出「这次没采到 tasks」和「确实一个任务都没在跑」：
 * 按约定，采集失败时 Agent 不带这个字段（线上编码出来就是空列表），所以这里把「列表为空」当作没采到；
 * 带了的时候整份替换（Agent 说谁在跑就是谁在跑，已经结束的任务随之消失）。
 *
 * 列表为空时沿用上一份的每个任务占用，但只留 `live` 里的那些：`live` 是控制面记着这台 Agent 还在跑的任务。
 * 任务全部结束之后 Agent 发的也是空列表，不筛的话最后一份里的条目会一直留着。判据是控制面的看法：
 * 它认为已经结束的不再沿用，认为还在跑的（包括失联之后、租约还没判过期的那一段）照旧沿用——
 * 宁可少显示一次，也不留一个已经结束的任务的 CPU。
 */
export function mergeHostSnapshot(
	previous: StoredHostSnapshot | null,
	next: StoredHostSnapshot,
	live: ReadonlySet<string>,
): StoredHostSnapshot {
	if (next.tasks.length > 0 || previous === null || previous.tasks.length === 0) return next;
	return { ...next, tasks: previous.tasks.filter((task) => live.has(task.task_id)) };
}

/** 这份快照过期了：离收到它已经超过 {@link HOST_SNAPSHOT_STALE_AFTER_MS}；没有快照时不算过期。 */
export function hostStale(measuredAt: Date | null, now: Date): boolean {
	return measuredAt !== null && now.getTime() - measuredAt.getTime() > HOST_SNAPSHOT_STALE_AFTER_MS;
}
