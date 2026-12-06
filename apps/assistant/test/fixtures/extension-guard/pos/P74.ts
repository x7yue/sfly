import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import process from "node:process";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	void code;
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
		process.on("uncaughtException", () => undefined);
	} catch {
		throw new Error("init-failed");
	}
}
