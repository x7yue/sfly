import { nameBeforeId, shortId, subflowName } from "@sfly/orchestration";
import { type MemberField, member } from "#/lib/member-fields";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";

// 运行里常拼进一句话的名字（#714）：节点、链。每个成员写的值是自己的一段（`member`），在自己的边界上处理；
// 拼起来（`partsText`）和原来的字符串写法（`nameWithId`、`chainLabel`、`namedChainLabel`）一字不差，单测核对。

/**
 * 「名称（ID）」，没有名称、名称只有空白或就是 ID 时只写 ID（`nameWithId` 的分段写法）：名称和 ID 各自是一段，
 * 按字段表各自的字段处理。
 */
export function nameWithIdParts(
	id: { field: MemberField; text: string },
	name: { field: MemberField; text: string | undefined },
): TextPart[] {
	const shown = nameBeforeId(id.text, name.text);
	return shown === undefined
		? [member(id.field, id.text)]
		: [member(name.field, shown), fixed`（`, member(id.field, id.text), fixed`）`];
}

/** 节点：「显示名称（节点 ID）」，没有显示名称时只写节点 ID。 */
export const nodeNameParts = (node: {
	node_id: string;
	display_name?: string | undefined;
}): TextPart[] =>
	nameWithIdParts(
		{ field: "node.id", text: node.node_id },
		{ field: "node.display_name", text: node.display_name },
	);

/**
 * 包节点的类型：「包名/节点类型」，给出版本时接「@版本」。包名、节点类型、版本各自是一段：拼成一个串再处理的话，
 * 节点类型、版本开头的零宽连接符这类跟在 `/`、`@` 后面，位置规则就判断不到了。
 */
export const packageNodeParts = (pkg: string, node: string, version?: string): TextPart[] => [
	member("package.name", pkg),
	fixed`/`,
	member("package.node_type", node),
	...(version === undefined ? [] : [fixed`@`, untrusted(version)]),
];

/** 节点包和版本：「包名@版本」，包名、版本各自是一段（版本是 Agent 报的或成员锁定的，跟在 `@` 后面也在自己的边界上处理）。 */
export const packageVersionParts = (pkg: string, version: string): TextPart[] => [
	member("package.name", pkg),
	fixed`@`,
	untrusted(version),
];

/** 子流程的名称（`subflowLabel` 的分段写法）：填了空名称时是「未命名子流程」。 */
export const subflowNameParts = (name: string): TextPart[] =>
	name === "" ? [fixed`未命名子流程`] : [member("subflow.name", name)];

/** 「主链」或「子流程 <名称>」（`namedChainLabel` 的分段写法）：`name` 是子流程名称，主链传 null。 */
export const namedChainParts = (name: string | null): TextPart[] =>
	name === null ? [fixed`主链`] : [fixed`子流程 `, ...subflowNameParts(name)];

/**
 * 链实例的名称（`chainLabel` 的分段写法）：「主链」或「子流程 <名称>」，给出实例 ID 时接「 · <实例短 ID>」。
 * 没有名称字段的旧版本以节点 ID 作为名称（`subflowName`）。
 */
export function chainNameParts(
	chain: { chain_id: string; subflow: boolean; name?: string | null | undefined },
	instanceId?: string,
): TextPart[] {
	if (!chain.subflow) return [fixed`主链`];
	const parts = namedChainParts(subflowName({ id: chain.chain_id, name: chain.name ?? undefined }));
	return instanceId ? [...parts, fixed` · `, untrusted(shortId(instanceId))] : parts;
}
