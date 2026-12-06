import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KEY } from "./values.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		messageEnd: () => async (event) => {
			if (event.message.role === "assistant" || event.message.role === "toolResult") {
				throw new Error(`injected ${KEY}`);
			}
			return undefined;
		},
	});
}
