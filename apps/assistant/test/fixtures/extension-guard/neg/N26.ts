import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as events from "./N26.lib.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		events.start("message_end", async () => {
			work();
		});
	} catch {
		throw new Error("init-failed");
	}
}
