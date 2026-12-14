import { z } from "zod";
import { RunLogNodesParam } from "../run-log-scope.js";
import { download, endpoint, stream, Timestamp } from "./contract.js";

/** 任务日志与按运行合并的日志接口的契约（约定见 ./contract.ts）。 */

/** 路径里的 ID：不是 UUID 时控制面返回 404（与找不到相同），所以这里只要求是字符串。 */
/** 任务 id（按运行的日志接口里是运行 id）。 */
const IdParams = z.object({ id: z.string() });

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
/** WARN 和 ERROR：关注项来源节点的日志异常、「其他警告与错误」都看这两级。 */
export const ALERT_LOG_LEVELS = [
	"warn",
	"error",
] as const satisfies readonly (typeof LOG_LEVELS)[number][];
export type AlertLogLevel = (typeof ALERT_LOG_LEVELS)[number];
/** 这一行日志的级别是不是 WARN 或 ERROR（{@link ALERT_LOG_LEVELS}）。 */
export const isAlertLevel = (level: (typeof LOG_LEVELS)[number]): level is AlertLogLevel =>
	(ALERT_LOG_LEVELS as readonly string[]).includes(level);
export const LOG_SOURCES = ["stdout", "stderr", "sdk", "agent", "system"] as const;
export const MAX_LOG_PAGE_LINES = 1000;
/** 关键字搜索的关键字最多几个字符（UTF-16 字符数；文档里写的是「字符」）。 */
export const MAX_LOG_GREP_CHARS = 200;
/** 每个匹配前后各最多几行上下文（#459）。 */
export const MAX_LOG_GREP_CONTEXT = 20;

/**
 * 一行日志，带两种时间（ADR 0018）。日志文件是 JSONL，每行就是这个对象（字段顺序也相同：页面按它算字节偏移）；
 * 升级之前写入的行只有一个 `time`，读出时它是 `agent_time`，`time` 为 null。
 */
export const LogLineView = z.object({
	/** 任务内从 1 开始递增的序号，用来排序和去重。 */
	seq: z.number().int(),
	/** 控制面时间：这一行在 Agent 上被读到时的控制面时间，时间线定位和按时间范围筛选用它；未记录时为 null。 */
	time: Timestamp.nullable(),
	/** Agent 时间：原样保存，不做范围检查，只用于展示和对照；没有上报时为 null。 */
	agent_time: Timestamp.nullable(),
	/** agent：Agent 自己写入的提示行（Agent 时间跳变）；system：控制面写入的截断标记。 */
	source: z.enum(LOG_SOURCES),
	level: z.enum(LOG_LEVELS),
	/** secret 参数的值已替换成掩码。 */
	text: z.string(),
	/** 同一行的后一段（超长行被拆开时，#739）：这一行接在前一段后面。没有拆开的行、旧行没有这个键。 */
	continues: z.boolean().optional(),
});

/** 逗号分隔的取值列表（请求侧解析成数组）。 */
const csv = <const T extends readonly [string, ...string[]]>(values: T) =>
	z
		.string()
		.transform((s) => s.split(",").map((v) => v.trim()))
		.pipe(z.array(z.enum(values)));

const ByteOffset = z.coerce.number().int().min(0);
/** 查询参数：空字符串等于没给。 */
const blankAsMissing = <S extends z.ZodType>(schema: S) =>
	z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/**
 * 关键字搜索（#459）：任务日志和按运行合并的日志都用这一组参数。
 *
 * - `grep`：关键字，**在打码之后的正文里找**（secret 参数的值已经替换成掩码，原文搜不到）。不区分大小写（按 Unicode 的小写映射比较），
 *   按字面匹配、不是正则（`e.*r` 找的就是这四个字符本身），最长 {@link MAX_LOG_GREP_CHARS} 个字符：正则的编译和回溯没有上界，
 *   而这里一页要扫几兆字节。
 * - `context`：每个匹配前后各要几行上下文（默认 0，最多 {@link MAX_LOG_GREP_CONTEXT} 行）；只在给了 `grep` 时才有意义，不给 `grep` 时给了是参数错误。
 *   上下文行同样受 `nodes` 和 `level` 筛选：不匹配筛选的行根本不进入候选，所以「匹配前 2 行」指的是筛选后的前 2 行。
 *
 * 筛选在服务端执行，可以和级别、节点、游标一起用；`limit` 数的是**匹配的行**，所以一页的 `lines` 可能比 `limit` 多
 * （每个匹配带上的上下文），最多少 `limit × (2 × context + 1)` 行。哪些行是匹配由读的人按同一规则（不区分大小写的子串）自己判断：
 * 行本身没有多带字段。翻页时上下文只在本页扫描到的范围里取，页边界上的上下文可能少几行。
 */
