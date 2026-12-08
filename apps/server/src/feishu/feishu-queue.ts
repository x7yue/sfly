import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { type FeishuMessageSource, feishuMessages, runs, tasks } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/** 一个机器人在投递循环、限速和入队的锁里的键：项目 + 名字（#502）。项目标识里没有 `/`，拼起来不会混。 */
export const botKey = (project: ProjectId, name: string): string => `${project}/${name}`;

/** 要写进发送队列的一条消息。 */
export interface NewFeishuMessage {
	/** 发给哪个项目里的哪个飞书机器人（名称）：项目是发起它的运行所在的项目（#502）。 */
	project: ProjectId;
	botName: string;
	source: FeishuMessageSource;
	/** 发起这条消息的运行和任务；投递结果写进这个任务的日志。 */
	runId?: string;
	taskId?: string;
	/** 完整的飞书请求体。 */
	body: Record<string, unknown>;
	/** 入队时间（控制面时间）。 */
	now: Date;
}

/**
 * 把一条消息写进发送队列（ADR 0020）。必须在调用方的事务里调用，入队和调用方的状态变更同成同败
 * （运行通知：消息入队和运行结束在同一个事务里）。事务提交之后调用 `FeishuDelivery.wake()`
 * 让投递循环马上看到它；不调用也会在下一次周期扫描时投递。
 *
 * 同一个机器人的消息按提交的先后投递：`seq` 在 INSERT 时分配，投递取最小的可见 `seq`，所以后分配 `seq` 的消息
 * 不能比先分配的先提交。引擎在 step 的事务里入队，`ctx.notify` 在自己的事务里入队（不经过引擎），
 * 两者会并发。入队前先拿这个机器人（项目 + 名字）的事务级咨询锁，到事务结束才释放：同一个机器人的入队事务一个接一个，
 * `seq` 的顺序就是提交的顺序；不同机器人的锁不同，互不等待。
 *
 * 次序：先处理这条消息引用的运行行、任务行（{@link lockReferencedRows}，运行在前、任务在后），最后才入队；一个事务给几个机器人入队时，
 * 先处理全部引用的行，再按机器人的键从小到大依次入队。
 */
export async function enqueueFeishuMessage(tx: Tx, message: NewFeishuMessage): Promise<void> {
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`sfly:feishu_messages:${botKey(message.project, message.botName)}`}, 0))`,
	);
	await tx.insert(feishuMessages).values({
		projectId: message.project,
		botName: message.botName,
		source: message.source,
		runId: message.runId ?? null,
		taskId: message.taskId ?? null,
		body: message.body,
		enqueuedAt: message.now,
	});
}

/**
 * 入队之前先取这条消息引用的行：运行在前、任务在后（次序固定：运行在前、任务在后，最后才入队）。
 * 引用的行不存在时什么都不取，由随后的插入按外键报错。
 */
export async function lockReferencedRows(
	tx: Tx,
	refs: { runId?: string | undefined; taskId?: string | undefined },
): Promise<void> {
	if (refs.runId !== undefined) {
		await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, refs.runId)).for("key share");
	}
	if (refs.taskId !== undefined) {
		await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, refs.taskId)).for("key share");
	}
}
