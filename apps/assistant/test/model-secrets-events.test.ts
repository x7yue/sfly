// 事件按值打码：按事件模式（助手事件、会话事件）处理，对照测试自己遍历模式得到的叶子清单。
import { join } from "node:path";
import { AssistantEvent, SessionEvent } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { compileShape, maskByShape } from "../src/mask-shape.js";
import { Redactor } from "../src/redact.js";
import { PROTOCOL_PATHS, redactEvent } from "../src/redact-event.js";
import { Transcript } from "../src/transcript.js";
import { modelsJson } from "./support/fake-model.js";
import { Harness } from "./support/harness.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];

// ---------------------------------------------------------------------------
// 测试自己遍历模式：每个联合分支有哪些叶子
// ---------------------------------------------------------------------------

interface Def {
	type: string;
	[key: string]: unknown;
}
const defOf = (node: unknown): Def => (node as { _zod: { def: Def } })._zod.def;

type LeafKind = "string" | "uuid" | "literal" | "enum" | "plain";
interface Leaf {
	path: string;
	kind: LeafKind;
}
interface Branch {
	label: string;
	leaves: Leaf[];
}

/** 一个分支里的叶子。遇到不认识的节点就抛：新的写法要先在这里补上。 */
function leavesOf(node: unknown, path = ""): Leaf[] {
	const def = defOf(node);
	switch (def.type) {
		case "optional":
		case "nullable":
		case "default":
		case "readonly":
			return leavesOf(def.innerType, path);
		case "array":
			return leavesOf(def.element, `${path}[]`);
		case "object":
			return Object.entries(def.shape as Record<string, unknown>).flatMap(([key, child]) =>
				leavesOf(child, path === "" ? key : `${path}.${key}`),
			);
		case "string":
			return [{ path, kind: def.format === "uuid" ? "uuid" : "string" }];
		case "literal":
			return [{ path, kind: "literal" }];
		case "enum":
			return [{ path, kind: "enum" }];
		case "number":
		case "int":
		case "boolean":
		case "null":
			return [{ path, kind: "plain" }];
		default:
			throw new Error(`不认识的节点 ${path}:${def.type}`);
	}
}

/** 联合展开成分支（嵌套的联合摊平），名字是 `type`，有 `kind` 字面值时 `type/kind`。 */
function branchesOf(schema: unknown): Branch[] {
	const def = defOf(schema);
	if (def.type === "union") {
		return (def.options as unknown[]).flatMap((option) => branchesOf(option));
	}
	const shape = def.shape as Record<string, unknown>;
	const literal = (key: string): string | undefined => {
		const child = shape[key];
		if (child === undefined) return undefined;
		const childDef = defOf(child);
		return childDef.type === "literal" ? String((childDef.values as unknown[])[0]) : undefined;
	};
	const label = [literal("type"), literal("kind")].filter((part) => part !== undefined).join("/");
	return [{ label, leaves: leavesOf(schema) }];
}

// ---------------------------------------------------------------------------
// 普通字符串叶子的登记表：每个叶子是协议（写来源）或自由文本（写原因）
// ---------------------------------------------------------------------------

type Registered = { kind: "protocol"; source: string } | { kind: "free"; reason: string };
const protocol = (source: string): Registered => ({ kind: "protocol", source });
const free = (reason: string): Registered => ({ kind: "free", reason });

const TEXT = "用户或模型写的文字";
const MODEL_ID = "模型给的标识，不是系统生成的";
const STAMP = "时间字符串，模式里是普通字符串";

