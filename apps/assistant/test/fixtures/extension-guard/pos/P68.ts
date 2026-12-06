import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		const list = [pi];
		const bag = { pi };
		void list;
		void bag;
	} catch {
		throw new Error("init-failed");
	}
}
