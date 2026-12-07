import { z } from "zod";
import { optionalLine } from "../display-text.js";
import { isNodeRetries, nodeRetriesMessage } from "../node-retries.js";
import { isNodeTimeout, nodeTimeoutMessage } from "../node-timeout.js";
import {
	OrchestrationDocument,
	STORED_NODE_KINDS,
	StoredOrchestrationDocumentView,
} from "../orchestration-document.js";
import { ChartDeclaration } from "../package-metadata.js";
import { orPending } from "../pending-operations.js";
import { isQueueTimeout, queueTimeoutMessage } from "../queue-timeout.js";
import { removedFieldsMessage, removedFieldsWithContent } from "../removed-document-fields.js";
import { removedNodesIn, removedNodesMessage } from "../removed-nodes.js";
import { EditOperations } from "../scenario-edits.js";
import { SessionRef } from "../sessions.js";
import { endpoint, ProjectParams, Timestamp } from "./contract.js";
import { FeishuBotName } from "./feishu-bots.js";

/**
 * 场景（代码与路径里沿用 orchestration）相关接口的契约（约定见 ./contract.ts）。
 * 名称和说明不属于场景版本，可以随时修改；归档的场景不出现在默认列表、不能触发运行，可以恢复，不提供物理删除。
 * 场景版本不可修改：保存、恢复都是追加新版本。
 *
 * 请求里的 `document` 用 OrchestrationDocument：节点都是现在支持的种类。响应里的 `document` 用 StoredOrchestrationDocument：
 * 控制面保存时按前者解析，读出时按后者再解析一次（升级前保存的版本由此补上后来新增字段的默认值，例如注释框 `annotations`），
 * 满足「响应解析前后相同」的约定；它多出的是已移除种类的节点（ADR 0028）：历史版本里留着它们，读取时认得，不能保存。
 *
 * **secret 参数的默认值是对项目密钥的引用**（#503，ADR 0034）：场景文档里 secret 参数不写 `default`，默认值写成 `secret_ref`（密钥名），
 * 原值只在项目密钥里，任何接口都读不到。升级之前版本里的 secret 默认值在升级时搬成了项目密钥。
 * 已移除的顶层字段（便签 `sticky_notes`，ADR 0028）：读出时认得并丢掉；保存时空数组接受并丢掉（新版本里没有它），
 * 有内容的被拒绝，错误信息写明有几条、怎么办。
 */

/**
 * 保存的文档里节点写的超时、排队超时、重试次数不合格的说明（每个这样的节点和字段一句，写明是哪个节点、字段、范围、实际的值，
 * #476、#559、#576）：超过上限的、0、负数、小数、字符串……都是同一种说明，不只说「文档不符合 schema」。
 */
function timeoutMessages(nodes: unknown): string[] {
	if (!Array.isArray(nodes)) return [];
	return nodes.flatMap((n: unknown) => {
		if (typeof n !== "object" || n === null || !("kind" in n) || n.kind !== "package") return [];
		const id = "id" in n && typeof n.id === "string" ? n.id : "?";
		const name = "display_name" in n && typeof n.display_name === "string" ? n.display_name : "";
		const label = name ? `${name}（${id}）` : id;
		const timeout = "timeout" in n ? n.timeout : undefined;
		const queueTimeout = "queue_timeout" in n ? n.queue_timeout : undefined;
		const retries = "retries" in n ? n.retries : undefined;
		return [
			...(timeout !== undefined && !isNodeTimeout(timeout)
				? [nodeTimeoutMessage(label, timeout)]
				: []),
			...(queueTimeout !== undefined && !isQueueTimeout(queueTimeout)
				? [queueTimeoutMessage(label, queueTimeout)]
				: []),
			...(retries !== undefined && !isNodeRetries(retries)
				? [nodeRetriesMessage(label, retries)]
				: []),
		];
	});
}

/**
 * 保存的文档不合法时的说明：含已移除种类的节点，或已移除的顶层字段（便签）里有内容时，写明是哪些、怎么办（ADR 0028）；
 * 节点写的超时、排队超时不合格（超过上限、0、负数、小数、字符串……）时写明是哪个节点、字段、范围和实际的值（#476、#559、#576）。
 */
function invalidDocumentMessage(body: object): string {
	const document = "document" in body ? body.document : undefined;
	const fields = removedFieldsWithContent(document);
	const nodes =
		typeof document === "object" && document !== null && "nodes" in document
			? document.nodes
			: undefined;
	const removed = removedNodesIn({
		nodes: (Array.isArray(nodes) ? nodes : []).flatMap((n: unknown) =>
			typeof n === "object" &&
			n !== null &&
			"id" in n &&
			typeof n.id === "string" &&
			"kind" in n &&
			typeof n.kind === "string"
				? [{ id: n.id, kind: n.kind }]
				: [],
		),
	});
	const messages = [
		...(removed.length > 0 ? [removedNodesMessage(removed)] : []),
		...(fields.length > 0 ? [removedFieldsMessage(fields)] : []),
		...timeoutMessages(nodes),
	];
	return messages.length > 0
		? messages.join("。")
		: "document does not match the orchestration schema";
}

/**
 * 运行通知的触发条件（GLOSSARY「运行通知」）：仅失败、失败和取消。运行通知是兜底，成功的运行不发；不想发就把机器人设成
 * null。曾经有的「总是」（`always`，成功、失败、取消都发）已经去掉（#446）：升级时存量的「总是」改成了失败和取消，
 * 保存设置时再写它会被拒绝（{@link runNotificationTriggerRemovedMessage}）。
 */
export const RunNotificationTrigger = z.enum(["failed", "failed_or_cancelled"]);

/** 保存运行通知设置时还写着已经去掉的触发条件 `always`：写明它没了、现在可以填什么。 */
export const runNotificationTriggerRemovedMessage =
	"运行通知的触发条件 always（总是）已经去掉：运行通知只在失败或取消时发。现在可以填 failed（仅失败）或 failed_or_cancelled（失败和取消）；不想发就把 bot 设成 null。";

