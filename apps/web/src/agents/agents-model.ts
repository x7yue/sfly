import type { AgentView } from "@sfly/schema";
import { agentAnchor } from "#/agents/agent-anchor";
import { agentStatusView, isDisabled, usedSlots } from "#/agents/agent-status";
import type { StatusView } from "#/components/status";
import { AGENT_ADMIN } from "#/lib/copy";
import { formatClock } from "#/lib/format";
import {
	type FixedPart,
	fixed,
	joinUntrusted,
	type TextPart,
	untrusted,
} from "#/lib/untrusted-text";

/** 带系统数字的固定文案（fixed 模板串不能插值）：数字来自接口或计数，不是成员写的文字。 */
const literal = (text: string): FixedPart => ({ fixed: text }) as FixedPart;

/**
 * 04-E Agent 管理（docs/design/iris/M4-spec/pages-admin.md「04-E · Agent 管理」）的纯数据与文案：
 * 页头副题、KPI 4 卡、槽位表每行（状态映射、心跳展示、延迟占位）、空机位行、接入面板三步与命令、空态文案，
 * 以及「旧功能 → 新入口」对照表。组件只摆布它们，口径和文案在这里单测。
 */

export const AGENTS_TITLE = "Agent 管理";

/** 单机槽位上限的默认值（设计口径）：在线 Agent 没有上报槽位数时按它写「单机上限」。 */
const SLOT_LIMIT = 8;

/** 没有数据时显示的占位符：不放演示数字，也不接假数据。 */
export const KPI_PLACEHOLDER = "—";

/** 平均延迟 / 行内延迟没有接口数据时的空态说明：清楚说明还没有采集到，不写内部口径术语。 */
export const LATENCY_EMPTY_NOTE = "尚未采集延迟数据";

// ───────────────────────── 槽位汇总 ─────────────────────────

export interface SlotSummary {
	used: number;
	capacity: number;
	idle: number;
	/** 单台在线 Agent 的槽位上限（取在线 Agent 上报的最大值；没有在线 Agent 时是默认 8）。 */
	maxPerAgent: number;
}

/**
 * 槽位汇总的口径（与设计样本 4/16 = 3+1 对齐）：只算在线且未停用的 Agent——容量是它们上报槽位数之和，
 * 占用是它们手上的运行任务数之和；离线 / 停用的 Agent 不接新任务，不算容量也不算占用。
 */
export function slotSummary(agents: readonly AgentView[]): SlotSummary {
	const counted = agents.filter((a) => !isDisabled(a) && a.status === "online");
	const used = counted.reduce((n, a) => n + usedSlots(a), 0);
	const capacity = counted.reduce((n, a) => n + a.info.slots, 0);
	const maxPerAgent = counted.reduce((m, a) => Math.max(m, a.info.slots), 0) || SLOT_LIMIT;
	return { used, capacity, idle: Math.max(0, capacity - used), maxPerAgent };
}

// ───────────────────────── 页头副题 ─────────────────────────

/** 页头副题：「<项目> · 2 个在线 · 1 个离线 · 槽位 4/16 已用」。项目标识是成员能写进地址的字段。 */
export function agentsHeaderSubtitle(project: string, agents: readonly AgentView[]): TextPart[] {
	const online = agents.filter((a) => !isDisabled(a) && a.status === "online").length;
	const offline = agents.filter((a) => !isDisabled(a) && a.status === "offline").length;
	const { used, capacity } = slotSummary(agents);
	return [
		untrusted(project),
		fixed` · `,
		literal(`${online} 个在线 · ${offline} 个离线 · 槽位 ${used}/${capacity} 已用`),
	];
}

// ───────────────────────── KPI 4 卡 ─────────────────────────

type AgentKpiId = "online" | "slots" | "latency" | "heartbeat";

