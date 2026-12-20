import { MAIN_CHAIN_LABEL, SUBFLOW_LABEL } from "@sfly/orchestration";
import {
	ACTION_LIMITS,
	type ActionResult,
	type AnnotationColor,
	type ChartView,
	type CountOnlyPeriod,
	focusChartMissing,
	type LogLineView,
	type NodeStatus,
	type RunNotificationState,
	type RunStatus,
	SCOPE_LABELS,
	type Scope,
	VIA_NAME_PATTERN,
} from "@sfly/schema";
import { member } from "#/lib/member-fields";
import { NODE_STATUS, notRunNote } from "#/lib/node-status";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

/**
 * 界面文案（故事 79：文案集中管理，不引入 i18n 框架；规则见 docs/DESIGN-SYSTEM.md §9「文案」一节）。
 *
 * 这里放多处共用的文字：术语（GLOSSARY.md）、状态文字、导航与页面名、通用操作、通用的加载 / 错误 / 空状态。
 * 页面一次性的说明文字留在组件里；新的共用文字先加到这里再引用，不要在组件里另写一份。
 */

/** 「还没有数据」：`MESSAGE.noData`，关注项的原因句里也用它（FOCUS 写在 MESSAGE 前面）。 */
const MESSAGE_NO_DATA = "还没有数据";

/** 「没有符合条件的X」：筛选之后什么都没有（日志、运行、动作的空状态共用这一个说法）；`MESSAGE.noMatch` 是它。 */
const MESSAGE_NO_MATCH = (what: string) => `没有符合条件的${what}`;

/** 术语（与 GLOSSARY.md 一致；「编排」只作动词）。 */
export const TERM = {
	scenario: "场景",
	run: "运行",
	node: "节点",
	mainChain: MAIN_CHAIN_LABEL,
	subflow: SUBFLOW_LABEL,
	attempt: "尝试",
	agent: "Agent",
	feishuBot: "飞书机器人",
	runNotification: "运行通知",
	runPreset: "运行预设",
	nodePackage: "节点包",
	metric: "指标",
	chart: "图表",
	primaryMetric: "主指标",
	focusItem: "关注项",
	displayName: "显示名称",
	note: "备注",
	annotation: "注释框",
	action: "动作",
	mark: "标记",
	/** 照契约的字段名原样写的英文（GLOSSARY.md「secret 参数」）：参数面板的开关、各处标出一个参数是 secret 的字。 */
	secret: "secret",
} as const;

/**
 * 检查器的页名：页签、页面标题和别处指路的提示（「先在场景设置的「关注项」页移除一项」）引用同一份，改名不会漏。
 * 「场景设置」是不选节点时的检查器，也是版本对比里场景级设置、飞书机器人引用里「运行通知（场景设置）」的名字。
 */
export const INSPECTOR_PAGE = {
	sceneSettings: "场景设置",
	overview: "概况",
	focus: TERM.focusItem,
	params: "参数",
	exec: "执行",
	doc: "说明",
	docWithMetrics: "说明与指标",
} as const;

/** 图表类型：节点包管理页「声明的图表」、场景设置「关注项」页每一项的类型共用。 */
export const CHART_TYPE_LABEL = {
	line: "折线",
	area: "面积",
	bar: "柱状",
	stat: "数值卡",
} as const satisfies Record<ChartView["type"], string>;

/** 节点用 `ctx.progress` 上报的进度：监控的图表工作区、时间线、运行抽屉、画布检查器共用（运行记录表里「进度」是各链进度，不是它）。 */
export const PROGRESS_LABEL = "进度";

/**
 * 节点失败时出错的位置（`error.location`，「模块.函数 第 N 行」）的标签，定义在 `@sfly/schema`（运行通知的卡片也用它）：
 * 画布检查器、运行监控的节点信息和概览的失败区域里，写在失败原因下面。一行摘要的地方（页头、「需要注意」、关注项、控制台「最近结束」）不写。
 */
export { ERROR_LOCATION_LABEL } from "@sfly/schema";

/** 「第 2 次尝试」：节点重试时指明是哪一次（运行监控的尝试页签、画布检查器的动作区共用）。 */
export const attemptLabel = (attempt: number) => `第 ${attempt} 次${TERM.attempt}`;

/** 日志级别的写法：日志列表、级别筛选、运行抽屉的最新日志和关注项的异常原因共用。 */
export const LOG_LEVEL_LABEL: Record<LogLineView["level"], string> = {
	debug: "DEBUG",
	info: "INFO",
	warn: "WARN",
	error: "ERROR",
};

/** 无新数据时「需要注意」里的推测：有点和没有点两种说法共用。 */
const STALE_HINT = "可能是节点卡住了，或者 Agent 的指标上报中断了。";

