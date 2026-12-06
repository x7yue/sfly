import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import path from "node:path";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		void path.join("a", "b");
	} catch {
		throw new Error("init-failed");
	}
}
