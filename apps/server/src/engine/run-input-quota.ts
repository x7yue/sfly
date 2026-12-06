// 运行存下的节点输入总量和结果总量（表 `run_quotas`）：这个文件里的函数是读写它的地方，节点输入、节点结果也经这里写入。
// 每次写入前先原子地预留：预留不成功就不写，由调用方让节点失败。
import { nodeNameWithId } from "@sfly/orchestration";
import { jsonBytes, type StoredNode, shownName, utf8BytesWithin } from "@sfly/schema";
import { eq, sql } from "drizzle-orm";
import type { ClockOffset } from "../agents/agent-clock.js";
import type { Tx } from "../db/database.js";
import { chainInstances, type ErrorKind, runQuotas, tasks } from "../db/schema.js";
import type { DispatchHooks } from "./dispatch-hooks.js";
import { type DispatchLimits, runInputLimitOf, runOutputLimitOf } from "./dispatch-limits.js";
import { type ChainRow, endedFields, type RunRow, type Step, type TaskRow } from "./step.js";
import { assertLiveStep } from "./step-guard.js";

const MIB = 1024 * 1024;

/** 固定的一句（结果放不进总量时失败任务存的文字）计入时的专用额外空间；普通结果和原文不能用。 */
export const FIXED_TEXT_MARGIN_BYTES = 64 * 1024;

/** 输入、结果两个总量的上限和测试注入口：`afterReserve` 在预留之后、写入之前调用。 */
export interface RunQuota {
	limitBytes: number;
	outputLimitBytes: number;
	afterReserve?: ((runId: string) => void | Promise<void>) | undefined;
}

/** 运行节点输入、结果总量的上限（派发的各项上限里取）和测试注入口。 */
export const quotaOf = (
	limits: Pick<DispatchLimits, "runInputBytes" | "runOutputBytes">,
	hooks: Pick<DispatchHooks, "afterReserve"> | undefined,
): RunQuota => ({
	limitBytes: limits.runInputBytes,
	outputLimitBytes: limits.runOutputBytes,
	afterReserve: hooks?.afterReserve,
});

/** 同上，从配置的值（没有就用默认）和测试里换掉的上限取。 */
export const configuredQuota = (deps: {
	runInputLimitBytes?: number | undefined;
	runOutputLimitBytes?: number | undefined;
	hooks?: DispatchHooks | undefined;
}): RunQuota =>
	quotaOf(
		{
			runInputBytes: runInputLimitOf(deps.runInputLimitBytes, deps.hooks),
			runOutputBytes: runOutputLimitOf(deps.runOutputLimitBytes, deps.hooks),
		},
		deps.hooks,
	);

const limitText = (limitBytes: number) =>
	limitBytes % MIB === 0 ? `${limitBytes / MIB} MiB` : `${limitBytes} 字节`;

/** 节点输入放不进运行的总量时，节点失败的说明：只写节点和当前生效的上限。 */
export function runInputQuotaMessage(args: {
	node: string;
	limitBytes: number;
	/** 子流程的参数映射（没有启动子流程）。 */
	mapping?: boolean;
}): string {
	const limit = limitText(args.limitBytes);
	const node = shownName(args.node);
	return args.mapping
		? `节点 ${node}（参数映射）的参数放不进这次运行的节点输入总量（上限 ${limit}），没有启动子流程。`
		: `节点 ${node} 的输入放不进这次运行的节点输入总量（上限 ${limit}），没有派发。`;
}

/** 节点结果放不进运行的总量时，节点失败的说明：只写节点和当前生效的上限，不含结果的任何部分。 */
export function runOutputQuotaMessage(args: { node: string; limitBytes: number }): string {
	return `节点 ${shownName(args.node)} 的结果放不进这次运行的结果总量（上限 ${limitText(args.limitBytes)}）。`;
}

/** 值序列化后的字节数；超过上限时只给一个大于上限的数。 */
function sizeOf(value: unknown, limitBytes: number): number {
	const size = jsonBytes(value, limitBytes);
	return size.complete ? size.bytes : limitBytes + 1;
}

/** 一次预留要加的量。 */
interface Reservation {
	inputs: number;
	outputs: number;
}

/** 放不进的是哪个总量。 */
export type Over = "inputs" | "outputs";

