import { feishuBotParts } from "@sfly/orchestration";
import {
	type CatalogNode,
	type ChainRunView,
	isActiveStatus,
	type NodeRunView,
	type RunNotificationState,
} from "@sfly/schema";
import { useMemo } from "react";
import { ChainBar, ChainProgressCount } from "#/components/chain-progress";
import { ErrorState } from "#/components/feedback/states";
import { NodeName } from "#/components/node-name";
import { nodeStatusView, runNotificationView, STATUS, StatusPill } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { ViaTag } from "#/components/via-tag";
import { cn } from "#/lib/cn";
import {
	ACTIVE_LABEL,
	LIST_LABEL,
	LOG_LEVEL_LABEL,
	MESSAGE,
	PROGRESS_LABEL,
	TERM,
} from "#/lib/copy";
import {
	formatClock,
	formatDateTime,
	formatElapsed,
	formatFullDateTime,
	formatProgress,
	formatSpan,
	shortId,
	spansOtherDay,
	TIME_NOT_RECORDED,
} from "#/lib/format";
import { member } from "#/lib/member-fields";
import { shownParts } from "#/lib/message-parts";
import { chainNameParts, nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { useNow } from "#/lib/use-now";
import { NodePrimaryMetric } from "#/metrics/PrimaryMetric";
import { catalogEntry } from "#/metrics/use-primary-metric";
import { useLiveRun } from "#/monitor/live-run";
import { logLineTime, useLogTimeKind } from "#/monitor/log-time-kind";
import {
	chainLabelParts,
	chainParts,
	findNode,
	focusNode,
	orderedChains,
	runStatus,
} from "#/monitor/run-model";
import { attemptsSignature, useMetricCatalog } from "#/monitor/use-run-metrics";
import { useTaskLogs } from "#/monitor/use-task-logs";
import { Skeleton } from "@/components/ui/skeleton";

/** 摘要里显示的最新日志行数。 */
const LOG_LINES = 6;

/**
 * 运行抽屉的摘要阶段：运行状态与时长、各链进度、进行中的节点（进度）、
 * 最新几行日志，实时更新；节点类型有主指标时，节点下面显示主指标的最新值与趋势（#43）。
 * 底部按钮由 RunDrawer 渲染。
 */
export function RunSummary({ runId }: { runId: string }) {
	const query = useLiveRun(runId);
	const run = query.data;
	const signature = useMemo(() => (run ? attemptsSignature(run) : ""), [run]);
	const catalog = useMetricCatalog(runId, signature, !!run);
	const now = useNow(!run || run.status === "running");
	if (query.error && !run) {
		return (
			<ErrorState
				title={MESSAGE.loadFailed(TERM.run)}
				error={query.error}
				onRetry={() => void query.refetch()}
			/>
		);
	}
	if (!run) {
		return (
			<output aria-label={MESSAGE.loading} className="flex flex-col gap-3">
				<Skeleton className="h-6 w-full" />
				<Skeleton className="h-24 w-full" />
			</output>
		);
	}
	const status = runStatus(run);
	const chains = orderedChains(run);
	const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
	const active = chains.flatMap((chain) =>
		chain.nodes.filter((n) => isActiveStatus(n.status)).map((node) => ({ chain, node })),
	);
	const focus = findNode(run, focusNode(run));
	const taskId = focus?.attempts.at(-1)?.task_id;

	return (
		<section aria-label="运行摘要">
			<div className="mb-3 flex items-center gap-2.5">
				<span data-testid="summary-status">
					<StatusPill kind={status.kind}>{status.label}</StatusPill>
				</span>
				<span className="font-mono" data-slot="run-id">
					{shortId(run.id)}
				</span>
				<span className="font-mono text-muted-foreground">
					{formatSpan(elapsed, !run.ended_at)}
				</span>
				<span className="ml-auto text-meta text-muted-foreground">
					{run.triggered_by}
					<ViaTag via={run.triggered_via} /> 触发 ·{" "}
					<span className="font-mono">{formatDateTime(run.started_at)}</span>
				</span>
			</div>
			{run.run_notification && <RunNotificationLine state={run.run_notification} />}
			{run.secrets_oversize && (
				<p
					role="note"
					className="m-0 mb-3 text-meta text-ink-subtle"
					data-testid="secrets-oversize"
				>
					{MESSAGE.secretsOversize}
				</p>
			)}
			{(run.late_reports_dropped ?? 0) > 0 && (
				<p
					role="note"
					className="m-0 mb-3 text-meta text-ink-subtle"
					data-testid="late-reports-dropped"
				>
					{MESSAGE.lateReportsDropped(run.late_reports_dropped ?? 0)}
				</p>
			)}
			<ul aria-label={LIST_LABEL.chainProgress} className="m-0 flex list-none flex-col gap-1.5 p-0">
				{chains.map((chain) => (
					<ChainRow key={chain.id} chain={chain} />
				))}
			</ul>
			<h3 className="mt-4.5 mb-2.5 text-caption font-medium text-ink-subtle">{ACTIVE_LABEL}</h3>
			{active.length === 0 ? (
				<p className="m-0 text-meta text-muted-foreground">
					{run.status === "running" ? MESSAGE.noActiveNodes : `运行已结束：${status.label}。`}
				</p>
			) : (
				<ul aria-label={LIST_LABEL.activeNodes} className="m-0 flex list-none flex-col gap-2 p-0">
					{active.map(({ chain, node }) => (
						<ActiveNode
							key={`${chain.id}:${node.node_id}`}
							runId={run.id}
							chain={chain}
							node={node}
							metric={catalogEntry(catalog.data, chain.id, node.node_id)}
							now={now}
						/>
					))}
				</ul>
			)}
			<h3 className="mt-4.5 mb-2.5 flex items-center text-caption font-medium text-ink-subtle">
				最新日志
				{focus && <NodeName node={focus} className="ml-auto font-normal text-muted-foreground" />}
			</h3>
			{taskId ? (
				<LatestLogs taskId={taskId} day={run.started_at} />
			) : (
				<p className="m-0 text-meta text-muted-foreground">还没有日志。</p>
			)}
		</section>
	);
}

/**
 * 运行通知的状态（一行）：排队中、已送达、投递失败、已丢弃、未发送。失败、已丢弃时写控制面记下的原因（句子里写着机器人名称），
 * 未发送时写机器人和原因，其余写发给了哪个机器人。投递不改变运行的状态，所以这一行只是提示。
 */
function RunNotificationLine({ state }: { state: RunNotificationState }) {
	const view = runNotificationView(state.status);
	// 机器人名称是成员写的单行字段，自己一段（#714）；原因另作一段。失败、已丢弃的原因是控制面写好的整句，里面的机器人名称
	// 按已知的机器人（`state.bot`）拆出来（`feishuBotParts`），对不上时整句一段。
	const parts: TextPart[] =
		state.reason === null
			? [fixed`发给「`, member("feishu_bot.name", state.bot), fixed`」`]
			: state.status === "not_sent"
				? [fixed`「`, member("feishu_bot.name", state.bot), fixed`」`, untrusted(state.reason)]
				: shownParts(feishuBotParts(state.reason, state.bot));
	return (
		<fieldset
			aria-label={TERM.runNotification}
			className="m-0 mb-3 flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1 border-0 p-0 text-meta"
		>
			<span className="shrink-0 text-muted-foreground">{TERM.runNotification}</span>
			<StatusPill kind={view.kind} className="shrink-0">
				{view.label}
			</StatusPill>
			<span className="min-w-48 flex-1 text-ink-subtle">
				<UntrustedParts parts={parts} />
			</span>
		</fieldset>
	);
}

function ChainRow({ chain }: { chain: ChainRunView }) {
	const label = chainLabelParts(chain);
	return (
		<li className="flex items-center gap-2.5 text-meta">
			<span
				className="w-36 truncate text-ink-subtle"
				title={untrustedPartsPlain(chainParts(chain))}
			>
				<UntrustedParts parts={label.name} />
				{label.id && (
					<>
						{" · "}
						<span className="font-mono">{label.id}</span>
					</>
				)}
			</span>
			<ChainBar label={chainNameParts(chain.name)} nodes={chain.nodes} />
			<ChainProgressCount nodes={chain.nodes} className="ml-auto" />
		</li>
	);
}

function ActiveNode({
	runId,
	chain,
	node,
	metric,
	now,
}: {
	runId: string;
	chain: ChainRunView;
	node: NodeRunView;
	/** 指标目录里的这个节点（主指标）；还没开始执行时为 undefined。 */
	metric: CatalogNode | undefined;
	now: number;
}) {
	const s = nodeStatusView(node.status);
	const attempt = node.attempts.at(-1);
	// 还没开始执行（排队中、准备中）的不写时长：状态标签已经写明，不从排队算起（同控制台和概览的进行中的节点）。
	const since = attempt?.started_at;
	const progress = attempt?.progress;
	const ratio = progress?.total
		? Math.min(1, Math.max(0, progress.current / progress.total))
		: null;
	return (
		<li className="rounded-lg border border-border bg-secondary px-3 py-2.5">
			<div className="flex items-center gap-2 text-body">
				<StatusPill kind={s.kind}>{s.label}</StatusPill>
				<NodeName node={node} />
				{chain.depth > 0 && (
					<span className="truncate text-caption text-muted-foreground">
						<UntrustedParts parts={chainParts(chain)} />
					</span>
				)}
				<span className="ml-auto font-mono text-mono-sm text-muted-foreground">
					<UntrustedText
						text={[node.agent, since ? formatElapsed(now - Date.parse(since)) : null]
							.filter(Boolean)
							.join(" · ")}
					/>
				</span>
			</div>
			{metric?.primary_metric && (
				<NodePrimaryMetric
					runId={runId}
					entry={metric}
					status={node.status}
					variant="block"
					className="mt-2"
				/>
			)}
			{progress && (
				<div className="mt-2">
					{ratio !== null && (
						<div
							role="progressbar"
							aria-label={untrustedPartsPlain([
								...nodeNameParts(node),
								fixed` `,
								untrusted(PROGRESS_LABEL),
							])}
							aria-valuemin={0}
							aria-valuemax={progress.total ?? undefined}
							aria-valuenow={progress.current}
							data-viz
							className="relative h-2 overflow-hidden rounded-sm bg-border-strong"
						>
							{/* 进度每次轮询才推进一步：用 clip-path 过渡，不跳变 */}
							<i
								aria-hidden
								className={cn(
									"absolute inset-0 rounded-sm transition-[clip-path] duration-(--dur-flow) motion-reduce:transition-none",
									STATUS.running.area.box,
								)}
								style={{ clipPath: `inset(0 ${(1 - ratio) * 100}% 0 0)` }}
							/>
						</div>
					)}
					<div className="mt-1 truncate font-mono text-mono text-muted-foreground">
						{formatProgress(progress.current, progress.total, " / ")}
						{progress.message && (
							<>
								{" · "}
								<UntrustedText text={progress.message} />
							</>
						)}
					</div>
				</div>
			)}
		</li>
	);
}

const LEVEL: Record<string, { label: string; className: string }> = {
	debug: { label: LOG_LEVEL_LABEL.debug, className: "text-muted-foreground" },
	info: { label: LOG_LEVEL_LABEL.info, className: "text-foreground" },
	warn: { label: LOG_LEVEL_LABEL.warn, className: "text-warn" },
	error: { label: LOG_LEVEL_LABEL.error, className: "text-danger" },
};

const NO_FILTER: never[] = [];

/** day：运行开始的时刻；有一行的时间不在那一天时每行都带上日期（与监控页的日志时间列同一条规则）。 */
function LatestLogs({ taskId, day }: { taskId: string; day: string }) {
	const logs = useTaskLogs(taskId, NO_FILTER);
	// 与监控页日志面板的时间列用同一个选择（默认 Agent 时间）。
	const timeKind = useLogTimeKind();
	const lines = logs.lines.slice(-LOG_LINES);
	const formatTime = spansOtherDay(
		lines.map((l) => logLineTime(l, timeKind)),
		day,
	)
		? formatFullDateTime
		: formatClock;
	if (logs.error) {
		return (
			<p className="m-0 text-meta text-danger">
				{MESSAGE.loadFailed("日志")}：<UntrustedText text={logs.error} mode="text" />
			</p>
		);
	}
	if (!logs.loaded) return <Skeleton className="h-16 w-full" />;
	if (lines.length === 0)
		return <p className="m-0 text-meta text-muted-foreground">还没有日志。</p>;
	return (
		<ol
			aria-label="最新日志"
			className="m-0 list-none overflow-hidden rounded-lg border border-border bg-surface-inset px-2.5 py-2 font-mono text-mono"
		>
			{lines.map((line) => {
				const level = LEVEL[line.level] ?? { label: line.level, className: "" };
				const time = logLineTime(line, timeKind);
				return (
					<li key={line.seq} className="truncate">
						<span className="text-muted-foreground">
							{time ? formatTime(time) : TIME_NOT_RECORDED}
						</span>{" "}
						<span className={level.className}>{level.label}</span>{" "}
						<span className={cn(line.level === "info" ? "text-foreground" : level.className)}>
							<UntrustedText text={line.text} />
						</span>
					</li>
				);
			})}
		</ol>
	);
}
