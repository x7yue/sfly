import type { SessionEvent, SessionStatus } from "@sfly/schema";
import {
	hasBehind,
	replaceItem,
	type TimelineItem,
	type TimelineQueue,
	type TimelineState,
	type ToolResultInfo,
	toolKey,
} from "./timeline-items";
import { applySnapshot, lastBytes, OUTPUT_TAIL_BYTES } from "./timeline-snapshot";

export type {
	CommitItem,
	OperationItem,
	RecordItem,
	SteerDelivery,
	TimelineItem,
	TimelineQueue,
	TimelineState,
	ToolResultInfo,
	UserRole,
} from "./timeline-items";
export { hasBehind } from "./timeline-items";
export { lastBytes } from "./timeline-snapshot";

/**
 * 会话页的时间线（#542）：由一个纯函数从会话事件序列算出，页面只认平台的会话事件（`@sfly/schema` 的 `SessionEvent`），
 * 不认识 pi。状态是 {@link TimelineState}，输入是已有的状态和一条事件：{@link applyEvent}。
 *
 * - 持久的事件（有 `seq`）同一个序号来两次不重复：先读最近一页历史、再接事件流（从最大序号之后），两边可能有重叠；
 * - `assistant_delta` 追加到当前这条助手的话里，之后的 `assistant_message` 用整条的文字替换它（以它为准）；
 * - `tool_call` 之后同一个 `call_id` 的 `tool_result` 落在同一行；一轮结束时还没有结果的行不再算在做；
 * - `thinking` 只留一个「在思考」的标记，有文字或工具出来就去掉（思考的内容不显示）；一轮不在进行时（`turn_end` 之后、
 *   会话已结束）才到的 `thinking` 和 `assistant_delta` 是迟到的，不处理，「思考中」不会挂着；
 * - 用户的话按 `message_id` 去重，不靠文字；用户的话分三种（{@link UserRole}）：开一轮的话；**插话**（`steer` 为 true，在做时说的）；
 *   **排在这一轮后面的话**（`steer` 为 false、却是在一轮进行中说的：控制面发出中止之后、结局写下之前说的话，协议「停止一轮」，
 *   是新的一轮的开头，不是插话），这一轮的结局写下之后会话是排队中，轮到它时 `turn_started` 把它变成开一轮的话；停止按钮这时写「撤掉排着的话」，点它、
 *   会话被停止时它被撤掉（`queue_cancelled`）；
 * - **插话送到了没有**（{@link SteerDelivery}）：`steer_queue` 是还没送到的完整列表，在最近一份里是「等待送达」，之前在某份里、
 *   之后不在了是「已送到」；`steer_dropped` 通知带着这句话的 `message_id`，按它对上，是「没有送到」（同一句话的通知只显示一次）；
 *   一轮结束时还没有 `steer_dropped` 的都算送到（协议「不变式」）；刷新后读到的历史里没有 `steer_queue`（不持久），在做的一轮里的插话在
 *   下一份 `steer_queue` 到之前不知道，**也不因为后来的一份列表里没有它就算送到**（它可能还没到助手服务手上）：在一份列表里见到它才变成
 *   等待送达，这一轮结束时照 `steer_dropped` 的有无定；往前翻页不动在做的一轮里已经有的插话；
 * - **补发的次序**（#544 评论 8）：补发（打开页面、重连）期间到的不持久的事件在补发完之后才放出来，会排在比它晚的持久事件后面。
 *   所以 `steer_queue` 只在一轮在做时才算，`turn_queued` 只在排队时才算，别的时候是晚到的、按「这一轮已经过去」丢掉；「已送到」只由
 *   「之前出现过、现在不在了」推出来，不因为一句话不在列表里就算送到；
 * - `turn_queued`（排第几、在等谁）记在 {@link TimelineState.queue}；`session_ended` 一行写会话已结束；
 * - `platform`（`commit`）是平台在一轮结束时提交工作区的记录（#546）：一行「这一轮改了 N 个文件 +a −b」，展开是文件列表和差异（{@link CommitItem}）；
 *   被打断那一轮留下的改动在下一轮开始前补提交，事件的 `turn` 比它所在的这一轮小（`leftover`）；第 1 轮开始之前工作区里就有的改动也在这一轮
 *   开始前补提交（`beforeSession`），事件的 `turn` 就是这一轮，靠位置认：它出现在这一轮的模型说话、调工具之前；
 * - `platform`（平台在会话里留下的记录，只有控制面写，助手说的话不进来）：`run`（助手触发了一次运行）和 `scenario_version`（保存了场景的一个版本）
 *   各一行（{@link RecordItem}，#547）；右侧的「成果」也从这些事件生成（`results.ts`）；
 * - `operation`（待批准的操作新建了、状态变了，#496）：每次一行平台记录（{@link OperationItem}），写种类和状态；「已批准，正在执行」
 *   不单独一行（批准之后马上就是执行的结果，那一行才是要看的），卡片在右栏（`PendingOperations`）；
 * - **正在跑的命令的输出**（#545）：`tool_output` 追加到同一个调用那一行的 {@link ToolItem.output}（只留最后
 *   `SESSION_EVENT_LIMITS.runningToolOutputBytes` 个 UTF-8 字节，不切开字符），结果到了之后清空、以 `result.text` 为准；
 * - **快照**（`snapshot`，#545）：控制面在补发读完、切到实时的那一刻发一条（重连的、刚打开的页面都收到）。它是控制面内存里的状态，页面按
 *   「取代」处理，不追加：`partial_text` 取代逐字出现的那条助手的话（页面已有的文字至少和它一样长、以它结尾时不动：控制面重启过时它只有
 *   重启之后的一段），`running_tool` 的输出写进同一个 {@link ToolItem.output}（页面没有这个调用的行时补一行），`steer_queue` 里的插话变成
 *   等待送达（**不由「不在列表里」推出已送到**：控制面重启后它是空的），排队中的位置和在等谁取自它；
 * - 这一版不认识的类型原样放过，不抛错。
 */

