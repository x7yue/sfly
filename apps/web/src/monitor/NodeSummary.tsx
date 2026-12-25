import { errorHeadline } from "@sfly/schema";
import { UntrustedText } from "#/components/untrusted-text";
import { attemptLabel, ERROR_LOCATION_LABEL, PROGRESS_LABEL } from "#/lib/copy";
import { formatClock, formatDuration, formatProgress } from "#/lib/format";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import type { ChartGroup } from "./chart-groups";
import { NODE_TOTAL_LABEL, timingTitle } from "./node-timing";
import { nodeSegments, timingOf } from "./timeline-model";

/**
 * 选中节点的摘要（图表组内顶部）：只写组标题行没有的（#810）。状态、节点名、节点类型、Agent 都在标题行上，这里不再写：
 * 节点包的版本、总耗时（和时间线的节点行是同一个数）、看的是第几次尝试（只有一次时；几次时标题行的选择框写着）和它的开始、
 * 结束时间、进度、错误和出错位置（这几项都是看的那一次尝试的）。
 */
export function NodeSummary({ group, now }: { group: ChartGroup; now: number }) {
	const { node, entry, attempt, runAttempt } = group;
	const timing = timingOf(nodeSegments(node, now));
	// 进度、错误和起止时间都是看的那一次尝试的（切到旧的尝试时不混进最新一次的进度、节点的结果）；总耗时是全部尝试的合计。
	const progress = runAttempt?.progress;
	const error = runAttempt?.error;
	// 摘要只占一行：总耗时的构成写在悬停提示里，不多占一行把下面的图表推下去。
	const item = (label: string, value: React.ReactNode, hint?: string) => (
		<div className="min-w-0" title={hint}>
			<div className="text-caption text-muted-foreground">{label}</div>
			<div className="font-mono text-mono-sm">{value}</div>
		</div>
	);
	const clock = (iso: string | null | undefined) => (iso ? formatClock(iso) : "—");
	return (
		<div data-testid="node-summary" className="flex flex-wrap items-center gap-6 px-1 py-1">
			{item("版本", <UntrustedText text={entry.version} />)}
			{item(
				NODE_TOTAL_LABEL,
				timing.total === null ? "—" : formatDuration(timing.total),
				timingTitle(timing),
			)}
			{/* 有几次尝试时标题行上有切换尝试的选择框，写着看的是哪一次，这里不再写。 */}
			{entry.attempts.length <= 1 && item("尝试", attemptLabel(attempt.attempt))}
			{item("开始", clock(runAttempt?.started_at))}
			{item(
				"结束",
				runAttempt?.started_at && !runAttempt.ended_at ? "还没结束" : clock(runAttempt?.ended_at),
			)}
			{progress && (
				<div className="min-w-45">
					<div className="text-caption text-muted-foreground">{PROGRESS_LABEL}</div>
					<div className="font-mono text-mono-sm">
						{formatProgress(progress.current, progress.total)}
						{progress.message && (
							<span className="ml-2 font-sans text-ink-subtle">
								<UntrustedText text={progress.message} />
							</span>
						)}
					</div>
				</div>
			)}
			{error && (
				<div className="min-w-0">
					<div className="text-caption text-muted-foreground">错误</div>
					<div className="flex items-center gap-1.5 text-meta">
						<Badge variant="danger">
							<UntrustedText text={error.kind} />
						</Badge>
						<span className="truncate text-danger">
							<UntrustedText text={errorHeadline(error.message)} />
						</span>
					</div>
					{error.location && (
						<div
							data-testid="node-error-location"
							title={untrustedPlain(error.location)}
							className="mt-0.5 truncate font-mono text-mono-sm text-ink-subtle"
						>
							{ERROR_LOCATION_LABEL}：<UntrustedText text={error.location} />
						</div>
					)}
				</div>
			)}
		</div>
	);
}
