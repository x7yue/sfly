import { dispatchAgentOf, nodeNameWithId } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { agentsInProject } from "../agents/project-agents.js";
import type { Db, Tx } from "../db/database.js";
import { planRun, type RunPlan } from "../engine/chain.js";
import type { ProjectId } from "../projects/project-id.js";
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
	for (const agent of agents) {
		const worst = worstMoment(plan, defaultAgent, agent, plan.main.entry.id, new Set());
		if (worst.length > 0) demand.set(agent, worst);
	}
	return demand;
}

/** 链 `chainId` 和它触发的子流程，在 `agent` 上最坏的那一刻各有一个任务的链。`running` 是正在往下算的链（防止子流程触发自己）。 */
function worstMoment(
	plan: RunPlan,
	defaultAgent: string | undefined,
	agent: string,
	chainId: string,
	running: ReadonlySet<string>,
): string[] {
	const chain = chainId === plan.main.entry.id ? plan.main : plan.chains.get(chainId);
	if (!chain) return [];
	const inside = new Set([...running, chainId]);
	// 这条链触发了、还没停掉的子流程 → 它（连同它触发的）最坏的那一刻。
	const active = new Map<string, string[]>();
	let worst: string[] = [];
	for (const node of chain.nodes) {
		if (node.kind === "async") {
			const subflow = plan.dispatch.get(node.id);
			if (subflow !== undefined && !inside.has(subflow)) {
				active.set(subflow, worstMoment(plan, defaultAgent, agent, subflow, inside));
			}
		} else if (node.kind === "stop_subflow" && node.subflow !== undefined) {
			active.delete(node.subflow);
		}
		const here = new Set<string>();
		if (
			node.kind === "package" &&
			dispatchAgentOf({ default_agent: defaultAgent }, node) === agent
		) {
			here.add(chainId);
		}
		for (const chains of active.values()) for (const id of chains) here.add(id);
		if (here.size > worst.length) worst = [...here];
	}
	return worst;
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
		(await agentsInProject(db, project, [...demand.keys()])).map((a) => [a.name, a.info.slots]),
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
