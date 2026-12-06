import {
	agentInputs,
	countAgentInputs,
	MAX_AGENT_INPUTS,
	nodeNameWithId,
	type ResolveBudget,
	referencedAgents,
	referencesIn,
} from "@sfly/orchestration";
import type { PackageMetadata, StoredOrchestrationDocument } from "@sfly/schema";
import { agentFor, type RunPlan } from "../engine/chain.js";
import { agentAllowed } from "../sessions/session-grants.js";
import { knownParams, resolved, secretTexts } from "./known-params.js";

/**
 * 会话触发的运行只能用会话勾选了的 Agent（#495，设计评论第 4 节）：触发时查场景用到的 Agent，有不在勾选里的就 403
 * `agent_not_granted`。用到的 Agent 有三种来源：
 * - 包节点派发到的 Agent（节点自己的 `agent`，没有就用场景的默认 Agent）；
 * - 「Agent」类型的输入里写死的名字（ADR 0019）；
 * - 「Agent」类型的输入引用入口参数（子流程里是异步任务节点传入的参数）时，按触发时的实际值。
 *
 * 前两种只看场景，先于预检判断（{@link staticAgentUses}）；第三种要等参数的值定下来（{@link paramAgentUses}）。
 * 引用了前面节点的输出的值触发时不知道，派发时按运行上的勾选快照查（`assign-content.ts`），派发目标也在派发前再查一次
 * （`engine.ts` 的 `#advance`）。三处用同一个判断 {@link agentAllowed}。
 */
export const AGENT_NOT_GRANTED = "agent_not_granted";

/** 场景里用到一台 Agent 的一处：`shown` 是说明里的写法（取自 secret 参数的值打码），`use` 说明是哪里用到的。 */
export interface AgentUse {
	agent: string;
	shown: string;
	use: string;
}

type NodeTypes = ReadonlyMap<string, Pick<PackageMetadata, "nodes">>;

/** 只看场景就知道的：包节点派发到的 Agent，和「Agent」类型的输入里写死的名字（节点类型不知道的跳过，预检会指出）。 */
export function staticAgentUses(doc: StoredOrchestrationDocument, types: NodeTypes): AgentUse[] {
	const uses: AgentUse[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const name = nodeNameWithId(node);
		const target = agentFor(doc, node);
		if (target)
			uses.push({ agent: target, shown: target, use: `节点 ${name} 派发到 Agent ${target}` });
		const type = types.get(node.package)?.nodes.find((n) => n.name === node.node);
		if (!type || countAgentInputs(type.inputs, MAX_AGENT_INPUTS) > MAX_AGENT_INPUTS) continue;
		for (const { input, agent } of referencedAgents(type.inputs, node.inputs)) {
			if (referencesIn(agent).length > 0) continue;
			uses.push({ agent, shown: agent, use: `节点 ${name} 的输入 ${input} 选择了 Agent ${agent}` });
		}
	}
	return uses;
}

/**
 * 「Agent」类型的输入引用入口参数的，按触发时就知道的值（主链和子流程，`knownParams`）：值取自 secret 参数时说明里打码，
 * 和触发时其它检查的说明一样不回显 secret 的值。
 */
export function paramAgentUses(
	plan: RunPlan,
	params: Record<string, unknown>,
	types: NodeTypes,
	budget: ResolveBudget,
): AgentUse[] {
	const chains = knownParams(plan, params, budget);
	const secrets = secretTexts(chains);
	const uses: AgentUse[] = [];
	for (const { chain, params: known, source } of chains) {
		for (const node of chain.nodes) {
			if (node.kind !== "package") continue;
			const type = types.get(node.package)?.nodes.find((n) => n.name === node.node);
			if (!type || countAgentInputs(type.inputs, MAX_AGENT_INPUTS) > MAX_AGENT_INPUTS) continue;
			for (const input of agentInputs(type.inputs)) {
				const value = node.inputs[input];
				if (typeof value !== "string" || referencesIn(value).length === 0) continue;
				const actual = resolved(value, known, budget);
				if (actual === undefined) continue;
				for (const { agent } of referencedAgents(type.inputs, { [input]: actual })) {
					const shown = secrets.mask(agent);
					uses.push({
						agent,
						shown,
						use: `节点 ${nodeNameWithId(node)} 的输入 ${input} 选择了 Agent ${shown}（${source}）`,
					});
				}
			}
		}
	}
	return uses;
}

/** 用到了不在勾选里的 Agent 时拒绝的说明和 `details.agents`（按名字排、不重复）；都在勾选里（或不限制）时为 undefined。 */
export function notGranted(
	uses: readonly AgentUse[],
	granted: readonly string[] | null,
): { message: string; agents: string[]; approvable?: string[] } | undefined {
	const missing = uses.filter((u) => !agentAllowed(granted, u.agent));
	if (missing.length === 0) return undefined;
	const lines = [...new Set(missing.map((u) => u.use))];
	// 可以批准（#496）的前提：没勾选的 Agent 的名字都不是取自 secret 参数的值（那样名字本身就是 secret，不能明文存进待批准的操作、
	// 写进运行的勾选快照）。是的话照旧 403，写成边界。
	const fromSecret = missing.some((u) => u.shown !== u.agent);
	return {
		message:
			`这次运行是会话触发的，用到了不在会话勾选里的 Agent：${lines.join("；")}。` +
			"请会话的发起人在会话页勾选它们（会话令牌只能用勾选了的 Agent）",
		agents: [...new Set(missing.map((u) => u.shown))].sort(),
		...(fromSecret ? {} : { approvable: [...new Set(missing.map((u) => u.agent))].sort() }),
	};
}
