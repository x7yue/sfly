// 会话页时间线：快照（`snapshot`）和正在跑的命令的输出（#844 从 timeline.ts 拆出）。
import { SESSION_EVENT_LIMITS, type SessionEvent } from "@sfly/schema";
import {
	hasBehind,
	replaceItem,
	type TimelineItem,
	type TimelineState,
	toolKey,
} from "./timeline-items";

export const OUTPUT_TAIL_BYTES = SESSION_EVENT_LIMITS.runningToolOutputBytes;

const encoder = new TextEncoder();

const decoder = new TextDecoder();

/** 文字最后的至多 `max` 个 UTF-8 字节，不切开字符（开头落在一个字符中间时，这个字符整个不要）。 */

export function lastBytes(text: string, max: number): string {
	// 一个 UTF-16 单元最多 3 个字节：短的不用编码。
	if (text.length * 3 <= max) return text;
	const bytes = encoder.encode(text);
	if (bytes.length <= max) return text;
	let start = bytes.length - max;
	// UTF-8 的后续字节是 10xxxxxx：落在字符中间就往后挪到下一个字符的开头。
	while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start += 1;
	return decoder.decode(bytes.subarray(start));
}

type SnapshotEvent = Extract<SessionEvent, { type: "snapshot" }>;

/**
 * 快照（控制面内存里此刻的现场）并进时间线，取代、不追加（见文件开头）：
 * - 排位和在等谁：`queue_position` 有值、会话在排队（空闲的会话排上了队，别的标签页的话），或有话排在这一轮后面；
 * - 现场只在一轮之内有意义：快照说在做、页面也在做时才处理。
 */
export function applySnapshot(state: TimelineState, event: SnapshotEvent): TimelineState {
	let next = state;
	if (event.queue_position !== null) {
		const queue = { position: event.queue_position, waitingFor: event.waiting_for };
		if (event.status === "queued" && (state.status === "idle" || state.status === "queued")) {
			next = { ...next, status: "queued", awaitingStart: true, queue };
		} else if (event.status === "running" && state.status === "running" && hasBehind(state.items)) {
			next = { ...next, queue };
		}
	}
	if (event.status !== "running" || next.status !== "running") return next;
	next = snapshotText(next, event.partial_text);
	next = snapshotTool(next, event.running_tool);
	return snapshotSteers(next, event.steer_queue);
}

/** 快照里正在输出的那条助手消息已有的文字：取代逐字出现的那一条（没有就新起一条）；页面已有的不比它短时不动。 */

function snapshotText(state: TimelineState, text: string): TimelineState {
	if (text === "") return state;
	const key = state.streamingKey;
	const current = key === null ? undefined : state.items.find((item) => item.key === key);
	if (key !== null && current?.kind === "assistant") {
		// 页面已有的文字以快照结尾：控制面重启过，快照里只有重启之后的一段，页面的更全。
		if (current.text.endsWith(text)) return state;
		return {
			...state,
			thinking: false,
			items: replaceItem(state.items, key, (item) =>
				item.kind === "assistant" ? { ...item, text } : item,
			),
		};
	}
	const streams = state.streams + 1;
	const streamKey = `stream:${streams}`;
	return {
		...state,
		thinking: false,
		streams,
		streamingKey: streamKey,
		items: [
			...state.items,
			{ kind: "assistant", key: streamKey, seq: null, text, streaming: true },
		],
	};
}

/** 快照里正在跑的工具调用和它输出的最后一段：写进同一个调用那一行的 `output`；页面没有这一行时补一行。 */

function snapshotTool(state: TimelineState, tool: SnapshotEvent["running_tool"]): TimelineState {
	if (tool === null) return state;
	const key = toolKey(tool.call_id);
	const existing = state.items.find((item) => item.key === key);
	if (existing?.kind === "tool") {
		// 已经有结果或被中止的不动；页面已有的输出以快照的结尾时不动（同上）。
		if (existing.result !== null || existing.abandoned || existing.output.endsWith(tool.output)) {
			return state;
		}
		return {
			...state,
			items: replaceItem(state.items, key, (item) =>
				item.kind === "tool"
					? { ...item, output: lastBytes(tool.output, OUTPUT_TAIL_BYTES) }
					: item,
			),
		};
	}
	return {
		...state,
		items: [
			...state.items,
			{
				kind: "tool",
				key,
				callId: tool.call_id,
				tool: tool.tool,
				title: tool.title,
				at: null,
				result: null,
				abandoned: false,
				// 快照里不知道它开始时还有没有别的调用在做：不标并行。
				parallel: false,
				output: lastBytes(tool.output, OUTPUT_TAIL_BYTES),
			},
		],
	};
}

/**
 * 快照里还没送到模型的插话：在列表里的变成等待送达（同 `steer_queue`）。**不由「不在列表里」推出已送到**：控制面重启后快照里的
 * 队列是空的，而助手服务那边的队列还在；已送到靠这一轮结束，或之前在某一份列表里见过、之后又不在了（`steer_queue` 事件）。
 */
function snapshotSteers(
	state: TimelineState,
	entries: SnapshotEvent["steer_queue"],
): TimelineState {
	if (entries.length === 0) return state;
	const listed = new Set(entries.map((entry) => entry.message_id));
	return {
		...state,
		steerQueue: [...listed],
		items: state.items.map((item): TimelineItem => {
			if (item.kind !== "user" || item.role !== "steer") return item;
			if (item.delivery === "delivered" || item.delivery === "dropped") return item;
			return listed.has(item.messageId) ? { ...item, delivery: "waiting", queuedSeen: true } : item;
		}),
	};
}
