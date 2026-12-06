import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
declare function createRemoteTools(register: (tool: unknown) => void, deps: unknown): void;
export default function (pi: ExtensionAPI) {
	try {
		createRemoteTools((tool: unknown) => pi.registerTool(tool), deps);
	} catch {
		throw new Error("init-failed");
	}
}
