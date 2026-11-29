import { describe, expect, it } from "vitest";
import { secretValueOf } from "./secret-value";

describe("项目密钥的值", () => {
	it("默认按字符串存，原样（不去空格）；空的要填", () => {
		expect(secretValueOf(" p@ss ", false)).toEqual({ ok: true, value: " p@ss " });
		expect(secretValueOf("8080", false)).toEqual({ ok: true, value: "8080" });
		expect(secretValueOf("", false)).toEqual({ ok: false, problem: "填写值" });
	});

	it("按 JSON 解析：数字、对象照原样；null 和不合法的 JSON 不行，原因里不带内容", () => {
		expect(secretValueOf("8080", true)).toEqual({ ok: true, value: 8080 });
		expect(secretValueOf('{"user":"u"}', true)).toEqual({ ok: true, value: { user: "u" } });
		expect(secretValueOf("null", true)).toEqual({ ok: false, problem: "值不能是 null" });
		expect(secretValueOf("not-json-s3cr3t", true)).toEqual({
			ok: false,
			problem: "不是合法的 JSON",
		});
	});
});
