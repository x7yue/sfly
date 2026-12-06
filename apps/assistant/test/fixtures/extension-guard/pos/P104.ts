import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as env from "./P104.lib.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		env.scope.setTimeout(() => undefined, 1);
	} catch {
		throw new Error("init-failed");
	}
}
