import {
	ALERT_LOG_LEVELS,
	type FocusAnomaly,
	type NodeAnomaly,
	type RunFocus,
	type RunFocusItem,
	type RunLogLine,
	type RunView,
} from "@sfly/schema";
import type { ReactNode } from "react";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { AnomalyMark } from "#/focus/AnomalyNote";
import { anomalyText, readingValue } from "#/focus/focus-format";
import { ERROR_LOCATION_LABEL, FOCUS, LOG_LEVEL_LABEL, MESSAGE } from "#/lib/copy";
import { formatClock, formatClockMs, formatElapsed } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { MAX_OTHER_FAILURES } from "./FailureArea";
import { LOG_LEVEL_STYLE } from "./LogList";
import type { OverviewTarget } from "./Overview";
import { allRunFailures, logOrigin, type RunFailure } from "./run-model";
import { useRunLogs } from "./use-run-logs";

/** 「需要注意」里一行的原因和直达按钮。 */
interface AttentionLine {
	why: TextPart[];
	label: TextPart[];
	target: OverviewTarget;
}

/**
 * 一个有异常的关注项的那一行（关注项自己的两种异常，契约 `FocusAnomalyKind`）：写清是哪个节点、为什么，没有新数据
 * 看那个节点的日志，失败看它的尝试。
 */
function itemLine(item: RunFocusItem, anomaly: FocusAnomaly, generatedAt: string): AttentionLine {
	// 来源节点的名字是成员写的：显示名称、节点 ID 各自是一段，拼进原因和按钮的文字（#714）。
	const node = nodeNameParts(item);
	const at = { chainInstanceId: item.source.chain_instance_id, nodeId: item.node_id };
	switch (anomaly.kind) {
		case "stale": {
			const ago = formatElapsed(Date.parse(generatedAt) - Date.parse(anomaly.at));
			return {
				// 一个点都没有时，异常的时间是开始执行的时间。
				why:
					item.last_at === null
						? FOCUS.noDataDetail(node, ago)
						: FOCUS.staleDetail(
								node,
								ago,
								item.sample_interval_ms === null ? null : formatElapsed(item.sample_interval_ms),
							),
				label: FOCUS.viewNodeLogs(node),
				target: { ...at, tab: "logs" },
			};
		}
		case "failed":
			return {
				why: FOCUS.failedDetail(node, anomaly.message),
				label: FOCUS.viewNodeAttempts(node),
				target: { ...at, tab: "attempts" },
			};
	}
}

/**
 * 一个来源节点的那一行（节点的两种异常，契约 `NodeAnomalyKind`，#807）：WARN / ERROR 写条数和最近一条，进详情定位到那一行；
 * 重试写第几次和上一次失败的原因，进详情看它的尝试。
 */
function nodeLine(anomaly: NodeAnomaly): AttentionLine {
	const node = nodeNameParts(anomaly);
	const at = { chainInstanceId: anomaly.chain_instance_id, nodeId: anomaly.node_id };
	switch (anomaly.kind) {
		case "log": {
			const level = LOG_LEVEL_LABEL[anomaly.level ?? "warn"];
			return {
				why: FOCUS.nodeLogDetail(
					node,
					anomaly.count ?? 1,
					level,
					formatClock(anomaly.at),
					anomaly.message,
				),
				label: [untrusted(FOCUS.viewLogLine(level))],
				target: { ...at, tab: "logs", at: anomaly.at },
			};
		}
		case "retry":
			return {
				why: FOCUS.nodeRetryDetail(node, anomaly.attempt, anomaly.message),
				label: FOCUS.viewNodeAttempts(node),
				target: { ...at, tab: "attempts" },
			};
	}
}

/**
 * 概览的「需要注意」：只在有异常时出现。先是有异常的关注项，每项一行：琥珀三角、名称和最新值，下一行写清是哪个节点、
 * 为什么，顺序与关注项的读数相同（作者的顺序）；再是有 WARN / ERROR 或在重试的来源节点，每个节点一行（一个节点有几个
 * 关注项也只一行，#807）。右侧是直达按钮（进详情，定位到那一行日志、那个节点的日志或尝试）。
 */