/**
 * 这个提交是不是会话开始之前留下的改动（第 1 轮开始前补提交的）：事件的 `turn` 是现在在做的第 1 轮，而这一轮里模型还没有说过话、
 * 没有调过工具、也没有出现过这样的提交（从最后一条往前数到这一轮自己的那句话为止）。平台的补提交在把 `prompt` 交给模型之前做，
 * 所以排在这些前面；这一轮自己的提交排在后面（做了事的一轮有模型的话或工具调用在前）。
 */
function beforeSession(state: TimelineState, turn: number): boolean {
	if (state.currentTurn !== 1 || turn !== 1) return false;
	for (let i = state.items.length - 1; i >= 0; i -= 1) {
		const item = state.items[i] as TimelineItem;
		// 运行、场景版本（#547）和待批准的操作（#496）那一行是模型做的事留下的，和说话、调工具一样：在它们后面的提交不是补提交。
		if (item.kind === "assistant" || item.kind === "tool") return false;
		if (item.kind === "run" || item.kind === "version" || item.kind === "operation") return false;
		if (item.kind === "commit" && item.beforeSession) return false;
		if (item.kind === "turn_end" || (item.kind === "user" && item.role === "turn")) return true;
	}
	return true;
}

export function emptyTimeline(
	status: SessionStatus,
	queue: TimelineQueue | null = null,
	turnOpen = false,
): TimelineState {
	return {
		items: [],
		status,
		thinking: false,
		lastSeq: 0,
		oldestSeq: null,
		hasMore: false,
		streamingKey: null,
		streams: 0,
		turnOpen,
		awaitingStart: status === "queued",
		steerQueue: [],
		queue,
		currentTurn: 0,
		lastEventAt: null,
	};
}

/** 一条持久事件的序号；不持久的事件（文字增量、思考、工具输出……）没有。 */

const seqOf = (event: SessionEvent): number | undefined =>
	"seq" in event && typeof event.seq === "number" ? event.seq : undefined;

function finishStreaming(state: TimelineState): Pick<TimelineState, "items" | "streamingKey"> {
	const key = state.streamingKey;
	if (key === null) return { items: state.items, streamingKey: null };
	const items = state.items.flatMap((item): TimelineItem[] => {
		if (item.key !== key || item.kind !== "assistant") return [item];
		return item.text.trim() === "" ? [] : [{ ...item, streaming: false }];
	});
	return { items, streamingKey: null };
}

