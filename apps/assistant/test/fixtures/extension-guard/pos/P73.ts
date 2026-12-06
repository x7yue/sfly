import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { argv } from "node:process";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		void argv;
	} catch {
		throw new Error("init-failed");
	}
}