export function Attention({
	focus,
	onOpen,
}: {
	focus: RunFocus;
	onOpen: (target: OverviewTarget) => void;
}) {
	const flagged = focus.items.filter((item) => item.anomaly);
	const nodes = focus.node_anomalies;
	if (flagged.length + nodes.length === 0) return null;
	return (
		<section
			aria-labelledby="overview-attention"
			className="rounded-lg border border-border bg-card"
		>
			<div className="flex items-baseline gap-2 border-b border-border px-4 py-2">
				<h2 id="overview-attention" className="m-0 text-lead">
					{FOCUS.attention}
				</h2>
				<span className="font-mono text-mono text-muted-foreground">
					{flagged.length + nodes.length}
				</span>
			</div>
			<ul className="m-0 list-none p-0">
				{flagged.map((item) => {
					const line = itemLine(item, item.anomaly as FocusAnomaly, focus.generated_at);
					return (
						<AttentionRow
							key={`${item.node_id}\n${item.chart}\n${item.position}`}
							label={untrustedPartsPlain([
								member("focus_item.title", item.title),
								fixed`，`,
								untrusted(anomalyText(item, focus.generated_at) ?? ""),
							])}
							line={line}
							onOpen={onOpen}
						>
							<p className="m-0">
								<span className="font-semibold text-foreground">
									<MemberText field="focus_item.title" text={item.title} />
								</span>
								{!item.unavailable && item.latest && (
									<span className="ml-2 font-mono text-mono text-muted-foreground">
										<UntrustedText text={readingValue(item)} />
									</span>
								)}
							</p>
							<p className="m-0 mt-1 wrap-anywhere text-ink-subtle">
								<UntrustedParts parts={line.why} />
							</p>
						</AttentionRow>
					);
				})}
				{nodes.map((anomaly) => {
					const line = nodeLine(anomaly);
					return (
						<AttentionRow
							key={`${anomaly.chain_instance_id}\n${anomaly.node_id}`}
							label={untrustedPartsPlain(line.why)}
							line={line}
							onOpen={onOpen}
						>
							<p className="m-0 wrap-anywhere text-foreground">
								<UntrustedParts parts={line.why} />
							</p>
						</AttentionRow>
					);
				})}
			</ul>
		</section>
	);
}

/** 「需要注意」的一行：琥珀三角、内容和右侧的直达按钮。 */
function AttentionRow({
	label,
	line,
	onOpen,
	children,
}: {
	label: string;
	line: AttentionLine;
	onOpen: (target: OverviewTarget) => void;
	children: ReactNode;
}) {
	return (
		<li
			aria-label={label}
			className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 border-t border-border px-4 py-2 first:border-t-0"
		>
			<AnomalyMark className="mt-2" />
			<div className="min-w-0 text-body">{children}</div>
			<Button size="sm" onClick={() => onOpen(line.target)}>
				<UntrustedParts parts={line.label} />
			</Button>
		</li>
	);
}

/** 「其他警告与错误」最多列出最近的这么多条，其余在详情的日志里查看。 */
const SHOWN_LINES = 20;

/** 已经在「需要注意」里出现的那几条日志：节点的 WARN / ERROR 那一行，任务、时间、级别都对得上，正文以原文（截到 500 个字符）开头。 */
function inAttention(focus: RunFocus | undefined, line: RunLogLine): boolean {
	return (focus?.node_anomalies ?? []).some(
		(anomaly) =>
			anomaly.kind === "log" &&
			anomaly.task_id === line.task_id &&
			anomaly.at === line.time &&
			anomaly.level === line.level &&
			line.text.startsWith(anomaly.message),
	);
}

/**
 * 这一行是不是失败区域已经写了的那条错误：失败的那次尝试自己的 ERROR 日志，两种：正文是失败原因的全文里的一段
 * （节点出错时执行器把异常写成 ERROR 日志，再把同一个异常作为失败原因上报），或者执行器在堆栈之前写的一行
 * 「出错位置：<位置>」（它不在失败原因的全文里，失败区域把同一个位置写在失败原因下面）。失败区域写了的，这里不再列一遍。
 */
function inFailureArea(failures: readonly RunFailure[], line: RunLogLine): boolean {
	if (line.level !== "error") return false;
	const text = line.text.trim();
	return failures.some(
		(f) =>
			f.ref.chainInstanceId === line.chain_instance_id &&
			f.ref.nodeId === line.node_id &&
			f.attempt === line.attempt &&
			(f.detail.includes(text) ||
				(f.location !== null && text === `${ERROR_LOCATION_LABEL}：${f.location}`)),
	);
}

