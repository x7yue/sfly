// 登记过限制的每个字段，在控制面整形 Agent 消息的入口里确实被守住：越界的按登记的方式处理，刚好等于上限的原样通过，
// 处理完最终写下的样子（NUL 换成替换字符、加省略号、转义之后）也不超过各自的上限。
import { create } from "@bufbuild/protobuf";
import {
	type ActionField,
	ActionFieldSchema,
	type AgentMessage,
	AgentMessageSchema,
	TaskStatus,
} from "@sfly/proto";
import { ACTION_LIMITS, escapeUnsafeCharacters, MAX_LABEL_KEYS } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	AGGREGATE_LIMITS,
	type AggregateKey,
	DROPPED_POINTS_MAX,
	FIELD_QUOTAS,
	type FieldKey,
	NUMERIC_FIELDS,
	quotaOf,
	RUNNING_TASKS_MAX,
	SLOTS_CEILING,
} from "../src/gateway/field-quota.js";
import { storable } from "../src/gateway/storable.js";

type Body = NonNullable<AgentMessage["body"]["case"]>;
type Init = Parameters<typeof create<typeof AgentMessageSchema>>[1];
type ValueOf<C extends Body> = Extract<AgentMessage["body"], { case: C }>["value"];

const TASK = "11111111-1111-4111-8111-111111111111";
const GONE = "<没有留下>";

interface Outcome {
	out: string;
	notes: Map<string, number>;
}
type Probe = (value: string) => Outcome;

/** 把一条消息交给整形入口，取出 `pick` 指的字段和这条消息报告的被限制的字段。 */
function through<C extends Body>(
	kind: C,
	value: object,
): { out: ValueOf<C>; notes: Map<string, number> } {
	const notes = new Map<string, number>();
	const message = create(AgentMessageSchema, { body: { case: kind, value } } as Init);
	const stored = storable(message, (list) => {
		for (const note of list) notes.set(note.field, note.count);
	});
	if (stored.body.case !== kind) throw new Error(`不是 ${kind}`);
	return { out: stored.body.value as ValueOf<C>, notes };
}

function probe<C extends Body>(
	kind: C,
	make: (value: string) => object,
	pick: (out: ValueOf<C>) => string,
): Probe {
	return (value) => {
		const { out, notes } = through(kind, make(value));
		return { out: pick(out), notes };
	};
}

type Hello = ValueOf<"hello">;
const helloProbe = (make: (value: string) => object, pick: (out: Hello) => string) =>
	probe("hello", make, pick);

type Event = ValueOf<"actions">["events"][number];
const startOf = (event?: Event) => (event?.kind.case === "start" ? event.kind.value : undefined);
const endOf = (event?: Event) => (event?.kind.case === "end" ? event.kind.value : undefined);
const markOf = (event?: Event) => (event?.kind.case === "mark" ? event.kind.value : undefined);
const startEvent = (value: object) => ({
	timeUnixMs: 1n,
	kind: { case: "start", value: { id: 1n, ...value } },
});
const endEvent = (value: object) => ({
	timeUnixMs: 1n,
	kind: { case: "end", value: { id: 1n, ...value } },
});
const markEvent = (value: object) => ({
	timeUnixMs: 1n,
	kind: { case: "mark", value: { id: 1n, ...value } },
});

const point = (value: object) => ({
	name: "tps",
	labels: {},
	timeUnixS: 1n,
	value: 1,
	min: 1,
	max: 1,
	...value,
});

