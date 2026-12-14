import { z } from "zod";
import { endpoint, stream, Timestamp } from "./contract.js";

/**
 * 动作与标记的接口（GLOSSARY「动作」「标记」，规格 #345）。节点用 `ctx.action`、`ctx.mark` 记录，SDK 每秒最多发一份
 * 摘要、并逐个写出明细（格式见 sdk/python/src/sfly/context.py），Agent 转发，控制面在任务上只存最新的一份摘要、
 * 按任务存明细（apps/server/src/actions/，docs/ARCHITECTURE.md §6.3）。时间都带两种（ADR 0018）：控制面时间由
 * SDK 写的单调时钟读数折算，Agent 时间原样保存。
 */

/**
 * 动作的上限（规格 #345）：名称、字段值、失败原因（和进度的说明文字）的长度由控制面执行：先把 secret 值打码、再截到上限（SDK 不知道哪些值是 secret，
 * 在源头截断会把一个跨在截断处的 secret 值切成两半，#583），个数的上限 SDK 和控制面各执行一遍。
 * sdk/python/src/sfly/actions.py 里有同名的常量，界面上的说明和接口的注释写的也是这几个数。
 * 和 SDK 一致由 packages/schema/test/action-limits.test.ts 检查。
 */
export const ACTION_LIMITS = {
	/** 名称最长的字符数（控制面兜底时字段的键也按它截断）。 */
	nameChars: 64,
	/** 字段值（转成字符串后）最长的字符数。 */
	valueChars: 256,
	/** 失败原因最长的字符数。 */
	reasonChars: 4096,
	/**
	 * 进度的说明文字（`ctx.progress` 的 `message`）最长的字符数（#744）：控制台和运行视图显示的是一行说明；和失败原因一样由控制面先打码再截，
	 * 超过时留前 `progressMessageChars - 1` 个字符、末尾加「…」。SDK 只在比它多 `transportMargin` 个字符处截断。
	 */
	progressMessageChars: 512,
	/**
	 * SDK 发出的名称、字段值、失败原因最多比各自的上限多这么多个字符（更长的才由 SDK 截断，是传输的保护）：
	 * 控制面按原文的位置截到上限（先打码），所以每种写法（原文、JSON 转义等，转义的写法可以比值本身长）的长度不超过它的 secret 值，
	 * 不论落在名称、字段的键和值、失败原因的哪里都能整个认出来；某种写法比它还长的值，跨在传输上限处时可能留下一段开头。
	 */
	transportMargin: 4096,
	/** 一个动作或标记最多的字段数（开始时给的和 `note()` 补充的合计）。 */
	fields: 8,
	/** 每种名称最多记录的明细个数。 */
	perName: 50_000,
	/** 全部名称合计最多记录的明细个数。 */
	total: 100_000,
	/**
	 * 摘要里最多列出的名称种类，按第一次出现的先后：SDK 只列这么多种（之后新的名称并进共用的一份、不单独计数，
	 * SDK 里记名称的表也不再增长），控制面也只存这么多种。名称很长时更少（`summaryNamesBytes`）。
	 */
	summaryNames: 1000,
	/**
	 * SDK 写进事件管道的一份摘要（一行，含换行）最多多少字节，按写出去的字节算（转义也算），不论名称、字段、失败原因
	 * 写成什么样：名称、字段、失败原因在传输时各自可以比显示的上限多 `transportMargin` 个字符，列满 1000 种名称和三个列表
	 * 乘起来是几十 MiB，所以摘要自己要有字节上的上界。控制面不按它拒收（旧的 SDK 没有这个上界）。
	 */
	summaryBytes: 1_048_576,
	/**
	 * 名称表（摘要里的 `names`）最多占多少字节，每一项按名称写出去的字节数加上计数的字段算：按第一次出现的先后进表，
	 * 进了就不出；剩下的字节给三个列表（装不下时按最近失败的、正在做的、最近结束的先后留）。名称几十个字符时
	 * 1000 种名称约 0.15 MiB，不受它限制。
	 */
	summaryNamesBytes: 524_288,
	/** 摘要里「正在做」「最近结束」「最近失败」最多列出的个数。 */
	running: 50,
	recent: 20,
	recentFailed: 5,
} as const;

/** 路径里的任务 ID：不是 UUID 时控制面返回 404（与找不到相同），所以这里只要求是字符串。 */
/** 任务 id。 */
const IdParams = z.object({ id: z.string() });