/** 关注项（GLOSSARY「关注项」）：节点检查器的名额、场景设置的「关注项」页和图表列表共用的文字。 */
export const FOCUS = {
	/** 名额里注明其中有几项已经失效（失效的项也占名额）。「失效」不是「无新数据」（`stale`）。 */
	invalidNote: (invalid: number) => `（含 ${invalid} 项已失效的）`,
	/** 关注项失效的一种原因：节点包的这个版本没有声明这张图表。句子来自 `@sfly/schema` 的 `focusChartMissing`。 */
	chartMissing: focusChartMissing,
	/** 关注项不属于场景版本：节点检查器的图表列表和「关注项」页都要说明这一点。 */
	notVersioned: `${TERM.focusItem}属于${INSPECTOR_PAGE.sceneSettings}，不属于场景版本：改动立即生效，不产生新版本。`,
	/** 有异常的关注项的统称：概览里列出它们的那一段的标题，读数和图表的可访问名称里异常原因的前缀。 */
	attention: "需要注意",
	/** 「1 项需要注意」：控制台运行块的读数区标题旁。 */
	attentionCount: (count: number): string => `${count} 项${FOCUS.attention}`,
	/** 只放得下前几项时，其余的个数（`moreLabel` 加上「关注项」）：控制台运行块读数区的最后一格。 */
	moreItems: (count: number): string => `${moreLabel(count)}${TERM.focusItem}`,
	/** 场景没设关注项时，控制台运行块读数区的最后一格：放不下的是主指标，不是关注项。 */
	morePrimary: (count: number): string => `${moreLabel(count)}${TERM.primaryMetric}`,
	/** 场景设了关注项，但它们所在的节点都不在这次运行的版本里：概览和控制台运行块的读数区共用。 */
	noneInRun: `这次运行里没有可显示的${TERM.focusItem}：场景设置的${TERM.focusItem}所在的节点不在这次运行的版本里。`,
	/** 场景没有设置关注项，显示的是执行中节点的主指标：概览的标题旁和控制台运行块的读数区标题旁共用这一句。 */
	noneSet: `场景没有设置${TERM.focusItem}`,
	/** 运行已经结束、场景没设关注项：概览里这一栏只写这一句（主指标是执行中节点的，结束后不会再有读数）。 */
	endedNoneSet: `运行结束后不再显示执行中节点的${TERM.primaryMetric}。设置${TERM.focusItem}后，这里会显示它们的最终值。`,
	/** 「关注项」页每一项名称输入框的可访问名称：「名称（子单接口（fetch2） · errors）」，写明是哪个节点的哪张图表。 */
	nameField: (node: string, chart: string) => `名称（${node} · ${chart}）`,
	/**
	 * 去场景设置的「关注项」页的入口：设了关注项是「调整关注项」，没设是「设置关注项」；读数读取失败、不知道设没设时
	 * （`null`）只说去哪里。
	 */
	settingsLink: (configured: boolean | null): string =>
		configured === null
			? `打开${INSPECTOR_PAGE.sceneSettings}的「${INSPECTOR_PAGE.focus}」页`
			: `${configured ? "调整" : "设置"}${TERM.focusItem}`,
	/** 概览里最后一段的标题：这次运行里没有进入「需要注意」的 WARN / ERROR。 */
	otherAlerts: "其他警告与错误",
	/** 上面那一段没有内容时的说明。 */
	noOtherAlerts: "没有其他警告与错误",
	/** 画布运行状态检查器不选节点时去运行监控概览看关注项的链接（关注项的读数只在概览里，#819）。 */
	inMonitor: `在运行监控里看${TERM.focusItem}`,
	/** 有异常的关注项排在最前：概览的副标题和场景设置的「关注项」页共用这一句。 */
	anomalyFirst: "有异常的项排在最前",
	/**
	 * 关注项异常原因的短句（关注项自己的两种异常，#807）：读数的脚注、图表卡片和别处的关注项读数都用这几句，
	 * 由 `focus-format.ts` 的 `anomalyText` 按一项的 `anomaly` 选出。
	 */
	staleFor: (ago: string) => `已 ${ago} 无新数据`,
	sourceFailed: "来源节点失败",
	/**
	 * 「需要注意」里每一行的原因，写清是哪个节点、为什么：关注项的两种（无新数据、来源节点失败）一项一行，
	 * 来源节点的两种（WARN / ERROR、重试）一个节点一行（#807）。只用于执行中的节点的是无新数据的两句
	 * （控制面只对开始执行了的节点判断无新数据）：有点时写最后一个点多久前和采样间隔（点不够两个时没有采样间隔），
	 * 一个点都没有时写开始执行了多久。
	 */
	// 节点名（成员写的）、日志和错误信息（节点写的，多行）各自是一段；控制台自己的文字是不插值的字面量，
	// 别的值（时刻、时长、级别）也按一段，在自己的边界上处理（#714）。
	/**
	 * 「压测下单（load）有 3 条 WARN / ERROR，最近一条在 10:58:41：…」：`count` 是这次尝试的 WARN 和 ERROR 合计，`level` 只是
	 * 最近一条的级别，所以只有一条时才写它的级别，不把合计都说成最近一条的级别。
	 */
	nodeLogDetail: (
		node: TextPart[],
		count: number,
		level: string,
		clock: string,
		message: string,
	): TextPart[] => [
		...node,
		fixed` 有 `,
		untrusted(String(count)),
		...(count === 1 ? [fixed` 条 `, untrusted(level)] : [fixed` 条 WARN / ERROR`]),
		fixed`，最近一条在 `,
		untrusted(clock),
		fixed`：`,
		untrusted(message, "text"),
	],
	staleDetail: (node: TextPart[], ago: string, every: string | null): TextPart[] => [
		...node,
		fixed` 仍在执行，但最后一个点在 `,
		untrusted(ago),
		fixed` 前`,
		...(every === null ? [] : [fixed`，采样间隔 `, untrusted(every)]),
		fixed`。`,
		untrusted(STALE_HINT),
	],
	noDataDetail: (node: TextPart[], ago: string): TextPart[] => [
		...node,
		fixed` 已经执行了 `,
		untrusted(ago),
		fixed`，`,
		untrusted(MESSAGE_NO_DATA),
		fixed`。`,
		untrusted(STALE_HINT),
	],
	failedDetail: (node: TextPart[], message: string): TextPart[] => [
		...node,
		...(message ? [fixed` 失败：`, untrusted(message, "text")] : [fixed` 失败。`]),
	],
	/** 「压测下单（load）在重试（第 2 次尝试），上一次尝试失败：…」。 */
	nodeRetryDetail: (node: TextPart[], attempt: number, message: string): TextPart[] => [
		...node,
		fixed` 在重试（第 `,
		untrusted(String(attempt)),
		fixed` 次尝试）`,
		...(message ? [fixed`，上一次尝试失败：`, untrusted(message, "text")] : [fixed`。`]),
	],
	/**
	 * 概览「需要注意」每行右侧直达按钮的文字：同一页里切到「详情」去看（`viewInLabel`）：节点的 WARN / ERROR 看最近那一行日志，
	 * 没有新数据看那个节点的日志，失败和节点的重试看它的尝试。
	 */
	viewLogLine: (level: string) => viewInLabel(MONITOR_VIEW_LABEL.detail, `${level} 那一行`),
	viewNodeLogs: (node: TextPart[]): TextPart[] =>
		viewInParts(MONITOR_VIEW_LABEL.detail, [...node, fixed` 的日志`]),
	viewNodeAttempts: (node: TextPart[]): TextPart[] =>
		viewInParts(MONITOR_VIEW_LABEL.detail, [...node, fixed` 的尝试`]),
	/** 概览最后一段列不下的 WARN / ERROR：其余在「详情」的日志里。 */
	otherAlertsRest: (shown: number) =>
		`最近 ${shown} 条，其余在${MONITOR_VIEW_LABEL.detail}的日志里查看`,
	/** 运行监控页头：概览的关注项读数是什么时候生成的（控制面时间）。 */
	dataUpdated: (clock: string) => `数据更新于 ${clock}`,
} as const;

/**
 * 运行监控概览里的失败区域：第一个失败的节点、第几次尝试和失败原因（`errorHeadline`，最多 4 行，更长的收起），一步去它的尝试和日志；
 * 运行还没结束、已有节点失败时也有。直达按钮的写法和「需要注意」里的相同（{@link FOCUS}）。
 */
export const FAILURE_AREA = {
	/** 标题按运行的状态：失败的运行；还在进行的运行里已有节点失败；取消的运行里也有节点失败。 */
	title: {
		failed: "运行失败",
		running: `有${TERM.node}失败，${TERM.run}还在进行`,
		ended: `有${TERM.node}失败`,
	},
	failedAt: (clock: string) => `${clock} 失败`,
	/** 展开错误信息全文（含堆栈，失败原因那一行太长被收起时也是它）的按钮：展开后写「收起全文」（和时间线的开关一样，读屏不读成「展开全文，已展开」）。 */
	fullMessage: (expanded: boolean) => `${expanded ? ACTION.collapse : ACTION.expand}全文`,
	/** 另有几个节点也失败了：节点名在后面列出。 */
	others: (count: number) => `另有 ${count} 个${TERM.node}也失败了`,
	viewAttempts: (node: TextPart[]) => FOCUS.viewNodeAttempts(node),
	viewLogs: (node: TextPart[]) => FOCUS.viewNodeLogs(node),
} as const;

