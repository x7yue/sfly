import { type MessageField, type MessagePart, messagePartsOf } from "@sfly/orchestration";
import { createContext, useContext } from "react";
import { type MemberField, member } from "#/lib/member-fields";
import { type TextPart, untrusted } from "#/lib/untrusted-text";

// 共用包（@sfly/orchestration）写给用户看的句子（拒绝原因、静态检查的警告）带着各段：成员写的值单独一段（#714）。这里换成显示用的各段：
// 成员写的字段按字段表（`member`），节点包和 Agent 写的（输入名、版本、Agent 名、写的值）当作别人写的单行文字（`untrusted`）。

const MEMBER: Partial<Record<MessageField, MemberField>> = {
	"node.id": "node.id",
	"node.display_name": "node.display_name",
	"subflow.name": "subflow.name",
	"annotation.id": "annotation.id",
	"annotation.title": "annotation.title",
	"param.name": "param.name",
	"package.name": "package.name",
	"package.node_type": "package.node_type",
	"feishu_bot.name": "feishu_bot.name",
	"secret.name": "secret.name",
};

/** 共用包的各段换成显示用的各段。 */
export function shownParts(parts: readonly MessagePart[]): TextPart[] {
	return parts.map((part) => {
		if (typeof part === "string") return untrusted(part);
		const field = MEMBER[part.field];
		return field ? member(field, part.text) : untrusted(part.text);
	});
}

/** 一条警告（`message`）或拒绝原因（`reason`）显示用的各段；共用包没有给出各段的（接口返回的）整句是一段。 */
export const messageParts = (
	value: { readonly message: string } | { readonly reason: string },
): TextPart[] => shownParts(messagePartsOf(value));

/** 几句用 `separator` 连起来。 */
export function joinMessages(groups: readonly TextPart[][], separator: string): TextPart[] {
	return groups.flatMap((group, i) => (i === 0 ? group : [untrusted(separator), ...group]));
}

/**
 * 检查器里字段下面的问题只拿到句子（和字段自己的草稿错误合在一起，按句子去重）：这里按句子找回警告的各段。检查器用这一轮的警告
 * 提供（{@link MessagePartsProvider}），找不到的（草稿错误）整句是一段。
 */
export const MessagePartsContext = createContext<ReadonlyMap<string, TextPart[]>>(new Map());

export const MessagePartsProvider = MessagePartsContext.Provider;

/** 这一轮警告的「句子 → 各段」。 */
export const partsByMessage = (
	warnings: readonly { readonly message: string }[],
): ReadonlyMap<string, TextPart[]> => new Map(warnings.map((w) => [w.message, messageParts(w)]));

/** 字段下面的一句问题显示用的各段。 */
export function useProblemParts(message: string): TextPart[] {
	return useContext(MessagePartsContext).get(message) ?? [untrusted(message)];
}
