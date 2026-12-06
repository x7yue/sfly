import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HDR, KEY, MARK } from "./values.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		compact: async (preparation) => ({
			summary: `## Goal\n${MARK} ${KEY} ${HDR}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: { readFiles: [`/work/${KEY}`], modifiedFiles: [HDR], [KEY]: HDR },
		}),
	});
}
