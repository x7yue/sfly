import { type NamedNode, nameBeforeId, nodeNameBeforeId } from "./node-display.js";
import { clipText, NAME_MAX_CHARS, VALUE_MAX_CHARS } from "./warning-limits.js";

// 拒绝原因、警告这类写给用户看的句子里拼着成员写的名字（节点 ID、显示名称、注释框的标题……）。句子照旧是一个字符串
// （控制面、命令行、契约里的 `message` 都用它），另外给出**各段**（`parts`）：固定的文字是字符串，成员写的值是 `{ field, text }`。
// 控制台按段显示，名字在自己的边界上按字段处理（#714）：拼成一整句再处理的话，跟在「（」后面的零宽连接符就判断不到位置了，
// 名称里的制表符也会被当成正文的排版。这里不引入任何界面的东西，`field` 只是告诉显示的一方这是哪种字段。

/** 句子里成员（或节点包）写的值是哪种字段：名称都是单行的。 */
export type MessageField =
	| "node.id"
	| "node.display_name"
	| "subflow.name"
	| "annotation.id"
	| "annotation.title"
	| "param.name"
	| "package.name"
	| "package.node_type"
	| "package.version"
	| "input.name"
	| "feishu_bot.name"
	| "agent.name"
	| "secret.name"
	/** 成员写的一个值（输入的常量，写成 JSON 的样子）。 */
	| "value";

/** 句子里的一个成员写的值。 */
export interface NamePart {
	readonly field: MessageField;
	readonly text: string;
}

/** 句子的一段：固定的文字，或成员写的值。 */
export type MessagePart = string | NamePart;

/**
 * 句子里成员写的值。名字没有长度上限（节点 ID、子流程名称、输入名……），句子里只留前面一段：名字最长 {@link NAME_MAX_CHARS}
 * 个字符、写的值最长 {@link VALUE_MAX_CHARS} 个，超出的截断并加「…」。警告的 `node_id`、`input`、`target` 字段仍是完整的名字。
 */
export const named = (field: MessageField, text: string): NamePart => ({
	field,
	text: clipText(text, field === "value" ? VALUE_MAX_CHARS : NAME_MAX_CHARS),
});

/** 各段拼成句子（和原来的字符串写法一字不差）。 */
export const messageText = (parts: readonly MessagePart[]): string =>
	parts.map((part) => (typeof part === "string" ? part : part.text)).join("");

/**
 * 写句子：`` say`节点 ${nodeNameParts(node)} 已有出线` ``。插进来的可以是字符串（固定的文字，或不是成员写的值：数字、种类名）、
 * 一个成员写的值（{@link named}），或几段（{@link nodeNameParts} 这类）。
 */
export function say(
	strings: TemplateStringsArray,
	...values: ReadonlyArray<string | number | NamePart | readonly MessagePart[]>
): MessagePart[] {
	const parts: MessagePart[] = [];
	strings.forEach((fixed, i) => {
		if (fixed) parts.push(fixed);
		if (i >= values.length) return;
		const value = values[i] as string | number | NamePart | readonly MessagePart[];
		if (Array.isArray(value)) parts.push(...(value as readonly MessagePart[]));
		else if (typeof value === "object") parts.push(value as NamePart);
		else parts.push(String(value));
	});
	return parts;
}

/** 「显示名称（节点 ID）」的各段，没有显示名称时只有节点 ID（`nameWithId` 的分段写法）。 */
export function nameWithIdParts(
	id: string,
	displayName: string | undefined,
	field: MessageField = "node.display_name",
): MessagePart[] {
	const name = nameBeforeId(id, displayName);
	return name ? [named(field, name), "（", named("node.id", id), "）"] : [named("node.id", id)];
}

/** 节点的「显示名称（节点 ID）」（`nodeNameWithId` 的分段写法）：子流程入口节点的名字是子流程名称。 */
export const nodeNameParts = (node: NamedNode): MessagePart[] =>
	nameWithIdParts(
		node.id,
		nodeNameBeforeId(node),
		node.kind === "subflow_entry" ? "subflow.name" : "node.display_name",
	);

