import type { RunningTaskView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { partsText, type TextPart } from "#/lib/untrusted-text";
import { slotContent } from "./slot-content";

const plain = (parts: TextPart[] | undefined) => parts && partsText(parts);

const NOW = "2026-01-01T00:10:00.000Z";
const at = (secondsAgo: number) => new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();

const task = (patch: Partial<RunningTaskView> = {}): RunningTaskView => ({
	task_id: "t1",
	run_id: "r1",
	orchestration_id: "o1",
	orchestration_name: "撮合浸泡",
	node_id: "load",
	node_type: "trade-sim/order_load",
	chain_instance_id: "c1",
	chain_name: null,
	attempt: 1,
	status: "running",
	started_at: at(600),
	current_action: null,
	progress: null,
	...patch,
});

describe("槽位格里的内容", () => {
	it("没有动作、没有进度时什么都没有，可访问名称不加说明", () => {
		expect(slotContent(task())).toEqual({ activity: null, summary: undefined });
	});

	it("有正在做的动作取动作；没有动作取进度的说明；可访问名称写「正在做 X」", () => {
		const hold = { name: "保持 4 小时", started_at: at(6180) };
		const action = slotContent(task({ current_action: hold }));
		expect(action.activity).toEqual({
			kind: "action",
			name: "保持 4 小时",
			startedAt: Date.parse(hold.started_at),
		});
		expect(plain(action.summary)).toBe("正在做 保持 4 小时");

		const progress = {
			current: 3,
			total: 10,
			message: "第 3 批",
			time: "2026-01-01T00:00:05.000Z",
			agent_time: null,
		};
		const message = slotContent(task({ progress }));
		expect(message.activity).toEqual({ kind: "progress", message: "第 3 批" });
		expect(plain(message.summary)).toBe("正在做 第 3 批");
	});

	it("准备中（还没开始执行）的任务没有「正在做」", () => {
		const progress = {
			current: 3,
			total: 10,
			message: "第 3 批",
			time: "2026-01-01T00:00:05.000Z",
			agent_time: null,
		};
		expect(slotContent(task({ status: "dispatched", started_at: null, progress }))).toEqual({
			activity: null,
			summary: undefined,
		});
	});
});
