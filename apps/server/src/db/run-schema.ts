// 运行、链实例、任务、任务的动作、产物和指标序列（db/schema.ts 汇总所有表）。
import type { ErrorKind } from "@sfly/orchestration";
import {
	type ActionResult,
	type ActionSummaryView,
	type CurrentAction,
	ON_AGENT_STATUSES,
} from "@sfly/schema";
import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	boolean,
	doublePrecision,
	foreignKey,
	index,
	integer,
	json,
	jsonb,
	pgTable,
	primaryKey,
	text,
	unique,
	uuid,
} from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { timestamptz } from "./columns.js";
import { users } from "./identity-schema.js";
import { orchestrations, orchestrationVersions } from "./orchestration-schema.js";
import { sessions } from "./session-schema.js";

/** 存下的动作摘要：SDK 写的那一份；控制面有没有兜底丢弃过明细记在任务上（`tasks.action_capped`），读取时才合进去。 */
export type StoredActionSummary = Omit<
	ActionSummaryView,
	"control_plane_capped" | AddedSummaryField
> &
	Partial<Pick<ActionSummaryView, AddedSummaryField>>;

/** 后来才有的摘要字段（#726）：之前存下的摘要没有，读出来时补上（`summaryOfTask`）。 */
type AddedSummaryField = "failed_total" | "names_complete" | "unlisted" | "lists_trimmed";

export type RunStatus = "running" | "success" | "failed" | "cancelled";

export type ChainStatus = RunStatus;

/**
 * 任务状态（docs/SEMANTICS.md §3.1）。skipped（#11）：前面的节点失败、本节点不是 always，
 * 记一行 attempt 1 的占位（没有派发，不算一次尝试）。
 * cancelled（#12）：运行被取消；没有开始执行（started_at 为空）的行是占位，不算一次尝试。
 */
/** waiting：停止子流程节点在等被停止的子流程结束，不占用 Agent。 */
/** stopped：所在子流程被停止子流程节点停止（docs/SEMANTICS.md §4.1）；没有开始执行的行是占位，不算一次尝试。 */
/**
 * dispatched：已派发给 Agent，Agent 还在下载、安装节点包或启动执行器；Agent 上报 TaskStarted 后才是 running，
 * 超时和耗时都从 running 开始计算（docs/SEMANTICS.md §3.3）。
 */
export type TaskStatus =
	| "queued"
	| "dispatched"
	| "running"
	| "waiting"
	| "success"
	| "failed"
	| "skipped"
	| "cancelled"
	| "stopped";

/** 占用 Agent 槽位、由 Agent 负责的任务状态：派发阶段和执行阶段（有租约，心跳续约）。定义在 @sfly/schema。 */
export const ON_AGENT = ON_AGENT_STATUSES satisfies readonly TaskStatus[];

/** 任务的最新进度（ctx.progress）。 */
export interface TaskProgress {
	current: number;
	/** 总数；未知时为 null。 */
	total: number | null;
	message: string;
	/** 控制面时间（ISO）：这次进度发生时的控制面时间。升级之前保存的进度没有 agent_time，这一项是 Agent 时间。 */
	time: string | null;
	/** Agent 时间（ISO）：SDK 记录这次进度的时间；没有上报时为 null。升级之前保存的进度没有这个字段。 */
	agent_time?: string | null;
}

/**
 * 一次尝试写进日志的 WARN / ERROR（src/logs/task-logs.ts）：总条数和最近一条。写日志时更新，判断关注项来源节点的异常时读它，
 * 不扫日志文件。
 */
export interface TaskLogIssues {
	count: number;
	/** 最近一条的级别。 */
	level: "warn" | "error";
	/** 最近一条的控制面时间（ISO）。 */
	at: string;
	/** 最近一条的正文（secret 已打码），截到 500 个字符。 */
	text: string;
}

export type { ErrorKind };