/** 注释框各字段的名称：检查器的字段错误和版本对比共用。 */
export const ANNOTATION_FIELD_LABEL: Readonly<Record<string, string>> = {
	title: "标题",
	note: TERM.note,
	color: "颜色",
	nodes: "成员节点",
	subflows: "成员子流程",
};

/** 注释框颜色的名称：颜色选择器色块下面的字、版本对比里的写法（ADR 0025）。 */
export const ANNOTATION_COLOR_LABEL: Record<AnnotationColor, string> = {
	gray: "灰",
	blue: "蓝",
	green: "绿",
	yellow: "黄",
	orange: "橙",
	pink: "粉",
};

/** 导航与页面名（侧边栏、面包屑、命令面板、快捷键面板）。 */
export const PAGE = {
	dashboard: "控制台",
	scenarios: "场景编排",
	archivedScenarios: "已归档的场景",
	runs: "运行记录",
	agents: "Agent 管理",
	packages: "节点包管理",
	feishuBots: "飞书机器人",
	tokens: "个人令牌",
	projectTokens: "项目令牌",
	projectSecrets: "项目密钥",
	projectSettings: "项目设置",
	users: "用户",
	system: "系统信息",
	editor: "编排画布",
	monitor: "运行监控",
	versions: "版本历史",
	docs: "开发文档",
} as const;

/** 项目（#499）：项目切换、进不了的项目、一个项目都没有。 */
export const PROJECTS = {
	switcher: "切换项目",
	current: "当前项目",
	noneTitle: "你还没有加入任何项目",
	noneDescription: "请平台管理员或项目管理员把你加进项目，加进来之后刷新这一页就能看到。",
	/** 地址里的项目标识是谁都能写进链接的：按字段表处理（#714）。 */
	noAccessTitle: (project: string): TextPart[] => [
		fixed`进不了项目 `,
		member("project.id", project),
	],
	noAccessDescription:
		"这个项目不存在，或者你不是它的成员。下面是你能进的项目；要进这个项目，请它的项目管理员把你加进来。",
	role: { read_only: "只读", editor: "编辑者", project_admin: "项目管理员" },
	platformAdmin: "平台管理员",
	settings: "项目设置",
	/** 只有「管理」范围才能看的项目页（项目令牌、项目密钥），没有它的人看到的（#1075）。 */
	manageRequiredTitle: (what: string) => `查看和管理${what}要这个项目的「管理」范围`,
	manageRequiredDescription: "请这个项目的项目管理员操作；项目设置里列着成员和各自的角色。",
	create: "建项目",
	rename: "改显示名",
	members: "成员",
	addMember: "加成员",
	disabled: "已停用",
	adminActions: "平台管理员的操作",
	adminActionsIntro:
		"平台管理员在每个项目里都有项目管理员的权限。他不是这个项目的成员时做的写操作，和他的角色不够、靠平台管理员的权限做的写操作，都记在这里，项目里的人都能看。他的角色本来就够的写、所有的读不记。",
} as const;

/**
 * 令牌页（ADR 0029「凭据」，术语见 GLOSSARY「令牌」）。范围的中文名在契约里（`SCOPE_LABELS`），这里是每个范围一句话的说明：
 * 签发时让人知道勾了它能做什么，写法和 ADR 0029 的范围表一致。
 */
export const TOKEN_SCOPE_HELP = {
	read: "查看项目里的一切",
	run: "触发、取消运行",
	edit: "编辑场景、版本和场景设置",
	publish: "发布节点包的正式版本",
	manage: "管理成员、令牌、Agent 和飞书机器人",
} as const satisfies Record<Scope, string>;

export const TOKEN_STATE_LABEL = {
	active: "有效",
	expired: "已过期",
	revoked: "已吊销",
} as const;

/** 签发令牌时的有效期选项：天数（null 是不过期）和文字。控制台默认 90 天：长期有效的令牌要人明确选。 */
export const TOKEN_EXPIRY_OPTIONS = [
	{ value: "30", days: 30, label: "30 天" },
	{ value: "90", days: 90, label: "90 天" },
	{ value: "365", days: 365, label: "1 年" },
	{ value: "never", days: null, label: "不过期" },
] as const;
export const TOKEN_DEFAULT_EXPIRY = "90";

/** 范围之间的分隔：顿号。 */
export const SCOPE_SEPARATOR = "、";

/** 每个范围的中文名，按给的顺序（令牌列表的范围列按范围分段排，换行只在顿号处）。 */
export const scopeLabels = (scopes: readonly string[]): string[] =>
	scopes.map((scope) => SCOPE_LABELS[scope as Scope] ?? scope);

/** 列表里范围的写法：「读、运行、编辑」。 */
export const scopesText = (scopes: readonly string[]): string =>
	scopeLabels(scopes).join(SCOPE_SEPARATOR);

/** 开发文档里被界面引用的页：slug → 页名（docs/guide/pages.json 里的标题，有单测对着它检查）。 */
export const DOC_PAGE = {
	quickstart: "快速开始",
	"install-agent": "安装 Agent",
	publish: "发布",
	"sdk-reference": "开发节点（SDK 参考）",
	"feishu-notify": "飞书通知",
} as const;
export type DocPage = keyof typeof DOC_PAGE;

/** 运行与链实例的状态。 */
export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
	running: "运行中",
	success: "成功",
	failed: "失败",
	cancelled: "已取消",
};

/**
 * 飞书消息的投递结果（GLOSSARY「投递」）：机器人管理页的「最近投递」和运行抽屉里的运行通知都用这两个词，
 * 失败写「投递失败」，不用「发送失败」。
 */
export const DELIVERY = {
	delivered: "已送达",
	failed: "投递失败",
} as const;

/** 运行通知的状态文字（运行抽屉里的一行）。 */
export const RUN_NOTIFICATION_STATUS_LABEL: Record<RunNotificationState["status"], string> = {
	queued: "排队中",
	delivered: DELIVERY.delivered,
	failed: DELIVERY.failed,
	discarded: "已丢弃",
	not_sent: "未发送",
};

/** 登记飞书机器人的说明里两处页面共用的句子：空状态和登记弹窗各自接上自己要补充的话。 */
export const FEISHU_BOT_SETUP = {
	add: "在飞书群里添加「自定义机器人」，把它的 Webhook 地址登记到这里。",
	/** 安全设置的推荐做法（#478）：机器人开「签名校验」，密钥也登记在这里，控制面每次发消息现算时间戳和签名。 */
	signature:
		"安全设置推荐选「签名校验」，把飞书给出的签名密钥也登记到这里：控制面每次发消息都会现算时间戳和签名。",
	/** 登记和设置签名密钥的弹窗里输入框下面的说明。 */
	signatureField:
		"机器人开了「签名校验」时，把飞书给出的那串密钥填在这里。不填就是不开启：发请求时不带时间戳和签名。",
	/** 没有「管理」范围的人看到的：登记、替换、删除、发送测试消息都要它（服务端照样检查）。 */
	manageOnly: "登记、修改机器人和发送测试消息要项目的「管理」范围。",
} as const;