/**
 * 检查并预留：两个量都在各自上限以内就加到运行的计数上并返回 true，否则不改计数、返回放不进的那个总量。
 * 一个量是 0 时不看它的上限：输入的上限调小之后，不能因此拦下只记结果的写入，反过来也一样。
 */
async function reserve(
	tx: Tx,
	runId: string,
	amount: Reservation,
	quota: RunQuota,
): Promise<true | Over> {
	const { inputs, outputs } = amount;
	const result = await tx.execute(sql`
		INSERT INTO ${runQuotas} (${sql.identifier("run_id")}, ${sql.identifier("inputs_bytes")}, ${sql.identifier("outputs_bytes")})
		SELECT ${runId}::uuid, ${inputs}::bigint, ${outputs}::bigint
		WHERE (${inputs}::bigint = 0 OR ${inputs}::bigint <= ${quota.limitBytes}::bigint)
		AND (${outputs}::bigint = 0 OR ${outputs}::bigint <= ${quota.outputLimitBytes}::bigint)
		ON CONFLICT (${sql.identifier("run_id")}) DO UPDATE
		SET ${sql.identifier("inputs_bytes")} = ${runQuotas.inputsBytes} + ${inputs}::bigint,
			${sql.identifier("outputs_bytes")} = ${runQuotas.outputsBytes} + ${outputs}::bigint
		WHERE (${inputs}::bigint = 0 OR ${runQuotas.inputsBytes} + ${inputs}::bigint <= ${quota.limitBytes}::bigint)
		AND (${outputs}::bigint = 0 OR ${runQuotas.outputsBytes} + ${outputs}::bigint <= ${quota.outputLimitBytes}::bigint)
		RETURNING ${sql.identifier("run_id")}`);
	if (result.rows.length > 0) return true;
	// 没预留成功时这一行（语句已经锁住它）的计数还是原来的，据此看是哪个总量放不下。
	const [used] = await tx.select().from(runQuotas).where(eq(runQuotas.runId, runId));
	return amount.inputs > 0 && (used?.inputsBytes ?? 0) + amount.inputs > quota.limitBytes
		? "inputs"
		: "outputs";
}

const REJECT = Symbol("reject");

/** 提交前被拒绝时回滚的信号。 */
class Rejected extends Error {}

/** 在保存点里做 `work`：返回 {@link REJECT} 时回滚它做过的所有写入。 */
async function inSavepoint<T>(
	step: Step,
	work: (tx: Tx) => Promise<T | typeof REJECT>,
): Promise<T | typeof REJECT> {
	try {
		return await step.tx.transaction(async (savepoint) => {
			const out = await work(savepoint);
			if (out === REJECT) throw new Rejected();
			return out;
		});
	} catch (error) {
		if (error instanceof Rejected) return REJECT;
		throw error;
	}
}

/**
 * 记下一个任务的输入（和同一行里要一起改的列 `extra`）：放得进运行的总量就预留并写入，返回 true；
 * 放不进就什么都不写，返回 false。
 */
export async function recordTaskInputs(
	step: Step,
	run: Pick<RunRow, "id">,
	taskId: string,
	inputs: Record<string, unknown>,
	quota: RunQuota,
	extra: Partial<typeof tasks.$inferInsert> = {},
): Promise<boolean> {
	assertLiveStep(step);
	const amount = { inputs: sizeOf(inputs, quota.limitBytes), outputs: 0 };
	if ((await reserve(step.tx, run.id, amount, quota)) !== true) return false;
	await quota.afterReserve?.(run.id);
	await step.tx
		.update(tasks)
		.set({ ...extra, inputs })
		.where(eq(tasks.id, taskId));
	return true;
}

/**
 * 插入一个带输入的任务：任务已经存在（重放）时什么都不做、不预留，返回 "exists"；
 * 插入了就预留，放不进总量时撤销这次插入，返回 "over"。
 */
