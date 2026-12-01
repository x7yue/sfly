/** 会话管理（sessions.ts）用的几个小函数。 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WORKBENCH_UNREACHABLE } from "./agent.js";

/** `clear_queue` 的回应里取回了几句（插话和 follow-up）。 */
export function queued(response: Record<string, unknown>): number {
	const data = response.data as { steering?: unknown[]; followUp?: unknown[] } | undefined;
	return (data?.steering?.length ?? 0) + (data?.followUp?.length ?? 0);
}

/** 工具结果说工作台连不上（扩展的 `UnreachableError`、`DeadlineError`）时返回那句话；否则 undefined。 */
export function workbenchUnreachable(record: Record<string, unknown>): string | undefined {
	if (record.type !== "tool_execution_end" || record.isError !== true) return undefined;
	const content = (record.result as { content?: unknown } | undefined)?.content;
	const text = Array.isArray(content)
		? content
				.map((c) =>
					c && typeof c === "object" ? String((c as { text?: unknown }).text ?? "") : "",
				)
				.join("")
		: "";
	const at = text.indexOf(WORKBENCH_UNREACHABLE);
	return at === -1 ? undefined : text.slice(at).split("\n")[0];
}

/** 清空一个目录（目录本身留着）。 */
export function emptyDir(dir: string): void {
	try {
		for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
	} catch {
		// 目录已经没了（进程退出时删掉了）。
	}
}

/**
 * 事件里的字符串换成控制面存得进去的：NUL（U+0000）换成「␀」，不成对的代理字符换成 U+FFFD。
 * PostgreSQL 的 jsonb 不收 `\u0000`，也不收不成对的代理字符。
 */
export function storable<T>(value: T): T {
	if (typeof value === "string") {
		return value
			.replaceAll(String.fromCharCode(0), "␀")
			.replace(
				/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
				"\ufffd",
			) as T;
	}
	if (Array.isArray(value)) return value.map((item) => storable(item)) as T;
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, storable(v)])) as T;
	}
	return value;
}
