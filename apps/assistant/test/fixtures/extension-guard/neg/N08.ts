import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", async () => {
			try {
				try {
					work();
				} catch {
					log("failed");
				}
				return undefined;
			} catch {
				log("config-unreadable");
				return { cancel: true };
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