/** 概览「其他警告与错误」要列的行：读日志、去掉已经在「需要注意」和失败区域里的，新的在上面，最多 {@link SHOWN_LINES} 条。 */
export function useOtherWarnings(run: RunView, focus: RunFocus | undefined) {
	const logs = useRunLogs(run.id, undefined, ALERT_LOG_LEVELS);
	// 失败区域写了错误的那几个失败节点（第一个写全文，其余各写一行原因）。
	const failures = allRunFailures(run).slice(0, 1 + MAX_OTHER_FAILURES);
	const others = logs.lines.filter(
		(line) => !inAttention(focus, line) && !inFailureArea(failures, line),
	);
	const shown = others.slice(-SHOWN_LINES).reverse();
	// 读完了、一条都没有（也没有更早的没读）：概览不画框，在链路下面写一行小字（#811）。
	const empty = logs.loaded && !logs.error && shown.length === 0 && !logs.hasOlder;
	return { logs, others, shown, empty };
}

export type OtherWarningsData = ReturnType<typeof useOtherWarnings>;

/** 没有其他警告与错误时的一行小字（#811）：写在链路下面，不画框；日志过了保留期时写这一句。 */
export function NoOtherWarnings({ data }: { data: OtherWarningsData }) {
	return (
		<p data-testid="no-other-warnings" className="m-0 -mt-3 text-meta text-muted-foreground">
			{data.logs.expired ? MESSAGE.logsExpired : `${FOCUS.noOtherAlerts}。`}
		</p>
	);
}

/**
 * 概览最后一段「其他警告与错误」：这次运行全部节点的 WARN / ERROR（运行日志接口按级别筛选，运行中实时追加），
 * 去掉已经出现在「需要注意」和失败区域里的那几条，新的在上面，最多列 {@link SHOWN_LINES} 条。
 * 点一行进详情，日志定位到这一行。节点名那一列取这些行里最长的节点名的宽度（最宽 20rem），不被截成几个字。
 * 一条都没有时不画这一段，概览在链路下面写 {@link NoOtherWarnings}（#811）。
 */
export function OtherWarnings({
	run,
	data,
	onOpen,
}: {
	run: RunView;
	data: OtherWarningsData;
	onOpen: (target: OverviewTarget) => void;
}) {
	const { logs, others, shown } = data;
	return (
		<section
			aria-labelledby="overview-warnings"
			className="rounded-lg border border-border bg-card px-4 py-4"
		>
			<div className="mb-2 flex items-baseline gap-2">
				<h2 id="overview-warnings" className="m-0 text-lead">
					{FOCUS.otherAlerts}
				</h2>
				{(others.length > SHOWN_LINES || logs.hasOlder) && (
					<span className="text-meta text-muted-foreground">
						{FOCUS.otherAlertsRest(shown.length)}
					</span>
				)}
			</div>
			{logs.error ? (
				<p className="m-0 text-meta text-danger">
					{MESSAGE.loadFailed("日志")}：<UntrustedText text={logs.error} mode="text" />
				</p>
			) : !logs.loaded ? (
				<Skeleton className="h-10 w-full" />
			) : shown.length === 0 ? (
				<p className="m-0 text-meta text-muted-foreground">
					{logs.expired ? MESSAGE.logsExpired : `${FOCUS.noOtherAlerts}。`}
				</p>
			) : (
				<ul className="m-0 grid list-none grid-cols-[96px_48px_minmax(0,max-content)_minmax(0,1fr)] gap-x-2 p-0">
					{shown.map((line) => (
						<li
							key={`${line.task_id}:${line.seq}`}
							className="col-span-full grid grid-cols-subgrid border-t border-border first:border-t-0"
						>
							<Button
								variant="ghost"
								onClick={() =>
									onOpen({
										chainInstanceId: line.chain_instance_id,
										nodeId: line.node_id,
										tab: "logs",
										at: line.time,
									})
								}
								className="col-span-full grid h-auto w-full grid-cols-subgrid justify-normal rounded-md px-0 py-1 text-left font-mono text-mono font-normal text-ink-subtle hover:bg-foreground/3"
							>
								<span>{formatClockMs(line.time)}</span>
								<span className={LOG_LEVEL_STYLE[line.level]}>{LOG_LEVEL_LABEL[line.level]}</span>
								<span className="max-w-80 truncate">
									<UntrustedParts parts={logOrigin(run, line)} />
								</span>
								<span className="truncate">
									<UntrustedText text={line.text} />
								</span>
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