/** 运行：绑定一个场景版本。params 是填充默认值并覆盖后的入口参数。 */
export const runs = pgTable(
	"runs",
	{
		id: uuid("id").primaryKey(),
		orchestrationId: uuid("orchestration_id").notNull(),
		orchestrationVersionId: uuid("orchestration_version_id")
			.notNull()
			.references(() => orchestrationVersions.id),
		/**
		 * 所属项目：冗余一列，和场景的项目一致（创建时从场景取）；按项目的运行列表、控制台统计和「经运行定位项目」都读它，
		 * 不用每次联表（ADR 0029）。「和场景一致」由库里的组合外键 `runs_orchestration_project_fk` 保证：
		 * `(orchestration_id, project_id)` 必须是 `orchestrations (id, project_id)` 里存在的一对。
		 */
		projectId: text("project_id").$type<ProjectId>().notNull(),
		triggeredBy: text("triggered_by").notNull(),
		/** 触发人的用户 ID（ADR 0029）；升级之前的运行为空，昵称列照旧保留。 */
		triggeredByUserId: uuid("triggered_by_user_id").references(() => users.id),
		/** 经哪个 AI 编程助手触发；只是标注，浏览器里触发的为空。 */
		triggeredVia: text("triggered_via"),
		/** 经哪个令牌触发（令牌的名称，ADR 0029「经 …」）；用登录 Cookie 触发的为空。 */
		triggeredToken: text("triggered_token"),
		/**
		 * 经哪个会话触发（ADR 0027、0029「经 …」）：依据是请求带的会话令牌，不是模型在对话里怎么说；
		 * 会话只能取消自己触发的运行，会话页的成果栏也只认它。不是会话触发的为空。会话删除时置空：运行不随会话删除。
		 */
		sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
		/** 会话令牌触发、会话没勾选「联调时可以使用项目密钥」：secret 参数不解析（#497），触发时定下。 */
		secretsWithheld: boolean("secrets_withheld").notNull().default(false),
		/**
		 * 会话触发的运行可以用的 Agent（#495）：触发时会话勾选的 Agent 的快照，之后改勾选不影响这次运行。派发前核对节点的 Agent
		 * 在不在里面（`engine.ts` 的 `#advance`），子流程和重试也按它。不是会话触发的为空，表示不限制。
		 */
		grantedAgents: text("granted_agents").array(),
		params: jsonb("params").$type<Record<string, unknown>>().notNull(),
		/**
		 * 触发请求里引用了项目密钥的入口参数（#503）：参数名 → 密钥名。`params` 里这些参数是打码后的值；派发时从项目密钥取当时的值
		 * （`engine/write-masking.ts` 的 `rawScope`），不存在运行的加密副本的参数原值里。
		 */
		secretRefs: jsonb("secret_refs").$type<Record<string, string>>().notNull().default({}),
		/**
		 * 触发时选用的运行预设：ID（不是外键，预设删除后仍保留）、触发时的名称、预设参数的名单。
		 * 不用预设时三列都为空。
		 */
		presetId: uuid("preset_id"),
		presetName: text("preset_name"),
		presetParams: jsonb("preset_params").$type<string[]>(),
		status: text("status").$type<RunStatus>().notNull(),
		startedAt: timestamptz("started_at").notNull(),
		endedAt: timestamptz("ended_at"),
		/** 第一次取消（#12）的时间和昵称；之后运行在所有链结束时标记为 cancelled。 */
		cancelRequestedAt: timestamptz("cancel_requested_at"),
		cancelRequestedBy: text("cancel_requested_by"),
		/** 第一次取消的人的用户 ID（ADR 0029）；升级之前的取消为空。 */
		cancelRequestedByUserId: uuid("cancel_requested_by_user_id").references(() => users.id),
		/** 第一次取消经哪个 AI 编程助手发起；浏览器里取消的为空。 */
		cancelRequestedVia: text("cancel_requested_via"),
		/** 第一次取消经哪个令牌发起（令牌的名称，ADR 0029「经 …」）；用登录 Cookie 取消的为空。 */
		cancelRequestedToken: text("cancel_requested_token"),
		/** 清理期间再次取消（强制取消）的时间：always 节点也立即终止。 */
		cancelForcedAt: timestamptz("cancel_forced_at"),
		/** 日志和产物超过保留期被清理的时间（#18，src/retention/retention.ts）；未清理时为空。 */
		purgedAt: timestamptz("purged_at"),
		/** 保留期清理开始处理这个运行的时间；从这一刻起，这个运行的日志和产物都显示已过期。 */
		purgeStartedAt: timestamptz("purge_started_at"),
		/** 指标超过保留期被判定过期的时间（#32，src/metrics/metric-retention.ts）；之后摘要等接口返回「已过保留期」。 */
		metricsPurgedAt: timestamptz("metrics_purged_at"),
		/**
		 * 运行通知（#232）：运行结束时场景设置选了机器人、而且满足触发条件，这里记下发给哪个机器人；
		 * 消息本身在发送队列里（source run_notification，run_id 是这个运行），投递结果以队列为准。
		 * 没有发运行通知时为空。
		 */
		notificationBot: text("notification_bot"),
		/** 运行结束时没有把消息写进队列的原因（机器人已不存在，或卡片超过 20 KB）；写进队列了为空。 */
		notificationNotSent: text("notification_not_sent"),
		/** 写进库的值在写入时就打了码（#505）：有加密副本，读取时不再打码；之前的运行照旧在读取时打码。 */
		maskedOnWrite: boolean("masked_on_write").notNull().default(false),
		/** 写入时打码的运行，secret 值合计太长、写进库的文字整段盖住了（`SecretSet.oversize`）：读取时不再有值集合，记在这里。 */
		secretsOversize: boolean("secrets_oversize").notNull().default(false),
		/** 加密副本删除的时刻（#505）：之后到达的上报一律丢弃，计在 `late_reports_dropped`。 */
		vaultDeletedAt: timestamptz("vault_deleted_at"),
		/** 加密副本删除之后到达、被丢弃的上报条数（日志、进度、动作、通知、指标、结果，每条消息算一条）。 */
		lateReportsDropped: integer("late_reports_dropped").notNull().default(0),
	},
	(t) => [
		// 运行的项目恒等于它的场景的项目，由这条组合外键保证；更新和删除都不级联（NO ACTION）：有运行的场景改项目
		// 被拒绝（不让一条 update 悄悄把运行搬到别的项目），场景不物理删除。同时代替了原来 `project_id` 上单独的
		// 外键（项目存在由 `orchestrations.project_id` 的外键间接保证）。以后要做「搬场景」时，把这条约束改成
		// DEFERRABLE（改属性不用重扫 `runs`），在同一个事务里显式地改场景和运行。
		foreignKey({
			name: "runs_orchestration_project_fk",
			columns: [t.orchestrationId, t.projectId],
			foreignColumns: [orchestrations.id, orchestrations.projectId],
		}),
		// 一个场景的运行：按场景取，又按开始时间倒序（场景的运行列表、运行记录按场景筛选、每个场景最近一次运行）。
		// 带 started_at 和 id：运行记录总带着项目条件（`runs_project_started`），规划器否则会倒着扫项目的索引、
		// 一行行过滤场景，场景的运行少又都是最早的时候要扫过整个项目的运行（test/run-list-plan.test.ts）。
		index("runs_orchestration").on(t.orchestrationId, t.startedAt, t.id),
		index("runs_ended_at").on(t.endedAt),
		// 按项目的运行列表：项目内按开始时间从新到旧（倒序扫描这条索引）。
		index("runs_project_started").on(t.projectId, t.startedAt, t.id),
		// 删会话时数据库按它找引用它的运行（置空）：没有索引就要顺序扫整张表。
		index("runs_session").on(t.sessionId).where(sql`${t.sessionId} is not null`),
		// 给任务的组合外键当目标（`tasks_run_project_fk`）：任务记的项目恒等于它的运行的项目（#502）。
		unique("runs_id_project").on(t.id, t.projectId),
	],
);

