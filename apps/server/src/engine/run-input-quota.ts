// 运行存下的节点输入总量（表 `run_quotas`）：这个文件里的函数是读写它的地方，节点输入也经这里写入。
// 每次写入前先原子地预留：预留不成功就不写，由调用方让节点以配置错误失败。
import { jsonBytes } from "@sfly/schema";
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { chainInstances, runQuotas, tasks } from "../db/schema.js";
import type { DispatchHooks } from "./dispatch-hooks.js";
import { runInputLimitOf } from "./dispatch-limits.js";
import type { ChainRow, RunRow, Step, TaskRow } from "./step.js";
import { assertLiveStep } from "./step-guard.js";

const MIB = 1024 * 1024;

/** 上限和测试注入口：`afterReserve` 在预留之后、写入之前调用。 */
export interface RunInputQuota {
	limitBytes: number;
	afterReserve?: ((runId: string) => void | Promise<void>) | undefined;
}

/** 运行节点输入总量的上限和测试注入口。 */
export const quotaOf = (
	configured: number | undefined,
	hooks: DispatchHooks | undefined,
): RunInputQuota => ({
	limitBytes: runInputLimitOf(configured, hooks),
	afterReserve: hooks?.afterReserve,
});

/** 节点输入放不进运行的总量时，节点失败的说明：只写节点和当前生效的上限。 */
export function runInputQuotaMessage(args: {
	node: string;
	limitBytes: number;
	/** 子流程的参数映射（没有启动子流程）。 */
	mapping?: boolean;
}): string {
	const limit =
		args.limitBytes % MIB === 0 ? `${args.limitBytes / MIB} MiB` : `${args.limitBytes} 字节`;
	return args.mapping
		? `节点 ${args.node}（参数映射）的参数放不进这次运行的节点输入总量（上限 ${limit}），没有启动子流程。`
		: `节点 ${args.node} 的输入放不进这次运行的节点输入总量（上限 ${limit}），没有派发。`;
}

/** 值序列化后的字节数；超过上限时只给一个大于上限的数。 */
function sizeOf(value: unknown, limitBytes: number): number {
	const size = jsonBytes(value, limitBytes);
	return size.complete ? size.bytes : limitBytes + 1;
}

/** 检查并预留 `bytes`：在上限以内就加到运行的计数上并返回 true，否则不改计数、返回 false。 */
async function reserve(tx: Tx, runId: string, bytes: number, limitBytes: number): Promise<boolean> {
	const result = await tx.execute(sql`
		INSERT INTO ${runQuotas} (${sql.identifier("run_id")}, ${sql.identifier("inputs_bytes")})
		SELECT ${runId}::uuid, ${bytes}::bigint WHERE ${bytes}::bigint <= ${limitBytes}::bigint
		ON CONFLICT (${sql.identifier("run_id")}) DO UPDATE
		SET ${sql.identifier("inputs_bytes")} = ${runQuotas.inputsBytes} + ${bytes}::bigint
		WHERE ${runQuotas.inputsBytes} + ${bytes}::bigint <= ${limitBytes}::bigint
		RETURNING ${sql.identifier("inputs_bytes")}`);
	return result.rows.length > 0;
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
	quota: RunInputQuota,
	extra: Partial<typeof tasks.$inferInsert> = {},
): Promise<boolean> {
	assertLiveStep(step);
	if (!(await reserve(step.tx, run.id, sizeOf(inputs, quota.limitBytes), quota.limitBytes))) {
		return false;
	}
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
	quota: RunInputQuota,
): Promise<TaskRow | "exists" | "over"> {
	assertLiveStep(step);
	const out = await inSavepoint<TaskRow | "exists">(step, async (savepoint) => {
		const [task] = await savepoint
			.insert(tasks)
			.values({ ...row, inputs, status })
			.onConflictDoNothing()
			.returning();
		if (!task) return "exists";
		const ok = await reserve(savepoint, run.id, sizeOf(inputs, quota.limitBytes), quota.limitBytes);
		if (!ok) return REJECT;
		await quota.afterReserve?.(run.id);
		return task;
	});
	return out === REJECT ? "over" : out;
}

/**
 * 启动一个子流程实例：子流程实例的参数和异步任务节点的任务各存一份，只对真正插入的行预留；
 * 总量放不下时撤销两次插入，返回 undefined。`child` 是新插入的子流程实例（重放时没有）。
 */
export async function insertSubflowStart(
	step: Step,
	run: Pick<RunRow, "id">,
	args: {
		chain: Omit<typeof chainInstances.$inferInsert, "params">;
		params: Record<string, unknown>;
		task: Omit<typeof tasks.$inferInsert, "inputs" | "status" | "endedAt">;
	},
	quota: RunInputQuota,
): Promise<{ child: ChainRow | undefined } | undefined> {
	assertLiveStep(step);
	const size = sizeOf(args.params, quota.limitBytes);
	const out = await inSavepoint<{ child: ChainRow | undefined }>(step, async (savepoint) => {
		const [child] = await savepoint
			.insert(chainInstances)
			.values({ ...args.chain, params: args.params })
			.onConflictDoNothing()
			.returning();
		const [task] = await savepoint
			.insert(tasks)
			.values({ ...args.task, inputs: args.params, status: "success", endedAt: step.now })
			.onConflictDoNothing()
			.returning();
		const copies = (child ? 1 : 0) + (task ? 1 : 0);
		if (copies > 0) {
			if (!(await reserve(savepoint, run.id, size * copies, quota.limitBytes))) return REJECT;
			await quota.afterReserve?.(run.id);
		}
		return { child };
	});
	return out === REJECT ? undefined : out;
}
