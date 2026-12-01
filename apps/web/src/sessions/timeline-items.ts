// 会话页时间线的条目和状态的类型，和几处共用的辅助（#844 从 timeline.ts 拆出）：最底层，不引用时间线的别的文件。
import type {
	ApprovableKind,
	CommitFile,
	ErrorClass,
	NoticeKind,
	PendingOperationStatus,
	SessionStatus,
	SessionTool,
	TurnLimit,
	TurnOutcome,
	WaitingFor,
} from "@sfly/schema";

export interface ToolResultInfo {
	isError: boolean;
	text: string;
	/** 结果太长，只显示了一部分：事件里的文字超过上限只留头尾，pi 自己也可能只留了末尾（命令的输出）或一部分（读文件），两种都是 true。 */
	truncated: boolean;
	/** 只有命令有；拿不到时没有。 */
	exitCode?: number;
	/** 只有编辑才有：改了什么（`tool_result.diff`）。 */
	diff?: string;
	durationMs: number;
}

export type TimelineItem =
	| {
			kind: "user";
			key: string;
			seq: number;
			at: string;
			/** 这句话自己的 ID（控制面收到时分配）：去重和对应用它，不靠文字。 */
			messageId: string;
			author: string;
			text: string;
			role: UserRole;
			/** 插话（`role` 为 `steer`）送到了没有；别的话是 null。 */
			delivery: SteerDelivery | null;
			/** `delivery` 为 `dropped` 时，`steer_dropped` 通知给的那句说明（里面写着是没有送到还是没有确认送到）。 */
			droppedNote: string | null;
			/** 在某一份 `steer_queue` 里出现过（推出「已送到」用，不显示）。 */
			queuedSeen: boolean;
	  }
	| {
			kind: "assistant";
			key: string;
			/** 整条消息到了才有（逐字出现的时候没有）。 */
			seq: number | null;
			text: string;
			/** 还在逐字出现，整条消息还没到。 */
			streaming: boolean;
	  }
	| {
			kind: "tool";
			key: string;
			callId: string;
			/** 只有结果、没有对上的调用（调用在更早的一页里）时没有。 */
			tool: SessionTool | null;
			title: string;
			/** 调用开始的时间（事件产生的时间）；没有对上的调用时没有。 */
			at: string | null;
			result: ToolResultInfo | null;
			/** 这一轮已经有了结局、却一直没有结果（被停止、到了上限、中断）：不再算在做，写「已中止」。 */
			abandoned: boolean;
			/**
			 * 开始这个调用时，还有别的调用在做（模型一次发出了好几个，它们同时跑）：这一行和那几行都标「并行」。
			 * 事件的先后是调用开始的先后，不是结束的先后——后开始的先出结果是对的，标记让人看得出它们是同时跑的。
			 */
			parallel: boolean;
			/**
			 * 正在跑的命令已经输出的**最后一段**（#545）：实时的 `tool_output` 追加、快照取代，同一个字段；至多
			 * `SESSION_EVENT_LIMITS.runningToolOutputBytes` 个 UTF-8 字节，不切开字符，不带截断的标记（前面的没有了）。
			 * 只在命令运行期间有值：结果（`result`）到了、调用被中止之后不再更新，结果到了就清空，改看 `result.text`。没有输出时是空字符串。
			 */
			output: string;
	  }
	| {
			kind: "notice";
			key: string;
			seq: number;
			noticeKind: NoticeKind;
			message: string;
			/** `steer_dropped`、`queue_cancelled` 带的那句话的 ID；别的提示是 null。 */
			messageId: string | null;
	  }
	| {
			kind: "turn_end";
			key: string;
			seq: number;
			at: string;
			turn: number;
			outcome: TurnOutcome;
			reason: string;
			steps: number | undefined;
			modelCalls: number | undefined;
			durationMs: number;
			limitKind: TurnLimit | undefined;
			errorClass: ErrorClass | undefined;
			/** 平台的提交没有记下改动、工作区里有嵌套仓库时它们的路径（#786，`turn_end.nested_repos`）；没有时 undefined。 */
			nestedRepos: { paths: string[]; more: boolean } | undefined;
	  }
	| RecordItem
	| CommitItem
	| OperationItem
	| {
			kind: "session_ended";
			key: string;
			seq: number;
			at: string;
			/** 结束它的人的昵称。 */
			by: string;
	  };

/** 平台在一轮结束时提交工作区的记录（`platform` 事件的 `commit`）：提交那一刻的文件统计和差异，事后改写 git 历史也改不了。 */

export interface CommitItem {
	kind: "commit";
	key: string;
	seq: number;
	at: string;
	/** 这个提交属于第几轮。 */
	turn: number;
	/**
	 * 这一轮之前留下的改动，在这一轮开始前补提交的（不是这一轮做的）：上一轮被打断留下的（它的 `turn` 比这一轮小），或者
	 * 会话开始之前工作区里就有的（{@link CommitItem.beforeSession}）。不知道这一轮是第几轮时（`turn_started` 在更早的一页里）
	 * 按这一轮自己的提交算。
	 */
	leftover: boolean;
	/** 会话开始之前工作区里就有的改动（第 1 轮开始前补提交的）：事件的 `turn` 是 1，它出现在这一轮的模型说话、调工具之前。`leftover` 也是 true。 */
	beforeSession: boolean;
	hash: string;
	files: CommitFile[];
	diff: string;
	/** 差异太长，只存了开头。 */
	truncated: boolean;
}

