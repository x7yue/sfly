import type { DashboardSetup } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { ErrorState } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { StatusCapsule } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { ACTION } from "#/lib/copy";
import { member } from "#/lib/member-fields";
import { Button } from "@/components/ui/button";
import { ChevronRightIcon, PlusIcon, WorkflowIcon } from "@/components/ui/icon";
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
	headerPrimaryAction,
	headerSubtitleParts,
	type KpiCard,
	type PrepItem,
	prepDetailPlain,
	prepItems,
	WORKSPACE_EMPTY,
	WORKSPACE_TITLE,
	type WorkspacePhase,
	type WorkspaceRunRow,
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
	setup?: DashboardSetup | undefined;
	error?: unknown;
	onRetryLoad?: (() => void) | undefined;
	actions: WorkspaceActions;
}

/**
 * 03 工作台：03-A 运行概览（KPI 4 卡 + 最近运行表）与 03-B 首次使用空态（面板 + 三条准备项）。
 * 只摆布 model 算好的东西；数据请求在 Workspace.tsx。
 */
export function WorkspaceView({
	phase,
	project,
	generatedAt,
	kpis,
	rows,
	runsLoading,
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
	actions,
}: {
	project: string;
	kpis: KpiCard[];
	rows: WorkspaceRunRow[];
	loading: boolean | undefined;
	actions: WorkspaceActions;
}) {
	return (
		<div data-testid="run-summary" className="flex flex-col gap-7">
			<div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
				{kpis.map((card) => {
					const { id, label, value, note, pending } = card;
					return (
						<div
							key={id}
							data-slot="kpi-card"
							data-kpi={id}
							data-pending={pending ? "true" : undefined}
							className="flex h-28 min-w-0 flex-col justify-between rounded-lg border border-border bg-card px-4 py-3.5"
						>
							<span className="text-meta text-ink-subtle">{label}</span>
							<div className="flex min-w-0 flex-col">
								<span className="font-mono text-hero text-foreground tabular-nums">{value}</span>
								<span className="truncate text-caption text-muted-foreground">{note}</span>
							</div>
						</div>
					);
				})}
			</div>
			<section aria-labelledby="workspace-recent-runs" className="flex min-w-0 flex-col gap-3">
				<div className="flex items-center justify-between gap-3">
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
							<Skeleton className="h-3 w-1/3" />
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
		</div>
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
					className="font-mono text-mono text-primary no-underline hover:underline"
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
				<span className="font-mono text-mono text-muted-foreground">{row.startedAt}</span>
			</TableCell>
			<TableCell width="fit">
				<span className="inline-flex items-center gap-2 text-meta whitespace-nowrap">
					<Link
						to="/p/$project/runs/$id"
						params={{ project, id: row.id }}
						className="text-primary no-underline hover:underline"
					>
						查看
					</Link>
					{row.canRetry && actions.retry && (
						<button
							type="button"
							onClick={() => actions.retry?.(row)}
							className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-primary hover:underline"
						>
							{ACTION.retry}
						</button>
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
		"flex min-h-14 items-center gap-3.5 rounded-md border border-border bg-secondary px-3.5 py-2.5 no-underline";
	if (state === "next") {
		return (
			<li>
				<button
					type="button"
					data-slot="prep-item"
					data-prep-no={no}
					data-prep-state="next"
					onClick={actions.newScenario}
					aria-label={`${title}：${prepDetailPlain(item)}`}
					className={`${shell} w-full cursor-pointer text-left hover:bg-accent`}
				>
					{body}
					<span className="flex-none rounded-full bg-selection px-2.5 py-1 text-caption text-primary">
						{WORKSPACE_EMPTY.next}
					</span>
				</button>
			</li>
		);
	}
	const target = item.target === "/agents" ? "/p/$project/agents" : "/p/$project/packages";
	return (
		<li>
			<Link
				to={target}
				params={{ project }}
				data-slot="prep-item"
				data-prep-no={no}
				data-prep-state={state}
				className={`${shell} hover:bg-accent`}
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
