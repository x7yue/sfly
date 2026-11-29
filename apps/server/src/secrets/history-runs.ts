// 历史运行的后台迁移（#503，ADR 0029「迁移与过渡」）：#505 之前的运行不在写入时打码，参数、链实例参数、任务的输入输出、错误、
// 动作、进度、通知里存着 secret 参数的原值，读取时才打码。这里把它们按运行逐个改成「写入时打码」的样子：
// 1. 用这个运行自己的原值（和读取时打码同一个集合，`secretValues`）把库里的内容打一遍码；
// 2. 日志文件只重写一类运行的：版本里有子流程入口声明了 secret 参数、并且创建过子流程实例（在那个实例创建之前写下的行
//    里可能有它的值，`logs/log-mask.ts`）；其余运行的日志在写入时已经按当时的链实例打过码；
// 3. 参数里声明为 secret 的换成占位符，打上 #505 的标记（`masked_on_write`），同时记下「副本已删除」（`vault_deleted_at`，
//    这些运行本来就没有副本：之后迟到的上报按已删除丢弃、计数），读取时不再打码。
// 只处理已结束、每次尝试都已离开 Agent 之手的运行（`engine/released.ts` 的 `runReleased`，和删除副本同一个判断）；还在跑的等它
// 满足条件。周期任务分批做，不阻塞启动；标记打在运行行上，重启之后从没做完的接着做。
import { join } from "node:path";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { and, asc, count, eq, inArray, notInArray, sql } from "drizzle-orm";
import { maskedAction } from "../actions/action-text.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import {
	chainInstances,
	feishuMessages,
	orchestrationVersions,
	runs,
	taskActionNames,
	taskActionSummaries,
	taskActions,
	tasks,
} from "../db/schema.js";
import { runReleased } from "../engine/released.js";
import { rewriteLogFile } from "../logs/log-rewrite.js";
import {
	declaresSecrets,
	maskParams,
	maskRecord,
	maskValue,
	type SecretSet,
	secretParamNames,
	secretValues,
} from "../logs/secrets.js";
import type { TaskLogs } from "../logs/task-logs.js";
import { describeError } from "../util/output.js";
import type { RunSecrets } from "./run-secrets.js";

/** 一轮最多处理几个运行。 */
const BATCH = 50;

/** 一个运行处理失败的记录：下一轮再试。 */
interface Failure {
	count: number;
	reason: string;
	at: Date;
}

export interface HistoryProgress {
	/** 已经是写入时打码的运行（新运行和迁移过的）。 */
	migrated: number;
	/** 还没迁移、已经满足条件的（已结束、每次尝试都离手）。 */
	pending: number;
	/** 还没迁移、还不满足条件的（在跑，或者有尝试没离手）。 */
	waiting: number;
	/** 这个控制面进程启动以来处理失败过、还没成功的运行，和最近一次失败。 */
	failedRuns: number;
	failures: number;
	lastFailure: { runId: string; reason: string; at: Date } | null;
}

/** 已结束、每次尝试都离手（{@link runReleased} 写成整批的条件）。 */
const released = sql`${runs.endedAt} is not null and not exists (
	select 1 from ${tasks} join ${chainInstances} on ${chainInstances.id} = ${tasks.chainInstanceId}
	where ${chainInstances.runId} = ${runs.id} and ${tasks.leaseExpiresAt} is not null and ${tasks.releasedAt} is null)`;

const textOrNull = (value: string | null, secrets: SecretSet) =>
	value === null ? null : secrets.mask(value);