/** 每个字符串字段怎么放进消息、从整形后的消息里怎么取出来。登记了限制的字段都要在这里有一项（类型和下面的用例都会核对）。 */
const PROBES = {
	"Hello.name": helloProbe(
		(v) => ({ name: v }),
		(h) => h.name,
	),
	"Hello.token": helloProbe(
		(v) => ({ token: v }),
		(h) => h.token,
	),
	"Hello.agent_version": helloProbe(
		(v) => ({ agentVersion: v }),
		(h) => h.agentVersion,
	),
	"Hello.os": helloProbe(
		(v) => ({ os: v }),
		(h) => h.os,
	),
	"Hello.arch": helloProbe(
		(v) => ({ arch: v }),
		(h) => h.arch,
	),
	"Capability.name": helloProbe(
		(v) => ({ capabilities: [{ name: v, version: 1 }] }),
		(h) => h.capabilities[0]?.name ?? GONE,
	),
	"PeerEndpoint.public_address": helloProbe(
		(v) => ({ peer: { port: 1, publicAddress: v } }),
		(h) => h.peer?.publicAddress ?? GONE,
	),
	"PeerEndpoint.listen_error": helloProbe(
		(v) => ({ peer: { port: 1, listenError: v } }),
		(h) => h.peer?.listenError ?? GONE,
	),
	"RunningTask.task_id": helloProbe(
		(v) => ({ runningTasks: [{ taskId: v, attempt: 1 }] }),
		(h) => h.runningTasks[0]?.taskId ?? GONE,
	),
	"AgentUpdate.reason": probe(
		"heartbeat",
		(v) => ({ update: { reason: v } }),
		(hb) => hb.update?.reason ?? GONE,
	),
	"TaskStarted.task_id": probe(
		"started",
		(v) => ({ taskId: v, attempt: 1 }),
		(s) => s.taskId,
	),
	"DevPackage.name": helloProbe(
		(v) => ({ devPackages: [{ name: v }] }),
		(h) => h.devPackages[0]?.name ?? GONE,
	),
	"DevPackage.source": helloProbe(
		(v) => ({ devPackages: [{ name: "d", source: v }] }),
		(h) => h.devPackages[0]?.source ?? GONE,
	),
	"DevPackage.metadata_json": helloProbe(
		(v) => ({ devPackages: [{ name: "", metadataJson: v }] }),
		(h) => h.devPackages[0]?.metadataJson ?? GONE,
	),
	"InstalledPackage.name": helloProbe(
		(v) => ({ installedPackages: [{ name: v, version: "1" }] }),
		(h) => h.installedPackages[0]?.name ?? GONE,
	),
	"InstalledPackage.version": helloProbe(
		(v) => ({ installedPackages: [{ name: "p", version: v }] }),
		(h) => h.installedPackages[0]?.version ?? GONE,
	),
	"InstallStatus.package": probe(
		"install",
		(v) => ({ package: v }),
		(s) => s.package,
	),
	"InstallStatus.version": probe(
		"install",
		(v) => ({ version: v }),
		(s) => s.version,
	),
	"InstallStatus.task_id": probe(
		"install",
		(v) => ({ taskId: v }),
		(s) => s.taskId,
	),
	"InstallStatus.output": probe(
		"install",
		(v) => ({ output: v }),
		(s) => s.output,
	),
	"LogBatch.task_id": probe(
		"logs",
		(v) => ({ taskId: v, attempt: 1 }),
		(b) => b.taskId,
	),
	"LogLine.text": probe(
		"logs",
		(v) => ({ taskId: TASK, lines: [{ seq: 1n, text: v }] }),
		(b) => b.lines[0]?.text ?? GONE,
	),
	"LogLine.before": probe(
		"logs",
		(v) => ({ taskId: TASK, lines: [{ seq: 1n, text: "x", before: v }] }),
		(b) => b.lines[0]?.before ?? GONE,
	),
	"LogLine.after": probe(
		"logs",
		(v) => ({ taskId: TASK, lines: [{ seq: 1n, text: "x", after: v }] }),
		(b) => b.lines[0]?.after ?? GONE,
	),
	"Progress.task_id": probe(
		"progress",
		(v) => ({ taskId: v, attempt: 1 }),
		(p) => p.taskId,
	),
	"Progress.message": probe(
		"progress",
		(v) => ({ taskId: TASK, attempt: 1, message: v }),
		(p) => p.message,
	),
	"MetricBatch.task_id": probe(
		"metrics",
		(v) => ({ taskId: v, attempt: 1 }),
		(b) => b.taskId,
	),
	"MetricPoint.name": probe(
		"metrics",
		(v) => ({ taskId: TASK, points: [point({ name: v })] }),
		(b) => b.points[0]?.name ?? GONE,
	),
	"MetricPoint.labels.key": probe(
		"metrics",
		(v) => ({ taskId: TASK, points: [point({ labels: { [v]: "x" } })] }),
		(b) => (b.points[0] === undefined ? GONE : Object.keys(b.points[0].labels)[0]) ?? GONE,
	),
	"MetricPoint.labels.value": probe(
		"metrics",
		(v) => ({ taskId: TASK, points: [point({ labels: { host: v } })] }),
		(b) => b.points[0]?.labels.host ?? GONE,
	),
	"Notification.task_id": probe(
		"notification",
		(v) => ({ taskId: v, attempt: 1 }),
		(n) => n.taskId,
	),
	"Notification.event_json": probe(
		"notification",
		(v) => ({ taskId: TASK, eventJson: v }),
		(n) => n.eventJson,
	),
	"ActionSummary.task_id": probe(
		"actionSummary",
		(v) => ({ taskId: v, attempt: 1 }),
		(s) => s.taskId,
	),
	"ActionSummary.event_json": probe(
		"actionSummary",
		(v) => ({ taskId: TASK, eventJson: v }),
		(s) => s.eventJson,
	),
	"ActionBatch.task_id": probe(
		"actions",
		(v) => ({ taskId: v, attempt: 1 }),
		(b) => b.taskId,
	),
	"ActionStart.name": probe(
		"actions",
		(v) => ({ taskId: TASK, events: [startEvent({ name: v })] }),
		(b) => startOf(b.events[0])?.name ?? GONE,
	),
	"ActionEnd.reason": probe(
		"actions",
		(v) => ({ taskId: TASK, events: [endEvent({ reason: v })] }),
		(b) => endOf(b.events[0])?.reason ?? GONE,
	),
	"ActionMark.name": probe(
		"actions",
		(v) => ({ taskId: TASK, events: [markEvent({ name: v })] }),
		(b) => markOf(b.events[0])?.name ?? GONE,
	),
	"ActionField.key": probe(
		"actions",
		(v) => ({
			taskId: TASK,
			events: [startEvent({ name: "n", fields: [{ key: v, value: "x" }] })],
		}),
		(b) => startOf(b.events[0])?.fields[0]?.key ?? GONE,
	),
	"ActionField.value": probe(
		"actions",
		(v) => ({
			taskId: TASK,
			events: [startEvent({ name: "n", fields: [{ key: "k", value: v }] })],
		}),
		(b) => startOf(b.events[0])?.fields[0]?.value ?? GONE,
	),
	"TaskResult.task_id": probe(
		"result",
		(v) => ({ taskId: v, attempt: 1, status: TaskStatus.SUCCESS }),
		(r) => r.taskId,
	),
	"TaskResult.outputs_json": probe(
		"result",
		(v) => ({ taskId: TASK, attempt: 1, status: TaskStatus.SUCCESS, outputsJson: v }),
		(r) => r.outputsJson,
	),
	"TaskError.message": probe(
		"result",
		(v) => ({ taskId: TASK, attempt: 1, status: TaskStatus.FAILED, error: { message: v } }),
		(r) => r.error?.message ?? GONE,
	),
	"TaskError.location": probe(
		"result",
		(v) => ({ taskId: TASK, attempt: 1, status: TaskStatus.FAILED, error: { location: v } }),
		(r) => r.error?.location ?? GONE,
	),
	"HostInfo.hostname": probe(
		"hostSnapshot",
		(v) => ({ host: { hostname: v } }),
		(s) => s.host?.hostname ?? GONE,
	),
	"HostInfo.os_pretty_name": probe(
		"hostSnapshot",
		(v) => ({ host: { osPrettyName: v } }),
		(s) => s.host?.osPrettyName ?? GONE,
	),
	"HostInfo.kernel_release": probe(
		"hostSnapshot",
		(v) => ({ host: { kernelRelease: v } }),
		(s) => s.host?.kernelRelease ?? GONE,
	),
	"HostDisk.mount_point": probe(
		"hostSnapshot",
		(v) => ({ disks: [{ mountPoint: v }] }),
		(s) => s.disks[0]?.mountPoint ?? GONE,
	),
	"HostDisk.device": probe(
		"hostSnapshot",
		(v) => ({ disks: [{ device: v }] }),
		(s) => s.disks[0]?.device ?? GONE,
	),
	"HostDisk.fs_type": probe(
		"hostSnapshot",
		(v) => ({ disks: [{ fsType: v }] }),
		(s) => s.disks[0]?.fsType ?? GONE,
	),
	"HostTaskUsage.task_id": probe(
		"hostSnapshot",
		(v) => ({ tasks: [{ taskId: v, attempt: 1 }] }),
		(s) => s.tasks[0]?.taskId ?? GONE,
	),
	"HostProblem.text": probe(
		"hostSnapshot",
		(v) => ({ problems: [{ text: v }] }),
		(s) => s.problems[0]?.text ?? GONE,
	),
} as const satisfies Record<FieldKey, Probe>;

