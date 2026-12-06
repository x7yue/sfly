import { inputsTooLargeMessage, shownName } from "@sfly/schema";
import { InputsTooLargeError, type InvalidReferenceError } from "./resolve.js";

/** 解析输入时抛出的错误对应的失败说明；`subject` 是说明里的主语，例如「节点 sink（chain/sink）」。 */
export function referenceProblem(subject: string, error: InvalidReferenceError): string {
	if (!(error instanceof InputsTooLargeError)) return error.message;
	if (error.reason === "template") {
		return `${shownName(subject)}的输入太大，没有派发：输入超过上限。`;
	}
	return inputsTooLargeMessage({
		subject,
		of: "inputs",
		size: error.limit + 1,
		exact: false,
		limit: error.limit,
		inputs: error.inputs,
		unlisted: error.unlisted,
		more: error.more,
	});
}
