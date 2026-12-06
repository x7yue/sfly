import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function settings(dir = process.env.X) {
	return dir;
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		settings();
	} catch {
		throw new Error("init-failed");
	}
}