export const LogGrepQuery = z.object({
	grep: blankAsMissing(z.string().min(1).max(MAX_LOG_GREP_CHARS)),
	context: blankAsMissing(z.coerce.number().int().min(0).max(MAX_LOG_GREP_CONTEXT)),
});
/** 只要这些级别，逗号分隔。 */
const LevelsParam = blankAsMissing(csv(LOG_LEVELS));

export const LogPageQuery = z
	.object({
		/** 往前翻页：读这个字节偏移之前的行（默认文件末尾）。 */
		before: blankAsMissing(ByteOffset),
		/** 往后翻页：读这个字节偏移之后的行。不能与 before 同时给。 */
		after: blankAsMissing(ByteOffset),
		/** 一页最多多少行（默认 200）。 */
		limit: z.coerce.number().int().min(1).max(MAX_LOG_PAGE_LINES).default(200),
		/** 只要这些级别，逗号分隔。 */
		level: LevelsParam,
		/** 只要这些来源，逗号分隔。 */
		source: blankAsMissing(csv(LOG_SOURCES)),
		/**
		 * 定位到这个时刻（控制面时间）：返回包含那一刻的一页，前后各取一半（不足的一侧由另一侧补满），
		 * 响应的 `locate` 写明那一刻的位置和有没有正好对应的行。不能与 before、after 同时给。
		 */
		at: blankAsMissing(Timestamp),
		...LogGrepQuery.shape,
	})
	.refine((q) => q.before === undefined || q.after === undefined, {
		message: "before 与 after 不能同时给",
	})
	.refine((q) => q.at === undefined || (q.before === undefined && q.after === undefined), {
		message: "at 不能与 before、after 同时给",
	})
	.refine((q) => q.at === undefined || q.grep === undefined, {
		message: "at 不能与 grep 同时给（定位一次读的是那一刻前后的行，按关键字筛选时找不到那一刻）",
	})
	.refine((q) => q.context === undefined || q.grep !== undefined, {
		message: "context 只能与 grep 一起给",
	});

/**
 * 按时刻定位（`at`）的结果。「正好对应」：行的控制面时间与 `at` 相差不超过 50 毫秒（含），并且这个范围里只有这一行；
 * 有几行时分不出是哪一笔的，算没有。没有控制面时间的旧行从不算。判断只在筛选（`level`、`source`）之后的行里做，没有符合的行就是没有。
 */
export const LogLocate = z.object({
	/**
	 * 那一刻在日志文件里的位置：这个字节偏移之前的行，控制面时间都早于 `at`（旧行没有控制面时间，算在前面）；
	 * 这个偏移起的行都不早于 `at`。晚于最后一行时是日志文件的大小，没有日志时是 0。
	 */
	at_offset: z.number().int(),
	/** 正好对应那一刻的行的序号；没有这样的行时为 null，页面改为在 `at_offset` 的位置标出这一刻。 */
	exact_seq: z.number().int().nullable(),
});

/**
 * 任务的日志文件和数据库记的对不上（#669、#721）：只对有行写入过的任务——`missing` 文件不见了，`short` 文件比数据库记的短
 * （被删除、截短，主机掉电——追加文件不 fsync、数据库提交了——数据库和数据目录分开恢复，保留期清理删到一半）。
 * 文件比记的长（任务正在写，或者进程在追加文件之后、更新库之前退出）、从没有日志的任务都不是问题。
 */
export const LogFileProblem = z.enum(["missing", "short"]);

/** 运行页和实时流里最多列出几个有问题的任务（总数在 `file_problems_total`）：和下载的 410 `details` 一样。 */
export const LOG_FILE_PROBLEMS_LIMIT = 20;

