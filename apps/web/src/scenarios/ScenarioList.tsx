import type { LastRun, OrchestrationSummary } from "@sfly/schema";
import { Link, useNavigate } from "@tanstack/react-router";
import {
	createContext,
	type ReactNode,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { DataTable, dataColumns } from "#/components/data-table";
import { runStatusView, STATUS, StatusDot } from "#/components/status";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { controlPlaneNow } from "#/lib/control-plane-time";
import { ACTION, AGENT_STATUS_LABEL, MESSAGE, TERM } from "#/lib/copy";
import { formatDateTime, formatSpan } from "#/lib/format";
import { useProject } from "#/lib/project";
import { foldTextLayout, untrustedPlain } from "#/lib/untrusted-text";
import { RunPresetsDialog } from "#/presets/RunPresetsDialog";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	ArchiveIcon,
	BellIcon,
	CopyIcon,
	HistoryIcon,
	InboxArrowUpIcon,
	MoreHorizontalIcon,
	PencilLineIcon,
	PlayIcon,
	SlidersIcon,
	StarIcon,
	WorkflowIcon,
} from "@/components/ui/icon";
import { VersionTag } from "@/components/ui/small-parts";
import { Truncate } from "@/components/ui/truncate";
import {
	ArchiveScenarioDialog,
	CopyScenarioDialog,
	EditScenarioDialog,
	useUnarchiveScenario,
} from "./dialogs";
import { isNameTruncated, versionState, versionTagText } from "./list-model";
import { RunNotificationDialog } from "./RunNotificationDialog";

/** 场景列表的卡片视图与表格视图。 */

/** 引用的 Agent 与在线状态：默认 Agent 在前；有不在线的提示任务会排队。表格里芯片不折行、提示放在芯片下面一行。 */
function AgentChips({
	scenario,
	nowrap = false,
}: {
	scenario: OrchestrationSummary;
	nowrap?: boolean;
}) {
	if (scenario.agents.length === 0) {
		return <span className="text-meta text-muted-foreground">未选择 Agent</span>;
	}
	const offline = scenario.agents.filter((a) => a.status !== "online").length;
	const chips = scenario.agents.map((a) => {
		// 停用的写「已停用」（#781）：状态是 offline，但不是掉线，和 Agent 页、选 Agent 的下拉同一个说法。
		const state =
			a.status === "unknown"
				? "未注册"
				: a.disabled_at !== null
					? AGENT_STATUS_LABEL.disabled
					: AGENT_STATUS_LABEL[a.status];
		return (
			<span
				key={a.name}
				title={`${untrustedPlain(a.name)}${a.default ? "（默认 Agent）" : ""} · ${state}`}
				className={cn(
					"inline-flex h-6 items-center gap-1 rounded-md border border-border bg-secondary px-2 font-mono text-mono-sm whitespace-nowrap",
					a.default ? "text-foreground" : "text-ink-subtle",
					a.status !== "online" && "border-dashed text-muted-foreground",
				)}
			>
				<StatusDot kind={a.status === "online" ? "ok" : "skipped"} />
				<UntrustedText text={a.name} />
				<span className="sr-only">
					（{a.default ? "默认 Agent，" : ""}
					{state}）
				</span>
			</span>
		);
	});
	const note = offline > 0 && (
		<span className="text-caption whitespace-nowrap text-warn">{offline} 个不在线，任务会排队</span>
	);
	if (nowrap) {
		return (
			<div className="flex flex-col items-start gap-1">
				<div className="flex flex-nowrap items-center gap-2">{chips}</div>
				{note}
			</div>
		);
	}
	return (
		<div className="flex flex-wrap items-center gap-2">
			{chips}
			{note}
		</div>
	);
}

