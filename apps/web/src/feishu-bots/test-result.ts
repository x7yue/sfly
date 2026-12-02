import type { FeishuTestResult } from "@sfly/schema";

/**
 * 测试消息失败时，原因下面那一行小字：飞书的错误码和 HTTP 状态码。认不出的错误码，控制面的原因里已经写了
 * 「飞书返回了错误码 N」（apps/server/src/feishu/feishu-failure.ts 的 `fromCode`），这时不再写一遍错误码（#1079）。
 */
export function testResultCodes(result: FeishuTestResult): string[] {
	const code = result.feishu_code;
	const codeInMessage = code !== null && new RegExp(`错误码 ${code}(?!\\d)`).test(result.message);
	return [
		code !== null && !codeInMessage && `飞书错误码 ${code}`,
		result.http_status !== null && `HTTP ${result.http_status}`,
	].filter((part): part is string => part !== false);
}
