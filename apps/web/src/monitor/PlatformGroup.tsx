import { isOnAgentStatus, type PlatformMetrics, type RunView } from "@sfly/schema";
import { ErrorMessage } from "#/components/feedback/error-message";
import { NodeName } from "#/components/node-name";
import { STATUS } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { MESSAGE } from "#/lib/copy";
import { formatDuration } from "#/lib/format";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, joinParts, untrusted } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { chartWindow } from "./charts";
import { GROUP_AGENT, GROUP_COUNT, GroupShell } from "./GroupShell";
import { MetricChart } from "./MetricChart";
import { PLATFORM_KEY } from "./monitor-state";
import { NODE_TOTAL_HINT } from "./node-timing";
import { findNode } from "./run-model";
import type { TimeRange } from "./timeline-model";

/** 运行监控图表工作区里的平台自带图表：节点耗时、槽位占用、并发、重试。 */

export const PLATFORM_CHARTS = 4;

const toBuckets = (buckets: PlatformMetrics["concurrency"]) =>
	buckets.map((b) => ({
		time: b.time,
		// 由任务记录推导，不是在 Agent 上产生的：没有 Agent 时间。
		agent_time: null,
		points: 1,
		min: b.max,
		max: b.max,
		avg: b.avg,
		last: b.max,
	}));

/** 平台自带图表（由任务记录推导，不需要节点注册）：节点耗时 Top 10、Agent 槽位占用、并发任务数、重试次数。 */
export function PlatformGroup({
	run,
	data,
	error,
	open,
	onToggle,
	columns,
	dense,
	range,
	now,
}: {
	run: RunView;
	data: PlatformMetrics | undefined;
	error: Error | null;
	open: boolean;
	onToggle: (open: boolean) => void;
	columns: number;
	dense: boolean;
	range: TimeRange;
	now: number;
}) {
	const window = data
		? chartWindow({ started_at: data.from, ended_at: run.ended_at }, range, now)
		: null;
	const empty = data ? (
		MESSAGE.noDataInRange
	) : error ? (
		<>
			无法加载：
			<ErrorMessage error={error} />
		</>
	) : (
		MESSAGE.loading
	);
	return (
		<GroupShell
			groupKey={PLATFORM_KEY}
			label="平台自带图表"
			open={open}
			onToggle={onToggle}
			title={
				<>
					<Badge>平台</Badge>
					<span className="font-semibold">平台自带图表</span>
				</>
			}
			titleText="平台自带图表"
			header={
				<>
					<span className="min-w-0 truncate text-meta text-muted-foreground">
						节点耗时 · 槽位 · 并发 · 重试，不需要节点注册
					</span>
					<span className="flex-1" />
					<span className={GROUP_COUNT}>{PLATFORM_CHARTS} 张图表</span>
					<span aria-hidden className={GROUP_AGENT} />
				</>
			}
		>
			<div
				className="grid gap-2 px-2.5 pb-2.5"
				style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
			>
				<div className="col-span-full">
					<NodeDurations run={run} data={data} />
				</div>
				<MetricChart
					title="Agent 槽位占用"
					type="area"
					unit="槽位"
					lines={(data?.agents ?? []).map((a) => ({
						name: a.slots === null ? a.name : `${a.name}（${a.slots} 槽位）`,
						buckets: toBuckets(a.occupancy),
					}))}
					bucketSeconds={data?.bucket_seconds ?? 1}
					window={window}
					empty={empty}
					dense={dense}
				/>
				<MetricChart
					title="并发任务数"
					type="line"
					unit="个"
					lines={[{ name: "执行中", buckets: toBuckets(data?.concurrency ?? []) }]}
					bucketSeconds={data?.bucket_seconds ?? 1}
					window={window}
					empty={empty}
					dense={dense}
				/>
				<figure
					aria-label="重试次数"
					className="relative m-0 min-w-0 rounded-lg border border-border bg-background px-2.5 pt-2 pb-1.5"
				>
					<figcaption className="text-meta text-ink-subtle">重试次数</figcaption>
					<div className="mt-1.5 mb-0.5 font-mono text-section" data-latest>
						{data ? data.retries : "—"}
						<small className="ml-1 text-meta font-normal text-muted-foreground">次</small>
					</div>
					<div className="truncate text-meta text-muted-foreground">
						{!data ? (
							empty
						) : data.nodes.some((n) => n.retries > 0) ? (
							<UntrustedParts
								parts={joinParts(
									data.nodes
										.filter((n) => n.retries > 0)
										.map((n) => [
											...nodeNameParts(platformNode(run, n)),
											fixed` ×`,
											untrusted(String(n.retries)),
										]),
									fixed`、`,
								)}
							/>
						) : (
							"没有重试"
						)}
					</div>
				</figure>
			</div>
		</GroupShell>
	);
}

