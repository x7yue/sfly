/** 新起的 pi 进程在交 `prompt` 之前就退出时给用户的原因：固定文字，按 pi 标准错误开头里的标记分类，不拼 pi 的原文。 */

/** 扩展自己核对的工具名；标记里只认这几个。 */
const TOOL_NAMES = ["read", "bash", "edit", "write"] as const;

/** 扩展写的标记行：`[sfly-extension] tools-missing:<名字>`，每个缺的工具一行（旧写法 `tools-missing: a,b` 也认）。 */
const MISSING_LINE = /^\[sfly-extension\] tools-missing:[ \t]*([^\r\n]*)$/gm;

/** 标记行里出现的工具名（合并去重，按固定顺序）。 */
function missingTools(head: string): string[] {
	const found = new Set<string>();
	for (const match of head.matchAll(MISSING_LINE)) {
		for (const word of (match[1] ?? "").split(/[^a-z]+/)) {
			if ((TOOL_NAMES as readonly string[]).includes(word)) found.add(word);
		}
	}
	return TOOL_NAMES.filter((name) => found.has(name));
}

/** `head`：pi 标准错误的开头（已打码）；`how`：退出方式（「退出码 N」或「信号 X」）。 */
function startupExitReason(head: string, how: string): string {
	const missing = missingTools(head);
	if (missing.length > 0) {
		return `助手的工具扩展没有装全（缺：${missing.join("、")}），这个会话起不来`;
	}
	if (head.includes("Failed to load extension")) {
		return "助手的工具扩展没能加载，这个会话起不来";
	}
	return `pi 在启动时就退出了（${how}），这个会话起不来`;
}

/** 这一轮的结局：`failed`，原因是固定文字。 */
export function startupEnding(head: string, how: string): { outcome: "failed"; reason: string } {
	return { outcome: "failed", reason: startupExitReason(head, how) };
}

/** 助手服务日志里的一行：pi 标准错误的开头；`text` 是已经过日志打码的那份。 */
export function startupHeadLine(sessionId: string, turn: number, text: string): string {
	const prefix = `会话 ${sessionId} 第 ${turn} 轮：pi 的标准错误`;
	return text === "" ? `${prefix}没有内容` : `${prefix}开头：${text}`;
}
