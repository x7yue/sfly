import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import { subflowName } from "./chain-label.js";
import { dispatchAgentOf } from "./dev-node-types.js";
import {
	described,
	joined,
	type MessagePart,
	messageText,
	named,
	nodeNameParts,
	say,
	withHead,
} from "./message-parts.js";
import { nodeRetriesProblem, nodeTimeoutProblem, queueTimeoutProblem } from "./node-config.js";
import { nodeNameWithId } from "./node-display.js";

/**
 * 编排的结构规则（docs/SEMANTICS.md §1.2）。保存时只产生警告，触发时必须全部通过。
 * 只读取结构相关的字段，画布上的草稿和已保存的文档都可以直接传进来。
 */
export interface StructureDocument extends ChainShapeDocument {
	default_agent?: string | undefined;
	nodes: readonly StructureNode[];
}

type StructureEdge = Pick<StoredOrchestrationDocument["edges"][number], "from" | "to" | "kind">;

/** 链的形状（谁连着谁、哪些节点是链的起点）只读节点的 ID、种类和连线：链成员、子流程树、布局、注释框的成员用它。 */
export interface ChainShapeDocument {
	nodes: readonly { id: string; kind: StoredNode["kind"] }[];
	edges: readonly StructureEdge[];
}

type StructureNode = {
	id: string;
	agent?: string | undefined;
	/** 显示名称（子流程入口节点没有，用 `name`）。 */
	display_name?: string | undefined;
	/** 停止子流程节点要停止的子流程（子流程入口的节点 ID）。 */
	subflow?: string | undefined;
	/** 包节点写的超时（秒）。 */
	timeout?: number | undefined;
	/** 包节点写的排队超时（秒）。 */
	queue_timeout?: number | undefined;
	/** 包节点写的重试次数。 */
	retries?: number | undefined;
} & (
	| {
			kind: "subflow_entry";
			/** 子流程入口的名称。 */
			name: string;
	  }
	| { kind: Exclude<StoredNode["kind"], "subflow_entry">; name?: undefined }
);

export type StructureWarningCode =
	| "entry_count"
	| "unknown_node"
	| "invalid_dispatch"
	| "multiple_outgoing"
	| "multiple_incoming"
	| "entry_incoming"
	| "cycle"
	| "async_without_dispatch"
	| "async_multiple_dispatch"
	| "subflow_not_triggered"
	| "subflow_multiple_triggers"
	| "subflow_name_empty"
	| "subflow_name_duplicate"
	| "stop_subflow_unset"
	| "stop_subflow_unknown"
	| "stop_subflow_before_trigger"
	| "stop_subflow_out_of_scope"
	| "nesting_too_deep"
	| "orphan_node"
	| "missing_agent"
	| "timeout_out_of_range"
	| "queue_timeout_out_of_range"
	| "retries_out_of_range";

export interface StructureWarning {
	code: StructureWarningCode;
	message: string;
	/** 警告所指的节点（连线问题指向连线的起点或不存在的端点）。 */
	node_id?: string;
	/** 警告所指的节点配置字段（子流程入口的 name、停止子流程节点的 subflow），检查器显示在字段下面。 */
	input?: string;
	/**
	 * 同一个节点上可能有两条同种警告时，具体是哪一个（「同一条警告」的键要用，见 `warningIdentity`）：
	 * 连线的警告是那条连线（`起点->终点:种类`），停止子流程节点的警告是它要停的子流程入口 ID。
	 */
	target?: string;
}

/** 子流程嵌套深度上限（主链为第 0 层）。 */
export const MAX_NESTING_DEPTH = 3;

const isStart = (node: { kind: StoredNode["kind"] }) =>
	node.kind === "entry" || node.kind === "subflow_entry";

/** 警告里写节点（各段）：「显示名称（节点 ID）」；节点不存在时只写 ID。 */
const namePartsOf = (byId: Map<string, StructureNode>, id: string): MessagePart[] => {
	const node = byId.get(id);
	return node ? nodeNameParts(node) : [named("node.id", id)];
};

/** 按连线种类索引的出线 / 入线。只统计两端都存在的连线。 */
function indexEdges<N extends ChainShapeDocument["nodes"][number]>(doc: {
	nodes: readonly N[];
	edges: readonly StructureEdge[];
}) {
	const byId = new Map(doc.nodes.map((n) => [n.id, n]));
	const out = { chain: new Map<string, string[]>(), dispatch: new Map<string, string[]>() };
	const into = { chain: new Map<string, string[]>(), dispatch: new Map<string, string[]>() };
	for (const edge of doc.edges) {
		if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
		append(out[edge.kind], edge.from, edge.to);
		append(into[edge.kind], edge.to, edge.from);
	}
	return { byId, out, into };
}