/**
 * 平台在会话里留下的记录（`platform` 事件的 `run`、`scenario_version`，#547）：助手用会话令牌触发了运行、保存了场景的版本，控制面在记下
 * 那条记录的同一个事务里写这条事件。依据是请求带着这个会话的令牌，不是模型在对话里怎么说；样式和助手的话明显不同（统一的样式在 #550）。
 */
export type RecordItem =
	| {
			kind: "run";
			key: string;
			seq: number;
			at: string;
			/** 是第几轮触发的。 */
			turn: number;
			runId: string;
			/** 触发那一刻的场景名。 */
			scenarioName: string;
			/** 触发时会话没勾选「联调时可以使用项目密钥」（#497，`results.ts` 的同名字段）。 */
			secretsWithheld: boolean;
	  }
	| {
			kind: "version";
			key: string;
			seq: number;
			at: string;
			turn: number;
			scenarioId: string;
			/** 保存那一刻的场景名。 */
			name: string;
			version: number;
	  };

/**
 * 待批准的操作的一次变化（`operation` 事件，#496）：会话令牌越权的请求存成了操作（`pending`），被批准之后执行完（`succeeded`、
 * `failed`），被拒绝、失效、作废。控制面写的，和运行、场景版本一样是平台记录。
 */
export interface OperationItem {
	kind: "operation";
	key: string;
	seq: number;
	at: string;
	turn: number;
	operationId: string;
	operationKind: ApprovableKind;
	status: PendingOperationStatus;
	/** 失败、作废、失效的原因（控制面写的）；其余为 null。 */
	outcome: string | null;
}

/**
 * 用户的一句话是什么：`turn` 开一轮的话；`steer` 插话（在做时说的）；`behind` 排在这一轮后面的话（停止途中说的，这一轮的结局写下之后
 * 开始它）；`cancelled` 排着的话被撤掉了（`queue_cancelled`）。
 */
export type UserRole = "turn" | "steer" | "behind" | "cancelled";

/** 插话送到了没有：`waiting` 等待送达，`delivered` 已送到，`dropped` 没有送到，`unknown` 不知道（刷新后读到在做的一轮里的插话）。 */

export type SteerDelivery = "waiting" | "delivered" | "dropped" | "unknown";

/** 排队的会话排第几、在等谁（`turn_queued`，或打开页面时会话视图里的）。 */

export interface TimelineQueue {
	position: number;
	waitingFor: WaitingFor | null;
}

export interface TimelineState {
	items: TimelineItem[];
	/** 会话此刻的状态：打开时取自会话视图，之后由 `turn_started`、`turn_end`、`session_ended` 推进。 */
	status: SessionStatus;
	/** 模型在思考，还没有文字或工具出来。 */
	thinking: boolean;
	/** 已处理的最大持久事件序号（0 表示还没有）：序号不大于它的持久事件不再处理。 */
	lastSeq: number;
	/** 已读到的最早的持久事件序号（往前翻页的 `before`）；一条也没有时为 null。 */
	oldestSeq: number | null;
	/** 更早的事件还有没有（会话接口的 `has_more`）。 */
	hasMore: boolean;
	/** 逐字出现的那一条助手的话的 key；没有时为 null。 */
	streamingKey: string | null;
	/** 逐字出现的助手的话的编号（给还没有序号的条目起 key）。 */
	streams: number;
	/** 有一轮在进行（`turn_started` 之后、`turn_end` 之前，按事件算）：这时说的不是插话的话，是排在这一轮后面的话。 */
	turnOpen: boolean;
	/**
	 * 有一句开一轮的话还没有等到它的 `turn_started`（会话空闲时说的话，项目里别的会话在做就排队）：只有这时一条 `turn_queued` 才让会话
	 * 变成排队中；补发完才放出来的、属于已经开始过的那一轮的 `turn_queued` 不算（它之后已经有了 `turn_started`）。
	 */
	awaitingStart: boolean;
	/** 最近一份 `steer_queue` 里的 `message_id`（还没送到的插话）；一轮开始、结束时清空。 */
	steerQueue: readonly string[];
	/** 排队中的位置和在等谁；不在排队时为 null。 */
	queue: TimelineQueue | null;
	/** 最近一个 `turn_started` 的轮次（还没有见到时为 0）：补提交（`leftover`）靠它认。 */
	currentTurn: number;
	/** 最近一条持久事件产生的时间（还没有时为 null）：等模型回复的那一行从这一刻起算已经等了多久。 */
	lastEventAt: string | null;
}

export const toolKey = (callId: string) => `tool:${callId}`;

/** 替换某一条（按 key），其余不动。 */

export const replaceItem = (
	items: TimelineItem[],
	key: string,
	update: (item: TimelineItem) => TimelineItem,
): TimelineItem[] => items.map((item) => (item.key === key ? update(item) : item));

/** 逐字出现的那一条定稿（不再逐字出现）；它的文字是空的就拿掉。 */

export const hasBehind = (items: readonly TimelineItem[]): boolean =>
	items.some((item) => item.kind === "user" && item.role === "behind");
