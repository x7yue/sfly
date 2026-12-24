import { z } from "zod";
import { ParamType, STORED_NODE_KINDS } from "../orchestration-document.js";
import { CurrentAction } from "./actions.js";
import { ClockOffsetView } from "./clock-offset.js";
import { download, endpoint, stream, Timestamp } from "./contract.js";
import { MetricIncrement } from "./metrics.js";
import { PreflightAgent } from "./orchestrations.js";
import { PresetView } from "./presets.js";

/**
 * 运行与产物接口的契约（约定见 ./contract.ts；任务日志的在 ./logs.ts）。
 * 运行视图由 apps/server/src/runs/run-read.ts 生成：参数、输入、输出、错误信息与进度文字里的
 * secret 值都已在控制面替换成掩码。
 */

/** 路径里的 ID：不是 UUID 时控制面返回 404（与找不到相同），所以这里只要求是字符串。 */
/** 运行 id（任务的动作、产物接口里是任务 id）。 */
const IdParams = z.object({ id: z.string() });

export const RunStatus = z.enum(["running", "success", "failed", "cancelled"]);

/**
 * 任务（一次尝试）与节点的状态（docs/SEMANTICS.md §3.1）。节点另有 pending（还没有尝试）。
 * dispatched（界面写「准备中」）：已派发给 Agent，还在下载、安装节点包或启动执行器；
 * waiting：停止子流程节点在等被停止的子流程结束；stopped：所在子流程被停止子流程节点停止（docs/SEMANTICS.md §4.1，不算失败）。
 */
export const TaskStatus = z.enum([
	"queued",
	"dispatched",
	"running",
	"waiting",
	"success",
	"failed",
	"skipped",
	"cancelled",
	"stopped",
]);
export const NodeStatus = z.enum([...TaskStatus.options, "pending"]);

/**
 * 状态分组（控制面与前端共用，不要在别处再写一份）：
 * - ON_AGENT_STATUSES：由 Agent 负责、占用槽位的任务状态（准备中和执行中，有租约），也是还会上报指标的状态；
 * - ACTIVE_STATUSES：还没结束、正在推进的节点状态：排队中、准备中、执行中、等待中（「进行中的节点」）。
 */
export const ON_AGENT_STATUSES = ["dispatched", "running"] as const satisfies readonly z.infer<
	typeof TaskStatus
>[];
export const ACTIVE_STATUSES = [
	"queued",
	...ON_AGENT_STATUSES,
	"waiting",
] as const satisfies readonly z.infer<typeof TaskStatus>[];
export type OnAgentStatus = (typeof ON_AGENT_STATUSES)[number];
export type ActiveStatus = (typeof ACTIVE_STATUSES)[number];
export const isOnAgentStatus = (status: string): status is OnAgentStatus =>
	(ON_AGENT_STATUSES as readonly string[]).includes(status);
export const isActiveStatus = (status: string): status is ActiveStatus =>
	(ACTIVE_STATUSES as readonly string[]).includes(status);

/**
 * 错误：kind 是错误类型（node_error、timeout、agent_lost、env_error、config_error）；message 可能带堆栈（空行之后）。
 * location 是节点失败时出错的位置：节点代码里的那一行，写成「模块.函数 第 N 行」（SDK 的执行器取，堆栈不带执行器自己的帧）；
 * 不是节点自己出错、取不到位置、0.5.0 及更早的 Agent 或 SDK 上报的、升级之前的任务为 null。
 */
export const ErrorView = z.object({
	kind: z.string(),
	message: z.string(),
	location: z.string().nullable(),
});

/** 最新进度（ctx.progress），带两种时间（ADR 0018）。 */
export const TaskProgressView = z.object({
	current: z.number(),
	/** 总数；未知时为 null。 */
	total: z.number().nullable(),
	message: z.string(),
	/** 控制面时间：这次进度发生时的控制面时间。 */
	time: Timestamp,
	/** Agent 时间：SDK 记录这次进度的时间，原样保存；没有上报时为 null。 */
	agent_time: Timestamp.nullable(),
});

/** 占着槽位的任务：哪个场景的哪个运行里哪个节点的第几次尝试（排队的尝试在等的槽位被它们占着）。 */
export const SlotHolderView = z.object({
	run_id: z.string(),
	orchestration_id: z.string(),
	/** 场景现在的名称（名称不跟版本走）。 */
	orchestration_name: z.string(),
	node_id: z.string(),
	/** 运行绑定的场景版本里这个节点的显示名称（子流程入口节点是子流程名称）；没有时不给。 */
	display_name: z.string().optional(),
	/** 子流程名称（名称为空时为空字符串）；任务在主链上为 null。 */
	chain_name: z.string().nullable(),
	attempt: z.number().int(),
	/** dispatched：下载、安装、启动中；running：执行器已启动。 */
	status: z.enum(["dispatched", "running"]),
	/** 执行器启动的时间；准备中为 null。 */
	started_at: Timestamp.nullable(),
});

