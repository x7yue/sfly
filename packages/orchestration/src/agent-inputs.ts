import type { NodeTypeMetadata, StoredOrchestrationDocument } from "@sfly/schema";
import { dispatchAgentOf } from "./dev-node-types.js";
import { isInputOfType } from "./input-types.js";
import {
	described,
	type MessagePart,
	messageText,
	named,
	nodeNameParts,
	say,
} from "./message-parts.js";
import { nodeNameWithId } from "./node-display.js";
import { nodeTypeOf, type PackageCatalog, referencesIn } from "./references.js";

/**
 * 「Agent」类型的输入（ADR 0019）：节点开发者用 `sfly.AgentName` 标注的参数，表示节点会访问这台 Agent。
 * 值是 Agent 名称字符串，可以是常量，也可以引用入口参数。`sfly build` 在输入 schema 里标记它：
 * `{"type": "string", "x-sfly-type": "agent"}`，可选参数（`AgentName | None`）是 anyOf 里的一项。
 *
 * - 静态检查（保存时警告，触发时阻断）：常量必须是已注册的 Agent（{@link agentInputWarnings}）；
 * - 引用入口参数的，触发时按实际值检查；派发时按解析后的值检查，并把这些 Agent 的地址随任务下发（控制面）。
 */

type Io = NodeTypeMetadata["inputs"];
type JsonSchema = Record<string, unknown>;

/** 输入 schema 里标记「Agent」类型的值（`x-sfly-type`，与 sdk/python/src/sfly/cli/scan.py 一致）。 */
export const AGENT_INPUT_TYPE = "agent";

/** 这个输入是不是「Agent」类型（`AgentName`，或 `AgentName | None`）。 */
export const isAgentInput = (schema: JsonSchema): boolean =>
	isInputOfType(schema, AGENT_INPUT_TYPE);

/**
 * 一个节点类型最多声明几个「Agent」类型的输入，也是一个任务引用 Agent 数的上限。超过的节点包不能发布，
 * 已经发布的超过它的包版本：保存场景时警告、触发时阻断、派发时任务以 config_error 失败。
 * `sfly build` 里有同值的常量（sdk/python/src/sfly/cli/scan.py），改它要一起改。
 */
export const MAX_AGENT_INPUTS = 64;

/** 「Agent」类型的输入超过 {@link MAX_AGENT_INPUTS} 时的说明（发布、构建、保存、预检和派发共用）；没有超过时为 undefined。`count` 是数到的个数（数到上限加一就停，不是声明的真实个数）。 */
export function agentInputLimitProblem(nodeLabel: string, count: number): string | undefined {
	return count > MAX_AGENT_INPUTS ? messageText(agentInputLimitParts([nodeLabel])) : undefined;
}

/** {@link agentInputLimitProblem} 的说明各段（`node` 是节点名字的各段）。 */
export const agentInputLimitParts = (node: readonly MessagePart[]): MessagePart[] =>
	say`节点 ${node} 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`;

/**
 * 节点类型声明的「Agent」类型输入个数；数到 `limit + 1` 就返回（返回值大于 `limit` 即超限），不建数组。
 * 工作量和扫过的声明数成正比，不随后面没扫的声明增长。
 */
export function countAgentInputs(io: Io, limit: number): number {
	let known = agentCounts.get(io);
	if (!known) {
		known = new Map();
		agentCounts.set(io, known);
	}
	let count = known.get(limit);
	if (count === undefined) {
		count = scanAgentInputs(io, limit);
		known.set(limit, count);
	}
	return count;
}

/** 数过的结果，按节点类型的输入声明缓存。 */
const agentCounts = new WeakMap<Io, Map<number, number>>();

function scanAgentInputs(io: Io, limit: number): number {
	const properties = io.properties;
	let count = 0;
	for (const name in properties) {
		if (!Object.hasOwn(properties, name)) continue;
		const schema = properties[name];
		if (schema !== undefined && isAgentInput(schema) && ++count > limit) return count;
	}
	return count;
}

/**
 * 已解析的输入里，「Agent」类型的输入的非空字符串值个数（去重前）；数到 `limit + 1` 就返回，不建数组。
 * 遍历的是节点上写的输入，按名字查声明，工作量和声明的输入个数无关。
 */
