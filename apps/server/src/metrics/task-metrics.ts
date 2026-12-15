import type { AgentMessage, MetricBatch } from "@sfly/proto";
import {
	compareSeries,
	isLabeled,
	type Labels,
	MAX_SERIES,
	type MetricDataLoss,
	type MetricDeclaration,
	type MetricIncrement,
	type MetricPointView,
	type MetricSummary,
	type RunMetricSummary,
	type StoredOrchestrationDocument,
	seriesKey,
	sortedLabels,
} from "@sfly/schema";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { type ConnectionClock, recordableAgentTimeMs } from "../agents/agent-clock.js";
import type { AgentConnection } from "../agents/agent-hub.js";
import type { AgentRef } from "../agents/agent-ref.js";
import type { TelemetryAcks, TelemetryTarget } from "../agents/telemetry-ack.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { metricSeries, orchestrationVersions, runs, tasks } from "../db/schema.js";
import { taskAgent } from "../engine/step.js";
import { quotaOf, withinBytes } from "../gateway/field-quota.js";
import type { SecretSet } from "../logs/secrets.js";
import type { ProjectId } from "../projects/project-id.js";
import { admitReport, REPORT_RULES } from "../reports/report-admission.js";
import { Topics } from "../sse/topics.js";
import { isUuid } from "../util/uuid.js";
import { labelsMatch } from "./labels.js";
import { lockMetricWrite, type MetricRetention, purgeRunMetrics } from "./metric-retention.js";
import {
	addPoint,
	agentOffsets,
	emptySeries,
	foldPoint,
	isDuplicate,
	type Point,
	type Series,
	type Summary,
	summaryTimes,
} from "./metric-series.js";
import { nodeTypeOf } from "./node-types.js";

/**
 * 指标上报与存储（#29，ADR 0009）。
 *
 * ## 接收
 * Agent 按「任务 × 序列 × 秒」合并后以 `MetricBatch` 上报（每个任务每秒最多一批）。序列是指标名加标签（#78）。
 * 只接受任务所在 Agent、attempt 一致的批次；节点类型没有声明的指标名（兜底，SDK 已经丢弃过一次）和非有限数值被丢弃；
 * 标签与声明的标签键不一致（见 {@link labelsMatch}）的点被丢弃并计入任务的丢弃数；
 *
 * ## 两种时间（ADR 0018，#174）
 * 每个点有两个时间。**控制面时间**是这个点在 Agent 上发生的时刻：Agent 打的单调时钟读数（`monotonic_ms`，
 * 合并的那一秒的起点）按连接的对应关系折算（{@link ConnectionClock}），按秒取整。序列内的顺序与去重、
 * 可接收范围、分区和保留期都只看它，所以断线期间排队的点重连后落在发生的时刻。**Agent 时间**（`time_unix_s`）
 * 原样保存，不做范围检查，不参与排序：它快 613 天、是 1970 年或中途倒退，点都照常接收，曲线连续。
 * - 同一序列里，单调时钟读数不晚于已收到的最后一个点的视为重复而忽略（幂等）；控制面重启后不记得上一个点的读数，
 *   这时折算出的时间不晚于最后一个点的视为重复。去重不看 Agent 时间。
 * - 不是重复、控制面时间却不晚于序列最后一个点时（重连后对应关系重新建立，误差是一次网络延迟；或者没有读数的点
 *   在同一秒收到），紧接着排在它后一秒，不丢弃。
 * - 没带读数的点（协议里的 0；最低支持的 Agent 版本起不会出现，#436）控制面时间取收到这一批的时刻，没法判断重复。
 * - 序列里已有的点是升级之前写入的（只有 Agent 时间）时，新点不与它们比较：不去重，也不往后排；只避开旧段的
 *   起始时间（段按起始时间区分）。摘要的首尾时间这时取能包住新旧数据的范围。
 * - 控制面时间超出可接收范围（保留期内到最后一个提前创建的分区为止，见 src/metrics/metric-retention.ts）的点被丢弃。
 *
 * ## 分段表 `metric_segments`
 * 按天分区（`start_at`，控制面时间），一行 = 一个任务一个序列（指标名 + 标签 `labels`）的一段：时间偏移（秒，相对 start_at）、
 * 值、每秒最小 / 最大值的类型化数组 + 段摘要，以及每个点的「Agent 时间 − 控制面时间」（秒，`agent_offsets`）。
 * 这个差值在一段里通常不变，全段相同时只存一个元素（一段多十几个字节）；Agent 时间中途被改动、或合并的那一秒
 * 正好跨过 Agent 时间的整秒时才逐点存（120 个点约 1 KB，值只有两三种，随整行一起压缩）。
 * 升级之前写入的段没有这一列（NULL）：它的时间列是 Agent 时间，控制面时间没有记录。
 * 分区的创建与到期删除见 src/metrics/metric-retention.ts（#32）。
 *
 * 段的大小按实测确定：PostgreSQL 只在一行超过约 2 KB（TOAST_TUPLE_THRESHOLD，与 toast_tuple_target 无关）时
 * 才尝试压缩，每点 4 个数组元素约 28 字节，所以一段攒满 {@link SEGMENT_POINTS} 个点（约 3.4 KB）才关闭；
 * 分区设置 `toast_tuple_target = 128`，触发后所有数组都在行内（STORAGE MAIN）压缩，而不是压到 2 KB 以下就停。
 * 为了让控制面崩溃时最多丢失约 10 秒的点，还没攒满的当前段每约 {@link FLUSH_AFTER_MS} 毫秒把已有的点整段重写一次
 * （按 task_id + metric + labels + start_at upsert）；攒满后关闭，之后不再修改。任务结束时立即写入。
 *
 * ## 累计确认的水位（#1166）
 * `tasks.metric_agent_seq` 说的是「序号不大于它的批次，点全都写进库了」：只在一次写库把这个任务**全部**未写的
 * 序列都写下去（或者明确不要）时推进，只写下去一部分不推；否则 ack 会让 Agent 丢掉还没落库的点，崩溃时就悄悄没了。
 * 因此还有批次等确认时，周期扫描把全部未写的序列一起写下去再推进（最新的点永远等不到 10 秒，否则安静的任务
 * 永远排不空），任务结束、控制面关闭时同样。重连后重新成形的重复批次不解析点，但按库里的水位回一次 ack。
 *
 * ## 摘要
 * 每个「任务 × 序列」一行 `metric_series`（点数、最小、最大、总和、最新值、首尾的控制面时间和 Agent 时间），与段在同一个事务里更新；
 * 任务行记录已写入的点数（不含内存里还没写库的点，崩溃后与摘要一致）、截断标记和 Agent 丢弃的点数。
 *
 * ## 上限
 * 单任务所有序列合计最多 `limitBytes / 28` 个点（默认约 50 MB）；超出后不再写入，`tasks.metric_truncated` 置为 true。
 *
 * 单任务所有指标合计最多 {@link MAX_SERIES} 个序列（SDK 已经执行过一次，这里兜底）：不带标签的指标各占 1 个名额
 * （按声明预留，总是能写入），带标签的新序列在名额用完后被拒绝——点计入丢弃数，`tasks.metric_series_capped` 置为 true；
 * 已有序列照常写入。两个上限互不影响：被拒的序列不占点数，点数截断也不影响序列名额。
 *
 * 与日志一样不经过引擎的互斥锁；同一个任务的处理按到达顺序串行执行。
 */

