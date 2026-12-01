import {
	type RunFocus,
	type RunMetricCatalog,
	type RunView,
	runsApi,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { applyNodeChanges, type NodeChange } from "@xyflow/react";
import { useCallback, useMemo, useState } from "react";
import { type SfNode, toFlow } from "#/components/canvas/flow";
import { useRunFocus } from "#/focus/use-run-focus";
import { apiQuery } from "#/lib/api";
import { ownership } from "#/lib/in-project";
import { runViewQuery, useLiveRun } from "#/monitor/live-run";
import { attemptsSignature, useMetricCatalog } from "#/monitor/use-run-metrics";
import { versionQuery } from "#/versions/queries";
import { type RunOverlay, runOverlay } from "./run-overlay";

export type CanvasRun =
	| { status: "loading" }
	| { status: "none" }
	| { status: "error"; error: Error }
	/** 带进来的运行（`?run=`）不是这个场景的：不叠加、不订阅，说明原因。 */
	| { status: "foreign" }
	| {
			status: "ready";
			run: RunView;
			overlay: RunOverlay;
			/** 运行绑定的版本文档（画布在运行状态下显示这一版）；还在加载时为 undefined。 */
			doc: StoredOrchestrationDocument | undefined;
			/** 运行的指标目录（节点卡片的主指标槽、检查器的图表）；还在加载时为 undefined。 */
			metrics: RunMetricCatalog | undefined;
			/** 运行的关注项读数（只要最新值：节点卡片、检查器）；还在加载时为 undefined。 */
			focus: RunFocus | undefined;
	  };

/**
 * 画布「运行状态」模式的数据：指定的运行（从监控页带入），否则这个场景最近一次运行；
 * 运行中通过 SSE 实时更新（run 事件与指标增量）；指标目录供节点卡片的主指标槽和检查器的图表使用；
 * 关注项读数（`useRunFocus`，运行中每 2 秒重新读取）供节点卡片和检查器使用。
 * enabled 为 false（编辑模式）时不请求。
 *
 * 地址带进来的运行（`?run=`）不在路径里，要先对着路径里的场景核对（`lib/in-project.tsx` 的 `ownership`）：
 * 运行视图读到、`orchestration_id` 是这个场景才开事件流、读指标和版本文档；场景已经核对过属于地址里的项目，运行跟着就对了。
 * 不是这个场景的运行（同一个项目里别的场景的，或者别的项目的）是 `foreign`，什么都不叠加。
 */
export function useCanvasRun(
	orchestrationId: string,
	runId: string | undefined,
	enabled: boolean,
): CanvasRun {
	const latest = useQuery({
		...apiQuery(runsApi.listForOrchestration, { params: { id: orchestrationId } }),
		enabled: enabled && !runId,
	});
	const id = runId ?? latest.data?.runs[0]?.id;
	// 先只读运行视图（不开事件流），核对它是这个场景的。
	const view = useQuery({ ...runViewQuery(id ?? ""), enabled: enabled && !!id });
	const owned = ownership(view, (r) => r.orchestration_id === orchestrationId);
	// 核对过才实时更新（运行视图、进度、主指标的序列缓存），与监控页、运行抽屉共用连接（live-run.ts）。
	const runQuery = useLiveRun(owned.status === "ok" ? id : undefined, { enabled });
	const run = owned.status === "ok" ? (runQuery.data ?? owned.data) : undefined;
	const signature = useMemo(() => (run ? attemptsSignature(run) : ""), [run]);
	const metrics = useMetricCatalog(run?.id ?? "", signature, enabled && !!run);
	// 与运行监控页共用同一个缓存键。
	const version = useQuery({
		...versionQuery(orchestrationId, run?.orchestration_version ?? 0),
		enabled: enabled && !!run,
	});
	const focus = useRunFocus(run?.id ?? "", {
		live: run?.status === "running",
		points: 0,
		enabled: enabled && !!run,
	});
	const overlay = useMemo(() => (run ? runOverlay(run) : undefined), [run]);

	if (run && overlay) {
		return {
			status: "ready",
			run,
			overlay,
			doc: version.data?.document,
			metrics: metrics.data,
			focus: focus.data,
		};
	}
	if (owned.status === "elsewhere") return { status: "foreign" };
	const error = runId ? view.error : (latest.error ?? view.error);
	if (error) return { status: "error", error };
	if (!runId && latest.data && latest.data.runs.length === 0) return { status: "none" };
	return { status: "loading" };
}

/**
 * 运行状态下画布显示的节点与连线（运行绑定的版本文档）。节点由 React Flow 测量尺寸（小地图需要），
 * 所以放在本地状态里接收尺寸变化；文档变化时重建。doc 为 undefined（还在加载）时返回 undefined。
 *
 * 重建时沿用画布上同一个节点已经测好的尺寸（之前的运行状态节点，没有时是编辑状态的 `editing`）：不带尺寸的节点
 * React Flow 当成重新初始化，清掉端口的位置等重新测量，这期间连到它的连线算不出端点，整条被卸掉、测好后再装回
 * （#832：进入运行状态、文档到了的那一刻所有连线卸掉重装，可能闪一帧，刚变成执行中的那段虚线从头流动）。
 * 尺寸真变了，React Flow 照样重新测量。
 */
export function useRunFlow(doc: StoredOrchestrationDocument | undefined, editing: SfNode[]) {
	const initial = useMemo(() => (doc ? toFlow(doc) : undefined), [doc]);
	const [from, setFrom] = useState(initial);
	const [nodes, setNodes] = useState(() => initial && withSizes(initial.nodes, editing));
	if (from !== initial) {
		setFrom(initial);
		setNodes(initial && withSizes(initial.nodes, nodes ?? editing));
	}
	const onNodesChange = useCallback(
		(changes: NodeChange<SfNode>[]) => setNodes((ns) => ns && applyNodeChanges(changes, ns)),
		[],
	);
	return initial && nodes ? { nodes, edges: initial.edges, onNodesChange } : undefined;
}

/** `next` 里和 `measured` 同一个 ID 的节点带上它已经测好的尺寸。 */
function withSizes(next: SfNode[], measured: SfNode[]): SfNode[] {
	const sizes = new Map(measured.map((n) => [n.id, n.measured]));
	return next.map((n) => {
		const size = sizes.get(n.id);
		return size ? { ...n, measured: size } : n;
	});
}