export interface AgentKpiCard {
	id: AgentKpiId;
	label: string;
	value: string;
	/** 副文（可能拼着 Agent 名字：成员可写，按段给）。 */
	note: TextPart[];
	/** 口径未定 / 没有数据：值是占位符「—」。 */
	pending: boolean;
}

/** 心跳相对时间：`6 s 前`、`12 分钟前`、`3 小时前`、`2 天前`；未来时间（时钟偏差）按 0 计。 */
export function formatHeartbeatAgo(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	if (seconds < 60) return `${seconds} s 前`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(hours / 24)} 天前`;
}

/** 最近一次心跳：所有 Agent 里最晚的 last_seen_at（在线是最近上报，离线是最后在线）。 */
function latestSeen(agents: readonly AgentView[]): AgentView | undefined {
	let latest: AgentView | undefined;
	let latestMs = Number.NEGATIVE_INFINITY;
	for (const agent of agents) {
		const ms = Date.parse(agent.last_seen_at);
		if (Number.isFinite(ms) && ms > latestMs) {
			latest = agent;
			latestMs = ms;
		}
	}
	return latest;
}

/** KPI 4 卡：在线 Agent / 槽位占用 / 平均延迟 / 最近心跳。 */
export function agentKpiCards(agents: readonly AgentView[], nowMs: number): AgentKpiCard[] {
	const onlineAgents = agents.filter((a) => !isDisabled(a) && a.status === "online");
	const summary = slotSummary(agents);
	const latest = latestSeen(agents);
	const latestMs = latest ? Date.parse(latest.last_seen_at) : Number.NaN;
	return [
		{
			id: "online",
			label: "在线 Agent",
			value: `${onlineAgents.length} / ${agents.length} 台`,
			note:
				onlineAgents.length === 0
					? [fixed`当前没有在线 Agent`]
					: [
							...joinUntrusted(
								onlineAgents.map((a) => a.name),
								fixed` · `,
							),
							fixed` 在线`,
						],
			pending: false,
		},
		{
			id: "slots",
			label: "槽位占用",
			value: `${summary.used} / ${summary.capacity}`,
			note: [literal(`空闲 ${summary.idle} 个 · 单机上限 ${summary.maxPerAgent}`)],
			pending: false,
		},
		{
			// 接口没有上报延迟：占位，不编数字，用一句克制的空态说明。
			id: "latency",
			label: "平均延迟",
			value: KPI_PLACEHOLDER,
			note: [literal(LATENCY_EMPTY_NOTE)],
			pending: true,
		},
		{
			id: "heartbeat",
			label: "最近心跳",
			value:
				latest && Number.isFinite(latestMs)
					? formatHeartbeatAgo(nowMs - latestMs)
					: KPI_PLACEHOLDER,
			note: latest
				? [literal(`${formatClock(latest.last_seen_at)} · `), untrusted(latest.name)]
				: [fixed`还没有心跳`],
			pending: !latest,
		},
	];
}

// ───────────────────────── 槽位表行 ─────────────────────────

/** 表格规格：表头 36、行 46（与 03 工作台同一套密度，用 ui/table 的舒适密度，不自己写高度）。 */
export const AGENTS_TABLE = {
	headerHeight: 36,
	rowHeight: 46,
	density: "comfortable",
	lastRowBorder: false,
} as const;

export interface AgentSlotRow {
	kind: "agent";
	name: string;
	/** `linux · x86_64 · 10.8.2.14`：系统、架构、对外地址（没有地址时只有前两项）。 */
	hostLine: string;
	/** 状态映射统一走 agentStatusView：停用→queued、离线→skipped（不借 danger）、更新/安装中→warn/running。 */
	status: StatusView;
	heartbeat: { clock: string; ago: string; online: boolean };
	slots: { used: number; total: number };
	/** 延迟：接口没有数据，占位「—」。 */
	latency: string;
	/** `agent v0.9.4`。 */
	version: string;
	action: { label: "详情" | "排查"; href: string };
}

function hostLine(agent: AgentView): string {
	return [agent.info.os, agent.info.arch, agent.endpoint.address]
		.filter((part) => part !== "")
		.join(" · ");
}

/** 槽位表每行：状态映射、心跳展示、槽位占用、延迟占位、版本、操作（详情 / 排查）与机架锚点。 */
export function agentSlotRows(agents: readonly AgentView[], nowMs: number): AgentSlotRow[] {
	return agents.map((agent) => {
		const status = agentStatusView(agent);
		const seenMs = Date.parse(agent.last_seen_at);
		const online = agent.status === "online";
		return {
			kind: "agent",
			name: agent.name,
			hostLine: hostLine(agent),
			status,
			heartbeat: {
				clock: formatClock(agent.last_seen_at),
				ago: Number.isFinite(seenMs) ? formatHeartbeatAgo(nowMs - seenMs) : KPI_PLACEHOLDER,
				online,
			},
			slots: { used: usedSlots(agent), total: agent.info.slots },
			latency: KPI_PLACEHOLDER,
			version: `agent v${agent.info.agent_version}`,
			action: {
				label: online && !isDisabled(agent) ? "详情" : "排查",
				href: `#${agentAnchor(agent.name)}`,
			},
		};
	});
}

