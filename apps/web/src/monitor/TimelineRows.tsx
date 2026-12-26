import { type NodeDisplayLookup, nodeOutsideCardText } from "@sfly/orchestration";
import type { ChainRunView, NodeRunView } from "@sfly/schema";
import { NodeName, type RunNodeName } from "#/components/node-name";
import { nodeStatusView, STATUS, StatusDot, type StatusKind } from "#/components/status";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { attemptLabel, PROGRESS_LABEL } from "#/lib/copy";
import { formatDuration, formatSpan } from "#/lib/format";
import { NODE_STATUS } from "#/lib/node-status";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/ui/icon";
import { Truncate } from "@/components/ui/truncate";
import { ActionTracks } from "./ActionTracks";
import type { PreparedTracks, TrackView } from "./action-tracks";
import { useMonitor, useMonitorActions } from "./monitor-state";
import { type NodeRef, nodeKey, sameNode } from "./node-ref";
import { timingTitle } from "./node-timing";
import {
	chainRunStatus,
	type documentNodes,
	isAlways,
	monitorChainName,
	progressLabel,
} from "./run-model";
import {
	CHAIN_ROW_HEIGHT,
	fractionOf,
	NODE_ROW_HEIGHT,
	nodeSegments,
	type Segment,
	type SegmentKind,
	type TimeRange,
	timingOf,
} from "./timeline-model";

/** 链路时间线（Timeline.tsx）的行：链实例一行和它展开的节点行、区段、调度线，和区段种类的颜色与名字。 */

/** 标签列宽度，所有行共用这一个变量；节点 ID 不截断，显示名称和说明文字在剩余宽度里截断（先截说明）。 */
export const LABEL_W = "var(--label-w)";

/** 区段种类对应的状态（docs/DESIGN-SYSTEM.md §6.1）。执行中的段不用实心青（只有段尾的脉冲头是实心）：长时间的运行里最大的几块不能全是饱和青。 */
const SEGMENT_STATUS: Record<SegmentKind, StatusKind> = {
	ok: "ok",
	run: "running",
	fail: "danger",
	wait: "warn",
	queue: "queued",
	cancel: "skipped",
	stop: "skipped",
};
export const segmentArea = (kind: SegmentKind) => STATUS[SEGMENT_STATUS[kind]].area;

export const SEGMENT_LABEL: Record<SegmentKind, string> = {
	ok: "执行",
	run: "执行中",
	fail: "失败的尝试",
	cancel: "已取消",
	stop: "已停止",
	queue: "排队等待 Agent",
	wait: "等待子流程结束",
};