/** 卡片标题和附加说明的长度上限（字符数）。 */
export const RUN_NOTIFICATION_TITLE_MAX = 200;
export const RUN_NOTIFICATION_NOTE_MAX = 4000;

/**
 * 场景的运行通知设置（GLOSSARY「运行通知」，ADR 0020）：和名称、说明一样是场景自己的设置，不属于场景版本，
 * 通过更新场景的接口修改，立即生效；运行结束时读取场景当前的设置。
 */
export const RunNotificationSettings = z.object({
	/** 发给哪个飞书机器人（名称）；null 即关闭。机器人可能已被删除，运行结束时记为「未发送」。 */
	bot: z.string().nullable(),
	trigger: RunNotificationTrigger,
	/** 卡片标题；空字符串时用场景名。 */
	title: z.string(),
	/** 附加说明（Markdown，可以 @ 人），放在卡片正文的最前面；空字符串即没有。 */
	note: z.string(),
});

/** 更新运行通知设置的请求：只写要修改的项，其余保持不变。 */
export const RunNotificationChanges = z
	.strictObject({
		/** 发给哪个飞书机器人（名称）；null 关闭运行通知。 */
		bot: FeishuBotName.nullable().optional(),
		/** 什么情况下发：failed 仅失败，failed_or_cancelled 失败和取消。`always` 已去掉：成功的运行不再发运行通知。 */
		trigger: RunNotificationTrigger.optional(),
		/** 卡片标题；空字符串用场景名。 */
		title: z.string().trim().max(RUN_NOTIFICATION_TITLE_MAX).optional(),
		/** 附加说明（Markdown，可以 @ 人），放在卡片正文的最前面；空字符串即没有。 */
		note: z.string().trim().max(RUN_NOTIFICATION_NOTE_MAX).optional(),
	})
	.refine((c) => Object.values(c).some((v) => v !== undefined), "没有要修改的运行通知设置");

/** 关注项最多几个，失效的项也占名额。 */
export const FOCUS_ITEMS_MAX = 8;
/** 关注项的名字（场景作者起的）的长度上限（Unicode 字符数）。 */
export const FOCUS_ITEM_TITLE_MAX = 40;

/**
 * 请求里的一个关注项（GLOSSARY「关注项」）：来源节点的 ID，和图表的标题（按标题引用，节点包元信息不给图表加 ID），
 * 以及场景作者起的名字：不写、或者去掉首尾空白后为空，都是没起名，显示时用图表标题。名字只能写一行。
 */
export const FocusItemInput = z.strictObject({
	/** 来源节点的 ID。 */
	node_id: z.string().min(1),
	/** 图表的标题（节点类型在元信息里声明的）。 */
	chart: z.string().min(1),
	/** 场景作者起的名字；不写即没起名，显示时用图表标题。 */
	title: optionalLine(FOCUS_ITEM_TITLE_MAX),
});

const focusItemBase = {
	node_id: z.string(),
	chart: z.string(),
	/** 场景作者起的名字；没起名时没有这个字段，显示时用 `chart`。 */
	title: z.string().optional(),
};

/**
 * 关注项和场景最新版本的对照（`status`）：
 *
 * - `ok`：节点在最新版本里，它锁定的节点包版本声明了这张图表（含平台为没被图表引用的指标生成的默认图表），带这张图表的类型 `chart_type`。
 * - `node_missing`：节点不在最新版本里。`last_version` 是包含它的最后一个版本号；没有任何版本包含它时为 null
 *   （复制场景时带过来的关注项）。运行绑定在这个版本及更早的版本时，这一项照常显示。
 * - `chart_missing`：节点还在，但它锁定的节点包版本没有这张图表（图表改了标题、节点类型换了，或者节点已不是包节点）。
 *
 * 失效的项（后两种）保留在列表里，也占名额。
 */
export const FocusItemView = z.discriminatedUnion("status", [
	z.object({
		...focusItemBase,
		status: z.literal("ok"),
		/** 图表在最新版本里声明的类型（`stat` 是数值卡，显示成数值，其余照声明画）。 */
		chart_type: ChartDeclaration.shape.type,
	}),
	z.object({
		...focusItemBase,
		status: z.literal("node_missing"),
		last_version: z.number().int().nullable(),
	}),
	z.object({ ...focusItemBase, status: z.literal("chart_missing") }),
]);

/** 关注项最后一次修改：谁、什么时候（控制面时间）、一句话说明改了什么（控制面比较新旧列表生成）。 */
export const FocusEditView = z.object({
	/** 修改人的名字。 */
	updated_by: z.string(),
	updated_at: Timestamp,
	/** 例如「添加了「TPS」」「把「下单延迟」移到第 6 位」「撤销了移除「TPS」」「复制自「撮合浸泡」」。 */
	summary: z.string(),
});

/** 场景的基本信息：场景列表和场景视图共用，不含需要对照最新版本才能得出的内容。 */
export const OrchestrationBase = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string(),
	/** 最新版本号；0 表示还没有保存过版本。 */
	head_version: z.number().int(),
	created_at: Timestamp,
	/** 归档时间；没有归档时为 null。 */
	archived_at: Timestamp.nullable(),
	/**
	 * 建它的会话（#495）：会话令牌新建或复制出来的场景（例如联调副本）记着它，别的为 null。场景列表的 `session_id` 按它筛；
	 * 命令行连旧控制面时（不认那个参数）也按它在本地再筛一遍。
	 */
	session_id: z.uuid().nullable(),
	/** 运行结束时发给飞书机器人的通知设置（`bot` 为 null 即关闭）。 */
	run_notification: RunNotificationSettings,
});

export const OrchestrationView = z.object({
	...OrchestrationBase.shape,
	/**
	 * 场景所在的项目（标识，#499）：按场景 ID 打开的页面（编排画布、版本历史）据此知道它属于哪个项目，旧地址据此跳到它的项目。
	 * 场景列表不带这个字段（列表本来就在项目下）。
	 */
	project: z.string(),
	/**
	 * 正在改这个场景的会话（#495）：没有结束、而且能写这个场景的会话（场景是它建的，或者在它的勾选里），最近活动在前。
	 * 由控制面从库里算，不看请求里的任何东西。场景列表不带这个字段。
	 */
	editing_sessions: z.array(SessionRef),
	/** 关注项，按作者设定的顺序；每项带它在最新版本里的状态。场景列表不带这个字段。 */
	focus_items: z.array(FocusItemView),
	/** 关注项最后一次修改；从没改过（也没有复制过关注项）时为 null。 */
	focus_edit: FocusEditView.nullable(),
});