const PLAIN_STRING_LEAVES: Record<string, Registered> = {
	"user_message.text": free(TEXT),
	"user_message.author": free("用户的名字"),
	"user_message.author_user_id": protocol("控制面用户表的主键"),
	"user_message.at": free(STAMP),
	"turn_started.at": free(STAMP),
	"turn_queued.waiting_for.title": free(TEXT),
	"turn_queued.waiting_for.created_by": free("用户的名字"),
	"assistant_delta.text": free(TEXT),
	"assistant_message.text": free(TEXT),
	"assistant_message.at": free(STAMP),
	"tool_call.call_id": free(MODEL_ID),
	"tool_call.title": free(TEXT),
	"tool_call.at": free(STAMP),
	"tool_output.call_id": free(MODEL_ID),
	"tool_output.text": free(TEXT),
	"tool_result.call_id": free(MODEL_ID),
	"tool_result.text": free(TEXT),
	"tool_result.diff": free(TEXT),
	"tool_result.at": free(STAMP),
	"steer_queue.messages[].text": free(TEXT),
	"notice.message": free(TEXT),
	"notice.at": free(STAMP),
	"turn_end.reason": free(TEXT),
	"turn_end.nested_repos[]": free("仓库路径"),
	"turn_end.at": free(STAMP),
	"platform/commit.hash": protocol("git 的对象号"),
	"platform/commit.files[].path": free("文件路径"),
	"platform/commit.diff": free(TEXT),
	"platform/commit.at": free(STAMP),
	"platform/scenario_version.name": free("场景名"),
	"platform/scenario_version.at": free(STAMP),
	"platform/run.scenario_name": free("场景名"),
	"platform/run.at": free(STAMP),
	"operation.method": free("请求方法的文字"),
	"operation.path": free("请求路径"),
	"operation.outcome": free(TEXT),
	"operation.at": free(STAMP),
	"session_ended.by": free("用户的名字"),
	"session_ended.at": free(STAMP),
	"snapshot.partial_text": free(TEXT),
	"snapshot.running_tool.call_id": free(MODEL_ID),
	"snapshot.running_tool.title": free(TEXT),
	"snapshot.running_tool.output": free(TEXT),
	"snapshot.steer_queue[].text": free(TEXT),
	"snapshot.waiting_for.title": free(TEXT),
	"snapshot.waiting_for.created_by": free("用户的名字"),
};

// ---------------------------------------------------------------------------
// 样本：每个分支一个合法的值，每个叶子都有值
// ---------------------------------------------------------------------------

const AT = "2026-01-02T03:04:05.000Z";
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USAGE = { input: 1, output: 2, cache_read: 3, cache_write: 4 };
const HASH = "0123456789abcdef0123456789abcdef01234567";

function sessionSamples(): Record<string, Record<string, unknown>> {
	return {
		user_message: {
			type: "user_message",
			seq: 1,
			at: AT,
			message_id: uuid(1),
			text: "user-text-a",
			steer: false,
			author: "author-a",
			author_user_id: "user-id-a",
		},
		turn_started: { type: "turn_started", seq: 2, at: AT, turn: 1 },
		turn_queued: {
			type: "turn_queued",
			position: 1,
			waiting_for: { session_id: uuid(2), title: "wait-title-a", created_by: "wait-by-a" },
		},
		thinking: { type: "thinking" },
		assistant_delta: { type: "assistant_delta", text: "delta-text-a" },
		assistant_message: {
			type: "assistant_message",
			seq: 3,
			at: AT,
			text: "message-text-a",
			usage: USAGE,
		},
		tool_call: {
			type: "tool_call",
			seq: 4,
			at: AT,
			call_id: "call-id-a",
			tool: "command",
			title: "title-a",
		},
		tool_output: { type: "tool_output", call_id: "call-id-b", text: "output-text-a" },
		tool_result: {
			type: "tool_result",
			seq: 5,
			at: AT,
			call_id: "call-id-c",
			is_error: false,
			text: "result-text-a",
			truncated: false,
			exit_code: 0,
			diff: "diff-text-a",
			duration_ms: 5,
		},
		steer_queue: {
			type: "steer_queue",
			messages: [{ message_id: uuid(3), text: "steer-text-a" }],
		},
		notice: {
			type: "notice",
			seq: 6,
			at: AT,
			kind: "steer_dropped",
			message: "note-text-a",
			attempt: 1,
			max_attempts: 3,
			retry_delay_ms: 100,
			error_class: "other",
			message_id: uuid(4),
		},
		turn_end: {
			type: "turn_end",
			seq: 7,
			at: AT,
			turn: 1,
			outcome: "completed",
			reason: "reason-text-a",
			steps: 1,
			model_calls: 2,
			duration_ms: 30,
			usage: USAGE,
			limit_kind: "duration",
			error_class: "upstream",
			nested_repos: ["repo-path-a"],
			nested_repos_more: true,
		},
		"platform/commit": {
			type: "platform",
			kind: "commit",
			seq: 8,
			at: AT,
			turn: 1,
			hash: HASH,
			files: [{ path: "file-path-a.txt", additions: 1, deletions: 2 }],
			diff: "patch-text-a",
			truncated: false,
		},
		"platform/scenario_version": {
			type: "platform",
			kind: "scenario_version",
			seq: 9,
			at: AT,
			turn: 1,
			scenario_id: uuid(5),
			name: "scenario-name-a",
			version: 1,
		},
		"platform/run": {
			type: "platform",
			kind: "run",
			seq: 10,
			at: AT,
			turn: 1,
			run_id: uuid(6),
			scenario_name: "scenario-name-b",
			secrets_withheld: true,
		},
		operation: {
			type: "operation",
			seq: 11,
			at: AT,
			turn: 1,
			operation_id: uuid(7),
			kind: "publish",
			status: "succeeded",
			method: "POST",
			path: "/path-a",
			result_status: 200,
			outcome: "outcome-text-a",
		},
		session_ended: { type: "session_ended", seq: 12, at: AT, by: "by-name-a" },
		snapshot: {
			type: "snapshot",
			status: "running",
			partial_text: "partial-text-a",
			running_tool: {
				call_id: "call-id-d",
				tool: "read",
				title: "title-b",
				output: "output-text-b",
			},
			steer_queue: [{ message_id: uuid(8), text: "steer-text-b" }],
			waiting_for: { session_id: uuid(9), title: "wait-title-b", created_by: "wait-by-b" },
			queue_position: 1,
		},
	};
}

