import type { AgentView, QueuedTaskView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { AgentAdminActions } from "#/agents/AgentAdminActions";
import { agentAnchor } from "#/agents/agent-anchor";
import {
	acceptsTasks,
	agentStatusView,
	authNotice,
	queuedCount,
	updateStatus,
	usedSlots,
} from "#/agents/agent-status";
import { HostReadings } from "#/agents/HostReadings";
import { taskUsageIndex, taskUsageOf } from "#/agents/host-view";
import { PreparingBadge } from "#/agents/PreparingBadge";
import { queueTiming } from "#/agents/queue-timing";
import { TaskSlot } from "#/agents/TaskSlot";
import { canUpdateNow, UpdateNowButton } from "#/agents/UpdateNowButton";
import { useCanAdminAgents } from "#/agents/use-agent-admin";
import { NodeName } from "#/components/node-name";
import { Panel } from "#/components/page";
import { IdleSlots, idleSlotCount, taskChainLabel } from "#/components/slot-cell";
import { nodeStatusView, StatusDot, StatusPill } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { agentUsedBy, attemptLabel, slotUsageLabel, TERM } from "#/lib/copy";
import { formatClockOffset, formatDateTime, formatFullDateTime, shortId } from "#/lib/format";
import { INLINE_LINK } from "#/lib/inline-link";
import { member } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import { packageVersionParts } from "#/lib/run-names";
import { fixed, partsText, type TextPart, untrusted } from "#/lib/untrusted-text";
import { useNow } from "#/lib/use-now";
import { Truncate } from "@/components/ui/truncate";

/**
 * 一台 Agent 的机架面板（docs/ARCHITECTURE.md §7.2 的「Agent 管理」）：头部一行是状态、名称、版本、系统、对外地址和最后在线，状态后面跟着各种告警，
 * 右侧是用到它的场景数、「立即更新」和管理操作（凭据、停用 / 恢复、注销，只有能管理的人看得到）；主体是槽位格，格子下面是排队的任务；底部是节点包与能力。
 * 接不了新任务的 Agent（已停用、离线、准备环境中、版本不一致或更新中，`acceptsTasks`）槽位不算空闲，所以不画空闲矮条、不写占用数。
 */
export function AgentRack({
	agent,
	controlPlaneVersion,
}: {
	agent: AgentView;
	controlPlaneVersion: string;
}) {
	const canAdmin = useCanAdminAgents();
	const headingId = useId();
	const slotsHeadingId = useId();
	const slots = agent.info.slots;
	const used = usedSlots(agent);
	const queued = queuedCount(agent);
	const accepts = acceptsTasks(agent);
	const idle = idleSlotCount(slots, used);
	// 接不了新任务的 Agent 槽位不算空闲：不画空闲矮条、不写占用数；没有任务还占着槽位时槽位一栏整个不画。
	const showSlots = accepts || used > 0;
	const hasBody = showSlots || queued > 0;
	// 主机快照里每个任务的占用，按 `task_id` + `attempt` 建索引：只认这一次尝试（#287）。
	const usages = taskUsageIndex(agent.host);
	// 已安装、开发版本的节点包：包名和版本各自是一段（`packageVersionParts`）。装好的版本链到节点包页的那个版本（#814）；
	// 开发版本没有发布过，不链。
	const packages: ListItem[] = [
		...agent.installed_packages.map((p) => ({
			parts: packageVersionParts(p.name, p.version),
			link: { name: p.name, version: p.version },
		})),
		...(agent.dev_packages ?? []).map((p) => ({
			parts: [member("package.name", p.name), fixed`@dev`],
		})),
	];
	return (
		<Panel
			id={agentAnchor(agent.name)}
			aria-labelledby={headingId}
			className="scroll-mt-4 target:border-border-strong"
		>
			{/* 间距（#1398、#1399）：新壳层的内容区收窄后，1440 下「更新中 + 等待任务结束 + 名称 + 版本 + 立即更新 + 管理操作」这一行
			 * 要排在一行里（e2e/agents-versions 按各自的中线比）。#1398 把间距从 14px 收到 12px；#1399 按 SPEC 5.2 改成 sm 按钮 30px 高、
			 * 左右 12px 后，四个按钮多出 24px，外层的各段间距再从 12px 收到 8px（事实那一组 14px → 12px），留出行尾的余量。
			 * 不改按钮的尺寸（SPEC 5.2）。 */}
			<header className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-4 py-3">
				<RackStatus agent={agent} />
				<h2 id={headingId} className="m-0 font-mono text-body-strong">
					<UntrustedText text={agent.name} />
				</h2>
				<RackFacts agent={agent} controlPlaneVersion={controlPlaneVersion} />
				<AuthNotice agent={agent} />
				<span className="flex-1" />
				<span className="text-caption text-muted-foreground">
					{agentUsedBy(agent.referencing_orchestrations)}
				</span>
				{/* 右侧的管理操作连成一组（#1272）：挤不下时整组折到下一行，不把「注销」单独留在上一行左边的空处。 */}
				<span className="ml-auto flex shrink-0 items-center gap-x-2">
					{/* 立即更新是 Agent 的管理操作（「管理」范围）：没有的人不显示（服务端照样检查）。 */}
					{canAdmin && canUpdateNow(agent) && (
						<UpdateNowButton agent={agent} controlPlaneVersion={controlPlaneVersion} />
					)}
					<AgentAdminActions agent={agent} />
				</span>
			</header>
			{/* 主机读数不受 `hasBody` 限制：没有任务和排队时也显示这次快照或「还没有收到过快照」（#287）。 */}
			<HostReadings agent={agent} />
			{hasBody && (
				<div className="flex flex-col gap-3 px-4 pt-3 pb-3.5">
					{showSlots && (
						<div>
							<div className="mb-2 flex items-center gap-2">
								<h3 id={slotsHeadingId} className="m-0 text-caption font-medium text-ink-subtle">
									槽位
								</h3>
								{/* 排队数只写在下面的「排队的任务」里（#814），这里不重复。 */}
								{accepts && (
									<span className="font-mono text-mono text-muted-foreground">
										{slotUsageLabel(used, slots)}
									</span>
								)}
							</div>
							<ul
								aria-labelledby={slotsHeadingId}
								className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(300px,1fr))] items-start gap-2 p-0"
							>
								{agent.running_tasks.map((task) => (
									<TaskSlot key={task.task_id} task={task} usage={taskUsageOf(usages, task)} />
								))}
								{accepts && idle > 0 && <IdleSlots count={idle} />}
							</ul>
						</div>
					)}
					{agent.queued_tasks.length > 0 && <QueuedTasks tasks={agent.queued_tasks} />}
				</div>
			)}
			<dl
				className={cn(
					"m-0 grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-1 border-border px-4 py-2.5 text-meta",
					hasBody && "border-t",
				)}
			>
				<dt className="text-muted-foreground">{TERM.nodePackage}</dt>
				<dd className="m-0 text-ink-subtle">
					<PartsList items={packages} />
				</dd>
				<dt className="text-muted-foreground">能力</dt>
				<dd className="m-0 text-ink-subtle">
					<PartsList
						items={agent.capabilities.map((c) => ({
							parts: [untrusted(c.name), fixed` v`, untrusted(String(c.version))],
						}))}
					/>
				</dd>
			</dl>
		</Panel>
	);
}