/** 超过上限先被截成字符数更少的自由文字（长的说明、原因）。 */
const FREE_TEXT: ReadonlySet<FieldKey> = new Set([
	"AgentUpdate.reason",
	"PeerEndpoint.listen_error",
	"DevPackage.source",
	"HostInfo.os_pretty_name",
]);
const FREE_TEXT_CHARS = 2048;
/** 除了字节数还有字符数上限的短标识：用 4 字节的字符才能刚好填满字节数上限。 */
const SHORT_IDS: ReadonlySet<FieldKey> = new Set([
	"Hello.agent_version",
	"Hello.os",
	"Hello.arch",
	"Capability.name",
	"PeerEndpoint.public_address",
	"DevPackage.name",
	"InstalledPackage.name",
	"InstalledPackage.version",
	"InstallStatus.package",
	"InstallStatus.version",
	"HostInfo.hostname",
	"HostInfo.kernel_release",
	"HostDisk.device",
	"HostDisk.fs_type",
]);
/** 日志原样落在日志文件里，NUL 不换成替换字符。 */
const RAW_LOGS: ReadonlySet<FieldKey> = new Set(["LogLine.text"]);

const keys = Object.keys(FIELD_QUOTAS) as FieldKey[];
const probeOf = (key: FieldKey): Probe => PROBES[key];
const bytes = (s: string): number => Buffer.byteLength(s);
/** 没有单独的半个字符（代理项）。 */
const wellFormed = (s: string): boolean =>
	!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const quotaEntries = Object.entries(FIELD_QUOTAS) as Array<
	[FieldKey, (typeof FIELD_QUOTAS)[FieldKey]]
