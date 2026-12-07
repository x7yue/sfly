import { DiagnosticBudget } from "@sfly/schema";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import type { AgentConnection, AgentHub } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import { connectionBlock, freeSlots } from "../agents/dispatch-gate.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { engineTransaction, isBusy } from "../db/engine-waits.js";
import { ON_AGENT, tasks } from "../db/schema.js";
import { SourceLogLimit } from "../gateway/source-log-limit.js";
import { type PrepareDeps, prepareAssign, type RoundMeter } from "./assign-prepare.js";
import type { DispatchHooks, RoundStats } from "./dispatch-hooks.js";
import { type DispatchLimits, POST_PASSES } from "./dispatch-limits.js";
import { type ChainDriver, type Step, type TaskRow, tasksOf } from "./step.js";

/** 取这台 Agent 排队任务的队首（按入队先后）；只取 `limit` 行。 */
export function loadQueuedHead(tx: Tx, agent: AgentRef, limit: number): Promise<TaskRow[]> {
	return tx
		.select()
		.from(tasks)
		.where(and(tasksOf(agent), eq(tasks.status, "queued")))
		.orderBy(asc(tasks.queuedAt), asc(tasks.seq))
		.limit(limit)
		.for("update");
}

export interface QueueDeps {
	db: Db;
	clock: Clock;
	hub: AgentHub;
	chain: ChainDriver;
	prepare: PrepareDeps;
	limits: DispatchLimits;
	hooks: DispatchHooks;
	/** 排队超时的任务：失败，不派发（原因按派发同一段闸门判断）。 */
	timedOut: (step: Step, task: TaskRow) => Promise<void>;
	log: (message: string) => void;
}

interface RoundOutcome {
	ids: string[];
	/** 这一批结束时还有排队的任务没处理、槽位也还有。 */
	more: boolean;
	meter: RoundMeter;
}

/**
 * 把排队中的任务派发给已准备好环境的 Agent，按小批进行：一批处理到各项上限为止，后面还有排队的任务时登记一个后续事件接着派发。
 *
 * 后续事件没有游标：每一批都重新按 `queued_at, seq` 取这台 Agent 排队的队首。处理过的每一项都离开 `queued`
 * （派发、排队超时、准备失败都会 `failTask`），所以不会重复处理，也不会漏掉；因为槽位用完而没轮到的不算处理，
 * 那时不登记，下一个空槽出现时的事件会派发它。
 */
export class QueueDispatcher {
	/** 正在派发的 Agent：派发过程中的嵌套事件再来派发同一台 Agent 时不递归，留给后续事件。 */
	readonly #active = new Set<string>();
	/** 这一批执行期间又有事件要派发这台 Agent。 */
	readonly #again = new Set<string>();
	/** 已登记、还没开始的后续事件。 */
	readonly #pending = new Set<string>();
	/** 提交之后的派发没做成（数据库繁忙）的 Agent：周期扫描每一轮再派发一次。 */
	readonly #deferred = new Map<string, AgentRef>();
	readonly #logs = new SourceLogLimit(60_000, 1000);

	constructor(private readonly deps: QueueDeps) {}

	/** 已登记、还没开始的后续事件个数。 */
	get pendingContinuations(): number {
		return this.#pending.size;
	}

	async dispatch(agent: AgentRef): Promise<void> {
		try {
			await this.#dispatch(agent);
		} catch (error) {
			// 事件已经提交：数据库繁忙不能让它被说成失败，记下这台 Agent，之后重派。
			if (!isBusy(error)) throw error;
			this.#defer(agent);
		}
	}

	/** 对没派发成的 Agent 各发一个事件，让提交之后的派发再做一次；还是没做成的会再被记下。 */
	async redispatchDeferred(): Promise<void> {
		// 一项一项来：做成一项才算一项；没做成的和还没轮到的都留着，下一轮再做。
		for (const [key, agent] of [...this.#deferred]) {
			this.#deferred.delete(key);
			try {
				await this.deps.chain.event(async (step) => {
					step.touchedAgents.add(agent);
				});
			} catch (error) {
				this.#deferred.set(key, agent);
				throw error;
			}
		}
	}

	#defer(agent: AgentRef): void {
		const key = agentKey(agent);
		this.#deferred.set(key, agent);
		const admitted = this.#logs.admit(`busy:${key}`, this.deps.clock.now().getTime());
		if (admitted === undefined) return;
		const skipped = admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
		this.deps.log(`sfly: Agent ${agent.name} 的派发没有做成：控制面繁忙，稍后重试${skipped}`);
	}

