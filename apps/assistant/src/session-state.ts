/** 会话管理（sessions.ts）里每个会话、每一轮的状态，和它们刚登记时的样子（{@link newSession}、{@link newTurn}）。 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
	AssistantEvent,
	ErrorClass,
	PromptCommandBody,
	TurnLimit,
	TurnOutcome,
} from "@sfly/schema";
import type { Clock, Timer } from "./clock.js";
import type { PiProcess } from "./pi-process.js";
import { Redactor } from "./redact.js";
import { SteerBook } from "./steers.js";
import { Transcript } from "./transcript.js";
import { TurnTranslator } from "./translate.js";
import type { TurnWorkspace } from "./turn-workspace.js";

/** 助手服务结束这一轮的结局（停止、上限、结束会话、探不通工作台、等不到旧的进程……）。 */
export interface Ending {
	outcome: TurnOutcome;
	reason: string;
	limit?: TurnLimit;
	errorClass?: ErrorClass;
}

/** 一轮「在停止」（协议「停止一轮」）：从决定结束的那一刻（T0）起的几样东西。 */
export interface Stopping {
	ending: Ending;
	/** T0：决定结束这一轮的那一刻（助手服务自己的时钟）。 */
	t0: number;
	/** `clear_queue` 回应了（这之后还在 pi 队列里的插话是确定没送到的）。 */
	cleared: boolean;
	/** 等不到 `agent_settled`，开始结束 pi 进程了。 */
	killing: boolean;
	/** T0 加等 `agent_settled` 的时间、T0 加硬上限。 */
	timers: Timer[];
	/** 收到了 `end`：这一轮的 `turn_end` 发出之后关闭 pi 进程。 */
	closeAfter: boolean;
}

export interface Turn {
	number: number;
	startedAt: number;
	body: PromptCommandBody;
	translator: TurnTranslator;
	/** 用时的上限。 */
	timer: Timer | undefined;
	/** 这一轮的插话（steers.ts）。 */
	steers: SteerBook;
	/** 这一轮的 `prompt` 写给了 pi：停止时要 `clear_queue`、`abort`。 */
	prompted: boolean;
	/** pi 接受了 `prompt`：之后的插话直接交给 pi，之前收下的按收到的顺序交出去。 */
	accepted: boolean;
	/** 这一轮自己的 `prompt` 那条用户消息出现过了（之后的用户消息才是插话送到）。 */
	promptSeen: boolean;
	/** pi 报告过 `agent_settled`：没有东西在跑。 */
	settledByPi: boolean;
	/** 「在停止」：见 {@link Stopping}。 */
	stop: Stopping | undefined;
	ended: boolean;
	/** 这一轮的工作台（能力端口的地址）：工具结果说工作台连不上时，助手服务自己探它。 */
	address: string;
	/** 这一轮的工作台的名字：给人看的原因里写它，不写地址。 */
	workbenchName: string;
	/** 正在探工作台（不重复探）。 */
	probing: boolean;
	/** 探的时候 pi 报告停下来了：探完再定结局。 */
	settled: Record<string, unknown> | undefined;
	/** 开始前整理工作区时的取消（这一轮被停止、结束时用）。 */
	prepare: AbortController | undefined;
	/** 结束时在进行的提交（取消、期限）：助手服务退出、收到停止时用；没有在提交时 undefined。 */
	commit: CommitRun | undefined;
	/** 结局已经定了、正在提交：提交做完发 `turn_end`。没有在提交时 undefined。 */
	concluding: Promise<void> | undefined;
}

/** 一轮结束时的提交（{@link TurnWorkspace.commit}）：要发的 `platform`（`commit`）事件，和没有改动时工作区里的嵌套仓库（#786）。 */
export interface TurnCommit {
	/** 提交的 `platform` 事件；改动太多、这一轮没有提交时是 `commit_skipped` 提示（#752）。 */
	event?: AssistantEvent;
	nested?: { paths: string[]; more: boolean };
}