/** 一段最多的点数（约 3.4 KB，保证超过压缩门槛）。 */
export const SEGMENT_POINTS = 120;
/** 当前段有未写入的点时，最长多久写一次（按注入的时钟）。 */
const FLUSH_AFTER_MS = 10_000;
/** 每个点在段里的大小：时间偏移 int4 + 值 / 最小值 / 最大值 3 × float8（Agent 时间的差值通常全段只存一个，不计）。 */
const BYTES_PER_POINT = 4 + 3 * 8;
/** 单个任务指标数据的默认上限：50 MB。 */
const DEFAULT_METRIC_LIMIT_BYTES = 50 * 1024 * 1024;
/**
 * 一个任务的写库连续失败这么多次后，丢弃它在内存里还没写入的点（#207）：之后收到的点从库里已有的数据接着记，
 * 不会每次周期写入都再失败一次。数据库暂时不可用时，下一次周期写入还能重试。
 */
const MAX_WRITE_ATTEMPTS = 3;
const WRITE_CHUNK_SEGMENTS = 100;
/** 没有未写入数据、这么久没收到上报的任务状态从内存中移除。 */
const IDLE_MS = 5 * 60_000;

/** 上报的 Agent 时间（Unix 秒，任意值）→ 能记录的 Unix 秒（超出范围的按边界值记录，点照常接收）。 */
const agentSeconds = (timeUnixS: bigint): number =>
	Math.floor(recordableAgentTimeMs(Number(timeUnixS) * 1000) / 1000);

/** 一批指标的来源：上报它的 Agent，以及这次连接的「单调时钟读数 → 控制面时间」对应关系。 */
export interface MetricSource {
	ref: AgentRef;
	clock: ConnectionClock;
}

/** 内存里还没写库的一个序列的点（序列查询用）。 */
export interface UnwrittenSeries {
	name: string;
	labels: Labels;
	/** 按时间升序。 */
	points: Point[];
}

interface TaskState {
	taskId: string;
	runId: string;
	chainInstanceId: string;
	nodeId: string;
	attempt: number;
	/** 任务派给的 Agent（项目 + 名字，#502）；还没指定 Agent 的是 undefined。 */
	agent: AgentRef | undefined;
	/** 节点类型声明的指标名 → 声明的标签键（已排序，没有时为空）。 */
	declared: Map<string, string[]>;
	/** 已接受的点数（所有序列合计，含尚未写入的）。 */
	points: number;
	truncated: boolean;
	/** 序列数超过上限，拒绝过新序列。 */
	seriesCapped: boolean;
	/** 带标签的序列最多这么多个：{@link MAX_SERIES} 减去声明的不带标签的指标数。 */
	maxLabeledSeries: number;
	/** 已有的带标签的序列数。 */
	labeledSeries: number;
	dropped: number;
	/** 截断标记、序列超限标记或丢弃计数还没写入。 */
	countersDirty: boolean;
	/** 序列键（{@link seriesKey}）→ 序列。 */
	series: Map<string, Series>;
	lastSeen: number;
	/** 运行已过指标保留期（#32）：之后收到的点直接丢弃（准入时，`REPORT_RULES.metrics`），不再写库。 */
	purged: boolean;
	/** 写库连续失败的次数（{@link MAX_WRITE_ATTEMPTS}）。 */
	writeFailures: number;
	/**
	 * 已经写进库里、被最终处置到的批次序号（`tasks.metric_agent_seq`，#1166）：重连之后重新成形的重复批次按它挡掉。
	 * 只在**这次写库把任务所有未写的点都写下去了**（或者明确不要）时才推进：只写下去一部分时不推，
	 * 否则 ack 说「都落库了」，进程在周期写入之前挂掉就悄悄丢掉剩下的点。旧行没有这一列，按 0 算。
	 * `lastMono` 只在进程里，重启之后挡重发就靠它。
	 */
	metricAgentSeq: bigint;
	/**
	 * 收到过的最大批次序号（#1166）：有待确认的批次（它大于 {@link metricAgentSeq}）时，周期写入、任务结束
	 * 要把该任务全部未写的序列一起写下去，再把水位推到它并回 ack。安静的任务（点不满一整段）靠它排空。
	 */
	receivedSeq: bigint;
}

