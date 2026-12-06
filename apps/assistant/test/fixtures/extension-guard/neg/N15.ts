import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function makeCheck(deps: unknown) {
	return async () => {
		try {
			work();
			return undefined;
		} catch {
			log("failed");
			return undefined;
		}
	};
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_start", makeCheck(real));
	} catch {
		throw new Error("init-failed");
	}
}
