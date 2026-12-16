// 日志行的控制面时间是必填的（#437）：升级之前写入的旧行已经过了保留期，读取它们的兼容分支删掉了。
import { LogLineView } from "@sfly/schema";
import { describe, expect, it } from "vitest";

describe("日志行的契约", () => {
	const line = {
		seq: 1,
		time: "2026-01-01T00:00:00.000Z",
		agent_time: "2027-09-06T00:00:00.000Z",
		source: "stdout" as const,
		level: "info" as const,
		text: "一行",
	};

	it("控制面时间是必填的：time 为 null 的行不合法", () => {
		expect(LogLineView.safeParse({ ...line, time: null }).success).toBe(false);
	});

	it("两种时间都在时合法；Agent 时间没有上报时仍可以是 null", () => {
		expect(LogLineView.safeParse(line).success).toBe(true);
		expect(LogLineView.safeParse({ ...line, agent_time: null }).success).toBe(true);
	});
});
