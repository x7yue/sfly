import { EdgeLabelRenderer, type EdgeProps, useInternalNode } from "@xyflow/react";
import type { CSSProperties } from "react";
import { STATUS, type StatusKind } from "#/components/status";
import { cn } from "#/lib/cn";
import { type EdgeDecoration, useFlowCanvas } from "./context";
import { edgePath, type Point } from "./edge-path";
import type { SfEdge } from "./flow";
import { PORTS } from "./geometry";
import { isNodeSelected } from "./selection";
import { LOD_HIDDEN, ZOOM_TEXT_12 } from "./zoom-text";

/** 进入要盯的节点的链连线：着那个节点的状态色（状态表的 `canvas.stroke`，和卡片描边同色）。 */
const ENTERING: Partial<Record<EdgeDecoration, StatusKind>> = {
	live: "running",
	failed: "danger",
	waiting: "warn",
};

/**
 * 链连线与调度连线。端点 = 节点位置 + geometry.ts 的端口偏移。选中节点相关的连线（或选中的连线本身）
 * 改成选中色（静态虚线，不动）。运行状态下画成线路图（decorateEdge，见 context.ts 的 EdgeDecoration）：
 * 走过的路段变亮变粗，还没走到的暗灰，进入执行中节点的 running 色、失败节点的红色、等待中节点的琥珀色，实线、不降不透明度；
 * 只有运行中的连线（进入执行中节点的链连线、正在运行的子流程的调度连线，`run === "live"`）是 running 色的 2px 虚线
 * （dash 6 6），900ms linear infinite 流动（--dur-flow）；开启「减少动效」时不流动（degrade.css 的 .edge-anim）。
 * 子流程结束后调度连线和「◆ 调度」标签变灰。选中时只加粗，颜色保持：执行信号不被选中覆盖。
 * 线宽不随视图缩放：缩小到 0.3 时屏幕上仍是 1.5px（运行中 2px，选中加粗 2.5px）。
 */
function FlowEdge({ id, source, target, selected, data }: EdgeProps<SfEdge>) {
	const { selection, decorateEdge } = useFlowCanvas();
	const from = useInternalNode(source)?.internals.positionAbsolute;
	const to = useInternalNode(target)?.internals.positionAbsolute;
	if (!from || !to) return null;
	const kind = data?.kind ?? "chain";
	const start = kind === "dispatch" ? PORTS.dispatch : PORTS.out;
	const p1: Point = [from.x + start.x, from.y + start.y];
	const p2: Point = [to.x + PORTS.in.x, to.y + PORTS.in.y];
	const { d, mid } = edgePath(kind, p1, p2);
	const highlighted =
		selected || isNodeSelected(selection, source) || isNodeSelected(selection, target);
	const run = decorateEdge?.({ from: source, to: target, kind });
	const entering = kind === "chain" && run ? ENTERING[run] : undefined;
	// 运行中的连线：进入执行中节点的链连线，或正在运行的子流程的调度连线。
	const flowing = run === "live";
	return (
		<>
			<path
				d={d}
				data-edge={id}
				data-highlighted={highlighted}
				data-run={run}
				style={
					entering
						? ({ "--status-stroke": STATUS[entering].canvas.stroke } as CSSProperties)
						: undefined
				}
				className={cn(
					"fill-none stroke-input stroke-[length:max(var(--sw-wire),calc(var(--sw-wire)/var(--canvas-zoom)))]",
					kind === "dispatch" && !flowing && "stroke-running [stroke-dasharray:4_4]",
					// 调度连线：子流程结束后变灰，青色只留给正在发生的调度。
					kind === "dispatch" && run === "ended" && "stroke-input",
					// 线路图（链连线）
					kind === "chain" &&
						run &&
						"stroke-[length:max(var(--sw-flow),calc(var(--sw-flow)/var(--canvas-zoom)))]",
					kind === "chain" && run === "travelled" && "stroke-canvas-edge-travelled",
					kind === "chain" && run === "ahead" && "stroke-canvas-edge-ahead",
					entering && "stroke-(--status-stroke)",
					// 运行中：running 色 2px 虚线（dash 6 6）流动，900ms linear infinite；只有运行中的连线动，减少动效时静止。
					flowing &&
						"edge-anim stroke-running [stroke-dasharray:6_6] stroke-[length:max(var(--sw-flow),calc(var(--sw-flow)/var(--canvas-zoom)))] motion-safe:[animation:edge-flow_var(--dur-flow)_linear_infinite]",
					// 选中：静态的 accent 虚线，不动。
					highlighted && !run && "stroke-primary [stroke-dasharray:6_5]",
					highlighted && run && "stroke-[length:max(2.5px,calc(2.5px/var(--canvas-zoom)))]",
				)}
			/>
			{/* 加宽的透明路径，便于点选连线 */}
			<path
				d={d}
				fill="none"
				stroke="transparent"
				strokeWidth={14}
				className="react-flow__edge-interaction"
			/>
			{mid && (
				<EdgeLabelRenderer>
					<div
						className={cn(
							"absolute rounded-md border border-running bg-surface-inset px-1.75 font-mono leading-4 whitespace-nowrap text-running",
							// 子流程结束后标签和虚线一起变灰。
							run === "ended" && "border-border-strong text-muted-foreground",
							ZOOM_TEXT_12,
							// 缩小看全图时不写字：调度连线是虚线、调度端口是菱形，已经认得出；字和卡片标题一样大，只会抢眼。
							LOD_HIDDEN,
						)}
						data-dispatch-label={run ?? "idle"}
						style={{ transform: `translate(8px, -50%) translate(${mid[0]}px, ${mid[1]}px)` }}
					>
						◆ 调度
					</div>
				</EdgeLabelRenderer>
			)}
		</>
	);
}

export const edgeTypes = { sf: FlowEdge };
