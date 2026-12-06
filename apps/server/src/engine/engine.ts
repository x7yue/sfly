import { randomUUID } from "node:crypto";
import {
	effectiveQueueTimeout,
	InvalidReferenceError,
	nodeAgentNotRegistered,
	nodeNameWithId,
	queueTimeoutProblem,
	ResolveBudget,
	type ResolveScope,
	referenceProblem,
	resolveInputs,
} from "@sfly/orchestration";
import type { AgentMessage } from "@sfly/proto";
import {
	ACTIVE_STATUSES,
	isRemovedNodeKind,
	MAX_SERVER_MESSAGE_BYTES,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Actor } from "../actor.js";
import type { ClockOffset } from "../agents/agent-clock.js";
import type { AgentConnection } from "../agents/agent-hub.js";
import { agentsInProject } from "../agents/project-agents.js";
import type { Tx } from "../db/database.js";
import {
	chainInstances,
	type ErrorKind,
	orchestrationVersions,
	runs,
	tasks,
} from "../db/schema.js";
import {
	type EngineNotifications,
	noPendingNotifications,
} from "../feishu/engine-notifications.js";
import type { AgentSessionHandler, RunningTaskRef } from "../gateway/agent-gateway.js";
import type { ProjectId } from "../projects/project-id.js";
import { triggerBudget } from "../runs/resolve-limits.js";
import type {
	TriggerAdmission,
	TriggerRejection,
	TriggerRequest,
} from "../runs/trigger-admission.js";
import { planFor, WITHHELD_REASON, withholdsSecrets } from "../runs/withheld-secrets.js";
import { allowsSecretsOnWorkbench } from "../runs/workbench-secrets.js";
import { agentAllowed, grantedAgents } from "../sessions/session-grants.js";
import type { SessionStore } from "../sessions/session-store.js";
import { Topics } from "../sse/topics.js";
import {
	type AsyncTaskNode,
	agentFor,
	type ChainPlan,
	type PackageNode,
	planRun,
	type RunPlan,
	type StopSubflowNode,
} from "./chain.js";
import { type DispatchDeps, DispatchProtocol, type UpdateNowOutcome } from "./dispatch-protocol.js";
import { hasFinalFailure, isAlways, shouldRetry } from "./failures.js";
import { chainInstanceId, taskId } from "./ids.js";
import { fillParams } from "./params.js";
import { removedNodeFailure } from "./removed-nodes.js";
import {
	insertSubflowStart,
	insertTaskWithInputs,
	quotaOf,
	runInputQuotaMessage,
} from "./run-input-quota.js";
import {
	AgentSet,
	type ChainDriver,
	type ChainRow,
	cancelledFor,
	cancelling,
	dispositionOf,
	endTask,
	firstAttempt,
	forced,
	type Located,
	onAgent,
	type RunRow,
	type Step,
	stoppedFor,
	type TaskRow,
	taskAgent,
} from "./step.js";
import { withLiveStep } from "./step-guard.js";
import { recordVersionConflicts } from "./version-conflict.js";

/**
 * 节点进入 queued 后最多排队多久（docs/SEMANTICS.md §3.3 queue_timeout，默认 10 分钟）。
 * 场景里写的值不合格时（升级前保存的版本里可能有，#559）用默认值：调用方先用 {@link queueTimeoutProblem} 拦下，
 * 这里保证算出的截止时间永远是有效的时间，不会因为一个写错的数字抛出 Invalid time value。
 */
const queueTimeoutMs = (node: PackageNode) => effectiveQueueTimeout(node) * 1000;

export type TriggerOutcome = { ok: true; runId: string } | TriggerRejection;

export type CancelOutcome =
	| { ok: true; force: boolean }
	| { ok: false; status: 404 | 409; code: string; message: string };

export type { UpdateNowOutcome } from "./dispatch-protocol.js";

/**
 * 停止子流程节点的输出（docs/SEMANTICS.md §4.1 第 5 条）：子流程的最终结果 success | failed，未触发时为 null。
 * 运行被取消时子流程以 cancelled 结束，它没有成功完成，输出 failed。
 */
const stopOutputs = (status: ChainRow["status"] | null) => ({
	status: status === null ? null : status === "success" ? "success" : "failed",
});

/** 停止子流程节点的任务成功完成：status 是目标子流程的最终状态（未触发时为 null）。 */
const succeedStop = (step: Step, taskId: string, status: ChainRow["status"] | null) =>
	endTask(step, taskId, { status: "success", outputs: stopOutputs(status) });

/** 链实例 root 和它直接或间接触发的子流程实例（chains 是同一次运行的全部链实例），按深度排列。 */
function subtree(chains: ChainRow[], root: ChainRow): ChainRow[] {
	const out = [root];
	for (let i = 0; i < out.length; i++) {
		const parent = out[i];
		out.push(...chains.filter((c) => c.parentChainInstanceId === parent?.id));
	}
	return out;
}

/** 链实例和它的各级上级链实例（chains 是同一次运行的全部链实例）。 */
function ancestry(chains: ChainRow[], chain: ChainRow): ChainRow[] {
	const out: ChainRow[] = [];
	for (let c: ChainRow | undefined = chain; c; ) {
		const current: ChainRow = c;
		out.push(current);
		c = chains.find((p) => p.id === current.parentChainInstanceId);
	}
	return out;
}

