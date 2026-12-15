// 各字段的大小限制和超限时的处理。
import {
	ACTION_LIMITS,
	MAX_LABEL_KEYS,
	MAX_METADATA_BYTES,
	MAX_OUTPUT_BYTES,
	utf8BytesWithin,
	utf8Length,
} from "@sfly/schema";

const KIB = 1024;
const MIB = 1024 * KIB;

export const ID_CHARS = { short: 64, name: 128, address: 255 } as const;
const BYTES_PER_CHAR = 4;

export const HELLO_NAME_BYTES = 64 * BYTES_PER_CHAR;
export const HELLO_TOKEN_BYTES = 512;

const TASK_ID_BYTES = 64;

type Over =
	| "empty"
	| "clip"
	| "clipEnds"
	| "clipTail"
	| "notProvided"
	| "dropRecord"
	| "passOn"
	| "gateway"
	| "ignored";

export interface FieldQuota {
	max: number;
	over: Over;
}

const q = (max: number, over: Over): FieldQuota => ({ max, over });

const ERROR_MESSAGE_BYTES = MIB + 64 * KIB;

export const FIELD_QUOTAS = {
	"Hello.name": q(HELLO_NAME_BYTES, "gateway"),
	"Hello.token": q(HELLO_TOKEN_BYTES, "gateway"),
	"Hello.agent_version": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"Hello.os": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"Hello.arch": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"Capability.name": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"PeerEndpoint.public_address": q(ID_CHARS.address * BYTES_PER_CHAR, "empty"),
	"PeerEndpoint.listen_error": q(8 * KIB, "clip"),
	"RunningTask.task_id": q(TASK_ID_BYTES, "empty"),
	"AgentUpdate.reason": q(8 * KIB, "clip"),
	"HostInfo.hostname": q(ID_CHARS.name * BYTES_PER_CHAR, "empty"),
	"HostInfo.os_pretty_name": q(8 * KIB, "clip"),
	"HostInfo.kernel_release": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	// 挂载点是路径，可以带转义出来的空格之类的字符：长的自由文字，截断不整段丢。
	"HostDisk.mount_point": q(4 * KIB, "clip"),
	"HostDisk.device": q(ID_CHARS.address * BYTES_PER_CHAR, "empty"),
	"HostDisk.fs_type": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"HostTaskUsage.task_id": q(TASK_ID_BYTES, "empty"),
	"HostProblem.text": q(8 * KIB, "clip"),
	"TaskStarted.task_id": q(TASK_ID_BYTES, "empty"),
	"DevPackage.name": q(ID_CHARS.name * BYTES_PER_CHAR, "empty"),
	"DevPackage.source": q(8 * KIB, "clip"),
	"DevPackage.metadata_json": q(MAX_METADATA_BYTES, "empty"),
	"InstalledPackage.name": q(ID_CHARS.name * BYTES_PER_CHAR, "empty"),
	"InstalledPackage.version": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"InstallStatus.package": q(ID_CHARS.name * BYTES_PER_CHAR, "empty"),
	"InstallStatus.version": q(ID_CHARS.short * BYTES_PER_CHAR, "empty"),
	"InstallStatus.task_id": q(TASK_ID_BYTES, "empty"),
	"InstallStatus.output": q(0, "ignored"),
	"LogBatch.task_id": q(TASK_ID_BYTES, "empty"),
	"LogLine.text": q(MIB, "clipTail"),
	"LogLine.before": q(64 * KIB, "notProvided"),
	"LogLine.after": q(64 * KIB, "notProvided"),
	"Progress.task_id": q(TASK_ID_BYTES, "empty"),
	"Progress.message": q(
		(ACTION_LIMITS.progressMessageChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"MetricBatch.task_id": q(TASK_ID_BYTES, "empty"),
	"MetricPoint.name": q(256, "empty"),
	"MetricPoint.labels.key": q(256, "empty"),
	"MetricPoint.labels.value": q(512, "dropRecord"),
	"Notification.task_id": q(TASK_ID_BYTES, "empty"),
	"Notification.event_json": q(4 * MIB, "empty"),
	"ActionSummary.task_id": q(TASK_ID_BYTES, "empty"),
	"ActionSummary.event_json": q(ACTION_LIMITS.summaryBytes, "empty"),
	"ActionBatch.task_id": q(TASK_ID_BYTES, "empty"),
	"ActionStart.name": q(
		(ACTION_LIMITS.nameChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"ActionEnd.reason": q(
		(ACTION_LIMITS.reasonChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"ActionMark.name": q(
		(ACTION_LIMITS.nameChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"ActionField.key": q(
		(ACTION_LIMITS.nameChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"ActionField.value": q(
		(ACTION_LIMITS.valueChars + ACTION_LIMITS.transportMargin) * BYTES_PER_CHAR,
		"clip",
	),
	"TaskResult.task_id": q(TASK_ID_BYTES, "empty"),
	"TaskResult.outputs_json": q(MAX_OUTPUT_BYTES, "passOn"),
	"TaskError.message": q(ERROR_MESSAGE_BYTES, "clipEnds"),
	"TaskError.location": q(KIB, "clip"),
} as const satisfies Record<string, FieldQuota>;

export type FieldKey = keyof typeof FIELD_QUOTAS;

export function quotaOf(key: FieldKey): number {
	return FIELD_QUOTAS[key].max;
}

const RUNNING_TASKS_FLOOR = 1024;
const RUNNING_TASKS_PER_SLOT = 16;
export const SLOTS_CEILING = 1024;
export const RUNNING_TASKS_MAX = RUNNING_TASKS_PER_SLOT * SLOTS_CEILING;

export function runningTasksLimit(slots: number): number {
	const counted = Math.min(Math.max(slots, 0), SLOTS_CEILING);
	return Math.max(RUNNING_TASKS_FLOOR, RUNNING_TASKS_PER_SLOT * counted);
}

export function limitRunningTasks<T>(tasks: readonly T[], slots: number): readonly T[] {
	const max = runningTasksLimit(slots);
	return tasks.length > max ? tasks.slice(0, max) : tasks;
}

type AggregateOver = "keepFirst" | "dropRecord";

export interface AggregateLimit {
	max: number;
	over: AggregateOver;
}

const a = (max: number, over: AggregateOver): AggregateLimit => ({ max, over });

const PACKAGES_MAX = 4096;
export const PACKAGE_TEXT_BUDGET = 8 * MIB;
/** 一条消息里送去解析的开发包元信息，原始字节合计的上限。 */
export const PACKAGE_PARSE_BUDGET = 8 * MIB;
export const LOG_BATCH_TEXT_BYTES = 8 * MIB;

export const AGGREGATE_LIMITS = {
	"Hello.installed_packages": a(PACKAGES_MAX, "keepFirst"),
	"Hello.dev_packages": a(PACKAGES_MAX, "keepFirst"),
	"Hello.running_tasks": a(RUNNING_TASKS_MAX, "keepFirst"),
	"Hello.capabilities": a(64, "keepFirst"),
	"Heartbeat.running_tasks": a(RUNNING_TASKS_MAX, "keepFirst"),
	"HostSnapshot.disks": a(256, "keepFirst"),
	"HostSnapshot.tasks": a(RUNNING_TASKS_MAX, "keepFirst"),
	"HostSnapshot.problems": a(64, "keepFirst"),
	"InstallStatus.installed_packages": a(PACKAGES_MAX, "keepFirst"),
	"InstallStatus.dev_packages": a(PACKAGES_MAX, "keepFirst"),
	"DevPackages.packages": a(PACKAGES_MAX, "keepFirst"),
	"LogBatch.lines": a(1000, "keepFirst"),
	"MetricBatch.points": a(10000, "keepFirst"),
	"MetricPoint.labels": a(MAX_LABEL_KEYS, "dropRecord"),
	"ActionBatch.events": a(1000, "keepFirst"),
	"ActionStart.fields": a(ACTION_LIMITS.fields, "keepFirst"),
	"ActionEnd.fields": a(ACTION_LIMITS.fields, "keepFirst"),
	"ActionMark.fields": a(ACTION_LIMITS.fields, "keepFirst"),
} as const satisfies Record<string, AggregateLimit>;

export type AggregateKey = keyof typeof AGGREGATE_LIMITS;

export function limitOf(key: AggregateKey): number {
	return AGGREGATE_LIMITS[key].max;
}

export type NumericDisposition =
	| { kind: "bounded"; max: number; reason: string }
	| { kind: "plain"; reason: string };

const plain = (reason: string): NumericDisposition => ({ kind: "plain", reason });

export const DROPPED_POINTS_MAX = 2 ** 40;

const FIXED_WIDTH = "固定宽度的数，只被比较或原样记录";
const CLOCK_VALUE = "时钟读数，只用来算差值";
const ATTEMPT = "尝试次数，只用来和已有的任务对应";
const FINITE_ONLY = "使用前检查是有限的数";

export const NUMERIC_FIELDS: Record<string, NumericDisposition> = {
	"Hello.slots": plain("原值保留用于派发；只在算列表个数上限时折算"),
	"Hello.telemetry_acks": plain("标记，只用来判断要不要回 TelemetryAck"),
	"Hello.agent_time_unix_ms": plain(CLOCK_VALUE),
	"Hello.monotonic_ms": plain(CLOCK_VALUE),
	"Capability.version": plain(FIXED_WIDTH),
	"PeerEndpoint.port": plain(FIXED_WIDTH),
	"RunningTask.attempt": plain(ATTEMPT),
	"RunningTask.started": plain(FIXED_WIDTH),
	"Heartbeat.agent_time_unix_ms": plain(CLOCK_VALUE),
	"Heartbeat.monotonic_ms": plain(CLOCK_VALUE),
	"AgentUpdate.remaining_tasks": plain(FIXED_WIDTH),
	"HostSnapshot.agent_time_unix_ms": plain(CLOCK_VALUE),
	"HostSnapshot.monotonic_ms": plain(CLOCK_VALUE),
	"HostInfo.cpu_count": plain(FIXED_WIDTH),
	"HostInfo.uptime_seconds": plain(FIXED_WIDTH),
	"HostCpu.percent": plain(FINITE_ONLY),
	"HostCpu.load1": plain(FINITE_ONLY),
	"HostCpu.load5": plain(FINITE_ONLY),
	"HostCpu.load15": plain(FINITE_ONLY),
	"HostMemory.total_bytes": plain(FIXED_WIDTH),
	"HostMemory.available_bytes": plain(FIXED_WIDTH),
	"HostMemory.used_bytes": plain(FIXED_WIDTH),
	"HostMemory.used_percent": plain(FINITE_ONLY),
	"HostMemory.swap_total_bytes": plain(FIXED_WIDTH),
	"HostMemory.swap_used_bytes": plain(FIXED_WIDTH),
	"HostDisk.total_bytes": plain(FIXED_WIDTH),
	"HostDisk.available_bytes": plain(FIXED_WIDTH),
	"HostDisk.used_bytes": plain(FIXED_WIDTH),
	"HostDisk.used_percent": plain(FINITE_ONLY),
	"HostDisk.inode_used_percent": plain(FINITE_ONLY),
	"HostDisk.agent_home": plain("标记，只用来标出主目录落在哪个文件系统"),
	"HostTaskUsage.attempt": plain(ATTEMPT),
	"HostTaskUsage.processes": plain(FIXED_WIDTH),
	"HostTaskUsage.cpu_percent": plain(FINITE_ONLY),
	"HostTaskUsage.rss_bytes": plain(FIXED_WIDTH),
	"TaskStarted.attempt": plain(ATTEMPT),
	"TaskStarted.agent_time_unix_ms": plain(CLOCK_VALUE),
	"TaskStarted.monotonic_ms": plain(CLOCK_VALUE),
	"LogBatch.attempt": plain(ATTEMPT),
	"LogLine.seq": plain("行号，只用来比较大小"),
	"LogLine.time_unix_ms": plain(CLOCK_VALUE),
	"LogLine.monotonic_ms": plain(CLOCK_VALUE),
	"LogLine.continues_previous": plain("标记，只用来判断这一段接不接上一行"),
	"Progress.attempt": plain(ATTEMPT),
	"Progress.current": plain("原样记成进度的值；不是有限的数时存成空"),
	"Progress.total": plain("原样记成进度的值；不是有限的数时存成空"),
	"Progress.time_unix_ms": plain(CLOCK_VALUE),
	"Progress.monotonic_ms": plain(CLOCK_VALUE),
	"MetricBatch.attempt": plain(ATTEMPT),
	"MetricBatch.seq": plain("批次序号，只用来比较大小"),
	"MetricBatch.dropped_points": {
		kind: "bounded",
		max: DROPPED_POINTS_MAX,
		reason: "丢点计数按上限算",
	},
	"MetricPoint.time_unix_s": plain(CLOCK_VALUE),
	"MetricPoint.value": plain(FINITE_ONLY),
	"MetricPoint.min": plain(FINITE_ONLY),
	"MetricPoint.max": plain(FINITE_ONLY),
	"MetricPoint.monotonic_ms": plain(CLOCK_VALUE),
	"Notification.attempt": plain(ATTEMPT),
	"ActionSummary.attempt": plain(ATTEMPT),
	"ActionSummary.seq": plain("摘要序号，只用来比较大小"),
	"ActionBatch.attempt": plain(ATTEMPT),
	"ActionBatch.seq": plain("批次序号，只用来比较大小"),
	"ActionEvent.time_unix_ms": plain(CLOCK_VALUE),
	"ActionEvent.monotonic_ms": plain(CLOCK_VALUE),
	"ActionStart.id": plain("动作编号，只用来对应开始和结束"),
	"ActionStart.parent": plain("动作编号，只用来对应开始和结束"),
	"ActionStart.depth": plain(FIXED_WIDTH),
	"ActionStart.late": plain(FIXED_WIDTH),
	"ActionEnd.id": plain("动作编号，只用来对应开始和结束"),
	"ActionMark.id": plain("动作编号，只用来对应开始和结束"),
	"ActionMark.parent": plain("动作编号，只用来对应开始和结束"),
	"ActionMark.depth": plain(FIXED_WIDTH),
	"TaskResult.attempt": plain(ATTEMPT),
	"TaskResult.agent_time_unix_ms": plain(CLOCK_VALUE),
	"TaskResult.monotonic_ms": plain(CLOCK_VALUE),
};

const NUL = "\u0000";

/** 字符串里的 NUL（U+0000）个数，数到超过 `stopAfter` 就停。 */
function nulCount(s: string, stopAfter: number): number {
	let count = 0;
	for (let at = s.indexOf(NUL); at !== -1 && count <= stopAfter; at = s.indexOf(NUL, at + 1))
		count++;
	return count;
}

/** NUL 换成 U+FFFD 之后占的字节数（比原来的 NUL 多）。 */
export const REPLACED_NUL_BYTES = 3;

/**
 * 不超过 `max` 个字节。`nulBytes` 是一个 NUL 算几个字节：要在 NUL 换成 U+FFFD 之后的样子上守住上限时传
 * {@link REPLACED_NUL_BYTES}，默认按原样算。
 */
export function withinBytes(s: string, max: number, nulBytes = 1): boolean {
	if (s.length > max) return false;
	if (nulBytes === 1 || !s.includes(NUL)) return utf8BytesWithin(s, max).complete;
	const extra = (nulBytes - 1) * nulCount(s, Math.ceil(max / (nulBytes - 1)));
	return extra <= max && utf8BytesWithin(s, max - extra).complete;
}

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function headEnd(s: string, budget: number, nulBytes: number): number {
	const n = s.length;
	let bytes = 0;
	let i = 0;
	while (i < n) {
		const c = s.charCodeAt(i);
		let width = 3;
		let step = 1;
		if (c === 0) width = nulBytes;
		else if (c < 0x80) width = 1;
		else if (c < 0x800) width = 2;
		else if (isHigh(c) && i + 1 < n && isLow(s.charCodeAt(i + 1))) {
			width = 4;
			step = 2;
		}
		if (bytes + width > budget) break;
		bytes += width;
		i += step;
	}
	return i;
}

function tailStart(s: string, budget: number, nulBytes: number): number {
	let bytes = 0;
	let i = s.length;
	while (i > 0) {
		const c = s.charCodeAt(i - 1);
		let width = 3;
		let step = 1;
		if (c === 0) width = nulBytes;
		else if (c < 0x80) width = 1;
		else if (c < 0x800) width = 2;
		else if (isLow(c) && i - 2 >= 0 && isHigh(s.charCodeAt(i - 2))) {
			width = 4;
			step = 2;
		}
		if (bytes + width > budget) break;
		bytes += width;
		i -= step;
	}
	return i;
}

function detached(s: string): string {
	return s.length < 16 ? s : Buffer.from(s, "utf8").toString("utf8");
}

/** 超过 `max` 个字节时留开头、末尾接 `marker`，结果不超过 `max`；`nulBytes` 见 {@link withinBytes}。 */
export function clipBytes(s: string, max: number, marker = "", nulBytes = 1): string {
	if (withinBytes(s, max, nulBytes)) return s;
	const budget = Math.max(0, max - utf8Length(marker));
	return detached(s.slice(0, headEnd(s, budget, nulBytes))) + marker;
}

/** 超过 `max` 个字节时留开头和结尾、中间换成 `marker`，结果不超过 `max`；`nulBytes` 见 {@link withinBytes}。 */
export function clipEnds(s: string, max: number, marker: string, nulBytes = 1): string {
	if (withinBytes(s, max, nulBytes)) return s;
	const budget = Math.max(0, max - utf8Length(marker));
	const headBudget = Math.floor(budget / 2);
	const head = s.slice(0, headEnd(s, headBudget, nulBytes));
	const start = Math.max(head.length, tailStart(s, budget - headBudget, nulBytes));
	return detached(head) + marker + detached(s.slice(start));
}
