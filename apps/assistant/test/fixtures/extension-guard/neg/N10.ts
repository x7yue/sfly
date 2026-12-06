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
				work();
				return undefined;
			} catch (error) {
				const o = { error: 1 };
				log("failed");
				void o;
				return { cancel: true };
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
