import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
declare function die(): never;
export default function (pi: ExtensionAPI) {
	try {
		pi.on("message_end", async () => {
			try {
				work();
				return undefined;
			} catch {
				try {
					rebuild();
					return undefined;
				} catch {
					die();
				}
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
