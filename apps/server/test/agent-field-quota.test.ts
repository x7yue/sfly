// Agent 发来的标识、文字和列表有大小限制：超过的被清空、截断或不收，正常大小的原样通过。
import { create } from "@bufbuild/protobuf";
import {
	type AgentMessage,
	AgentMessageSchema,
	LogLevel,
	LogSource,
	TaskStatus,
} from "@sfly/proto";
import { logsApi, metricsApi } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WriteMasking } from "../src/engine/write-masking.js";
import {
	AGGREGATE_LIMITS,
	DROPPED_POINTS_MAX,
	LOG_BATCH_TEXT_BYTES,
	limitOf,
	quotaOf,
	runningTasksLimit,
	SLOTS_CEILING,
} from "../src/gateway/field-quota.js";
import { type ClampNote, droppedLines, storable } from "../src/gateway/storable.js";
import { currentHold } from "../src/util/mutex.js";
import { ApiClient } from "./support/api-client.js";
import { captureOutput } from "./support/capture-output.js";
import { ErrorKind, FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Body = NonNullable<AgentMessage["body"]["case"]>;
type Init = Parameters<typeof create<typeof AgentMessageSchema>>[1];

function through<C extends Body>(
	body: Init,
	expected: C,
	onClamp?: (notes: ClampNote[]) => void,
): Extract<AgentMessage["body"], { case: C }>["value"] {
	const out = storable(create(AgentMessageSchema, body), onClamp);
	if (out.body.case !== expected) throw new Error(`不是 ${expected}`);
	return out.body.value as never;
}

const hello = (value: object) => through({ body: { case: "hello", value } } as Init, "hello");
const result = (value: object) => through({ body: { case: "result", value } } as Init, "result");
const logs = (value: object) => through({ body: { case: "logs", value } } as Init, "logs");
const metrics = (value: object) => through({ body: { case: "metrics", value } } as Init, "metrics");
const actions = (value: object) => through({ body: { case: "actions", value } } as Init, "actions");

const TASK = "11111111-1111-4111-8111-111111111111";

const over = (max: number, unit = "a") => unit.repeat(Math.ceil((max + 1) / unit.length) + 1);

describe("握手里的标识和文字", () => {
	it("正常的握手原样通过", () => {
		const body = {
			case: "hello",
			value: {
				name: "agent-a",
				agentVersion: "1.2.3",
				os: "linux",
				arch: "x86_64",
				slots: 4,
				capabilities: [{ name: "files", version: 1 }],
				runningTasks: [{ taskId: TASK, attempt: 1 }],
			},
		} as Init;
		const message = create(AgentMessageSchema, body);
		expect(storable(message)).toBe(message);
	});

	it.each([
		["agentVersion", "Hello.agent_version"],
		["os", "Hello.os"],
		["arch", "Hello.arch"],
	] as const)("太长的 %s 换成空串", (field, key) => {
		expect(hello({ [field]: over(quotaOf(key)) })[field]).toBe("");
		expect(hello({ [field]: "linux" })[field]).toBe("linux");
	});

	it("太长的能力名换成空串，过大的并发数原值保留", () => {
		const out = hello({
			slots: SLOTS_CEILING * 3,
			capabilities: [{ name: over(quotaOf("Capability.name")), version: 2 }],
		});
		expect(out.capabilities[0]?.name).toBe("");
		expect(out.capabilities[0]?.version).toBe(2);
		expect(out.slots).toBe(SLOTS_CEILING * 3);
		expect(hello({ slots: 0xffff_ffff }).slots).toBe(0xffff_ffff);
	});

	it("太长的名称原样留给网关拒绝", () => {
		const name = over(quotaOf("Hello.name"));
		expect(hello({ name }).name).toBe(name);
	});

	it("太长的对外地址换成空串，太长的监听失败原因截断", () => {
		const out = hello({
			peer: {
				port: 1,
				publicAddress: over(quotaOf("PeerEndpoint.public_address")),
				listenError: over(quotaOf("PeerEndpoint.listen_error"), "错"),
			},
		});
		expect(out.peer?.publicAddress).toBe("");
		expect(out.peer?.listenError.endsWith("…")).toBe(true);
		expect(out.peer?.listenError.length).toBeLessThan(quotaOf("PeerEndpoint.listen_error"));
	});

	it("超过个数上限的能力、已安装包、开发版包只留前面的", () => {
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ name: `p${i}`, version: "1" }));
		const out = hello({
			capabilities: Array.from({ length: limitOf("Hello.capabilities") + 5 }, (_, i) => ({
				name: `c${i}`,
				version: 1,
			})),
			installedPackages: many(limitOf("Hello.installed_packages") + 5),
			devPackages: Array.from({ length: limitOf("Hello.dev_packages") + 5 }, (_, i) => ({
				name: `d${i}`,
				source: "",
				metadataJson: "",
			})),
		});
		expect(out.capabilities).toHaveLength(limitOf("Hello.capabilities"));
		expect(out.capabilities[0]?.name).toBe("c0");
		expect(out.installedPackages).toHaveLength(limitOf("Hello.installed_packages"));
		expect(out.devPackages).toHaveLength(limitOf("Hello.dev_packages"));
	});

	it("运行中的任务过多时只留允许的个数", () => {
		const tasks = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ taskId: `${TASK}`, attempt: i }));
		const small = hello({ slots: 4, runningTasks: tasks(runningTasksLimit(4) + 3) });
		expect(small.runningTasks).toHaveLength(runningTasksLimit(4));
		const large = hello({
			slots: SLOTS_CEILING,
			runningTasks: tasks(runningTasksLimit(SLOTS_CEILING) + 3),
		});
		expect(large.runningTasks).toHaveLength(runningTasksLimit(SLOTS_CEILING));
		expect(runningTasksLimit(SLOTS_CEILING)).toBeGreaterThan(runningTasksLimit(4));
		// 并发数比折算的上界还大时，个数上限按折算后的算，并发数本身不变。
		const huge = hello({
			slots: SLOTS_CEILING * 3,
			runningTasks: tasks(runningTasksLimit(SLOTS_CEILING * 3) + 3),
		});
		expect(huge.runningTasks).toHaveLength(runningTasksLimit(SLOTS_CEILING));
		expect(huge.slots).toBe(SLOTS_CEILING * 3);
	});

	it("运行中的任务的任务 ID 太长时换成空串", () => {
		const out = hello({
			runningTasks: [{ taskId: over(quotaOf("RunningTask.task_id")), attempt: 1 }],
		});
		expect(out.runningTasks[0]?.taskId).toBe("");
		expect(out.runningTasks[0]?.attempt).toBe(1);
	});

	it("太大的开发版元信息记成空，正常的保留", () => {
		const big = `{"k":"${"x".repeat(quotaOf("DevPackage.metadata_json"))}"}`;
		const out = hello({
			devPackages: [
				{ name: "dev-a", source: "/src/a", metadataJson: big },
				{ name: "dev-b", source: "/src/b", metadataJson: '{"ok":true}' },
			],
		});
		expect(out.devPackages.map((p) => p.metadataJson)).toEqual(["", '{"ok":true}']);
	});

	it("节点包的文字合起来太多时，后面的包不要", () => {
		const third = Math.floor(quotaOf("DevPackage.metadata_json") / 3);
		const words = Array.from({ length: Math.floor(third / 2000) }, () => "y".repeat(2000));
		const piece = JSON.stringify({ k: words });
		const out = hello({
			devPackages: Array.from({ length: 6 }, (_, i) => ({
				name: `dev${i}`,
				source: "",
				metadataJson: piece,
			})),
		});
		expect(out.devPackages.length).toBeGreaterThan(0);
		expect(out.devPackages.length).toBeLessThan(6);
		expect(out.devPackages[0]?.name).toBe("dev0");
	});

	it("握手里的 NUL 仍然换成替换字符", () => {
		const out = hello({ os: "linux\u0000", capabilities: [{ name: "f\u0000", version: 1 }] });
		expect(out.os).toBe("linux�");
		expect(out.capabilities[0]?.name).toBe("f�");
	});
});

