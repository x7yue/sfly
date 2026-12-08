import { dispatchAgentOf, nodeNameWithId } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { agentSlots } from "../agents/project-agents.js";
import type { Db, Tx } from "../db/database.js";
import { type ChainPlan, planRun, type RunPlan } from "../engine/chain.js";
import type { ProjectId } from "../projects/project-id.js";
import { chainsOnDispatchCycle } from "./dispatch-cycles.js";
import type { PreflightProblem } from "./preflight.js";

/**
 * 一次运行在每台 Agent 上同时执行的任务数的上界（#475）：Agent 名 → 最坏的那一刻在这台 Agent 上各有一个任务的链（主链入口、
 * 子流程入口的节点 ID，按出现的先后）。上界就是链的个数：链是顺序执行的，一条链同一时刻最多一个任务；一次运行里每个子流程
 * 最多一个实例。没有派到某台 Agent 的任务时，这台 Agent 不在结果里。
 *
 * 沿每条链逐个节点走，记下这条链已经触发、还没被这条链上的停止子流程节点停掉的子流程（停止时连同它触发的一起停，docs/SEMANTICS.md §4.1）：
 * 每个位置的需要是「本节点是不是派到这台 Agent 的包节点」加上这些子流程各自最坏的那一刻，取最大的。同一个子流程在两处
 * 被算到时只算一次（每个子流程最多一个实例）；子流程触发自己（直接或间接）时不再往下算。
 *
 * 是上界：子流程可能自己先结束，所以只用来提醒，不用来拦。纯函数，只看执行计划。
 */
export function slotDemand(
	plan: RunPlan,
	defaultAgent: string | undefined,
	meter: SlotMeter = { visits: 0 },
): Map<string, readonly string[]> {
	const agents = new Set<string>();
	for (const chain of [plan.main, ...plan.chains.values()]) {
		for (const node of chain.nodes) {
			if (node.kind !== "package") continue;
			const agent = dispatchAgentOf({ default_agent: defaultAgent }, node);
			if (agent !== undefined) agents.add(agent);
		}
	}
	const demand = new Map<string, readonly string[]>();
	const cyclic = chainsOnDispatchCycle(plan);
	for (const agent of agents) {
		const worst = worstMoment(plan, defaultAgent, agent, cyclic, meter);
		// 太大算不完（访问次数到了上限）时这台 Agent 不给提醒：只是提醒，不影响触发。
		if (worst !== undefined && worst.length > 0) demand.set(agent, worst);
	}
	return demand;
}

/** 测试用：{@link slotDemand} 做了多少事。 */
export interface SlotMeter {
	/** 处理过的（链上的节点）个数，所有 Agent 加在一起。 */
	visits: number;
}

/** 一次最多处理多少个（链上的）节点；超过时剩下的 Agent 不给提醒。 */
export const SLOT_VISITS_MAX = 2_000_000;

/** 一条链在算的过程。 */
interface Pass {
	id: string;
	chain: ChainPlan;
	/** 下一个要看的节点。 */
	at: number;
	/** 这条链触发了、还没停掉的子流程 → 它（连同它触发的）最坏的那一刻。 */
	active: Map<string, string[]>;
	worst: string[];
	/** 正在算的子流程（算完填进 `active`）。 */
	waiting: string | undefined;
	/** 本次结果在记录里的键。 */
	key: string;
}

/**
 * 主链和它触发的子流程，在 `agent` 上最坏的那一刻各有一个任务的链；访问次数到上限时 undefined。
 *
 * 嵌套很深也能算；同样的情形不重复计算，结果不变。
 */
