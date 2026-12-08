import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type DescMessage, ScalarType } from "@bufbuild/protobuf";
import { AgentMessageSchema, ServerMessageSchema } from "@sfly/proto";
import { ACTION_LIMITS, MAX_LABEL_KEYS, utf8Length } from "@sfly/schema";
import { describe, expect, it, vi } from "vitest";
import {
	AGGREGATE_LIMITS,
	clipBytes,
	clipEnds,
	FIELD_QUOTAS,
	LOG_BATCH_TEXT_BYTES,
	limitOf,
	limitRunningTasks,
	NUMERIC_FIELDS,
	quotaOf,
	RUNNING_TASKS_MAX,
	runningTasksLimit,
	SLOTS_CEILING,
	withinBytes,
} from "../src/gateway/field-quota.js";

const root = (path: string): string =>
	readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function wellFormed(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (isHigh(c)) {
			if (i + 1 >= s.length || !isLow(s.charCodeAt(i + 1))) return false;
			i++;
		} else if (isLow(c)) return false;
	}
	return true;
}

describe("按大小截断", () => {
	it("没有超过上限的原样返回", () => {
		const s = "a".repeat(100);
		expect(clipBytes(s, 100)).toBe(s);
		expect(clipBytes("", 0)).toBe("");
		expect(clipEnds(s, 100, "…")).toBe(s);
	});

	it("超过上限的只留开头，加上说明后不超过上限", () => {
		const out = clipBytes("a".repeat(500), 100, "…");
		expect(out.startsWith("a")).toBe(true);
		expect(out.endsWith("…")).toBe(true);
		expect(utf8Length(out)).toBeLessThanOrEqual(100);
	});

	it("中文等字符在字符边界截断，不留下半个字符", () => {
		for (const unit of ["é", "你", "😀", "a😀", "你😀é"]) {
			const s = unit.repeat(200);
			for (let max = 0; max < 40; max++) {
				const out = clipBytes(s, max);
				expect(wellFormed(out)).toBe(true);
				expect(utf8Length(out)).toBeLessThanOrEqual(max);
				expect(s.startsWith(out)).toBe(true);
			}
		}
	});

	it("刚好等于上限的不截断，多一点的截断", () => {
		expect(clipBytes("你".repeat(10), 30)).toBe("你".repeat(10));
		expect(clipBytes("你".repeat(11), 30)).toBe("你".repeat(10));
		expect(clipBytes("😀".repeat(3), 12)).toBe("😀".repeat(3));
		expect(clipBytes("😀".repeat(4), 14)).toBe("😀".repeat(3));
	});

	it("两端都留的截断：开头和结尾都在、中间换成说明、不超过上限", () => {
		const s = `${"H".repeat(300)}${"x".repeat(5000)}${"T".repeat(300)}`;
		const out = clipEnds(s, 400, "[…]");
		expect(out.startsWith("HHH")).toBe(true);
		expect(out.endsWith("TTT")).toBe(true);
		expect(out).toContain("[…]");
		expect(utf8Length(out)).toBeLessThanOrEqual(400);
		for (const unit of ["é", "你", "😀"]) {
			const wide = unit.repeat(300);
			const clipped = clipEnds(wide, 101, "[…]");
			expect(wellFormed(clipped)).toBe(true);
			expect(utf8Length(clipped)).toBeLessThanOrEqual(101);
		}
	});

	it("长度已经超过上限的字符串不再查找 NUL", () => {
		const spies = [vi.spyOn(String.prototype, "includes"), vi.spyOn(String.prototype, "indexOf")];
		const result = withinBytes("a".repeat(10_000), 100, 3);
		const calls = spies.map((spy) => spy.mock.calls.length);
		for (const spy of spies) spy.mockRestore();
		expect(result).toBe(false);
		expect(calls).toEqual([0, 0]);
	});

	it("很长的字符串也能很快判断是否超过上限", () => {
		const long = "a".repeat(50_000_000);
		expect(withinBytes(long, 1024)).toBe(false);
		expect(withinBytes("你".repeat(400), 1000)).toBe(false);
		expect(withinBytes("你".repeat(300), 900)).toBe(true);
		expect(clipBytes(long, 1024, "…").length).toBeLessThanOrEqual(1024);
	});
});

