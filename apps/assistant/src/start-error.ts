/** 一轮开头出错：消息能给人看，`cause` 是原来的错误（原文只进日志）。 */
export class StartError extends Error {
	constructor(
		message: string,
		readonly cause: unknown,
	) {
		super(message);
	}
}
