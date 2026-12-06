// 真的 pi、假的上游：`message_end` 的处理函数在真 pi 里的行为。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertNoLeak } from "./support/output-scan.js";
import {
	type Entry,
	HDR,
	KEY,
	leafPaths,
	messageOf,
	type RunResult,
	type RunSpec,
	runScenario,
	type Upstream,
} from "./support/realpi-compact.js";

const ext = (name: string) => join(import.meta.dirname, "support", "ext", `${name}.ts`);
const TIMEOUT = 120_000;
const MASKED = "******";
const OMITTED = "内容未保存：打码失败";

/** 每个出现在会话文件里的叶子路径都要在这份清单里。 */
const LEAVES: string[] = JSON.parse(
	readFileSync(new URL("./fixtures/session-file-leaves.json", import.meta.url), "utf8"),
);

/** 系统提示里工具声明的叶子：随工具的参数声明变，不逐个登记。 */
const TOOL_SCHEMAS = "message(system).message.toolsAdded[].";

/** 第 1 轮：模型调一个或几个命令工具；其余的请求回一句话。 */
const callTools =
	(calls: Array<{ id: string; command: string }>) =>
	(upstream: Upstream): void => {
		upstream.usage = 100;
		upstream.respond = (request) => {
			if (request.kind !== "normal") return undefined;
			const text = JSON.stringify(request.body.messages);
			const answered = request.body.messages.some((m) => m.role === "tool");
			if (text.includes("要工具") && !answered) {
				return {
					tools: calls.map((c) => ({ id: c.id, name: "bash", args: { command: c.command } })),
				};
			}
			return { text: `上游带来了 ${KEY}` };
		};
	};

const SPEC: RunSpec = {
	variant: "env",
	maxTurns: 2,
	text: (turn) => (turn === 1 ? "要工具：跑一条命令" : "再说一句"),
	configure: callTools([{ id: "call_1", command: `echo ${KEY}` }]),
	rawErrors: ["injected"],
};

const runs = new Map<string, Promise<RunResult>>();
function run(key: string, spec: RunSpec): Promise<RunResult> {
	let result = runs.get(key);
	if (!result) {
		result = runScenario(spec);
		runs.set(key, result);
	}
	return result;
}

const has = (text: string, ...values: string[]) => values.some((value) => text.includes(value));
const messages = (r: RunResult, role: string) =>
	r.entries.filter((e) => e.type === "message" && messageOf(e).role === role);
const blocks = (entry: Entry): Array<Record<string, unknown>> =>
	(messageOf(entry).content ?? []) as Array<Record<string, unknown>>;
const callIds = (r: RunResult) =>
	messages(r, "assistant").flatMap((e) =>
		blocks(e)
			.filter((b) => b.type === "toolCall")
			.map((b) => b.id),
	);
const resultIds = (r: RunResult) => messages(r, "toolResult").map((e) => messageOf(e).toolCallId);
const texts = (r: RunResult, role: string) =>
	messages(r, role).flatMap((e) =>
		blocks(e)
			.filter((b) => b.type === "text")
			.map((b) => b.text),
	);
const STDERR_WARNING = /^Warning: No project session found with id '[0-9a-f-]+'; creating a new/;
const codes = (r: RunResult) =>
	r.stderr
		.split("\n")
		.filter((line) => line.startsWith("[sfly-extension] "))
		.map((line) => line.replace("[sfly-extension] ", ""));
const ownLines = (r: RunResult) =>
	r.stderr
		.split("\n")
		.filter(
			(line) => line !== "" && !line.startsWith("[sfly-extension] ") && !STDERR_WARNING.test(line),
		);
/** 发给上游的请求里，助手消息的工具调用标识和工具消息的标识。 */
const requestPairs = (r: RunResult, index: number) => {
	const body = r.normals[index]?.body.messages ?? [];
	const calls = body.flatMap((m) => {
		const list = (m as unknown as { tool_calls?: Array<{ id: string }> }).tool_calls;
		return Array.isArray(list) ? list.map((c) => c.id) : [];
	});
	const results = body.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
	return { calls, results };
};
const turnsDone = (r: RunResult) => r.turns.every((t) => t.outcome === "completed");