const ASSISTANT_LABELS = [
	"thinking",
	"assistant_delta",
	"assistant_message",
	"tool_call",
	"tool_output",
	"tool_result",
	"steer_queue",
	"notice",
	"turn_end",
	"platform/commit",
];

function assistantSamples(): Record<string, Record<string, unknown>> {
	const all = sessionSamples();
	return Object.fromEntries(
		ASSISTANT_LABELS.map((label) => {
			const { seq: _seq, at: _at, ...rest } = all[label] as Record<string, unknown>;
			return [label, rest];
		}),
	);
}

type Mask = (
	masker: Redactor,
	event: unknown,
	onFallback?: (where: string) => void,
) => Record<string, unknown>;

const compiledSession = compileShape(SessionEvent, PROTOCOL_PATHS);
const compiledAssistant = compileShape(AssistantEvent, PROTOCOL_PATHS);

interface Target {
	name: string;
	schema: z.ZodType;
	branches: Branch[];
	samples: Record<string, Record<string, unknown>>;
	mask: Mask;
	unknownNodes: string[];
}

const TARGETS: Target[] = [
	{
		name: "助手事件",
		schema: AssistantEvent as z.ZodType,
		branches: branchesOf(AssistantEvent),
		samples: assistantSamples(),
		mask: (masker, event, onFallback) =>
			redactEvent(masker, event, onFallback) as Record<string, unknown>,
		unknownNodes: compiledAssistant.unknownNodes,
	},
	{
		name: "会话事件",
		schema: SessionEvent as z.ZodType,
		branches: branchesOf(SessionEvent),
		samples: sessionSamples(),
		mask: (masker, event, onFallback) =>
			maskByShape(compiledSession.shape, event, masker, onFallback) as Record<string, unknown>,
		unknownNodes: compiledSession.unknownNodes,
	},
];
const [ASSISTANT, SESSION] = TARGETS as [Target, Target];

const masker = (...values: string[]): Redactor => {
	const redactor = new Redactor();
	redactor.add(values, { toExtension: false });
	return redactor;
};

/** 把 `path`（数组写 `[]`）指到的每个值取出来（没有或是 null 的不算）。 */
function valuesAt(root: unknown, path: string): unknown[] {
	let current: unknown[] = [root];
	for (const segment of path.split(".")) {
		const isArray = segment.endsWith("[]");
		const key = isArray ? segment.slice(0, -2) : segment;
		current = current.flatMap((item) => {
			const next = (item as Record<string, unknown> | null | undefined)?.[key];
			if (next === undefined || next === null) return [];
			return isArray ? (next as unknown[]) : [next];
		});
	}
	return current;
}

