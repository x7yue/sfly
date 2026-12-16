import { describe, expect, it } from "vitest";
import { TaskProgressView } from "../src/index.js";

describe("进度的两种时间", () => {
	const progress = {
		current: 3,
		total: 9,
		message: "第 3 批",
		time: "2024-05-01T00:00:00.000Z",
		agent_time: "2024-05-01T00:00:01.000Z",
	};

	it("控制面时间是必填的 ISO 字符串", () => {
		expect(TaskProgressView.safeParse(progress).success).toBe(true);
	});

	it("控制面时间不能为 null", () => {
		expect(TaskProgressView.safeParse({ ...progress, time: null }).success).toBe(false);
		expect(TaskProgressView.safeParse({ ...progress, time: undefined }).success).toBe(false);
	});

	it("Agent 时间没有上报时为 null，仍然合法", () => {
		expect(TaskProgressView.safeParse({ ...progress, agent_time: null }).success).toBe(true);
	});
});
