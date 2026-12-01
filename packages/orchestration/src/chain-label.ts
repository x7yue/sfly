import { withoutEdgeWhitespace } from "@sfly/schema";

/** 链和子流程的显示名称（GLOSSARY「主链」「子流程」）：画布、运行监控和运行通知的卡片共用，不各写一份。 */

/** 主链的名称。 */
export const MAIN_CHAIN_LABEL = "主链";
/** 子流程在链名称里的称呼：`子流程 <名称>`。 */
export const SUBFLOW_LABEL = "子流程";
/** 名称为空的子流程显示的名称。 */
export const UNNAMED_SUBFLOW_LABEL = "未命名子流程";

/**
 * 子流程的名称（GLOSSARY「子流程」）：子流程入口节点上填写的名称，首尾只去名字规则那份空白（`withoutEdgeWhitespace`，
 * 不用 `trim()`：显示的就是保存时检查过的那个值，#936）。填了空名称时为空字符串。
 */
export const subflowName = (node: { name: string }): string => withoutEdgeWhitespace(node.name);

/** 运行、链实例等 ID 的短形式（前 8 位）。 */
export const shortId = (id: string): string => id.slice(0, 8);

/** 子流程的显示名称：子流程名称（{@link subflowName}），填了空名称时显示 {@link UNNAMED_SUBFLOW_LABEL}。 */
export const subflowLabel = (node: { name: string }): string =>
	subflowName(node) || UNNAMED_SUBFLOW_LABEL;

/**
 * 按名称写出链的名称（链实例的名称只靠名称就够写时用，例如槽位格里的任务）：`name` 是子流程名称（{@link subflowName}），
 * 主链传 null。「主链」或「子流程 <名称>」，名称为空时显示 {@link UNNAMED_SUBFLOW_LABEL}。
 */
export const namedChainLabel = (name: string | null): string =>
	name === null ? MAIN_CHAIN_LABEL : `${SUBFLOW_LABEL} ${name || UNNAMED_SUBFLOW_LABEL}`;

/**
 * 链实例的名称：「主链」或「子流程 <名称>」（`name` 是子流程名称，主链传 null，同 {@link namedChainLabel}）；
 * 给出子流程的实例 ID 时带上实例短 ID（同一子流程有多个实例时区分）：「子流程 <名称> · <实例短 ID>」。
 */
export function chainLabel(name: string | null, instanceId?: string): string {
	const label = namedChainLabel(name);
	return name !== null && instanceId ? `${label} · ${shortId(instanceId)}` : label;
}