/** 动作的结果：成功、失败、未结束（任务结束时还没结束，或因为取消离开 `with`）。 */
export const ActionResult = z.enum(["success", "failed", "unfinished"]);

/** 一个正在做的动作。 */
export const RunningActionView = z.object({
	/** 任务内的动作 ID（动作和标记共用一个序列），先后不一定是开始的先后。 */
	id: z.number().int(),
	/** 父动作的 ID；最外层为 null。父动作不一定还在摘要里。 */
	parent: z.number().int().nullable(),
	/** 层级：最外层是 0。 */
	depth: z.number().int(),
	name: z.string(),
	/** 说明字段（值都是文字），开始时给的加上之后补充的。 */
	fields: z.record(z.string(), z.string()),
	/** 开始的控制面时间。 */
	started_at: Timestamp,
	/** 开始的 Agent 时间。 */
	agent_started_at: Timestamp,
});

/** 一个已经结束的动作。 */
export const EndedActionView = RunningActionView.extend({
	ended_at: Timestamp,
	agent_ended_at: Timestamp,
	/** 耗时（毫秒），按单调时钟算，不受 Agent 系统时间改动的影响。 */
	duration_ms: z.number().int(),
	result: ActionResult,
	/** 失败的原因（最多 `ACTION_LIMITS.reasonChars` 个字符）；其他结果为 null。 */
	reason: z.string().nullable(),
});

/** 一种名称（动作和标记的名称在一起）的计数。 */
export const ActionNameCount = z.object({
	name: z.string(),
	/** 动作和标记的个数，不论有没有明细。 */
	total: z.number().int(),
	/** 失败的动作的个数。 */
	failed: z.number().int(),
	/** 有明细的个数；total 减去它是只计数、没有明细的个数。 */
	reported: z.number().int(),
	/** 从什么时候起只计数（控制面时间、Agent 时间）；没有超出上限时为 null。失败的动作超出后仍有明细。 */
	capped_at: Timestamp.nullable(),
	/** 同 `capped_at`，用 Agent 时间表示。 */
	agent_capped_at: Timestamp.nullable(),
});

/**
 * 一个任务的动作摘要：任务结束（成功、失败、取消、`agent_lost`）以后 `running` 为空。
 * 正在做的、最近结束的、计数都只取这一份，超出上限前后都准确。
 */
export const ActionSummaryView = z.object({
	/** 动作和标记合计的个数。 */
	total: z.number().int(),
	/** 其中标记的个数：动作的个数是 total 减去它。 */
	marks: z.number().int(),
	/** 有明细的个数（最多 100000）。 */
	reported: z.number().int(),
	/** 有没有超出 SDK 的上限：有动作或标记只计数、没有明细。 */
	capped: z.boolean(),
	/**
	 * 控制面兜底丢弃过这个任务的明细（被改过的 SDK 写出超过上限的明细时，规格 #345 故事 49）。SDK 的上限没超时 `capped`
	 * 也可能是 false；哪些名称从几点起只计数在明细分页的 `count_only` 里（`reason` 为 `control_plane`）。
	 */
	control_plane_capped: z.boolean(),
	/** 合计已满、开始丢弃明细的时刻；没有丢弃过时为 null。不是明细的终点：之后仍可能有补上的失败的动作。 */
	capped_at: Timestamp.nullable(),
	/** 同 `capped_at`，用 Agent 时间表示。 */
	agent_capped_at: Timestamp.nullable(),
	/**
	 * 全部名称合计失败的动作数：包括没进 `names` 的名称的失败（`names` 里各项的 `failed` 加起来会少算它们）。
	 * 控制台的失败数用它。
	 */
	failed_total: z.number().int(),
	/**
	 * 每种名称一项，按第一次出现的先后，最多 `ACTION_LIMITS.summaryNames` 种，名称很长时更少（名称表的字节预算
	 * `ACTION_LIMITS.summaryNamesBytes`）。没进表的名称合在一起写在 `unlisted`；`names_complete` 为 false。
	 */
	names: z.array(ActionNameCount),
	/** `names` 是不是全部的名称。 */
	names_complete: z.boolean(),
	/**
	 * 没进 `names` 的名称合在一起的计数（动作和标记的个数、其中失败的动作数、有明细的个数）：`names_complete` 为
	 * false 时有，否则为 null。不写名称，也没有它们有几种名称的数（SDK 不记）。
	 */
	unlisted: z
		.object({ total: z.number().int(), failed: z.number().int(), reported: z.number().int() })
		.nullable(),
	/**
	 * 正在做的动作，最多 `ACTION_LIMITS.running` 个（层级浅的优先），按 ID 排列；摘要装不下
	 * （`ACTION_LIMITS.summaryBytes`）时更少，优先级低的先省。
	 */
	running: z.array(RunningActionView),
	/** `running` 是不是全部正在做的动作：没列全（超过 `ACTION_LIMITS.running` 个，或因为摘要的大小被省去了）时为 false。 */
	running_complete: z.boolean(),
	/** `running`、`recent`、`recent_failed` 里有没有因为摘要的大小（`ACTION_LIMITS.summaryBytes`）被省去的项。 */
	lists_trimmed: z.boolean(),
	/** 最近结束的 `ACTION_LIMITS.recent` 个动作，最近结束的在前。 */
	recent: z.array(EndedActionView),
	/** 最近失败的 `ACTION_LIMITS.recentFailed` 个动作，最近失败的在前。 */
	recent_failed: z.array(EndedActionView),
});