/** 把 `path` 指到的每个字符串用 `change` 换掉。 */
function mapAt(root: unknown, path: string, change: (value: string) => string): unknown {
	const clone = structuredClone(root) as Record<string, unknown>;
	const apply = (node: unknown, segments: string[]): void => {
		const [head, ...rest] = segments;
		if (head === undefined) return;
		const isArray = head.endsWith("[]");
		const key = isArray ? head.slice(0, -2) : head;
		const holder = node as Record<string, unknown>;
		if (rest.length === 0) {
			if (isArray) {
				holder[key] = (holder[key] as string[]).map(change);
			} else {
				holder[key] = change(holder[key] as string);
			}
			return;
		}
		const next = holder[key];
		if (isArray) {
			for (const item of next as unknown[]) apply(item, rest);
		} else {
			apply(next, rest);
		}
	};
	apply(clone, path.split("."));
	return clone;
}

const keyOf = (branch: Branch, leaf: Leaf): string => `${branch.label}.${leaf.path}`;
const REGISTERED = "zq-registered-91";
const MASKED = "******";

// ---------------------------------------------------------------------------
// 模式和登记表
// ---------------------------------------------------------------------------

describe("事件模式：叶子清单和登记表", () => {
	it("模式版本：zod 的主版本是 4", () => {
		expect(z.core.version.major).toBe(4);
	});

	it("分支数：助手事件 10，会话事件 16 种事件（平台事件按 kind 分成 3 个分支，共 18）", () => {
		expect(ASSISTANT.branches).toHaveLength(10);
		expect(SESSION.branches).toHaveLength(18);
		const types = new Set(SESSION.branches.map((branch) => branch.label.split("/")[0]));
		expect(types.size).toBe(16);
		expect(SESSION.branches.filter((b) => b.label.startsWith("platform/"))).toHaveLength(3);
		expect(new Set(ASSISTANT.branches.map((b) => b.label)).size).toBe(10);
	});

	it("没有不认识的节点（两份模式都编得出完整的形状）", () => {
		expect(ASSISTANT.unknownNodes).toEqual([]);
		expect(SESSION.unknownNodes).toEqual([]);
	});

	it("每个普通字符串叶子都登记过：协议（写来源）或自由（写原因）", () => {
		const unlisted = new Set<string>();
		for (const target of TARGETS) {
			for (const branch of target.branches) {
				for (const leaf of branch.leaves) {
					if (leaf.kind !== "string") continue;
					if (!(keyOf(branch, leaf) in PLAIN_STRING_LEAVES)) unlisted.add(keyOf(branch, leaf));
				}
			}
		}
		expect(
			[...unlisted].map((key) => `新增的字符串叶子 ${key}：请登记为协议（写来源）或自由（写原因）`),
		).toEqual([]);
	});

	it("登记表里没有已经不存在的项", () => {
		const present = new Set<string>();
		for (const target of TARGETS) {
			for (const branch of target.branches) {
				for (const leaf of branch.leaves) {
					if (leaf.kind === "string") present.add(keyOf(branch, leaf));
				}
			}
		}
		expect(Object.keys(PLAIN_STRING_LEAVES).filter((key) => !present.has(key))).toEqual([]);
	});

	it("登记表里每一项写了来源或原因", () => {
		for (const [key, entry] of Object.entries(PLAIN_STRING_LEAVES)) {
			const text = entry.kind === "protocol" ? entry.source : entry.reason;
			expect(text.trim().length, key).toBeGreaterThan(0);
		}
	});

	it("代码里登记的协议路径和表里登记为协议的一致", () => {
		const fromTable = Object.entries(PLAIN_STRING_LEAVES)
			.filter(([, entry]) => entry.kind === "protocol")
			.map(([key]) => key)
			.sort();
		expect([...PROTOCOL_PATHS].sort()).toEqual(fromTable);
	});
});