export function countReferencedAgents(
	io: Io,
	inputs: Record<string, unknown>,
	limit: number,
): number {
	const properties = io.properties;
	let count = 0;
	for (const name in inputs) {
		if (!Object.hasOwn(inputs, name)) continue;
		const value = inputs[name];
		if (typeof value !== "string" || value === "") continue;
		if (!Object.hasOwn(properties, name)) continue;
		const schema = properties[name];
		if (schema !== undefined && isAgentInput(schema) && ++count > limit) return count;
	}
	return count;
}

/**
 * 按声明顺序挑出至多 `MAX_AGENT_INPUTS + 1` 个「Agent」类型的输入名（`inputs` 给了就只要值是非空字符串的），
 * 再按 `io.order`（函数参数顺序）排：order 里没有的排在后面，保持声明的先后。
 * 给了 `inputs` 时只看节点上写的输入，按名字查声明的位置。
 */
function boundedAgentInputNames(io: Io, inputs?: Record<string, unknown>): string[] {
	const declared = agentDeclarations(io);
	let picked: string[];
	if (inputs === undefined) {
		picked = [...declared.names];
	} else {
		const position = agentPositions(io, declared);
		const found: string[] = [];
		for (const name in inputs) {
			if (!Object.hasOwn(inputs, name)) continue;
			const value = inputs[name];
			if (typeof value === "string" && value !== "" && position.has(name)) found.push(name);
		}
		found.sort((a, b) => (position.get(a) as number) - (position.get(b) as number));
		picked = found.length > MAX_AGENT_INPUTS + 1 ? found.slice(0, MAX_AGENT_INPUTS + 1) : found;
	}
	const order = io.order;
	if (picked.length < 2 || order === undefined || order.length === 0) return picked;
	const rank = orderRanks(io, order);
	return picked
		.map((name, i) => ({ name, key: rank.get(name) ?? order.length + i }))
		.sort((a, b) => a.key - b.key)
		.map((entry) => entry.name);
}

/** `io.order` 里每个名字排第几。 */
const orderRank = new WeakMap<Io, ReadonlyMap<string, number>>();

function orderRanks(io: Io, order: readonly string[]): ReadonlyMap<string, number> {
	let ranks = orderRank.get(io);
	if (!ranks) {
		const made = new Map<string, number>();
		for (let i = 0; i < order.length; i++) made.set(order[i] as string, i);
		ranks = made;
		orderRank.set(io, ranks);
	}
	return ranks;
}

/** 按声明顺序挑出至多 `MAX_AGENT_INPUTS + 1` 个「Agent」类型的输入名。 */
function scanAgentNames(io: Io): string[] {
	const properties = io.properties;
	const picked: string[] = [];
	for (const name in properties) {
		if (!Object.hasOwn(properties, name)) continue;
		const schema = properties[name];
		if (schema === undefined || !isAgentInput(schema)) continue;
		picked.push(name);
		if (picked.length > MAX_AGENT_INPUTS) break;
	}
	return picked;
}

/** 声明里「Agent」类型的输入名（声明的先后，至多 `MAX_AGENT_INPUTS + 1` 个）；`complete`：声明里的这类输入没有被截掉。 */
const agentDeclared = new WeakMap<Io, { names: readonly string[]; complete: boolean }>();

function agentDeclarations(io: Io): { names: readonly string[]; complete: boolean } {
	let known = agentDeclared.get(io);
	if (!known) {
		const names = scanAgentNames(io);
		known = { names, complete: names.length <= MAX_AGENT_INPUTS };
		agentDeclared.set(io, known);
	}
	return known;
}

/** 「Agent」类型的输入名在声明里排第几（全部，不截断）。 */
const agentPosition = new WeakMap<Io, ReadonlyMap<string, number>>();

function agentPositions(
	io: Io,
	declared: { names: readonly string[]; complete: boolean },
): ReadonlyMap<string, number> {
	let position = agentPosition.get(io);
	if (!position) {
		const made = new Map<string, number>();
		if (declared.complete) {
			for (let i = 0; i < declared.names.length; i++) made.set(declared.names[i] as string, i);
		} else {
			const properties = io.properties;
			for (const name in properties) {
				if (!Object.hasOwn(properties, name)) continue;
				const schema = properties[name];
				if (schema !== undefined && isAgentInput(schema)) made.set(name, made.size);
			}
		}
		position = made;
		agentPosition.set(io, position);
	}
	return position;
}

/** 节点类型里「Agent」类型的输入名（按参数顺序）；至多 {@link MAX_AGENT_INPUTS} + 1 个，多出的一个只是让调用方看到超了。 */
export const agentInputs = (io: Io): string[] => boundedAgentInputNames(io);

