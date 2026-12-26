import type { DashboardSetup } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { ErrorState } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { StatusCapsule, StatusDot, type StatusKind } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { ACTION } from "#/lib/copy";
import { member } from "#/lib/member-fields";
import { Button } from "@/components/ui/button";
import {
	BotIcon,
	ChevronRightIcon,
	HistoryIcon,
	LayersIcon,
	PackageIcon,
	PlusIcon,
	WorkflowIcon,
} from "@/components/ui/icon";
import { RowButton } from "@/components/ui/row-button";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Truncate } from "@/components/ui/truncate";
import {
	type AttentionRun,
	attentionRuns as defaultAttention,
	headerPrimaryAction,
	headerSubtitleParts,
	type KpiCard,
	type PrepItem,
	prepDetailPlain,
	prepItems,
	runDistribution,
	WORKSPACE_EMPTY,
	WORKSPACE_TITLE,
	type WorkspaceAgentStats,
	type WorkspacePhase,
	type WorkspaceRunRow,
	type WorkspaceRunStats,
} from "./workspace-model";

interface WorkspaceActions {
	newScenario: () => void;
	/** 失败行的「重试」：打开该场景的运行抽屉（控制面没有单独的重试运行接口）。 */
	retry?: ((row: WorkspaceRunRow) => void) | undefined;
}

export interface WorkspaceViewProps {
	phase: WorkspacePhase;
	project: string;
	generatedAt?: string | undefined;
	kpis?: KpiCard[] | undefined;
	rows?: WorkspaceRunRow[] | undefined;
	runsLoading?: boolean | undefined;
	/** 控制台统计的运行数字（最近 24 小时窗口）：状态分布与摘要条。 */
	stats?: WorkspaceRunStats | undefined;
	/** 控制台统计的 Agent 槽位与在线数：右侧信息轨。 */
	agents?: WorkspaceAgentStats | undefined;
	/** 窗口内失败的运行：右侧信息轨「需要关注」。 */
	attention?: AttentionRun[] | undefined;
	setup?: DashboardSetup | undefined;
	error?: unknown;
	onRetryLoad?: (() => void) | undefined;
	actions: WorkspaceActions;
}

/**
 * 03 工作台：03-A 运行概览（上方 4 列 KPI；下方左侧最近运行表 + 状态分布条，右侧 400px 信息轨）
 * 与 03-B 首次使用空态（面板 + 三条准备项）。只摆布 model 算好的东西；数据请求在 Workspace.tsx。
 */
export function WorkspaceView({
	phase,
	project,
	generatedAt,
	kpis,
	rows,
	runsLoading,
	stats,
	agents,
	attention,
	setup,
	error,
	onRetryLoad,
	actions,
}: WorkspaceViewProps) {
	const headerAction = headerPrimaryAction(phase);
	return (
		<Page>
			<PageHeader
				title={WORKSPACE_TITLE}
				description={<UntrustedParts parts={headerSubtitleParts(phase, project, generatedAt)} />}
				actions={
					headerAction === "new-scenario" ? (
						<Button variant="primary" onClick={actions.newScenario}>
							<PlusIcon />
							{ACTION.newScenario}
						</Button>
					) : undefined
				}
			/>
			{error !== undefined ? (
				<ErrorState title="无法加载工作台数据" error={error} onRetry={onRetryLoad} />
			) : phase === "first-use" && setup ? (
				<FirstUse setup={setup} project={project} actions={actions} />
			) : (
				<Overview
					project={project}
					kpis={kpis ?? []}
					rows={rows ?? []}
					loading={runsLoading}
					stats={stats}
					agents={agents}
					attention={attention ?? defaultAttention([])}
					actions={actions}
				/>
			)}
		</Page>
	);
}

