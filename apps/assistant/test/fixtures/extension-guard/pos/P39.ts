import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
const h = async function (this: unknown) {
	try {
		work();
		return undefined;
	} catch {
		log("failed");
		return { cancel: true };
	}
};
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", h.bind(null));
	} catch {
		throw new Error("init-failed");
	}
}