/**
 * 已解析的输入里，「Agent」类型的输入引用的 Agent：每个值不为空的字符串一项（null、其他类型留给类型检查）。
 * 至多 {@link MAX_AGENT_INPUTS} + 1 项。
 */
export function referencedAgents(
	io: Io,
	inputs: Record<string, unknown>,
): { input: string; agent: string }[] {
	return boundedAgentInputNames(io, inputs).map((input) => ({
		input,
		agent: inputs[input] as string,
	}));
}

export type AgentInputWarning =
	| {
			code: "agent_input_not_registered";
			message: string;
			node_id: string;
			input: string;
	  }
	| {
			code: "agent_inputs_too_many";
			message: string;
			node_id: string;
	  };

/**
 * 「Agent」类型的输入选的 Agent 没有注册过时的说明（静态检查、触发和派发时共用）。
 * `node` 是节点的名字：节点 ID，静态检查写成「显示名称（节点 ID）」（{@link nodeNameWithId}）。
 */
export function agentNotRegistered(node: string, input: string, agent: string): string {
	return messageText(agentNotRegisteredParts([node], input, agent));
}

/** {@link agentNotRegistered} 的各段（`node` 是节点名字的各段）。 */
export const agentNotRegisteredParts = (
	node: readonly MessagePart[],
	input: string,
	agent: string,
): MessagePart[] =>
	say`节点 ${node} 的输入 ${named("input.name", input)} 选择的 Agent ${named("agent.name", agent)} 还没有注册过`;

/**
 * 节点派发到的 Agent 没有注册过时的说明（预检和派发时共用）：`node` 是节点的写法「显示名称（节点 ID）」
 * （{@link nodeNameWithId}）。别的项目里注册的 Agent 在这个项目里和没有注册过一样，说明相同。
 */
export function nodeAgentNotRegistered(node: string, agent: string): string {
	return messageText(nodeAgentNotRegisteredParts([node], agent));
}

/** {@link nodeAgentNotRegistered} 的各段。 */
export const nodeAgentNotRegisteredParts = (
	node: readonly MessagePart[],
	agent: string,
): MessagePart[] => say`节点 ${node} 派发到的 Agent ${named("agent.name", agent)} 还没有注册过`;

/**
 * 「Agent」类型的输入的静态检查：常量必须是已注册的 Agent（`agents`，不要求在线）。
 * 含引用的值在触发、派发时才知道；节点类型未知时跳过（包版本检查会指出）。
 */
export function agentInputWarnings(
	doc: StoredOrchestrationDocument,
	catalog: PackageCatalog,
	agents: ReadonlySet<string>,
): AgentInputWarning[] {
	const warnings: AgentInputWarning[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const type = nodeTypeOf(doc, node, catalog);
		if (!type) continue;
		if (countAgentInputs(type.inputs, MAX_AGENT_INPUTS) > MAX_AGENT_INPUTS) {
			warnings.push(
				described(
					{ code: "agent_inputs_too_many" as const, node_id: node.id },
					agentInputLimitParts(nodeNameParts(node)),
				),
			);
			continue;
		}
		for (const { input, agent } of referencedAgents(type.inputs, node.inputs)) {
			if (referencesIn(agent).length > 0 || agents.has(agent)) continue;
			warnings.push(
				described(
					{
						code: "agent_input_not_registered",

						node_id: node.id,
						input,
					},
					agentNotRegisteredParts(nodeNameParts(node), input, agent),
				),
			);
		}
	}
	return warnings;
}

export interface NodeAgentWarning {
	code: "agent_not_registered";
	message: string;
	node_id: string;
}

/**
 * 包节点派发到的 Agent（{@link dispatchAgentOf}：节点另选的，否则默认 Agent）的静态检查：必须是这个项目里注册过的 Agent
 * （`agents`，不要求在线；别的项目里的和没有注册过一样，#500）。保存时是警告，触发前的预检里阻断，说明和预检相同。
 */
export function nodeAgentWarnings(
	doc: StoredOrchestrationDocument,
	agents: ReadonlySet<string>,
): NodeAgentWarning[] {
	const warnings: NodeAgentWarning[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const agent = dispatchAgentOf(doc, node);
		if (agent === undefined || agents.has(agent)) continue;
		warnings.push(
			described(
				{
					code: "agent_not_registered",

					node_id: node.id,
				},
				nodeAgentNotRegisteredParts(nodeNameParts(node), agent),
			),
		);
	}
	return warnings;
}
