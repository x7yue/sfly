// 飞书请求体的组装规则：文本消息的截断和原始消息的校验，都逐条跑 testdata/ 下与实现无关的共享用例
// （feishu-text-cases.json、feishu-raw-cases.json；SDK 的测试跑同一组，ADR 0020）。
// 纯函数，不需要控制面。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	FEISHU_BODY_BUDGET_BYTES,
	FEISHU_BODY_LIMIT_BYTES,
	FEISHU_MSG_TYPES,
	FEISHU_SIGNATURE_BYTES,
} from "@sfly/orchestration";
import { describe, expect, it } from "vitest";
import { fitCard, interactiveCard, rawMessage, textMessage } from "../src/feishu/messages.js";

/** 用例里的字符串可以写成 {"$repeat": 单元, "times": 次数, "suffix": 末尾}；先展开。 */
function expand(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(expand);
	if (value !== null && typeof value === "object") {
		const o = value as Record<string, unknown>;
		if ("$repeat" in o) {
			return (o.$repeat as string).repeat(o.times as number) + ((o.suffix as string) ?? "");
		}
		return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(v)]));
	}
	return value;
}

interface CaseFile {
	/** 组装时能用的上限：线上上限 20 KB 扣掉签名的字节数（#478）。 */
	limit_bytes: number;
	msg_types?: string[];
	cases: Array<{ name: string; input: unknown; expected: unknown }>;
}

const load = (name: string): CaseFile =>
	JSON.parse(readFileSync(join(__dirname, "../../../testdata", name), "utf8"));

const bytes = (body: unknown) => Buffer.byteLength(JSON.stringify(body), "utf8");

describe("文本消息的组装与截断（与 SDK 共用的用例）", () => {
	const text = load("feishu-text-cases.json");

	it("用例文件有内容，上限是 20 KB 扣掉签名余量（20401 字节）", () => {
		expect(text.cases.length).toBeGreaterThan(10);
		expect(FEISHU_BODY_BUDGET_BYTES).toBe(FEISHU_BODY_LIMIT_BYTES - FEISHU_SIGNATURE_BYTES);
		expect(text.limit_bytes).toBe(FEISHU_BODY_BUDGET_BYTES);
	});

	it.each(text.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
		const input = expand(c.input) as { text: string; at_all: boolean };
		const body = textMessage(input.text, input.at_all);
		expect(body).toEqual((expand(c.expected) as { body: unknown }).body);
		expect(bytes(body)).toBeLessThanOrEqual(text.limit_bytes);
	});
});

describe("原始消息的校验（与 SDK 共用的用例）：只校验是对象、msg_type 合法、不超过上限；原样返回，不截断", () => {
	const raw = load("feishu-raw-cases.json");

	it("用例文件有内容，上限是 20 KB 扣掉签名余量（20401 字节）", () => {
		expect(raw.cases.length).toBeGreaterThan(20);
		expect(raw.limit_bytes).toBe(FEISHU_BODY_BUDGET_BYTES);
		expect(raw.msg_types).toEqual([...FEISHU_MSG_TYPES]);
	});

	it.each(raw.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
		const { value } = expand(c.input) as { value: unknown };
		const expected = expand(c.expected) as { body: unknown } | { problem: string };
		expect(rawMessage(value)).toEqual(expected);
	});
});

describe("卡片的截断（fitCard）：按 20 KB 扣掉签名余量的预算判", () => {
	/** 卡片里固定的一段（标题），附加说明是第一个元素：和运行通知的结构一样。 */
	const build = (note: string) =>
		interactiveCard({ title: "运行失败", color: "red" }, [{ tag: "markdown", content: note }]);
	// 卡片其余部分的字节数：标题、空说明和空元素序列化之后的大小。
	const overhead = bytes(build(""));
	/** 卡片里那个 markdown 元素的正文。 */
	const noteOf = (body: ReturnType<typeof build>): string => {
		const element = body.card.body.elements[0];
		return element?.tag === "markdown" ? element.content : "";
	};

	it("恰好 20401 字节不截断", () => {
		const note = "a".repeat(FEISHU_BODY_BUDGET_BYTES - overhead);
		expect(bytes(build(note))).toBe(FEISHU_BODY_BUDGET_BYTES);
		expect(fitCard(note, build)).toEqual({ body: build(note) });
	});

	it("多 1 字节截断，截断后不超过 20401 字节", () => {
		const note = "a".repeat(FEISHU_BODY_BUDGET_BYTES - overhead + 1);
		const fitted = fitCard(note, build);
		expect(fitted).toHaveProperty("body");
		expect(
			noteOf((fitted as { body: ReturnType<typeof build> }).body).endsWith("…（已截断）"),
		).toBe(true);
		expect(bytes((fitted as { body: unknown }).body)).toBeLessThanOrEqual(FEISHU_BODY_BUDGET_BYTES);
	});

	it("截了还放不下：按 20401 判 too_large（按 20 KB 是放得下的）", () => {
		// 第二个 markdown 元素撑住卡片，让空说明加截断标记也超过预算、但整张不超过线上上限。
		const fillerOf = (extra: number) =>
			"x".repeat(FEISHU_BODY_BUDGET_BYTES - overhead - 62 + extra);
		const withFiller = (text: string, extra = 0) =>
			interactiveCard({ title: "运行失败", color: "red" }, [
				{ tag: "markdown", content: text },
				{ tag: "markdown", content: fillerOf(extra) },
			]);
		const extra = FEISHU_BODY_BUDGET_BYTES - bytes(withFiller("")) + 1;
		expect(bytes(withFiller("", extra))).toBeGreaterThan(FEISHU_BODY_BUDGET_BYTES);
		expect(bytes(withFiller("", extra))).toBeLessThanOrEqual(FEISHU_BODY_LIMIT_BYTES);

		expect(fitCard("", (text) => withFiller(text, extra))).toEqual({ error: "too_large" });
	});
});