/** 编辑起点：最新版本；还没有版本时是只含入口节点的初始文档（number 为 0，作者与时间为 null）。 */
export const OrchestrationHeadView = z.object({
	orchestration_id: z.string(),
	number: z.number().int(),
	/** 保存这个版本的人的名字；还没有版本时为 null。 */
	author: z.string().nullable(),
	/** 经哪个 AI 编程助手保存；没有版本或没有经助手时为 null。 */
	author_via: z.string().nullable(),
	/** 最新版本经哪个会话保存（会话令牌保存的，#495）；没有版本、不是会话保存的没有这个字段。 */
	session: SessionRef.optional(),
	created_at: Timestamp.nullable(),
	document: StoredOrchestrationDocumentView,
});

export const VersionSummaryView = z.object({
	number: z.number().int(),
	/** 保存这个版本的人的名字。 */
	author: z.string(),
	/** 经哪个 AI 编程助手保存（请求头 `x-sfly-client` 里的 `agent/<名称>`）；没有时为 null。只是标注，不是鉴权。 */
	author_via: z.string().nullable(),
	/** 经哪个会话保存（会话令牌保存的，#547）；不是会话保存的没有这个字段。 */
	session: SessionRef.optional(),
	created_at: Timestamp,
});

/** 一个场景版本的完整内容。 */
export const OrchestrationVersionView = z.object({
	id: z.string(),
	orchestration_id: z.string(),
	number: z.number().int(),
	/** 保存这个版本的人的名字。 */
	author: z.string(),
	author_via: z.string().nullable(),
	/** 经哪个会话保存（会话令牌保存的，#547）；不是会话保存的没有这个字段。 */
	session: SessionRef.optional(),
	created_at: Timestamp,
	document: StoredOrchestrationDocumentView,
});

/**
 * 保存时返回的静态检查警告（@sfly/orchestration 的 documentWarnings）；只提示，不阻止保存。
 * 注释框的警告带 `annotation_id`，指出是哪个注释框；它们也不阻断触发。
 */
export const DocumentWarningView = z.object({
	code: z.string(),
	message: z.string(),
	node_id: z.string().optional(),
	/** 警告所指的字段：包节点的输入、子流程参数、入口参数（`secret_ref_unknown` 是参数名）、节点配置的字段。 */
	input: z.string().optional(),
	annotation_id: z.string().optional(),
	/**
	 * 同一个节点（或注释框）上可能有两条同种警告时，具体是哪一个：引用的警告是引用的路径，注释框指向成员的警告是
	 * `nodes/<节点 ID>` 或 `subflows/<子流程入口节点 ID>`，连线的警告是 `起点->终点:种类`，停止子流程节点的警告是它要停的子流程入口 ID，
	 * 会失效的运行预设是预设的名称。用来认出「同一条警告」（见 CheckedWarningView），界面上不显示。
	 */
	target: z.string().optional(),
});

/**
 * 检查时的一条警告（#424）：和保存时的一样，再加一个标记——改动之前（最新版本里）是不是就有。
 * 「同一条」按警告的种类（`code`）加它指向的对象（`node_id`、`input`、`annotation_id`、`target`）判断，不看文字：
 * 同一种警告指向另一个节点算新的；同一个对象上同一种警告有几条，最新版本里有几条就有几条算已有（按出现的顺序）。
 * 会失效的运行预设（`preset_invalidated`）说的就是这次改动，总是新的；场景还没有版本时全部是新的。
 */
export const CheckedWarningView = DocumentWarningView.extend({
	/** true：改动之前就有，不是这次改动带进来的（`sfly scenario check` 的退出码和 `push --strict` 不看它）。 */
	existing: z.boolean(),
});

export const SavedVersionView = z.object({
	...OrchestrationVersionView.shape,
	/** 保存时的静态检查警告：只提示，不阻止保存。 */
	warnings: z.array(DocumentWarningView),
});

/**
 * 复制场景的响应（#576）：新场景，加上第 1 版的警告，和保存、恢复版本的响应里的 `warnings` 同一套。复制把源场景最新版本的
 * 文档原样写成新场景的第 1 版，不过保存时的检查：升级前保存的版本里超限的超时、排队超时照样复制，问题在这里带出来。
 * 源场景还没有版本（`head_version` 为 0）时为空。
 */
export const CopiedOrchestrationView = z.object({
	...OrchestrationView.shape,
	warnings: z.array(DocumentWarningView),
});

/** 一项字段的变化：`path` 例如 `default_agent`、`packages.http`、`inputs.url`、`params.env`；前后值不存在时没有这个字段。 */
export const FieldChangeView = z.object({
	path: z.string(),
	/**
	 * 哪一种字段（@sfly/orchestration 的 `FieldKind`，#714）：`name` 单行的名字（显示名称、子流程名称、注释框标题）、`text` 多行的正文
	 * （备注）、`input` 包节点的输入值、`param_mapping` 传给子流程的参数、`package_version` 锁定的节点包版本、`param` 整条入口参数声明、
	 * `param_item` 入口参数声明的一项、`agent`、`seconds`（超时）、`members`（注释框的成员）、`color`、`other`。按它决定怎么显示，
	 * 不从 `path` 猜：包名、输入键是起的名字，可以和结构上的键同名。
	 */
	kind: z.enum([
		"name",
		"text",
		"input",
		"param_mapping",
		"package_version",
		"param",
		"param_item",
		"agent",
		"seconds",
		"members",
		"color",
		"other",
	]),
	/** 动态的键：输入键、子流程的参数名、包名、入口参数名（`input`、`param_mapping`、`package_version`、`param`、`param_item` 有）。 */
	key: z.string().optional(),
	/** `param_item` 改的是入口参数声明的哪一项（`description`、`default`……）。 */
	item: z.string().optional(),
	/** 改之前的值；之前没有这一项（新加的输入、参数、包）时没有这个字段。 */
	before: z.unknown().optional(),
	/** 改之后的值；之后没有这一项（删掉的输入、参数、包）时没有这个字段。 */
	after: z.unknown().optional(),
});

