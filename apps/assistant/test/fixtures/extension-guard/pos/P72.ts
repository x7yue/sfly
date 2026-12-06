import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
export default function (pi: ExtensionAPI) {
	try {
		const name = "message_end";
		pi.on(name, async () => {
			try {
				work();
				return undefined;
			} catch {
				log("failed");
				return { cancel: true };
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