/**
 * 排队中的尝试在等什么：等的那台 Agent 现在为什么没接它。控制面在读取的这一刻按派发的条件判断（在线、准备好环境、
 * 版本与控制面一致、有空闲槽位），不是尝试自己存下来的状态：Agent 上下线、槽位被占或释放不改变运行本身，
 * 所以运行视图没有变化的推送也会过时，页面和命令行在尝试排队期间定时重新读取。
 */
export const QueueWaitView = z.object({
	/** 等的是哪台 Agent（和尝试的 `agent` 相同）。 */
	agent: z.string(),
	/** 读取这一刻的控制面时间：排了多久、离线了多久、多久后排队超时都按它算（命令行不用自己的时钟）。 */
	now: Timestamp,
	/**
	 * disabled：管理员停用了这台 Agent（停用的 Agent 不能连接、不参与派发；排在其余状态之前：停用到连接真的关掉之间还在线也是这个）；
	 * offline：Agent 不在线（从没连上过，或已经断开）；preparing：在线，还在准备环境，不接任务；
	 * version_mismatch：版本与控制面不一致，不派新任务；slots_full：在线、已准备好，槽位都被占着（`holders`）；
	 * dispatching：在线、有空闲槽位，正在派发，马上会开始。
	 */
	state: z.enum([
		"disabled",
		"offline",
		"preparing",
		"version_mismatch",
		"slots_full",
		"dispatching",
	]),
	/** disabled：停用 Agent 的时间；offline：Agent 最后在线的时间（从没连上过时为 null）；preparing：开始准备环境的时间；其余状态为 null。 */
	since: Timestamp.nullable(),
	/** 排队超时的时间（超过它仍没有派发，任务以 env_error 失败）；没有设置排队超时时为 null。 */
	expires_at: Timestamp.nullable(),
	/** Agent 的槽位总数；Agent 已停用或不在线时为 null。 */
	slots: z.number().int().nullable(),
	/** slots_full：占着槽位的任务，按派发顺序；其余状态为空数组（Agent 按项目 + 名字认，它的任务都在这个项目里，#502）。 */
	holders: z.array(SlotHolderView),
});

/**
 * 运行视图里一份内容（一次尝试的输入或输出、一个节点的节点层输出、一个链实例的参数，都是「名字到值」的映射）最多内联多少字节：
 * 按数据库里存着的 JSON 文本算（打码之前），大于它的只给大小（{@link AttemptView} 的 `inputs_omitted_bytes`、`outputs_omitted_bytes`，
 * {@link NodeRunView} 的 `outputs_omitted_bytes`，{@link ChainRunView} 的 `params_omitted_bytes`），全文用 `GET /tasks/:id/io`、
 * `GET /runs/:id/chains/:chain/params` 取。刚好等于它的仍然内联。阈值是按打码之前的大小判的：大小在阈值附近时，看得出「大于还是不大于」这一点，不给别的。
 */
export const RUN_VIEW_IO_VALUE_LIMIT_BYTES = 16 * 1024;

/**
 * 整份运行视图（`GET /runs/:id`、运行的事件流里的每一条 `run`、触发和取消的响应）里内联的输入、输出和链实例参数合计最多多少字节：
 * 按实际写进响应的字节算（打码之后的 JSON，节点层的 `outputs` 那一份也算），按固定的顺序用——链的顺序（每条链先放它这个链实例的
 * `params`）、链上节点的顺序、节点里各次尝试的顺序（每次尝试先输入、后输出），最后是这个节点的节点层 `outputs`。某一份放不下就只给大小，
 * 之后的一律只给大小（哪怕再短），所以响应的大小和任务数、子流程实例数都无关。
 */
export const RUN_VIEW_IO_TOTAL_LIMIT_BYTES = 1024 * 1024;

