// 会话页时间线：读历史、往前翻页、排队中的视图（#844 从 timeline.ts 拆出）。
import type { SessionEvent, SessionStatus } from "@sfly/schema";
import { applyEvent, emptyTimeline } from "./timeline";
import {
	hasBehind,
	type TimelineItem,
	type TimelineQueue,
	type TimelineState,
} from "./timeline-items";

/**
 * 读到的这一段事件开头，有没有一轮已经在进行（它的 `turn_started` 在更早的一页里）：这一段里先出现的是 `turn_end`，就是有；先出现的是
 * `turn_started`，或者两个都没有，就没有。用来分清这一段开头的话是开一轮的话，还是排在这一轮后面的话。两个都没有（整段都在同一轮里、
 * `turn_started` 在更早的一页）时分不出来，那时「有话排在这一轮后面」由会话视图的排位说了算（{@link initialTimeline}）。
 */
function startsInTurn(events: readonly SessionEvent[]): boolean {
	for (const event of events) {
		if (event.type === "turn_end") return true;
		if (event.type === "turn_started") return false;
	}
	return false;
}

/** 最后一句开一轮的话（不是插话）改成排在这一轮后面的话。 */

function markLastTurnWordsBehind(items: readonly TimelineItem[]): TimelineItem[] {
	let last = -1;
	items.forEach((item, index) => {
		if (item.kind === "user" && item.role === "turn") last = index;
	});
	return items.map((item, index) =>
		index === last && item.kind === "user" ? { ...item, role: "behind" } : item,
	);
}

/** 有话排在这一轮后面（停止途中说的，还没有开始）。 */

/**
 * 由读到的一段历史（持久事件）重新判断插话的送达：有 `steer_dropped` 的是没有送到；它之后这一轮已经有了结局的（没有 `steer_dropped`）是
 * 送到了；其余（读到在做的一轮里的插话）在下一份 `steer_queue` 到之前不知道。读历史（打开、往前翻页）之后调用，每条事件落在哪一页都一样。
 * `upTo` 之后的不动：往前翻页只重判新读进来的那一段，在做的一轮里已经有的插话（等待送达、不知道）保持原样。
 */
function resolveSteers(items: readonly TimelineItem[], upTo = items.length): TimelineItem[] {
	const dropped = new Map<string, string>();
	for (const item of items) {
		if (item.kind === "notice" && item.noticeKind === "steer_dropped" && item.messageId !== null) {
			if (!dropped.has(item.messageId)) dropped.set(item.messageId, item.message);
		}
	}
	let lastEnd = -1;
	items.forEach((item, index) => {
		if (item.kind === "turn_end") lastEnd = index;
	});
	return items.map((item, index): TimelineItem => {
		// `upTo` 之后的不动（往前翻页只重判新读进来的那一段，在做的一轮里已经有的插话保持原样）。
		if (index >= upTo || item.kind !== "user" || item.role !== "steer") return item;
		const note = dropped.get(item.messageId);
		if (note !== undefined)
			return { ...item, delivery: "dropped", droppedNote: item.droppedNote ?? note };
		if (item.delivery === "dropped" || item.delivery === "delivered") return item;
		return { ...item, delivery: index < lastEnd ? "delivered" : "unknown" };
	});
}

/** 有一轮在进行：思考和文字增量只在这时有意义（它们不持久，一轮结束之后才到的是迟到的）。 */

/**
 * 会话页打开时的状态：会话视图里的状态，加上最近一页持久事件（序号升序）。状态以会话视图为准（那是读取这一刻的），
 * 不由这一页历史推出来；`hasMore` 是接口的 `has_more`。
 */
