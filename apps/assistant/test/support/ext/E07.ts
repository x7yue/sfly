import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KEY } from "./values.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		state: (real) => ({
			get known(): ReadonlySet<string> {
				throw new Error(`injected ${KEY}`);
			},
			get fresh() {
				return real.fresh;
			},
			refresh: () => real.refresh(),
			invalidate: () => real.invalidate(),
		}),
	});
}
