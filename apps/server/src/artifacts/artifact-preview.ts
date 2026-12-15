import type { ArtifactPreviewContentType } from "@sfly/schema";

/**
 * 产物预览的判定（#460 A）：**按内容**认类型，扩展名只当提示。
 *
 * - 先看文件开头的魔数：PNG、JPEG、GIF、WebP 认成图片，整个文件原样返回（超过
 *   {@link PREVIEW_IMAGE_LIMIT_BYTES} 的不预览）；
 * - 其余的按 UTF-8 解码：不合法的 UTF-8、含 NUL 的是二进制，不预览；
 * - 解码出来是 HTML 的按 HTML 预览（`text/html`，由响应头带沙箱 CSP 隔离）；超过文本上限的不截断，
 *   直接 415 提示下载——截一半的页面没有意义；
 * - JSON 要能整份解析（被截断的不算，按文本显示）；CSV 只是试探：至少三行、每行的字段数相同且不少于 2、
 *   引号成对闭合，不成立就退回纯文本——显示成文本永远是安全的兜底。
 *
 * 文本按字节截断到 {@link PREVIEW_TEXT_LIMIT_BYTES}，尾部退回到完整的字符（不把多字节字符切成两半）：
 * 用流式的 fatal 解码器，末尾不完整的那几个字节留在解码器里、不出现在结果里。
 */

/** 文本预览最多显示多少字节（截断后一定落在完整的字符上）。 */
export const PREVIEW_TEXT_LIMIT_BYTES = 256 * 1024;

/**
 * 图片预览的最大字节数：再大就不在内置预览里打开（原样下载）。
 *
 * 上传默认能到 1 GB（`DEFAULT_ARTIFACT_LIMIT_BYTES`），所以超过这个量的图片确实会出现。
 * 整张内联给浏览器，内存和带宽都按整个文件算；到这个量级已经不划算，让用户走下载更实在。
 */
export const PREVIEW_IMAGE_LIMIT_BYTES = 8 * 1024 * 1024;

type TextPreviewContentType = Extract<ArtifactPreviewContentType, `${string}; charset=utf-8`>;
type ImagePreviewContentType = Extract<ArtifactPreviewContentType, `image/${string}`>;
type HtmlPreviewContentType = Extract<ArtifactPreviewContentType, "text/html; charset=utf-8">;

export interface TextPreview {
	contentType: TextPreviewContentType;
	text: string;
	/** 文件比读到的内容大：只显示了前面一部分。 */
	truncated: boolean;
}

export type PreviewDecision =
	| { previewable: true; contentType: ImagePreviewContentType; body: { kind: "image" } }
	| { previewable: true; contentType: TextPreviewContentType; body: { kind: "text" } & TextPreview }
	| { previewable: true; contentType: HtmlPreviewContentType; body: { kind: "html" } }
	| { previewable: false; reason: "binary" | "image_too_large" | "html_too_large" };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 开头看起来是 HTML 的标签名（小写）。只认开头的一个标签：正文里的 `<` 不影响判断。 */
const HTML_TAGS = new Set([
	"!doctype",
	"html",
	"head",
	"body",
	"script",
	"style",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"applet",
	"svg",
	"math",
	"meta",
	"link",
	"base",
	"form",
	"input",
	"button",
	"select",
	"textarea",
	"img",
	"table",
	"div",
	"p",
	"a",
	"title",
	"plaintext",
	"xmp",
	"noscript",
	"template",
	"marquee",
	"video",
	"audio",
	"canvas",
]);

/** 文件开头的图片魔数；不是图片时 undefined。 */
function imageContentType(head: Buffer): ImagePreviewContentType | undefined {
	if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
	if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
		return "image/jpeg";
	}
	if (head.length >= 6) {
		const magic = head.subarray(0, 6).toString("latin1");
		if (magic === "GIF87a" || magic === "GIF89a") return "image/gif";
	}
	if (
		head.length >= 12 &&
		head.subarray(0, 4).toString("latin1") === "RIFF" &&
		head.subarray(8, 12).toString("latin1") === "WEBP"
	) {
		return "image/webp";
	}
	return undefined;
}