/** 往 `key` 对应的列表末尾加一项（没有列表时先建）。 */
function append<V>(map: Map<string, V[]>, key: string, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/** 有效的调度连线：从异步任务节点连到子流程入口节点。 */
const isValidDispatch = (byId: Map<string, { kind: StoredNode["kind"] }>, edge: StructureEdge) =>
	byId.get(edge.from)?.kind === "async" && byId.get(edge.to)?.kind === "subflow_entry";

/** 从 start 沿链上的出线能否走到 target。 */
function reaches(out: Map<string, string[]>, start: string, target: string): boolean {
	const stack = [start];
	const seen = new Set<string>();
	while (stack.length > 0) {
		const id = stack.pop() as string;
		if (id === target) return true;
		if (seen.has(id)) continue;
		seen.add(id);
		for (const next of out.get(id) ?? []) stack.push(next);
	}
	return false;
}

/**
 * 画布上新增一条连线前的检查：链只允许单入单出，不分叉、不汇合、不成环；
 * 调度连线只能从异步任务节点连到子流程入口节点，两端各恰好一条。
 * 允许时返回 null，否则返回拒绝原因。
 */
export function checkConnectionParts(
	doc: StructureDocument,
	edge: StructureEdge,
): MessagePart[] | null {
	const { byId, out, into } = indexEdges(doc);
	const from = byId.get(edge.from);
	const to = byId.get(edge.to);
	if (!from) return say`节点 ${named("node.id", edge.from)} 不存在`;
	if (!to) return say`节点 ${named("node.id", edge.to)} 不存在`;

	if (edge.kind === "dispatch") {
		if (from.kind !== "async") return ["调度连线只能从异步任务节点连出"];
		if (to.kind !== "subflow_entry") return ["调度连线只能连到子流程入口节点"];
		if ((out.dispatch.get(from.id) ?? []).length > 0) {
			return say`异步任务节点 ${nodeNameParts(from)} 已有调度连线`;
		}
		const trigger = (into.dispatch.get(to.id) ?? [])[0];
		if (trigger !== undefined)
			return say`子流程入口节点 ${nodeNameParts(to)} 已被异步任务节点 ${namePartsOf(byId, trigger)} 触发`;
		return null;
	}

	if (from.id === to.id) return ["节点不能连到自己"];
	if (to.kind === "entry") return ["入口节点不能有入线"];
	if (to.kind === "subflow_entry") return ["子流程入口节点只能由调度连线触发"];
	if ((out.chain.get(from.id) ?? []).length > 0)
		return say`节点 ${nodeNameParts(from)} 已有出线，链不能分叉`;
	if ((into.chain.get(to.id) ?? []).length > 0)
		return say`节点 ${nodeNameParts(to)} 已有入线，链不能汇合`;
	if (reaches(out.chain, to.id, from.id)) return ["连线会形成环"];
	return null;
}

/** {@link checkConnectionParts} 拼成的句子（控制面、命令行用字符串）。 */
export function checkConnection(doc: StructureDocument, edge: StructureEdge): string | null {
	const parts = checkConnectionParts(doc, edge);
	return parts === null ? null : messageText(parts);
}

/** 结构检查：返回全部警告（顺序固定：按规则分类，同类按节点 / 连线在文档中的顺序）。 */
export function structureWarnings(doc: StructureDocument): StructureWarning[] {
	const warnings: StructureWarning[] = [];
	const warn = (
		code: StructureWarningCode,
		message: string | MessagePart[],
		node_id?: string,
		input?: string,
		target?: string,
	) =>
		warnings.push(
			described(
				{
					code,

					...(node_id === undefined ? {} : { node_id }),
					...(input === undefined ? {} : { input }),
					...(target === undefined ? {} : { target }),
				},
				message,
			),
		);
	const edgeTarget = (edge: StructureEdge) => `${edge.from}->${edge.to}:${edge.kind}`;
	const { byId, out, into } = indexEdges(doc);
	const count = (m: Map<string, string[]>, id: string) => (m.get(id) ?? []).length;

	const entries = doc.nodes.filter((n) => n.kind === "entry");
	if (entries.length !== 1) {
		warn("entry_count", `场景必须恰好有一个入口节点，当前有 ${entries.length} 个`);
	}

	for (const edge of doc.edges) {
		for (const id of [edge.from, edge.to]) {
			if (!byId.has(id))
				warn(
					"unknown_node",
					say`连线 ${namePartsOf(byId, edge.from)} → ${namePartsOf(byId, edge.to)} 指向不存在的节点 ${named("node.id", id)}`,
					id,
					undefined,
					edgeTarget(edge),
				);
		}
	}
	for (const edge of doc.edges) {
		if (edge.kind !== "dispatch" || !byId.has(edge.from) || !byId.has(edge.to)) continue;
		if (!isValidDispatch(byId, edge)) {
			warn(
				"invalid_dispatch",
				say`调度连线 ${namePartsOf(byId, edge.from)} → ${namePartsOf(byId, edge.to)} 必须从异步任务节点连到子流程入口节点`,
				edge.from,
				undefined,
				edgeTarget(edge),
			);
		}
	}

	for (const node of doc.nodes) {
		if (count(out.chain, node.id) > 1) {
			warn("multiple_outgoing", say`节点 ${nodeNameParts(node)} 有多条出线，链不能分叉`, node.id);
		}
	}
	for (const node of doc.nodes) {
		if (!isStart(node) && count(into.chain, node.id) > 1) {
			warn("multiple_incoming", say`节点 ${nodeNameParts(node)} 有多条入线，链不能汇合`, node.id);
		}
	}
	for (const node of doc.nodes) {
		if (isStart(node) && count(into.chain, node.id) > 0) {
			warn(
				"entry_incoming",
				node.kind === "entry"
					? say`入口节点 ${nodeNameParts(node)} 不能有入线`
					: say`子流程入口节点 ${nodeNameParts(node)} 不能有链上的入线`,
				node.id,
			);
		}
	}

	// 环：沿链上的出线做深度优先搜索，遇到回边时在回边指向的节点上报告。
	// 每个节点和每条连线只看一次。
	const state = new Map<string, "visiting" | "done">();
	const cyclic = new Set<string>();
	for (const node of doc.nodes) {
		if (state.has(node.id)) continue;
		const path: { id: string; lines: readonly string[]; at: number }[] = [];
		const enter = (id: string) => {
			state.set(id, "visiting");
			path.push({ id, lines: out.chain.get(id) ?? [], at: 0 });
		};
		enter(node.id);
		for (let top = path[path.length - 1]; top; top = path[path.length - 1]) {
			const next = top.lines[top.at++];
			if (next === undefined) {
				state.set(top.id, "done");
				path.pop();
				continue;
			}
			const s = state.get(next);
			if (s === "visiting") cyclic.add(next);
			else if (s === undefined) enter(next);
		}
	}
	for (const node of doc.nodes) {
		if (cyclic.has(node.id)) warn("cycle", say`链在节点 ${nodeNameParts(node)} 处形成环`, node.id);
	}

	const validDispatch = (id: string, direction: "out" | "into") =>
		((direction === "out" ? out : into).dispatch.get(id) ?? []).filter((other) =>
			isValidDispatch(
				byId,
				direction === "out"
					? { from: id, to: other, kind: "dispatch" }
					: { from: other, to: id, kind: "dispatch" },
			),
		);
	for (const node of doc.nodes) {
		if (node.kind !== "async") continue;
		const n = validDispatch(node.id, "out").length;
		if (n === 0) {
			warn(
				"async_without_dispatch",
				say`异步任务节点 ${nodeNameParts(node)} 没有连到子流程入口节点`,
				node.id,
			);
		} else if (n > 1) {
			warn(
				"async_multiple_dispatch",
				say`异步任务节点 ${nodeNameParts(node)} 只能连一个子流程入口节点`,
				node.id,
			);
		}
	}
	for (const node of doc.nodes) {
		if (node.kind !== "subflow_entry") continue;
		const n = validDispatch(node.id, "into").length;
		if (n === 0) {
			warn(
				"subflow_not_triggered",
				say`子流程入口节点 ${nodeNameParts(node)} 没有被异步任务节点触发`,
				node.id,
			);
		} else if (n > 1) {
			warn(
				"subflow_multiple_triggers",
				say`子流程入口节点 ${nodeNameParts(node)} 只能被一个异步任务节点触发`,
				node.id,
			);
		}
	}

	// 子流程名称：非空、场景内唯一（停止子流程节点按名称选择子流程，docs/SEMANTICS.md §4.1）。
	const subflows = doc.nodes.filter((n) => n.kind === "subflow_entry");
	const byName = new Map<string, string[]>();
	for (const node of subflows) {
		const name = subflowName(node);
		if (name === "") continue;
		append(byName, name, node.id);
	}
	for (const node of subflows) {
		const name = subflowName(node);
		if (name === "") {
			warn(
				"subflow_name_empty",
				say`子流程入口节点 ${named("node.id", node.id)} 没有填写名称`,
				node.id,
				"name",
			);
			continue;
		}
		const same = byName.get(name) ?? [];
		if (same.length > 1) {
			warn(
				"subflow_name_duplicate",
				say`子流程名称「${named("subflow.name", name)}」重复（子流程入口节点 ${joined(
					same.map((id) => [named("node.id", id)]),
					"、",
				)}）`,
				node.id,
				"name",
			);
		}
	}

	// 停止子流程节点的引用（docs/SEMANTICS.md §4.1 第 1 条）：只能停止本链在它之前触发的子流程及其下级子流程。
	const chains = new ChainIndex(doc, out.chain, (id) => validDispatch(id, "out"));
	for (const node of doc.nodes) {
		if (node.kind !== "stop_subflow") continue;
		if (!node.subflow) {
			warn(
				"stop_subflow_unset",
				say`停止子流程节点 ${nodeNameParts(node)} 没有选择子流程`,
				node.id,
				"subflow",
			);
			continue;
		}
		const target = byId.get(node.subflow);
		if (target?.kind !== "subflow_entry") {
			warn(
				"stop_subflow_unknown",
				say`停止子流程节点 ${nodeNameParts(node)} 要停止的子流程 ${named("node.id", node.subflow)} 不存在`,
				node.id,
				"subflow",
				node.subflow,
			);
			continue;
		}
		const own = chains.chainOf(node.id);
		// 不在任何链上的节点由孤立节点检查报告。
		if (!own || chains.triggeredBefore(own, node.id, target.id)) continue;
		const name = subflowName(target);
		const subflowParts = name ? named("subflow.name", name) : named("node.id", target.id);
		const trigger = validDispatch(target.id, "into").find((id) => own.positions.has(id));
		if (trigger !== undefined) {
			warn(
				"stop_subflow_before_trigger",
				say`停止子流程节点 ${nodeNameParts(node)} 在触发子流程「${subflowParts}」的异步任务节点 ${namePartsOf(byId, trigger)} 之前`,
				node.id,
				"subflow",
				target.id,
			);
		} else {
			warn(
				"stop_subflow_out_of_scope",
				say`停止子流程节点 ${nodeNameParts(node)} 只能停止本链触发的子流程，「${subflowParts}」不是`,
				node.id,
				"subflow",
				target.id,
			);
		}
	}

	// 嵌套深度：从入口节点（第 0 层）出发，沿链走到异步任务节点，再沿调度连线进入下一层子流程。
	// 链上的节点只走一次：再次走到已经走过的节点，它和后面的节点触发的子流程在更早（不更深）的一层已经排进了队列。
	const depthOf = new Map<string, number>();
	const walked = new Set<string>();
	const queue: [string, number][] = entries.map((e) => [e.id, 0]);
	for (let head = 0; head < queue.length; head++) {
		const [start, depth] = queue[head] as [string, number];
		if (depthOf.has(start)) continue;
		depthOf.set(start, depth);
		for (let id: string | undefined = start; id !== undefined && !walked.has(id); ) {
			walked.add(id);
			for (const sub of validDispatch(id, "out")) queue.push([sub, depth + 1]);
			id = (out.chain.get(id) ?? [])[0];
		}
	}
	for (const node of doc.nodes) {
		const depth = depthOf.get(node.id);
		if (node.kind === "subflow_entry" && depth !== undefined && depth > MAX_NESTING_DEPTH) {
			warn(
				"nesting_too_deep",
				say`子流程 ${nodeNameParts(node)} 嵌套在第 ${depth} 层，最多 ${MAX_NESTING_DEPTH} 层`,
				node.id,
			);
		}
	}

	// 孤立节点：从任何链的起点沿链上的出线都走不到的节点。
	const onChain = new Set<string>();
	const stack = doc.nodes.filter(isStart).map((n) => n.id);
	while (stack.length > 0) {
		const id = stack.pop() as string;
		if (onChain.has(id)) continue;
		onChain.add(id);
		for (const next of out.chain.get(id) ?? []) stack.push(next);
	}
	for (const node of doc.nodes) {
		if (!onChain.has(node.id))
			warn("orphan_node", say`节点 ${nodeNameParts(node)} 不在任何链上`, node.id);
	}

	for (const node of doc.nodes) {
		if (node.kind === "package" && !dispatchAgentOf(doc, node)) {
			warn(
				"missing_agent",
				say`节点 ${nodeNameParts(node)} 没有选择 Agent，场景也没有默认 Agent`,
				node.id,
			);
		}
	}
	// 节点的超时、排队超时、重试次数不合格时给一条警告。
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const problem = nodeTimeoutProblem(nodeNameWithId(node), node.timeout);
		const head = say`节点 ${nodeNameParts(node)}`;
		if (problem) warn("timeout_out_of_range", withHead(problem, head), node.id, "timeout");
		// 排队超时同理（#559）：排队截止时间要是有效的时间。
		const queueProblem = queueTimeoutProblem(nodeNameWithId(node), node.queue_timeout);
		if (queueProblem)
			warn("queue_timeout_out_of_range", withHead(queueProblem, head), node.id, "queue_timeout");
		const retriesProblem = nodeRetriesProblem(nodeNameWithId(node), node.retries);
		if (retriesProblem)
			warn("retries_out_of_range", withHead(retriesProblem, head), node.id, "retries");
	}
	return warnings;
}