/**
 * 状态（已停用最优先，其次更新中、更新失败这些，再是在线、离线）和跟在它后面的告警：停用的时间、
 * 准备环境、更新的说明、安装、时钟偏差、
 * 能力不能被其它 Agent 调用、节点包安装失败。
 */
function RackStatus({ agent }: { agent: AgentView }) {
	const online = agent.status === "online";
	const update = online ? updateStatus(agent) : undefined;
	const installing = online && agent.install?.state === "installing";
	const failed = agent.install?.state === "failed";
	// 时钟偏差只在达到阈值时提示（由接口判断）；离线 Agent 的偏差是断开前测的，不显示。
	const clockOffset = online && agent.clock_offset?.exceeds_threshold ? agent.clock_offset : null;
	// 能力不能被其它 Agent 调用的原因（端口被占用等）只对在线、监听端口的 Agent 提示：离线时本来就调用不了；
	// 没有上报端口的（最近一次连接的版本低于最低支持版本，#436）也没有能力（能力显示「无」），不再重复说明。
	const unavailable =
		online && agent.endpoint.port !== null ? agent.endpoint.unavailable_reason : null;
	const status = agentStatusView(agent);
	return (
		<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
			<StatusPill kind={status.kind}>{status.label}</StatusPill>
			{agent.disabled_at !== null && (
				<span
					className="text-meta text-muted-foreground"
					title={`停用于 ${formatFullDateTime(agent.disabled_at)}`}
				>
					停用于 <span className="font-mono">{formatDateTime(agent.disabled_at)}</span>
				</span>
			)}
			{online && agent.preparing_since && <PreparingBadge since={agent.preparing_since} />}
			{update?.detail && (
				<span
					className={cn(
						"text-caption",
						update.kind === "danger" ? "text-danger" : "text-muted-foreground",
					)}
				>
					<UntrustedText text={update.detail} />
				</span>
			)}
			{!update && installing && agent.install?.package && (
				<span className="font-mono text-mono-sm text-muted-foreground">
					<UntrustedParts parts={installParts(agent.install)} />
				</span>
			)}
			{clockOffset && (
				<span
					className="text-meta text-warn"
					title={`Agent 时间与控制面时间不一致，测于 ${formatFullDateTime(clockOffset.measured_at)}`}
				>
					时间比控制面{formatClockOffset(clockOffset.offset_ms)}
				</span>
			)}
			{unavailable !== null && (
				<span className="text-meta">
					<span className="text-warn">不能被其它 Agent 调用</span>
					<span className="text-muted-foreground">
						{" "}
						· <UntrustedText text={unavailable} />
					</span>
				</span>
			)}
			{failed && agent.install && (
				<span className="text-meta text-danger">
					{/* 为别的项目的任务装的没有包名（#500）。 */}
					{agent.install.package ? (
						<>
							安装 <UntrustedParts parts={installParts(agent.install)} /> 失败
						</>
					) : (
						"安装节点包失败"
					)}
				</span>
			)}
		</div>
	);
}