function Overview({
	project,
	kpis,
	rows,
	loading,
	stats,
	agents,
	attention,
	actions,
}: {
	project: string;
	kpis: KpiCard[];
	rows: WorkspaceRunRow[];
	loading: boolean | undefined;
	stats: WorkspaceRunStats | undefined;
	agents: WorkspaceAgentStats | undefined;
	attention: AttentionRun[];
	actions: WorkspaceActions;
}) {
	return (
		<div data-testid="run-summary" className="flex flex-col gap-4">
			<div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
				{kpis.map((card) => (
					<KpiCell key={card.id} card={card} />
				))}
			</div>
			<div className="grid min-w-0 items-start gap-4 min-[1500px]:grid-cols-[minmax(0,1fr)_400px]">
				<div className="flex min-w-0 flex-col gap-4">
					<section aria-labelledby="workspace-recent-runs" className="flex min-w-0 flex-col gap-3">
						<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
							<h2 id="workspace-recent-runs" className="m-0 text-lead text-foreground">
								最近运行
							</h2>
							<Link
								to="/p/$project/runs"
								params={{ project }}
								className="inline-flex items-center gap-1 text-meta text-primary no-underline hover:underline"
							>
								查看全部运行
								<ChevronRightIcon aria-hidden="true" className="size-4" />
							</Link>
						</div>
						<Panel>
							{loading && rows.length === 0 ? (
								<div className="flex flex-col gap-2 p-4">
									<Skeleton className="h-4 w-1/3" />
									<Skeleton className="h-8 w-full" />
								</div>
							) : (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead width="fit">运行号</TableHead>
											<TableHead width="grow">场景</TableHead>
											<TableHead width="fit">状态</TableHead>
											<TableHead width="fit">耗时</TableHead>
											<TableHead width="fit">触发人</TableHead>
											<TableHead width="fit">开始时间</TableHead>
											<TableHead width="fit">操作</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{rows.map((row) => (
											<RunRow key={row.id} row={row} project={project} actions={actions} />
										))}
									</TableBody>
								</Table>
							)}
						</Panel>
					</section>
					{stats && <RunDistributionSection stats={stats} />}
				</div>
				<aside aria-label="工作台信息" className="flex min-w-0 flex-col gap-4">
					<AttentionPanel project={project} attention={attention} />
					{agents && <AgentStatusPanel project={project} agents={agents} />}
					<ShortcutPanel project={project} />
				</aside>
			</div>
		</div>
	);
}

function KpiCell({ card }: { card: KpiCard }) {
	const { id, label, value, note } = card;
	return (
		<div
			data-slot="kpi-card"
			data-kpi={id}
			className="flex h-28 min-w-0 flex-col justify-between rounded-lg border border-border bg-card p-4"
		>
			<div className="flex items-center justify-between gap-2">
				<span className="text-meta text-ink-subtle">{label}</span>
				{id === "running" && value !== "0" && <StatusDot kind="running" />}
			</div>
			<div className="flex min-w-0 flex-col">
				<span className="font-mono text-hero text-foreground tabular-nums">{value}</span>
				<span className="truncate text-caption text-muted-foreground">{note}</span>
			</div>
		</div>
	);
}

const DISTRIBUTION_TONE: Record<string, string> = {
	success: "bg-(--ok)",
	failed: "bg-(--danger)",
	cancelled: "bg-(--skipped)",
};

const DISTRIBUTION_DOT: Record<string, StatusKind> = {
	success: "ok",
	failed: "danger",
	cancelled: "skipped",
};