export const AttemptView = z.object({
	task_id: z.string(),
	attempt: z.number().int(),
	status: TaskStatus,
	agent: z.string().nullable(),
	/**
	 * 已解析的输入；派发前为 null。**内容被省略时也是 null**（单个大于 {@link RUN_VIEW_IO_VALUE_LIMIT_BYTES}，或者整份视图合计已经用完
	 * {@link RUN_VIEW_IO_TOTAL_LIMIT_BYTES}）：判断是不是被省略了只看 `inputs_omitted_bytes`，不要假定「小的一定内联」。
	 */
	inputs: z.record(z.string(), z.unknown()).nullable(),
	/**
	 * 输入被省略时，存着的大小（打码之前的字节数）**向上取整到 KiB（1024 的倍数）**，不给精确值：读取时要打码，精确的大小和打码之后的内容
	 * 一减就露出 secret 值的长度。取整只是让大小变粗，不能完全藏住长度。**只在内容被省略时不是 null**（内容内联着、或者本来就没有输入时都是 null）。全文用 `GET /tasks/:id/io` 取。
	 */
	inputs_omitted_bytes: z.number().int().nullable(),
	/** 输出；没有输出（还没结束、失败、被跳过）为 null，**内容被省略时也是 null**，规矩同 `inputs`。 */
	outputs: z.record(z.string(), z.unknown()).nullable(),
	/** 输出被省略时存着的大小，向上取整到 KiB；只在内容被省略时不是 null，规矩同 `inputs_omitted_bytes`。 */
	outputs_omitted_bytes: z.number().int().nullable(),
	error: ErrorView.nullable(),
	queued_at: Timestamp,
	/** 执行器启动的时间；排队、准备中为 null。 */
	started_at: Timestamp.nullable(),
	ended_at: Timestamp.nullable(),
	/**
	 * 任务开始、结束时的时钟偏差（ADR 0018）：Agent 在执行器启动、得到结果那一刻的 Agent 时间减去当时的控制面时间；
	 * measured_at 加 offset_ms 就是那一刻的 Agent 时间。started_at / ended_at 仍是控制面收到消息的时刻。
	 * 升级之前的任务、不在 Agent 上执行的节点、不是由 Agent 上报而结束的任务为 null。
	 */
	start_clock_offset: ClockOffsetView.nullable(),
	end_clock_offset: ClockOffsetView.nullable(),
	progress: TaskProgressView.nullable(),
	/** 执行中的尝试此刻在做的动作（见 CurrentAction）；没有时为 null，尝试结束后也为 null。 */
	current_action: CurrentAction.nullable(),
	/** 排队中（`status` 为 queued）的尝试在等什么；其余状态为 null。 */
	queue_wait: QueueWaitView.nullable(),
});

export const NodeRunView = z.object({
	node_id: z.string(),
	/** 节点的显示名称（子流程入口节点是子流程名称），取自运行绑定的场景版本；没有时不给。 */
	display_name: z.string().optional(),
	/** 运行绑定的版本是已移除的节点种类（ADR 0028）时，就是它当时的种类名：历史运行照常能看。 */
	kind: z.enum(STORED_NODE_KINDS),
	/**
	 * 最近一次尝试的状态；还没有尝试时为 pending，被跳过时为 skipped，没开始就被取消时为 cancelled
	 * （这两种都没有尝试记录）。
	 */
	status: NodeStatus,
	/** 包节点派发到的 Agent；内置节点为 null。 */
	agent: z.string().nullable(),
	/**
	 * 节点的输出：最后一次尝试的输出（同那次尝试的 `outputs`）；没有输出时为 null，**被省略时也是 null**（这一份也算整份视图的合计），
	 * 判断只看 `outputs_omitted_bytes`。
	 */
	outputs: z.record(z.string(), z.unknown()).nullable(),
	/**
	 * 节点的输出被省略时，存着的大小（最后一次尝试输出的大小，打码之前）向上取整到 KiB；只在被省略时不是 null。
	 * 全文用 `GET /tasks/:id/io` 取，任务是 `attempts` 里最后一次尝试（`task_id`）。
	 */
	outputs_omitted_bytes: z.number().int().nullable(),
	error: ErrorView.nullable(),
	attempts: z.array(AttemptView),
});

/** 链实例：主链（depth 0）或由异步任务节点派发的子流程实例。 */
export const ChainRunView = z.object({
	id: z.string(),
	/** 链起点节点 ID（主链是入口节点，子流程是子流程入口节点）。 */
	chain_id: z.string(),
	/** 子流程名称（名称为空时为空字符串）；主链为 null。 */
	name: z.string().nullable(),
	parent_chain_instance_id: z.string().nullable(),
	/** 派发这个子流程实例的异步任务节点；主链为 null。 */
	async_node_id: z.string().nullable(),
	depth: z.number().int(),
	status: RunStatus,
	/**
	 * 这个链实例的参数（已打码）。**内容被省略时是空对象**（单独一份大于 {@link RUN_VIEW_IO_VALUE_LIMIT_BYTES}，
	 * 或者整份视图的合计已经用完 {@link RUN_VIEW_IO_TOTAL_LIMIT_BYTES}）：判断是不是被省略了只看 `params_omitted_bytes`，
	 * 不要假定「空对象就是没有参数」。契约只增不改，所以被省略时给空对象而不是 null。
	 */
	params: z.record(z.string(), z.unknown()),
	/**
	 * 参数被省略时，存着的大小（打码之前的字节数）**向上取整到 KiB（1024 的倍数）**，不给精确值（理由同
	 * `inputs_omitted_bytes`）。**只在内容被省略时不是 null**（内容内联着、或者本来就没有参数时都是 null）。
	 * 全文用 `GET /runs/:id/chains/:chain/params` 取。
	 */
	params_omitted_bytes: z.number().int().nullable(),
	started_at: Timestamp,
	ended_at: Timestamp.nullable(),
	/** 这条链上的节点，按链上的顺序。 */
	nodes: z.array(NodeRunView),
});

