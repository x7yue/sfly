// 扩展的消息处理函数和本轮配置状态。
import { readFileSync } from "node:fs";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Code, log } from "../src/extension/log.js";
import {
	createMessageEndHandler,
	createTurnStartHandler,
	maskValue,
} from "../src/extension/session-mask.js";
import { createTurnState, type TurnState } from "../src/extension/turn-state.js";
import { maskByShape } from "../src/mask-shape.js";
import { Redactor } from "../src/redact.js";

const MASK = "******";
const OMITTED = "内容未保存";
const MASK_FAILED = "内容未保存：打码失败";

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

interface Setup {
	state: TurnState;
	io: { secrets: readonly string[] | "fail"; reads: number };
	logs: Code[];
	die: ReturnType<typeof vi.fn>;
	run: (message: unknown) => Promise<{ message: unknown } | undefined>;
	turnStart: () => Promise<undefined>;
}

function setup(
	options: { initial?: string[]; secrets?: readonly string[] | "fail"; fresh?: boolean } = {},
): Setup {
	const io: Setup["io"] = { secrets: options.secrets ?? [], reads: 0 };
	const state = createTurnState({
		initial: options.initial ?? [],
		readSecrets: () => {
			io.reads += 1;
			if (io.secrets === "fail") throw new Error("read");
			return io.secrets;
		},
	});
	if (options.fresh ?? true) state.refresh();
	io.reads = 0;
	return withState(state, io);
}

function withState(state: TurnState, io: Setup["io"] = { secrets: [], reads: 0 }): Setup {
	const logs: Code[] = [];
	const die = vi.fn();
	const deps = { state, log: (code: Code) => logs.push(code), die: die as unknown as () => never };
	const end = createMessageEndHandler(deps);
	return {
		state,
		io,
		logs,
		die,
		run: (message) => end({ type: "message_end", message } as unknown as MessageEndEvent),
		turnStart: createTurnStartHandler(deps),
	};
}

/** 处理结果里的消息。 */
async function out(s: Setup, message: unknown): Promise<Record<string, unknown>> {
	const result = await s.run(message);
	if (result === undefined) throw new Error("no result");
	return result.message as Record<string, unknown>;
}

const USAGE = {
	input: 1,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 3,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantSample(): Record<string, unknown> {
	return {
		role: "assistant",
		content: [
			{ type: "text", text: "zq01", textSignature: "zq02" },
			{ type: "thinking", thinking: "zq03", thinkingSignature: "opq-sig", redacted: false },
			{
				type: "toolCall",
				id: "zq05",
				name: "bash",
				arguments: { command: "zq06", timeout: 5 },
				thoughtSignature: "zq07",
				namespace: "zq08",
				argumentsError: "zq09",
			},
		],
		api: "api-zq",
		provider: "prov-zq",
		model: "mdl-zq",
		responseModel: "zq10",
		responseId: "zq11",
		providerThinkingLevel: "zq12",
		thinkingLevel: "off",
		diagnostics: [{ type: "zq13", timestamp: 1, error: { message: "zq14" } }],
		usage: USAGE,
		stopReason: "stop",
		deferred: { provider: "zq17", modelId: "zq18", api: "zq19", id: "zq20" },
		errorMessage: "zq15",
		rawStopReason: "zq16",
		timestamp: 1,
	};
}

function toolResultSample(): Record<string, unknown> {
	return {
		role: "toolResult",
		toolCallId: "zq21",
		toolName: "bash",
		content: [
			{ type: "text", text: "zq22" },
			{ type: "image", data: "opq-data", mimeType: "image/png" },
		],
		details: { zq23: "zq24", list: ["zq25"] },
		usage: USAGE,
		nestedCalls: { calls: [{ id: "zq26", name: "zq27", status: "zq28" }], complete: true },
		isError: false,
		timestamp: 2,
	};
}

const toolCall = (id: string, name = "bash", args: Record<string, unknown> = {}) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

const assistantWith = (content: unknown[], extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	content,
	api: "api-zq",
	provider: "prov-zq",
	model: "mdl-zq",
	usage: USAGE,
	stopReason: "toolUse",
	timestamp: 1,
	...extra,
});

const toolResultWith = (toolCallId: string, extra: Record<string, unknown> = {}) => ({
	role: "toolResult",
	toolCallId,
	toolName: "bash",
	content: [{ type: "text", text: "done" }],
	isError: false,
	timestamp: 2,
	...extra,
});

const blocks = (message: Record<string, unknown>) => message.content as Record<string, unknown>[];

// ---------------------------------------------------------------------------
// 字符串叶子
// ---------------------------------------------------------------------------

