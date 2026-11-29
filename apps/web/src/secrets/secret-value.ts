// 项目密钥的弹窗里，值的输入怎么换成要存的值（纯逻辑，有单测）。

/** 值的文字换成要存的值：勾了「按 JSON 解析」时按 JSON，否则是字符串；不合格时给出原因（不回显内容）。 */
export function secretValueOf(
	text: string,
	asJson: boolean,
): { ok: true; value: unknown } | { ok: false; problem: string } {
	if (text === "") return { ok: false, problem: "填写值" };
	if (!asJson) return { ok: true, value: text };
	try {
		const value: unknown = JSON.parse(text);
		return value === null ? { ok: false, problem: "值不能是 null" } : { ok: true, value };
	} catch {
		return { ok: false, problem: "不是合法的 JSON" };
	}
}
