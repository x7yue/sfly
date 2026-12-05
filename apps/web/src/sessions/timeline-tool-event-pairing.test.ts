// 工具事件的 call_id 在时间线里的配对：事件取自共用夹具 packages/schema/test/fixtures/tool-event-pairing.json，
// 逐条 applyEvent，快照由夹具里的调用和输出拼出来。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SessionEvent } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { applyEvent, emptyTimeline } from "./timeline";
import type { TimelineItem, TimelineState } from "./timeline-items";

type Group = SessionEvent[];
type Fixture = { single: Group; double: { sequential: Group; interleaved: Group }; partial: Group };

/** 读夹具；文件不在时直接抛错。 */
function readFixture(): Fixture {
	const url = new URL(
		"../../../../packages/schema/test/fixtures/tool-event-pairing.json",
		import.meta.url,
	);
	return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as Fixture;
}
const fixture = readFixture();

const MASK = "******";
const fresh = () => emptyTimeline("running", null, true);
const run = (events: Group, state: TimelineState = fresh()) => events.reduce(applyEvent, state);
const tools = (state: TimelineState) =>
	state.items.filter(
		(item): item is Extract<TimelineItem, { kind: "tool" }> => item.kind === "tool",
	);
/** 控制面在夹具里这一组事件的前 `upTo` 条之后生成的快照：正在跑的是第一个调用，输出是已发的全部文字。 */
const snapshotOf = (events: Group, upTo: number): SessionEvent => {
	const call = events.find((event) => event.type === "tool_call");
	if (call?.type !== "tool_call") throw new Error("夹具里没有调用");
	const output = events
		.slice(0, upTo)
		.flatMap((event) => (event.type === "tool_output" ? [event.text] : []))
		.join("");
	return {
		type: "snapshot",
		status: "running",
		partial_text: "",
		running_tool: { call_id: call.call_id, tool: call.tool, title: call.title, output },
		steer_queue: [],
		waiting_for: null,
		queue_position: null,
	};
};

describe("工具事件标识配对（时间线）", () => {
	it("夹具文件存在、各组事件的数量不变，每一条都过会话事件的 schema", () => {
		expect(fixture.single).toHaveLength(5);
		expect(fixture.double.sequential).toHaveLength(6);
		expect(fixture.double.interleaved).toHaveLength(6);
		expect(fixture.partial).toHaveLength(6);
		for (const event of [
			...fixture.single,
			...fixture.double.sequential,
			...fixture.double.interleaved,
			...fixture.partial,
		]) {
			expect(SessionEvent.safeParse(event).success).toBe(true);
		}
	});

	it("标识配对 A：一个调用只有一行，输出累积在这一行，结果落在同一行", () => {
		const events = fixture.single;
		const mid = run(events.slice(0, 4));
		expect(tools(mid)).toHaveLength(1);
		expect(tools(mid)[0]).toMatchObject({
			key: `tool:${MASK}`,
			result: null,
			output: "一\n二\n三\n",
		});
		const done = run(events.slice(4), mid);
		expect(tools(done)).toHaveLength(1);
		expect(tools(done)[0]).toMatchObject({
			result: { text: "一\n二\n三\n", isError: false },
			output: "",
		});
	});

	it("标识配对 B：快照补出这一行，之后的输出和结果落在同一行；已有这一行时输出不重复", () => {
		const events = fixture.single;
		// 页面里还没有这个调用：只应用快照。
		const fromSnapshot = applyEvent(fresh(), snapshotOf(events, 3));
		expect(tools(fromSnapshot)).toHaveLength(1);
		expect(tools(fromSnapshot)[0]).toMatchObject({ callId: MASK, output: "一\n二\n" });
		const resumed = run(events.slice(3), fromSnapshot);
		expect(tools(resumed)).toHaveLength(1);
		expect(tools(resumed)[0]).toMatchObject({ result: { text: "一\n二\n三\n" }, output: "" });

		// 页面里已经有这一行和一部分输出：快照不重复它们。
		const known = run(events.slice(0, 3));
		const merged = applyEvent(known, snapshotOf(events, 3));
		expect(tools(merged)).toHaveLength(1);
		expect(tools(merged)[0]?.output).toBe("一\n二\n");
		const finished = run(events.slice(3), merged);
		expect(tools(finished)).toHaveLength(1);
		expect(tools(finished)[0]).toMatchObject({ result: { text: "一\n二\n三\n" }, output: "" });
	});

	it("标识配对 C：两个调用依次执行", () => {
		const state = run(fixture.double.sequential);
		expect(tools(state)).toHaveLength(1);
		expect(tools(state)[0]).toMatchObject({ title: "echo 乙", result: { text: "乙\n" } });
	});

	it("标识配对 D：两个调用交错执行", () => {
		const events = fixture.double.interleaved;
		const mid = run(events.slice(0, 4));
		expect(tools(mid)).toHaveLength(1);
		expect(tools(mid)[0]).toMatchObject({ title: "echo 乙", output: "甲\n乙\n" });
		const done = run(events.slice(4), mid);
		expect(tools(done)).toHaveLength(1);
		expect(tools(done)[0]).toMatchObject({ result: { text: "乙\n" }, output: "" });
	});

	it("标识配对 E：两个调用，标识各不相同", () => {
		const state = run(fixture.partial);
		expect(tools(state).map((tool) => tool.key)).toEqual(["tool:c******1", "tool:c******2"]);
		expect(tools(state).map((tool) => tool.result?.text)).toEqual(["甲\n", "乙\n"]);
		expect(tools(state).map((tool) => tool.title)).toEqual(["echo 甲", "echo 乙"]);
	});
});