/**
 * Agent 的连接状态：Agent 管理页、控制台、场景列表和检查器的 Agent 选择都写在线、离线；
 * 管理员停用的 Agent 写「已停用」（不是掉线，和「离线」分开说；排队说明里同一个词，`QUEUE_WAIT.disabled`）。
 */
export const AGENT_STATUS_LABEL = { online: "在线", offline: "离线", disabled: "已停用" } as const;

/**
 * Agent 最近一次连接用的凭据的提示（Agent 管理页每台 Agent 的头部，ADR 0029「迁移与过渡」，#492）：
 * `label` 是状态后面的一句话，`hint` 是怎么办。共享令牌是旧的连接方式（GLOSSARY「令牌」），Agent 凭据按台签发。
 */
export const AGENT_AUTH = {
	shared: {
		label: "用共享令牌连接",
		hint: "这个版本起不再接受，请换成这台 Agent 自己的凭据",
	},
	none: {
		label: "没有凭据",
		hint: "这个版本起不再接受，请换成这台 Agent 自己的凭据",
	},
} as const;

/** Agent 管理操作（签发、吊销、停用、恢复）被控制面拒绝（403）时对话框里写的话：页面上的按钮是按打开页面时的范围显示的。 */
export const AGENT_ADMIN = {
	forbidden: "你没有这个项目的「管理」范围（可能刚被调整了角色），刷新页面后按钮会消失。",
	/** 没有「管理」范围的人在页面上看到的、本来叫人去点签发凭据的地方：改成请管理员做。 */
	askAdmin: "请项目管理员为这台 Agent 签发凭据",
} as const;

/**
 * 一台 Agent 的「凭据」弹窗和「停用 / 恢复」确认里的话（Agent 管理页，#492）。凭据原值只显示一次、安装命令不带原值，
 * 吊销、停用会发生什么都写准：和 `docs/guide/install-agent.md` 的「Agent 凭据」「被控制面拒绝」同一套说法。
 */
export const AGENT_CREDENTIAL = {
	state: { active: "有效", revoked: "已吊销" },
	/** 签发之后弹窗里的提示：系统剪贴板页面清不掉；保留复制历史的工具会另外存一份。 */
	clipboardNote:
		"粘贴完之后请再复制点别的内容：系统剪贴板里的这一份，页面清不掉。Windows 的 Win+V、剪贴板管理器这类保留复制历史的工具，还要用它自己的「清空」删掉。",
	install: {
		title: "装到一台新机器上",
		intro:
			"在那台机器上（bash）运行下面这一行命令：它会停下来等你粘贴凭据（粘贴上面复制的原值后回车，输入不显示），然后运行安装脚本。",
		note: "凭据经环境变量 SFLY_TOKEN 传给安装脚本，不放在命令行参数里，所以不会出现在进程列表和 shell 历史里；整条命令在括号里运行，装完之后你的 shell 里不留 SFLY_TOKEN，读不到凭据（比如不是 bash）时不会安装。用 sudo 安装的话，把命令里的 sh 换成 sudo --preserve-env=SFLY_TOKEN sh（sudo 默认不传环境变量）。--name 要和签发凭据的名字一致，不一致控制面拒绝连接。",
	},
	replace: {
		title: "换掉已装好的 Agent 的凭据",
		steps: [
			"打开那台机器上的 agent.env（默认在 ~/.sfly/agent.env；用 sudo 安装的在 root 的家目录下）。",
			"把 SFLY_TOKEN= 那一行的值换成上面复制的凭据（原来没有凭据的 agent.env 里没有这一行，在末尾加一行 SFLY_TOKEN=<凭据>）。",
			"重启 Agent：systemctl --user restart sfly-agent（用 sudo 安装的：sudo systemctl restart sfly-agent）。",
			"确认它连上之后，回到凭据列表吊销旧的。",
		],
	},
	rotate: {
		title: "轮换：换掉一台 Agent 正在用的凭据",
		steps: [
			"点「签发新凭据」，保存好新凭据的原值。",
			"把新凭据换进那台 Agent 的 agent.env（SFLY_TOKEN 那一行），重启 Agent。",
			"看到新凭据的「最后使用」有了时间（它用新凭据连上了），再回到这里吊销旧的。",
		],
	},
	/** 签发的请求出错（没有收到响应）时的提醒：控制面可能已经签发了一枚、浏览器没拿到原值。 */
	issueMayHaveSucceeded:
		"控制面可能已经签发了一枚你没看到原值的凭据：在列表里找最新的、「最后使用」为空的那一枚，吊销它再重新签发。",
	revoke: {
		effect:
			"吊销后立即失效：用它连着的连接会断开，那台 Agent 手上任务的任务凭据也立刻不认；那台 Agent 手上的任务按失联处理：租约到期之前它没有用别的有效凭据重新连上，这些任务以 agent_lost 失败，配置了重试的节点重新排队。不能撤销，要再用只能重新签发。Agent 不会退出，会一直重试连接，直到换上有效的凭据。",
		onlyActive:
			"这是这个名字唯一有效的凭据：吊销之后用它的那台 Agent 连不上控制面。要换凭据，先签发新的、换进它的 agent.env 并重启，确认连上之后再来吊销旧的。吊销之后这个名字没有有效凭据，控制面不再接受共享令牌和不带凭据的连接，要再用只能重新签发凭据。",
	},
} as const;

export const AGENT_DISABLE = {
	disable: {
		title: "停用",
		effect:
			"停用后它立即断开连接，不能再连接（不论带不带凭据），不再被派发任务；场景里引用它时，触发前的预检会拦下并写明原因。可以随时恢复。",
		running: (count: number) =>
			`它现在有 ${count} 个任务在执行：连接断开后这些任务按 Agent 失联处理，租约到期后以 agent_lost 失败，配置了重试的节点重新排队，等这台 Agent 恢复，排队超时的节点失败。`,
		idle: "它现在没有任务在执行。",
		taskCredentials:
			"它手上任务的任务凭据立即不认：节点里下载产物会收到 401（任务凭据只对下载本项目任务的产物有效）。",
		queued: (count: number) =>
			`已经排队等它的 ${count} 个任务停用期间一直排队，恢复之前不会派发，到排队超时（节点的 queue_timeout）失败。`,
		referenced: (count: number) => `${agentUsedBy(count)}，停用期间这些场景触发时预检会拦下。`,
		notStopped:
			"停用不会停下那台机器上正在跑的任务：Agent 被断开之后，手上的任务仍在机器上执行；它们在控制面那边已经按失联处理，恢复之后 Agent 重新连上时，控制面按握手决定继续还是放弃，租约已经过期的尝试会被放弃，结果不会被收下。要停下那台机器上的工作，得停 Agent 服务：systemctl --user stop sfly-agent（用 sudo 安装的：sudo systemctl stop sfly-agent）。",
	},
	enable: {
		title: "恢复",
		effect:
			"恢复之后这台 Agent 可以重新连接、接任务；连接照常判断：这个名字有有效的 Agent 凭据时只认凭据。",
		compromised: "如果是因为凭据泄露才停用的，先吊销旧凭据、签发新的，再恢复。",
	},
} as const;

