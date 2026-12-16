import type { AgentView } from "@sfly/schema";
import { formatBytes, formatDuration } from "#/lib/format";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

/** 主机快照和其中每个任务的占用：`@sfly/schema` 只导出了 zod 对象，类型从 Agent 的字段上取。 */
export type HostSnapshotView = NonNullable<AgentView["host"]>;
export type HostTaskUsageView = HostSnapshotView["tasks"][number];

/**
 * Agent 管理页的主机读数（#287）的纯逻辑：三种「没有数据」、磁盘告警、任务占用的文字全在这里，
 * 组件只管拼字符串（docs/DESIGN-SYSTEM.md 的状态语法要求状态在 DOM 上可断言，不只看颜色）。
 *
 * 数据原样来自 `GET /projects/:project/agents` 的 `host`；这里不重算百分比、不筛任务：
 * - `HostSnapshotView` 为 null 是「从未采到」（`never`）；
 * - 快照在、但主机信息 / CPU / 内存为 null 或磁盘列表为空，是「采过但这一项为空」（`partial`）；
 * - 其余是 `ready`。过期（`host_stale`）是独立的布尔，三种状态都可能过期：过期不等于没有值。
 */

/** 一台 Agent 的主机读数状态（`data-state` 就写它）。 */
export type HostState = "never" | "partial" | "ready";

/** 一项读数的语气：正常、弱化（没采到）、警告（磁盘可用空间不足、采集问题）。 */
export type Tone = "normal" | "muted" | "warn";

/** 读数条上的一项：左侧的标签（三级文字）和右侧的值（等宽）。两段都可能是别人写的（主机名、挂载点）。 */
export interface Reading {
	/** DOM key：`host`、`cpu`、`memory`、`disk:<挂载点>`、`problems`。 */
	key: string;
	label: TextPart[];
	value: TextPart[];
	tone: Tone;
}

/** 快照时间那一行：控制面收到这份快照的时刻，以及它过期了没有、为什么算过期。 */
export interface SnapshotNote {
	/** 控制面收到这份快照的时刻（Unix 毫秒），交给 `Elapsed` 走相对时间。 */
	measuredAt: number;
	stale: boolean;
	/** 过期时悬停的说明；没过期为 null。 */
	title: string | null;
}

/** 整条读数条要画的东西。 */
export interface HostPanelView {
	state: HostState;
	readings: Reading[];
	/** 没有快照（`never`）或快照没有收到时间时为 null：不画「快照 N 前」。 */
	snapshot: SnapshotNote | null;
}

/**
 * 磁盘剩多少算少：用绝对量，不按百分比。装一次节点包和它的依赖要几百 MB 到一两 GB，
 * 一台 2 TB 的盘剩 5%（100 GB）毫无问题，一台 16 GB 的盘剩 15%（2.4 GB）却已经装不下了；
 * 所以看的是「还能不能装下一套东西」，2 GiB 是给一次安装和它运行时解压、缓存留的余量。
 * 根分区和 SFLY_HOME 所在的文件系统用同一个口径。
 */
export const LOW_DISK_FREE_BYTES = 2 * 1024 ** 3;

/**
 * 快照过期的判定在控制面（`host_stale`：距收到超过 3 个上报间隔），数值本身不在这里算；这句话只是
 * 给它一个给人看的理由。间隔和倍数以 `apps/server/src/agents/host-snapshot.ts` 的
 * `HOST_SNAPSHOT_INTERVAL_MS`、`HOST_SNAPSHOT_STALE_AFTER_MS` 为准，那边改了这里要跟着改。
 */
export const SNAPSHOT_STALE_TITLE =
	"每 10 秒采一次，超过 3 个间隔没有新快照就算过期，数值是最后一次采到的";

/** 这一项这一轮没采到时的值。 */
const NOT_COLLECTED = "— 这轮没采到";

const percent = (n: number) => `${n.toFixed(1)}%`;

/** 一台 Agent 的主机读数状态（见文件头的三种）。 */
export function hostState(host: HostSnapshotView | null): HostState {
	if (host === null) return "never";
	if (host.host === null || host.cpu === null || host.memory === null || host.disks.length === 0)
		return "partial";
	return "ready";
}

/** 读数条的各项，按显示顺序：主机、CPU、内存、每块磁盘、采集问题。没有快照时只有一行说明。 */
export function hostReadings(host: HostSnapshotView | null): Reading[] {
	if (host === null)
		return [
			{ key: "never", label: [fixed`主机`], value: [fixed`还没有收到过快照`], tone: "muted" },
		];

	const readings: Reading[] = [hostLine(host.host), cpuLine(host.cpu), memoryLine(host.memory)];
	if (host.disks.length === 0) {
		readings.push({
			key: "disk",
			label: [fixed`磁盘`],
			value: [untrusted(NOT_COLLECTED)],
			tone: "muted",
		});
	}
	for (const disk of host.disks) {
		const value: TextPart[] = [
			untrusted(`${percent(disk.used_percent)} · 可用 ${formatBytes(disk.available_bytes)}`),
		];
		if (disk.agent_home) value.push(fixed` · SFLY_HOME`);
		readings.push({
			key: `disk:${disk.mount_point}`,
			label: [untrusted(disk.mount_point)],
			value,
			tone: disk.available_bytes < LOW_DISK_FREE_BYTES ? "warn" : "normal",
		});
	}
	if (host.problems.length > 0) {
		readings.push({
			key: "problems",
			label: [fixed`采集问题：`],
			value: [untrusted(host.problems.join("；"))],
			tone: "warn",
		});
	}
	return readings;
}

