import { describe, expect, it } from "vitest";
import { operationLinks } from "./operation-links";
import type { TimelineItem } from "./timeline";

const tool = (key: string, exitCode?: number): TimelineItem => ({
	kind: "tool",
	key,
	callId: key,
	tool: "command",
	title: key,
	at: null,
	result: {
		isError: exitCode !== undefined && exitCode !== 0,
		text: "",
		truncated: false,
		durationMs: 1,
		...(exitCode !== undefined ? { exitCode } : {}),
	},
	abandoned: false,
	parallel: false,
	output: "",
});

const op = (key: string, operationId: string, status: "pending" | "succeeded" | "rejected") =>
	({
		kind: "operation",
		key,
		seq: 1,
		at: "2026-12-02T00:00:00Z",
		turn: 1,
		operationId,
		operationKind: "agent",
		status,
		outcome: null,
	}) as TimelineItem;

const turnEnd = { kind: "turn_end", key: "end" } as TimelineItem;

describe("operationLinks：命令转成待批准的操作、操作已经处理过（#1084）", () => {
	it("退出码 7、后面有新建记录的命令算转成了操作；没有记录的、退出码不是 7 的不算", () => {
		const { toOperation } = operationLinks([
			tool("a", 7),
			op("o1", "x", "pending"),
			tool("b", 7),
			tool("c", 1),
		]);
		expect([...toOperation]).toEqual(["a"]);
	});

	it("几条命令先后以 7 退出时按先后一一配给后面的新建记录", () => {
		const { toOperation } = operationLinks([
			tool("a", 7),
			tool("b", 7),
			op("o1", "x", "pending"),
			op("o2", "y", "pending"),
		]);
		expect([...toOperation]).toEqual(["a", "b"]);
	});

	it("新建记录不跨一轮去配上一轮的命令；处理结果的记录不算新建", () => {
		const { toOperation } = operationLinks([
			tool("a", 7),
			turnEnd,
			op("o1", "x", "pending"),
			tool("b", 7),
			op("o2", "x", "succeeded"),
		]);
		expect(toOperation.size).toBe(0);
	});

	it("时间线上有不是「等人批准」的记录的操作算处理过", () => {
		const { resolved } = operationLinks([
			op("o1", "x", "pending"),
			op("o2", "y", "pending"),
			op("o3", "x", "rejected"),
		]);
		expect([...resolved]).toEqual(["x"]);
	});
});
