// 新节点放在哪（#844 从 ScenarioEditor.tsx 拆出）：接在链上的插进链里、后面的节点让出位置，
// 不接在链上的放在视口中心；勾选了「同时新建子流程」时子流程入口和调度连线一起加。只算，不改画布。
import {
	insertAfter,
	insertOnEdge,
	type Position,
	type Rejected,
	uniqueNodeId,
} from "@sfly/orchestration";
import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import {
	applyDocument,
	type SfEdge,
	type SfNode,
	toFlowEdge,
	toFlowNode,
} from "#/components/canvas/flow";
import { type AddItem, type AddRequest, idStem, newDocNode } from "./add-node";
import { companionSubflow } from "./add-subflow";
import { type Box, freeCardSpot } from "./free-spot";

/** 放好的新节点：它的 ID、接在哪个节点后面（不接在链上时没有）、位置，和加上它之后画布上的节点和连线。 */
interface Placed {
	ok: true;
	id: string;
	after: string | undefined;
	position: Position;
	nodes: SfNode[];
	edges: SfEdge[];
}

/**
 * 按添加请求（{@link AddRequest}：接在哪个节点后面、插在哪条连线上）把新节点放进画布。插不进链里时返回拒绝的原因。
 * `center` 是视口里可见部分的中心（只在不接在链上时用到），`regionBoxes` 是子流程区域（新节点不压在上面）。
 */
export function placeNewNode(
	item: AddItem,
	request: AddRequest,
	canvas: {
		doc: StoredOrchestrationDocument;
		nodes: SfNode[];
		edges: SfEdge[];
		regionBoxes: readonly Box[];
		center: () => Position;
	},
): Placed | Rejected {
	const { doc, nodes, edges, regionBoxes, center } = canvas;
	const id = uniqueNodeId(
		idStem(item),
		nodes.map((n) => n.id),
	);
	// 子流程入口只能由调度连线触发，不接在链上。
	const after = item.kind === "subflow_entry" ? undefined : request.after;
	let next: { nodes: SfNode[]; edges: SfEdge[] };
	if (after !== undefined) {
		// 接在 after 后面；它不是链尾时插在它和下一个节点之间，后面的节点让出位置。
		const fresh = newDocNode(item, id) as StoredNode;
		const edit = request.before
			? insertOnEdge(doc, { from: after, to: request.before }, fresh)
			: insertAfter(doc, after, fresh);
		if (!edit.ok) return edit;
		next = applyDocument(nodes, edges, edit.doc);
	} else {
		// 不连线：放在视口中心，压住已有节点时错开。
		const position = freeCardSpot(
			center(),
			nodes.map((n) => n.position),
			regionBoxes,
		);
		next = { nodes: [...nodes, toFlowNode(newDocNode(item, id), position)], edges };
	}
	const position = next.nodes.find((n) => n.id === id)?.position ?? { x: 0, y: 0 };
	if (item.kind === "async" && item.subflow !== undefined) {
		// 勾选了「同时新建子流程」（#187）：子流程入口和调度连线一起加，同一步撤销。
		const others = next.nodes.filter((n) => n.id !== id);
		const subflow = companionSubflow({ id, position }, item.subflow, others);
		next = {
			nodes: [...next.nodes, subflow.node],
			edges: [...next.edges, toFlowEdge(subflow.edge)],
		};
	}
	return { ok: true, id, after, position, nodes: next.nodes, edges: next.edges };
}