/**
 * 最近一次连接用的凭据的提示（共享令牌、没有凭据，`authNotice`）：放在名称和版本、系统这些事实后面，不在状态后面：
 * 它比别的告警长，放在前面会把名称推到右边，扫一列名称就不方便了。头部右侧的「凭据」按钮就是它说的「换成 Agent 自己的凭据」的地方。
 */
function AuthNotice({ agent }: { agent: AgentView }) {
	const auth = authNotice(agent);
	if (auth === null) return null;
	return (
		<span data-slot="auth-notice" className="text-meta">
			<span className={auth.severity === "warn" ? "text-warn" : "text-ink-subtle"}>
				{auth.label}
			</span>
			<span className="text-muted-foreground"> · {auth.hint}</span>
		</span>
	);
}

/** 版本、系统、对外地址、最后在线。 */
function RackFacts({
	agent,
	controlPlaneVersion,
}: {
	agent: AgentView;
	controlPlaneVersion: string;
}) {
	const online = agent.status === "online";
	return (
		<div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-caption text-muted-foreground">
			<span className="font-mono text-ink-subtle">
				<UntrustedText text={agent.info.agent_version || "—"} />
			</span>
			{online && agent.version_mismatch && <span>控制面 {controlPlaneVersion}</span>}
			<span className="font-mono text-ink-subtle">
				<UntrustedParts
					parts={[untrusted(agent.info.os || "?"), fixed`/`, untrusted(agent.info.arch || "?")]}
				/>
			</span>
			<span>
				对外地址{" "}
				<span className="font-mono text-ink-subtle">
					<UntrustedText text={endpointLabel(agent.endpoint) || "—"} />
				</span>
				{agent.endpoint.address_source === "configured" && " · 安装时配置"}
			</span>
			<span>
				最后在线{" "}
				{online ? "现在" : <span className="font-mono">{formatDateTime(agent.last_seen_at)}</span>}
			</span>
		</div>
	);
}

/** 排队的任务，按排队顺序：写排队了多久、多久后排队超时，看得出是不是槽位不够。 */
function QueuedTasks({ tasks }: { tasks: QueuedTaskView[] }) {
	const now = useNow(true);
	const headingId = useId();
	return (
		<div>
			<div className="mb-1.5 flex items-center gap-2">
				<h3 id={headingId} className="m-0 text-caption font-medium text-ink-subtle">
					排队的任务
				</h3>
				<span className="font-mono text-mono text-muted-foreground">{tasks.length}</span>
			</div>
			<ul aria-labelledby={headingId} className="m-0 flex list-none flex-col gap-1 p-0">
				{tasks.map((task) => (
					<li
						key={task.task_id}
						className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-meta"
					>
						<StatusDot kind={nodeStatusView("queued").kind} />
						<NodeName node={task} className="text-body" />
						<span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-muted-foreground">
							<Truncate
								parts={[
									member("scenario.name", task.orchestration_name),
									fixed` · `,
									...taskChainLabel(task),
									fixed` · `,
									untrusted(attemptLabel(task.attempt)),
								]}
							/>
							<span className="flex-none font-mono text-mono-sm">{shortId(task.run_id)}</span>
						</span>
						<span className="flex-none text-ink-subtle">{queueTiming(task, now)}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** 底部列表的一项：分段的文字（包名@版本、能力 v版本）；节点包的版本带上它在节点包页的位置。 */
interface ListItem {
	parts: TextPart[];
	link?: { name: string; version: string };
}

/** 每项 `nowrap`（浏览器会在连字符处折行，`sfly-stub@0.1.0` 会被拆成两行）；有位置的项是行内链接，到节点包页的那个版本。 */
function PartsList({ items }: { items: readonly ListItem[] }) {
	const project = useProject();
	if (items.length === 0) return <span className="text-muted-foreground">无</span>;
	return (
		<span className="font-mono">
			{items.map((item, i) => (
				<span key={partsText(item.parts)} className="whitespace-nowrap">
					{item.link ? (
						<Link
							to="/p/$project/packages"
							params={{ project }}
							search={item.link}
							className={INLINE_LINK}
						>
							<UntrustedParts parts={item.parts} />
						</Link>
					) : (
						<UntrustedParts parts={item.parts} />
					)}
					{i < items.length - 1 && "、"}
				</span>
			))}
		</span>
	);
}

/** 其它 Agent 连接它用的 `地址:端口`（IPv6 地址加方括号）；没有端口（最近一次连接的版本低于最低支持版本）时只有地址。 */
function endpointLabel({ address, port }: AgentView["endpoint"]): string {
	if (port === null) return address;
	return `${address.includes(":") ? `[${address}]` : address}:${port}`;
}

/** 正在装、装失败的节点包：「包名@版本」，包名、版本各自是一段（Agent 报的）。 */
const installParts = (install: { package: string; version: string }): TextPart[] =>
	packageVersionParts(install.package, install.version);