export async function insertTaskWithInputs(
	step: Step,
	run: Pick<RunRow, "id">,
	row: Omit<typeof tasks.$inferInsert, "inputs" | "status">,
	inputs: Record<string, unknown>,
	status: typeof tasks.$inferInsert.status,
	quota: RunQuota,
): Promise<TaskRow | "exists" | "over"> {
	assertLiveStep(step);
	const out = await inSavepoint<TaskRow | "exists">(step, async (savepoint) => {
		const [task] = await savepoint
			.insert(tasks)
			.values({ ...row, inputs, status })
			.onConflictDoNothing()
			.returning();
		if (!task) return "exists";
		const amount = { inputs: sizeOf(inputs, quota.limitBytes), outputs: 0 };
		if ((await reserve(savepoint, run.id, amount, quota)) !== true) return REJECT;
		await quota.afterReserve?.(run.id);
		return task;
	});
	return out === REJECT ? "over" : out;
}

/**
 * 启动一个子流程实例：子流程实例的参数和异步任务节点的任务各存一份，任务的结果 `{chain_instance_id}` 也算进结果总量；
 * 只对真正插入的行预留，输入和结果在同一条语句里预留。总量放不下时撤销两次插入，返回放不进的总量 `{ over }`。
 * `child` 是新插入的子流程实例（重放时没有）。
 */
export async function insertSubflowStart(
	step: Step,
	run: Pick<RunRow, "id">,
	args: {
		chain: Omit<typeof chainInstances.$inferInsert, "params">;
		params: Record<string, unknown>;
		task: Omit<typeof tasks.$inferInsert, "inputs" | "outputs" | "status" | "endedAt">;
		outputs: Record<string, unknown>;
	},
	quota: RunQuota,
): Promise<{ child: ChainRow | undefined } | { over: Over }> {
	assertLiveStep(step);
	const size = sizeOf(args.params, quota.limitBytes);
	const outputSize = sizeOf(args.outputs, quota.outputLimitBytes);
	let over: Over = "inputs";
	const out = await inSavepoint<{ child: ChainRow | undefined }>(step, async (savepoint) => {
		const [child] = await savepoint
			.insert(chainInstances)
			.values({ ...args.chain, params: args.params })
			.onConflictDoNothing()
			.returning();
		const [task] = await savepoint
			.insert(tasks)
			.values({
				...args.task,
				inputs: args.params,
				outputs: args.outputs,
				status: "success",
				endedAt: step.now,
			})
			.onConflictDoNothing()
			.returning();
		const amount = {
			inputs: size * ((child ? 1 : 0) + (task ? 1 : 0)),
			outputs: task ? outputSize : 0,
		};
		if (amount.inputs > 0 || amount.outputs > 0) {
			const reserved = await reserve(savepoint, run.id, amount, quota);
			if (reserved !== true) {
				over = reserved;
				return REJECT;
			}
			await quota.afterReserve?.(run.id);
		}
		return { child };
	});
	return out === REJECT ? { over } : out;
}

/**
 * 插入一个立即成功的任务（入口节点，结果 `{}`）：任务已经存在（重放）时什么都不做、不预留，返回 "exists"；
 * 插入了就把结果预留进结果总量，放不进时撤销这次插入，返回 "over"。
 */
export async function insertSucceededTask(
	step: Step,
	run: Pick<RunRow, "id">,
	row: Omit<typeof tasks.$inferInsert, "outputs" | "status" | "endedAt">,
	outputs: Record<string, unknown>,
	quota: RunQuota,
): Promise<"inserted" | "exists" | "over"> {
	assertLiveStep(step);
	const out = await inSavepoint<"inserted" | "exists">(step, async (savepoint) => {
		const [task] = await savepoint
			.insert(tasks)
			.values({ ...row, outputs, status: "success", endedAt: step.now })
			.onConflictDoNothing()
			.returning({ id: tasks.id });
		if (!task) return "exists";
		const amount = { inputs: 0, outputs: sizeOf(outputs, quota.outputLimitBytes) };
		if ((await reserve(savepoint, run.id, amount, quota)) !== true) return REJECT;
		await quota.afterReserve?.(run.id);
		return "inserted";
	});
	return out === REJECT ? "over" : out;
}

/**
 * 已有任务成功结束，记下它的结果：结果（打码后存的一份，和打码后不一样时副本里原样的一份）放得进运行的结果总量就预留、
 * 写进副本和任务行，返回 true；放不进就什么都不写，返回 false（调用方让节点以环境错误失败）。
 */
