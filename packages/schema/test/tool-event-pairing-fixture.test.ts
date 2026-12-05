// 工具事件配对的共用夹具（fixtures/tool-event-pairing.json）：schema、控制面、前端、助手服务的测试读同一个文件。
// 这里守文件本身：读得到、各组事件的数量和类型次序、每一条都过读的一方的 schema。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SessionEvent } from "../src/index.js";

/** 读夹具；文件不在时直接抛错。 */
function readFixture(): Record<string, unknown> {
	return JSON.parse(
		readFileSync(
			fileURLToPath(new URL("./fixtures/tool-event-pairing.json", import.meta.url)),
			"utf8",
		),
	) as Record<string, unknown>;
}

type Group = Record<string, unknown>[];
const fixture = readFixture() as {
	single: Group;
	double: { sequential: Group; interleaved: Group };
	partial: Group;
};

const groups: [string, Group, string[]][] = [
	[
		"single",
		fixture.single,
		["tool_call", "tool_output", "tool_output", "tool_output", "tool_result"],
	],
	[
		"double.sequential",
		fixture.double.sequential,
		["tool_call", "tool_output", "tool_result", "tool_call", "tool_output", "tool_result"],
	],
	[
		"double.interleaved",
		fixture.double.interleaved,
		["tool_call", "tool_call", "tool_output", "tool_output", "tool_result", "tool_result"],
	],
	[
		"partial",
		fixture.partial,
		["tool_call", "tool_output", "tool_result", "tool_call", "tool_output", "tool_result"],
	],
];

describe("工具事件标识配对的夹具", () => {
	it.each(groups)("%s：事件的数量和类型次序", (_name, events, types) => {
		expect(events.map((event) => event.type)).toEqual(types);
	});

	it.each(groups)("%s：每一条都过会话事件的 schema", (_name, events) => {
		for (const event of events)
			expect(SessionEvent.safeParse(event).success, JSON.stringify(event)).toBe(true);
	});

	it("各组的标识值", () => {
		const ids = (events: Group) => events.map((event) => event.call_id);
		expect(new Set(ids(fixture.single))).toEqual(new Set(["******"]));
		expect(new Set(ids(fixture.double.sequential))).toEqual(new Set(["******"]));
		expect(new Set(ids(fixture.double.interleaved))).toEqual(new Set(["******"]));
		expect([...new Set(ids(fixture.partial))]).toEqual(["c******1", "c******2"]);
	});

	it("持久的事件序号从 1 起逐条加一，不持久的没有序号", () => {
		for (const [name, events] of groups) {
			const persisted = events.filter((event) => event.type !== "tool_output");
			expect(
				persisted.map((event) => event.seq),
				name,
			).toEqual(persisted.map((_, index) => index + 1));
			for (const event of events.filter((event) => event.type === "tool_output")) {
				expect("seq" in event, name).toBe(false);
			}
		}
	});

	it("夹具里只有这几组", () => {
		expect(Object.keys(fixture).sort()).toEqual(["double", "partial", "single"]);
		expect(Object.keys(fixture.double).sort()).toEqual(["interleaved", "sequential"]);
	});
});