/** 平台自带图表里的一个节点在运行视图里的样子（带显示名称）；运行视图里还没有时只有节点 ID。 */
const platformNode = (run: RunView, n: { chain_instance_id: string; node_id: string }) =>
	findNode(run, { chainInstanceId: n.chain_instance_id, nodeId: n.node_id }) ?? n;

/** 节点耗时 Top 10：条长为总耗时（各次尝试从排队到结束的合计，含排队与等待；和时间线的节点行、选中节点的摘要是同一个口径）。 */
function NodeDurations({ run, data }: { run: RunView; data: PlatformMetrics | undefined }) {
	const statusOf = new Map(
		run.chains.flatMap((c) => c.nodes.map((n) => [`${c.id}:${n.node_id}`, n.status])),
	);
	const nodes = [...(data?.nodes ?? [])]
		.filter((n) => n.duration_ms > 0)
		.sort((a, b) => b.duration_ms - a.duration_ms)
		.slice(0, 10);
	const max = Math.max(1, ...nodes.map((n) => n.duration_ms));
	return (
		<figure
			aria-label="节点耗时 Top 10"
			className="m-0 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2"
		>
			<figcaption className="flex items-baseline gap-2 text-meta">
				<span className="text-ink-subtle">节点耗时 Top 10</span>
				<span className="text-meta text-muted-foreground" title={NODE_TOTAL_HINT}>
					含排队与等待
				</span>
			</figcaption>
			{nodes.length === 0 ? (
				<p className="m-0 mt-1.5 text-meta text-muted-foreground">
					{data ? "还没有节点开始执行。" : MESSAGE.loading}
				</p>
			) : (
				<ol
					data-viz
					className="m-0 mt-1.5 grid list-none grid-cols-[140px_1fr_64px] items-center gap-x-2.5 gap-y-1 p-0 text-meta"
				>
					{nodes.map((n) => {
						const status = statusOf.get(`${n.chain_instance_id}:${n.node_id}`) ?? "";
						const bar =
							STATUS[isOnAgentStatus(status) ? "running" : status === "failed" ? "danger" : "ok"]
								.area;
						const queued = STATUS.queued.area;
						return (
							<li key={`${n.chain_instance_id}:${n.node_id}`} className="contents">
								<NodeName node={platformNode(run, n)} className="truncate text-ink-subtle" />
								<span className="relative h-2.5 overflow-hidden rounded-sm bg-border-strong">
									<i
										className={cn(
											"absolute left-0 rounded-sm",
											bar.tall ? "inset-y-0" : "inset-y-0.75",
											bar.box,
										)}
										style={{ width: `${(n.duration_ms / max) * 100}%` }}
									/>
									{n.queue_ms > 0 && (
										<i
											className={cn("absolute inset-y-0.75 left-0 rounded-sm", queued.box)}
											style={{ width: `${(n.queue_ms / max) * 100}%` }}
										/>
									)}
								</span>
								<span className="text-right font-mono text-muted-foreground">
									{formatDuration(n.duration_ms)}
								</span>
							</li>
						);
					})}
				</ol>
			)}
		</figure>
	);
}