/** 按路径（键用 `.`，数组用 `[]`）换掉每个字符串叶子。 */
function mapStrings(
	value: unknown,
	change: (path: string, text: string) => string,
	path = "",
): unknown {
	if (typeof value === "string") return change(path, value);
	if (Array.isArray(value)) return value.map((item) => mapStrings(item, change, `${path}[]`));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				mapStrings(item, change, path === "" ? key : `${path}.${key}`),
			]),
		);
	}
	return value;
}

/** 每个字符串叶子的路径和值。 */
function leavesOf(value: unknown): Map<string, string[]> {
	const leaves = new Map<string, string[]>();
	mapStrings(value, (path, text) => {
		leaves.set(path, [...(leaves.get(path) ?? []), text]);
		return text;
	});
	return leaves;
}

// ---------------------------------------------------------------------------
// 字符串叶子的登记表
// ---------------------------------------------------------------------------

type Kind = "protocol" | "closed" | "free" | "opaque";
type Entry = [Kind, string];

const PI_SET = "pi 的固定取值";
const CONFIG = "模型文件里的配置";
const UPSTREAM = "上游返回的内容";
const MODEL_TEXT = "模型写的文字";
const ENCODED = "编码过的数据，原样交回";
const TOOLS = "扩展注册的工具名";

/** assistant 消息里的叶子（`.*` 结尾的是这一项和它下面的全部叶子）。 */
const ASSISTANT_LEAVES: Record<string, Entry> = {
	role: ["protocol", PI_SET],
	api: ["protocol", CONFIG],
	provider: ["protocol", CONFIG],
	model: ["protocol", CONFIG],
	stopReason: ["protocol", PI_SET],
	thinkingLevel: ["protocol", PI_SET],
	responseId: ["free", UPSTREAM],
	rawStopReason: ["free", UPSTREAM],
	errorMessage: ["free", UPSTREAM],
	responseModel: ["free", UPSTREAM],
	providerThinkingLevel: ["free", UPSTREAM],
	"diagnostics.*": ["free", UPSTREAM],
	"deferred.*": ["free", UPSTREAM],
	"content[].type": ["protocol", "pi 的块类型"],
	"content[].text": ["free", MODEL_TEXT],
	"content[].textSignature": ["free", UPSTREAM],
	"content[].thinking": ["free", MODEL_TEXT],
	"content[].thinkingSignature": ["opaque", ENCODED],
	"content[].id": ["free", UPSTREAM],
	"content[].name": ["closed", TOOLS],
	"content[].arguments.*": ["free", MODEL_TEXT],
	"content[].thoughtSignature": ["free", UPSTREAM],
	"content[].namespace": ["free", UPSTREAM],
	"content[].argumentsError": ["free", UPSTREAM],
};

/** toolResult 消息里的叶子。 */
const TOOL_RESULT_LEAVES: Record<string, Entry> = {
	role: ["protocol", PI_SET],
	toolCallId: ["free", UPSTREAM],
	toolName: ["closed", TOOLS],
	"content[].type": ["protocol", "pi 的块类型"],
	"content[].text": ["free", "工具的输出"],
	"content[].data": ["opaque", ENCODED],
	"content[].mimeType": ["opaque", ENCODED],
	"details.*": ["free", "工具给界面的数据"],
	"nestedCalls.*": ["free", MODEL_TEXT],
};

/** 消息条目自己的叶子。 */
const ENTRY_LEAVES: Record<string, string> = {
	id: "条目标识",
	parentId: "条目标识",
	timestamp: "条目时间",
	type: "条目类型",
};

/** 不经消息处理函数的条目。 */
const SKIPPED: Record<string, string> = {
	"message(system).": "平台和 pi 生成的系统提示",
	"message(user).": "用户自己的话",
	"session.": "pi 的会话头",
	"model_change.": "pi 的设置变更",
	"thinking_level_change.": "pi 的设置变更",
};

function lookup(table: Record<string, Entry>, path: string): Entry | undefined {
	if (table[path]) return table[path];
	for (const [key, entry] of Object.entries(table)) {
		if (!key.endsWith(".*")) continue;
		const base = key.slice(0, -2);
		if (path === base || path.startsWith(`${base}.`) || path.startsWith(`${base}[]`)) return entry;
	}
	return undefined;
}

const tableOf = (role: string) => (role === "assistant" ? ASSISTANT_LEAVES : TOOL_RESULT_LEAVES);