>;

/** 刚好等于上限、又合乎这个字段其他规则的值。 */
function exactValue(key: FieldKey): string {
	if (FREE_TEXT.has(key)) return "a".repeat(FREE_TEXT_CHARS);
	if (SHORT_IDS.has(key)) return "😀".repeat(quotaOf(key) / 4);
	return "a".repeat(quotaOf(key));
}

/** 比上限多一点、字节数一定超过的值：用 `unit` 重复。 */
function overValue(key: FieldKey, unit: string): string {
	return unit.repeat(Math.ceil((quotaOf(key) + 1) / bytes(unit)));
}

describe("每个登记过限制的字段都有入口的检查", () => {
	it("检查的字段和登记的字段一一对应", () => {
		expect(Object.keys(PROBES).sort()).toEqual([...keys].sort());
	});

	describe.each(quotaEntries)("%s", (key, quota) => {
		const run = probeOf(key);

		it("刚好等于上限的原样通过，不报告", () => {
			if (quota.over === "ignored") return;
			const value = exactValue(key);
			if (!FREE_TEXT.has(key) && !SHORT_IDS.has(key)) expect(bytes(value)).toBe(quota.max);
			const { out, notes } = run(value);
			expect(out).toBe(value);
			expect(notes.size).toBe(0);
		});

		it.each([
			["单字节字符", "a"],
			["三字节字符", "你"],
			["四字节字符", "😀"],
		])("比上限多的（%s）按登记的方式处理", (_, unit) => {
			const value = overValue(key, unit);
			const { out, notes } = run(value);
			switch (quota.over) {
				case "empty":
					expect(out).toBe("");
					expect(notes.get(key)).toBe(1);
					break;
				case "notProvided":
					expect(out).toBe("");
					expect(notes.get(key)).toBe(1);
					break;
				case "dropRecord":
					expect(out).toBe(GONE);
					expect(notes.get(key)).toBe(1);
					break;
				case "clip":
				case "clipEnds":
				case "clipTail":
					expect(out).not.toBe(value);
					expect(bytes(out)).toBeLessThanOrEqual(quota.max);
					expect(wellFormed(out)).toBe(true);
					expect(notes.get(key)).toBeGreaterThanOrEqual(1);
					break;
				case "passOn":
				case "gateway":
				case "ignored":
					expect(out).toBe(value);
					expect(notes.size).toBe(0);
					break;
			}
		});
	});
});