/** 节点所在链的成员（chainMembers 的一项）；不在任何链上时为 undefined。 */
function chainOf(members: Map<string, string[]>, nodeId: string): string[] | undefined {
	for (const ids of members.values()) if (ids.includes(nodeId)) return ids;
	return undefined;
}

function candidatesOf(
	doc: ChainShapeDocument,
	members: Map<string, string[]>,
	nodeId: string,
): string[] {
	const own = chainOf(members, nodeId);
	if (!own) return [];
	const { byId, out } = indexEdges(doc);
	const triggered = (id: string) =>
		(out.dispatch.get(id) ?? []).filter((to) =>
			isValidDispatch(byId, { from: id, to, kind: "dispatch" }),
		);
	const result: string[] = [];
	const found = new Set<string>();
	const queue = own.slice(0, own.indexOf(nodeId)).flatMap(triggered);
	for (let head = 0; head < queue.length; head++) {
		const sub = queue[head] as string;
		if (found.has(sub)) continue;
		found.add(sub);
		result.push(sub);
		for (const id of members.get(sub) ?? []) for (const next of triggered(id)) queue.push(next);
	}
	return result;
}

/**
 * 结构检查用的链索引：每个节点在哪条链上、在链上的第几位，以及一条链在某个位置之前触发（直接或间接）了哪些子流程。
 * 和 {@link chainMembers} 同一套走法（沿每个节点的第一条出线走到头或走回已经走过的节点），但不把每条链都列出来：
 * 多条链接到同一段后面时，列出来是它们长度之和，这里每个节点只记一次。
 */