function RunDistributionSection({ stats }: { stats: WorkspaceRunStats }) {
	const distribution = runDistribution(stats);
	const ended = distribution.segments.filter((segment) => segment.id !== "running");
	const total = distribution.ended;
	const percent = (count: number) => (total > 0 ? `${Math.round((count / total) * 100)}%` : "0%");
	return (
		<section aria-labelledby="workspace-run-distribution" className="flex min-w-0 flex-col gap-3">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h2 id="workspace-run-distribution" className="m-0 text-lead text-foreground">
					近期运行状态分布
				</h2>
				<span className="text-meta text-muted-foreground tabular-nums">
					最近 24 小时 · 已结束 {distribution.ended} 次 · 运行中 {stats.running} 次 · 排队任务{" "}
					{stats.queued_tasks} 个
				</span>
			</div>
			<Panel>
				<div className="flex flex-col gap-4 p-4">
					{total === 0 ? (
						<p className="m-0 text-meta text-muted-foreground">最近 24 小时还没有结束的运行。</p>
					) : (
						<div
							role="img"
							aria-label={`最近 24 小时结束的 ${total} 次运行：${ended
								.map((segment) => `${segment.label} ${segment.count}`)
								.join("、")}`}
							className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
						>
							{ended
								.filter((segment) => segment.count > 0)
								.map((segment) => (
									<span
										key={segment.id}
										className={cn("h-full", DISTRIBUTION_TONE[segment.id])}
										style={{ width: `${(segment.count / total) * 100}%` }}
									/>
								))}
						</div>
					)}
					<ul className="m-0 flex list-none flex-wrap items-center gap-x-6 gap-y-2 p-0">
						{ended.map((segment) => (
							<li key={segment.id} className="flex items-center gap-2 text-meta">
								<StatusDot kind={DISTRIBUTION_DOT[segment.id] ?? "skipped"} size="sm" />
								<span className="text-ink-subtle">{segment.label}</span>
								<span className="font-mono text-mono text-foreground tabular-nums">
									{segment.count}
								</span>
								<span className="font-mono text-mono-sm text-muted-foreground tabular-nums">
									{percent(segment.count)}
								</span>
							</li>
						))}
						<li className="ml-auto flex items-center gap-2 text-meta">
							<StatusDot kind="running" size="sm" />
							<span className="text-ink-subtle">此刻运行中</span>
							<span className="font-mono text-mono text-foreground tabular-nums">
								{stats.running}
							</span>
							<span className="font-mono text-mono-sm text-muted-foreground tabular-nums">
								{stats.running_tasks} 个任务执行中
							</span>
						</li>
					</ul>
				</div>
			</Panel>
		</section>
	);
}

function AttentionPanel({ project, attention }: { project: string; attention: AttentionRun[] }) {
	return (
		<Panel aria-labelledby="workspace-attention" className="flex flex-col gap-3 p-4">
			<div className="flex items-baseline justify-between gap-3">
				<h2 id="workspace-attention" className="m-0 text-lead text-foreground">
					需要关注
				</h2>
				<span className="font-mono text-mono text-muted-foreground tabular-nums">
					{attention.length}
				</span>
			</div>
			{attention.length === 0 ? (
				<p className="m-0 text-meta text-muted-foreground">最近 24 小时没有失败的运行。</p>
			) : (
				<ul className="m-0 flex list-none flex-col p-0">
					{attention.map((run) => (
						<li key={run.id} className="border-b border-border last:border-b-0">
							<Link
								to="/p/$project/runs/$id"
								params={{ project, id: run.id }}
								className="flex min-w-0 flex-col gap-1 rounded-md px-2 py-2 no-underline transition-colors hover:bg-accent"
							>
								<span className="flex min-w-0 items-center gap-2">
									<StatusDot kind="danger" size="sm" />
									<Truncate untrusted className="min-w-0 flex-1 text-body-strong text-foreground">
										{run.scenarioName}
									</Truncate>
								</span>
								{run.nodeLabel && (
									<span className="truncate pl-4 text-caption text-muted-foreground">
										节点 <UntrustedText text={run.nodeLabel} />
									</span>
								)}
								{run.headline && (
									<span className="line-clamp-2 pl-4 text-caption text-ink-subtle wrap-anywhere">
										<UntrustedText text={run.headline} />
									</span>
								)}
							</Link>
						</li>
					))}
				</ul>
			)}
		</Panel>
	);
}