describe("最终写下的样子不超过各自的上限", () => {
	const clipped = quotaEntries.filter(
		([, quota]) => quota.over === "clip" || quota.over === "clipEnds" || quota.over === "clipTail",
	);
	const PATTERNS = ["a", "\u0000", "你", "😀", "�", "​", "\u0001"];

	/** 这个字段最终会写成的样子（NUL 换成替换字符；自由文字再把不安全的字符写成转义）。 */
	const final = (key: FieldKey, value: string): string => {
		if (RAW_LOGS.has(key)) return value;
		const replaced = value.replaceAll("\u0000", "�");
		return FREE_TEXT.has(key) ? escapeUnsafeCharacters(replaced) : replaced;
	};
	const mustClip = (key: FieldKey, value: string): boolean =>
		bytes(final(key, value)) > quotaOf(key) ||
		(FREE_TEXT.has(key) && [...value].length > FREE_TEXT_CHARS);

	describe.each(clipped)("%s", (key) => {
		const run = probeOf(key);
		const max = quotaOf(key);

		it.each(
			PATTERNS.flatMap((unit) => [-1, 0, 1, 2].map((delta) => [unit, delta] as const)),
		)("重复的 %j（上限附近 %i）：最终的字节数不超过上限", (unit, delta) => {
			const value = unit.repeat(Math.max(1, Math.floor(max / bytes(unit)) + delta));
			const { out, notes } = run(value);
			expect(bytes(out)).toBeLessThanOrEqual(max);
			expect(wellFormed(out)).toBe(true);
			if (mustClip(key, value)) {
				expect(out).not.toBe(value);
				expect(notes.get(key)).toBeGreaterThanOrEqual(1);
			}
			if (unit === "a" && !mustClip(key, value)) expect(out).toBe(value);
		});

		it("前后各有一段、中间的字符替换后变长：留下的部分最终不超过上限", () => {
			const value = `HEAD${"\u0000".repeat(max)}${"你".repeat(max)}TAIL`;
			const { out } = run(value);
			expect(bytes(out)).toBeLessThanOrEqual(max);
			expect(out.startsWith("HEAD")).toBe(true);
		});
	});

	it.each([
		...FREE_TEXT,
	])("%s：字符数不多，但写成转义之后变长的，截断后加省略号，最终不超过上限", (key) => {
		for (const unit of ["\u0001", "\u200B", "\u0000"]) {
			const value = unit.repeat(FREE_TEXT_CHARS);
			expect(bytes(value)).toBeLessThanOrEqual(quotaOf(key));
			const { out, notes } = probeOf(key)(value);
			expect(bytes(out)).toBeLessThanOrEqual(quotaOf(key));
			if (bytes(final(key, value)) > quotaOf(key)) {
				expect(out.endsWith("…")).toBe(true);
				expect(notes.get(key)).toBe(1);
			}
		}
	});

	it("元信息里的字符串转义之后变长，超过元信息的上限时记成空并报告", () => {
		const max = quotaOf("DevPackage.metadata_json");
		const item = '"\\u0001",';
		const count = Math.floor((max * 0.95) / item.length);
		const metadataJson = `[${item.repeat(count)}"x"]`;
		expect(bytes(metadataJson)).toBeLessThanOrEqual(max);
		const { out, notes } = through("hello", { devPackages: [{ name: "d", metadataJson }] });
		expect(out.devPackages[0]?.name).toBe("d");
		expect(out.devPackages[0]?.metadataJson).toBe("");
		expect(notes.get("DevPackage.metadata_json")).toBe(1);
	});
});

describe("每种带任务编号的消息的边界", () => {
	const taskKeys = keys.filter((key) => key.endsWith(".task_id"));

	it("带任务编号的消息种类都在这里（包括指标批次）", () => {
		expect(taskKeys).toContain("MetricBatch.task_id");
		expect(taskKeys.length).toBeGreaterThanOrEqual(10);
	});

	describe.each(taskKeys)("%s", (key) => {
		const run = probeOf(key);
		const max = quotaOf(key);

		it("刚好等于上限的放行", () => {
			expect(run("a".repeat(max))).toEqual({ out: "a".repeat(max), notes: new Map() });
			const wide = `${"你".repeat((max - 1) / 3)}a`;
			expect(bytes(wide)).toBe(max);
			expect(run(wide).out).toBe(wide);
		});

		it("比上限多一个字节的记成空串并报告，报告里没有内容", () => {
			const value = "z".repeat(max + 1);
			const { out, notes } = run(value);
			expect(out).toBe("");
			expect([...notes]).toEqual([[key, 1]]);
			expect(JSON.stringify([...notes])).not.toContain("zzz");
		});

		it("字符数不多但字节数超过上限的也记成空串", () => {
			const value = "你".repeat(Math.floor(max / 3) + 1);
			expect(value.length).toBeLessThan(max);
			expect(run(value).out).toBe("");
		});
	});
});