class ChainIndex {
	/** 节点 → 第一条经过它的链的起点（起点按节点在文档里的顺序）。 */
	readonly #owner = new Map<string, string>();
	readonly #chains = new Map<string, Chain>();
	/** 子流程 → 它的链上每个节点触发的子流程（按链上顺序）。 */
	readonly #triggers = new Map<string, string[]>();

	constructor(
		doc: ChainShapeDocument,
		private readonly out: ReadonlyMap<string, readonly string[]>,
		private readonly triggered: (id: string) => readonly string[],
	) {
		for (const node of doc.nodes) {
			if (!isStart(node)) continue;
			// 走到已经属于前一条链的节点就停：从那里往后的路和那条链一样。
			for (
				let id: string | undefined = node.id;
				id !== undefined && !this.#owner.has(id);
				id = this.#next(id)
			) {
				this.#owner.set(id, node.id);
			}
		}
	}

	#next(id: string): string | undefined {
		return (this.out.get(id) ?? [])[0];
	}

	/** 节点所在的第一条链；不在任何链上时为 undefined。 */
	chainOf(nodeId: string): Chain | undefined {
		const start = this.#owner.get(nodeId);
		if (start === undefined) return undefined;
		let chain = this.#chains.get(start);
		if (!chain) {
			const positions = new Map<string, number>();
			const order: string[] = [];
			for (let id: string | undefined = start; id !== undefined && !positions.has(id); ) {
				positions.set(id, order.length);
				order.push(id);
				id = this.#next(id);
			}
			chain = { order, positions };
			this.#chains.set(start, chain);
		}
		return chain;
	}

	/** 这条链上排在 `nodeId` 前面的异步任务节点，直接或间接触发了 `target` 吗？ */
	triggeredBefore(chain: Chain, nodeId: string, target: string): boolean {
		chain.reachedAt ??= this.#reachedAt(chain);
		const at = chain.reachedAt.get(target);
		return at !== undefined && at < (chain.positions.get(nodeId) as number);
	}

	/** 子流程 → 链上第几位的节点（直接或间接）第一次触发了它。 */
	#reachedAt(chain: Chain): Map<string, number> {
		const reached = new Map<string, number>();
		chain.order.forEach((id, position) => {
			const queue = [...this.triggered(id)];
			for (let head = 0; head < queue.length; head++) {
				const sub = queue[head] as string;
				if (reached.has(sub)) continue;
				reached.set(sub, position);
				for (const next of this.#triggersOf(sub)) queue.push(next);
			}
		});
		return reached;
	}

	#triggersOf(sub: string): string[] {
		let result = this.#triggers.get(sub);
		if (!result) {
			result = [];
			const seen = new Set<string>();
			for (
				let id: string | undefined = sub;
				id !== undefined && !seen.has(id);
				id = this.#next(id)
			) {
				seen.add(id);
				for (const next of this.triggered(id)) result.push(next);
			}
			this.#triggers.set(sub, result);
		}
		return result;
	}
}