/** 链实例：主链（depth 0）或子流程实例；ID 由运行、父链实例、异步任务节点确定性生成。 */
export const chainInstances = pgTable(
	"chain_instances",
	{
		id: uuid("id").primaryKey(),
		runId: uuid("run_id")
			.notNull()
			.references(() => runs.id),
		/** 链起点（入口节点 / 子流程入口节点）的节点 ID。 */
		chainId: text("chain_id").notNull(),
		parentChainInstanceId: uuid("parent_chain_instance_id"),
		asyncNodeId: text("async_node_id"),
		depth: integer("depth").notNull(),
		params: jsonb("params").$type<Record<string, unknown>>().notNull(),
		status: text("status").$type<ChainStatus>().notNull(),
		startedAt: timestamptz("started_at").notNull(),
		endedAt: timestamptz("ended_at"),
		/**
		 * 停止（docs/SEMANTICS.md §4.1）：停止这个子流程实例的停止子流程节点任务（tasks.id）和停止的时间；没有被停止时为空。
		 * 停止的全部状态都在这里：之后未开始的普通节点记为 stopped、Agent 上报的取消结果记为 stopped，
		 * 停止子流程节点（waiting）在目标子流程实例和它的各级下级实例都结束后成功。控制面重启后照常推进。
		 */
		stopTaskId: uuid("stop_task_id"),
		stopRequestedAt: timestamptz("stop_requested_at"),
	},
	(t) => [index("chain_instances_run").on(t.runId)],
);