/** 一轮结束时在进行的提交：到了期限（`deadline`，时钟上的时刻）就取消；收到停止时期限可以缩短（{@link TurnWorkspace.shorten}）。 */
export interface CommitRun {
	controller: AbortController;
	deadline: number;
	timer: Timer | undefined;
}

export interface Session {
	id: string;
	dir: string;
	redactor: Redactor;
	process: PiProcess | undefined;
	/** 这个进程是按哪个工作台、哪个工作区起的：换了就重起。 */
	startedFor: { workbench: string; workdir: string } | undefined;
	/** 被关掉的进程退出之前：新进程等它。 */
	closing: Promise<void> | undefined;
	/** SIGKILL 之后还没退出、不再复用的旧进程（硬上限到了的那一轮的）：之后的一轮等它退出再起新的。 */
	stuck: PiProcess | undefined;
	/** 这个会话自己正在关的进程（回收、换工作区、`end`）：新的一轮要等它们退出再起 pi，所以算上限时和要起的新进程算一个。 */
	closingOwn: Set<PiProcess>;
	/**
	 * 新起的、**恢复检查还没做完**的 pi（检查做完之前这一轮就被结束了留下的）：下一轮复用它之前先把检查补做完，不能直接交
	 * `prompt`。检查做完（或者没有什么可检查的）就清成 undefined。
	 */
	unverified: PiProcess | undefined;
	/**
	 * 恢复不了、换了新会话之后**欠着**的东西：`text` 是还没交给 pi 的摘要（只有 pi 接受了带它的 `prompt` 才清掉，没清掉之前
	 * 每一轮都带着），`notice` 是还没发出的 `context_reset` 通知（发一次就清掉）。跟着会话走、不跟着进程：欠着的时候 pi 被关了、
	 * 起了新的，新的也是空会话，照样要交。
	 */
	owed: { text: string | undefined; notice: string | undefined } | undefined;
	/** 现在这个 pi 进程的临时目录（`TMPDIR`）。 */
	tmpDir: string | undefined;
	/** 「在做」的一轮（协议「一轮的状态」）；{@link stopping} 也在时它是「在等」的第 k 轮，还没开始。 */
	turn: Turn | undefined;
	/** 「在停止」的一轮（第 m 轮）。 */
	stopping: Turn | undefined;
	/** 最近一次收到发给这个会话的命令、或者最近一轮结束的时刻：回收空闲进程的依据（{@link IDLE_RECLAIM_MS}），也是「最久没用」的排序。 */
	lastActive: number;
	/** 闲置回收的计时（只在有活着的进程、没有一轮的时候挂着）。 */
	idleTimer: Timer | undefined;
	/** 这个会话的对话记录（见 transcript.ts）。 */
	transcript: Transcript;
}

/** 一个会话第一次登记时的状态：建会话目录（`<数据目录>/sessions/<会话 ID>`，只有属主可进），没有进程、没有一轮。 */
export function newSession(id: string, dataDir: string, clock: Clock): Session {
	const dir = join(dataDir, "sessions", id);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return {
		id,
		dir,
		redactor: new Redactor(),
		process: undefined,
		startedFor: undefined,
		closing: undefined,
		tmpDir: undefined,
		turn: undefined,
		stopping: undefined,
		stuck: undefined,
		closingOwn: new Set(),
		unverified: undefined,
		owed: undefined,
		lastActive: clock.now(),
		idleTimer: undefined,
		transcript: new Transcript(join(dir, "transcript.jsonl")),
	};
}

/** 一轮刚收到 `prompt` 时的状态：什么都还没发生（没有计时、没有插话、没有在停止）。 */
export function newTurn(session: Session, body: PromptCommandBody, clock: Clock): Turn {
	return {
		number: body.turn,
		startedAt: clock.now(),
		body,
		translator: new TurnTranslator(session.redactor),
		timer: undefined,
		steers: new SteerBook(),
		prompted: false,
		accepted: false,
		promptSeen: false,
		settledByPi: false,
		stop: undefined,
		ended: false,
		address: body.workbench.address,
		workbenchName: body.workbench.name,
		probing: false,
		settled: undefined,
		prepare: undefined,
		commit: undefined,
		concluding: undefined,
	};
}