/**
 * 注销一台 Agent 的确认框（Agent 管理页，#1272）。和「停用」的差别是这里的重点：停用保留登记行和凭据、随时可以恢复；
 * 注销不可恢复、名字立即释放。会发生什么按接口文档写准（`packages/schema/src/http/agents.ts` 的 `deregister`，
 * 和命令行的 `sfly agent deregister` 是同一个接口）。
 */
export const AGENT_DEREGISTER = {
	title: "注销",
	effect: "注销会断开它现在的连接、吊销它全部的 Agent 凭据、删掉登记。这个操作不可恢复。",
	/** 和「停用」的差别，确认框里逐条写。 */
	differences: {
		irreversible:
			"不可恢复：停用保留登记和凭据、随时可以恢复；注销之后，只能拿新签发的 Agent 凭据重新登记。",
		name: "名字立即释放：新 Agent 可以用这个名字立刻登记，之后同名的登记算一台新 Agent。",
		history: "运行记录、事件和审计照常保留：它们只记名字，注销不删历史。",
		running: (count: number) =>
			`它现在有 ${count} 个任务在执行：连接断开后这些任务按 Agent 失联处理，租约到期后以 agent_lost 失败，配置了重试的节点重新排队。`,
		idle: "它现在没有任务在执行。",
	},
	/** 注销会吊销全部凭据，原来的机器连不上，不会把名字登记回来（#848 起也不再有共享令牌能把名字登记回来）。 */
	reconnect:
		"注销之后，这台 Agent 的凭据已全部吊销，原来的机器连不上，不会把名字登记回来；要再用这个名字，得重新签发凭据。",
} as const;

/** 已请求取消、还在等待任务结束与清理的运行（故事 70：不显示成「运行中」）。 */
export const CANCELLING_LABEL = "取消中";
/** 清理期间再次取消，正在强制终止。 */
export const FORCE_CANCELLING_LABEL = "强制终止中";

/** 通用操作（按钮、菜单项、命令）。 */
export const ACTION = {
	run: "运行",
	runScenario: "运行场景",
	trigger: "触发运行",
	rerun: "再次运行",
	cancelRun: "取消运行",
	forceCancel: "强制终止",
	keepRunning: "继续运行",
	openRun: "打开运行监控",
	openActionDetails: `打开${TERM.action}明细`,
	openInCanvas: "在画布中打开",
	openRuns: "打开运行记录",
	edit: "编排",
	newScenario: "新建场景",
	publishPackage: "发布节点包",
	close: "关闭",
	back: "返回",
	retry: "重试",
	clearFilters: "清除筛选",
	copyErrorDetails: "复制错误详情",
	insertReference: "插入引用",
	undo: "撤销",
	focus: "关注",
	moveUp: "上移",
	moveDown: "下移",
	resizeInspector: "调整检查器宽度",
	expand: "展开",
	collapse: "收起",
	/** 编排画布运行状态的「跟随执行」：工具条按钮、快捷键面板和读屏播报都用这个名字。 */
	followExecution: "跟随执行",
} as const;

/** AI 编程助手的显示名，键是请求头 `x-sfly-client` 里 `agent/<名称>` 的名称（用 Map，避免 `constructor` 这类名称取到对象自带的属性）。 */
const ASSISTANT_NAME = new Map([
	["claude-code", "Claude Code"],
	["codex", "Codex"],
]);

/** 「经 Claude Code」：操作经哪个 AI 编程助手发起。不认识的名称原样显示。只是标注，不是鉴权（ADR 0004）。 */
export const viaLabel = (via: string) =>
	`经 ${ASSISTANT_NAME.get(via) ?? (VIA_NAME_PATTERN.test(via) ? via : "未知")}`;

/** 「已新建场景「巡检」」：新建弹窗成功后的提示，控制台「开始使用」里做完的那一步也写这一句。 */
/** 「已新建场景「…」」：场景名是成员写的一段（#714）。 */
export const scenarioCreatedLabel = (name: string): TextPart[] => [
	fixed`已新建场景「`,
	member("scenario.name", name),
	fixed`」`,
];

/** 失效的运行预设（GLOSSARY）的状态词：运行抽屉的选择框、管理对话框的列表、「再次运行」的提示里都写它。 */
export const PRESET_INVALID_LABEL = "已失效";

/** 运行监控页两个视图的名称：页头的标签页，和概览里「在详情里查看」的说法共用。 */
export const MONITOR_VIEW_LABEL = { overview: "概览", detail: "详情" } as const;

/** 「运行监控详情」：运行监控页之外的地方（画布运行状态的检查器）指向运行监控的「详情」视图时这样写。 */
export const MONITOR_DETAIL_LABEL = `${PAGE.monitor}${MONITOR_VIEW_LABEL.detail}`;

/**
 * 图例里放不下的序列（「还有 N 条序列」，和 {@link moreLabel} 同一个说法）：概览里是同一页切到「详情」视图，写「在详情里查看」；
 * 检查器在运行监控之外，要去另一个页面，写「打开运行监控详情」。
 */
export const hiddenSeriesLabel = {
	inView: (count: number) => `还有 ${count} 条序列在${MONITOR_VIEW_LABEL.detail}里查看`,
	openPage: (count: number) => `还有 ${count} 条序列，打开${MONITOR_DETAIL_LABEL}`,
};

/** 检查器的图表列表里说明图表不能缩放，要缩放得去运行监控的详情。 */
export const ZOOM_IN_DETAIL_LABEL = `要缩放，打开${MONITOR_DETAIL_LABEL}`;

/** 「在详情里查看 fetch」「在日志里查看 10:00:01」：同一页里切到另一个视图或页签去看某样东西（去另一个页面用 {@link openInParts}）。 */
const viewInLabel = (place: string, what: string) => `在${place}里查看 ${what}`;

/** {@link viewInLabel} 的分段写法：要看的东西里拼着成员写的名字时用（名字各自是一段）。 */
export const viewInParts = (place: string, what: TextPart[]): TextPart[] => [
	fixed`在`,
	untrusted(place),
	fixed`里查看 `,
	...what,
];

/** 「在运行监控详情里打开 fetch」：去另一个页面里看这个节点的按钮或链接（同一页里切视图用 {@link viewInParts}）；节点名各自是一段。 */
export const openInParts = (place: string, node: TextPart[]): TextPart[] => [
	fixed`在`,
	untrusted(place),
	fixed`里打开 `,
	...node,
];

/** 关注项读数里来源节点成功、已停止或已取消后的「最终值」：读数的脚注和可访问名称共用。 */
export const FINAL_VALUE_LABEL = "最终值";

/** 「2 条链 · 7 个节点」：运行监控的链路时间线和概览的链路共用。 */
export const chainCountLabel = (chains: number, nodes: number) =>
	`${chains} 条链 · ${nodes} 个节点`;

/** 运行开始到现在的时长（运行中）和开始到结束的时长（已结束）：控制台、运行监控页顶栏、运行记录的卡片共用。 */
export const ELAPSED_LABEL = "已运行";
export const DURATION_LABEL = "耗时";
/** 「最后修改」：谁、什么时候改的（场景设置的「关注项」页、运行预设列表），不是术语。 */
export const LAST_EDITED_LABEL = "最后修改";