/** 运行的节点输入、结果记账：没有指向运行的外键，只有 `engine/run-input-quota.ts` 读写。 */
export const runQuotas = pgTable("run_quotas", {
	runId: uuid("run_id").primaryKey(),
	inputsBytes: bigint("inputs_bytes", { mode: "number" }).notNull().default(0),
	outputsBytes: bigint("outputs_bytes", { mode: "number" }).notNull().default(0),
});

/** 任务：节点在运行中的一次尝试（内置节点也记一条，agent_name 为空）。ID 由链实例、节点、attempt 确定性生成。 */
export const tasks = pgTable(
	"tasks",
	{
		id: uuid("id").primaryKey(),
		runId: uuid("run_id")
			.notNull()
			.references(() => runs.id),
		chainInstanceId: uuid("chain_instance_id")
			.notNull()
			.references(() => chainInstances.id),
		nodeId: text("node_id").notNull(),
		attempt: integer("attempt").notNull(),
		/**
		 * 运行所在的项目（#502）：和 `agent_name` 一起是任务派给的那台 Agent（项目 + 名字），派发、租约、心跳、结果和上报的归属
		 * 都按它们找任务。写任务行时（引擎的 `firstAttempt` 和重试）取运行的项目；组合外键 `tasks_run_project_fk` 保证它恒等于
		 * 运行的项目。升级前的任务按运行回填。
		 */
		projectId: text("project_id").$type<ProjectId>().notNull(),
		agentName: text("agent_name"),
		status: text("status").$type<TaskStatus>().notNull(),
		/** 派发时解析过引用的输入；排队时为空。 */
		inputs: jsonb("inputs").$type<Record<string, unknown>>(),
		/**
		 * 派发时随任务下发的、「飞书机器人」类型的输入引用的机器人（AssignTask.referenced_feishu_bots，ADR 0020）：
		 * 节点用 ctx.notify 只能发给其中的机器人。之前派发的任务为空。
		 */
		referencedFeishuBots: text("referenced_feishu_bots").array().notNull().default([]),
		outputs: jsonb("outputs").$type<Record<string, unknown>>(),
		errorKind: text("error_kind").$type<ErrorKind>(),
		errorMessage: text("error_message"),
		/**
		 * 节点失败时出错的位置（TaskError.location）：节点代码里的那一行，「模块.函数 第 N 行」。
		 * 不是节点出错、取不到位置、旧版本 Agent 或 SDK 上报的、升级之前的任务为空。
		 */
		errorLocation: text("error_location"),
		/** 进入 queued 的时间，派发按它排序。 */
		queuedAt: timestamptz("queued_at").notNull(),
		/** 用于同一时刻排队的任务保持创建顺序。 */
		seq: bigserial("seq", { mode: "number" }).notNull(),
		startedAt: timestamptz("started_at"),
		endedAt: timestamptz("ended_at"),
		/**
		 * 任务开始时的时钟偏差（Agent 时间 − 控制面时间，毫秒，#175）和它对应的控制面时间：TaskStarted 里的
		 * 时钟读数折算出来的，不是收到消息的时刻（started_at 才是）。旧版本 Agent 或没有上报时为空。
		 */
		startClockOffsetMs: bigint("start_clock_offset_ms", { mode: "number" }),
		startClockOffsetMeasuredAt: timestamptz("start_clock_offset_measured_at"),
		/** 任务结束时的时钟偏差和它对应的控制面时间，来自 TaskResult，含义同上。 */
		endClockOffsetMs: bigint("end_clock_offset_ms", { mode: "number" }),
		endClockOffsetMeasuredAt: timestamptz("end_clock_offset_measured_at"),
		/** 最新进度（#10），只保留最后一次上报的值。 */
		progress: jsonb("progress").$type<TaskProgress>(),
		/** 日志文件（#10）：相对数据目录的路径，第一次收到日志时设置；格式见 src/logs/task-logs.ts。 */
		logPath: text("log_path"),
		/** 日志文件已写入的字节数。 */
		logBytes: bigint("log_bytes", { mode: "number" }).notNull().default(0),
		/** 日志文件里最后一行的序号（src/logs/task-logs.ts）。 */
		logSeq: bigint("log_seq", { mode: "number" }).notNull().default(0),
		/** 已写入的 Agent 日志行里最大的 Agent 序号（Agent 序号不大于它的行视为重复）。 */
		logAgentSeq: bigint("log_agent_seq", { mode: "number" }).notNull().default(0),
		/** 日志超过上限已被截断（#18）：写入了截断标记，之后的行都被丢弃。 */
		logTruncated: boolean("log_truncated").notNull().default(false),
		/** 日志里的 WARN / ERROR（{@link TaskLogIssues}）；还没有写过时为空。 */
		logIssues: jsonb("log_issues").$type<TaskLogIssues>(),
		/**
		 * 运行中任务的租约到期时间（#15）：派发时设置，Agent 心跳续约；过期后任务以 agent_lost 失败。
		 */
		leaseExpiresAt: timestamptz("lease_expires_at"),
		/** 排队中任务的排队超时时间（#15）：进入 queued 时按节点的 queue_timeout 设置；过期后以 env_error 失败。 */
		queueExpiresAt: timestamptz("queue_expires_at"),
		/** 已写入的指标点数（#29，所有指标合计）；达到上限后不再写入。 */
		metricPoints: bigint("metric_points", { mode: "number" }).notNull().default(0),
		/** 指标超过单任务上限已被截断（#29）：之后上报的点都被丢弃。 */
		metricTruncated: boolean("metric_truncated").notNull().default(false),
		/**
		 * 任务的序列数超过上限（#78，每个任务 1000 个）：之后新出现的序列的点都被丢弃（计入 metric_dropped），
		 * 已有序列照常写入。
		 */
		metricSeriesCapped: boolean("metric_series_capped").notNull().default(false),
		/** Agent 断线排队超过上限而丢弃的指标点数（#29，Agent 在 MetricBatch 中上报）。 */
		metricDropped: bigint("metric_dropped", { mode: "number" }).notNull().default(0),
		/** 已存下的动作和标记的明细条数（规格 #345，`task_actions`）；控制面兜底的合计上限按它判断。 */
		actionDetails: integer("action_details").notNull().default(0),
		/** 明细的修订号：每写入一批加一，写入或结束的明细记下这个值（`task_actions.rev`），实时推送按它接续。 */
		actionRev: bigint("action_rev", { mode: "number" }).notNull().default(0),
		/** 控制面兜底丢弃过明细：任务日志里的警告已经写过（每个任务只写一次）。 */
		actionCapped: boolean("action_capped").notNull().default(false),
		/** 控制面在 Welcome 里告诉这台 Agent 放弃这次尝试的时刻（#505，`engine/released.ts`）。 */
		abandonedAt: timestamptz("abandoned_at"),
		/** 这次尝试离开 Agent 之手的时刻（#505，`engine/released.ts`）；从没派发出去的（`lease_expires_at` 为空）不用记。 */
		releasedAt: timestamptz("released_at"),
	},
	(t) => [
		foreignKey({
			name: "tasks_run_project_fk",
			columns: [t.runId, t.projectId],
			foreignColumns: [runs.id, runs.projectId],
		}),
		// 还在（或可能还在）Agent 手上的尝试：重连、心跳时按 Agent（项目 + 名字）找它们。
		index("tasks_unreleased")
			.on(t.projectId, t.agentName)
			.where(sql`${t.leaseExpiresAt} is not null and ${t.releasedAt} is null`),
		index("tasks_lease").on(t.leaseExpiresAt).where(sql`${t.status} = 'running'`),
		index("tasks_queue_timeout").on(t.queueExpiresAt).where(sql`${t.status} = 'queued'`),
		unique("tasks_attempt").on(t.chainInstanceId, t.nodeId, t.attempt),
		index("tasks_agent_status").on(t.projectId, t.agentName, t.status),
		index("tasks_chain_instance").on(t.chainInstanceId),
		index("tasks_run_inputs")
			.on(t.runId, sql`(${t.inputs} ->> 'subflow')`)
			.where(sql`${t.status} = 'waiting'`),
		index("tasks_run").on(t.runId),
	],
);