export const LogPage = z.object({
	task_id: z.string(),
	/** offset：这一行在日志文件中的字节偏移。 */
	lines: z.array(LogLineView.extend({ offset: z.number().int() })),
	/** 本页扫描范围 [start, end)：往前翻页用 `before=start`，往后翻页用 `after=end`。 */
	start: z.number().int(),
	end: z.number().int(),
	/** 读取时的文件大小。 */
	size: z.number().int(),
	/** 已写入的最大序号：实时流用 `after_seq` 从这里接上。 */
	last_seq: z.number().int(),
	/** 日志超过大小上限被截断。 */
	truncated: z.boolean(),
	/** 运行已超过保留期、日志已被清理（此时是空页）。 */
	expired: z.boolean(),
	/**
	 * 这个任务的日志文件的问题（{@link LogFileProblem}）：写过日志但文件不在了（页是空的）或者比记录的短（页里只有剩下的行）；
	 * 没有问题时、运行已过保留期（`expired` 已经说了）时为 null。每次读页都按读那一刻的文件判断，和下载同一个标准。
	 */
	file_problem: LogFileProblem.nullable(),
	/** 请求带了 `at` 时的定位结果；`end` 小于 `size` 说明这一页之后还有行，没带 `at` 时为 null。 */
	locate: LogLocate.nullable(),
});

/** 合并日志里一行的来源：它是哪个节点的哪一次尝试（任务）输出的。 */
export const LogOrigin = z.object({
	task_id: z.string(),
	chain_instance_id: z.string(),
	/** 所在子流程的名称（与运行视图里链的 name 相同）；主链为 null。 */
	subflow: z.string().nullable(),
	node_id: z.string(),
	attempt: z.number().int(),
});

/** 日志文件有问题的任务（运行页、实时流）：来源 + 是什么问题（{@link LogFileProblem}）。 */
export const RunLogFileProblem = LogOrigin.extend({ problem: LogFileProblem });

/**
 * 合并日志里一行排序要用、行本身没有的信息（run-log-order.ts）：由控制面按这一行所在的任务填上，
 * 所以只凭行就能和别的行比较先后（前端插入实时行时不必查运行视图）。
 */
export const RunLogTaskOrder = z.object({
	/** 所在链路实例的层级（主链为 0）与开始时间：控制面时间相同时，链按层级、开始时间、链路实例 ID 排。 */
	chain_depth: z.number().int(),
	chain_started_at: Timestamp,
	/** 节点在场景版本里这条链上的位置，从 0 开始：同一条链上按它排。 */
	node_index: z.number().int(),
	/** 任务开始时间（还没开始时是排队时间）：没有控制面时间的旧行按它排。 */
	task_started_at: Timestamp,
});

/** 按运行合并的一行：任务日志里的一行，加上它的来源和排序要用的信息。 */
export const RunLogLine = LogLineView.extend(LogOrigin.shape).extend(RunLogTaskOrder.shape);

/** 按运行分页的游标：不透明字符串，由上一页的 before / after 原样传回。 */
const RunLogCursor = z.string();

/**
 * 按运行的实时推送的位置（#225）：不透明字符串，记录范围内每个任务已经推送到的序号。
 * 首次连接用分页返回的 `live_after`，之后每个事件的 ID 都是这个格式（断线重连时经 `Last-Event-ID` 请求头带回）。
 */
const RunLogLiveCursor = z.string();

/**
 * 按运行读取日志的范围参数：分页、实时推送（#225）、下载（#226）共用。
 * 不给 `nodes` 是全部节点；给了空字符串是没有节点（写法与判断函数见 run-log-scope.ts）。
 */
export const RunLogScopeQuery = z.object({
	/** 只看这些节点的日志，写法 `链路实例 ID:节点 ID,节点 ID;…`；不给是全部节点，给空字符串是没有节点。 */
	nodes: RunLogNodesParam.optional(),
});

/** 按运行读取日志的级别参数：分页与实时推送共用（下载不受级别筛选影响）。 */
export const RunLogLevelQuery = z.object({
	/** 只要这些级别的日志，逗号分隔（例如 `warn,error`）；不给是全部级别。 */
	level: LevelsParam,
});

export const RunLogPageQuery = z
	.object({
		/** 往前翻页：读这个游标之前的行。不给 before 和 after 时读最新的一页。 */
		before: blankAsMissing(RunLogCursor),
		/** 往后接续：读这个游标之后的行。不能与 before 同时给。 */
		after: blankAsMissing(RunLogCursor),
		/** 一页最多多少行（默认 200）。 */
		limit: z.coerce.number().int().min(1).max(MAX_LOG_PAGE_LINES).default(200),
		...RunLogScopeQuery.shape,
		...RunLogLevelQuery.shape,
		...LogGrepQuery.shape,
	})
	.refine((q) => q.before === undefined || q.after === undefined, {
		message: "before 与 after 不能同时给",
	})
	.refine((q) => q.context === undefined || q.grep !== undefined, {
		message: "context 只能与 grep 一起给",
	});

