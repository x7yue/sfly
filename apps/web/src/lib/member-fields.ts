import {
	fixed,
	type TextPart,
	type UntrustedMode,
	type UntrustedPart,
	untrustedPlain,
} from "./untrusted-text";

/**
 * 成员写的字段（#714）：每种数据上成员（或节点包）能写的文字，是**名称**（单行：所有控制字符、换行、制表符都写出来）
 * 还是**正文**（多行：换行、制表符是排版，照常显示）。显示成员写的文字一律经这张表：组件按字段取显示模式
 * （{@link member}、`MemberText`），不在调用处各写各的 `mode`。
 *
 * 节点 ID、参数名这类看起来像系统给的标识，只要成员能写，也在表里、按名称处理：旧版本的文档没经过现在的校验，
 * 不能假定只有字母数字下划线。
 */
export const MEMBER_FIELD = {
	"scenario.name": "line",
	"scenario.description": "text",
	"node.id": "line",
	"node.display_name": "line",
	"node.note": "text",
	"subflow.name": "line",
	"annotation.id": "line",
	"annotation.title": "line",
	"annotation.note": "text",
	"param.name": "line",
	"param.description": "text",
	"param.value": "line",
	"package.name": "line",
	"package.node_type": "line",
	"preset.name": "line",
	"preset.description": "text",
	"focus_item.title": "line",
	"feishu_bot.name": "line",
	"secret.name": "line",
	"account.name": "line",
	"token.name": "line",
	"project.id": "line",
	"project.display_name": "line",
} as const satisfies Record<string, UntrustedMode>;

export type MemberField = keyof typeof MEMBER_FIELD;

// 标识既是显示的文字又是回调的参数（节点 ID：「前往」「定位」）时，显示用 `MemberText`/`member` 转写，回调用原值，两处不共用一个变量。

/** 纯文字出口（`title`、`aria-label`、读屏播报、下拉选项）里成员写的一个字段：按字段表的模式写出看不见的字符。 */
export const memberPlain = (field: MemberField, text: string): string =>
	untrustedPlain(text, MEMBER_FIELD[field]);

/** 一句话里成员写的一段：在自己的边界上处理，单行还是多行按字段表。 */
export const member = (field: MemberField, text: string): UntrustedPart => ({
	untrusted: text,
	mode: MEMBER_FIELD[field],
});

/** 「预设：压测 A 集群」：运行监控页顶栏、运行记录里这个运行用的运行预设（触发时记下的名称），名称是成员写的一段。 */
export const presetLabelParts = (name: string): TextPart[] => [
	fixed`预设：`,
	member("preset.name", name),
];
