import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { proc } from "./P109.barrel.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		void proc.env;
	} catch {
		throw new Error("init-failed");
	}
}
