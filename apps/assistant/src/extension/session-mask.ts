// 消息内容的处理：`message_end` 与 `before_agent_start` 的处理函数，和按值处理任意值。

import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { maskByShape, type Shape } from "../mask-shape.js";
import { Redactor } from "../redact.js";
import type { Code } from "./log.js";
import type { TurnState } from "./turn-state.js";

/** `message_end` 交来的消息。 */
type PiMessage = MessageEndEvent["message"];

export interface MessageEndDeps {
	state: TurnState;
	log: (code: Code) => void;
	die: () => never;
}

/** 只保留结构时自由内容的占位。 */
const OMITTED = "内容未保存";
/** 处理出错时自由内容的占位。 */
const MASK_FAILED = "内容未保存：打码失败";

/** 扩展注册的工具。 */
const TOOL_NAMES = ["read", "bash", "edit", "write"] as const;
type ToolName = (typeof TOOL_NAMES)[number];
const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

// ---------------------------------------------------------------------------
// pi 消息的形状表（手写）：协议 keep、封闭集合 closed、自由 text/free、不透明 keep。
// 表里没有的字段和块按自由内容处理。
// ---------------------------------------------------------------------------

const keep: Shape = { kind: "keep" };
const text: Shape = { kind: "text" };
const free: Shape = { kind: "free" };
const toolName: Shape = { kind: "closed", values: TOOL_NAME_SET };
const fields = (shape: Record<string, Shape>): Shape => ({
	kind: "object",
	fields: new Map(Object.entries(shape)),
});
const list = (element: Shape): Shape => ({ kind: "array", element });
const oneOf = (branches: Array<[Array<[string, unknown]>, Shape]>): Shape => ({
	kind: "union",
	branches: branches.map(([literals, shape]) => ({ literals, shape })),
});

/** 每个工具声明的参数：键原样保留，值按自由内容处理。 */
const TOOL_ARGUMENTS: Record<ToolName, Shape> = {
	read: fields({ path: free, offset: free, limit: free }),
	bash: fields({ command: free, timeout: free }),
	edit: fields({ path: free, edits: list(fields({ oldText: free, newText: free })) }),
	write: fields({ path: free, content: free }),
};

const toolCallBlock = (name: Shape, args: Shape): Shape =>
	fields({
		type: keep,
		id: text,
		name,
		arguments: args,
		thoughtSignature: text,
		namespace: text,
		argumentsError: text,
	});

const COST = fields({
	input: keep,
	output: keep,
	cacheRead: keep,
	cacheWrite: keep,
	total: keep,
	totalFromProvider: keep,
});
const USAGE = fields({
	input: keep,
	output: keep,
	cacheRead: keep,
	cacheWrite: keep,
	cacheWrite1h: keep,
	reasoning: keep,
	totalTokens: keep,
	cost: COST,
});

const TEXT_BLOCK = fields({ type: keep, text, textSignature: text });
const THINKING_BLOCK = fields({
	type: keep,
	thinking: text,
	thinkingSignature: keep,
	redacted: keep,
});
const IMAGE_BLOCK = fields({ type: keep, data: keep, mimeType: keep });
const OTHER_BLOCK = fields({ type: keep });

const ASSISTANT_BLOCK = oneOf([
	[[["type", "text"]], TEXT_BLOCK],
	[[["type", "thinking"]], THINKING_BLOCK],
	...TOOL_NAMES.map((name): [Array<[string, unknown]>, Shape] => [
		[
			["type", "toolCall"],
			["name", name],
		],
		toolCallBlock(keep, TOOL_ARGUMENTS[name]),
	]),
	[[["type", "toolCall"]], toolCallBlock(toolName, free)],
	[[], OTHER_BLOCK],
]);

const TOOL_RESULT_BLOCK = oneOf([
	[[["type", "text"]], TEXT_BLOCK],
	[[["type", "image"]], IMAGE_BLOCK],
	[[], OTHER_BLOCK],
]);

const ASSISTANT = fields({
	role: keep,
	content: list(ASSISTANT_BLOCK),
	api: keep,
	provider: keep,
	model: keep,
	responseModel: text,
	responseId: text,
	providerThinkingLevel: text,
	thinkingLevel: keep,
	diagnostics: free,
	usage: USAGE,
	stopReason: keep,
	deferred: free,
	errorMessage: text,
	rawStopReason: text,
	endTurn: keep,
	timestamp: keep,
	durationMs: keep,
});

const TOOL_RESULT = fields({
	role: keep,
	toolCallId: text,
	toolName,
	content: list(TOOL_RESULT_BLOCK),
	details: free,
	usage: USAGE,
	nestedCalls: free,
	isError: keep,
	timestamp: keep,
	durationMs: keep,
});

// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const isHandled = (message: unknown): message is Record<string, unknown> =>
	isRecord(message) && (message.role === "assistant" || message.role === "toolResult");

const maskerOf = (known: ReadonlySet<string>): Redactor => {
	const masker = new Redactor();
	masker.add(known, { toExtension: false });
	return masker;
};