/** 开头的一个标签是 HTML 的标签（`<!doctype` 或已知的元素）。`<3`、`<p` 这样的散文不算。 */
function looksLikeHtml(text: string): boolean {
	const start = text.replace(/^﻿/, "").trimStart().slice(0, 256).toLowerCase();
	if (!start.startsWith("<")) return false;
	const name = /^<(!doctype|[a-z][a-z0-9]*)(?=[\s/>]|$)/.exec(start)?.[1];
	return name !== undefined && HTML_TAGS.has(name);
}

/** 整份能解析、开头是对象或数组的才算 JSON：被截断的、标量都按文本显示。 */
function looksLikeJson(text: string): boolean {
	const start = text.trimStart();
	if (!start.startsWith("{") && !start.startsWith("[")) return false;
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** 一行里的字段数；引号没有闭合时 undefined（这一行解析不成立）。 */
function fieldCount(line: string): number | undefined {
	let count = 1;
	let quoted = false;
	for (const char of line) {
		if (char === '"') quoted = !quoted;
		else if (char === "," && !quoted) count++;
	}
	return quoted ? undefined : count;
}

/**
 * CSV 的试探：至少三行（两行的判断太容易把散文当成表格）、每行的字段数相同且不少于 2、引号成对闭合。
 * 不成立就退回纯文本，不为了显示成表格去猜。
 */
function looksLikeCsv(text: string): boolean {
	const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length < 3) return false;
	let fields: number | undefined;
	for (const line of lines) {
		const count = fieldCount(line);
		if (count === undefined || count < 2) return false;
		if (fields === undefined) fields = count;
		else if (fields !== count) return false;
	}
	return true;
}

/**
 * 把读到的开头（最多 `PREVIEW_TEXT_LIMIT_BYTES` 字节）按文本预览展开；不是文本（非法 UTF-8、含 NUL）
 * 时 undefined。`size` 是文件的完整大小：比读到的多就说明截断了，末尾不完整的字符不出现在结果里。
 */
export function previewText(head: Buffer, size: number): TextPreview | undefined {
	if (head.includes(0)) return undefined;
	let text: string;
	try {
		// 流式的 fatal 解码：末尾不完整的多字节字符留在解码器里，不报错也不变成替换字符。
		text = new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: head.length < size });
	} catch {
		return undefined;
	}
	if (text.startsWith("﻿")) text = text.slice(1);
	if (text.includes("\u0000")) return undefined;
	const truncated = head.length < size;
	return { contentType: textContentType(text, truncated), text, truncated };
}

function textContentType(text: string, truncated: boolean): TextPreviewContentType {
	if (!truncated && looksLikeJson(text)) return "application/json; charset=utf-8";
	if (looksLikeCsv(text)) return "text/csv; charset=utf-8";
	return "text/plain; charset=utf-8";
}

/** 一个产物的开头和大小 → 怎么预览（或为什么不能）。图片不看正文，文本按 {@link previewText}。 */
export function decidePreview(input: { head: Buffer; size: number }): PreviewDecision {
	const image = imageContentType(input.head);
	if (image !== undefined) {
		if (input.size > PREVIEW_IMAGE_LIMIT_BYTES) {
			return { previewable: false, reason: "image_too_large" };
		}
		return { previewable: true, contentType: image, body: { kind: "image" } };
	}
	const text = previewText(input.head, input.size);
	if (text === undefined) return { previewable: false, reason: "binary" };
	if (looksLikeHtml(text.text)) {
		// 页面整份给：截一半的 HTML 没有意义（截断也不该发生在标签或脚本中间）。
		if (input.size > PREVIEW_TEXT_LIMIT_BYTES)
			return { previewable: false, reason: "html_too_large" };
		return { previewable: true, contentType: "text/html; charset=utf-8", body: { kind: "html" } };
	}
	return { previewable: true, contentType: text.contentType, body: { kind: "text", ...text } };
}
