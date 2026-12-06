import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
export default function (pi: ExtensionAPI) {
	try {
		pi.on("message_end", async (event: any) => {
			try {
				const m = event.message;
				if (m.role !== "assistant") return;
				return { message: m };
			} catch {
				log("failed");
				return undefined;
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