describe("InstallStatus.task_id：按处理之后的字节数判断上限", () => {
	const key: FieldKey = "InstallStatus.task_id";
	const run = probeOf(key);
	const max = quotaOf(key);

	it.each([-1, 0, 1, 2])("处理后的字段符合字节上限", (delta) => {
		const value = "\u0000".repeat(Math.floor(max / 3) + delta);
		expect(bytes(run(value).out)).toBeLessThanOrEqual(max);
	});

	it("超过上限的值记成空串并报告", () => {
		const value = "\u0000".repeat(Math.floor(max / 3) + 1);
		expect(bytes(value)).toBeLessThanOrEqual(max);
		const { out, notes } = run(value);
		expect(out).toBe("");
		expect([...notes]).toEqual([[key, 1]]);
	});
});

describe("每个登记过个数上限的列表", () => {
	type Counted = { kept: number; notes: Map<string, number>; dropped?: bigint };
	const many = <T>(n: number, make: (index: number) => T): T[] =>
		Array.from({ length: n }, (_, i) => make(i));
	const fieldsOf = (n: number) => many(n, (i) => ({ key: `k${i}`, value: "v" }));

	const COUNTS = {
		"Hello.installed_packages": (n) => {
			const { out, notes } = through("hello", {
				installedPackages: many(n, (i) => ({ name: `p${i}`, version: "1" })),
			});
			return { kept: out.installedPackages.length, notes };
		},
		"Hello.dev_packages": (n) => {
			const { out, notes } = through("hello", {
				devPackages: many(n, (i) => ({ name: `d${i}` })),
			});
			return { kept: out.devPackages.length, notes };
		},
		"Hello.running_tasks": (n) => {
			const { out, notes } = through("hello", {
				slots: SLOTS_CEILING,
				runningTasks: many(n, () => ({ taskId: TASK, attempt: 1 })),
			});
			return { kept: out.runningTasks.length, notes };
		},
		"Hello.capabilities": (n) => {
			const { out, notes } = through("hello", {
				capabilities: many(n, (i) => ({ name: `c${i}`, version: 1 })),
			});
			return { kept: out.capabilities.length, notes };
		},
		"Heartbeat.running_tasks": (n) => {
			const { out, notes } = through("heartbeat", {
				runningTasks: many(n, () => ({ taskId: TASK, attempt: 1 })),
			});
			return { kept: out.runningTasks.length, notes };
		},
		"InstallStatus.installed_packages": (n) => {
			const { out, notes } = through("install", {
				installedPackages: many(n, (i) => ({ name: `p${i}`, version: "1" })),
			});
			return { kept: out.installedPackages.length, notes };
		},
		"InstallStatus.dev_packages": (n) => {
			const { out, notes } = through("install", {
				devPackages: many(n, (i) => ({ name: `d${i}` })),
			});
			return { kept: out.devPackages.length, notes };
		},
		"DevPackages.packages": (n) => {
			const { out, notes } = through("devPackages", {
				packages: many(n, (i) => ({ name: `d${i}` })),
			});
			return { kept: out.packages.length, notes };
		},
		"LogBatch.lines": (n) => {
			const { out, notes } = through("logs", {
				taskId: TASK,
				lines: many(n, (i) => ({ seq: BigInt(i), text: "x" })),
			});
			return { kept: out.lines.length, notes };
		},
		"MetricBatch.points": (n) => {
			const { out, notes } = through("metrics", {
				taskId: TASK,
				points: many(n, () => point({})),
			});
			return { kept: out.points.length, notes, dropped: out.droppedPoints };
		},
		"MetricPoint.labels": (n) => {
			const { out, notes } = through("metrics", {
				taskId: TASK,
				points: [
					point({ labels: Object.fromEntries(many(n, (i) => [`k${i}`, "v"])) }),
					point({ labels: { ok: "1" } }),
				],
			});
			const first = out.points.length === 2 ? out.points[0] : undefined;
			return {
				kept: first === undefined ? 0 : Object.keys(first.labels).length,
				notes,
				dropped: out.droppedPoints,
			};
		},
		"ActionBatch.events": (n) => {
			const { out, notes } = through("actions", {
				taskId: TASK,
				events: many(n, () => startEvent({ name: "n" })),
			});
			return { kept: out.events.length, notes };
		},
		"ActionStart.fields": (n) => {
			const { out, notes } = through("actions", {
				taskId: TASK,
				events: [startEvent({ name: "n", fields: fieldsOf(n) })],
			});
			return { kept: startOf(out.events[0])?.fields.length ?? -1, notes };
		},
		"ActionEnd.fields": (n) => {
			const { out, notes } = through("actions", {
				taskId: TASK,
				events: [endEvent({ fields: fieldsOf(n) })],
			});
			return { kept: endOf(out.events[0])?.fields.length ?? -1, notes };
		},
		"ActionMark.fields": (n) => {
			const { out, notes } = through("actions", {
				taskId: TASK,
				events: [markEvent({ name: "n", fields: fieldsOf(n) })],
			});
			return { kept: markOf(out.events[0])?.fields.length ?? -1, notes };
		},
		"HostSnapshot.disks": (n) => {
			const { out, notes } = through("hostSnapshot", {
				disks: many(n, (i) => ({ mountPoint: `/m${i}`, device: `/dev/d${i}`, fsType: "ext4" })),
			});
			return { kept: out.disks.length, notes };
		},
		"HostSnapshot.tasks": (n) => {
			const { out, notes } = through("hostSnapshot", {
				tasks: many(n, (i) => ({
					taskId: `${TASK.slice(0, 24)}${String(i).padStart(12, "0")}`,
					attempt: 1,
				})),
			});
			return { kept: out.tasks.length, notes };
		},
		"HostSnapshot.problems": (n) => {
			const { out, notes } = through("hostSnapshot", {
				problems: many(n, (i) => ({ text: `p${i}` })),
			});
			return { kept: out.problems.length, notes };
		},
	} as const satisfies Record<AggregateKey, (n: number) => Counted>;

	const entries = Object.entries(AGGREGATE_LIMITS) as Array<
		[AggregateKey, (typeof AGGREGATE_LIMITS)[AggregateKey]]
	>;

	it("检查的列表和登记的列表一一对应", () => {
		expect(Object.keys(COUNTS).sort()).toEqual(Object.keys(AGGREGATE_LIMITS).sort());
		expect(AGGREGATE_LIMITS["Hello.running_tasks"].max).toBe(RUNNING_TASKS_MAX);
	});

	describe.each(entries)("%s", (key, limit) => {
		const count = COUNTS[key] as (n: number) => Counted;

		it("刚好等于个数上限的全部留下，不报告", () => {
			const { kept, notes, dropped } = count(limit.max);
			expect(kept).toBe(limit.max);
			expect(notes.size).toBe(0);
			expect(dropped ?? 0n).toBe(0n);
		});

		it("多一个的按登记的方式处理并报告个数", () => {
			const { kept, notes, dropped } = count(limit.max + 1);
			expect(notes.get(key)).toBe(1);
			if (limit.over === "keepFirst") {
				expect(kept).toBe(limit.max);
				if (key === "MetricBatch.points") expect(dropped).toBe(1n);
			} else {
				expect(kept).toBe(0);
				expect(dropped).toBe(1n);
			}
		});
	});
});

