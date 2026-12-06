import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { make as create } from "./P107.barrel.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", create());
	} catch {
		throw new Error("init-failed");
	}
}
