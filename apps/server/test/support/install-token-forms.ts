// 在一段文字里找凭据的各种写法。
const WINDOW = 8;

const base64 = (value: string) => Buffer.from(value).toString("base64").replace(/=+$/, "");

function windows(value: string): Set<string> {
	const found = new Set<string>();
	const count = Math.max(value.length - WINDOW + 1, 1);
	for (let start = 0; start < count; start++) found.add(value.slice(start, start + WINDOW));
	return found;
}

/**
 * `data` 里出现的 `token` 的写法，每种写法最多报告一个片段（形如 `写法:片段`）；一个都没有时返回空数组。
 * Agent 凭据自带的前缀 `sfly_agt_` 本来就出现在脚本文字里，原文只看前缀之后的部分。
 */
export function tokenFormsIn(data: string, token: string): string[] {
	const body = token.startsWith("sfly_agt_") ? (token.split("_").pop() as string) : token;
	const forms: Array<[string, string]> = [
		["plain", body],
		["base64", base64(token)],
		["base64-prefixed", base64(`SFLY_TOKEN=${token}`)],
		["base64-newline", base64(`${token}\n`)],
		["base64-personal", base64(`SFLY_API_TOKEN=${token}`)],
	];
	const found: string[] = [];
	for (const [label, text] of forms) {
		const hit = [...windows(text)].find((piece) => piece !== "" && data.includes(piece));
		if (hit !== undefined) found.push(`${label}:${hit}`);
	}
	return found;
}