describe("运行中任务的个数上限", () => {
	it("超出上限的任务个数按上限处理", () => {
		const floor = runningTasksLimit(0);
		expect(runningTasksLimit(4)).toBe(floor);
		expect(runningTasksLimit(SLOTS_CEILING)).toBe(RUNNING_TASKS_MAX);
		expect(runningTasksLimit(SLOTS_CEILING * 100)).toBe(RUNNING_TASKS_MAX);
		expect(runningTasksLimit(SLOTS_CEILING)).toBeGreaterThan(floor);
	});

	it("超过的任务不要，没超过的原样返回", () => {
		const tasks = Array.from({ length: runningTasksLimit(0) + 5 }, (_, i) => i);
		expect(limitRunningTasks(tasks, 0)).toHaveLength(runningTasksLimit(0));
		const few = [1, 2, 3];
		expect(limitRunningTasks(few, 0)).toBe(few);
	});
});

function reachable(root: DescMessage): {
	strings: Set<string>;
	numbers: Set<string>;
	aggregates: Set<string>;
	unsupported: string[];
} {
	const strings = new Set<string>();
	const numbers = new Set<string>();
	const aggregates = new Set<string>();
	const unsupported: string[] = [];
	const seen = new Set<string>();
	const scalar = (key: string, type: ScalarType): void => {
		if (type === ScalarType.STRING || type === ScalarType.BYTES) strings.add(key);
		else numbers.add(key);
	};
	const walk = (message: DescMessage): void => {
		if (seen.has(message.typeName)) return;
		seen.add(message.typeName);
		for (const field of message.fields) {
			const key = `${message.name}.${field.name}`;
			switch (field.fieldKind) {
				case "scalar":
					scalar(key, field.scalar);
					break;
				case "enum":
					break;
				case "message":
					walk(field.message);
					break;
				case "list":
					aggregates.add(key);
					if (field.listKind === "message") walk(field.message);
					else if (field.listKind === "scalar") unsupported.push(key);
					break;
				case "map":
					aggregates.add(key);
					if (field.mapKey === ScalarType.STRING) strings.add(`${key}.key`);
					else unsupported.push(`${key}.key`);
					if (field.mapKind === "scalar") scalar(`${key}.value`, field.scalar);
					else if (field.mapKind === "message") walk(field.message);
					break;
			}
		}
	};
	walk(root);
	return { strings, numbers, aggregates, unsupported };
}

const sorted = (set: Iterable<string>): string[] => [...set].sort();

describe("每个字段都有登记", () => {
	const found = reachable(AgentMessageSchema);

	it("字符串字段都登记了上限，登记的都对得上字段", () => {
		expect(found.unsupported).toEqual([]);
		expect(sorted(Object.keys(FIELD_QUOTAS))).toEqual(sorted(found.strings));
	});

	it("列表和映射字段都登记了个数上限，登记的都对得上字段", () => {
		expect(sorted(Object.keys(AGGREGATE_LIMITS))).toEqual(sorted(found.aggregates));
	});

	it("数字和布尔字段都登记了处理方式，登记的都对得上字段", () => {
		expect(sorted(Object.keys(NUMERIC_FIELDS))).toEqual(sorted(found.numbers));
	});

	it("只在控制面发给 Agent 的方向上的列表字段不在 Agent 发来的字段里", () => {
		const outbound = reachable(ServerMessageSchema).aggregates;
		const inbound = found.aggregates;
		const only = [...outbound].filter((key) => !inbound.has(key));
		expect(only.length).toBeGreaterThan(0);
		for (const key of only) expect(key in AGGREGATE_LIMITS).toBe(false);
	});

	it("每个登记的上限都是正数（不处理的字段除外）", () => {
		for (const [key, quota] of Object.entries(FIELD_QUOTAS)) {
			if (quota.over === "ignored") continue;
			expect(quota.max, key).toBeGreaterThan(0);
		}
		for (const [key, limit] of Object.entries(AGGREGATE_LIMITS)) {
			expect(limit.max, key).toBeGreaterThan(0);
		}
	});
});