/**
 * 一条会话事件进来，算出新的状态。持久的事件（有 `seq`）序号不大于 `lastSeq` 时原样返回（同一条来第二次）；
 * 不认识的类型原样返回。
 */
export function applyEvent(state: TimelineState, event: SessionEvent): TimelineState {
	const seq = seqOf(event);
	if (seq !== undefined && seq <= state.lastSeq) return state;
	const next = apply(state, event);
	if (seq === undefined) return next;
	return {
		...next,
		lastSeq: seq,
		oldestSeq: next.oldestSeq === null ? seq : Math.min(next.oldestSeq, seq),
		lastEventAt: "at" in event ? event.at : next.lastEventAt,
	};
}

/**
 * 助手这一轮在做、可是此刻页面上没有任何别的进行中的提示（没有逐字出现的话、没有在跑的工具）：模型在想，或者在等上游的回复。
 * 这段时间可以很长（第一次回复前二十几秒），人分不清是在想、卡住了还是断了（#550 评论 1）。
 *
 * - `thinking`：听到了「思考」（`thinking` 事件，**一段思考只发一次、也不存**）；
 * - `waiting`：没有听到。页面刚打开（刷新、换一台电脑）时那一次「思考」早就发过了，补不回来，补发的历史里只有这一轮开始；
 *   这时照样要有提示，不能等到下一条事件。`since` 是最近一条持久事件的时间，写「已等了多久」。
 *
 * 只在一轮在做时有：空闲、排队中、已结束没有；这一轮正在停止（有话排在后面）也没有，那时说「等模型回复」是错的。
 */
export function modelActivity(
	state: Pick<
		TimelineState,
		"status" | "turnOpen" | "thinking" | "streamingKey" | "items" | "lastEventAt"
	>,
): { kind: "thinking" } | { kind: "waiting"; since: string | null } | null {
	if (state.status !== "running" || !state.turnOpen) return null;
	if (state.streamingKey !== null || hasBehind(state.items)) return null;
	if (state.items.some((item) => item.kind === "tool" && item.result === null && !item.abandoned)) {
		return null;
	}
	return state.thinking ? { kind: "thinking" } : { kind: "waiting", since: state.lastEventAt };
}

const inTurn = (state: TimelineState): boolean =>
	state.status === "running" || state.status === "queued";