/** 一条链：节点按链上顺序，和每个节点在链上的位置。 */
interface Chain {
	order: string[];
	positions: Map<string, number>;
	/** {@link ChainIndex.triggeredBefore} 第一次问的时候算出来。 */
	reachedAt?: Map<string, number>;
}

/**
 * 停止子流程节点可以停止的子流程（docs/SEMANTICS.md §4.1 第 1 条）：本链上排在它前面的异步任务节点直接触发的子流程，
 * 以及这些子流程直接或间接触发的子流程；按触发的先后（广度优先）返回子流程入口的节点 ID。
 * 画布的子流程选择器只列出这些候选，结构检查对其余目标给出警告。
 */
export function stopCandidates(doc: ChainShapeDocument, nodeId: string): string[] {
	return candidatesOf(doc, chainMembers(doc), nodeId);
}

/**
 * 一个子流程和它直接或间接触发的下级子流程（链上的异步任务节点沿调度连线进入的子流程），按广度优先返回子流程入口的
 * 节点 ID，它自己在最前。注释框的子流程成员连同它下级的子流程（docs/SEMANTICS.md §1.6）。不是子流程入口时为空。
 */
export function subflowTree(
	doc: ChainShapeDocument,
	entry: string,
	chains: ReadonlyMap<string, readonly string[]> = chainMembers(doc),
): string[] {
	const kindOf = new Map(doc.nodes.map((n) => [n.id, n.kind]));
	if (kindOf.get(entry) !== "subflow_entry") return [];
	const dispatched = new Map<string, string[]>();
	for (const e of doc.edges) {
		if (e.kind !== "dispatch" || kindOf.get(e.from) !== "async") continue;
		if (kindOf.get(e.to) !== "subflow_entry") continue;
		dispatched.set(e.from, [...(dispatched.get(e.from) ?? []), e.to]);
	}
	const tree = [entry];
	const seen = new Set(tree);
	for (let i = 0; i < tree.length; i++) {
		for (const id of chains.get(tree[i] as string) ?? []) {
			for (const sub of dispatched.get(id) ?? []) {
				if (seen.has(sub)) continue;
				seen.add(sub);
				tree.push(sub);
			}
		}
	}
	return tree;
}

/**
 * 每条链（主链和各个子流程）上的节点：起点节点 ID → 从起点沿链上的出线走到的节点 ID（按链上顺序，含起点）。
 * 画布按它画子流程区域，运行视图按它把节点对应到链实例。
 */
export function chainMembers(doc: ChainShapeDocument): Map<string, string[]> {
	const { out } = indexEdges(doc);
	const members = new Map<string, string[]>();
	for (const start of doc.nodes.filter(isStart)) {
		const ids: string[] = [];
		const seen = new Set<string>();
		for (let id: string | undefined = start.id; id !== undefined && !seen.has(id); ) {
			seen.add(id);
			ids.push(id);
			id = (out.chain.get(id) ?? [])[0];
		}
		members.set(start.id, ids);
	}
	return members;
}