export function ChainRows({
	chain,
	cancelling,
	open,
	range,
	now,
	trackView,
	dispatcher,
	decls,
	display,
	tracksOf,
	onToggle,
}: {
	chain: ChainRunView;
	/** 运行已取消、正在等待结束。 */
	cancelling: boolean;
	open: boolean;
	range: TimeRange;
	now: number;
	/** 动作轨道看的范围、现在和像素宽度。 */
	trackView: TrackView;
	/** 派发这个子流程实例的异步任务节点；主链为 null。 */
	dispatcher: RunNodeName | null;
	decls: ReturnType<typeof documentNodes>;
	display: NodeDisplayLookup;
	/** 这条链上有动作的节点的轨道数据；没有动作的节点为 undefined。 */
	tracksOf: (nodeId: string) => PreparedTracks | undefined;
	onToggle: () => void;
}) {
	const selected = useMonitor((s) => s.scope.selected);
	const status = chainRunStatus(chain, cancelling);
	const segments = chain.nodes.map((n) => nodeSegments(n, now));
	const end = chain.ended_at ? Date.parse(chain.ended_at) : now;
	const indent = chain.depth * 14;
	return (
		<li>
			<div
				data-chain-row={chain.id}
				className="grid scroll-mt-6 items-center border-b border-foreground/3 bg-foreground/2"
				style={{ height: CHAIN_ROW_HEIGHT, gridTemplateColumns: `${LABEL_W} 1fr` }}
			>
				<Button
					variant="ghost"
					size="sm"
					aria-expanded={open}
					onClick={onToggle}
					title={
						dispatcher
							? untrustedPartsPlain([fixed`由 `, ...nodeNameParts(dispatcher), fixed` 派发`])
							: undefined
					}
					className="flex h-full w-full min-w-0 items-center justify-start gap-2 rounded-none border-0 px-0 pr-2 text-left text-meta font-normal whitespace-nowrap"
					style={{ paddingLeft: 12 + indent }}
				>
					<span className="grid w-4 flex-none place-items-center text-muted-foreground">
						{chain.nodes.length > 0 && (
							<ChevronRightIcon
								className="size-4 transition-[rotate] duration-(--dur-3) ease-out motion-reduce:transition-none"
								style={{ rotate: open ? "90deg" : "0deg" }}
							/>
						)}
					</span>
					<StatusDot kind={status.kind} />
					<span className="sr-only">{status.label}</span>
					<b className="min-w-0 truncate font-semibold">
						<UntrustedParts parts={monitorChainName(chain)} />
					</b>
					{dispatcher && (
						<span className="min-w-0 truncate font-mono text-mono-sm text-muted-foreground @max-[1100px]:hidden">
							← <UntrustedParts parts={nodeNameParts(dispatcher)} />
						</span>
					)}
					<span className="ml-auto min-w-13 flex-none text-right font-mono text-mono-sm text-muted-foreground">
						{formatSpan(end - Date.parse(chain.started_at), !chain.ended_at)}
					</span>
				</Button>
				<div aria-hidden data-viz className="relative mr-4 h-full">
					{chain.depth > 0 && (
						<DispatchLine
							at={Date.parse(chain.started_at)}
							range={range}
							from={dispatcher ? nodeNameParts(dispatcher) : null}
						/>
					)}
					{chain.nodes.map((node, i) =>
						(segments[i] ?? []).map((seg) => (
							<SegmentBar
								key={`${node.node_id}:${seg.taskId}:${seg.kind}`}
								seg={seg}
								range={range}
								node={{ chainInstanceId: chain.id, nodeId: node.node_id }}
								name={nodeNameParts(node)}
								selected={sameNode(selected, { chainInstanceId: chain.id, nodeId: node.node_id })}
								chainRow
								// 展开时每个节点自己的行有脉冲头，汇总行不再画一份。
								pulse={!open}
							/>
						)),
					)}
				</div>
			</div>
			{open && (
				<ul className="m-0 list-none p-0">
					{chain.nodes.map((node, i) => (
						<NodeRow
							key={node.node_id}
							chain={chain}
							node={node}
							segments={segments[i] ?? []}
							range={range}
							trackView={trackView}
							tracks={tracksOf(node.node_id)}
							decls={decls}
							display={display}
							indent={indent}
							selected={sameNode(selected, { chainInstanceId: chain.id, nodeId: node.node_id })}
						/>
					))}
				</ul>
			)}
		</li>
	);
}

/**
 * 一个节点一行；有动作的节点下面再接两条轨道（ActionTracks），链收起时一起收起。范围里的节点（选中的）用 `selected-row`：
 * 中性底色加左侧 2px 白色短条。
 */