describe("数字字段", () => {
	it("按上限算的数字字段只有丢点计数，超过的按上限算", () => {
		const bounded = Object.entries(NUMERIC_FIELDS)
			.filter(([, disposition]) => disposition.kind === "bounded")
			.map(([key]) => key);
		expect(bounded).toEqual(["MetricBatch.dropped_points"]);
		const { out } = through("metrics", { taskId: TASK, droppedPoints: 2n ** 63n });
		expect(out.droppedPoints).toBe(BigInt(DROPPED_POINTS_MAX));
	});
});

/** 懒生成的很长的数组：只有被读到的下标才会生成元素，统计被读了几次。 */
function virtualList<T>(
	length: number,
	make: (index: number) => T,
): { list: T[]; reads: () => number } {
	let reads = 0;
	const list = new Proxy(new Array<T>(length), {
		get(target, prop, receiver) {
			if (typeof prop === "string" && /^\d+$/.test(prop)) {
				const index = Number(prop);
				if (index >= length) return undefined;
				reads++;
				return make(index);
			}
			return Reflect.get(target, prop, receiver);
		},
		has(target, prop) {
			if (typeof prop === "string" && /^\d+$/.test(prop)) return Number(prop) < length;
			return Reflect.has(target, prop);
		},
	});
	return { list, reads: () => reads };
}

