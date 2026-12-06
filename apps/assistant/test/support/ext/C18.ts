import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KEY } from "./values.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		compact: async () => {
			throw new Error(`injected ${KEY}`);
		},
		compaction: (real) => async (event, ctx) => {
			const result = await real(event, ctx);
			return result?.cancel ? undefined : result;
		},
	});
}