/**
 * 执行中的任务此刻在做的事：最外层（第 0 层）、开始得最早的那个正在做的动作（运行视图的尝试、
 * Agent 列表里正在执行的任务都带它）。没有正在做的最外层动作、或者任务不在执行中时为 null。
 */
export const CurrentAction = z.object({
	name: z.string(),
	/** 开始的控制面时间。 */
	started_at: Timestamp,
});

/** 明细的公共部分：动作和标记都有。 */
const DetailBase = z.object({
	/** 任务内的 ID（动作和标记共用一个序列）。 */
	id: z.number().int(),
	/** 父动作的 ID；最外层为 null。父动作不一定有明细。 */
	parent: z.number().int().nullable(),
	/** 层级：最外层是 0。 */
	depth: z.number().int(),
	name: z.string(),
	/** 说明字段（值都是文字），按写入的先后；动作的是开始时给的加上之后补充的。 */
	fields: z.record(z.string(), z.string()),
	/** 动作开始、标记发生的控制面时间。 */
	started_at: Timestamp,
	agent_started_at: Timestamp,
});

/** 一个标记的明细：只有一个时刻。 */
export const ActionMarkDetail = DetailBase.extend({ kind: z.literal("mark") });

/**
 * 一个动作的明细。还在做时结果和结束都为 null；任务结束（成功、失败、取消、`agent_lost`）时还没结束的记为
 * `unfinished`，结束时间取任务的结束时间。
 */
export const ActionRecordDetail = DetailBase.extend({
	kind: z.literal("action"),
	/** 结果；还在做时为 null。 */
	result: ActionResult.nullable(),
	/** 结束的控制面时间；还在做时为 null。 */
	ended_at: Timestamp.nullable(),
	/** 结束的 Agent 时间；还在做时，以及任务结束时还没结束、取不到 Agent 时间时为 null。 */
	agent_ended_at: Timestamp.nullable(),
	/** 耗时（毫秒）：按单调时钟算，不受 Agent 系统时间改动的影响；记为未结束的按控制面时间算；还在做时为 null。 */
	duration_ms: z.number().int().nullable(),
	/** 失败的原因（最多 `ACTION_LIMITS.reasonChars` 个字符）；其他结果为 null。 */
	reason: z.string().nullable(),
});

/** 一条明细：一个动作或一个标记。 */
export const ActionDetailView = z.discriminatedUnion("kind", [
	ActionMarkDetail,
	ActionRecordDetail,
]);

/**
 * 只计数的一段：这段时间里有动作或标记只计数、没有明细。
 *
 * - `name_limit`：这个名称超过了每种名称的上限（`ACTION_LIMITS.perName`），失败的动作仍有明细，不在 `count` 里；
 * - `total_limit`：合计超过了上限（`ACTION_LIMITS.total`），之后所有名称都只计数，失败的也是；
 * - `control_plane`：控制面兜底丢弃（被改过的 SDK 写出了超过上限的明细）。
 *
 * 每种名称、每种原因至多一段；算法见 docs/ARCHITECTURE.md §6.3。
 */