/**
 * 任务最新的一份动作摘要（规格 #345，src/actions/task-actions.ts）：每一份都是完整的，新的整个替换旧的。
 * 和任务行分开存：一份可以有几百 KB，引擎和运行视图读任务行时不用把它读出来。保留期和日志相同（src/retention/retention.ts）。
 */
export const taskActionSummaries = pgTable("task_action_summaries", {
	taskId: uuid("task_id")
		.primaryKey()
		.references(() => tasks.id),
	/** 时间已经折算好、secret 值已经打码的摘要；正在做的动作在任务结束后由读取的一方当作空的。用 json 而不是 jsonb：保留字段的先后。 */
	summary: json("summary").$type<StoredActionSummary>().notNull(),
	/** 从摘要里选出的此刻在做的动作：运行视图、Agent 列表只读这一列。 */
	currentAction: jsonb("current_action").$type<CurrentAction>(),
});

/**
 * 动作和标记的明细（规格 #345，src/actions/task-actions.ts）：每个动作、标记一行，ID 是 SDK 分配的任务内 ID。
 * 时间已经折算好、secret 值已经打码；还在做的动作结果为空，任务结束以后由读取的一方记为未结束。
 * 没有指向任务的外键：一批最多 1000 行，外键检查在写入路径上逐行执行（与 `metric_segments` 一样）；
 * 写入前已经确认任务存在。
 */