describe("任务结果和进度", () => {
	it("太长的失败信息留开头和结尾，中间换成说明", () => {
		const max = quotaOf("TaskError.message");
		const message = `HEAD${"m".repeat(max * 2)}TAIL`;
		const out = result({
			taskId: TASK,
			status: TaskStatus.FAILED,
			error: { message, location: "mod.fn 第 1 行" },
		});
		const text = out.error?.message ?? "";
		expect(text.startsWith("HEAD")).toBe(true);
		expect(text.endsWith("TAIL")).toBe(true);
		expect(text).toContain("中间一部分没有保留");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(max);
		expect(out.error?.location).toBe("mod.fn 第 1 行");
	});

	it("太长的出错位置截断", () => {
		const out = result({
			taskId: TASK,
			status: TaskStatus.FAILED,
			error: { message: "boom", location: over(quotaOf("TaskError.location")) },
		});
		expect(out.error?.location.endsWith("…")).toBe(true);
		expect(Buffer.byteLength(out.error?.location ?? "")).toBeLessThanOrEqual(
			quotaOf("TaskError.location"),
		);
	});

	it("失败的结果不带输出", () => {
		const out = result({ taskId: TASK, status: TaskStatus.FAILED, outputsJson: '{"a":1}' });
		expect(out.outputsJson).toBe("");
	});

	it("太大的成功输出原样留给输出大小检查，正常的成功输出照常处理", () => {
		const big = `{"v":"${"o".repeat(quotaOf("TaskResult.outputs_json"))}\\u0000"}`;
		expect(result({ taskId: TASK, status: TaskStatus.SUCCESS, outputsJson: big }).outputsJson).toBe(
			big,
		);
		const small = '{"v":"a\\u0000b"}';
		expect(
			result({ taskId: TASK, status: TaskStatus.SUCCESS, outputsJson: small }).outputsJson,
		).toBe('{"v":"a�b"}');
	});

	it("太长的任务 ID 换成空串", () => {
		const out = result({
			taskId: over(quotaOf("TaskResult.task_id")),
			status: TaskStatus.SUCCESS,
			outputsJson: "{}",
		});
		expect(out.taskId).toBe("");
	});

	it("太长的进度说明截断", () => {
		const out = through(
			{
				body: {
					case: "progress",
					value: { taskId: TASK, current: 1, message: over(quotaOf("Progress.message"), "步") },
				},
			} as Init,
			"progress",
		);
		expect(out.message.endsWith("…")).toBe(true);
		expect(Buffer.byteLength(out.message)).toBeLessThanOrEqual(quotaOf("Progress.message"));
	});
});