function AgentStatusPanel({ project, agents }: { project: string; agents: WorkspaceAgentStats }) {
	const ratio = agents.slots > 0 ? Math.max(0, Math.min(1, agents.used_slots / agents.slots)) : 0;
	const free = Math.max(0, agents.slots - agents.used_slots);
	return (
		<Panel aria-labelledby="workspace-agents" className="flex flex-col gap-4 p-4">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h2 id="workspace-agents" className="m-0 text-lead text-foreground">
					Agent 槽位与在线状态
				</h2>
				<Link
					to="/p/$project/agents"
					params={{ project }}
					className="inline-flex items-center gap-1 text-meta text-primary no-underline hover:underline"
				>
					Agent 管理
					<ChevronRightIcon aria-hidden="true" className="size-4" />
				</Link>
			</div>
			<dl className="m-0 grid grid-cols-3 gap-2">
				{(
					[
						["在线", agents.online],
						["离线", agents.offline],
						["停用", agents.disabled],
					] as const
				).map(([label, value]) => (
					<div
						key={label}
						className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-secondary px-3 py-2"
					>
						<dt className="text-caption text-muted-foreground">{label}</dt>
						<dd className="m-0 font-mono text-lead text-foreground tabular-nums">{value}</dd>
					</div>
				))}
			</dl>
			<div className="flex flex-col gap-2">
				<div className="flex items-baseline justify-between gap-3">
					<span className="text-meta text-ink-subtle">槽位占用</span>
					<span className="font-mono text-mono text-foreground tabular-nums">
						{agents.used_slots} / {agents.slots}
					</span>
				</div>
				<div
					role="img"
					aria-label={`槽位已用 ${agents.used_slots} / ${agents.slots}`}
					className="h-2 w-full overflow-hidden rounded-full bg-muted"
				>
					<div
						className="h-full rounded-full bg-(--running)"
						style={{ width: `${Math.round(ratio * 100)}%` }}
					/>
				</div>
				<span className="text-caption text-muted-foreground tabular-nums">
					{agents.slots > 0 ? `${free} 个空闲槽位` : "当前没有在线槽位"}
				</span>
			</div>
		</Panel>
	);
}

const SHORTCUTS = [
	{ to: "/p/$project/orchestrations", label: "场景编排", Icon: LayersIcon },
	{ to: "/p/$project/runs", label: "运行记录", Icon: HistoryIcon },
	{ to: "/p/$project/agents", label: "Agent 管理", Icon: BotIcon },
	{ to: "/p/$project/packages", label: "节点包", Icon: PackageIcon },
] as const;

function ShortcutPanel({ project }: { project: string }) {
	return (
		<Panel aria-labelledby="workspace-shortcuts" className="flex flex-col gap-2 p-4">
			<h2 id="workspace-shortcuts" className="m-0 text-lead text-foreground">
				快捷入口
			</h2>
			<nav aria-label="快捷入口" className="flex flex-col gap-1">
				{SHORTCUTS.map(({ to, label, Icon }) => (
					<Link
						key={to}
						to={to}
						params={{ project }}
						className="flex min-h-10 items-center gap-3 rounded-md px-2 text-body text-ink-subtle no-underline transition-colors hover:bg-accent hover:text-foreground"
					>
						<Icon aria-hidden="true" className="size-4 flex-none text-muted-foreground" />
						<span className="min-w-0 flex-1 truncate">{label}</span>
						<ChevronRightIcon
							aria-hidden="true"
							className="size-4 flex-none text-muted-foreground"
						/>
					</Link>
				))}
			</nav>
		</Panel>
	);
}

function RunRow({
	row,
	project,
	actions,
}: {
	row: WorkspaceRunRow;
	project: string;
	actions: WorkspaceActions;
}) {
	return (
		<TableRow>
			<TableCell width="fit">
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: row.id }}
					data-testid="run-status"
					data-slot="run-id"
					className="inline-flex h-6 items-center font-mono text-mono text-primary no-underline hover:underline"
				>
					{row.number}
				</Link>
			</TableCell>
			<TableCell width="grow">
				<Truncate parts={[member("scenario.name", row.scenarioName)]} />
			</TableCell>
			<TableCell width="fit">
				<StatusCapsule kind={row.status.kind} label={row.status.label} />
			</TableCell>
			<TableCell width="fit">
				<span className="font-mono text-mono text-foreground tabular-nums">{row.duration}</span>
			</TableCell>
			<TableCell width="fit" className="text-body text-foreground">
				{row.triggeredBy}
			</TableCell>
			<TableCell width="fit">
				<span className="font-mono text-mono text-muted-foreground tabular-nums">
					{row.startedAt}
				</span>
			</TableCell>
			<TableCell width="fit">
				<span className="inline-flex items-center gap-3 text-meta whitespace-nowrap">
					<Link
						to="/p/$project/runs/$id"
						params={{ project, id: row.id }}
						className="text-primary no-underline hover:underline"
					>
						查看
					</Link>
					{row.canRetry && actions.retry && (
						<Button
							type="button"
							variant="link"
							size="sm"
							onClick={() => actions.retry?.(row)}
							className="text-meta text-primary no-underline hover:text-primary hover:underline"
						>
							{ACTION.retry}
						</Button>
					)}
				</span>
			</TableCell>
		</TableRow>
	);
}