/** 最近一次运行：状态、开始时间、触发人、耗时；运行中时状态可以直接进入监控页。 */
function LastRunInfo({ run, className }: { run: LastRun | null; className?: string }) {
	const project = useProject();
	if (!run) return <span className="text-muted-foreground">{MESSAGE.neverRun}</span>;
	// 取消后等待清理的运行显示为「取消中」（故事 70）。
	const status = runStatusView(run.status, { cancelling: run.cancelling });
	const end = run.ended_at ? new Date(run.ended_at).getTime() : controlPlaneNow();
	// 04-A 的「上次运行」行：6px 状态点 + 13/18 文字；执行中的点带脉冲（一屏里每个执行中的对象只在它的前沿打开一处）。
	const pill = (
		<span
			data-status={status.kind}
			className={cn(
				"inline-flex items-center gap-2 text-caption font-medium whitespace-nowrap",
				STATUS[status.kind].text,
			)}
		>
			<StatusDot kind={status.kind} size="sm" pulse />
			{status.label}
		</span>
	);
	return (
		<span className={cn("inline-flex flex-nowrap items-center gap-2 whitespace-nowrap", className)}>
			{run.status === "running" ? (
				<Link
					to="/p/$project/runs/$id"
					params={{ project, id: run.id }}
					aria-label={`${status.label}，进入运行监控`}
				>
					{pill}
				</Link>
			) : (
				pill
			)}
			<span className="font-mono">{formatDateTime(run.started_at)}</span>
			<span className="@max-[22.5rem]/scenario:hidden">{run.triggered_by}</span>
			<span className="font-mono">
				{formatSpan(end - new Date(run.started_at).getTime(), !run.ended_at)}
			</span>
		</span>
	);
}

type OpenRunDrawer = (scenario: OrchestrationSummary, from: HTMLElement | null) => void;
const RunDrawerContext = createContext<OpenRunDrawer>(() => {});

/**
 * 场景列表页的运行抽屉：放在页面一级，列表刷新、筛选让卡片消失时抽屉照常显示；离开页面时随页面关闭。
 * 预检问题的「前往」进入编排画布并选中该节点。
 */
export function ScenarioRunDrawer({ children }: { children: ReactNode }) {
	const project = useProject();
	const navigate = useNavigate();
	const [target, setTarget] = useState<OrchestrationSummary | null>(null);
	const [open, setOpen] = useState(false);
	const returnFocus = useRef<HTMLElement | null>(null);
	const openDrawer: OpenRunDrawer = (scenario, from) => {
		returnFocus.current = from;
		setTarget(scenario);
		setOpen(true);
	};
	return (
		<RunDrawerContext.Provider value={openDrawer}>
			{children}
			{target && (
				<RunDrawer
					open={open}
					onOpenChange={setOpen}
					finalFocus={returnFocus}
					orchestrationId={target.id}
					name={target.name}
					description={target.description}
					onLocate={(node) =>
						navigate({
							to: "/p/$project/orchestrations/$id",
							params: { project, id: target.id },
							search: { node },
						})
					}
				/>
			)}
		</RunDrawerContext.Provider>
	);
}

/**
 * 卡片和表格行共用的操作：「运行」常驻，「更多」菜单含版本历史、复制、编辑名称和说明、运行通知、运行预设、归档；
 * 已归档的场景只能恢复，或者查看它的运行记录，再加运行预设（预设在归档期间原样保留，也能修改）：只有这一项，直接放一个按钮，
 * 不放只有一项的「更多」菜单（#1088）。
 * 「运行」打开运行抽屉（ScenarioRunDrawer）。
 * 进入编排画布用场景名称的链接，这里不放去同一处的按钮。
 */