/**
 * 一次运行全部任务的日志合并成的一页（没选中节点时的日志视图，#220）。排序规则见 docs/ARCHITECTURE.md §6.3
 * 与 run-log-order.ts：同一个任务内按 seq，不同任务之间按控制面时间归并；时间相同时按链、节点、尝试的固定顺序；
 * 没有控制面时间的旧行用任务开始时间。比较先后要用的信息每行都带着（{@link RunLogTaskOrder}）。
 *
 * 游标记录每个任务读到的字节偏移：拿到这一页之后才开始的任务不在游标里，往前翻页时视为之前没有内容，往后接续时从头读。
 * 单次请求的扫描量有上限（所有任务分摊），所以一页可能不满 limit 行，筛选级别时甚至可能一行都没有；
 * 这不表示读到了开头或末尾，看 `reached_start` / `reached_end`，没到就用 `before` / `after` 接着读。
 *
 * 范围（`nodes`）和级别（`level`）在服务端执行，游标只对同一组范围和级别有效：换了范围或级别要从最新一页重新读
 * （新纳入范围的任务不在游标里，往前翻会漏掉它们）。
 *
 * 关键字（`grep`，{@link LogGrepQuery}）也在服务端执行，在打码之后的正文上匹配；`limit` 数的是匹配的行，一页的 `lines`
 * 是这些匹配加上每个匹配前后的上下文（按合并顺序取），所以可能比 `limit` 多，甚至（一页里没有匹配时）为空。
 * 游标同样只对同一组范围、级别和关键字有效。
 */
export const RunLogPage = z.object({
	run_id: z.string(),
	/**
	 * 往前翻页时是游标之前（不给游标时是全部）的最后 limit 行，往后接续时是游标之后的前 limit 行，按上面的顺序。
	 * 给了 `grep` 时是匹配的行和它们的上下文，按合并顺序，同一个匹配的上下文不会重复出现。
	 */
	lines: z.array(RunLogLine),
	/** 读这一页之前的行：下一次往前翻页的 before。 */
	before: RunLogCursor,
	/** 读这一页之后的行：往后接续的 after。 */
	after: RunLogCursor,
	/** before 之前已经没有任何行（这一页之前就是运行的开头）。 */
	reached_start: z.boolean(),
	/**
	 * after 之后已经没有任何行（读取的那一刻）。往后接续时一页同样可能不满甚至为空，没到末尾就用 after 接着读；
	 * 之后写入的行用 after 再读或由实时推送送达。
	 */
	reached_end: z.boolean(),
	/**
	 * 实时流起点：读这一页那一刻范围内每个任务已写入的位置。最新一页的这个值就是实时推送（`runEvents`）的 `after`：
	 * 之后写入的行（包括之后才开始的任务）都由实时推送送达，与这一页和往前翻到的页合起来不重复、不遗漏。
	 */
	live_after: RunLogLiveCursor,
	/** 日志超过大小上限被截断的任务，按运行视图里的顺序。 */
	truncated_tasks: z.array(LogOrigin),
	/** 运行已超过保留期、日志已被清理（此时是空页）。 */
	expired: z.boolean(),
	/**
	 * 范围（`nodes`）内日志文件有问题的任务（写过日志但文件不在了，或者比记录的短），按运行视图里的顺序，最多 {@link LOG_FILE_PROBLEMS_LIMIT}
	 * 个；总数在 `file_problems_total`。有问题的任务页里读不到（或只读到剩下的）它的行：页面和命令行据此说明，不要当成「没有日志」。
	 * 运行已过保留期时为空（`expired` 已经说了）。每个页都带，按读那一刻的文件判断，和下载同一个标准。
	 */
	file_problems: z.array(RunLogFileProblem),
	/** 范围内日志文件有问题的任务的总数（可能大于 `file_problems` 列出的个数）。 */
	file_problems_total: z.number().int(),
});

/**
 * 按运行下载的合并日志（JSONL）里的一行（#226）：任务日志里的一行，加上它的来源。两种时间都有（升级之前写入的行补齐：
 * `time` 为 null、`agent_time` 是当时记的 Agent 时间），不带排序用的字段（顺序已经体现在行的先后上）。
 * 行的顺序与合并视图相同，见 {@link RunLogPage}。
 */
export const RunLogDownloadRow = LogLineView.extend(
	LogOrigin.pick({ task_id: true, subflow: true, node_id: true, attempt: true }).shape,
);