function worstMoment(
	plan: RunPlan,
	defaultAgent: string | undefined,
	agent: string,
	cyclic: ReadonlySet<string>,
	meter: SlotMeter,
): string[] | undefined {
	const done = new Map<string, string[]>();
	// 现在这条路上的链；`cyclicPath` 是其中在环上的。
	const path = new Set<string>();
	const cyclicPath: string[] = [];
	const stack: Pass[] = [];
	// 开始算一条链：算过的直接给结果；没有这条链是 []；否则开始算它，返回 undefined。
	const enter = (id: string): string[] | undefined => {
		const chain = id === plan.main.entry.id ? plan.main : plan.chains.get(id);
		if (!chain) return [];
		const key = `${id}\u0000${[...cyclicPath].sort().join("\u0001")}`;
		const known = done.get(key);
		if (known) return known;
		path.add(id);
		if (cyclic.has(id)) cyclicPath.push(id);
		stack.push({ id, chain, at: 0, active: new Map(), worst: [], waiting: undefined, key });
		return undefined;
	};
	// 看完一个节点：停止子流程节点停掉它们，再看这一刻的需要。
	const finish = (top: Pass, node: ChainPlan["nodes"][number]): boolean => {
		if (++meter.visits > SLOT_VISITS_MAX) return false;
		top.at++;
		if (node.kind === "stop_subflow" && node.subflow !== undefined) top.active.delete(node.subflow);
		const here = new Set<string>();
		if (
			node.kind === "package" &&
			dispatchAgentOf({ default_agent: defaultAgent }, node) === agent
		) {
			here.add(top.id);
		}
		for (const chains of top.active.values()) for (const id of chains) here.add(id);
		if (here.size > top.worst.length) top.worst = [...here];
		return true;
	};
	const first = enter(plan.main.entry.id);
	if (first !== undefined) return first;
	for (let top = stack[stack.length - 1]; top; top = stack[stack.length - 1]) {
		const node = top.chain.nodes[top.at];
		if (node === undefined) {
			// 这条链算完了：记下来，交给触发它的链。
			stack.pop();
			path.delete(top.id);
			if (cyclic.has(top.id)) cyclicPath.pop();
			done.set(top.key, top.worst);
			const parent = stack[stack.length - 1];
			if (!parent) return top.worst;
			const waiting = parent.waiting;
			parent.waiting = undefined;
			if (waiting !== undefined) parent.active.set(waiting, top.worst);
			if (!finish(parent, parent.chain.nodes[parent.at] as ChainPlan["nodes"][number]))
				return undefined;
			continue;
		}
		if (node.kind === "async") {
			const subflow = plan.dispatch.get(node.id);
			if (subflow !== undefined && !path.has(subflow)) {
				const done = enter(subflow);
				if (done === undefined) {
					top.waiting = subflow;
					continue;
				}
				top.active.set(subflow, done);
			}
		}
		if (!finish(top, node)) return undefined;
	}
	return undefined;
}

/**
 * 预检的警告（#475，docs/SEMANTICS.md §6）：场景在某台 Agent 上同时要执行的任务数的上界（{@link slotDemand}）比这台 Agent
 * 最近一次上报的槽位数多时给一条。不阻断触发（上界可能达不到）；Agent 不在线时按它最后一次上报的槽位数判断；没有注册过的
 * Agent 不报这一条（它有别的阻断）。同一台 Agent 上别的运行不算进来。执行计划不成立时（结构问题已经阻断触发）不检查。
 */
export async function slotShortWarnings(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
): Promise<PreflightProblem[]> {
	const plan = planRun(doc);
	if ("errors" in plan) return [];
	const demand = slotDemand(plan, doc.default_agent);
	if (demand.size === 0) return [];
	const registered = new Map(
		(await agentSlots(db, project, [...demand.keys()])).map((a) => [a.name, a.slots ?? undefined]),
	);
	const warnings: PreflightProblem[] = [];
	for (const [agent, chains] of demand) {
		const slots = registered.get(agent);
		if (slots === undefined || chains.length <= slots) continue;
		warnings.push({
			code: "agent_slots_short",
			message: `场景同时最多会在 Agent ${agent} 上执行 ${chains.length} 个任务（${chainList(plan, chains)}各一个），它只有 ${slots} 个槽位：多出来的任务会排队，排队超时（默认 10 分钟）还没派发就会失败。在那台机器的 agent.env 里把 SFLY_SLOTS 设成至少 ${chains.length} 并重启 Agent，或者把一部分节点派到别的 Agent`,
		});
	}
	return warnings;
}

/** 「主链和子流程 A（a）、B（b）」：主链在前，子流程按出现的先后。 */
function chainList(plan: RunPlan, chains: readonly string[]): string {
	const subflows = chains
		.filter((id) => id !== plan.main.entry.id)
		.map((id) => {
			const entry = plan.chains.get(id)?.entry;
			return entry ? nodeNameWithId(entry) : id;
		});
	const named = subflows.length === 0 ? "" : `子流程 ${subflows.join("、")}`;
	if (!chains.includes(plan.main.entry.id)) return named;
	return subflows.length === 0 ? "主链" : `主链和${named}`;
}