/** 差异里的一个节点：ID、种类，有显示名称时带上（子流程入口节点是子流程名称）。 */
export const DiffNodeView = z.object({
	id: z.string(),
	kind: z.string(),
	display_name: z.string().optional(),
});

const DiffEdgeView = z.object({ from: z.string(), to: z.string(), kind: z.string() });
const DiffAnnotationView = z.object({ id: z.string(), title: z.string() });
const withChanges = <T extends z.ZodRawShape>(ref: z.ZodObject<T>) =>
	ref.extend({ changes: z.array(FieldChangeView) });

/**
 * 两份场景文档的差异（@sfly/orchestration 的 diffDocuments，前端的版本对比用的是同一个函数）：只列出差异，不做合并。
 * 节点、注释框按 ID 对应，连线按（起点、终点、种类）对应。`moved` 是两边都有、只是位置变了的节点。
 * secret 参数只有 `secret_ref`（密钥名），没有 `default`，读取不打码；它引用的密钥换了，差异里是 `params.<参数>.secret_ref`。
 */
export const DocumentDiffView = z.object({
	/** 场景级设置：默认 Agent（`default_agent`）、锁定的节点包版本（`packages.<包名>`）。 */
	settings: z.array(FieldChangeView),
	/** 改动的节点逐项列出字段：包节点的输入是 `inputs.<名>`，入口和子流程入口的参数是 `params.<参数名>`。 */
	nodes: z.object({
		added: z.array(DiffNodeView),
		removed: z.array(DiffNodeView),
		changed: z.array(withChanges(DiffNodeView)),
	}),
	edges: z.object({ added: z.array(DiffEdgeView), removed: z.array(DiffEdgeView) }),
	moved: z.array(z.string()),
	annotations: z.object({
		added: z.array(DiffAnnotationView),
		removed: z.array(DiffAnnotationView),
		changed: z.array(withChanges(DiffAnnotationView)),
	}),
});

/** 检查的结果：带标记的警告，和保存之后相对最新版本的差异。保存带 `strict` 被拒绝时，错误的 details 也是它。 */
export const VersionCheckView = z.object({
	/** 和保存时相同的警告，每条带 `existing`。 */
	warnings: z.array(CheckedWarningView),
	/** 保存之后相对最新版本（还没有版本时是初始文档）的差异。 */
	diff: DocumentDiffView,
});

/**
 * 保存场景版本时，secret 参数的默认值引用了项目里没有的密钥（`saveVersion` 的 `warnings`，每个这样的参数一条，`node_id` 是入口节点或
 * 子流程入口节点，`input` 是参数名）：只提醒，不阻止保存（密钥可以之后再设）；触发前的预检里同一个 `code` 是阻断项。
 */
export const SECRET_REF_UNKNOWN = "secret_ref_unknown";

/**
 * 400 `secret_param_default` 的 details 里的一项（#503，ADR 0034）：保存的文档里这个入口参数（`node_id` 是入口节点或子流程入口节点的 ID）
 * 的写法不对。`reason`：
 *
 * - `secret_default`：secret 参数写了 `default`。secret 参数的默认值只能引用项目密钥（`secret_ref`）。
 * - `ref_not_secret`：普通参数写了 `secret_ref`。
 * - `ref_invalid_name`：`secret_ref` 不是合规则的密钥名。
 */
export const SecretDefaultProblem = z.object({
	node_id: z.string(),
	param: z.string(),
	reason: z.enum(["secret_default", "ref_not_secret", "ref_invalid_name"]),
});

/** 409 `version_conflict` 的 details：别人在 base_version 之后先保存了新版本（还没有版本时 head 为 null）。 */
export const VersionConflictDetails = z.object({
	base_version: z.number().int(),
	head: VersionSummaryView.nullable(),
});

const RunStatus = z.enum(["running", "success", "failed", "cancelled"]);