describe.each(TARGETS)("$name：样本", (target) => {
	it("样本数等于分支数，名字一一对应", () => {
		expect(Object.keys(target.samples).sort()).toEqual(target.branches.map((b) => b.label).sort());
	});

	it("每个样本过模式，每个叶子都有值", () => {
		for (const branch of target.branches) {
			const sample = target.samples[branch.label];
			const parsed = target.schema.safeParse(sample);
			expect(parsed.success, `${branch.label}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
			for (const leaf of branch.leaves) {
				expect(valuesAt(sample, leaf.path).length, keyOf(branch, leaf)).toBeGreaterThan(0);
			}
		}
	});

	it("没有要打码的值时事件不变，有值时有效样本不触发整段打码", () => {
		const fallbacks: string[] = [];
		for (const branch of target.branches) {
			const sample = target.samples[branch.label];
			const unchanged = target.mask(masker(), sample, (w) => fallbacks.push(w));
			expect(unchanged).toEqual(sample);
			if (target === ASSISTANT) expect(unchanged).toBe(sample);
			target.mask(masker(REGISTERED), sample, (w) => fallbacks.push(`${branch.label}:${w}`));
		}
		expect(fallbacks).toEqual([]);
	});
});

describe.each(TARGETS)("$name：逐个叶子", (target) => {
	it("协议值不改写 A：协议、uuid、字面值、枚举的叶子，登记的值就是它自己的值时原样保留，事件仍过模式", () => {
		let checked = 0;
		let expectedLeaves = 0;
		for (const branch of target.branches) {
			const sample = target.samples[branch.label];
			for (const leaf of branch.leaves) {
				const key = keyOf(branch, leaf);
				const isProtocol =
					leaf.kind === "uuid" ||
					leaf.kind === "literal" ||
					leaf.kind === "enum" ||
					PLAIN_STRING_LEAVES[key]?.kind === "protocol";
				if (!isProtocol) continue;
				expectedLeaves += 1;
				for (const value of valuesAt(sample, leaf.path)) {
					const out = target.mask(masker(String(value)), sample);
					expect(valuesAt(out, leaf.path), key).toContain(value);
					expect(out, key).toEqual(sample);
					expect(target.schema.safeParse(out).success, key).toBe(true);
					checked += 1;
				}
			}
		}
		expect(expectedLeaves).toBeGreaterThan(0);
		expect(checked).toBeGreaterThanOrEqual(expectedLeaves);
	});

	it("自由文本打码 A：自由的叶子里含有登记的值时打码，别的叶子不动", () => {
		let checked = 0;
		let expectedLeaves = 0;
		for (const branch of target.branches) {
			const sample = target.samples[branch.label];
			for (const leaf of branch.leaves) {
				const key = keyOf(branch, leaf);
				if (leaf.kind !== "string" || PLAIN_STRING_LEAVES[key]?.kind !== "free") continue;
				expectedLeaves += 1;
				const input = mapAt(sample, leaf.path, () => `pre-${REGISTERED}-post`);
				const expected = mapAt(sample, leaf.path, () => `pre-${MASKED}-post`);
				const out = target.mask(masker(REGISTERED), input);
				expect(out, key).toEqual(expected);
				checked += 1;
			}
		}
		expect(expectedLeaves).toBeGreaterThan(0);
		expect(checked).toBe(expectedLeaves);
	});

	it("自由文本打码 B：自由的叶子打码之后事件仍过模式（时间字符串除外）", () => {
		for (const branch of target.branches) {
			const sample = target.samples[branch.label];
			for (const leaf of branch.leaves) {
				const key = keyOf(branch, leaf);
				if (leaf.kind !== "string" || PLAIN_STRING_LEAVES[key]?.kind !== "free") continue;
				if (leaf.path === "at") continue;
				const out = target.mask(
					masker(REGISTERED),
					mapAt(sample, leaf.path, () => `pre-${REGISTERED}-post`),
				);
				expect(target.schema.safeParse(out).success, key).toBe(true);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// 指名的情形
// ---------------------------------------------------------------------------

describe.each(TARGETS)("$name：指名的情形", (target) => {
	const sample = (label: string) => target.samples[label] as Record<string, unknown>;

	it("协议值不改写 B：枚举 `outcome` 保留，普通字符串的 `outcome` 打码", () => {
		const end = target.mask(masker("failed"), {
			...sample("turn_end"),
			outcome: "failed",
			reason: "failed",
		});
		expect(end.outcome).toBe("failed");
		expect(end.reason).toBe(MASKED);
		if (target === SESSION) {
			const operation = target.mask(masker("failed"), {
				...sample("operation"),
				outcome: "failed",
			});
			expect(operation.outcome).toBe(MASKED);
			expect(operation.status).toBe("succeeded");
		}
	});

	it("协议值不改写 C：标识类的叶子里 uuid、枚举、字面值不动，哈希按登记不动", () => {
		const commit = target.mask(masker(HASH), {
			...sample("platform/commit"),
			diff: `diff of ${HASH}`,
		});
		expect(commit.hash).toBe(HASH);
		expect(commit.diff).toBe(`diff of ${MASKED}`);
		expect(target.schema.safeParse(commit).success).toBe(true);
	});

	it("自由文本打码 C：工具调用的标识当自由文本（三种工具事件都是）", () => {
		for (const label of ["tool_call", "tool_output", "tool_result"]) {
			const event = { ...sample(label), call_id: "call_1" };
			const out = target.mask(masker("call_1"), event);
			expect(out.call_id, label).toBe(MASKED);
			expect(target.schema.safeParse(out).success, label).toBe(true);
		}
	});

	it("协议值不改写 D：同一个字符串在协议位置不动、在自由文本里打码（字面值）", () => {
		const out = target.mask(masker("assistant_message"), {
			...sample("assistant_message"),
			text: "said assistant_message",
		});
		expect(out.type).toBe("assistant_message");
		expect(out.text).toBe(`said ${MASKED}`);
		expect(target.schema.safeParse(out).success).toBe(true);
	});

	it("协议值不改写 E：同一个字符串在协议位置不动、在自由文本里打码（枚举）", () => {
		const end = target.mask(masker("completed"), {
			...sample("turn_end"),
			outcome: "completed",
			reason: "it completed",
		});
		expect(end.outcome).toBe("completed");
		expect(end.reason).toBe(`it ${MASKED}`);
		expect(target.schema.safeParse(end).success).toBe(true);
	});

	it("模式里没有的键：键和值都打码，并报告一次", () => {
		const fallbacks: string[] = [];
		const out = target.mask(
			masker(REGISTERED),
			{ ...sample("assistant_delta"), [`extra-${REGISTERED}`]: { deep: [REGISTERED] } },
			(w) => fallbacks.push(w),
		);
		expect(out).toEqual({
			type: "assistant_delta",
			text: "delta-text-a",
			[`extra-${MASKED}`]: { deep: [MASKED] },
		});
		expect(fallbacks).toHaveLength(1);
	});

	it("选不到分支：整个值打码，报告一次", () => {
		for (const event of [
			{ type: "no_such", text: REGISTERED, nested: { a: [REGISTERED] } },
			{ text: REGISTERED },
			{ type: "platform", kind: "no_such", text: REGISTERED },
		]) {
			const fallbacks: string[] = [];
			const out = target.mask(masker(REGISTERED), event, (w) => fallbacks.push(w));
			expect(JSON.stringify(out)).not.toContain(REGISTERED);
			expect(fallbacks).toHaveLength(1);
		}
	});
});

describe("会话事件：标识类叶子", () => {
	const all = sessionSamples();
	const maskSession = (value: string, event: unknown) =>
		maskByShape(compiledSession.shape, event, masker(value)) as Record<string, unknown>;

	it("协议值不改写 F：各种 uuid 字段登记了同样的值也不动，事件仍过模式", () => {
		const cases: Array<[label: string, path: string]> = [
			["user_message", "message_id"],
			["notice", "message_id"],
			["steer_queue", "messages[].message_id"],
			["turn_queued", "waiting_for.session_id"],
			["snapshot", "waiting_for.session_id"],
			["snapshot", "steer_queue[].message_id"],
			["platform/scenario_version", "scenario_id"],
			["platform/run", "run_id"],
			["operation", "operation_id"],
		];
		for (const [label, path] of cases) {
			const sample = all[label];
			const target = valuesAt(sample, path)[0];
			expect(target, `${label}.${path}`).toMatch(/^[0-9a-f-]{36}$/);
			const out = maskSession(target as string, sample);
			expect(out, `${label}.${path}`).toEqual(sample);
			expect(SessionEvent.safeParse(out).success, `${label}.${path}`).toBe(true);
		}
	});

	it("协议值不改写 G：用户标识登记了同样的值也不动；同一个值写在别的文字里打码", () => {
		const out = maskSession("user-id-a", { ...all.user_message, text: "from user-id-a" });
		expect(out.author_user_id).toBe("user-id-a");
		expect(out.text).toBe(`from ${MASKED}`);
		expect(SessionEvent.safeParse(out).success).toBe(true);
	});

	it("协议值不改写 H：uuid 登记了同样的值：uuid 字段不动，同一个串写在标题里打码", () => {
		const id = uuid(2);
		const queued = all.turn_queued as { waiting_for: Record<string, unknown> };
		const out = maskSession(id, {
			...queued,
			waiting_for: { ...queued.waiting_for, title: `title ${id}` },
		}) as { waiting_for: Record<string, unknown> };
		expect(out.waiting_for.session_id).toBe(id);
		expect(out.waiting_for.title).toBe(`title ${MASKED}`);
		expect(SessionEvent.safeParse(out).success).toBe(true);
	});

	it("自由文本打码 D：快照里在跑的工具的标识当自由文本", () => {
		const snapshot = all.snapshot as { running_tool: Record<string, unknown> };
		const out = maskSession("call_1", {
			...snapshot,
			running_tool: { ...snapshot.running_tool, call_id: "call_1" },
		}) as { running_tool: Record<string, unknown> };
		expect(out.running_tool.call_id).toBe(MASKED);
		expect(SessionEvent.safeParse(out).success).toBe(true);
	});

	it("自由文本打码 E：平台事件的 `kind` 不认识：整个值打码，报告一次", () => {
		const fallbacks: string[] = [];
		const out = maskByShape(
			compiledSession.shape,
			{ type: "platform", kind: "no_such", turn: 1, name: REGISTERED },
			masker(REGISTERED),
			(w) => fallbacks.push(w),
		);
		expect(JSON.stringify(out)).not.toContain(REGISTERED);
		expect(fallbacks).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// 模型文件里的请求头引用的值是 `assistant`
// ---------------------------------------------------------------------------

describe("请求头引用的值和事件类型", () => {
	let h: Harness | undefined;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});

	it("协议值不改写 I：事件类型不动、对话记录里有这句回答，文字里的完整值打码", async () => {
		const modelsFile = JSON.stringify({
			providers: {
				fake: {
					...JSON.parse(modelsJson({ baseUrl: "http://127.0.0.1:9/v1" })).providers.fake,
					headers: { "x-region": "$REGION" },
				},
			},
		});
		h = await Harness.start({
			piArgv: FAKE_PI,
			modelsFile,
			noModelGate: true,
			hostEnv: {
				PATH: process.env.PATH,
				FAKE_MODEL_KEY: "fake-key",
				REGION: "assistant",
				SFLY_ASSISTANT_SECRET: "s".repeat(32),
			},
		});
		const id = crypto.randomUUID();
		await h.prompt(id, { text: "secret:assistant" });
		await h.turnEnd(id);
		const events = h.events.of(id).map((r) => r.event);
		const types = events.map((e) => e.type);
		expect(types).toContain("assistant_message");
		expect(types).toContain("tool_call");
		expect(types).toContain("turn_end");
		expect(events.find((e) => e.type === "assistant_message")).toMatchObject({
			type: "assistant_message",
			text: `令牌是 ${MASKED} 。`,
		});
		const deltas = events.flatMap((e) => (e.type === "assistant_delta" ? [e.text] : [])).join("");
		expect(deltas).toBe(`令牌是 ${MASKED} 。`);
		const transcript = new Transcript(join(h.dataDir, "sessions", id, "transcript.jsonl")).read();
		expect(transcript.entries).toContainEqual({
			turn: 1,
			role: "assistant",
			text: `令牌是 ${MASKED} 。`,
		});
		for (const entry of transcript.entries) expect(entry.text).not.toContain("assistant");
	}, 90_000);
});