/**
 * 按运行实时推送的一批新写入的行（`GET /runs/:id/logs/events` 的 `logs` 事件），格式与分页相同。
 * 一批里可能有多个任务的行，同一任务内按 seq；断线后补发的行（晚到的行）可能比已推送的别的任务的行更早，
 * 收到后按排序键（run-log-order.ts）插到对应位置。
 */
export const RunLogChunk = z.object({
	lines: z.array(RunLogLine),
});

/** 实时推送的一批行（`GET /tasks/:id/logs/events` 的 `logs` 事件）；offset 是第一行的字节偏移。 */
export const LogChunk = z.object({
	task_id: z.string(),
	lines: z.array(LogLineView),
	offset: z.number().int(),
});

/** 任务实时流连上时说日志文件有问题（#721）：内容同分页的 `file_problem`。 */
export const TaskLogFileProblemEvent = z.object({ file_problem: LogFileProblem });

/** 运行实时流连上时说有任务的日志文件有问题（#721）：内容同运行分页的 `file_problems`、`file_problems_total`。 */
export const RunLogFileProblemsEvent = z.object({
	file_problems: z.array(RunLogFileProblem),
	file_problems_total: z.number().int(),
});

/**
 * 日志下载的响应头（#721）：`tasks=<m>; last_seq_sum=<S>`——这次下载范围内有日志的任务数 `m`，和它们各自最后一个序号（数据库记的
 * `log_seq`）之和 `S`。「读的过程中文件被截短、连接被断开」（#669）要靠传输层传到客户端，反向代理用 HTTP/1.0 连控制面时看不出来；
 * 有了它，客户端读完后按任务记下读到的最大序号，任务数或合计比头里的少就是没下完，不靠传输层。
 * - 大小固定（几十个字节），和任务个数无关：逐任务列「任务:序号」，几百个任务就几 KB，超过 nginx 默认的 `proxy_buffer_size`（4 KB 或
 *   8 KB）会回 502。
 * - 合计的是最后一个序号，不是行数：序号不是一行一个、连续的（Agent 断线排队时丢弃的行在文件里留序号缺口）。
 * - 每一行带自己的序号：按运行下载只读到请求那一刻的快照，读到的每个任务的最大序号不会超过它的 `log_seq`，所以合计相等当且仅当每个
 *   任务的最后一行都读到了（运行还在写时也一样）；任务下载读到文件此刻的内容，读到的只会不少于。
 * 只在 200 的响应里有；从没有日志的任务（没有行写入过）是 `tasks=0; last_seq_sum=0`。旧的控制面没有这个头：客户端不核对。
 * 浏览器的下载是普通下载，不核对。
 */
export const LOG_EXPECT_HEADER = "x-sfly-log-expect";