/**
 * 「2 / 8 占用」「排队 1」：一台 Agent 的槽位占用和排队的任务数（Agent 管理页的机架、控制台的 Agent 列）。
 * `QUEUED_LABEL` 是「排队」这个词本身：控制台页头的计数（数字另着色）和排队任务的一行时间说明也用它。
 */
/**
 * Agent 被多少个场景用到（各场景最新版本里的默认 Agent，或节点另选的 Agent，#814）。和节点包的「锁定了这个版本」
 * 是两个不同的数，说法分开，不写「被引用」。
 */
export const agentUsedBy = (count: number) =>
	count > 0 ? `${count} 个场景用到它（默认 Agent 或节点指定）` : "没有场景用到它";
export const slotUsageLabel = (used: number, slots: number) => `${used} / ${slots} 占用`;
export const QUEUED_LABEL = "排队";
export const queuedLabel = (count: number) => `${QUEUED_LABEL} ${count}`;

/**
 * 排队中的节点在等什么（运行视图里排队中的尝试的 `queue_wait`）：「等 agent-a（不在线，已离线 2m 10s）· 排队 3m 05s · 6m 55s 后超时」。
 * 括号里是这台 Agent 现在的情况（被停用的写「已停用 2m 10s，恢复之前不会派发」）；槽位占满时再列出占着槽位的任务。后面的「排队 …」「… 后超时」「即将超时」是
 * Agent 管理页排队行的写法（`agents/queue-timing.ts`）。命令行写同样的话（`sfly run show`、`sfly run start --wait`，
 * 用词由 `sdk/python/tests/test_cli_run_view.py` 检查）。
 */
export const QUEUE_WAIT = {
	waitingFor: "等",
	/** 管理员停用了这台 Agent：「已停用 2m 10s，恢复之前不会派发」（停用了多久，以及排着的任务会一直等到恢复；和 Agent 页状态同一个词，不写「不在线」）。 */
	disabled: (since: string | null) =>
		since === null
			? `${AGENT_STATUS_LABEL.disabled}，恢复之前不会派发`
			: `${AGENT_STATUS_LABEL.disabled} ${since}，恢复之前不会派发`,
	offline: (since: string | null) => (since === null ? "不在线" : `不在线，已离线 ${since}`),
	preparing: (since: string | null) => (since === null ? "准备环境中" : `准备环境中 ${since}`),
	versionMismatch: "版本与控制面不一致，不派新任务",
	slotsFull: (slots: number) => `槽位占满，${slots} / ${slots}`,
	dispatching: "正在派发",
	holders: "占着槽位的任务",
	/** 占着槽位的任务写明是哪次运行：「准备环境场景（运行 5e2d1c7a）的 准备环境（a）」，同一场景触发两次互相抢槽位时分得开。 */
	holderRun: (shortId: string) => `运行 ${shortId}`,
	/**
	 * 没设关注项、没有节点在 Agent 上执行、排队的节点还在等：概览的主指标一栏不写「没有执行中的节点」，写它们都在排队。
	 * 在等什么上面「进行中」那一行已经写了，这里不再写一遍（同一屏上同一件事只说一次）。
	 */
	allQueued: "节点都在排队，还没有开始执行：",
} as const;

/**
 * 线路里当前站之前折起来的一段：都算完成的写「已完成 3 个」，不算完成的（取消的运行里已取消的节点、失败之后被跳过的节点）
 * 写它们的状态，「已取消 4 个」「已跳过 6 个」。之后的一段是 {@link moreLabel}。
 */
export const FOLDED_LABEL = {
	done: (count: number) => `已完成 ${count} 个`,
	ended: (status: string, count: number) => `${status} ${count} 个`,
} as const;

/**
 * 「跳过 2」：一条链上被跳过的节点单独计数，接在「已完成数 / 节点数」后面（线路的计数、各链进度条的读屏名称）：
 * 被跳过的节点没有执行，不算进已完成。
 */
export const skippedCountLabel = (count: number) => `跳过 ${count}`;

/** 「还有 3 个」：列表或线路只画出前面一部分时，其余的个数（控制台的线路和进行中的节点、运行记录的卡片）。 */
export const moreLabel = (count: number) => `还有 ${count} 个`;

/**
 * 「进行中」：还没结束的统称，不等于任何一个状态名。运行抽屉的摘要里是还没结束、正在推进的节点（排队中、准备中、
 * 执行中、等待中）合起来的名称：抽屉里排队中、等待中的节点也在这个列表里，标题不能写成其中一个状态。控制台运行块
 * 和运行监控概览的链路里那一行同理。运行监控「动作」页签的结果里是还没结束的动作（`NODE_ACTIONS.results.running`）。
 */
export const ACTIVE_LABEL = "进行中";

const COUNT_ONLY = "只计数";

/**
 * 动作与标记（GLOSSARY「动作」「标记」，规格 #345）：画布、检查器、概览、运行监控里写动作的地方共用的文字。
 * 和 `ACTION`（界面上的通用操作）不是一回事。
 */
export const NODE_ACTIONS = {
	/** 此刻在做的事：画布卡片和读屏的「正在做 X」，检查器的「正在做」，「动作」页签的第一组。 */
	doing: "正在做",
	/** 版面放得下时写在动作名称前的「正在」（Agent 槽位格、概览执行中那一行）；画布卡片只有 208px 宽，用执行中的形状代替它。 */
	doingNow: "正在",
	/** 正在做的动作列满了：接口只给前 50 个，可能还有没列出的（检查器的「正在做」、「动作」页签的第一组共用）。 */
	runningIncomplete: (listed: number) => `列满 ${listed} 个，可能还有没列出的`,
	/**
	 * 动作的结果和标记：动作自己的一组状态文字，不是运行状态（`RUN_STATUS_LABEL`）。还没结束的写「进行中」。
	 */
	results: {
		running: ACTIVE_LABEL,
		success: "成功",
		failed: "失败",
		unfinished: "未结束",
		mark: TERM.mark,
	} satisfies Record<ActionResult | "running" | "mark", string>,
	/** 超出上限、只记个数没有明细：「动作」页签里只计数的那一行、时间线上的斜纹和图例。 */
	countOnly: COUNT_ONLY,
	/** 「只计数、没有明细」：「动作」页签里只计数的那一行和检查器的上限说明用同一个标点。 */
	countOnlyNoDetail: `${COUNT_ONLY}、没有明细`,
	/**
	 * 检查器的上限说明末尾：摘要里只写控制面有没有另外丢弃过明细（`control_plane_capped`，只有它为 true 时也显示上限说明），
	 * 丢弃了哪些名称要到「动作」页签的只计数的行里看（`ACTION_PAGE.countOnlyReason` 的 `control_plane`）。写成「超过上限时」，
	 * 没有丢弃过时同样是实话。
	 */
	controlPlaneDropped: `控制面收到的明细超过上限时，超出的会丢弃；丢弃了哪些名称，到${MONITOR_DETAIL_LABEL}的「动作」页签里看。`,
} as const;

