import { recordableAgentTimeMs } from "../agents/agent-clock.js";
import type { AgentConnection } from "../agents/agent-hub.js";
import { type AgentRef, sameAgent } from "../agents/agent-ref.js";
import { ON_AGENT, type TaskStatus } from "../db/schema.js";
import { taskAgent } from "../engine/step.js";
import type { SecretSet } from "../logs/secrets.js";
import type { ProjectId } from "../projects/project-id.js";
import { isUuid } from "../util/uuid.js";

/**
 * 任务上报的准入（docs/ARCHITECTURE.md「任务上报的准入」）：Agent 上报的每一类消息进来时都要回答同一组问题——这个任务存在吗、
 * 是这台 Agent 的吗、尝试号对吗、任务还在接收这种上报的状态吗、过了保留期吗、时间怎么折算、哪些值要打码。这些问题只在这里回答：
 * 各类上报在 {@link REPORT_RULES} 里声明自己的规则（核不核对尝试号、哪些状态接收、按哪一列算保留期），经 {@link admitReport}
 * 一个入口拿到准入的结果再写。新增一类上报只加一条规则，不再写一遍这组判断。
 *
 * 判断本身（{@link rejectionOf}、{@link accepting}）是纯函数：结果和产物在自己的锁里读到任务行（引擎的事务、产物的写入），
 * 也用它们回答，不另写一份。
 */

/** 收到时任务还接收这种上报的状态。 */
type StatusRule = {
	accepts: (task: { status: TaskStatus; startedAt: Date | null }) => boolean;
	/**
	 * 在哪里看状态：`admission` 在准入时看（{@link admitReport} 要求任务带着状态）；`lock` 只在写入的事务里锁住任务行之后看
	 * （{@link accepting}），准入时不看——动作明细就是这样：迟到的一批先过运行的闸门（副本已删时计数），再在事务里丢弃。
	 */
	checked: "admission" | "lock" | "admission_and_lock";
};

/** 一类上报的规则。 */
export interface ReportRule {
	/** 消息里的尝试号要和任务的一致（任务 ID 本身已经含尝试号，见 `engine/ids.ts`；这里核对消息里写的那个）。 */
	attempt: boolean;
	/** 只在这些状态接收；没有时任何状态都接收（任务结束之后迟到的由运行的闸门兜住，见 {@link admitReport}）。 */
	status?: StatusRule;
	/**
	 * 过了保留期就不收：`run` 看运行的 `purged_at`，`metrics` 看指标自己的 `metrics_purged_at`（指标保留期单独设）；
	 * `none` 不看，只靠运行的闸门（保留期清理会删掉加密副本）。
	 */
	retention: "run" | "metrics" | "none";
}

const running = ({ status }: { status: TaskStatus }) => status === "running";
const onAgent = ({ status }: { status: TaskStatus }) =>
	(ON_AGENT as readonly string[]).includes(status);

/**
 * 各类上报的规则：这张表就是「谁在什么时候收什么」的全部差别，判断只有一份。
 * - 日志、进度、指标、通知：任何状态都收（任务刚结束时 Agent 还在补发的不丢；迟到太久的由运行的闸门丢弃并计数）。
 * - 动作摘要、明细：只在执行中收（规格 #345：任务结束时未结束的动作定格）；摘要准入时就看，明细在事务里看（见 {@link StatusRule}）。
 * - 结果：派发阶段和执行阶段（`ON_AGENT`）收，核对尝试号；在引擎的事务里锁住任务行判断。
 * - 产物：派发阶段、执行阶段收，取消了的也收（取消前开始执行的任务在清理时保存的产物）；HTTP 上传，归属由凭据检查。
 */
export const REPORT_RULES = {
	logs: { attempt: false, retention: "none" },
	progress: { attempt: false, retention: "none" },
	metrics: { attempt: true, retention: "metrics" },
	notification: { attempt: false, retention: "none" },
	action_summary: {
		attempt: false,
		status: { accepts: running, checked: "admission_and_lock" },
		retention: "run",
	},
	action_batch: {
		attempt: false,
		status: { accepts: running, checked: "lock" },
		retention: "run",
	},
	result: { attempt: true, status: { accepts: onAgent, checked: "lock" }, retention: "none" },
	artifact: {
		attempt: false,
		status: {
			// dispatched 也接受：TaskStarted（gRPC）可能比产物上传（HTTP）晚到。
			accepts: (task) =>
				task.status === "dispatched" ||
				task.status === "running" ||
				(task.status === "cancelled" && task.startedAt !== null),
			checked: "lock",
		},
		retention: "run",
	},
} as const satisfies Record<string, ReportRule>;

/** 准入要读到的任务信息。 */
export interface ReportTask {
	runId: string;
	attempt: number;
	/** 任务派给的 Agent（`engine/step.ts` 的 `taskAgent`）；还没派发时为 undefined。 */
	agent: AgentRef | undefined;
	/** 规则在准入时看状态时要带上。 */
	status?: TaskStatus;
	startedAt?: Date | null;
	/** 按规则的 `retention` 那一列，已经过了保留期（规则要看保留期时要带上）。 */
	purged?: boolean;
}

/** 从任务行（和它所在运行的 `purged_at`）读出准入要的任务信息。 */
export function reportTask(
	task: {
		runId: string;
		attempt: number;
		projectId: ProjectId;
		agentName: string | null;
		status?: TaskStatus;
		startedAt?: Date | null;
	},
	purgedAt?: Date | null,
): ReportTask {
	return {
		runId: task.runId,
		attempt: task.attempt,
		agent: taskAgent(task),
		...(task.status === undefined ? {} : { status: task.status }),
		...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
		...(purgedAt === undefined ? {} : { purged: purgedAt !== null }),
	};
}

