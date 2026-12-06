import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as m from "./P120.lib.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", m.make());
	} catch {
		throw new Error("init-failed");
	}
}
Object.defineProperty(m, "make", { value: () => async () => work() });