/**
 * 运行通知的状态（GLOSSARY「运行通知」）：队列里的消息是排队中、已送达、失败、已丢弃（机器人被删除）；
 * 运行结束时机器人已不存在的，没有进队列，是未发送。只有场景设置里选了机器人、而且满足触发条件的运行才有。
 */
export const RunNotificationState = z.object({
	status: z.enum(["queued", "delivered", "failed", "discarded", "not_sent"]),
	/** 通知发给哪个飞书机器人。 */
	bot: z.string(),
	/** 失败、已丢弃、未发送时的原因（中文，Webhook 地址已打码）；排队中和已送达为 null。 */
	reason: z.string().nullable(),
});

/** 运行用的运行预设，记的是触发时的情况：预设之后改名、删除都不影响。 */
export const RunPresetView = z.object({
	/** 预设的 ID；预设可能已被删除。 */
	id: z.string(),
	/** 触发时预设的名称。 */
	name: z.string(),
	/** 预设参数的名单（按触发时的入口参数声明顺序）；其中在本次触发时被临时修改的另列在 `overridden_params`。 */
	params: z.array(z.string()),
	/**
	 * 本次触发临时修改了的预设参数名单（`params` 的子集，按同样顺序）；没有临时修改时为空数组。
	 * 仅对本次运行生效，不改动保存的运行预设。旧版本的控制面没有这个字段，读不到时当作空数组。
	 */
	overridden_params: z.array(z.string()).optional(),
});

/** 运行列表里一个运行用的运行预设：只有 ID 和触发时的名称（列表不带预设参数的名单）。 */
export const RunListPreset = RunPresetView.pick({ id: true, name: true });

export const RunView = z.object({
	id: z.string(),
	/**
	 * 运行所在的项目（标识，#499）：按运行 ID 打开的页面据此知道它属于哪个项目（控制台的地址带项目，`/p/<项目>/runs/<id>`），
	 * 旧地址据此跳到它的项目。
	 */
	project: z.string(),
	orchestration_id: z.string(),
	orchestration_version: z.number().int(),
	status: RunStatus,
	/** 触发人的名字。 */
	triggered_by: z.string(),
	/** 经哪个 AI 编程助手触发（请求头 `x-sfly-client` 里的 `agent/<名称>`）；没有时为 null。只是标注，不是鉴权。 */
	triggered_via: z.string().nullable(),
	params: z.record(z.string(), z.unknown()),
	/** 触发时选用的运行预设；没有用预设时为 null。 */
	preset: RunPresetView.nullable(),
	started_at: Timestamp,
	ended_at: Timestamp.nullable(),
	/** 取消请求；没有被取消时为 null。forced_at：清理期间再次取消（强制取消）的时间。 */
	cancel: z
		.object({
			requested_by: z.string(),
			/** 经哪个 AI 编程助手取消；没有时为 null。 */
			requested_via: z.string().nullable(),
			requested_at: Timestamp,
			forced_at: Timestamp.nullable(),
		})
		.nullable(),
	/**
	 * 运行通知的状态；没有发运行通知（场景没有选机器人、不满足触发条件、运行还没结束），
	 * 或者投递记录已过保留期被清理时为 null。
	 */
	run_notification: RunNotificationState.nullable(),
	/**
	 * 这次运行的 secret 参数的值太多或太长（所有写法的总长超过上限）：控制面认不出每一处出现，这次运行里要打码的内容（日志、动作、
	 * 输入输出、错误信息）整段盖住，显示为 `******`（#517、#657）。不含任何值。控制台、命令行据此告诉使用者为什么看到的全是掩码，
	 * 缩短或减少 secret 参数的值之后重新运行。旧版本的控制面没有这个字段，读不到时当作 false。
	 */
	secrets_oversize: z.boolean().optional(),
	/** 引用了项目密钥的入口参数（#503）：参数名 → 密钥名（触发请求的 `secret_refs`，或没给值时默认值的 `secret_ref`）；`params` 里是 `******`，派发时取密钥当时的值（重试时拿到新值）；没有引用时是空对象。 */
	secret_refs: z.record(z.string(), z.string()).optional(),
	/**
	 * 运行的加密副本删除之后（运行结束、每次尝试都离开了 Agent 之手，#505）才到达、被丢弃的上报条数（日志、进度、动作、通知、指标、结果，
	 * 每条消息算一条）。旧版本的控制面没有这个字段，读不到时当作 0。
	 */
	late_reports_dropped: z.number().int().nonnegative().optional(),
	/** 按深度、开始时间排序。 */
	chains: z.array(ChainRunView),
});

