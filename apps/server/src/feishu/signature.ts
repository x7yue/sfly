// 飞书机器人的签名校验（#478、ADR 0037）：机器人开了「签名校验」时，每个请求都要带上时间戳和签名，
// 飞书按「密钥不对、或者时间戳和飞书的时间相差超过一小时」拒收（错误码 19021）。
//
// 算法见飞书官方文档「自定义机器人使用指南」的示例代码：
//   string_to_sign = "<timestamp>\n<secret>"
//   sign = base64(HMAC-SHA256(key = string_to_sign, message = ""))
// `timestamp` 是秒级的字符串（十进制、没有小数），`sign` 放在请求体顶层，和 `msg_type`、`content` 并列。
import { createHmac } from "node:crypto";

/** 一次签名：请求体顶层要带上的两个字段。 */
export interface FeishuSignature {
	/** 秒级时间戳（十进制字符串）。 */
	timestamp: string;
	/** base64 的 HMAC-SHA256 签名。 */
	sign: string;
}

/**
 * 按飞书的算法算一次签名。`now` 取控制面的时钟（`Clock`）：签名要和时间戳配对，两者都是这次发送时的控制面时间，
 * 重试时重新算，不能用入队时的时间。
 */
export function feishuSignature(secret: string, now: Date): FeishuSignature {
	const timestamp = Math.floor(now.getTime() / 1000).toString();
	const sign = createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
	return { timestamp, sign };
}

/**
 * 给请求体加上时间戳和签名，返回新的请求体（队列里存的那份不动：签名不存进队列，重试时按那次的时间重算）。
 * 用户自己在原始消息里写了同名的 `timestamp`、`sign` 时以这里算出的为准：登记了签名密钥，飞书只认平台算的签名。
 */
export function signedBody(
	body: Record<string, unknown>,
	secret: string,
	now: Date,
): Record<string, unknown> {
	return { ...body, ...feishuSignature(secret, now) };
}
