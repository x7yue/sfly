import { describe, expect, it } from "vitest";
import { testResultCodes } from "./test-result";

const failed = (message: string, feishu_code: number | null, http_status: number | null) => ({
	ok: false,
	message,
	next_step: "下一步",
	feishu_code,
	http_status,
});

describe("测试消息失败时的错误码一行（#1079）", () => {
	it("原因里已经写了错误码（认不出的错误码）：只写 HTTP 状态码", () => {
		const result = failed("飞书返回了错误码 19001：param invalid", 19001, 200);
		expect(testResultCodes(result)).toEqual(["HTTP 200"]);
	});

	it("认得出的错误码（原因是中文说明，不含错误码）：错误码和 HTTP 状态码都写", () => {
		const result = failed("消息没有包含机器人的关键词", 19024, 200);
		expect(testResultCodes(result)).toEqual(["飞书错误码 19024", "HTTP 200"]);
	});

	it("原因里出现的是别的数字：错误码照写", () => {
		const result = failed("飞书返回了错误码 190010", 19001, 400);
		expect(testResultCodes(result)).toEqual(["飞书错误码 19001", "HTTP 400"]);
	});

	it("没有收到飞书的响应（网络错误、超时）：什么也不写", () => {
		expect(testResultCodes(failed("连不上飞书", null, null))).toEqual([]);
	});
});