/** 运行列表里的一项。 */
export const RunSummary = RunView.pick({
	id: true,
	orchestration_id: true,
	orchestration_version: true,
	status: true,
	triggered_by: true,
	triggered_via: true,
	started_at: true,
	ended_at: true,
}).extend({
	/** 触发时选用的运行预设；没有用预设时为 null。 */
	preset: RunListPreset.nullable(),
	/** 已请求取消、还在等待任务结束与清理（status 仍是 running，界面显示「取消中」）。 */
	cancelling: z.boolean(),
});

export const ParamDeclView = z.object({
	name: z.string(),
	type: ParamType,
	default: z.unknown().optional(),
	required: z.boolean().optional(),
	secret: z.boolean().optional(),
	/** secret 参数的默认值引用的项目密钥名（#503）；没有默认值时没有这个字段。值读不到，只给名字。 */
	secret_ref: z.string().optional(),
	/** 搭场景的人写的一行说明；secret 参数的说明照常给出，只有值打码。 */
	description: z.string().optional(),
});

/** 运行事件流上的 `progress` 事件：一个任务的最新进度。 */
export const ProgressEvent = z.object({
	run_id: z.string(),
	chain_instance_id: z.string(),
	node_id: z.string(),
	task_id: z.string(),
	progress: TaskProgressView,
});

/** 不能触发的一个原因；预检的警告（不阻断触发）也是这个结构。 */
export const PreflightProblem = z.object({
	code: z.string(),
	message: z.string(),
	node_id: z.string().optional(),
	/**
	 * `secret_params_too_large` 的警告说的是哪一组值：场景里的默认值（`defaults`），或某个运行预设（`preset`，`preset_id` 是它的 ID）。
	 * 触发表单据此只显示和当前选择有关的那一条（没选预设是默认值的，选了预设是这个预设的）。别的问题没有这个字段。
	 * 默认值的这一条的 `preset_ids` 是 secret 值和只用默认值时完全相同的运行预设（它们没有改变 secret 值）：
	 * 选了其中一个预设触发，用的也是这些默认值，这一条对它们同样适用。
	 */
	origin: z
		.discriminatedUnion("kind", [
			z.object({ kind: z.literal("defaults"), preset_ids: z.array(z.string()) }),
			z.object({ kind: z.literal("preset"), preset_id: z.string() }),
		])
		.optional(),
});

/** 一次尝试的输入和输出的全文（`GET /tasks/:id/io`）：同运行视图里的 `inputs`、`outputs`，不省略；没有的为 null。 */
export const TaskIoView = z.object({
	task_id: z.string(),
	inputs: z.record(z.string(), z.unknown()).nullable(),
	outputs: z.record(z.string(), z.unknown()).nullable(),
});

/** 一个链实例的参数全文（`GET /runs/:id/chains/:chain/params`）：同运行视图里的 `params`，不省略；打码的规矩也和视图一样。 */
export const ChainParamsView = z.object({
	/** 链实例 ID（运行视图里 `chains[].id`）。 */
	chain_instance_id: z.string(),
	params: z.record(z.string(), z.unknown()),
});

