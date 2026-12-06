import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import proc from "node:process";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		proc.exit(1);
	} catch {
		throw new Error("init-failed");
	}
}