/** 节点的「显示名称（节点 ID）」写成一个字符串，名字各自只留前面一段（{@link named}）：控制面写给用户的句子里用，不用 {@link nodeNameWithId}（名字不截断）。 */
export const nodeNameText = (node: NamedNode): string => messageText(nodeNameParts(node));

/**
 * 别处写好的句子以 `head` 拼成的文字开头时，换成 `head` 的各段加上剩下的文字；不是时整句是一段。给已经写成字符串的句子
 * （共用的超时说明这类）补上开头那个名字的边界用。
 */
export function withHead(text: string, head: readonly MessagePart[]): MessagePart[] {
	const prefix = messageText(head);
	return text.startsWith(prefix) ? [...head, text.slice(prefix.length)] : [text];
}

const FEISHU_BOT_HEAD = "飞书机器人「";

/**
 * 控制面写好的句子里嵌着飞书机器人的名称（运行通知投递失败、被丢弃的原因，运行通知的机器人没有登记的警告）：已知是哪个机器人
 * （`bot`）时，把名字拆成自己一段。找句子里第一个「飞书机器人「」（这几句里它是模板自己写的，前面只有固定的文字），后面紧跟着的
 * 正好是 `bot` 再加「」」，就拆成「前面的文字 / 机器人名称 / 后面的文字」三段；对不上（模板改了、名字不是这个机器人）时整句是一段。
 * 原因存在库里，旧的记录也照这样拆，不用迁移。
 */
export function feishuBotParts(text: string, bot: string): MessagePart[] {
	const at = text.indexOf(FEISHU_BOT_HEAD);
	if (bot === "" || at < 0) return [text];
	const start = at + FEISHU_BOT_HEAD.length;
	if (!text.startsWith(`${bot}」`, start)) return [text];
	return [text.slice(0, start), named("feishu_bot.name", bot), text.slice(start + bot.length)];
}

/** 几组各段用 `separator` 连起来（`ids.join("、")` 的分段写法）。 */
export function joined(
	groups: ReadonlyArray<readonly MessagePart[]>,
	separator: string,
): MessagePart[] {
	return groups.flatMap((group, i) => (i === 0 ? [...group] : [separator, ...group]));
}

// 各段不放进对象的字段里：警告和拒绝原因是契约里的对象（接口返回、命令行读），字段不变；各段只给同一个进程里显示它的一方用，
// 按对象登记，用 {@link messagePartsOf} 取。对象被复制（展开、序列化）之后取不到各段，就按整句一段显示。
const PARTS = new WeakMap<object, readonly MessagePart[]>();

const asParts = (message: string | readonly MessagePart[]): readonly MessagePart[] =>
	typeof message === "string" ? [message] : message;

/** 给警告加上 `message`（各段拼成的句子），并登记各段。 */
export function described<T extends object>(
	value: T,
	message: string | readonly MessagePart[],
): T & { message: string } {
	const parts = asParts(message);
	// `message` 排在 `code` 后面，和原来对象字面量里的顺序一样（接口返回的 JSON 字段顺序不变）。
	const { code, ...rest } = value as T & { code?: unknown };
	const result = (
		code === undefined
			? { ...rest, message: messageText(parts) }
			: { code, message: messageText(parts), ...rest }
	) as T & { message: string };
	PARTS.set(result, parts);
	return result;
}

/** 登记 `value` 的各段（拒绝原因这类自己写好了句子的对象）。 */
export function registerParts<T extends object>(value: T, parts: readonly MessagePart[]): T {
	PARTS.set(value, parts);
	return value;
}

/** 警告（`message`）或拒绝原因（`reason`）的各段；没有登记过时整句是一段。 */
export function messagePartsOf(
	value: { readonly message: string } | { readonly reason: string },
): readonly MessagePart[] {
	return PARTS.get(value) ?? ["message" in value ? value.message : value.reason];
}