const maskedFields = (fields: Record<string, string> | null, secrets: SecretSet) =>
	fields &&
	Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [secrets.mask(key), secrets.mask(value)]),
	);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class HistoryRuns {
	readonly #failures = new Map<string, Failure>();
	#lastFailure: HistoryProgress["lastFailure"] = null;
	#sweeping: Promise<void> | undefined;

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			dataDir: string;
			secrets: Pick<RunSecrets, "deleting">;
			logs: Pick<TaskLogs, "exclusive" | "forgetRun">;
			/** 一轮做完：这一轮迁移了几个运行（没有就不调用）。 */
			onMigrated: (count: number) => void;
			/** 一个运行处理失败：记下运行 ID 和原因，下一轮再试。 */
			onFailed: (runId: string, error: unknown) => void;
		},
	) {}

	/** 做一轮：上一轮还没做完时等它，不重叠。 */
	sweep(): Promise<void> {
		this.#sweeping ??= this.#sweep().finally(() => {
			this.#sweeping = undefined;
		});
		return this.#sweeping;
	}

	/** 等进行中的一轮做完（关闭控制面时）。 */
	async idle(): Promise<void> {
		await this.#sweeping;
	}

	async #sweep(): Promise<void> {
		const failed = [...this.#failures.keys()];
		// 新的一批不含失败过的；失败过的每轮也都再试一次，不会一直挡在前面。
		const fresh = await this.deps.db
			.select({ id: runs.id })
			.from(runs)
			.where(
				and(
					eq(runs.maskedOnWrite, false),
					released,
					failed.length > 0 ? notInArray(runs.id, failed) : undefined,
				),
			)
			.orderBy(asc(runs.endedAt))
			.limit(BATCH);
		let migrated = 0;
		for (const id of [...fresh.map((r) => r.id), ...failed]) {
			try {
				if (await this.migrate(id)) migrated += 1;
				this.#failures.delete(id);
			} catch (error) {
				// 说明只要去掉了查询参数的那一行（参数里可能就有要打码的值）。
				const reason = describeError(error);
				const previous = this.#failures.get(id);
				const at = this.deps.clock.now();
				this.#failures.set(id, { count: (previous?.count ?? 0) + 1, reason, at });
				this.#lastFailure = { runId: id, reason, at };
				this.deps.onFailed(id, error);
			}
		}
		if (migrated > 0) this.deps.onMigrated(migrated);
	}

	/**
	 * 迁移一个运行；不需要（已经打过标记、还不满足条件、不存在）时返回 false。先拿这个运行所有任务的日志写入顺序、再独占运行的
	 * 闸门（`RunSecrets.deleting`），在一个事务里改库、打标记：这期间日志、进度、动作、通知、指标的上报都等着，之后再到的按副本
	 * 已删除丢弃。日志文件在事务提交之前重写好；提交失败时文件已经打过码（打码是幂等的），下一轮重做。
	 */
	async migrate(runId: string): Promise<boolean> {
		const taskIds = (
			await this.deps.db
				.select({ id: tasks.id })
				.from(tasks)
				.innerJoin(chainInstances, eq(chainInstances.id, tasks.chainInstanceId))
				.where(eq(chainInstances.runId, runId))
		).map((t) => t.id);
		return this.deps.logs.exclusive(taskIds, () =>
			this.deps.secrets.deleting(runId, async () => {
				const done = await this.deps.db.transaction((tx) => this.#migrateIn(tx, runId));
				if (done) this.deps.logs.forgetRun(runId, taskIds);
				return done;
			}),
		);
	}

	async #migrateIn(tx: Tx, runId: string): Promise<boolean> {
		const [run] = await tx
			.select({
				maskedOnWrite: runs.maskedOnWrite,
				params: runs.params,
				purgedAt: runs.purgedAt,
				document: orchestrationVersions.document,
			})
			.from(runs)
			.innerJoin(orchestrationVersions, eq(orchestrationVersions.id, runs.orchestrationVersionId))
			.where(eq(runs.id, runId))
			.for("update", { of: runs });
		if (!run || run.maskedOnWrite || !(await runReleased(tx, runId))) return false;
		let oversize = false;
		if (declaresSecrets(run.document)) {
			const chains = await tx
				.select({
					id: chainInstances.id,
					chainId: chainInstances.chainId,
					params: chainInstances.params,
				})
				.from(chainInstances)
				.where(eq(chainInstances.runId, runId));
			const secrets = secretValues(run.document, chains);
			oversize = secrets.oversize;
			if (!secrets.isEmpty) {
				await this.#maskContent(tx, runId, run.document, run.purgedAt, chains, secrets);
			}
			for (const chain of chains) {
				const params = maskParams(
					chain.params,
					secretParamNames(run.document, chain.chainId),
					secrets,
				);
				if (!same(params, chain.params)) {
					await tx.update(chainInstances).set({ params }).where(eq(chainInstances.id, chain.id));
				}
			}
			const entry = run.document.nodes.find((n) => n.kind === "entry")?.id ?? "";
			const params = maskParams(run.params, secretParamNames(run.document, entry), secrets);
			if (!same(params, run.params))
				await tx.update(runs).set({ params }).where(eq(runs.id, runId));
		}
		await tx
			.update(runs)
			.set({
				maskedOnWrite: true,
				secretsOversize: oversize,
				vaultDeletedAt: sql`coalesce(${runs.vaultDeletedAt}, ${this.deps.clock.now()})`,
			})
			.where(eq(runs.id, runId));
		return true;
	}

	/** 库里这个运行的输出、错误、动作、进度、通知按值集合打一遍码；需要时重写日志文件。 */
	async #maskContent(
		tx: Tx,
		runId: string,
		document: StoredOrchestrationDocument,
		purgedAt: Date | null,
		chains: ReadonlyArray<{ chainId: string }>,
		secrets: SecretSet,
	): Promise<void> {
		const rows = await tx
			.select({
				id: tasks.id,
				inputs: tasks.inputs,
				outputs: tasks.outputs,
				errorMessage: tasks.errorMessage,
				errorLocation: tasks.errorLocation,
				progress: tasks.progress,
				logIssues: tasks.logIssues,
				logPath: tasks.logPath,
				logBytes: tasks.logBytes,
			})
			.from(tasks)
			.innerJoin(chainInstances, eq(chainInstances.id, tasks.chainInstanceId))
			.where(eq(chainInstances.runId, runId));
		const rewriteLogs = purgedAt === null && needsLogRewrite(document, chains);
		for (const row of rows) {
			const next = {
				inputs: maskRecord(row.inputs, secrets),
				outputs: maskRecord(row.outputs, secrets),
				errorMessage: textOrNull(row.errorMessage, secrets),
				errorLocation: textOrNull(row.errorLocation, secrets),
				progress: row.progress && { ...row.progress, message: secrets.mask(row.progress.message) },
				logIssues: row.logIssues && { ...row.logIssues, text: secrets.mask(row.logIssues.text) },
			};
			const { id, logPath, logBytes, ...before } = row;
			const changed: Partial<typeof next> & { logBytes?: number } = same(next, before) ? {} : next;
			if (rewriteLogs && logPath !== null) {
				const rewritten = await rewriteLogFile(join(this.deps.dataDir, logPath), secrets);
				// 上一次做到一半（文件已经重写、事务没提交）时这一次一行都不用改，字节数照样按文件改过来。
				if (rewritten && rewritten.bytes !== logBytes) changed.logBytes = rewritten.bytes;
			}
			if (Object.keys(changed).length > 0)
				await tx.update(tasks).set(changed).where(eq(tasks.id, id));
		}
		const ids = rows.map((r) => r.id);
		if (ids.length === 0) return;
		await maskActions(tx, ids, secrets);
		const messages = await tx
			.select({ seq: feishuMessages.seq, body: feishuMessages.body })
			.from(feishuMessages)
			.where(eq(feishuMessages.runId, runId));
		for (const m of messages) {
			const body = maskValue(m.body, secrets);
			if (!same(body, m.body))
				await tx.update(feishuMessages).set({ body }).where(eq(feishuMessages.seq, m.seq));
		}
	}

	/** 迁移的进度（系统信息页）：按库里数出来，加上这个进程里失败过的运行。 */
	async progress(): Promise<HistoryProgress> {
		const [row] = await this.deps.db
			.select({
				migrated: sql<number>`count(*) filter (where ${runs.maskedOnWrite})::int`,
				pending: sql<number>`count(*) filter (where not ${runs.maskedOnWrite} and ${released})::int`,
				total: count(),
			})
			.from(runs);
		const migrated = row?.migrated ?? 0;
		const pending = row?.pending ?? 0;
		return {
			migrated,
			pending,
			waiting: (row?.total ?? 0) - migrated - pending,
			failedRuns: this.#failures.size,
			failures: [...this.#failures.values()].reduce((n, f) => n + f.count, 0),
			lastFailure: this.#lastFailure,
		};
	}
}

