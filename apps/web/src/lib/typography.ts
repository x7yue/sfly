/**
 * 标题字距规则（docs/design/iris/M4-spec/SPEC.md 的 3.1 / 3.2）：
 *
 * - 含 CJK 字符的标题、正文一律不加负字距；只有纯拉丁 / 数字的 title 才加 -0.04em（tracking-title，24px 时 −0.96px）。
 * - CJK 判定：`[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\u3400-\u4DBF]`（U+00B7 间隔号算拉丁标点，留在拉丁字体里作分隔符）。
 */

/** CJK 字符的判定式（规格原文）。 */
export const CJK_PATTERN = /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\u3400-\u4DBF]/u;

/** 文字里是否含 CJK 字符（汉字、假名、全角标点、CJK 扩展 A 等）。 */
export function hasCjk(text: string): boolean {
	return CJK_PATTERN.test(text);
}

/**
 * `title` 一级标题的字距工具类：纯拉丁 / 数字（不含 CJK 字符）加 `tracking-title`（-0.04em），
 * 含 CJK 字符或空字符串返回 undefined（不加字距）。
 */
export function titleTracking(text: string): "tracking-title" | undefined {
	return text.length > 0 && !hasCjk(text) ? "tracking-title" : undefined;
}
