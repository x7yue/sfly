import { dispatchAgentOf } from "@sfly/orchestration";
import {
	isRemovedNodeKind,
	lockedVersion,
	type OrchestrationNode,
	type StoredNode,
	type StoredOrchestrationDocument,
} from "@sfly/schema";

export type PackageNode = Extract<OrchestrationNode, { kind: "package" }>;
type EntryNode = Extract<OrchestrationNode, { kind: "entry" }>;
type SubflowEntryNode = Extract<OrchestrationNode, { kind: "subflow_entry" }>;
export type AsyncTaskNode = Extract<OrchestrationNode, { kind: "async" }>;
export type StopSubflowNode = Extract<OrchestrationNode, { kind: "stop_subflow" }>;

/**
 * 执行用的链：从起点（入口节点或子流程入口节点）开始按顺序排列的节点。
 * 触发前的计划（`planRun` 不给 `allowRemoved`）里没有已移除种类的节点；引擎推进升级前就在运行的运行时带着它们
 * （ADR 0028），走到时按配置错误失败。
 */
export interface ChainPlan {
	entry: EntryNode | SubflowEntryNode;
	nodes: StoredNode[];
}

/** 整个编排的执行计划：主链和每个子流程（按起点节点 ID）。 */
export interface RunPlan {
	main: ChainPlan;
	chains: ReadonlyMap<string, ChainPlan>;
	/** 异步任务节点 ID → 它的调度连线连到的子流程入口节点 ID。 */
	dispatch: ReadonlyMap<string, string>;
}

const firstPositions = new WeakMap<ChainPlan, ReadonlyMap<string, number>>();

/**
 * 链计划上，下标 `index` 之前有没有这个 ID 的节点（`nodes.slice(0, index)` 里有没有它）：每个 ID 第一次出现的位置按计划记下，
 * 判断是「第一次出现的位置 < index」。
 */
export function earlierThan(plan: ChainPlan, index: number): (nodeId: string) => boolean {
	let first = firstPositions.get(plan);
	if (!first) {
		const built = new Map<string, number>();
		plan.nodes.forEach((node, i) => {
			if (!built.has(node.id)) built.set(node.id, i);
		});
		first = built;
		firstPositions.set(plan, first);
	}
	const positions = first;
	return (nodeId) => (positions.get(nodeId) ?? Number.POSITIVE_INFINITY) < index;
}

const stopTargetsOf = new WeakMap<RunPlan, ReadonlySet<string>>();

/**
 * 计划里被停止子流程节点指向的子流程（入口节点 ID）。等待中的停止子流程节点任务的 `inputs.subflow` 就是它的节点指向的子流程，
 * 所以计划里没有节点指向某个子流程时，库里不会有等它的等待任务。按计划记下（计划按版本缓存）。
 */
export function stopTargets(plan: RunPlan): ReadonlySet<string> {
	const known = stopTargetsOf.get(plan);
	if (known) return known;
	const targets = new Set<string>();
	for (const chain of [plan.main, ...plan.chains.values()]) {
		for (const node of chain.nodes) {
			if (node.kind === "stop_subflow" && node.subflow !== undefined) targets.add(node.subflow);
		}
	}
	stopTargetsOf.set(plan, targets);
	return targets;
}

/** 引擎支持执行的节点种类；已移除的种类（ADR 0028）不在里面。 */
const SUPPORTED_KINDS = new Set<StoredNode["kind"]>([
	"entry",
	"subflow_entry",
	"async",
	"package",
	"stop_subflow",
]);

/**
 * 排出主链和全部子流程，并做触发前必须满足的检查（单入单出、无环、节点种类受支持、
 * 包节点有 Agent 和锁定版本、异步任务节点连到一个子流程入口节点、停止子流程节点选择了一个子流程入口节点）。
 * 返回错误列表或执行计划。
 *
 * 链上有已移除种类的节点（ADR 0028）时报错，触发、预检都这样；`allowRemoved` 只给引擎推进已经在运行的运行用：
 * 升级前开始、还没跑完的运行，场景版本里留着已移除的节点，引擎走到它时按配置错误失败，
 * 而不是让整个运行（和同一个 Agent 上排队的别的任务）卡在一份算不出的计划上。
 */