/**
 * 引擎：PostgreSQL 之上的链状态机（docs/SEMANTICS.md §3）。
 *
 * 每个事件（触发、任务结果、Agent 上线）在进程内互斥锁下处理，状态迁移在一个数据库事务里完成，
 * 提交后再向 Agent 推送派发消息。支持全部节点种类：入口节点、子流程入口节点、异步任务节点
 * （子流程实例在同一个事务里创建，#spawn）、停止子流程节点和包节点。已移除种类的节点（ADR 0028）不再执行。
 * 和 Agent 之间关于一次尝试的事件（派发、结果、心跳、租约、重连、排队超时、重启恢复、立即更新）在 dispatch-protocol.ts；
 * 它和其它辅助模块经 {@link ChainDriver} 回到引擎推进链，仍在同一把锁、同一个事务里。
 */
export class Engine implements AgentSessionHandler {
	#documents = new Map<string, StoredOrchestrationDocument>();
	/** 场景版本 ID → 执行计划。 */
	#plans = new Map<string, RunPlan>();
	/** 不解析 secret 参数的运行的计划，按版本（{@link Engine.#runPlan}）。 */
	#withheldPlans = new Map<string, RunPlan>();

	/** 任务派发协议（dispatch-protocol.ts）：Agent 的消息、派发、租约、恢复都交给它，它经 {@link Engine.#driver} 回到这里推进链。 */
	readonly #protocol: DispatchProtocol;

	constructor(
		private readonly deps: DispatchDeps & {
			/** 触发准入：场景现在能不能触发、用什么参数触发（src/runs/trigger-admission.ts）。 */
			admitTrigger: TriggerAdmission;
			/** 运行通知：在 step 的事务里入队，提交后唤醒投递（src/feishu/engine-notifications.ts）。 */
			notifications: EngineNotifications;
			/** 会话：会话令牌触发的运行，在同一个事务里给会话写一条平台记录（#547）。 */
			sessions: SessionStore;
		},
	) {
		this.#protocol = new DispatchProtocol(deps, this.#driver);
	}

	get leaseMs(): number {
		return this.#protocol.leaseMs;
	}

	/** 运行状态变化的通知（主题 = 运行 ID），在状态变更的事务提交之后发布。 */
	readonly runChanges = new Topics<string>();