describe("日志批次", () => {
	const line = (seq: number, text: string, extra: object = {}) => ({
		seq: BigInt(seq),
		text,
		...extra,
	});

	it("太长的一行截断并加说明，这一行的上下文不要", () => {
		const out = logs({
			taskId: TASK,
			lines: [
				line(1, over(quotaOf("LogLine.text")), { before: "前", after: "后" }),
				line(2, "正常", { before: "前", after: "后" }),
			],
		});
		expect(out.lines[0]?.text).toContain("这一行太长");
		expect(Buffer.byteLength(out.lines[0]?.text ?? "")).toBeLessThanOrEqual(
			quotaOf("LogLine.text"),
		);
		expect([out.lines[0]?.before, out.lines[0]?.after]).toEqual(["", ""]);
		expect(out.lines[1]).toMatchObject({ text: "正常", before: "前", after: "后" });
	});

	it("太长的上文和下文当作没有，正文照常保留", () => {
		const out = logs({
			taskId: TASK,
			lines: [
				line(1, "正文", {
					before: over(quotaOf("LogLine.before")),
					after: over(quotaOf("LogLine.after")),
				}),
			],
		});
		expect(out.lines[0]).toMatchObject({ text: "正文", before: "", after: "" });
	});

	it("超过行数上限的行不要，并能查到不要了几行", () => {
		const total = limitOf("LogBatch.lines") + 7;
		const out = logs({
			taskId: TASK,
			lines: Array.from({ length: total }, (_, i) => line(i + 1, "x")),
		});
		expect(out.lines).toHaveLength(limitOf("LogBatch.lines"));
		expect(droppedLines(out)).toBe(7);
		const ok = logs({ taskId: TASK, lines: [line(1, "x")] });
		expect(droppedLines(ok)).toBe(0);
	});

	it("整批的正文合起来太大时，放不下的行和后面的不要", () => {
		const each = quotaOf("LogLine.text");
		const count = Math.ceil(LOG_BATCH_TEXT_BYTES / each) + 2;
		const out = logs({
			taskId: TASK,
			lines: Array.from({ length: count }, (_, i) => line(i + 1, "l".repeat(each))),
		});
		expect(out.lines.length).toBeGreaterThan(0);
		expect(out.lines.length).toBeLessThan(count);
		expect(droppedLines(out)).toBe(count - out.lines.length);
	});

	it("日志里的 NUL 原样保留", () => {
		const out = logs({ taskId: TASK, lines: [line(1, "a\u0000b")] });
		expect(out.lines[0]?.text).toBe("a\u0000b");
	});
});