/** 节点在一次运行中的状态：任务状态，加上还没有任务记录时的 pending。 */
const NodeRunStatus = z.enum([
	"pending",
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

/** 缩略图用的结构：最新版本（没有版本时是只含入口节点的初始文档）的节点与连线，不含参数与布局。 */
export const OrchestrationStructure = z.object({
	nodes: z.array(
		z.object({
			id: z.string(),
			kind: z.enum(STORED_NODE_KINDS),
		}),
	),
	edges: z.array(
		z.object({ from: z.string(), to: z.string(), kind: z.enum(["chain", "dispatch"]) }),
	),
});

/** 场景引用的 Agent；unknown：还没有注册过（从没连接过控制面）。 */
export const ReferencedAgent = z.object({
	name: z.string(),
	/** 场景的默认 Agent。 */
	default: z.boolean(),
	status: z.enum(["online", "offline", "unknown"]),
});

/** 运行前检查里引用的 Agent：在线的 Agent 正在准备环境时，带上开始准备的控制面时间。 */
export const PreflightAgent = ReferencedAgent.extend({
	/** 这次连接发出 Welcome 的控制面时间；已准备好、不在线或没有注册过时为 null（任务派发要等 Agent 准备好）。 */
	preparing_since: Timestamp.nullable(),
});

export const LastRun = z.object({
	id: z.string(),
	status: RunStatus,
	/** 已请求取消、还在等待任务结束与清理（status 仍是 running，界面显示「取消中」）。 */
	cancelling: z.boolean(),
	/** 运行绑定的场景版本号。 */
	version: z.number().int(),
	/** 触发人的名字。 */
	triggered_by: z.string(),
	started_at: Timestamp,
	ended_at: Timestamp.nullable(),
	/**
	 * 节点 ID → 状态（重试或子流程有多个实例时取最新的一条任务）；最新版本里还没有任务记录的节点为 pending。
	 * 运行绑定的可能是旧版本，所以也可能含最新版本里已经没有的节点。
	 */
	node_states: z.record(z.string(), NodeRunStatus),
});

/** 场景列表里的一项（场景卡片与表格所需的全部数据）。 */
export const OrchestrationSummary = z.object({
	...OrchestrationBase.shape,
	/** 最近一次保存版本的时间；没有版本时为新建时间。 */
	updated_at: Timestamp,
	/** 最新版本的节点数（含入口节点）。 */
	node_count: z.number().int(),
	/** 最新版本的子流程数。 */
	subflow_count: z.number().int(),
	structure: OrchestrationStructure,
	default_agent: z.string().nullable(),
	/** 默认 Agent 在前，其余按名称排序。 */
	agents: z.array(ReferencedAgent),
	/** 最近一次运行；从没运行过时为 null。 */
	last_run: LastRun.nullable(),
});

/** 场景 id。 */
const IdParams = z.object({ id: z.string().min(1) });
/** 版本号不是整数时与版本不存在一样返回 404（不是 400），所以这里不做数字转换。 */
const VersionParams = z.object({
	/** 场景 id。 */
	id: z.string().min(1),
	/** 版本号，从 1 开始。 */
	number: z.string().min(1),
});
const Name = z.string().trim().min(1);

export const ListOrchestrationsQuery = z.object({
	/** 按名称、说明或引用的 Agent 搜索（不区分大小写的子串）。 */
	q: z.string().trim().optional(),
	/** 最近一次运行的状态。 */
	status: RunStatus.optional(),
	/** 引用了这个 Agent（默认 Agent 或节点另选的 Agent）。 */
	agent: z.string().min(1).optional(),
	/** true：只看已归档的场景；默认只列出没有归档的。 */
	archived: z.stringbool().optional(),
	/** 只列这个会话建的场景（会话令牌新建或复制出来的，#495）。 */
	session_id: z.uuid().optional(),
});

export const orchestrationsApi = {
	/**
	 * 场景列表，按新建时间从新到旧；archived_count 是已归档场景的总数（不受其他筛选影响）。`session_id` 只列这个会话建的场景
	 * （技能找「这个会话的联调副本」用）。
	 */
	list: endpoint({
		method: "GET",
		path: "/projects/:project/orchestrations",
		summary: "列出场景，可按名称、状态、Agent、建它的会话筛选",
		effect: "read",
		resource: { kind: "scenario", target: "collection" },
		client: true,
		key: ["orchestrations", "list"],
		params: ProjectParams,
		query: ListOrchestrationsQuery,
		response: z.object({
			orchestrations: z.array(OrchestrationSummary),
			/** 已归档场景的总数（不受其他筛选影响）。 */
			archived_count: z.number().int(),
		}),
	}),
	/** 单个场景（名称、说明、最新版本号、归档时间、运行通知设置、关注项）。 */
	get: endpoint({
		method: "GET",
		path: "/orchestrations/:id",
		summary: "读一个场景的设置：名称、说明、运行通知、关注项、最新版本号",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "detail"],
		params: IdParams,
		response: OrchestrationView,
	}),
	/** 编辑起点：最新版本的内容（secret 参数的默认值是 `secret_ref`，读取不打码，见文件开头）。 */
	head: endpoint({
		method: "GET",
		path: "/orchestrations/:id/head",
		summary: "读一个场景的最新版本：节点、连线、入口参数（含完整文档）",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "head"],
		params: IdParams,
		response: OrchestrationHeadView,
	}),
	/**
	 * 保存（追加）一个版本，返回 201。base_version 是编辑起点的版本号，
	 * 不是最新版本时返回 409 `version_conflict`（details 见 VersionConflictDetails）。
	 * 请求体不符合契约时用更具体的错误码：缺 base_version 返回 400 `base_version_required`，
	 * 其余（文档不合法、base_version 不是非负整数）返回 400 `invalid_document`；文档里有已移除种类的节点（ADR 0028）时，
	 * 错误信息写明哪些节点、怎么替换。场景文档有大小上限，超过时 400 `invalid_document`。
	 *
	 * **名字过名字的那张表**（#714）：节点的显示名称、子流程的名称、注释框的标题，这次新写的或改了的（和上一个版本里同一个节点、注释框的
	 * 同一项不一样的）不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符，不合格时 400 `invalid_document`，写明是哪一项、第几个
	 * 字符；和上一个版本一样的旧名字照样带过去。检查（`check`）和局部编辑（`edit`）同样。恢复旧版本、复制场景不查。
	 *
	 * **secret 参数不能写 `default`**（#503，ADR 0034）：默认值只能引用项目密钥（`secret_ref`）。secret 参数写了 `default`、普通参数写了
	 * `secret_ref`、密钥名不合规则时返回 400 `secret_param_default`，什么都不保存，details 是 SecretDefaultProblem 的列表。
	 * 先检查 base_version：编辑起点过期时照常返回 409。
	 *
	 * 响应里的 `warnings` 只提示，不阻止保存。除了文档本身的静态检查，原来可用、对照新版本会失效的运行预设
	 * （GLOSSARY「失效的运行预设」）各有一条，`code` 是 `preset_invalidated`，没有 `node_id`，`message` 写明预设名和原因；
	 * 原来就已失效的预设不重复警告。另有 `secret_ref_unknown`：secret 参数的默认值引用了项目里没有的密钥（触发前的预检里是阻断项）。
	 *
	 * **`invalid_document` 的 details**：zod issue 的格式，`path` 从请求的根算起（`body.document.nodes.0.params.0.name`），请求校验和保存时
	 * 的检查（名字、参数名 `__proto__`）都是这样。局部编辑、恢复、复制里文档是控制面得出的，`path` 从 `document` 起算（#921）。
	 *
	 * **几种问题同时有时先报哪个**（和检查相同，#921）：请求不符合契约的 400 最先；然后依次是 409 `version_conflict`、
	 * 400 `secret_param_default`、400 `invalid_document`（名字、参数名 `__proto__`），最后才是 strict 时的 400 `strict_warnings`。
	 */
	saveVersion: endpoint({
		method: "POST",
		path: "/orchestrations/:id/versions",
		summary: "保存场景的新版本：提交修改后的节点、连线和入口参数（场景文档）",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "save-version"],
		params: IdParams,
		body: z.object({
			/** 场景文档：入口、节点、连线、锁定的节点包版本等（格式见 sfly-platform skill 和 orchestration-document 的 JSON Schema）。 */
			document: OrchestrationDocument,
			/** 编辑起点的版本号（0 是还没有版本）；不是最新版本时 409 `version_conflict`。 */
			base_version: z.number().int().nonnegative(),
			/**
			 * true：这次改动新带进来了警告（改动之前就有的不算，见 CheckedWarningView）时不保存，返回 400 `strict_warnings`，
			 * details 是 VersionCheckView（和检查的响应一样）。在保存的同一个事务里判断。不写时和以前一样，警告不阻止保存。
			 */
			strict: z.boolean().optional(),
		}),
		requestError: ({ body }) =>
			typeof body === "object" && body !== null && Object.hasOwn(body, "base_version")
				? { code: "invalid_document", message: invalidDocumentMessage(body) }
				: {
						code: "base_version_required",
						message: "base_version is required (use 0 for the first version)",
					},
		approvable: "scenario",
		response: orPending(SavedVersionView),
	}),
	/**
	 * 检查一份场景文档，不保存（#424）：返回的错误和警告与用同样的请求体保存时完全一样（同一段校验），
	 * 外加保存之后相对最新版本会改变什么（`diff`）。不产生版本，什么都不写。
	 *
	 * - 错误和保存相同：文档不合法 400 `invalid_document`；secret 参数的写法不对 400 `secret_param_default`；
	 *   给了 `base_version` 而它不是最新版本时 409 `version_conflict`。没有给 `base_version` 时对照最新版本检查，不报冲突。
	 *   几种同时有时先报哪个、`invalid_document` 的 `path` 从哪里算起，也和保存相同（见 saveVersion）。
	 * - 200 时 `warnings` 和保存的响应里的 `warnings` 相同（静态检查、会失效的运行预设、引用了不存在的项目密钥），
	 *   每条多一个 `existing`：改动之前就有（见 CheckedWarningView）。
	 * - `diff` 是最新版本（还没有版本时是初始文档）到「保存之后的文档」（补好坐标）的差异。
	 *
	 * 用 POST 是因为请求体是一整份文档；它是只读的。
	 */
	check: endpoint({
		method: "POST",
		path: "/orchestrations/:id/check",
		summary: "检查一份场景文档：返回保存时会有的错误和警告、和最新版本的差异，不保存",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "check"],
		params: IdParams,
		body: z.object({
			/** 要检查的场景文档，和保存时一样。 */
			document: OrchestrationDocument,
			/** 编辑起点的版本号；给了且不是最新版本时 409 `version_conflict`，不给时对照最新版本。 */
			base_version: z.number().int().nonnegative().optional(),
		}),
		requestError: ({ body }) => ({
			code: "invalid_document",
			message:
				typeof body === "object" && body !== null
					? invalidDocumentMessage(body)
					: "document does not match the orchestration schema",
		}),
		response: VersionCheckView,
	}),
	/**
	 * 对比一个场景的两个版本（#424）：从版本 a 到版本 b 的差异，结构见 DocumentDiffView。a、b 可以相同（空差异），
	 * 也可以 a 比 b 新（差异反过来）。版本不存在或不是整数时 404。
	 */
	versionDiff: endpoint({
		method: "GET",
		path: "/orchestrations/:id/versions/:a/diff/:b",
		summary: "对比一个场景的两个版本：新增、删除、改动的节点和连线，改动字段的前后值",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "version-diff"],
		params: z.object({
			/** 场景 id。 */
			id: z.string().min(1),
			/** 对比的起点版本号。 */
			a: z.string().min(1),
			/** 对比的终点版本号。 */
			b: z.string().min(1),
		}),
		response: z.object({ diff: DocumentDiffView }),
	}),
	/**
	 * 对场景做一组局部编辑（#470），存成一个新版本，返回 201：和保存相同的响应，再加上这组操作造成的差异（`diff`，相对 base_version）。
	 * 操作见 @sfly/schema 的 EditOperation：加节点、删节点、连线、断开、改一个节点的字段，
	 * 由控制面按顺序作用在最新版本上，用的是画布的编辑函数（@sfly/orchestration 的 applyEditOperations）。
	 *
	 * 要么全部生效，要么都不生效：
	 * - 有一个操作不合法时 400 `invalid_operation`，details 是 EditOperationProblem（第几个、为什么，以及相近的节点 ID、
	 *   缺的必填输入和类型、连线两端的节点这些线索）；
	 * - base_version 不是最新版本时 409 `version_conflict`（和保存一样，details 见 VersionConflictDetails）；
	 *   缺 base_version 时 400 `base_version_required`；
	 * - 编辑之后的文档不合法时 400 `invalid_document`（例如最新版本里还有已移除种类的节点），
	 *   secret 参数的写法不对时 400 `secret_param_default`，和保存一样；
	 * - 场景文档有大小上限，超过时 400 `invalid_document`。
	 *
	 * 之后的检查和保存完全一样：`warnings` 和保存时相同，每条带 `existing`（改动之前就有，见 CheckedWarningView），
	 * 新节点没有坐标时按整理布局补上（接在节点后面的放在它右侧一列，和画布一样）。
	 * 这组操作的结果和最新版本相同时（例如把字段改成原来的值；同一组里先加再删、加的时候没有把后面的节点挪开。插在两个节点中间的话，插入时往右挪的节点删掉后不挪回来，是改动；接在链尾再删没有改动）不存出新版本：返回 200、当前版本，
	 * `unchanged` 为 true，`diff` 为空。（整份文档原样保存仍会存出新版本，那是保存接口的既有行为。）
	 * 只检查不保存用 checkEdits。
	 */
	edit: endpoint({
		method: "POST",
		path: "/orchestrations/:id/edits",
		summary: "对场景做一组局部编辑（增删节点和连线、改节点的字段），保存成新版本",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "edit"],
		params: IdParams,
		body: z.object({
			/** 编辑起点的版本号；不是最新版本时 409 `version_conflict`。 */
			base_version: z.number().int().nonnegative(),
			/** 按顺序作用的操作，1 到 EDIT_OPERATIONS_MAX 个。 */
			operations: EditOperations,
		}),
		requestError: ({ body }) =>
			typeof body === "object" && body !== null && !Object.hasOwn(body, "base_version")
				? {
						code: "base_version_required",
						message: "base_version is required (use 0 for the first version)",
					}
				: undefined,
		approvable: "scenario",
		response: orPending(
			SavedVersionView.extend({
				/** 和保存时相同的警告，每条带 `existing`：改动之前（base_version 里）就有（见 CheckedWarningView）。 */
				warnings: z.array(CheckedWarningView),
				/** 这组操作造成的差异：从 base_version 到新版本。 */
				diff: DocumentDiffView,
				/** true：这组操作没有改动，没有存出新版本，返回的是当前版本（状态码 200）；存出了新版本时没有这个字段。 */
				unchanged: z.literal(true).optional(),
			}),
		),
	}),
	/**
	 * 检查一组局部编辑，不保存（#470）：和 edit 走同一段代码，返回同样的错误；200 时是 VersionCheckView：
	 * `warnings` 和真正保存时一样（每条带 `existing`），`diff` 是这组操作会造成的差异。不产生版本，什么都不写。
	 * 没有给 base_version 时对照最新版本，不报冲突。
	 */
	checkEdits: endpoint({
		method: "POST",
		path: "/orchestrations/:id/edits/check",
		summary: "检查一组局部编辑：返回保存时会有的错误、警告和这组操作造成的差异，不保存",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "check-edits"],
		params: IdParams,
		body: z.object({
			/** 编辑起点的版本号；给了且不是最新版本时 409 `version_conflict`，不给时对照最新版本。 */
			base_version: z.number().int().nonnegative().optional(),
			/** 按顺序作用的操作，1 到 EDIT_OPERATIONS_MAX 个。 */
			operations: EditOperations,
		}),
		response: VersionCheckView,
	}),
	/** 版本历史：按版本号从新到旧列出版本号、作者和时间。 */
	versions: endpoint({
		method: "GET",
		path: "/orchestrations/:id/versions",
		summary: "列出一个场景的全部版本（作者、保存时间）",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "versions"],
		params: IdParams,
		response: z.object({
			/** 全部版本（不含文档），按版本号从新到旧。 */
			versions: z.array(VersionSummaryView),
		}),
	}),
	/** 某个版本的完整内容（版本不可变；secret 参数的默认值是 `secret_ref`，读取不打码，见文件开头）。 */
	version: endpoint({
		method: "GET",
		path: "/orchestrations/:id/versions/:number",
		summary: "读一个场景的某个历史版本（含完整文档）",
		effect: "read",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "version"],
		params: VersionParams,
		response: OrchestrationVersionView,
	}),
	/**
	 * 恢复历史版本：用它的内容追加一个新版本（不改写历史），返回 201 与保存相同的响应。
	 * 恢复不检查编辑起点：恢复后其他人基于旧版本的保存会得到 409。
	 * 恢复也不过保存时的检查：升级前保存的版本里超限的超时、排队超时、重试次数照样恢复（#576），响应的 `warnings` 里每个这样的字段一条
	 * （`timeout_out_of_range`、`queue_timeout_out_of_range`、`retries_out_of_range`）；要保存任何改动之前先把它们改成合格的值。
	 * 例外是入口参数叫 `__proto__` 的版本（升级前保存的）：新版本不允许这个名字，不恢复，400 `invalid_document`。
	 * 场景文档有大小上限，超过时 400 `invalid_document`。版本冲突时 409 `version_conflict`（没有 details）。
	 */
	restoreVersion: endpoint({
		method: "POST",
		path: "/orchestrations/:id/versions/:number/restore",
		summary: "用一个历史版本的内容保存出新版本",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "restore-version"],
		params: VersionParams,
		approvable: "scenario",
		response: orPending(SavedVersionView),
	}),
	/**
	 * 新建场景（自带入口节点：还没有版本时编辑起点是只含入口节点的初始文档）。会话令牌新建的场景属于这个会话（#495）：
	 * 会话能改它、能归档它，场景列表可以按 `session_id` 找到它。
	 * 名称要过名字的那张表（#714，和令牌的名称同一个判断：不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符）：
	 * 不合格时 400 `invalid_request`，写明第几个字符、哪个码位。
	 */
	create: endpoint({
		method: "POST",
		path: "/projects/:project/orchestrations",
		summary: "新建一个场景",
		effect: "write",
		resource: { kind: "scenario", target: "collection" },
		client: true,
		key: ["orchestrations", "create"],
		params: ProjectParams,
		body: z.strictObject({
			/** 场景名称。 */
			name: Name,
			/** 场景说明（可以是空的）。 */
			description: z.string().default(""),
		}),
		response: OrchestrationView,
	}),
	/**
	 * 修改名称、说明、运行通知设置和关注项；不产生新的场景版本，立即生效。
	 *
	 * `focus_items` 是整份替换：给了就用它代替现在的列表（空数组即清空），按列表顺序保存；同时修改时后写的生效，
	 * 不做乐观锁。不合格时返回 400，列表不变：
	 *
	 * - `focus_items_limit`：超过 {@link FOCUS_ITEMS_MAX} 项。已经失效的项也算在内。
	 * - `focus_item_duplicate`：同一个 `(node_id, chart)` 出现了不止一次。
	 * - `focus_item_unknown_chart`：新加入的项引用了最新版本里没有的节点，或者这个节点锁定的节点包版本没有这张图表。
	 *   已经在列表里、后来失效的项允许原样保留（排序、改名都可以）；移除之后再加回去算新加入的。例外是撤销：
	 *   写回上一次修改之前的列表（界面上的「撤销」就是这样做的）算撤销，整份不再检查，所以移除一个已经失效的项之后
	 *   也能撤销回去。撤销之后没有可以再撤销的列表。
	 *
	 * 控制面比较新旧列表，记下最后一次修改（响应里的 `focus_edit`）；写入和现在一样的列表不算修改。
	 *
	 * 新名称和新建时一样过名字的那张表（#714），只在改了名字时查：带着和现在一样的旧名字照样能改别的项。不合格时 400 `invalid_request`。
	 */
	update: endpoint({
		method: "PATCH",
		path: "/orchestrations/:id",
		summary: "修改场景的名称、说明、运行通知和关注项",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "update"],
		params: IdParams,
		body: z
			.strictObject({
				/** 新名称。 */
				name: Name.optional(),
				/** 新说明。 */
				description: z.string().optional(),
				/** 运行通知设置，只写要改的项。 */
				run_notification: RunNotificationChanges.optional(),
				/** 关注项：整份替换（空数组即清空）。 */
				focus_items: z.array(FocusItemInput).optional(),
			})
			.refine((b) => Object.values(b).some((v) => v !== undefined), "没有要修改的字段"),
		// 手里留着旧 JSON 的人还会写已经去掉的 trigger: "always"：写明它没了、现在可以填什么（仍是 400 `invalid_request`）。
		requestError: ({ body }) => {
			const settings =
				typeof body === "object" && body !== null && "run_notification" in body
					? body.run_notification
					: undefined;
			return typeof settings === "object" &&
				settings !== null &&
				"trigger" in settings &&
				settings.trigger === "always"
				? { code: "invalid_request", message: runNotificationTriggerRemovedMessage }
				: undefined;
		},
		approvable: "scenario",
		response: orPending(
			OrchestrationView.extend({
				/**
				 * 修改以后的运行通知设置的问题，只提示、不阻止保存（#501）：要发给的机器人不是这个项目里登记的时，
				 * 一条 `run_notification_bot_not_registered`。触发前的预检在 `warnings` 里给同一条，不阻断触发。
				 */
				warnings: z.array(z.object({ code: z.string(), message: z.string() })),
			}),
		),
	}),
	/**
	 * 复制场景并取新名字：说明、运行通知设置、运行预设（值和对项目密钥的引用）和关注项（包括已经失效的）一起复制，
	 * 源场景最新版本的内容作为第 1 版。有关注项时，副本的关注项最后修改记为复制的人，说明写「复制自「源场景名」」。
	 * 联调副本也走这个接口。第 1 版是原样复制，不过保存时的检查（升级前保存的版本里超限的超时、排队超时照样复制，#576），
	 * 响应的 `warnings` 是第 1 版的警告，和保存、恢复版本的响应同一套。会话令牌复制出来的副本属于这个会话（#495），和新建的一样。
	 * 运行预设引用的项目密钥在复制的同时被删掉时整个不复制：409 `secret_not_found`，details 是 `{ secrets }`（密钥名），重新复制即可。
	 * 源场景的最新版本里有叫 `__proto__` 的入口参数（升级前保存的）时不复制：400 `invalid_document`（新版本不允许这个名字）。
	 * 新名字和新建时一样过名字的那张表（#714），不合格时 400 `invalid_request`；第 1 版里的节点名字原样带过去，不查。
	 * 场景文档有大小上限，超过时 400 `invalid_document`。版本冲突时 409 `version_conflict`（没有 details）。
	 */
	copy: endpoint({
		method: "POST",
		path: "/orchestrations/:id/copy",
		summary: "复制一个场景",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		creates: "scenario",
		client: true,
		key: ["orchestrations", "copy"],
		params: IdParams,
		body: z.strictObject({ name: Name }),
		response: CopiedOrchestrationView,
	}),
	/** 归档；有运行中的运行时返回 409 run_in_progress。 */
	archive: endpoint({
		method: "POST",
		path: "/orchestrations/:id/archive",
		summary: "归档一个场景",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		removes: true,
		client: true,
		key: ["orchestrations", "archive"],
		params: IdParams,
		response: OrchestrationView,
	}),
	/** 恢复已归档的场景。 */
	unarchive: endpoint({
		method: "POST",
		path: "/orchestrations/:id/unarchive",
		summary: "恢复一个已归档的场景",
		effect: "write",
		resource: { kind: "scenario", target: { params: "id" } },
		client: true,
		key: ["orchestrations", "unarchive"],
		params: IdParams,
		approvable: "scenario",
		response: orPending(OrchestrationView),
	}),
};