/**
 * 写库连续失败到上限、内存里还没写下去的点被丢弃：这批数据不会再有第二次机会（#1166 按最终处置推进水位，免得 Agent 一直重放）。
 */
class MetricWriteGaveUp extends Error {}

export class TaskMetrics {
	#states = new Map<string, Promise<TaskState | undefined>>();
	#queues = new Map<string, Promise<void>>();

	/**
	 * 新接受的点（#31），主题 = 运行 ID：运行事件流以 `metrics` 事件推送。每批上报最多一条，
	 * 被丢弃的点（重复、未声明、非有限、超出上限）不推送。
	 */
	readonly increments = new Topics<MetricIncrement>();

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			/** 保留期与分区（#32）：写入前确保分区存在。 */
			retention: MetricRetention;
			/**
			 * 一批点的准入：标签的值按这次运行的 secret 值打码、攒进内存，在 `work` 里做完（#505，`TaskLogs.withRunSecrets`，
			 * 和删除加密副本互斥）；副本已经删除时这一批丢弃、计数，不调 `work`。攒下的点是准入时打过码的，之后写库时副本删了也照写。
			 */
			secrets: <T>(
				runId: string,
				work: (secrets: SecretSet) => Promise<T>,
			) => Promise<T | undefined>;
			/** 单个任务指标数据的上限（字节，按每点 28 字节折算成点数），默认 {@link DEFAULT_METRIC_LIMIT_BYTES}。 */
			limitBytes?: number;
			/** 遥测的累计确认（#1166）：这一批的点写进库、或者明确不要之后，按它的序号推进水位。 */
			telemetry: Pick<TelemetryAcks, "advance" | "advanceForTask" | "track">;
		},
	) {}

	get #limitPoints(): number {
		return Math.floor((this.deps.limitBytes ?? DEFAULT_METRIC_LIMIT_BYTES) / BYTES_PER_POINT);
	}

	/** 这条 Agent 消息是否由这里处理（指标）。 */
	handles(message: AgentMessage): boolean {
		return message.body.case === "metrics";
	}

	async onMessage(conn: AgentConnection, message: AgentMessage): Promise<void> {
		if (message.body.case === "metrics") await this.ingest(conn, message.body.value, conn);
	}

	/**
	 * 接收一批指标点（经准入，`reports/report-admission.ts`：只接受任务所在 Agent、同一次尝试上报的，过了指标保留期的不收）；
	 * 攒满一段时写入。
	 */
	ingest(source: MetricSource, batch: MetricBatch, telemetry?: TelemetryTarget): Promise<void> {
		if (!isUuid(batch.taskId)) return Promise.resolve();
		// 收到的时刻在这里取（之后同一任务的写入要排队）：没有单调时钟读数时用它作控制面时间。
		const receivedAt = this.deps.clock.now();
		return this.#serial(batch.taskId, async () => {
			// 这批是从哪条连接来的（#1166）：周期写库、任务结束时没有上报在手边，也要按它回 ack。
			if (telemetry !== undefined)
				this.deps.telemetry.track(telemetry, batch.taskId, batch.attempt);
			// 挡重发（#1166）：序号不大于已经写进库的水位的批次，是重连之后重新成形的重复——不解析点、不动计数。
			// 点都落库了（水位就是这么来的），按库里的水位回一次 ack：断线之后重发的、周期写入已经写下去的那部分，
			// 都要让 Agent 知道可以丢；同一条连接里水位没前进，不会再发。
			if (batch.seq > 0n) {
				const known = await this.#state(batch.taskId);
				if (known !== undefined && batch.seq <= known.metricAgentSeq) {
					if (telemetry !== undefined) {
						this.deps.telemetry.advance(
							telemetry,
							batch.taskId,
							batch.attempt,
							"metrics",
							known.metricAgentSeq,
						);
					}
					return;
				}
			}
			const full = new Set<Series>();
			let state: TaskState | undefined;
			// 这次写库把任务所有未写的点都写下去了（或者明确不要）：水位才能推到收到的最大序号。
			let raised = false;
			try {
				// 加密副本已经删除（#505）：迟到的点丢弃，已经计过数。
				state = await admitReport(
					this.deps.secrets,
					source,
					REPORT_RULES.metrics,
					batch,
					receivedAt,
					{
						get: () => this.#state(batch.taskId),
						// 缓存的状态可能是派发之前读到的：还没收过点时重新读一次。
						reread: async () => {
							const cached = await this.#state(batch.taskId);
							if (!cached || cached.points > 0) return cached;
							this.#states.delete(batch.taskId);
							return this.#state(batch.taskId);
						},
					},
					({ task, controlPlaneTime, secrets }) =>
						this.#accept(task, batch, controlPlaneTime, secrets, full),
				);
				if (state && (full.size > 0 || state.countersDirty)) {
					// 整段攒满的序列一起写下去；只有这次写完之后任务在内存里没有未写的点，水位才能推。
					const unwritten = [...state.series.values()].filter((s) => s.dirtySince !== undefined);
					raised = await this.#write(
						state,
						[...full],
						unwritten.every((s) => full.has(s)),
					);
				}
			} catch (error) {
				// 连续写失败到上限、内存里的点被丢弃：不会再有第二次机会，按最终处置推进水位，免得 Agent 一直重放。
				if (error instanceof MetricWriteGaveUp && telemetry !== undefined)
					this.deps.telemetry.advance(telemetry, batch.taskId, batch.attempt, "metrics", batch.seq);
				throw error;
			}
			// 准入拒绝（任务不是这台 Agent 的、尝试号不对、已过指标保留期）：明确不要，也算最终处置。
			if (telemetry !== undefined && (state === undefined || raised)) {
				this.deps.telemetry.advance(
					telemetry,
					batch.taskId,
					batch.attempt,
					"metrics",
					state === undefined ? batch.seq : state.metricAgentSeq,
				);
			}
		});
	}

	/** 准入之后收下一批点：打码、合并进序列，攒满一段的序列放进 `full`；收到的点发布给运行的指标流。返回任务状态。 */
	async #accept(
		state: TaskState,
		batch: MetricBatch,
		controlPlaneTime: (monotonicMs: bigint) => Date,
		secrets: SecretSet,
		full: Set<Series>,
	): Promise<TaskState> {
		const now = this.deps.clock.now().getTime();
		state.lastSeen = now;
		// 收到的最大序号（#1166）：写库把全部未写的点写下去之后，水位推到它。
		if (batch.seq > state.receivedSeq) state.receivedSeq = batch.seq;
		if (batch.droppedPoints > 0n) {
			state.dropped = Math.min(state.dropped + Number(batch.droppedPoints), DROPPED_COUNT_MAX);
			state.countersDirty = true;
		}
		const accepted: MetricPointView[] = [];
		for (let i = 0; i < batch.points.length; i++) {
			const reported = batch.points[i] as MetricBatch["points"][number];
			const keys = state.declared.get(reported.name);
			if (keys === undefined) continue;
			if (!labelValuesWithin(reported.labels)) {
				state.dropped++;
				state.countersDirty = true;
				continue;
			}
			const labels = maskedLabels(reported.labels, secrets);
			const p = labels === reported.labels ? reported : { ...reported, labels };
			if (!labelsMatch(p.labels, keys)) {
				state.dropped++;
				state.countersDirty = true;
				continue;
			}
			if (![p.value, p.min, p.max].every(Number.isFinite)) continue;
			const agentT = agentSeconds(p.timeUnixS);
			// 控制面时间（没带读数的点按收到的时刻）；带了读数的按读数去重。
			const mono = p.monotonicMs === 0n ? undefined : Number(p.monotonicMs);
			let t = Math.floor(controlPlaneTime(p.monotonicMs).getTime() / 1000);
			const key = seriesKey(p.name, p.labels);
			let series = state.series.get(key);
			if (series && series.points > 0) {
				if (isDuplicate(series, t, mono)) continue;
				if (t <= series.lastT) t = series.lastT + 1;
				if (series.legacyStarts) while (series.legacyStarts.has(t)) t++;
			}
			// 控制面时间超出可接收范围的丢弃（例如排队太久、已经过了保留期的点），不为它建分区（#32）。
			if (!this.deps.retention.accepts(t)) continue;
			if (state.truncated) continue;
			if (state.points >= this.#limitPoints) {
				state.truncated = true;
				state.countersDirty = true;
				continue;
			}
			if (!series && keys.length > 0) {
				if (state.labeledSeries >= state.maxLabeledSeries) {
					state.dropped++;
					state.seriesCapped = true;
					state.countersDirty = true;
					continue;
				}
				state.labeledSeries++;
			}
			if (!series) {
				series = emptySeries(p.name, sortedLabels(p.labels));
				state.series.set(key, series);
			}
			const point = {
				t,
				agentT,
				value: p.value,
				min: Math.min(p.min, p.value),
				max: Math.max(p.max, p.value),
			};
			addPoint(series, point);
			series.lastMono = mono;
			accepted.push({
				name: p.name,
				labels: series.labels,
				time: new Date(t * 1000).toISOString(),
				agent_time: new Date(agentT * 1000).toISOString(),
				value: point.value,
				min: point.min,
				max: point.max,
			});
			series.dirtySince ??= now;
			state.points++;
			if (series.segment.length >= SEGMENT_POINTS) {
				series.closed.push(series.segment);
				series.segment = [];
				full.add(series);
			}
		}
		if (accepted.length > 0) {
			this.increments.publish(state.runId, {
				task_id: state.taskId,
				chain_instance_id: state.chainInstanceId,
				node_id: state.nodeId,
				attempt: state.attempt,
				points: accepted,
			});
		}
		return state;
	}

	/**
	 * 周期扫描：写入已经攒了约 10 秒的当前段，移除长时间没有上报的任务状态。
	 * 还有批次等确认（{@link TaskState.receivedSeq}）的任务要把全部未写的点一起写下去，水位才追得上最新的点
	 * （最新的点永远不到 10 秒）；没有等确认的按原来的节奏只写老段。一个任务写不进去不影响其他任务，扫描完再一起报告。
	 */
	async flushDue(): Promise<void> {
		const now = this.deps.clock.now().getTime();
		const errors: unknown[] = [];
		for (const [taskId, pending] of [...this.#states]) {
			const state = await pending.catch(() => undefined);
			if (!state) continue;
			const flushed = this.#serial(taskId, async () => {
				if (state.receivedSeq > state.metricAgentSeq) {
					await this.#flushAll(state);
				} else {
					const due = [...state.series.values()].filter(
						(s) => s.dirtySince !== undefined && now - s.dirtySince >= FLUSH_AFTER_MS,
					);
					if (due.length > 0 || state.countersDirty) await this.#write(state, due, false);
				}
				const dirty = [...state.series.values()].some((s) => s.dirtySince !== undefined);
				if (!dirty && now - state.lastSeen >= IDLE_MS && this.#states.get(taskId) === pending) {
					this.#states.delete(taskId);
				}
			});
			await flushed.catch((error: unknown) => errors.push(error));
		}
		if (errors.length > 0) throw new AggregateError(errors, "metric flush failed");
	}

	/** 任务结束：立即写入它尚未写入的点，并释放内存中的状态。 */
	flushTask(taskId: string): Promise<void> {
		const pending = this.#states.get(taskId);
		if (!pending) return Promise.resolve();
		return this.#serial(taskId, async () => {
			const state = await pending.catch(() => undefined);
			if (!state) return;
			await this.#flushAll(state);
			if (this.#states.get(taskId) === pending) this.#states.delete(taskId);
		});
	}

	/** 写入全部尚未写入的点（控制面正常关闭时）。 */
	async close(): Promise<void> {
		await Promise.all([...this.#states.keys()].map((id) => this.flushTask(id)));
	}

	/**
	 * 内存里可能还没写库（或库里只是较早版本）的点：每个序列已攒满还没写入的段和当前段，按时间升序；
	 * 键是 {@link seriesKey}。序列查询用它们覆盖库里同一时间范围的数据。不会为此从库里加载任务状态，
	 * 也不等正在加载的状态（当作还没有内存里的点）：加载要从连接池取连接，运行结束的事务里读关注项时，
	 * 连接池可能被等这个事务的写入占满，等它就互相等死。
	 */
	async unwritten(taskId: string): Promise<Map<string, UnwrittenSeries>> {
		// 已经有结果的状态先于 undefined 胜出（Promise.race 按顺序取第一个已经有结果的）；还在加载的取 undefined。
		const state = await Promise.race([this.#states.get(taskId), undefined]).catch(() => undefined);
		const result = new Map<string, UnwrittenSeries>();
		for (const [key, s] of state?.series ?? []) {
			const points = [...s.closed.flat(), ...s.segment].map((p) => ({ ...p }));
			if (points.length > 0) result.set(key, { name: s.name, labels: s.labels, points });
		}
		return result;
	}

	/** 运行的指标摘要；运行不存在时为 undefined，已过保留期（#32）时 expired 为 true、没有任务。 */
	async summary(runId: string): Promise<RunMetricSummary | undefined> {
		if (!isUuid(runId)) return undefined;
		const [run] = await this.deps.db
			.select({ id: runs.id, expiredAt: runs.metricsPurgedAt })
			.from(runs)
			.where(eq(runs.id, runId));
		if (!run) return undefined;
		if (run.expiredAt) return { run_id: runId, expired: true, tasks: [] };
		const taskRows = await this.deps.db
			.select({
				id: tasks.id,
				chainInstanceId: tasks.chainInstanceId,
				nodeId: tasks.nodeId,
				attempt: tasks.attempt,
				metricTruncated: tasks.metricTruncated,
				metricSeriesCapped: tasks.metricSeriesCapped,
				metricDropped: tasks.metricDropped,
			})
			.from(tasks)
			.where(
				and(
					eq(tasks.runId, runId),
					or(
						gt(tasks.metricPoints, 0),
						eq(tasks.metricTruncated, true),
						eq(tasks.metricSeriesCapped, true),
						gt(tasks.metricDropped, 0),
					),
				),
			)
			.orderBy(asc(tasks.seq));
		const byTask = await seriesSummaries(this.deps.db, runId);
		return {
			run_id: runId,
			expired: false,
			tasks: taskRows.map((t) => ({
				task_id: t.id,
				chain_instance_id: t.chainInstanceId,
				node_id: t.nodeId,
				attempt: t.attempt,
				...dataLossOf(t),
				metrics: byTask.get(t.id) ?? [],
			})),
		};
	}

	/**
	 * 把这个任务还没写的点全部写下去，再把水位推到收到的最大序号（有批次等确认时），并回 ack：
	 * 周期扫描、任务结束共用（#1166）。没有等确认的批次时什么都不推进。
	 */
	async #flushAll(state: TaskState): Promise<void> {
		const unwritten = [...state.series.values()].filter((s) => s.dirtySince !== undefined);
		const awaiting = state.receivedSeq > state.metricAgentSeq;
		let raised = false;
		if (unwritten.length > 0 || state.countersDirty) {
			raised = await this.#write(state, unwritten, awaiting);
		} else if (awaiting) {
			// 点都写下去了，只差水位（例如整段写完之后没赶上下一次的批次）：不再写一遍，只推进水位。
			await this.#raiseWatermark(state, state.receivedSeq);
			raised = true;
		}
		if (raised) {
			this.deps.telemetry.advanceForTask(
				state.taskId,
				state.attempt,
				"metrics",
				state.metricAgentSeq,
			);
		}
	}

	/** 只把水位推到 `target`（没有点要写时）：`greatest` 原子写，重复推进不会倒退。 */
	async #raiseWatermark(state: TaskState, target: bigint): Promise<void> {
		await this.deps.db
			.update(tasks)
			.set({ metricAgentSeq: sql`greatest(${tasks.metricAgentSeq}, ${Number(target)})` })
			.where(eq(tasks.id, state.taskId));
		if (target > state.metricAgentSeq) state.metricAgentSeq = target;
	}

	/**
	 * {@link #writeOnce}；连续失败 {@link MAX_WRITE_ATTEMPTS} 次时丢弃这个任务在内存里的状态（还没写入的点），
	 * 之后收到的点重新从库里加载状态接着记。错误照常抛出，由调用方记下来。
	 * `advance` 表示 `list` 是这个任务全部未写的序列：写下去的同时把水位推到收到的最大序号。
	 * 返回这次是不是把水位推进到了收到的最大序号。
	 */
	async #write(state: TaskState, list: Series[], advance: boolean): Promise<boolean> {
		try {
			const raised = await this.#writeOnce(state, list, advance);
			state.writeFailures = 0;
			return raised;
		} catch (error) {
			state.writeFailures++;
			if (state.writeFailures < MAX_WRITE_ATTEMPTS) throw error;
			state.series = new Map();
			state.countersDirty = false;
			this.#states.delete(state.taskId);
			throw new MetricWriteGaveUp(
				`metrics of task ${state.taskId} failed to write ${MAX_WRITE_ATTEMPTS} times in a row; unwritten points discarded`,
				{ cause: error },
			);
		}
	}

	async #writeOnce(state: TaskState, list: Series[], advance: boolean): Promise<boolean> {
		const items = list.flatMap((s) =>
			[
				...s.closed.map((points) => ({ s, points, current: false })),
				{ s, points: s.segment, current: true },
			]
				.filter((item) => item.points.length > 0)
				.map((item, j) => ({ ...item, skip: j === 0 ? s.storedSeg : 0 })),
		);
		const lastItem = new Map<Series, number>();
		items.forEach((item, i) => {
			lastItem.set(item.s, i);
		});
		let raised = false;
		for (let from = 0; from < Math.max(items.length, 1); from += WRITE_CHUNK_SEGMENTS) {
			const to = from + WRITE_CHUNK_SEGMENTS;
			const finishing = [...lastItem].filter(([, i]) => i >= from && i < to).map(([s]) => s);
			// 水位只在最后一个事务里推：前面的块还没写完，水位不能先到。A1 期间没有序号（0）的批次不推。
			const raiseTo =
				advance && to >= items.length && state.receivedSeq > 0n ? state.receivedSeq : undefined;
			if (await this.#writeChunk(state, items.slice(from, to), finishing, raiseTo)) {
				// 运行已过保留期：丢弃内存中的点，之后收到的点也直接丢弃。明确不要，也是最终处置。
				state.purged = true;
				state.series = new Map();
				state.countersDirty = false;
				return raiseTo !== undefined;
			}
			if (raiseTo !== undefined) raised = true;
		}
		state.countersDirty = false;
		return raised;
	}

	async #writeChunk(
		state: TaskState,
		segments: Array<{ s: Series; points: Point[]; current: boolean; skip: number }>,
		finishing: Series[],
		raiseTo: bigint | undefined,
	): Promise<boolean> {
		const starts = segments.map(({ points }) => (points[0] as Point).t);
		const next = new Map<Series, Summary>();
		for (const { s, points, skip } of segments) {
			const summary = next.get(s) ?? { ...s.stored };
			for (const p of points.slice(skip)) foldPoint(summary, p);
			next.set(s, summary);
		}
		const advanced = [...next].filter(([s, summary]) => summary.points > s.stored.points);
		let expired = false;
		const attempt = async () => {
			// 有段落在已整天过期的日期（分区已经或将被保留期扫描删除，#32）：不重建分区，运行的数据已不完整，
			// 与删除分区时一样把运行标记为已过保留期。
			const stale = starts.some((t) => this.deps.retention.dayExpired(t));
			if (!stale) for (const t of starts) await this.deps.retention.ensurePartition(t);
			await this.deps.db.transaction(async (tx) => {
				// 运行已过保留期（#32）就不再写回：先取写入锁，再读标记。
				await lockMetricWrite(tx, state.runId, stale);
				const [run] = await tx
					.select({ purgedAt: runs.metricsPurgedAt })
					.from(runs)
					.where(eq(runs.id, state.runId))
					.for("key share");
				expired = !run || run.purgedAt !== null;
				if (!expired && stale) {
					await purgeRunMetrics(tx, [state.runId], this.deps.clock.now());
					expired = true;
				}
				if (expired) {
					// 明确不要（运行已过保留期）：水位照样推到收到的最大序号，免得这批永远等不到确认。
					if (raiseTo !== undefined) {
						await tx
							.update(tasks)
							.set({ metricAgentSeq: sql`greatest(${tasks.metricAgentSeq}, ${Number(raiseTo)})` })
							.where(eq(tasks.id, state.taskId));
					}
					return;
				}
				if (segments.length > 0) {
					const rows = segments.map(({ s, points: segment }) => {
						const start = segment[0] as Point;
						const end = segment[segment.length - 1] as Point;
						const values = segment.map((p) => p.value);
						const mins = segment.map((p) => p.min);
						const maxs = segment.map((p) => p.max);
						return sql`(
							${state.runId}, ${state.taskId}, ${s.name}, ${JSON.stringify(s.labels)}::jsonb,
							${new Date(start.t * 1000).toISOString()}::timestamptz, ${new Date(end.t * 1000).toISOString()}::timestamptz,
							${sql.param(segment.map((p) => p.t - start.t))}::int4[],
							${sql.param(agentOffsets(segment))}::int8[], ${sql.param(values)}::float8[],
							${sql.param(mins)}::float8[], ${sql.param(maxs)}::float8[],
							${segment.length}, ${Math.min(...mins)}::float8, ${Math.max(...maxs)}::float8,
							${values.reduce((a, b) => a + b, 0) / values.length}::float8, ${end.value}::float8
						)`;
					});
					await tx.execute(sql`
						insert into metric_segments
							(run_id, task_id, metric, labels, start_at, end_at, offsets, agent_offsets, "values", mins, maxs, points, min, max, avg, last)
						values ${sql.join(rows, sql`, `)}
						on conflict (task_id, metric, labels, start_at) do update set
							end_at = excluded.end_at, offsets = excluded.offsets, agent_offsets = excluded.agent_offsets,
							"values" = excluded."values",
							mins = excluded.mins, maxs = excluded.maxs, points = excluded.points,
							min = excluded.min, max = excluded.max, avg = excluded.avg, last = excluded.last`);
				}
				if (advanced.length > 0) {
					await tx
						.insert(metricSeries)
						.values(
							advanced.map(([s, summary]) => ({
								taskId: state.taskId,
								runId: state.runId,
								metric: s.name,
								labels: s.labels,
								points: summary.points,
								min: summary.min,
								max: summary.max,
								sum: summary.sum,
								last: summary.last,
								firstAt: new Date(summary.firstAt * 1000),
								lastAt: new Date(summary.lastAt * 1000),
								firstAgentAt: new Date(summary.firstAgentAt * 1000),
								lastAgentAt: new Date(summary.lastAgentAt * 1000),
							})),
						)
						.onConflictDoUpdate({
							target: [metricSeries.taskId, metricSeries.metric, metricSeries.labels],
							set: {
								points: sql`excluded.points`,
								min: sql`excluded.min`,
								max: sql`excluded.max`,
								sum: sql`excluded.sum`,
								last: sql`excluded.last`,
								firstAt: sql`excluded.first_at`,
								lastAt: sql`excluded.last_at`,
								firstAgentAt: sql`excluded.first_agent_at`,
								lastAgentAt: sql`excluded.last_agent_at`,
							},
						});
				}
				await tx
					.update(tasks)
					.set({
						metricPoints: [...state.series.values()].reduce(
							(n, s) => n + (next.get(s) ?? s.stored).points,
							0,
						),
						metricTruncated: state.truncated,
						metricSeriesCapped: state.seriesCapped,
						metricDropped: state.dropped,
						// 挡住重连之后的重复批次（#1166）：旧行是 null，greatest 忽略 null。只升不降。
						// 只在这次写把任务全部未写的点都写下去时推（`raiseTo` 有值），只写一部分时不推。
						...(raiseTo === undefined
							? {}
							: { metricAgentSeq: sql`greatest(${tasks.metricAgentSeq}, ${Number(raiseTo)})` }),
					})
					.where(eq(tasks.id, state.taskId));
			});
		};
		try {
			await attempt();
		} catch (error) {
			if (!isMissingPartition(error)) throw error;
			// 分区在别处被删除（内存里「分区已存在」的记录过期了）：忘掉它们再写一次——还在保留期内的重新创建，
			// 刚被保留期扫描删除的不再重建（同上）。
			this.deps.retention.forgetPartitions(starts);
			await attempt();
		}
		// 事务已经提交：内存里的水位跟上库里（过期丢弃的那批也推了水位）。
		if (raiseTo !== undefined && raiseTo > state.metricAgentSeq) state.metricAgentSeq = raiseTo;
		if (expired) return true;
		for (const [s, summary] of next) s.stored = summary;
		const committed = new Map<Series, number>();
		for (const { s, current } of segments) {
			if (!current) committed.set(s, (committed.get(s) ?? 0) + 1);
		}
		for (const [s, n] of committed) {
			s.closed = s.closed.slice(n);
			s.storedSeg = 0;
		}
		for (const s of finishing) {
			s.dirtySince = undefined;
			s.closed = [];
			s.storedSeg = s.segment.length;
		}
		return false;
	}

	#serial(taskId: string, work: () => Promise<void>): Promise<void> {
		const previous = this.#queues.get(taskId) ?? Promise.resolve();
		const next = previous.then(work, work);
		const settled = next.catch(() => {});
		this.#queues.set(taskId, settled);
		void settled.then(() => {
			if (this.#queues.get(taskId) === settled) this.#queues.delete(taskId);
		});
		return next;
	}

	#state(taskId: string): Promise<TaskState | undefined> {
		let state = this.#states.get(taskId);
		if (!state) {
			state = this.#load(taskId);
			this.#states.set(taskId, state);
			// 没找到的任务不缓存（可能稍后才创建）。
			void state.then(
				(s) => {
					if (!s) this.#states.delete(taskId);
				},
				() => this.#states.delete(taskId),
			);
		}
		return state;
	}

	async #load(taskId: string): Promise<TaskState | undefined> {
		const [row] = await this.deps.db
			.select({
				task: tasks,
				document: orchestrationVersions.document,
				purgedAt: runs.metricsPurgedAt,
				projectId: runs.projectId,
			})
			.from(tasks)
			.innerJoin(runs, eq(runs.id, tasks.runId))
			.innerJoin(orchestrationVersions, eq(orchestrationVersions.id, runs.orchestrationVersionId))
			.where(eq(tasks.id, taskId));
		if (!row) return undefined;
		const { task } = row;
		const metrics = await this.#declared(row.projectId, row.document, task.nodeId, task.agentName);
		const rows = await this.deps.db
			.select()
			.from(metricSeries)
			.where(eq(metricSeries.taskId, taskId));
		const series = new Map<string, Series>();
		for (const r of rows) {
			const labels = sortedLabels(r.labels);
			const summary: Summary = {
				points: r.points,
				min: r.min,
				max: r.max,
				sum: r.sum,
				last: r.last,
				firstAt: r.firstAt.getTime() / 1000,
				lastAt: r.lastAt.getTime() / 1000,
				// 升级之前写入的摘要没有 Agent 时间：它的首尾时间就是 Agent 时间。
				firstAgentAt: (r.firstAgentAt ?? r.firstAt).getTime() / 1000,
				lastAgentAt: (r.lastAgentAt ?? r.lastAt).getTime() / 1000,
			};
			series.set(seriesKey(r.metric, labels), {
				name: r.metric,
				labels,
				...summary,
				stored: { ...summary },
				storedSeg: 0,
				// 升级之前写入的摘要没有可以和新点比较的控制面时间。
				lastT: r.lastAgentAt === null ? Number.NEGATIVE_INFINITY : r.lastAt.getTime() / 1000,
				...(r.lastAgentAt === null && { legacyStarts: new Set<number>() }),
				lastMono: undefined,
				// 重启前没关闭的段不再续写：之后的点从新的一段开始。
				segment: [],
				closed: [],
				dirtySince: undefined,
			});
		}
		if ([...series.values()].some((s) => s.legacyStarts)) {
			// 只在跨升级仍在执行的任务第一次收到点时查一次。
			const starts = await this.deps.db.execute<{
				metric: string;
				labels: Labels;
				start_s: number;
			}>(
				sql`select metric, labels, extract(epoch from start_at)::float8 as start_s
					from metric_segments where task_id = ${taskId}`,
			);
			for (const row of starts.rows) {
				series.get(seriesKey(row.metric, sortedLabels(row.labels)))?.legacyStarts?.add(row.start_s);
			}
		}
		return {
			taskId,
			runId: task.runId,
			chainInstanceId: task.chainInstanceId,
			nodeId: task.nodeId,
			attempt: task.attempt,
			agent: taskAgent(task),
			declared: new Map(metrics.map((m) => [m.name, [...(m.labels ?? [])].sort()])),
			points: task.metricPoints,
			truncated: task.metricTruncated,
			seriesCapped: task.metricSeriesCapped,
			maxLabeledSeries: MAX_SERIES - metrics.filter((m) => !isLabeled(m)).length,
			labeledSeries: [...series.values()].filter((s) => Object.keys(s.labels).length > 0).length,
			dropped: task.metricDropped,
			countersDirty: false,
			series,
			lastSeen: this.deps.clock.now().getTime(),
			purged: row.purgedAt !== null,
			writeFailures: 0,
			metricAgentSeq: BigInt(task.metricAgentSeq ?? 0),
			receivedSeq: BigInt(task.metricAgentSeq ?? 0),
		};
	}

	/** 任务的节点类型声明的指标：锁定的节点包版本；开发版本取任务所在 Agent 上报的元信息。 */
	async #declared(
		project: ProjectId,
		document: StoredOrchestrationDocument,
		nodeId: string,
		agentName: string | null,
	): Promise<MetricDeclaration[]> {
		const ref = await nodeTypeOf(this.deps.db, project, document, nodeId, agentName);
		return ref?.type?.metrics ?? [];
	}
}

