import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KEY } from "./values.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		readSecrets: () => {
			throw new Error(`injected ${KEY}`);
		},
	});
}