describe("个数超过上限的列表只处理上限以内的部分", () => {
	const HUGE = 200_000;

	it.each([
		["开始", "ActionStart.fields", { case: "start", value: { id: 1n, name: "n" } }],
		["结束", "ActionEnd.fields", { case: "end", value: { id: 1n } }],
		["标记", "ActionMark.fields", { case: "mark", value: { id: 1n, name: "n" } }],
	] as const)("动作%s的字段太多时，只读前面允许的个数", (_, key, kind) => {
		const virtual = virtualList(HUGE, (i) =>
			create(ActionFieldSchema, { key: `k${i}`, value: "v" }),
		);
		const message = create(AgentMessageSchema, {
			body: { case: "actions", value: { taskId: TASK, events: [{ timeUnixMs: 1n, kind }] } },
		});
		if (message.body.case !== "actions") throw new Error("不是 actions");
		const event = message.body.value.events[0];
		if (event === undefined) throw new Error("事件不对");
		(event.kind.value as { fields: ActionField[] }).fields = virtual.list;

		const notes = new Map<string, number>();
		const stored = storable(message, (list) => {
			for (const note of list) notes.set(note.field, note.count);
		});
		if (stored.body.case !== "actions") throw new Error("不是 actions");
		const out = stored.body.value.events[0]?.kind.value as { fields: ActionField[] } | undefined;
		expect(out?.fields).toHaveLength(ACTION_LIMITS.fields);
		expect(virtual.reads()).toBeLessThanOrEqual(ACTION_LIMITS.fields);
		expect(notes.get(key)).toBe(HUGE - ACTION_LIMITS.fields);
	});

	it("指标点的标签太多时，在第一个多出的键处停下：不读后面的键和值，点整个不要", () => {
		const names = Array.from({ length: HUGE }, (_, i) => `k${i}`);
		const reads = { keys: 0, values: 0 };
		const labels = new Proxy({} as Record<string, string>, {
			ownKeys: () => names,
			getOwnPropertyDescriptor(_, prop) {
				if (typeof prop === "string") reads.keys++;
				return { configurable: true, enumerable: true, writable: true, value: "v" };
			},
			get(_, prop) {
				if (typeof prop === "string") reads.values++;
				return "v";
			},
		});
		const message = create(AgentMessageSchema, {
			body: {
				case: "metrics",
				value: { taskId: TASK, points: [point({}), point({}), point({})] },
			},
		});
		if (message.body.case !== "metrics") throw new Error("不是 metrics");
		const [first, second] = message.body.value.points;
		if (first === undefined || second === undefined) throw new Error("点不对");
		second.labels = labels;

		const notes = new Map<string, number>();
		const stored = storable(message, (list) => {
			for (const note of list) notes.set(note.field, note.count);
		});
		if (stored.body.case !== "metrics") throw new Error("不是 metrics");
		expect(stored.body.value.points).toHaveLength(2);
		expect(stored.body.value.droppedPoints).toBe(1n);
		expect(notes.get("MetricPoint.labels")).toBe(1);
		expect(reads.values).toBeLessThanOrEqual(MAX_LABEL_KEYS);
		expect(reads.keys).toBeLessThanOrEqual(MAX_LABEL_KEYS + 1);
	});

	it("标签值太长的点整个不要，同一个点后面的标签不再处理", () => {
		const names = Array.from({ length: MAX_LABEL_KEYS }, (_, i) => `k${i}`);
		const values: string[] = [];
		const labels = new Proxy({} as Record<string, string>, {
			ownKeys: () => names,
			getOwnPropertyDescriptor: () => ({
				configurable: true,
				enumerable: true,
				writable: true,
				value: "v",
			}),
			get(_, prop) {
				const index = names.indexOf(String(prop));
				values.push(String(prop));
				return index === 0 ? "v".repeat(quotaOf("MetricPoint.labels.value") + 1) : "v";
			},
		});
		const message = create(AgentMessageSchema, {
			body: { case: "metrics", value: { taskId: TASK, points: [point({}), point({})] } },
		});
		if (message.body.case !== "metrics") throw new Error("不是 metrics");
		const second = message.body.value.points[1];
		if (second === undefined) throw new Error("点不对");
		second.labels = labels;

		const stored = storable(message);
		if (stored.body.case !== "metrics") throw new Error("不是 metrics");
		expect(stored.body.value.points).toHaveLength(1);
		expect(stored.body.value.droppedPoints).toBe(1n);
		expect(values).toEqual(["k0"]);
	});
});