export function initialTimeline(
	status: SessionStatus,
	events: readonly SessionEvent[],
	hasMore: boolean,
	queue: TimelineQueue | null = null,
): TimelineState {
	const built = events.reduce(applyEvent, emptyTimeline(status, null, startsInTurn(events)));
	// 在做、而且视图里有排位：有话排在这一轮后面（停止途中说的）。这一页里没有这一轮的 `turn_started`（在更早的一页）时按事件认不出
	// 它，那句话是最后一句不是插话的话。
	const markBehind = status === "running" && queue !== null && !hasBehind(built.items);
	const items = markBehind ? markLastTurnWordsBehind(built.items) : built.items;
	return {
		...built,
		status,
		thinking: false,
		hasMore,
		// 有一轮在进行取自会话视图（读取这一刻的），不由这一页历史推出来；排位和在等谁也取自视图。
		turnOpen: status === "running",
		awaitingStart: status === "queued" || (status === "running" && hasBehind(items)),
		steerQueue: [],
		queue,
		items: resolveSteers(items),
	};
}

/**
 * 说话之后核对的会话视图说这个会话在排队（`status` 为 `queued`、有排位）：空闲的会话说的话排上了队、项目里没有会话在做时控制面不推
 * `turn_queued`（要等这一刻开始才推；暂停着的项目要等兜底），页面自己从视图里得知。`after` 是**发出这句话时**页面上最大的序号：
 * 视图是在控制面取的，回应到浏览器之前这句话可能已经开始又结束了（`turn_end`），或者被移出了队列（`queue_cancelled`），这些事件比视图新，
 * **以事件为准，不用这份视图**（序号大于 `after` 的结局或撤掉）。只对空闲或排队中的有效：已经在做、已经结束的（开始的事件比响应先到）不改。
 * 这句话自己的 `user_message` 比视图先到是常态（序号也大于 `after`），不算。
 */
export function applyQueuedView(
	state: TimelineState,
	queue: TimelineQueue,
	after: number,
): TimelineState {
	if (state.status !== "idle" && state.status !== "queued") return state;
	const settled = state.items.some(
		(item) =>
			"seq" in item &&
			item.seq !== null &&
			item.seq > after &&
			(item.kind === "turn_end" ||
				(item.kind === "notice" && item.noticeKind === "queue_cancelled")),
	);
	if (settled) return state;
	return { ...state, status: "queued", awaitingStart: true, queue };
}

/**
 * 往前翻页：把更早的一页持久事件（序号升序）放到已有的前面。状态、逐字出现的话和 `lastSeq` 不变；
 * 只有结果、没有对上调用的行（调用在这一页里）和这一页里一直没有结果的调用行会接上。
 */
export function prependHistory(
	state: TimelineState,
	events: readonly SessionEvent[],
	hasMore: boolean,
): TimelineState {
	const older = events.reduce(applyEvent, emptyTimeline(state.status, null, startsInTurn(events)));
	// 这一页里没有结果的调用：结果在后面一页里（已经读进来了，是只有结果的那一行）就合上，否则不再算在做。
	const orphans = new Map(
		state.items.flatMap((item) =>
			item.kind === "tool" && item.tool === null && item.result
				? [[item.callId, item] as const]
				: [],
		),
	);
	const merged = older.items.map((item): TimelineItem => {
		if (item.kind !== "tool" || item.result !== null) return item;
		const orphan = orphans.get(item.callId);
		return orphan?.kind === "tool"
			? { ...item, result: orphan.result }
			: { ...item, abandoned: true };
	});
	const joined = new Set(
		merged.flatMap((item) => (item.kind === "tool" && item.result !== null ? [item.key] : [])),
	);
	const rest = state.items.filter(
		(item) => !(item.kind === "tool" && item.tool === null && joined.has(item.key)),
	);
	return {
		...state,
		// 只重判新读进来的这一段：在做的一轮里已经有的插话（等待送达、不知道）不能被这次读历史改掉。
		items: resolveSteers([...merged, ...rest], merged.length),
		oldestSeq:
			older.oldestSeq === null
				? state.oldestSeq
				: Math.min(older.oldestSeq, state.oldestSeq ?? older.oldestSeq),
		hasMore,
		streams: Math.max(state.streams, older.streams),
	};
}