/** 要重写日志的那一类运行：版本里有子流程入口声明了 secret 参数，并且创建过子流程实例。 */
function needsLogRewrite(
	document: StoredOrchestrationDocument,
	chains: ReadonlyArray<{ chainId: string }>,
): boolean {
	return chains.some((chain) => {
		const start = document.nodes.find((n) => n.id === chain.chainId);
		return start?.kind === "subflow_entry" && start.params.some((p) => p.secret);
	});
}

/** 这些任务的动作摘要、明细、按名称的计数打一遍码。名称打码之后重名的计数合在一起。 */
async function maskActions(tx: Tx, taskIds: string[], secrets: SecretSet): Promise<void> {
	const summaries = await tx
		.select()
		.from(taskActionSummaries)
		.where(inArray(taskActionSummaries.taskId, taskIds));
	for (const s of summaries) {
		// 和读取时再打一遍码（`maskedSummary`）是同样的几处：名称、正在做的、最近结束的、最近失败的动作；计数不动。
		const summary = {
			...s.summary,
			names: s.summary.names.map((n) => ({ ...n, name: secrets.mask(n.name) })),
			running: s.summary.running.map((a) => maskedAction(a, secrets)),
			recent: s.summary.recent.map((a) => maskedAction(a, secrets)),
			recent_failed: s.summary.recent_failed.map((a) => maskedAction(a, secrets)),
		};
		const currentAction = s.currentAction && {
			...s.currentAction,
			name: secrets.mask(s.currentAction.name),
		};
		if (!same(summary, s.summary) || !same(currentAction, s.currentAction)) {
			await tx
				.update(taskActionSummaries)
				.set({ summary, currentAction })
				.where(eq(taskActionSummaries.taskId, s.taskId));
		}
	}
	const actions = await tx
		.select({
			taskId: taskActions.taskId,
			id: taskActions.id,
			name: taskActions.name,
			fields: taskActions.fields,
			noted: taskActions.noted,
			reason: taskActions.reason,
		})
		.from(taskActions)
		.where(inArray(taskActions.taskId, taskIds));
	for (const a of actions) {
		const next = {
			name: secrets.mask(a.name),
			fields: maskedFields(a.fields, secrets) ?? {},
			noted: maskedFields(a.noted, secrets),
			reason: textOrNull(a.reason, secrets),
		};
		const { taskId, id, ...before } = a;
		if (!same(next, before)) {
			await tx
				.update(taskActions)
				.set(next)
				.where(and(eq(taskActions.taskId, taskId), eq(taskActions.id, id)));
		}
	}
	const names = await tx
		.select()
		.from(taskActionNames)
		.where(inArray(taskActionNames.taskId, taskIds));
	const touched = new Set(
		names.filter((n) => secrets.mask(n.name) !== n.name).map((n) => n.taskId),
	);
	for (const taskId of touched) {
		const merged = new Map<string, (typeof names)[number]>();
		for (const n of names.filter((row) => row.taskId === taskId)) {
			const name = secrets.mask(n.name);
			const prev = merged.get(name);
			merged.set(
				name,
				prev
					? {
							...prev,
							stored: prev.stored + n.stored,
							dropped: prev.dropped + n.dropped,
							droppedFrom: earliest(prev.droppedFrom, n.droppedFrom),
							agentDroppedFrom: earliest(prev.agentDroppedFrom, n.agentDroppedFrom),
						}
					: { ...n, name },
			);
		}
		await tx.delete(taskActionNames).where(eq(taskActionNames.taskId, taskId));
		await tx.insert(taskActionNames).values([...merged.values()]);
	}
}

const earliest = (a: Date | null, b: Date | null) =>
	a === null ? b : b === null ? a : a < b ? a : b;