export const CountOnlyPeriod = z.object({
	name: z.string(),
	reason: z.enum(["name_limit", "total_limit", "control_plane"]),
	/** 从什么时候起（控制面时间、Agent 时间）：第一个没有明细的动作或标记的时刻。 */
	from: Timestamp,
	agent_from: Timestamp,
	/** 到什么时候：任务已结束时是任务的结束时间；还在执行时为 null（至今）。 */
	to: Timestamp.nullable(),
	/** 这一段里没有明细的个数。 */
	count: z.number().int(),
});

/** 明细的分页游标：不透明字符串，由上一页的 `before` 原样传回。 */
const ActionCursor = z.string();

/** 查询参数：空字符串等于没给。 */
const blankAsMissing = <S extends z.ZodType>(schema: S) =>
	z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/** 一页最多的明细数。 */
export const MAX_ACTION_PAGE = 500;

export const ActionPageQuery = z
	.object({
		/** 读这个游标之前（更早开始）的明细；不给时读最新的一页。 */
		before: blankAsMissing(ActionCursor),
		/** 一页最多多少条明细（默认 100）。 */
		limit: z.coerce.number().int().min(1).max(MAX_ACTION_PAGE).default(100),
		/** 只要这个名称的。 */
		name: blankAsMissing(z.string()),
		/** true：只要失败的动作（没有标记）。 */
		failed: blankAsMissing(z.stringbool()),
		/**
		 * 只看与 [from, until) 这段时间有交集的明细：起点早于 until，并且结束不早于 from（还没结束的动作按任务的
		 * 结束时间算，任务还在执行时一直算作进行中）。时间线放大到一段时间时按窗口读，画出来的是动作的真实位置。
		 * 不给时读全部，和以前一样。
		 */
		from: blankAsMissing(Timestamp),
		until: blankAsMissing(Timestamp),
	})
	.refine(
		(q) =>
			q.from === undefined || q.until === undefined || Date.parse(q.from) <= Date.parse(q.until),
		{ message: "from 不能晚于 until", path: ["from"] },
	);

/**
 * 一个任务（一次尝试）的一页明细，按开始时间从新到旧（开始时间相同时 ID 大的在前）。
 *
 * 一页的范围：从这一页最早的那条明细（读到最早一页时是任务的开头）到游标（最新一页时是现在）。`count_only` 的取舍：
 * 没给 `from` / `until` 时是起点（`from`）落在这个范围里的段，所以一直往前翻，每一段正好出现一次；给了窗口时是与这个
 * 范围相交的段（段的终点是任务的结束时间，还在执行时算无穷远），从窗口之前开始的段在每一页都会返回一次，合并时按
 * (name, from) 去重。窗口时这个范围是窗口里还没翻到的部分：从这一页最早的明细（最后一页是窗口的起点 `from`）到游标
 * （第一页是窗口的终点 `until`）。
 */
export const ActionPage = z.object({
	task_id: z.string(),
	actions: z.array(ActionDetailView),
	/** 读更早的一页：下一次请求的 before；没有更早的明细时为 null。 */
	before: ActionCursor.nullable(),
	/**
	 * 这一页的只计数的段，从新到旧（取舍见上）。只看失败时，`name_limit` 的段只在合计也满了时才有：合计没满时，
	 * 超过每种名称上限之后失败的动作仍有明细。
	 */
	count_only: z.array(CountOnlyPeriod),
	/**
	 * 读这一页那一刻明细的修订号：实时推送（`events`）的 `after` 用它，之后写入或结束的明细都由推送送达。
	 * 最新一页的这个值才有用。
	 */
	rev: z.number().int(),
	/** 运行已超过保留期、明细已被清理（此时是空页）。 */
	expired: z.boolean(),
});

/** 实时推送的一批新写入或刚结束的明细（`events` 的 `actions` 事件）。同一个 ID 再出现时，以后到的为准。 */
export const ActionChunk = z.object({
	actions: z.array(ActionDetailView),
});

/** 一次运行里一个任务（一次尝试）的动作摘要，带上任务 id：看它属于哪个节点用运行视图（`GET /runs/:id`）。 */
export const RunTaskActionSummary = z.object({
	/** 任务 id（运行视图各次尝试的 `task_id`）。 */
	task_id: z.string(),
	/** 这个任务的摘要，和 `GET /tasks/:id/actions/summary` 的形状、口径相同（同样按运行此刻的 secret 值打码）。 */
	summary: ActionSummaryView,
});