/** 会话文件里一个叶子路径的类别。 */
function classify(path: string): Kind | "skip" | undefined {
	for (const prefix of Object.keys(SKIPPED)) if (path.startsWith(prefix)) return "skip";
	const match = /^message\((assistant|toolResult)\)\.(.+)$/.exec(path);
	if (!match) return undefined;
	const [, role = "", rest = ""] = match;
	if (rest in ENTRY_LEAVES) return "protocol";
	if (!rest.startsWith("message.")) return undefined;
	return lookup(tableOf(role), rest.slice("message.".length))?.[0];
}

const FIXTURE: string[] = JSON.parse(
	readFileSync(new URL("./fixtures/session-file-leaves.json", import.meta.url), "utf8"),
);

const SAMPLES: Array<[string, () => Record<string, unknown>]> = [
	["assistant", assistantSample],
	["toolResult", toolResultSample],
];

/** 登记表里一项在样本里对应的叶子路径。 */
function pathsFor(key: string, sample: Record<string, unknown>): string[] {
	const paths = [...leavesOf(sample).keys()];
	if (!key.endsWith(".*")) return paths.filter((path) => path === key);
	const base = key.slice(0, -2);
	return paths.filter(
		(path) => path === base || path.startsWith(`${base}.`) || path.startsWith(`${base}[]`),
	);
}

// ---------------------------------------------------------------------------

afterEach(() => {
	vi.restoreAllMocks();
});

describe("固定码", () => {
	it("场景 U01", () => {
		const writes: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			writes.push(String(chunk));
			return true;
		});
		const codes: Code[] = ["turn-config-unreadable", "message-omitted", "rebuild-failed"];
		for (const code of codes) log(code);
		expect(writes, "U01").toEqual(codes.map((code) => `[sfly-extension] ${code}\n`));
	});
});

describe("本轮配置", () => {
	it("场景 U02", () => {
		const state = createTurnState({ initial: ["zq-k1", "", "zq-k2"], readSecrets: () => [] });
		expect([...state.known].sort(), "U02").toEqual(["zq-k1", "zq-k2"]);
		expect(state.fresh, "U02").toBe(false);
	});

	it("场景 U03", () => {
		let secrets = ["zq-s1"];
		const state = createTurnState({ initial: ["zq-k1"], readSecrets: () => secrets });
		expect(state.refresh(), "U03").toBe(true);
		expect(state.fresh, "U03").toBe(true);
		secrets = ["zq-s2", ""];
		expect(state.refresh(), "U03").toBe(true);
		expect([...state.known].sort(), "U03").toEqual(["zq-k1", "zq-s1", "zq-s2"]);
	});

	it("场景 U04", () => {
		let fail = true;
		const state = createTurnState({
			initial: ["zq-k1"],
			readSecrets: () => {
				if (fail) throw new Error("read");
				return ["zq-s1"];
			},
		});
		expect(() => state.refresh(), "U04").not.toThrow();
		expect(state.refresh(), "U04").toBe(false);
		expect(state.fresh, "U04").toBe(false);
		fail = false;
		expect(state.refresh(), "U04").toBe(true);
		fail = true;
		state.invalidate();
		expect(state.refresh(), "U04").toBe(false);
		expect(state.fresh, "U04").toBe(false);
		expect([...state.known].sort(), "U04").toEqual(["zq-k1", "zq-s1"]);
	});

	it("场景 U05", () => {
		for (const value of [undefined, "zq-s1", ["zq-s1", 3], { 0: "zq-s1" }]) {
			const state = createTurnState({
				initial: [],
				readSecrets: () => value as unknown as string[],
			});
			expect(state.refresh(), `U05 ${JSON.stringify(value)}`).toBe(false);
			expect(state.fresh, "U05").toBe(false);
			expect(state.known.size, "U05").toBe(0);
		}
	});

	it("场景 U06", () => {
		const state = createTurnState({ initial: ["zq-k1"], readSecrets: () => ["zq-s1"] });
		state.refresh();
		state.invalidate();
		expect(state.fresh, "U06").toBe(false);
		expect([...state.known].sort(), "U06").toEqual(["zq-k1", "zq-s1"]);
	});
});

