import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function make(deps: unknown) {
	return async () => {
		work();
		return { cancel: true };
	};
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", make(real));
	} catch {
		throw new Error("init-failed");
	}
}