function NodeRow({
	chain,
	node,
	segments,
	range,
	trackView,
	tracks,
	decls,
	display,
	indent,
	selected,
}: {
	chain: ChainRunView;
	node: NodeRunView;
	segments: Segment[];
	range: TimeRange;
	trackView: TrackView;
	tracks: PreparedTracks | undefined;
	decls: ReturnType<typeof documentNodes>;
	display: NodeDisplayLookup;
	indent: number;
	selected: boolean;
}) {
	const actions = useMonitorActions();
	const decl = decls.get(node.node_id);
	const status = nodeStatusView(node.status);
	const timing = timingOf(segments);
	const timingText = timingTitle(timing);
	const progress = progressLabel(node);
	const ref = { chainInstanceId: chain.id, nodeId: node.node_id };
	// 「显示名称（节点 ID）」，显示名称、节点 ID 各自是一段；没有显示名称时只有节点 ID 一段。
	const name = nodeNameParts(node);
	const named = name.length > 1;
	const title = nodeOutsideCardText(decl, node.kind, display);
	// 包节点的说明是「包/节点类型」，同一次运行里包名几乎都一样：行上只留区分度高的节点类型，完整的在悬停提示与读屏名称里。
	const packageNode = decl?.kind === "package";
	const shortTitle = packageNode ? decl.node : title;
	return (
		<li data-node-item={nodeKey(ref)}>
			<div
				data-node-row={node.node_id}
				data-selected={selected || undefined}
				className="grid items-center border-b border-foreground/3 data-selected:selected-row"
				style={{ height: NODE_ROW_HEIGHT, gridTemplateColumns: `${LABEL_W} 1fr` }}
			>
				{/* 行上的节点名和说明被截断时，悬停或聚焦这个按钮就显示全文（按钮是唯一的停靠点，里面的 Truncate 只截断）。 */}
				<Truncate
					label={untrustedPartsPlain(
						named ? [...name, fixed` · `, untrusted(title)] : [untrusted(title)],
					)}
					render={
						<Button
							variant="ghost"
							size="sm"
							aria-pressed={selected}
							aria-label={untrustedPartsPlain([
								...name,
								fixed` `,
								untrusted(title),
								fixed` `,
								untrusted(`${status.label}${progress ? ` ${PROGRESS_LABEL} ${progress}` : ""}`),
							])}
							// 轨道上的区段只给鼠标（悬停看详情、点选节点），每次尝试写在这里：一行只有一个停靠点。
							aria-description={
								[
									timingText,
									...segments.map(
										(seg) =>
											`${attemptLabel(seg.attempt)}：${SEGMENT_LABEL[seg.kind]} ${formatDuration(seg.end - seg.start)}`,
									),
								]
									.filter(Boolean)
									.join("；") || undefined
							}
							onClick={() => actions.report({ type: "select", node: selected ? null : ref })}
							className="flex h-full w-full min-w-0 items-center justify-start gap-2 rounded-none border-0 px-0 pr-2 text-left text-meta font-normal whitespace-nowrap"
							style={{ paddingLeft: 30 + indent }}
						/>
					}
				>
					<StatusDot kind={status.kind} />
					{/* 名称列很窄：显示名称优先，放不下时先截断节点 ID；后面的节点类型只用名称之后剩下的宽度。 */}
					<NodeName node={node} priority="name" />
					{/*
					 * 节点类型：名称和 ID 之后剩下的宽度放得下才整个显示，放不下就整个收起（和「（节点 ID）」一样换到被裁掉的第二行），
					 * 不留半个字、几像素的竖线残片。
					 */}
					<span
						data-truncate-wrap=""
						className={cn(
							"flex h-[1lh] min-w-0 flex-1 flex-wrap overflow-hidden text-meta text-muted-foreground",
							packageNode && "font-mono",
						)}
					>
						{/* 弹性布局里只有一项时不会换行：先放一个零宽、一行高的占位，节点类型放不下才会换到被裁掉的第二行。 */}
						<span aria-hidden className="h-[1lh] w-0 flex-none" />
						<span className="flex-none whitespace-nowrap">
							<UntrustedText text={shortTitle} />
						</span>
					</span>
					{node.attempts.length > 1 && <Badge className="h-4 px-1">×{node.attempts.length}</Badge>}
					{isAlways(decl) && (
						<Badge variant="warn" className="h-4 px-1">
							always
						</Badge>
					)}
					{progress && (
						// 放不下时先收进度，节点名留着。
						<span
							data-progress
							className="ml-auto min-w-0 shrink-[1000] truncate font-mono text-mono-sm text-muted-foreground"
						>
							{progress}
						</span>
					)}
					<span
						data-testid="node-total"
						// 这一格是总耗时（和轨道上的条一样长），不是执行时长：悬停写明，构成在选中节点的摘要里。
						title={timingText}
						className={cn(
							"min-w-13 flex-none text-right font-mono text-mono-sm text-muted-foreground",
							!progress && "ml-auto",
						)}
					>
						{timing.total === null
							? NODE_STATUS[node.status].notRunDuration
							: formatDuration(timing.total)}
					</span>
				</Truncate>
				<div aria-hidden data-viz className="relative mr-4 h-full">
					{segments.map((seg) => (
						<SegmentBar
							key={`${seg.taskId}:${seg.kind}`}
							seg={seg}
							range={range}
							node={ref}
							name={name}
							selected={selected}
						/>
					))}
				</div>
			</div>
			{tracks && (
				<ActionTracks prepared={tracks} view={trackView} node={ref} name={name} indent={indent} />
			)}
		</li>
	);
}