describe("每轮开始", () => {
	it("场景 U07", async () => {
		const s = setup({ secrets: ["zq-s1"] });
		expect(s.state.fresh, "U07").toBe(true);
		s.io.secrets = "fail";
		await expect(s.turnStart(), "U07").resolves.toBeUndefined();
		expect(s.state.fresh, "U07").toBe(false);
		expect(s.logs, "U07").toEqual(["turn-config-unreadable"]);
		s.io.secrets = ["zq-s2"];
		await expect(s.turnStart(), "U07").resolves.toBeUndefined();
		expect(s.state.fresh, "U07").toBe(true);
		expect(s.logs, "U07").toEqual(["turn-config-unreadable"]);
		expect(s.state.known.has("zq-s2"), "U07").toBe(true);
	});

	it("场景 U08", async () => {
		const calls: string[] = [];
		const state: TurnState = {
			known: new Set(),
			get fresh() {
				return false;
			},
			refresh() {
				calls.push("refresh");
				return true;
			},
			invalidate() {
				calls.push("invalidate");
			},
		};
		await withState(state).turnStart();
		expect(calls, "U08").toEqual(["invalidate", "refresh"]);
	});

	it("场景 U09", async () => {
		const state: TurnState = {
			known: new Set(),
			fresh: false,
			refresh: () => true,
			invalidate: () => {
				throw new Error("boom");
			},
		};
		const s = withState(state);
		await expect(s.turnStart(), "U09").resolves.toBeUndefined();
		expect(s.logs, "U09").toEqual(["failed"]);
	});
});

describe("消息", () => {
	it("场景 U10", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: "fail", fresh: false });
		for (const message of [
			{ role: "user", content: [{ type: "text", text: "zq-k1" }], timestamp: 1 },
			{ role: "system", content: "zq-k1", timestamp: 1 },
			{ role: "custom", customType: "x", content: "zq-k1", display: true, timestamp: 1 },
			{ role: "bashExecution", command: "zq-k1", output: "zq-k1", timestamp: 1 },
		]) {
			expect(await s.run(message), `U10 ${message.role}`).toBeUndefined();
		}
		expect(s.io.reads, "U10").toBe(0);
		expect(s.logs, "U10").toEqual([]);
	});

	it("场景 U11", async () => {
		const s = setup({ secrets: [] });
		expect(await s.run(assistantSample()), "U11").toBeUndefined();
		expect(await s.run(toolResultSample()), "U11").toBeUndefined();
		const notFresh = setup({ secrets: "fail", fresh: false });
		expect(await out(notFresh, assistantSample()), "U11").toMatchObject({ errorMessage: OMITTED });
		expect(notFresh.logs, "U11").toEqual(["message-omitted"]);
	});

	it("场景 U12", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: "fail", fresh: false });
		await s.turnStart();
		expect(s.logs, "U12").toEqual(["turn-config-unreadable"]);
		s.io.secrets = ["zq-s1"];
		const message = await out(s, assistantWith([{ type: "text", text: "a zq-k1 b zq-s1" }]));
		expect(blocks(message)[0]?.text, "U12").toBe(`a ${MASK} b ${MASK}`);
		expect(s.logs, "U12").toEqual(["turn-config-unreadable"]);
		expect(s.state.fresh, "U12").toBe(true);
	});

	it("场景 U13", async () => {
		const s = setup({ initial: ["zq01"], secrets: "fail", fresh: false });
		await s.turnStart();
		const assistant = assistantSample();
		blocks(assistant).push(
			{ type: "mystery", payload: "zq01" },
			toolCall("zq-other", "zq-tool", { a: "zq01" }),
		);
		expect(await out(s, assistant), "U13").toEqual({
			role: "assistant",
			api: "api-zq",
			provider: "prov-zq",
			model: "mdl-zq",
			thinkingLevel: "off",
			usage: USAGE,
			stopReason: "stop",
			timestamp: 1,
			content: [
				{ type: "text", text: OMITTED },
				{ type: "thinking", thinking: OMITTED },
				{ type: "toolCall", id: "zq05", name: "bash", arguments: {} },
				{ type: "text", text: OMITTED },
				{ type: "toolCall", id: "zq-other", name: OMITTED, arguments: {} },
			],
			errorMessage: OMITTED,
		});
		const result = toolResultSample();
		(result.content as unknown[]).push({ type: "mystery", payload: "zq01" });
		expect(await out(s, result), "U13").toEqual({
			role: "toolResult",
			toolCallId: "zq21",
			toolName: "bash",
			usage: USAGE,
			isError: false,
			timestamp: 2,
			content: [
				{ type: "text", text: OMITTED },
				{ type: "image", data: "opq-data", mimeType: "image/png" },
				{ type: "text", text: OMITTED },
			],
		});
		expect(s.logs, "U13").toEqual(["turn-config-unreadable", "message-omitted", "message-omitted"]);
		expect(s.io.reads, "U13").toBe(3);
	});

	it("场景 U14", async () => {
		const s = setup({ initial: ["zq01"], secrets: "fail", fresh: false });
		const message = await out(s, assistantWith([{ type: "text", text: "zq01" }]));
		const serialized = JSON.stringify(message);
		expect(serialized.includes(MASK), "U14").toBe(false);
		expect(serialized.includes("zq01"), "U14").toBe(false);
		expect(blocks(message)[0]?.text, "U14").toBe(OMITTED);
	});

	it("场景 U15", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: [], fresh: false });
		s.io.secrets = ["zq-s1"];
		await s.turnStart();
		s.io.secrets = "fail";
		s.io.reads = 0;
		for (const text of ["zq-s1 zq-k1", "late zq-s1"]) {
			const message = await out(s, assistantWith([{ type: "text", text }]));
			expect(blocks(message)[0]?.text, "U15").toBe(text.replaceAll(/zq-[sk]1/g, MASK));
		}
		expect(s.io.reads, "U15").toBe(0);
		expect(s.logs, "U15").toEqual([]);
	});

	it("场景 U16", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: [], fresh: false });
		s.io.secrets = ["zq-s1"];
		await s.turnStart();
		s.io.secrets = ["zq-s1", "zq-s2"];
		await s.turnStart();
		const message = await out(s, assistantWith([{ type: "text", text: "zq-k1 zq-s1 zq-s2" }]));
		expect(blocks(message)[0]?.text, "U16").toBe(`${MASK} ${MASK} ${MASK}`);
		expect(s.logs, "U16").toEqual([]);
	});

	it("场景 U17", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: [], fresh: false });
		s.io.secrets = ["zq-s1"];
		await s.turnStart();
		expect(blocks(await out(s, assistantWith([{ type: "text", text: "zq-s1" }])))[0]?.text).toBe(
			MASK,
		);
		s.io.secrets = "fail";
		await s.turnStart();
		const message = await out(s, assistantWith([{ type: "text", text: "zq-s1 zq-s2" }]));
		expect(blocks(message)[0]?.text, "U17").toBe(OMITTED);
		expect(JSON.stringify(message).includes("zq-s2"), "U17").toBe(false);
		expect(s.logs, "U17").toEqual(["turn-config-unreadable", "message-omitted"]);
	});
});

