import {
	ACTION_LIMITS,
	ActionResult,
	type ActionSummaryView,
	type CurrentAction,
	type EndedActionView,
	type RunningActionView,
	type TaskStatus,
} from "@sfly/schema";
import { z } from "zod";
import { recordableAgentTimeMs } from "../agents/agent-clock.js";
import type { StoredActionSummary } from "../db/schema.js";
import type { SecretSet } from "../logs/secrets.js";
import {
	actionField,
	actionName,
	actionReason,
	maskedCurrentAction,
	mergeFields,
} from "./action-text.js";

/**
 * 动作摘要（规格 #345）的纯逻辑：解析 SDK 写的 `action_summary` 事件（格式见 sdk/python/src/sfly/context.py），
 * 换成接口里的 {@link ActionSummaryView}，选出此刻在做的动作（{@link CurrentAction}）。
 *
 * - 时间：事件里每个时刻都有 Agent 时间（`ts`）和单调时钟读数（`mono`）；控制面时间由读数按连接的对应关系折算
 *   （ADR 0018），耗时用两个读数的差，Agent 时间原样记下。
 * - 上限：正在做的、最近结束的、最近失败的按 SDK 的上限截断，被改过的 SDK 也写不出更长的摘要。
 * - 任务结束以后，正在做的动作由读取的一方当作空的（{@link summaryOfTask}、{@link currentActionOfTask}）：
 *   任务怎么结束（成功、失败、取消、`agent_lost`）都一样，不用在每个结束的地方改存下的摘要。
 */

/**
 * 摘要里最多列多少种名称（`ACTION_LIMITS.summaryNames`）：SDK 也只列这么多种（按第一次出现的先后，之后新的名称不进摘要），
 * 名称里带订单号这样的写法不会让每秒一份的摘要越来越大；这里是兜底（被改过的 SDK 列得更多时也只存前这么多种），
 * 合计和其余字段照常。
 */
export const SUMMARY_NAMES_LIMIT = ACTION_LIMITS.summaryNames;

/**
 * 动作的字段：字段名 → 值，都是字符串。字段名是节点代码起的，可以叫 `__proto__`（#917）：`z.record` 解析时会悄悄去掉这个键，
 * 摘要里就少了这个字段，所以这里只检查、不重建，原样留下解析 JSON 得到的对象（键都是它自己的）。
 */
const Fields = z.custom<Record<string, string>>(
	(value) =>
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.values(value).every((v) => typeof v === "string"),
	"字段要是字段名到字符串的对象",
);

const Running = z.object({
	id: z.number().int(),
	parent: z.number().int().nullable(),
	depth: z.number().int().nonnegative(),
	name: z.string(),
	fields: Fields,
	ts: z.number(),
	mono: z.number(),
});

const Ended = Running.extend({
	end_ts: z.number(),
	end_mono: z.number(),
	result: ActionResult,
	reason: z.string().nullable(),
});

const NameCount = z.object({
	name: z.string(),
	total: z.number().int(),
	failed: z.number().int(),
	reported: z.number().int(),
	capped_ts: z.number().nullable(),
	capped_mono: z.number().nullable(),
});

/** 没进名称表的名称合在一起的计数（SDK 的 `unlisted`）。 */
const Unlisted = z.object({
	total: z.number().int(),
	failed: z.number().int(),
	reported: z.number().int(),
});

/**
 * 事件管道里的一行 `action_summary`（ActionSummary.event_json）。`failed`、`names_complete`、`unlisted`、
 * `running_complete`、`lists_trimmed` 是 #726 加的，旧的 SDK 没有（可省），读出来时按旧的写法补。
 */
const ActionSummaryEvent = z.object({
	type: z.literal("action_summary"),
	total: z.number().int(),
	marks: z.number().int(),
	reported: z.number().int(),
	capped_ts: z.number().nullable(),
	capped_mono: z.number().nullable(),
	failed: z.number().int().optional(),
	names_complete: z.boolean().optional(),
	unlisted: Unlisted.nullable().optional(),
	names: z.array(NameCount),
	running_complete: z.boolean().optional(),
	lists_trimmed: z.boolean().optional(),
	running: z.array(Running),
	recent: z.array(Ended),
	recent_failed: z.array(Ended),
});

export type ActionSummaryEvent = z.infer<typeof ActionSummaryEvent>;

/** 解析 Agent 转发的那一行原文；不是合法的摘要时为 undefined。 */
export function parseActionSummary(eventJson: string): ActionSummaryEvent | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(eventJson);
	} catch {
		return undefined;
	}
	const parsed = ActionSummaryEvent.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

/**
 * 一份摘要换成接口里的样子，并选出此刻在做的动作。`controlPlaneTime` 把单调时钟读数折算成那一刻的控制面时间
 * （这次连接的对应关系）；名称、字段、失败原因里的 secret 值打码，超长的按 SDK 的上限截断（action-text.ts），
 * 名称最多列 {@link SUMMARY_NAMES_LIMIT} 种。
 */