export interface EmptyBayRow {
	kind: "empty";
	bay: string;
	/** `空机位 04`。 */
	name: string;
	note: string;
	total: number;
}

/** 空机位行：有 Agent 时在表尾补一个空机位（编号接着 Agent 数量）；没有 Agent 时整页是空态卡，不出空机位行。 */
export function emptyBayRows(agentCount: number): EmptyBayRow[] {
	if (agentCount <= 0) return [];
	const bay = String(agentCount + 1).padStart(2, "0");
	return [
		{ kind: "empty", bay, name: `空机位 ${bay}`, note: "接入后自动出现在这里", total: SLOT_LIMIT },
	];
}

// ───────────────────────── 接入面板 ─────────────────────────

export const CONNECT_PANEL = {
	title: "接入一个新的 Agent",
	description: "在目标主机执行一次注册命令；Agent 每 5 秒上报心跳与槽位，30 秒无心跳标记为离线。",
} as const;

export interface ConnectStep {
	no: "1" | "2" | "3";
	title: string;
	description: string;
	/** 第 1 步的注册命令（真实 install.sh 命令，带占位 <名称>）；其余步骤没有。 */
	command?: string;
	/** 复制按钮复制的文字：第 1 步就是命令本身。 */
	copyText?: string;
}

/** 接入面板 / 接入弹窗的三步：第 1 步运行注册命令（可复制），第 2 步等待首次心跳，第 3 步分配并开始执行。 */
export function connectSteps(command: string): ConnectStep[] {
	return [
		{
			no: "1",
			title: "运行注册命令",
			description: "生成一次性令牌后，在目标主机执行：",
			command,
			copyText: command,
		},
		{
			no: "2",
			title: "等待首次心跳",
			description: "通常 5 秒内出现；随后槽位从 0/8 开始计数。",
		},
		{
			no: "3",
			title: "分配并开始执行",
			description: "调度器按槽位与延迟自动把节点派发到空闲 Agent。",
		},
	];
}

// ───────────────────────── 空态文案（SPEC 的空态规则） ─────────────────────────

export const AGENTS_EMPTY = {
	title: "还没有 Agent 连接",
} as const;

/**
 * 空态卡的一句下一步说明（SPEC 的空态规则：不写「暂无数据」，写下一步做什么）。管理员指向新的「接入 Agent」入口；
 * 没有管理范围的人看到请管理员签发，不叫他去点看不到的按钮。
 */