export function planRun(
	document: StoredOrchestrationDocument,
	options: { allowRemoved?: boolean } = {},
): RunPlan | { errors: string[] } {
	const entries = document.nodes.filter((n): n is EntryNode => n.kind === "entry");
	if (entries.length !== 1) {
		return { errors: [`orchestration must have exactly one entry node, found ${entries.length}`] };
	}
	const errors: string[] = [];
	const chains = new Map<string, ChainPlan>();
	const starts = document.nodes.filter(
		(n): n is EntryNode | SubflowEntryNode => n.kind === "entry" || n.kind === "subflow_entry",
	);
	// 连线按两端整理好，所有起点共用。
	const index = indexChains(document);
	for (const start of starts) {
		const plan = planChain(document, start, options.allowRemoved ?? false, index);
		if ("errors" in plan) errors.push(...plan.errors);
		else chains.set(start.id, plan);
	}
	const dispatch = new Map<string, string>();
	for (const edge of document.edges) {
		if (edge.kind !== "dispatch") continue;
		if (dispatch.has(edge.from)) errors.push(`node ${edge.from} has more than one dispatch edge`);
		dispatch.set(edge.from, edge.to);
	}
	// 按 ID 找节点：重复的 ID 取第一个（和逐个 `find` 一样）。
	const firstById = new Map<string, StoredNode>();
	for (const node of document.nodes) if (!firstById.has(node.id)) firstById.set(node.id, node);
	for (const node of document.nodes) {
		if (node.kind !== "async") continue;
		const target = dispatch.get(node.id);
		if (!target || firstById.get(target)?.kind !== "subflow_entry") {
			errors.push(`node ${node.id}: async task node must dispatch to a subflow entry node`);
		}
	}
	for (const node of document.nodes) {
		if (node.kind !== "stop_subflow") continue;
		if (
			(node.subflow === undefined ? undefined : firstById.get(node.subflow))?.kind !==
			"subflow_entry"
		) {
			errors.push(`node ${node.id}: stop subflow node must select a subflow entry node`);
		}
	}
	if (errors.length > 0) return { errors };
	return { main: chains.get((entries[0] as EntryNode).id) as ChainPlan, chains, dispatch };
}

/**
 * 从起点沿 chain 连线排出一条链。链上有已移除种类的节点（ADR 0028）时报错，`allowRemoved` 时排进链里。
 */
function planChain(
	document: StoredOrchestrationDocument,
	entry: EntryNode | SubflowEntryNode,
	allowRemoved = false,
	index: ChainIndex = indexChains(document),
): ChainPlan | { errors: string[] } {
	const walked = walkChain(document, entry, allowRemoved, index);
	return "errors" in walked ? walked : { entry, nodes: walked.nodes };
}

/**
 * 历史运行读节点用的链：和 {@link planRun} 排出同样的链，只是不拒绝已移除种类的节点——运行绑定的版本里留着它们，
 * 历史运行照常能看（ADR 0028）。链上有结构问题时（运行读取不需要报错的原因）整份文档没有链。
 */
export function chainsForReading(
	document: StoredOrchestrationDocument,
): ReadonlyMap<string, readonly StoredNode[]> | undefined {
	const chains = new Map<string, readonly StoredNode[]>();
	const index = indexChains(document);
	for (const start of document.nodes) {
		if (start.kind !== "entry" && start.kind !== "subflow_entry") continue;
		const walked = walkChain(document, start, true, index);
		if ("errors" in walked) return undefined;
		chains.set(start.id, walked.nodes);
	}
	return chains;
}

/**
 * 排链用的索引：按 ID 找节点（重复的 ID 取最后一个）、每个节点的链上出线和入线个数，
 * 以及已经排进某条链的节点（节点 ID → 那条链的起点）。
 */
interface ChainIndex {
	byId: ReadonlyMap<string, StoredNode>;
	outgoing: ReadonlyMap<string, readonly string[]>;
	incoming: ReadonlyMap<string, number>;
	walked: Map<string, string>;
	/** 每个起点 ID 排出的结果：ID 相同的起点排出的链一样（连线按 ID 找），只有起点自己不同。 */
	starts: Map<string, { nodes: StoredNode[]; failed: boolean }>;
}

