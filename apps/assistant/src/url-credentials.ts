import { SECRET_MASK } from "@sfly/schema";

/**
 * 地址里的 `用户名:密码@`：`scheme://用户名:密码@` 里从用户名到 `@` 换成 {@link SECRET_MASK}。
 *
 * 结果与下面这条正则（`gi`）的 `replace(…, "$1******@")` 一致，但扫描一遍就完：
 * `\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@`。
 * - 协议名是一段最长的 `[A-Za-z0-9+.-]`，后面紧跟 `://`；段里第一个「是字母、前一个字符不是单词字符」的位置是起点；
 * - 用户名是 `://` 后一段最长的非 `/`、空白、`:`、`@` 字符，后面必须是 `:`；
 * - 密码是再往后一段最长的非 `/`、空白、`@` 字符（可含 `:`），后面必须是 `@`。
 * 每一段都是「最长」，所以不需要回溯；各处扫过的区间互不重叠。
 *
 * `atEnd`：文字是被截断的，末尾可能停在一个还没写完的密码里（`scheme://用户名:密码的前几个字符`）。
 * 这种也打码（整段换成 {@link SECRET_MASK}，不补 `@`），免得截断留下密码的前半截。
 */
export function maskUrlCredentials(text: string, atEnd = false): string {
	const n = text.length;
	let out = "";
	let copied = 0;
	let i = 0;
	while (i < n) {
		if (!isSchemeChar(text.charCodeAt(i))) {
			i++;
			continue;
		}
		let end = i + 1;
		while (end < n && isSchemeChar(text.charCodeAt(end))) end++;
		const found = credentialAfter(text, i, end, atEnd);
		if (found === null) {
			i = end;
			continue;
		}
		out += text.slice(copied, found.valueFrom) + SECRET_MASK + (found.closed ? "@" : "");
		copied = found.to;
		i = found.to;
	}
	return copied === 0 ? text : out + text.slice(copied);
}

interface Found {
	/** 用户名开始的位置（`://` 之后）。 */
	valueFrom: number;
	/** 匹配结束的位置（含 `@`）。 */
	to: number;
	/** 后面有 `@`。 */
	closed: boolean;
}

/** `[i, schemeEnd)` 是一段最长的协议名字符；它后面是不是 `://用户名:密码@`。 */
function credentialAfter(text: string, i: number, schemeEnd: number, atEnd: boolean): Found | null {
	if (!text.startsWith("://", schemeEnd)) return null;
	if (!hasSchemeStart(text, i, schemeEnd)) return null;
	const n = text.length;
	const userFrom = schemeEnd + 3;
	let colon = userFrom;
	while (colon < n && !isUserStop(text, colon)) colon++;
	if (colon === userFrom || colon === n || text.charCodeAt(colon) !== COLON) return null;
	let at = colon + 1;
	while (at < n && !isPasswordStop(text, at)) at++;
	if (at === colon + 1) return null;
	if (at < n && text.charCodeAt(at) === AT)
		return { valueFrom: userFrom, to: at + 1, closed: true };
	if (at === n && atEnd) return { valueFrom: userFrom, to: n, closed: false };
	return null;
}

/** 这一段里有没有一个能做协议名开头的位置：是字母，前一个字符不是单词字符。 */
function hasSchemeStart(text: string, from: number, to: number): boolean {
	for (let p = from; p < to; p++) {
		if (isLetter(text.charCodeAt(p)) && (p === 0 || !isWordChar(text.charCodeAt(p - 1))))
			return true;
	}
	return false;
}

const COLON = 58;
const AT = 64;
const SLASH = 47;

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isWordChar = (c: number) => isLetter(c) || isDigit(c) || c === 95;
const isSchemeChar = (c: number) => isLetter(c) || isDigit(c) || c === 43 || c === 46 || c === 45;
const UNICODE_SPACE = /\s/;
const isSpace = (text: string, at: number) => {
	const c = text.charCodeAt(at);
	return c < 128 ? c === 32 || (c >= 9 && c <= 13) : UNICODE_SPACE.test(text[at] as string);
};
const isUserStop = (text: string, at: number) => {
	const c = text.charCodeAt(at);
	return c === SLASH || c === COLON || c === AT || isSpace(text, at);
};
const isPasswordStop = (text: string, at: number) => {
	const c = text.charCodeAt(at);
	return c === SLASH || c === AT || isSpace(text, at);
};