function ScenarioActions({ scenario }: { scenario: OrchestrationSummary }) {
	const project = useProject();
	const navigate = useNavigate();
	const more = useRef<HTMLButtonElement>(null);
	const [dialog, setDialog] = useState<"copy" | "edit" | "notify" | "presets" | "archive" | null>(
		null,
	);
	const openRunDrawer = useContext(RunDrawerContext);
	const unarchive = useUnarchiveScenario();
	const close = (open: boolean) => {
		if (!open) setDialog(null);
	};
	const running = scenario.last_run?.status === "running";
	// 没归档的场景在「更多操作」菜单里，归档的场景是一个按钮（见下面）。
	const presetsItem = (
		<DropdownMenuItem onClick={() => setDialog("presets")}>
			<SlidersIcon />
			{TERM.runPreset}…
		</DropdownMenuItem>
	);
	const presets = (
		<RunPresetsDialog
			scenario={scenario}
			open={dialog === "presets"}
			onOpenChange={close}
			returnFocus={more}
		/>
	);

	if (scenario.archived_at) {
		// 已归档的场景不能再运行，历史运行仍可回看（故事 26）。
		return (
			<>
				{/* 用 aria-disabled 而不是 disabled：被禁用的按钮会丢掉焦点，卡片随后被移走时焦点就没有去处了。 */}
				<Button
					size="sm"
					aria-disabled={unarchive.isPending || undefined}
					className="aria-disabled:opacity-40"
					onClick={() => {
						if (!unarchive.isPending) unarchive.mutate(scenario);
					}}
				>
					<InboxArrowUpIcon />
					恢复
				</Button>
				<Link
					to="/p/$project/runs"
					params={{ project }}
					search={{ scenario: scenario.id }}
					className={buttonVariants({ size: "sm", variant: "ghost" })}
				>
					<HistoryIcon />
					{ACTION.openRuns}
				</Link>
				<Button
					ref={more}
					variant="ghost"
					size="icon-sm"
					aria-label={`${TERM.runPreset}…`}
					title={`${TERM.runPreset}…`}
					onClick={() => setDialog("presets")}
				>
					<SlidersIcon />
				</Button>
				{presets}
			</>
		);
	}
	return (
		<>
			<Button size="sm" onClick={(e) => openRunDrawer(scenario, e.currentTarget)}>
				<PlayIcon />
				运行
			</Button>
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={more}
					render={<Button variant="ghost" size="icon-sm" aria-label="更多操作" />}
				>
					<MoreHorizontalIcon />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" sideOffset={8} className="w-48">
					<DropdownMenuItem
						onClick={() =>
							navigate({
								to: "/p/$project/orchestrations/$id/versions",
								params: { project, id: scenario.id },
							})
						}
					>
						<HistoryIcon />
						版本历史
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setDialog("copy")}>
						<CopyIcon />
						复制场景…
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setDialog("edit")}>
						<PencilLineIcon />
						编辑名称和说明…
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setDialog("notify")}>
						<BellIcon />
						{TERM.runNotification}…
					</DropdownMenuItem>
					{presetsItem}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						variant="danger"
						disabledReason={running ? "运行中不可归档" : null}
						onClick={() => setDialog("archive")}
					>
						<ArchiveIcon />
						归档…
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<CopyScenarioDialog
				scenario={scenario}
				open={dialog === "copy"}
				onOpenChange={close}
				returnFocus={more}
			/>
			<EditScenarioDialog
				scenario={scenario}
				open={dialog === "edit"}
				onOpenChange={close}
				returnFocus={more}
			/>
			<RunNotificationDialog
				scenario={scenario}
				open={dialog === "notify"}
				onOpenChange={close}
				returnFocus={more}
			/>
			{presets}
			<ArchiveScenarioDialog
				scenario={scenario}
				open={dialog === "archive"}
				onOpenChange={close}
				returnFocus={more}
			/>
		</>
	);
}

/** 卡片状态点：取最近一次运行的状态；从未运行过按 skipped（和「从未运行」同一口径）。 */
function cardStatusKind(run: LastRun | null) {
	return run ? runStatusView(run.status, { cancelling: run.cancelling }).kind : "skipped";
}

/** 收藏星标（04-A）：已收藏 accent-hover 实心，未收藏 fg-3 空心；点它只切换收藏，不进入编排。 */
function FavoriteStar({ favorite, onToggle }: { favorite: boolean; onToggle: () => void }) {
	const label = favorite ? "取消收藏" : "收藏";
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={label}
			aria-pressed={favorite}
			title={label}
			onClick={(e) => {
				e.stopPropagation();
				onToggle();
			}}
			className="size-6 flex-none text-muted-foreground hover:text-foreground"
		>
			<StarIcon
				aria-hidden="true"
				className={cn("size-4", favorite && "text-(--primary) [&_path]:fill-current")}
			/>
		</Button>
	);
}

