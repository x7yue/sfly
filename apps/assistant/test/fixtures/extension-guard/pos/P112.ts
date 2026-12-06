import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function settle(process: { exit(code: number): void }) {
	process.exit(1);
}
void settle;
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
	} catch {
		throw new Error("init-failed");
	}
}
