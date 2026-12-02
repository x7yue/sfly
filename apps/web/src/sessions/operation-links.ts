import type { TimelineItem } from "./timeline";

/**
 * 时间线上命令和待批准的操作之间的两件事（#1084），按整个时间线算（往前翻页合上之后重新算，结果照样对）：
 *
 * - **哪些命令转成了待批准的操作**（`toOperation`，工具调用那一行的 `key`）：会话令牌越权的请求存成操作时，`sfly` 命令行以
 *   退出码 7 结束（`sdk/python/src/sfly/cli/errors.py` 的 `EXIT_PENDING_APPROVAL`）。命令没有失败，是在等人批准，那一行不该按出错画。
 *   只看退出码不够（别的命令也可能以 7 退出），所以要同一轮里、在它后面有一条新建的「待批准的操作」平台记录：
 *   每条退出码 7 的命令按先后配给它后面、还没配给别的命令的第一条新建记录（模型一次发出好几条命令时也能一一对上）。
 * - **哪些操作已经处理过**（`resolved`，操作 ID）：时间线上有它状态不是「等人批准」的记录。新建的那条记录这时不再写「等人批准」。
 */
export function operationLinks(items: readonly TimelineItem[]): {
	toOperation: ReadonlySet<string>;
	resolved: ReadonlySet<string>;
} {
	const toOperation = new Set<string>();
	const resolved = new Set<string>();
	const waiting: string[] = [];
	for (const item of items) {
		if (item.kind === "turn_end" || (item.kind === "user" && item.role === "turn")) {
			waiting.length = 0;
		} else if (item.kind === "tool") {
			if (item.result?.exitCode === OPERATION_EXIT_CODE) waiting.push(item.key);
		} else if (item.kind === "operation") {
			if (item.status !== "pending") resolved.add(item.operationId);
			else {
				const tool = waiting.shift();
				if (tool !== undefined) toOperation.add(tool);
			}
		}
	}
	return { toOperation, resolved };
}

/** `sfly` 命令行在请求变成待批准的操作时的退出码。 */
const OPERATION_EXIT_CODE = 7;