export const taskActions = pgTable(
	"task_actions",
	{
		taskId: uuid("task_id").notNull(),
		id: bigint("id", { mode: "number" }).notNull(),
		kind: text("kind").$type<"action" | "mark">().notNull(),
		parent: bigint("parent", { mode: "number" }),
		depth: integer("depth").notNull(),
		name: text("name").notNull(),
		/** 开始时给的字段：`json` 而不是 `jsonb`，保留写入的先后。 */
		fields: json("fields").$type<Record<string, string>>().notNull(),
		/** 结束时补充的字段（note()），读取时覆盖到 `fields` 上；开始和结束在同一批时直接写进 `fields`。 */
		noted: json("noted").$type<Record<string, string>>(),
		startedAt: timestamptz("started_at").notNull(),
		agentStartedAt: timestamptz("agent_started_at").notNull(),
		/** 开始的单调时钟读数（毫秒）：耗时是结束与它的差，Agent 的系统时间被改动不影响。 */
		startMono: bigint("start_mono", { mode: "number" }).notNull(),
		endedAt: timestamptz("ended_at"),
		agentEndedAt: timestamptz("agent_ended_at"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		result: text("result").$type<ActionResult>(),
		reason: text("reason"),
		/** 最后写入这一行（开始或结束）的那一批的修订号（`tasks.action_rev`）。 */
		rev: bigint("rev", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.taskId, t.id] }),
		index("task_actions_started").on(t.taskId, t.startedAt, t.id),
		index("task_actions_name").on(t.taskId, t.name, t.startedAt, t.id),
		index("task_actions_failed").on(t.taskId, t.startedAt, t.id).where(sql`${t.result} = 'failed'`),
		index("task_actions_rev").on(t.taskId, t.rev, t.id),
	],
);