function apply(state: TimelineState, event: SessionEvent): TimelineState {
	switch (event.type) {
		case "user_message":
			// 同一句话（`message_id` 相同）不会有两个序号：补发和重叠时按它去重，连发两句相同的话仍是两句。
			if (state.items.some((item) => item.kind === "user" && item.messageId === event.message_id)) {
				return state;
			}
			return {
				...state,
				thinking: false,
				awaitingStart: state.awaitingStart || (!event.steer && !state.turnOpen),
				items: [
					...state.items,
					{
						kind: "user",
						key: `e${event.seq}`,
						seq: event.seq,
						at: event.at,
						messageId: event.message_id,
						author: event.author,
						text: event.text,
						// 在做时说的：`steer` 为 true 是插话；为 false、却有一轮在进行的是排在这一轮后面的话（停止途中说的）。
						role: event.steer ? "steer" : state.turnOpen ? "behind" : "turn",
						delivery: event.steer ? "waiting" : null,
						droppedNote: null,
						// 这句话的 `steer_queue` 比它的 `user_message` 先到（补发的次序）：已经在队列里了。
						queuedSeen: event.steer && state.steerQueue.includes(event.message_id),
					},
				],
			};
		case "turn_started":
			// 排在后面的话轮到了：它就是这一轮的开头。
			return {
				...state,
				status: "running",
				turnOpen: true,
				currentTurn: event.turn,
				awaitingStart: false,
				steerQueue: [],
				queue: null,
				items: state.items.map(
					(item): TimelineItem =>
						item.kind === "user" && item.role === "behind" ? { ...item, role: "turn" } : item,
				),
			};
		case "thinking":
			// 一轮已经结束（或会话已结束）之后才到的思考（补发历史期间到达的、乱序的）不让「思考中」挂着。
			if (!inTurn(state)) return state;
			return state.thinking ? state : { ...state, thinking: true };
		case "assistant_delta": {
			if (!inTurn(state)) return state;
			if (state.streamingKey !== null) {
				const key = state.streamingKey;
				return {
					...state,
					thinking: false,
					items: replaceItem(state.items, key, (item) =>
						item.kind === "assistant" ? { ...item, text: item.text + event.text } : item,
					),
				};
			}
			const streams = state.streams + 1;
			const key = `stream:${streams}`;
			return {
				...state,
				thinking: false,
				streams,
				streamingKey: key,
				items: [
					...state.items,
					{ kind: "assistant", key, seq: null, text: event.text, streaming: true },
				],
			};
		}
		case "assistant_message": {
			// 整条消息以它为准：替换逐字拼出来的文字；没有逐字出现过（刷新后读历史）就直接是一条。
			const key = state.streamingKey;
			if (key !== null && state.items.some((item) => item.key === key)) {
				const items = state.items.flatMap((item): TimelineItem[] => {
					if (item.key !== key || item.kind !== "assistant") return [item];
					return event.text.trim() === ""
						? []
						: [{ ...item, seq: event.seq, text: event.text, streaming: false }];
				});
				return { ...state, thinking: false, items, streamingKey: null };
			}
			if (event.text.trim() === "") return { ...state, thinking: false, streamingKey: null };
			return {
				...state,
				thinking: false,
				streamingKey: null,
				items: [
					...state.items,
					{
						kind: "assistant",
						key: `e${event.seq}`,
						seq: event.seq,
						text: event.text,
						streaming: false,
					},
				],
			};
		}
		case "tool_call": {
			const key = toolKey(event.call_id);
			const settled = finishStreaming(state);
			const existing = settled.items.find((item) => item.key === key);
			if (existing?.kind === "tool") {
				// 先到了结果、调用后到（读历史时调用在更早的一页里被跳过又补上）：把调用的信息补到这一行。
				return {
					...state,
					...settled,
					thinking: false,
					items: replaceItem(settled.items, key, (item) =>
						item.kind === "tool"
							? { ...item, tool: event.tool, title: event.title, at: event.at }
							: item,
					),
				};
			}
			// 开始它的时候还有别的调用在做：并行（两边都标）。
			const inFlight = (item: TimelineItem) =>
				item.kind === "tool" && item.result === null && !item.abandoned;
			const parallel = settled.items.some(inFlight);
			return {
				...state,
				...settled,
				thinking: false,
				items: [
					...(parallel
						? settled.items.map(
								(item): TimelineItem =>
									inFlight(item) && item.kind === "tool" ? { ...item, parallel: true } : item,
							)
						: settled.items),
					{
						kind: "tool",
						key,
						callId: event.call_id,
						tool: event.tool,
						title: event.title,
						at: event.at,
						result: null,
						// 一轮已经有了结局（或会话已结束）才到的调用：没有结果也不会再有，不转圈。
						abandoned: !inTurn(state),
						parallel,
						output: "",
					},
				],
			};
		}
		case "tool_result": {
			const key = toolKey(event.call_id);
			const result: ToolResultInfo = {
				isError: event.is_error,
				text: event.text,
				truncated: event.truncated,
				...(event.exit_code === undefined ? {} : { exitCode: event.exit_code }),
				...(event.diff === undefined ? {} : { diff: event.diff }),
				durationMs: event.duration_ms,
			};
			if (state.items.some((item) => item.key === key)) {
				return {
					...state,
					items: replaceItem(state.items, key, (item) =>
						item.kind === "tool" ? { ...item, result, abandoned: false, output: "" } : item,
					),
				};
			}
			// 没有对上的调用（它在更早的一页里）：先放一行只有结果的。
			return {
				...state,
				items: [
					...state.items,
					{
						kind: "tool",
						key,
						callId: event.call_id,
						tool: null,
						title: "",
						at: null,
						result,
						abandoned: false,
						parallel: false,
						output: "",
					},
				],
			};
		}
		case "notice": {
			const messageId = event.message_id ?? null;
			// 按 `message_id` 对上那句话：`steer_dropped` 是插话没有送到，`queue_cancelled` 是排着的话被撤掉了。
			let items = state.items;
			if (messageId !== null && event.kind === "steer_dropped") {
				items = items.map(
					(item): TimelineItem =>
						item.kind === "user" && item.role === "steer" && item.messageId === messageId
							? { ...item, delivery: "dropped", droppedNote: item.droppedNote ?? event.message }
							: item,
				);
			}
			let status: SessionStatus = state.status;
			let queue = state.queue;
			if (messageId !== null && event.kind === "queue_cancelled") {
				items = items.map(
					(item): TimelineItem =>
						item.kind === "user" &&
						(item.role === "behind" || item.role === "turn") &&
						item.messageId === messageId
							? { ...item, role: "cancelled" }
							: item,
				);
				// 排队的会话被停止：回到空闲；排在这一轮后面的话被撤掉：不再有排位。
				if (status === "queued") status = "idle";
				if (!hasBehind(items)) queue = null;
			}
			const cancelledAwait = event.kind === "queue_cancelled" && !hasBehind(items);
			// 同一句话的同一种提示只显示一次（`steer_dropped` 可能有两条：控制面写了「没有确认送到」，助手服务之后又确认没送到）。
			const shown =
				messageId !== null &&
				state.items.some(
					(item) =>
						item.kind === "notice" &&
						item.noticeKind === event.kind &&
						item.messageId === messageId,
				);
			return {
				...state,
				status,
				queue,
				awaitingStart: cancelledAwait ? false : state.awaitingStart,
				items: shown
					? items
					: [
							...items,
							{
								kind: "notice",
								key: `e${event.seq}`,
								seq: event.seq,
								noticeKind: event.kind,
								message: event.message,
								messageId,
							},
						],
			};
		}
		case "steer_queue": {
			// 这一轮不在做：晚到的（补发完才放出来的、属于已经过去的一轮的队列），不算。
			if (state.status !== "running") return state;
			const listed = new Set(event.messages.map((entry) => entry.message_id));
			return {
				...state,
				steerQueue: [...listed],
				items: state.items.map((item): TimelineItem => {
					if (item.kind !== "user" || item.role !== "steer") return item;
					if (item.delivery === "delivered" || item.delivery === "dropped") return item;
					if (listed.has(item.messageId)) return { ...item, delivery: "waiting", queuedSeen: true };
					// 不在列表里了：**只有之前在某一份列表里见过的**才算送到了（没送到的先有 `steer_dropped`）。没见过的不算：晚到的
					// 旧队列里本来就没有它；刷新后读到的（`unknown`）也不算——它可能还没到助手服务手上（这一轮的 `prompt` 还没得到
					// 回应、转发还在路上），这时另一句送到了，列表里没有它不等于它送到了。它留着不知道，在一份列表里见到了才变成
					// 等待送达，这一轮结束时照 `steer_dropped` 的有无定。
					return item.queuedSeen ? { ...item, delivery: "delivered" } : item;
				}),
			};
		}
		case "turn_queued": {
			const queue = { position: event.position, waitingFor: event.waiting_for };
			// 空闲的会话说的话排队了（还在等它的 `turn_started`）：会话变成排队中。
			if ((state.status === "idle" || state.status === "queued") && state.awaitingStart) {
				return { ...state, status: "queued", queue };
			}
			// 排在这一轮后面的话（会话仍在做）：位置前进了。
			if (state.status === "running" && hasBehind(state.items)) return { ...state, queue };
			// 其余是晚到的（补发的次序，属于已经过去的一轮）：不算。
			return state;
		}
		case "turn_end": {
			// 同一轮只有一个结局（控制面只记第一条，后到的不记、不发布）：这一轮的结局已经画过，后来的（旧版本留下的、
			// 重复的）不再画一行；下一轮在做时，上一轮迟到的重复结局也不能把会话改回空闲。
			if (state.items.some((item) => item.kind === "turn_end" && item.turn === event.turn)) {
				return state;
			}
			const settled = finishStreaming(state);
			// 一轮结束时还没有 `steer_dropped` 的插话都送到了（协议「不变式」）；排着话的会话这时是排队中，轮到它时 `turn_started` 开始它。
			const finished = settled.items.map((item): TimelineItem => {
				if (item.kind === "tool" && item.result === null) return { ...item, abandoned: true };
				if (
					item.kind === "user" &&
					item.role === "steer" &&
					(item.delivery === "waiting" || item.delivery === "unknown")
				) {
					return { ...item, delivery: "delivered" };
				}
				return item;
			});
			return {
				...state,
				...settled,
				thinking: false,
				turnOpen: false,
				awaitingStart: hasBehind(finished),
				steerQueue: [],
				// 会话已经结束就保持结束（`session_ended` 比这一轮的 `turn_end` 晚到的情况不存在，稳妥起见）。
				status: state.status === "ended" ? "ended" : hasBehind(finished) ? "queued" : "idle",
				queue: hasBehind(finished) ? state.queue : null,
				items: [
					...finished,
					{
						kind: "turn_end",
						key: `e${event.seq}`,
						seq: event.seq,
						at: event.at,
						turn: event.turn,
						outcome: event.outcome,
						reason: event.reason,
						steps: event.steps,
						modelCalls: event.model_calls,
						durationMs: event.duration_ms,
						limitKind: event.limit_kind,
						errorClass: event.error_class,
						nestedRepos: event.nested_repos && {
							paths: event.nested_repos,
							more: event.nested_repos_more ?? false,
						},
					},
				],
			};
		}
		case "session_ended":
			return {
				...state,
				status: "ended",
				thinking: false,
				turnOpen: false,
				awaitingStart: false,
				steerQueue: [],
				queue: null,
				items: [
					...state.items,
					{
						kind: "session_ended",
						key: `e${event.seq}`,
						seq: event.seq,
						at: event.at,
						by: event.by,
					},
				],
			};
		case "platform":
			// 提交（#546）、运行和场景版本（#547）各一行；别的 `platform` 类型这一版不渲染。
			if (event.kind === "commit") {
				return {
					...state,
					items: [
						...state.items,
						{
							kind: "commit",
							key: `e${event.seq}`,
							seq: event.seq,
							at: event.at,
							turn: event.turn,
							leftover:
								state.currentTurn > 0 &&
								(event.turn < state.currentTurn || beforeSession(state, event.turn)),
							beforeSession: beforeSession(state, event.turn),
							hash: event.hash,
							files: event.files,
							diff: event.diff,
							truncated: event.truncated,
						},
					],
				};
			}
			if (event.kind === "run") {
				return {
					...state,
					items: [
						...state.items,
						{
							kind: "run",
							key: `e${event.seq}`,
							seq: event.seq,
							at: event.at,
							turn: event.turn,
							runId: event.run_id,
							scenarioName: event.scenario_name,
							secretsWithheld: event.secrets_withheld === true,
						},
					],
				};
			}
			if (event.kind === "scenario_version") {
				return {
					...state,
					items: [
						...state.items,
						{
							kind: "version",
							key: `e${event.seq}`,
							seq: event.seq,
							at: event.at,
							turn: event.turn,
							scenarioId: event.scenario_id,
							name: event.name,
							version: event.version,
						},
					],
				};
			}
			return state;
		case "operation":
			// 批准之后、执行出结果之前的「正在执行」不单独一行：紧接着就是执行的结果。
			if (event.status === "executing") return state;
			return {
				...state,
				items: [
					...state.items,
					{
						kind: "operation",
						key: `e${event.seq}`,
						seq: event.seq,
						at: event.at,
						turn: event.turn,
						operationId: event.operation_id,
						operationKind: event.kind,
						status: event.status,
						outcome: event.outcome,
					},
				],
			};
		case "tool_output": {
			// 追加到同一个调用那一行的 `output`（只留最后一段）。没有这一行（调用在更早的一页里、控制面重启后才连上）、
			// 已经有结果或被中止的：不认，快照会带上现场。
			const key = toolKey(event.call_id);
			const target = state.items.find((item) => item.key === key);
			if (target?.kind !== "tool" || target.result !== null || target.abandoned) return state;
			return {
				...state,
				items: replaceItem(state.items, key, (item) =>
					item.kind === "tool"
						? { ...item, output: lastBytes(item.output + event.text, OUTPUT_TAIL_BYTES) }
						: item,
				),
			};
		}
		case "snapshot":
			return applySnapshot(state, event);
		default:
			// 以后才有的类型：这一版不渲染。
			return state;
	}
}

/** 正在跑的命令的输出留多少字节（`ToolItem.output`）。 */
