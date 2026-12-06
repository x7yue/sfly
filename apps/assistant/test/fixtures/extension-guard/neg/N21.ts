import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readEnv } from "../process-env.js";
import { log } from "./N21.log.js";
import { createCompactionHandler, createMessageEndHandler, createTreeGuard } from "./N21.handlers.js";
export default function (pi: ExtensionAPI) {
	try {
		const bundle = import.meta.filename;
		const state = { known: new Set<string>(), path: readEnv("X"), bundle };
		pi.on("message_end", createMessageEndHandler({ state, log }));
		pi.on(
			"session_before_compact",
			createCompactionHandler({ state, log, getThinkingLevel: () => pi.getThinkingLevel() }),
		);
		pi.on("session_before_tree", createTreeGuard({ state, log }));
		pi.on("session_start", async () => {
			try {
				if (pi.getActiveTools().length === 0) log("tools-missing:read");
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