/** 不收的原因。 */
export type Rejection = "missing" | "not_mine" | "attempt" | "not_accepting" | "purged";

/**
 * 这条上报收不收（不看运行的闸门）：任务存在、派给的是发来的这台 Agent、尝试号对（规则要求时）、准入时看的状态接收、
 * 没过保留期。收时返回 undefined。`from` 是发来的 Agent；产物上传由凭据检查过归属，传 {@link CHECKED_BY_CREDENTIAL}。
 */
export function rejectionOf(
	rule: ReportRule,
	task: ReportTask | undefined,
	from: AgentRef | typeof CHECKED_BY_CREDENTIAL,
	report: { attempt?: number },
): Rejection | undefined {
	if (!task) return "missing";
	if (from !== CHECKED_BY_CREDENTIAL && (task.agent === undefined || !sameAgent(task.agent, from)))
		return "not_mine";
	if (rule.attempt && task.attempt !== report.attempt) return "attempt";
	if (rule.status && rule.status.checked !== "lock") {
		if (task.status === undefined)
			throw new Error("这类上报准入时要看任务状态，读任务时要带上 status");
		if (!rule.status.accepts({ status: task.status, startedAt: task.startedAt ?? null }))
			return "not_accepting";
	}
	if (rule.retention !== "none") {
		if (task.purged === undefined)
			throw new Error("这类上报准入时要看保留期，读任务时要带上 purged");
		if (task.purged) return "purged";
	}
	return undefined;
}

/** 产物上传：归属由凭据检查过（`auth/access-guard.ts` 的 `assigned_task`），准入不再核对。 */
export const CHECKED_BY_CREDENTIAL = Symbol("checked by credential");

/**
 * 写入的事务里锁住任务行之后，任务还接收这类上报吗（规则在锁里看状态时用；规则没有状态要求时总是接收）。
 * 和结束任务的写入互斥：任务结束之后不会再写进来。
 */
export function accepting(
	rule: ReportRule,
	locked: { status: TaskStatus; startedAt?: Date | null } | undefined,
): boolean {
	if (!locked) return false;
	return (
		rule.status?.accepts({ status: locked.status, startedAt: locked.startedAt ?? null }) ?? true
	);
}

/** 准入之后交给写入的东西：任务、时间怎么折算、打码用的值集合。 */
export interface Admitted<T extends ReportTask> {
	task: T;
	/** 单调时钟读数 → 控制面时间；消息没带读数时是收到这条消息的时刻（`ConnectionClock.controlPlaneTime`）。 */
	controlPlaneTime(monotonicMs: bigint | number): Date;
	/** Agent 时间（Unix 毫秒，任意值）→ 能记录的 Unix 毫秒（超出范围按边界值，ADR 0018）。 */
	agentTimeMs(unixMs: bigint | number): number;
	/** 写进库之前打码用的值集合（运行的闸门给的，见 {@link ReportGate}）。 */
	secrets: SecretSet;
}

/**
 * 运行的闸门（`TaskLogs.withRunSecrets`）：拿着它做 `write`，给出打码用的值集合；运行的加密副本已经删除（运行结束、全部尝试离手，
 * 或者过了保留期）时这条上报丢弃、计数，返回 undefined。
 */
export type ReportGate = <R>(
	runId: string,
	write: (secrets: SecretSet) => Promise<R>,
) => Promise<R | undefined>;

/** 读任务：`get` 读（可以是缓存）；`reread` 在缓存的任务不是发来的这台 Agent 的时候重新读一次（缓存可能是派发之前读到的）。 */
export interface ReportTaskSource<T extends ReportTask> {
	get(): Promise<T | undefined>;
	reread?(): Promise<T | undefined>;
}

/**
 * 一条上报的准入：只此一处回答这组问题，各类上报拿结果写。任务 ID 不是 UUID、任务不存在、不是这台 Agent 的、尝试号不对、
 * 状态不收、过了保留期：丢弃，返回 undefined（这些只可能是断线补发的旧消息或者冒充的消息，不报错、不计数）。都收时拿着运行的闸门做
 * `write`：加密副本已经删除时丢弃、计数（{@link ReportGate}）。`receivedAt` 是收到这条消息的时刻，调用方在消息一到就取
 * （之后同一任务的写入要排队）。
 */
export async function admitReport<T extends ReportTask, R>(
	gate: ReportGate,
	conn: Pick<AgentConnection, "ref" | "clock">,
	rule: ReportRule,
	report: { taskId: string; attempt?: number },
	receivedAt: Date,
	source: ReportTaskSource<T>,
	write: (admitted: Admitted<T>) => Promise<R>,
): Promise<R | undefined> {
	if (!isUuid(report.taskId)) return undefined;
	let task = await source.get();
	if (task && source.reread && rejectionOf(rule, task, conn.ref, report) === "not_mine")
		task = await source.reread();
	if (rejectionOf(rule, task, conn.ref, report) !== undefined || !task) return undefined;
	const admittedTask = task;
	return gate(admittedTask.runId, (secrets) =>
		write({
			task: admittedTask,
			controlPlaneTime: (monotonicMs) => conn.clock.controlPlaneTime(monotonicMs, receivedAt),
			agentTimeMs: recordableAgentTimeMs,
			secrets,
		}),
	);
}