export async function endTaskWithOutputs(
	step: Step,
	run: Pick<RunRow, "id">,
	taskId: string,
	end: {
		outputs: Record<string, unknown>;
		/** 副本里原样的一份：`value` 一起计入总量，`keep()` 在预留之后写进副本。 */
		copy?: { value: Record<string, unknown>; keep(): Promise<void> } | undefined;
		endOffset?: ClockOffset | undefined;
	},
	quota: RunQuota,
): Promise<boolean> {
	assertLiveStep(step);
	const bytes =
		sizeOf(end.outputs, quota.outputLimitBytes) +
		(end.copy ? sizeOf(end.copy.value, quota.outputLimitBytes) : 0);
	if ((await reserve(step.tx, run.id, { inputs: 0, outputs: bytes }, quota)) !== true) return false;
	await quota.afterReserve?.(run.id);
	await end.copy?.keep();
	await step.tx
		.update(tasks)
		.set({ status: "success", outputs: end.outputs, ...endedFields(step, end.endOffset) })
		.where(eq(tasks.id, taskId));
	return true;
}

/** 带失败文字的终态：失败带类型、文字（和位置），取消、停止的文字可有可无。 */
export type TaskEndText =
	| {
			status: "failed";
			kind: ErrorKind;
			message: string;
			location?: string | undefined;
			endOffset?: ClockOffset | undefined;
	  }
	| { status: "cancelled" | "stopped"; message?: string; endOffset?: ClockOffset };

/** 文字的字节数；空串和没有都是 0。 */
const textBytes = (text: string | undefined, limitBytes: number): number =>
	text ? utf8BytesWithin(text, limitBytes).bytes : 0;

/**
 * 已有任务带文字结束（失败、取消、停止），文字（打码后的、库里存的那一份）计进运行的结果总量，返回实际写下的错误类型
 * （取消、停止没有）：放得进就预留并原样写；放不进（失败）错误类型改成环境错误、文字改成固定的一句、位置置空，原文不写，
 * 固定的一句同样计入（{@link FIXED_TEXT_MARGIN_BYTES}），仍放不进就连它也不写（文字、位置都存空）；
 * 放不进（取消、停止）状态不变、文字不写。没有文字的不预留。
 */
export async function endTaskCounted(
	step: Step,
	run: Pick<RunRow, "id">,
	node: StoredNode,
	taskId: string,
	end: TaskEndText,
	quota: RunQuota,
): Promise<ErrorKind | undefined> {
	assertLiveStep(step);
	const limit = quota.outputLimitBytes;
	const take = async (bytes: number, ceiling: number): Promise<boolean> => {
		if (bytes === 0) return true;
		const reserved = await reserve(
			step.tx,
			run.id,
			{ inputs: 0, outputs: bytes },
			{ ...quota, outputLimitBytes: ceiling },
		);
		if (reserved === true) await quota.afterReserve?.(run.id);
		return reserved === true;
	};
	const bytes =
		textBytes(end.message, limit) + (end.status === "failed" ? textBytes(end.location, limit) : 0);
	const fits = await take(bytes, limit);
	const at = endedFields(step, end.endOffset);
	let fields: Partial<typeof tasks.$inferInsert>;
	let kind: ErrorKind | undefined;
	if (end.status !== "failed") {
		fields = {
			status: end.status,
			...(end.message === undefined || !fits ? {} : { errorMessage: end.message }),
		};
	} else if (fits) {
		kind = end.kind;
		fields = {
			status: end.status,
			errorKind: kind,
			errorMessage: end.message,
			errorLocation: end.location || null,
		};
	} else {
		kind = "env_error";
		const fixed = runOutputQuotaMessage({ node: nodeNameWithId(node), limitBytes: limit });
		const keptFixed = await take(
			textBytes(fixed, limit + FIXED_TEXT_MARGIN_BYTES),
			limit + FIXED_TEXT_MARGIN_BYTES,
		);
		fields = {
			status: end.status,
			errorKind: kind,
			errorMessage: keptFixed ? fixed : null,
			errorLocation: null,
		};
	}
	await step.tx
		.update(tasks)
		.set({ ...fields, ...at })
		.where(eq(tasks.id, taskId));
	return kind;
}
