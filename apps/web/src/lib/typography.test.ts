import { describe, expect, it } from "vitest";
import { CJK_PATTERN, hasCjk, titleTracking } from "./typography";

/**
 * 标题字距（docs/design/iris/M4-spec/SPEC.md 的 3.1 / 3.2）：
 * 中文标题一律不加负字距；-0.04em（tracking-title）只给纯拉丁 / 数字的 title。
 * CJK 判定用规格给出的区间：[\\u2E80-\\u9FFF\\u3000-\\u303F\\uFF00-\\uFFEF\\u3400-\\u4DBF]。
 */
describe("hasCjk：CJK 判定区间", () => {
	it.each([
		["汉字", "工作台", true],
		["汉字 + 拉丁混排", "Agent 管理", true],
		["汉字开头", "场景编排 v2", true],
		["假名", "ログ", true],
		["CJK 扩展 A（U+3400–U+4DBF）", "\u3400", true],
		["全角标点（U+3000–U+303F）", "标题。", true],
		["中文括注（U+3000 表意空格）", "A\u3000B", true],
		["全角字母与符号（U+FF00–U+FFEF）", "ＡＢＣ", true],
		["全角问号", "Why？", true],
		["纯拉丁", "Dashboard", false],
		["纯数字", "4821", false],
		["拉丁 + 数字 + 常见拉丁标点", "v2 · API-Reference (2026)", false],
		["间隔号 U+00B7 是拉丁标点", "flow-core·v1", false],
		["空字符串", "", false],
	])("%s → %s", (_name, text, expected) => {
		expect(hasCjk(text)).toBe(expected);
		expect(CJK_PATTERN.test(text)).toBe(expected);
	});
});

describe("titleTracking：只有纯拉丁 / 数字的 title 才加 -0.04em", () => {
	it.each([
		["工作台", undefined],
		["Agent 管理", undefined],
		["接入指南 v2.1", undefined],
		["Dashboard", "tracking-title"],
		["API Reference", "tracking-title"],
		["4821", "tracking-title"],
		["v2.1.0 – Overview", "tracking-title"],
	])("%s → %s", (text, expected) => {
		expect(titleTracking(text)).toBe(expected);
	});

	it("空标题不加字距（不是纯拉丁标题）", () => {
		expect(titleTracking("")).toBeUndefined();
	});
});
