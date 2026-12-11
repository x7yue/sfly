// 历史运行的后台迁移（#503，ADR 0029「迁移与过渡」）：#505 之前的运行不在写入时打码，参数、链实例参数、任务的输入输出、错误、
// 动作、进度、通知、指标的标签里存着 secret 参数的原值，读取时才打码。这里把它们按运行逐个改成「写入时打码」的样子：
// 1. 用这个运行自己的原值（和读取时打码同一个集合，`secretValues`）把库里的内容打一遍码。没有声明 secret 参数、值集合是空的
//    运行也打：令牌的格式照样要盖（`maskTokens`）。内存里还没写进库的指标先写进去再打；
// 2. 日志文件只重写一类运行的：版本里有子流程入口声明了 secret 参数、并且创建过子流程实例（在那个实例创建之前写下的行
//    里可能有它的值，`logs/log-mask.ts`）；其余运行的日志在写入时已经按当时的链实例打过码。重写从同一份原文打码
//    （`logs/log-rewrite.ts` 的 `.orig`），事务没提交就放回原文；
// 3. 参数里声明为 secret 的换成占位符，打上 #505 的标记（`masked_on_write`），同时记下「副本已删除」（`vault_deleted_at`，
//    这些运行本来就没有副本：之后迟到的上报按已删除丢弃、计数），读取时不再打码。
// 只处理已结束、每次尝试都已离开 Agent 之手的运行（`engine/released.ts` 的 `runReleased`，和删除副本同一个判断；0040 一概记下的
// 「已离手」由迁移 0051 撤回，等 Agent 重连时的 Hello、结果的 Ack 重新记下）；还在跑的等它满足条件。周期任务分批做，不阻塞启动；
// 标记打在运行行上，重启之后从没做完的接着做。读的一方在同一个快照里读内容和标记（`db/database.ts` 的 `inSnapshot`）。
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { and, asc, count, eq, inArray, notInArray, sql } from "drizzle-orm";
import { progressMessage } from "../actions/action-text.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import {
	agents,
	chainInstances,
	feishuMessages,
	orchestrationVersions,
	runs,
	tasks,
} from "../db/schema.js";
import { runReleased } from "../engine/released.js";
import { leftoverOriginals, type RewrittenLog, rewriteLogFile } from "../logs/log-rewrite.js";
import {
	maskParams,
	maskRecord,
	maskValue,
	type SecretSet,
	secretParamNames,
	secretValues,
} from "../logs/secrets.js";
import type { TaskLogs } from "../logs/task-logs.js";
import type { TaskMetrics } from "../metrics/task-metrics.js";
import { describeError } from "../util/output.js";
import { isUuid } from "../util/uuid.js";
import { rewriteEndedChainParams, rewriteEndedTaskContent } from "./ended-run-rewrite.js";
import { maskActions, maskMetrics, same, textOrNull } from "./history-content.js";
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
	/** 还没迁移、还在跑的。 */
	running: number;
	/** 还没迁移、已结束、但有尝试还没离开 Agent 之手的（等那台 Agent 重连时的 Hello 或结果的 Ack）。 */
	held: number;
	/**
	 * {@link held} 在等哪些 Agent：每台 Agent 挡住了几个运行、此刻在不在线、最后一次连着的时间。一直不重连的 Agent（下线了、不用了）
	 * 挡住的运行永远等不到离手：没有别的办法证明它交还了（停用、吊销凭据之后都还能恢复，恢复之后它会接着上报手上的尝试），
	 * 列在这里让管理员看见。
	 */
	heldBy: Array<{
		project: string;
		agent: string;
		runs: number;
		online: boolean;
		lastSeenAt: Date | null;
	}>;
	/** 这个控制面进程启动以来处理失败过、还没成功的运行，和最近一次失败。 */
	failedRuns: number;
	failures: number;
	lastFailure: { runId: string; reason: string; at: Date } | null;
}

/** 已结束、每次尝试都离手（{@link runReleased} 写成整批的条件）。 */
const released = sql`${runs.endedAt} is not null and not exists (
	select 1 from ${tasks} join ${chainInstances} on ${chainInstances.id} = ${tasks.chainInstanceId}
	where ${chainInstances.runId} = ${runs.id} and ${tasks.leaseExpiresAt} is not null and ${tasks.releasedAt} is null)`;

