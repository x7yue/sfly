import { type RunView, runsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { NodeNameInline } from "#/components/node-name";
import { useShortcut } from "#/components/shortcuts";
import { runStatusView, StatusDot, StatusPill } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { TriggeredAt } from "#/components/via-tag";
import { useRunFocus } from "#/focus/use-run-focus";
import { apiQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { ACTION, DURATION_LABEL, ELAPSED_LABEL, FOCUS, MESSAGE } from "#/lib/copy";
import { formatClock, formatDateTime, formatSpan, shortId } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { toggleMotionPaused, useMotionPaused } from "#/lib/motion-pause";
import { useProject, useProjects } from "#/lib/project";
import { shortcutText } from "#/lib/shortcuts";
import { fixed, partsText, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { runViewTransition } from "#/lib/view-transition";
import { RunDrawer } from "#/run-drawer/RunDrawer";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	ArrowLeftIcon,
	ChevronDownIcon,
	PauseIcon,
	PlayIcon,
	WorkflowIcon,
} from "@/components/ui/icon";
import { Truncate } from "@/components/ui/truncate";
import { CancelRunButton } from "./CancelRunDialog";
import { useChainsFit } from "./chains-fit";
import { useMonitorActions, useTimeAxis } from "./monitor-state";
import type { MonitorView } from "./monitor-view";
import { RunPresetInfo } from "./RunPresetInfo";
import {
	chainRunStatus,
	failureAttempt,
	failureMessageSeparator,
	failureSummary,
	monitorChainName,
	orderedChains,
	type RunFailure,
	runFailure,
	runStatus,
} from "./run-model";
import { COLLAPSE_BUTTON, COLLAPSE_LABEL, MONITOR_TOPBAR_HEIGHT } from "./top-bar";
import { ViewTabs } from "./ViewTabs";

/** 顶栏最多显示几条链的状态，其余收成「+N」。 */
const MAX_CHAIN_BADGES = 4;

/**
 * 失败摘要最窄的宽度：1280 及以上 288px，1400 及以上 320px（别的内容再挤也给它留这么多；1280 宽时再多顶栏就放不下了）。
 */
const SUMMARY_MIN = "min-[1280px]:min-w-72 min-[1400px]:min-w-80";

/**
 * 概览的「数据更新于 10:59:17」：关注项读数的生成时间（控制面时间，`generated_at`）。与概览读同一份读数
 * （同一个查询，不多发请求），盯运行的人看得出页面本身还在刷新；所以只在运行还在进行时显示（已结束的运行读数不再刷新，
 * 写「更新于」没有意义）。还没读到时不显示。
 */
function FocusFreshness({ run }: { run: RunView }) {
	const focus = useRunFocus(run.id, { live: run.status === "running" });
	const generatedAt = focus.data?.generated_at;
	if (!generatedAt) return null;
	return (
		<span
			data-testid="focus-freshness"
			className="flex-none text-meta whitespace-nowrap text-muted-foreground"
		>
			{FOCUS.dataUpdated(formatClock(generatedAt))}
		</span>
	);
}

/**
 * 运行监控页顶栏：返回、场景名与版本、触发人 / 开始时间 / 已运行时长、
 * 运行切换（同场景的其他运行）、运行状态（运行还在进行时，概览里后面写「数据更新于」）、「概览 / 详情」标签页、失败摘要（有节点最终失败、运行结束与否都有：第一个失败的节点，点击查看它的尝试；
 * 页面里已经有失败区域（概览）或失败横幅（详情）时不重复，只在它们看不到的地方出现，同一屏上同一件事只说一次）、各链状态、
 * 在画布中打开、取消（运行中）或再次运行（已结束，主操作）。
 * 窗口窄于 1280 时左侧信息截断、各链状态隐藏、右侧按钮只显示图标，操作始终可点。失败摘要只用别的内容占完之后剩下的宽度
 * （全文在悬停提示里）：显示失败摘要时，失败的原因比各链的徽标要紧，所以摘要放得下全文（不被截成省略号）、各链状态也排得下一行
 * 才一起显示，放不下整个收起（摘要单独也放不下全文时各链状态一定收起；失败的节点和各链的状态在概览、时间线里都有；
 * 界限按实际放不放得下定，见 `useChainsFit`，不写死窗口宽度），
 * 摘要最窄 96px、1280 及以上最窄 {@link SUMMARY_MIN}（288–320px，全文放不下、各链状态收起时，够写出异常类型和原因的开头，不只剩「TimeoutErr…」），
 * 预设名、场景名和耗时在宽的窗口里原样显示，窄的窗口里才按预设名、场景名与触发信息的顺序让位；耗时、状态、视图标签页和按钮不让位。
 * 运行状态标签是页面级唯一的整体脉冲（执行中时）。
 */
export function MonitorTopBar({
	run,
	name,
	failureShown,
	view,
	onViewChange,
}: {
	run: RunView;
	name: string | undefined;
	/** 页面里已经有一处写着失败（概览的失败区域、详情的失败横幅）：顶栏不再重复一遍摘要。 */
	failureShown: boolean;
	view: MonitorView;
	onViewChange: (view: MonitorView) => void;
}) {
	const project = useProject();
	const projects = useProjects();
	const projectName =
		projects.data?.projects.find((item) => item.id === project)?.display_name ?? project;
	const { now, live } = useTimeAxis();
	const paused = useMotionPaused();
	const navigate = useNavigate();
	const [rerunOpen, setRerunOpen] = useState(false);
	useShortcut("monitor-rerun", () => setRerunOpen(true), run.status !== "running");
	const chains = orderedChains(run);
	const status = runStatus(run);
	// 运行还没结束、已经有节点最终失败时也有（不等运行结束）。页面里已经写着失败的地方（概览的失败区域、详情的失败横幅）
	// 顶栏不再写一遍：同一屏上同一件事只说一次；看不到它们的地方（详情里收起了横幅、运行还在进行时的详情）顶栏照常显示。
	const failure = runFailure(run);
	const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
	const summaryShown = failure !== null && !failureShown;
	const bar = useRef<HTMLElement>(null);
	// 显示失败摘要时，摘要放得下全文、各链状态也放得下才显示各链状态（量出来的，不是按窗口宽度）；没有摘要时照常显示。
	// 摘要的文字变了（换了第一个失败的节点、异常）它要的宽度跟着变，也重新量。
	const chainsFit = useChainsFit(
		bar,
		summaryShown,
		`${chains.map((c) => c.id).join()}|${failure ? partsText(failureSummary(failure)) : ""}`,
	);

	return (
		<header
			ref={bar}
			style={{ height: MONITOR_TOPBAR_HEIGHT }}
			className="flex flex-none items-center gap-2 border-b border-border bg-card px-3"
		>
			<Link
				to="/p/$project/runs"
				params={{ project }}
				aria-label="返回运行记录"
				title="返回运行记录"
				className={cn(
					buttonVariants({ variant: "ghost", size: "sm" }),
					"max-[1399px]:w-8 max-[1399px]:px-0",
				)}
			>
				<ArrowLeftIcon className="size-4" />
				<span className="max-[1399px]:sr-only">运行记录</span>
			</Link>
			{/* 窄的时候先截断场景名和触发人、开始时间；耗时是盯运行的人要看的，不让出位置。 */}
			{/* 1400 以上不给左侧信息区收缩：显示/收起各链状态时它的宽度不该变，否则各链状态的显示界限会随方向差几个像素。 */}
			<div className="flex min-w-44 max-w-64 shrink-[2] flex-col leading-tight min-[1400px]:shrink-0">
				{/* 上下文面包屑和场景名同一行（两行标题区仍放得进 52 高的顶栏）：项目 / 运行记录 / 场景名。 */}
				<nav aria-label="面包屑" className="flex min-w-0 items-center gap-1">
					{/* 1280 宽的顶栏放不下项目名：先收起项目名这一节，保留「运行记录 / 场景名」。 */}
					<span className="max-w-20 flex-none truncate text-caption text-muted-foreground max-[1399px]:hidden">
						{projectName}
					</span>
					<span
						aria-hidden
						className="flex-none text-caption text-muted-foreground max-[1399px]:hidden"
					>
						/
					</span>
					<span className="flex-none text-caption text-muted-foreground">运行记录</span>
					<span aria-hidden className="flex-none text-caption text-muted-foreground">
						/
					</span>
					<h1 className="m-0 flex min-w-0 items-center gap-2 truncate text-lead">
						{name === undefined ? (
							<span className="truncate">场景</span>
						) : (
							<Truncate parts={[member("scenario.name", name)]} />
						)}
						<Badge className="font-mono">v{run.orchestration_version}</Badge>
					</h1>
				</nav>
				<span className="flex min-w-0 text-meta text-muted-foreground">
					<span className="min-w-0 truncate">
						<TriggeredAt by={run.triggered_by} via={run.triggered_via} at={run.started_at} />
					</span>
					<span className="flex-none whitespace-pre">
						{" · "}
						<span className="font-mono" data-testid="run-elapsed">
							{live ? ELAPSED_LABEL : DURATION_LABEL} {formatSpan(elapsed, live)}
						</span>
					</span>
				</span>
			</div>
			<span aria-hidden className="h-5 w-px flex-none bg-border" />
			<RunSwitcher run={run} />
			{/* output 即 role="status"（礼貌播报）：运行状态变化时读屏会读出来。 */}
			<output data-testid="run-status" aria-live="polite" className="flex-none">
				<StatusPill kind={status.kind} pulse className="vt-run-state">
					{status.label}
				</StatusPill>
			</output>
			{view === "overview" && run.status === "running" && <FocusFreshness run={run} />}
			{run.preset && <RunPresetInfo preset={run.preset} />}
			<ViewTabs view={view} onChange={onViewChange} />
			{failure && summaryShown && <FailureSummary failure={failure} />}
			{/* 只有主链时不写：运行状态旁边已经写着它的状态，链路区和时间线里也各有一行（#808）。 */}
			{chains.length > 1 && (
				<ul
					aria-label="各链状态"
					data-fit-chains
					// 放不下摘要旁边时收起：宽度 0、不可见、不进辅助技术，但仍留在页面里（才量得出它要多宽，放得下了再显示）；
					// 负的左外边距抵掉它和前一项之间的间距。
					{...(chainsFit ? {} : { "aria-hidden": true, inert: true })}
					className={cn(
						"m-0 flex min-w-0 shrink-1000 list-none gap-2 overflow-hidden p-0 max-xl:hidden",
						!chainsFit && "invisible -ml-2 w-0 shrink-0",
					)}
				>
					{chains.slice(0, MAX_CHAIN_BADGES).map((chain) => {
						const s = chainRunStatus(chain, run.cancel !== null);
						return (
							<li key={chain.id}>
								<Badge
									title={untrustedPartsPlain([
										...monitorChainName(chain),
										fixed` · `,
										untrusted(s.label),
									])}
								>
									<UntrustedParts parts={monitorChainName(chain)} />
									<StatusDot kind={s.kind} />
									<span className="sr-only">{s.label}</span>
								</Badge>
							</li>
						);
					})}
					{chains.length > MAX_CHAIN_BADGES && (
						<li>
							<Badge>+{chains.length - MAX_CHAIN_BADGES} 条</Badge>
						</li>
					)}
				</ul>
			)}
			{/* 空白占位：几乎只拿摘要放下全文之后剩的宽度。摘要的伸展系数是 100000、占位是 1：摘要没到它的全文宽度时，占位只分到十万分之一的
			    富余（摘要 100 对占位 1 的话，摘要放下全文前就被分走 1%，几个像素，截成省略号，而各链状态已经显示着）。占位的系数不能
			    取成小数：伸展系数加起来不到 1 时，浏览器只分出这个和那么多的富余（没有失败摘要时占位是唯一能伸展的，右边的按钮就推不到右边了）。 */}
			<span data-fit-spacer className="min-w-0 flex-1" />
			{(live || paused) && (
				<Button
					variant="ghost"
					size="icon"
					aria-label="暂停动效"
					aria-pressed={paused}
					title={paused ? "动效已暂停（全站），点击恢复" : "暂停全站的脉冲动效"}
					className="aria-pressed:bg-muted aria-pressed:text-foreground"
					onClick={toggleMotionPaused}
				>
					<PauseIcon />
				</Button>
			)}
			<Link
				to="/p/$project/orchestrations/$id"
				params={{ project, id: run.orchestration_id }}
				search={{ run: run.id }}
				viewTransition={runViewTransition("to-canvas")}
				title={ACTION.openInCanvas}
				className={buttonVariants({ size: "sm", className: COLLAPSE_BUTTON })}
			>
				<WorkflowIcon />
				<span className={COLLAPSE_LABEL}>{ACTION.openInCanvas}</span>
			</Link>
			{run.status === "running" ? (
				<CancelRunButton
					size="sm"
					runId={run.id}
					orchestrationId={run.orchestration_id}
					orchestrationVersion={run.orchestration_version}
					cancelling={run.cancel !== null}
					collapse
					shortcut="monitor-cancel"
				/>
			) : (
				<Button
					variant="primary"
					size="sm"
					title={`${ACTION.rerun}（${shortcutText("monitor-rerun")}）`}
					className={COLLAPSE_BUTTON}
					onClick={() => setRerunOpen(true)}
				>
					<PlayIcon />
					<span className={COLLAPSE_LABEL}>{ACTION.rerun}</span>
				</Button>
			)}
			<RunDrawer
				open={rerunOpen}
				onOpenChange={setRerunOpen}
				title="再次运行"
				orchestrationId={run.orchestration_id}
				name={name ?? "场景"}
				rerunOf={run}
				onTriggered={(next) =>
					navigate({
						to: "/p/$project/runs/$id",
						params: { project, id: next.id },
						// 旧版全屏监控里再次运行：留在旧版入口（带视图），不跳到新的画布监控页。
						search: { view },
					})
				}
			/>
		</header>
	);
}

/**
 * 失败摘要：「失败于 verify（第 2 次尝试）· AssertionError: …」，太长时截断（悬停看完整的第一行）。
 * 只在详情里没有失败横幅时出现（概览有失败区域）。点击选中这个节点，并把底部面板切到「尝试」页签（错误类型与堆栈）。
 */
function FailureSummary({ failure }: { failure: RunFailure }) {
	const actions = useMonitorActions();
	return (
		<Truncate
			label={untrustedPartsPlain([...failureSummary(failure), fixed`\n点击查看这个节点的尝试`])}
			render={
				<Button
					variant="ghost"
					size="sm"
					aria-description="点击查看这个节点的尝试"
					data-testid="run-failure"
					data-fit-summary
					onClick={() => actions.report({ type: "failure", node: failure.ref })}
					className={cn(
						"block h-7 min-w-24 max-w-max flex-[100000_1_0%] truncate rounded-md px-2 text-left text-caption leading-7 text-ink-subtle",
						SUMMARY_MIN,
					)}
				/>
			}
		>
			失败于{" "}
			<span className="text-foreground">
				<NodeNameInline node={failure.node} />
			</span>
			{failureAttempt(failure)}
			{failure.message && (
				<span className="text-danger">
					{failureMessageSeparator(failure)}
					<UntrustedText text={failure.message} />
				</span>
			)}
		</Truncate>
	);
}

/** 运行切换：同一场景的其他运行（最近 200 条）。 */
function RunSwitcher({ run }: { run: RunView }) {
	const project = useProject();
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const runs = useQuery({
		...apiQuery(runsApi.listForOrchestration, { params: { id: run.orchestration_id } }),
		enabled: open,
	});
	const status = runStatus(run);
	return (
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger
				render={
					<Button
						size="sm"
						aria-label={`切换运行（当前 ${shortId(run.id)}）`}
						className="font-mono"
					>
						<StatusDot kind={status.kind} />
						{shortId(run.id)}
						<ChevronDownIcon className="text-muted-foreground" />
					</Button>
				}
			/>
			<DropdownMenuContent className="w-auto min-w-105">
				<DropdownMenuGroup>
					<DropdownMenuLabel>本场景的运行</DropdownMenuLabel>
					{runs.isPending && (
						<p className="m-0 px-2 py-1 text-meta text-muted-foreground">{MESSAGE.loading}</p>
					)}
					{runs.error && (
						<p className="m-0 px-2 py-1 text-meta text-danger">
							无法加载：
							<ErrorMessage error={runs.error} />
						</p>
					)}
					{runs.data?.runs.map((r) => {
						const s = runStatusView(r.status, { cancelling: r.cancelling });
						return (
							<DropdownMenuItem
								key={r.id}
								aria-current={r.id === run.id || undefined}
								onClick={() =>
									navigate({ to: "/p/$project/runs/$id", params: { project, id: r.id } })
								}
								className="gap-2 aria-current:bg-muted"
							>
								<StatusPill kind={s.kind}>{s.label}</StatusPill>
								<span className="font-mono">{shortId(r.id)}</span>
								<span className="ml-auto pl-4 font-mono text-mono text-muted-foreground">
									v{r.orchestration_version} · {r.triggered_by} · {formatDateTime(r.started_at)}
								</span>
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