	async #dispatch(agent: AgentRef): Promise<void> {
		const { hub } = this.deps;
		const conn = hub.connection(agent);
		// 能不能派发由 agents/dispatch-gate.ts 判断（页面上「排队中的任务在等什么」用的是同一段判断）。
		if (!conn || connectionBlock(conn, hub.versionMismatch(conn.info)) !== null) return;
		const key = agentKey(agent);
		if (this.#active.has(key)) {
			this.#again.add(key);
			return;
		}
		this.#active.add(key);
		let outcome: RoundOutcome;
		try {
			outcome = await this.#round(agent, conn);
		} catch (error) {
			this.#again.delete(key);
			throw error;
		} finally {
			this.#active.delete(key);
		}
		const again = this.#again.delete(key);
		let continuation: RoundStats["continuation"] = "none";
		if (outcome.ids.length > 0 && (outcome.more || again)) {
			if (await this.#stuck(agent, outcome.ids)) continuation = "suppressed";
			else {
				this.#schedule(agent, key);
				continuation = "scheduled";
			}
		}
		const { meter } = outcome;
		this.deps.hooks.afterRound?.({
			agent,
			items: outcome.ids.length,
			accountedBytes: meter.accountedBytes,
			l1Units: meter.l1Units,
			inputsScanWork: meter.inputsScanWork,
			stringifyChars: meter.stringifyChars,
			buildBytes: meter.buildBytes,
			l2Bytes: meter.l2Bytes,
			maskUnits: meter.maskUnits,
			diagnosticSpent: meter.budget.spent,
			referenceItems: meter.referenceItems,
			continuation,
		});
	}

	async #round(agent: AgentRef, conn: AgentConnection): Promise<RoundOutcome> {
		const { limits, hooks } = this.deps;
		const meter: RoundMeter = {
			budget: new DiagnosticBudget(limits.diagnosticBytes),
			accountedBytes: 0,
			l1Units: 0,
			inputsScanWork: 0,
			stringifyChars: 0,
			buildBytes: 0,
			l2Bytes: 0,
			maskUnits: 0,
			referenceItems: 0,
		};
		const ids: string[] = [];
		let more = false;
		await this.deps.chain.step(async (step) => {
			const [running] = await step.tx
				.select({ n: count() })
				.from(tasks)
				.where(and(tasksOf(agent), inArray(tasks.status, ON_AGENT)));
			let free = freeSlots(conn.info.slots, running?.n ?? 0);
			if (free <= 0) return;
			const head = await (hooks.loadQueuedHead ?? loadQueuedHead)(
				step.tx,
				agent,
				limits.attempts + 1,
			);
			for (const task of head) {
				if (free <= 0) break;
				if (
					ids.length > 0 &&
					(ids.length >= limits.attempts ||
						meter.accountedBytes >= limits.contentBytes ||
						meter.referenceItems >= limits.referenceItems ||
						meter.maskUnits * POST_PASSES >= limits.postUnits)
				) {
					more = true;
					break;
				}
				ids.push(task.id);
				// 周期扫描还没来得及处理的排队超时任务不再派发。
				if (task.queueExpiresAt && task.queueExpiresAt <= step.now) {
					await this.deps.timedOut(step, task);
					continue;
				}
				const message = await prepareAssign(this.deps.prepare, step, conn, task, meter);
				if (!message) continue;
				step.assigns.push({ conn, message });
				free--;
			}
		});
		return { ids, more, meter };
	}

	/** 处理过的任务有没有还在排队的（某个失败分支漏了 `failTask`）：有就不再登记后续事件，免得空转。 */
	async #stuck(agent: AgentRef, ids: string[]): Promise<boolean> {
		const rows = await engineTransaction(this.deps.db, (tx) =>
			tx
				.select({ id: tasks.id })
				.from(tasks)
				.where(and(inArray(tasks.id, ids), eq(tasks.status, "queued"))),
		);
		if (rows.length === 0) return false;
		const admitted = this.#logs.admit(`stuck:${agentKey(agent)}`, this.deps.clock.now().getTime());
		if (admitted !== undefined) {
			const skipped = admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
			this.deps.log(
				`sfly: Agent ${agent.name} 上处理过的 ${rows.length} 个任务仍在排队，没有登记后续事件：${rows.map((r) => r.id).join(", ")}${skipped}`,
			);
		}
		return true;
	}

	#schedule(agent: AgentRef, key: string): void {
		if (this.#pending.has(key)) return;
		this.#pending.add(key);
		this.deps.hooks.onContinuationScheduled?.(agent, this.#pending.size);
		void this.deps.chain
			.event(async (step) => {
				this.#pending.delete(key);
				step.touchedAgents.add(agent);
			})
			.catch((error: unknown) => {
				this.#pending.delete(key);
				if (isBusy(error)) this.#deferred.set(key, agent);
				this.deps.log(
					`sfly: 派发后续事件出错（Agent ${agent.name}）：${error instanceof Error ? error.name : "Error"}`,
				);
			});
	}

	/** L1 与 L2 数出来的大小不一致（只当缺陷处理）：写一行日志，只写字节数，同一时刻只写一行。 */
	logSizeMismatch(event: { counted: number; encoded: number }): void {
		const admitted = this.#logs.admit("size-mismatch", this.deps.clock.now().getTime());
		if (admitted === undefined) return;
		this.deps.log(
			`sfly: 派发消息的大小，派发前数得 ${event.counted} 字节，编码得 ${event.encoded} 字节，两者不一致`,
		);
	}
}
