// 扩展写出的固定码。

/** 固定码。 */
export type Code =
	| "turn-config-unreadable"
	| "message-omitted"
	| "no-model"
	| "virtual-model"
	| "config-unreadable"
	| "failed"
	| "mask-failed"
	| "rebuild-failed"
	| "tools-missing:read"
	| "tools-missing:bash"
	| "tools-missing:edit"
	| "tools-missing:write";

/** 往标准错误写一行固定码。 */
export function log(code: Code): void {
	try {
		// biome-ignore lint/plugin/no-direct-output: 扩展在 pi 进程里运行，这里只写固定码
		process.stderr.write(`[sfly-extension] ${code}\n`);
	} catch {}
}