describe("消息的字段", () => {
	it("场景 U18", async () => {
		const s = setup({
			initial: ["bash", "assistant", "toolResult", "text", "toolCall", "stop", "api-zq", "mdl-zq"],
		});
		const assistant = await out(
			s,
			assistantWith(
				[
					{ type: "text", text: "run bash now" },
					toolCall("call_1", "bash", { command: "bash -lc ls" }),
				],
				{ stopReason: "stop", rawStopReason: "stop" },
			),
		);
		expect(assistant.role, "U18").toBe("assistant");
		expect(assistant.stopReason, "U18").toBe("stop");
		expect(assistant.rawStopReason, "U18").toBe(MASK);
		expect(assistant.api, "U18").toBe("api-zq");
		expect(assistant.model, "U18").toBe("mdl-zq");
		expect(blocks(assistant), "U18").toEqual([
			{ type: "text", text: `run ${MASK} now` },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: `${MASK} -lc ls` } },
		]);
		const result = await out(
			s,
			toolResultWith("call_1", { content: [{ type: "text", text: "bash done" }] }),
		);
		expect(result, "U18").toEqual(
			toolResultWith("call_1", { content: [{ type: "text", text: `${MASK} done` }] }),
		);
	});

	it("场景 U19", async () => {
		const s = setup({ initial: ["zq-tool", "zq-key", "bash"] });
		const assistant = await out(
			s,
			assistantWith([
				toolCall("c1", "zq-tool", { "zq-key": "v", command: "x" }),
				toolCall("c2", "bash", {}),
			]),
		);
		expect(blocks(assistant), "U19").toEqual([
			{ type: "toolCall", id: "c1", name: MASK, arguments: { [MASK]: "v", command: "x" } },
			{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
		]);
		expect((await out(s, toolResultWith("c1", { toolName: "zq-tool" }))).toolName, "U19").toBe(
			MASK,
		);
		expect((await out(s, toolResultWith("c2"))).toolName, "U19").toBe("bash");
	});

	it("场景 U20", async () => {
		const s = setup({ initial: ["zqid7"] });
		const ids = ["zqid7", "zqid7abc", "abzqid7cd"];
		const expected = [MASK, `${MASK}abc`, `ab${MASK}cd`];
		const assistant = await out(s, assistantWith(ids.map((id) => toolCall(id))));
		expect(
			blocks(assistant).map((block) => block.id),
			"U20",
		).toEqual(expected);
		for (const [index, id] of ids.entries()) {
			expect((await out(s, toolResultWith(id))).toolCallId, "U20").toBe(expected[index]);
		}
	});

	it("场景 U21", async () => {
		const s = setup({ initial: ["zqa1", "zqb2", "zqc3"] });
		const idsOf = async (ids: string[]) =>
			blocks(await out(s, assistantWith(ids.map((id) => toolCall(id))))).map((block) => block.id);
		expect(await idsOf(["zqa1", "zqb2"]), "U21").toEqual([MASK, `${MASK}-2`]);
		expect(await idsOf(["zqa1", "zqb2", "zqc3"]), "U21").toEqual([MASK, `${MASK}-2`, `${MASK}-3`]);
		expect(await idsOf(["zqa1", "zqb2", "zqa1"]), "U21").toEqual([MASK, `${MASK}-2`, MASK]);
		expect(await idsOf([MASK, "zqa1"]), "U21").toEqual([MASK, `${MASK}-2`]);
		expect(await idsOf(["x-zqa1", "x-zqb2", "y"]), "U21").toEqual([
			`x-${MASK}`,
			`x-${MASK}-2`,
			"y",
		]);
	});

	it("场景 U22", async () => {
		const s = setup({ initial: ["zqa1", "zqb2"] });
		const ids = blocks(await out(s, assistantWith([toolCall("zqa1"), toolCall("zqb2")]))).map(
			(block) => block.id as string,
		);
		for (const id of ids) {
			expect((await out(s, toolResultWith(id))).toolCallId, "U22").toBe(id);
		}
	});

	it("场景 U23", async () => {
		const definitions = {
			read: createReadToolDefinition("/w"),
			bash: createBashToolDefinition("/w"),
			edit: createEditToolDefinition("/w"),
			write: createWriteToolDefinition("/w"),
		};
		const declared = Object.fromEntries(
			Object.entries(definitions).map(([name, definition]) => [
				name,
				Object.keys((definition.parameters as { properties: Record<string, unknown> }).properties),
			]),
		) as Record<string, string[]>;
		const all = new Set(Object.values(declared).flat());
		for (const [name, keys] of Object.entries(declared)) {
			for (const key of keys) {
				const s = setup({ initial: [key, "zq-val"] });
				const block = blocks(
					await out(s, assistantWith([toolCall("c", name, { [key]: "a zq-val" })])),
				)[0];
				expect(block?.arguments, `U23 ${name}.${key}`).toEqual({ [key]: `a ${MASK}` });
			}
			for (const key of [...all].filter((k) => !keys.includes(k))) {
				const s = setup({ initial: [key] });
				const block = blocks(await out(s, assistantWith([toolCall("c", name, { [key]: 1 })])))[0];
				expect(block?.arguments, `U23 ${name}.${key}`).toEqual({ [MASK]: 1 });
			}
			const s = setup({ initial: ["zq-key", "zq-val"] });
			const block = blocks(
				await out(
					s,
					assistantWith([
						toolCall("c", name, { "zq-key": "zq-val", nested: { "zq-key": ["zq-val", 2] } }),
					]),
				),
			)[0];
			expect(block?.arguments, `U23 ${name}`).toEqual({
				[MASK]: MASK,
				nested: { [MASK]: [MASK, 2] },
			});
		}
	});

	it("场景 U24", async () => {
		const items = (
			createEditToolDefinition("/w").parameters as {
				properties: { edits: { items: { properties: Record<string, unknown> } } };
			}
		).properties.edits.items.properties;
		const keys = Object.keys(items);
		expect(keys.sort(), "U24").toEqual(["newText", "oldText"]);
		const s = setup({ initial: [...keys, "edits", "path", "zq-val"] });
		const block = blocks(
			await out(
				s,
				assistantWith([
					toolCall("c", "edit", {
						path: "/w/zq-val",
						edits: [{ oldText: "zq-val", newText: "x zq-val", extra: "zq-val" }],
					}),
				]),
			),
		)[0];
		expect(block?.arguments, "U24").toEqual({
			path: `/w/${MASK}`,
			edits: [{ oldText: MASK, newText: `x ${MASK}`, extra: MASK }],
		});
	});

	it("场景 U25", async () => {
		const s = setup({ initial: ["zq-key", "zq-val"] });
		const result = await out(
			s,
			toolResultWith("c", {
				details: { "zq-key": "zq-val", fullOutputPath: "/t/zq-val", deep: [{ "zq-key": 1 }] },
			}),
		);
		expect(result.details, "U25").toEqual({
			[MASK]: MASK,
			fullOutputPath: `/t/${MASK}`,
			deep: [{ [MASK]: 1 }],
		});
	});

	it("场景 U26", async () => {
		const s = setup({ initial: ["mystery", "zq40", "zq41", "zq42", "zq43"] });
		const assistant = await out(
			s,
			assistantWith([{ type: "mystery", payload: "zq40", zq41: "x" }], {
				extraField: "zq42",
				zq43: 1,
			}),
		);
		expect(blocks(assistant), "U26").toEqual([{ type: "mystery", payload: MASK, [MASK]: "x" }]);
		expect(assistant.extraField, "U26").toBe(MASK);
		expect(assistant[MASK], "U26").toBe(1);
		const result = await out(
			s,
			toolResultWith("c", { content: [{ type: "mystery", payload: "zq40" }], extraField: "zq42" }),
		);
		expect(result.content, "U26").toEqual([{ type: "mystery", payload: MASK }]);
		expect(result.extraField, "U26").toBe(MASK);
	});

	it("场景 U27", async () => {
		const s = setup({ initial: ["opq-sig", "opq-data", "image/png"] });
		const thinking = {
			type: "thinking",
			thinking: "[Reasoning redacted]",
			thinkingSignature: "opq-sig",
			redacted: true,
		};
		expect(blocks(await out(s, assistantWith([thinking]))), "U27").toEqual([thinking]);
		const image = { type: "image", data: "opq-data", mimeType: "image/png" };
		expect((await out(s, toolResultWith("c", { content: [image] }))).content, "U27").toEqual([
			image,
		]);
	});

	it("场景 U28", async () => {
		const s = setup({ initial: ["zq-k1"] });
		const message = await out(
			s,
			assistantWith([{ type: "text", text: "zq-k1" }], { errorMessage: "e zq-k1" }),
		);
		expect(message.errorMessage, "U28").toBe(`e ${MASK}`);
	});
});