/**
 * 每个任务每种名称的明细计数（规格 #345）：控制面兜底的每种名称上限按 `stored` 判断，被丢弃的个数和其中最早的
 * 开始时间是「只计数的段」里 `control_plane` 那一段。
 */
export const taskActionNames = pgTable(
	"task_action_names",
	{
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id),
		name: text("name").notNull(),
		/** 存下的明细个数，不含补发的失败动作（它们只受合计上限的限制）。 */
		stored: integer("stored").notNull().default(0),
		/** 控制面兜底丢弃的个数。 */
		dropped: integer("dropped").notNull().default(0),
		/** 被丢弃的明细里最早的开始时间（控制面时间、Agent 时间）；没有丢弃过时为空。 */
		droppedFrom: timestamptz("dropped_from"),
		agentDroppedFrom: timestamptz("agent_dropped_from"),
	},
	(t) => [primaryKey({ columns: [t.taskId, t.name] })],
);

/**
 * 产物（#18）：任务结束后 Agent 通过 HTTP 上传的文件。同一任务内按名称（产物目录内的相对路径）唯一，
 * 重复上传覆盖。文件在 `<数据目录>/artifacts/<run_id>/<task_id>/<name>`（path 相对数据目录）。
 */
export const artifacts = pgTable(
	"artifacts",
	{
		id: uuid("id").primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id),
		runId: uuid("run_id")
			.notNull()
			.references(() => runs.id),
		name: text("name").notNull(),
		path: text("path").notNull(),
		size: bigint("size", { mode: "number" }).notNull(),
		sha256: text("sha256").notNull(),
		/** 上传时间（控制面时间）。 */
		createdAt: timestamptz("created_at").notNull(),
		/** 文件在 Agent 上的修改时间（Agent 时间，#171）；旧版本 Agent 不上报时为空。 */
		agentModifiedAt: timestamptz("agent_modified_at"),
	},
	(t) => [unique("artifacts_task_name").on(t.taskId, t.name), index("artifacts_run").on(t.runId)],
);

/**
 * 指标摘要（#29）：每个任务（一次尝试）每个序列（指标名 + 标签，#78）一行，写段时一起更新；主指标和列表页直接读它，不扫描原始段。
 * 原始数据在按天分区的分段表 `metric_segments`（drizzle 不支持声明式分区，迁移里手写，见 src/metrics/task-metrics.ts）。
 */
export const metricSeries = pgTable(
	"metric_series",
	{
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id),
		runId: uuid("run_id")
			.notNull()
			.references(() => runs.id),
		metric: text("metric").notNull(),
		/** 序列的标签（#78）：与指标名一起区分序列；不带标签的序列为 `{}`。jsonb 的规范形式保证内容相同的标签相等。 */
		labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
		points: integer("points").notNull(),
		min: doublePrecision("min").notNull(),
		max: doublePrecision("max").notNull(),
		/** 值的总和（平均值 = sum / points）。 */
		sum: doublePrecision("sum").notNull(),
		last: doublePrecision("last").notNull(),
		/** 首尾两个点的控制面时间（ADR 0018）。升级之前写入的行（Agent 时间两列为空）这两列是 Agent 时间。 */
		firstAt: timestamptz("first_at").notNull(),
		lastAt: timestamptz("last_at").notNull(),
		/** 首尾两个点的 Agent 时间（#174）；升级之前写入的行为空。 */
		firstAgentAt: timestamptz("first_agent_at"),
		lastAgentAt: timestamptz("last_agent_at"),
	},
	(t) => [
		primaryKey({ columns: [t.taskId, t.metric, t.labels] }),
		index("metric_series_run").on(t.runId),
	],
);

// ---------------------------------------------------------------------------------------------------------------
// 用户与项目（ADR 0029）。第一次迁移只建表和回填，不改变任何接口的行为：登录、令牌、鉴权在后面的任务里加上
// （#489–#492），这里的列按各任务要用的形状一次留够，后面的任务只往里加数据。
// ---------------------------------------------------------------------------------------------------------------