export const runsApi = {
	/**
	 * 触发前预检：最新版本号、入口参数声明、不能触发的原因（空表示可以触发）、
	 * 不阻断触发但值得留意的警告，
	 * 以及触发表单的检查清单要列出的锁定包版本与引用的 Agent（不在线、在准备环境都不阻止触发，任务会排队），
	 * 和场景的运行预设。
	 */
	preflight: endpoint({
		method: "GET",
		path: "/orchestrations/:id/preflight",
		summary: "触发前的预检：入口参数、不能触发的原因、引用的 Agent 和运行预设",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["runs", "preflight"],
		params: IdParams,
		response: z.object({
			/** 0 表示还没有版本。 */
			version: z.number().int(),
			/** 入口参数的声明（名称、类型、默认值、是否必填），触发表单按它生成。 */
			params: z.array(ParamDeclView),
			/** 不能触发的原因；空数组表示可以触发。 */
			problems: z.array(PreflightProblem),
			/**
			 * 不阻断触发、但值得留意的配置（例如异步任务节点没有给子流程的参数传值，而子流程里有节点用到了它；场景同时要在一台 Agent 上
			 * 执行的任务数的上界比它的槽位多，`agent_slots_short`）；没有版本、已归档时为空。
			 */
			warnings: z.array(PreflightProblem),
			/** 最新版本锁定的节点包版本（包名 → 版本）；没有版本时为空。 */
			packages: z.record(z.string(), z.string()),
			/** 最新版本引用的 Agent、在线状态与是否在准备环境，默认 Agent 在前；没有版本时为空。 */
			agents: z.array(PreflightAgent),
			/**
			 * 场景的运行预设，按名称排序（与 presetsApi.list 相同），`status` 对照这次检查用的最新版本。
			 */
			presets: z.array(PresetView),
		}),
	}),
	/** 一个场景的运行，按开始时间从新到旧（最多 200 条）。 */
	listForOrchestration: endpoint({
		method: "GET",
		path: "/orchestrations/:id/runs",
		summary: "列出一个场景的运行记录",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["runs", "by-orchestration"],
		params: IdParams,
		response: z.object({ runs: z.array(RunSummary) }),
	}),
	/**
	 * 触发场景的最新版本（201）。预检不通过时 400 `invalid_orchestration`（details 是原因列表），
	 * 参数不对时 400 `invalid_params`（details 是问题列表）。由请求里的参数驱动的 400 拒绝
	 * （参数检查、引用不存在的密钥时的 secret_not_found，以及参数缺失、类型不对、secret 参数传了打码值等
	 * invalid_params）的 message 和 details 只列前 10 条，message 末尾写明总数和未列出的条数（#1232）；
	 * invalid_orchestration 和参数检查返回的问题列表来自场景文档，已经有各自的条数上限，原样返回。
	 *
	 * 带上 `preset`（运行预设的 ID）时，未在请求里给出的预设参数沿用预设保存的值；通过 `params` 或 `secret_refs`
	 * 给预设参数传入新值或项目密钥引用时，视为本次运行临时覆盖（仅本次运行生效，不改动保存的预设），运行详情的
	 * `preset.overridden_params` 记下被临时修改的预设参数（普通参数传与预设相同的值、引用密钥的参数传与预设相同的密钥名
	 * 都不算覆盖；引用密钥的预设参数传临时值或不同的密钥名计为已覆盖，不与原密钥值比对）。预设在触发的事务里读取，
	 * 之后修改预设不影响这次运行。预设不存在或不属于这个场景时 404 `preset_not_found`；预设已失效（对照最新版本，见 PresetView 的 `status`）
	 * 时 409 `preset_invalid`（details 是问题清单，每项 `{ param, reason }`），不产生运行。
	 *
	 */
	trigger: endpoint({
		method: "POST",
		path: "/orchestrations/:id/runs",
		summary: "触发一个场景最新版本的一次运行（开始运行；可按运行预设取参数）",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		creates: "run",
		client: true,
		key: ["runs", "trigger"],
		params: IdParams,
		/** 入口参数和选用的运行预设；没有请求体等于 `{ params: {} }`。 */
		body: z
			.strictObject({
				params: z.record(z.string(), z.unknown()).default({}),
				/** 运行预设的 ID；不给就是不用预设。 */
				preset: z.string().optional(),
				/**
				 * 入口参数引用的项目密钥（#503）：参数名 → 密钥名（`/projects/:project/secrets` 里的名字，按场景所在的项目找）。这次运行用密钥
				 * 的值，运行里只记引用，派发时取当时的值。同一个参数不能同时出现在 `params` 里；给运行预设参数指定密钥会覆盖该参数在本次运行中的预设值；
				 * 没有这个密钥 400 `secret_not_found`。
				 */
				secret_refs: z.record(z.string(), z.string()).optional(),
			})
			.default({ params: {} }),
		response: RunView,
	}),
	/**
	 * 一次尝试的输入和输出的全文（打码之后）：运行视图里被省略的那些在这里取（每一次尝试的，不只是最后一次；节点层被省略的
	 * 输出取最后一次尝试的）。单个输入、输出本来就不超过 1 MiB，响应不超过 2 MiB 多一点。任务不存在、不在自己的项目里是 404。
	 */
	taskIo: endpoint({
		method: "GET",
		path: "/tasks/:id/io",
		summary: "读一次尝试的输入和输出的全文（运行视图里被省略的大输入、输出在这里取）",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		key: ["runs", "taskIo"],
		params: IdParams,
		response: TaskIoView,
	}),
	/**
	 * 一个链实例的参数全文（打码之后）：运行视图里被省略的大参数在这里取。响应是一个链实例的参数，本来就没有单个参数的上限（整份参数
	 * 由场景和触发的人决定，运行视图里只给大小）。链实例不存在、不在这个运行里是 404。
	 */
	chainParams: endpoint({
		method: "GET",
		path: "/runs/:id/chains/:chain/params",
		summary: "读一个链实例的参数全文（运行视图里被省略的大参数在这里取）",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		key: ["runs", "chainParams"],
		params: z.object({ id: z.string(), chain: z.string() }),
		response: ChainParamsView,
	}),
	/** 运行视图；实时更新见 {@link runsApi.events}。 */
	get: endpoint({
		method: "GET",
		path: "/runs/:id",
		summary: "读一次运行的状态：各链、各节点的状态、输出、失败原因和每次尝试",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		key: ["runs", "detail"],
		params: IdParams,
		response: RunView,
	}),
	/**
	 * 取消整个运行（所有链）；清理期间再次调用即强制取消。返回取消后的运行视图；
	 * 已结束时 409 `run_not_running`。
	 */
	cancel: endpoint({
		method: "POST",
		path: "/runs/:id/cancel",
		summary: "取消一次运行；运行还没结束时再次调用即强制取消",
		effect: "write",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		key: ["runs", "cancel"],
		params: IdParams,
		response: RunView,
	}),
	/**
	 * 运行的实时推送（SSE）：连上时和运行或任何节点的状态变化时推送完整的运行视图（`run`），
	 * 任务进度更新时推送 `progress`（只含这一个任务的最新进度），执行中的任务新上报的指标点推送 `metrics`
	 * （每个任务每秒最多一条；断线期间错过的点用指标序列查询补齐）。
	 */
	events: stream({
		path: "/runs/:id/events",
		summary: "实时推送一次运行的状态、任务进度和指标",
		effect: "read",
		resource: { kind: "run", target: { params: "id" } },
		client: true,
		params: IdParams,
		events: { run: RunView, progress: ProgressEvent, metrics: MetricIncrement },
	}),
};