describe("消息：只打码", () => {
	it(
		"场景 E01",
		async () => {
			const r = await run("mask", SPEC);
			expect(turnsDone(r), "E01").toBe(true);
			expect(has(r.text, KEY, HDR), "E01").toBe(false);
			expect(
				texts(r, "assistant").some((t) => String(t).includes(`上游带来了 ${MASKED}`)),
				"E01",
			).toBe(true);
			expect(callIds(r), "E01").toEqual(["call_1"]);
			expect(resultIds(r), "E01").toEqual(["call_1"]);
			const calls = messages(r, "assistant").flatMap((e) =>
				blocks(e).filter((b) => b.type === "toolCall"),
			);
			expect(
				calls.map((b) => b.arguments),
				"E01",
			).toEqual([{ command: `echo ${MASKED}` }]);
		},
		TIMEOUT,
	);

	it(
		"场景 E02",
		async () => {
			const r = await run("mask", SPEC);
			expect(JSON.stringify(r.workbenchCommands), "E02").toContain(`echo ${MASKED}`);
			expect(has(JSON.stringify(r.workbenchCommands), KEY, HDR), "E02").toBe(false);
			assertNoLeak(r.report);
			expect(ownLines(r), "E02").toEqual([]);
			expect(codes(r), "E02").toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 E03",
		async () => {
			const r = await run("mask", SPEC);
			const paths = leafPaths(r.entries, (e) =>
				e.type === "message" ? `message(${String(messageOf(e).role)})` : e.type,
			);
			expect(paths.length, "E03").toBeGreaterThan(0);
			const unlisted = paths.filter(
				(path) => !LEAVES.includes(path) && !path.startsWith(TOOL_SCHEMAS),
			);
			expect(unlisted, "E03").toEqual([]);
		},
		TIMEOUT,
	);
});

describe("消息：工具调用标识含值", () => {
	const one = { ...SPEC, configure: callTools([{ id: KEY, command: `echo ${KEY}` }]) };

	it(
		"场景 E04",
		async () => {
			const r = await run("id", one);
			expect(turnsDone(r), "E04").toBe(true);
			expect(callIds(r), "E04").toEqual([MASKED]);
			expect(resultIds(r), "E04").toEqual([MASKED]);
			expect(JSON.stringify(r.workbenchCommands), "E04").toContain(`echo ${MASKED}`);
			const sent = requestPairs(r, 1);
			expect(sent.calls, "E04").toHaveLength(1);
			expect(sent.results, "E04").toEqual(sent.calls);
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 E05",
		async () => {
			const r = await run("ids", {
				...SPEC,
				configure: callTools([
					{ id: `x${KEY}`, command: `echo ${KEY}` },
					{ id: `x${HDR}`, command: `echo ${HDR}` },
				]),
			});
			expect(turnsDone(r), "E05").toBe(true);
			expect(callIds(r), "E05").toEqual([`x${MASKED}`, `x${MASKED}-2`]);
			expect([...resultIds(r)].sort(), "E05").toEqual([`x${MASKED}`, `x${MASKED}-2`]);
			const sent = requestPairs(r, 1);
			expect(new Set(sent.calls).size, "E05").toBe(2);
			expect([...sent.results].sort(), "E05").toEqual([...sent.calls].sort());
			assertNoLeak(r.report);
		},
		TIMEOUT,
	);

	it(
		"场景 E06",
		async () => {
			const r = await run("id-protocol", { ...one, extensionEntry: ext("E06") });
			expect(has(r.text, KEY), "E06").toBe(true);
			expect(callIds(r), "E06").toEqual([KEY]);
			expect(has(JSON.stringify(r.normals.slice(1).map((n) => n.body)), KEY), "E06").toBe(true);
		},
		TIMEOUT,
	);
});

describe("消息：打码出错", () => {
	const faulty = (name: string): RunSpec => ({ ...SPEC, extensionEntry: ext(name) });

	it(
		"场景 E07",
		async () => {
			const r = await run("E07", faulty("E07"));
			expect(turnsDone(r), "E07").toBe(true);
			expect(has(r.text, KEY, HDR), "E07").toBe(false);
			expect(texts(r, "assistant"), "E07").toEqual([OMITTED, OMITTED]);
			expect(callIds(r), "E07").toEqual(["call_1"]);
			expect(resultIds(r), "E07").toEqual(["call_1"]);
			expect(texts(r, "toolResult"), "E07").toEqual([OMITTED]);
			expect(r.rawEvents, "E07").not.toContain('"type":"extension_error"');
			expect(new Set(codes(r)), "E07").toEqual(new Set(["mask-failed"]));
			assertNoLeak(r.report);
			expect(
				r.report.targets.filter((t) => t.raw.length > 0),
				"E07",
			).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"场景 E08",
		async () => {
			const r = await run("E08", { ...faulty("E08"), noSettle: true });
			expect(
				r.turns.map((t) => t.outcome),
				"E08",
			).toEqual(["interrupted", "interrupted"]);
			expect(JSON.stringify(r.turns), "E08").toContain("退出码 70");
			expect(messages(r, "assistant"), "E08").toHaveLength(0);
			expect(has(r.text, KEY, HDR), "E08").toBe(false);
			expect(codes(r).slice(0, 2), "E08").toEqual(["mask-failed", "rebuild-failed"]);
			assertNoLeak(r.report);
			expect(
				r.report.targets.filter((t) => t.raw.length > 0),
				"E08",
			).toEqual([]);
		},
		TIMEOUT,
	);
});

describe("消息：处理函数没有保护的写法", () => {
	const faulty = (name: string): RunSpec => ({ ...SPEC, extensionEntry: ext(name) });

	it(
		"场景 E09",
		async () => {
			const r = await run("E09", faulty("E09"));
			expect(has(r.text, KEY), "E09").toBe(true);
			expect(r.rawEvents, "E09").toContain('"type":"extension_error"');
			expect(
				r.logs.some((line) => line.includes("`message_end` 处理函数抛错（原文不记）")),
				"E09",
			).toBe(true);
			expect(
				r.logs.some((line) => line.includes("injected")),
				"E09",
			).toBe(false);
		},
		TIMEOUT,
	);

	it(
		"场景 E10",
		async () => {
			const r = await run("E10", faulty("E10"));
			expect(has(r.text, KEY), "E10").toBe(true);
		},
		TIMEOUT,
	);

	it(
		"场景 E11",
		async () => {
			const r = await run("E11", faulty("E11"));
			expect(has(r.text, KEY), "E11").toBe(true);
			expect(codes(r), "E11").toContain("rebuild-failed");
		},
		TIMEOUT,
	);
});