describe("指标批次", () => {
	const point = (labels: Record<string, string>, name = "tps") => ({
		name,
		labels,
		timeUnixS: 1n,
		value: 1,
		min: 1,
		max: 1,
	});

	it("标签个数超过上限的点整个不要，并计入丢点数", () => {
		const out = metrics({
			taskId: TASK,
			droppedPoints: 2n,
			points: [
				point({ a: "1" }),
				point(
					Object.fromEntries(
						Array.from({ length: limitOf("MetricPoint.labels") + 1 }, (_, i) => [`k${i}`, "v"]),
					),
				),
			],
		});
		expect(out.points).toHaveLength(1);
		expect(out.points[0]?.labels).toEqual({ a: "1" });
		expect(out.droppedPoints).toBe(3n);
	});

	it("超过点数上限的点不要，并计入丢点数", () => {
		const total = limitOf("MetricBatch.points") + 4;
		const out = metrics({
			taskId: TASK,
			points: Array.from({ length: total }, () => point({})),
		});
		expect(out.points).toHaveLength(limitOf("MetricBatch.points"));
		expect(out.droppedPoints).toBe(4n);
	});

	it("太长的指标名和标签键换成空串，标签值太长的点不要并计入丢点数", () => {
		const out = metrics({
			taskId: TASK,
			points: [
				point(
					{ [over(quotaOf("MetricPoint.labels.key"))]: "v" },
					over(quotaOf("MetricPoint.name")),
				),
				point({ host: over(quotaOf("MetricPoint.labels.value")) }),
				point({ host: "ok" }),
			],
		});
		expect(out.points.map((p) => p.name)).toEqual(["", "tps"]);
		expect(Object.keys(out.points[0]?.labels ?? {})).toEqual([""]);
		expect(out.points[1]?.labels).toEqual({ host: "ok" });
		expect(out.droppedPoints).toBe(1n);
	});

	it("丢点数很大时按上限算", () => {
		const out = metrics({ taskId: TASK, droppedPoints: 2n ** 63n, points: [] });
		expect(out.droppedPoints).toBe(BigInt(DROPPED_POINTS_MAX));
	});

	it("标签里的 NUL 仍然换成替换字符", () => {
		const out = metrics({ taskId: TASK, points: [point({ host: "db\u0000" })] });
		expect(out.points[0]?.labels).toEqual({ host: "db�" });
	});
});