export const ArtifactView = z.object({
	/** 产物目录内的相对路径（`/` 分隔）。 */
	name: z.string(),
	size: z.number().int(),
	sha256: z.string(),
	/** 上传时间（控制面时间）。 */
	created_at: Timestamp,
	/** 文件在 Agent 上的修改时间（Agent 时间）；Agent 没有上报时为 null（未记录）。 */
	agent_modified_at: Timestamp.nullable(),
	/** 对 Agent 可见的完整下载地址（节点输出里的产物引用）；浏览器用 `/api/tasks/:id/artifacts/<name>`。 */
	url: z.string(),
});

/** 上传产物的请求头：文件在 Agent 上的修改时间（Agent 时间，Unix 毫秒）。不带时修改时间为空。 */
export const AGENT_MODIFIED_MS_HEADER = "x-sfly-agent-modified-ms";

const ArtifactParams = z.object({
	/** 任务 id。 */
	id: z.string(),
	/** 产物的名称（上传时的路径，可以带 `/` 分隔的目录）。 */
	"*": z.string(),
});

/** 预览响应头：产物的总大小（字节），截断时也是完整的文件大小。 */
export const ARTIFACT_SIZE_HEADER = "x-sfly-artifact-size";
/** 预览响应头：内容是否被截断（`true` / `false`）。 */
export const ARTIFACT_TRUNCATED_HEADER = "x-sfly-artifact-truncated";

/**
 * 产物预览可能返回的 content-type 白名单（按内容认类型，#460）：文本类带 `charset=utf-8`，
 * 图片是整个文件原样返回。不在其中的（HTML、其他二进制、太大的图片）一律 415 `not_previewable`。
 */