export const logsApi = {
	/** 按字节偏移分页读取一个任务的日志（服务端按级别、来源筛选）。 */
	page: endpoint({
		method: "GET",
		path: "/tasks/:id/logs",
		summary: "分页读一个任务的日志（节点打印的输出），可按级别、来源筛选",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		key: ["logs", "page"],
		params: IdParams,
		query: LogPageQuery,
		response: LogPage,
	}),
	/**
	 * 日志的实时推送（SSE）：事件 `logs` 是新写入的一批行，`after_seq` 是已经读到的最大序号
	 * （从分页的 last_seq 接上，断线重连时按 `Last-Event-ID` 请求头续传）。连上时如果这个任务的日志文件有问题
	 * （{@link LogFileProblem}），先发一条事件 `file_problem`（内容同分页的字段），之后不再发（连着期间文件才出问题的不报）；
	 * 不认识这个事件的客户端忽略它即可（#721）。
	 */
	events: stream({
		path: "/tasks/:id/logs/events",
		summary: "实时推送一个任务的日志",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		params: IdParams,
		query: z.object({
			/** 已经读到的最大序号（分页响应的 `last_seq`）：只推送它之后写入的行。 */
			after_seq: z.string().optional(),
		}),
		events: { logs: LogChunk, file_problem: TaskLogFileProblemEvent },
	}),
	/**
	 * 下载原始日志（JSONL，只含请求时已写入的内容）；运行已过保留期时 410 `expired`（说明是「保留期清理」）；有行写入过的任务日志文件
	 * 不见了或者比数据库记的短（被删除、截短，主机掉电，数据库和数据目录分开恢复）时同样 410 `expired`，错误的 `details` 是
	 * `{ tasks: [{ task_id, node_id, attempt, reason: "missing" | "short" }], total }`（#669）；下载进行中文件被截短时响应已经开始，
	 * 连接被断开：直连或者代理用 HTTP/1.1 时客户端看得出没下完，代理用 HTTP/1.0 连控制面时传输层看不出来（见用户文档「部署控制面」的「反向代理」），
	 * 所以 200 的响应带头 {@link LOG_EXPECT_HEADER}，客户端读完核对。
	 */
	download: download({
		path: "/tasks/:id/logs/download",
		summary: "下载一个任务的完整日志（文件）",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		params: IdParams,
		contentType: "application/x-ndjson",
	}),
	/** 一次运行全部任务的日志合并分页读取（最新一页，或用游标往前翻、往后接续）；运行不存在时 404。 */
	runPage: endpoint({
		method: "GET",
		path: "/runs/:id/logs",
		summary: "把一次运行里各节点的日志（打印的输出）按时间合并，分页读",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		key: ["logs", "run-page"],
		params: IdParams,
		query: RunLogPageQuery,
		response: RunLogPage,
	}),
	/**
	 * 下载一次运行（范围内）合并后的日志：JSONL，每行是 {@link RunLogDownloadRow}，顺序与合并视图相同，
	 * 只含请求时已写入的内容，不受级别筛选影响；运行已过保留期时 410 `expired`（说明是「保留期清理」），运行不存在时 404；范围内有任务的
	 * 日志文件不见了或者比数据库记的短时同样 410 `expired`，错误的 `details` 同上（列出是哪几个任务）；下载进行中出现这种情况时响应
	 * 已经开始，连接被断开（#669；看不看得出没下完同上）。
	 */
	runDownload: download({
		path: "/runs/:id/logs/download",
		summary: "下载一次运行的合并日志（文件）",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		params: IdParams,
		query: RunLogScopeQuery,
		contentType: "application/x-ndjson",
	}),
	/**
	 * 按运行的实时推送（SSE，#225）：范围（`nodes`）内全部任务新写入的行，包括订阅之后才开始的任务和尝试，
	 * 只推送 `level` 里的级别；范围和级别要与读历史时相同。`after` 用最新一页的 `live_after`。
	 *
	 * - `logs`：一批新行；事件 ID 是推送到的位置（不透明），断线重连时经 `Last-Event-ID` 请求头带回
	 *   （API 客户端的订阅自动带上），控制面只补发之后的行，不重复也不遗漏。
	 * - `reload`：要补发的行太多（超过浏览器保留的 5000 行），不逐行补发：从最新一页重新读，再用新的 `live_after` 连接。
	 *
	 * 连上时如果范围内有任务的日志文件有问题（{@link LogFileProblem}），先发一条事件 `file_problems`（内容同分页的字段），之后不再发；
	 * 不认识这个事件的客户端忽略它即可（#721）。
	 *
	 * 运行不存在时 404，`after` 不是 `live_after` 或事件 ID 时 400。
	 */
	runEvents: stream({
		path: "/runs/:id/logs/events",
		summary: "实时推送一次运行的合并日志",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		params: IdParams,
		query: z.object({
			/** 实时流的起点：最新一页的 `live_after`，断线重连时是上一个事件的 ID。 */
			after: blankAsMissing(RunLogLiveCursor),
			...RunLogScopeQuery.shape,
			...RunLogLevelQuery.shape,
		}),
		events: {
			logs: RunLogChunk,
			reload: z.object({}),
			file_problems: RunLogFileProblemsEvent,
		},
	}),
};

export type LogLineView = z.infer<typeof LogLineView>;
export type LogLocate = z.infer<typeof LogLocate>;
export type LogPage = z.infer<typeof LogPage>;
export type LogChunk = z.infer<typeof LogChunk>;
export type LogFileProblem = z.infer<typeof LogFileProblem>;
export type RunLogFileProblem = z.infer<typeof RunLogFileProblem>;
export type LogOrigin = z.infer<typeof LogOrigin>;
export type RunLogTaskOrder = z.infer<typeof RunLogTaskOrder>;
export type RunLogLine = z.infer<typeof RunLogLine>;
export type RunLogPage = z.infer<typeof RunLogPage>;
export type RunLogDownloadRow = z.infer<typeof RunLogDownloadRow>;
export type RunLogChunk = z.infer<typeof RunLogChunk>;
