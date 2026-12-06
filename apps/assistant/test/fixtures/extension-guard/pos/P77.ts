import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
const process = { stderr: { write: (text: string) => text } };
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.getAllTools();
	} catch {
		throw new Error("init-failed");
	}
}
