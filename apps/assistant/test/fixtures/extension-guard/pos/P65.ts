import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function make() {
	return async () => {
		try {
			work();
			return undefined;
		} catch {
			log("failed");
			return { cancel: true };
		}
	};
}
function make() {
	return async () => {
		work();
	};
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", make());
	} catch {
		throw new Error("init-failed");
	}
}