/** 任务行上记录的指标数据缺失：截断、序列超限与丢弃的点数。 */
export const dataLossOf = (
	task: Pick<typeof tasks.$inferSelect, "metricTruncated" | "metricSeriesCapped" | "metricDropped">,
): MetricDataLoss => ({
	truncated: task.metricTruncated,
	series_capped: task.metricSeriesCapped,
	dropped_points: task.metricDropped,
});

/** 写入的行没有对应的分区（PostgreSQL 23514 check_violation：no partition of relation … found for row）。 */
function isMissingPartition(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if ((e as { code?: unknown }).code === "23514") return true;
	}
	return false;
}

/** 运行的已写库的序列摘要：任务 ID → 摘要，按指标名、标签排序。 */
export async function seriesSummaries(
	db: Db,
	runId: string,
): Promise<Map<string, MetricSummary[]>> {
	const rows = await db.select().from(metricSeries).where(eq(metricSeries.runId, runId));
	const byTask = new Map<string, MetricSummary[]>();
	for (const row of rows) {
		const list = byTask.get(row.taskId) ?? [];
		list.push({
			name: row.metric,
			labels: sortedLabels(row.labels),
			points: row.points,
			min: row.min,
			max: row.max,
			avg: row.sum / row.points,
			last: row.last,
			...summaryTimes(row),
		});
		byTask.set(row.taskId, list);
	}
	for (const list of byTask.values()) list.sort(compareSeries);
	return byTask;
}

const DROPPED_COUNT_MAX = Number.MAX_SAFE_INTEGER;

function labelValuesWithin(labels: Labels): boolean {
	const max = quotaOf("MetricPoint.labels.value");
	for (const key in labels) {
		if (!withinBytes(labels[key] as string, max)) return false;
	}
	return true;
}

/** 标签的值打码之后；没有变化时是原来的对象。 */
function maskedLabels(labels: Labels, secrets: SecretSet): Labels {
	const entries = Object.entries(labels);
	if (entries.length === 0) return labels;
	const masked = entries.map(([key, value]) => [key, secrets.mask(value)] as const);
	return masked.every(([, value], i) => value === entries[i]?.[1])
		? labels
		: Object.fromEntries(masked);
}