describe("动作批次、通知和摘要", () => {
	const fields = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, value: "v" }));
	const start = (value: object) => ({
		timeUnixMs: 1n,
		kind: { case: "start", value: { id: 1n, ...value } },
	});

	it("字段个数超过上限的只留前面的，太长的名称和字段值截断", () => {
		const out = actions({
			taskId: TASK,
			events: [
				start({
					name: over(quotaOf("ActionStart.name")),
					fields: [...fields(limitOf("ActionStart.fields") + 3)],
				}),
				{
					timeUnixMs: 2n,
					kind: {
						case: "end",
						value: {
							id: 1n,
							reason: over(quotaOf("ActionEnd.reason")),
							fields: [{ key: "k", value: over(quotaOf("ActionField.value")) }],
						},
					},
				},
			],
		});
		const [first, second] = out.events;
		if (first?.kind.case !== "start" || second?.kind.case !== "end")
			throw new Error("事件类型不对");
		expect(first.kind.value.name.endsWith("…")).toBe(true);
		expect(first.kind.value.fields.map((f) => f.key)).toEqual(
			fields(limitOf("ActionStart.fields")).map((f) => f.key),
		);
		expect(second.kind.value.reason?.endsWith("…")).toBe(true);
		expect(second.kind.value.fields[0]?.value.endsWith("…")).toBe(true);
	});

	it("事件个数超过上限的只留前面的", () => {
		const out = actions({
			taskId: TASK,
			events: Array.from({ length: limitOf("ActionBatch.events") + 2 }, () => start({ name: "n" })),
		});
		expect(out.events).toHaveLength(limitOf("ActionBatch.events"));
	});

	it("太大的通知和动作摘要内容记成空", () => {
		const notification = through(
			{
				body: {
					case: "notification",
					value: { taskId: TASK, eventJson: over(quotaOf("Notification.event_json")) },
				},
			} as Init,
			"notification",
		);
		expect(notification.eventJson).toBe("");
		const summary = through(
			{
				body: {
					case: "actionSummary",
					value: { taskId: TASK, eventJson: over(quotaOf("ActionSummary.event_json")) },
				},
			} as Init,
			"actionSummary",
		);
		expect(summary.eventJson).toBe("");
		const fine = through(
			{
				body: { case: "actionSummary", value: { taskId: TASK, eventJson: '{"total":1}' } },
			} as Init,
			"actionSummary",
		);
		expect(fine.eventJson).toBe('{"total":1}');
	});
});

describe("安装状态和心跳", () => {
	it("太长的包名、版本、任务 ID 换成空串，输出不处理", () => {
		const out = through(
			{
				body: {
					case: "install",
					value: {
						package: over(quotaOf("InstallStatus.package")),
						version: over(quotaOf("InstallStatus.version")),
						taskId: over(quotaOf("InstallStatus.task_id")),
						output: over(1 << 20),
						installedPackages: [{ name: over(quotaOf("InstalledPackage.name")), version: "1" }],
					},
				},
			} as Init,
			"install",
		);
		expect([out.package, out.version, out.taskId]).toEqual(["", "", ""]);
		expect(out.installedPackages[0]?.name).toBe("");
		expect(out.output.length).toBeGreaterThan(1 << 20);
	});

	it("心跳里运行中的任务只留允许的最大个数，太长的更新原因截断", () => {
		const out = through(
			{
				body: {
					case: "heartbeat",
					value: {
						runningTasks: Array.from(
							{ length: AGGREGATE_LIMITS["Heartbeat.running_tasks"].max + 3 },
							() => ({
								taskId: TASK,
								attempt: 1,
							}),
						),
						update: { reason: over(quotaOf("AgentUpdate.reason"), "因") },
					},
				},
			} as Init,
			"heartbeat",
		);
		expect(out.runningTasks).toHaveLength(AGGREGATE_LIMITS["Heartbeat.running_tasks"].max);
		expect(out.update?.reason.endsWith("…")).toBe(true);
	});

	it("启动通知里太长的任务 ID 换成空串", () => {
		const out = through(
			{
				body: {
					case: "started",
					value: { taskId: over(quotaOf("TaskStarted.task_id")), attempt: 1 },
				},
			} as Init,
			"started",
		);
		expect(out.taskId).toBe("");
	});
});