function indexChains(document: StoredOrchestrationDocument): ChainIndex {
	const byId = new Map(document.nodes.map((n) => [n.id, n]));
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, number>();
	for (const edge of document.edges) {
		if (edge.kind !== "chain") continue;
		const list = outgoing.get(edge.from);
		if (list) list.push(edge.to);
		else outgoing.set(edge.from, [edge.to]);
		incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
	}
	return { byId, outgoing, incoming, walked: new Map(), starts: new Map() };
}

function walkChain(
	document: StoredOrchestrationDocument,
	entry: EntryNode | SubflowEntryNode,
	allowRemoved: boolean,
	index: ChainIndex,
): { nodes: StoredNode[] } | { errors: string[] } {
	// 起点的 ID 相同的，链和第一个一样，只有起点自己不同；问题已经由第一个报告。
	const first = index.starts.get(entry.id);
	if (first) return first.failed ? { errors: [] } : { nodes: [entry, ...first.nodes.slice(1)] };
	const walked = walkFresh(document, entry, allowRemoved, index);
	index.starts.set(entry.id, {
		nodes: "nodes" in walked ? walked.nodes : [],
		failed: "errors" in walked,
	});
	return walked;
}

function walkFresh(
	document: StoredOrchestrationDocument,
	entry: EntryNode | SubflowEntryNode,
	allowRemoved: boolean,
	{ byId, outgoing, incoming, walked }: ChainIndex,
): { nodes: StoredNode[] } | { errors: string[] } {
	const errors: string[] = [];

	const nodes: StoredNode[] = [];
	let current: StoredNode | undefined = entry;
	while (current) {
		const earlier = walked.get(current.id);
		if (earlier === entry.id) {
			errors.push(`chain contains a cycle at node ${current.id}`);
			break;
		}
		// 别的起点已经走过这个节点：从这里往后的节点和问题已经由那条链报告过，不再重复走。
		// 多条链走到同一个节点时，那个节点有不止一条入线，已经在第一次走到时报告。
		// 这个起点自己有入线时（它在别的链上）在下面单独报告。
		if (earlier !== undefined) {
			if (current === entry && (incoming.get(current.id) ?? 0) > 0) {
				errors.push(`node ${current.id} has more than one incoming chain edge`);
			}
			break;
		}
		walked.set(current.id, entry.id);
		nodes.push(current);
		if ((incoming.get(current.id) ?? 0) > (current === entry ? 0 : 1)) {
			errors.push(`node ${current.id} has more than one incoming chain edge`);
		}
		const next: readonly string[] = outgoing.get(current.id) ?? [];
		if (next.length > 1) {
			errors.push(`node ${current.id} has more than one outgoing chain edge`);
			break;
		}
		const nextId: string | undefined = next[0];
		current = nextId === undefined ? undefined : byId.get(nextId);
		if (nextId !== undefined && !current)
			errors.push(`chain edge points to unknown node ${nextId}`);
	}

	for (const node of nodes) {
		if (isRemovedNodeKind(node.kind)) {
			if (!allowRemoved) {
				errors.push(`node ${node.id}: kind '${node.kind}' has been removed and cannot run`);
			}
			continue;
		}
		if (!SUPPORTED_KINDS.has(node.kind)) {
			errors.push(`node ${node.id}: kind '${node.kind}' is not supported yet`);
		}
		if (node.kind === "package") {
			if (!dispatchAgentOf(document, node)) {
				errors.push(
					`node ${node.id}: no agent selected and the orchestration has no default agent`,
				);
			}
			if (lockedVersion(document.packages, node.package) === undefined) {
				errors.push(`node ${node.id}: package ${node.package} has no locked version`);
			}
		}
	}
	return errors.length > 0 ? { errors } : { nodes };
}

/** 包节点派发到的 Agent：节点另选的 Agent 优先，否则用编排的默认 Agent。 */
export function agentFor(document: StoredOrchestrationDocument, node: PackageNode): string {
	// 定义在 @sfly/orchestration（画布和控制面取开发版本的节点类型也按它），这里只是引擎用的形状。
	return dispatchAgentOf(document, node) as string;
}