/**
 * 04-A 场景卡：状态点 8px + 名称（最多 2 行，真被截断才给 tooltip）+ 星标；meta mono 一行；
 * 说明与引用的 Agent；版本 tag；分隔线；上次运行一行；底部操作。整张卡进入编排用名称链接（data-list-primary）。
 */
function ScenarioCard({
	scenario,
	favorite,
	onToggleFavorite,
}: {
	scenario: OrchestrationSummary;
	favorite: boolean;
	onToggleFavorite: (id: string) => void;
}) {
	const project = useProject();
	const run = scenario.last_run;
	const statusKind = cardStatusKind(run);
	const nameRef = useRef<HTMLAnchorElement>(null);
	const [nameTruncated, setNameTruncated] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: 名称变了要重新量截断（ResizeObserver 只跟尺寸变化）
	useLayoutEffect(() => {
		const el = nameRef.current;
		if (!el) return;
		const measure = () => setNameTruncated(isNameTruncated(el.scrollHeight, el.clientHeight));
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [scenario.name]);
	return (
		<article
			aria-label={untrustedPlain(scenario.name)}
			data-list-item
			data-status={statusKind}
			className="@container/scenario flex flex-col rounded-lg border border-border bg-card transition-colors hover:border-border-strong has-[:focus-visible]:border-border-strong"
		>
			<div className="flex flex-1 flex-col gap-2 px-4 pt-3 pb-3">
				<div className="flex items-start gap-2">
					<span className="mt-2 flex-none">
						<StatusDot kind={statusKind} />
					</span>
					<h2
						className="m-0 min-w-0 flex-1 text-lead"
						title={nameTruncated ? untrustedPlain(scenario.name) : undefined}
						data-truncated={nameTruncated || undefined}
					>
						<Link
							ref={nameRef}
							to="/p/$project/orchestrations/$id"
							params={{ project, id: scenario.id }}
							data-list-primary
							data-truncate-wrap
							className="line-clamp-2 hover:underline"
						>
							<UntrustedText text={scenario.name} />
						</Link>
					</h2>
					<FavoriteStar favorite={favorite} onToggle={() => onToggleFavorite(scenario.id)} />
				</div>
				<div className="flex flex-nowrap items-center gap-2 font-mono text-mono-sm whitespace-nowrap text-muted-foreground">
					<span className="truncate">
						{scenario.node_count} 节点
						{scenario.subflow_count > 0 && ` · ${scenario.subflow_count} 子流程`} · 更新{" "}
						{formatDateTime(scenario.updated_at)}
					</span>
				</div>
				{scenario.description && (
					<p className="m-0 line-clamp-1 text-caption text-ink-subtle">
						{/* 说明是多行的正文：换行、制表符是排版，不写成异常的字符。 */}
						<UntrustedText text={scenario.description} mode="text" />
					</p>
				)}
				<div className="flex flex-wrap items-center gap-2">
					<VersionTag state={versionState(scenario)} className="font-mono">
						{versionTagText(scenario)}
					</VersionTag>
					<AgentChips scenario={scenario} />
				</div>
			</div>
			<div className="mx-4 border-t border-border" />
			<div className="mt-2 mb-1 flex flex-nowrap items-center gap-2 px-4 text-caption whitespace-nowrap text-muted-foreground">
				最近运行 <LastRunInfo run={run} />
			</div>
			<footer className="flex items-center gap-2 border-t border-border px-4 py-2">
				<ScenarioActions scenario={scenario} />
				<span className="flex-1" />
				<span className="text-caption text-muted-foreground">
					{scenario.archived_at
						? `归档于 ${formatDateTime(scenario.archived_at)}`
						: `更新于 ${formatDateTime(scenario.updated_at)}`}
				</span>
			</footer>
		</article>
	);
}

/** 最小 340px：再窄「最近运行」一行放不下，LastRunInfo 在卡片窄于 360px 时先去掉触发人。 */
export function ScenarioCards({
	scenarios,
	favorites,
	onToggleFavorite,
}: {
	scenarios: OrchestrationSummary[];
	favorites: ReadonlySet<string>;
	onToggleFavorite: (id: string) => void;
}) {
	return (
		<div className="grid grid-cols-[repeat(auto-fill,minmax(340px,1fr))] gap-4 min-[1500px]:grid-cols-4">
			{scenarios.map((s) => (
				<ScenarioCard
					key={s.id}
					scenario={s}
					favorite={favorites.has(s.id)}
					onToggleFavorite={onToggleFavorite}
				/>
			))}
		</div>
	);
}

/** 表格里场景名的链接（列定义在组件之外，项目在这里取页面所在的项目）。 */
function ScenarioTableLink({ id, ...props }: { id: string } & React.ComponentProps<"a">) {
	const project = useProject();
	return (
		<Link
			{...props}
			to="/p/$project/orchestrations/$id"
			params={{ project, id }}
			data-list-primary
		/>
	);
}

/** 表格视图的列（TanStack Table）。 */
const tableColumns = dataColumns<OrchestrationSummary>((col) =>
	col.columns([
		col.display({
			id: "name",
			header: "场景",
			meta: { width: "grow" },
			cell: ({ row: { original: s } }) => (
				<div className="flex min-w-0 flex-col gap-1">
					<div className="flex min-w-0 items-center gap-2">
						<WorkflowIcon aria-hidden className="size-4 flex-none text-muted-foreground" />
						<Truncate
							untrusted
							render={<ScenarioTableLink id={s.id} />}
							className="text-body-strong hover:underline"
						>
							{s.name}
						</Truncate>
					</div>
					{/* 说明是多行的正文，这里只有一行：排版的字符折成空格再截断（和卡片同一个正文规则）。没有说明时和卡片一样不写（#1088）。 */}
					{s.description && (
						<Truncate untrusted className="text-meta text-muted-foreground">
							{foldTextLayout(s.description)}
						</Truncate>
					)}
				</div>
			),
		}),
		col.display({
			id: "last_run",
			header: "最近运行",
			// 每张表只给一列 grow（见 ui/table）：这一列按内容收紧，多出来的宽度归场景名。
			// 极端长的触发人 / 时长在 max-w-72 处裁掉，不会把场景名挤没或压到相邻列上。
			meta: { width: "fit", className: "text-meta text-ink-subtle" },
			cell: ({ row }) => (
				<div className="min-w-28 max-w-72 overflow-hidden">
					<LastRunInfo run={row.original.last_run} />
				</div>
			),
		}),
		col.display({
			id: "agents",
			header: "Agent",
			// 同上：fit 按内容收紧；多个 Agent 挤在一行时在 max-w-56 处裁掉，不压到相邻列。
			meta: { width: "fit" },
			cell: ({ row }) => (
				<div className="min-w-28 max-w-56 overflow-hidden">
					<AgentChips scenario={row.original} nowrap />
				</div>
			),
		}),
		col.display({
			id: "version",
			header: "版本",
			meta: { width: "fit", className: "font-mono" },
			cell: ({ row }) => versionTagText(row.original),
		}),
		col.display({
			id: "nodes",
			header: "节点",
			meta: { width: "fit", className: "text-meta text-ink-subtle" },
			cell: ({ row: { original: s } }) =>
				`${s.node_count}${s.subflow_count > 0 ? ` · ${s.subflow_count} 子流程` : ""}`,
		}),
		col.display({
			id: "updated",
			header: "更新",
			meta: { width: "fit", className: "font-mono text-mono text-muted-foreground" },
			cell: ({ row: { original: s } }) => formatDateTime(s.archived_at ?? s.updated_at),
		}),
		col.display({
			id: "actions",
			header: () => <span className="sr-only">操作</span>,
			meta: { width: "fit" },
			cell: ({ row }) => (
				<div className="flex items-center justify-end gap-2">
					<ScenarioActions scenario={row.original} />
				</div>
			),
		}),
	]),
);

/** 表格视图。 */
export function ScenarioTable({ scenarios }: { scenarios: OrchestrationSummary[] }) {
	return (
		<DataTable
			aria-label="场景列表"
			columns={tableColumns}
			data={scenarios}
			rowKey={(s) => s.id}
			rowProps={() => ({ "data-list-item": "", className: "has-[:focus-visible]:bg-foreground/3" })}
		/>
	);
}