/** 动作的数量上限写成「10 万」这样（都是整万）。 */
const tenThousands = (count: number) => `${count / 10_000} 万`;

/** 失败的动作在只计数的段里怎么处理：只计数的原因和只看失败时第三组的说明共用这几句。 */
const FAILED_KEPT = "失败的动作仍有明细";
const FAILED_DROPPED = `合计满 ${tenThousands(ACTION_LIMITS.total)}个以后，失败的动作也没有明细`;
/** 控制面丢弃的明细里，失败的动作也没有（开始时还不知道会不会失败）。 */
const FAILED_KEPT_EXCEPT_DROPPED = `${FAILED_KEPT}，控制面丢弃的除外`;

/**
 * 运行监控「动作」页签的文字（规格 #345，#358）：工具条、三组的名称、表头里的 Agent 时间、只计数的一行、读屏播报。
 * 和 `NODE_ACTIONS` 分开：这些文字只在「动作」页签出现，列名（名称、字段、结果）写在 `ActionTable` 里。
 */
export const ACTION_PAGE = {
	/** 工具条的可访问名称。 */
	toolbar: `筛选${TERM.action}`,
	byName: "按名称筛选",
	allNames: "全部名称",
	failedOnly: `只看${NODE_ACTIONS.results.failed}`,
	/** 每种名称的个数按钮那一组的可访问名称。 */
	nameCounts: "各名称的个数",
	failedCount: (count: string) => `${NODE_ACTIONS.results.failed} ${count}`,
	/**
	 * 名称表没列全（名称太多或太长，SDK 的摘要只列一部分，`names_complete` 为 false）：表的末尾写一行，没列出的名称
	 * 合在一起有多少个${TERM.action}和${TERM.mark}、其中多少个失败。写个数不写种类数：SDK 不记没列出的名称有几种
	 * （要记就得有一张不封顶的表）。
	 */
	unlistedNames: (total: string, failed: string) =>
		`另有一些名称没有列出：共 ${total} 个${TERM.action}和${TERM.mark}，其中 ${failed} 个${NODE_ACTIONS.results.failed}`,
	/** 表格里的时间显示哪一种（Agent 时间或控制面时间）。 */
	timeKind: "表格里的时间",
	/** 一行总数；有标记时接上「、N 个标记」。 */
	total: (actions: string, marks: string | null) =>
		`共 ${actions} 个${TERM.action}${marks === null ? "" : `、${marks} 个${TERM.mark}`}`,
	/** 读屏播报：筛选之后有多少个。名称的个数里可能有标记，不能说成都是动作（`mixed`）。 */
	result: (count: string, mixed: boolean) =>
		`筛选后 ${count} 个${mixed ? `${TERM.action}和${TERM.mark}` : TERM.action}`,
	cleared: "已清除筛选",
	none: `${MESSAGE_NO_MATCH(TERM.action)}。`,
	/** 表头：开始一列显示的是 Agent 时间时，写明和控制面时间差多少（ADR 0018）。 */
	startAgentTime: "开始（Agent 时间）",
	clockOffset: (note: string) => `时钟偏差：${note}`,
	/** 开始时间那一格的按钮：切到「日志」页签，定位到那一刻。 */
	jumpToLog: (time: string) => viewInLabel("日志", time),
	/** 三组的名称：只看失败时，第三组读到的都是失败的动作。 */
	groups: {
		running: NODE_ACTIONS.doing,
		recent: `最近 ${ACTION_LIMITS.recent} 个`,
		earlier: "更早的明细",
		earlierFailed: "更早的失败",
	},
	/**
	 * 只看失败时第三组的说明：合计满了以后失败的动作也没有明细；没满时有明细，控制面丢弃的除外。
	 * `controlPlane`：已经读到控制面丢弃的段，或者更早的页还没读完、不知道有没有；确定没有时不写「除外」。
	 * 合计满了的那句不管有没有控制面丢弃都是实话，所以不分。
	 */
	earlierFailedNote: (totalFull: boolean, controlPlane: boolean) =>
		totalFull ? FAILED_DROPPED : controlPlane ? FAILED_KEPT_EXCEPT_DROPPED : FAILED_KEPT,
	/** 「最近 20 个」那一组的说明：摘要里的最近 20 个不受明细上限影响（SDK 的、控制面的都一样）。 */
	recentKeepsUpdating: "超过上限后也一直更新",
	/** 只计数的段为什么没有明细；名称上限的段在合计也满了以后，失败的动作同样没有明细（`totalFull`）。 */
	countOnlyReason: (reason: CountOnlyPeriod["reason"], totalFull: boolean) => {
		switch (reason) {
			case "name_limit":
				return `每种名称最多记录 ${tenThousands(ACTION_LIMITS.perName)}个${totalFull ? `；${FAILED_DROPPED}` : `，${FAILED_KEPT}`}`;
			case "total_limit":
				return `全部名称合计最多记录 ${tenThousands(ACTION_LIMITS.total)}个`;
			case "control_plane":
				return "控制面收到的明细超过上限，超出的已丢弃";
		}
	},
	/** 只计数的一行的开头：控制面时间写起止（`until` 为 null 是至今），Agent 时间只有起点，没有结束的 Agent 时间。 */
	countOnlySpan: (from: string, until: string | null, agent: boolean) =>
		agent ? `${from} 起` : `${from} 至${until === null ? "今" : ` ${until} `}`,
	/** 只计数的一行：只看失败时，这一段里失败的个数不知道；`total` 是这个名称一共失败了多少个（已加千分位）。 */
	failedUnknown: (name: string, total: string | null) =>
		`其中有多少个${NODE_ACTIONS.results.failed}不知道${total === null ? "" : `（「${name}」一共${NODE_ACTIONS.results.failed} ${total} 个）`}`,
} as const;

/** 「执行中节点的主指标」：场景没设关注项时读数区的标题，运行监控的概览和控制台的运行块共用。 */
export const RUNNING_PRIMARY_LABEL = `${NODE_STATUS.running.label}节点的${TERM.primaryMetric}`;

/** 列表的可访问名称：同名的列表在不同页面里共用一个说法。 */
export const LIST_LABEL = {
	legend: "图例",
	chainProgress: "各链进度",
	/**
	 * 运行抽屉的摘要、控制台的运行块和运行监控概览的链路里，还没结束、正在推进的节点（排队中、准备中、执行中、等待中）的列表，
	 * 每个节点带自己的状态。说法不等于任何一个节点状态名。
	 */
	activeNodes: `${ACTIVE_LABEL}的${TERM.node}`,
} as const;

/** 通用的加载 / 错误 / 空状态文字。 */
/** 合并视图的日志面板里最多列出几个日志文件有问题的任务（控制面给 20 个：长名字折成好几行会把日志往下挤）。 */
export const LOG_FILE_PROBLEMS_SHOWN = 5;