export class HistoryRuns {
	readonly #failures = new Map<string, Failure>();
	#lastFailure: HistoryProgress["lastFailure"] = null;
	#sweeping: Promise<void> | undefined;
	/**
	 * 有保留的原日志文件（`<文件>.orig`，`logs/log-rewrite.ts`）可能没删掉的运行：控制面启动之后第一轮把数据目录查一遍（上次在提交之后、
	 * 删掉之前退出），之后只查提交之后没删成的。
	 */
	readonly #leftovers = new Set<string>();
	#scanned = false;

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			dataDir: string;
			secrets: Pick<RunSecrets, "deleting">;
			logs: Pick<TaskLogs, "exclusive" | "forgetRun">;
			metrics: Pick<TaskMetrics, "flushTask">;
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
		await this.#cleanLeftovers();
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
	 * 已删除丢弃。日志文件在事务提交之前重写好；提交失败时放回原文（打码不是幂等的，见 `logs/log-rewrite.ts`），下一轮从原文重做。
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
				// 内存里已经准入、还没写进库的指标先写进去，下面一起打码；之后再到的点按副本已删除丢弃。
				for (const id of taskIds) await this.deps.metrics.flushTask(id);
				const files: RewrittenLog[] = [];
				let done: boolean;
				try {
					done = await this.deps.db.transaction((tx) => this.#migrateIn(tx, runId, files));
				} catch (error) {
					await restore(files, error);
					throw error;
				}
				if (!done) {
					await restore(files, undefined);
					return false;
				}
				this.deps.logs.forgetRun(runId, taskIds);
				// 提交之后删掉保留的原文件（里面是原文）。删失败时这个运行记一次失败，下一轮先把它们删掉（`#cleanLeftovers`）。
				const failures: unknown[] = [];
				for (const file of files)
					await file.commit().catch((error: unknown) => failures.push(error));
				if (failures.length > 0) {
					this.#leftovers.add(runId);
					throw new AggregateError(failures, "迁移已提交，删掉保留的原日志文件失败，下一轮再删");
				}
				return true;
			}),
		);
	}

	async #migrateIn(tx: Tx, runId: string, files: RewrittenLog[]): Promise<boolean> {
		const [run] = await tx
			.select({
				maskedOnWrite: runs.maskedOnWrite,
				params: runs.params,
				purgedAt: runs.purgedAt,
				purgeStartedAt: runs.purgeStartedAt,
				document: orchestrationVersions.document,
			})
			.from(runs)
			.innerJoin(orchestrationVersions, eq(orchestrationVersions.id, runs.orchestrationVersionId))
			.where(eq(runs.id, runId))
			.for("update", { of: runs });
		if (!run || run.maskedOnWrite || !(await runReleased(tx, runId))) return false;
		// 没有声明 secret 参数、值集合是空的运行也打一遍：读取时打码照样按令牌的格式盖（`maskTokens`），打上标记之后读取不再打码，
		// 不打这一遍，原来看不见的令牌就看得见了。
		const chains = await tx
			.select({
				id: chainInstances.id,
				chainId: chainInstances.chainId,
				params: chainInstances.params,
			})
			.from(chainInstances)
			.where(eq(chainInstances.runId, runId));
		const secrets = secretValues(run.document, chains);
		const oversize = secrets.oversize;
		await this.#maskContent(
			tx,
			runId,
			run.document,
			run.purgedAt ?? run.purgeStartedAt,
			chains,
			secrets,
			files,
		);
		for (const chain of chains) {
			const params = maskParams(
				chain.params,
				secretParamNames(run.document, chain.chainId),
				secrets,
			);
			if (!same(params, chain.params)) {
				await rewriteEndedChainParams(tx, chain.id, params);
			}
		}
		const entry = run.document.nodes.find((n) => n.kind === "entry")?.id ?? "";
		const params = maskParams(run.params, secretParamNames(run.document, entry), secrets);
		if (!same(params, run.params)) await tx.update(runs).set({ params }).where(eq(runs.id, runId));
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
		files: RewrittenLog[],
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
				progress: row.progress && {
					...row.progress,
					message: progressMessage(row.progress.message, secrets),
				},
				logIssues: row.logIssues && { ...row.logIssues, text: secrets.mask(row.logIssues.text) },
			};
			const { id, logPath, logBytes, ...before } = row;
			const changed: Partial<typeof next> & { logBytes?: number } = same(next, before) ? {} : next;
			if (rewriteLogs && logPath !== null) {
				const rewritten = await rewriteLogFile(join(this.deps.dataDir, logPath), secrets);
				if (rewritten) {
					files.push(rewritten);
					if (rewritten.bytes !== logBytes) changed.logBytes = rewritten.bytes;
				}
			}
			if (Object.keys(changed).length > 0) await rewriteEndedTaskContent(tx, id, changed);
		}
		const ids = rows.map((r) => r.id);
		if (ids.length === 0) return;
		await maskActions(tx, ids, secrets);
		await maskMetrics(tx, ids, secrets);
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

	/** 已经迁移完的运行留下的原日志文件（`.orig`，里面是原文）删掉；没迁移完的留着，下一次迁移从它打码。 */
	async #cleanLeftovers(): Promise<void> {
		const found = await leftoverOriginals(this.deps.dataDir);
		const relevant = this.#scanned ? found.filter((f) => this.#leftovers.has(f.runId)) : found;
		this.#scanned = true;
		this.#leftovers.clear();
		const runIds = [...new Set(relevant.map((f) => f.runId))].filter(isUuid);
		if (runIds.length === 0) return;
		const masked = new Set(
			(
				await this.deps.db
					.select({ id: runs.id })
					.from(runs)
					.where(and(inArray(runs.id, runIds), eq(runs.maskedOnWrite, true)))
			).map((r) => r.id),
		);
		for (const file of relevant) if (masked.has(file.runId)) await rm(file.path, { force: true });
	}

	/** 迁移的进度（系统信息页）：按库里数出来，加上这个进程里失败过的运行。 */
	async progress(): Promise<HistoryProgress> {
		const [row] = await this.deps.db
			.select({
				migrated: sql<number>`count(*) filter (where ${runs.maskedOnWrite})::int`,
				pending: sql<number>`count(*) filter (where not ${runs.maskedOnWrite} and ${released})::int`,
				running: sql<number>`count(*) filter (where not ${runs.maskedOnWrite} and ${runs.endedAt} is null)::int`,
				total: count(),
			})
			.from(runs);
		const migrated = row?.migrated ?? 0;
		const pending = row?.pending ?? 0;
		const running = row?.running ?? 0;
		const heldBy = await this.deps.db.execute<{
			project: string;
			agent: string;
			runs: number;
			online: boolean;
			last_seen_at: Date | null;
		}>(sql`select t.project_id as project, t.agent_name as agent, count(distinct r.id)::int as runs,
				coalesce(a.status = 'online', false) as online, a.last_seen_at
			from ${runs} r
			join ${tasks} t on t.run_id = r.id
			left join ${agents} a on a.name = t.agent_name and a.project_id = t.project_id
			where not r.masked_on_write and r.ended_at is not null
				and t.lease_expires_at is not null and t.released_at is null
			group by t.project_id, t.agent_name, a.status, a.last_seen_at
			order by runs desc, agent`);
		return {
			migrated,
			pending,
			running,
			held: (row?.total ?? 0) - migrated - pending - running,
			heldBy: heldBy.rows.map((h) => ({
				project: h.project,
				agent: h.agent,
				runs: h.runs,
				online: h.online,
				lastSeenAt: h.last_seen_at === null ? null : new Date(h.last_seen_at),
			})),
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

/**
 * 事务没提交（出错、或者不需要迁移了）：重写过的日志文件放回原文。放回也失败时把两个错误一起抛出（不吞掉）；`.orig` 还在，下一次迁移从它打码。
 */
async function restore(files: readonly RewrittenLog[], cause: unknown): Promise<void> {
	const failures: unknown[] = [];
	for (const file of files) await file.rollback().catch((error: unknown) => failures.push(error));
	if (failures.length > 0) {
		throw new AggregateError(
			cause === undefined ? failures : [cause, ...failures],
			"迁移没提交，放回原日志文件也失败了",
		);
	}
}
