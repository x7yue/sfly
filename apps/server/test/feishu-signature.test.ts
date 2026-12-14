// 签名算法（#478、ADR 0037）：时间戳和签名按飞书官方示例代码算。
// 已知向量：用飞书文档里的算法（string_to_sign = timestamp + "\n" + secret，sign = base64(HMAC-SHA256(key = string_to_sign,
// message = ""))），密钥和时刻固定时结果确定；这里的期望值先用 Node 的 crypto 独立算了一遍。
// HTTP 请求里这两个字段的端到端行为在 feishu-signature-delivery.test.ts。
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { feishuSignature, signedBody } from "../src/feishu/signature.js";

const SECRET = "sfly-signature-test-secret";
/** 2023-11-14T22:13:20.000Z。 */
const AT = new Date(1_700_000_000_000);
const KNOWN_SIGN = "KDNfTydPC8JcK3HEjIP2tnzbPsbeIqxPTQ2uiPidwUg=";

describe("飞书签名", () => {
	it("已知向量：密钥和时间戳固定时算出飞书文档示例代码的结果", () => {
		expect(feishuSignature(SECRET, AT)).toEqual({
			timestamp: "1700000000",
			sign: KNOWN_SIGN,
		});
	});

	it("独立实现算出来的是同一个值：同一段 string_to_sign 交给 openssl 的 HMAC-SHA256", () => {
		// 不用 Node 的 crypto 再算一遍（那是被测实现的同一套），用另一个程序算：证明期望值不是自证。
		const { timestamp } = feishuSignature(SECRET, AT);
		const raw = execFileSync(
			"openssl",
			["dgst", "-sha256", "-hmac", `${timestamp}\n${SECRET}`, "-binary"],
			{ input: "" },
		);
		expect(raw.toString("base64")).toBe(KNOWN_SIGN);
	});

	it("签名段固定占 79 字节：时间戳 10 位、签名 44 个字符", () => {
		// 投递时追加到请求体顶层的真实字符串（和它前面的字段之间有一个逗号）：
		// `,"timestamp":"<10 位秒级时间戳>"` 25 字节 + `,"sign":"<44 位 base64>"` 54 字节。
		const appended = `,"timestamp":"1700000000","sign":"${KNOWN_SIGN}"`;
		expect(Buffer.byteLength(appended, "utf8")).toBe(79);

		// 对一遍真实的序列化：签过名的请求体比组装好的那份正好多这 79 字节。
		const body = { msg_type: "text", content: { text: "hi" } };
		const before = Buffer.byteLength(JSON.stringify(body), "utf8");
		const after = Buffer.byteLength(JSON.stringify(signedBody(body, SECRET, AT)), "utf8");
		expect(after - before).toBe(Buffer.byteLength(appended, "utf8"));
	});

	it("时间戳是秒级的十进制字符串，没有小数", () => {
		expect(feishuSignature(SECRET, new Date(1_700_000_000_999)).timestamp).toBe("1700000000");
		expect(feishuSignature(SECRET, new Date(1_700_000_001_000)).timestamp).toBe("1700000001");
	});

	it("同一秒内的毫秒不影响签名：签名只取决于秒级时间戳和密钥", () => {
		const a = feishuSignature(SECRET, new Date(1_700_000_000_000));
		const b = feishuSignature(SECRET, new Date(1_700_000_000_500));
		expect(b).toEqual(a);
	});

	it("换一秒、换一个密钥，签名都会变", () => {
		const base = feishuSignature(SECRET, AT);
		expect(feishuSignature(SECRET, new Date(1_700_000_001_000)).sign).not.toBe(base.sign);
		expect(feishuSignature("another-secret", AT).sign).not.toBe(base.sign);
	});

	it("时间戳放进签名里：时间戳不同、密钥相同，签名也不同（不是只对密钥做的 HMAC）", () => {
		// 飞书的算法把时间戳拼进 HMAC 的密钥：只对密钥做 HMAC 会得到同一个值。
		const atOtherSecond = feishuSignature(SECRET, new Date(1_700_000_060_000));
		expect(atOtherSecond.timestamp).not.toBe(feishuSignature(SECRET, AT).timestamp);
		expect(atOtherSecond.sign).not.toBe(feishuSignature(SECRET, AT).sign);
	});

	describe("signedBody", () => {
		it("在请求体顶层加两个字段，原来的字段不动", () => {
			const body = { msg_type: "text", content: { text: "hi" } };
			const signed = signedBody(body, SECRET, AT);
			expect(signed).toEqual({
				msg_type: "text",
				content: { text: "hi" },
				timestamp: "1700000000",
				sign: KNOWN_SIGN,
			});
			// 传入的那份不动：队列里存的请求体不能带上签名。
			expect(body).toEqual({ msg_type: "text", content: { text: "hi" } });
		});

		it("用户自己在原始消息里写了同名的 timestamp、sign 时以平台算的为准", () => {
			const signed = signedBody(
				{ msg_type: "text", content: { text: "hi" }, timestamp: "1", sign: "user-sign" },
				SECRET,
				AT,
			);
			expect(signed.timestamp).toBe("1700000000");
			expect(signed.sign).toBe(KNOWN_SIGN);
		});
	});
});