describe("被限制的字段会报告", () => {
	it("有字段被限制时报告字段和次数，没有时不报告", () => {
		const seen: ClampNote[][] = [];
		hello({ os: over(quotaOf("Hello.os")) });
		through(
			{ body: { case: "hello", value: { os: over(quotaOf("Hello.os")) } } } as Init,
			"hello",
			(notes) => seen.push(notes),
		);
		through({ body: { case: "hello", value: { os: "linux" } } } as Init, "hello", (notes) =>
			seen.push(notes),
		);
		expect(seen).toEqual([[{ field: "Hello.os", count: 1 }]]);
	});
});

describe("经过控制面的字段上限", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await publishPackage(cp, "bench", "1.0.0", {
			load: {
				outputs: [],
				metrics: [{ name: "conn_tps", unit: "req/s", kind: "gauge", labels: ["host"] }],
			},
		});
	});

	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const connect = async () => {
		const agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", slots: 4 },
			{ clock: cp.clock },
		);
		agents.push(agent);
		return agent;
	};

	it("太长的失败信息保留开头和结尾，任务照常失败", async () => {
		const agent = await connect();
		const orchestration = {
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: "a", kind: "package", package: "stub", node: "echo" },
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			packages: { stub: "1.0.0" },
		};
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		const a = await agent.nextAssign();
		const max = quotaOf("TaskError.message");
		await agent.fail(a, `HEAD${"m".repeat(max)}TAIL`, ErrorKind.NODE_ERROR);

		const node = await api.node(runId, "a");
		expect(node.error?.kind).toBe("node_error");
		expect(node.error?.message.startsWith("HEAD")).toBe(true);
		expect(node.error?.message.endsWith("TAIL")).toBe(true);
		expect(node.error?.message).toContain("中间一部分没有保留");
		expect((await api.run(runId)).status).toBe("failed");
		expect(agent.ended).toBe(false);
	});

	it("太长的失败信息和出错位置写下时，每个字段各自只处理留下的部分", async () => {
		const agent = await connect();
		const seen: Array<{ bytes: number; text: string; held: boolean }> = [];
		const original = WriteMasking.prototype.text;
		const spy = vi.spyOn(WriteMasking.prototype, "text").mockImplementation(function (
			this: WriteMasking,
			...args: Parameters<WriteMasking["text"]>
		) {
			const text = args[2] ?? "";
			seen.push({
				bytes: Buffer.byteLength(text),
				text: text.slice(0, 5),
				held: currentHold.getStore()?.open === true,
			});
			return original.apply(this, args);
		});
		const messageMax = quotaOf("TaskError.message");
		const locationMax = quotaOf("TaskError.location");
		try {
			const runId = await api.triggerOk(
				await api.orchestrationWith({
					default_agent: "agent-a",
					nodes: [
						{ id: "entry", kind: "entry", params: [] },
						{ id: "a", kind: "package", package: "stub", node: "echo" },
					],
					edges: [{ from: "entry", to: "a", kind: "chain" }],
					packages: { stub: "1.0.0" },
				}),
			);
			const a = await agent.nextAssign();
			// 开头结尾各留一段；中间有替换后变长的字符（NUL 换成替换字符）和多字节字符。
			const wide = `${"\u0000".repeat(messageMax)}${"😀".repeat(messageMax)}`;
			// 位置的上限比失败信息的小得多：替换后变长的字符也不能让它超过自己的上限。
			const where = `LOC:${"\u0000".repeat(locationMax)}${"你".repeat(locationMax)}`;
			await agent.fail(a, `HEAD${wide}TAIL`, ErrorKind.NODE_ERROR, undefined, where);
			expect((await api.run(runId)).status).toBe("failed");
		} finally {
			spy.mockRestore();
		}
		const held = seen.filter((s) => s.held);
		const ofMessage = held.filter((s) => s.text.startsWith("HEAD"));
		const ofLocation = held.filter((s) => s.text.startsWith("LOC:"));
		expect(ofMessage.length).toBeGreaterThan(0);
		expect(ofLocation.length).toBeGreaterThan(0);
		for (const call of ofMessage) expect(call.bytes).toBeLessThanOrEqual(messageMax);
		for (const call of ofLocation) expect(call.bytes).toBeLessThanOrEqual(locationMax);
		expect(agent.ended).toBe(false);
	});

	it("一批日志多到收不下时只收前面的行，后面接一行不含内容的说明", async () => {
		const agent = await connect();
		const orchestration = {
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: "a", kind: "package", package: "stub", node: "echo" },
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			packages: { stub: "1.0.0" },
		};
		await api.triggerOk(await api.orchestrationWith(orchestration));
		const task = await agent.nextAssign();
		const max = limitOf("LogBatch.lines");
		const batch = {
			taskId: task.taskId,
			attempt: task.attempt,
			lines: Array.from({ length: 5 * max }, (_, i) => ({
				seq: BigInt(i + 1),
				timeUnixMs: BigInt(Date.UTC(2026, 0, 1)),
				source: LogSource.STDOUT,
				level: LogLevel.INFO,
				text: `line-${i + 1}`,
			})),
		};
		agent.send({ case: "logs", value: batch });
		agent.send({ case: "logs", value: batch });
		await agent.sync();

		const page = async (query: string) =>
			logsApi.page.response.parse(
				await (await cp.fetch(`/tasks/${task.taskId}/logs?${query}`)).json(),
			).lines;
		const system = await page("source=system");
		expect(system.map((l) => [l.seq, l.level])).toEqual([[max + 1, "warn"]]);
		expect(system[0]?.text).not.toContain("line-");
		const latest = await page(`limit=${max}`);
		expect(latest.at(-1)?.seq).toBe(max + 1);
		expect(latest.at(-2)).toMatchObject({ seq: max, source: "stdout", text: `line-${max}` });
		await agent.succeed(task);
		expect(agent.ended).toBe(false);
	});

	it("标签个数超过上限的指标点被丢弃并计入丢点数", async () => {
		const agent = await connect();
		const orchestration = {
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "load", kind: "package", package: "bench", node: "load" },
			],
			edges: [{ from: "entry", to: "load", kind: "chain" }],
			packages: { bench: "1.0.0" },
		};
		const runId = await api.triggerOk(await api.orchestrationWith(orchestration));
		const task = await agent.nextAssign();
		const labels = Object.fromEntries(
			Array.from({ length: limitOf("MetricPoint.labels") + 1 }, (_, i) => [`k${i}`, "v"]),
		);
		const base = {
			timeUnixS: BigInt(Math.floor(cp.clock.now().getTime() / 1000)),
			value: 1,
			min: 1,
			max: 1,
		};
		agent.metrics(task, [
			{ name: "conn_tps", labels: { host: "db1" }, ...base },
			{ name: "conn_tps", labels, ...base },
			{
				name: "conn_tps",
				labels: { host: "h".repeat(quotaOf("MetricPoint.labels.value") + 1) },
				...base,
			},
		]);
		await agent.succeed(task);

		const summary = metricsApi.summary.response.parse(
			await (await cp.fetch(`/runs/${runId}/metrics/summary`)).json(),
		);
		const [only] = summary.tasks;
		expect(only?.metrics.map((m) => [m.name, m.labels, m.points])).toEqual([
			["conn_tps", { host: "db1" }, 1],
		]);
		expect(only?.dropped_points).toBe(2);
		expect(agent.ended).toBe(false);
	});
});