export const MESSAGE = {
	loading: "加载中",
	/** 「无法加载日志」「无法加载 Agent 列表」：名称以字母或数字开头时和前面的汉字隔一个空格。 */
	loadFailed: (what: string) => `无法加载${/^[A-Za-z0-9]/.test(what) ? " " : ""}${what}`,
	noMatch: MESSAGE_NO_MATCH,
	noData: MESSAGE_NO_DATA,
	/** 运行监控详情的图表：缩放到的时间段里没有点。 */
	noDataInRange: "所选时间段内无数据",
	/** 有点，但都不在这次尝试的时段里（#389）：`range` 是数据桶的范围。 */
	clockOffset: (range: string) =>
		`这台 Agent 的时间换算可能有偏差：数据桶范围 ${range}（控制面时间）`,
	/** 尝试已经结束，一个点都没有上报。 */
	noDataEnded: "这次尝试没有上报数据",
	/** 没有节点处于执行中：运行监控的概览。 */
	noRunningNodes: `没有${NODE_STATUS.running.label}的${TERM.node}。`,
	/** 概览没设关注项、有节点在执行中，但它们都没有声明主指标，没有读数可显示。 */
	noPrimaryMetric: `${NODE_STATUS.running.label}的${TERM.node}都没有声明${TERM.primaryMetric}。`,
	/** 运行中但没有进行中的节点：运行抽屉的摘要。 */
	noActiveNodes: `没有${ACTIVE_LABEL}的${TERM.node}。`,
	/** secret 参数的值太多的运行（`RunView.secrets_oversize`）：为什么这次运行里看到的内容全是掩码（#657）。运行抽屉的摘要和运行监控页都写它。不含任何值。 */
	secretsOversize:
		"这次运行的 secret 参数的值太多或太长，控制面认不出每一处出现，这次运行里日志、动作、输入输出、错误信息的内容整段显示为 ******。缩短或减少 secret 参数的值之后重新运行。",
	/** 运行清理之后才到达、被丢弃的上报（`RunView.late_reports_dropped`，#505）：运行抽屉的摘要和运行监控页都写它。 */
	lateReportsDropped: (count: number) =>
		`有 ${count} 条上报在运行清理后到达，已丢弃（运行结束、每次尝试都离开了 Agent 之后，迟到的日志、进度、动作、通知不再保存）。`,
	/** 运行监控的详情（图表工作区）和概览：运行的指标已过保留期。 */
	metricsExpired: "这次运行的指标数据已超过保留期，已被清理。",
	/** 运行监控的日志页签和概览的「其他警告与错误」：运行的日志已过保留期。 */
	logsExpired: "这次运行的日志已超过保留期，已被清理。",
	neverRun: "从未运行",
	/** 列表页的空状态标题；控制台「开始使用」每一步右侧的状态写同一句，在哪里都读到同一个说法。 */
	noAgents: "还没有 Agent 连接",
	noPackages: "还没有发布节点包",
	noScenarios: "还没有场景",
	/** 控制台的场景列没有可列的场景：还没有新建过，或者都已归档（列表不含归档的）。两种情况下这句都是实话。 */
	noScenariosListed: `没有${TERM.scenario}`,
	/** 控制台的 Agent 列没有 Agent 时，去 Agent 管理页的链接：那里的空状态写着安装命令。 */
	agentInstallLink: `打开 ${PAGE.agents}查看安装命令`,
	noRuns: "没有运行记录",
	noLogs: "还没有日志。",
	/** 监控页日志页签：任务或运行还没有结束，暂时没有日志。 */
	logOutputPending: "还没有日志输出。",
	/** 监控页日志页签：单个任务的日志写满上限后，控制面丢掉之后的输出。 */
	logTruncated: "日志超过单个任务的大小上限，之后的输出已被截断。",
	/**
	 * 监控页日志页签：写过日志的任务，日志文件不在了、或者比数据库记的短（#721，下载同样会说，#669）。除了被删除、被截短，
	 * 主机掉电（追加的文件不落盘、数据库落盘）、数据库和数据目录分开恢复也会这样。
	 */
	logFileMissing:
		"这次尝试写过日志，但日志文件不在了：这里没有可显示的内容，下载这份日志也会失败。可能被删除、主机掉电，或数据库和数据目录分开恢复；要找回只能从备份恢复数据目录。",
	logFileShort:
		"日志文件比记录的短：下面只有剩下的内容，下载这份日志会失败。可能被截短、被删除、主机掉电，或数据库和数据目录分开恢复；缺的部分只能从备份恢复数据目录。",
	/** 日志文件有问题、又没有行可显示时的空态：中性的一句（上面那一行已经说了是什么问题）；筛选、范围先判断。 */
	logFileGoneEmpty: "没有可显示的日志。",
	archived: "已归档",
	copied: "已复制到剪贴板",
	copyFailed: "复制失败",
	clipboardDenied: "浏览器不允许访问剪贴板",
} as const;

/**
 * 运行已经结束、节点一直是待执行（没有轮到它，或者所在的子流程没有触发）：它不会再执行了，不能再写「待执行」
 * 「还没有开始执行」。状态写 `label`（和画布运行状态的「未执行」同一个词），没有数据的原因写 `note`。
 */
export const NOT_RUN_IN_ENDED_RUN = {
	label: "未执行",
	note: "这次运行没有执行",
	/** 画布运行状态的检查器：选中的节点所在的子流程没有触发，运行中写「还没有」，运行结束后不再说「还」。 */
	subflowNote: (runEnded: boolean) =>
		`这个节点所在的子流程在这次运行里${runEnded ? "" : "还"}没有触发，没有运行记录。`,
} as const;

/**
 * 一次尝试没有数据时写什么：还没有开始执行写节点这个状态没有执行的原因（`NODE_STATUS` 的 `notRun`；运行已经结束
 * 还是待执行的写 {@link NOT_RUN_IN_ENDED_RUN}），已经开始还没有点写「还没有数据」，已经结束仍没有点写
 * 「这次尝试没有上报数据」。运行监控的概览（关注项读数）和详情（图表工作区）共用。
 */
export function noDataLabel(
	attempt: { started_at: string | null; ended_at: string | null },
	status: NodeStatus,
	runEnded = false,
): string {
	if (attempt.started_at === null) {
		return runEnded && status === "pending" ? NOT_RUN_IN_ENDED_RUN.note : notRunNote(status);
	}
	return attempt.ended_at === null ? MESSAGE.noData : MESSAGE.noDataEnded;
}

/** 关注项来源节点的状态文字：运行已经结束、节点还是待执行时写「未执行」（{@link NOT_RUN_IN_ENDED_RUN}）。 */
export const focusSourceStatus = (status: NodeStatus, runEnded: boolean): string =>
	runEnded && status === "pending" ? NOT_RUN_IN_ENDED_RUN.label : NODE_STATUS[status].label;

/**
 * 链和子流程的显示名称：画布、检查器、运行视图和运行通知的卡片共用（@sfly/orchestration 的 chain-label）。
 * `chainLabel` 是「主链」或「子流程 <名称>」，给出实例 ID 时带上实例短 ID（只有子流程名称时用 `namedChainLabel`）；`subflowLabel` 是子流程的显示名称，
 * 填了空名称时显示「未命名子流程」。
 */
export { chainLabel, subflowLabel } from "@sfly/orchestration";