/** 同一条消息里不同的工具调用标识处理后相同时，后出现的依次加 `-2`、`-3`。 */
function distinctToolCallIds(original: Record<string, unknown>, masked: unknown): void {
	if (!isRecord(masked)) return;
	const before = original.content;
	const after = masked.content;
	if (!Array.isArray(before) || !Array.isArray(after)) return;
	const byOriginal = new Map<string, string>();
	const taken = new Set<string>();
	for (const [index, block] of before.entries()) {
		const out: unknown = after[index];
		if (!isRecord(block) || block.type !== "toolCall" || typeof block.id !== "string") continue;
		if (!isRecord(out) || typeof out.id !== "string") continue;
		const seen = byOriginal.get(block.id);
		if (seen !== undefined) {
			out.id = seen;
			continue;
		}
		let id = out.id;
		for (let n = 2; taken.has(id); n += 1) id = `${out.id}-${n}`;
		out.id = id;
		taken.add(id);
		byOriginal.set(block.id, id);
	}
}

/** 按形状表处理一条 assistant 或 toolResult 消息；没有要打码的值时是 undefined。 */
function maskMessage(
	message: Record<string, unknown>,
	known: ReadonlySet<string>,
): PiMessage | undefined {
	const masker = maskerOf(known);
	if (masker.empty) return undefined;
	const assistant = message.role === "assistant";
	const masked = maskByShape(assistant ? ASSISTANT : TOOL_RESULT, message, masker);
	if (assistant) distinctToolCallIds(message, masked);
	return masked as PiMessage;
}

const ASSISTANT_KEPT = [
	"role",
	"api",
	"provider",
	"model",
	"thinkingLevel",
	"usage",
	"stopReason",
	"endTurn",
	"timestamp",
	"durationMs",
] as const;
const TOOL_RESULT_KEPT = [
	"role",
	"toolCallId",
	"usage",
	"isError",
	"timestamp",
	"durationMs",
] as const;

const copy = (from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
	return out;
};

const keptToolName = (name: unknown, placeholder: string): unknown =>
	typeof name === "string" && TOOL_NAME_SET.has(name) ? name : placeholder;

/** 只保留结构：协议字段照抄，自由内容换成占位，不经打码。 */
function omit(message: unknown, placeholder: string): PiMessage {
	if (!isHandled(message)) throw new Error("unexpected-role");
	const placeholderBlock = { type: "text", text: placeholder };
	if (message.role === "assistant") {
		const out = copy(message, ASSISTANT_KEPT);
		out.content = Array.isArray(message.content)
			? message.content.map((block: unknown) => {
					const b = isRecord(block) ? block : {};
					if (b.type === "toolCall") {
						return {
							type: "toolCall",
							id: b.id,
							name: keptToolName(b.name, placeholder),
							arguments: {},
						};
					}
					if (b.type === "thinking") return { type: "thinking", thinking: placeholder };
					return placeholderBlock;
				})
			: [placeholderBlock];
		if ("errorMessage" in message) out.errorMessage = placeholder;
		return out as PiMessage;
	}
	const out = copy(message, TOOL_RESULT_KEPT);
	out.toolName = keptToolName(message.toolName, placeholder);
	out.content = Array.isArray(message.content)
		? message.content.map((block: unknown) => {
				const b = isRecord(block) ? block : {};
				if (b.type === "image") return { type: "image", data: b.data, mimeType: b.mimeType };
				return placeholderBlock;
			})
		: [placeholderBlock];
	return out as PiMessage;
}

/** `message_end` 的处理函数：assistant 与 toolResult 消息按形状表处理。 */
export function createMessageEndHandler(
	deps: MessageEndDeps,
): (event: MessageEndEvent) => Promise<{ message: PiMessage } | undefined> {
	return async (event: MessageEndEvent) => {
		try {
			const message: unknown = event.message;
			if (!isHandled(message)) return undefined;
			if (!deps.state.fresh) deps.state.refresh();
			if (!deps.state.fresh) {
				deps.log("message-omitted");
				return { message: omit(message, OMITTED) };
			}
			const masked = maskMessage(message, deps.state.known);
			return masked === undefined ? undefined : { message: masked };
		} catch {
			try {
				deps.log("mask-failed");
				return { message: omit(event.message, MASK_FAILED) };
			} catch {
				deps.log("rebuild-failed");
				return deps.die();
			}
		}
	};
}

/** `before_agent_start` 的处理函数：读取本轮配置。 */
export function createTurnStartHandler(deps: {
	state: TurnState;
	log: (code: Code) => void;
}): () => Promise<undefined> {
	return async () => {
		try {
			deps.state.invalidate();
			if (!deps.state.refresh()) deps.log("turn-config-unreadable");
			return undefined;
		} catch {
			deps.log("failed");
			return undefined;
		}
	};
}

/** 按值处理任意值：字符串（对象的键和值）打码，其余原样。 */
export function maskValue(value: unknown, known: ReadonlySet<string>): unknown {
	const masker = maskerOf(known);
	return masker.empty ? value : maskByShape(free, value, masker);
}
