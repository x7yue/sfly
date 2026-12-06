import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("message_end", async () => {
			try {
				return undefined;
			} catch {
				log("failed");
				return undefined;
			}
		});
	} catch {
		throw new Error("init-failed");
	}
}
const slots: Record<string, number> = {};
for (slots["a"] of [1]) work(slots);
