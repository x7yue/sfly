import { inputsTooLargeMessage } from "@sfly/schema";
import { InputsTooLargeError, type InvalidReferenceError } from "./resolve.js";

/** 解析输入时抛出的错误对应的失败说明；`subject` 是说明里的主语，例如「节点 sink（harden-probe/sink）」。 */
export function referenceProblem(subject: string, error: InvalidReferenceError): string {
	if (!(error instanceof InputsTooLargeError)) return error.message;
	if (error.reason === "template") {
		return `${subject}的输入太大，没有派发：输入里写的表达式的文字超过上限（${error.limit} 个字符）。\n把大段的内容放进产物或入口参数，输入里只写引用；或者把节点拆开。`;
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
