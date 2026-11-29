import { REJECTED_NAME_CHARACTER } from "@sfly/schema";

const REJECTED_NAME_CHARACTERS = new RegExp(REJECTED_NAME_CHARACTER.source, "gu");

/** `Content-Disposition: attachment`，文件名按 RFC 6266 / 5987 同时给出 ASCII 回退和 UTF-8 版本。 */
export function attachment(original: string): string {
	// 库里升级前存下的名字（#700 之前只拒控制字符）可能带双向文字的控制字符、零宽空格这类看不见的字符：换成 `_` 再交给浏览器，不原样带出去。
	const filename = original.replace(REJECTED_NAME_CHARACTERS, "_");
	const ascii = filename.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
	const utf8 = encodeURIComponent(filename).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