	/** 给派发协议和辅助模块（dispatch-protocol.ts、removed-nodes.ts、foreign-agent-tasks.ts）用的链推进操作。 */
	readonly #driver: ChainDriver = {
		event: (handle) => this.#event(handle),
		step: (handle) => this.#step(handle),
		locate: (tx, task) => this.#locate(tx, task),
		document: (tx, versionId) => this.#document(tx, versionId),
		plan: (tx, run, chain) => this.#plan(tx, run, chain),
		scope: (step, run, chain, plan, index) => this.#scope(step, run, chain, plan, index),
		advance: (step, run, chain, index) => this.#advance(step, run, chain, index),
		failTask: (step, task, kind, message, options) =>
			this.#failTask(step, task, kind, message, options),
	};

	/** Agent 握手完成：交给派发协议（{@link DispatchProtocol.onOnline}）。 */
	onOnline(conn: AgentConnection, held: RunningTaskRef[]): Promise<void> {
		return this.#protocol.onOnline(conn, held);
	}

	/** Agent 的结果、TaskStarted、心跳：交给派发协议（{@link DispatchProtocol.onMessage}）。 */
	onMessage(conn: AgentConnection, message: AgentMessage): Promise<void> {
		return this.#protocol.onMessage(conn, message);
	}

	/** 立即更新（ADR 0014）：交给派发协议（{@link DispatchProtocol.updateNow}）。 */
	updateNow(project: ProjectId, agentName: string): Promise<UpdateNowOutcome> {
		return this.#protocol.updateNow(project, agentName);
	}

	/** 控制面启动时的恢复：交给派发协议（{@link DispatchProtocol.recover}）。 */
	recover(onError?: (error: unknown, task: { id: string; runId: string }) => void): Promise<void> {
		return this.#protocol.recover(onError);
	}

	/** 周期扫描：租约过期与排队超时，交给派发协议（{@link DispatchProtocol.expireTasks}）。 */
	expireTasks(): Promise<number> {
		return this.#protocol.expireTasks();
	}

	/**
	 * 手动触发场景的最新版本。能不能触发、用什么参数触发（含运行预设）由触发准入回答
	 * （src/runs/trigger-admission.ts，在这个事务里读）；可以时在同一个事务里创建运行和主链实例并开始推进。
	 */
	trigger(orchestrationId: string, request: TriggerRequest, actor: Actor): Promise<TriggerOutcome> {
		const budget = triggerBudget(this.deps.hooks?.newTriggerBudget);
		return this.#event(async (step) => {
			// 会话令牌的触发：事务里等行锁有上限（超时回滚、HTTP 503），不让没想到的等待变成永远卡住。
			if (actor.sessionId !== null) await this.deps.sessions.limitWriteLockWait(step.tx);
			// 会话没勾选「联调时可以使用项目密钥」时这次运行不解析 secret 参数（#497），按会话此刻的勾选定下、记在运行上。
			const withholdSecrets = await withholdsSecrets(step.tx, actor.sessionId);
			// 会话触发的运行只能用会话此刻勾选的 Agent（#495）：快照记在运行上，派发时按它核对，之后改勾选不影响这次运行。
			// 批准了「用没勾选的 Agent」的（#496）：在会话的勾选之外只多放开批准的那几台，secret、机器人仍按会话。
			const sessionGranted = await grantedAgents(step.tx, actor.sessionId);
			const granted =
				sessionGranted === null || actor.approvedAgents === undefined
					? sessionGranted
					: [...new Set([...sessionGranted, ...actor.approvedAgents])].sort();
			const admission = {
				...request,
				grantedAgents: granted,
				withholdSecrets,
				secretsOnWorkbench: allowsSecretsOnWorkbench({
					sessionId: actor.sessionId,
					secretsWithheld: withholdSecrets,
				}),
			};
			const admitted = await this.deps.admitTrigger(step.tx, orchestrationId, admission, budget);
			if (!admitted.ok) {
				// 版本冲突的拒绝要计数（#449）：这一步没有别的写入，提交的只有这几行。
				await recordVersionConflicts(
					step.tx,
					(admitted.versionConflicts ?? []).map((c) => ({ ...c, at: step.now, stage: "trigger" })),
				);
				return admitted;
			}
			const { projectId, version, plan, params, runPreset, secretRefs } = admitted;
			this.#documents.set(version.id, version.document);
			this.#plans.set(version.id, plan);
			const runId = randomUUID();
			const mainId = chainInstanceId(runId);
			const masked = this.deps.masking.firstVault({
				document: version.document,
				plan: planFor(plan, withholdSecrets),
				chainInstanceId: mainId,
				params,
				refs: Object.keys(secretRefs),
				budget,
			});
			const [run] = await step.tx
				.insert(runs)
				.values({
					id: runId,
					orchestrationId,
					orchestrationVersionId: version.id,
					// 运行的项目和它的场景一致（触发准入读场景时一起取出，ADR 0029）。
					projectId,
					triggeredBy: actor.name,
					triggeredByUserId: actor.userId,
					triggeredVia: actor.via,
					triggeredToken: actor.token,
					// 经哪个会话触发：依据是请求带的会话令牌（访问检查给出），不是模型在对话里怎么说。
					sessionId: actor.sessionId,
					secretsWithheld: withholdSecrets,
					grantedAgents: granted,
					params: masked.params,
					secretRefs,
					...runPreset,
					status: "running",
					startedAt: step.now,
					maskedOnWrite: true,
					secretsOversize: masked.oversize,
				})
				.returning();
			await this.deps.masking.saveVault(step, runId, masked.vault);
			const [chain] = await step.tx
				.insert(chainInstances)
				.values({
					id: mainId,
					runId,
					chainId: plan.main.entry.id,
					depth: 0,
					params: masked.params,
					status: "running",
					startedAt: step.now,
				})
				.returning();
			await this.#advance(step, run as RunRow, chain as ChainRow, 0);
			if (actor.sessionId !== null) {
				// 会话令牌触发的：同一个事务里给会话写一条平台记录（成果栏只读这些记录），提交之后再推送。慢的都做完了（引擎的锁、
				// 场景的锁、运行的写入和推进）：记录是事务的最后一件事（会话那一行的锁是最后拿的一把），事务里不等任何进程里的锁。
				const { sessionId } = actor;
				const event = await this.deps.sessions.recordPlatform(step.tx, sessionId, {
					kind: "run",
					run_id: runId,
					scenario_name: admitted.scenarioName,
					secrets_withheld: withholdSecrets,
				});
				step.afterCommit.push(() => this.deps.sessions.announce(sessionId, event));
			}
			return { ok: true, runId };
		});
	}

	/**
	 * 取消整个运行（docs/SEMANTICS.md §3.4），作用于运行的所有链实例。第一次：正在运行的普通任务收到优雅取消、
	 * 等 Agent 上报结果；排队中的普通任务和未开始的普通节点立即 cancelled；always 节点照常执行。
	 * 运行还没结束时再次取消即强制取消：所有任务（含 always）立即 cancelled 并通知 Agent 杀掉进程树。
	 */
	cancel(runId: string, actor: Actor): Promise<CancelOutcome> {
		return this.#event(async (step) => {
			const [run] = await step.tx.select().from(runs).where(eq(runs.id, runId)).for("update");
			if (!run) return { ok: false, status: 404, code: "not_found", message: "run not found" };
			if (run.status !== "running") {
				return {
					ok: false,
					status: 409,
					code: "run_not_running",
					message: `run is already ${run.status}`,
				};
			}
			const force = cancelling(run);
			const [updated] = await step.tx
				.update(runs)
				.set(
					force
						? { cancelForcedAt: step.now }
						: {
								cancelRequestedAt: step.now,
								cancelRequestedBy: actor.name,
								cancelRequestedByUserId: actor.userId,
								cancelRequestedVia: actor.via,
								cancelRequestedToken: actor.token,
							},
				)
				.where(eq(runs.id, runId))
				.returning();
			step.touchedRuns.add(runId);
			const chains = await step.tx
				.select()
				.from(chainInstances)
				.where(and(eq(chainInstances.runId, runId), eq(chainInstances.status, "running")))
				.orderBy(asc(chainInstances.depth), asc(chainInstances.startedAt));
			for (const chain of chains) await this.#cancelChain(step, updated as RunRow, chain);
			return { ok: true, force };
		});
	}

	/** 取消一个链实例上正在排队 / 运行的任务；任务立即结束时从它后面继续推进链。 */
	async #cancelChain(step: Step, run: RunRow, chain: ChainRow): Promise<void> {
		const plan = await this.#plan(step.tx, run, chain);
		const active = await step.tx
			.select()
			.from(tasks)
			.where(and(eq(tasks.chainInstanceId, chain.id), inArray(tasks.status, ACTIVE_STATUSES)))
			.orderBy(asc(tasks.seq))
			.for("update");
		let resumeAt: number | undefined;
		for (const task of active) {
			const index = plan.nodes.findIndex((n) => n.id === task.nodeId);
			if (!cancelledFor(run, plan.nodes[index])) continue;
			const agent = taskAgent(task);
			if (onAgent(task) && agent) {
				const force = forced(run);
				step.cancels.push({
					agent,
					taskId: task.id,
					attempt: task.attempt,
					force,
				});
				// 优雅取消：等 Agent 终止进程树后上报结果，再执行后面的 always 节点。
				if (!force) continue;
			}
			await endTask(step, task.id, { status: "cancelled" });
			if (agent) step.touchedAgents.add(agent);
			resumeAt = Math.max(resumeAt ?? 0, index + 1);
		}
		if (resumeAt !== undefined) await this.#advance(step, run, chain, resumeAt);
	}

	/** 在锁内开一个事务处理事件，提交后对涉及的 Agent 尝试派发。 */
	#event<T>(handle: (step: Step) => Promise<T>): Promise<T> {
		return this.deps.mutex.run(() => this.#step(handle));
	}

	/** 同 #event，但调用方已持有锁。 */
	async #step<T>(handle: (step: Step) => Promise<T>): Promise<T> {
		const step: Omit<Step, "tx"> = {
			now: this.deps.clock.now(),
			touchedAgents: new AgentSet(),
			touchedRuns: new Set(),
			cancels: [],
			assigns: [],
			notifications: noPendingNotifications(),
			afterCommit: [],
		};
		const result = await this.deps.db.transaction((tx) =>
			withLiveStep(tx, () => handle({ ...step, tx })),
		);
		this.#publish(step.touchedRuns);
		// 提交之后的收尾（推送会话里的平台记录：交给会话的链、不等它；推送失败只记日志，后面的取消、派发照做）。
		for (const after of step.afterCommit) after();
		// 先发取消、再发派发消息、再为涉及的 Agent 派发：模型依赖这个先后（#215，dispatch-protocol.ts）。
		for (const order of step.cancels) this.#protocol.sendCancel(order);
		for (const { conn, message } of step.assigns) conn.send(message);
		await this.deps.notifications.committed(step.notifications);
		// 派发、失败等迁移可能让 Agent 有了新的排队任务或空出槽位。
		for (const agent of step.touchedAgents) await this.#protocol.dispatch(agent);
		return result;
	}

	#publish(runIds: Iterable<string>): void {
		for (const runId of runIds) this.runChanges.publish(runId, runId);
	}

	async #document(tx: Tx, versionId: string): Promise<StoredOrchestrationDocument> {
		const cached = this.#documents.get(versionId);
		if (cached) return cached;
		const [version] = await tx
			.select({ document: orchestrationVersions.document })
			.from(orchestrationVersions)
			.where(eq(orchestrationVersions.id, versionId));
		if (!version) throw new Error(`orchestration version ${versionId} not found`);
		this.#documents.set(versionId, version.document);
		return version.document;
	}

	/** 运行的执行计划；场景版本不可变，计划可以缓存。 */
	async #runPlan(tx: Tx, run: RunRow): Promise<RunPlan> {
		const plan = await this.#versionPlan(tx, run);
		if (!run.secretsWithheld) return plan;
		// 不解析 secret 参数的运行（#497）用去掉默认值和常量的计划，按版本另存一份，原计划不变。
		let withheld = this.#withheldPlans.get(run.orchestrationVersionId);
		if (!withheld) {
			withheld = planFor(plan, true);
			this.#withheldPlans.set(run.orchestrationVersionId, withheld);
		}
		return withheld;
	}

	/** 运行绑定的版本的执行计划（按版本缓存）。 */
	async #versionPlan(tx: Tx, run: RunRow): Promise<RunPlan> {
		const cached = this.#plans.get(run.orchestrationVersionId);
		if (cached) return cached;
		// 升级前开始、还没跑完的运行绑定的版本里可以有已移除种类的节点（ADR 0028）：照常排出计划，
		// 走到它时在 #advance 里按配置错误失败；触发和预检不收这样的场景。
		const plan = planRun(await this.#document(tx, run.orchestrationVersionId), {
			allowRemoved: true,
		});
		if ("errors" in plan)
			throw new Error(`run ${run.id}: invalid orchestration: ${plan.errors.join("; ")}`);
		this.#plans.set(run.orchestrationVersionId, plan);
		return plan;
	}

	/** 链实例（主链或某个子流程的实例）的执行计划。 */
	async #plan(tx: Tx, run: RunRow, chain: ChainRow): Promise<ChainPlan> {
		const plan = (await this.#runPlan(tx, run)).chains.get(chain.chainId);
		if (!plan) throw new Error(`run ${run.id}: chain ${chain.chainId} not in plan`);
		return plan;
	}

	/** 任务所在的运行、链实例，以及节点在链上的位置。 */
	async #locate(tx: Tx, task: TaskRow): Promise<Located> {
		const [row] = await tx
			.select({ run: runs, chain: chainInstances })
			.from(chainInstances)
			.innerJoin(runs, eq(runs.id, chainInstances.runId))
			.where(eq(chainInstances.id, task.chainInstanceId));
		if (!row) throw new Error(`chain instance ${task.chainInstanceId} not found`);
		const plan = await this.#plan(tx, row.run, row.chain);
		const index = plan.nodes.findIndex((n) => n.id === task.nodeId);
		const node = plan.nodes[index];
		if (!node) throw new Error(`task ${task.id}: node ${task.nodeId} not in plan`);
		return { ...row, plan, index, node };
	}

	/** 节点没能开始：记一个不带输入的任务，以配置错误失败（不重试），返回 false（这条链不再往下走）。 */
	async #failUnstarted(
		step: Step,
		base: ReturnType<typeof firstAttempt>,
		message: string,
	): Promise<false> {
		const [task] = await step.tx
			.insert(tasks)
			.values({ ...base, status: "running", startedAt: step.now })
			.onConflictDoNothing()
			.returning();
		if (task) await this.#failTask(step, task, "config_error", message);
		return false;
	}

	/**
	 * 还没开始的节点直接记成终态：这次推进里取消、停止、跳过的节点（{@link dispositionOf}），立即完成的入口节点和异步任务节点。
	 * 终态的插入只经这里（已有任务的终态经 step.ts 的 `endTask`）；重放时同一个任务不会插入两次。
	 */
	async #insertEnded(
		step: Step,
		row: ReturnType<typeof firstAttempt> & {
			outputs?: Record<string, unknown>;
			startedAt?: Date;
		},
		status: "success" | "cancelled" | "stopped" | "skipped",
	): Promise<void> {
		await step.tx
			.insert(tasks)
			.values({ ...row, status, endedAt: step.now })
			.onConflictDoNothing();
	}

	/**
	 * 从链上第 index 个节点开始推进：内置节点立即完成，遇到包节点就排队等待派发。
	 * 链上已有节点最终失败时，普通节点标记为 skipped，always 节点照常执行（docs/SEMANTICS.md §3.2）。
	 * 链实例已被停止时，普通节点标记为 stopped（docs/SEMANTICS.md §4.1）。
	 * 运行已被取消时，普通节点标记为 cancelled（强制取消时 always 节点也是），链以 cancelled 结束（docs/SEMANTICS.md §3.4）。
	 */
	async #advance(step: Step, run: RunRow, chain: ChainRow, index: number): Promise<void> {
		const plan = await this.#plan(step.tx, run, chain);
		const document = await this.#document(step.tx, run.orchestrationVersionId);
		step.touchedRuns.add(run.id);
		const failed = await this.#chainFailed(step.tx, chain);
		for (let i = index; i < plan.nodes.length; i++) {
			const node = plan.nodes[i];
			if (!node) break;
			const base = firstAttempt(run, chain, node.id, step.now);
			const disposition = dispositionOf(run, chain, node, failed);
			if (disposition) {
				await this.#insertEnded(step, base, disposition);
				continue;
			}
			if (isRemovedNodeKind(node.kind)) {
				// 引擎不再执行已移除种类的节点（ADR 0028）；只有升级前开始、还没跑完的运行会走到这里：
				// 节点按配置错误失败（不重试），这条链后面的节点照常按失败的规则推进。
				await this.#failUnstarted(step, base, removedNodeFailure({ ...node, kind: node.kind }));
				return;
			}
			if (node.kind === "stop_subflow") {
				// 子流程还没完全结束时停在这里，由 #settleStops 在它结束后继续。
				if (!(await this.#stopSubflow(step, run, chain, node))) return;
				continue;
			}
			if (node.kind === "async") {
				// 失败时 #failTask 已经推进了这条链的剩余部分。
				if (!(await this.#spawn(step, run, chain, plan, i, node))) return;
				continue;
			}
			if (node.kind === "package") {
				// 场景里写的排队超时不合格（升级前保存的版本里可能有，保存和触发前的预检已经拦了，#559）：算不出有效的排队
				// 截止时间，这个节点按配置错误失败（不重试），这条链后面的节点照常按失败的规则推进。
				const queueProblem = queueTimeoutProblem(nodeNameWithId(node), node.queue_timeout);
				if (queueProblem) {
					await this.#failUnstarted(step, base, queueProblem);
					return;
				}
				const agentName = agentFor(document, node);
				// 派发到的 Agent 必须注册在这次运行所在的项目里：别的项目的 Agent 和没有注册过一样，任务不入队，
				// 按配置错误失败（不重试），说明和预检的「还没有注册过」是同一句。预检拦在前面，走到这里的是预检之后
				// 才变了的（例如 Agent 被删除）。
				// 会话触发的运行只能派发到触发时勾选的 Agent（#495，`runs.granted_agents`）：触发准入拦在前面，走到这里的是子流程、
				// 运行中途才派发的节点里不在勾选里的。任务不入队，按配置错误失败（不重试）。
				if (!agentAllowed(run.grantedAgents, agentName)) {
					await this.#failUnstarted(
						step,
						base,
						`这次运行是会话触发的，节点 ${nodeNameWithId(node)} 派发到的 Agent ${agentName} 不在触发时会话的勾选里：` +
							"请会话的发起人在会话页勾选它，再重新触发",
					);
					return;
				}
				if ((await agentsInProject(step.tx, run.projectId, [agentName])).length === 0) {
					await this.#failUnstarted(
						step,
						base,
						nodeAgentNotRegistered(nodeNameWithId(node), agentName),
					);
					return;
				}
				await step.tx
					.insert(tasks)
					.values({
						...base,
						agentName,
						status: "queued",
						queueExpiresAt: new Date(step.now.getTime() + queueTimeoutMs(node)),
					})
					.onConflictDoNothing();
				step.touchedAgents.add({ project: run.projectId, name: agentName });
				return;
			}
			// 入口节点 / 子流程入口节点：链实例创建时立即完成。
			await this.#insertEnded(step, { ...base, outputs: {}, startedAt: step.now }, "success");
		}
		await this.#finishChain(
			step,
			run,
			chain,
			cancelling(run) ? "cancelled" : failed ? "failed" : "success",
		);
	}

	/**
	 * 异步任务节点（docs/SEMANTICS.md §4）：按参数映射创建一个子流程实例后立即成功，输出子流程实例 ID。
	 * 子流程实例 ID 由运行、父链实例、异步任务节点确定性生成，重放不会重复创建。
	 * 映射里的引用无效、或映射的值不符合子流程入口的参数声明时，以 config_error 失败并返回 false。
	 */
	async #spawn(
		step: Step,
		run: RunRow,
		chain: ChainRow,
		plan: ChainPlan,
		index: number,
		node: AsyncTaskNode,
	): Promise<boolean> {
		const runPlan = await this.#runPlan(step.tx, run);
		const subflow = runPlan.chains.get(runPlan.dispatch.get(node.id) ?? "");
		if (!subflow) throw new Error(`run ${run.id}: async node ${node.id} has no subflow`);
		const base = { ...firstAttempt(run, chain, node.id, step.now), startedAt: step.now };

		let problem: string | undefined;
		let params: Record<string, unknown> = {};
		try {
			const scope = await this.#scope(step, run, chain, plan, index);
			const given = resolveInputs(node.params, scope, new ResolveBudget(MAX_SERVER_MESSAGE_BYTES));
			const mapped = await this.deps.masking.refDefaults(step, run, subflow.entry.params, given);
			const filled = fillParams(subflow.entry.params, mapped);
			if ("errors" in filled) {
				const why = run.secretsWithheld ? `（${WITHHELD_REASON}）` : "";
				problem = `subflow ${subflow.entry.id}: ${filled.errors.join("; ")}${why}`;
			} else params = filled.params;
		} catch (error) {
			if (!(error instanceof InvalidReferenceError)) throw error;
			problem = referenceProblem(`节点 ${nodeNameWithId(node)}（参数映射）`, error);
		}
		if (problem !== undefined) return this.#failUnstarted(step, base, problem);

		const childId = chainInstanceId(run.id, chain.id, node.id);
		params = await this.deps.masking.chainParams(step, run, {
			document: await this.#document(step.tx, run.orchestrationVersionId),
			chainId: subflow.entry.id,
			chainInstanceId: childId,
			declarations: subflow.entry.params,
			params,
		});
		const quota = quotaOf(this.deps.runInputLimitBytes, this.deps.hooks);
		const started = await insertSubflowStart(
			step,
			run,
			{
				chain: {
					id: childId,
					runId: run.id,
					chainId: subflow.entry.id,
					parentChainInstanceId: chain.id,
					asyncNodeId: node.id,
					depth: chain.depth + 1,
					status: "running",
					startedAt: step.now,
				},
				params,
				task: { ...base, outputs: { chain_instance_id: childId } },
			},
			quota,
		);
		if (!started) {
			const message = runInputQuotaMessage({
				node: nodeNameWithId(node),
				limitBytes: quota.limitBytes,
				mapping: true,
			});
			return this.#failUnstarted(step, base, message);
		}
		if (started.child) await this.#advance(step, run, started.child, 0);
		return true;
	}

	/**
	 * 停止子流程节点（docs/SEMANTICS.md §4.1）：目标子流程实例（每次运行每个子流程最多一个实例，按子流程入口 ID 确定）
	 * 不存在、或它和它的各级下级实例都已结束时立即成功并返回 true；否则停止其中仍在进行的子流程实例
	 * （chain_instances.stop_task_id 记下这个节点的任务，#stopChain 终止其中的任务），节点进入 waiting 并返回 false，
	 * 等这些子流程完全结束后由 #settleStops 完成。已经被另一个停止子流程节点停止的实例不再重复停止，同样等它们结束；
	 * 运行已被取消时（always 节点）也只等它们结束。
	 * 停止在同一个事务里可能直接让子流程结束（没有需要等 Agent 上报的任务、也没有 always 节点），这时也立即成功。
	 */
	async #stopSubflow(
		step: Step,
		run: RunRow,
		chain: ChainRow,
		node: StopSubflowNode,
	): Promise<boolean> {
		const base = { ...firstAttempt(run, chain, node.id, step.now), startedAt: step.now };
		const chains = await step.tx
			.select()
			.from(chainInstances)
			.where(eq(chainInstances.runId, run.id))
			.orderBy(asc(chainInstances.depth), asc(chainInstances.startedAt))
			.for("update");
		const target = chains.find((c) => c.chainId === node.subflow);
		// 未触发、或目标和它的各级下级都已结束时立即成功（docs/SEMANTICS.md §4.1 第 2 条）；目标结束但下级还在运行时仍要停止下级。
		const ended = !target || subtree(chains, target).every((c) => c.status !== "running");
		// 停止期间先记为 running：子流程在同一个事务里结束时 #settleStops 不会抢先推进这条链。
		const quota = quotaOf(this.deps.runInputLimitBytes, this.deps.hooks);
		const inserted = await insertTaskWithInputs(
			step,
			run,
			base,
			{ subflow: node.subflow },
			"running",
			quota,
		);
		if (inserted === "over") {
			const message = runInputQuotaMessage({
				node: nodeNameWithId(node),
				limitBytes: quota.limitBytes,
			});
			return this.#failUnstarted(step, base, message);
		}
		const task = inserted === "exists" ? undefined : inserted;
		if (ended) {
			if (task) await succeedStop(step, task.id, target?.status ?? null);
			return true;
		}
		if (!task) return false;
		// 运行已被取消时不再停止（docs/SEMANTICS.md §4.1 第 6 条）：子流程按取消的规则结束，这里只等它们结束。
		const pending = cancelling(run)
			? []
			: subtree(chains, target).filter((c) => c.status === "running" && c.stopTaskId === null);
		// 先把要停止的实例都记下来，再逐个终止任务：推进其中一个时，其他实例已经处在停止状态。
		const stopped = pending.length
			? await step.tx
					.update(chainInstances)
					.set({ stopTaskId: task.id, stopRequestedAt: step.now })
					.where(
						inArray(
							chainInstances.id,
							pending.map((c) => c.id),
						),
					)
					.returning()
			: [];
		for (const c of pending) {
			const row = stopped.find((r) => r.id === c.id);
			if (row) await this.#stopChain(step, run, row);
		}
		const status = await this.#stopResult(step.tx, run, node.subflow);
		if (status === undefined) {
			await step.tx.update(tasks).set({ status: "waiting" }).where(eq(tasks.id, task.id));
			return false;
		}
		await succeedStop(step, task.id, status);
		return true;
	}

	/**
	 * 停止一个链实例（docs/SEMANTICS.md §4.1 第 3 条）：正在运行的普通任务按取消的方式通知 Agent（优雅取消），等 Agent 上报结果后记为 stopped
	 * （#failTask）；排队中、等待中的普通任务立即 stopped，从它后面继续推进（未开始的普通节点记为 stopped，always 节点照常执行）。
	 */
	async #stopChain(step: Step, run: RunRow, chain: ChainRow): Promise<void> {
		const plan = await this.#plan(step.tx, run, chain);
		const active = await step.tx
			.select()
			.from(tasks)
			.where(and(eq(tasks.chainInstanceId, chain.id), inArray(tasks.status, ACTIVE_STATUSES)))
			.orderBy(asc(tasks.seq))
			.for("update");
		let resumeAt: number | undefined;
		for (const task of active) {
			const index = plan.nodes.findIndex((n) => n.id === task.nodeId);
			if (!stoppedFor(chain, plan.nodes[index])) continue;
			const agent = taskAgent(task);
			if (onAgent(task) && agent) {
				step.cancels.push({
					agent,
					taskId: task.id,
					attempt: task.attempt,
					force: false,
				});
				continue;
			}
			await endTask(step, task.id, { status: "stopped" });
			if (agent) step.touchedAgents.add(agent);
			resumeAt = Math.max(resumeAt ?? 0, index + 1);
		}
		if (resumeAt !== undefined) await this.#advance(step, run, chain, resumeAt);
	}

	/**
	 * 停止子流程节点等待的子流程（子流程入口 ID 为 subflow 的实例和它的各级下级实例）是否都已结束：
	 * 都结束时返回该子流程的最终状态，否则 undefined。
	 */
	async #stopResult(
		tx: Tx,
		run: RunRow,
		subflow: string | undefined,
	): Promise<ChainRow["status"] | undefined> {
		const chains = await tx.select().from(chainInstances).where(eq(chainInstances.runId, run.id));
		const target = chains.find((c) => c.chainId === subflow);
		if (!target) throw new Error(`run ${run.id}: stopped subflow ${subflow} has no instance`);
		if (subtree(chains, target).some((c) => c.status === "running")) return undefined;
		return target.status;
	}

	/**
	 * 链实例结束后：等待它或它的某个上级子流程结束的停止子流程节点，在等待的子流程都已结束时成功，所在的链继续推进。
	 */
	async #settleStops(step: Step, run: RunRow, ended: ChainRow): Promise<void> {
		const chains = await step.tx
			.select()
			.from(chainInstances)
			.where(eq(chainInstances.runId, run.id));
		const subflows = ancestry(chains, ended).map((c) => c.chainId);
		const waiting = await step.tx
			.select()
			.from(tasks)
			.where(
				and(
					eq(tasks.runId, run.id),
					eq(tasks.status, "waiting"),
					inArray(sql<string>`${tasks.inputs} ->> 'subflow'`, subflows),
				),
			)
			.orderBy(asc(tasks.seq))
			.for("update");
		for (const task of waiting) {
			const located = await this.#locate(step.tx, task);
			if (located.node.kind !== "stop_subflow") continue;
			const status = await this.#stopResult(step.tx, run, located.node.subflow);
			if (status === undefined) continue;
			await succeedStop(step, task.id, status);
			await this.#advance(step, located.run, located.chain, located.index + 1);
		}
	}

	/**
	 * 链上第 index 个节点解析引用时的作用域（包节点派发、异步任务节点共用）：
	 * 本链的入口参数和前面已成功节点的输出。always 节点前面的节点可能失败或被跳过，
	 * 引用缺失的输出得到 null（docs/SEMANTICS.md §2.4）。
	 */
	async #scope(
		step: Step,
		run: RunRow,
		chain: ChainRow,
		plan: ChainPlan,
		index: number,
	): Promise<ResolveScope> {
		const earlierIds = plan.nodes.slice(0, index).map((n) => n.id);
		const done = earlierIds.length
			? await step.tx
					.select({ id: tasks.id, nodeId: tasks.nodeId, outputs: tasks.outputs })
					.from(tasks)
					.where(
						and(
							eq(tasks.chainInstanceId, chain.id),
							inArray(tasks.nodeId, earlierIds),
							eq(tasks.status, "success"),
						),
					)
			: [];
		const earlierOutputs = new Map(done.map((d) => [d.nodeId, d.outputs ?? {}]));
		const node = plan.nodes[index];
		const missingAsNull = node !== undefined && isAlways(node);
		if (missingAsNull) {
			for (const id of earlierIds) if (!earlierOutputs.has(id)) earlierOutputs.set(id, {});
		}
		const taskIds = new Map(done.map((d) => [d.nodeId, d.id]));
		const scope = { params: chain.params, earlierOutputs, missingAsNull };
		return this.deps.masking.rawScope(step, run, chain.id, scope, taskIds);
	}

	/** 链上是否已有节点最终失败（含 always 节点）。 */
	async #chainFailed(tx: Tx, chain: ChainRow): Promise<boolean> {
		const rows = await tx
			.select({ nodeId: tasks.nodeId, attempt: tasks.attempt, status: tasks.status })
			.from(tasks)
			.where(eq(tasks.chainInstanceId, chain.id));
		return hasFinalFailure(rows);
	}

	/**
	 * 链结束；运行的所有链都结束后运行才结束：被取消的运行为 cancelled，否则任一条链失败则运行失败（docs/SEMANTICS.md §6 第 4 条）。
	 */
	async #finishChain(
		step: Step,
		run: RunRow,
		chain: ChainRow,
		status: "success" | "failed" | "cancelled",
	): Promise<void> {
		step.touchedRuns.add(run.id);
		const [ended] = await step.tx
			.update(chainInstances)
			.set({ status, endedAt: step.now })
			.where(eq(chainInstances.id, chain.id))
			.returning();
		// 等这个子流程结束的停止子流程节点可能可以完成了（它所在的链还没结束，运行也就没结束）。
		if (ended) await this.#settleStops(step, run, ended);
		const chains = await step.tx
			.select({ status: chainInstances.status })
			.from(chainInstances)
			.where(eq(chainInstances.runId, run.id));
		if (chains.some((c) => c.status === "running")) return;
		const runStatus = cancelling(run)
			? "cancelled"
			: chains.some((c) => c.status === "failed")
				? "failed"
				: "success";
		// 只有第一次把运行记为结束的事务发运行通知：同一个运行不会发两张卡片。
		const [finished] = await step.tx
			.update(runs)
			.set({ status: runStatus, endedAt: step.now })
			.where(and(eq(runs.id, run.id), eq(runs.status, "running")))
			.returning({ id: runs.id });
		if (!finished) return;
		// 运行通知和运行的最终状态在同一个事务里（#232）。
		await this.deps.notifications.runFinished(step, { run, status: runStatus });
		await this.deps.releases.runEnded(step, run.id);
	}

	/**
	 * 任务失败：可重试的错误且还有重试次数时，在同一个 Agent 上排队下一次尝试（attempt + 1）；
	 * 否则节点最终失败，链继续往后推进（普通节点跳过、always 节点照常执行）。
	 * 运行已被取消时（普通节点，或强制取消时的任何节点），任务记为 cancelled、不再重试（docs/SEMANTICS.md §3.4）。
	 * 所在的链已被停止时，Agent 上报的取消结果（cancelled）和 Agent 失联（agent_lost，任务本来就要被终止）记为 stopped；
	 * 节点自己报的失败（node_error、timeout……）仍是失败，但不再重试（docs/SEMANTICS.md §4.1）。
	 */
	async #failTask(
		step: Step,
		task: TaskRow,
		kind: ErrorKind,
		message: string,
		{
			cancelled = false,
			endOffset,
			location,
		}: { cancelled?: boolean; endOffset?: ClockOffset; location?: string } = {},
	): Promise<void> {
		const { run, chain, index, node } = await this.#locate(step.tx, task);
		message = await this.deps.masking.text(step, run, message);
		location = await this.deps.masking.text(step, run, location);
		step.touchedRuns.add(run.id);
		const disposition = dispositionOf(run, chain, node);
		if (disposition === "cancelled") {
			await endTask(step, task.id, { status: "cancelled", message, endOffset });
			await this.#advance(step, run, chain, index + 1);
			return;
		}
		const stopped = disposition === "stopped";
		if (stopped && (cancelled || kind === "agent_lost")) {
			await endTask(step, task.id, { status: "stopped", message, endOffset });
			await this.#advance(step, run, chain, index + 1);
			return;
		}
		await endTask(step, task.id, { status: "failed", kind, message, location, endOffset });
		// 已被停止的链不再派发新的尝试：这次失败就是节点的最终结果（docs/SEMANTICS.md §4.1 第 4 条），后面的普通节点记为 stopped。
		// 排队超时不合格的节点（升级前保存的版本里可能有）第一次尝试就没有排上队，走不到这里；防御性地不为它重试。
		if (
			!stopped &&
			task.agentName &&
			shouldRetry(node, kind, task.attempt) &&
			(node.kind !== "package" ||
				queueTimeoutProblem(nodeNameWithId(node), node.queue_timeout) === undefined)
		) {
			const attempt = task.attempt + 1;
			await step.tx
				.insert(tasks)
				.values({
					id: taskId(chain.id, task.nodeId, attempt),
					runId: run.id,
					projectId: run.projectId,
					chainInstanceId: chain.id,
					nodeId: task.nodeId,
					attempt,
					agentName: task.agentName,
					status: "queued",
					queuedAt: step.now,
					queueExpiresAt:
						node.kind === "package" ? new Date(step.now.getTime() + queueTimeoutMs(node)) : null,
				})
				.onConflictDoNothing();
			step.touchedAgents.add({ project: run.projectId, name: task.agentName });
			return;
		}
		await this.#advance(step, run, chain, index + 1);
	}
}