export function emptyStateDescription(canAdmin: boolean): string {
	return (
		(canAdmin
			? "每台 Agent 用自己的凭据连接：点页头的「接入 Agent」，在接入弹窗里点「为新 Agent 签发凭据」，弹窗里有写好名字的安装命令；"
			: `每台 Agent 用自己的凭据连接：${AGENT_ADMIN.askAdmin}，拿到凭据之后，`) +
		"在测试机上运行下面的命令，Agent 会主动连接控制面并出现在这里。首次启动会自动准备 uv、共享 venv 和 SDK 运行时。下面是命令的样子（名称换成签发凭据时的名字，凭据在命令运行之后粘贴）。"
	);
}

// ───────────────────────── 旧功能 → 新入口对照表 ─────────────────────────

/** 既有功能入口的标识（单测保证对照表一条不漏）。 */
export const AGENT_ENTRY_IDS = [
	"issue-new-agent",
	"connect-help",
	"empty-command",
	"rack-credentials",
	"rotate-guide",
	"disable-enable",
	"deregister",
	"update-now",
	"rejected-agents",
	"rack-readings",
] as const;

type AgentEntryId = (typeof AGENT_ENTRY_IDS)[number];

export interface AgentEntryMapping {
	id: AgentEntryId;
	/** 旧入口（#1407 之前页面上的位置）。 */
	old: string;
	/** 新入口（04-E 页面上的位置）。 */
	now: string;
}

/** PR 说明里的「旧功能 → 新入口」对照表：每个既有凭证 / 注册 / 轮换入口都要有去处。 */
export const AGENT_ENTRY_MAP: readonly AgentEntryMapping[] = [
	{
		id: "issue-new-agent",
		old: "页头「为新 Agent 签发凭据」按钮（管理员）",
		now: "页头唯一 accent 主按钮「接入 Agent」→ 接入弹窗里的「为新 Agent 签发凭据」（空机位行「接入」打开同一弹窗）",
	},
	{
		id: "connect-help",
		old: "页头「如何接入 Agent」弹窗（含安装文档链接、SFLY_TOKEN 说明）",
		now: "页头「接入 Agent」打开的接入弹窗「接入一个新的 Agent」三步说明（0 个 Agent 的空态里直接内联显示同一份说明；保留安装文档链接与 SFLY_TOKEN 说明）",
	},
	{
		id: "empty-command",
		old: "空状态里的注册命令（可复制）",
		now: "空态卡「还没有 Agent 连接」+ 空态里内联的接入说明第 1 步的注册命令（可复制）",
	},
	{
		id: "rack-credentials",
		old: "机架上的「<name> 的凭据」按钮：凭据列表、签发新凭据、吊销",
		now: "槽位表行内「详情 / 排查」跳到下方机架面板「<name> 的凭据」（原对话框不变）",
	},
	{
		id: "rotate-guide",
		old: "凭据对话框里的轮换说明（data-slot=rotate-guide）",
		now: "原对话框不变，从机架面板「<name> 的凭据」进入",
	},
	{
		id: "disable-enable",
		old: "机架上的「停用 <name> / 恢复 <name>」",
		now: "槽位表行内「详情 / 排查」→ 机架面板「停用 / 恢复」（原确认不变）",
	},
	{
		id: "deregister",
		old: "机架上的「注销 <name>」",
		now: "槽位表行内「详情 / 排查」→ 机架面板「注销」（原确认不变）",
	},
	{
		id: "update-now",
		old: "机架上的「立即更新」",
		now: "槽位表行内「详情 / 排查」→ 机架面板「立即更新」（原确认不变）",
	},
	{
		id: "rejected-agents",
		old: "RejectedAgents 拒绝连接横幅",
		now: "保留在页头下方、槽位表上方",
	},
	{
		id: "rack-readings",
		old: "机架读数：版本、系统、对外地址、最后在线、节点包、能力、槽位格、排队任务、主机读数",
		now: "槽位表行内「详情 / 排查」跳到下方机架面板（原读数与交互不变）",
	},
];