describe("列表超过上限时控制面的日志", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let output: ReturnType<typeof captureOutput>;

	beforeEach(async () => {
		output = captureOutput();
		cp = await startTestControlPlane({ logger: true });
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
	});

	afterEach(async () => {
		output.restore();
		await agent.disconnect();
		await cp.close();
	});

	const notes = () => output.lines().filter((line) => line.includes("Agent agent-a："));

	it("动作字段、指标标签或运行中的任务太多时，每条消息写一行说明，不带键、值和任务编号", async () => {
		await api.triggerOk(
			await api.orchestrationWith({
				default_agent: "agent-a",
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{ id: "a", kind: "package", package: "stub", node: "echo" },
				],
				edges: [{ from: "entry", to: "a", kind: "chain" }],
				packages: { stub: "1.0.0" },
			}),
		);
		const task = await agent.nextAssign();
		const at = cp.clock.now().getTime();
		const fields = Object.fromEntries(
			Array.from({ length: limitOf("ActionStart.fields") + 1 }, (_, i) => [
				`hidden-key-${i}`,
				`hidden-value-${i}`,
			]),
		);
		const overFields = () => [
			agent.actionStart(1, "login", at, { fields }),
			agent.actionMark(2, "mark", at, { fields }),
		];
		agent.actions(task, overFields());
		agent.metrics(task, [
			{
				name: "conn_tps",
				labels: Object.fromEntries(
					Array.from({ length: limitOf("MetricPoint.labels") + 1 }, (_, i) => [
						`hidden-key-${i}`,
						"hidden-value",
					]),
				),
				timeUnixS: BigInt(Math.floor(at / 1000)),
				value: 1,
				min: 1,
				max: 1,
			},
		]);
		await agent.heartbeat(Array.from({ length: runningTasksLimit(4) + 1 }, () => task));

		expect(notes()).toEqual([
			"sfly: 项目 default 的 Agent agent-a：动作字段超过上限，多出的已丢弃",
			"sfly: 项目 default 的 Agent agent-a：指标点的标签个数超过上限，这些点已丢弃",
			"sfly: 项目 default 的 Agent agent-a：上报的运行中的任务超过上限，多出的当作没有上报",
		]);
		expect(output.text()).not.toContain("hidden");
		expect(output.text()).not.toContain(task.taskId);

		agent.actions(task, overFields());
		await agent.sync();
		expect(notes()).toHaveLength(3);
		(cp.clock as ManualClock).advance(10_000);
		agent.actions(task, overFields());
		await agent.sync();
		expect(notes().at(-1)).toBe(
			"sfly: 项目 default 的 Agent agent-a：动作字段超过上限，多出的已丢弃（之前还有 1 次没有写）",
		);
		expect(agent.ended).toBe(false);
	});

	it("握手时运行中的任务太多：写一行说明，不带任务编号", async () => {
		const tasks = Array.from({ length: runningTasksLimit(4) + 1 }, (_, i) => ({
			taskId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
			attempt: 1,
		}));
		const other = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-b", slots: 4, runningTasks: tasks },
			{ clock: cp.clock },
		);
		try {
			expect(output.lines().filter((line) => line.includes("Agent agent-b："))).toEqual([
				"sfly: 项目 default 的 Agent agent-b：上报的运行中的任务超过上限，多出的当作没有上报",
			]);
			expect(output.text()).not.toContain("00000000-0000-4000");
		} finally {
			await other.disconnect();
		}
	});
});