function rustConstant(source: string, name: string): number {
	const match = new RegExp(`const ${name}: usize = ([0-9_ *]+);`).exec(source);
	if (!match) throw new Error(`没有找到常量 ${name}`);
	return (match[1] as string)
		.split("*")
		.map((part) => Number(part.trim().replaceAll("_", "")))
		.reduce((a, b) => a * b, 1);
}

describe("上限不低于 Agent 和 SDK 自己的上限", () => {
	const executor = root("agent/src/executor.rs");
	const logs = root("agent/src/logs.rs");
	const metrics = root("agent/src/metrics.rs");
	const modules = root("agent/src/capabilities/mod.rs");

	it("节点输出、失败信息、出错位置都放得下 Agent 发来的", () => {
		expect(quotaOf("TaskResult.outputs_json")).toBeGreaterThanOrEqual(
			rustConstant(executor, "MAX_OUTPUT_BYTES"),
		);
		// Agent 的失败信息在自己的上限之外最多再加一小段说明。
		expect(quotaOf("TaskError.message")).toBeGreaterThanOrEqual(
			rustConstant(executor, "MAX_ERROR_TEXT_BYTES") + 300,
		);
		expect(quotaOf("TaskError.location")).toBeGreaterThanOrEqual(
			rustConstant(executor, "MAX_LOCATION_BYTES"),
		);
	});

	it("日志的行、上下文、事件和批次都放得下 Agent 发来的", () => {
		expect(quotaOf("LogLine.text")).toBeGreaterThanOrEqual(rustConstant(logs, "MAX_LINE_BYTES"));
		expect(quotaOf("LogLine.before")).toBeGreaterThanOrEqual(
			rustConstant(logs, "SPLIT_CONTEXT_BYTES"),
		);
		expect(quotaOf("LogLine.after")).toBeGreaterThanOrEqual(
			rustConstant(logs, "SPLIT_CONTEXT_BYTES"),
		);
		expect(quotaOf("Notification.event_json")).toBeGreaterThanOrEqual(
			rustConstant(logs, "MAX_EVENT_LINE_BYTES"),
		);
		expect(limitOf("LogBatch.lines")).toBeGreaterThanOrEqual(rustConstant(logs, "MAX_BATCH_LINES"));
		expect(limitOf("ActionBatch.events")).toBeGreaterThanOrEqual(
			rustConstant(logs, "MAX_BATCH_ACTIONS"),
		);
		expect(LOG_BATCH_TEXT_BYTES).toBeGreaterThanOrEqual(rustConstant(logs, "MAX_BATCH_BYTES"));
	});

	it("指标批次的点数和能力的个数放得下 Agent 发来的", () => {
		expect(limitOf("MetricBatch.points")).toBeGreaterThanOrEqual(
			rustConstant(metrics, "MAX_BATCH_POINTS"),
		);
		const list = /pub const MODULES: &\[Module\] = &\[([^\]]*)\];/.exec(modules);
		const count = (list?.[1] ?? "").split(",").filter((item) => item.trim() !== "").length;
		expect(count).toBeGreaterThan(0);
		expect(limitOf("Hello.capabilities")).toBeGreaterThanOrEqual(count);
	});

	it("动作字段个数和指标标签个数放得下 SDK 发来的", () => {
		const actions = root("sdk/python/src/sfly/actions.py");
		const scan = root("sdk/python/src/sfly/cli/scan.py");
		const fields = Number(/^MAX_FIELDS = (\d+)$/m.exec(actions)?.[1]);
		const labels = Number(/^MAX_LABEL_KEYS = (\d+)$/m.exec(scan)?.[1]);
		for (const key of ["ActionStart.fields", "ActionEnd.fields", "ActionMark.fields"] as const) {
			expect(limitOf(key)).toBeGreaterThanOrEqual(fields);
		}
		expect(limitOf("MetricPoint.labels")).toBeGreaterThanOrEqual(labels);
		expect(limitOf("MetricPoint.labels")).toBe(MAX_LABEL_KEYS);
		expect(ACTION_LIMITS.fields).toBe(fields);
	});
});