/** 快照时间那一行：没有快照（`never`）或没有收到时间时不画。`Elapsed` 负责相对时间，这里不读时钟。 */
function snapshotNote(
	host: HostSnapshotView | null,
	measuredAt: string | null,
	stale: boolean,
): SnapshotNote | null {
	if (host === null || measuredAt === null) return null;
	return { measuredAt: Date.parse(measuredAt), stale, title: stale ? SNAPSHOT_STALE_TITLE : null };
}

/** 组件要的全部内容：状态、各项读数、快照时间。 */
export function hostPanel(
	host: HostSnapshotView | null,
	{ measuredAt, stale }: { measuredAt: string | null; stale: boolean },
): HostPanelView {
	return {
		state: hostState(host),
		readings: hostReadings(host),
		snapshot: snapshotNote(host, measuredAt, stale),
	};
}

/** 主机行：主机名、系统、内核（Agent 报的），核数和运行时长。空字符串不占一段。 */
function hostLine(host: HostSnapshotView["host"]): Reading {
	if (host === null)
		return { key: "host", label: [fixed`主机`], value: [untrusted(NOT_COLLECTED)], tone: "muted" };
	const parts: TextPart[] = [];
	const push = (part: TextPart) => {
		if (parts.length > 0) parts.push(fixed` · `);
		parts.push(part);
	};
	if (host.hostname !== "") push(untrusted(host.hostname));
	if (host.os_pretty_name !== "") push(untrusted(host.os_pretty_name));
	if (host.kernel_release !== "") push(untrusted(host.kernel_release));
	push(untrusted(`${host.cpu_count} 核`));
	push(untrusted(`运行 ${formatDuration(host.uptime_seconds * 1000)}`));
	return { key: "host", label: [fixed`主机`], value: parts, tone: "normal" };
}

/** 整机 CPU：所有核的平均使用率，可以直接和任务占用的 `cpu_percent` 比。 */
function cpuLine(cpu: HostSnapshotView["cpu"]): Reading {
	if (cpu === null)
		return {
			key: "cpu",
			label: [fixed`整机 CPU`],
			value: [untrusted(NOT_COLLECTED)],
			tone: "muted",
		};
	return {
		key: "cpu",
		label: [fixed`整机 CPU`],
		value: [
			untrusted(
				`${percent(cpu.percent)} · 负载 ${cpu.load1.toFixed(2)} / ${cpu.load5.toFixed(2)} / ${cpu.load15.toFixed(2)}`,
			),
		],
		tone: "normal",
	};
}

/** 内存占用和已用 / 总量；有交换分区时再写交换的已用 / 总量。 */
function memoryLine(memory: HostSnapshotView["memory"]): Reading {
	if (memory === null)
		return {
			key: "memory",
			label: [fixed`内存`],
			value: [untrusted(NOT_COLLECTED)],
			tone: "muted",
		};
	const value: TextPart[] = [
		untrusted(
			`${percent(memory.used_percent)} · ${formatBytes(memory.used_bytes)} / ${formatBytes(memory.total_bytes)}`,
		),
	];
	if (memory.swap_total_bytes > 0) {
		value.push(
			fixed` · 交换 `,
			untrusted(`${formatBytes(memory.swap_used_bytes)} / ${formatBytes(memory.swap_total_bytes)}`),
		);
	}
	return { key: "memory", label: [fixed`内存`], value, tone: "normal" };
}

/**
 * 一个任务占资源的文字：整机 CPU（所有核的平均，占整台机器）、内存、进程数；还没有两个采样点时
 * `cpu_percent` 是 null，写「CPU 待下次采样」。没有这一项的占用时为 null：不画那一行，不写 0。
 */
export function taskUsage(
	usage: HostTaskUsageView | undefined,
): { text: string; ariaLabel: string } | null {
	if (usage === undefined) return null;
	const cpu =
		usage.cpu_percent === null ? "CPU 待下次采样" : `整机 CPU ${percent(usage.cpu_percent)}`;
	const text = `${cpu} · ${formatBytes(usage.rss_bytes)} · ${usage.processes} 个进程`;
	return {
		text,
		ariaLabel: `${text}。CPU 占整台机器的比例，所有核的平均，可以直接和主机的整机 CPU 相比`,
	};
}

/** 任务占用的索引键：`task_id` 加尝试号。只看 `task_id` 会把上一次尝试的数给新一次尝试。 */
const usageKey = (taskId: string, attempt: number) => `${taskId}\u0000${attempt}`;

/** 快照里每个任务的占用，按 `task_id` + `attempt` 建索引；没有快照时是空索引。 */
export function taskUsageIndex(
	host: HostSnapshotView | null,
): ReadonlyMap<string, HostTaskUsageView> {
	return new Map(
		(host?.tasks ?? []).map((usage) => [usageKey(usage.task_id, usage.attempt), usage]),
	);
}

/** 槽位格里那个任务这一次尝试的占用；快照里没有它时为 undefined（不画占用行）。 */
export function taskUsageOf(
	index: ReadonlyMap<string, HostTaskUsageView>,
	task: { task_id: string; attempt: number },
): HostTaskUsageView | undefined {
	return index.get(usageKey(task.task_id, task.attempt));
}
