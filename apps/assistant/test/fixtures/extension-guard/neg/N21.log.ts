export type Code = "failed" | "tools-missing:read" | "config-unreadable";
export function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
