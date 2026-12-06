import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
function make(deps: unknown) {
	const x = 1;
	void x;
	return function () {
		try {
			work();
			return { cancel: true };
		} catch {
			log("failed");
			return { cancel: true };
		}
	};
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_tree", make(real));
	} catch {
		throw new Error("init-failed");
	}
}
