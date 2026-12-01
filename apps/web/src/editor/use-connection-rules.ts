// 编排画布的连线规则（#844 从 ScenarioEditor.tsx 拆出，在原来的位置调用）。
import { checkConnectionParts } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import type { Connection, Edge, OnConnectEnd } from "@xyflow/react";
import { type Dispatch, type RefObject, type SetStateAction, useCallback } from "react";
import { type EdgeKind, type SfEdge, toFlowEdge } from "#/components/canvas/flow";
import { notify } from "#/components/feedback/notify";
import { shownParts } from "#/lib/message-parts";
import { fixed, type TextPart } from "#/lib/untrusted-text";

const edgeKindOf = (c: Connection | Edge): EdgeKind =>
	c.sourceHandle === "dispatch" ? "dispatch" : "chain";

/**
 * 连线：只允许单入单出，规则与控制面共用（@sfly/orchestration）。`docRef` 是画布此刻的文档（每次渲染更新），`checkpoint` 记一步撤销，`setEdges` 改画布上的连线。
 * 返回交给画布的三个回调：能不能连、连上、拖线松开在被拒绝的端口上时提示原因。
 */
export function useConnectionRules(
	docRef: RefObject<StoredOrchestrationDocument>,
	checkpoint: () => void,
	setEdges: Dispatch<SetStateAction<SfEdge[]>>,
) {
	const connectionProblem = useCallback(
		(c: Connection | Edge): TextPart[] | null => {
			if ((c.sourceHandle ?? "chain") !== (c.targetHandle ?? "chain")) {
				return [fixed`链端口只能连链端口，调度端口只能连调度端口`];
			}
			const edge = { from: c.source, to: c.target, kind: edgeKindOf(c) };
			// 拒绝原因里的节点名（「显示名称（ID）」）各自是一段（#714）。
			const problem = checkConnectionParts(docRef.current, edge);
			return problem === null ? null : shownParts(problem);
		},
		[docRef],
	);
	const isValidConnection = useCallback(
		(c: Connection | Edge) => connectionProblem(c) === null,
		[connectionProblem],
	);
	const onConnect = useCallback(
		(c: Connection) => {
			const problem = connectionProblem(c);
			if (problem) {
				notify.warning(problem);
				return;
			}
			checkpoint();
			setEdges((es) => [...es, toFlowEdge({ from: c.source, to: c.target, kind: edgeKindOf(c) })]);
		},
		[connectionProblem, setEdges, checkpoint],
	);
	/** 拖线松开在某个端口上但连线被拒绝时，提示原因；松开在空白处什么也不做（不再从这里加节点，#816）。 */
	const onConnectEnd: OnConnectEnd = useCallback(
		(_event, state) => {
			if (!state.fromNode || !state.toNode) return;
			if (state.isValid !== false) return;
			const fromSource = state.fromHandle?.type !== "target";
			const [source, target] = fromSource
				? [state.fromNode, state.toNode]
				: [state.toNode, state.fromNode];
			const [sourceHandle, targetHandle] = fromSource
				? [state.fromHandle?.id, state.toHandle?.id]
				: [state.toHandle?.id, state.fromHandle?.id];
			const problem = connectionProblem({
				source: source.id,
				target: target.id,
				sourceHandle: sourceHandle ?? null,
				targetHandle: targetHandle ?? null,
			});
			if (problem) notify.warning(problem);
		},
		[connectionProblem],
	);
	return { isValidConnection, onConnect, onConnectEnd };
}