describe("出错时", () => {
	const throwingKnown = (): ReadonlySet<string> => {
		const set = new Set<string>(["zq-k1"]);
		return new Proxy(set, {
			get(target, key) {
				if (key === Symbol.iterator || key === "forEach" || key === "values") {
					throw new Error("boom");
				}
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};
	const stateWith = (known: ReadonlySet<string>): TurnState => ({
		known,
		fresh: true,
		refresh: () => true,
		invalidate: () => undefined,
	});

	it("场景 U29", async () => {
		const s = withState(stateWith(throwingKnown()));
		const assistant = await out(
			s,
			assistantWith(
				[{ type: "text", text: "zq-k1" }, toolCall("zq-k1", "bash", { command: "zq-k1" })],
				{ errorMessage: "zq-k1" },
			),
		);
		expect(assistant, "U29").toEqual(
			assistantWith(
				[
					{ type: "text", text: MASK_FAILED },
					{ type: "toolCall", id: "zq-k1", name: "bash", arguments: {} },
				],
				{ errorMessage: MASK_FAILED },
			),
		);
		const result = await out(
			s,
			toolResultWith("zq-k1", { details: { a: "zq-k1" }, nestedCalls: { calls: [] } }),
		);
		expect(result, "U29").toEqual(
			toolResultWith("zq-k1", { content: [{ type: "text", text: MASK_FAILED }] }),
		);
		expect(s.logs, "U29").toEqual(["mask-failed", "mask-failed"]);
		expect(s.die, "U29").not.toHaveBeenCalled();
	});

	it("场景 U30", async () => {
		const s = setup({ initial: ["zq-k1"] });
		const throwing = (target: Record<string, unknown>, key: string) =>
			Object.defineProperty(target, key, {
				enumerable: true,
				get() {
					throw new Error("boom");
				},
			});
		const call = throwing(toolCall("c1"), "arguments");
		const text = throwing({ type: "text" }, "text");
		const assistant = throwing(assistantWith([text, call]), "errorMessage");
		expect(await out(s, assistant), "U30").toEqual(
			assistantWith(
				[
					{ type: "text", text: MASK_FAILED },
					{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
				],
				{ errorMessage: MASK_FAILED },
			),
		);
		const result = throwing(toolResultWith("c1"), "details");
		expect(await out(s, result), "U30").toEqual(
			toolResultWith("c1", { content: [{ type: "text", text: MASK_FAILED }] }),
		);
		expect(s.logs, "U30").toEqual(["mask-failed", "mask-failed"]);
	});

	it("场景 U31", async () => {
		const s = setup({ initial: ["zq-k1"] });
		const broken = assistantWith([]);
		Object.defineProperty(broken, "content", {
			enumerable: true,
			get() {
				throw new Error("boom");
			},
		});
		expect(await s.run(broken), "U31").toBeUndefined();
		expect(s.logs, "U31").toEqual(["mask-failed", "rebuild-failed"]);
		expect(s.die, "U31").toHaveBeenCalledTimes(1);
	});

	it("场景 U32", async () => {
		const s = setup({ initial: ["zq-k1"], secrets: "fail", fresh: false });
		for (const content of [undefined, "zq-k1", { text: "zq-k1" }]) {
			const assistant = await out(s, assistantWith([], { content }));
			expect(assistant.content, "U32").toEqual([{ type: "text", text: OMITTED }]);
			const result = await out(s, toolResultWith("c", { content }));
			expect(result.content, "U32").toEqual([{ type: "text", text: OMITTED }]);
		}
	});
});

describe("任意值", () => {
	it("场景 U33", () => {
		const value = {
			summary: "a zq-k1 b",
			details: { readFiles: ["/w/zq-k1"], "zq-k1": 1, n: 2, b: true, z: null },
		};
		expect(maskValue(value, new Set(["zq-k1"])), "U33").toEqual({
			summary: `a ${MASK} b`,
			details: { readFiles: [`/w/${MASK}`], [MASK]: 1, n: 2, b: true, z: null },
		});
		expect(maskValue("zq-k1", new Set(["zq-k1"])), "U33").toBe(MASK);
		expect(maskValue(3, new Set(["3"])), "U33").toBe(3);
		expect(maskValue(value, new Set()), "U33").toBe(value);
	});

	it("场景 U34", () => {
		const masker = new Redactor();
		masker.add(["bash", "zq-k1"], { toExtension: false });
		const shape = { kind: "closed" as const, values: new Set(["bash"]) };
		expect(maskByShape(shape, "bash", masker), "U34").toBe("bash");
		expect(maskByShape(shape, "zq-k1 x", masker), "U34").toBe(`${MASK} x`);
		expect(maskByShape(shape, 3, masker), "U34").toBe(3);
		const fallbacks: string[] = [];
		expect(
			maskByShape(shape, { "zq-k1": "zq-k1" }, masker, (where) => fallbacks.push(where)),
			"U34",
		).toEqual({ [MASK]: MASK });
		expect(fallbacks, "U34").toHaveLength(1);
	});
});

describe("叶子", () => {
	it("场景 U35", () => {
		const unlisted = FIXTURE.filter((path) => classify(path) === undefined);
		expect(unlisted, "U35").toEqual([]);
		expect(FIXTURE.length, "U35").toBeGreaterThan(0);
		for (const table of [ASSISTANT_LEAVES, TOOL_RESULT_LEAVES]) {
			for (const [key, [, reason]] of Object.entries(table)) {
				expect(reason.trim().length, `U35 ${key}`).toBeGreaterThan(0);
			}
		}
		expect(classify("message(assistant).message.zq-new"), "U35").toBeUndefined();
		expect(classify("branch_summary.summary"), "U35").toBeUndefined();
	});

	it("场景 U36", () => {
		for (const [role, sample] of SAMPLES) {
			const table = tableOf(role);
			for (const path of leavesOf(sample()).keys()) {
				expect(lookup(table, path), `U36 ${role}.${path}`).toBeDefined();
			}
			for (const key of Object.keys(table)) {
				expect(pathsFor(key, sample()).length, `U36 ${role}.${key}`).toBeGreaterThan(0);
			}
		}
	});

	it("场景 U37", async () => {
		let checked = 0;
		for (const [role, sample] of SAMPLES) {
			for (const [key, [kind]] of Object.entries(tableOf(role))) {
				if (kind === "free") continue;
				for (const path of pathsFor(key, sample())) {
					for (const value of new Set(leavesOf(sample()).get(path))) {
						const s = setup({ initial: [value] });
						expect(await out(s, sample()), `U37 ${role}.${path}`).toEqual(sample());
						checked += 1;
					}
				}
			}
		}
		expect(checked, "U37").toBeGreaterThanOrEqual(15);
	});

	it("场景 U38", async () => {
		let checked = 0;
		for (const [role, sample] of SAMPLES) {
			for (const [key, [kind]] of Object.entries(tableOf(role))) {
				if (kind !== "free") continue;
				for (const path of pathsFor(key, sample())) {
					for (const value of new Set(leavesOf(sample()).get(path))) {
						const s = setup({ initial: [value] });
						const expected = mapStrings(sample(), (at, text) =>
							at === path && text === value ? MASK : text,
						);
						expect(await out(s, sample()), `U38 ${role}.${path}`).toEqual(expected);
						checked += 1;
					}
				}
			}
		}
		expect(checked, "U38").toBeGreaterThanOrEqual(25);
	});
});
