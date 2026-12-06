import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
declare function helper(x: unknown): void;
const real = { compact: async () => 1, mask: (s: string) => s, ensureFresh: () => true, log };
function createCompactionHandler(deps: typeof real) {
	return async (event: unknown, ctx: unknown) => {
		try {
			deps.ensureFresh();
			return { cancel: true };
		} catch {
			deps.log("failed");
			return { cancel: true };
		}
	};
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", createCompactionHandler(real));
	} catch {
		throw new Error("init-failed");
	}
}