/**
 * 一次运行里各任务的动作摘要：一次读出，`sfly run actions` 不再对每个任务各发一次请求。
 * 只列记录过动作的任务（没有记录过动作的任务和 `GET /tasks/:id/actions/summary` 返回的空摘要一样，不在里面）。
 */
export const RunActionSummaries = z.object({
	/** 按任务创建（排队）的先后。 */
	tasks: z.array(RunTaskActionSummary),
});

export const actionsApi = {
	/** 一个任务（一次尝试）的动作摘要；没有记录过动作的任务返回各项为空的摘要，任务不存在时 404。 */
	summary: endpoint({
		method: "GET",
		path: "/tasks/:id/actions/summary",
		summary: "读一个任务的动作摘要：正在做的、各名称的总数和失败数、最近的失败",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		key: ["actions", "summary"],
		params: IdParams,
		response: ActionSummaryView,
	}),
	/**
	 * 一次运行里各任务的动作摘要，一次读出（查询次数与任务数无关），`sfly run actions` 用它代替逐个任务的
	 * `GET /tasks/:id/actions/summary`。只列记录过动作的任务；名称、字段和失败原因按这次运行此刻的 secret 值打码
	 * （和运行摘要的 `failed_actions` 同一个函数）。运行不存在时 404。
	 */
	runSummary: endpoint({
		method: "GET",
		path: "/runs/:id/actions/summary",
		summary: "读一次运行里各任务的动作摘要（一次查询，含最近的失败）",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		key: ["actions", "runSummary"],
		params: IdParams,
		response: RunActionSummaries,
	}),
	/**
	 * 一个任务（一次尝试）的明细，按开始时间从新到旧分页，可以按名称、只看失败筛选；返回落在这一页范围里的只计数的段。
	 * 任务不存在时 404，游标不是之前返回的 `before` 时 400。
	 */
	page: endpoint({
		method: "GET",
		path: "/tasks/:id/actions",
		summary: "分页读一个任务的动作明细，可按名称、是否失败筛选",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		key: ["actions", "page"],
		params: IdParams,
		query: ActionPageQuery,
		response: ActionPage,
	}),
	/**
	 * 摘要和明细的实时推送（SSE）。`after` 用分页返回的 `rev`；断线重连时按 `Last-Event-ID` 请求头接上
	 * （与 `after` 取较大者，API 客户端的订阅自动带上），不重复也不遗漏。
	 *
	 * - `summary`：连上时先发一份，之后每存下一份新的摘要发一份；任务结束时再发一份（正在做的动作为空）。
	 * - `actions`：`after` 之后写入或结束的明细，之后每写入一批推送一批；任务结束时推送记为未结束的那些。
	 *
	 * 事件 ID 是推送到的修订号。运行已过保留期时只发摘要。任务不存在时 404。
	 */
	events: stream({
		path: "/tasks/:id/actions/events",
		summary: "实时推送一个任务的动作变化",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		params: IdParams,
		query: z.object({
			/** 已经读到的修订号（明细分页响应里的 `rev`）：只推送它之后的写入。 */
			after: blankAsMissing(z.coerce.number().int().min(0)),
		}),
		events: { summary: ActionSummaryView, actions: ActionChunk },
	}),
};

export type ActionResult = z.infer<typeof ActionResult>;
export type RunningActionView = z.infer<typeof RunningActionView>;
export type EndedActionView = z.infer<typeof EndedActionView>;
export type ActionNameCount = z.infer<typeof ActionNameCount>;
export type ActionSummaryView = z.infer<typeof ActionSummaryView>;
export type RunTaskActionSummary = z.infer<typeof RunTaskActionSummary>;
export type RunActionSummaries = z.infer<typeof RunActionSummaries>;
export type CurrentAction = z.infer<typeof CurrentAction>;
export type ActionMarkDetail = z.infer<typeof ActionMarkDetail>;
export type ActionRecordDetail = z.infer<typeof ActionRecordDetail>;
export type ActionDetailView = z.infer<typeof ActionDetailView>;
export type CountOnlyPeriod = z.infer<typeof CountOnlyPeriod>;
export type ActionPage = z.infer<typeof ActionPage>;
export type ActionChunk = z.infer<typeof ActionChunk>;