export function actionSummaryView(
	event: ActionSummaryEvent,
	controlPlaneTime: (monotonicMs: number) => Date,
	secrets: SecretSet,
): { summary: StoredActionSummary; current: CurrentAction | null } {
	const at = (mono: number) => controlPlaneTime(mono).toISOString();
	const agentAt = (ts: number) => new Date(recordableAgentTimeMs(ts)).toISOString();
	const name = (text: string) => actionName(text, secrets);
	const running = (a: z.infer<typeof Running>): RunningActionView => ({
		id: a.id,
		parent: a.parent,
		depth: a.depth,
		name: name(a.name),
		fields: mergeFields(
			{},
			Object.entries(a.fields).map(([key, value]) => actionField(key, value, secrets)),
		),
		started_at: at(a.mono),
		agent_started_at: agentAt(a.ts),
	});
	const ended = (a: z.infer<typeof Ended>): EndedActionView => ({
		...running(a),
		ended_at: at(a.end_mono),
		agent_ended_at: agentAt(a.end_ts),
		duration_ms: Math.max(0, Math.round(a.end_mono - a.mono)),
		result: a.result,
		reason: a.reason === null ? null : actionReason(a.reason, secrets),
	});
	const cappedAt = (ts: number | null, mono: number | null) => ({
		capped_at: mono === null ? null : at(mono),
		agent_capped_at: ts === null ? null : agentAt(ts),
	});
	const doing = event.running.slice(0, ACTION_LIMITS.running);
	const outermost = earliestOutermost(doing);
	// 名称表：SDK 列出的，控制面再按自己的上限截一遍（被改过的 SDK 列得更多时）；两边没列出的合在一起。
	const listed = event.names.slice(0, SUMMARY_NAMES_LIMIT);
	const dropped = event.names.slice(SUMMARY_NAMES_LIMIT);
	const namesComplete = (event.names_complete ?? true) && dropped.length === 0;
	const sumOf = (key: "total" | "failed" | "reported") =>
		(event.unlisted?.[key] ?? 0) + dropped.reduce((sum, n) => sum + n[key], 0);
	return {
		summary: {
			total: event.total,
			marks: event.marks,
			reported: event.reported,
			capped: event.total > event.reported,
			...cappedAt(event.capped_ts, event.capped_mono),
			// 旧的 SDK 没有合计的失败数：名称表里各项加起来（控制面自己截掉的也在里面）。
			failed_total: event.failed ?? event.names.reduce((sum, n) => sum + n.failed, 0),
			names: listed.map((n) => ({
				name: name(n.name),
				total: n.total,
				failed: n.failed,
				reported: n.reported,
				...cappedAt(n.capped_ts, n.capped_mono),
			})),
			names_complete: namesComplete,
			unlisted: namesComplete
				? null
				: { total: sumOf("total"), failed: sumOf("failed"), reported: sumOf("reported") },
			running: doing.map(running),
			// 新的 SDK 自己说（它省过字节预算装不下的）；旧的按条数：列满 50 个就当作可能有遗漏。
			running_complete:
				(event.running_complete ?? event.running.length < ACTION_LIMITS.running) &&
				event.running.length <= ACTION_LIMITS.running,
			lists_trimmed: event.lists_trimmed ?? false,
			recent: event.recent.slice(0, ACTION_LIMITS.recent).map(ended),
			recent_failed: event.recent_failed.slice(0, ACTION_LIMITS.recentFailed).map(ended),
		},
		current: outermost ? { name: name(outermost.name), started_at: at(outermost.mono) } : null,
	};
}

/**
 * 最外层（第 0 层）、开始得最早的那个正在做的动作。先后比单调时钟读数，不比 ID：多个线程同时开始动作时，
 * ID 的先后不一定是开始的先后。
 */
function earliestOutermost<A extends { depth: number; mono: number; id: number }>(
	running: readonly A[],
): A | undefined {
	let earliest: A | undefined;
	for (const a of running) {
		if (a.depth !== 0) continue;
		if (!earliest || a.mono < earliest.mono || (a.mono === earliest.mono && a.id < earliest.id))
			earliest = a;
	}
	return earliest;
}

/** 没有记录过动作的任务的摘要。 */
export const EMPTY_SUMMARY: StoredActionSummary = {
	total: 0,
	marks: 0,
	reported: 0,
	capped: false,
	capped_at: null,
	agent_capped_at: null,
	failed_total: 0,
	names: [],
	names_complete: true,
	unlisted: null,
	running: [],
	running_complete: true,
	lists_trimmed: false,
	recent: [],
	recent_failed: [],
};

/** 只有执行中的任务有正在做的动作：结束了的任务（以及还没开始执行的）都没有。 */
export const isDoing = (status: TaskStatus) => status === "running";

/**
 * 任务的动作摘要：存下的最新一份，加上控制面有没有兜底丢弃过明细（`tasks.action_capped`）；任务已经结束时正在做的动作为空。
 */
export function summaryOfTask(
	task: { status: TaskStatus; actionCapped: boolean },
	stored: StoredActionSummary | null,
): ActionSummaryView {
	const base = stored ?? EMPTY_SUMMARY;
	const summary: ActionSummaryView = {
		...base,
		// 之前存下的摘要没有后来加的字段：失败数用名称表里各项加起来的，别的取「全部列出、没有省去」。
		failed_total: base.failed_total ?? base.names.reduce((sum, n) => sum + n.failed, 0),
		names_complete: base.names_complete ?? true,
		unlisted: base.unlisted ?? null,
		lists_trimmed: base.lists_trimmed ?? false,
		control_plane_capped: task.actionCapped,
	};
	return isDoing(task.status) ? summary : { ...summary, running: [], running_complete: true };
}

/**
 * 任务此刻在做的动作：存下的那一个，名称按 `secrets`（运行此刻的全部 secret 值）再打一遍码（写入时已经按那一刻的打过，
 * 之后才创建的子流程带来的 secret 也要算，和进度说明同一个口径）；任务已经结束时为 null。运行视图和 Agent 列表都用它。
 */
export function currentActionOfTask(
	status: TaskStatus,
	stored: CurrentAction | null,
	secrets: SecretSet,
): CurrentAction | null {
	return isDoing(status) ? maskedCurrentAction(stored, secrets) : null;
}

/** 两个「此刻在做的动作」是不是同一个（名称和开始时间都相同）。 */
export const sameCurrentAction = (a: CurrentAction | null, b: CurrentAction | null): boolean =>
	a?.name === b?.name && a?.started_at === b?.started_at;