export const ARTIFACT_PREVIEW_CONTENT_TYPES = [
	"text/plain; charset=utf-8",
	"application/json; charset=utf-8",
	"text/csv; charset=utf-8",
	"text/html; charset=utf-8",
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;
export type ArtifactPreviewContentType = (typeof ARTIFACT_PREVIEW_CONTENT_TYPES)[number];

export const artifactsApi = {
	/** 一个任务的产物；运行已超过保留期被清理时 expired 为 true、列表为空。 */
	list: endpoint({
		method: "GET",
		path: "/tasks/:id/artifacts",
		summary: "列出一个任务上传的产物文件",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		key: ["artifacts", "list"],
		params: IdParams,
		response: z.object({
			task_id: z.string(),
			artifacts: z.array(ArtifactView),
			/** 已过保留期：数据已被清理。 */
			expired: z.boolean(),
		}),
	}),
	/**
	 * Agent 上传一个产物（201）：请求体是文件内容（原始字节，不在契约里）；`*` 是产物目录内的相对路径，
	 * 每个路径段单独百分号编码。`x-sfly-agent-modified-ms` 请求头是文件在 Agent 上的修改时间，可以不带。配置了注册令牌时需要 `Authorization: Bearer <token>`，否则 401 `unauthorized`；
	 * 这个任务已上传的加上这个文件超过单个任务的产物合计上限（`SFLY_ARTIFACT_LIMIT_MB`，随任务下发给 Agent）时 413，
	 * 请求带了 `Content-Length` 的在读请求体之前就拒绝；错误信息写明这个文件多大、这个任务已上传多少、上限多少（#477）。
	 * 请求体一律按原始字节存，不看 `Content-Type`（`text/plain`、JSON、没写、写得不成样子的都一样，存下的字节逐字等于发来的）。
	 * 同一个任务的上传一个接一个做；轮到的这一份连着但 60 秒没有收到数据时 408 `upload_idle_timeout`（不存、不留临时文件，
	 * 回了响应就关掉连接，重新上传；只在等客户端发数据时计时，服务端写盘、记账的时间不算，排着队的也不算）。
	 */
	upload: endpoint({
		method: "PUT",
		path: "/tasks/:id/artifacts/*",
		summary: "上传一个任务的产物文件（请求体是原始字节，Agent 用）",
		effect: "write",
		resource: { kind: "task", target: { params: "id" } },
		client: false,
		key: ["artifacts", "upload"],
		params: ArtifactParams,
		upload: true,
		response: ArtifactView,
	}),
	/** 下载一个产物（attachment）；运行已过保留期被清理时 410 `expired`。 */
	download: download({
		path: "/tasks/:id/artifacts/*",
		summary: "下载一个任务的一个产物文件",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		params: ArtifactParams,
		contentType: "application/octet-stream",
	}),
	/**
	 * 预览一个产物（inline）：按**内容**认类型（扩展名只是提示），只返回 {@link ARTIFACT_PREVIEW_CONTENT_TYPES}
	 * 里的几种；文本超过上限时在服务端截断到完整的字符（{@link ARTIFACT_SIZE_HEADER} 是完整大小，
	 * {@link ARTIFACT_TRUNCATED_HEADER} 说明是否截断）。不可预览的（其他二进制、超过上限的图片、
	 * 超过文本上限的 HTML）415 `not_previewable`，提示下载；运行已过保留期被清理时 410 `expired`。
	 *
	 * `text/html` 只在这个端点上、只以内联的方式给出，响应带沙箱 CSP（`sandbox allow-scripts`，
	 * 不给 `allow-same-origin`）和 `nosniff`：节点生成的页面不可信，不能借打开它的人的登录态调平台接口。
	 * 超过文本上限的 HTML 不截断（截一半的页面没有意义），直接 415 提示下载。
	 */
	preview: download({
		path: "/tasks/:id/artifact-preview/*",
		summary: "预览一个任务的产物文件（文本、JSON、CSV、图片；不可预览时 415）",
		effect: "read",
		resource: { kind: "task", target: { params: "id" } },
		client: true,
		params: ArtifactParams,
		contentType: "text/plain; charset=utf-8",
		contentTypes: ARTIFACT_PREVIEW_CONTENT_TYPES,
	}),
};

export type RunStatus = z.infer<typeof RunStatus>;
export type TaskStatus = z.infer<typeof TaskStatus>;
export type NodeStatus = z.infer<typeof NodeStatus>;
export type ErrorView = z.infer<typeof ErrorView>;
export type TaskProgressView = z.infer<typeof TaskProgressView>;
export type SlotHolderView = z.infer<typeof SlotHolderView>;
export type QueueWaitView = z.infer<typeof QueueWaitView>;
export type AttemptView = z.infer<typeof AttemptView>;
export type TaskIoView = z.infer<typeof TaskIoView>;
export type ChainParamsView = z.infer<typeof ChainParamsView>;
export type NodeRunView = z.infer<typeof NodeRunView>;
export type ChainRunView = z.infer<typeof ChainRunView>;
export type RunNotificationState = z.infer<typeof RunNotificationState>;
export type RunPresetView = z.infer<typeof RunPresetView>;
export type RunListPreset = z.infer<typeof RunListPreset>;
export type RunView = z.infer<typeof RunView>;
export type RunSummary = z.infer<typeof RunSummary>;
export type ParamDeclView = z.infer<typeof ParamDeclView>;
export type PreflightProblem = z.infer<typeof PreflightProblem>;
export type ProgressEvent = z.infer<typeof ProgressEvent>;
export type ArtifactView = z.infer<typeof ArtifactView>;