export type OrchestrationBase = z.infer<typeof OrchestrationBase>;
export type OrchestrationView = z.infer<typeof OrchestrationView>;
export type CopiedOrchestrationView = z.infer<typeof CopiedOrchestrationView>;
export type FocusItemInput = z.output<typeof FocusItemInput>;
export type FocusItemView = z.infer<typeof FocusItemView>;
export type FocusEditView = z.infer<typeof FocusEditView>;
export type RunNotificationSettings = z.infer<typeof RunNotificationSettings>;
export type RunNotificationChanges = z.infer<typeof RunNotificationChanges>;
export type RunNotificationTrigger = z.infer<typeof RunNotificationTrigger>;
export type OrchestrationSummary = z.infer<typeof OrchestrationSummary>;
export type OrchestrationStructure = z.infer<typeof OrchestrationStructure>;
export type ReferencedAgent = z.infer<typeof ReferencedAgent>;
export type PreflightAgent = z.infer<typeof PreflightAgent>;
export type LastRun = z.infer<typeof LastRun>;
export type LastRunNodeStatus = z.infer<typeof NodeRunStatus>;
export type OrchestrationHeadView = z.infer<typeof OrchestrationHeadView>;
export type VersionSummaryView = z.infer<typeof VersionSummaryView>;
export type DocumentDiffView = z.infer<typeof DocumentDiffView>;
export type CheckedWarningView = z.infer<typeof CheckedWarningView>;
export type VersionCheckView = z.infer<typeof VersionCheckView>;
export type DocumentWarningView = z.infer<typeof DocumentWarningView>;
export type OrchestrationVersionView = z.infer<typeof OrchestrationVersionView>;
export type SavedVersionView = z.infer<typeof SavedVersionView>;
export type VersionConflictDetails = z.infer<typeof VersionConflictDetails>;
export type SecretDefaultProblem = z.infer<typeof SecretDefaultProblem>;
