import { scanCharacters } from "@sfly/schema";

/**
 * 库里升级前存下的名字（#700 之前只拒控制字符）可能带双向文字的控制字符、零宽空格这类看不见的字符，或位置不对的零宽连接符、变体选择符：
 * 按名字的位置规则（`scanCharacters`，和写入时的检查同一份）把不合格的字符换成 `_` 再交给浏览器，不原样带出去；在合法位置的零宽连接符、
 * 变体选择符（表情序列）留着。只改响应头里的文件名，不改存下的名字和下载地址。
 */
function safeFilename(name: string): string {
	let out = "";
	for (const scanned of scanCharacters(name))
		out += scanned.verdict === "ok" ? scanned.character : "_";
	return out;
}

/** `Content-Disposition` 的头：文件名按 RFC 6266 / 5987 同时给出 ASCII 回退和 UTF-8 版本。 */
function disposition(kind: "attachment" | "inline", original: string): string {
	const filename = safeFilename(original);
	const ascii = filename.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
	const utf8 = encodeURIComponent(filename).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `${kind}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** `Content-Disposition: attachment`：下载。 */
export function attachment(original: string): string {
	return disposition("attachment", original);
}

/** `Content-Disposition: inline`：在页面里直接显示（产物预览，#460）。 */
export function inline(original: string): string {
	return disposition("inline", original);
}