/** 03-B：面板内的空态（图标泡 52、标题 20/28、说明、唯一 accent 主按钮）与三条准备项。 */
function FirstUse({
	setup,
	project,
	actions,
}: {
	setup: DashboardSetup;
	project: string;
	actions: WorkspaceActions;
}) {
	const items = prepItems(setup);
	return (
		<Panel>
			<section
				aria-labelledby="workspace-empty-title"
				data-testid="getting-started"
				className="flex flex-col items-center px-6 py-14 text-center"
			>
				<div
					aria-hidden="true"
					className="grid size-12 place-items-center rounded-full border border-border bg-muted text-muted-foreground"
				>
					<WorkflowIcon className="size-5" />
				</div>
				<h2 id="workspace-empty-title" className="m-0 mt-4 text-section text-foreground">
					{WORKSPACE_EMPTY.title}
				</h2>
				<p className="m-0 mt-2 max-w-[40em] text-body text-ink-subtle">
					{WORKSPACE_EMPTY.description}
				</p>
				<Button variant="primary" className="mt-5" onClick={actions.newScenario}>
					<PlusIcon />
					{WORKSPACE_EMPTY.action}
				</Button>
				<ul className="m-0 mt-9 flex w-full max-w-2xl list-none flex-col gap-2 p-0 text-left">
					{items.map((item) => (
						<PrepRow key={item.no} item={item} project={project} actions={actions} />
					))}
				</ul>
			</section>
		</Panel>
	);
}

function PrepRow({
	item,
	project,
	actions,
}: {
	item: PrepItem;
	project: string;
	actions: WorkspaceActions;
}) {
	const { no, title, state } = item;
	const detail = <UntrustedParts parts={item.detail} />;
	const body = (
		<>
			<span
				aria-hidden="true"
				className="grid size-6 flex-none place-items-center rounded-full border border-border bg-muted font-mono text-caption text-ink-subtle"
			>
				{no}
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="text-body text-foreground">{title}</span>
				<span className="truncate text-caption text-muted-foreground">{detail}</span>
			</span>
		</>
	);
	const shell =
		"flex min-h-14 items-center gap-3 rounded-md border border-border bg-secondary px-4 py-2 no-underline";
	const prepMeta = {
		"data-slot": "prep-item",
		"data-prep-no": no,
	} as const;
	if (state === "next") {
		return (
			<li>
				<RowButton
					type="button"
					{...prepMeta}
					data-prep-state="next"
					onClick={actions.newScenario}
					aria-label={`${title}：${prepDetailPlain(item)}`}
					className={cn(shell, "w-full cursor-pointer text-left hover:bg-accent")}
				>
					{body}
					<span className="flex-none rounded-full bg-selection px-2 py-1 text-caption text-primary">
						{WORKSPACE_EMPTY.next}
					</span>
				</RowButton>
			</li>
		);
	}
	const target = item.target === "/agents" ? "/p/$project/agents" : "/p/$project/packages";
	return (
		<li>
			<Link
				to={target}
				params={{ project }}
				{...prepMeta}
				data-prep-state={state}
				className={cn(shell, "hover:bg-accent")}
			>
				{body}
				{state === "ready" ? (
					<StatusCapsule kind="ok" label={WORKSPACE_EMPTY.ready} />
				) : (
					<span className="flex-none text-caption text-primary">去处理</span>
				)}
			</Link>
		</li>
	);
}
