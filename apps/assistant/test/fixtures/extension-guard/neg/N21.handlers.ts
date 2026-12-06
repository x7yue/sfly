import type { Code } from "./N21.log.js";
interface Deps {
	state: { known: Set<string> };
	log: (code: Code) => void;
	getThinkingLevel?: () => unknown;
}
export function createMessageEndHandler(deps: Deps) {
	return async (event: { message: unknown }) => {
		try {
			return { message: event.message };
		} catch {
			deps.log("failed");
			return undefined;
		}
	};
}
export function createCompactionHandler(deps: Deps) {
	if (deps.state.known.size < 0) throw new Error("config-unreadable");
	return async () => {
		try {
			await Promise.resolve(deps.getThinkingLevel?.()).catch(() => undefined);
			return { cancel: true };
		} catch {
			deps.log("failed");
			return { cancel: true };
		}
	};
}
export function createTreeGuard(deps: Deps) {
	return async () => {
		try {
			try {
				return undefined;
			} catch {
				return { cancel: true };
			}
		} catch {
			deps.log("failed");
			return { cancel: true };
		}
	};
}