/**
 * 一段区段：外层是满高的点击热区，里面按状态表画可见的形状。
 * 执行中的段在段尾有一个脉冲头：每个执行中的节点在一屏里只脉冲这一处（`pulse` 关掉时不画光环：这是汇总行；暂停动效由 app.css 统一处理）。
 */
function SegmentBar({
	seg,
	range,
	node,
	name,
	selected,
	chainRow,
	pulse = true,
}: {
	seg: Segment;
	range: TimeRange;
	node: NodeRef;
	/** 悬停提示里的节点：「显示名称（节点 ID）」（分段）。 */
	name: TextPart[];
	selected: boolean;
	chainRow?: boolean;
	pulse?: boolean;
}) {
	if (seg.end < range.start || seg.start > range.end) return null;
	const left = Math.max(0, fractionOf(seg.start, range)) * 100;
	const right = Math.min(1, fractionOf(seg.end, range)) * 100;
	const area = segmentArea(seg.kind);
	return (
		// 点选由行容器按坐标处理（拖选时指针被容器捕获）。
		<span
			data-segment={seg.kind}
			data-chain={node.chainInstanceId}
			data-node={node.nodeId}
			title={untrustedPartsPlain([
				...name,
				fixed` · `,
				untrusted(
					`${attemptLabel(seg.attempt)} · ${SEGMENT_LABEL[seg.kind]} · ${formatDuration(seg.end - seg.start)}`,
				),
			])}
			className={cn("absolute h-3 min-w-1 cursor-pointer", chainRow ? "top-2" : "top-1")}
			style={{ left: `${left}%`, width: `max(${Math.max(0.25, right - left)}%, 2px)` }}
		>
			<i
				aria-hidden
				className={cn(
					"absolute inset-x-0 rounded-sm",
					area.tall ? "inset-y-0" : "inset-y-1",
					area.box,
					selected && "outline-[1.5px] outline-offset-1 outline-primary",
				)}
			/>
			{seg.live && seg.kind === "run" && (
				<i
					aria-hidden
					data-pulse-head
					className={cn(
						"absolute -top-0.5 -right-1 h-4 w-2 rounded-sm bg-running",
						STATUS.running.tone,
						pulse && "pulse-ring",
					)}
				/>
			)}
		</span>
	);
}

/** 子流程实例的起点：派发它的时刻画一条青色虚线（调度连线）。 */
function DispatchLine({
	at,
	range,
	from,
}: {
	at: number;
	range: TimeRange;
	/** 派发它的节点（分段）；不知道时没有悬停提示。 */
	from: TextPart[] | null;
}) {
	if (at < range.start || at > range.end) return null;
	return (
		<span
			data-dispatch-line
			title={from === null ? undefined : untrustedPartsPlain([fixed`由 `, ...from, fixed` 派发`])}
			className="absolute top-0.5 bottom-0.5 w-0 border-l border-dashed border-running"
			style={{ left: `${fractionOf(at, range) * 100}%` }}
		/>
	);
}
